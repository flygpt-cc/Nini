"""Local session index + transcript accumulation for the ACP bridge.

ACP has no portable "read the whole transcript" call (``session/load`` replays
updates, which the bridge does not want to do on a list read), so the bridge keeps
what it has seen. Nini's host is the real transcript store; this local copy exists
only to answer ``messages.list`` / ``snapshot`` while the daemon is talking to the
same bridge process.

The index is a bounded LRU (500 sessions by default): a long-lived bridge must not
grow forever, and the host can always rebuild a cold session from ACP.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass, field

from nini_protocol import Message, Part, Session, SessionStatus, utcnow

MAX_MESSAGES_PER_SESSION = 500
"""Trim the oldest messages once a transcript grows past this (bounded memory)."""


@dataclass
class SessionState:
    """One session's Nini view: metadata plus the messages seen so far."""

    session: Session
    messages: list[Message] = field(default_factory=list)
    running: bool = False

    def touch(self) -> None:
        self.session.updated_at = utcnow()

    def set_status(self, status: SessionStatus) -> None:
        self.session.status = status
        self.touch()

    def add_message(self, message: Message) -> Message:
        self.messages.append(message)
        self.trim()
        return message

    def append_part(self, message: Message, part: Part) -> Part:
        if message.parts is None:
            message.parts = []
        message.parts.append(part)
        return part

    def trim(self, limit: int = MAX_MESSAGES_PER_SESSION) -> None:
        if limit > 0 and len(self.messages) > limit:
            del self.messages[: len(self.messages) - limit]


class TranscriptStore:
    """LRU of :class:`SessionState` keyed by ACP session id."""

    def __init__(self, capacity: int = 500) -> None:
        self.capacity = max(1, int(capacity))
        self._rows: OrderedDict[str, SessionState] = OrderedDict()

    def __len__(self) -> int:
        return len(self._rows)

    def __contains__(self, session_id: object) -> bool:
        return session_id in self._rows

    def put(self, state: SessionState) -> SessionState:
        session_id = state.session.id
        existing = self._rows.pop(session_id, None)
        if existing is not None:
            # Keep the transcript we already accumulated; refresh the metadata.
            existing.session = state.session
            state = existing
        self._rows[session_id] = state
        while len(self._rows) > self.capacity:
            self._rows.popitem(last=False)
        return state

    def get(self, session_id: str) -> SessionState | None:
        state = self._rows.get(session_id)
        if state is not None:
            self._rows.move_to_end(session_id)
        return state

    def peek(self, session_id: str) -> SessionState | None:
        return self._rows.get(session_id)

    def pop(self, session_id: str) -> SessionState | None:
        return self._rows.pop(session_id, None)

    def values(self) -> list[SessionState]:
        """Newest first by ``updated_at`` (matches ``sessions.list``)."""
        return sorted(
            self._rows.values(),
            key=lambda state: (state.session.updated_at, state.session.id),
            reverse=True,
        )


__all__ = ["MAX_MESSAGES_PER_SESSION", "SessionState", "TranscriptStore"]
