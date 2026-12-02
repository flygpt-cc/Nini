#!/usr/bin/env bash
# End-to-end smoke test for nini-service.
#
#   health -> auth -> create session -> prompt -> WS event -> write file -> read back -> stop
#
# Any failed step exits non-zero. Uses port 4096 by default (override NINI_PORT)
# and the real ~/.nini token (override NINI_HOME to isolate).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PORT="${NINI_PORT:-4096}"
BASE="http://127.0.0.1:${PORT}"
WS_BASE="ws://127.0.0.1:${PORT}"
HOME_DIR="${NINI_HOME:-$HOME/.nini}"
PY="uv run --quiet python"
EXPECTED_VERSION="$($PY -c 'import nini_service; print(nini_service.__version__)')"
SMOKE_DIR=".nini-smoke-$$"
LOG="${TMPDIR:-/tmp}/nini-service-smoke-$$.log"
WS_LOG="${TMPDIR:-/tmp}/nini-service-smoke-ws-$$.log"

service_pid=""
probe_pid=""

step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\n!! %s\n' "$*" >&2; exit 1; }

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  if [[ -n "$probe_pid" ]] && kill -0 "$probe_pid" 2>/dev/null; then
    kill "$probe_pid" 2>/dev/null || true
    wait "$probe_pid" 2>/dev/null || true
  fi
  if [[ -n "$service_pid" ]] && kill -0 "$service_pid" 2>/dev/null; then
    kill "$service_pid" 2>/dev/null || true
    wait "$service_pid" 2>/dev/null || true
  fi
  rm -rf "$ROOT/$SMOKE_DIR"
  if [[ $code -ne 0 ]]; then
    printf '\n!! smoke failed (exit %s); service log: %s\n' "$code" "$LOG" >&2
    tail -n 40 "$LOG" >&2 2>/dev/null || true
  fi
  exit "$code"
}
trap cleanup EXIT INT TERM

# ---------------------------------------------------------------- start service
# Another agent may already hold :4096 (or a previous run died badly). Never
# probe or kill a foreign daemon: move to a free port and say so.
if curl -fsS --max-time 1 "$BASE/health" >/dev/null 2>&1; then
  PORT="$($PY -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
  BASE="http://127.0.0.1:${PORT}"
  WS_BASE="ws://127.0.0.1:${PORT}"
  printf '!! port %s is already serving; using :%s instead\n' "${NINI_PORT:-4096}" "$PORT" >&2
fi

step "starting nini-service on :${PORT}"
uv run python -m nini_service --port "$PORT" --no-watch >"$LOG" 2>&1 &
service_pid=$!

for _ in $(seq 1 150); do
  if curl -fsS --max-time 1 "$BASE/health" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "$service_pid" 2>/dev/null; then
    fail "service exited before becoming healthy"
  fi
  sleep 0.1
done
HEALTH="$(curl -fsS --max-time 2 "$BASE/health")" || fail "GET /health failed"
printf 'health: %s\n' "$HEALTH"
printf '%s' "$HEALTH" | grep -q '"ok":true' || fail "/health did not report ok"
printf '%s' "$HEALTH" | grep -q "\"version\":\"${EXPECTED_VERSION}\"" \
  || fail "/health answered by a different service than the one we started: $HEALTH"

# ---------------------------------------------------------------- auth
step "checking auth"
TOKEN_FILE="${HOME_DIR}/token"
[[ -f "$TOKEN_FILE" ]] || fail "token file was not created at $TOKEN_FILE"
PERMS="$(stat -f '%Lp' "$TOKEN_FILE" 2>/dev/null || stat -c '%a' "$TOKEN_FILE")"
[[ "$PERMS" == "600" ]] || fail "token file mode is $PERMS, expected 600"
TOKEN="$(tr -d '\r\n' <"$TOKEN_FILE")"
AUTH="Authorization: Bearer ${TOKEN}"

no_token="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$BASE/api/sessions")"
[[ "$no_token" == "401" ]] || fail "GET /api/sessions without token returned $no_token, expected 401"
bad_token="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 -H 'Authorization: Bearer nope' "$BASE/api/sessions")"
[[ "$bad_token" == "401" ]] || fail "bad token returned $bad_token, expected 401"
printf 'unauthorized: %s, bad token: %s\n' "$no_token" "$bad_token"

step "GET /api/info"
INFO="$(curl -fsS --max-time 3 -H "$AUTH" "$BASE/api/info")" || fail "GET /api/info failed"
printf '%s\n' "$INFO"
printf '%s' "$INFO" | grep -q '"protocol":1' || fail "/api/info protocol mismatch"

# ---------------------------------------------------------------- session + prompt
step "creating a session"
SESSION_JSON="$(curl -fsS --max-time 5 -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"title":"smoke"}' "$BASE/api/sessions")" || fail "POST /api/sessions failed"
SID="$(printf '%s' "$SESSION_JSON" | $PY -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
[[ "$SID" == ses_* ]] || fail "unexpected session id: $SID"
printf 'session: %s\n' "$SID"

step "cold-start snapshot"
SNAPSHOT="$(curl -fsS --max-time 5 -H "$AUTH" "$BASE/api/sessions/${SID}/snapshot")" \
  || fail "GET /api/sessions/{id}/snapshot failed"
printf '%s' "$SNAPSHOT" | $PY -c '
import json, sys
data = json.load(sys.stdin)
assert data["session"]["id"].startswith("ses_"), data["session"]
assert data["messages"] == [], data["messages"]
assert isinstance(data["last_seq"], int), data["last_seq"]
print("snapshot: session ok, 0 messages, last_seq =", data["last_seq"])
' || fail "empty snapshot shape mismatch"
LAST_SEQ="$(printf '%s' "$SNAPSHOT" | $PY -c 'import json,sys; print(json.load(sys.stdin)["last_seq"])')"
case "$LAST_SEQ" in
  ''|*[!0-9]*) fail "snapshot last_seq is not an integer: $LAST_SEQ" ;;
esac

step "listening on /ws since last_seq=${LAST_SEQ}"
$PY apps/nini-service/scripts/ws_probe.py \
  --url "${WS_BASE}/ws?since=${LAST_SEQ}&token=${TOKEN}" \
  --expect message.completed --timeout 30 >"$WS_LOG" 2>&1 &
probe_pid=$!
sleep 1

step "sending a prompt"
PROMPT_JSON="$(curl -fsS --max-time 5 -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"text":"smoke test"}' "$BASE/api/sessions/${SID}/prompt")" || fail "prompt failed"
printf '%s\n' "$PROMPT_JSON"
printf '%s' "$PROMPT_JSON" | grep -q '"message_id"' || fail "prompt returned no message_id"

step "waiting for WS events"
if ! wait "$probe_pid"; then
  probe_pid=""
  cat "$WS_LOG" >&2 || true
  fail "no message.completed event on /ws"
fi
probe_pid=""
grep -q 'message.completed' "$WS_LOG" || fail "ws probe saw no message.completed"
printf 'ws events: %s\n' "$(tr '\n' ' ' <"$WS_LOG")"

step "re-reading the snapshot after the turn"
SNAPSHOT2="$(curl -fsS --max-time 5 -H "$AUTH" "$BASE/api/sessions/${SID}/snapshot")" \
  || fail "second snapshot failed"
printf '%s' "$SNAPSHOT2" | $PY -c '
import json, sys
data = json.load(sys.stdin)
messages = data["messages"]
assert len(messages) >= 2, messages
assert all(isinstance(message["parts"], list) and message["parts"] for message in messages), messages
texts = [part.get("text") or "" for message in messages for part in message["parts"]]
assert any("smoke test" in text for text in texts), texts
assert data["last_seq"] > 0, data["last_seq"]
print("snapshot:", len(messages), "messages with parts, last_seq =", data["last_seq"])
' || fail "snapshot did not carry the conversation"

step "reading message history"
HISTORY="$(curl -fsS --max-time 5 -H "$AUTH" "$BASE/api/sessions/${SID}/messages?limit=50")" \
  || fail "GET messages failed"
printf '%s' "$HISTORY" | $PY -c '
import json, sys
data = json.load(sys.stdin)
messages = data["items"]
assert len(messages) >= 2, messages
first_role = messages[0]["role"]
assert first_role == "user", messages[0]
texts = [part.get("text") or "" for message in messages for part in message["parts"]]
assert any("smoke test" in text for text in texts), texts
print("messages:", len(messages), "(first=%s)" % first_role)
' || fail "history did not contain the prompt"

# ---------------------------------------------------------------- files
step "writing and reading a file through the API"
FILE_PATH="${SMOKE_DIR}/note.txt"
FILE_JSON="$(curl -fsS --max-time 5 -X PUT -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"path\":\"${FILE_PATH}\",\"content\":\"smoke ok\\n\"}" "$BASE/api/files/content")" \
  || fail "PUT /api/files/content failed"
printf '%s\n' "$FILE_JSON"
HASH="$(printf '%s' "$FILE_JSON" | $PY -c 'import json,sys; print(json.load(sys.stdin)["hash"])')"
[[ -f "$ROOT/$FILE_PATH" ]] || fail "file was not written to $ROOT/$FILE_PATH"

READ_JSON="$(curl -fsS --max-time 5 -H "$AUTH" "$BASE/api/files/content?path=${FILE_PATH}")" \
  || fail "GET /api/files/content failed"
printf '%s' "$READ_JSON" | $PY -c '
import json, sys
data = json.load(sys.stdin)
assert data["content"] == "smoke ok\n", data["content"]
print("read back:", repr(data["content"]))
' || fail "file content did not round-trip"

conflict="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X PUT -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d "{\"path\":\"${FILE_PATH}\",\"content\":\"stale\",\"expected_hash\":\"0000000000000000000000000000000000000000000000000000000000000000\"}" \
  "$BASE/api/files/content")"
[[ "$conflict" == "409" ]] || fail "stale expected_hash returned $conflict, expected 409"
escape="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "$AUTH" \
  "$BASE/api/files/content?path=../../etc/passwd")"
[[ "$escape" == "403" ]] || fail "path escape returned $escape, expected 403"
printf 'conflict: %s, escape: %s, hash: %s\n' "$conflict" "$escape" "$HASH"

# ---------------------------------------------------------------- cleanup session
step "deleting the session"
curl -fsS --max-time 5 -X DELETE -H "$AUTH" "$BASE/api/sessions/${SID}" >/dev/null \
  || fail "DELETE session failed"
deleted="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -H "$AUTH" "$BASE/api/sessions/${SID}")"
[[ "$deleted" == "404" ]] || fail "deleted session still returns $deleted"

step "stopping the service"
kill "$service_pid"
wait "$service_pid" || true
service_pid=""
if grep -qi 'traceback' "$LOG"; then
  cat "$LOG" >&2
  fail "service log contains a traceback"
fi

printf '\nsmoke OK\n'
