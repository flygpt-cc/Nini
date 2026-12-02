from fastapi.testclient import TestClient
from nini_relay.app import app


def test_health() -> None:
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    assert response.json()["name"] == "nini-relay"
    assert response.json()["ok"] is True
