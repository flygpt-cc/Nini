#!/usr/bin/env bash
# live-wait.sh — wait for the login session to be unlocked, then run the live spike ONCE.
# Writes JSON to evidence/20261211-live.json and a log next to it. No retries: a red run
# is information, not something to retry into green.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p evidence
LOG=evidence/20261211-live.log
: >"$LOG"

unlocked() { ioreg -n Root -d1 | grep -q 'CGSSessionScreenIsLocked"=No'; }

echo "[wait] $(date +%H:%M:%S) waiting for unlock (up to 25 min)" >>"$LOG"
for i in $(seq 1 150); do
  if unlocked; then echo "[wait] unlocked at $(date +%H:%M:%S)" >>"$LOG"; break; fi
  sleep 10
done
if ! unlocked; then echo "[wait] still locked after 25 min — giving up" >>"$LOG"; exit 3; fi

sleep 3
echo "[run] $(date +%H:%M:%S) starting live run" >>"$LOG"
rc=0
python3 drive.py --prompt "只回复 ok" --expect ok --timeout 90 --interval 1.0 \
  --json-out evidence/20261211-live.json >>"$LOG" 2>&1 || rc=$?
echo "[run] exit=$rc" >>"$LOG"
echo "[run] window after: $(~/.nini/computer-use/bin/nini-cu windows | python3 -c 'import json,sys;d=json.load(sys.stdin);print([(w["app"],w["title"],w["bounds"]) for w in d["windows"] if "豆包" in w["app"]])')" >>"$LOG"
echo "[run] done $(date +%H:%M:%S)" >>"$LOG"
# The spike reports the driver's exit code as its own: a red run must not look
# green just because the log finished writing. (The window listing above is a
# diagnostic only; with -e a failed command substitution in echo's argument
# still leaves echo's status 0, so it never masks or replaces rc.)
exit "$rc"
