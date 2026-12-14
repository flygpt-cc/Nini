#!/usr/bin/env bash
# selftest.sh — everything about this spike that can be verified WITHOUT a live desktop.
#
# What this covers: OCR correctness/ordering, and the answer-assertion state machine
# (new-line detection, prompt-echo rejection, static-screen guard, timeout). What it
# CANNOT cover: TCC grants, real screenshot latency, real window geometry, real click
# coordinates, and whether the composer actually took the text (that needs a desktop —
# see the live run in REPORT.md).
#
# Semantics changed on 2026-12-11: "two identical OCR reads" is no longer success
# (a static page satisfies it). Success now needs a NEW line containing the expected
# answer; everything below is written against that. Old "mid-stream pause is mistaken
# for completion" (test 6) is rewritten to assert the opposite.
#
# Usage: ./selftest.sh      (builds ocr + fixture first)
set -euo pipefail
cd "$(dirname "$0")"

PASS=0; FAIL=0; TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ok()   { echo "  PASS  $1"; PASS=$((PASS+1)); }
bad()  { echo "  FAIL  $1"; FAIL=$((FAIL+1)); }
check(){ if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 (want $3, got $2)"; fi; }
jq_() { python3 - "$@" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
print(eval(sys.argv[2], {"d": d, "json": json}))
PY
}

echo "== build =="
./build.sh >/dev/null || { echo "build failed"; exit 1; }
swiftc -O -o build/fixture fixture.swift || { echo "fixture build failed"; exit 1; }
echo "  ok: build/ocr + build/fixture"

for v in a b c d; do ./build/fixture "$TMP/fx-$v.png" --variant "$v" || exit 1; done

echo "== 1. OCR reads lines in top-to-bottom order =="
GOT="$("$PWD/build/ocr" "$TMP/fx-a.png")"
WANT=$'豆包\n只回复 ok\n好的，ok\n已深度思考（用时3秒）\n随便聊聊\n输入你想问的问题'
if [ "$GOT" = "$WANT" ]; then ok "6 lines, exact match, ordered"; else
  bad "OCR mismatch"; echo "--- got ---"; echo "$GOT"; echo "--- want ---"; echo "$WANT"; fi

echo "== 2. OCR distinguishes a pending frame from a replied frame =="
A="$("$PWD/build/ocr" "$TMP/fx-a.png")"; B="$("$PWD/build/ocr" "$TMP/fx-b.png")"
if [ "$A" != "$B" ]; then ok "variant a (reply) != variant b (streaming)"; else bad "variants identical"; fi

echo "== 3. OCR is deterministic (same input, repeated) =="
R1="$("$PWD/build/ocr" "$TMP/fx-c.png")"; R2="$("$PWD/build/ocr" "$TMP/fx-c.png")"
if [ "$R1" = "$R2" ]; then ok "identical output across runs"; else bad "OCR jitter between runs"; fi

run() { # run <name> <timeout> <steps> [extra drive.py args...] ; echoes exit code
  local name=$1 tmo=$2 steps=$3; shift 3
  rm -f "$TMP/c-$name.txt"
  local rc=0
  # drive.py is expected to exit non-zero for the failure-path cases (18/2);
  # capture it explicitly instead of letting -e abort the test runner.
  python3 drive.py --prompt "只回复 ok" --timeout "$tmo" --interval 0.4 "$@" \
    --screenshot-source "python3 $PWD/fake_screen.py --counter $TMP/c-$name.txt --steps $steps --out {out}" \
    --json-out "$TMP/$name.json" >/dev/null 2>&1 || rc=$?
  echo "$rc"
}

echo "== 4. a static screen with no reply must NOT be reported as success =="
code=$(run nochange 2 "$TMP/fx-d.png")
check "exit code" "$code" "18"
check "ok=false" "$(jq_ "$TMP/nochange.json" "d['ok']")" "False"
msg=$(jq_ "$TMP/nochange.json" "d['error']['message']")
case "$msg" in
  *"never appeared as a new line"*) ok "error names the real reason, not 'stable'" ;;
  *) bad "wrong reason text: $msg" ;;
esac

echo "== 5. a new reply line carrying the expected answer turns ok=true =="
code=$(run change 5 "$TMP/fx-d.png,$TMP/fx-a.png")
check "exit code" "$code" "0"
matched=$(jq_ "$TMP/change.json" "d['reply_evidence'].get('matched_text','')")
check "matched line is the reply, not the echoed prompt" "$matched" "好的，ok"
echoed=$(jq_ "$TMP/change.json" "'只回复 ok' in [l['text'] for l in d['new_lines']]")
check "the echoed prompt was seen but not counted" "$echoed" "True"

echo "== 6. a mid-stream pause must NOT be mistaken for completion =="
# d (baseline) -> b, b (identical pause, still no answer) -> a (answer)
code=$(run pause 10 "$TMP/fx-d.png,$TMP/fx-b.png,$TMP/fx-b.png,$TMP/fx-a.png")
check "exit code" "$code" "0"
poll=$(jq_ "$TMP/pause.json" "d['reply_evidence'].get('matched_poll',0)")
if [ "$poll" -ge 3 ] 2>/dev/null; then ok "success only came on the answer frame (poll $poll), not the pause"; else
  bad "declared success too early: matched_poll=$poll"; fi
polls=$(jq_ "$TMP/pause.json" "d['polls']")
if [ "$polls" -ge 3 ] 2>/dev/null; then ok "kept polling past the pause ($polls polls)"; else
  bad "stopped polling early ($polls polls)"; fi

echo "== 7. a changing screen without the expected answer is still a failure =="
code=$(run wrongexpect 4 "$TMP/fx-d.png,$TMP/fx-a.png" --expect 银河系)
check "exit code" "$code" "18"
msg=$(jq_ "$TMP/wrongexpect.json" "d['error']['message']")
case "$msg" in
  *"银河系"*) ok "error quotes the missing expectation" ;;
  *) bad "error does not name the expectation: $msg" ;;
esac

echo "== 8. offline seam reports unscoped frames and their real pixel size =="
check "window_scoped" "$(jq_ "$TMP/change.json" "d['window_scoped']")" "False"
check "screenshot_px.first" "$(jq_ "$TMP/change.json" "d['screenshot_px']['first']")" "[900, 700]"

echo "== 9. --expect defaults to the X of '只回复 X' in the prompt =="
check "expect derived from prompt" "$(jq_ "$TMP/change.json" "d['expect']")" "ok"
check "expect_source" "$(jq_ "$TMP/change.json" "d['expect_source']")" "prompt"

echo "== 10. no expected answer and no --expect is a usage error, not a green =="
rc=0
python3 drive.py --prompt "你好" --timeout 1 --screenshot-source "cp $TMP/fx-a.png {out}" \
  --json-out "$TMP/noexpect.json" >/dev/null 2>&1 || rc=$?
check "exit code" "$rc" "2"

echo
echo "== summary: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
