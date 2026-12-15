"""T1128: a held write lock must not stall the event loop → 500 on policy PUT.

The failure in the e2e run was: the core bigram indexer held the SQLite write
lock and needed the event loop to commit; `PUT /api/policy/guest` ran its
synchronous `BEGIN IMMEDIATE` *on* the event loop, so the loop could not run
the bigram task's completion, the busy wait timed out at 5 s with
`database is locked`, and the route answered 500.

These two tests pin the service half of the fix without touching `nini-core`:

1. a lock released *by an event-loop callback* (the shape of the bigram
   commit) is seen by the handler — the event loop stays free while the
   request waits in the threadpool;
2. a lock that exceeds the busy window answers the documented §52
   `503 store_busy` (not 500) and writes nothing.
"""

from __future__ import annotations

import asyncio
import sqlite3

import httpx
from fastapi.testclient import TestClient
from nini_service import guest_db
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _locked_db(db_path) -> sqlite3.Connection:
    locker = sqlite3.connect(str(db_path), isolation_level=None)
    locker.execute("BEGIN IMMEDIATE")
    return locker


def _app(workspace, tmp_path):
    return create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, watch_files=False),
        runtime=MemoryRuntime(workspace=workspace),
    )


def test_policy_put_does_not_block_the_event_loop_while_waiting_for_a_writer(
    workspace, tmp_path, monkeypatch
) -> None:
    # Narrow the busy window: with the old event-loop-blocking handler the
    # request fails after this window because the release callback never ran.
    monkeypatch.setattr(guest_db, "BUSY_TIMEOUT_MS", 800)
    app = _app(workspace, tmp_path)

    async def scenario() -> None:
        locker = _locked_db(app.state.settings.db_path)
        loop = asyncio.get_running_loop()
        released: list[bool] = []

        def release() -> None:
            locker.execute("COMMIT")
            locker.close()
            released.append(True)

        # The release runs on the event loop — like the core bigram task's
        # COMMIT completion. If the route blocks the loop, it cannot happen.
        loop.call_later(0.05, release)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            response = await api.put("/api/policy/guest", json={"default": {"pty.open": "allow"}})
        if not released:
            locker.execute("COMMIT")
            locker.close()
        assert released == [True], "event loop was blocked; the lock release never ran"
        assert response.status_code == 200, response.text
        assert response.json()["default"]["pty.open"] == "allow"

    asyncio.run(scenario())


def test_policy_put_under_a_held_lock_is_503_store_busy_not_500(
    workspace, tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(guest_db, "BUSY_TIMEOUT_MS", 50)
    app = _app(workspace, tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        locker = _locked_db(app.state.settings.db_path)
        try:
            response = client.put("/api/policy/guest", json={"default": {"pty.open": "allow"}})
        finally:
            locker.execute("COMMIT")
            locker.close()

        body = response.json()
        assert response.status_code == 503, body
        assert body["code"] == "store_busy"
        assert body["budget"] == "request"
        assert body["retry_after_ms"] == 1000
        assert isinstance(body["waited_ms"], int) and body["waited_ms"] >= 0
        assert response.headers.get("Retry-After") == "1"
        # A refusal is not a silent success: the default did not move.
        assert client.get("/api/policy/guest").json()["default"]["pty.open"] == "deny"
        # The same daemon works once the lock is gone.
        retried = client.put("/api/policy/guest", json={"default": {"pty.open": "allow"}})
        assert retried.status_code == 200, retried.text
