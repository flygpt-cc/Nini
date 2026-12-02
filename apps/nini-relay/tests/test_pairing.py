from __future__ import annotations

import time
from datetime import UTC, datetime

from relay_helpers import CLIENT_URL, agent, expect_error, issue_code, pair, recv


def test_pairing_code_is_six_digits_with_default_ttl(client) -> None:
    with agent(client):
        response = pair(client)
        assert response.status_code == 200
        body = response.json()
        assert len(body["code"]) == 6
        assert body["code"].isdigit()
        expires = datetime.strptime(body["expires_at"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
        ttl = (expires - datetime.now(UTC)).total_seconds()
        assert 290 <= ttl <= 300, ttl


def test_pairing_requires_a_connected_machine(client) -> None:
    response = pair(client, machine="ghost", key="whatever")
    assert response.status_code == 401
    assert response.json()["code"] == "machine_not_registered"


def test_pairing_rejects_wrong_machine_key(client) -> None:
    with agent(client, "mac-1", "real-key"):
        response = pair(client, "mac-1", "wrong-key")
        assert response.status_code == 401
        assert response.json()["code"] == "invalid_key"


def test_pairing_custom_code_is_honoured_and_unique(client) -> None:
    with agent(client, "mac-1", "k1"), agent(client, "mac-2", "k2"):
        first = pair(client, "mac-1", "k1", code="424242")
        assert first.status_code == 200
        assert first.json()["code"] == "424242"

        second = pair(client, "mac-2", "k2", code="424242")
        assert second.status_code == 409
        assert second.json()["code"] == "code_taken"


def test_reissuing_invalidates_the_previous_code(client) -> None:
    with agent(client):
        first = issue_code(client)
        second = issue_code(client)
        if first != second:  # 1-in-a-million random collision, assert both paths valid
            with client.websocket_connect(CLIENT_URL.format(code=first)) as client_ws:
                assert expect_error(client_ws, "invalid_code")["code"] == "invalid_code"
        with client.websocket_connect(CLIENT_URL.format(code=second)) as client_ws:
            assert recv(client_ws)["t"] == "route"


def test_expired_code_is_rejected(client) -> None:
    with agent(client):
        code = issue_code(client, ttl=0.2)
        time.sleep(0.3)
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            expect_error(client_ws, "invalid_code")
        # the lazy purge must not leak the dead entry into /health bookkeeping
        assert client.get("/health").status_code == 200


def test_ttl_bounds_are_validated(client) -> None:
    with agent(client):
        assert pair(client, ttl=0).status_code == 400
        assert pair(client, ttl=99999).status_code == 400
        assert pair(client, code="12ab").status_code == 400


def test_code_survives_machine_disconnect_but_client_is_told_offline(client) -> None:
    with agent(client):
        code = issue_code(client)
    time.sleep(0.05)  # let the agent teardown finish

    with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
        assert expect_error(client_ws, "machine_offline")["code"] == "machine_offline"
