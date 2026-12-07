#!/usr/bin/env python3
"""fake_screen.py — test-only frame source for the offline seam of drive.py.

Plays a fixed sequence of PNGs, one per invocation, so the 1s poll / OCR / stability
loop can be exercised on machines where Screen Recording is unavailable (or on CI).

The sequence models a real failure mode: a reply that pauses mid-stream, which the
"two identical frames" heuristic can mistake for completion.

usage:
  python3 fake_screen.py --counter /tmp/c.txt --steps a.png,a.png,b.png --out /tmp/f.png
  # last step repeats forever
"""

import argparse
import shutil
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--counter", required=True, help="file holding the invocation count")
    ap.add_argument("--steps", required=True, help="comma separated PNG paths")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()

    steps = [Path(s) for s in a.steps.split(",") if s]
    cpath = Path(a.counter)
    n = int(cpath.read_text().strip() or 0) if cpath.exists() else 0
    n += 1
    cpath.write_text(str(n))

    pick = steps[min(n - 1, len(steps) - 1)]
    if not pick.exists():
        print(f"fake_screen: missing step {pick}", flush=True)
        return 1
    shutil.copyfile(pick, a.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
