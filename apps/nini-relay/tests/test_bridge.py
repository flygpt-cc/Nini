from __future__ import annotations

from nini_relay.protocol import dumps, encode_payload
from relay_helpers import (
    CLIENT_URL,
    HASH_CLIENT_URL,
    agent,
    bridged,
    close_channel,
    expect_close,
    issue_code,
    recv,
    recv_frame,
    recv_type,
    register_code,
    send_frame,
    settle,
    wait_until,
)


def test_route_then_bidirectional_frames(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, b"hello machine")
        assert recv_frame(agent_ws) == (ch, b"hello machine")

        send_frame(agent_ws, ch, b"hello client")
        assert recv_frame(client_ws) == (ch, b"hello client")


def test_binary_payload_roundtrip(client) -> None:
    blob = bytes(range(256)) * 4  # 1 KiB of non-UTF8 bytes
    with bridged(client) as (agent_ws, client_ws, ch):
        send_frame(client_ws, ch, blob)
        assert recv_frame(agent_ws)[1] == blob
        send_frame(agent_ws, ch, blob[::-1])
        assert recv_frame(client_ws)[1] == blob[::-1]


def test_client_close_frame_notifies_machine(client) -> None:
    with agent(client) as agent_ws:
        code = issue_code(client)
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            assert recv(client_ws)["t"] == "route"
            assert recv_type(agent_ws, "open")["ch"]

            close_channel(client_ws)

            closed = recv_type(agent_ws, "close")
            assert closed["reason"] == "client_close"
        wait_until(lambda: client.get("/health").json()["clients"] == 0)


def test_hard_client_disconnect_releases_the_channel(client) -> None:
    with agent(client) as agent_ws:
        code = issue_code(client)
        session = client.websocket_connect(CLIENT_URL.format(code=code))
        client_ws = session.__enter__()
        assert recv(client_ws)["t"] == "route"
        assert recv_type(agent_ws, "open")

        session.__exit__(None, None, None)  # socket vanishes without a close frame

        wait_until(lambda: client.get("/health").json()["clients"] == 0)


def test_machine_close_frame_closes_the_client(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        agent_ws.send_text(dumps({"t": "close", "ch": ch}))
        expect_close(client_ws, 1000)
        wait_until(lambda: client.get("/health").json()["clients"] == 0)


def test_client_frame_on_foreign_channel_is_rejected(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        client_ws.send_text(
            dumps({"t": "frame", "ch": "ch_999999", "payload": encode_payload(b"x")})
        )
        assert recv_type(client_ws, "error")["code"] == "bad_channel"
        # the bridge must survive a bad frame
        send_frame(client_ws, ch, b"still alive")
        assert recv_frame(agent_ws)[1] == b"still alive"


def test_client_bad_base64_is_rejected(client) -> None:
    with bridged(client) as (_agent_ws, client_ws, ch):
        client_ws.send_text(dumps({"t": "frame", "ch": ch, "payload": "not base64!!"}))
        assert recv_type(client_ws, "error")["code"] == "bad_payload"


def test_client_bad_json_is_rejected(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        client_ws.send_text("{not json")
        assert recv_type(client_ws, "error")["code"] == "bad_frame"
        send_frame(client_ws, ch, b"ok")
        assert recv_frame(agent_ws)[1] == b"ok"


def test_client_unknown_frame_type_is_rejected(client) -> None:
    with bridged(client) as (_agent_ws, client_ws, _ch):
        client_ws.send_text(dumps({"t": "prompt", "text": "hi"}))
        assert recv_type(client_ws, "error")["code"] == "unknown_type"


def test_machine_frame_on_foreign_channel_is_rejected(client) -> None:
    with bridged(client) as (agent_ws, _client_ws, _ch):
        agent_ws.send_text(
            dumps({"t": "frame", "ch": "ch_999999", "payload": encode_payload(b"x")})
        )
        assert recv_type(agent_ws, "error")["code"] == "bad_channel"


def test_ping_pong_is_answered(client) -> None:
    with bridged(client) as (agent_ws, client_ws, _ch):
        client_ws.send_text(dumps({"t": "ping"}))
        assert recv_type(client_ws, "pong")["t"] == "pong"
        agent_ws.send_text(dumps({"t": "ping"}))
        assert recv_type(agent_ws, "pong")["t"] == "pong"


def test_channel_ids_are_allocated_per_client(client) -> None:
    with agent(client) as agent_ws:
        channels = set()
        for _ in range(3):
            code = issue_code(client)
            with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
                route = recv(client_ws)
                open_msg = recv_type(agent_ws, "open")
                assert open_msg["ch"] == route["ch"]
                channels.add(route["ch"])
                close_channel(client_ws)
                assert recv_type(agent_ws, "close")["ch"] == route["ch"]
        assert len(channels) == 3
        settle()


def test_two_clients_can_attach_with_one_multi_use_code(client) -> None:
    """Contract §16: `single_use=false` keeps the code valid for every client in the TTL."""
    with agent(client) as agent_ws:
        code_hash = register_code(client, single_use=False)
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=code_hash)) as first:
            first_route = recv(first)
            assert recv_type(agent_ws, "open")["ch"] == first_route["ch"]

            with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=code_hash)) as second:
                second_route = recv(second)
                assert recv_type(agent_ws, "open")["ch"] == second_route["ch"]
                assert first_route["ch"] != second_route["ch"]

                send_frame(second, second_route["ch"], b"only-second")
                assert recv_frame(agent_ws) == (second_route["ch"], b"only-second")
                assert client.get("/health").json()["clients"] == 2
