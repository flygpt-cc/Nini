"""T807 — working-state ledger, `note`, and its system-prompt injection.

The ledger is the answer to "the summary ate the exact paths": it is written by
the runtime from tool results (not by the model) and by the `note` tool for
conclusions only, and it is injected *after* the compaction summary under
`## 工作台状态`. These tests pin the storage semantics (append/merge/evict),
the empty-ledger-is-absent rule, the section ordering, the hard character cap,
and a real tool-call turn — not just the pure functions.
"""

from __future__ import annotations

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.permission import DEFAULT_AUTO_ALLOW
from nini_core.store import MemoryStore, SqliteStore
from nini_core.workstate import (
    WORKSTATE_HEADER,
    WORKSTATE_MAX_CHARS,
    WORKSTATE_PREAMBLE,
    add_note,
    empty_workstate,
    normalize_workstate,
    observe_bash,
    observe_change,
    observe_read,
    render_workstate,
    resolve_max_chars,
)

AUTO_ALL = {"read", "write", "edit", "bash", "grep", "glob", "note"}


def ws() -> dict:
    return empty_workstate()


# --------------------------------------------------------------------- ledger
def test_read_same_path_updates_in_place_and_keeps_ops():
    state = ws()
    observe_read(state, path="a.py", at="t1", lines=10, bytes=100, sha256_16="0123456789abcdef")
    observe_read(state, path="a.py", at="t2", lines=12, bytes=120, sha256_16="fedcba9876543210")
    assert len(state["files"]) == 1
    entry = state["files"][0]
    assert entry["at"] == "t2"
    assert entry["lines"] == 12
    assert entry["sha256_16"] == "fedcba9876543210"
    assert entry["ops"] == ["read"]


def test_edit_then_read_share_one_file_entry():
    state = ws()
    observe_change(state, path="a.py", op="edit", at="t1", change="1→2 字符，1 处")
    observe_read(state, path="a.py", at="t2", lines=3, bytes=30, sha256_16="abc")
    assert len(state["files"]) == 1
    assert state["files"][0]["ops"] == ["edit", "read"]


def test_consecutive_identical_bash_merges_hits():
    state = ws()
    observe_bash(state, argv="pytest -q", exit_code=1, at="t1", stderr_head="E   assert 1")
    observe_bash(state, argv="pytest -q", exit_code=1, at="t2", stderr_head="E   assert 1")
    observe_bash(state, argv="pytest -q", exit_code=0, at="t3")
    assert len(state["commands"]) == 2
    assert state["commands"][0]["hits"] == 2
    assert state["commands"][1]["exit_code"] == 0


def test_note_dedupes_and_counts_hits():
    state = ws()
    assert add_note(state, "facts", "auth uses HS256", at="t1") is True
    assert add_note(state, "facts", "auth uses HS256", at="t2") is False
    assert add_note(state, "next", "run the migration", at="t3") is True
    assert state["facts"][0]["hits"] == 2
    assert len(state["facts"]) == 1


def test_note_text_is_capped():
    state = ws()
    add_note(state, "facts", "x" * 900, at="t1")
    assert len(state["facts"][0]["text"]) == 300


def test_facts_storage_cap_keeps_high_hits_and_recent():
    state = ws()
    # A recurring fact (30 hits) at the oldest timestamp.
    for _ in range(30):
        add_note(state, "facts", "hot-fact", at="2026-01-01T00:00:00+00:00")
    for index in range(249):
        at = f"2026-01-02T{index // 60:02d}:{index % 60:02d}:00+00:00"
        add_note(state, "facts", f"fact-{index:03d}", at=at)

    facts = state["facts"]
    texts = [entry["text"] for entry in facts]
    assert len(facts) == 200
    assert "hot-fact" in texts, "highest hits survives even though it is the oldest"
    assert "fact-000" not in texts, "the oldest low-value fact is evicted"
    assert "fact-248" in texts, "the newest fact survives"
    assert texts.index("hot-fact") < texts.index("fact-248"), "render order stays chronological"


def test_next_storage_cap_is_fifty():
    state = ws()
    for index in range(60):
        at = f"2026-01-02T{index // 60:02d}:{index % 60:02d}:00+00:00"
        add_note(state, "next", f"step-{index:03d}", at=at)
    assert len(state["next"]) == 50
    assert state["next"][0]["text"] != "step-000"
    assert state["next"][-1]["text"] == "step-059"


def test_unknown_note_kind_is_rejected():
    with pytest.raises(ValueError):
        add_note(ws(), "process", "nope", at="t1")


def test_empty_ledger_renders_nothing():
    assert render_workstate(None) == ""
    assert render_workstate(empty_workstate()) == ""


def test_render_section_order_is_fixed():
    state = ws()
    add_note(state, "next", "NEXT-STEP", at="t1")
    add_note(state, "facts", "A-FACT", at="t2")
    add_note(state, "dead_ends", "DEAD-END", at="t3")
    observe_read(state, path="files/FILE-PATH.py", at="t4", lines=1, bytes=1)
    observe_bash(state, argv="COMMAND-ARGV", exit_code=0, at="t5")
    text = render_workstate(state)
    positions = [
        text.index(WORKSTATE_HEADER),
        text.index("NEXT-STEP"),
        text.index("A-FACT"),
        text.index("DEAD-END"),
        text.index("FILE-PATH.py"),
        text.index("COMMAND-ARGV"),
    ]
    assert positions == sorted(positions)


def test_notes_carry_stamp_and_preamble_says_newer_user_message_wins():
    """A goal switch leaves the old next-steps in the ledger: each line is
    stamped and the block states the precedence rule explicitly."""
    state = ws()
    add_note(state, "next", "OLD-NEXT", at="2026-01-01T10:00:00.123456")
    add_note(state, "facts", "A-FACT", at="2026-01-01T10:05:00")
    text = render_workstate(state)
    assert WORKSTATE_PREAMBLE in text
    assert "OLD-NEXT（2026-01-01T10:00:00）" in text
    assert "A-FACT（2026-01-01T10:05:00）" in text


def test_eviction_strips_oldest_command_stderr_first():
    state = ws()
    observe_bash(
        state,
        argv="failing-command",
        exit_code=1,
        at="t1",
        stderr_head="E" * 300,
    )
    observe_read(state, path="some/file.py", at="t2", lines=1, bytes=1)
    add_note(state, "facts", "A-FACT", at="t3")
    with_stderr = render_workstate(state, max_chars=10_000)
    limit = len(with_stderr) - 10
    text = render_workstate(state, max_chars=limit)
    assert "failing-command" in text, "the command itself survives; only stderr goes"
    assert "E" * 100 not in text
    assert "A-FACT" in text


def test_facts_and_next_survive_even_when_the_budget_is_tiny():
    state = ws()
    for index in range(10):
        observe_bash(state, argv=f"cmd-{index}", exit_code=1, at="t", stderr_head="E" * 280)
        observe_read(state, path=f"dir/file-{index}.py", at="t", lines=index, bytes=index)
        add_note(state, "dead_ends", f"dead-end-{index}", at="t")
    add_note(state, "facts", "CRITICAL-FACT " + "f" * 250, at="t")
    add_note(state, "next", "CRITICAL-NEXT " + "n" * 250, at="t")
    text = render_workstate(state, max_chars=200)
    assert len(text) <= 200
    assert "CRITICAL-FACT" in text
    assert "CRITICAL-NEXT" in text


@pytest.mark.parametrize(
    "value,expected",
    [
        (None, WORKSTATE_MAX_CHARS),
        ("", WORKSTATE_MAX_CHARS),
        ("0", WORKSTATE_MAX_CHARS),
        ("nope", WORKSTATE_MAX_CHARS),
        ("500", 500),
    ],
)
def test_max_chars_env(value, expected):
    env = {} if value is None else {"NINI_WORKSTATE_MAX_CHARS": value}
    assert resolve_max_chars(env) == expected


def test_normalize_workstate_tolerates_junk():
    state = normalize_workstate({"files": [{"path": "a"}, "junk"], "facts": "nope"})
    assert state["files"] == [{"path": "a"}]
    assert state["facts"] == []


# ------------------------------------------------------------------- storage
@pytest.mark.asyncio
async def test_workstate_survives_reopen(tmp_path):
    path = tmp_path / "nini.db"
    store = SqliteStore(path)
    await store.open()
    state = ws()
    add_note(state, "facts", "persisted", at="t1")
    await store.save_workstate("ses_a", state)
    await store.close()

    reopened = SqliteStore(path)
    await reopened.open()
    try:
        assert await reopened.get_workstate("ses_a") == state
        assert await reopened.get_workstate("ses_missing") is None
    finally:
        await reopened.close()


@pytest.mark.asyncio
async def test_memory_store_roundtrip_and_delete(tmp_path):
    store = MemoryStore()
    await store.open()
    state = ws()
    add_note(state, "facts", "in-memory", at="t1")
    await store.save_workstate("ses_a", state)
    assert await store.get_workstate("ses_a") == state
    await store.delete_session("ses_a")
    assert await store.get_workstate("ses_a") is None


# ------------------------------------------------------------------- runtime
async def make_runtime(tmp_path, provider=None, name="nini.db"):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = SqliteRuntime(
        tmp_path / name,
        workspace=workspace,
        provider=provider or EchoProvider([]),
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    return runtime


async def prompt_and_wait(runtime, session_id, text):
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))


def system_of(call_messages):
    assert call_messages and call_messages[0]["role"] == "system"
    return str(call_messages[0]["content"])


@pytest.mark.asyncio
async def test_tool_calls_are_observed_and_injected_next_step(tmp_path):
    provider = EchoProvider([])
    provider.queue(tool_turn(call("write", {"path": "a.py", "content": "print(1)\n"})))
    provider.queue(tool_turn(call("read", {"path": "a.py"})))
    provider.queue(tool_turn(call("bash", {"command": "definitely-not-a-command"})))
    provider.queue(tool_turn(call("note", {"kind": "facts", "text": "a.py 打印 1"})))
    provider.queue(text_turn("done"))
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("ledger")
    try:
        await prompt_and_wait(runtime, session.id, "build it")

        stored = await runtime.store.get_workstate(session.id)
        files = {entry["path"]: entry for entry in stored["files"]}
        assert files["a.py"]["ops"] == ["write", "read"]
        assert files["a.py"]["sha256_16"]
        assert stored["commands"][-1]["exit_code"] == 127
        assert stored["commands"][-1]["stderr_head"]
        assert stored["facts"][0]["text"] == "a.py 打印 1"

        # The ledger is persisted immediately, so the *next* turn's system
        # prompt carries it (the per-turn snapshot deliberately keeps the
        # current turn's prefix stable).
        provider.queue(text_turn("again"))
        await prompt_and_wait(runtime, session.id, "what did we learn?")
        system = system_of(provider.calls[-1])
        assert WORKSTATE_HEADER in system
        assert "a.py" in system
        assert "a.py 打印 1" in system
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_empty_ledger_is_not_injected(tmp_path):
    provider = EchoProvider([])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("fresh")
    try:
        await prompt_and_wait(runtime, session.id, "hello")
        system = system_of(provider.calls[-1])
        assert WORKSTATE_HEADER not in system
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_ledger_is_reloaded_after_restart(tmp_path):
    provider = EchoProvider([])
    provider.queue(tool_turn(call("note", {"kind": "facts", "text": "RESTART-MARKER"})))
    provider.queue(text_turn("noted"))
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("restart")
    await prompt_and_wait(runtime, session.id, "remember")
    await runtime.stop()

    provider2 = EchoProvider([])
    runtime2 = await make_runtime(tmp_path, provider2, name="nini.db")
    try:
        # Same session id is a client-supplied id; the row (and its ledger) is
        # still there, and a new turn must load it at start.
        await runtime2.prompt(session.id, "continue")
        await wait_until(
            lambda: bool(provider2.calls) and not runtime2.agent.is_running(session.id)
        )
        assert "RESTART-MARKER" in system_of(provider2.calls[-1])
    finally:
        await runtime2.stop()


@pytest.mark.asyncio
async def test_injected_block_respects_the_character_cap(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_WORKSTATE_MAX_CHARS", "260")
    provider = EchoProvider([])
    runtime = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("cap")
    state = ws()
    add_note(state, "facts", "FACT " + "f" * 260, at="t")
    add_note(state, "next", "NEXT " + "n" * 260, at="t")
    for index in range(10):
        observe_read(state, path=f"dir/file-{index}.py", at="t", lines=index, bytes=index)
    await runtime.store.save_workstate(session.id, state)
    try:
        await prompt_and_wait(runtime, session.id, "go")
        system = system_of(provider.calls[-1])
        start = system.index(WORKSTATE_HEADER)
        block = system[start:]
        assert len(block) <= 260
        assert "FACT" in block and "NEXT" in block
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_legacy_session_without_ledger_opens_and_stays_empty(tmp_path):
    path = tmp_path / "nini.db"
    store = SqliteStore(path)
    await store.open()
    await store.insert_session(
        {
            "id": "ses_legacy",
            "title": "old",
            "cwd": str(tmp_path),
            "model": None,
            "status": "idle",
            "created_at": "2026-01-01T00:00:00+00:00",
            "updated_at": "2026-01-01T00:00:00+00:00",
        }
    )
    await store.close()
    assert path.exists()

    provider = EchoProvider([])
    runtime = await make_runtime(tmp_path, provider)
    try:
        await prompt_and_wait(runtime, "ses_legacy", "still here?")
        assert WORKSTATE_HEADER not in system_of(provider.calls[-1])
    finally:
        await runtime.stop()


def test_note_is_auto_allowed():
    assert "note" in DEFAULT_AUTO_ALLOW


@pytest.mark.asyncio
async def test_cancel_at_the_persist_point_still_writes_the_ledger(tmp_path):
    """T808 closes the T807 gap: the save is an independent, shielded task.

    A turn cancelled *while* ``store.save_workstate`` is blocked must still
    persist the observation — the tool already had its effect, so the ledger
    and reality must not disagree.
    """
    import asyncio

    provider = EchoProvider([])
    provider.queue(tool_turn(call("read", {"path": "a.py"}, id="call_read")))
    provider.queue(text_turn("done"))
    runtime = await make_runtime(tmp_path, provider)
    (runtime.workspace / "a.py").write_text("print(1)\n")
    session = await runtime.create_session("cancel-save")

    started = asyncio.Event()
    release = asyncio.Event()
    original = runtime.store.save_workstate
    blocked = {"first": True}

    async def blocking_save(session_id, state):
        if blocked["first"]:
            blocked["first"] = False
            started.set()
            await release.wait()
        await original(session_id, state)

    runtime.store.save_workstate = blocking_save  # type: ignore[method-assign]
    try:
        await runtime.prompt(session.id, "read a.py")
        await asyncio.wait_for(started.wait(), timeout=5.0)
        # Cancel the turn exactly while the shielded ledger save is in flight.
        abort_task = asyncio.create_task(runtime.agent.abort(session.id, wait=True))
        await asyncio.sleep(0.02)  # let the cancellation reach the save point
        release.set()
        await asyncio.wait_for(abort_task, timeout=5.0)
        assert blocked["first"] is False

        stored = await runtime.store.get_workstate(session.id)
        assert stored, "the observation must be persisted after the turn was cancelled"
        assert any(entry.get("path") == "a.py" for entry in stored["files"])
    finally:
        release.set()
        await runtime.stop()
