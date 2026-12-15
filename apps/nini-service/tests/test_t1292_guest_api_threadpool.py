"""T1128/T1292: guest roster handlers must not block the event loop.

`PairingStore` is synchronous sqlite (`RLock` + `check_same_thread=False`).
Calling it directly from `async def` handlers blocked every other request for
the duration of the disk work; the roster handlers are now plain `def`
(FastAPI runs them in the threadpool) and the one async handler that also
aggregates usage offloads its store read with `asyncio.to_thread`.
"""

from __future__ import annotations

import asyncio
import inspect
import time

import httpx
import pytest

pytestmark = pytest.mark.asyncio

SLOW = 0.6


async def _slow_store_call(api: httpx.AsyncClient, slow_path: str, slow_call) -> float:
    """Time a trivial `/health` request while *slow_path* blocks the store."""
    slow = asyncio.create_task(api.get(slow_path))
    await asyncio.sleep(0.08)  # let the slow request reach the handler
    started = time.monotonic()
    health = await api.get("/health")
    elapsed = time.monotonic() - started
    slow_response = await slow
    assert health.status_code == 200
    assert slow_response.status_code == 200, slow_response.text
    return elapsed


async def test_sync_roster_handler_runs_off_the_event_loop(live, monkeypatch):
    store = live.app.state.relay.pairing
    real_users = store.users

    def slow_users():
        time.sleep(SLOW)
        return real_users()

    monkeypatch.setattr(store, "users", slow_users)
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=15) as api:
        elapsed = await _slow_store_call(api, "/api/guest/users", slow_users)
    assert elapsed < 0.35, f"/health waited {elapsed:.2f}s behind guest roster store work"


async def test_get_user_offloads_its_store_read_to_a_thread(live, monkeypatch):
    async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=15) as api:
        created = await api.post("/api/guest/users", json={"name": "线程测试"})
        assert created.status_code == 200, created.text
        user_id = created.json()["user"]["id"]
        store = live.app.state.relay.pairing
        real_user = store.user

        def slow_user(uid: str):
            time.sleep(SLOW)
            return real_user(uid)

        monkeypatch.setattr(store, "user", slow_user)
        elapsed = await _slow_store_call(api, f"/api/guest/users/{user_id}", slow_user)
    assert elapsed < 0.35, f"/health waited {elapsed:.2f}s behind get_user store read"


async def test_roster_handlers_are_plain_functions_except_the_usage_aggregator():
    from nini_service import guest_api

    names = []
    for route in guest_api.router.routes:
        endpoint = route.endpoint
        names.append(endpoint.__name__)
        if endpoint.__name__ == "get_user":
            assert inspect.iscoroutinefunction(endpoint), "get_user must await usage"
            assert "asyncio.to_thread" in inspect.getsource(endpoint)
        else:
            assert not inspect.iscoroutinefunction(endpoint), (
                f"guest_api.{endpoint.__name__} is async but only calls sync PairingStore"
            )
    for expected in (
        "list_users",
        "create_user",
        "patch_user",
        "delete_user",
        "set_role",
        "get_template",
        "put_template",
        "list_codes",
        "add_code",
        "revoke_code",
    ):
        assert expected in names
