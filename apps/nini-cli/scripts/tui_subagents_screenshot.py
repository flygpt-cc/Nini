"""Render the session picker's subagent folding to SVG/PNG (N140 evidence).

    uv run python apps/nini-cli/scripts/tui_subagents_screenshot.py [zh|en] [suffix]

Three frames of the real app driven through Textual's pilot against a protocol
double shaped like ``GET /api/sessions`` + ``/children``:

* ``subagents-tui-collapsed`` — parents carry the ``↳ N`` badge (one running),
  a pinned subagent sits in the pin block with its own ``↳`` mark;
* ``subagents-tui-expanded`` — the highlighted parent is open: its children are
  indented under it, with the ``… 查看全部`` row behind the five inline rows;
* ``subagents-tui-child``    — a child opened **read-only**: the breadcrumb
  banner sits above the transcript and the prompt says it is read-only.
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
os.environ["NINI_SPLASH"] = "0"

from tui_svg import fix_widths  # noqa: E402

SHOTS = Path(__file__).resolve().parents[1] / "screenshots"
PAGE = 30

PARENT_ID = "oc_ses_subagents"
PINNED_CHILD = "oc_ses_pin_child"
CHILD_PREFIX = "oc_ses_child_"


def now() -> datetime:
    return datetime.now(UTC)


def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def child_info(
    cid: str, label: str, status: str, tools: int, *, running: bool = False
) -> dict[str, Any]:
    base = now()
    return {
        "id": cid,
        "label": label,
        "status": status,
        "tool_calls": tools,
        "tokens": tools * 640,
        "started_at": iso(base - timedelta(minutes=12 if running else 22)),
        "finished_at": None if running else iso(base - timedelta(minutes=17)),
    }


def summary_of(children: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "total": len(children),
        "running": sum(1 for item in children if item["status"] == "running"),
        "descendants": len(children),
        "children": children,
    }


def sessions() -> list[dict[str, Any]]:
    base = now()
    six = [
        child_info(f"{CHILD_PREFIX}explore", "explore", "running", 14, running=True),
        child_info(f"{CHILD_PREFIX}plan", "plan", "running", 6, running=True),
        child_info(f"{CHILD_PREFIX}review", "review", "done", 11),
        child_info(f"{CHILD_PREFIX}test", "test", "done", 23),
        child_info(f"{CHILD_PREFIX}docs", "docs", "done", 3),
        child_info(f"{CHILD_PREFIX}ship", "ship", "queued", 0),
    ]
    two = [
        child_info(f"{CHILD_PREFIX}web", "explore", "done", 8),
        child_info(f"{CHILD_PREFIX}app", "review", "done", 5),
    ]
    rows: list[dict[str, Any]] = [
        {
            "id": PARENT_ID,
            "title": "把子代理折叠推广到各端 · TUI 收尾",
            "status": "running",
            "model": "deepseek-flash",
            "cwd": "/Users/example/nini",
            "created_at": iso(base - timedelta(hours=3)),
            "updated_at": iso(base - timedelta(minutes=2)),
            "pinned_at": None,
            "parent_id": None,
            "kind": "root",
            "label": None,
            "subagent_summary": summary_of(six),
        },
        {
            "id": PINNED_CHILD,
            "title": "explore · 调研各端折叠实现",
            "status": "idle",
            "model": "deepseek-flash",
            "cwd": "/Users/example/nini",
            "created_at": iso(base - timedelta(hours=2)),
            "updated_at": iso(base - timedelta(minutes=9)),
            "pinned_at": iso(base - timedelta(minutes=6)),
            "parent_id": PARENT_ID,
            "kind": "subagent",
            "label": "explore",
            "subagent_summary": None,
        },
        {
            "id": "oc_ses_mobile",
            "title": "移动端会话抽屉对齐",
            "status": "idle",
            "model": "deepseek-flash",
            "cwd": "/Users/example/nini-web",
            "created_at": iso(base - timedelta(hours=5)),
            "updated_at": iso(base - timedelta(minutes=24)),
            "pinned_at": None,
            "parent_id": None,
            "kind": "root",
            "label": None,
            "subagent_summary": summary_of(two),
        },
    ]
    titles = (
        "TUI 会话列表改成时间线",
        "relay 断线重连排查",
        "工具卡片折叠与展开",
        "N139 置顶与日分组",
        "SQLite 迁移写入 pinned_at",
        "E2E 截图脚本整理",
    )
    for index, title in enumerate(titles):
        moment = base - timedelta(minutes=40 + index * 23)
        rows.append(
            {
                "id": f"oc_ses_plain{index}",
                "title": title,
                "status": "idle",
                "model": "deepseek-flash",
                "cwd": f"/Users/example/{('testwow', 'nini', 'workstation')[index % 3]}",
                "created_at": iso(moment - timedelta(hours=2)),
                "updated_at": iso(moment),
                "pinned_at": None,
                "parent_id": None,
                "kind": "root",
                "label": None,
                "subagent_summary": None,
            }
        )
    # Yesterday, so the frame also shows a day group under the fold.
    rows.append(
        {
            "id": "oc_ses_yesterday",
            "title": "昨日 · 子代理只读面板草案",
            "status": "idle",
            "model": "deepseek-flash",
            "cwd": "/Users/example/nini",
            "created_at": iso(base - timedelta(days=1, hours=2)),
            "updated_at": iso(base - timedelta(days=1, minutes=30)),
            "pinned_at": None,
            "parent_id": None,
            "kind": "root",
            "label": None,
            "subagent_summary": None,
        }
    )
    return rows


def child_transcript(session_id: str) -> list[dict[str, Any]]:
    label = session_id.removeprefix(CHILD_PREFIX).replace("_", " ")

    def msg(mid: str, role: str, text: str, minute: int, kind: str = "text") -> dict[str, Any]:
        part: dict[str, Any] = {
            "id": f"p_{mid}",
            "message_id": mid,
            "type": kind,
            "text": text,
        }
        if kind == "tool":
            part = {
                "id": f"p_{mid}",
                "message_id": mid,
                "type": "tool",
                "tool_name": "read",
                "status": "completed",
                "duration_ms": 320,
                "output": text,
                "tool_input": {"path": "apps/nini-cli/nini_cli/tui/widgets.py"},
            }
        return {
            "id": mid,
            "session": session_id,
            "role": role,
            "created_at": iso(now() - timedelta(minutes=12 - minute)),
            "parts": [part],
        }

    return [
        msg("m_u1", "user", f"你负责 {label}：读一下 TUI 折叠的现状，给出最小改动方案。", 0),
        msg(
            "m_a1",
            "assistant",
            "已定位会话面板：SessionData 还没有 parent_id / subagent_summary，"
            "SessionsScreen 只画时间线根行。最小改动是在模型层补字段、在面板里做展开。",
            2,
        ),
        msg("m_t1", "tool", "widgets.py:2779 SessionsScreen", 4, kind="tool"),
        msg(
            "m_a2",
            "assistant",
            "结论：折叠只影响时间线；置顶里的子代理仍然显示并带 ↳；打开子会话走只读视图。",
            6,
        ),
    ]


class SubagentFake:
    """``/api/sessions`` (+ pinned, paging) and ``/api/sessions/{id}/children``."""

    def __init__(self) -> None:
        self.all_rows = sessions()
        # The service filters children out of the paged `items` (contract §27).
        self.timeline_rows = [
            row for row in self.all_rows if not row.get("parent_id") and not row.get("pinned_at")
        ]
        self.pin_block = [row for row in self.all_rows if row.get("pinned_at")]
        self.children = {
            PARENT_ID: [
                item for item in self.all_rows[0]["subagent_summary"]["children"]
            ],
            "oc_ses_mobile": [
                item for item in self.all_rows[2]["subagent_summary"]["children"]
            ],
        }
        self.child_calls: list[str] = []

    async def info(self) -> dict[str, Any]:
        return {"workspace": "/Users/example/nini", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(row) for row in self.timeline_rows[:limit]]

    async def page_sessions(self, limit: int = PAGE, before: str | None = None) -> dict[str, Any]:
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
        return None

    async def session_children(self, session_id: str) -> list[dict[str, Any]]:
        self.child_calls.append(session_id)
        return [dict(item) for item in self.children.get(session_id, [])]

    def _row(self, session_id: str) -> dict[str, Any] | None:
        for row in self.all_rows:
            if row["id"] == session_id:
                return row
        if session_id.startswith(CHILD_PREFIX):
            label = session_id.removeprefix(CHILD_PREFIX)
            return {
                "id": session_id,
                "title": f"{label} · 子会话",
                "status": "idle",
                "model": "deepseek-flash",
                "cwd": "/Users/example/nini",
                "created_at": iso(now() - timedelta(minutes=20)),
                "updated_at": iso(now() - timedelta(minutes=10)),
                "pinned_at": None,
                "parent_id": PARENT_ID,
                "kind": "subagent",
                "label": label,
                "subagent_summary": None,
            }
        return None

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        row = self._row(session_id)
        if row is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = child_transcript(session_id) if session_id.startswith(CHILD_PREFIX) else []
        return {
            "session": dict(row),
            "messages": messages,
            "last_seq": 1,
            "has_more": False,
            "oldest_seq": None,
            "total": len(messages),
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
    from nini_cli.tui.widgets import SessionsScreen, TimelineOptionList

    fake = SubagentFake()
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(104, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()

        app._open_sessions()
        await pilot.pause()
        screen = app.screen
        assert isinstance(screen, SessionsScreen)
        write(app, f"subagents-tui-collapsed{suffix}")

        # Highlight the parent and open its children (six → five inline + more).
        options = screen.query_one("#sessions-list", TimelineOptionList)
        for position in range(options.option_count):
            if str(getattr(options.get_option_at_index(position), "id", "") or "") == PARENT_ID:
                options.highlighted = position
                break
        screen.action_expand()
        await pilot.pause()
        if PARENT_ID not in screen._children:
            await screen._load_children(PARENT_ID)
            await pilot.pause()
        write(app, f"subagents-tui-expanded{suffix}")

        # Open the first child read-only.
        screen.select(f"{CHILD_PREFIX}explore")
        await pilot.pause()
        await asyncio.sleep(0.2)
        await pilot.pause()
        write(app, f"subagents-tui-child{suffix}")


if __name__ == "__main__":
    asyncio.run(main())
