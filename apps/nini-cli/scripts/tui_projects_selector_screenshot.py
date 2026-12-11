"""T440 evidence — the project picker in both palettes, plus the empty state.

    uv run python apps/nini-cli/scripts/tui_projects_selector_screenshot.py

Three frames, all painted by the real :class:`NiniTUIApp` through Textual's
pilot against a protocol double shaped like ``GET /api/projects`` +
``GET /api/sessions``:

* ``projects-picker-dark``       — four projects, name + root-session count;
* ``projects-picker-light``      — the same frame in the paper palette;
* ``projects-empty-dark``        — no projects registered: the recent-projects
  hint replaces the bare panel.

Output: ``apps/nini-cli/screenshots/tui-20261212-t440/`` (SVG + PNG).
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

os.environ["NINI_LANG"] = "zh"
os.environ["NINI_SPLASH"] = "0"

from tui_svg import fix_widths  # noqa: E402

SHOTS = Path(__file__).resolve().parents[1] / "screenshots" / "tui-20261212-t440"


def session_row(
    row_id: str, title: str, cwd: str, minutes: int, status: str = "idle"
) -> dict[str, Any]:
    return {
        "id": row_id,
        "title": title,
        "status": status,
        "cwd": cwd,
        "updated_at": f"2026-12-12T{10 - minutes // 60:02d}:{minutes % 60:02d}:00Z",
    }


PROJECTS: list[dict[str, Any]] = [
    {
        "id": "prj_nini",
        "path": "/Users/me/nini",
        "name": "nini",
        "sessions": 12,
        "last_used": "2026-12-12T10:00:00Z",
    },
    {
        "id": "prj_web",
        "path": "/Users/me/nini-web",
        "name": "nini-web",
        "sessions": 4,
        "last_used": "2026-12-12T09:00:00Z",
    },
    {
        "id": "prj_testwow",
        "path": "/Users/me/testwow",
        "name": "testwow",
        "sessions": 7,
        "last_used": "2026-12-11T18:00:00Z",
    },
    {
        "id": "prj_fresh",
        "path": "/Users/me/fresh",
        "name": "fresh",
        "sessions": 0,
        "last_used": None,
    },
]

SESSIONS: list[dict[str, Any]] = [
    session_row("ses_1", "T440 项目选择器", "/Users/me/nini", 2),
    session_row("ses_2", "Sidebar 三段式", "/Users/me/nini", 5),
    session_row("ses_3", "Web 队列与插队", "/Users/me/nini-web", 8),
    session_row("ses_4", "testwow 分组跑批", "/Users/me/testwow", 12),
    session_row("ses_5", "workstation 文档", "/Users/me/workstation", 20),
]


class PickerFake:
    """Just enough protocol for the picker: info / sessions page / projects."""

    def __init__(self, projects: list[dict[str, Any]]) -> None:
        self.projects = [dict(item) for item in projects]

    async def info(self) -> dict[str, Any]:
        capabilities = ["sessions", "projects.list"]
        return {
            "workspace": "/Users/me/nini",
            "protocol": 1,
            "version": "screenshot",
            "capabilities": capabilities,
        }

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(row) for row in SESSIONS[:limit]]

    async def list_projects(self) -> list[dict[str, Any]]:
        return [dict(item) for item in self.projects]

    async def page_sessions(self, limit: int = 30, before: Any = None, **kwargs: Any):
        project = kwargs.get("project")
        if project is None:
            rows = list(SESSIONS)
        else:
            path = (row_project_path(project) or "").rstrip("/")
            rows = [row for row in SESSIONS if str(row["cwd"]).rstrip("/") == path]
        return {
            "items": [dict(row) for row in rows[:limit]],
            "pinned": [],
            "has_more": False,
            "next_before": None,
        }

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {"children": []}

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        return []

    async def aclose(self) -> None:
        return None

    async def events(self, since: int = 0, *, reconnect: bool = True):
        yield {
            "v": 1,
            "seq": 0,
            "ts": "2026-12-12T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/Users/me/nini", "protocol": 1},
        }
        while True:
            await asyncio.sleep(3600)


def row_project_path(project_id: Any) -> str | None:
    for project in PROJECTS:
        if project["id"] == project_id:
            return project["path"]
    return None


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


async def frame(theme: str, projects: list[dict[str, Any]], name: str) -> None:
    os.environ["NINI_THEME"] = theme

    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap

    app = NiniTUIApp(
        client=PickerFake(projects),
        keymap=Keymap.default(),
        flush_interval=0.016,
        splash=False,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        # Same code path both doors use: `Ctrl+X p` and `/project` both call
        # `_run_project_command("")`.
        await app._run_project_command("")
        await pilot.pause()
        write(app, name)


async def main() -> None:
    await frame("dark", PROJECTS, "projects-picker-dark")
    await frame("light", PROJECTS, "projects-picker-light")
    await frame("dark", [], "projects-empty-dark")


if __name__ == "__main__":
    asyncio.run(main())
