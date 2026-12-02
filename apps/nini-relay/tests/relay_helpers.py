"""Helpers shared by the relay tests (not collected: no `test_` prefix)."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import pytest
from nini_relay.pairing import generate_pairing_code, pairing_code_hash
from nini_relay.protocol import dumps, encode_payload
from starlette.websockets import WebSocketDisconnect

AGENT_URL = "/v1/agent?machine={machine}&key={key}"
CLIENT_URL = "/v1/client?code={code}"
HASH_CLIENT_URL = "/v1/client?h={code_hash}"


def settle(seconds: float = 0.05) -> None:
    """Give the server-side cleanup task a chance to run."""
    time.sleep(seconds)


def wait_until(predicate, timeout: float = 2.0, interval: float = 0.02) -> None:
    """Poll until `predicate()` is truthy (TestClient teardown is asynchronous)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(interval)
    raise AssertionError("condition not met in time")


def close_channel(ws: Any) -> None:
    """Ask the relay to close the channel from the peer side (deterministic)."""
    ws.send_text(dumps({"t": "close"}))


def recv(ws: Any) -> dict[str, Any]:
    return json.loads(ws.receive_text())


def recv_type(ws: Any, expected: str, limit: int = 50) -> dict[str, Any]:
    for _ in range(limit):
        msg = recv(ws)
        if msg.get("t") == expected:
            return msg
    raise AssertionError(f"no {expected!r} frame within {limit} messages")


@contextmanager
def agent(client: Any, machine: str = "mac-1", key: str = "key-1") -> Iterator[Any]:
    with client.websocket_connect(AGENT_URL.format(machine=machine, key=key)) as ws:
        ready = recv(ws)
        assert ready["t"] == "ready", ready
        assert ready["machine"] == machine
        yield ws


@contextmanager
def bridged(
    client: Any, machine: str = "mac-1", key: str = "key-1"
) -> Iterator[tuple[Any, Any, str]]:
    """Open an agent, mint a code, attach a client; yields (agent_ws, client_ws, ch)."""
    with agent(client, machine, key) as agent_ws:
        code = issue_code(client, machine=machine, key=key)
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            route = recv(client_ws)
            assert route["t"] == "route", route
            opened = recv_type(agent_ws, "open")
            assert opened["ch"] == route["ch"]
            yield agent_ws, client_ws, route["ch"]


def pair(client: Any, machine: str = "mac-1", key: str = "key-1", **body: Any) -> Any:
    return client.post("/v1/pairing", json={"machine": machine, "key": key, **body})


def issue_code(client: Any, machine: str = "mac-1", key: str = "key-1", **body: Any) -> str:
    response = pair(client, machine, key, **body)
    assert response.status_code == 200, response.text
    return response.json()["code"]


def register_code(
    client: Any,
    machine: str = "mac-1",
    key: str = "key-1",
    *,
    code: str | None = None,
    single_use: bool = True,
    ttl: float | None = None,
) -> str:
    """Register a service-style code hash; returns the hash for `?h=`."""
    plaintext = code or generate_pairing_code()
    body: dict[str, Any] = {
        "machine": machine,
        "key": key,
        "code_hash": pairing_code_hash(plaintext),
        "single_use": single_use,
    }
    if ttl is not None:
        body["ttl"] = ttl
    response = client.post("/v1/pairing/register", json=body)
    assert response.status_code == 200, response.text
    return str(body["code_hash"])


def send_frame(ws: Any, ch: str, payload: bytes) -> None:
    ws.send_text(dumps({"t": "frame", "ch": ch, "payload": encode_payload(payload)}))


def recv_frame(ws: Any, limit: int = 50) -> tuple[str, bytes]:
    msg = recv_type(ws, "frame", limit)
    import base64

    return msg["ch"], base64.b64decode(msg["payload"])


def expect_close(ws: Any, code: int | None = None) -> WebSocketDisconnect:
    """Drain until the socket closes; assert the close code when given."""
    with pytest.raises(WebSocketDisconnect) as excinfo:
        for _ in range(100):
            ws.receive_text()
    if code is not None:
        assert excinfo.value.code == code, (excinfo.value.code, excinfo.value.reason)
    return excinfo.value


def expect_error(ws: Any, code: str) -> dict[str, Any]:
    for _ in range(50):
        msg = recv(ws)
        if msg.get("t") == "error" and msg.get("code") == code:
            return msg
    raise AssertionError(f"no error frame with code {code!r}")


def expect_denial(client: Any, url: str, status: int, headers: dict[str, str] | None = None):
    """Assert the websocket upgrade was refused with a real HTTP status."""
    from starlette.testclient import WebSocketDenialResponse

    kwargs = {"headers": headers} if headers else {}
    with pytest.raises(WebSocketDenialResponse) as excinfo:
        with client.websocket_connect(url, **kwargs):
            pass
    assert excinfo.value.status_code == status, excinfo.value.content
    return excinfo.value
