"""Print the 120×40 sidebar's three blocks as plain text (docs evidence).

    uv run python apps/nini-cli/scripts/tui_sidebar_snapshot.py [zh|en]

The double shapes the service the way the sidebar consumes it: a project root
(``/Users/me/nini``) with two sessions inside it, one pinned session elsewhere,
and two timeline rows (today / yesterday).  Output is the sidebar's own
``render_line`` text, row by row, so what you read is what the compositor paints.
"""

from __future__ import annotations

import asyncio
import os
import sys
from datetime import UTC, datetime, timedelta
from typing import Any

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang
os.environ.setdefault("NINI_THEME", "dark")
os.environ["NINI_SPLASH"] = "0"

from nini_cli.tui.app import NiniTUIApp  # noqa: E402
from nini_cli.tui.keymap import Keymap  # noqa: E402
from nini_cli.tui.widgets import SessionList  # noqa: E402

ROOT = os.path.expanduser("~/nini")
OTHER = "/Users/me/otherproj"


def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def rows() -> list[dict[str, Any]]:
    now = datetime.now(UTC)
    return [
        {
            "id": "ses_current_a",
            "title": "修 sidebar 三段式",
            "status": "running",
            "model": "echo",
            "cwd": ROOT,
            "created_at": iso(now - timedelta(minutes=40)),
            "updated_at": iso(now - timedelta(minutes=2)),
        },
        {
            "id": "ses_current_b",
            "title": "上下文预算修复",
            "status": "idle",
            "model": "echo",
            "cwd": ROOT + "/docs",
            "created_at": iso(now - timedelta(hours=3)),
            "updated_at": iso(now - timedelta(hours=2)),
        },
        {
            "id": "ses_pinned",
            "title": "relay 断线排查",
            "status": "idle",
            "model": "echo",
            "cwd": OTHER,
            "created_at": iso(now - timedelta(hours=5)),
            "updated_at": iso(now - timedelta(hours=4)),
            "pinned_at": iso(now - timedelta(hours=1)),
        },
        *[
            {
                "id": f"ses_current_{suffix}",
                "title": title,
                "status": "idle",
                "model": "echo",
                "cwd": ROOT,
                "created_at": iso(now - timedelta(days=2, minutes=index)),
                "updated_at": iso(now - timedelta(days=2, minutes=index)),
            }
            for suffix, title, index in (
                ("c", "工具卡折叠与展开", 30),
                ("d", "SQLite 迁移写入 pinned_at", 90),
                ("e", "移动端会话抽屉对齐", 150),
            )
        ],
        {
            "id": "ses_today",
            "title": "nini 远程控制三端架构",
            "status": "idle",
            "model": "echo",
            "cwd": OTHER,
            "created_at": iso(now - timedelta(hours=6)),
            "updated_at": iso(now - timedelta(hours=5)),
        },
        {
            "id": "ses_yesterday",
            "title": "Fav-boundary-1.3 克隆",
            "status": "idle",
            "model": "echo",
            "cwd": OTHER,
            "created_at": iso(now - timedelta(days=1, hours=3)),
            "updated_at": iso(now - timedelta(days=1, hours=2)),
        },
    ]


class SnapshotClient:
    def __init__(self) -> None:
        self.sessions = rows()

    async def info(self) -> dict[str, Any]:
        return {"workspace": ROOT, "protocol": 1, "version": "snapshot"}

    async def page_sessions(self, limit: int = 30, before: str | None = None) -> dict[str, Any]:
        return {"pinned": [], "items": [dict(row) for row in self.sessions], "has_more": False}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(row) for row in self.sessions]

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        row = next(item for item in self.sessions if item["id"] == session_id)
        return {"session": dict(row), "messages": [], "last_seq": 0}

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 1}

    async def aclose(self) -> None:
        return None

    async def _events(self):
        yield {
            "v": 1,
            "seq": 0,
            "ts": iso(datetime.now(UTC)),
            "type": "server.hello",
            "session": None,
            "data": {"workspace": ROOT, "protocol": 1},
        }
        while True:
            await asyncio.sleep(3600)

    def events(self, since: int = 0, *, reconnect: bool = True):
        return self._events()


async def main() -> None:
    app = NiniTUIApp(
        client=SnapshotClient(),
        keymap=Keymap.default(),
        workspace_root=ROOT,
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=(120, 40)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        await app.open_session("ses_current_a")
        await pilot.pause()
        widget = app.query_one(SessionList)
        width = widget.size.width
        from rich.cells import cell_len

        for y in range(widget.size.height):
            line = widget.render_line(y).text.rstrip()
            if not line:
                continue
            pad = " " * max(0, width - cell_len(line))
            print(f"│{line}{pad}│")
        print("-" * (width + 2))
        print(f"footer: {app.sidebar.footer_text}")
        print(f"rows={len(widget._rows)} cursor={widget.cursor}")


asyncio.run(main())
