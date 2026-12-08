"""``--session-db``: browse/resume an agent whose history is a sqlite file.

WorkBuddy keeps its sessions in ``~/.workbuddy/workbuddy.db`` and answers ACP
``session/list`` with ``-32601``, so without this flag the host sees
``501 agent_history_unsupported``. The bridge must therefore:

* decide the capability from the file (once at startup, and degrade cleanly);
* re-spell sqlite rows as ``session/list`` rows so the one existing paging path
  runs (dedupe, cwd filter, ordering, cursor);
* keep a real failure from ever becoming a 500 — an empty page is the answer;
* and let an adopted sqlite id replay ``session/load`` like any other id.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from datetime import UTC, datetime
from pathlib import Path

import pytest
from acp_helpers import running_bridge

pytestmark = pytest.mark.asyncio

SCHEMA = """
CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    cwd TEXT,
    user_id TEXT,
    title TEXT,
    custom_title TEXT,
    status TEXT,
    created_at INTEGER,
    updated_at INTEGER,
    last_activity_at INTEGER,
    deleted_at INTEGER
)
"""

#: 2026-12-06T12:38:55Z, 2026-12-05… — real WorkBuddy-shaped epoch milliseconds.
MS_3 = 1796539135000
MS_2 = 1796452735000
MS_1 = 1796366335000


def make_db(path: Path, rows: list[dict], *, schema: str = SCHEMA) -> Path:
    """A temp sqlite file with the (subset of the) WorkBuddy schema we read."""
    con = sqlite3.connect(path)
    try:
        for statement in schema.split(";"):
            if statement.strip():
                con.execute(statement)
        for row in rows:
            keys = ", ".join(row)
            marks = ", ".join("?" for _ in row)
            con.execute(f"INSERT INTO sessions ({keys}) VALUES ({marks})", list(row.values()))
        con.commit()
    finally:
        con.close()
    return path


def row(
    session_id: str,
    *,
    title: str = "",
    custom_title: str | None = None,
    cwd: str | None = "",
    status: str = "completed",
    created_at: int = MS_1,
    updated_at: int = MS_1,
    deleted_at: int | None = -1,
) -> dict:
    return {
        "id": session_id,
        "cwd": cwd,
        "title": title,
        "custom_title": custom_title,
        "status": status,
        "created_at": created_at,
        "updated_at": updated_at,
        "deleted_at": deleted_at,
    }


def iso(ms: int) -> str:
    return (
        datetime.fromtimestamp(ms / 1000, UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def read_log(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


async def test_session_db_turns_on_remote_listing(tmp_path: Path, fake) -> None:
    """`--session-db` alone (agent answers `-32601` to session/list) is enough."""
    db = make_db(
        tmp_path / "agent.db",
        [
            row("ses_a", title="first", cwd=str(tmp_path), updated_at=MS_3),
            row("ses_b", title="second", cwd=str(tmp_path), updated_at=MS_2),
            row("ses_c", title="third", cwd=str(tmp_path), updated_at=MS_1),
        ],
    )
    command, _log = fake(no_list=True, history=1)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        init = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert init["capabilities"]["sessions.remote"] is True
        assert init["capabilities"]["sessions.adopt"] is True

        listed = await harness.result("sessions.remote", {"limit": 10})
        assert [item["id"] for item in listed["items"]] == ["ses_a", "ses_b", "ses_c"]
        assert listed["has_more"] is False and listed["next_before"] is None
        # Same row shape as an ACP row; sqlite has no message count to report.
        assert set(listed["items"][0]) == {"id", "title", "cwd", "created_at", "updated_at"}
        assert listed["items"][0]["title"] == "first"
        assert listed["items"][0]["cwd"] == str(tmp_path)


async def test_custom_title_wins_and_title_is_the_fallback(tmp_path: Path, fake) -> None:
    db = make_db(
        tmp_path / "agent.db",
        [
            row("ses_named", title="plain", custom_title="renamed by the user", updated_at=MS_2),
            row("ses_plain", title="plain only", custom_title="", updated_at=MS_1),
        ],
    )
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        items = (await harness.result("sessions.remote", {"limit": 10}))["items"]
        titles = {item["id"]: item["title"] for item in items}
        assert titles == {"ses_named": "renamed by the user", "ses_plain": "plain only"}


async def test_deleted_at_negative_is_live_and_a_real_timestamp_is_deleted(
    tmp_path: Path, fake
) -> None:
    """WorkBuddy writes `-1` for old live rows; only a real instant means deleted."""
    db = make_db(
        tmp_path / "agent.db",
        [
            row("ses_null", title="null marker", deleted_at=None, updated_at=MS_3),
            row("ses_old", title="minus one marker", deleted_at=-1, updated_at=MS_2),
            row("ses_gone", title="deleted", deleted_at=MS_1, updated_at=MS_1),
        ],
    )
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        ids = [
            item["id"] for item in (await harness.result("sessions.remote", {"limit": 10}))["items"]
        ]
        assert ids == ["ses_null", "ses_old"]
        assert "ses_gone" not in ids


async def test_epoch_milliseconds_become_iso_and_sort_newest_first(tmp_path: Path, fake) -> None:
    db = make_db(
        tmp_path / "agent.db",
        [
            row("ses_old", title="old", updated_at=MS_1, created_at=MS_1),
            row("ses_new", title="new", updated_at=MS_3, created_at=MS_2),
            row("ses_mid", title="mid", updated_at=MS_2, created_at=MS_1),
        ],
    )
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        items = (await harness.result("sessions.remote", {"limit": 10}))["items"]
        assert [item["id"] for item in items] == ["ses_new", "ses_mid", "ses_old"]
        assert [item["updated_at"] for item in items] == [iso(MS_3), iso(MS_2), iso(MS_1)]
        assert items[0]["updated_at"].endswith("Z")
        assert items[0]["created_at"] == iso(MS_2)


async def test_a_missing_file_or_table_degrades_to_no_history(
    tmp_path: Path, fake, caplog: pytest.LogCaptureFixture
) -> None:
    command, _log = fake(no_list=True)
    # 1) file does not exist
    with caplog.at_level(logging.WARNING, logger="nini_acp_bridge.session_db"):
        async with running_bridge(
            tmp_path / "missing", command, session_db=tmp_path / "missing" / "agent.db"
        ) as (bridge, harness):
            init = await harness.result("initialize", {"protocol": 1})
            assert init["capabilities"]["sessions.remote"] is False
            assert init["capabilities"]["sessions.adopt"] is False
            # Refused like any unimplemented optional method: -32601, never a 500.
            error = await harness.error("sessions.remote", {"limit": 10})
            assert error["code"] == -32601
            assert bridge.session_db_ok is False
            for _ in range(3):  # no per-request spam
                assert await bridge._acp_session_rows() == []
    warnings = [record for record in caplog.records if record.levelno >= logging.WARNING]
    assert len(warnings) == 1, [record.getMessage() for record in warnings]

    # 2) file exists but has no `sessions` table
    empty = tmp_path / "empty.db"
    sqlite3.connect(empty).close()
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="nini_acp_bridge.session_db"):
        async with running_bridge(tmp_path / "tbl", command, session_db=empty) as (
            bridge,
            harness,
        ):
            init = await harness.result("initialize", {"protocol": 1})
            assert init["capabilities"]["sessions.remote"] is False
            assert await bridge._acp_session_rows() == []
    warnings = [record for record in caplog.records if record.levelno >= logging.WARNING]
    assert len(warnings) == 1


async def test_an_id_both_sides_know_is_listed_once_with_the_acp_fields(
    tmp_path: Path, fake
) -> None:
    # The agent *does* list, and sqlite describes the same id differently.
    db = make_db(
        tmp_path / "agent.db",
        [
            row(
                "ses_own_1",
                title="sqlite title",
                cwd="/tmp/elsewhere",
                updated_at=MS_3,
            )
        ],
    )
    command, _log = fake(own_sessions=2, own_cwd=str(tmp_path))
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        items = (await harness.result("sessions.remote", {"limit": 10}))["items"]
        assert [item["id"] for item in items] == ["ses_own_2", "ses_own_1"]
        # ACP is authoritative for every field it supplies, timestamp included.
        assert items[1]["title"] == "agent own history 1"
        assert items[1]["cwd"] == str(tmp_path)
        assert items[1]["updated_at"] == "2026-12-01T00:00:00.000Z"


async def test_a_row_without_a_cwd_falls_back_to_the_bridge_workspace(tmp_path: Path, fake) -> None:
    # WorkBuddy stores `cwd = ''`; without a fallback the default workspace
    # scope would filter every real session out.
    db = make_db(
        tmp_path / "agent.db",
        [row("ses_no_cwd", title="cwd-less", cwd="")],
    )
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command, session_db=db, cwd=str(tmp_path)) as (
        _bridge,
        harness,
    ):
        items = (await harness.result("sessions.remote", {"limit": 10}))["items"]
        assert [item["id"] for item in items] == ["ses_no_cwd"]
        assert items[0]["cwd"] == str(tmp_path)


async def test_adopting_a_sqlite_id_replays_session_load(tmp_path: Path, fake) -> None:
    """Resuming needs no code change: adopt → `session/load` with that very id."""
    db = make_db(tmp_path / "agent.db", [row("ses_hist_1", title="archived history")])
    command, log = fake(no_list=True, history=2)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        adopted = await harness.result("sessions.adopt", {"id": "ses_hist_1"})
        assert adopted["already"] is False
        assert adopted["session"]["id"] == "ses_hist_1"
        assert adopted["session"]["title"] == "archived history"

        page = await harness.result("messages.list", {"session": "ses_hist_1", "limit": 10})
        assert page["history"] == "loaded"
        assert [item["id"] for item in page["items"]] == ["msg_hist_0", "msg_hist_1"]

        loads = [entry for entry in read_log(log) if entry.get("method") == "session/load"]
        assert len(loads) == 1
        assert loads[0]["params"]["sessionId"] == "ses_hist_1"


async def test_limit_and_cursor_page_across_both_sources(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=2, own_cwd=str(tmp_path))
    db_rows = [
        row("ses_db_newest", title="db newest", cwd=str(tmp_path), updated_at=MS_3),
        row("ses_db_mid", title="db mid", cwd=str(tmp_path), updated_at=MS_2),
    ]
    db = make_db(tmp_path / "agent.db", db_rows)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        # ACP rows are 2026-12-02 / 2026-12-01; the sqlite pair interleaves.
        first = await harness.result("sessions.remote", {"limit": 2})
        assert [item["id"] for item in first["items"]] == ["ses_db_newest", "ses_db_mid"]
        assert first["has_more"] is True and first["next_before"]

        second = await harness.result(
            "sessions.remote", {"limit": 2, "before": first["next_before"]}
        )
        assert [item["id"] for item in second["items"]] == ["ses_own_2", "ses_own_1"]
        assert second["has_more"] is False and second["next_before"] is None

        seen = [item["id"] for item in first["items"] + second["items"]]
        assert len(seen) == len(set(seen)) == 4

        # The same page envelope paged one row at a time: cursor on a sqlite row
        # continues into the ACP half without repeating or dropping a row.
        page_one = await harness.result("sessions.remote", {"limit": 1})
        page_two = await harness.result(
            "sessions.remote", {"limit": 1, "before": page_one["next_before"]}
        )
        assert [item["id"] for item in page_one["items"]] == ["ses_db_newest"]
        assert [item["id"] for item in page_two["items"]] == ["ses_db_mid"]


async def test_a_read_failure_returns_an_empty_page_not_an_error(
    tmp_path: Path, fake, caplog: pytest.LogCaptureFixture
) -> None:
    db = make_db(tmp_path / "agent.db", [row("ses_a", title="first")])
    command, _log = fake(no_list=True)
    with caplog.at_level(logging.WARNING, logger="nini_acp_bridge.session_db"):
        async with running_bridge(tmp_path, command, session_db=db) as (bridge, harness):
            assert (await harness.result("sessions.remote", {"limit": 10}))["items"]
            db.unlink()  # the agent (or a user) removes the file mid-process
            for _ in range(3):
                assert await bridge._acp_session_rows() == []
                listed = await harness.result("sessions.remote", {"limit": 10})
                assert listed["items"] == [] and listed["has_more"] is False
    warnings = [record for record in caplog.records if record.levelno >= logging.WARNING]
    assert len(warnings) == 1, [record.getMessage() for record in warnings]


async def test_remote_still_needs_load_session(tmp_path: Path, fake) -> None:
    """`sessions.remote` = list ∧ load; a sqlite index cannot replace `loadSession`."""
    db = make_db(tmp_path / "agent.db", [row("ses_a", title="first")])
    command, _log = fake(no_list=True, no_load=True)
    async with running_bridge(tmp_path, command, session_db=db) as (_bridge, harness):
        init = await harness.result("initialize", {"protocol": 1})
        assert init["capabilities"]["sessions.remote"] is False
        assert init["capabilities"]["sessions.adopt"] is False
        assert (await harness.error("sessions.remote", {"limit": 10}))["code"] == -32601


async def test_a_sqlite_status_word_never_reaches_the_wire(tmp_path: Path, fake) -> None:
    """WorkBuddy writes `completed`; Nini's vocabulary is idle/running/error only."""
    db = make_db(
        tmp_path / "agent.db",
        [
            row("ses_done", title="done", status="completed", updated_at=MS_3),
            row("ses_bad", title="bad", status="error", updated_at=MS_2),
            row("ses_live", title="live", status="running", updated_at=MS_1),
        ],
    )
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command, session_db=db) as (bridge, harness):
        sessions = {item.id: item for item in await bridge._acp_list_sessions()}
        assert sessions["ses_done"].status == "idle"
        assert sessions["ses_bad"].status == "error"
        # A stale `running` row from a crashed process must not look alive.
        assert sessions["ses_live"].status == "idle"
        # The remote row shape has no status at all — nothing leaks there either.
        items = (await harness.result("sessions.remote", {"limit": 10}))["items"]
        assert all("status" not in item for item in items)
