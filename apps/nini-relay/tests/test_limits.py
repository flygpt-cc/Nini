from __future__ import annotations

import json

from helpers import (
    AGENT_URL,
    bridged,
    expect_close,
    expect_denial,
    expect_error,
    recv_type,
    send_frame,
)
from nini_relay.protocol import MAX_PAYLOAD_BYTES, dumps


def test_oversize_payload_from_machine_closes_both_sides(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(agent_ws, ch, b"x" * (MAX_PAYLOAD_BYTES + 1))
        assert recv_type(client_ws, "error")["code"] == "machine_offline"
        expect_close(client_ws, 4411)
        expect_close(agent_ws, 1009)


def test_oversize_payload_from_client_closes_client(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, b"x" * (MAX_PAYLOAD_BYTES + 1))
        assert recv_type(client_ws, "error")["code"] == "frame_too_big"
        expect_close(client_ws, 1009)
        assert recv_type(agent_ws, "close")["ch"] == ch


def test_oversize_raw_message_is_rejected_before_parsing(client) -> None:
    with bridged(client) as (agent_ws, _client_ws, _ch):
        # 2 MiB of payload -> ~2.7 MiB of base64, above the raw text guard
        agent_ws.send_text(dumps({"t": "frame", "ch": "ch_000001", "payload": "A" * (2 << 20)}))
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
