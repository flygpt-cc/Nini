"""Headless interaction tests for the Nini TUI (Textual ``run_test`` + pilot)."""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import pytest
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.widgets import (
    CommandPaletteScreen,
    FilesScreen,
    HelpScreen,
    SessionsScreen,
)

pytestmark = pytest.mark.asyncio

SESSION: dict[str, Any] = {
    "id": "ses_1",
    "title": "Today",
    "status": "idle",
    "model": "echo",
    "cwd": "/tmp/nini-ws",
    "created_at": "2026-12-02T09:00:00Z",
    "updated_at": "2026-12-02T10:00:00Z",
}


def text_part(pid: str, mid: str, text: str) -> dict[str, Any]:
    return {"id": pid, "message_id": mid, "type": "text", "text": text}


def history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_old_user",
            "session": "ses_1",
            "role": "user",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [text_part("p_old_user", "m_old_user", "hello from before")],
        },
        {
            "id": "m_old_assistant",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:01Z",
            "parts": [text_part("p_old_assistant", "m_old_assistant", "ready when you are")],
        },
    ]


class FakeClient:
    """Protocol double: queue-driven event stream + recorder for writes."""

    def __init__(
        self,
        *,
        sessions: list[dict[str, Any]] | None = None,
        messages: list[dict[str, Any]] | None = None,
        last_seq: int = 3,
        paired: int = 0,
        auto_reply: bool = True,
        capabilities: list[str] | None = None,
    ) -> None:
        self.sessions = [dict(item) for item in (sessions or [SESSION])]
        self.messages = messages if messages is not None else history()
        self.capabilities = list(capabilities or [])
        self._seq = last_seq
        self._message_no = 0
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.pushed_types: list[str] = []
        self.prompt_delivery_calls: list[tuple[str, str, str]] = []
        #: ADR-0007 fakes: what `prompt_steer` / `prompt_break` answer, and the
        #: message id each accepted delivery is keyed by.
        self.steer_receipt: dict[str, Any] | None = None
        self.break_receipt: dict[str, Any] | None = None
        self.break_text = ""
        self.prompts: list[tuple[str, str]] = []
        self.prompt_queue_calls: list[tuple[str, str]] = []
        self.priority_calls: list[tuple[str, str]] = []
        self.queue_get_calls: list[str] = []
        self.accepted_queue: list[dict[str, Any]] = []
        self.queue_items: list[dict[str, Any]] = []
        self.abort_cleared: list[dict[str, Any]] = []
        self.queue_refuse: str | None = None  # "full" | "busy"
        self.priority_busy = False
        self.queue_delay = 0.0
        self.queue_promote_calls: list[tuple[str, str]] = []
        self.queue_promote_delay = 0.0
        self.queue_remove_calls: list[tuple[str, str]] = []
        self.queue_list_404 = False
        self.queue_remove_404 = False
        self.aborts: list[str] = []
        self.resolved: list[tuple[str, str]] = []
        self.created: list[str | None] = []
        self.created_models: list[str | None] = []
        # R1: the TUI registers the shell's project root, then sends its cwd.
        self.created_cwds: list[str | None] = []
        self.registered: list[str] = []
        self.create_error: Exception | None = None
        self.deleted: list[str] = []
        self.since_calls: list[int] = []
        self.paired = paired
        self.auto_reply = auto_reply
        self.down = False
        # -- paging observability -------------------------------------------
        self.snapshot_calls: list[tuple[str, int]] = []
        self.page_calls: list[tuple[str, int, Any]] = []
        self.snapshot_delay = 0.0
        # A cold-start fetch parked on this gate when set.  A test that wants a
        # deterministic ``still in flight`` state sets it and releases it when
        # it means to — the fetch cannot land before ``gate.set()``, no matter
        # how long the message pump takes to drain (T1204: ``pilot.pause()`` is
        # wall-clock unbounded; a fixed ``snapshot_delay`` is not a gate).
        self.snapshot_gate: asyncio.Event | None = None
        #: The asyncio task that *entered* the cold-start fetch.  A test can
        #: compare it with the message-pump task to prove the request was made
        #: from a worker, not awaited on the pump (T1204).
        self.snapshot_task: asyncio.Task[Any] | None = None
        self.snapshot_fails = False
        self.page_delay = 0.0
        self.page_fails = False

    # -- event helpers ---------------------------------------------------
    def make(self, type_: str, data: dict[str, Any], session: str = "ses_1") -> dict[str, Any]:
        self._seq += 1
        return {
            "v": 1,
            "seq": self._seq,
            "ts": "2026-12-02T10:00:02.000Z",
            "type": type_,
            "session": session,
            "data": data,
        }

    def push(self, *events: dict[str, Any]) -> None:
        for event in events:
            self.pushed_types.append(str(event.get("type") or ""))
            self.queue.put_nowait(event)

    def assistant_stream(
        self,
        chunks: list[str],
        *,
        mid: str = "m_reply",
        pid: str = "p_reply",
        complete: bool = False,
    ) -> list[dict[str, Any]]:
        events = [
            self.make(
                "message.created",
                {"message": {"id": mid, "session": "ses_1", "role": "assistant"}},
            ),
            self.make("part.updated", {"message_id": mid, "part": text_part(pid, mid, "")}),
        ]
        for chunk in chunks:
            events.append(
                self.make("part.delta", {"message_id": mid, "part_id": pid, "delta": chunk})
            )
        if complete:
            events.append(
                self.make(
                    "message.completed",
                    {"message_id": mid, "usage": {"input_tokens": 3, "output_tokens": 7}},
                )
            )
        return events

    # -- protocol --------------------------------------------------------
    async def info(self) -> dict[str, Any]:
        info: dict[str, Any] = {"workspace": "/tmp/nini-ws", "protocol": 1, "version": "test"}
        if self.capabilities:
            info["capabilities"] = list(self.capabilities)
        return info

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [dict(item) for item in self.sessions]

    async def create_session(
        self,
        title: str | None = None,
        *,
        model: str | None = None,
        cwd: str | None = None,
    ) -> dict[str, Any]:
        if self.create_error is not None:
            raise self.create_error
        self.created.append(title)
        self.created_models.append(model)
        self.created_cwds.append(cwd)
        session = {
            "id": f"ses_new{len(self.created)}",
            "title": title or "New session",
            "status": "idle",
            "model": model or "echo",
            "updated_at": "2026-12-02T11:00:00Z",
        }
        self.sessions.insert(0, session)
        return dict(session)

    async def register_workspace(self, path: str) -> dict[str, Any]:
        self.registered.append(path)
        return {"root": {"path": path}}

    async def delete_session(self, session_id: str) -> None:
        self.deleted.append(session_id)
        self.sessions = [item for item in self.sessions if item["id"] != session_id]

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        session = next((item for item in self.sessions if item["id"] == session_id), None)
        if session is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = self.messages if session_id == "ses_1" else []
        return {
            "session": dict(session),
            "messages": [dict(item) for item in messages],
            "last_seq": self._seq,
        }

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        """Paged cold start: the newest ``limit`` messages plus the cursors."""

        self.snapshot_calls.append((session_id, limit))
        self.snapshot_task = asyncio.current_task()
        if self.snapshot_gate is not None:
            await self.snapshot_gate.wait()
        if self.snapshot_delay:
            await asyncio.sleep(self.snapshot_delay)
        if self.snapshot_fails:
            raise RuntimeError("snapshot failed")
        session = next((item for item in self.sessions if item["id"] == session_id), None)
        if session is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = self.messages if session_id == "ses_1" else []
        page = messages[-limit:]
        start = len(messages) - len(page)
        return {
            "session": dict(session),
            "messages": [dict(item) for item in page],
            "last_seq": self._seq,
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
        }

    async def messages_page(
        self, session_id: str, limit: int = 50, before: Any = None
    ) -> dict[str, Any]:
        """One older page, exactly like ``GET /messages?limit=&before=``."""

        self.page_calls.append((session_id, limit, before))
        if self.page_delay:
            await asyncio.sleep(self.page_delay)
        if self.page_fails:
            raise RuntimeError("page failed")
        messages = self.messages if session_id == "ses_1" else []
        end = len(messages) if before is None else max(0, int(before) - 1)
        start = max(0, end - limit)
        page = messages[start:end]
        return {
            "items": [dict(item) for item in page],
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
        }

    async def prompt(self, session_id: str, text: str) -> str:
        self.prompts.append((session_id, text))
        if self.auto_reply:
            self._message_no += 1
            user_mid = f"m_user_{self._message_no}"
            self.push(
                self.make(
                    "message.created",
                    {"message": {"id": user_mid, "session": session_id, "role": "user"}},
                ),
                self.make(
                    "part.updated",
                    {"message_id": user_mid, "part": text_part(f"p_{user_mid}", user_mid, text)},
                ),
            )
            self.push(
                *self.assistant_stream(
                    ["nini ", "echo: ", text],
                    mid=f"m_reply_{self._message_no}",
                    pid=f"p_reply_{self._message_no}",
                    complete=True,
                )
            )
        return "m_user"

    async def prompt_queued(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"queue": true}`` receipt (contract §28)."""

        from nini_client import NiniHTTPError

        self.prompt_queue_calls.append((session_id, text))
        if self.queue_delay:
            await asyncio.sleep(self.queue_delay)
        if self.queue_refuse == "full":
            raise NiniHTTPError(429, '{"code":"queue_full","message":"prompt queue is full"}')
        if self.queue_refuse == "busy":
            raise NiniHTTPError(
                409,
                '{"code":"session_busy","message":"a turn is still running","running_ms":32300}',
            )
        position = len(self.accepted_queue) + 1
        receipt = {
            "queued": True,
            "queue_id": f"q_{position}",
            "position": position,
            "message_id": None,
            "text": text,
        }
        self.accepted_queue.append(dict(receipt))
        self.queue_items.append(
            {"queue_id": f"q_{position}", "position": position, "text": text, "attachments": []}
        )
        return dict(receipt)

    async def prompt_priority(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"priority": true}`` (Alt+Enter)."""

        from nini_client import NiniHTTPError

        self.priority_calls.append((session_id, text))
        if self.queue_refuse == "full":
            raise NiniHTTPError(429, '{"code":"queue_full","message":"prompt queue is full"}')
        if self.queue_refuse == "busy":
            raise NiniHTTPError(409, '{"code":"session_busy","running_ms":1000}')
        if not self.priority_busy:
            return {"message_id": f"m_priority_{len(self.priority_calls)}"}
        receipt = {
            "queued": True,
            "queue_id": f"pq_{len(self.priority_calls)}",
            "position": 1,
            "message_id": None,
            "text": text,
        }
        self.accepted_queue.insert(0, dict(receipt))
        self.queue_items.insert(
            0, {"queue_id": receipt["queue_id"], "position": 1, "text": text, "attachments": []}
        )
        for index, item in enumerate(self.queue_items):
            item["position"] = index + 1
        return dict(receipt)

    async def prompt_steer(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"delivery":"steer"}`` (ADR-0007)."""

        self.prompt_delivery_calls.append((session_id, text, "steer"))
        if self.steer_receipt is not None:
            return dict(self.steer_receipt)
        self._message_no += 1
        mid = f"m_steer_{self._message_no}"
        return {
            "message_id": mid,
            "delivered": "steer",
            "delivery_state": "accepted",
            "turn_id": "m_turn",
        }

    async def prompt_queue_delivery(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"delivery":"queue"}`` (ctrl+x enter)."""

        self.prompt_delivery_calls.append((session_id, text, "queue"))
        receipt = await self.prompt_queued(session_id, text)
        receipt.pop("queue", None)
        receipt["delivery"] = "queue"
        return receipt

    async def prompt_break(self, session_id: str, text: str) -> dict[str, Any]:
        """``POST /prompt {"delivery":"break"}`` (Esc on a running turn)."""

        self.prompt_delivery_calls.append((session_id, text, "break"))
        self.break_text = text
        if self.break_receipt is not None:
            receipt = dict(self.break_receipt)
        else:
            receipt = {
                "aborted": True,
                "message_id": "m_break",
                "queued_next": False,
                "cleared_queue": 0,
                "kept_partial": True,
            }
        # A cooperative server starts the new turn only on the 200 exit; on the
        # 202 exit the message waits for the old turn to retire.
        if not receipt.get("queued_next"):
            self.push(
                self.make("turn.started", {"session": session_id}),
                self.make(
                    "message.created",
                    {
                        "message": {
                            "id": receipt["message_id"],
                            "session": session_id,
                            "role": "user",
                        }
                    },
                ),
            )
        return receipt

    async def queue_list(self, session_id: str) -> list[dict[str, Any]]:
        from nini_client import NiniHTTPError

        self.queue_get_calls.append(session_id)
        if self.queue_list_404:
            raise NiniHTTPError(404, '{"code":"session_not_found"}')
        return [dict(item) for item in self.queue_items]

    async def queue_promote(self, session_id: str, queue_id: str) -> dict[str, Any]:
        self.queue_promote_calls.append((session_id, queue_id))
        if self.queue_promote_delay:
            await asyncio.sleep(self.queue_promote_delay)
        order = [item for item in self.queue_items if item["queue_id"] != queue_id]
        moved = next((item for item in self.queue_items if item["queue_id"] == queue_id), None)
        if moved is not None:
            order.insert(0, moved)
        for index, item in enumerate(order):
            item["position"] = index + 1
        self.queue_items = order
        return {"promoted": True, "items": [dict(item) for item in order]}

    async def queue_remove(self, session_id: str, queue_id: str) -> dict[str, Any]:
        from nini_client import NiniHTTPError

        self.queue_remove_calls.append((session_id, queue_id))
        if self.queue_remove_404:
            raise NiniHTTPError(404, '{"code":"not_found"}')
        self.queue_items = [item for item in self.queue_items if item["queue_id"] != queue_id]
        return {"removed": True}

    async def abort(self, session_id: str) -> dict[str, Any]:
        self.aborts.append(session_id)
        return {"aborted": True, "cleared": [dict(item) for item in self.abort_cleared]}

    async def resolve_permission(
        self, request_id: str, decision: str, *, scope: str = "once"
    ) -> None:
        self.resolved.append((request_id, decision))

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": self.paired}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {
            "children": [
                {"name": "src", "path": "src", "type": "dir", "children": []},
                {"name": "README.md", "path": "README.md", "type": "file"},
            ]
        }

    async def aclose(self) -> None:
        return None

    def events(self, since: int = 0, *, reconnect: bool = True) -> AsyncIterator[dict[str, Any]]:
        return self._events(since)

    async def _events(self, since: int) -> AsyncIterator[dict[str, Any]]:
        self.since_calls.append(since)
        yield {
            "v": 1,
            "seq": 0,
            "ts": "2026-12-02T10:00:00.000Z",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/tmp/nini-ws", "protocol": 1},
        }
        while True:
            if self.down:
                raise RuntimeError("fake socket dropped")
            try:
                event = await asyncio.wait_for(self.queue.get(), 0.02)
            except TimeoutError:
                continue
            yield event


@asynccontextmanager
async def tui(
    client: FakeClient,
    size: tuple[int, int] = (110, 34),
    *,
    open_first: bool = True,
) -> AsyncIterator[Any]:
    from nini_cli.tui.keymap import Keymap

    app = NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=size) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        if open_first and app.store.session_order:
            # Startup itself opens nothing (see test_tui_lazy_load); the many
            # transcript/scroll tests want a session open, so the helper does it.
            await app.open_session(app.store.session_order[0])
            await pilot.pause()
        yield app, pilot


async def settle(pilot: Any, delay: float = 0.15) -> None:
    await asyncio.sleep(delay)
    await pilot.pause()


def transcript_text(app: NiniTUIApp, lines: int = 30) -> str:
    return app.transcript.visible_text(lines)


def sidebar_line(widget: Any, session: int = 0) -> int:
    """First content line of the ``session``-th **session** row (0-based).

    The ledger has section/day headers now, so a fixed ``row * 2`` no longer
    addresses sessions: tests ask the widget's own offset table instead.
    """

    rows = [
        index
        for index, row in enumerate(widget._rows)
        if getattr(row, "kind", "session") == "session"
    ]
    return widget.line_offset(rows[session])


# --------------------------------------------------------------------- startup
async def test_startup_renders_three_zones() -> None:
    fake = FakeClient(paired=2)
    async with tui(fake) as (app, pilot):
        status = app.status_bar.plain_text
        assert "Nini" in status
        assert "/tmp/nini-ws" in status
        assert "echo" in status
        assert "已连接" in status
        assert "seq 3" in status

        assert app.sidebar.titles == ["Today"]
        assert app.sidebar.clients_text == "⌁ 3 客户端（远程 2）"
        assert app.status_bar.region.height == 1
        assert app.sidebar.region.width >= 28

        text = transcript_text(app)
        assert "hello from before" in text
        assert "ready when you are" in text
        assert app.transcript.region.height > 10


# ------------------------------------------------------------------- prompting
async def test_enter_sends_and_streams_reply() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("h", "i")
        await pilot.press("enter")
        await settle(pilot, 0.25)

        assert fake.prompts == [("ses_1", "hi")]
        assert app.prompt.text == ""
        text = transcript_text(app, 40)
        assert "hi" in text
        assert "nini echo: hi" in text


async def test_shift_enter_inserts_newline_without_sending() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("a")
        await pilot.press("shift+enter")
        await pilot.press("b")
        await pilot.pause()
        assert app.prompt.text == "a\nb"
        assert fake.prompts == []


async def test_streaming_deltas_accumulate_incrementally() -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("h", "i", "enter")
        first = fake.assistant_stream(["Hel"])
        fake.push(*first)
        await settle(pilot, 0.12)
        assert "Hel" in transcript_text(app)
        assert "Hello" not in transcript_text(app)

        fake.push(*fake.assistant_stream(["lo"])[2:])  # one more delta, same part id
        await settle(pilot, 0.12)
        assert "Hello" in transcript_text(app)


async def test_tool_card_is_collapsible_and_shows_result() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_tool", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "tool.call",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls -la"},
                },
            ),
        )
        await settle(pilot)
        # One folded `⚙ 1 次工具调用` row by default; open it to read the card.
        app.transcript.expand_all_runs()
        await pilot.pause()
        text = transcript_text(app, 40)
        assert "bash" in text
        assert "ls -la" in text
        assert "running" in text

        fake.push(
            fake.make(
                "tool.result",
                {
                    "message_id": "m_tool",
                    "part_id": "t1",
                    "status": "completed",
                    "output": "line one\nline two\nline three\nline four",
                    "duration_ms": 12,
                },
            )
        )
        await settle(pilot)
        collapsed = transcript_text(app, 40)
        assert "done" in collapsed
        assert "12ms" in collapsed
        # Collapsed cards show three lines and a plain "+N lines" tail.
        assert "line three" in collapsed
        assert "line four" not in collapsed
        assert "+1 lines" in collapsed

        await pilot.press("ctrl+t")
        await settle(pilot, 0.08)
        expanded = transcript_text(app, 60)
        assert "line four" in expanded
        assert "ctrl+t 折叠" in expanded


# ----------------------------------------------------------------- permissions
async def test_permission_y_allows() -> None:
    fake = FakeClient()
    request = {
        "id": "perm_1",
        "session": "ses_1",
        "tool": "bash",
        "title": "Run ls",
        "payload": {"command": "ls"},
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"request": request}))
        await settle(pilot)
        assert app.approval.display is True
        assert app.approval.has_focus
        assert "bash" in app.approval.plain_text

        await pilot.press("y")
        await settle(pilot)
        assert fake.resolved == [("perm_1", "allow")]
        assert app.approval.display is False
        assert app.prompt.has_focus


async def test_permission_n_denies() -> None:
    fake = FakeClient()
    request = {
        "id": "perm_2",
        "session": "ses_1",
        "tool": "edit",
        "payload": {"path": "a.py"},
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"request": request}))
        await settle(pilot)
        await pilot.press("n")
        await settle(pilot)
        assert fake.resolved == [("perm_2", "deny")]
        assert app.approval.display is False


async def test_permission_a_remembers_tool_for_the_session() -> None:
    fake = FakeClient()
    first = {
        "id": "perm_3",
        "session": "ses_1",
        "tool": "bash",
        "payload": {"command": "ls"},
    }
    second = {
        "id": "perm_4",
        "session": "ses_1",
        "tool": "bash",
        "payload": {"command": "pwd"},
    }
    async with tui(fake) as (app, pilot):
        fake.push(fake.make("permission.requested", {"request": first}))
        await settle(pilot)
        await pilot.press("a")
        await settle(pilot)
        assert ("perm_3", "allow") in fake.resolved

        fake.push(fake.make("permission.requested", {"request": second}))
        await settle(pilot)
        assert ("perm_4", "allow") in fake.resolved
        assert app.approval.display is False


# -------------------------------------------------------------------- sessions
async def test_ctrl_n_creates_and_switches_session() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]
        assert app.store.active_session == "ses_new1"
        assert "New session" in app.sidebar.titles


async def test_ctrl_n_registers_root_and_sends_cwd(tmp_path, monkeypatch) -> None:
    """R1: `cd ~/other-repo && nini` must create the session *there*."""
    monkeypatch.setattr("nini_cli.roots.host_root", lambda: tmp_path)
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
    assert fake.registered == [str(tmp_path)]
    assert fake.created_cwds == [os.getcwd()]


async def test_new_session_surfaces_root_not_allowed() -> None:
    """A refused cwd must say "not in a registered project root", not a bare 403."""

    class _RootNotAllowed(Exception):
        code = "root_not_allowed"

    fake = FakeClient()
    fake.create_error = _RootNotAllowed("403 root_not_allowed")
    async with tui(fake) as (app, pilot):
        toasts: list[str] = []
        app._toast = lambda message, **kwargs: toasts.append(message)
        await pilot.press("ctrl+n")
        await settle(pilot, 0.25)
        assert toasts and "不在已登记的项目根内" in toasts[0]
        assert app.store.active_session != "ses_new1"


async def test_slash_new_command_creates_session() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/new")
        await pilot.press("enter")
        await settle(pilot, 0.25)
        assert fake.created == ["New session"]


async def test_sessions_command_opens_picker() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+p")
        await pilot.pause()
        from textual.widgets import Input as _Input

        app.screen.query_one("#palette-query", _Input).value = "session.list"
        await pilot.pause()
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert isinstance(app.screen, SessionsScreen)
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, SessionsScreen)


# --------------------------------------------------------------------- sidebar
async def test_ctrl_b_toggles_sidebar() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        assert app.sidebar.display is True
        await pilot.press("ctrl+b")
        await pilot.pause()
        assert app.sidebar.display is False
        await pilot.press("ctrl+b")
        await pilot.pause()
        assert app.sidebar.display is True


# --------------------------------------------------------------------- palette
async def test_command_palette_filters_and_runs() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+p")
        await pilot.pause()
        assert isinstance(app.screen, CommandPaletteScreen)
        await pilot.press("m", "o")
        await pilot.pause()
        assert app.screen._shown[0].name == "model.list"
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert not isinstance(app.screen, CommandPaletteScreen)
        from nini_cli.tui.widgets import ModelsScreen

        assert isinstance(app.screen, ModelsScreen)
        await pilot.press("escape")
        await pilot.pause()


async def test_slash_opens_inline_command_completion_not_a_modal() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await pilot.pause()
        # The `/` list is docked above the prompt: no modal screen, the draft
        # is intact and the prompt keeps the keyboard.
        assert not isinstance(app.screen, CommandPaletteScreen)
        assert app.file_complete.visible
        assert app.prompt.text == "/"
        assert app.prompt.has_focus


async def test_files_command_opens_tree_and_mcp_explains_itself() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/files")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert isinstance(app.screen, FilesScreen)
        await pilot.press("escape")
        await pilot.pause()

        app.prompt.load_text("/mcp")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        assert "MCP 管理尚未在 TUI 内实现" in transcript_text(app)


async def test_unknown_slash_command_is_a_red_notice_and_keeps_the_draft() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        app.prompt.load_text("/wild")
        await pilot.press("enter")
        await settle(pilot, 0.2)
        # The error is one red line above the input; the draft survives so the
        # typo can be edited instead of retyped.
        assert app.prompt.text == "/wild"
        assert app.prompt_notice.visible
        assert "未知命令 /wild" in str(app.prompt_notice.render())


# ------------------------------------------------------------- reconnect/dedupe
async def test_disconnect_shows_reconnecting_and_replay_dedupes() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        events = fake.assistant_stream(["abc"])
        fake.push(*events)
        await settle(pilot, 0.15)
        assert "abc" in transcript_text(app)

        repeat = list(events) + [
            fake.make(
                "part.delta",
                {"message_id": "m_reply", "part_id": "p_reply", "delta": "def"},
            )
        ]
        fake.down = True
        await settle(pilot, 0.2)
        assert app.connection == "reconnecting"
        assert "重连中" in app.status_bar.plain_text

        fake.down = False
        fake.push(*repeat)
        await settle(pilot, 0.4)
        text = transcript_text(app, 50)
        assert "abcdef" in text
        assert text.count("abc") == 1
        assert app.connection == "connected"


async def test_resync_required_rebuilds_from_snapshot() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        fake.push(*fake.assistant_stream(["temporary"]))
        await settle(pilot, 0.15)
        assert "temporary" in transcript_text(app)

        fake.messages = [
            {
                "id": "m_rebuilt",
                "session": "ses_1",
                "role": "assistant",
                "created_at": "2026-12-02T10:05:00Z",
                "parts": [text_part("p_rebuilt", "m_rebuilt", "rebuilt from snapshot")],
            }
        ]
        fake.push(
            {
                "v": 1,
                "seq": fake._seq + 1,
                "ts": "2026-12-02T10:05:00.000Z",
                "type": "resync.required",
                "session": None,
                "data": {"since": 0, "latest": fake._seq + 1},
            }
        )
        await settle(pilot, 0.3)
        text = transcript_text(app)
        assert "rebuilt from snapshot" in text
        assert "temporary" not in text


async def test_duplicate_seq_frames_do_not_duplicate_text() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        events = fake.assistant_stream(["zzdup"])
        fake.push(*events)
        fake.push(*events)  # same seq: must be dropped
        await settle(pilot, 0.2)
        text = transcript_text(app)
        assert text.count("zzdup") == 1


# ------------------------------------------------------------------------ keys
async def test_question_mark_opens_help_and_escape_closes_it() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("?")
        await pilot.pause()
        assert isinstance(app.screen, HelpScreen)
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, HelpScreen)


async def test_ctrl_c_stops_running_turn() -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.prompt.focus()
        await pilot.press("g", "o", "enter")
        await settle(pilot, 0.15)
        assert app.store.turn_running is True

        await pilot.press("ctrl+c")
        await settle(pilot, 0.2)
        assert fake.aborts == ["ses_1"]
        assert app.store.turn_running is False
        assert "已停止当前回合" in transcript_text(app)


async def test_ctrl_c_on_empty_prompt_exits() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+c")
        await pilot.pause()
        assert app._exiting is True


# ------------------------------------------------------------- large transcript
async def test_thousand_message_session_loads_only_its_newest_page() -> None:
    """A 1000-message session costs one page at open — not the whole archive."""

    messages = [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                text_part(f"p{index}", f"m{index}", f"message {index} " + "lorem ipsum " * 4)
            ],
        }
        for index in range(1000)
    ]
    fake = FakeClient(messages=messages, last_seq=5)
    async with tui(fake) as (app, pilot):
        # No wall clock here.  The property under test is *how much* the open
        # loaded, not how loaded this box happened to be, and the two assertions
        # below are what reject a whole-archive load: inject
        # ``LOAD_EARLIER_PAGE = 10_000`` and ``snapshot_calls`` /
        # ``loaded_count`` go red on their own (T1214).  A startup *budget*
        # already lives in
        # ``test_tui_performance.test_startup_and_echo_stay_within_budget``.
        # Startup sent no snapshot; opening fetched exactly one page of 50, which
        # is the whole transcript in memory (the other 950 stay on the service).
        assert fake.snapshot_calls == [("ses_1", 50)]
        assert app.store.loaded_count("ses_1") == 50
        assert app.store.has_more_older("ses_1") is True
        # ``open_session`` pins to the bottom by calling ``go_bottom`` while the
        # cold layout is still measuring the tail; the pin lands after the
        # background measure and a screen refresh — not inside one
        # ``pilot.pause()`` (T1221: on a loaded box the viewport was still on
        # message 950 here).  Wait for the product's own settled state, then
        # assert the *viewport* (not just store order), so a broken
        # ``go_bottom`` still shows up as a missing newest message.
        await app.wait_scroll()
        assert "message 999" in transcript_text(app, 40)
        assert app.transcript.scroll_offset.y == app.transcript.max_scroll_y
        assert "message 0 " not in transcript_text(app, 40)
        # Only the viewport blocks materialise Strips; the rest are heights.
        assert app.transcript.rendered_lines < app.transcript.total_lines
        assert app.transcript.region.height < 40
