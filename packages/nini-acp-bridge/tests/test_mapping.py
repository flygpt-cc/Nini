"""`mapping` is pure: ACP payloads → Nini models, no I/O."""

from __future__ import annotations

from datetime import UTC
from pathlib import Path

import nini_acp_bridge
import pytest
from nini_acp_bridge import mapping
from nini_protocol import PartType, TurnReason


@pytest.mark.parametrize(
    ("stop", "expected"),
    [
        ("end_turn", TurnReason.COMPLETED),
        ("cancelled", TurnReason.ABORTED),
        ("max_tokens", TurnReason.ERROR),
        ("refusal", TurnReason.ERROR),
        (None, TurnReason.COMPLETED),
        ("something_new", TurnReason.ERROR),
    ],
)
def test_stop_reason_mapping(stop: str | None, expected: TurnReason) -> None:
    assert mapping.stop_reason_to_turn_reason(stop) == expected


def test_usage_mapping() -> None:
    assert mapping.usage_from_acp(
        {
            "inputTokens": 11,
            "outputTokens": 2,
            "totalTokens": 13,
            "thoughtTokens": 3,
            "cachedReadTokens": 4,
        }
    ) == {
        "input_tokens": 11,
        "output_tokens": 2,
        "reasoning_tokens": 3,
        "cached_tokens": 4,
    }
    assert mapping.usage_from_acp(None) == {}


def test_title_falls_back_to_cwd_basename() -> None:
    assert mapping.title_for_cwd("/Users/jerry/nini") == "nini"
    assert mapping.title_for_cwd("/") == "/"
    assert mapping.title_for_cwd(None) == "New session"
    assert mapping.trim_title("  Ship it  ", "/work") == "Ship it"
    assert mapping.trim_title("", "/work") == "work"


def test_session_from_acp_reuses_the_acp_session_id() -> None:
    session = mapping.session_from_acp(
        {
            "sessionId": "ses_123",
            "title": "opencode",
            "cwd": "/work/app",
            "updatedAt": "2026-12-06T01:02:03.456Z",
        }
    )
    assert session.id == "ses_123"
    assert session.cwd == "/work/app"
    assert session.updated_at.tzinfo == UTC
    assert session.updated_at.microsecond == 456000
    assert mapping.session_id_of({"sessionId": "x"}) == "x"
    assert mapping.session_id_of({"session_id": "y"}) == "y"
    assert mapping.session_id_of({}) is None


def test_current_model_reads_config_options() -> None:
    options = [
        {"id": "model", "type": "select", "currentValue": "provider/model", "options": []},
    ]
    assert mapping.current_model(options) == "provider/model"
    assert mapping.current_model([]) is None


def test_split_update_accepts_nested_and_flat_shapes() -> None:
    nested = {"sessionId": "s1", "update": {"sessionUpdate": "plan", "entries": []}}
    assert mapping.split_update(nested)[0] == "s1"
    assert mapping.split_update(nested)[1]["sessionUpdate"] == "plan"
    flat = {"sessionId": "s2", "sessionUpdate": "agent_message_chunk"}
    assert mapping.split_update(flat) == ("s2", flat)
    assert mapping.split_update(None) == (None, {})


def test_normalize_message_id_folds_opencode_chunk_suffixes() -> None:
    assert mapping.normalize_message_id("msg_x:reasoning:0") == "msg_x"
    assert mapping.normalize_message_id("msg_x:reasoning:12") == "msg_x"
    assert mapping.normalize_message_id("msg_x:tool:3") == "msg_x"
    assert mapping.normalize_message_id("msg_x:part:7") == "msg_x"
    assert mapping.normalize_message_id("msg_x") == "msg_x"
    assert mapping.normalize_message_id("  msg_x:reasoning:0  ") == "msg_x"
    assert mapping.normalize_message_id(None) is None
    assert mapping.normalize_message_id(42) is None
    assert mapping.normalize_message_id("") is None
    assert mapping.normalize_message_id("   ") is None


def test_message_id_of_normalizes_the_chunk_suffix() -> None:
    assert mapping.message_id_of({"messageId": "msg_x:reasoning:0"}) == "msg_x"
    assert mapping.message_id_of({"message_id": "msg_x:tool:2"}) == "msg_x"
    assert mapping.message_id_of({"messageId": "msg_x"}) == "msg_x"
    assert mapping.message_id_of({}) is None


def test_content_and_plan_text() -> None:
    assert mapping.text_of_content({"type": "text", "text": "hi"}) == "hi"
    assert (
        mapping.text_of_content([{"type": "text", "text": "a"}, {"type": "text", "text": "b"}])
        == "ab"
    )
    assert mapping.text_of_content({"type": "image", "data": "x"}) is None
    plan = {
        "entries": [
            {"content": "read the file", "status": "completed", "priority": "high"},
            {"content": "edit it", "status": "pending"},
        ]
    }
    assert mapping.plan_text(plan) == "- [completed] read the file (high)\n- [pending] edit it"


def test_permission_choose_option() -> None:
    options = [
        {"optionId": "allow_once", "kind": "allow_once"},
        {"optionId": "allow_always", "kind": "allow_always"},
        {"optionId": "reject_once", "kind": "reject_once"},
    ]
    assert mapping.choose_option(options, "allow", "once") == "allow_once"
    assert mapping.choose_option(options, "allow", "session") == "allow_always"
    assert mapping.choose_option(options, "deny", "once") == "reject_once"
    assert mapping.choose_option([], "allow", "once") is None


def test_permission_request_and_response() -> None:
    request = mapping.permission_request(
        request_id="perm_1",
        session_id="s1",
        message_id="msg_1",
        params={
            "toolCall": {"toolCallId": "tc1", "title": "bash"},
            "options": [{"optionId": "allow_once", "kind": "allow_once"}],
        },
    )
    assert request["id"] == "perm_1"
    assert request["tool"] == "bash"
    assert request["session"] == "s1"
    assert request["scope_options"] == ["once", "turn", "session"]
    assert request["payload"]["toolCall"]["toolCallId"] == "tc1"
    # T1145: a turn nobody attributed announces an ask with the key **absent**
    # (not `null`) — the daemon's `attributed: False` branch (T1109) is what
    # such a request must fall into.
    assert "author" not in request
    assert mapping.permission_response("allow_once") == {
        "outcome": {"outcome": "selected", "optionId": "allow_once"}
    }
    assert mapping.permission_response(None) == mapping.PERMISSION_CANCELLED


def test_permission_request_carries_the_turn_author_verbatim() -> None:
    """T1145: the identity rides the ask unchanged — `mapping` adds no opinion."""
    guest = {"kind": "guest", "id": "pair-1", "label": "甲"}
    request = mapping.permission_request(
        request_id="perm_2",
        session_id="s1",
        message_id=None,
        params={"toolCall": {"toolCallId": "tc1", "title": "bash"}},
        author=guest,
    )
    assert request["author"] == guest
    # A courier, not a judge: no verdict of its own on the ask.
    assert "host_only" not in request
    assert "decision" not in request
    # And it is a copy, so a caller can never mutate the turn's record.
    request["author"]["label"] = "乙"
    assert guest["label"] == "甲"


def test_the_bridge_package_never_judges_host_only() -> None:
    """T1145 — the bridge carries `author`; the *service* decides what it means.

    Two halves of one rule, both structural (a behaviour test cannot prove a
    dependency did not appear):

    * the bridge package must not import ``nini_service`` — the judgement
      (``approvals.host_only_for_request``: guest-initiated ⇒ host-only, no
      author ⇒ host-only, host-initiated ⇒ settleable) lives there, and a bridge
      that re-derived it would be a second copy of the same fact (T1109's
      lesson: two ledgers, two answers);
    * neither module may name ``host_only``, so no verdict can be smuggled onto
      the ask the daemon reads (it derives ``attributed`` from the *presence* of
      ``author`` alone).
    """
    import ast

    root = Path(nini_acp_bridge.__file__).parent
    for name in ("bridge.py", "mapping.py"):
        text = (root / name).read_text(encoding="utf-8")
        tree = ast.parse(text)
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                assert not (node.module or "").startswith("nini_service"), name
            elif isinstance(node, ast.Import):
                assert all(not alias.name.startswith("nini_service") for alias in node.names), name
        assert "host_only" not in text, f"{name} must not decide host-only (see approvals.py)"


def test_part_type_values_are_shared_with_nini_protocol() -> None:
    # Guards against inventing a new part type for reasoning.
    assert PartType.REASONING.value == "reasoning"
    assert PartType.TOOL.value == "tool"
