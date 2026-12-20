from __future__ import annotations

import pytest
from nini_game_room.protocol import (
    ProtocolError,
    is_valid_room_code,
    is_valid_token,
    normalize_room_code,
    relay_target,
    validate_client_message,
)


def test_room_codes_and_tokens() -> None:
    assert normalize_room_code("123 456") == "123456"
    assert normalize_room_code("123-456") == "123456"
    assert normalize_room_code("12345") is None
    assert is_valid_room_code("654321")
    assert not is_valid_room_code("65432a")
    assert is_valid_token("seat_token_abcdefghijklmnop1234")
    assert not is_valid_token("short")


def test_valid_client_messages_normalise() -> None:
    msg = validate_client_message(
        {
            "t": "room.create",
            "protocol": "nge.room/1",
            "packId": "com.nini.demo.blocks",
            "packVersion": "1.0.0",
            "mode": "turn",
            "maxPlayers": 8,
            "name": "  房主  ",
        }
    )
    assert msg["name"] == "房主"
    assert (
        validate_client_message({"t": "room.join", "protocol": "nge.room/1", "code": "123456"})[
            "code"
        ]
        == "123456"
    )
    assert (
        validate_client_message(
            {
                "t": "room.reconnect",
                "protocol": "nge.room/1",
                "code": "123456",
                "seatToken": "seat_token_abcdefghijklmnop1234",
            }
        )["t"]
        == "room.reconnect"
    )
    assert validate_client_message({"t": "room.leave"}) == {"t": "room.leave"}
    assert validate_client_message({"t": "room.start"}) == {"t": "room.start"}
    assert validate_client_message({"t": "room.ping", "ts": 12.5})["ts"] == 12.5
    relay = validate_client_message(
        {"t": "room.relay", "kind": "input", "seq": 0, "tick": 3, "payload": {"x": 1}}
    )
    assert relay["kind"] == "input"


@pytest.mark.parametrize(
    "raw, code",
    [
        ({"t": "room.create", "protocol": "nge.room/2"}, "bad_protocol"),
        (
            {
                "t": "room.create",
                "packId": "com.p",
                "packVersion": "1.0.0",
                "mode": "turn",
                "maxPlayers": 2,
            },
            "bad_protocol",
        ),
        ({"t": "room.join", "protocol": "nge.room/1", "code": "12"}, "invalid_room"),
        ({"t": "room.join", "protocol": "nge.room/1"}, "invalid_room"),
        (
            {"t": "room.reconnect", "protocol": "nge.room/1", "code": "123456", "seatToken": "bad"},
            "bad_token",
        ),
        ({"t": "room.nope"}, "bad_message"),
        ({"t": "room.relay", "kind": "video", "seq": 0, "tick": 0, "payload": {}}, "bad_message"),
        ({"t": "room.relay", "kind": "input", "seq": -1, "tick": 0, "payload": {}}, "bad_message"),
        ({"t": "room.ping", "ts": "x"}, "bad_message"),
        ("not a dict", "bad_message"),
    ],
)
def test_invalid_messages_raise_protocol_error(raw, code: str) -> None:
    with pytest.raises(ProtocolError) as excinfo:
        validate_client_message(raw)
    assert excinfo.value.code == code


def test_create_limits_and_relay_payload_cap() -> None:
    base = {
        "t": "room.create",
        "protocol": "nge.room/1",
        "packId": "com.p",
        "packVersion": "1.0.0",
        "mode": "turn",
        "maxPlayers": 4,
    }
    for bad_players in (1, 9, True, 2.5):
        with pytest.raises(ProtocolError):
            validate_client_message({**base, "maxPlayers": bad_players})
    with pytest.raises(ProtocolError) as excinfo:
        validate_client_message(
            {
                "t": "room.relay",
                "kind": "input",
                "seq": 0,
                "tick": 0,
                "payload": {"blob": "x" * 20000},
            }
        )
    assert excinfo.value.code == "too_big"


def test_host_authoritative_relay_targets() -> None:
    assert relay_target("input", False) == "host"
    assert relay_target("input", True) == "clients"
    for kind in ("snapshot", "state", "hash", "event"):
        assert relay_target(kind, True) == "clients"
        assert relay_target(kind, False) == "rejected"
