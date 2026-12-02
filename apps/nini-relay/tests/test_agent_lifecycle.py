from __future__ import annotations

from nini_relay.protocol import dumps
from relay_helpers import (
    AGENT_URL,
    CLIENT_URL,
    agent,
    bridged,
    close_channel,
    expect_close,
    issue_code,
    pair,
    recv,
    recv_frame,
    recv_type,
    send_frame,
    settle,
    wait_until,
)


def test_duplicate_machine_id_kicks_the_old_connection(client) -> None:
    with agent(client, "mac-1", "k1") as first:
        second_session = client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1"))
        second = second_session.__enter__()
        try:
            assert recv(second)["t"] == "ready"
            expect_close(first, 4409)
            assert client.get("/health").json()["machines"] == 1
        finally:
            second_session.__exit__(None, None, None)


def test_replacement_closes_old_channels_and_notifies_clients(client) -> None:
    first_session = client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1"))
    first = first_session.__enter__()
    assert recv(first)["t"] == "ready"
    try:
        code = issue_code(client, "mac-1", "k1")
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            assert recv(client_ws)["t"] == "route"
            assert recv_type(first, "open")["ch"]

            with agent(client, "mac-1", "k1"):
                assert recv_type(client_ws, "error")["code"] == "machine_replaced"
                expect_close(client_ws, 4411)
                assert client.get("/health").json()["machines"] == 1
    finally:
        first_session.__exit__(None, None, None)

    settle()
    assert client.get("/health").json()["machines"] == 0


def test_machine_disconnect_cleans_the_registry(client) -> None:
    session = client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1"))
    agent_ws = session.__enter__()
    assert recv(agent_ws)["t"] == "ready"
    try:
        code = issue_code(client, "mac-1", "k1")
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            assert recv(client_ws)["t"] == "route"
            assert recv_type(agent_ws, "open")

            session.__exit__(None, None, None)  # machine drops mid-session
            session = None

            wait_until(lambda: client.get("/health").json()["machines"] == 0)
            wait_until(lambda: client.get("/health").json()["clients"] == 0)
    finally:
        if session is not None:
            session.__exit__(None, None, None)


def test_machine_reconnect_keeps_its_key_and_can_pair_again(client) -> None:
    with agent(client, "mac-1", "k1"):
        pass
    settle()

    # key memory survives disconnects: pairing still works, wrong key still fails
    assert pair(client, "mac-1", "k1").status_code == 200
    assert pair(client, "mac-1", "nope").status_code == 401

    with agent(client, "mac-1", "k1"):
        code = issue_code(client, "mac-1", "k1")
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            assert recv(client_ws)["t"] == "route"


def test_heartbeat_timeout_drops_a_silent_machine(make_client) -> None:
    _app, client = make_client(ping_interval=0.05, pong_timeout=0.12)
    with client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1")) as agent_ws:
        assert recv(agent_ws)["t"] == "ready"
        expect_close(agent_ws, 4408)  # never answers a ping
    wait_until(lambda: client.get("/health").json()["machines"] == 0)


def test_heartbeat_keeps_a_replying_machine_alive(make_client) -> None:
    _app, client = make_client(ping_interval=0.1, pong_timeout=1.0)
    with client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1")) as agent_ws:
        assert recv(agent_ws)["t"] == "ready"
        for _ in range(3):
            assert recv(agent_ws)["t"] == "ping"
            agent_ws.send_text(dumps({"t": "pong"}))
        assert client.get("/health").json()["machines"] == 1


def test_heartbeat_timeout_also_closes_bridged_clients(make_client) -> None:
    # Generous vs. a loaded CI box (a 50 ms schedule slips easily) but still fast.
    _app, client = make_client(ping_interval=0.1, pong_timeout=0.3)
    with agent(client, "mac-1", "k1") as agent_ws:
        code = issue_code(client, "mac-1", "k1")
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            assert recv(client_ws)["t"] == "route"
            # agent never answers pings -> relay drops it and closes the channel
            expect_close(agent_ws, 4408)
            assert recv_type(client_ws, "error")["code"] == "machine_offline"
            expect_close(client_ws, 4411)

    wait_until(lambda: client.get("/health").json()["clients"] == 0)


def test_bridged_channel_survives_many_frames(client) -> None:
    with bridged(client) as (agent_ws, client_ws, ch):
        for i in range(20):
            send_frame(agent_ws, ch, f"m-{i}".encode())
            assert recv_frame(client_ws)[1] == f"m-{i}".encode()
        assert client.get("/health").json()["clients"] == 1
        close_channel(client_ws)
        assert recv_type(agent_ws, "close")["ch"] == ch


def test_machine_with_traffic_but_no_pong_stays_alive(make_client) -> None:
    """Liveness is any inbound traffic, so a service that ignores `ping` still works."""
    import time

    _app, client = make_client(ping_interval=0.1, pong_timeout=1.0)
    with agent(client, "mac-1", "k1") as agent_ws:
        code = issue_code(client, "mac-1", "k1")
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            route = recv(client_ws)
            ch = route["ch"]
            assert recv_type(agent_ws, "open")["ch"] == ch
            for i in range(6):  # never answer a ping, only stream frames to the client
                send_frame(agent_ws, ch, f"tick-{i}".encode())
                assert recv_frame(client_ws)[1] == f"tick-{i}".encode()
                time.sleep(0.05)
            assert client.get("/health").json()["machines"] == 1
