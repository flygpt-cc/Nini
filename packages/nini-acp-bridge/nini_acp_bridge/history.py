"""In-memory transcript cache for the ACP bridge — **nothing is written to disk**.

ACP has no "give me the transcript" call: ``session/load`` **replays** the whole
conversation as ``session/update`` notifications. The agent is the only source of
truth for its sessions, so the bridge keeps no durable copy: what it has seen is
held in :class:`TranscriptCache` and answered from there, and a bridge restart
simply replays ``session/load`` again on the first read (a little slower, never
wrong).

Bounds keep the footprint predictable, because a long-lived bridge can open a lot
of sessions: 200 sessions (least-recently-used evicted first), 2000 messages and
4000 parts per session. Going over drops the *oldest* rows and never raises —
this is a cache, not a store.

Page shape matches what the wire already speaks: ``messages.seq`` is the
per-session ordinal (1-based), so ``before=<seq>`` is a plain comparison.

The old ``<state-dir>/transcripts.db`` is **not read and not created** any more.
An existing file from a previous version is left untouched (no migration, no
cleanup): deleting user data is not a bridge's call to make.
"""

from __future__ import annotations

import contextlib
import logging
from collections import OrderedDict
from collections.abc import Mapping
from typing import Any

from nini_protocol import Message, MessageRole, Part, Session

from . import mapping

log = logging.getLogger("nini_acp_bridge.history")

DEFAULT_MESSAGE_PAGE = 200
"""One ``messages.list`` / ``snapshot`` page when the caller does not say."""
MAX_MESSAGE_PAGE = 1000
"""Hard cap per response: a page is never allowed to grow to a whole history."""

MAX_SESSIONS = 200
"""Sessions kept in memory; the least recently used one is evicted first."""
MAX_MESSAGES_PER_SESSION = 2000
"""Newest messages kept per session; older ones are dropped on insert."""
MAX_PARTS_PER_SESSION = 4000
"""Newest parts kept per session (tool output can be very large)."""


def clamp_page(limit: Any, default: int = DEFAULT_MESSAGE_PAGE) -> int:
    """``limit`` → ``1..MAX_MESSAGE_PAGE`` (float/garbage fall back to default)."""
    try:
        value = int(limit)
    except (TypeError, ValueError):
        return default
    return max(1, min(value, MAX_MESSAGE_PAGE))


class _SessionRows:
    """Everything cached for one session: metadata, message windows and parts."""

    __slots__ = (
        "session",
        "loaded",
        "next_seq",
        "messages",
        "seq_of",
        "parts",
        "part_ids",
        "part_order",
        "truncated",
    )

    def __init__(self) -> None:
        self.session: Session | None = None
        self.loaded = False
        self.next_seq = 0
        #: ``seq → Message`` in ascending seq order (dicts keep insertion order).
        self.messages: dict[int, Message] = {}
        #: ``message id → seq`` (idempotent inserts).
        self.seq_of: dict[str, int] = {}
        #: ``part id → Part`` for this session.
        self.parts: dict[str, Part] = {}
        #: ``message id → part ids`` in wire order (the old ``parts.idx``).
        self.part_ids: dict[str, list[str]] = {}
        #: Part ids in insertion order, oldest first (trimming order).
        self.part_order: OrderedDict[str, None] = OrderedDict()
        #: True once ``max_messages`` dropped an older message (T1231): a page
        #: that stops at the oldest kept row is not the start of the transcript.
        self.truncated = False


class TranscriptCache:
    """Bounded, process-local transcript: sessions, messages and parts.

    Same surface as the sqlite store it replaces (``insert_message`` /
    ``upsert_part`` / ``page_messages`` / ``latest`` / …), so the bridge code did
    not have to learn a second API. :meth:`writer` hands out a staging buffer for
    one replay, exactly like the old second sqlite connection did.
    """

    def __init__(
        self,
        *,
        max_sessions: int = MAX_SESSIONS,
        max_messages_per_session: int = MAX_MESSAGES_PER_SESSION,
        max_parts_per_session: int = MAX_PARTS_PER_SESSION,
    ) -> None:
        self.capacity = max(1, int(max_sessions))
        self.max_messages = max(1, int(max_messages_per_session))
        self.max_parts = max(1, int(max_parts_per_session))
        self._rows: OrderedDict[str, _SessionRows] = OrderedDict()
        #: ``message id → session id`` so a Part can find its window.
        self._message_session: dict[str, str] = {}
        #: ``part id → session id`` so ``part(id)`` is O(1).
        self._part_session: dict[str, str] = {}

    def __len__(self) -> int:
        return len(self._rows)

    # ------------------------------------------------------------- lifecycle
    def close(self) -> None:
        """Drop everything: the cache is process-local by design."""
        self.clear()

    def clear(self) -> None:
        self._rows.clear()
        self._message_session.clear()
        self._part_session.clear()

    # --------------------------------------------------------------- batches
    def writer(self) -> TranscriptCache:
        """A staging buffer for one replay (merged into this cache on commit).

        A failed replay rolls back by discarding the buffer, so a half-loaded
        transcript never replaces what a live turn already wrote.
        """
        return _StagingCache(self)

    def begin(self) -> None:  # noqa: D401 - staging begins at construction
        """No-op: the staging buffer is already isolated."""

    def commit(self) -> None:
        """No-op on the main cache; :class:`_StagingCache` overrides it."""

    def rollback(self) -> None:
        """No-op on the main cache; :class:`_StagingCache` overrides it."""

    # --------------------------------------------------------------- sessions
    def upsert_session(self, session: Session) -> None:
        self._write_row(session.id).session = session

    def session(self, session_id: str) -> Session | None:
        rows = self._rows.get(session_id)
        self._touch(session_id)
        if rows is None:
            return None
        return rows.session

    def delete_session(self, session_id: str) -> None:
        rows = self._rows.pop(session_id, None)
        if rows is not None:
            self._forget(rows)

    def is_loaded(self, session_id: str) -> bool:
        rows = self._rows.get(session_id)
        self._touch(session_id)
        return bool(rows is not None and rows.loaded)

    def mark_loaded(self, session_id: str, *, source: str = "session/load") -> None:
        self._write_row(session_id).loaded = True

    # --------------------------------------------------------------- messages
    def has_messages(self, session_id: str) -> bool:
        rows = self._rows.get(session_id)
        self._touch(session_id)
        return bool(rows is not None and rows.messages)

    def count_messages(self, session_id: str) -> int:
        rows = self._rows.get(session_id)
        self._touch(session_id)
        return 0 if rows is None else len(rows.messages)

    def insert_message(self, message: Message) -> int:
        """Append one message and return its 1-based ``seq`` (idempotent by id)."""
        rows = self._write_row(message.session)
        existing = rows.seq_of.get(message.id)
        if existing is not None:
            return existing
        rows.next_seq += 1
        seq = rows.next_seq
        rows.messages[seq] = message
        rows.seq_of[message.id] = seq
        self._message_session[message.id] = message.session
        self._trim_messages(rows)
        return seq

    def page_messages(
        self,
        session_id: str,
        limit: int = DEFAULT_MESSAGE_PAGE,
        before: str | int | None = None,
    ) -> tuple[list[Message], bool, int | None]:
        """One page ending *before* ``before`` (1-based seq or message id).

        Mirrors the old store exactly: the page is the last ``limit`` rows below
        ``before``, oldest-first, and ``has_more`` says whether older rows exist.
        """
        limit = clamp_page(limit)
        rows = self._rows.get(session_id)
        self._touch(session_id)
        if rows is None or not rows.messages:
            return [], False, None
        end = rows.next_seq + 1
        token = str(before).strip() if before is not None else ""
        if token:
            if token.isdigit():
                end = max(0, min(int(token), rows.next_seq + 1))
            else:
                found = rows.seq_of.get(token)
                if found is not None:
                    end = found
        selected = [(seq, message) for seq, message in rows.messages.items() if seq < end][-limit:]
        items = [self._message_of(message) for _seq, message in selected]
        oldest = selected[0][0] if selected else None
        has_more = bool(oldest is not None and oldest > 1)
        return items, has_more, oldest

    def head_dropped(self, session_id: str) -> bool:
        """True once the oldest cached message was trimmed away (T1231)."""
        rows = self._rows.get(session_id)
        return bool(rows is not None and rows.truncated)

    def latest(self, session_id: str, limit: int = DEFAULT_MESSAGE_PAGE) -> list[Message]:
        """The newest ``limit`` messages, oldest-first (``snapshot`` shape)."""
        limit = clamp_page(limit)
        rows = self._rows.get(session_id)
        self._touch(session_id)
        if rows is None or not rows.messages:
            return []
        selected = list(rows.messages.values())[-limit:]
        return [self._message_of(message) for message in selected]

    def _message_of(self, message: Message) -> Message:
        return Message(
            id=message.id,
            session=message.session,
            role=message.role,
            created_at=message.created_at,
            parts=self.message_parts(message.id),
            author=message.author,
        )

    def session_id_of(self, message_id: str) -> str | None:
        return self._message_session.get(message_id)

    # ------------------------------------------------------------------ parts
    def upsert_part(self, part: Part) -> None:
        session_id = self._message_session.get(part.message_id)
        if session_id is None:
            # A part whose message was never inserted (or was already evicted):
            # nothing can read it back, so caching it would only waste memory.
            log.debug("dropping part %s for unknown message %s", part.id, part.message_id)
            return
        rows = self._write_row(session_id)
        if part.id in rows.parts:
            rows.parts[part.id] = part  # in-place update keeps its wire position
            return
        rows.parts[part.id] = part
        rows.part_ids.setdefault(part.message_id, []).append(part.id)
        rows.part_order[part.id] = None
        self._part_session[part.id] = session_id
        self._trim_parts(rows)

    def message_parts(self, message_id: str) -> list[Part]:
        session_id = self._message_session.get(message_id)
        if session_id is None:
            return []
        rows = self._rows.get(session_id)
        if rows is None:
            return []
        return [rows.parts[pid] for pid in rows.part_ids.get(message_id, []) if pid in rows.parts]

    def part(self, part_id: str) -> Part | None:
        session_id = self._part_session.get(part_id)
        if session_id is None:
            return None
        rows = self._rows.get(session_id)
        return None if rows is None else rows.parts.get(part_id)

    # ---------------------------------------------------------------- internal
    def _write_row(self, session_id: str) -> _SessionRows:
        rows = self._rows.get(session_id)
        if rows is None:
            rows = _SessionRows()
            self._rows[session_id] = rows
            self._evict_sessions()
        else:
            self._rows.move_to_end(session_id)
        return rows

    def _touch(self, session_id: str) -> None:
        if session_id in self._rows:
            self._rows.move_to_end(session_id)

    def _evict_sessions(self) -> None:
        while len(self._rows) > self.capacity:
            _session_id, rows = self._rows.popitem(last=False)
            self._forget(rows)

    def _forget(self, rows: _SessionRows) -> None:
        for message_id in rows.seq_of:
            self._message_session.pop(message_id, None)
        for part_id in rows.part_order:
            self._part_session.pop(part_id, None)
        rows.messages.clear()
        rows.seq_of.clear()
        rows.parts.clear()
        rows.part_ids.clear()
        rows.part_order.clear()

    def _trim_messages(self, rows: _SessionRows) -> None:
        if len(rows.messages) > self.max_messages:
            rows.truncated = True
        while len(rows.messages) > self.max_messages:
            # Seqs are inserted in ascending order, so the first key is the oldest.
            seq = next(iter(rows.messages))
            message = rows.messages.pop(seq)
            rows.seq_of.pop(message.id, None)
            self._message_session.pop(message.id, None)
            for part_id in rows.part_ids.pop(message.id, []):
                rows.parts.pop(part_id, None)
                rows.part_order.pop(part_id, None)
                self._part_session.pop(part_id, None)

    def _trim_parts(self, rows: _SessionRows) -> None:
        while len(rows.part_order) > self.max_parts:
            part_id, _ = rows.part_order.popitem(last=False)
            part = rows.parts.pop(part_id, None)
            self._part_session.pop(part_id, None)
            if part is None:
                continue
            ids = rows.part_ids.get(part.message_id)
            if ids:
                with contextlib.suppress(ValueError):
                    ids.remove(part_id)
                if not ids:
                    rows.part_ids.pop(part.message_id, None)


class _StagingCache(TranscriptCache):
    """:meth:`TranscriptCache.writer`'s replay buffer."""

    def __init__(self, parent: TranscriptCache) -> None:
        super().__init__(
            max_sessions=parent.capacity,
            max_messages_per_session=parent.max_messages,
            max_parts_per_session=parent.max_parts,
        )
        self._parent = parent

    def close(self) -> None:  # never closes/drops the parent on shutdown
        self.clear()

    def commit(self) -> None:
        parent = self._parent
        for session_id in list(self._rows):
            rows = self._rows[session_id]
            old = parent._rows.pop(session_id, None)
            if old is not None:
                parent._forget(old)
            parent._rows[session_id] = rows
            for message_id in rows.seq_of:
                parent._message_session[message_id] = session_id
            for part_id in rows.part_order:
                parent._part_session[part_id] = session_id
        self.clear()
        parent._evict_sessions()

    def rollback(self) -> None:
        self.clear()


class ReplayRecorder:
    """Turn ACP ``session/update`` replay frames into cached messages/parts.

    No events are emitted: the host reads history through ``messages.list`` /
    ``snapshot``, and streaming thousands of WS events for a cold history would
    double-render against that snapshot.
    """

    def __init__(self, db: TranscriptCache, session_id: str) -> None:
        self.db = db
        self.session_id = session_id
        self._current: str | None = None
        self._synthetic = 0

    # -------------------------------------------------------------- dispatch
    def feed(self, update: Mapping[str, Any]) -> None:
        kind = mapping.update_kind(update)
        if kind == "user_message_chunk":
            self._chunk(update, "user", "text")
        elif kind == "agent_message_chunk":
            self._chunk(update, "assistant", "text")
        elif kind == "agent_thought_chunk":
            self._chunk(update, "assistant", "reasoning")
        elif kind in ("tool_call", "tool_call_update"):
            self._tool(update)
        elif kind == "plan":
            self._plan(update)
        # usage_update / available_commands_update / unknown: not history

    # ---------------------------------------------------------------- helpers
    def _message(self, update: Mapping[str, Any], role: str) -> str:
        message_id = mapping.message_id_of(update)
        if message_id is None:
            if self._current is not None and role == "user":
                # keep multi-chunk user messages on one row
                return self._current
            self._synthetic += 1
            message_id = f"msg_hist_{self._synthetic}"
            self.db.insert_message(
                Message(id=message_id, session=self.session_id, role=MessageRole(role))
            )
            self._current = message_id
            return message_id
        if message_id != self._current:
            self.db.insert_message(
                Message(id=message_id, session=self.session_id, role=MessageRole(role))
            )
            self._current = message_id
        return message_id

    def _chunk(self, update: Mapping[str, Any], role: str, part_type: str) -> None:
        text = mapping.text_of_content(update.get("content"))
        if not text:
            return
        message_id = self._message(update, role)
        part_id = f"prt_{message_id}_{part_type}"
        part = self.db.part(part_id)
        if part is None:
            part = Part(id=part_id, message_id=message_id, type=part_type, text="")
        part.text = (part.text or "") + text
        self.db.upsert_part(part)

    def _tool(self, update: Mapping[str, Any]) -> None:
        tool_call_id = mapping.tool_call_id_of(update) or f"hist_tool_{self._synthetic}"
        message_id = mapping.message_id_of(update) or self._current
        if message_id is None:
            message_id = self._message({}, "assistant")
        part_id = f"prt_tool_{tool_call_id}"
        part = self.db.part(part_id)
        status = mapping.tool_status_of(update)
        if part is None:
            part = Part(
                id=part_id,
                message_id=message_id,
                type="tool",
                tool=mapping.tool_name_of(update),
                state={"status": status, "input": mapping.tool_input_of(update)},
            )
        state = dict(part.state or {})
        state["status"] = status
        if mapping.tool_input_of(update):
            state["input"] = mapping.tool_input_of(update)
        output = mapping.tool_output_of(update)
        if output is not None and status in ("completed", "failed"):
            state["output"] = output
        part.state = state
        self.db.upsert_part(part)

    def _plan(self, update: Mapping[str, Any]) -> None:
        text = mapping.plan_text(update)
        if not text:
            return
        message_id = mapping.message_id_of(update) or self._current
        if message_id is None:
            message_id = self._message({}, "assistant")
        part_id = f"prt_{message_id}_plan"
        part = self.db.part(part_id)
        if part is None:
            part = Part(id=part_id, message_id=message_id, type="text", text="")
        part.text = text
        self.db.upsert_part(part)


__all__ = [
    "DEFAULT_MESSAGE_PAGE",
    "MAX_MESSAGE_PAGE",
    "MAX_MESSAGES_PER_SESSION",
    "MAX_PARTS_PER_SESSION",
    "MAX_SESSIONS",
    "ReplayRecorder",
    "TranscriptCache",
    "clamp_page",
]
