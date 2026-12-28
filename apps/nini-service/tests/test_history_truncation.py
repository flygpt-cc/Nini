"""Read-path honesty for long sessions (T579 S0).

A session longer than the serving window used to answer "here is everything"
(`has_more: false`, `oldest_seq: 1`) however much history it actually had. These
tests pin the honest answers instead:

* a runtime that owns a `before` cursor (the ACP bridge) pages all the way to the
  first message, with `truncated: false`;
* a runtime without one (core, adapter v1) says `truncated: true`, keeps
  `has_more: true` at the window's edge, and points `oldest_seq` at the oldest row
  it can hand out — never at `1`;
* a short session still answers `truncated: false`, `oldest_seq: 1`,
  `has_more: false`, on both routes.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient
from nini_service.models import Message, Part

LONG = 3000


def wait_for_last_seq(client: TestClient, session_id: str, timeout: float = 5.0) -> dict:
    """Wait until the local event log has caught up with the session.

    The stub runtime's events reach the local log through an async pump
    (`nini_service.app._pump_events`), so a snapshot taken right after a create
    can still report `last_seq: 0` on a loaded runner. Poll instead of racing it.
    """
    deadline = time.monotonic() + timeout
    body: dict = {}
    while time.monotonic() < deadline:
        body = client.get(f"/api/sessions/{session_id}/snapshot").json()
        if body.get("last_seq", 0) >= 1:
            return body
        time.sleep(0.02)
    raise AssertionError(f"expected last_seq >= 1, got {body.get('last_seq')!r}")


def seed(client: TestClient, app, count: int) -> str:
    """Create a session and write `count` deterministic messages into the runtime.

    The runtime seam is the only place that holds the transcript, so the test
    writes it directly instead of driving `count` streamed turns.
    """
    session = client.post("/api/sessions", json={"title": "long"}).json()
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


def ids(body: dict) -> list[str]:
    return [item["id"] for item in body["items"]]


def teach_cursor(app, monkeypatch, session_id: str) -> None:
    """Give the stub the ACP bridge's `messages.list` cursor (1-based, absolute).

    This is the contract the bridge already implements (`history.page_messages`):
    a page ends *before* `before`, `oldest_seq` is the page's first seq, and
    `has_more` says older rows exist — so the service can read straight through
    instead of windowing locally.
    """

    async def list_messages(session_id_: str, *, limit: int = 200, before=None):
        messages = list(app.state.runtime._messages.get(session_id_, []))
        end = len(messages)
        token = "" if before is None else str(before).strip()
        if token:
            if token.isdigit():
                # `seq` is 1-based and the page ends *before* it: seq < token.
                end = max(0, min(int(token) - 1, len(messages)))
            else:
                found = next((i for i, m in enumerate(messages) if m.id == token), None)
                if found is not None:
                    end = found
        selected = messages[max(0, end - limit) : end]
        oldest = end - len(selected) + 1 if selected else None
        return {
            "items": selected,
            "has_more": bool(oldest and oldest > 1),
            "oldest_seq": oldest,
        }

    monkeypatch.setattr(app.state.runtime, "list_messages", list_messages)


def test_cursor_runtime_pages_a_long_session_to_the_first_message(
    client: TestClient, app, monkeypatch
) -> None:
    session_id = seed(client, app, LONG)
    teach_cursor(app, monkeypatch, session_id)

    first = client.get(f"/api/sessions/{session_id}/messages?limit=200").json()

    assert len(first["items"]) == 200
    assert ids(first) == [f"msg_{index:04d}" for index in range(2800, 3000)]
    # Absolute seqs come from the runtime, so 2801 is a real position, not a
    # window offset — that is why this answer is *not* truncated.
    assert first["oldest_seq"] == 2801
    assert [item["seq"] for item in first["items"]] == list(range(2801, 3001))
    assert first["has_more"] is True
    assert first["truncated"] is False

    cursor, collected, pages = first["oldest_seq"], ids(first), 1
    while True:
        body = client.get(f"/api/sessions/{session_id}/messages?limit=200&before={cursor}").json()
        collected = ids(body) + collected
        pages += 1
        assert pages <= 20, "paging never terminated"
        assert body["truncated"] is False
        if not body["has_more"]:
            assert body["oldest_seq"] == 1
            break
        cursor = body["oldest_seq"]

    assert pages == 15
    assert collected == [f"msg_{index:04d}" for index in range(LONG)]


def test_window_runtime_stops_at_the_window_and_says_so(client: TestClient, app) -> None:
    """No `before` cursor (core / adapter v1): the window edge must be declared."""
    session_id = seed(client, app, LONG)

    first = client.get(f"/api/sessions/{session_id}/messages?limit=200").json()

    # The read asks for SNAPSHOT_LIMIT + 1 rows; the window is the newest 1000 of
    # that read, so the response numbers it 2..1001 (one row is provably older).
    assert ids(first) == [f"msg_{index:04d}" for index in range(2800, 3000)]
    assert first["truncated"] is True
    assert first["has_more"] is True
    assert first["oldest_seq"] == 802
    assert [item["seq"] for item in first["items"]] == list(range(802, 1002))

    cursor, collected, pages = first["oldest_seq"], ids(first), 1
    frontier = None
    while True:
        body = client.get(f"/api/sessions/{session_id}/messages?limit=200&before={cursor}").json()
        pages += 1
        assert pages <= 10, "paging never terminated"
        assert body["truncated"] is True, "the rest of the history is out of reach"
        if frontier is None and body["has_more"] and body["oldest_seq"] in (2, None):
            frontier = body
        collected = ids(body) + collected
        if not body["has_more"]:
            # Past the window head: an empty page, so "load older" cannot spin.
            assert body["items"] == []
            assert body["oldest_seq"] is None
            break
        cursor = body["oldest_seq"]

    # 5 full pages cover the 1000-row window, then the empty page ends the walk.
    assert pages == 6
    assert frontier is not None, "paging never reached the window head"
    assert [item["seq"] for item in frontier["items"]] == list(range(2, 202))
    assert frontier["oldest_seq"] == 2, "the window edge must never claim seq 1"
    assert collected == [f"msg_{index:04d}" for index in range(2000, 3000)]


def test_snapshot_without_limit_reports_the_oldest_row_it_carries(client: TestClient, app) -> None:
    session_id = seed(client, app, LONG)
    wait_for_last_seq(client, session_id)

    body = client.get(f"/api/sessions/{session_id}/snapshot").json()

    assert len(body["messages"]) == 1000
    assert body["messages"][0]["id"] == "msg_2000"
    assert body["messages"][-1]["id"] == "msg_2999"
    # Not `1`: the session holds 3000 messages, so the oldest carried row is known
    # to sit past the first one. `truncated` is what tells a client the rest is
    # out of reach on this route.
    assert body["oldest_seq"] == 2
    assert body["oldest_seq"] != 1
    assert body["has_more"] is True
    assert body["truncated"] is True
    assert isinstance(body["last_seq"], int) and body["last_seq"] >= 1


def test_snapshot_page_resumes_in_messages_for_a_long_session(client: TestClient, app) -> None:
    """The snapshot cursor must keep working on `/messages` past the window."""
    session_id = seed(client, app, LONG)

    snapshot = client.get(f"/api/sessions/{session_id}/snapshot?limit=50").json()
    older = client.get(
        f"/api/sessions/{session_id}/messages?limit=50&before={snapshot['oldest_seq']}"
    ).json()

    assert [message["id"] for message in snapshot["messages"]] == [
        f"msg_{index:04d}" for index in range(2950, 3000)
    ]
    assert ids(older) == [f"msg_{index:04d}" for index in range(2900, 2950)]
    assert snapshot["oldest_seq"] - 50 == older["oldest_seq"]
    assert snapshot["truncated"] is True and older["truncated"] is True


def test_short_session_is_not_truncated_on_either_route(client: TestClient, app) -> None:
    session_id = seed(client, app, 40)

    page = client.get(f"/api/sessions/{session_id}/messages?limit=50").json()
    assert len(page["items"]) == 40
    assert page["has_more"] is False
    assert page["oldest_seq"] == 1
    assert page["truncated"] is False

    whole = client.get(f"/api/sessions/{session_id}/snapshot").json()
    assert len(whole["messages"]) == 40
    assert whole["has_more"] is False
    assert whole["oldest_seq"] == 1
    assert whole["truncated"] is False

    paged = client.get(f"/api/sessions/{session_id}/snapshot?limit=30").json()
    assert len(paged["messages"]) == 30
    assert paged["has_more"] is True
    assert paged["oldest_seq"] == 11
    assert paged["truncated"] is False
