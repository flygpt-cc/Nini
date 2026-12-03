"""Render the two lazy-loading states to SVG/PNG (docs evidence).

    uv run python apps/nini-cli/scripts/tui_lazy_screenshot.py [zh|en] [suffix]

Two frames of the real app driven through Textual's pilot with a *paged* protocol
double (the same request shape a real service serves):

* ``tui-lazy-empty``   — startup: sessions listed, nothing opened, main pane is
  the welcome state (no transcript, no snapshot request);
* ``tui-lazy-earlier`` — a long session scrolled to the top of the loaded window:
  the ``↑ 上滚加载更早`` row is visible above the oldest loaded message, and the
  footer says ``已加载 N 条 / 共 M 条``.

The double is synthetic on purpose: the screenshots show the *mechanism*, while
the real-service numbers live in ``tui_lazy_bench.py``.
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

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
suffix = sys.argv[2] if len(sys.argv) > 2 else ""
os.environ["NINI_LANG"] = lang

from tui_svg import fix_widths  # noqa: E402

SHOTS = REPO / "apps" / "nini-cli" / "screenshots"

TOTAL_SESSIONS = 30
TOTAL_MESSAGES = 240
PAGE = 50


def session(index: int) -> dict[str, Any]:
    minute = 59 - index
    return {
        "id": f"ses_{index:03d}",
        "title": (
            "TUI 数据加载生命周期"
            if index == 0
            else f"会话 {index}：把长会话拆成窗口"
        ),
        "status": "idle",
        "model": "deepseek-flash",
        "cwd": "/Users/example/nini",
        "created_at": "2026-12-03T09:00:00Z",
        "updated_at": f"2026-12-03T10:{minute:02d}:00Z",
    }


def history(count: int = TOTAL_MESSAGES) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    for index in range(count):
        mid = f"m{index:03d}"
        if index % 6 == 5:
            parts: list[dict[str, Any]] = [
                {
                    "id": f"t{index:03d}",
                    "message_id": mid,
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "uv run pytest apps/nini-cli -q"},
                        "output": "417 passed in 56.62s",
                        "duration_ms": 420,
                    },
                }
            ]
        else:
            parts = [
                {
                    "id": f"p{index:03d}",
                    "message_id": mid,
                    "type": "text",
                    "text": (
                        f"message {index}: the transcript keeps only the loaded window; "
                        "scrolling up pages in older history, the rest stays on the service."
                    ),
                }
            ]
        messages.append(
            {
                "id": mid,
                "session": "ses_000",
                "role": "user" if index % 2 == 0 else "assistant",
                "created_at": "2026-12-03T10:00:00Z",
                "parts": parts,
            }
        )
    return messages


class PagedFake:
    """The paged subset of the client protocol (snapshot?limit / messages?before)."""

    def __init__(self) -> None:
        self.sessions = [session(index) for index in range(TOTAL_SESSIONS)]
        self.messages = history()

    async def info(self) -> dict[str, Any]:
        return {"workspace": "/Users/example/nini", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(item) for item in self.sessions[:limit]]

    async def create_session(self, title: str | None = None, **_kwargs: Any) -> dict[str, Any]:
        created = session(0)
        created["id"] = "ses_new"
        self.sessions.insert(0, created)
        return dict(created)

    async def delete_session(self, session_id: str) -> None:
        self.sessions = [item for item in self.sessions if item["id"] != session_id]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return await self.snapshot_page(session_id, limit=len(self.messages))

    async def snapshot_page(self, session_id: str, limit: int = PAGE) -> dict[str, Any]:
        current = next((item for item in self.sessions if item["id"] == session_id), None)
        if current is None:
            raise RuntimeError(f"unknown session {session_id}")
        page = self.messages[-limit:]
        start = len(self.messages) - len(page)
        return {
            "session": dict(current),
            "messages": [dict(item) for item in page],
            "last_seq": 4200,
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
            "total": len(self.messages),
        }

    async def messages_page(
        self, session_id: str, limit: int = PAGE, before: Any = None
    ) -> dict[str, Any]:
        end = len(self.messages) if before is None else max(0, int(before) - 1)
        start = max(0, end - limit)
        page = self.messages[start:end]
        return {
            "items": [dict(item) for item in page],
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
            "total": len(self.messages),
        }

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

    fake = PagedFake()
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(104, 30)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        assert app.store.active_session is None, "startup must not open a session"
        assert app.store.cached_sessions() == []
        write(app, f"tui-lazy-empty{suffix}")

        # Open one long session: the newest page is loaded, the view lands at the
        # newest message (footer shows "已加载 50 条 / 共 240 条").
        await app.open_session("ses_000")
        await app.wait_layout()
        await pilot.pause()
        # Scroll to the top of the loaded window: the "load earlier" row leads it
        # and the anchor stays on the first loaded message.
        app.transcript.go_top()
        await asyncio.sleep(0.3)
        await app.wait_for_earlier(timeout=10.0)
        await pilot.pause()
        assert app.transcript.shows_earlier_row, "the top row must say earlier exists"
        write(app, f"tui-lazy-earlier{suffix}")


asyncio.run(main())
