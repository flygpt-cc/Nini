"""``TranscriptCache``: the in-memory transcript and its bounds (no ACP involved).

Replaces the sqlite store: same paging surface, but nothing is persisted and every
row has a hard cap (sessions / messages / parts) so a long-lived bridge cannot grow
without limit.
"""

from __future__ import annotations

from nini_acp_bridge.history import (
    MAX_MESSAGE_PAGE,
    MAX_MESSAGES_PER_SESSION,
    MAX_PARTS_PER_SESSION,
    MAX_SESSIONS,
    TranscriptCache,
    clamp_page,
)
from nini_acp_bridge.paging import decode_cursor, encode_cursor
from nini_protocol import Message, Part


def _fill(db: TranscriptCache, session: str, count: int) -> None:
    for index in range(count):
        message = Message(id=f"msg_{index}", session=session, role="user")
        db.insert_message(message)
        db.upsert_part(
            Part(id=f"prt_{index}", message_id=message.id, type="text", text=f"text {index}")
        )


def test_pages_are_keyset_windows() -> None:
    db = TranscriptCache()
    _fill(db, "ses_a", 500)
    page, has_more, oldest = db.page_messages("ses_a", 20)
    assert len(page) == 20
    assert has_more is True
    assert oldest == 481
    assert [item.id for item in page][0] == "msg_480"
    assert page[0].parts[0].text == "text 480"

    previous, has_more, oldest = db.page_messages("ses_a", 20, before="msg_480")
    assert [item.id for item in previous][-1] == "msg_479"
    assert oldest == 461
    assert has_more is True

    first, has_more, oldest = db.page_messages("ses_a", 100, before=101)
    assert len(first) == 100
    assert oldest == 1
    assert has_more is False


def test_limit_is_clamped_to_the_page_cap() -> None:
    db = TranscriptCache()
    _fill(db, "ses_b", 5)
    assert clamp_page(9999) == MAX_MESSAGE_PAGE
    assert clamp_page(0) == 1
    assert clamp_page("nonsense") == 200
    page, _has_more, _ = db.page_messages("ses_b", 10_000)
    assert len(page) == 5


def test_defaults_are_bounded() -> None:
    db = TranscriptCache()
    assert (db.capacity, db.max_messages, db.max_parts) == (
        MAX_SESSIONS,
        MAX_MESSAGES_PER_SESSION,
        MAX_PARTS_PER_SESSION,
    )
    assert MAX_SESSIONS == 200
    assert MAX_MESSAGES_PER_SESSION == 2000
    assert MAX_PARTS_PER_SESSION == 4000


def test_message_cap_keeps_the_newest_window() -> None:
    db = TranscriptCache()
    _fill(db, "ses_cap", MAX_MESSAGES_PER_SESSION + 1)
    assert db.count_messages("ses_cap") == MAX_MESSAGES_PER_SESSION
    newest = db.latest("ses_cap", 1)
    assert [item.id for item in newest] == [f"msg_{MAX_MESSAGES_PER_SESSION}"]
    page, has_more, oldest = db.page_messages("ses_cap", 10)
    # The window starts at seq 2: the oldest message was dropped, not renumbered.
    assert oldest == MAX_MESSAGES_PER_SESSION - 10 + 2
    assert has_more is True


def test_part_cap_keeps_the_newest_parts() -> None:
    db = TranscriptCache()
    message = Message(id="msg_big", session="ses_parts", role="assistant")
    db.insert_message(message)
    for index in range(MAX_PARTS_PER_SESSION + 10):
        db.upsert_part(Part(id=f"prt_{index}", message_id="msg_big", type="text", text=f"p{index}"))
    assert db.part("prt_0") is None
    assert db.part(f"prt_{MAX_PARTS_PER_SESSION + 9}") is not None
    assert len(db.message_parts("msg_big")) == MAX_PARTS_PER_SESSION


def test_lru_evicts_the_least_recently_used_session() -> None:
    db = TranscriptCache(max_sessions=3)
    for index in range(3):
        _fill(db, f"ses_{index}", 2)
    # Touch ses_0: ses_1 is now the least recently used.
    assert db.count_messages("ses_0") == 2
    _fill(db, "ses_3", 2)
    assert db.count_messages("ses_1") == 0
    assert db.count_messages("ses_0") == 2
    assert db.count_messages("ses_2") == 2
    assert db.count_messages("ses_3") == 2


def test_eviction_drops_loaded_flag_and_messages() -> None:
    db = TranscriptCache(max_sessions=1)
    db.mark_loaded("ses_a")
    _fill(db, "ses_a", 1)
    assert db.is_loaded("ses_a") is True
    _fill(db, "ses_b", 1)  # evicts ses_a
    assert db.is_loaded("ses_a") is False
    assert db.has_messages("ses_a") is False
    assert db.session("ses_a") is None


def test_staging_writer_commits_or_rolls_back() -> None:
    from nini_protocol import Session

    db = TranscriptCache()
    writer = db.writer()
    writer.begin()
    _fill(writer, "ses_r", 3)
    writer.upsert_session(Session(id="ses_r", title="replayed"))
    writer.mark_loaded("ses_r")
    writer.commit()
    assert db.is_loaded("ses_r") is True
    assert db.count_messages("ses_r") == 3
    assert db.session("ses_r").title == "replayed"

    failed = db.writer()
    failed.begin()
    _fill(failed, "ses_r", 10)
    failed.rollback()
    # A failed replay must not overwrite what is already readable.
    assert db.count_messages("ses_r") == 3


def test_delete_session_forgets_messages_and_parts() -> None:
    db = TranscriptCache()
    _fill(db, "ses_x", 3)
    part_id = db.latest("ses_x", 1)[0].parts[0].id
    db.delete_session("ses_x")
    assert db.session("ses_x") is None
    assert db.part(part_id) is None
    assert db.has_messages("ses_x") is False


def test_part_updates_are_upserts_not_duplicates() -> None:
    db = TranscriptCache()
    message = Message(id="msg_x", session="ses_x", role="assistant")
    db.insert_message(message)
    part = Part(id="prt_x", message_id="msg_x", type="text", text="a")
    db.upsert_part(part)
    part.text = "ab"
    db.upsert_part(part)
    parts = db.message_parts("msg_x")
    assert len(parts) == 1
    assert parts[0].text == "ab"
    # inserting the same message twice must not shift its seq
    assert db.insert_message(message) == 1
    assert db.count_messages("ses_x") == 1


def test_session_cursor_round_trip() -> None:
    from datetime import UTC, datetime

    stamp = datetime(2026, 12, 6, 11, 22, 33, 456000, tzinfo=UTC)
    token = encode_cursor(stamp, "ses_abc")
    assert decode_cursor(token) == ("2026-12-06T11:22:33.456+00:00", "ses_abc")
    assert decode_cursor("not-a-cursor") is None
