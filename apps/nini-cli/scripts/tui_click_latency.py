"""Measure "click a session row" latency in the real TUI on a real pty.

The child (:mod:`_tui_click_child`) talks to a live service and reports:

* **highlight** — click → the sidebar's active row moved;
* **content** — click → the transcript shows the snapshot (measured first frame).

Usage against an already-running service whose home holds the sessions::

    NINI_SERVICE_URL=http://127.0.0.1:4199 NINI_HOME=/tmp/nini-lat \\
        uv run python apps/nini-cli/scripts/tui_click_latency.py \\
        --target ses_slow --runs 3

``--start-service`` (with ``--workdir``) boots ``python -m nini_service`` on a
free port for the run; it never touches the developer's ``~/.nini``.
"""

from __future__ import annotations

import argparse
import json
import os
import pty
import select
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CHILD = Path(__file__).resolve().parent / "_tui_click_child.py"


def wait_info(url: str, token: str, timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            request = urllib.request.Request(url + "/api/info")
            request.add_header("Authorization", f"Bearer {token}")
            with urllib.request.urlopen(request, timeout=1) as response:
                if response.status == 200:
                    return
        except Exception:  # noqa: BLE001
            time.sleep(0.1)
    raise RuntimeError(f"service at {url} did not become ready")


def run_once(url: str, home: Path, target: str, timeout: float = 30.0) -> dict:
    out = Path(tempfile.mkdtemp(prefix="nini-click-")) / "result.json"
    env = dict(os.environ)
    env.update(
        {
            "NINI_SERVICE_URL": url,
            "NINI_HOME": str(home),
            "NINI_CLICK_TARGET": target,
            "NINI_CLICK_OUT": str(out),
            "TERM": "xterm-256color",
            "COLUMNS": "110",
            "LINES": "34",
            "PYTHONPATH": str(CHILD.parent)
            + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else ""),
        }
    )
    master, slave = pty.openpty()
    process = subprocess.Popen(
        [sys.executable, "-m", "_tui_click_child"],
        cwd=str(ROOT),
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        close_fds=True,
    )
    os.close(slave)
    deadline = time.monotonic() + timeout
    try:
        while process.poll() is None and time.monotonic() < deadline:
            ready, _, _ = select.select([master], [], [], 0.1)
            if ready:
                try:
                    os.read(master, 65536)  # drain the pty: this is the screen
                except OSError:
                    break
        if process.poll() is None:
            process.kill()
    finally:
        os.close(master)
        process.wait(timeout=5)
    if not out.exists():
        raise RuntimeError("child produced no measurement")
    return json.loads(out.read_text(encoding="utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--url", default=os.environ.get("NINI_SERVICE_URL", "http://127.0.0.1:4199")
    )
    parser.add_argument("--home", default=os.environ.get("NINI_HOME"))
    parser.add_argument("--target", required=True, help="session id to click")
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    if not args.home:
        parser.error("--home (or NINI_HOME) must point at the service's state dir")
    home = Path(args.home)
    token = (home / "token").read_text(encoding="utf-8").strip()

    wait_info(args.url, token)
    runs = [run_once(args.url, home, args.target) for _ in range(args.runs)]
    for index, result in enumerate(runs, 1):
        print(
            f"run {index}: highlight {result['highlight_ms']:.2f} ms · "
            f"content {result['content_ms']:.2f} ms · loaded {result['loaded']}"
        )
    print(json.dumps(runs, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.path.insert(0, str(CHILD.parent))
    raise SystemExit(main())
