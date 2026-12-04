"""Stills for the entry overlay and the loading transitions.

    uv run python apps/nini-cli/scripts/tui_splash_frames.py dark
    uv run python apps/nini-cli/scripts/tui_splash_frames.py light

Writes, under ``apps/nini-cli/screenshots/``:

* ``splash-timeline-{300,650,1050,1350}[-light].png`` — one 80×24 still per
  entry beat (mark in / wordmark in / scan done / dissolving);
* ``splash-mark-only-WxH[-light].png`` — the large mark alone (300 ms in);
* ``splash-mark-WxH[-light].png``      — mark + wordmark + the indigo scan line;
* ``splash-ui[-light].png``            — the same app after the overlay is gone
  (110×34; 80×24 and 140×40 are checked by the same run);
* ``session-opening[-light].png``      — a cold session's ``正在打开 …`` + pulse;
* ``waiting-model[-light].png``        — ``等待模型…`` after a prompt, no token yet.

Canonical names (``splash-mark.png`` / ``splash-mark-only.png`` / ``splash-ui.png``)
are the 110×34 frames.

The app is a real :class:`NiniTUIApp` (Textual test harness), not a mock
drawing: the only substitution is the protocol client, exactly like the other
TUI stills in this directory.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

OUT = REPO / "apps" / "nini-cli" / "screenshots"
THEME = (sys.argv[1] if len(sys.argv) > 1 else "dark").strip().lower()
SUFFIX = "" if THEME == "dark" else "-light"

os.environ["NINI_LANG"] = "zh"
os.environ["NINI_THEME"] = THEME

from nini_cli.tui.app import NiniTUIApp  # noqa: E402
from nini_cli.tui.keymap import Keymap  # noqa: E402
from test_tui_app import FakeClient, text_part  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


def save_png(app: NiniTUIApp, name: str) -> Path:
    try:
        app.prompt._cursor_visible = True
        app.prompt.refresh()
    except Exception:  # noqa: BLE001
        pass
    svg = OUT / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    png = OUT / f"{name}.png"
    subprocess.run(
        ["qlmanage", "-t", "-s", "1600", "-o", str(png.parent), str(svg)],
        check=True,
        capture_output=True,
    )
    produced = png.parent / f"{svg.name}.png"
    if produced.exists() and produced != png:
        produced.replace(png)
    return png


def build(client: FakeClient, *, splash: bool) -> NiniTUIApp:
    return NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
        splash=splash,
    )


SIZES = ((80, 24), (110, 34), (140, 40))


async def splash_frames() -> list[Path]:
    written: list[Path] = []
    for width, height in SIZES:
        app = build(FakeClient(), splash=True)
        size = f"{width}x{height}"
        async with app.run_test(size=(width, height)) as pilot:
            await pilot.pause()
            screen = app.screen
            # Freeze the real-time timer so the still is the frame we ask for,
            # not whatever frame the machine reaches while qlmanage runs.
            screen._stop()
            screen._paint(300)  # deterministic frame: mark fully in, wordmark still hidden
            await pilot.pause()
            written.append(save_png(app, f"splash-mark-only-{size}{SUFFIX}"))
            screen._paint(800)  # wordmark + the indigo scan line mid-pass
            await pilot.pause()
            written.append(save_png(app, f"splash-mark-{size}{SUFFIX}"))
            app.finish_splash()
            await app.wait_bootstrap()
            await pilot.pause()
            if (width, height) == (110, 34):
                written.append(save_png(app, f"splash-ui{SUFFIX}"))
    # Canonical 110×34 stills.
    (OUT / f"splash-mark{SUFFIX}.png").write_bytes(
        (OUT / f"splash-mark-110x34{SUFFIX}.png").read_bytes()
    )
    (OUT / f"splash-mark{SUFFIX}.svg").write_text(
        (OUT / f"splash-mark-110x34{SUFFIX}.svg").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    (OUT / f"splash-mark-only{SUFFIX}.png").write_bytes(
        (OUT / f"splash-mark-only-110x34{SUFFIX}.png").read_bytes()
    )
    (OUT / f"splash-mark-only{SUFFIX}.svg").write_text(
        (OUT / f"splash-mark-only-110x34{SUFFIX}.svg").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    return written


async def timeline_frames() -> list[Path]:
    """The four entry beats at 80×24, one still each (1400 ms timeline)."""

    written: list[Path] = []
    app = build(FakeClient(), splash=True)
    async with app.run_test(size=(80, 24)) as pilot:
        await pilot.pause()
        screen = app.screen
        screen._stop()  # freeze the real-time timer: paint exactly the ms we name
        for ms in (300, 650, 1050, 1350):
            screen._paint(ms)
            await pilot.pause()
            written.append(save_png(app, f"splash-timeline-{ms}{SUFFIX}"))
    return written


class SlowOpenClient(FakeClient):
    def __init__(self) -> None:
        super().__init__()
        self.snapshot_delay = 5.0


async def opening_frame() -> Path:
    app = build(SlowOpenClient(), splash=False)
    path = OUT / f"session-opening{SUFFIX}.png"
    async with app.run_test(size=(150, 36)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        task = asyncio.create_task(app.open_session("ses_1"))
        await asyncio.sleep(0.1)
        await pilot.pause()
        app.transcript.tick_motion(420)
        await pilot.pause()
        path = save_png(app, f"session-opening{SUFFIX}")
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    return path


async def waiting_frame() -> Path:
    client = FakeClient(auto_reply=False)
    app = build(client, splash=False)
    path = OUT / f"waiting-model{SUFFIX}.png"
    async with app.run_test(size=(150, 36)) as pilot:
        await app.wait_bootstrap()
        await app.open_session("ses_1")
        await app.wait_layout()
        await pilot.pause()
        app.submit_text("把这次改动整理成 PR 说明")
        client.push(
            client.make(
                "message.created",
                {"message": {"id": "m_wait", "session": "ses_1", "role": "user"}},
            ),
            client.make(
                "part.updated",
                {
                    "message_id": "m_wait",
                    "part": text_part("p_wait", "m_wait", "把这次改动整理成 PR 说明"),
                },
            ),
        )
        await asyncio.sleep(0.15)
        app.store.turn_started_at = time.monotonic() - 9  # the 8 s "still waiting" line
        app._tick_motion()
        await pilot.pause()
        path = save_png(app, f"waiting-model{SUFFIX}")
    return path


async def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    paths = await splash_frames()
    paths.extend(await timeline_frames())
    paths.append(await opening_frame())
    paths.append(await waiting_frame())
    for path in paths:
        print(f"wrote {path.relative_to(REPO)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
