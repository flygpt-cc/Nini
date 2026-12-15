"""Shared protocol doubles and fixtures for the nini-cli test suite.

T886: helpers that used to live in test modules and be imported by bare module
name (sibling test modules acting as helper libraries) now have exactly one
home.  Tests import from here, so no test module is imported twice and no helper
registers fixtures/global side effects on a second import.

T1215: the two drifting ``FakeClient`` copies are merged into one class below.
Its ``snapshot_gate`` defaults to the ``UNARMED`` sentinel and ``snapshot_page``
raises on it: a test that forgets to arm the gate fails loudly instead of
passing "because no gate was installed".  Existing tests that deliberately do
not need a gate pass ``snapshot_gate=NOT_GATED`` explicitly (via ``fake_client``).
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.widgets import ProjectsScreen, SessionList
from nini_protocol import PROTOCOL_VERSION
from textual import events
from textual.widgets import OptionList

UNARMED = object()
"""Sentinel: the test never armed ``snapshot_gate`` — ``snapshot_page`` raises."""

NOT_GATED = object()
"""Explicit opt-out: this test needs no in-flight gate (the old ``None`` meaning)."""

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
        sessions: list[dict[str, Any]] | None = None,
        messages: list[dict[str, Any]] | dict[str, list[dict[str, Any]]] | None = None,
        *,
        last_seq: int = 3,
        paired: int = 0,
        auto_reply: bool | None = None,
        capabilities: list[str] | None = None,
        total: int | None = None,
        legacy_snapshot: bool = False,
        snapshot_gate: Any = UNARMED,
        forbid_whole_snapshot: bool | None = None,
    ) -> None:
        self.sessions = [dict(item) for item in (sessions or [SESSION])]
        # One double for both protocols: a list of messages belongs to `ses_1`
        # (the original TUI tests), a dict maps any session id to its messages
        # (the lazy-paging tests).  The constructor shape used by the lazy tests
        # (`FakeClient(five_sessions(), {"s1": ...})`) keeps working unchanged.
        self._messages_map = (
            {key: [dict(item) for item in value] for key, value in messages.items()}
            if isinstance(messages, dict)
            else None
        )
        self.messages = (
            list(messages)
            if isinstance(messages, list)
            else ([] if messages is not None else history())
        )
        self._lazy_mode = isinstance(messages, dict)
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
        self.auto_reply = (not self._lazy_mode) if auto_reply is None else bool(auto_reply)
        self.down = False
        # -- paging observability -------------------------------------------
        self.info_calls = 0
        self.list_calls: list[int] = []
        self.legacy_snapshots: list[str] = []
        self.snapshot_calls: list[tuple[str, int]] = []
        self.page_calls: list[tuple[str, int, Any]] = []
        self.snapshot_delay = 0.0
        self.total = total
        self.legacy_snapshot = legacy_snapshot
        self.page_failures = 0
        self._forbid_whole_snapshot = (
            self._lazy_mode if forbid_whole_snapshot is None else bool(forbid_whole_snapshot)
        )
        # T1215: a test must *arm* this gate or explicitly opt out (NOT_GATED).
        # An unarmed `None` used to mean "no gate" — a test that forgot to arm
        # it looked like it was exercising the in-flight state while nothing was
        # ever parked.  `UNARMED` is the default; `snapshot_page` raises on it.
        self.snapshot_gate: Any = snapshot_gate
        #: The asyncio task that *entered* the cold-start fetch.  A test can
        #: compare it with the message-pump task to prove the request was made
        #: from a worker, not awaited on the pump (T1204).
        self.snapshot_task: asyncio.Task[Any] | None = None
        self.snapshot_fails = False
        self.page_delay = 0.0
        self.page_fails = False

    def _messages_for(self, session_id: str) -> list[dict[str, Any]]:
        if self._messages_map is not None:
            return self._messages_map.get(session_id, [])
        if isinstance(self.messages, dict):
            return list(self.messages.get(session_id, []))
        if self._lazy_mode:
            return []
        return self.messages if session_id == "ses_1" else []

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
        self.info_calls += 1
        info: dict[str, Any] = {"workspace": "/tmp/nini-ws", "protocol": 1, "version": "test"}
        if self.capabilities:
            info["capabilities"] = list(self.capabilities)
        return info

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        self.list_calls.append(limit)
        return [dict(item) for item in self.sessions[:limit]]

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
        if self._forbid_whole_snapshot:
            self.legacy_snapshots.append(session_id)
            raise AssertionError("the TUI must page, not fetch a whole transcript")
        session = next((item for item in self.sessions if item["id"] == session_id), None)
        if session is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = self._messages_for(session_id)
        return {
            "session": dict(session),
            "messages": [dict(item) for item in messages],
            "last_seq": self._seq,
        }

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        """Paged cold start: the newest ``limit`` messages plus the cursors.

        T1215: ``snapshot_gate`` must be armed (``asyncio.Event``) or explicitly
        disabled (``NOT_GATED``).  The default is ``UNARMED`` and raises here, so
        a test that forgets the gate fails loudly instead of passing with no gate
        at all.  ``legacy_snapshot=True`` and ``total=`` preserve the older
        service shapes the lazy-paging suite pins.
        """

        self.snapshot_calls.append((session_id, limit))
        self.snapshot_task = asyncio.current_task()
        if self.snapshot_gate is UNARMED:
            raise RuntimeError(
                "FakeClient.snapshot_page: this test did not arm snapshot_gate; "
                "set snapshot_gate=asyncio.Event() (or snapshot_gate=NOT_GATED to "
                "explicitly declare that this test does not need a gate)"
            )
        if self.snapshot_gate is not NOT_GATED:
            await self.snapshot_gate.wait()
        if self.snapshot_delay:
            await asyncio.sleep(self.snapshot_delay)
        if self.snapshot_fails:
            raise RuntimeError("snapshot failed")
        session = next((item for item in self.sessions if item["id"] == session_id), None)
        if session is None:
            raise RuntimeError(f"unknown session {session_id}")
        messages = self._messages_for(session_id)
        page = messages if self.legacy_snapshot else messages[-limit:]
        start = len(messages) - len(page)
        payload: dict[str, Any] = {
            "session": dict(session),
            "messages": [dict(item) for item in page],
            "last_seq": self._seq,
        }
        if not self.legacy_snapshot:
            payload["has_more"] = start > 0
            payload["oldest_seq"] = (start + 1) if page else None
        if self.total is not None:
            payload["total"] = self.total
        return payload

    async def messages_page(
        self, session_id: str, limit: int = 50, before: Any = None
    ) -> dict[str, Any]:
        """One older page, exactly like ``GET /messages?limit=&before=``."""

        self.page_calls.append((session_id, limit, before))
        if self.page_delay:
            await asyncio.sleep(self.page_delay)
        if self.page_failures > 0:
            self.page_failures -= 1
            raise RuntimeError("older page failed")
        if self.page_fails:
            raise RuntimeError("page failed")
        messages = self._messages_for(session_id)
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

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        return []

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


def fake_client(*args: Any, **kwargs: Any) -> FakeClient:
    """Construct a ``FakeClient`` with the explicit no-gate opt-out.

    Used by the pre-T1215 tests (and only those): they call ``snapshot_page``
    without relying on it being parked.  New tests that want an in-flight state
    must construct ``FakeClient`` directly and arm ``snapshot_gate``.
    """

    kwargs.setdefault("snapshot_gate", NOT_GATED)
    return FakeClient(*args, **kwargs)


class UngatedFakeClient(FakeClient):
    """Base for existing test subclasses that do not need a snapshot gate."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        kwargs.setdefault("snapshot_gate", NOT_GATED)
        super().__init__(*args, **kwargs)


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


CLI_SESSION: dict[str, Any] = {
    "id": "ses_1",
    "title": "hello",
    "cwd": "/w",
    "model": "m1",
    "status": "idle",
    "created_at": "2026-12-02T04:00:00.000Z",
    "updated_at": "2026-12-02T04:01:00.000Z",
}


def env_for(tmp_path: Path, base: str = "https://svc.test", **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": base,
        # These tests pin the HTTP contract against mocked routes; auto-start
        # itself is covered in tests/test_service_boot.py, never by spawning a
        # real daemon from here.
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def event(
    seq: int,
    type_: str,
    session: str | None = "ses_1",
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "v": 1,
        "seq": seq,
        "ts": "2026-12-02T04:00:00.000Z",
        "type": type_,
        "session": session,
        "data": data or {},
    }


def turn_events(text: str = "nini stub: hello", permission: bool = False) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []

    def add(type_: str, data: dict[str, Any]) -> None:
        events.append(event(len(events) + 1, type_, data=data))

    add("message.created", {"message": {"id": "msg_user", "session": "ses_1", "role": "user"}})
    # The service echoes the user's part; the CLI must not print it a second time.
    add(
        "part.updated",
        {
            "message_id": "msg_user",
            "part": {"id": "prt_user", "message_id": "msg_user", "type": "text", "text": "hi"},
        },
    )
    add("session.updated", {"session": {"id": "ses_1", "status": "running"}})
    add("message.created", {"message": {"id": "msg_a", "session": "ses_1", "role": "assistant"}})
    if permission:
        add(
            "permission.requested",
            {
                "request": {
                    "id": "perm_1",
                    "session": "ses_1",
                    "message_id": "msg_a",
                    "tool": "bash",
                    "title": "ls -la",
                    "payload": {"cmd": "ls -la"},
                }
            },
        )
    add("part.delta", {"message_id": "msg_a", "part_id": "prt_1", "delta": text[:6]})
    add("part.delta", {"message_id": "msg_a", "part_id": "prt_1", "delta": text[6:]})
    add(
        "message.completed",
        {"message_id": "msg_a", "usage": {"input_tokens": 5, "output_tokens": 7}},
    )
    add("session.updated", {"session": {"id": "ses_1", "status": "idle"}})
    return events


def mock_status(respx_mock, base: str) -> None:
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "0.1.0"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={
                "server_id": "srv_1",
                "name": "nini-service",
                "version": "0.1.0",
                "protocol": PROTOCOL_VERSION,
                "workspace": "/w",
                "capabilities": ["sessions"],
            },
        )
    )


def mock_relay_status(respx_mock, base: str, **fields: Any) -> None:
    payload = {
        "enabled": False,
        "connected": False,
        "relay_url": None,
        "machine_id": "mac-1",
        "paired_clients": 0,
    }
    payload.update(fields)
    respx_mock.get(f"{base}/api/relay/status").mock(return_value=httpx.Response(200, json=payload))


def mock_session_run(respx_mock, base: str, prompt_id: str = "msg_user") -> None:
    respx_mock.get(f"{base}/api/sessions/ses_1").mock(
        return_value=httpx.Response(200, json=CLI_SESSION)
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 40})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": prompt_id})
    )


PAGE = 50
"""Page size the app requests for snapshots and older pages."""


def lazy_session(sid: str, *, minutes: int = 0, title: str | None = None) -> dict[str, Any]:
    return {
        "id": sid,
        "title": title or f"session {sid}",
        "status": "idle",
        "model": "echo",
        "cwd": "/tmp/nini-ws",
        "created_at": "2026-12-02T09:00:00Z",
        # Newer first in the sidebar: ``s1`` is the most recent, ``s5`` the oldest.
        "updated_at": f"2026-12-02T10:{60 - minutes:02d}:00Z",
    }


def paged_history(sid: str, count: int) -> list[dict[str, Any]]:
    """``count`` messages with one text part each (distinct, greppable text)."""

    out = []
    for index in range(count):
        mid = f"{sid}_m{index:03d}"
        out.append(
            {
                "id": mid,
                "session": sid,
                "role": "user" if index % 2 == 0 else "assistant",
                "created_at": "2026-12-02T10:00:00Z",
                "parts": [
                    {
                        "id": f"{sid}_p{index:03d}",
                        "message_id": mid,
                        "type": "text",
                        "text": f"{sid} line {index}",
                    }
                ],
            }
        )
    return out


def five_sessions() -> list[dict[str, Any]]:
    return [lazy_session(f"s{index}", minutes=index) for index in range(1, 6)]


PROJECTS: list[dict[str, Any]] = [
    {
        "id": "6a44f17c0000",
        "path": "/Users/me/nini",
        "name": "nini-6a44f17c",
        "remote": "github.com/me/nini",
        "last_used": "2026-12-07T10:00:00Z",
        "sessions": 3,
    },
    {
        "id": "0b12cd340000",
        "path": "/Users/me/web",
        "name": "web-0b12cd34",
        "remote": None,
        "last_used": "2026-12-06T10:00:00Z",
        "sessions": 1,
    },
]


def rows_for(project_id: str, count: int) -> list[dict[str, Any]]:
    # The `cwd` is what the picker's cross-project alignment resolves against
    # (T444): a row files under the project whose root contains it.
    root = "/Users/me/nini" if project_id.startswith("6a44") else "/Users/me/web"
    return [
        {
            "id": f"ses_{project_id}_{index}",
            "title": f"{project_id} 会话 {index}",
            "status": "idle",
            "cwd": root,
            "updated_at": f"2026-12-07T0{index}:00:00Z",
        }
        for index in range(count)
    ]


class NotFound(Exception):
    """Minimal stand-in for ``NiniHTTPError`` (only ``.code`` is read)."""

    def __init__(self, code: str = "project_not_found") -> None:
        super().__init__(code)
        self.code = code
        self.status_code = 404


class ProjectClient(FakeClient):
    """Paged + project-aware protocol double with call recording."""

    def __init__(
        self,
        *,
        projects: list[dict[str, Any]] | None = None,
        capabilities: list[str] | None = None,
    ) -> None:
        self.all_rows = [
            *rows_for("6a44f17c0000", 3),
            *rows_for("0b12cd340000", 1),
        ]
        super().__init__(
            sessions=self.all_rows,
            messages=[],
            last_seq=1,
            capabilities=list(capabilities if capabilities is not None else ["projects.list"]),
            snapshot_gate=NOT_GATED,
        )
        self.project_rows = [dict(item) for item in (projects or PROJECTS)]
        self.page_calls: list[dict[str, Any]] = []
        self.project_calls = 0
        #: A project id whose pages answer ``404 project_not_found``.
        self.vanished: str | None = None

    # -- protocol --------------------------------------------------------
    async def list_projects(self) -> list[dict[str, Any]]:
        self.project_calls += 1
        return [dict(item) for item in self.project_rows]

    async def page_sessions(
        self, limit: int = 30, before: str | None = None, **kwargs: Any
    ) -> dict[str, Any]:
        project = kwargs.get("project")
        # `project_kwarg` distinguishes "sent project=None" from "omitted it" —
        # the unfiltered request must not even carry the parameter.
        self.page_calls.append(
            {
                "limit": limit,
                "before": before,
                "project": project,
                "project_kwarg": "project" in kwargs,
            }
        )
        if project is not None and project == self.vanished:
            raise NotFound()
        rows = [
            row
            for row in self.all_rows
            if (project is None and row["id"].startswith("ses_"))
            or (project is not None and row["id"].startswith(f"ses_{project}_"))
        ]
        return {
            "items": [dict(row) for row in rows[:limit]],
            "pinned": [],
            "has_more": False,
            "next_before": None,
        }


def option_labels(screen: ProjectsScreen) -> list[str]:
    options = screen.query_one("#projects-list", OptionList)
    return [str(option.prompt) for option in options.options]


def long_history(count: int = 200) -> list[dict[str, Any]]:
    return [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [text_part(f"p{index}", f"m{index}", f"line {index} of the transcript")],
        }
        for index in range(count)
    ]


def wheel(widget: Any, *, up: bool, x: int = 6, y: int = 6) -> events.MouseScrollUp:
    cls = events.MouseScrollUp if up else events.MouseScrollDown
    return cls(
        widget=widget,
        x=x,
        y=y,
        delta_x=0,
        delta_y=0,
        button=0,
        shift=False,
        meta=False,
        ctrl=False,
        screen_x=40 + x,
        screen_y=4 + y,
    )


ROOT = "/Users/me/nini"
OTHER = "/Users/me/otherproj"


def iso(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


def wire(
    session_id: str,
    *,
    title: str = "",
    cwd: str = ROOT,
    minutes_ago: int = 0,
    days_ago: int = 0,
    pinned_at: str | None = None,
    at: datetime | None = None,
) -> dict[str, Any]:
    now = at or datetime.now(UTC)
    when = now - timedelta(minutes=minutes_ago, days=days_ago)
    return {
        "id": session_id,
        "title": title or session_id,
        "status": "idle",
        "model": "echo",
        "cwd": cwd,
        "created_at": iso(when),
        "updated_at": iso(when),
        "pinned_at": pinned_at,
    }


def row_ids(widget: SessionList, section: str | None = None) -> list[str]:
    return [
        row.id
        for row in widget._rows
        if row.kind == "session" and (section is None or row.section == section)
    ]


def row_titles(widget: SessionList) -> list[str]:
    return [row.title for row in widget._rows if row.kind == "session"]


class PinnableFake(FakeClient):
    """Advertises contract §32 pin and records (optionally failing) calls."""

    def __init__(self, **kwargs: Any) -> None:
        kwargs.setdefault("snapshot_gate", NOT_GATED)
        super().__init__(**kwargs)
        self.pinned: list[tuple[str, bool]] = []
        self.pin_fails = False

    async def info(self) -> dict[str, Any]:
        return {
            "workspace": "/tmp/nini-ws",
            "protocol": 1,
            "version": "test",
            "capabilities": ["sessions", "sessions.pin"],
        }

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> dict[str, Any]:
        self.pinned.append((session_id, pinned))
        if self.pin_fails:
            raise RuntimeError("pin rejected")
        row = next(item for item in self.sessions if item["id"] == session_id)
        row["pinned_at"] = "2026-12-04T10:00:00Z" if pinned else None
        return dict(row)


class SidebarApp:
    """Run the real app at 120×40 with an explicit project root."""

    def __init__(self, client: FakeClient, *, root: str = ROOT, open_first: bool = True) -> None:
        self.app = NiniTUIApp(
            client=client,
            keymap=Keymap.default(),
            workspace_root=root,
            reconnect_initial=0.05,
            flush_interval=0.02,
        )
        self.open_first = open_first

    async def __aenter__(self) -> tuple[NiniTUIApp, Any]:
        self._ctx = self.app.run_test(size=(120, 40))
        pilot = await self._ctx.__aenter__()
        await self.app.wait_bootstrap()
        await pilot.pause()
        if self.open_first and self.app.store.session_order:
            await self.app.open_session(self.app.store.session_order[0])
            await pilot.pause()
        return self.app, pilot

    async def __aexit__(self, *exc: Any) -> None:
        await self._ctx.__aexit__(*exc)
