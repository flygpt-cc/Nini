"""Framing, error codes and wire conversion (contract §25)."""

from __future__ import annotations

import json

import pytest
from nini_adapter import protocol
from nini_protocol import Message, Part, Session


def test_encode_is_one_newline_terminated_json_object() -> None:
    raw = protocol.encode({"jsonrpc": "2.0", "id": 1, "method": "ping"})
    assert raw.endswith(b"\n")
    assert raw.count(b"\n") == 1
    assert json.loads(raw) == {"jsonrpc": "2.0", "id": 1, "method": "ping"}


def test_decode_roundtrip_of_every_frame_kind() -> None:
    req = protocol.decode(protocol.encode(protocol.request(7, "prompt", {"session": "s1"})))
    assert protocol.is_request(req)
    note = protocol.decode(protocol.encode(protocol.notification("event", {"seq": 1})))
    assert protocol.is_notification(note)
    response = protocol.decode(protocol.encode(protocol.result(7, {"ok": True})))
    assert protocol.is_response(response)


def test_decode_rejects_junk_with_the_jsonrpc_codes() -> None:
    with pytest.raises(protocol.AdapterError) as bad_json:
        protocol.decode(b"{not json")
    assert bad_json.value.code == protocol.PARSE_ERROR

    with pytest.raises(protocol.AdapterError) as not_object:
        protocol.decode(b"[1, 2]")
    assert not_object.value.code == protocol.INVALID_REQUEST

    with pytest.raises(protocol.AdapterError) as wrong_version:
        protocol.decode(b'{"jsonrpc": "1.0", "id": 1, "method": "x"}')
    assert wrong_version.value.code == protocol.INVALID_REQUEST


def test_contract_error_codes_are_stable() -> None:
    assert protocol.SESSION_NOT_FOUND == -32010
    assert protocol.SESSION_BUSY == -32011
    assert protocol.ADAPTER_FAILED == -32012
    assert protocol.METHOD_NOT_FOUND == -32601
    assert protocol.INVALID_PARAMS == -32602
    assert protocol.ERROR_NAMES[protocol.SESSION_BUSY] == "session_busy"
    # The 9 methods the contract freezes; additive features stay out of it.
    assert len(protocol.METHODS) == 9
    assert "permissions.resolve" in protocol.METHODS
    # §35 `sessions.rename` is an optional extension, exactly like §32
    # `sessions.pin`: dispatched and advertised, but not a required method.
    assert "sessions.rename" not in protocol.METHODS
    assert "sessions.pin" not in protocol.METHODS
    # The agent-history pair is additive too: the frozen 9 do not move.
    assert "sessions.remote" in protocol.OPTIONAL_METHODS
    assert "sessions.adopt" in protocol.OPTIONAL_METHODS
    assert "sessions.remote" not in protocol.METHODS
    assert "sessions.adopt" not in protocol.METHODS


def test_error_frame_carries_a_machine_readable_name() -> None:
    frame = protocol.error(3, protocol.SESSION_BUSY, "already running", {"session": "s1"})
    assert frame["id"] == 3
    assert frame["error"]["code"] == -32011
    assert frame["error"]["data"] == {"code": "session_busy", "session": "s1"}


def test_params_helpers_map_bad_input_to_invalid_params() -> None:
    with pytest.raises(protocol.InvalidParams):
        protocol.require_str({}, "session")
    with pytest.raises(protocol.InvalidParams):
        protocol.require_str({"session": ""}, "session")
    assert protocol.optional_int({"limit": 5}, "limit", 50) == 5
    assert protocol.optional_int({}, "limit", 50) == 50
    with pytest.raises(protocol.InvalidParams):
        protocol.optional_int({"limit": True}, "limit", 50)
    with pytest.raises(protocol.InvalidParams):
        protocol.optional_int({"limit": 0}, "limit", 50)


def test_models_roundtrip_and_messages_always_carry_parts() -> None:
    session = Session(id="s1", title="hello")
    parsed = protocol.session_from_wire(protocol.to_wire(session))
    assert parsed.id == "s1" and parsed.title == "hello"

    bare = {"id": "m1", "session": "s1", "role": "assistant"}
    message = protocol.message_from_wire(bare)
    assert isinstance(message, Message)
    assert message.parts == []  # REST reads need parts (contract v1.1 §11.1)

    part = Part(id="p1", message_id="m1", type="text", text="hi")
    assert protocol.part_to_wire(part)["type"] == "text"
