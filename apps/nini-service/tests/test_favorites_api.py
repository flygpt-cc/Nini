"""``/api/favorites`` — the shared favourite list (contract §38).

A favourite is a turn snapshot (message id + text + session title/model + two
timestamps) that used to exist only in the web client's `localStorage`. These
tests pin the daemon-side rules the two clients now depend on: idempotent
writes keyed by message id, newest-first order, the 200-row cap with
deterministic eviction, real on-disk persistence across a restart, idempotent
deletes, the validation codes, the bearer gate, the ``favorites.changed``
fan-out and the ``/api/info.capabilities`` bit.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.favorites_api import FAVORITE_TEXT_MAX_BYTES, FAVORITES_LIMIT, FavoriteStore
from nini_service.runtime_stub import MemoryRuntime


def _turn(favorite_id: str, **overrides: Any) -> dict[str, Any]:
    """One POST body in the web client's ``FavoriteTurn`` shape."""
    body: dict[str, Any] = {
        "id": favorite_id,
        "sessionId": "ses_01HTEST",
        "sessionTitle": "周报整理",
        "role": "assistant",
        "text": f"text for {favorite_id}",
        "model": "gpt-test",
        "at": "2026-12-12T00:00:00.000Z",
    }
    body.update(overrides)
    return body


def _ids(response_text: dict[str, Any]) -> list[str]:
    return [item["id"] for item in response_text["items"]]


# ------------------------------------------------------------------ read/write
def test_post_then_list_newest_first(client: TestClient) -> None:
    saved = []
    for favorite_id in ("fav-001", "fav-002", "fav-003"):
        response = client.post("/api/favorites", json=_turn(favorite_id))
        assert response.status_code == 200
        body = response.json()
        assert body["ok"] is True
        assert body["created"] is True
        assert body["favorite"]["id"] == favorite_id
        assert body["favorite"]["savedAt"]  # server-owned timestamp
        saved.append(body["favorite"]["savedAt"])

    listed = client.get("/api/favorites").json()
    assert listed["total"] == 3
    assert _ids(listed) == ["fav-003", "fav-002", "fav-001"]
    first = listed["items"][0]
    assert first["sessionId"] == "ses_01HTEST"
    assert first["sessionTitle"] == "周报整理"
    assert first["role"] == "assistant"
    assert first["text"] == "text for fav-003"
    assert first["model"] == "gpt-test"
    assert first["at"] == "2026-12-12T00:00:00.000Z"
    # `savedAt` is when the daemon stored it, not when the message was sent.
    assert saved == sorted(saved)


def test_role_defaults_and_blank_labels_become_null(client: TestClient) -> None:
    body = _turn("fav-blank", role=None, sessionId="  ", sessionTitle="", model=None, at=None)
    assert client.post("/api/favorites", json=body).status_code == 200
    item = client.get("/api/favorites").json()["items"][0]
    assert item["role"] == "assistant"
    assert item["sessionId"] is None
    assert item["sessionTitle"] is None
    assert item["model"] is None
    assert item["at"] is None


# ------------------------------------------------------------------ idempotency
def test_post_is_idempotent_by_id(client: TestClient) -> None:
    first = client.post("/api/favorites", json=_turn("fav-001", text="original")).json()
    assert first["created"] is True
    again = client.post("/api/favorites", json=_turn("fav-001", text="overwritten?")).json()

    assert again["created"] is False
    assert again["total"] == 1
    # The first save wins: text and saved_at are untouched.
    assert again["favorite"]["text"] == "original"
    assert again["favorite"]["savedAt"] == first["favorite"]["savedAt"]
    listed = client.get("/api/favorites").json()
    assert listed["total"] == 1
    assert listed["items"][0]["text"] == "original"


# ------------------------------------------------------------------------ cap
def test_cap_evicts_the_oldest_and_keeps_order(client: TestClient) -> None:
    for index in range(FAVORITES_LIMIT + 5):
        favorite_id = f"f{index:04d}"
        assert client.post("/api/favorites", json=_turn(favorite_id)).json()["created"] is True

    listed = client.get("/api/favorites").json()
    assert listed["total"] == FAVORITES_LIMIT == len(listed["items"])
    ids = _ids(listed)
    # The five oldest saves are gone; the cap holds at 200.
    assert {"f0000", "f0001", "f0002", "f0003", "f0004"}.isdisjoint(ids)
    assert ids[0] == f"f{FAVORITES_LIMIT + 4:04d}"
    assert ids[-1] == "f0005"


@pytest.mark.asyncio
async def test_same_millisecond_eviction_keeps_the_row_just_saved(tmp_path: Path) -> None:
    """A frozen clock makes every `saved_at` tie, i.e. the `id` tie-break rules.

    The new row's id sorts *before* the stored ones, so a naive "evict the
    smallest (saved_at, id)" would delete the turn this very request saved.
    """
    frozen = lambda: datetime(2026, 12, 12, tzinfo=UTC)  # noqa: E731 - local seam
    store = FavoriteStore(tmp_path / "favorites.db", limit=2, clock=frozen)
    await store.start()
    try:
        base = {
            "session_id": None,
            "session_title": None,
            "role": "assistant",
            "model": None,
            "at": None,
            "text": "same millisecond",
        }
        await store.add({**base, "id": "z1"})
        await store.add({**base, "id": "z2"})
        row, created, total = await store.add({**base, "id": "a0"})
        listed = await store.list()
    finally:
        await store.stop()

    assert (created, total, row["id"]) == (True, 2, "a0")
    # z1 is still the oldest (smallest id among the rows already stored); the
    # just-saved a0 survives even though its id sorts first.
    assert [item["id"] for item in listed] == ["z2", "a0"]


# ---------------------------------------------------------------- persistence
def _build(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "ws"
    workspace.mkdir(exist_ok=True)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_survives_a_restart_on_the_same_db_file(tmp_path: Path) -> None:
    with _build(tmp_path) as first:
        saved = first.post("/api/favorites", json=_turn("fav-keep")).json()["favorite"]
    # The lifespan's stop() closed the store; the file is what must carry it.
    assert (tmp_path / "home" / "favorites.db").exists()

    with _build(tmp_path) as second:
        listed = second.get("/api/favorites").json()
    assert listed["total"] == 1
    assert listed["items"][0]["id"] == "fav-keep"
    assert listed["items"][0]["savedAt"] == saved["savedAt"]
    assert listed["items"][0]["text"] == saved["text"]


# ---------------------------------------------------------------------- delete
def test_delete_one_is_idempotent(client: TestClient) -> None:
    client.post("/api/favorites", json=_turn("fav-001"))
    client.post("/api/favorites", json=_turn("fav-002"))

    first = client.delete("/api/favorites/fav-001").json()
    assert first == {"ok": True, "removed": True, "total": 1}
    again = client.delete("/api/favorites/fav-001").json()
    assert again == {"ok": True, "removed": False, "total": 1}

    listed = client.get("/api/favorites").json()
    assert _ids(listed) == ["fav-002"]


def test_clear_returns_how_many_were_removed(client: TestClient) -> None:
    for favorite_id in ("fav-001", "fav-002", "fav-003"):
        client.post("/api/favorites", json=_turn(favorite_id))

    assert client.delete("/api/favorites").json() == {"ok": True, "removed": 3}
    assert client.get("/api/favorites").json() == {"items": [], "total": 0}
    # Clearing an empty list is a no-op, not an error.
    assert client.delete("/api/favorites").json() == {"ok": True, "removed": 0}


# ------------------------------------------------------------------ validation
def test_blank_id_and_blank_text_are_422(client: TestClient) -> None:
    assert client.post("/api/favorites", json=_turn("")).status_code == 422
    assert client.post("/api/favorites", json=_turn("   ")).status_code == 422
    assert client.post("/api/favorites", json=_turn("fav-1", text="")).status_code == 422
    assert client.post("/api/favorites", json=_turn("fav-1", text=" \n\t ")).status_code == 422
    assert client.get("/api/favorites").json()["total"] == 0


def test_text_over_the_byte_cap_is_422(client: TestClient) -> None:
    exact = client.post(
        "/api/favorites", json=_turn("fav-exact", text="a" * FAVORITE_TEXT_MAX_BYTES)
    )
    assert exact.status_code == 200

    too_long = client.post(
        "/api/favorites", json=_turn("fav-long", text="a" * (FAVORITE_TEXT_MAX_BYTES + 1))
    )
    assert too_long.status_code == 422
    assert too_long.json()["code"] == "favorite_too_large"
    assert client.get("/api/favorites").json()["total"] == 1


# ------------------------------------------------------------------ auth gate
def test_requires_a_bearer_token(app: Any) -> None:
    with TestClient(app) as anonymous:
        assert anonymous.get("/api/favorites").status_code == 401
        assert anonymous.post("/api/favorites", json=_turn("fav-1")).status_code == 401
        assert anonymous.delete("/api/favorites/fav-1").status_code == 401
        assert anonymous.delete("/api/favorites").status_code == 401


# --------------------------------------------------------------------- events
class _Recorder:
    """Records what a route publishes, then forwards to the real publisher."""

    def __init__(self, publish: Any) -> None:
        self._publish = publish
        self.events: list[tuple[str, dict[str, Any]]] = []

    async def publish(
        self,
        type_: str,
        session: str | None = None,
        data: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> Any:
        self.events.append((type_, dict(data or {})))
        return await self._publish(type_, session, data, **kwargs)


def test_changes_publish_favorites_changed(app: Any, monkeypatch: Any) -> None:
    # Capture the bound method *before* patching the instance attribute, or the
    # recorder would forward to itself.
    recorder = _Recorder(app.state.stream.publish)
    monkeypatch.setattr(app.state.stream, "publish", recorder.publish)

    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        client.post("/api/favorites", json=_turn("fav-001"))
        # An idempotent repeat is not a change: no second event.
        client.post("/api/favorites", json=_turn("fav-001"))
        client.post("/api/favorites", json=_turn("fav-002"))
        client.delete("/api/favorites/fav-002")
        client.delete("/api/favorites/fav-001")
        client.post("/api/favorites", json=_turn("fav-003"))
        client.delete("/api/favorites")

    changes = [data for name, data in recorder.events if name == "favorites.changed"]
    assert changes == [
        {"action": "added", "id": "fav-001", "count": 1},
        {"action": "added", "id": "fav-002", "count": 2},
        {"action": "removed", "id": "fav-002", "count": 1},
        {"action": "removed", "id": "fav-001", "count": 0},
        {"action": "added", "id": "fav-003", "count": 1},
        {"action": "cleared", "id": None, "count": 0},
    ]
    # Every event rode the daemon's own bus, so `/ws` subscribers see them too.
    assert all(name == "favorites.changed" for name, _ in recorder.events)


# ----------------------------------------------------------------- capability
def test_api_info_advertises_favorites(client: TestClient) -> None:
    capabilities = client.get("/api/info").json()["capabilities"]
    assert "favorites" in capabilities
    # The bit sits next to the other daemon-state capability it mirrors.
    assert capabilities.index("favorites") == capabilities.index("workspaces") + 1
