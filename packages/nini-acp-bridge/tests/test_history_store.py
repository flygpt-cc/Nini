"""``TranscriptDB``: sqlite persistence and SQL paging, no ACP involved."""

from __future__ import annotations

from pathlib import Path

from nini_acp_bridge.history import MAX_MESSAGE_PAGE, TranscriptDB, clamp_page
from nini_acp_bridge.paging import decode_cursor, encode_cursor
from nini_protocol import Message, Part


def _fill(db: TranscriptDB, session: str, count: int) -> None:
    for index in range(count):
        message = Message(id=f"msg_{index}", session=session, role="user")
        db.insert_message(message)
        db.upsert_part(
            Part(id=f"prt_{index}", message_id=message.id, type="text", text=f"text {index}")
        )


def test_pages_are_keyset_windows(tmp_path: Path) -> None:
    db = TranscriptDB(tmp_path / "transcripts.db")
    try:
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
    finally:
        db.close()


def test_limit_is_clamped_to_the_page_cap(tmp_path: Path) -> None:
    db = TranscriptDB(tmp_path / "transcripts.db")
    try:
        _fill(db, "ses_b", 5)
        assert clamp_page(9999) == MAX_MESSAGE_PAGE
        assert clamp_page(0) == 1
        assert clamp_page("nonsense") == 200
        page, _has_more, _ = db.page_messages("ses_b", 10_000)
        assert len(page) == 5
    finally:
        db.close()


def test_restart_reads_the_same_rows(tmp_path: Path) -> None:
    path = tmp_path / "transcripts.db"
    db = TranscriptDB(path)
    _fill(db, "ses_c", 10)
    db.mark_loaded("ses_c")
    db.close()

    reopened = TranscriptDB(path)
    try:
        assert reopened.is_loaded("ses_c") is True
        page, _has_more, oldest = reopened.page_messages("ses_c", 5)
        assert [item.id for item in page] == [f"msg_{index}" for index in range(5, 10)]
        assert oldest == 6
    finally:
        reopened.close()


def test_corrupt_db_is_rebuilt_empty(tmp_path: Path) -> None:
    path = tmp_path / "transcripts.db"
    path.write_text("this is not a sqlite database at all", encoding="utf-8")
    db = TranscriptDB(path)
    try:
        assert db.page_messages("ses_x", 10) == ([], False, None)
        _fill(db, "ses_x", 1)
        page, _has_more, _ = db.page_messages("ses_x", 10)
        assert [item.id for item in page] == ["msg_0"]
    finally:
        db.close()
    assert (tmp_path / "transcripts.db.corrupt").exists()


def test_part_updates_are_upserts_not_duplicates(tmp_path: Path) -> None:
    db = TranscriptDB(tmp_path / "transcripts.db")
    try:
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
    finally:
        db.close()


def test_session_cursor_round_trip() -> None:
    from datetime import UTC, datetime

    stamp = datetime(2026, 12, 6, 11, 22, 33, 456000, tzinfo=UTC)
    token = encode_cursor(stamp, "ses_abc")
    assert decode_cursor(token) == ("2026-12-06T11:22:33.456+00:00", "ses_abc")
    assert decode_cursor("not-a-cursor") is None
