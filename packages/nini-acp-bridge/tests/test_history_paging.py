"""Cold ACP history: one ``session/load``, then SQL paging (no whole history in RAM).

The fake agent keeps one archived session with :data:`HISTORY_MESSAGES` messages
and replays them exactly like ``opencode acp`` does: every frame as a
``session/update`` notification, then the ``session/load`` result.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from acp_helpers import read_log, running_bridge

pytestmark = pytest.mark.asyncio

HISTORY_SESSION = "ses_hist_1"
HISTORY_MESSAGES = 500


def _ids(items: list[dict]) -> list[str]:
    return [item["id"] for item in items]


def _load_calls(log: Path) -> int:
    return sum(1 for row in read_log(log) if row.get("method") == "session/load")


async def _page(harness, limit: int, before=None) -> dict:
    params: dict = {"session": HISTORY_SESSION, "limit": limit}
    if before is not None:
        params["before"] = before
    return await harness.result("messages.list", params)


async def test_first_read_loads_history_once_and_pages(tmp_path: Path, fake) -> None:
    command, log = fake(history=HISTORY_MESSAGES)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        page = await _page(harness, 20)
        assert page["history"] == "loaded"
        assert page["has_more"] is True
        assert page["oldest_seq"] == HISTORY_MESSAGES - 20 + 1
        assert len(page["items"]) == 20
        # newest page, oldest-first ordering
        assert _ids(page["items"])[0] == f"msg_hist_{HISTORY_MESSAGES - 20}"
        assert _ids(page["items"])[-1] == f"msg_hist_{HISTORY_MESSAGES - 1}"
        assert [item["role"] for item in page["items"]][0] == "user"

        # second read: no second `session/load`, same deterministic page
        again = await _page(harness, 20)
        assert _ids(again["items"]) == _ids(page["items"])
        assert _load_calls(log) == 1


async def test_before_walks_back_page_by_page(tmp_path: Path, fake) -> None:
    command, _log = fake(history=HISTORY_MESSAGES)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        newest = await _page(harness, 20)
        older = await _page(harness, 20, before=_ids(newest["items"])[0])
        assert older["oldest_seq"] == HISTORY_MESSAGES - 40 + 1
        assert _ids(older["items"])[0] == f"msg_hist_{HISTORY_MESSAGES - 40}"
        assert _ids(older["items"])[-1] == f"msg_hist_{HISTORY_MESSAGES - 21}"
        # strictly older, no overlap, still ascending
        assert not set(_ids(older["items"])) & set(_ids(newest["items"]))
        assert older["has_more"] is True

        # an integer `before` is the 1-based seq (same window as the id form)
        by_seq = await _page(harness, 20, before=newest["oldest_seq"])
        assert _ids(by_seq["items"]) == _ids(older["items"])


async def test_oldest_page_reports_no_more(tmp_path: Path, fake) -> None:
    command, _log = fake(history=HISTORY_MESSAGES)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        page = await _page(harness, 100, before=101)
        assert len(page["items"]) == 100
        assert page["oldest_seq"] == 1
        assert page["has_more"] is False


async def test_snapshot_returns_the_latest_page(tmp_path: Path, fake) -> None:
    command, _log = fake(history=HISTORY_MESSAGES)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        snap = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 50})
        assert snap["session"]["id"] == HISTORY_SESSION
        assert snap["session"]["title"] == "archived history"
        assert len(snap["messages"]) == 50
        assert _ids(snap["messages"])[0] == f"msg_hist_{HISTORY_MESSAGES - 50}"
        assert _ids(snap["messages"])[-1] == f"msg_hist_{HISTORY_MESSAGES - 1}"
        assert snap["history"] == "loaded"
        # parts survive the round-trip through sqlite
        last_text = snap["messages"][-1]["parts"][0]["text"]
        assert last_text == f"assistant message {HISTORY_MESSAGES - 1}"


async def test_restart_replays_again_because_nothing_is_persisted(tmp_path: Path, fake) -> None:
    command, log = fake(history=HISTORY_MESSAGES)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await _page(harness, 20)
        assert first["history"] == "loaded"
        assert _load_calls(log) == 1

    # The transcript cache is process-local: no file is written...
    assert not (tmp_path / "state" / "transcripts.db").exists()

    # ...so a fresh bridge replays `session/load` again instead of reading disk.
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        again = await _page(harness, 20)
        assert _ids(again["items"]) == _ids(first["items"])
        assert again["history"] == "loaded"
        snap = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert len(snap["messages"]) == 10
    assert _load_calls(log) == 2


async def test_limit_is_capped_per_response(tmp_path: Path, fake) -> None:
    command, _log = fake(history=HISTORY_MESSAGES)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        page = await _page(harness, 5000)
        # 5000 > MAX_MESSAGE_PAGE (1000) > the 500 stored messages
        assert len(page["items"]) == HISTORY_MESSAGES
        assert page["has_more"] is False


async def test_agent_without_load_advertises_empty_history(tmp_path: Path, fake) -> None:
    command, log = fake(history=HISTORY_MESSAGES, no_load=True)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        page = await _page(harness, 20)
        assert page == {
            "items": [],
            "has_more": False,
            "oldest_seq": None,
            "history": "unsupported",
        }
        assert _load_calls(log) == 0
        snap = await harness.result("snapshot", {"session": HISTORY_SESSION})
        assert snap["messages"] == []
        assert snap["history"] == "unsupported"


async def test_loaded_history_is_a_normal_list_row(tmp_path: Path, fake) -> None:
    # The agent is the source of truth: a session it reports is listed even though
    # Nini never created it, and even after we replayed its transcript.
    command, _log = fake(history=HISTORY_MESSAGES, own_sessions=2)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        page = await _page(harness, 20)
        assert page["history"] == "loaded"
        listed = await harness.result("sessions.list", {"limit": 50})
        assert _ids(listed["items"]) == [HISTORY_SESSION, "ses_own_2", "ses_own_1"]


async def test_session_list_pages_with_an_opaque_cursor(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        for title in ("one", "two", "three"):
            await harness.result("sessions.create", {"cwd": str(tmp_path), "title": title})

        first = await harness.result("sessions.list", {"limit": 2})
        assert len(first["items"]) == 2
        assert first["has_more"] is True
        assert isinstance(first["next_before"], str) and first["next_before"]

        second = await harness.result("sessions.list", {"limit": 2, "before": first["next_before"]})
        assert len(second["items"]) == 1
        assert second["has_more"] is False
        assert second["next_before"] is None

        seen = _ids(first["items"]) + _ids(second["items"])
        assert len(set(seen)) == 3
        assert {item["title"] for item in first["items"] + second["items"]} == {
            "one",
            "two",
            "three",
        }

        # A bare session id is accepted as a cursor too (resume after that row).
        by_id = await harness.result("sessions.list", {"limit": 10, "before": seen[0]})
        assert seen[0] not in _ids(by_id["items"])


async def test_live_prompt_is_paged_from_sqlite(tmp_path: Path, fake) -> None:
    command, log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await harness.result("sessions.create", {"cwd": str(tmp_path), "title": "live"})
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        await harness.wait_type("turn.finished", start=start)

        page = await harness.result("messages.list", {"session": session["id"], "limit": 10})
        assert page["history"] == "local"
        assert [item["role"] for item in page["items"]] == ["user", "assistant"]
        assert page["items"][0]["parts"][0]["text"] == "hi"
        # a session this bridge created has no cold history: never session/load it
        assert _load_calls(log) == 0
