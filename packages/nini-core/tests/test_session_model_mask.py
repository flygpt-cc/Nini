"""T854: a stored session `model` that is the reserved word never reaches the wire.

`echo` is the name of the built-in fallback provider, so an **unconfigured** daemon
stores it as a session's `model` while the session's `engine` stays `nini`. The
service used to mask `model` only when the *engine* was `echo`; a row like that
therefore shipped `"model": "echo"` and web `ContextBar` (which reads
`session.model` before the agent/info rows) showed the demo name again.

The rule pinned here lives in core's session serialiser (`build_session`): a
reserved *model* is masked on its own, and `engine` is never collateral — clients
switch on `engine` to hide agent/model/project.
"""

from __future__ import annotations

from typing import Any

from nini_core._compat import build_session, is_reserved_name


def _row(**overrides: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": "ses_t854",
        "title": "model mask",
        "cwd": "/tmp/t854",
        "model": "echo",
        "status": "idle",
        "created_at": "2026-12-13T00:00:00.000Z",
        "updated_at": "2026-12-13T00:00:00.000Z",
        "agent": None,
        "project_id": "p1",
    }
    row.update(overrides)
    return row


def test_a_reserved_model_is_masked_without_touching_the_engine() -> None:
    """The T854 regression: `engine` stays real, only `model` is dropped."""
    session = build_session(_row()).model_dump(mode="json")
    assert session["model"] is None
    assert session["engine"] == "nini"
    assert session.get("agent") is None


def test_a_stored_agent_named_like_the_engine_is_also_masked() -> None:
    """A historical row that stored the marker as `agent` keeps working."""
    session = build_session(_row(agent="echo", model="echo")).model_dump(mode="json")
    assert session["model"] is None
    assert session.get("agent") is None
    assert session["engine"] == "echo"


def test_a_real_model_name_passes_through() -> None:
    """Regression: a configured daemon's selection is never touched."""
    session = build_session(_row(model="deepseek-chat")).model_dump(mode="json")
    assert session["model"] == "deepseek-chat"
    assert session["engine"] == "nini"


def test_the_predicate_is_one_shared_implementation() -> None:
    assert is_reserved_name("echo") and is_reserved_name("  ECHO ")
    assert not is_reserved_name(None) and not is_reserved_name("deepseek-chat")
