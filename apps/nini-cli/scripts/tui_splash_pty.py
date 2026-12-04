"""Real-terminal (pty) evidence for the entry overlay.

Runs the **real** Textual app on a **real** pseudo-terminal (like
``tui_bench.py``) and records what the terminal receives.  Two runs:

* **entry** — no key pressed: the mark and the wordmark must reach the terminal
  inside the configured (default 1400 ms) budget, and the normal UI must appear
  afterwards;
* **skip** — a key is typed *during* the overlay: it must skip the overlay and
  land in the composer (``hi``), never be swallowed.

The protocol client is the same deterministic double the other TUI stills use;
everything visible comes from the real app + real terminal.  Raw streams go to
``apps/nini-cli/screenshots/splash-pty-*.log`` and the timings to
``splash-pty.json``.

    uv run python apps/nini-cli/scripts/tui_splash_pty.py
"""

from __future__ import annotations

import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
OUT = REPO / "apps" / "nini-cli" / "screenshots"

sys.path.insert(0, str(REPO / "apps" / "nini-cli"))

from nini_cli.tui import splash as motion  # noqa: E402

ENTRY_MS = motion.DEFAULT_SPLASH_MS

ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?")

CHILD = r"""
import asyncio
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from test_tui_app import FakeClient

async def main() -> None:
    app = NiniTUIApp(
        client=FakeClient(),
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
        splash=True,
    )
    await app.run_async()

asyncio.run(main())
"""


def strip(data: bytes) -> str:
    return ANSI.sub(b"", data).decode("utf-8", "replace")


def run_child(
    *,
    keys_after_splash: tuple[float, ...] = (),
    duration: float = 1.4,
) -> tuple[list[tuple[float, bytes]], list[float]]:
    env = dict(os.environ)
    env.update(
        {
            "NINI_LANG": "zh",
            "NINI_THEME": "dark",
            "NINI_SPLASH": "1",
            "NINI_HOME": tempfile.mkdtemp(prefix="nini-splash-pty-"),
            "PYTHONPATH": os.pathsep.join(
                [str(REPO / "apps" / "nini-cli" / "tests"), env.get("PYTHONPATH", "")]
            ),
            "TERM": "xterm-256color",
        }
    )
    master, slave = pty.openpty()
    process = subprocess.Popen(
        [sys.executable, "-c", CHILD],
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        preexec_fn=os.setsid,
        close_fds=True,
    )
    os.close(slave)
    start = time.monotonic()
    chunks: list[tuple[float, bytes]] = []
    typed_at: list[float] = []
    pending = list(keys_after_splash)
    seen_mark = False
    keys_due: float | None = None
    try:
        while time.monotonic() - start < duration and process.poll() is None:
            elapsed = time.monotonic() - start
            if pending:
                if not seen_mark and b"\xe2\x96\x80" in b"".join(d for _, d in chunks):
                    seen_mark = True
                    keys_due = elapsed + pending[0]
                elif seen_mark and keys_due is not None and elapsed >= keys_due:
                    os.write(master, b"h" if not typed_at else b"i")
                    typed_at.append(time.monotonic() - start)
                    pending.pop(0)
                    if pending:
                        keys_due = elapsed + pending[0]
            ready, _, _ = select.select([master], [], [], 0.02)
            if not ready:
                continue
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            chunks.append((time.monotonic() - start, data))
        stream = b"".join(data for _, data in chunks)
    finally:
        if process.poll() is None:
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:  # pragma: no cover — wedged terminal
                os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        os.close(master)
        if "stream" not in locals():  # pragma: no cover
            stream = b""
    return chunks, typed_at


def first_time(chunks: list[tuple[float, bytes]], needle: str) -> float | None:
    accumulated = b""
    for at, data in chunks:
        accumulated += data
        if needle in strip(accumulated):
            return at
    return None


def first_bytes(chunks: list[tuple[float, bytes]], needle: bytes) -> float | None:
    accumulated = b""
    for at, data in chunks:
        accumulated += data
        if needle in accumulated:
            return at
    return None


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    entry_chunks, _ = run_child(duration=2.6)
    skip_chunks, typed_at = run_child(keys_after_splash=(0.10, 0.14), duration=2.6)

    entry_stream = b"".join(data for _, data in entry_chunks)
    skip_stream = b"".join(data for _, data in skip_chunks)
    skip_plain = strip(skip_stream)

    mark_at = first_time(entry_chunks, "▀")
    # The scan bar is the only vertical stroke glyph; seeing it proves the
    # wordmark frame (not just the mark) reached the pty.
    scan_at = first_time(entry_chunks, "▏")
    ui_at = first_time(entry_chunks, "在终端里工作")
    skip_ui_at = first_time(skip_chunks, "在终端里工作")

    shown_ms = None if mark_at is None or ui_at is None else (ui_at - mark_at) * 1000
    checks = [
        ("mark reaches the terminal", mark_at is not None, mark_at),
        ("wordmark + scan bar reach the terminal", scan_at is not None, scan_at),
        ("normal UI follows the entry", ui_at is not None, ui_at),
        (
            f"entry is on screen for ~{ENTRY_MS} ms (never longer)",
            shown_ms is not None and ENTRY_MS * 0.7 <= shown_ms <= ENTRY_MS + 300,
            shown_ms,
        ),
        ("typed key survives the skip", "hi" in skip_plain, skip_plain.count("hi")),
        ("skip reaches the UI too", skip_ui_at is not None, skip_ui_at),
    ]

    (OUT / "splash-pty-entry.log").write_bytes(entry_stream)
    (OUT / "splash-pty-skip.log").write_bytes(skip_stream)
    (OUT / "splash-pty.json").write_text(
        json.dumps(
            {
                "mark_at_ms": None if mark_at is None else round(mark_at * 1000, 1),
                "scan_at_ms": None if scan_at is None else round(scan_at * 1000, 1),
                "ui_at_ms": None if ui_at is None else round(ui_at * 1000, 1),
                "skip_ui_at_ms": None if skip_ui_at is None else round(skip_ui_at * 1000, 1),
                "typed_at_ms": [round(at * 1000, 1) for at in typed_at],
                "entry_on_screen_ms": None if shown_ms is None else round(shown_ms, 1),
                "entry_bytes": len(entry_stream),
                "skip_bytes": len(skip_stream),
                "checks": [
                    {"name": name, "pass": bool(ok), "detail": detail}
                    for name, ok, detail in checks
                ],
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )

    failed = 0
    width = max(len(name) for name, _, _ in checks)
    for name, ok, detail in checks:
        print(f"{'PASS' if ok else 'FAIL'}  {name:<{width}}  {detail}")
        failed += 0 if ok else 1
    print(
        f"\n{len(checks) - failed}/{len(checks)} checks passed · "
        f"entry {len(entry_stream)} B · skip {len(skip_stream)} B"
    )
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
