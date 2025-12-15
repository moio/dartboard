#!/usr/bin/env bash

# Script to monitor SQLite WAL file size during Steve watch stress test
# 
# This script continuously monitors the SQLite WAL file size in the Rancher pod
# and reports if it exceeds the 10 MB threshold.
#
# Usage: ./check_wal_size.sh [namespace] [label] [interval_seconds]
#
# Arguments:
#   namespace: Kubernetes namespace where Rancher is running (default: cattle-system)
#   label: Label selector to find Rancher pod (default: app=rancher)
#   interval_seconds: Check interval in seconds (default: 10)
#
# Example:
#   ./check_wal_size.sh cattle-system app=rancher 10

set -euo pipefail

NAMESPACE="${1:-cattle-system}"
LABEL="${2:-app=rancher}"
INTERVAL="${3:-10}"
THRESHOLD=$((10 * 1024 * 1024))  # 10 MB in bytes
MAX_SIZE=0

echo "Monitoring SQLite WAL file size in namespace: $NAMESPACE, label: $LABEL"
echo "Checking every $INTERVAL seconds"
echo "Threshold: $THRESHOLD bytes (10 MB)"
echo "Press Ctrl+C to stop"
echo ""

while true; do
    # Get the first Rancher pod
    POD=$(kubectl get pods -n "$NAMESPACE" -l "$LABEL" -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
    
    if [ -z "$POD" ]; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') - ERROR: No pod found with label $LABEL in namespace $NAMESPACE"
        sleep "$INTERVAL"
        continue
    fi
    
    # Check WAL file size
    # First try to execute command in pod, then check if file exists and get size
    # Support both GNU stat (-c) and BSD stat (-f) for cross-platform compatibility
    EXEC_OUTPUT=$(kubectl exec -n "$NAMESPACE" "$POD" -c rancher -- sh -c \
        "if [ -f /var/lib/rancher/informer_object_cache.db-wal ]; then \
            stat -c %s /var/lib/rancher/informer_object_cache.db-wal 2>/dev/null || \
            stat -f %z /var/lib/rancher/informer_object_cache.db-wal 2>/dev/null; \
        else \
            echo 0; \
        fi" 2>&1)
    
    # Check if kubectl exec failed
    if [ $? -ne 0 ]; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') - ERROR: Failed to execute command in pod: $EXEC_OUTPUT"
        sleep "$INTERVAL"
        continue
    fi
    
    # Parse WAL size from output
    WAL_SIZE=$(echo "$EXEC_OUTPUT" | grep -E '^[0-9]+$' || echo "0")
    
    # Track maximum size
    if [ "$WAL_SIZE" -gt "$MAX_SIZE" ]; then
        MAX_SIZE=$WAL_SIZE
    fi
    
    # Convert to MB for display using awk (more portable than bc)
    WAL_SIZE_MB=$(echo "$WAL_SIZE" | awk '{printf "%.2f", $1 / 1024 / 1024}')
    MAX_SIZE_MB=$(echo "$MAX_SIZE" | awk '{printf "%.2f", $1 / 1024 / 1024}')
    
    # Check if over threshold
    if [ "$WAL_SIZE" -gt "$THRESHOLD" ]; then
        echo "$(date '+%Y-%m-%d %H:%M:%S') - ⚠️  WARNING: WAL size: ${WAL_SIZE_MB} MB (MAX: ${MAX_SIZE_MB} MB) - EXCEEDS THRESHOLD!"
    else
        echo "$(date '+%Y-%m-%d %H:%M:%S') - ✓ WAL size: ${WAL_SIZE_MB} MB (MAX: ${MAX_SIZE_MB} MB)"
    fi
    
    sleep "$INTERVAL"
done
