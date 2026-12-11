"""T441 evidence — the composer card and its send badge.

    uv run python apps/nini-cli/scripts/tui_input_emphasis_screenshot.py

Three frames, all painted by the real :class:`NiniTUIApp` through Textual's
pilot against the protocol double from ``test_tui_app``:

* ``input-focus-dark``  — focused, draft present: four-sided brand border on the
  lifted plate, ``↵`` badge filled brand;
* ``input-focus-light`` — the same frame in the paper palette;
* ``input-empty-dark``  — focused, empty draft: brand border, badge faint.

Chrome follows docs/brand/COMPOSER.md (frozen 2026-12-08): one round card, the
border is the state (edge / brand / faint); there is no left rail and no
separate top rule.  The badge is the only addition.

Output: ``apps/nini-cli/screenshots/tui-20261212-t441/`` (SVG + PNG).
"""

from __future__ import annotations

import asyncio
import os
import subprocess  # noqa: S404 - qlmanage is the documented PNG step
import sys
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "tests"))

os.environ["NINI_LANG"] = "zh"
os.environ["NINI_SPLASH"] = "0"

from tui_svg import fix_widths  # noqa: E402

SHOTS = Path(__file__).resolve().parents[1] / "screenshots" / "tui-20261212-t441"

SIDES = ("border_top", "border_left", "border_right", "border_bottom")


def ledger() -> list[dict[str, Any]]:
    """Two exchanges so the card reads as the bottom of a real page."""

    out: list[dict[str, Any]] = []
    for index, (role, text) in enumerate(
        (
            ("user", "输入框保持品牌文档那张浮起卡片，四边圆角。"),
            ("assistant", "收到——边框就是状态：edge、brand、faint。"),
            ("user", "空稿的时候徽标弱，有字就亮。"),
            ("assistant", "↵ 在右端：空稿淡、有字填 brand、跑任务时变 ■。"),
        )
    ):
        message_id = f"m_{role}_{index}"
        out.append(
            {
                "id": message_id,
                "session": "ses_1",
                "role": role,
                "created_at": f"2026-12-12T10:0{index}:00Z",
                "parts": [
                    {
                        "id": f"p_{role}_{index}",
                        "type": "text",
                        "text": text,
                    }
                ],
            }
        )
    return out


def write(app: Any, name: str) -> None:
    SHOTS.mkdir(parents=True, exist_ok=True)
    svg = SHOTS / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {svg}")
    png = svg.with_suffix(".png")
    try:
        subprocess.run(  # noqa: S603 - fixed argv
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


async def frame(theme: str, name: str, *, draft: str = "") -> None:
    from test_tui_app import FakeClient, settle, tui

    os.environ["NINI_THEME"] = theme
    fake = FakeClient(messages=ledger())
    async with tui(fake, size=(110, 32)) as (app, pilot):
        await settle(pilot, 0.15)
        prompt = app.prompt
        if draft:
            prompt.load_text(draft)
        prompt.focus()
        await settle(pilot, 0.2)
        borders = {side: getattr(prompt.styles, side)[1] for side in SIDES}
        badge = prompt.badge_style()
        print(
            f"{name}: theme={theme} state={prompt.send_badge_state} "
            f"border={borders['border_top']} plate={prompt.styles.background.hex} "
            f"badge={badge.color} on {badge.bgcolor} glyph={prompt.badge_glyph!r} "
            f"region={prompt.region} size={prompt.size}"
        )
        write(app, name)


async def main() -> None:
    await frame("dark", "input-focus-dark", draft="把这一段发出去，顺便看看徽标亮没亮。")
    await frame("light", "input-focus-light", draft="把这一段发出去，顺便看看徽标亮没亮。")
    await frame("dark", "input-empty-dark")


if __name__ == "__main__":
    asyncio.run(main())
