"""History paging: newest page by default, `before` walks back without gaps.

The UI opens a long session at its latest message and pulls earlier pages only
when the user scrolls up, so the REST contract has to answer three questions
exactly: *which* slice is "the last page", *is there more*, and *where does the
next page start*. These tests pin all three (plus the legacy no-`limit` call and
the empty/unknown edges) against the in-process runtime.
"""

from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta

from fastapi.testclient import TestClient
from nini_service.models import Message, Part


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


def seed(client: TestClient, app, count: int, *, title: str = "long") -> str:
    """Create a session and append `count` deterministic messages to it.

    The runtime seam is the only place with the message list, so the test writes
    it directly instead of driving `count` streamed turns (that would take
    minutes and test the stub's echo rather than paging).
    """
    session = client.post("/api/sessions", json={"title": title}).json()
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


def test_messages_limit_returns_newest_page_ascending(client: TestClient, app) -> None:
    session_id = seed(client, app, 600)

    body = client.get(f"/api/sessions/{session_id}/messages?limit=50").json()

    assert len(body["items"]) == 50
    # Ascending, and the slice is the *tail* of the session — that is what lets
    # the console render a page top-to-bottom without re-sorting.
    assert ids(body) == [f"msg_{index:04d}" for index in range(550, 600)]
    assert body["has_more"] is True
    assert body["oldest_seq"] == 551
    assert [item["seq"] for item in body["items"]] == list(range(551, 601))
    # Parts still ride along, so one request fills text + tool cards.
    assert body["items"][-1]["parts"][0]["text"] == "m599"


def test_messages_before_seq_walks_back_without_overlap(client: TestClient, app) -> None:
    session_id = seed(client, app, 600)

    first = client.get(f"/api/sessions/{session_id}/messages?limit=50").json()
    second = client.get(
        f"/api/sessions/{session_id}/messages?limit=50&before={first['oldest_seq']}"
    ).json()

    assert ids(second) == [f"msg_{index:04d}" for index in range(500, 550)]
    assert second["has_more"] is True
    assert second["oldest_seq"] == 501
    # No overlap, no gap: the union of the two pages is contiguous.
    assert not set(ids(first)) & set(ids(second))
    assert first["oldest_seq"] - second["oldest_seq"] == 50


def test_messages_before_message_id_is_equivalent(client: TestClient, app) -> None:
    session_id = seed(client, app, 120)
    first = client.get(f"/api/sessions/{session_id}/messages?limit=20").json()

    by_seq = client.get(
        f"/api/sessions/{session_id}/messages?limit=20&before={first['oldest_seq']}"
    ).json()
    by_id = client.get(
        f"/api/sessions/{session_id}/messages?limit=20&before={first['items'][0]['id']}"
    ).json()

    assert ids(by_seq) == ids(by_id)
    assert by_id["oldest_seq"] == 81


def test_messages_paging_reaches_the_beginning(client: TestClient, app) -> None:
    session_id = seed(client, app, 120)

    cursor, pages = None, 0
    collected: list[str] = []
    while True:
        query = f"/api/sessions/{session_id}/messages?limit=50"
        if cursor is not None:
            query += f"&before={cursor}"
        body = client.get(query).json()
        collected = ids(body) + collected
        pages += 1
        assert pages <= 10, "paging never terminated"
        if not body["has_more"]:
            assert body["oldest_seq"] == 1
            break
        cursor = body["oldest_seq"]

    assert pages == 3
    assert collected == [f"msg_{index:04d}" for index in range(120)]


def test_messages_without_limit_keeps_the_legacy_window(client: TestClient, app) -> None:
    """Old clients call `/messages` with no `limit`; they must keep working."""
    session_id = seed(client, app, 250)

    body = client.get(f"/api/sessions/{session_id}/messages").json()

    assert len(body["items"]) == 200  # the pre-pagination default
    assert ids(body)[-1] == "msg_0249"
    assert body["has_more"] is True


def test_messages_empty_session(client: TestClient, app) -> None:
    session_id = seed(client, app, 0)

    body = client.get(f"/api/sessions/{session_id}/messages?limit=50").json()

    assert body == {"items": [], "has_more": False, "oldest_seq": None, "truncated": False}


def test_messages_unknown_session_is_404(client: TestClient) -> None:
    assert client.get("/api/sessions/ses_missing/messages?limit=50").status_code == 404


def test_messages_unknown_cursor_is_an_empty_page(client: TestClient, app) -> None:
    session_id = seed(client, app, 10)

    body = client.get(f"/api/sessions/{session_id}/messages?limit=50&before=nope").json()

    assert body["items"] == []
    assert body["has_more"] is False


def test_snapshot_limit_returns_newest_page(client: TestClient, app) -> None:
    session_id = seed(client, app, 600)
    wait_for_last_seq(client, session_id)

    body = client.get(f"/api/sessions/{session_id}/snapshot?limit=50").json()

    assert len(body["messages"]) == 50
    assert [message["id"] for message in body["messages"]] == [
        f"msg_{index:04d}" for index in range(550, 600)
    ]
    assert body["has_more"] is True
    assert body["oldest_seq"] == 551
    assert isinstance(body["last_seq"], int) and body["last_seq"] >= 1
    assert all(message["parts"] for message in body["messages"])


def test_snapshot_limit_covering_everything(client: TestClient, app) -> None:
    session_id = seed(client, app, 30)

    body = client.get(f"/api/sessions/{session_id}/snapshot?limit=50").json()

    assert len(body["messages"]) == 30
    assert body["has_more"] is False
    assert body["oldest_seq"] == 1


def test_snapshot_cursor_resumes_in_messages(client: TestClient, app) -> None:
    """The seq a snapshot reports must be usable as `/messages?before=`."""
    session_id = seed(client, app, 300)

    snapshot = client.get(f"/api/sessions/{session_id}/snapshot?limit=50").json()
    older = client.get(
        f"/api/sessions/{session_id}/messages?limit=50&before={snapshot['oldest_seq']}"
    ).json()

    assert ids(older) == [f"msg_{index:04d}" for index in range(200, 250)]
    assert set(message["id"] for message in snapshot["messages"]) & set(ids(older)) == set()


def test_snapshot_without_limit_reports_no_more(client: TestClient, app) -> None:
    session_id = seed(client, app, 40)

    body = client.get(f"/api/sessions/{session_id}/snapshot").json()

    assert len(body["messages"]) == 40
    assert body["has_more"] is False
    assert body["oldest_seq"] == 1
