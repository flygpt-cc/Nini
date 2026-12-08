"""End-to-end adapter↔ACP translation against the fake agent."""

from __future__ import annotations

from pathlib import Path

import pytest
from acp_helpers import read_log, running_bridge

pytestmark = pytest.mark.asyncio


def _types(events: list[dict]) -> list[str]:
    return [event["type"] for event in events]


def _index(types: list[str], name: str, start: int = 0) -> int:
    return types.index(name, start)


async def _create(harness, cwd: Path, **params) -> dict:
    return await harness.result("sessions.create", {"cwd": str(cwd), **params})


# ---------------------------------------------------------------------------
# Handshake
# ---------------------------------------------------------------------------


async def test_initialize_reports_capabilities_and_agent_info(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        result = await harness.result("initialize", {"protocol": 1, "workspace": str(tmp_path)})
        assert result["capabilities"]["tools"] is True
        assert result["capabilities"]["pty"] is False
        assert result["capabilities"]["resume"] is True
        assert result["agent"]["name"] == "Fake ACP"
        assert result["auth_methods"][0]["id"] == "fake-login"
        assert result["health"]["ready"] is True
        assert result["acp"]["protocolVersion"] == 1


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


async def test_create_maps_model_onto_set_config_option(tmp_path: Path, fake) -> None:
    command, log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path, model="deepseek-mainland/deepseek-flash")
        assert session["id"].startswith("ses_acp_")
        assert session["model"] == "deepseek-mainland/deepseek-flash"
        assert session["cwd"] == str(tmp_path)
        assert session["title"] == tmp_path.name
        assert "session.created" in harness.event_types()

        rows = read_log(log)
        assert any(row.get("method") == "session/new" for row in rows)
        set_model = [row for row in rows if row.get("method") == "session/set_config_option"]
        assert set_model
        assert set_model[0]["params"] == {
            "sessionId": session["id"],
            "configId": "model",
            "value": "deepseek-mainland/deepseek-flash",
        }


async def test_create_without_model_uses_agent_default(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        assert session["model"] == "default/model"


async def test_list_sessions_falls_back_to_the_local_index(tmp_path: Path, fake) -> None:
    command, _log = fake(no_list=True)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await _create(harness, tmp_path, title="first")
        second = await _create(harness, tmp_path, title="second")
        listed = await harness.result("sessions.list", {"limit": 10})
        ids = [item["id"] for item in listed["items"]]
        assert first["id"] in ids and second["id"] in ids


async def test_list_sessions_includes_the_agents_own_history(tmp_path: Path, fake) -> None:
    # The agent is the source of truth: sessions it reports show up in the list
    # even though Nini never created them (no adopt step required any more).
    command, log = fake(own_sessions=3)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        assert [item["id"] for item in listed["items"]] == [
            "ses_own_3",
            "ses_own_2",
            "ses_own_1",
        ]
        # the agent's own cwd/title come through untouched
        assert listed["items"][0]["title"] == "agent own history 3"
        assert listed["items"][0]["cwd"] == "/tmp/agent-history"
        assert any(row.get("method") == "session/list" for row in read_log(log))


async def test_list_sessions_includes_nini_created_alongside_agent_history(
    tmp_path: Path, fake
) -> None:
    command, _log = fake(own_sessions=3)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await _create(harness, tmp_path, title="first")
        second = await _create(harness, tmp_path, title="second")
        listed = await harness.result("sessions.list", {"limit": 50})
        ids = {item["id"] for item in listed["items"]}
        assert {first["id"], second["id"]} <= ids
        assert {"ses_own_1", "ses_own_2", "ses_own_3"} <= ids
        assert len(ids) == 5


async def test_list_sessions_drops_rows_the_agent_no_longer_reports(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=2)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await _create(harness, tmp_path, title="mine")

    # Same --state-dir, fresh bridge: the fake agent forgets `ses_acp_1`, so the
    # local index row is stale and must not resurrect it.
    assert (tmp_path / "state" / "sessions.json").exists()
    async with running_bridge(tmp_path, fake(own_sessions=2)[0]) as (bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        ids = [item["id"] for item in listed["items"]]
        assert first["id"] not in ids
        assert ids == ["ses_own_2", "ses_own_1"]
        assert bridge.index.get(first["id"]) is not None  # metadata kept, not listed
        with pytest.raises(AssertionError):
            await harness.result("sessions.get", {"id": first["id"]})


async def test_list_sessions_carries_agent_rows_after_a_restart(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=3)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        adopted = await harness.result("sessions.adopt", {"id": "ses_own_2", "title": "keep-two"})

    index_file = tmp_path / "state" / "sessions.json"
    assert index_file.exists()

    # Same --state-dir, fresh process: rows come back from the agent, with the
    # bridge-local UI metadata (the renamed title) overlaid.
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        rows = {item["id"]: item for item in listed["items"]}
        assert set(rows) == {"ses_own_1", "ses_own_2", "ses_own_3"}
        assert rows["ses_own_2"]["title"] == "keep-two"

        got = await harness.result("sessions.get", {"id": adopted["session"]["id"]})
        assert got["id"] == "ses_own_2"
        snap = await harness.result("snapshot", {"session": "ses_own_2"})
        assert snap["session"]["id"] == "ses_own_2"
        # No durable transcript: a restarted bridge has to replay to fill it.
        assert snap["messages"] == []


async def test_list_remote_flag_is_now_the_default(tmp_path: Path, fake) -> None:
    # `--list-remote` used to be the only way to see agent history in
    # `sessions.list`. That is now the normal behaviour, so the flag is a no-op.
    command, _log = fake(own_sessions=3)
    async with running_bridge(tmp_path, command, list_remote=True) as (_bridge, harness):
        with_flag = [
            item["id"] for item in (await harness.result("sessions.list", {"limit": 50}))["items"]
        ]
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        without_flag = [
            item["id"] for item in (await harness.result("sessions.list", {"limit": 50}))["items"]
        ]
    assert with_flag == without_flag == ["ses_own_3", "ses_own_2", "ses_own_1"]


async def test_corrupt_index_starts_empty_and_heals(tmp_path: Path, fake) -> None:
    state = tmp_path / "state"
    state.mkdir(parents=True)
    (state / "sessions.json").write_text("{not json at all", encoding="utf-8")
    command, _log = fake(own_sessions=3)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        # A corrupt UI-metadata file loses pins/renames, never the agent's rows.
        listed = await harness.result("sessions.list", {"limit": 50})
        assert [item["id"] for item in listed["items"]] == [
            "ses_own_3",
            "ses_own_2",
            "ses_own_1",
        ]
        # and the index heals on the next write
        created = await _create(harness, tmp_path, title="after-corruption")
        assert created["id"] in (state / "sessions.json").read_text(encoding="utf-8")


async def test_delete_removes_the_local_session(tmp_path: Path, fake) -> None:
    command, log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        result = await harness.result("sessions.delete", {"id": session["id"]})
        assert result == {"ok": True}
        assert "session.deleted" in harness.event_types()
        # ADR-0005: deleting in Nini never reaches into the agent's own store.
        assert not any(row.get("method") == "session/delete" for row in read_log(log))
        with pytest.raises(AssertionError):
            await harness.result("sessions.get", {"id": session["id"]})


async def test_unknown_session_reads_are_empty_not_errors(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        listed = await harness.result("messages.list", {"session": "ses_missing"})
        # `history` is the additive marker: the agent has no such session.
        assert listed == {
            "items": [],
            "has_more": False,
            "oldest_seq": None,
            "history": "unknown",
        }
        snap = await harness.result("snapshot", {"session": "ses_missing"})
        assert snap["messages"] == []
        assert snap["session"]["id"] == "ses_missing"
        assert snap["last_seq"] == harness.bridge.seq


# ---------------------------------------------------------------------------
# Prompt / events
# ---------------------------------------------------------------------------


async def test_prompt_streams_updates_and_finishes_the_turn(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        message_id = (await harness.result("prompt", {"session": session["id"], "text": "hi"}))[
            "message_id"
        ]
        assert message_id.startswith("msg_")

        events = await harness.wait_type("turn.finished", start=start)
        types = _types(events)
        assert types[0] == "message.created"
        assert types[1] == "part.updated"
        assert _index(types, "turn.started") < _index(types, "part.delta")
        assert _index(types, "message.created", 3) < _index(types, "part.delta")
        assert _index(types, "part.delta") < _index(types, "message.completed")
        assert _index(types, "message.completed") < _index(types, "turn.finished")
        assert types[-1] == "turn.finished"

        finished = events[-1]["data"]
        assert finished["reason"] == "completed"
        assert finished["message_id"] == message_id

        completed = [event for event in events if event["type"] == "message.completed"][0]
        usage = completed["data"]["usage"]
        assert usage["reasoning_tokens"] == 3
        assert usage["cached_tokens"] == 4
        assert usage["input_tokens"] == 11

        # assistant message carries reasoning + text parts (no invented part type)
        assistant_id = completed["data"]["message_id"]
        snap = await harness.result("snapshot", {"session": session["id"]})
        assert [message["role"] for message in snap["messages"]] == ["user", "assistant"]
        assistant = snap["messages"][1]
        assert assistant["id"] == assistant_id
        by_type = {part["type"]: part for part in assistant["parts"]}
        assert by_type["text"]["text"] == "ok"
        assert by_type["reasoning"]["text"] == "think"


async def test_reasoning_and_tool_updates_fold_into_one_message(tmp_path: Path, fake) -> None:
    command, _log = fake("reasoning")
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        message_id = (await harness.result("prompt", {"session": session["id"], "text": "go"}))[
            "message_id"
        ]
        assert message_id.startswith("msg_")

        events = await harness.wait_type("turn.finished", start=start)
        created = [
            event
            for event in events
            if event["type"] == "message.created"
            and event["data"]["message"]["role"] == "assistant"
        ]
        assert len(created) == 1
        assistant_id = created[0]["data"]["message"]["id"]
        # The suffixed chunk ids are folded onto the bare message id.
        assert assistant_id == "msg_fake_1"

        snap = await harness.result("snapshot", {"session": session["id"]})
        assert [message["role"] for message in snap["messages"]] == ["user", "assistant"]
        assistant = snap["messages"][1]
        assert assistant["id"] == assistant_id
        by_type = {part["type"]: part for part in assistant["parts"]}
        # reasoning + text + tool all hang off the one assistant message
        assert {"reasoning", "text", "tool"} <= set(by_type)
        assert by_type["reasoning"]["text"] == "think"
        assert by_type["text"]["text"] == "ok"

        calls = [event for event in events if event["type"] == "tool.call"]
        assert len(calls) == 1
        assert calls[0]["data"]["message_id"] == "msg_fake_1"
        results = [event for event in events if event["type"] == "tool.result"]
        assert results
        assert results[0]["data"]["message_id"] == "msg_fake_1"


async def test_abort_sends_session_cancel_and_reports_aborted(tmp_path: Path, fake) -> None:
    command, log = fake("cancel")
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "long job"})
        await harness.wait_type("turn.started", start=start)

        result = await harness.result("abort", {"session": session["id"]})
        assert result == {"ok": True, "aborted": True}

        events = await harness.wait_type("turn.finished", start=start)
        finished = events[-1]["data"]
        assert finished["reason"] == "aborted"
        notifications = [row for row in read_log(log) if row.get("kind") == "notification"]
        assert any(row.get("method") == "session/cancel" for row in notifications)


async def test_abort_when_idle_is_a_noop(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        result = await harness.result("abort", {"session": session["id"]})
        assert result == {"ok": True, "aborted": False}


# ---------------------------------------------------------------------------
# Permissions
# ---------------------------------------------------------------------------

PERMISSION_OPTIONS = {
    "allow_once": "allow_once",
    "allow_always": "allow_always",
    "reject_once": "reject_once",
}


async def _ask_permission(harness, session_id: str) -> tuple[str, int]:
    start = len(harness.sent)
    await harness.result("prompt", {"session": session_id, "text": "run ls"})
    events = await harness.wait_type("permission.requested", start=start)
    request = [event for event in events if event["type"] == "permission.requested"][-1]
    return request["data"]["request"]["id"], start


async def test_permission_allow_maps_to_allow_once(tmp_path: Path, fake) -> None:
    command, log = fake("permission")
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        request_id, start = await _ask_permission(harness, session["id"])
        assert request_id.startswith("perm_")

        resolved = await harness.result(
            "permissions.resolve",
            {"request_id": request_id, "decision": "allow", "scope": "once", "by": "web"},
        )
        assert resolved["ok"] is True and resolved["decision"] == "allow"

        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"
        assert any(event["type"] == "permission.resolved" for event in events)

        recorded = [
            row for row in read_log(log) if row.get("kind") == "response" and row.get("id") == 9001
        ]
        assert recorded
        assert recorded[0]["result"]["outcome"] == {
            "outcome": "selected",
            "optionId": PERMISSION_OPTIONS["allow_once"],
        }
        snap = await harness.result("snapshot", {"session": session["id"]})
        assistant = snap["messages"][-1]
        text = "".join(
            part.get("text") or "" for part in assistant["parts"] if part["type"] == "text"
        )
        assert text == "ok"


async def test_permission_deny_maps_to_reject_once(tmp_path: Path, fake) -> None:
    command, log = fake("permission")
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        request_id, start = await _ask_permission(harness, session["id"])
        await harness.result(
            "permissions.resolve", {"request_id": request_id, "decision": "deny", "by": "cli"}
        )
        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"
        recorded = [
            row for row in read_log(log) if row.get("kind") == "response" and row.get("id") == 9001
        ]
        assert recorded[0]["result"]["outcome"]["optionId"] == PERMISSION_OPTIONS["reject_once"]
        snap = await harness.result("snapshot", {"session": session["id"]})
        text = "".join(
            part.get("text") or ""
            for part in snap["messages"][-1]["parts"]
            if part["type"] == "text"
        )
        assert text == "denied"


async def test_permission_timeout_denies_and_cancels(tmp_path: Path, fake) -> None:
    command, log = fake("permission")
    async with running_bridge(tmp_path, command, permission_timeout=0.2) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        _request_id, start = await _ask_permission(harness, session["id"])
        events = await harness.wait_type("turn.finished", start=start, timeout=5.0)
        resolved = [event for event in events if event["type"] == "permission.resolved"]
        assert resolved
        assert resolved[0]["data"]["decision"] == "deny"
        assert resolved[0]["data"]["by"] == "system"
        assert resolved[0]["data"]["reason"] == "timeout"
        recorded = [
            row for row in read_log(log) if row.get("kind") == "response" and row.get("id") == 9001
        ]
        assert recorded[0]["result"] == {"outcome": {"outcome": "cancelled"}}


# ---------------------------------------------------------------------------
# Failure mapping
# ---------------------------------------------------------------------------


async def test_prompt_auth_failure_becomes_an_error_turn(tmp_path: Path, fake) -> None:
    command, _log = fake("fail")
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("turn.finished", start=start)
        errors = [event for event in events if event["type"] == "error"]
        assert errors
        assert errors[0]["data"]["code"] == "acp_error"
        assert "Authentication required" in errors[0]["data"]["message"]
        finished = events[-1]["data"]
        assert finished["reason"] == "error"
        assert "Authentication required" in finished["error"]


async def test_create_failure_maps_to_adapter_failed_with_original_text(
    tmp_path: Path, fake
) -> None:
    command, _log = fake("normal", fail_new=True)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        error = await harness.error("sessions.create", {"cwd": str(tmp_path)})
        assert error["code"] == -32012
        assert error["data"]["code"] == "adapter_failed"
        assert error["data"]["acp_method"] == "session/new"
        assert error["data"]["acp_code"] == -32000
        assert "Authentication required" in error["message"]
