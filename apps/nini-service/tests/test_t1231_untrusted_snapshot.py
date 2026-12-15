"""T1231 — an untrusted adapter's short read is not proof of a short session.

An adapter-facing runtime (`capabilities` mapping, no `messages.paging` handshake
declaration, no `history_page` answer) can clamp its transcript — a bridge-like
1000-row cap, `RemoteRuntime.snapshot`'s 200-row default — without saying so.
The service used to take `len(messages) < SNAPSHOT_LIMIT` as proof the session
was complete and answer `truncated: false`, `oldest_seq: 1`. That is the one
remaining trust-the-short-page branch after T1249 fixed the paging-aware
adapters; these tests pin the honest answer instead:

* untrusted adapter, long session, snapshot clamped to 5 rows → the read is
  re-taken through `list_messages(HISTORY_READ_LIMIT)` and still says
  `truncated: true` with `oldest_seq` off `1`;
* untrusted adapter, genuinely short session → still `truncated: true`
  (completeness is unproven, never claimed);
* a runtime that does declare `messages.paging` keeps trusting its short read.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi.testclient import TestClient
from nini_service.models import Message, Part


def seed(client: TestClient, app: Any, count: int) -> str:
    session = client.post("/api/sessions", json={"title": "adapter"}).json()
    session_id = session["id"]
    base = datetime(2026, 1, 1, tzinfo=UTC)
    messages = []
    for index in range(count):
        message = Message(
            id=f"msg_{index:04d}",
            session=session_id,
            role="user" if index % 2 == 0 else "assistant",
            created_at=base + timedelta(seconds=index),
        )
        message.parts.append(
            Part(id=f"prt_{index:04d}", message_id=message.id, type="text", text=f"m{index}")
        )
        messages.append(message)
    app.state.runtime._messages[session_id] = messages
    return session_id


class AdapterLike:
    """A runtime that presents a handshake ``capabilities`` map (adapter-facing).

    Its ``snapshot`` clamps the transcript to `snapshot_cap` rows the way an
    adapter's cold-start payload can, while ``list_messages`` still answers the
    requested limit. Forwarding everything else to the in-memory stub keeps the
    session/stream plumbing working.
    """

    def __init__(
        self,
        inner: Any,
        *,
        capabilities: dict[str, Any] | None = None,
        snapshot_cap: int = 5,
    ) -> None:
        self._inner = inner
        self.capabilities = {"sessions": True} if capabilities is None else dict(capabilities)
        self.snapshot_cap = snapshot_cap

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        raw = await self._inner.snapshot(session_id)
        return {**raw, "messages": list(raw["messages"])[-self.snapshot_cap :]}


def test_untrusted_adapter_clamped_snapshot_is_not_reported_as_complete(
    client: TestClient, app: Any, monkeypatch: Any
) -> None:
    session_id = seed(client, app, 1200)
    monkeypatch.setattr(app.state, "runtime", AdapterLike(app.state.runtime, snapshot_cap=5))

    body = client.get(f"/api/sessions/{session_id}/snapshot").json()

    # Not the 5 clamped rows with `truncated: false`: the route re-reads one row
    # past the serving window, so the window edge is provable.
    assert body["truncated"] is True
    assert len(body["messages"]) == 1000
    assert body["messages"][0]["id"] == "msg_0200"
    assert body["messages"][-1]["id"] == "msg_1199"
    assert body["oldest_seq"] == 2
    assert body["has_more"] is True


def test_untrusted_adapter_short_snapshot_is_unproven_not_complete(
    client: TestClient, app: Any, monkeypatch: Any
) -> None:
    session_id = seed(client, app, 5)
    monkeypatch.setattr(app.state, "runtime", AdapterLike(app.state.runtime, snapshot_cap=5))

    body = client.get(f"/api/sessions/{session_id}/snapshot").json()

    assert [item["id"] for item in body["messages"]] == [f"msg_{index:04d}" for index in range(5)]
    # A short unpaged read from an adapter that does not declare `messages.paging`
    # cannot prove completeness, so the answer says so instead of claiming seq 1.
    assert body["truncated"] is True
    assert body["oldest_seq"] == 2
    assert body["has_more"] is True

    page = client.get(f"/api/sessions/{session_id}/messages?limit=50").json()
    assert [item["id"] for item in page["items"]] == [f"msg_{index:04d}" for index in range(5)]
    assert page["truncated"] is True
    assert page["oldest_seq"] == 2
    assert page["has_more"] is True


def test_paging_capable_adapter_keeps_trusting_its_short_snapshot(
    client: TestClient, app: Any, monkeypatch: Any
) -> None:
    session_id = seed(client, app, 5)
    runtime = AdapterLike(
        app.state.runtime,
        capabilities={"sessions": True, "messages.paging": True},
        snapshot_cap=5,
    )
    monkeypatch.setattr(app.state, "runtime", runtime)

    body = client.get(f"/api/sessions/{session_id}/snapshot").json()

    assert body["truncated"] is False
    assert body["oldest_seq"] == 1
    assert body["has_more"] is False
    assert len(body["messages"]) == 5
