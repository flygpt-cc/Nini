"""T1412: Private Network Access preflight for a public HTTPS console.

Chrome, from a public HTTPS page (`https://nini.flygpt.cc/console`), asks the
local daemon on 127.0.0.1 to allow the cross-origin request by sending
`Access-Control-Request-Private-Network: true` on the preflight. Starlette's
CORSMiddleware answers 400 `Disallowed CORS private-network` unless
`allow_private_network=True`.
"""

from __future__ import annotations

from fastapi.testclient import TestClient


def test_private_network_preflight_is_allowed(app) -> None:
    with TestClient(app) as test_client:
        response = test_client.options(
            "/api/info",
            headers={
                "Origin": "https://nini.flygpt.cc",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization",
                "Access-Control-Request-Private-Network": "true",
            },
        )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
    assert response.headers["access-control-allow-private-network"] == "true"
    assert "authorization" in response.headers["access-control-allow-headers"].lower()


def test_plain_preflight_is_unchanged(app) -> None:
    with TestClient(app) as test_client:
        response = test_client.options(
            "/api/info",
            headers={
                "Origin": "https://nini.flygpt.cc",
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization",
            },
        )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
    assert "access-control-allow-private-network" not in response.headers


def test_get_with_origin_still_allows_cross_origin(client: TestClient) -> None:
    response = client.get("/api/info", headers={"Origin": "https://nini.flygpt.cc"})
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
