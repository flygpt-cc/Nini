from fastapi.testclient import TestClient
from nini_service.app import app


def test_health() -> None:
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    assert response.json() == {"ok": True, "name": "nini-service", "version": "0.1.0"}


def test_protocol_is_wired() -> None:
    assert app.state.protocol_version == 1
