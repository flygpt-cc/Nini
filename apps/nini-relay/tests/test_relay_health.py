from __future__ import annotations

from relay_helpers import agent, issue_code, recv, settle


def test_health_shape(client) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["name"] == "nini-relay"
    assert body["version"]
    assert body["machines"] == 0
    assert body["clients"] == 0


def test_health_tracks_machines_and_clients(client) -> None:
    with agent(client):
        assert client.get("/health").json()["machines"] == 1

        code = issue_code(client)
        with client.websocket_connect(f"/v1/client?code={code}") as client_ws:
            assert recv(client_ws)["t"] == "route"
            body = client.get("/health").json()
            assert (body["machines"], body["clients"]) == (1, 1)

        settle()
        assert client.get("/health").json()["clients"] == 0

    settle()
    assert client.get("/health").json()["machines"] == 0
