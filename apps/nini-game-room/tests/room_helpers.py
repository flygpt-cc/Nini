"""Helpers shared by the nini-game-room tests (not collected: no ``test_`` prefix)."""

from __future__ import annotations

import json
import time
from contextlib import contextmanager
from typing import Any

from starlette.websockets import WebSocketDisconnect

WS_URL = "/v1/game/ws"
CREATE = {
    "t": "room.create",
    "protocol": "nge.room/1",
    "packId": "com.nini.demo.blocks",
    "packVersion": "1.0.0",
    "mode": "realtime",
    "maxPlayers": 4,
    "name": "host",
}


def recv(ws: Any) -> dict[str, Any]:
    return json.loads(ws.receive_text())


def recv_type(ws: Any, expected: str, limit: int = 40) -> dict[str, Any]:
    for _ in range(limit):
        msg = recv(ws)
        if msg.get("t") == expected:
            return msg
    raise AssertionError(f"no {expected!r} frame within {limit} messages")


def wait_until(predicate, timeout: float = 3.0, interval: float = 0.02) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(interval)
    raise AssertionError("condition not met in time")


def send(ws: Any, message: dict[str, Any]) -> None:
    ws.send_text(json.dumps(message))


def create_room(ws: Any, **overrides: Any) -> dict[str, Any]:
    payload = {**CREATE, **overrides}
    send(ws, payload)
    created = recv(ws)
    assert created["t"] == "room.created", created
    return created


def join_room(ws: Any, code: str, name: str = "guest") -> dict[str, Any]:
    send(ws, {"t": "room.join", "protocol": "nge.room/1", "code": code, "name": name})
    joined = recv_type(ws, "room.joined")
    return joined


def start_room(host_ws: Any) -> dict[str, Any]:
    send(host_ws, {"t": "room.start"})
    return recv_type(host_ws, "room.state")


def relay(ws: Any, kind: str, seq: int, payload: Any, tick: int = 1) -> None:
    send(ws, {"t": "room.relay", "kind": kind, "seq": seq, "tick": tick, "payload": payload})


@contextmanager
def open_ws(client: Any):
    with client.websocket_connect(WS_URL) as ws:
        yield ws


@contextmanager
def room_with_guest(client: Any, **create_overrides: Any):
    """Yield (host_ws, guest_ws, created, joined) for a 2-seat lobby."""
    with open_ws(client) as host_ws:
        created = create_room(host_ws, **create_overrides)
        with open_ws(client) as guest_ws:
            joined = join_room(guest_ws, created["code"])
            # host receives room.state for the join
            state = recv_type(host_ws, "room.state")
            assert len(state["room"]["players"]) == 2
            yield host_ws, guest_ws, created, joined


def expect_disconnect(ws: Any, limit: int = 5) -> str:
    """Drain until the server closes; returns the last error/close frame type."""
    last = ""
    for _ in range(limit):
        try:
            msg = recv(ws)
            last = str(msg.get("t", ""))
        except WebSocketDisconnect:
            return last
    return last
