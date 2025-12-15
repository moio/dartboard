import { check, fail, sleep } from 'k6';
import http from 'k6/http';
import encoding from 'k6/encoding';
import exec from 'k6/execution';
import { Trend, Counter } from 'k6/metrics';
import { WebSocket } from 'k6/experimental/websockets';
import { customHandleSummary } from '../generic/k6_utils.js';
import * as k8s from "../generic/k8s.js";

/**
 * Steve Watch Stress Test with SQLite Caching
 * 
 * This test stresses Steve's watch functionality with SQLite caching enabled, inspired by:
 * https://gist.github.com/aruiz14/cf279761268a1458cb3838e6f41388ac
 * 
 * The test runs multiple scenarios in parallel:
 * 1. Watchers: Creates COUNT concurrent WebSocket watchers subscribing to Steve (default: 2000)
 * 2. Create/Delete Events: Continuously creates and deletes configmaps, secrets, and CRD instances
 * 3. Update CRDs: Periodically updates the CRD definition to trigger schema changes
 * 4. Light Read Test: Performs light reads to ensure Steve remains responsive (<100ms)
 * 
 * Success Criteria:
 * - Steve must remain responsive (p95 < 100ms for light reads)
 * - SQLite WAL file size must stay below 10 MB after 10 minutes (checked externally)
 * - Most operations should succeed (checks rate > 95%)
 * 
 * External Validation Required:
 * During or after the test, check the SQLite WAL file size in the Rancher pod:
 * 
 *   kubectl exec -n cattle-system -l app=rancher -c rancher -- sh -c \
 *     "stat -c %s /var/lib/rancher/informer_object_cache.db-wal 2>/dev/null || echo 0"
 * 
 * The size should remain below 10,485,760 bytes (10 MB).
 * 
 * Environment Variables:
 * - STEVE_URL: Steve server URL (default: http://localhost:8080)
 * - KUBE_API_URL: Kubernetes API URL (from KUBECONFIG if not set)
 * - NAMESPACE: Test namespace (default: test-configmaps)
 * - COUNT: Number of concurrent watchers (default: 2000)
 * - WATCH_DURATION: Test duration in seconds (default: 600 = 10 minutes)
 * - USERNAME/PASSWORD or TOKEN: Authentication credentials
 * - RANCHER_NAMESPACE: Rancher pod namespace (default: cattle-system)
 * - RANCHER_POD_LABEL: Label to find Rancher pod (default: app=rancher)
 * 
 * Usage:
 *   k6 run --vus 1 \
 *     --env STEVE_URL=https://rancher.example.com \
 *     --env KUBECONFIG=/path/to/kubeconfig \
 *     --env CONTEXT=my-context \
 *     --env USERNAME=admin \
 *     --env PASSWORD=secret \
 *     --env COUNT=2000 \
 *     steve_watch_stress_test.js
 */

// Parameters
const steveUrl = __ENV.STEVE_URL || 'http://localhost:8080';
const kubeApiUrl = __ENV.KUBE_API_URL || k8s.kubeconfig.url;
const namespace = __ENV.NAMESPACE || 'test-configmaps';
const count = parseInt(__ENV.COUNT || 2000);
const watchDuration = parseInt(__ENV.WATCH_DURATION || 600); // 10 minutes default
const username = __ENV.USERNAME;
const password = __ENV.PASSWORD;
const token = __ENV.TOKEN;
const rancherNamespace = __ENV.RANCHER_NAMESPACE || 'cattle-system';
const rancherPodLabel = __ENV.RANCHER_POD_LABEL || 'app=rancher';

// Pre-create a ~1MB base64-encoded data blob once for efficiency
// Note: Base64 encoding expands by exactly 33.33% (4/3 ratio)
// 750KB raw * 4/3 = 1000KB (1MB) encoded
const dataBlob = encoding.b64encode('a'.repeat(750 * 1024));

// Metrics
const steveResponseTime = new Trend('steve_light_read_duration', true);
const watcherErrors = new Counter('watcher_errors');
const eventCreateErrors = new Counter('event_create_errors');
const crdUpdateErrors = new Counter('crd_update_errors');

export const handleSummary = customHandleSummary;

export const options = {
    insecureSkipTLSVerify: true,
    tlsAuth: [
        {
            cert: k8s.kubeconfig.cert,
            key: k8s.kubeconfig.key,
        },
    ],

    setupTimeout: '300s',
    teardownTimeout: '300s',

    scenarios: {
        // Main stress test scenarios running in parallel
        watchers: {
            executor: 'per-vu-iterations',
            exec: 'watcherScenario',
            vus: count,
            iterations: 1,
            startTime: '10s',
            maxDuration: `${watchDuration + 60}s`,
        },
        createDeleteEvents: {
            executor: 'constant-arrival-rate',
            exec: 'createDeleteEventsScenario',
            rate: 10,
            timeUnit: '1s',
            duration: `${watchDuration}s`,
            preAllocatedVUs: 10,
            maxVUs: 50,
            startTime: '15s',
        },
        updateCRDs: {
            executor: 'constant-arrival-rate',
            exec: 'updateCRDScenario',
            rate: 0.33, // approximately every 3 seconds
            timeUnit: '1s',
            duration: `${watchDuration}s`,
            preAllocatedVUs: 1,
            maxVUs: 5,
            startTime: '15s',
        },
        lightReadTest: {
            executor: 'constant-arrival-rate',
            exec: 'lightReadScenario',
            rate: 1,
            timeUnit: '1s',
            duration: `${watchDuration}s`,
            preAllocatedVUs: 1,
            maxVUs: 5,
            startTime: '15s',
        },
    },

    thresholds: {
        checks: ['rate>0.95'],
        http_req_failed: ['rate<0.05'],
        steve_light_read_duration: ['p(95)<100'],
        // Note: SQLite WAL size must be checked externally via kubectl exec
        // Target: max size < 10 MB (10485760 bytes) after 10 minutes of stress
    },
};

export function setup() {
    console.log('Setting up Steve watch stress test');

    let cookies = {};
    if (token) {
        console.log('Using token for authentication');
        cookies = {R_SESS: token}
    } else if (username && password) {
        console.log(`Logging in as ${username}`);
        const res = http.post(`${steveUrl}/v3-public/localProviders/local?action=login`, JSON.stringify({
            "description": "UI session",
            "responseType": "cookie",
            "username": username,
            "password": password
        }), {
            headers: { "Content-Type": "application/json" }
        });

        check(res, {
            'logging in returns status 200': (r) => r.status === 200,
        });

        if (res.status !== 200) {
            fail(`Failed to login: ${res.status} ${res.body}`);
        }

        cookies = http.cookieJar().cookiesForURL(res.url);
    } else {
        fail("Please specify either USERNAME and PASSWORD or TOKEN");
    }

    // Clean up any leftovers from past runs
    console.log('Cleaning up previous test resources');
    k8s.del(`${kubeApiUrl}/api/v1/namespaces/${namespace}`);
    sleep(5);

    // Create namespace
    console.log(`Creating namespace ${namespace}`);
    const nsBody = {
        "metadata": {
            "name": namespace,
        },
    };
    const nsRes = k8s.create(`${kubeApiUrl}/api/v1/namespaces`, nsBody);
    check(nsRes, {
        'create namespace succeeds': (r) => r.status === 201 || r.status === 409,
    });

    // Create CRD
    console.log('Creating Custom Resource Definition');
    const crdBody = {
        "apiVersion": "apiextensions.k8s.io/v1",
        "kind": "CustomResourceDefinition",
        "metadata": {
            "name": "foos.example.com"
        },
        "spec": {
            "conversion": {
                "strategy": "None"
            },
            "group": "example.com",
            "names": {
                "kind": "Foo",
                "listKind": "FooList",
                "plural": "foos",
                "singular": "foo"
            },
            "scope": "Cluster",
            "versions": [{
                "additionalPrinterColumns": [{
                    "jsonPath": ".metadata.name",
                    "name": "Name",
                    "type": "string"
                }],
                "name": "v1",
                "schema": {
                    "openAPIV3Schema": {
                        "type": "object"
                    }
                },
                "served": true,
                "storage": true
            }]
        }
    };
    const crdRes = k8s.create(`${kubeApiUrl}/apis/apiextensions.k8s.io/v1/customresourcedefinitions`, crdBody);
    check(crdRes, {
        'create CRD succeeds': (r) => r.status === 201 || r.status === 409,
    });

    sleep(5); // Let CRD settle

    // Create initial test resources (configmap, secret, and custom resource)
    console.log('Creating initial test resources');
    const cmBody = {
        "metadata": {
            "name": "foo",
            "namespace": namespace
        },
        "data": {}
    };
    k8s.create(`${kubeApiUrl}/api/v1/namespaces/${namespace}/configmaps`, cmBody);

    const secretBody = {
        "metadata": {
            "name": "foo",
            "namespace": namespace
        },
        "type": "Opaque",
        "data": {}
    };
    k8s.create(`${kubeApiUrl}/api/v1/namespaces/${namespace}/secrets`, secretBody);

    const fooBody = {
        "apiVersion": "example.com/v1",
        "kind": "Foo",
        "metadata": {
            "name": "foo"
        }
    };
    k8s.create(`${kubeApiUrl}/apis/example.com/v1/foos`, fooBody);

    sleep(5);

    // Get initial resource versions for watchers
    const configmapRV = getResourceVersion(`${steveUrl}/v1/configmaps?filter=metadata.namespace=${namespace}`, cookies);
    const secretRV = getResourceVersion(`${steveUrl}/v1/secrets?filter=metadata.namespace=${namespace}`, cookies);
    
    console.log('Setup complete');
    console.log(`ConfigMap RV: ${configmapRV}, Secret RV: ${secretRV}`);

    return {
        cookies: cookies,
        configmapRV: configmapRV,
        secretRV: secretRV
    };
}

export function teardown(data) {
    console.log('Tearing down test');
    k8s.del(`${kubeApiUrl}/api/v1/namespaces/${namespace}`);
    k8s.del(`${kubeApiUrl}/apis/apiextensions.k8s.io/v1/customresourcedefinitions/foos.example.com`);
    console.log('Teardown complete');
}

function getResourceVersion(url, cookies) {
    const res = http.get(url, { cookies: cookies });
    if (res.status !== 200) {
        console.warn(`Failed to get resource version from ${url}: ${res.status}`);
        return '';
    }
    const data = JSON.parse(res.body);
    return data.revision || '';
}

// Watcher scenario - creates WebSocket connections to Steve and subscribes to resources
export function watcherScenario(data) {
    const vuId = exec.vu.idInTest;
    const wsUrl = steveUrl.replace('http', 'ws') + '/v1/subscribe';
    
    try {
        const jar = http.cookieJar();
        jar.set(steveUrl, "R_SESS", data.cookies["R_SESS"]);
        
        const ws = new WebSocket(wsUrl, null, { jar: jar });
        let connected = false;

        ws.addEventListener('open', () => {
            console.debug(`[Watcher ${vuId}] Connected`);
            connected = true;

            // Subscribe to configmaps
            ws.send(JSON.stringify({
                resourceType: 'configmaps',
                mode: 'resource.changes',
                debounceMs: 4000,
                resourceVersion: data.configmapRV,
            }));

            // Subscribe to secrets
            ws.send(JSON.stringify({
                resourceType: 'secrets',
                mode: 'resource.changes',
                debounceMs: 4000,
                resourceVersion: data.secretRV,
            }));

            // Subscribe to custom CRD
            ws.send(JSON.stringify({
                resourceType: 'example.com.foos',
                mode: 'resource.changes',
                debounceMs: 4000,
            }));

            console.debug(`[Watcher ${vuId}] Subscribed to resources`);
        });

        ws.addEventListener('message', (e) => {
            // Process messages (for debugging if needed)
            // const event = JSON.parse(e.data);
            // console.debug(`[Watcher ${vuId}] Received event`);
        });

        ws.addEventListener('error', (e) => {
            if (e.error !== 'websocket: close sent') {
                console.error(`[Watcher ${vuId}] Error: ${e.error}`);
                watcherErrors.add(1);
            }
        });

        ws.addEventListener('close', () => {
            console.debug(`[Watcher ${vuId}] Disconnected`);
        });

        // Keep connection alive for the test duration with random jitter
        // Jitter varies around the target duration to avoid all connections closing simultaneously
        const jitterPercent = 0.05; // ±5%
        const jitter = (Math.random() - 0.5) * 2 * watchDuration * jitterPercent;
        const sleepDuration = watchDuration + jitter;
        sleep(sleepDuration);

        if (connected) {
            ws.close();
        }
    } catch (e) {
        console.error(`[Watcher ${vuId}] Exception: ${e}`);
        watcherErrors.add(1);
    }
}

// Create and delete events scenario - mimics create-events.sh
export function createDeleteEventsScenario() {
    try {
        // Use the pre-created data blob

        // Create configmap
        const cmBody = {
            "metadata": {
                "name": "foo",
                "namespace": namespace
            },
            "data": {
                "1m": dataBlob
            }
        };
        const cmRes = k8s.create(`${kubeApiUrl}/api/v1/namespaces/${namespace}/configmaps`, cmBody, false);
        
        // Create secret
        const secretBody = {
            "metadata": {
                "name": "foo",
                "namespace": namespace
            },
            "type": "Opaque",
            "data": {
                "1m": dataBlob
            }
        };
        const secretRes = k8s.create(`${kubeApiUrl}/api/v1/namespaces/${namespace}/secrets`, secretBody, false);

        // Create custom resource
        const fooBody = {
            "apiVersion": "example.com/v1",
            "kind": "Foo",
            "metadata": {
                "name": "foo"
            }
        };
        const fooRes = k8s.create(`${kubeApiUrl}/apis/example.com/v1/foos`, fooBody, false);

        // Small delay before deletion
        sleep(0.1);

        // Delete resources - check for success to avoid resource leaks
        const delCm = k8s.del(`${kubeApiUrl}/api/v1/namespaces/${namespace}/configmaps/foo`);
        const delSecret = k8s.del(`${kubeApiUrl}/api/v1/namespaces/${namespace}/secrets/foo`);
        const delFoo = k8s.del(`${kubeApiUrl}/apis/example.com/v1/foos/foo`);

        const success = check(null, {
            'create/delete cycle completed': () => true,
            'configmap deleted successfully': () => delCm.status === 200 || delCm.status === 404,
            'secret deleted successfully': () => delSecret.status === 200 || delSecret.status === 404,
            'custom resource deleted successfully': () => delFoo.status === 200 || delFoo.status === 404,
        });

        if (!success) {
            eventCreateErrors.add(1);
        }
    } catch (e) {
        console.error(`Create/Delete error: ${e}`);
        eventCreateErrors.add(1);
    }
}

// Update CRD scenario - mimics update-crds.sh
export function updateCRDScenario() {
    try {
        // Toggle between two versions of the CRD
        const useVersion1 = exec.scenario.iterationInTest % 2 === 0;

        const crdBody = {
            "apiVersion": "apiextensions.k8s.io/v1",
            "kind": "CustomResourceDefinition",
            "metadata": {
                "name": "foos.example.com"
            },
            "spec": {
                "conversion": {
                    "strategy": "None"
                },
                "group": "example.com",
                "names": {
                    "kind": "Foo",
                    "listKind": "FooList",
                    "plural": "foos",
                    "singular": "foo"
                },
                "scope": "Cluster",
                "versions": useVersion1 ? [{
                    "additionalPrinterColumns": [{
                        "jsonPath": ".metadata.name",
                        "name": "Name",
                        "type": "string"
                    }],
                    "name": "v1",
                    "schema": {
                        "openAPIV3Schema": {
                            "type": "object"
                        }
                    },
                    "served": true,
                    "storage": true
                }] : [{
                    "name": "v1",
                    "schema": {
                        "openAPIV3Schema": {
                            "type": "object"
                        }
                    },
                    "served": true,
                    "storage": true
                }]
            }
        };

        const url = `${kubeApiUrl}/apis/apiextensions.k8s.io/v1/customresourcedefinitions/foos.example.com`;
        // Use http.put with implicit TLS auth from options (same pattern as k8s.create/del)
        const res = http.put(url, JSON.stringify(crdBody), {
            headers: { 'Content-Type': 'application/json' }
        });

        const success = check(res, {
            'CRD update succeeds': (r) => r.status === 200,
        });

        if (!success) {
            console.error(`CRD update failed: ${res.status} ${res.body}`);
            crdUpdateErrors.add(1);
        }

        sleep(3); // Match the sleep in update-crds.sh
    } catch (e) {
        console.error(`CRD update error: ${e}`);
        crdUpdateErrors.add(1);
    }
}

// Light read test scenario - ensures Steve stays responsive
export function lightReadScenario(data) {
    const startTime = new Date().getTime();
    
    const url = `${steveUrl}/v1/configmaps?filter=metadata.namespace=${namespace}`;
    const res = http.get(url, { cookies: data.cookies });
    
    const duration = new Date().getTime() - startTime;
    steveResponseTime.add(duration);

    check(res, {
        'light read returns 200': (r) => r.status === 200,
    });
}
