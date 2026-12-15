"""T1292 / T1157: the closing signal must not confuse a starting turn with closing.

`Agent.running_info` now carries `closing`, set only after `_turns.pop`. A
starting turn also has `turn_id=None` briefly, so `turn_state` must prefer the
explicit flag when the runtime provides it and keep the old heuristic only for
doubles that never report `closing`.
"""

from __future__ import annotations

from typing import Any

from nini_service.turn_state import turn_closing, turn_state


class _Source:
    def __init__(self, payload: dict[str, Any]):
        self.payload = payload

    def is_running(self, session_id: str) -> bool:
        return bool(self.payload.get("running"))

    def running_info(self, session_id: str) -> dict[str, Any]:
        return dict(self.payload)


def test_a_starting_turn_without_a_turn_id_is_not_closing() -> None:
    source = _Source({"running": True, "turn_id": None, "running_ms": 4, "closing": False})
    state = turn_state(source, "ses_starting")
    assert state == {"running": True, "closing": False, "since_ms": 4}
    assert turn_closing(source, "ses_starting") is False


def test_an_explicit_closing_tail_is_closing() -> None:
    source = _Source({"running": True, "turn_id": None, "running_ms": 12, "closing": True})
    assert turn_closing(source, "ses_tail") is True


def test_a_double_without_the_closing_field_keeps_the_turn_id_heuristic() -> None:
    source = _Source({"running": True, "turn_id": None, "running_ms": 9})
    assert turn_closing(source, "ses_legacy_double") is True
