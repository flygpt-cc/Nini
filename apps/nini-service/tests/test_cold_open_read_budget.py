"""T1220 — cold open reads one page, not the whole serving window.

The client cold-opens a long session with
``GET /api/sessions/{id}/snapshot?limit=50`` and pages back with
``GET /api/sessions/{id}/messages?limit=50&before=…``. The read-path tests for
that flow stopped at the in-memory stub slicing ``messages[-limit:]``, so the
server could materialize the whole 1000-row serving window (twice on the core
``snapshot`` path) for a 50-row page and no test noticed.

These tests drive the real ``SqliteRuntime``, the real SQLite store and the real
ASGI app. ``SqliteStore._message_row`` is metered — one call is one message row
read from the database — and the SQLite trace is captured alongside it, so a
``LIMIT 1001`` read cannot hide behind a cache.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import pytest_asyncio
from nini_core.api import SqliteRuntime
from nini_core.provider.echo import EchoProvider
from nini_service.app import create_app
from nini_service.config import Settings

pytestmark = pytest.mark.asyncio

PAGE = 50
#: One page plus the single extra row a paging read needs to know "there is
#: more". Materializing the serving window (1000) for a 50-row page is the bug.
BUDGET = PAGE + 1


class _RowMeter:
    """Count every message row materialized from the store, with SQL for context."""

    def __init__(self, store: Any, monkeypatch: pytest.MonkeyPatch) -> None:
        self.store = store
        self.rows = 0
        self.sql: list[str] = []
        original = store._message_row

        def counted(row: Any) -> Any:
            self.rows += 1
            return original(row)

        monkeypatch.setattr(store, "_message_row", counted)

    async def start_trace(self) -> None:
        await self.store.db.set_trace_callback(self._trace)

    def _trace(self, sql: str) -> None:
        if "messages" in sql or "parts" in sql:
            self.sql.append(sql)

    def reset(self) -> None:
        self.rows = 0
        self.sql.clear()

    def message_sql(self) -> list[str]:
        return [statement for statement in self.sql if "FROM messages" in statement]


@pytest_asyncio.fixture
async def core_api(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(tmp_path / "identity.json"))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    runtime = SqliteRuntime(tmp_path / "core.db", workspace=workspace, provider=EchoProvider())
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    async with app.router.lifespan_context(app):
        meter = _RowMeter(runtime.store, monkeypatch)
        await meter.start_trace()
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {app.state.token}"},
        ) as api:
            yield api, runtime, meter


async def _seed(runtime: Any, count: int) -> str:
    session = await runtime.create_session(title="cold-open")
    session_id = session.id
    base = datetime(2026, 1, 1, tzinfo=UTC)
    for index in range(count):
        message_id = f"msg_{index:04d}"
        created_at = (base + timedelta(seconds=index)).isoformat()
        await runtime.store.insert_message(
            {
                "id": message_id,
                "session": session_id,
                "role": "user" if index % 2 == 0 else "assistant",
                "content": f"content {index}",
                "data": {"n": index},
                "created_at": created_at,
            }
        )
        await runtime.store.upsert_part(
            {
                "id": f"prt_{index:04d}",
                "message_id": message_id,
                "session": session_id,
                "idx": 0,
                "type": "text",
                "text": f"m{index}",
                "created_at": created_at,
            }
        )
    return session_id


async def test_cold_open_snapshot_reads_at_most_one_page(core_api: Any) -> None:
    """A 50-row cold open of a 1000-message session reads ≤ 51 message rows."""
    api, runtime, meter = core_api
    session_id = await _seed(runtime, 1000)

    meter.reset()
    response = await api.get(f"/api/sessions/{session_id}/snapshot?limit={PAGE}")
    body = response.json()

    assert response.status_code == 200, body
    assert [item["id"] for item in body["messages"]] == [
        f"msg_{index:04d}" for index in range(950, 1000)
    ]
    assert [item["seq"] for item in body["messages"]] == list(range(951, 1001))
    assert body["oldest_seq"] == 951
    assert body["has_more"] is True
    assert body["truncated"] is False
    # Parts still ride along with the page.
    assert body["messages"][0]["parts"][0]["text"] == "m950"

    assert meter.rows <= BUDGET, (
        f"cold open materialized {meter.rows} message rows for a {PAGE}-message page "
        f"(budget {BUDGET}); message SQL: {meter.message_sql()}"
    )


async def test_window_paging_reads_only_each_page(core_api: Any) -> None:
    """The whole 1000-row window is walkable, one page of reads at a time."""
    api, runtime, meter = core_api
    session_id = await _seed(runtime, 1200)

    meter.reset()
    first = (await api.get(f"/api/sessions/{session_id}/snapshot?limit={PAGE}")).json()
    # 1200 > the 1000-row window: truncated, and the window is numbered 2..1001.
    assert [item["id"] for item in first["messages"]] == [
        f"msg_{index:04d}" for index in range(1150, 1200)
    ]
    assert [item["seq"] for item in first["messages"]] == list(range(952, 1002))
    assert first["oldest_seq"] == 952
    assert first["has_more"] is True
    assert first["truncated"] is True
    assert meter.rows <= BUDGET, meter.message_sql()

    meter.reset()
    second = (
        await api.get(
            f"/api/sessions/{session_id}/messages?limit={PAGE}&before={first['oldest_seq']}"
        )
    ).json()
    assert [item["id"] for item in second["items"]] == [
        f"msg_{index:04d}" for index in range(1100, 1150)
    ]
    assert [item["seq"] for item in second["items"]] == list(range(902, 952))
    assert second["oldest_seq"] == 902
    assert second["has_more"] is True
    assert second["truncated"] is True
    assert meter.rows <= BUDGET, meter.message_sql()

    # A message-id cursor names the same page as its seq.
    meter.reset()
    by_id = (
        await api.get(
            f"/api/sessions/{session_id}/messages?limit={PAGE}&before={first['messages'][0]['id']}"
        )
    ).json()
    assert [item["id"] for item in by_id["items"]] == [item["id"] for item in second["items"]]
    assert meter.rows <= BUDGET, meter.message_sql()

    # Walk back to the window edge: 20 pages of 50 cover msg_0200..msg_1199,
    # then the cursor past seq 2 answers an empty page instead of spinning.
    cursor = second["oldest_seq"]
    collected = [item["id"] for item in second["items"]] + [
        item["id"] for item in first["messages"]
    ]
    pages = 2
    while True:
        meter.reset()
        body = (
            await api.get(f"/api/sessions/{session_id}/messages?limit={PAGE}&before={cursor}")
        ).json()
        pages += 1
        assert pages <= 25, "paging never terminated"
        assert meter.rows <= BUDGET, meter.message_sql()
        assert body["truncated"] is True
        if not body["has_more"]:
            assert body["items"] == []
            assert body["oldest_seq"] is None
            break
        collected = [item["id"] for item in body["items"]] + collected
        cursor = body["oldest_seq"]

    assert pages == 21
    assert collected == [f"msg_{index:04d}" for index in range(200, 1200)]
