"""The agent's **own** history: browse it (`sessions.remote`) and import it (`sessions.adopt`).

The fake agent keeps 5 sessions it made before Nini existed (``--own-sessions``)
plus one archived transcript (``--history``) whose ``session/load`` replays like
``opencode acp``. The bridge must:

* list only the agent's own sessions — never the ones Nini created or adopted;
* page that list with the same opaque cursor as ``sessions.list``;
* adopt one id into ``sessions.json`` (``adopted: true``), idempotently;
* then treat it as a normal Nini session: listed, and history-loaded on demand.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from acp_helpers import running_bridge

pytestmark = pytest.mark.asyncio

OWN_SESSIONS = 5
HISTORY_SESSION = "ses_hist_1"


def _ids(items: list[dict]) -> list[str]:
    return [item["id"] for item in items]


async def test_initialize_declares_the_history_capabilities(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=OWN_SESSIONS)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        result = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert result["capabilities"]["sessions.remote"] is True
        assert result["capabilities"]["sessions.adopt"] is True


async def test_an_agent_without_session_list_does_not_declare_them(tmp_path: Path, fake) -> None:
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        result = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert result["capabilities"]["sessions.remote"] is False
        assert result["capabilities"]["sessions.adopt"] is False
        # Refused like any unimplemented optional method: -32601, not a crash.
        error = await harness.error("sessions.remote", {"limit": 10})
        assert error["code"] == -32601


async def test_remote_sessions_lists_only_the_agents_own_history(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=OWN_SESSIONS)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await _create(harness, tmp_path, title="mine-one")
        second = await _create(harness, tmp_path, title="mine-two")

        listed = await harness.result("sessions.remote", {"limit": 50})
        ids = _ids(listed["items"])
        assert len(ids) == OWN_SESSIONS
        assert ids == [f"ses_own_{index}" for index in range(OWN_SESSIONS, 0, -1)]
        assert first["id"] not in ids and second["id"] not in ids
        assert listed["has_more"] is False
        assert listed["next_before"] is None

        # The documented row shape (+ the count ACP happened to report).
        row = listed["items"][0]
        assert set(row) == {"id", "title", "cwd", "created_at", "updated_at", "messages"}
        assert row["cwd"] == "/tmp/agent-history"
        assert row["messages"] == OWN_SESSIONS * 2

        # Browsing never leaks into the Nini list — but the Nini list now shows the
        # same agent sessions directly (no adopt needed), so both carry them.
        nini = await harness.result("sessions.list", {"limit": 50})
        nini_ids = {item["id"] for item in nini["items"]}
        assert {first["id"], second["id"]} <= nini_ids
        assert {f"ses_own_{index}" for index in range(1, OWN_SESSIONS + 1)} <= nini_ids


async def test_remote_sessions_pages_with_the_opaque_cursor(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=OWN_SESSIONS)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await harness.result("sessions.remote", {"limit": 2})
        assert _ids(first["items"]) == ["ses_own_5", "ses_own_4"]
        assert first["has_more"] is True
        assert isinstance(first["next_before"], str) and first["next_before"]

        second = await harness.result(
            "sessions.remote", {"limit": 2, "before": first["next_before"]}
        )
        assert _ids(second["items"]) == ["ses_own_3", "ses_own_2"]

        third = await harness.result(
            "sessions.remote", {"limit": 2, "before": second["next_before"]}
        )
        assert _ids(third["items"]) == ["ses_own_1"]
        assert third["has_more"] is False
        assert third["next_before"] is None

        seen = _ids(first["items"]) + _ids(second["items"]) + _ids(third["items"])
        assert len(seen) == len(set(seen)) == OWN_SESSIONS

        # A bare session id is accepted as a cursor too, exactly like §9 paging.
        after = await harness.result("sessions.remote", {"limit": 10, "before": "ses_own_4"})
        assert _ids(after["items"]) == ["ses_own_3", "ses_own_2", "ses_own_1"]


async def test_adopt_registers_the_session_and_is_idempotent(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=OWN_SESSIONS)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        adopted = await harness.result("sessions.adopt", {"id": "ses_own_2", "title": "imported"})
        assert adopted["already"] is False
        assert adopted["session"]["id"] == "ses_own_2"
        assert adopted["session"]["title"] == "imported"
        assert adopted["session"]["cwd"] == "/tmp/agent-history"
        assert "session.created" in harness.event_types()

        # It is a Nini session now: listed with the imported title, and gone from
        # the remote (browse/import) list.
        listed = await harness.result("sessions.list", {"limit": 50})
        listed_ids = [item["id"] for item in listed["items"]]
        assert "ses_own_2" in listed_ids
        assert (
            next(item for item in listed["items"] if item["id"] == "ses_own_2")["title"]
            == "imported"
        )
        remote = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(remote["items"]) == [
            "ses_own_5",
            "ses_own_4",
            "ses_own_3",
            "ses_own_1",
        ]

        # Retrying the import creates nothing and returns the same row.
        again = await harness.result("sessions.adopt", {"id": "ses_own_2"})
        assert again["already"] is True
        assert again["session"]["id"] == "ses_own_2"
        assert again["session"]["title"] == "imported"  # the stored title wins
        assert len((await harness.result("sessions.list", {"limit": 50}))["items"]) == OWN_SESSIONS

        # sessions.json is the provenance record: `adopted: true` is persisted.
        index_file = tmp_path / "state" / "sessions.json"
        payload = json.loads(index_file.read_text(encoding="utf-8"))
        rows = {row["id"]: row for row in payload["sessions"]}
        assert rows["ses_own_2"]["adopted"] is True
        assert rows["ses_own_2"]["title"] == "imported"


async def test_adopted_session_survives_a_restart(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=OWN_SESSIONS)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        await harness.result("sessions.adopt", {"id": "ses_own_3"})

    async with running_bridge(tmp_path, command) as (bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        listed_ids = [item["id"] for item in listed["items"]]
        assert "ses_own_3" in listed_ids
        assert bridge.index.is_adopted("ses_own_3") is True


async def test_adopted_session_loads_history_on_first_read(tmp_path: Path, fake) -> None:
    # `--history` seeds `ses_hist_1` in the agent's own list and replays it on
    # `session/load`; adopting it must keep the cold-load path intact.
    command, log = fake(history=4)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        remote = await harness.result("sessions.remote", {"limit": 50})
        assert HISTORY_SESSION in _ids(remote["items"])

        adopted = await harness.result("sessions.adopt", {"id": HISTORY_SESSION})
        assert adopted["already"] is False
        assert adopted["session"]["title"] == "archived history"

        page = await harness.result("messages.list", {"session": HISTORY_SESSION, "limit": 10})
        assert page["history"] == "loaded"
        assert [item["id"] for item in page["items"]] == [f"msg_hist_{index}" for index in range(4)]
        assert page["has_more"] is False

        # One replay only: the second read pages sqlite.
        again = await harness.result("messages.list", {"session": HISTORY_SESSION, "limit": 10})
        assert [item["id"] for item in again["items"]] == [item["id"] for item in page["items"]]
        loads = sum(1 for row in _read_log(log) if row.get("method") == "session/load")
        assert loads == 1


async def test_adopting_an_unknown_session_is_not_found(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=2)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        error = await harness.error("sessions.adopt", {"id": "ses_missing"})
        assert error["code"] == -32010
        assert error["data"]["code"] == "session_not_found"
        listed = await harness.result("sessions.list", {"limit": 50})
        assert [item["id"] for item in listed["items"]] == ["ses_own_2", "ses_own_1"]


async def test_adopted_session_keeps_its_flag_when_a_turn_finishes(tmp_path: Path, fake) -> None:
    """`_finish_turn` re-upserts the row; that must not lose `adopted: true`."""
    command, _log = fake(own_sessions=1)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        await harness.result("sessions.adopt", {"id": "ses_own_1"})
        start = len(harness.sent)
        await harness.result("prompt", {"session": "ses_own_1", "text": "hi"})
        await harness.wait_type("turn.finished", start=start)
        assert bridge.index.is_adopted("ses_own_1") is True
        payload = json.loads((tmp_path / "state" / "sessions.json").read_text(encoding="utf-8"))
        assert payload["sessions"][0]["adopted"] is True


# --------------------------------------------------------------------- helpers
async def _create(harness, cwd: Path, **params) -> dict:
    return await harness.result("sessions.create", {"cwd": str(cwd), **params})


def _read_log(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows: list[dict] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


async def test_deleting_an_adopted_session_keeps_the_agents_history(tmp_path: Path, fake) -> None:
    """ADR-0005: Nini deletes its own record; the agent's session must survive."""
    command, log = fake(own_sessions=2)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        await harness.result("sessions.adopt", {"id": "ses_own_1"})
        listed = await harness.result("sessions.list", {"limit": 50})
        assert [item["id"] for item in listed["items"]] == ["ses_own_2", "ses_own_1"]

        await harness.result("sessions.delete", {"id": "ses_own_1"})
        # Deleted in Nini (a local tombstone): hidden from the list while the
        # agent keeps the conversation.
        remaining = [
            item["id"] for item in (await harness.result("sessions.list", {"limit": 50}))["items"]
        ]
        assert "ses_own_1" not in remaining
        assert "ses_own_2" in remaining
        # The ACP agent was never asked to delete anything...
        assert _methods(log).count("session/delete") == 0
        # ...and its own list still has the session, so it can be re-imported.
        remote = await harness.result("sessions.remote", {"limit": 50})
        assert "ses_own_1" in _ids(remote["items"])


async def test_remote_sessions_scopes_to_the_given_workspace(tmp_path: Path, fake) -> None:
    workspace = tmp_path / "workspace"
    project = workspace / "project"
    project.mkdir(parents=True)
    command, _log = fake(
        own_sessions=2,
        own_cwd=str(project),
        foreign_sessions=1,
        no_cwd=1,
    )
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        scoped = await harness.result("sessions.remote", {"limit": 50, "cwd": str(workspace)})
        assert _ids(scoped["items"]) == ["ses_own_2", "ses_own_1"]

        # scope=all (no cwd): every row, including another project and cwd-less.
        everything = await harness.result("sessions.remote", {"limit": 50})
        assert set(_ids(everything["items"])) == {
            "ses_own_2",
            "ses_own_1",
            "ses_foreign_1",
            "ses_nocwd_1",
        }

        # A sibling whose name *starts with* the workspace is not inside it.
        sibling = await harness.result(
            "sessions.remote", {"limit": 50, "cwd": str(workspace) + "-other"}
        )
        assert sibling["items"] == []


async def test_scope_compares_real_paths_so_symlinked_roots_work(tmp_path: Path, fake) -> None:
    # The fake rows live under /tmp, which is a symlink to /private/tmp on macOS.
    command, _log = fake(own_sessions=1)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        scoped = await harness.result("sessions.remote", {"limit": 10, "cwd": "/tmp"})
        assert _ids(scoped["items"]) == ["ses_own_1"]


async def test_remote_sessions_falls_back_to_the_bridge_workspace(tmp_path: Path, fake) -> None:
    workspace = tmp_path / "workspace"
    project = workspace / "project"
    project.mkdir(parents=True)
    command, _log = fake(own_sessions=1, own_cwd=str(project), foreign_sessions=1)
    async with running_bridge(tmp_path, command, cwd=str(workspace)) as (_bridge, harness):
        scoped = await harness.result("sessions.remote", {"limit": 50})
        assert _ids(scoped["items"]) == ["ses_own_1"]


def _methods(log: Path) -> list[str]:
    return [row.get("method") for row in _read_log(log)]
