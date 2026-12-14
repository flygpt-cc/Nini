#!/bin/sh
# check-ci-last-run.sh — assert the latest completed ci.yml run on main is not
# cancelled (T968).
#
# Why: main pushes used to share a concurrency group with
# `cancel-in-progress: true`, so every merge cancelled the previous commit's CI.
# A `cancelled` run has no pass/fail verdict — it must not be mistaken for green.
#
# Usage:
#   scripts/check-ci-last-run.sh
#   NINI_CI_REPO=flygpt-cc/Nini NINI_CI_RUN_LIMIT=10 scripts/check-ci-last-run.sh
#
# Exit codes: 0 = latest completed main run is not cancelled (pass/fail/etc);
#             1 = latest completed main run was cancelled;
#             2 = could not query GitHub / no completed run yet.

set -u

REPO="${NINI_CI_REPO:-flygpt-cc/Nini}"
LIMIT="${NINI_CI_RUN_LIMIT:-5}"

if ! command -v gh >/dev/null 2>&1; then
    echo "check-ci-last-run: gh not found on PATH" >&2
    exit 2
fi
if ! command -v python3 >/dev/null 2>&1; then
    echo "check-ci-last-run: python3 not found on PATH" >&2
    exit 2
fi

if ! RAW=$(gh run list --repo "$REPO" --workflow ci.yml --branch main --limit "$LIMIT" \
    --json databaseId,status,conclusion,displayTitle,headSha,createdAt,url 2>&1); then
    echo "check-ci-last-run: gh run list failed:" >&2
    printf '%s\n' "$RAW" >&2
    exit 2
fi

printf '%s' "$RAW" | python3 -c '
import json
import sys

runs = json.load(sys.stdin)
if not runs:
    print("check-ci-last-run: no ci.yml runs found on main", file=sys.stderr)
    sys.exit(2)

print("recent ci.yml runs on main (%d):" % len(runs))
for r in runs:
    print("  %-20s  %-12s  %-10s  %s  %s" % (
        r.get("createdAt", "?"),
        r.get("status", "?"),
        r.get("conclusion") or "-",
        r.get("databaseId"),
        r.get("displayTitle", ""),
    ))

completed = [r for r in runs if r.get("status") == "completed" and r.get("conclusion")]
if not completed:
    print("check-ci-last-run: no completed main run yet; cannot assert a verdict", file=sys.stderr)
    sys.exit(2)

last = completed[0]
conclusion = last.get("conclusion")
sha = (last.get("headSha") or "")[:9]
if conclusion == "cancelled":
    print("FAIL: latest completed main run %s was CANCELLED — no verdict for %s" % (
        last.get("databaseId"), sha), file=sys.stderr)
    print("      %s" % last.get("url", ""), file=sys.stderr)
    sys.exit(1)

print("OK: latest completed main run %s conclusion=%s (%s)" % (
    last.get("databaseId"), conclusion, sha))
'
