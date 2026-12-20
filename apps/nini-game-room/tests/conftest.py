from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_game_room.app import create_app
from nini_game_room.settings import Settings

BASE_SETTINGS: dict[str, Any] = {
    "reconnect_grace": 10.0,
    "room_ttl": 3600.0,
    "sweep_interval": 0.05,
    "rate_limit_messages": 0,
    "rate_limit_window": 10.0,
}


@pytest.fixture
def make_client() -> Iterator[Any]:
    sessions: list[TestClient] = []

    def _make(**overrides: Any):
        settings = Settings(**{**BASE_SETTINGS, **overrides})
        app = create_app(settings)
        client = TestClient(app)
        client.__enter__()
        sessions.append(client)
        return app, client, settings

    yield _make

    for client in sessions:
        client.__exit__(None, None, None)


@pytest.fixture
def room_client(make_client):
    return make_client()
