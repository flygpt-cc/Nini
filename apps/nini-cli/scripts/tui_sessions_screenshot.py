"""Render the session-picker timeline to SVG/PNG (docs evidence).

    uv run python apps/nini-cli/scripts/tui_sessions_screenshot.py [zh|en] [suffix]

Two frames of the real app driven through Textual's pilot, against a *paged*
protocol double shaped exactly like ``GET /api/sessions`` (contract §27 + §32):

* ``sessions-full``   — 300+ sessions, two pinned rows on top, day groups
  (今天 / 昨天 / dates) and the ``加载更早…`` row at the bottom;
* ``sessions-search`` — the search box filtering the loaded rows (title /
  project / id), with the empty page worth of matches.

The double is synthetic on purpose (the screenshots show the *mechanism*): the
archive lives on the service and the panel only ever paints the loaded pages.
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

SHOTS = Path(__file__).resolve().parents[1] / "screenshots"

TOTAL = 320
PAGE = 30

PROJECTS = ("nini", "nini-web", "testwow", "workstation")
TITLES = (
    "Web 队列与插队",
    "TUI 会话列表改成时间线",
    "N93 置顶与日分组",
    "把长会话拆成窗口",
    "relay 断线重连排查",
    "工具卡片折叠与展开",
    "SQLite 迁移 写入 pinned_at",
    "移动端会话抽屉对齐",
    "草稿箱与输入历史",
    "E2E 截图脚本整理",
)


def now() -> datetime:
    return datetime.now(UTC)


def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def rows() -> list[dict[str, Any]]:
    """320 sessions: 2 pinned, then today / yesterday / older days.

    The first two frames exist to show the *labels* (`置顶` / `今天` / `昨天` /
    a date), so the first timeline page is packed onto today and yesterday; the
    archive behind it (320 rows) is what paging walks.
    """

    base = now()
    result: list[dict[str, Any]] = []
    for index in range(TOTAL):
        if index < 2:
            moment = base - timedelta(minutes=4 + index * 6)  # pinned (today)
        elif index < 8:
            moment = base - timedelta(minutes=18 + (index - 2) * 11)  # today
        elif index < 14:
            moment = base - timedelta(days=1, minutes=20 + (index - 8) * 13)  # yesterday
        else:
            offset = index - 14
            days = 2 + offset // 22
            moment = (base - timedelta(days=days)).replace(
                hour=9 + offset % 11, minute=(offset * 7) % 60, second=0, microsecond=0
            )
        result.append(
            {
                "id": f"oc_ses_{index:04d}",
                "title": f"{TITLES[index % len(TITLES)]} · {index:03d}",
                "status": "running" if index == 0 else "idle",
                "model": "deepseek-flash",
                "cwd": f"/Users/example/{PROJECTS[index % len(PROJECTS)]}",
                "created_at": iso(moment - timedelta(hours=2)),
                "updated_at": iso(moment),
                "pinned_at": iso(base - timedelta(hours=6 - index * 2)) if index < 2 else None,
            }
        )
    return result


class TimelineFake:
    """``GET /api/sessions`` with keyset paging + the §32 pin block."""

    def __init__(self) -> None:
        self.all_rows = rows()
        self.timeline_rows = [row for row in self.all_rows if not row.get("pinned_at")]
        self.pin_block = [row for row in self.all_rows if row.get("pinned_at")]
        self.calls: list[str | None] = []

    # -- protocol --------------------------------------------------------
    async def info(self) -> dict[str, Any]:
        return {"workspace": "/Users/example/nini", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(row) for row in self.timeline_rows[:limit]]

    async def page_sessions(
        self, limit: int = PAGE, before: str | None = None
    ) -> dict[str, Any]:
        self.calls.append(before)
        start = 0 if before is None else int(before)
        items = [dict(row) for row in self.timeline_rows[start : start + limit]]
        has_more = start + limit < len(self.timeline_rows)
        return {
            "items": items,
            "pinned": [dict(row) for row in self.pin_block],
            "has_more": has_more,
            "next_before": str(start + limit) if has_more else None,
        }

    async def create_session(self, title: str | None = None, **_kwargs: Any) -> dict[str, Any]:
        return dict(self.timeline_rows[0])

    async def delete_session(self, session_id: str) -> None:
        self.timeline_rows = [row for row in self.timeline_rows if row["id"] != session_id]

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        row = next((item for item in self.all_rows if item["id"] == session_id), None)
        if row is None:
            raise RuntimeError(f"unknown session {session_id}")
        return {
            "session": dict(row),
            "messages": [],
            "last_seq": 1,
            "has_more": False,
            "oldest_seq": None,
            "total": 0,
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
    from textual.widgets import Input

    fake = TimelineFake()
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(104, 32)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        # The panel opens on the startup page; one "load older" page is fetched
        # so the frame shows both a filled screen and the paging row.
        app._open_sessions()
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, SessionsScreen)
        await screen._load_more(for_search=False)
        await pilot.pause()
        write(app, f"sessions-full{suffix}")

        # Search over the loaded rows: "nini-web" matches the project badge.
        screen.query_one("#sessions-query", Input).value = "nini-web"
        await pilot.pause()
        write(app, f"sessions-search{suffix}")


if __name__ == "__main__":
    asyncio.run(main())
