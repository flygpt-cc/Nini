#!/usr/bin/env bash
# Start nini-service (:4096) and the web console (:5173) together.
# Ctrl-C tears both down.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SERVICE_PORT="${NINI_PORT:-4096}"
WEB_PORT="${WEB_PORT:-5173}"

pids=()

cleanup() {
  trap - INT TERM EXIT
  for pid in "${pids[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "==> nini-service  http://127.0.0.1:${SERVICE_PORT}"
uv run python -m nini_service --port "$SERVICE_PORT" &
pids+=("$!")

echo "==> nini web      http://127.0.0.1:${WEB_PORT}"
pnpm -C apps/web exec vite --host 127.0.0.1 --port "$WEB_PORT" --strictPort &
pids+=("$!")

# Exit as soon as either process exits, so Ctrl-C and crashes both clean up.
while true; do
  for pid in "${pids[@]}"; do
    if ! kill -0 "$pid" 2>/dev/null; then
      exit 1
    fi
  done
  sleep 1
done
