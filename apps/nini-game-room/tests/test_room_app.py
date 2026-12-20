from __future__ import annotations

import pytest
from room_helpers import (
    CREATE,
    create_room,
    expect_disconnect,
    join_room,
    open_ws,
    recv,
    recv_type,
    relay,
    room_with_guest,
    send,
    start_room,
    wait_until,
)
from starlette.websockets import WebSocketDisconnect


def test_health_shape(room_client) -> None:
    _app, client, _settings = room_client
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["name"] == "nini-game-room"
    assert body["version"] == "0.1.0"
    assert body["rooms"] == 0
    assert body["players"] == 0
    assert body["connected"] == 0


def test_create_join_state_broadcast_and_room_info(room_client) -> None:
    _app, client, _settings = room_client
    with open_ws(client) as host_ws:
        created = create_room(host_ws)
        assert len(created["code"]) == 6 and created["code"].isdigit()
        assert created["seat"] == 0
        assert len(created["hostToken"]) >= 16
        assert len(created["seatToken"]) >= 16
        assert created["room"]["status"] == "lobby"
        assert created["room"]["hostSeat"] == 0

        info = client.get(f"/v1/game/rooms/{created['code']}")
        assert info.status_code == 200
        assert info.json()["players"][0]["seat"] == 0

        with open_ws(client) as guest_ws:
            joined = join_room(guest_ws, created["code"], "guest")
            assert joined["seat"] == 1
            assert joined["room"]["players"][1]["name"] == "guest"
            host_state = recv_type(host_ws, "room.state")
            assert len(host_state["room"]["players"]) == 2
            assert client.get("/health").json()["players"] == 2

        # guest socket closed; room still has the seat until grace expires
        host_state = recv_type(host_ws, "room.state")
        assert host_state["room"]["players"][1]["connected"] is False

    assert client.get("/v1/game/rooms/000000").status_code == 404


def test_handshake_and_protocol_errors(room_client) -> None:
    _app, client, _settings = room_client
    with open_ws(client) as ws:
        send(ws, {"t": "room.ping", "ts": 1})
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "bad_message"

        send(
            ws,
            {
                "t": "room.create",
                "protocol": "nge.room/2",
                "packId": "com.p",
                "packVersion": "1.0.0",
                "mode": "turn",
                "maxPlayers": 4,
            },
        )
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "bad_protocol"

        send(
            ws,
            {
                **CREATE,
                "maxPlayers": 9,
            },
        )
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "bad_message"

        ws.send_text("not json")
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "bad_message"

        send(ws, {"t": "room.join", "protocol": "nge.room/1", "code": "999999"})
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "not_found"


def test_room_full_and_start_requires_host(room_client) -> None:
    _app, client, _settings = room_client
    with room_with_guest(client, maxPlayers=2, mode="turn") as (
        host_ws,
        guest_ws,
        created,
        _joined,
    ):
        with open_ws(client) as third_ws:
            send(
                third_ws,
                {"t": "room.join", "protocol": "nge.room/1", "code": created["code"], "name": "3"},
            )
            err = recv(third_ws)
            assert err["t"] == "room.error" and err["code"] == "room_full"

        send(guest_ws, {"t": "room.start"})
        err = recv(guest_ws)
        assert err["t"] == "room.error" and err["code"] == "not_host"

        send(host_ws, {"t": "room.start"})
        state = recv_type(host_ws, "room.state")
        assert state["room"]["status"] == "active"
        guest_state = recv_type(guest_ws, "room.state")
        assert guest_state["room"]["status"] == "active"


def test_host_authoritative_relay_routing(room_client) -> None:
    _app, client, _settings = room_client
    with room_with_guest(client) as (host_ws, guest_ws, _created, _joined):
        start_room(host_ws)
        recv_type(guest_ws, "room.state")

        # client input → host only
        relay(guest_ws, "input", 0, {"axis": [1, 0]}, tick=1)
        incoming = recv(host_ws)
        assert incoming["t"] == "room.relay"
        assert incoming["from"] == 1 and incoming["kind"] == "input"
        assert incoming["payload"] == {"axis": [1, 0]}

        # seq must strictly increase
        relay(guest_ws, "input", 0, {"axis": [0, 0]}, tick=2)
        err = recv(guest_ws)
        assert err["t"] == "room.error" and err["code"] == "bad_message"

        # host snapshot → guest only
        relay(host_ws, "snapshot", 0, {"score": 7}, tick=2)
        snap = recv(guest_ws)
        assert snap["t"] == "room.relay" and snap["from"] == 0 and snap["kind"] == "snapshot"
        assert snap["payload"] == {"score": 7}

        # non-host authoritative frame rejected
        relay(guest_ws, "hash", 1, {"h": "abc"}, tick=3)
        err = recv(guest_ws)
        assert err["t"] == "room.error" and err["code"] == "not_host"

        # host state/hash/event all broadcast
        for i, kind in enumerate(("state", "hash", "event"), start=1):
            relay(host_ws, kind, i, {"kind": kind}, tick=10 + i)
            frame = recv(guest_ws)
            assert frame["t"] == "room.relay" and frame["kind"] == kind


def test_reconnect_within_grace_restores_same_seat(room_client) -> None:
    _app, client, _settings = room_client
    with open_ws(client) as host_ws:
        created = create_room(host_ws)
        with open_ws(client) as guest_ws:
            joined = join_room(guest_ws, created["code"], "guest")
            recv_type(host_ws, "room.state")
            guest_token = joined["seatToken"]
        # guest disconnected; host sees the state
        state = recv_type(host_ws, "room.state")
        assert state["room"]["players"][1]["connected"] is False

        with open_ws(client) as guest_ws2:
            send(
                guest_ws2,
                {
                    "t": "room.reconnect",
                    "protocol": "nge.room/1",
                    "code": created["code"],
                    "seatToken": "token_wrong_000000000000",
                },
            )
            err = recv(guest_ws2)
            assert err["t"] == "room.error" and err["code"] == "bad_token"
            assert expect_disconnect(guest_ws2) is not None

        with open_ws(client) as guest_ws3:
            send(
                guest_ws3,
                {
                    "t": "room.reconnect",
                    "protocol": "nge.room/1",
                    "code": created["code"],
                    "seatToken": guest_token,
                },
            )
            reconnected = recv(guest_ws3)
            assert reconnected["t"] == "room.reconnected"
            assert reconnected["seat"] == joined["seat"]
            assert reconnected["room"]["players"][1]["connected"] is True
            assert "hostToken" not in reconnected
            host_state = recv_type(host_ws, "room.state")
            assert host_state["room"]["players"][1]["connected"] is True


def test_host_disconnect_pauses_then_reconnect_resumes(room_client) -> None:
    _app, client, _settings = room_client
    host_holder = open_ws(client)
    host_ws = host_holder.__enter__()
    created = create_room(host_ws)
    with open_ws(client) as guest_ws:
        joined = join_room(guest_ws, created["code"], "guest")
        recv_type(host_ws, "room.state")
        start_room(host_ws)
        recv_type(guest_ws, "room.state")

        relay(guest_ws, "input", 0, {"x": 1})
        assert recv_type(host_ws, "room.relay")["from"] == joined["seat"]

        # host disconnects → guest sees paused
        host_holder.__exit__(None, None, None)
        paused = recv_type(guest_ws, "room.paused")
        assert paused["graceSeconds"] == 10.0

        # host reconnects with seatToken → resumed broadcast + room active
        host_holder = open_ws(client)
        host_ws = host_holder.__enter__()
        send(
            host_ws,
            {
                "t": "room.reconnect",
                "protocol": "nge.room/1",
                "code": created["code"],
                "seatToken": created["seatToken"],
            },
        )
        reconnected = recv(host_ws)
        assert reconnected["t"] == "room.reconnected"
        assert reconnected["seat"] == 0
        assert reconnected["hostToken"] == created["hostToken"]
        assert reconnected["room"]["status"] == "active"
        assert recv_type(guest_ws, "room.resumed")["t"] == "room.resumed"
        state = recv_type(guest_ws, "room.state")
        assert state["room"]["status"] == "active"
    host_holder.__exit__(None, None, None)


def test_host_explicit_leave_closes_room_for_everyone(room_client) -> None:
    _app, client, _settings = room_client
    with room_with_guest(client) as (host_ws, guest_ws, _created, _joined):
        send(host_ws, {"t": "room.leave"})
        host_closed = recv(host_ws)
        assert host_closed["t"] == "room.closed" and host_closed["reason"] == "host_left"
        guest_closed = recv(guest_ws)
        assert guest_closed["t"] == "room.closed" and guest_closed["reason"] == "host_left"
        with pytest.raises(WebSocketDisconnect):
            recv(guest_ws)


def test_host_grace_timeout_closes_room(make_client) -> None:
    _app, client, _settings = make_client(reconnect_grace=0.15, sweep_interval=0.02)
    host_holder = open_ws(client)
    host_ws = host_holder.__enter__()
    created = create_room(host_ws)
    with open_ws(client) as guest_ws:
        join_room(guest_ws, created["code"], "guest")
        recv_type(host_ws, "room.state")
        host_holder.__exit__(None, None, None)
        paused = recv_type(guest_ws, "room.paused")
        assert paused["t"] == "room.paused"
        closed = recv_type(guest_ws, "room.closed", limit=60)
        assert closed["reason"] == "host_timeout"
        wait_until(lambda: client.get("/health").json()["rooms"] == 0)


def test_room_ttl_closes_idle_room(make_client) -> None:
    _app, client, _settings = make_client(room_ttl=0.2, sweep_interval=0.02)
    with open_ws(client) as host_ws:
        create_room(host_ws)
        assert client.get("/health").json()["rooms"] == 1
        closed = recv_type(host_ws, "room.closed", limit=60)
        assert closed["reason"] == "ttl_expired"
        wait_until(lambda: client.get("/health").json()["rooms"] == 0)


def test_rate_limit_and_frame_limit(make_client) -> None:
    _app, client, _settings = make_client(rate_limit_messages=3)
    with open_ws(client) as ws:
        create_room(ws)  # 1
        send(ws, {"t": "room.ping", "ts": 1})  # 2
        assert recv(ws)["t"] == "room.pong"
        send(ws, {"t": "room.ping", "ts": 2})  # 3
        assert recv(ws)["t"] == "room.pong"
        send(ws, {"t": "room.ping", "ts": 3})  # 4 → rate limited
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "rate_limited"
        assert expect_disconnect(ws) in ("room.error", "room.pong", "")

    _app2, client2, _settings2 = make_client(max_message_bytes=200)
    with open_ws(client2) as ws:
        ws.send_text('{"t":"room.ping","ts":' + "1" * 300 + "}")
        err = recv(ws)
        assert err["t"] == "room.error" and err["code"] == "too_big"
        assert expect_disconnect(ws) in ("room.error", "")


def test_oversize_relay_payload_rejected(make_client) -> None:
    _app, client, _settings = make_client()
    with room_with_guest(client) as (host_ws, guest_ws, _created, _joined):
        start_room(host_ws)
        recv_type(guest_ws, "room.state")
        send(
            guest_ws,
            {
                "t": "room.relay",
                "kind": "input",
                "seq": 0,
                "tick": 0,
                "payload": {"blob": "x" * 20000},
            },
        )
        err = recv(guest_ws)
        assert err["t"] == "room.error" and err["code"] == "too_big"


def test_ping_pong(make_client) -> None:
    _app, client, _settings = make_client()
    with open_ws(client) as ws:
        create_room(ws)
        send(ws, {"t": "room.ping", "ts": 123.5})
        assert recv(ws) == {"t": "room.pong", "ts": 123.5}
