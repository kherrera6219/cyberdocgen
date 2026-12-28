#!/usr/bin/env bash
#
# Smoke test script for CyberDocGen local mode startup (PGlite + dist/index.cjs)
#

set -euo pipefail

echo "=========================================="
echo "Testing Local Mode Startup (PGlite)"
echo "=========================================="
echo ""

TEST_DATA_DIR="./local-data-test"
LOG_FILE="/tmp/cyberdocgen-local-test.log"
LOCAL_PORT="${LOCAL_PORT:-5231}"

cleanup() {
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "Stopping server (PID $SERVER_PID)..."
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 10); do
      if ! kill -0 "$SERVER_PID" 2>/dev/null; then
        break
      fi
      sleep 0.5
    done
    if kill -0 "$SERVER_PID" 2>/dev/null; then
      kill -9 "$SERVER_PID" 2>/dev/null || true
    fi
  fi
}
trap cleanup EXIT

if [ ! -f "dist/index.cjs" ]; then
  echo "ERROR: dist/index.cjs not found. Run 'npm run build' first."
  exit 1
fi

echo "Cleaning up old test data..."
rm -rf "$TEST_DATA_DIR"

export DEPLOYMENT_MODE=local
export LOCAL_SERVER=true
export LOCAL_DATA_PATH="$TEST_DATA_DIR"
export HOST=127.0.0.1
export LOCAL_PORT="$LOCAL_PORT"
export PORT="$LOCAL_PORT"
export NODE_ENV=production
export SESSION_SECRET="${SESSION_SECRET:-local-mode-test-session-secret-32chars}"
export ENCRYPTION_KEY="${ENCRYPTION_KEY:-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2}"
export DATA_INTEGRITY_SECRET="${DATA_INTEGRITY_SECRET:-local-mode-test-integrity-secret-32ch}"
export AUDIT_LOG_SECRET="${AUDIT_LOG_SECRET:-local-mode-test-audit-log-secret-32ch}"

echo "Configuration:"
echo "  DEPLOYMENT_MODE : $DEPLOYMENT_MODE"
echo "  LOCAL_SERVER    : $LOCAL_SERVER"
echo "  LOCAL_DATA_PATH : $LOCAL_DATA_PATH"
echo "  LOCAL_PORT      : $LOCAL_PORT"
echo ""

echo "Starting server (node dist/index.cjs)..."
node dist/index.cjs > "$LOG_FILE" 2>&1 &
SERVER_PID=$!
echo "  Server PID: $SERVER_PID"

# Poll /live and /ready for up to 30 seconds
READY=0
for _ in $(seq 1 30); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "ERROR: Server exited prematurely!"
    tail -n 50 "$LOG_FILE" || true
    exit 1
  fi
  LIVE_CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${LOCAL_PORT}/live" || true)
  READY_CODE=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${LOCAL_PORT}/ready" || true)
  if [ "$LIVE_CODE" = "200" ] && [ "$READY_CODE" = "200" ]; then
    READY=1
    break
  fi
  sleep 1
done

if [ "$READY" -ne 1 ]; then
  echo "ERROR: Server did not become ready within 30s"
  tail -n 50 "$LOG_FILE" || true
  exit 1
fi
echo "OK: /live and /ready returned HTTP 200"

# Verify PGlite data directory was created
if [ -d "${TEST_DATA_DIR}/pgdata" ]; then
  echo "OK: PGlite data directory created at ${TEST_DATA_DIR}/pgdata"
else
  echo "ERROR: Expected PGlite directory ${TEST_DATA_DIR}/pgdata was not created!"
  exit 1
fi

# Verify local storage directory was created
if [ -d "${TEST_DATA_DIR}/files" ]; then
  echo "OK: Local storage directory created at ${TEST_DATA_DIR}/files"
else
  echo "ERROR: Expected storage directory ${TEST_DATA_DIR}/files was not created!"
  exit 1
fi

echo ""
echo "Local Mode Startup Test Results:"
echo "  [PASS] Server started from dist/index.cjs in local mode"
echo "  [PASS] /live and /ready returned HTTP 200"
echo "  [PASS] PGlite pgdata directory initialized"
echo "  [PASS] Local files directory initialized"
echo ""
echo "All local mode smoke tests passed!"
