from __future__ import annotations

import json

import pytest
from nini_relay.protocol import MAX_PAYLOAD_BYTES, dumps, message_guard
from nini_relay.settings import Settings
from relay_helpers import (
    AGENT_URL,
    bridged,
    expect_close,
    expect_denial,
    expect_error,
    recv_frame,
    recv_type,
    send_frame,
)

# Contract §15 lets one WS RPC carry an 8 MiB body, so 8 MiB is the default cap.
EIGHT_MIB = 8 * 1024 * 1024

# Small caps keep the boundary assertions cheap while covering the same code path.
SMALL_LIMITS = [1024, 64 * 1024]


def test_default_payload_limit_is_eight_mib() -> None:
    settings = Settings()
    assert MAX_PAYLOAD_BYTES == EIGHT_MIB
    assert settings.max_payload_bytes == EIGHT_MIB
    # the raw JSON text cap must leave room for base64 + envelope
    assert settings.frame_limit() > EIGHT_MIB


def test_env_override_changes_the_payload_cap(monkeypatch) -> None:
    monkeypatch.setenv("NINI_RELAY_MAX_PAYLOAD", str(1024 * 1024))
    settings = Settings.from_env()
    assert settings.max_payload_bytes == 1024 * 1024
    # the raw text guard follows the payload cap, not the 8 MiB default
    assert settings.frame_limit() == message_guard(1024 * 1024)


def test_legacy_payload_env_is_still_accepted(monkeypatch) -> None:
    monkeypatch.delenv("NINI_RELAY_MAX_PAYLOAD", raising=False)
    monkeypatch.setenv("NINI_RELAY_MAX_PAYLOAD_BYTES", "2048")
    assert Settings.from_env().max_payload_bytes == 2048


def test_small_cap_derives_the_raw_message_guard() -> None:
    assert Settings(max_payload_bytes=1024).frame_limit() == message_guard(1024)


@pytest.mark.parametrize("limit", SMALL_LIMITS)
def test_payload_at_limit_passes_both_directions(make_client, limit: int) -> None:
    _app, client = make_client(max_payload_bytes=limit)
    blob = b"y" * limit
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, blob)
        assert recv_frame(agent_ws) == (ch, blob)
        send_frame(agent_ws, ch, blob)
        assert recv_frame(client_ws) == (ch, blob)


@pytest.mark.parametrize("limit", SMALL_LIMITS)
def test_payload_one_byte_over_limit_from_machine_disconnects(make_client, limit: int) -> None:
    _app, client = make_client(max_payload_bytes=limit)
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(agent_ws, ch, b"x" * (limit + 1))
        assert recv_type(client_ws, "error")["code"] == "machine_offline"
        expect_close(client_ws, 4411)
        expect_close(agent_ws, 1009)


@pytest.mark.parametrize("limit", SMALL_LIMITS)
def test_payload_one_byte_over_limit_from_client_disconnects(make_client, limit: int) -> None:
    _app, client = make_client(max_payload_bytes=limit)
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, b"x" * (limit + 1))
        assert recv_type(client_ws, "error")["code"] == "frame_too_big"
        expect_close(client_ws, 1009)
        assert recv_type(agent_ws, "close")["ch"] == ch


def test_eight_mib_payload_passes_on_default_settings(client) -> None:
    blob = b"\x00" * EIGHT_MIB
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, blob)
        got_ch, got_payload = recv_frame(agent_ws)
        assert got_ch == ch
        assert len(got_payload) == EIGHT_MIB
        assert got_payload == blob

        send_frame(agent_ws, ch, blob[::-1])
        assert recv_frame(client_ws)[1] == blob[::-1]


def test_eight_mib_plus_one_from_machine_disconnects(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(agent_ws, ch, b"x" * (EIGHT_MIB + 1))
        assert recv_type(client_ws, "error")["code"] == "machine_offline"
        expect_close(client_ws, 4411)
        expect_close(agent_ws, 1009)


def test_eight_mib_plus_one_from_client_disconnects(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, b"x" * (EIGHT_MIB + 1))
        assert recv_type(client_ws, "error")["code"] == "frame_too_big"
        expect_close(client_ws, 1009)
        assert recv_type(agent_ws, "close")["ch"] == ch


@pytest.mark.parametrize("limit", [1024])
def test_raw_message_guard_rejects_before_parsing(make_client, limit: int) -> None:
    app, client = make_client(max_payload_bytes=limit)
    guard = app.state.settings.frame_limit()
    with bridged(client) as (agent_ws, _client_ws, _ch):
        # longer than the raw text guard, so it is refused before base64 parsing
        agent_ws.send_text(dumps({"t": "frame", "ch": "ch_000001", "payload": "A" * (guard + 1)}))
        expect_close(agent_ws, 1009)


def test_websocket_handshake_rate_limit_returns_429(make_client) -> None:
    _app, client = make_client(rate_limit_per_min=1)
    with client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1")):
        pass

    denial = expect_denial(client, AGENT_URL.format(machine="mac-2", key="k2"), status=429)
    assert denial.json()["code"] == "rate_limited"
    assert "retry-after" in denial.headers


def test_pairing_http_rate_limit_returns_429(make_client) -> None:
    _app, client = make_client(rate_limit_per_min=1)
    with client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1")):
        response = client.post("/v1/pairing", json={"machine": "mac-1", "key": "k1"})
        assert response.status_code == 429
        assert response.json()["code"] == "rate_limited"
        assert response.headers["retry-after"].isdigit()


def test_agent_handshake_with_wrong_key_returns_401(client) -> None:
    with client.websocket_connect(AGENT_URL.format(machine="mac-1", key="real")):
        pass

    denial = expect_denial(client, AGENT_URL.format(machine="mac-1", key="fake"), status=401)
    assert denial.json()["code"] == "invalid_key"


def test_agent_handshake_without_params_returns_400(client) -> None:
    denial = expect_denial(client, "/v1/agent?machine=mac-1", status=400)
    assert denial.json()["code"] == "bad_request"


def test_invalid_pairing_code_reports_before_closing(client) -> None:
    with client.websocket_connect("/v1/client?code=000000") as client_ws:
        assert expect_error(client_ws, "invalid_code")["code"] == "invalid_code"
        expect_close(client_ws, 4404)


def test_client_with_non_numeric_code_is_rejected(client) -> None:
    with client.websocket_connect("/v1/client?code=abcdef") as client_ws:
        assert json.loads(client_ws.receive_text())["code"] == "invalid_code"


def test_non_ascii_machine_key_is_a_401_not_a_500(client) -> None:
    with client.websocket_connect(AGENT_URL.format(machine="mac-1", key="real")):
        pass
    denial = expect_denial(client, "/v1/agent?machine=mac-1&key=%E9%94%AE", status=401)
    assert denial.json()["code"] == "invalid_key"


def test_unicode_digit_pairing_code_is_rejected(client) -> None:
    with client.websocket_connect("/v1/client?code=%D9%A1%D9%A2%D9%A3%D9%A4%D9%A5%D9%A6") as ws:
        assert expect_error(ws, "invalid_code")["code"] == "invalid_code"
        expect_close(ws, 4404)
