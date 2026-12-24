"""Tests for the Nini wire protocol models (contract v1)."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any, get_args

import pytest
from nini_protocol import (
    CORE_MODELS,
    EVENT_DATA_MODELS,
    KNOWN_EVENT_TYPES,
    PARAMETERIZED_MODELS,
    PROTOCOL_VERSION,
    AnswerQuestionsInput,
    Attachment,
    ClientKind,
    CompactionUsageData,
    ConsoleCallFinishedData,
    ConsoleCallRequestData,
    ConsoleCallResponseData,
    ConsoleCallStartedData,
    ConsoleCallUsageData,
    ConsolePrefixData,
    ContextCompactedData,
    ContextCompactSkippedData,
    CreateSessionInput,
    DecidedBy,
    ErrorData,
    Event,
    EventType,
    FileChangedData,
    FileContent,
    FileDiff,
    FileNode,
    FileTree,
    HealthResponse,
    Items,
    Message,
    MessageAuthor,
    MessageCompletedData,
    MessageCreatedData,
    MessageItems,
    MessageRole,
    MessageUpdatedData,
    Part,
    PartDeltaData,
    Participant,
    PartType,
    PartUpdatedData,
    PermissionReason,
    PermissionRequest,
    PermissionRequestedData,
    PermissionResolvedData,
    PromptInput,
    PromptResult,
    PtyCreateInput,
    PtyCreateResult,
    PtyDataData,
    PtyExitData,
    QuestionOption,
    QuestionPrompt,
    QuestionRequest,
    QuestionRequestedData,
    QuestionResolved,
    ResolvePermissionInput,
    ResyncRequiredData,
    ServerHeartbeatData,
    ServerHelloData,
    ServerInfo,
    Session,
    SessionCompaction,
    SessionCreatedData,
    SessionDeletedData,
    SessionItems,
    SessionKind,
    SessionPage,
    SessionSnapshot,
    SessionStatus,
    SessionSubagentsData,
    SessionUpdatedData,
    SkillBodyLoadedData,
    SkillDeniedData,
    SkillIndexLoadedData,
    SubagentInfo,
    SubagentSummary,
    ToolCallData,
    ToolResultData,
    TurnCheckpointData,
    TurnFinishedData,
    TurnReason,
    TurnStartedData,
    Usage,
    WriteFileInput,
    WriteFileResult,
)
from pydantic import BaseModel, ValidationError

# ---------------------------------------------------------------------------
# version / event catalogue
# ---------------------------------------------------------------------------


def test_protocol_version_is_one() -> None:
    assert PROTOCOL_VERSION == 1


def test_event_catalogue_covers_every_contract_type() -> None:
    """Contract §2 lists 19 rows; §29 adds the turn lifecycle pair, §34 a checkpoint."""
    expected = {
        "server.hello",
        "server.heartbeat",
        "session.created",
        "session.updated",
        "session.deleted",
        "session.subagents",
        "message.created",
        "message.updated",
        "message.completed",
        "part.updated",
        "part.delta",
        "tool.call",
        "tool.result",
        "permission.requested",
        "permission.resolved",
        "question.requested",
        "question.resolved",
        "pty.data",
        "pty.exit",
        "file.changed",
        "turn.started",
        "turn.checkpoint",
        "turn.finished",
        "console.call.started",
        "console.call.finished",
        "context.compacted",
        "context.compact_skipped",
        "skill.index.loaded",
        "skill.body.loaded",
        "skill.denied",
        "error",
        "resync.required",
    }
    assert {t.value for t in EventType} == expected
    assert KNOWN_EVENT_TYPES == expected
    assert {t.value for t in EVENT_DATA_MODELS} == expected, "each type needs a payload model"


# ---------------------------------------------------------------------------
# envelope
# ---------------------------------------------------------------------------


def test_event_make_fills_version_and_timestamp() -> None:
    event = Event.make("server.hello", {"server_id": "srv_1"})
    assert event.v == PROTOCOL_VERSION
    assert event.seq == 0, "seq is stamped by the service event bus, not by make()"
    assert event.ts.tzinfo is not None
    assert abs((datetime.now(UTC) - event.ts).total_seconds()) < 5
    assert event.session is None
    assert event.known is True


def test_event_make_accepts_enum_and_defaults_data() -> None:
    event = Event.make(EventType.SESSION_DELETED, session="ses_1")
    assert event.type == "session.deleted"
    assert event.data == {}


def test_envelope_round_trip_preserves_wire_shape() -> None:
    event = Event(
        seq=42,
        type="part.delta",
        session="ses_01H",
        data={"message_id": "msg_1", "part_id": "prt_1", "delta": "hi"},
    )
    payload = json.loads(event.model_dump_json())
    assert set(payload) == {"v", "seq", "ts", "type", "session", "data"}
    assert payload["v"] == 1
    assert payload["seq"] == 42
    assert payload["ts"].endswith("Z"), "timestamps must be UTC with Z suffix (contract §1)"
    assert payload["ts"] == event.ts.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    restored = Event.model_validate_json(event.model_dump_json())
    assert restored == event
    assert isinstance(restored.payload(), PartDeltaData)


def test_unknown_event_type_is_tolerated() -> None:
    raw = {
        "v": 1,
        "seq": 7,
        "ts": "2026-12-02T04:33:00.123Z",
        "type": "future.agent.telemetry",
        "session": "ses_1",
        "data": {"nested": {"a": 1}, "list": [1, 2, 3]},
    }
    event = Event.model_validate(raw)
    assert event.known is False
    assert event.event_type is None
    assert event.data == raw["data"], "unknown payload must be kept verbatim"
    assert event.payload() is None
    assert json.loads(event.model_dump_json())["data"] == raw["data"]


def test_newer_protocol_version_parses_without_crashing() -> None:
    event = Event.model_validate(
        {"v": 2, "seq": 1, "type": "server.hello", "session": None, "data": {"server_id": "s"}}
    )
    assert event.v == 2, "clients decide on upgrade; parsing stays tolerant (§7)"


def test_contract_envelope_example_type_differs_from_catalogue() -> None:
    """Contract §1 example says `message.part.delta`, §2 table says `part.delta`.

    We follow the §2 catalogue (the normative event list) and stay tolerant of the
    §1 variant, so either spelling never crashes a client.
    """
    variant = Event.model_validate({"seq": 1, "type": "message.part.delta", "data": {"d": "x"}})
    assert variant.known is False
    assert variant.data == {"d": "x"}


def test_unknown_fields_are_preserved_not_dropped() -> None:
    event = Event.model_validate(
        {"seq": 1, "type": "error", "data": {}, "trace": "abc", "future_field": 1}
    )
    assert event.model_dump()["trace"] == "abc"
    assert event.model_dump()["future_field"] == 1


@pytest.mark.parametrize(
    "bad",
    [
        {"seq": 1, "session": None, "data": {}},  # missing type
        {"type": "error", "seq": -1},  # seq must be >= 0
        {"type": "error", "seq": "abc"},  # seq must be int
        {"type": "error", "data": [1, 2]},  # data must be an object
    ],
)
def test_event_missing_or_invalid_fields_raise(bad: dict[str, Any]) -> None:
    with pytest.raises(ValidationError):
        Event.model_validate(bad)


# ---------------------------------------------------------------------------
# core objects
# ---------------------------------------------------------------------------


def test_session_defaults() -> None:
    session = Session.model_validate({"id": "ses_1", "title": "Hi", "cwd": "/w", "model": "m"})
    assert session.status is SessionStatus.IDLE
    assert session.status == "idle"
    assert session.created_at.tzinfo is not None
    assert json.loads(session.model_dump_json())["status"] == "idle"


def test_session_rejects_unknown_status() -> None:
    with pytest.raises(ValidationError):
        Session.model_validate({"id": "ses_1", "status": "archived"})


def test_session_requires_id() -> None:
    with pytest.raises(ValidationError):
        Session.model_validate({"title": "no id"})


def test_message_roles_and_shape() -> None:
    message = Message(id="msg_1", session="ses_1", role="assistant")
    assert message.role is MessageRole.ASSISTANT
    assert set(json.loads(message.model_dump_json())) >= {"id", "session", "role", "created_at"}
    with pytest.raises(ValidationError):
        Message.model_validate({"id": "msg_1", "role": "user"})  # missing session
    with pytest.raises(ValidationError):
        Message.model_validate({"id": "msg_1", "session": "s", "role": "tool"})  # not in contract


def test_part_variants() -> None:
    text = Part(id="prt_1", message_id="msg_1", type="text", text="hello")
    assert text.type is PartType.TEXT
    tool = Part(
        id="prt_2",
        message_id="msg_1",
        type="tool",
        tool="bash",
        state={"status": "running", "input": {"cmd": "ls"}},
    )
    assert tool.state == {"status": "running", "input": {"cmd": "ls"}}
    # contract leaves `tool` untyped: nini-core sends either a name or a tool object
    tool_object = Part(id="prt_2b", message_id="msg_1", type="tool", tool={"name": "bash"})
    assert tool_object.tool == {"name": "bash"}
    coerced = Part(id="prt_3", message_id="msg_1", type="tool", tool="read", state="pending")
    assert coerced.state == {"status": "pending"}
    with pytest.raises(ValidationError):
        Part.model_validate({"id": "prt_4", "type": "text"})  # missing message_id
    with pytest.raises(ValidationError):
        Part.model_validate({"id": "prt_4", "message_id": "m", "type": "audio"})


def test_event_internal_id_is_not_on_the_wire() -> None:
    """nini-core stamps an internal `id`; it must never leak into the envelope."""
    event = Event.model_validate({"id": "evt_1", "seq": 3, "type": "error", "data": {}})
    assert event.id == "evt_1"
    assert "id" not in json.loads(event.model_dump_json())


def test_permission_request_shape() -> None:
    request = PermissionRequest(
        id="per_1",
        session="ses_1",
        message_id="msg_1",
        tool="bash",
        title="Run rm -rf build",
        payload={"cmd": "rm -rf build"},
    )
    assert request.expires_at is None
    with pytest.raises(ValidationError):
        PermissionRequest.model_validate({"id": "per_1", "session": "s", "message_id": "m"})
    # the key is part of the contract but may be null when the request has no message
    orphan = PermissionRequest.model_validate(
        {"id": "per_2", "session": "s", "message_id": None, "tool": "bash"}
    )
    assert orphan.message_id is None


def test_permission_resolved_system_timeout_round_trip() -> None:
    """Contract §21: a timeout is `{deny, system, timeout}` — not an approval by a client."""
    wire = {"request_id": "per_1", "decision": "deny", "by": "system", "reason": "timeout"}
    event = Event.make("permission.resolved", wire, session="ses_1")
    payload = event.payload()
    assert isinstance(payload, PermissionResolvedData)
    assert payload.by == "system"
    assert payload.decision == "deny"
    assert payload.reason == "timeout"

    # the reason survives the envelope round-trip (it is a real field, not extra
    # data the reducer has to guess at)
    restored = Event.model_validate_json(event.model_dump_json())
    again = restored.payload()
    assert isinstance(again, PermissionResolvedData)
    assert again.model_dump(mode="json") == wire
    assert json.loads(restored.model_dump_json())["data"]["reason"] == "timeout"


def test_permission_resolved_reason_is_optional_and_typed() -> None:
    """`reason` is optional; when absent it must not appear as `null` on the wire."""
    payload = PermissionResolvedData(request_id="per_1", decision="allow", by="web")
    assert payload.reason is None
    assert "reason" not in json.loads(payload.model_dump_json())

    for reason in ("timeout", "client_lost", "policy", "no_approval_channel", "restart"):
        assert (
            PermissionResolvedData(
                request_id="per_1", decision="deny", by="system", reason=reason
            ).reason
            == reason
        )
    with pytest.raises(ValidationError):
        PermissionResolvedData(request_id="per_1", decision="deny", by="system", reason="nope")
    with pytest.raises(ValidationError):
        PermissionResolvedData(request_id="per_1", decision="deny", by="robot")


def test_permission_reason_enum_matches_contract_s21() -> None:
    """Contract §21 and ``PermissionReason`` must agree on the closed enum (T1246).

    Two producers in ``nini-core`` emit reasons the earlier three-value model did
    not list: ``no_approval_channel`` (headless subagent, ``permission.py``) and
    ``restart`` (boot sweep of leftover ``pending`` rows, ``runtime.py``). Reading
    the contract text here keeps the documented enum and the typed wire model from
    drifting apart again.
    """
    import re
    from pathlib import Path

    contract = Path(__file__).resolve().parents[3] / "docs" / "protocol" / "contract-v1.md"
    match = re.search(
        r"`reason` 为可选字符串，枚举 `([^`]+)`", contract.read_text(encoding="utf-8")
    )
    assert match, "contract-v1.md §21 reason enum sentence not found"
    documented = set(match.group(1).split("|"))
    assert set(get_args(PermissionReason)) == documented
    assert {"no_approval_channel", "restart"} <= documented


def test_client_kind_does_not_gain_system() -> None:
    """`system` is only valid as a *decider*; it is not a connectable client kind."""
    assert set(get_args(ClientKind)) == {"cli", "web", "mobile"}
    # §23 adds `policy`: an approval served from the scope table is not a client action.
    # T1242 adds `external`: a reply made in an external TUI/desktop, not by Nini.
    assert set(get_args(DecidedBy)) == {"cli", "web", "mobile", "external", "system", "policy"}


def test_decided_by_accepts_external_and_rejects_unknown_values() -> None:
    """T1242: `external` is a legal decider; its neighbours stay unchanged."""
    wire = {"request_id": "per_1", "decision": "allow", "by": "external"}
    parsed = PermissionResolvedData.model_validate(wire)
    assert parsed.by == "external"
    for legal in ("cli", "web", "mobile", "external", "system", "policy"):
        assert PermissionResolvedData.model_validate({**wire, "by": legal}).by == legal
    with pytest.raises(ValidationError):
        PermissionResolvedData.model_validate({**wire, "by": "tui"})


def test_permission_requested_data_carries_host_only_default_false() -> None:
    """T1110: `host_only` is declared on the event payload; absent means false."""
    request = PermissionRequest(id="per_1", session="ses_1", message_id="msg_1", tool="bash")
    plain = PermissionRequestedData(request=request)
    assert plain.host_only is False
    assert plain.model_dump(mode="json")["host_only"] is False

    host_only = PermissionRequestedData.model_validate(
        {"request": request.model_dump(mode="json"), "host_only": True}
    )
    assert host_only.host_only is True
    assert PermissionRequestedData.model_validate_json(host_only.model_dump_json()) == host_only

    # The old wire shape (no host_only key) still validates and stays host-settleable.
    old = PermissionRequestedData.model_validate({"request": request.model_dump(mode="json")})
    assert old.host_only is False


def test_attachment_is_optional_rich() -> None:
    bare = Attachment(name="a.png")
    assert bare.path is None and bare.data is None
    full = Attachment(name="a.png", mime="image/png", size=10, path="/w/a.png")
    assert full.size == 10


# ---------------------------------------------------------------------------
# v1.1 §11: history parts, snapshot, list envelope
# ---------------------------------------------------------------------------


def test_message_parts_round_trip_and_omitted_when_unset() -> None:
    """§11.1: REST messages carry `parts`; WS messages must not grow a null `parts`."""
    bare = Message(id="msg_1", session="ses_1", role="assistant")
    assert bare.parts is None
    assert "parts" not in json.loads(bare.model_dump_json()), "unset parts must not go on the wire"

    parts = [
        Part(id="prt_1", message_id="msg_1", type="text", text="hello"),
        Part(id="prt_2", message_id="msg_1", type="tool", tool="bash", state={"status": "running"}),
    ]
    full = Message(id="msg_1", session="ses_1", role="assistant", parts=parts)
    wire = json.loads(full.model_dump_json())
    assert [p["id"] for p in wire["parts"]] == ["prt_1", "prt_2"], "part order is preserved"
    assert wire["parts"][0]["type"] == "text"
    restored = Message.model_validate_json(full.model_dump_json())
    assert restored == full
    assert restored.parts is not None and restored.parts[1].tool == "bash"


def test_message_client_request_id_round_trips_and_is_omitted_when_unset() -> None:
    """T1229: the retry key that produced a message rides on the read paths only."""
    bare = Message(id="msg_1", session="ses_1", role="user")
    assert bare.client_request_id is None
    assert "client_request_id" not in json.loads(bare.model_dump_json()), (
        "unset key must not grow a null field on old-shaped messages"
    )

    keyed = Message(
        id="msg_2",
        session="ses_1",
        role="user",
        client_request_id="01J9T1229CLIENTREQUESTID",
        parts=[Part(id="prt_1", message_id="msg_2", type="text", text="hi")],
    )
    wire = json.loads(keyed.model_dump_json())
    assert wire["client_request_id"] == "01J9T1229CLIENTREQUESTID"
    assert Message.model_validate_json(keyed.model_dump_json()).client_request_id == (
        "01J9T1229CLIENTREQUESTID"
    )

    created = Event.make("message.created", {"message": keyed.model_dump(mode="json")}, "ses_1")
    payload = created.payload()
    assert isinstance(payload, MessageCreatedData)
    assert payload.message.client_request_id == "01J9T1229CLIENTREQUESTID"

    snapshot = SessionSnapshot(
        session=Session(id="ses_1"),
        messages=[keyed, Message(id="msg_3", session="ses_1", role="assistant")],
        last_seq=2,
    )
    snapshot_wire = json.loads(snapshot.model_dump_json())
    assert snapshot_wire["messages"][0]["client_request_id"] == "01J9T1229CLIENTREQUESTID"
    assert "client_request_id" not in snapshot_wire["messages"][1]


def test_message_parts_inside_event_payload() -> None:
    """`session.created` / `message.created` can carry parts without breaking typing."""
    message = Message(
        id="msg_1",
        session="ses_1",
        role="user",
        parts=[Part(id="prt_1", message_id="msg_1", type="text", text="hi")],
    )
    event = Event.make("message.created", {"message": message.model_dump(mode="json")}, "ses_1")
    payload = event.payload()
    assert isinstance(payload, MessageCreatedData)
    assert payload.message.parts is not None
    assert payload.message.parts[0].text == "hi"


def test_session_snapshot_round_trip() -> None:
    session = Session(id="ses_1", title="T", status="running")
    message = Message(
        id="msg_1",
        session="ses_1",
        role="assistant",
        parts=[Part(id="prt_1", message_id="msg_1", type="text", text="done")],
    )
    snapshot = SessionSnapshot(session=session, messages=[message], last_seq=1234)
    wire = json.loads(snapshot.model_dump_json())
    assert set(wire) == {"session", "messages", "last_seq"}
    assert wire["last_seq"] == 1234
    assert wire["messages"][0]["parts"][0]["text"] == "done"

    restored = SessionSnapshot.model_validate_json(snapshot.model_dump_json())
    assert restored == snapshot
    assert restored.session.id == "ses_1" and restored.messages[0].parts[0].id == "prt_1"


def test_session_snapshot_defaults() -> None:
    snapshot = SessionSnapshot(session=Session(id="ses_1"))
    assert snapshot.messages == [] and snapshot.last_seq == 0
    with pytest.raises(ValidationError):
        SessionSnapshot.model_validate({"messages": [], "last_seq": 0})  # missing session


def test_items_envelope_generic_and_typed() -> None:
    """§11.4: list endpoints answer `{"items": [...]}`."""
    generic = Items(items=[{"any": "thing"}])
    assert json.loads(generic.model_dump_json()) == {"items": [{"any": "thing"}]}

    sessions = SessionItems(items=[Session(id="ses_1"), Session(id="ses_2")])
    wire = json.loads(sessions.model_dump_json())
    assert set(wire) == {"items"} and len(wire["items"]) == 2
    assert SessionItems.model_validate(wire) == sessions

    messages = MessageItems(
        items=[
            Message(
                id="msg_1",
                session="ses_1",
                role="user",
                parts=[Part(id="prt_1", message_id="msg_1", type="text", text="hi")],
            )
        ]
    )
    restored = MessageItems.model_validate_json(messages.model_dump_json())
    assert restored.items[0].parts is not None and restored.items[0].parts[0].text == "hi"

    assert Items().items == [], "envelope defaults to an empty list"


# ---------------------------------------------------------------------------
# typed payloads
# ---------------------------------------------------------------------------


def test_typed_payload_parsing() -> None:
    session = Session(id="ses_1", title="T")
    event = Event.make("session.created", {"session": session.model_dump(mode="json")}, "ses_1")
    payload = event.payload()
    assert isinstance(payload, SessionCreatedData)
    assert payload.session.id == "ses_1"
    assert payload.session.title == "T"


def test_subagent_fields_are_optional_and_root_wire_is_unchanged() -> None:
    """Contract §33: a root session serialises exactly like §32 (no new keys)."""
    root = json.loads(Session(id="ses_1").model_dump_json())
    assert "parent_id" not in root and "kind" not in root and "label" not in root

    child = Session(id="ses_2", parent_id="ses_1", kind=SessionKind.SUBAGENT, label="explore")
    wire = json.loads(child.model_dump_json())
    assert wire["parent_id"] == "ses_1"
    assert wire["kind"] == "subagent"
    assert wire["label"] == "explore"
    restored = Session.model_validate(wire)
    assert (restored.parent_id, restored.kind, restored.label) == (
        "ses_1",
        SessionKind.SUBAGENT,
        "explore",
    )


def test_session_pinned_at_defaults_to_null_and_round_trips() -> None:
    """Contract §32: `pinned_at` is on the wire (null = not pinned)."""
    plain = json.loads(Session(id="ses_1").model_dump_json())
    assert plain["pinned_at"] is None

    pinned = Session(id="ses_2", pinned_at=datetime(2026, 12, 3, 5, 0, tzinfo=UTC))
    wire = json.loads(pinned.model_dump_json())
    assert wire["pinned_at"] == "2026-12-03T05:00:00.000Z"
    assert Session.model_validate(wire).pinned_at == pinned.pinned_at

    # `SessionPage` carries the pin block next to the paged items.
    page = SessionPage(items=[Session(id="ses_1")], pinned=[pinned], has_more=False)
    page_wire = json.loads(page.model_dump_json())
    assert [item["id"] for item in page_wire["pinned"]] == ["ses_2"]
    assert page_wire["items"][0]["pinned_at"] is None


def test_hello_resync_and_terminal_payloads() -> None:
    hello = Event.make(
        "server.hello",
        {
            "server_id": "srv_1",
            "name": "nini",
            "version": "0.1.0",
            "protocol": 1,
            "workspace": "/w",
        },
    )
    assert isinstance(hello.payload(), ServerHelloData)
    assert hello.is_server_event

    resync = Event.make("resync.required", {"since": 10, "latest": 9000})
    assert isinstance(resync.payload(), ResyncRequiredData)
    assert resync.payload().latest == 9000

    completed = Event.make("message.completed", {"message_id": "m", "usage": {"input_tokens": 3}})
    assert isinstance(completed.payload(), MessageCompletedData)
    assert completed.payload().usage == Usage(input_tokens=3, output_tokens=0)

    resolved = Event.make(
        "permission.resolved", {"request_id": "p", "decision": "allow", "by": "web"}
    )
    assert isinstance(resolved.payload(), PermissionResolvedData)

    changed = Event.make("file.changed", {"path": "a.py", "kind": "deleted"})
    assert isinstance(changed.payload(), FileChangedData)

    exited = Event.make("pty.exit", {"pty_id": "pty_1", "code": 130})
    assert isinstance(exited.payload(), PtyExitData)


# ---------------------------------------------------------------------------
# contract §34: turn.checkpoint / checkpoint_exhausted
# ---------------------------------------------------------------------------


def test_turn_checkpoint_payload_round_trips() -> None:
    event = Event.make(
        "turn.checkpoint",
        {
            "message_id": "msg_1",
            "step": 32,
            "attempt": 1,
            "max_auto_continues": 3,
            "auto": True,
            "tokens_used": 82000,
            "elapsed_ms": 540000,
        },
        session="ses_1",
    )
    payload = event.payload()
    assert isinstance(payload, TurnCheckpointData)
    assert payload.step == 32
    assert payload.attempt == 1
    assert payload.max_auto_continues == 3
    assert payload.auto is True
    assert payload.tokens_used == 82000
    assert payload.elapsed_ms == 540000
    wire = json.loads(event.model_dump_json())
    assert wire["data"]["step"] == 32, "checkpoint fields stay on the wire verbatim"

    minimal = Event.make("turn.checkpoint", {"message_id": "msg_1"})
    assert isinstance(minimal.payload(), TurnCheckpointData)
    assert "tokens_used" not in minimal.payload().model_dump(), "optional fields stay absent"


def test_turn_finished_checkpoints_is_optional_and_absent_by_default() -> None:
    plain = TurnFinishedData(message_id="msg_1", reason="completed")
    assert "checkpoints" not in plain.model_dump(), "pre-§34 payloads keep their exact shape"

    exhausted = TurnFinishedData(
        message_id="msg_1", reason="checkpoint_exhausted", checkpoints=3, iterations=32
    )
    assert exhausted.reason == TurnReason.CHECKPOINT_EXHAUSTED
    assert exhausted.checkpoints == 3
    dumped = json.loads(exhausted.model_dump_json())
    assert dumped["reason"] == "checkpoint_exhausted"
    assert dumped["checkpoints"] == 3


def test_turn_checkpoint_and_finished_expose_the_auto_segment_fields() -> None:
    """Contract §34 (2026-12-24): segment/budget visibility is additive."""
    event = Event.make(
        "turn.checkpoint",
        {
            "message_id": "msg_1",
            "step": 32,
            "attempt": 1,
            "segment": 2,
            "max_auto_continues": 12,
            "auto": True,
            "budget_hit": "tokens",
            "budget": 400000,
            "tokens_used": 82000,
            "segment_tokens_used": 41000,
            "auto_continue_on_budget": True,
            "elapsed_ms": 540000,
        },
    )
    payload = event.payload()
    assert isinstance(payload, TurnCheckpointData)
    assert payload.segment == 2
    assert payload.budget_hit == "tokens"
    assert payload.budget == 400000
    assert payload.segment_tokens_used == 41000
    assert payload.auto_continue_on_budget is True

    old = Event.make("turn.checkpoint", {"message_id": "msg_1", "step": 1, "attempt": 1})
    old_dump = old.payload().model_dump()
    for key in (
        "segment",
        "budget_hit",
        "budget",
        "segment_tokens_used",
        "auto_continue_on_budget",
    ):
        assert key not in old_dump, f"{key} must stay absent for an old payload"

    finished = TurnFinishedData(
        message_id="msg_1",
        reason="checkpoint_exhausted",
        checkpoints=5,
        budget_hit="total_tokens",
        tokens_used=2_000_100,
        budget=2_000_000,
    ).model_dump()
    assert finished["budget_hit"] == "total_tokens"
    assert finished["budget"] == 2_000_000
    assert finished["tokens_used"] == 2_000_100
    plain = TurnFinishedData(message_id="msg_1", reason="completed").model_dump()
    for key in ("budget_hit", "tokens_used", "budget"):
        assert key not in plain, f"{key} stays absent when no budget fired"


def test_pre_34_client_ignores_turn_checkpoint() -> None:
    """The compatibility promise (§34 rule 5): unknown events are tolerated."""
    event = Event.model_validate(
        {
            "v": 1,
            "seq": 9,
            "ts": "2026-12-04T00:00:00.000Z",
            "type": "turn.checkpoint",
            "session": "ses_1",
            "data": {"message_id": "msg_1", "step": 32, "attempt": 1},
        }
    )
    # This protocol version knows it (so new clients get a typed payload) …
    assert event.known is True
    assert isinstance(event.payload(), TurnCheckpointData)
    # … and a client that predates §34 sees an unknown type it must skip, which
    # the envelope supports: the payload is kept verbatim, never interpreted.
    legacy = Event.model_validate({**event.model_dump(mode="json"), "type": "turn.checkpoint.v2"})
    assert legacy.known is False
    assert legacy.payload() is None


def test_broken_payload_does_not_raise() -> None:
    partial = Event.make("message.completed", {"message_id": "m"})  # usage omitted -> default
    assert isinstance(partial.payload(), MessageCompletedData)

    broken = Event.make("tool.result", {"tool": "bash"})  # missing message_id/part_id/status
    assert broken.known is True
    assert broken.payload() is None, "payload errors are swallowed, the stream keeps flowing"

    assert Event.make("error", {}).payload() is None  # missing code/message


def test_error_payload() -> None:
    event = Event.make("error", {"code": "boom", "message": "kaput"}, session="ses_1")
    payload = event.payload()
    assert isinstance(payload, ErrorData)
    assert payload.message == "kaput"


# ---------------------------------------------------------------------------
# REST shapes
# ---------------------------------------------------------------------------


def test_rest_shapes() -> None:
    health = HealthResponse(ok=True, name="nini", version="0.1.0")
    assert health.ok is True
    info = ServerInfo(server_id="s", version="0.1.0", workspace="/w", capabilities=["files"])
    assert info.protocol == 1
    node = FileNode(
        name="a", path="a", type="dir", children=[FileNode(name="b", path="a/b", type="file")]
    )
    tree = FileTree(children=[node])
    assert tree.children[0].children[0].path == "a/b"
    content = FileContent(path="a", content="x", hash="sha")
    assert content.hash == "sha"
    assert WriteFileResult(hash="sha").hash == "sha"


# ---------------------------------------------------------------------------
# full round-trip of every registered model
# ---------------------------------------------------------------------------


def _samples() -> dict[str, BaseModel]:
    """A valid instance per model, used for the round-trip sweep."""
    session = Session(id="ses_1", title="T", cwd="/w", model="m")
    message = Message(id="msg_1", session="ses_1", role="user")
    part = Part(id="prt_1", message_id="msg_1", type="text", text="hi")
    request = PermissionRequest(id="per_1", session="ses_1", message_id="msg_1", tool="bash")
    return {
        "Session": session,
        "SessionCompaction": SessionCompaction(
            count=1, at="2026-12-08T10:00:03.000Z", floor="msg_1", summary_chars=1234
        ),
        "Message": message,
        "MessageAuthor": MessageAuthor(kind="guest", id="pair_1", label="访客"),
        "Participant": Participant(id="pair_1", label="访客", at="2026-12-13T00:00:00.000Z"),
        "Part": part,
        "Attachment": Attachment(name="a", mime="text/plain"),
        "Usage": Usage(input_tokens=1, output_tokens=2),
        "PermissionRequest": request,
        "SessionSnapshot": SessionSnapshot(session=session, messages=[message], last_seq=7),
        "Items": Items(items=["a", "b"]),
        "SessionPage": SessionPage(
            items=[session], has_more=True, next_before="MjAyNi0xMi0wM3xzZXNfMQ"
        ),
        "Event": Event.make("part.delta", {"message_id": "m", "part_id": "p", "delta": "x"}),
        "ServerHelloData": ServerHelloData(
            server_id="s", name="n", version="0.1.0", workspace="/w"
        ),
        "ServerHeartbeatData": ServerHeartbeatData(uptime_s=1.5),
        "SessionCreatedData": SessionCreatedData(session=session),
        "SessionUpdatedData": SessionUpdatedData(session=session),
        "SessionDeletedData": SessionDeletedData(session_id="ses_1"),
        "SubagentInfo": SubagentInfo(id="ses_2", label="explore", status="running"),
        "SubagentSummary": SubagentSummary(
            total=1, running=1, descendants=1, children=[SubagentInfo(id="ses_2", label="explore")]
        ),
        "SessionSubagentsData": SessionSubagentsData(
            session_id="ses_1",
            total=1,
            running=0,
            descendants=1,
            children=[SubagentInfo(id="ses_2", label="plan")],
        ),
        "MessageCreatedData": MessageCreatedData(message=message),
        "MessageUpdatedData": MessageUpdatedData(message=message),
        "MessageCompletedData": MessageCompletedData(message_id="msg_1"),
        "PartUpdatedData": PartUpdatedData(message_id="msg_1", part=part),
        "PartDeltaData": PartDeltaData(message_id="m", part_id="p", delta="x"),
        "ToolCallData": ToolCallData(message_id="m", part_id="p", tool="bash", input={"cmd": "ls"}),
        "ToolResultData": ToolResultData(
            message_id="m", part_id="p", status="ok", output={"x": 1}, duration_ms=3
        ),
        "PermissionRequestedData": PermissionRequestedData(request=request),
        "PermissionResolvedData": PermissionResolvedData(
            request_id="per_1", decision="deny", by="cli"
        ),
        "PtyDataData": PtyDataData(pty_id="p", data="aGk="),
        "PtyExitData": PtyExitData(pty_id="p", code=0),
        "FileChangedData": FileChangedData(path="a", kind="modified"),
        "TurnStartedData": TurnStartedData(message_id="msg_1"),
        "TurnCheckpointData": TurnCheckpointData(
            message_id="msg_1", step=32, attempt=1, max_auto_continues=3, tokens_used=82000
        ),
        "TurnFinishedData": TurnFinishedData(
            message_id="msg_1", reason="completed", duration_ms=12, steps=1
        ),
        "ConsoleCallRequestData": ConsoleCallRequestData(
            messages=2, chars=10, tools=1, roles={"user": 1}
        ),
        "ConsolePrefixData": ConsolePrefixData(
            system_hash="a1b2c3d4e5f6", tools_hash="f6e5d4c3b2a1", reason="first_call"
        ),
        "ConsoleCallUsageData": ConsoleCallUsageData(input=10, output=2, cached=8),
        "ConsoleCallResponseData": ConsoleCallResponseData(text_chars=5, tool_calls=1),
        "ConsoleCallStartedData": ConsoleCallStartedData(
            call_id="call_1", session="ses_1", turn="turn_1", model="m"
        ),
        "ConsoleCallFinishedData": ConsoleCallFinishedData(
            call_id="call_1", cache_hit_rate=0.8, duration_ms=12
        ),
        "CompactionUsageData": CompactionUsageData(input=10, output=2, cached=8),
        "ContextCompactedData": ContextCompactedData(
            session="ses_1",
            floor="msg_1",
            count=1,
            summary_chars=1234,
            dropped_messages=14,
            kept_messages=6,
            before_chars=9000,
            after_chars=2000,
            usage=CompactionUsageData(input=10, output=2, cached=8),
            kept_units=6,
            dropped_units=14,
            mode="auto",
        ),
        "ContextCompactSkippedData": ContextCompactSkippedData(
            session="ses_1", reason="too_small", detail="2 units", mode="auto"
        ),
        "SkillIndexLoadedData": SkillIndexLoadedData(
            names=["demo"],
            sources=["nini"],
            count=1,
            tokens_est=12.5,
            max_tokens=300,
            trimmed=[],
        ),
        "SkillBodyLoadedData": SkillBodyLoadedData(
            name="demo",
            source="nini",
            permission="ask",
            bytes=64,
            tokens_est=16.0,
            truncated=False,
        ),
        "SkillDeniedData": SkillDeniedData(
            name="demo", reason="policy", source="nini", permission="deny"
        ),
        "ErrorData": ErrorData(code="e", message="m"),
        "ResyncRequiredData": ResyncRequiredData(since=1, latest=2),
        "HealthResponse": HealthResponse(),
        "ServerInfo": ServerInfo(server_id="s", version="1", workspace="/w"),
        "CreateSessionInput": CreateSessionInput(title="T"),
        "PromptInput": PromptInput(text="hi"),
        "PromptResult": PromptResult(message_id="m"),
        "ResolvePermissionInput": ResolvePermissionInput(decision="allow"),
        "QuestionOption": QuestionOption(label="A", description="the first"),
        "QuestionPrompt": QuestionPrompt(
            question="Which?", header="pick", options=[QuestionOption(label="A", description="")]
        ),
        "QuestionRequest": QuestionRequest(
            id="qst_1",
            session="ses_1",
            questions=[
                QuestionPrompt(
                    question="Which?",
                    header="pick",
                    options=[QuestionOption(label="A", description="")],
                )
            ],
        ),
        "QuestionRequestedData": QuestionRequestedData(
            request=QuestionRequest(
                id="qst_1",
                session="ses_1",
                questions=[
                    QuestionPrompt(
                        question="Which?",
                        header="pick",
                        options=[QuestionOption(label="A", description="")],
                    )
                ],
            )
        ),
        "QuestionResolved": QuestionResolved(
            request_id="qst_1", answers=[["A"]], by="web", tool_call_id="call_1"
        ),
        "AnswerQuestionsInput": AnswerQuestionsInput(answers=[["A"]], by="web"),
        "FileNode": FileNode(name="a", path="a", type="file"),
        "FileTree": FileTree(),
        "FileContent": FileContent(path="a", content="c", hash="h"),
        "WriteFileInput": WriteFileInput(path="a", content="c"),
        "WriteFileResult": WriteFileResult(hash="h"),
        "FileDiff": FileDiff(path="a", diff=""),
        "PtyCreateInput": PtyCreateInput(cols=80, rows=24),
        "PtyCreateResult": PtyCreateResult(pty_id="p"),
    }


def test_every_registered_model_has_a_sample() -> None:
    assert {m.__name__ for m in CORE_MODELS} == set(_samples())


@pytest.mark.parametrize("model", CORE_MODELS, ids=lambda m: m.__name__)
def test_model_json_round_trip(model: Any) -> None:
    sample = _samples()[model.__name__]
    assert isinstance(sample, model)
    dumped = sample.model_dump_json()
    restored = model.model_validate_json(dumped)
    assert restored == sample, f"{model.__name__} lost data in the JSON round-trip"


@pytest.mark.parametrize("model", CORE_MODELS, ids=lambda m: m.__name__)
def test_model_schema_is_exportable(model: Any) -> None:
    schema = model.model_json_schema(mode="serialization")
    if "$ref" in schema:  # self-referencing models (FileNode) are emitted as a $ref root
        assert schema["$ref"].endswith(model.__name__)
        assert model.__name__ in schema["$defs"]
    else:
        assert schema["title"] == model.__name__
    json.dumps(schema)  # must be JSON-serialisable


# ---------------------------------------------------------------------------
# schema export script
# ---------------------------------------------------------------------------


def test_export_schema_script_builds_every_model() -> None:
    import sys
    from pathlib import Path

    scripts_dir = Path(__file__).resolve().parents[1] / "scripts"
    sys.path.insert(0, str(scripts_dir))
    try:
        import export_schema

        schemas = export_schema.build_schemas()
        index = export_schema.build_index(schemas)
    finally:
        sys.path.remove(str(scripts_dir))

    assert len(schemas) == len(CORE_MODELS) + len(PARAMETERIZED_MODELS)
    assert index["protocol"] == PROTOCOL_VERSION
    assert index["models"]["Event"] == "event.json"
    assert index["models"]["SessionUpdatedData"] == "session_updated_data.json"
    assert index["models"]["SessionSnapshot"] == "session_snapshot.json"
    assert index["models"]["Items[Session]"] == "items_session.json"
    assert schemas["event"]["title"] == "Event"
    assert schemas["items_session"]["title"] == "Items[Session]"
    assert "parts" in schemas["message"]["properties"]


def test_tool_call_data_declares_the_optional_call_id() -> None:
    """T1293: a `tool.call` must name the model call id, not just the part id.

    The snapshot tool part carries ``tool.call_id`` and `question.requested`
    points back with ``tool_call_id``; without the same id on the live event a
    client matching by part id can never render the inline card.
    """
    assert "call_id" in ToolCallData.model_fields
    with_id = ToolCallData(
        message_id="m", part_id="part_1", tool="question", input={}, call_id="call_1"
    )
    assert with_id.model_dump(mode="json")["call_id"] == "call_1"
    legacy = ToolCallData(message_id="m", part_id="p", tool="bash", input={"cmd": "ls"})
    assert "call_id" not in legacy.model_dump(mode="json")


def test_committed_schema_files_are_in_sync() -> None:
    """`schema/` must be regenerated (`python packages/nini-protocol/scripts/export_schema.py`).

    T1133: report **every** stale file at once (the loop used to raise on the
    first mismatch, hiding a second stale envelope schema such as
    `permission_requested_data.json`). Uses the same collector as `--check`.
    """
    import sys
    from pathlib import Path

    scripts_dir = Path(__file__).resolve().parents[1] / "scripts"
    schema_dir = Path(__file__).resolve().parents[1] / "schema"
    sys.path.insert(0, str(scripts_dir))
    try:
        import export_schema

        files = export_schema.render_schema_files()
        stale = export_schema.stale_schema_files(files)
    finally:
        sys.path.remove(str(scripts_dir))

    on_disk = {path.name for path in schema_dir.glob("*.json")}
    extra = sorted(on_disk - set(files))
    assert not stale, (
        f"stale schemas ({len(stale)}): {', '.join(stale)}\n"
        "run `uv run python packages/nini-protocol/scripts/export_schema.py`"
    )
    assert not extra, (
        f"unexpected schema files ({len(extra)}): {', '.join(extra)}\n"
        "run `uv run python packages/nini-protocol/scripts/export_schema.py`"
    )


def test_stale_schema_collector_reports_every_stale_file(tmp_path, monkeypatch) -> None:
    """T1133 counter-proof: two stale files are both named, never just the first."""
    import sys
    from pathlib import Path

    scripts_dir = Path(__file__).resolve().parents[1] / "scripts"
    sys.path.insert(0, str(scripts_dir))
    try:
        import export_schema

        files = export_schema.render_schema_files()
        monkeypatch.setattr(export_schema, "SCHEMA_DIR", tmp_path)
        for name, content in files.items():
            (tmp_path / name).write_text(content, encoding="utf-8")
        stale_names = ["permission_request.json", "permission_requested_data.json"]
        for name in stale_names:
            (tmp_path / name).write_text('{"stale": true}\n', encoding="utf-8")
        assert export_schema.stale_schema_files() == sorted(stale_names)
        assert export_schema.main(["--check"]) == 1
    finally:
        sys.path.remove(str(scripts_dir))


def test_a_failed_turns_data_survives_the_snapshot_round_trip() -> None:
    """`data.error` must not be dropped when a snapshot re-validates a message.

    用户反馈（2026-12-09）：「会话中历史消息丢失」。provider 报错的那一轮没有
    任何 part，错误只在 `message.data.error`；快照把消息重新校验成协议 `Message`
    时如果这个字段不存在，就会被静默丢弃，重载后只剩一个空助手气泡。
    """
    from nini_protocol import Message

    message = Message.model_validate(
        {
            "id": "msg_1",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-09T07:58:09.353Z",
            "parts": [],
            "turn": "turn_1",
            "data": {
                "turn": "turn_1",
                "error": "connect_error",
                "provider_id": "deepseek-mainland",
                "model": "deepseek-flash",
                "detail": "ConnectError: ",
            },
        }
    )
    payload = message.model_dump(mode="json")
    assert payload["data"]["error"] == "connect_error"
    assert payload["data"]["provider_id"] == "deepseek-mainland"

    # An ordinary message keeps the old, byte-identical shape (no empty fields).
    plain = Message.model_validate({"id": "msg_2", "session": "ses_1", "role": "user"}).model_dump(
        mode="json"
    )
    assert "data" not in plain
    assert "content" not in plain
