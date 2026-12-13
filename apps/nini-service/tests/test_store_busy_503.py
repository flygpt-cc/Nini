"""A held write lock answers `503 store_busy`, not a minute of silence (T1104).

`packages/nini-core/tests/test_write_budget_by_path.py` proves *which* budget a
write gets. This file proves the service half of contract §52: the route that a
user is waiting on really runs under the request budget, and the refusal really
arrives as the documented `503` body — with the two numbers a client retries on.

`BUSY_TIMEOUT_MS` is narrowed before the app opens its store, so a whole budget
is milliseconds; the assertion is on the *body*, never on a stopwatch.
"""

from __future__ import annotations

import sqlite3

import nini_core.store as store_module
import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings


@pytest.fixture
def narrow_busy_window(monkeypatch: pytest.MonkeyPatch) -> int:
    """Narrow the in-SQLite wait *before* the store opens (it is a pragma)."""

    window = 20
    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", window)
    return window


def core_client(db_path, workspace, home) -> TestClient:
    core_api = pytest.importorskip("nini_core.api")
    runtime = core_api.SqliteRuntime(db_path=db_path, workspace=workspace)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def hold_write_lock(db_path) -> sqlite3.Connection:
    """A second connection inside a write transaction, from the test's thread.

    Plain `sqlite3` (not aiosqlite): the lock only has to be held by *some*
    connection to the same file, and holding it from this thread keeps the
    daemon's event loop free to answer the request that must be refused.
    """

    locker = sqlite3.connect(str(db_path), isolation_level=None)
    locker.execute("BEGIN IMMEDIATE")
    return locker


def release(locker: sqlite3.Connection) -> None:
    locker.execute("COMMIT")
    locker.close()


def assert_store_busy(response, *, retry_after_ms: int) -> dict:
    body = response.json()
    assert response.status_code == 503, body
    assert body["code"] == "store_busy"
    assert body["retry_after_ms"] == retry_after_ms
    # Measured, not the budget: a number the client can log.
    assert isinstance(body["waited_ms"], int) and body["waited_ms"] >= 0
    assert body["budget"] == "request"
    assert response.headers.get("Retry-After") == str(max(1, -(-retry_after_ms // 1000)))
    return body


def test_creating_a_session_while_the_file_is_held_is_a_503(
    tmp_path, narrow_busy_window: int
) -> None:
    """`POST /api/sessions` writes the project row + the session row synchronously."""

    db_path = tmp_path / "core.db"
    workspace = tmp_path / "ws"
    workspace.mkdir()
    client = core_client(db_path, workspace, tmp_path / "home")
    with client:
        locker = hold_write_lock(db_path)
        try:
            response = client.post("/api/sessions", json={"title": "busy"})
        finally:
            release(locker)

        body = assert_store_busy(
            response, retry_after_ms=store_module.REQUEST_WRITE_BUDGET.retry_after_ms
        )
        assert body["message"], "the client must be told what to do, not just a status"
        # Nothing was created: a refusal is not a silent success.
        assert client.get("/api/sessions").json()["items"] == []

        # The same daemon still answers when the file is free again.
        created = client.post("/api/sessions", json={"title": "free"})
        assert created.status_code == 201


def test_prompting_while_the_file_is_held_is_a_503(tmp_path, narrow_busy_window: int) -> None:
    """The user message is written *before* the 202, so it pays the budget."""

    db_path = tmp_path / "core.db"
    workspace = tmp_path / "ws"
    workspace.mkdir()
    client = core_client(db_path, workspace, tmp_path / "home")
    with client:
        session = client.post("/api/sessions", json={"title": "prompt"}).json()
        locker = hold_write_lock(db_path)
        try:
            response = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hello"})
        finally:
            release(locker)

        assert_store_busy(response, retry_after_ms=store_module.REQUEST_WRITE_BUDGET.retry_after_ms)
        # No user row landed, so a retry cannot double-post the question.
        messages = client.get(f"/api/sessions/{session['id']}/messages").json()["items"]
        assert [message for message in messages if message.get("role") == "user"] == []


def test_patching_a_session_while_the_file_is_held_is_a_503(
    tmp_path, narrow_busy_window: int
) -> None:
    """A rename is synchronous with its answer too (`PATCH /api/sessions/{id}`)."""

    db_path = tmp_path / "core.db"
    workspace = tmp_path / "ws"
    workspace.mkdir()
    client = core_client(db_path, workspace, tmp_path / "home")
    with client:
        session = client.post("/api/sessions", json={"title": "before"}).json()
        locker = hold_write_lock(db_path)
        try:
            response = client.patch(f"/api/sessions/{session['id']}", json={"title": "after"})
        finally:
            release(locker)

        assert_store_busy(response, retry_after_ms=store_module.REQUEST_WRITE_BUDGET.retry_after_ms)
        row = client.get(f"/api/sessions/{session['id']}").json()
        assert row["title"] == "before"
