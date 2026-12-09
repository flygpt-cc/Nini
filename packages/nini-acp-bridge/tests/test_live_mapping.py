"""opencode SSE event -> Nini frame mapping (bridge `_live_event`).

No network and no full ``AcpBridge``: a tiny fake supplies the transcript store,
the event sink and the turn table, so a rename of the opencode payload fields
fails here instead of going dark in production.
"""

from __future__ import annotations

import asyncio
from typing import Any

from nini_acp_bridge.bridge import AcpBridge
from nini_acp_bridge.transcript import SessionState, TranscriptStore
from nini_protocol import Session, SessionStatus, utcnow


class _History:
    def insert_message(self, _message: Any) -> None:
        return None

    def upsert_part(self, _part: Any) -> None:
        return None


class _Fake:
    def __init__(self, session_id: str) -> None:
        session = Session(
            id=session_id, title="t", cwd="/tmp", created_at=utcnow(), updated_at=utcnow()
        )
        self.store = TranscriptStore()
        self.store.put(SessionState(session=session))
        self.history = _History()
        self._turns: dict[str, Any] = {}
        self._live_parts: dict[Any, Any] = {}
        self.events: list[tuple[str, str | None, dict[str, Any]]] = []
        self._seq = 0

    async def _event(self, type_: str, session: str | None = None, data: Any = None) -> int:
        self.events.append((type_, session, dict(data or {})))
        return len(self.events)

    def new_id(self, prefix: str) -> str:
        self._seq += 1
        return f"{prefix}_{self._seq}"


# The mapping helpers are regular methods; binding them keeps the fake small.
_Fake._live_delta = AcpBridge._live_delta  # type: ignore[attr-defined]
_Fake._live_status = AcpBridge._live_status  # type: ignore[attr-defined]


def _live(fake: _Fake, event: dict[str, Any]) -> None:
    asyncio.run(AcpBridge._live_event(fake, event))  # type: ignore[arg-type]


def test_reasoning_delta_becomes_a_reasoning_part() -> None:
    fake = _Fake("ses_1")
    _live(
        fake,
        {
            "type": "session.reasoning.delta",
            "data": {
                "sessionID": "ses_1",
                "assistantMessageID": "msg_1:reasoning:0",
                "ordinal": 0,
                "delta": "先看源码",
            },
        },
    )
    kinds = [event[0] for event in fake.events]
    assert kinds == ["message.created", "part.updated", "part.delta"]
    part = fake.events[1][2]["part"]
    assert part["type"] == "reasoning"
    assert fake.events[2][2]["delta"] == "先看源码"
    # `msg_1:reasoning:0` is folded back onto the bare message id.
    assert fake.events[0][2]["message"]["id"] == "msg_1"


def test_text_and_status_become_nini_frames() -> None:
    fake = _Fake("ses_1")
    _live(
        fake,
        {
            "type": "session.text.delta",
            "data": {
                "sessionID": "ses_1",
                "assistantMessageID": "msg_1",
                "ordinal": 0,
                "delta": "hi",
            },
        },
    )
    assert any(event[0] == "part.delta" for event in fake.events)

    _live(
        fake, {"type": "session.execution.started", "data": {"durable": {"aggregateID": "ses_1"}}}
    )
    assert any(event[0] == "turn.started" for event in fake.events)

    _live(fake, {"type": "session.idle", "data": {"durable": {"aggregateID": "ses_1"}}})
    assert any(event[0] == "turn.finished" for event in fake.events)
    state = fake.store.peek("ses_1")
    assert state is not None and state.session.status is SessionStatus.IDLE


def test_a_session_the_bridge_drives_is_skipped() -> None:
    fake = _Fake("ses_1")
    fake._turns["ses_1"] = object()
    _live(
        fake,
        {
            "type": "session.text.delta",
            "data": {
                "sessionID": "ses_1",
                "assistantMessageID": "msg_1",
                "ordinal": 0,
                "delta": "x",
            },
        },
    )
    assert fake.events == [], "ACP already streams this turn; the mirror must not duplicate"
