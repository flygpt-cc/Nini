from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_relay.app import create_app
from nini_relay.settings import Settings

# Heartbeat effectively off unless a test overrides it: every other test must not
# race with ping frames.
BASE_SETTINGS: dict[str, Any] = {"ping_interval": 3600.0, "pong_timeout": 7200.0}


@pytest.fixture
def make_client() -> Iterator[Any]:
    """Factory for isolated relay instances (own registry + limiter)."""
    sessions: list[TestClient] = []

    def _make(**overrides: Any):
        settings = Settings(**{**BASE_SETTINGS, **overrides})
        app = create_app(settings)
        client = TestClient(app)
        client.__enter__()
        sessions.append(client)
        return app, client

    yield _make

    for client in sessions:
        client.__exit__(None, None, None)


@pytest.fixture
def relay(make_client):
    return make_client()


@pytest.fixture
def client(relay):
    return relay[1]
