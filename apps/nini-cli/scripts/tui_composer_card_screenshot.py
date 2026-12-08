"""Render the floating composer card in both themes (2026-12-08).

`docs/brand/COMPOSER.md`: the prompt is a card, not a bottom rule — page on all
four sides (2 columns, 1 row), a ``round`` border on the lifted ``$nini-overlay``
plate.  This script writes one still per theme so the border colour, the plate
and the 2-column page gutter can be compared side by side:

    uv run python apps/nini-cli/scripts/tui_composer_card_screenshot.py [zh|en]

Writes ``screenshots/composer-card-dark.{svg,png}`` and
``screenshots/composer-card-light.{svg,png}`` (the SVG is the real artefact; the
PNG is a preview made with ``qlmanage``).
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang

OUT = REPO / "apps" / "nini-cli" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)

from test_tui_app import FakeClient, settle, text_part, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


def ledger(pairs: int) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for index in range(pairs):
        for role, text in (
            ("user", f"第 {index + 1} 个问题：把悬浮输入卡的边框调亮一点"),
            ("assistant", f"回答 {index + 1}：边框用的是 indigo，卡片底抬了一层。"),
        ):
            message_id = f"m_{role}_{index}"
            out.append(
                {
                    "id": message_id,
                    "session": "ses_1",
                    "role": role,
                    "created_at": "2026-12-02T10:00:00Z",
                    "parts": [text_part(f"p_{role}_{index}", message_id, text)],
                }
            )
    return out


def save(app: Any, name: str) -> None:
    try:
        app.prompt._cursor_visible = True
        app.prompt.refresh()
    except Exception:  # noqa: BLE001 — cosmetic
        pass
    svg = OUT / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {svg}")
    png = OUT / f"{name}.png"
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


async def shot(theme: str) -> None:
    os.environ["NINI_THEME"] = theme
    fake = FakeClient(messages=ledger(7))
    async with tui(fake, size=(100, 30)) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("这一版输入框是不是悬浮起来了？")
        await settle(pilot, 0.2)
        save(app, f"composer-card-{theme}")


async def main() -> None:
    for theme in ("dark", "light"):
        await shot(theme)


asyncio.run(main())
