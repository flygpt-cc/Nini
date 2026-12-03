"""Render the same TUI session twice — Chinese, then English — for the PR.

Run from the repo root:

    uv run python apps/nini-cli/scripts/tui_lang_screenshot.py

Writes ``screenshots/lang-tui-zh.{svg,png}`` and ``lang-tui-en.{svg,png}`` (and a
PNG next to each SVG via ``qlmanage`` when it is available).

One app instance, one session, one pending approval: the second frame is the
first one after the language switch. Typing ``/lang en`` in the prompt is
impossible here only because a pending approval keeps focus and swallows Enter,
so the script drives the same repaint path the command ends in
(``NiniTUIApp._relocalize``) and skips the confirmation line it would post —
the two stills then differ in **nothing but language**.
"""

from __future__ import annotations

import asyncio
import os
import subprocess  # noqa: S404 - qlmanage is the documented PNG step
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
SHOTS = Path(__file__).resolve().parents[1] / "screenshots"
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))
sys.path.insert(0, str(HERE))

# Never touch the developer's real ~/.nini: `/lang` persists the choice.
os.environ["NINI_HOME"] = tempfile.mkdtemp(prefix="nini-lang-shot-")
os.environ["NINI_LANG"] = "zh"
os.environ.setdefault("NINI_THEME", "dark")

from test_tui_app import FakeClient, settle, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402

REQUEST = {
    "id": "perm_1",
    "session": "ses_1",
    "tool": "bash",
    "title": "List the workspace",
    "payload": {"command": "ls -la"},
}


def _write(app, name: str) -> Path:
    target = SHOTS / f"{name}.svg"
    target.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {target}")
    return target


def _png(svg: Path) -> None:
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
    except Exception as error:  # noqa: BLE001 — SVG is the real artefact
        print(f"png conversion skipped: {error}")


async def main() -> None:
    fake = FakeClient()
    async with tui(fake, size=(104, 30)) as (app, pilot):
        await app.wait_bootstrap()
        await pilot.pause()
        fake.push(fake.make("permission.requested", {"request": REQUEST}))
        await settle(pilot, 0.25)

        zh = _write(app, "lang-tui-zh")

        from nini_cli import i18n

        i18n.set_language("en")
        i18n.set_config_preference("en")
        app._relocalize()
        await settle(pilot, 0.25)
        en = _write(app, "lang-tui-en")

    _png(zh)
    _png(en)


asyncio.run(main())
