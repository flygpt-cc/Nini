"""T1038 repro: two `SessionMetaCache` instances over one file lose each other's writes.

Scenario: the router owns `$NINI_HOME/agent_sessions.json` in multi-adapter mode,
and a `RemoteRuntime` wired with `owners_path` writes the *same* file in
single-adapter mode. T1007 only wired the latter, and the reason ("the router
already holds an in-memory map; a second writer over the same file drops
updates") lived in a comment. This script is the proof, and after the fix the
same script is the counter-proof: both rows survive.

    python3 scripts/repro_t1038_two_writers.py [--expect broken|fixed]
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

from nini_adapter.session_cache import SessionMetaCache


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--expect", choices=("broken", "fixed"), default="broken")
    args = parser.parse_args()

    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "agent_sessions.json"

        # Two writers, both loaded from the same (empty) file — exactly what the
        # router's cache and a bare runtime's owner store do.
        router_cache = SessionMetaCache(path)
        runtime_store = SessionMetaCache(path)

        # 1) the router writes a pin (its normal write path)…
        router_cache.set_pin("ses_pinned", pinned_at="2026-12-14T00:00:00Z")
        # …and the runtime writes a guest owner for a *different* session (T845/T1040
        # shape: digest + birth stamp).
        runtime_store.set_owner("ses_guest", "sha256:guest-digest", since="2026-12-14T00:00:05Z")

        on_disk = json.loads(path.read_text(encoding="utf-8"))["sessions"]
        print("file after both writers:", json.dumps(on_disk, indent=2, sort_keys=True))
        print("router row present:", "ses_pinned" in on_disk)
        print("guest row present:", "ses_guest" in on_disk)
        print("guest birth stamp:", on_disk.get("ses_guest", {}).get("owner_since"))

        # 2) a *second* write by the same runtime instance shows the second
        #    failure mode: `_written` says "already flushed", so the update the
        #    other instance dropped is never re-written.
        router_cache.set_pin("ses_pinned", pinned_at="2026-12-14T00:00:09Z")
        after = json.loads(path.read_text(encoding="utf-8"))["sessions"]
        print("after re-pin, router row present:", "ses_pinned" in after)
        print("after re-pin, guest row present:", "ses_guest" in after)

        both = "ses_pinned" in after and "ses_guest" in after
        ok = both if args.expect == "fixed" else not both
        print(f"expected {args.expect}: {'OK' if ok else 'MISMATCH'}")
        return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
