"""Token gate: REST 401s, query tokens, WS handshake rejection, CORS preflight."""

from __future__ import annotations

import asyncio

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient


def test_api_without_token_is_401(client: TestClient) -> None:
    response = client.get("/api/info", headers={"Authorization": ""})
    assert response.status_code == 401
    assert response.json() == {
        "code": "unauthorized",
        "message": "missing or invalid token",
    }
    assert response.headers["www-authenticate"] == "Bearer"


def test_api_with_wrong_token_is_401(client: TestClient) -> None:
    response = client.get("/api/sessions", headers={"Authorization": "Bearer nope"})
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


def test_query_token_is_accepted(app) -> None:
    with TestClient(app) as test_client:
        response = test_client.get(f"/api/info?token={app.state.token}")
        assert response.status_code == 200
        assert response.json()["protocol"] == 1


def test_bearer_is_case_insensitive(app) -> None:
    with TestClient(app) as test_client:
        response = test_client.get(
            "/api/info", headers={"Authorization": f"bearer {app.state.token}"}
        )
        assert response.status_code == 200


def test_health_ignores_bad_token(app) -> None:
    with TestClient(app) as test_client:
        response = test_client.get("/health", headers={"Authorization": "Bearer nope"})
        assert response.status_code == 200


def test_cors_preflight_is_not_blocked(app) -> None:
    with TestClient(app) as test_client:
        response = test_client.options(
            "/api/sessions",
            headers={
                "Origin": "http://localhost:5173",
                "Access-Control-Request-Method": "POST",
            },
        )
        assert response.status_code == 200
        assert response.headers["access-control-allow-origin"] == "*"


def test_websocket_requires_token(live) -> None:
    async def scenario() -> None:
        with pytest.raises(websockets.exceptions.InvalidStatus) as caught:
            async with websockets.connect(f"{live.ws}/ws?since=0&token=wrong"):
                pass
        assert caught.value.response.status_code == 403

    asyncio.run(scenario())


def test_websocket_accepts_header_token(live) -> None:
    async def scenario() -> None:
        async with websockets.connect(
            f"{live.ws}/ws?since=0", additional_headers={"Authorization": f"Bearer {live.token}"}
        ) as socket:
            hello = await asyncio.wait_for(socket.recv(), 5)
            assert '"server.hello"' in hello

    asyncio.run(scenario())


def test_pty_http_requires_token(live) -> None:
    response = httpx.post(f"{live.http}/api/pty", json={"cols": 80, "rows": 24})
    assert response.status_code == 401
