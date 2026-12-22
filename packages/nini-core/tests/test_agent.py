"""Agent turns against a real (sqlite) runtime: tools, permissions, abort, snapshot."""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import (
    event_data,
    event_seq,
    event_type,
    seqs,
    types,
    wait_for_event,
    wait_until,
)
from nini_core import (
    EchoProvider,
    MemoryRuntime,
    SqliteRuntime,
    call,
    reasoning_turn,
    text_turn,
    tool_turn,
)
from nini_core.api import Runtime
from nini_core.errors import NiniError, SessionBusy, SessionNotFound
from nini_core.permission import UNATTENDED_REASON

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


async def make_runtime(tmp_path, script, **kwargs):
    workspace = tmp_path / "ws"
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=EchoProvider(script),
        **kwargs,
    )
    await runtime.start()
    return runtime, workspace


async def wait_idle(runtime, session_id, timeout=10.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def test_full_turn_with_tool_call(tmp_path):
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "hello.txt", "content": "hi"}), text="working"),
            text_turn("done"),
        ],
        auto_allow=AUTO_ALL,
    )
    assert isinstance(runtime, Runtime)
    session = await runtime.create_session("demo")
    message_id = await runtime.prompt(session.id, "write a file")
    assert message_id.startswith("msg_")

    await wait_idle(runtime, session.id)
    assert (workspace / "hello.txt").read_text() == "hi"

    events = await runtime.replay(0)
    kinds = types(events)
    assert "tool.call" in kinds
    assert "tool.result" in kinds
    assert "file.changed" in kinds
    results = [event_data(item) for item in events if event_type(item) == "tool.result"]
    assert results[-1]["status"] == "completed"
    assert results[-1]["duration_ms"] >= 0
    changes = [event_data(item) for item in events if event_type(item) == "file.changed"]
    assert changes[-1] == {"path": "hello.txt", "kind": "created"}

    messages = await runtime.list_messages(session.id)
    assert [m.role for m in messages] == ["user", "assistant", "assistant"]
    assert str((await runtime.get_session(session.id)).status) == "idle"
    await runtime.stop()


async def test_tool_call_event_carries_call_id_that_matches_the_snapshot_part(tmp_path):
    """T1293: live `tool.call` and the snapshot tool part name the same call id.

    The part id (`part_*`) and model call id (`call_*`) are separate namespaces;
    clients link a decision card (`question.requested.tool_call_id`) to its tool
    part through the call id on both paths.
    """
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(
                call("write", {"path": "hello.txt", "content": "hi"}, id="call_web_single"),
                text="working",
            ),
            text_turn("done"),
        ],
        auto_allow=AUTO_ALL,
    )
    session = await runtime.create_session("call-id")
    await runtime.prompt(session.id, "write a file")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    call_events = [event_data(item) for item in events if event_type(item) == "tool.call"]
    assert call_events, "the turn called a tool"
    payload = call_events[-1]
    assert payload["call_id"] == "call_web_single"
    part_id = payload["part_id"]
    assert part_id.startswith("part_")
    assert part_id != payload["call_id"]

    parts = await runtime.store.list_parts_for_session(session.id)
    tool_parts = [part for part in parts if part.get("type") == "tool"]
    assert len(tool_parts) == 1
    part = tool_parts[0]
    assert part["id"] == part_id
    assert (part.get("tool") or {}).get("call_id") == "call_web_single"
    await runtime.stop()


async def test_reasoning_part_is_streamed_and_persisted(tmp_path):
    runtime, workspace = await make_runtime(
        tmp_path,
        [reasoning_turn("thinking...", answer="done", chunk_size=4)],
        auto_allow=AUTO_ALL,
    )
    session = await runtime.create_session("demo")
    await runtime.prompt(session.id, "think about it")

    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    deltas = [event_data(item) for item in events if event_type(item) == "part.delta"]
    # The reasoning delta stream reaches clients before the final text turn.
    assert [item["delta"] for item in deltas][:3] == ["thin", "king", "..."]

    messages = await runtime.list_messages(session.id)
    assistant = messages[1]
    assert assistant.parts is not None
    assert [part.type for part in assistant.parts] == ["reasoning", "text"]
    assert assistant.parts[0].text == "thinking..."
    assert assistant.parts[1].text == "done"

    completed = [item for item in events if event_type(item) == "message.completed"]
    assert event_data(completed[-1])["usage"]["reasoning_tokens"] == 2
    await runtime.stop()


async def test_t1370_new_parts_announce_type_before_first_delta(tmp_path):
    """T1370: reasoning + text in one turn must not let a client guess a part type.

    A ``part.delta`` for an unknown id used to be the first frame the client saw,
    so the web store opened every new part as ``text`` and guessed by identity;
    the trailing ``part.updated(reasoning)`` then overwrote the row and lost the
    answer until a reload. Every new part now publishes ``part.updated`` (with
    the right type) before its first ``part.delta``.
    """
    runtime, _ = await make_runtime(
        tmp_path,
        [reasoning_turn("thinking...", answer="done", chunk_size=4)],
        auto_allow=AUTO_ALL,
    )
    try:
        session = await runtime.create_session("demo")
        await runtime.prompt(session.id, "think about it")
        await wait_idle(runtime, session.id)

        events = await runtime.replay(0)
        messages = await runtime.list_messages(session.id)
        assistant_message = messages[1]
        parts = assistant_message.parts or []
        assert [(part.type, part.text) for part in parts] == [
            ("reasoning", "thinking..."),
            ("text", "done"),
        ]

        for part in parts:
            first_delta = next(
                (
                    index
                    for index, item in enumerate(events)
                    if event_type(item) == "part.delta"
                    and event_data(item).get("part_id") == part.id
                ),
                None,
            )
            assert first_delta is not None, f"{part.type} part has a delta"
            first_updated = next(
                (
                    index
                    for index, item in enumerate(events)
                    if event_type(item) == "part.updated"
                    and (event_data(item).get("part") or {}).get("id") == part.id
                ),
                None,
            )
            assert first_updated is not None, f"{part.type} part announces itself via part.updated"
            assert first_updated < first_delta, (
                f"part.updated must precede the first part.delta for {part.type} ({part.id})"
            )
            announced = event_data(events[first_updated])["part"]
            assert announced["type"] == part.type
    finally:
        await runtime.stop()


async def test_event_sequence_continues_after_runtime_restart(tmp_path):
    db_path = tmp_path / "restart.db"
    workspace = tmp_path / "ws"

    first = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("one")]),
        auto_allow=AUTO_ALL,
    )
    await first.start()
    session = await first.create_session("persist")
    await first.prompt(session.id, "a")
    await wait_idle(first, session.id)
    before = await first.replay(0)
    last = before[-1].seq
    assert seqs(before) == list(range(1, last + 1))
    await first.stop()

    second = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("two")]),
        auto_allow=AUTO_ALL,
    )
    await second.start()
    assert second.latest_seq == last  # resumes from sqlite, not from 0
    assert seqs(await second.replay(0)) == list(range(1, last + 1))
    await second.prompt(session.id, "b")
    await wait_idle(second, session.id)
    after = await second.replay(0)
    assert seqs(after) == list(range(1, after[-1].seq + 1))  # no gap, no duplicate
    assert after[-1].seq > last
    await second.stop()


async def test_snapshot_contains_session_messages_parts_and_last_seq(tmp_path):
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "a.txt", "content": "x"}), text="working"),
            text_turn("done"),
        ],
        auto_allow=AUTO_ALL,
    )
    session = await runtime.create_session("snap")
    await runtime.prompt(session.id, "go")
    await wait_idle(runtime, session.id)

    snapshot = await runtime.snapshot(session.id)
    assert set(snapshot) == {"session", "messages", "last_seq"}
    assert snapshot["session"].id == session.id

    messages = snapshot["messages"]
    assert [m.role for m in messages] == ["user", "assistant", "assistant"]

    # user message: the prompt text is a text part
    assert [part.type for part in messages[0].parts] == ["text"]
    assert messages[0].parts[0].text == "go"

    # assistant turn with a tool call: text part first, tool part second
    assert [str(part.type) for part in messages[1].parts] == ["text", "tool"]
    assert messages[1].parts[0].text == "working"
    assert messages[1].parts[1].tool["name"] == "write"
    assert messages[1].parts[1].state["status"] == "completed"

    # final assistant message: text only
    assert [part.type for part in messages[2].parts] == ["text"]
    assert messages[2].parts[0].text == "done"

    events = await runtime.replay(0)
    assert snapshot["last_seq"] == runtime.latest_seq
    assert snapshot["last_seq"] == seqs(events)[-1]

    # contract v1.1 §11.1: REST messages carry parts, WS messages never do
    assert all(message.parts for message in messages)
    created = [
        event_data(item)["message"] for item in events if event_type(item) == "message.created"
    ]
    assert created and all("parts" not in message for message in created)
    await runtime.stop()


async def test_list_messages_carries_parts_in_order(tmp_path):
    runtime, _ = await make_runtime(
        tmp_path,
        [tool_turn(call("write", {"path": "b.txt", "content": "y"}), text="hey"), text_turn("ok")],
        auto_allow=AUTO_ALL,
    )
    session = await runtime.create_session()
    await runtime.prompt(session.id, "hello")
    await wait_idle(runtime, session.id)

    messages = await runtime.list_messages(session.id)
    assert messages[0].parts and messages[0].parts[0].text == "hello"
    assert [str(p.type) for p in messages[1].parts] == ["text", "tool"]
    assert messages[1].parts[1].state["status"] == "completed"
    await runtime.stop()


async def test_permission_denied_tool_is_not_executed(tmp_path):
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "../secret.txt", "content": "nope"})),
            text_turn("stopped"),
        ],
    )  # write requires approval by default
    try:
        session = await runtime.create_session()
        await runtime.prompt(session.id, "write it")
        runtime.agent.PATH_WRITERS = frozenset()  # pin the dialog path

        await wait_for_event(runtime, "permission.requested")
        pending = await runtime.pending_permissions(session.id)
        assert len(pending) == 1
        assert pending[0]["tool"] == "write"

        await runtime.resolve_permission(pending[0]["id"], "deny")
        await wait_idle(runtime, session.id)

        assert not (workspace / "secret.txt").exists()
        events = await runtime.replay(0)
        results = [event_data(item) for item in events if event_type(item) == "tool.result"]
        assert results[-1]["status"] == "denied"
        resolved = [
            event_data(item) for item in events if event_type(item) == "permission.resolved"
        ]
        assert resolved[-1]["decision"] == "deny"
        # idempotent second resolution must not break anything
        await runtime.resolve_permission(pending[0]["id"], "allow")
    finally:
        await runtime.stop()


async def test_abort_stops_streaming_turn(tmp_path):
    """Abort is a state transition, never a race against the wall clock.

    The old version asserted ``abort()`` returned in < 5s. That is a latency
    budget, not a behaviour: on a loaded / swapping CI runner the scheduler can
    stall the process past 5s while the engine is perfectly correct. This version
    asserts the observable contract instead:

    * the assistant turn is terminated with ``message.completed{aborted: true}``;
    * no ``part.delta`` is published *after* that terminal event (streaming stopped);
    * the abort really cut the 400-chunk stream short (semantic, not timing);
    * the session broadcasts and reports ``idle`` again.

    ``asyncio.wait_for`` is only a deadlock backstop; it is not a performance bar.
    """
    runtime, _ = await make_runtime(
        tmp_path, [text_turn("y" * 400, chunk_size=1)], auto_allow=AUTO_ALL
    )
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session()
    await runtime.prompt(session.id, "talk")

    # Wait until the provider is genuinely streaming, so abort hits a live turn
    # (this removes the "abort before the first delta" race from the test).
    await wait_for_event(runtime, "part.delta")

    # Backstop only: a hung turn fails here, a slow-but-correct turn does not.
    await asyncio.wait_for(runtime.abort(session.id), timeout=10)

    # abort(wait=True) returns only after the turn task finished.
    assert runtime.agent.is_running(session.id) is False
    assert str((await runtime.get_session(session.id)).status) == "idle"

    events = await runtime.replay(0)

    # Exactly one terminal event for the assistant message, flagged aborted.
    completed = [
        (event_seq(item), event_data(item))
        for item in events
        if event_type(item) == "message.completed"
    ]
    assert completed, "an aborted turn must still complete its assistant message"
    assert len(completed) == 1
    completed_seq, completed_data = completed[0]
    assert completed_data.get("aborted") is True

    # Streaming must stop at or before the terminal event: seq is monotonic, so
    # any later part.delta means the stream outlived the abort.
    late_deltas = [
        event_seq(item)
        for item in events
        if event_type(item) == "part.delta" and event_seq(item) > completed_seq
    ]
    assert late_deltas == []

    # The abort cut the stream short: emitting all 400 chunks is impossible
    # without letting the whole (4s) stream finish.
    deltas = [item for item in events if event_type(item) == "part.delta"]
    assert 0 < len(deltas) < 400

    # The observable "back to idle" transition, not just the stored row.
    statuses = [
        event_data(item)["session"]["status"]
        for item in events
        if event_type(item) == "session.updated"
        and event_data(item).get("session", {}).get("id") == session.id
    ]
    assert statuses and statuses[-1] == "idle"
    await runtime.stop()


async def test_abort_immediately_after_prompt(tmp_path):
    runtime, _ = await make_runtime(
        tmp_path, [text_turn("q" * 200, chunk_size=1)], auto_allow=AUTO_ALL
    )
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session()
    await runtime.prompt(session.id, "go")
    # no sleep on purpose: the turn may not have registered its cancel scope yet
    await runtime.abort(session.id)
    assert runtime.agent.is_running(session.id) is False
    assert str((await runtime.get_session(session.id)).status) in {"idle", "error"}
    await runtime.stop()


async def test_abort_while_waiting_for_permission(tmp_path):
    runtime, workspace = await make_runtime(
        tmp_path, [tool_turn(call("write", {"path": "late.txt", "content": "x"}))]
    )
    runtime.agent.PATH_WRITERS = frozenset()  # pin the dialog path
    try:
        session = await runtime.create_session()
        await runtime.prompt(session.id, "write")
        await wait_for_event(runtime, "permission.requested")
        await runtime.abort(session.id)
        assert runtime.agent.is_running(session.id) is False
        assert not (workspace / "late.txt").exists()
        assert runtime.permissions.pending_count == 0
    finally:
        await runtime.stop()


async def test_memory_runtime_roundtrip_without_sqlite(tmp_path):
    runtime = MemoryRuntime(workspace=tmp_path / "ws")
    await runtime.start()
    assert runtime.db_path is None
    session = await runtime.create_session("mem")
    message_id = await runtime.prompt(session.id, "hello memory")
    assert message_id.startswith("msg_")
    await wait_idle(runtime, session.id)

    messages = await runtime.list_messages(session.id)
    assert any(
        "hello memory" in (message.parts[0].text or "")
        for message in messages
        if message.role == "assistant" and message.parts
    )
    snapshot = await runtime.snapshot(session.id)
    assert snapshot["last_seq"] > 0
    assert snapshot["messages"]
    await runtime.stop()


async def test_sessions_are_isolated(tmp_path):
    runtime = MemoryRuntime(workspace=tmp_path / "ws")
    await runtime.start()
    first = await runtime.create_session("one")
    second = await runtime.create_session("two")
    await runtime.prompt(first.id, "alpha")
    await runtime.prompt(second.id, "beta")
    await wait_idle(runtime, first.id)
    await wait_idle(runtime, second.id)

    first_messages = await runtime.list_messages(first.id)
    second_messages = await runtime.list_messages(second.id)
    assert first_messages[0].parts[0].text == "alpha"
    assert second_messages[0].parts[0].text == "beta"
    assert len(await runtime.list_sessions()) == 2
    await runtime.stop()


async def test_session_cwd_must_be_a_registered_root_but_tools_stay_confined(tmp_path):
    """R1: the session cwd may be outside the workspace *if* it is registered.

    Before R1 the cwd was unchecked metadata ("anything goes"); the daemon now
    owns workspace ∪ projects.path, so an unregistered directory is refused and
    a registered one is accepted — while tools remain confined to the workspace.
    """
    runtime = MemoryRuntime(workspace=tmp_path / "ws")
    await runtime.start()

    with pytest.raises(NiniError) as denied:
        await runtime.create_session("outside cwd", cwd=str(tmp_path))
    assert getattr(denied.value, "code", None) == "root_not_allowed"

    await runtime.register_workspace(tmp_path)
    session = await runtime.create_session("outside cwd", cwd=str(tmp_path))
    assert session.cwd == str(tmp_path.resolve())

    with pytest.raises(NiniError):
        await runtime.create_session("bad cwd", cwd=str(tmp_path / "does-not-exist"))

    # even with an outside cwd the tools refuse to leave the workspace root
    result = await runtime.tools.execute(
        "write",
        {"path": "../escape.txt", "content": "x"},
        __import__("nini_core.tools", fromlist=["ToolContext"]).ToolContext(
            workspace=runtime.workspace
        ),
    )
    assert result.ok is False and result.code == "path_escape"
    await runtime.stop()


async def test_prompt_rejects_empty_and_busy(tmp_path):
    runtime, _ = await make_runtime(
        tmp_path, [text_turn("z" * 200, chunk_size=1)], auto_allow=AUTO_ALL
    )
    runtime.provider.delay = 0.01  # type: ignore[attr-defined]
    session = await runtime.create_session()

    with pytest.raises(NiniError):
        await runtime.prompt(session.id, "   ")
    with pytest.raises(SessionNotFound):
        await runtime.prompt("ses_missing", "hi")

    await runtime.prompt(session.id, "first")
    with pytest.raises(SessionBusy):
        await runtime.prompt(session.id, "second")
    await runtime.abort(session.id)
    await runtime.stop()


async def test_delete_session_removes_data_and_publishes_event(tmp_path):
    runtime = MemoryRuntime(workspace=tmp_path / "ws")
    await runtime.start()
    session = await runtime.create_session("gone")
    await runtime.prompt(session.id, "bye")
    await wait_idle(runtime, session.id)

    await runtime.delete_session(session.id)
    with pytest.raises(SessionNotFound):
        await runtime.get_session(session.id)
    with pytest.raises(SessionNotFound):
        await runtime.list_messages(session.id)
    events = await runtime.replay(0)
    assert event_type(events[-1]) == "session.deleted"
    assert event_data(events[-1])["session_id"] == session.id
    with pytest.raises(SessionNotFound):
        await runtime.snapshot(session.id)
    await runtime.stop()


async def test_turn_scope_stops_repeat_approvals_within_one_turn(tmp_path):
    """Contract §23: one `turn` answer must not be asked again in the same turn."""
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "a.txt", "content": "1"})),
            tool_turn(call("write", {"path": "b.txt", "content": "2"})),
            tool_turn(call("write", {"path": "c.txt", "content": "3"})),
            text_turn("done"),
        ],
    )  # write requires approval by default
    runtime.agent.PATH_WRITERS = frozenset()  # pin the dialog path
    session = await runtime.create_session()
    await runtime.prompt(session.id, "write three files")

    await wait_for_event(runtime, "permission.requested")
    pending = await runtime.pending_permissions(session.id)
    assert len(pending) == 1
    await runtime.resolve_permission(pending[0]["id"], "allow", scope="turn")
    await wait_idle(runtime, session.id)

    for name, content in (("a.txt", "1"), ("b.txt", "2"), ("c.txt", "3")):
        assert (workspace / name).read_text() == content
    events = await runtime.replay(0)
    requested = [event_data(item) for item in events if event_type(item) == "permission.requested"]
    resolved = [event_data(item) for item in events if event_type(item) == "permission.resolved"]
    assert len(requested) == 1, "the turn scope must absorb the 2nd and 3rd write"
    policy = [item for item in resolved if item.get("by") == "policy"]
    assert len(policy) == 2
    assert all(item["scope"] == "turn" and item["tool"] == "write" for item in policy)

    # The grant died with the turn: the next prompt asks again.
    runtime.provider.queue(tool_turn(call("write", {"path": "d.txt", "content": "4"})))
    await runtime.prompt(session.id, "and one more")
    await wait_for_event(runtime, "permission.requested", since=runtime.latest_seq)
    second = await runtime.pending_permissions(session.id)
    assert len(second) == 1
    await runtime.resolve_permission(second[0]["id"], "deny")
    await wait_idle(runtime, session.id)
    assert not (workspace / "d.txt").exists()
    await runtime.stop()


# -- a refusal must say who refused -----------------------------------------
# "system + timeout" and "cli + no" both end as `denied`, but only the second is
# a human decision. Replaying both as "denied by the user" makes the model
# report a refusal nobody made — the exact trap a headless child falls into.


async def test_timeout_denial_records_system_and_reason(tmp_path):
    runtime, _ = await make_runtime(
        tmp_path,
        [tool_turn(call("write", {"path": "a.txt", "content": "x"})), text_turn("ok")],
    )
    runtime.agent.PATH_WRITERS = frozenset()  # pin the dialog path
    try:
        # Shrink the window so the test does not wait the 120s default.
        runtime.permissions.timeout = 0.05
        session = await runtime.create_session()
        await runtime.prompt(session.id, "write it")
        await wait_idle(runtime, session.id)

        messages = await runtime.list_messages(session.id)
        part = [p for m in messages for p in (m.parts or []) if str(p.type) == "tool"][-1]
        assert part.state["status"] == "denied"
        # The part must carry enough to tell this apart from a user saying no.
        assert part.state["by"] == "system"
        assert part.state["reason"] == "timeout"
    finally:
        await runtime.stop()


async def test_unattended_permission_is_denied_without_waiting(tmp_path):
    """A headless child has nobody to answer, so it must not burn the timeout."""
    runtime, _ = await make_runtime(tmp_path, [text_turn("ok")])
    try:
        runtime.permissions.mark_unattended("ses_child")
        loop = asyncio.get_running_loop()
        started = loop.time()
        outcome = await runtime.permissions.request(
            session="ses_child", tool="write", title="write: a.txt", author={"kind": "host"}
        )
        elapsed = loop.time() - started

        assert outcome.allowed is False
        assert outcome.by == "system"
        assert outcome.reason == UNATTENDED_REASON
        assert outcome.reason != "timeout"
        # The whole point of the fast path: no human, no 120s stall.
        assert elapsed < 1.0
        assert runtime.permissions.pending_count == 0
    finally:
        await runtime.stop()


async def test_a_client_prompt_makes_a_child_session_attended(tmp_path):
    """A user who prompts a child session directly is now watching it.

    This is the reachable trigger: an unattended child denies dialogs *without*
    leaving a pending row, so the take-over has to happen when a client engages
    the session, not when it resolves a permission.
    """
    runtime, _ = await make_runtime(tmp_path, [text_turn("ok")])
    try:
        session = await runtime.create_session()
        runtime.permissions.mark_unattended(session.id)

        await runtime.prompt(session.id, "take over", internal=False)

        assert runtime.permissions.is_unattended(session.id) is False
    finally:
        await runtime.stop()


async def test_the_internal_child_kickoff_keeps_the_child_unattended(tmp_path):
    """The spawn path must not accidentally re-attend the child it just marked."""
    runtime, _ = await make_runtime(tmp_path, [text_turn("ok")])
    try:
        parent = await runtime.create_session()
        child_id = await runtime._spawn_child(parent.id, "scout")
        await runtime.prompt(child_id, "go", internal=True)
        assert runtime.permissions.is_unattended(child_id) is True
    finally:
        await runtime.stop()


async def test_subagent_session_is_marked_unattended(tmp_path):
    """The marker is applied where the child is created, not by the caller."""
    runtime, _ = await make_runtime(tmp_path, [text_turn("ok")])
    try:
        parent = await runtime.create_session()
        child_id = await runtime._spawn_child(parent.id, "scout")
        assert runtime.permissions.is_unattended(child_id) is True
        # The parent keeps its own dialogs: it is the session a user watches.
        assert runtime.permissions.is_unattended(parent.id) is False
    finally:
        await runtime.stop()


# -- the workspace is a declaration, not a cage ------------------------------
# Outside paths ask first. The two things that go wrong here are silent: the
# dialog appears once per file (bulk work becomes unusable) or the refusal is
# recorded indistinguishably from a workspace escape (the model cannot tell the
# user "you said no" from "the sandbox stopped me").


async def test_session_scope_covers_every_external_path_in_the_session(tmp_path):
    outside = tmp_path / "shared"
    outside.mkdir()
    (outside / "a.txt").write_text("A\n")
    (outside / "b.txt").write_text("B\n")
    runtime, _ = await make_runtime(
        tmp_path,
        [
            tool_turn(call("read", {"path": str(outside / "a.txt")})),
            tool_turn(call("read", {"path": str(outside / "b.txt")})),
            text_turn("done"),
        ],
    )
    try:
        session = await runtime.create_session()
        asked: list[str] = []

        async def answer() -> None:
            while True:
                await asyncio.sleep(0.01)
                for rid in list(runtime.permissions.pending_ids):
                    asked.append(rid)
                    await runtime.resolve_permission(
                        rid, "allow", by="web", scope="session", tool="external_path"
                    )

        watcher = asyncio.create_task(answer())
        await runtime.prompt(session.id, "read both")
        await wait_idle(runtime, session.id)
        watcher.cancel()

        messages = await runtime.list_messages(session.id)
        outputs = [
            p.state.get("output")
            for m in messages
            for p in (m.parts or [])
            if str(p.type) == "tool"
        ]
        # One dialog, two reads: that is the whole point of the session scope.
        assert len(asked) == 1
        assert outputs == ["A\n", "B\n"]
    finally:
        await runtime.stop()


async def test_refused_external_path_is_recorded_as_denied(tmp_path):
    runtime, workspace = await make_runtime(
        tmp_path,
        [tool_turn(call("read", {"path": str(tmp_path / "outside.txt")})), text_turn("ok")],
    )
    try:
        (tmp_path / "outside.txt").write_text("secret\n")
        session = await runtime.create_session()

        async def refuse() -> None:
            while True:
                await asyncio.sleep(0.01)
                for rid in list(runtime.permissions.pending_ids):
                    await runtime.resolve_permission(rid, "deny", by="web")

        watcher = asyncio.create_task(refuse())
        await runtime.prompt(session.id, "read it")
        await wait_idle(runtime, session.id)
        watcher.cancel()

        messages = await runtime.list_messages(session.id)
        part = [p for m in messages for p in (m.parts or []) if str(p.type) == "tool"][-1]
        assert part.state["status"] == "denied"
        # A human answered, so it is attributed to them — not to the sandbox.
        assert part.state["by"] == "web"
        # Nothing may have been written despite the outside path being readable.
        assert not (workspace / "outside.txt").exists()
    finally:
        await runtime.stop()


async def test_an_unattended_external_path_names_the_real_reason(tmp_path):
    """A headless child must not be told its refusal was a timeout.

    The path is outside the workspace, so it goes through the permission
    manager; nobody is attached to an unattended session, so the manager denies
    it immediately with ``no_approval_channel``. The tool part has to carry that
    reason — reporting "timeout" would invent 120s of waiting that never
    happened, and "the user said no" would invent a user.
    """
    runtime, _ = await make_runtime(
        tmp_path,
        [tool_turn(call("read", {"path": str(tmp_path / "outside.txt")})), text_turn("ok")],
    )
    try:
        (tmp_path / "outside.txt").write_text("secret\n")
        session = await runtime.create_session()
        runtime.permissions.mark_unattended(session.id)

        loop = asyncio.get_running_loop()
        started = loop.time()
        # `internal=True` is the subagent kickoff: it does *not* re-mark the
        # session attended, which is exactly the headless case under test.
        await runtime.prompt(session.id, "read it", internal=True)
        await wait_idle(runtime, session.id)
        elapsed = loop.time() - started

        messages = await runtime.list_messages(session.id)
        part = [p for m in messages for p in (m.parts or []) if str(p.type) == "tool"][-1]
        assert part.state["status"] == "denied"
        assert part.state["reason"] == UNATTENDED_REASON
        assert part.state["reason"] != "timeout"
        assert part.state["by"] == "system"
        assert "output" not in part.state or not part.state["output"]
        # The fast path still applies end to end: no dialog, no 120s stall.
        assert elapsed < 5.0
        assert runtime.permissions.pending_count == 0
    finally:
        await runtime.stop()


async def test_a_session_runs_its_tools_in_its_own_cwd(tmp_path):
    """Picking another project must move the tools, not just the chip.

    用户反馈（2026-12-09）：「项目选择了新的目录，但是会话还是停留在旧的目录上」。
    `sessions.cwd` used to be pure metadata: tools always ran in the daemon
    workspace, so `pwd` answered the old directory after a project switch.
    """
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "here.txt", "content": "hi"})),
            tool_turn(call("bash", {"command": "pwd"})),
            text_turn("done"),
        ],
        auto_allow=AUTO_ALL,
    )
    project = tmp_path / "project"
    project.mkdir()
    await runtime.register_workspace(project)

    session = await runtime.create_session("moved", cwd=str(project))
    await runtime.prompt(session.id, "write a file here")
    await wait_idle(runtime, session.id)

    assert (project / "here.txt").read_text() == "hi"
    assert not (workspace / "here.txt").exists()

    events = await runtime.replay(0)
    outputs = [
        str(event_data(event).get("output"))
        for event in events
        if event_type(event) == "tool.result"
    ]
    assert any(str(project.resolve()) in output for output in outputs)
    await runtime.stop()


async def test_file_writes_inside_the_project_do_not_ask(tmp_path):
    """用户要求：绑定项目路径下的文件操作直接放行，不问。

    `write`/`edit` inside the session's own cwd (the project it is bound to) are
    routine; outside the project and every `bash` still ask.
    """
    runtime, workspace = await make_runtime(
        tmp_path,
        [
            tool_turn(call("write", {"path": "inside.txt", "content": "x"})),
            tool_turn(call("write", {"path": "../outside.txt", "content": "x"})),
            text_turn("done"),
        ],
        auto_allow={"read", "grep", "glob", "task", "bash"},
        # The outside write must not wait 120 s for a dialog nobody answers.
        permission_timeout=0.2,
    )
    session = await runtime.create_session("project")
    await runtime.prompt(session.id, "write two files")
    await wait_idle(runtime, session.id)

    # The in-project write ran without a dialog; the outside one asked and, with
    # nobody to answer (0.2 s), was denied — so it never reached the disk.
    assert (workspace / "inside.txt").read_text() == "x"
    assert not (tmp_path / "outside.txt").exists()
    events = await runtime.replay(0)
    asked = [
        event_data(event)["request"]
        for event in events
        if event_type(event) == "permission.requested"
    ]
    assert [item.get("tool") for item in asked] == ["write"], "only the outside write asks"
    assert "outside.txt" in str(asked[0])
    resolved = [event_data(event) for event in events if event_type(event) == "permission.resolved"]
    assert any(item.get("scope") == "workspace" for item in resolved)
    await runtime.stop()
