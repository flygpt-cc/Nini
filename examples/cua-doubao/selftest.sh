#!/usr/bin/env bash
# selftest.sh — everything about this spike that can be verified WITHOUT a live desktop.
#
# What this covers: OCR correctness/ordering, and the poll/stability state machine
# (change detection, no-change guard, timeout). What it CANNOT cover: TCC grants,
# real screenshot latency, real window geometry, real click coordinates.
#
# Usage: ./selftest.sh      (builds ocr + fixture first)
set -uo pipefail
cd "$(dirname "$0")"

PASS=0; FAIL=0; TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ok()   { echo "  PASS  $1"; PASS=$((PASS+1)); }
bad()  { echo "  FAIL  $1"; FAIL=$((FAIL+1)); }
check(){ if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 (want $3, got $2)"; fi; }

echo "== build =="
./build.sh >/dev/null || { echo "build failed"; exit 1; }
swiftc -O -o build/fixture fixture.swift || { echo "fixture build failed"; exit 1; }
echo "  ok: build/ocr + build/fixture"

for v in a b c; do ./build/fixture "$TMP/fx-$v.png" --variant "$v" || exit 1; done

echo "== 1. OCR reads lines in top-to-bottom order =="
GOT="$("$PWD/build/ocr" "$TMP/fx-a.png")"
WANT=$'豆包\n只回复 ok\n好的，ok\n已深度思考（用时3秒）\n随便聊聊\n输入你想问的问题'
if [ "$GOT" = "$WANT" ]; then ok "6 lines, exact match, ordered"; else
  bad "OCR mismatch"; echo "--- got ---"; echo "$GOT"; echo "--- want ---"; echo "$WANT"; fi

echo "== 2. OCR distinguishes a changed reply (stability signal exists) =="
A="$("$PWD/build/ocr" "$TMP/fx-a.png")"; B="$("$PWD/build/ocr" "$TMP/fx-b.png")"
if [ "$A" != "$B" ]; then ok "variant a != variant b"; else bad "variants identical, detector would be blind"; fi

echo "== 3. OCR is deterministic (same input, repeated) =="
R1="$("$PWD/build/ocr" "$TMP/fx-c.png")"; R2="$("$PWD/build/ocr" "$TMP/fx-c.png")"
if [ "$R1" = "$R2" ]; then ok "identical output across runs"; else bad "OCR jitter between runs"; fi

run() { # run <name> <timeout> <steps> ; echoes exit code, leaves json in $TMP/$1.json
  local name=$1 tmo=$2 steps=$3
  rm -f "$TMP/c-$name.txt"
  python3 drive.py --prompt "只回复 ok" --timeout "$tmo" --interval 0.4 \
    --screenshot-source "python3 $PWD/fake_screen.py --counter $TMP/c-$name.txt --steps $steps --out {out}" \
    --json-out "$TMP/$name.json" >/dev/null 2>&1
  echo $?
}

echo "== 4. unchanged screen must NOT be reported as success =="
code=$(run nochange 5 "$TMP/fx-b.png")
check "exit code" "$code" "16"
grep -q "identical to the pre-send baseline" "$TMP/nochange.json" \
  && ok "names the real reason (no change)" || bad "wrong reason text"

echo "== 5. a real change is detected and stabilises =="
code=$(run change 5 "$TMP/fx-a.png,$TMP/fx-b.png")
check "exit code" "$code" "0"
python3 - "$TMP/change.json" <<'PY' && ok "changed_vs_baseline=true" || bad "changed flag wrong"
import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d["changed_vs_baseline"] and d["ok"] else 1)
PY

echo "== 6. KNOWN FLAW: mid-stream pause is mistaken for completion =="
code=$(run pause 10 "$TMP/fx-a.png,$TMP/fx-b.png,$TMP/fx-b.png,$TMP/fx-c.png,$TMP/fx-c.png")
check "exit code (declares success)" "$code" "0"
python3 - "$TMP/pause.json" <<'PY' && ok "false positive reproduced: stopped while reply was still streaming" || bad "flaw not reproduced (behaviour changed?)"
import json,sys
d=json.load(open(sys.argv[1]))
sys.exit(0 if d["ok"] and "正在生成中" in d["final_text"] else 1)
PY

echo "== 7. never-stable source hits the timeout branch =="
code=$(run unstable 2 "$TMP/fx-a.png,$TMP/fx-b.png,$TMP/fx-a.png,$TMP/fx-b.png,$TMP/fx-a.png,$TMP/fx-b.png")
check "exit code" "$code" "16"
python3 - "$TMP/unstable.json" <<'PY' && ok "timeout message is explicit" || bad "timeout message missing"
import json,sys
d=json.load(open(sys.argv[1]))
sys.exit(0 if "never stabilised" in (d["error"] or {}).get("message","") else 1)
PY

echo
echo "== summary: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
