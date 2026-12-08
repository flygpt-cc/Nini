"""``SessionIndex``: the durable list of sessions Nini created (no ACP I/O)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

from nini_acp_bridge.session_index import SESSION_INDEX_CAPACITY, SessionIndex
from nini_protocol import Session


def _session(index: int, *, start: datetime | None = None) -> Session:
    created = start or datetime(2026, 12, 1, tzinfo=UTC)
    stamp = created + timedelta(seconds=index)
    return Session(
        id=f"ses_{index:03d}",
        title=f"session {index}",
        cwd="/tmp/project",
        created_at=stamp,
        updated_at=stamp,
    )


def test_upsert_and_reload_round_trip(tmp_path: Path) -> None:
    path = tmp_path / "sessions.json"
    index = SessionIndex(path)
    session = _session(1)
    index.upsert(session)

    reloaded = SessionIndex(path)
    rows = reloaded.sessions()
    assert [row.id for row in rows] == [session.id]
    assert rows[0].title == session.title
    assert rows[0].created_at == session.created_at
    assert rows[0].updated_at == session.updated_at
    # `cwd` is the agent's fact now: it is not written to the metadata file.
    assert rows[0].cwd is None


def test_title_override_is_persisted_and_survives_a_refresh(tmp_path: Path) -> None:
    path = tmp_path / "sessions.json"
    index = SessionIndex(path)
    session = _session(1)
    index.upsert(session, title_override=True)
    assert index.has_title_override(session.id) is True
    # A later refresh (pin / model / a finished turn) keeps the flag.
    index.upsert(_session(1))
    assert SessionIndex(path).has_title_override(session.id) is True

    plain = _session(2)
    index.upsert(plain, title_override=False)
    assert SessionIndex(path).has_title_override(plain.id) is False


def test_hide_is_a_tombstone_that_a_re_adopt_clears(tmp_path: Path) -> None:
    path = tmp_path / "sessions.json"
    index = SessionIndex(path)
    index.upsert(_session(1))
    index.hide("ses_001")
    assert "ses_001" not in index
    assert index.hidden_ids() == {"ses_001"}
    assert SessionIndex(path).hidden_ids() == {"ses_001"}

    # An explicit re-import un-hides the id.
    index.upsert(_session(1), adopted=True)
    assert index.hidden_ids() == set()
    assert SessionIndex(path).get("ses_001") is not None


def test_remove_persists(tmp_path: Path) -> None:
    path = tmp_path / "sessions.json"
    index = SessionIndex(path)
    index.upsert(_session(1))
    index.upsert(_session(2))
    index.remove("ses_001")
    assert [row.id for row in SessionIndex(path).sessions()] == ["ses_002"]


def test_corrupt_file_falls_back_to_empty(tmp_path: Path) -> None:
    path = tmp_path / "sessions.json"
    path.write_text("}{ not json", encoding="utf-8")
    index = SessionIndex(path)
    assert index.sessions() == []
    index.upsert(_session(1))
    assert [row.id for row in SessionIndex(path).sessions()] == ["ses_001"]


def test_evicts_the_oldest_updated_at_beyond_capacity(tmp_path: Path) -> None:
    path = tmp_path / "sessions.json"
    index = SessionIndex(path, capacity=3)
    for value in range(5):
        index.upsert(_session(value))
    kept = [row.id for row in SessionIndex(path, capacity=3).sessions()]
    assert set(kept) == {"ses_003", "ses_004", "ses_002"}
    assert "ses_000" not in kept and "ses_001" not in kept
    assert not (tmp_path / "sessions.json.tmp").exists()


def test_default_capacity_matches_the_transcript_lru() -> None:
    assert SESSION_INDEX_CAPACITY == 500
    assert SessionIndex(capacity=SESSION_INDEX_CAPACITY).capacity == 500
