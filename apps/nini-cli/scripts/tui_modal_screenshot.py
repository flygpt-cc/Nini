"""Screenshots for the modal scrim-click contract (open → click backdrop → closed).

    uv run python apps/nini-cli/scripts/tui_modal_screenshot.py [zh|en]

Two frames of the real ``NiniTUIApp`` (protocol double, 110×34):

* ``tui-modal-open``   — the command palette over the transcript;
* ``tui-modal-closed`` — after clicking the backdrop: the palette is gone and
  the prompt owns the caret again.

Also a drag-selection frame (``tui-selection``) showing the brand tint plate.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang

from tui_svg import fix_widths  # noqa: E402

SHOTS = REPO / "apps" / "nini-cli" / "screenshots"
SUFFIX = "-light" if os.environ.get("NINI_THEME") == "light" else ""


def history() -> list[dict]:
    messages = []
    for index in range(18):
        mid = f"m{index:03d}"
        if index % 4 == 3:
            parts = [
                {
                    "id": f"p{index:03d}",
                    "message_id": mid,
                    "type": "text",
                    "text": "### Check\n\nThe transcript keeps only the lines on screen.",
                },
                {
                    "id": f"t{index:03d}",
                    "message_id": mid,
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "uv run pytest -q"},
                        "output": "12 passed in 0.42s",
                        "duration_ms": 420,
                    },
                },
            ]
        else:
            parts = [
                {
                    "id": f"p{index:03d}",
                    "message_id": mid,
                    "type": "text",
                    "text": f"turn {index}: drag me, then press ctrl+c — the selection is copied.",
                }
            ]
        messages.append(
            {
                "id": mid,
                "session": "ses_1",
                "role": "user" if index % 2 == 0 else "assistant",
                "created_at": "2026-12-02T10:00:00Z",
                "parts": parts,
            }
        )
    return messages


def write(app, name: str) -> None:
    svg = SHOTS / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {svg}")
    png = svg.with_suffix(".png")
    try:
        subprocess.run(
            ["qlmanage", "-t", "-s", "1600", "-o", str(png.parent), str(svg)],
            check=True,
            capture_output=True,
        )
        produced = png.parent / f"{svg.name}.png"
        if produced.exists() and produced != png:
            produced.replace(png)
        print(f"wrote {png}")
    except Exception as error:  # noqa: BLE001 — the SVG is the real artefact
        print(f"png conversion skipped: {error}")


async def main() -> None:
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap
    from nini_cli.tui.widgets import CommandPaletteScreen
    from test_tui_app import FakeClient

    app = NiniTUIApp(
        client=FakeClient(messages=history()),
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
        splash=False,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        if app.store.session_order:
            await app.open_session(app.store.session_order[0])
            await app.wait_layout()
        await pilot.pause()

        # 1. a drag selection over prose (brand tint plate)
        transcript = app.transcript
        start = next(
            index
            for index, line in enumerate(transcript.plain_lines())
            if "drag me" in line
        )
        # Pilot has no "drag with the button held" helper (its MouseMove carries
        # no button, which Textual does not treat as a drag), so set the very
        # selection a real drag produces and let the normal render path paint it.
        from textual.geometry import Offset
        from textual.selection import Selection

        transcript.scroll_to(y=max(0, start - 6), animate=False)
        await pilot.pause()
        app.screen.selections = {
            transcript: Selection(Offset(2, start), Offset(40, start + 2))
        }
        transcript.refresh()
        await pilot.pause()
        write(app, f"tui-selection{SUFFIX}")
        app.screen.clear_selection()
        await pilot.pause()

        # 2. palette open
        app.push_screen(CommandPaletteScreen(app.keymap))
        await pilot.pause()
        write(app, f"tui-modal-open{SUFFIX}")

        # 3. click the backdrop: closed, prompt focused
        await pilot.click(offset=(1, 1))
        await pilot.pause()
        assert len(app.screen_stack) == 1
        assert app.prompt.has_focus
        write(app, f"tui-modal-closed{SUFFIX}")


if __name__ == "__main__":
    asyncio.run(main())
