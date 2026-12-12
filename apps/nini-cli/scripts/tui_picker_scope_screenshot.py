"""Render the session picker's **scope** to SVG/PNG (T444 evidence).

    uv run python apps/nini-cli/scripts/tui_picker_scope_screenshot.py [zh|en] [suffix]

Two frames of the real app driven through Textual's pilot, against a
project-aware protocol double shaped like the service (``GET /api/projects``,
``GET /api/sessions?project=`` and ``GET /api/sessions/{id}/snapshot``):

* ``picker-all-projects`` — the sidebar is scoped by ``/project`` (status row
  says 项目：nini), yet the switcher lists **every** project and its scope line
  says 全部项目 · 侧栏仍按项目筛选：nini;
* ``picker-picked-project`` — a row from the *other* project was picked: the
  project context moved to it (status row 项目：web), the sidebar lists that
  project and the transcript is the picked session's.

The double is synthetic on purpose (the screenshots show the *mechanism*).
"""

from __future__ import annotations

import asyncio
import os
import subprocess  # noqa: S404 - qlmanage is the documented PNG step
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[3]
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
suffix = sys.argv[2] if len(sys.argv) > 2 else ""
os.environ["NINI_LANG"] = lang
os.environ.setdefault("NINI_THEME", "dark")
# The splash overlay would cover the panel: these frames are about the picker.
os.environ["NINI_SPLASH"] = "0"

from tui_svg import fix_widths  # noqa: E402

SHOTS = Path(__file__).resolve().parents[1] / "screenshots" / "tui-20261212-t444"

NOW = datetime.now(UTC)

PROJECTS = [
    {
        "id": "6a44f17c0000",
        "path": "/Users/example/nini",
        "name": "nini-6a44f17c",
        "remote": "github.com/example/nini",
        "last_used": NOW.isoformat().replace("+00:00", "Z"),
        "sessions": 3,
    },
    {
        "id": "0b12cd340000",
        "path": "/Users/example/web",
        "name": "web-0b12cd34",
        "remote": None,
        "last_used": (NOW - timedelta(hours=3)).isoformat().replace("+00:00", "Z"),
        "sessions": 2,
    },
]

#: (id, title, cwd, minutes ago)
ROWS = [
    ("oc_ses_0001", "TUI 会话切换器补齐全部项目", "/Users/example/nini", 3),
    ("oc_ses_0002", "Web 队列与插队", "/Users/example/web", 25),
    ("oc_ses_0003", "项目过滤与时间线分页", "/Users/example/nini/src", 48),
    ("oc_ses_0004", "移动端会话抽屉对齐", "/Users/example/web", 130),
    ("oc_ses_0005", "relay 断线重连排查", "/Users/example/nini", 1600),
    ("oc_ses_0006", "SQLite 迁移写入 pinned_at", "/Users/example/web", 2900),
]


def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def wire_rows() -> list[dict[str, Any]]:
    return [
        {
            "id": row_id,
            "title": title,
            "status": "idle",
            "model": "deepseek-flash",
            "cwd": cwd,
            "created_at": iso(NOW - timedelta(minutes=minutes + 30)),
            "updated_at": iso(NOW - timedelta(minutes=minutes)),
            "pinned_at": None,
        }
        for row_id, title, cwd, minutes in ROWS
    ]


class ProjectFake:
    """``GET /api/projects`` + project-scoped ``GET /api/sessions`` pages."""

    def __init__(self) -> None:
        self.rows = wire_rows()
        self.project_rows = [dict(item) for item in PROJECTS]
        self.calls: list[dict[str, Any]] = []

    # -- protocol --------------------------------------------------------
    async def info(self) -> dict[str, Any]:
        return {
            "workspace": "/Users/example/nini",
            "protocol": 1,
            "version": "test",
            "capabilities": ["projects.list"],
        }

    async def list_projects(self) -> list[dict[str, Any]]:
        return [dict(item) for item in self.project_rows]

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(row) for row in self.rows[:limit]]

    async def page_sessions(
        self,
        limit: int = 30,
        before: str | None = None,
        *,
        project: str | None = None,
    ) -> dict[str, Any]:
        self.calls.append({"before": before, "project": project})
        rows = self.rows
        if project:
            root = next(
                (str(item["path"]) for item in self.project_rows if item["id"] == project),
                None,
            )
            rows = [row for row in rows if root and str(row["cwd"]).startswith(root)]
        start = 0 if before is None else int(before)
        page = rows[start : start + limit]
        has_more = start + limit < len(rows)
        return {
            "items": [dict(row) for row in page],
            "pinned": [],
            "has_more": has_more,
            "next_before": str(start + limit) if has_more else None,
        }

    async def create_session(self, title: str | None = None, **_kwargs: Any) -> dict[str, Any]:
        return dict(self.rows[0])

    async def delete_session(self, session_id: str) -> None:
        self.rows = [row for row in self.rows if row["id"] != session_id]

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        row = next((item for item in self.rows if item["id"] == session_id), None)
        if row is None:
            raise RuntimeError(f"unknown session {session_id}")
        return {
            "session": dict(row),
            "messages": [
                {
                    "id": "m_user",
                    "session": session_id,
                    "role": "user",
                    "created_at": str(row["updated_at"]),
                    "parts": [
                        {
                            "id": "p_user",
                            "message_id": "m_user",
                            "type": "text",
                            "text": f"{row['title']}：把切换器的范围对齐到这个项目。",
                        }
                    ],
                },
                {
                    "id": "m_agent",
                    "session": session_id,
                    "role": "assistant",
                    "created_at": str(row["updated_at"]),
                    "parts": [
                        {
                            "id": "p_agent",
                            "message_id": "m_agent",
                            "type": "text",
                            "text": "好，侧栏与状态行都跟着会话所属项目走了。",
                        }
                    ],
                },
            ],
            "last_seq": 2,
            "has_more": False,
            "oldest_seq": None,
            "total": 2,
        }

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return await self.snapshot_page(session_id)

    async def messages_page(
        self, session_id: str, limit: int = 50, before: Any = None
    ) -> dict[str, Any]:
        return {"items": [], "has_more": False, "oldest_seq": None}

    async def prompt(self, session_id: str, text: str) -> str:
        return "m_user"

    async def abort(self, session_id: str) -> None:
        return None

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        return None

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
            "ts": "2026-12-03T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/Users/example/nini", "protocol": 1},
        }
        while True:
            await asyncio.sleep(3600)


def write(app: Any, name: str) -> None:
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


async def main() -> None:
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap
    from nini_cli.tui.widgets import SessionsScreen

    fake = ProjectFake()
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()

        # Scope the sidebar exactly like `/project nini-6a44f17c` would.
        await app._set_project_filter(PROJECTS[0])
        await pilot.pause()
        fake.calls.clear()

        # The switcher opens on **every** project, with the scope line saying so.
        app._open_sessions()
        await pilot.pause()
        await asyncio.sleep(0.2)
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, SessionsScreen)
        # The picker's own page one carries no `project` (T444's cursor rule).
        assert fake.calls[-1]["project"] is None, fake.calls[-1]
        write(app, f"picker-all-projects{suffix}")

        # Pick a row from the *other* project: the context follows it.
        screen.select("oc_ses_0002")
        await pilot.pause()
        await asyncio.sleep(0.25)
        await pilot.pause()
        assert app.project_filter_id() == "0b12cd340000", app.project_filter_id()
        assert app.store.active_session == "oc_ses_0002"
        write(app, f"picker-picked-project{suffix}")


if __name__ == "__main__":
    asyncio.run(main())
