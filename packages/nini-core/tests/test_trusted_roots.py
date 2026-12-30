"""Trusted-root auto-approval policy + scratch dir (2026-12-31 user decision).

Covers the acceptance matrix:

1. host turns inside NINI_HOME / registered projects / newly registered
   projects: write, edit, bash cwd, external read and local `ask` skills run
   without `permission.requested`;
2. guest turns inside a trusted root still go through approval (timeout deny);
3. subagents inside a trusted root are auto-approved, outside they still get
   `no_approval_channel`;
4. `NINI_PROJECT_WRITES=ask` closes every auto-approval;
5. `permission: deny` skills stay denied; skill real-dir trust is turn-scoped
   (the latter lives in test_skill_system.py);
6. scratch dir appears in the Environment prompt and bash points
   TMPDIR/TMP/TEMP at `<NINI_HOME>/tmp` (created 0700);
7. a guest-driven turn cannot launder its trust through `task` subagents.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.tools import BashTool, ToolContext

pytestmark = pytest.mark.asyncio


def write_skill(root: Path, name: str, *, permission: str = "ask", body: str = "SKILL-BODY"):
    directory = root / "skills" / name
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "SKILL.md").write_text(
        "---\n"
        f"name: {name}\n"
        "description: trusted root demo\n"
        "triggers: [demo]\n"
        f"permission: {permission}\n"
        "---\n"
        f"{body}\n",
        encoding="utf-8",
    )
    return directory / "SKILL.md"


async def wait_idle(runtime, session_id, timeout=15.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def tool_parts(parts):
    return [part for part in parts if part.get("type") == "tool"]


def requested_tools(events):
    return [
        event_data(item)["request"]["tool"]
        for item in events
        if event_type(item) == "permission.requested"
    ]


def resolved_policy(events):
    return [
        event_data(item)
        for item in events
        if event_type(item) == "permission.resolved" and event_data(item).get("by") == "policy"
    ]


class RoutingProvider(EchoProvider):
    """Route turns by parent vs subagent system prompt (deterministic script)."""

    def __init__(self, parent_turns, child_turns):
        super().__init__()
        self._parent_turns = list(parent_turns)
        self._child_turns = list(child_turns)

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append(list(messages))
        system = str(messages[0].get("content")) if messages else ""
        is_child = "You are a subagent" in system
        queue = self._child_turns if is_child else self._parent_turns
        turn = queue.pop(0) if queue else text_turn("out of script")
        for event in turn:
            yield event


# ------------------------------------------------------------------ 1) host
async def test_host_turn_inside_trusted_roots_never_asks(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    ws = tmp_path / "ws"
    project_a = tmp_path / "proj-a"
    project_b = tmp_path / "proj-b"
    for path in (project_a, project_b):
        path.mkdir()
    write_skill(data, "demo", permission="ask", body="SKILL-BODY")
    (data / "existing.txt").write_text("old", encoding="utf-8")
    (data / "existing.txt").write_text("old", encoding="utf-8")

    provider = EchoProvider(
        [
            tool_turn(call("write", {"path": str(data / "note.txt"), "content": "hi"})),
            tool_turn(
                call(
                    "edit",
                    {
                        "path": str(data / "existing.txt"),
                        "old_string": "old",
                        "new_string": "new",
                    },
                )
            ),
            tool_turn(call("write", {"path": str(project_b / "cross.txt"), "content": "cross"})),
            tool_turn(call("bash", {"command": "pwd", "cwd": str(project_b)})),
            tool_turn(call("bash", {"command": "pwd", "cwd": str(data)})),
            tool_turn(call("read", {"path": str(data / "existing.txt")})),
            tool_turn(call("skill", {"name": "demo"})),
            text_turn("done"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=ws,
        provider=provider,
        nini_home=data,
        skills_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        await runtime.register_workspace(project_a)
        await runtime.register_workspace(project_b)
        session = await runtime.create_session("host", cwd=str(project_a))
        await runtime.prompt(session.id, "do trusted work")
        await wait_idle(runtime, session.id)

        events = await runtime.replay(0)
        assert requested_tools(events) == [], "trusted-root host calls must not open a dialog"
        parts = tool_parts(await runtime.store.list_parts_for_session(session.id))
        assert [part["state"]["status"] for part in parts] == ["completed"] * 7
        assert (data / "note.txt").read_text(encoding="utf-8") == "hi"
        assert (data / "existing.txt").read_text(encoding="utf-8") == "new"
        assert (project_b / "cross.txt").read_text(encoding="utf-8") == "cross"
        assert "SKILL-BODY" in str(parts[6]["state"]["output"])
        outputs = [str(part["state"].get("output") or "") for part in parts]
        assert str(project_b.resolve()) in outputs[3]
        assert str(data.resolve()) in outputs[4]
        assert "new" in outputs[5]
        policy = resolved_policy(events)
        tools = {item.get("tool") for item in policy}
        assert {"write", "edit", "bash", "skill"} <= tools
        assert all(
            item.get("scope") == "workspace" and item.get("decision") == "allow"
            for item in policy
        )

        # Dynamic project: a row registered after the first turn takes effect on
        # the very next turn without a restart.
        project_new = tmp_path / "proj-new"
        project_new.mkdir()
        await runtime.register_workspace(project_new)
        assert project_new.resolve() in tuple(Path(p) for p in runtime.trusted_roots())
        provider.queue(
            tool_turn(call("write", {"path": str(project_new / "later.txt"), "content": "late"})),
            tool_turn(call("bash", {"command": "pwd", "cwd": str(project_new)})),
            text_turn("done"),
        )
        await runtime.prompt(session.id, "new project")
        await wait_idle(runtime, session.id)
        events = await runtime.replay(0)
        assert requested_tools(events) == [], "a newly registered project row must be trusted"
        fresh = tool_parts(await runtime.store.list_parts_for_session(session.id))[-2:]
        assert [part["state"]["status"] for part in fresh] == ["completed", "completed"]
        assert (project_new / "later.txt").read_text(encoding="utf-8") == "late"
    finally:
        await runtime.stop()


async def test_trusted_roots_cover_data_homes_projects_and_nini_ancestor(tmp_path, monkeypatch):
    fake_home = tmp_path / "fake-home"
    monkeypatch.setenv("HOME", str(fake_home))
    global_nini = (fake_home / ".nini").resolve()

    # Deployment shape: NINI_HOME lives under ~/.nini/workspaces/... -> the
    # whole ~/.nini tree is trusted.
    rt = SqliteRuntime(
        tmp_path / "db1.sqlite",
        workspace=tmp_path / "ws1",
        provider=EchoProvider(),
        nini_home=fake_home / ".nini" / "workspaces" / "default",
    )
    await rt.start()
    try:
        roots = set(rt.trusted_roots())
        assert global_nini in roots
        assert (fake_home / ".nini" / "workspaces" / "default").resolve() in roots
    finally:
        await rt.stop()

    # Redirected data home (tests): skills_home / identity_home are trusted,
    # but the host's real ~/.nini ancestor is NOT dragged in.
    data = tmp_path / "data"
    skills_home = tmp_path / "skills-home"
    identity_home = tmp_path / "identity-home"
    rt2 = SqliteRuntime(
        tmp_path / "db2.sqlite",
        workspace=tmp_path / "ws2",
        provider=EchoProvider(),
        nini_home=data,
        skills_home=skills_home,
        identity_home=identity_home,
    )
    await rt2.start()
    try:
        roots2 = set(rt2.trusted_roots())
        assert global_nini not in roots2
        assert {
            data.resolve(),
            skills_home.resolve(),
            identity_home.resolve(),
            (tmp_path / "ws2").resolve(),
        } <= roots2
    finally:
        await rt2.stop()


# ----------------------------------------------------------------- 2) guest
async def test_guest_turn_inside_trusted_roots_still_asks(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    (data / "existing.txt").write_text("secret", encoding="utf-8")
    provider = EchoProvider(
        [
            tool_turn(call("write", {"path": str(data / "guest.txt"), "content": "x"})),
            tool_turn(call("bash", {"command": "pwd", "cwd": str(data)})),
            tool_turn(call("read", {"path": str(data / "existing.txt")})),
            text_turn("done"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        nini_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        session = await runtime.create_session("guest")
        await runtime.prompt(
            session.id,
            "try trusted things",
            author={"kind": "guest", "id": "pair-1", "label": "访客"},
        )
        await wait_idle(runtime, session.id)

        events = await runtime.replay(0)
        asked = requested_tools(events)
        assert asked == ["write", "bash", "external_path"], asked
        parts = tool_parts(await runtime.store.list_parts_for_session(session.id))
        assert [part["state"]["status"] for part in parts] == ["denied", "denied", "denied"]
        assert not (data / "guest.txt").exists()
        assert parts[2]["state"].get("code") == "external_path_denied"
    finally:
        await runtime.stop()


# -------------------------------------------------------------- 3) subagent
async def test_subagent_inside_trusted_root_is_auto_approved(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    target = data / "child-wrote.txt"
    provider = RoutingProvider(
        parent_turns=[
            tool_turn(call("task", {"prompt": "write it", "label": "writer"})),
            text_turn("done"),
        ],
        child_turns=[
            tool_turn(call("write", {"path": str(target), "content": "child"})),
            text_turn("child done"),
        ],
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        nini_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "delegate", author={"kind": "host"})
        await wait_idle(runtime, parent.id)
        children = await runtime.store.list_sessions_page(include_all=True, parent_id=parent.id)
        child_rows = children[0]
        assert len(child_rows) == 1
        child_id = child_rows[0]["id"]
        assert target.read_text(encoding="utf-8") == "child"
        child_parts = tool_parts(await runtime.store.list_parts_for_session(child_id))
        assert child_parts and child_parts[0]["state"]["status"] == "completed"
        events = await runtime.replay(0)
        assert [item for item in events if event_type(item) == "permission.requested"] == []
    finally:
        await runtime.stop()


async def test_subagent_outside_trusted_root_gets_no_approval_channel(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    outside = tmp_path / "outside.txt"
    provider = RoutingProvider(
        parent_turns=[
            tool_turn(call("task", {"prompt": "write outside", "label": "writer"})),
            text_turn("done"),
        ],
        child_turns=[
            tool_turn(call("write", {"path": str(outside), "content": "nope"})),
            text_turn("blocked"),
        ],
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        nini_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "delegate", author={"kind": "host"})
        await wait_idle(runtime, parent.id)
        pages = await runtime.store.list_sessions_page(include_all=True, parent_id=parent.id)
        child_id = pages[0][0]["id"]
        assert not outside.exists()
        child_parts = tool_parts(await runtime.store.list_parts_for_session(child_id))
        state = child_parts[0]["state"]
        assert state["status"] == "denied"
        assert state.get("reason") == "no_approval_channel"
    finally:
        await runtime.stop()


# --------------------------------------------- 4) NINI_PROJECT_WRITES=ask
async def test_project_writes_ask_closes_every_trusted_root_auto_approval(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_PROJECT_WRITES", "ask")
    data = tmp_path / "data"
    data.mkdir()
    write_skill(data, "demo", permission="ask", body="SKILL-BODY")
    (data / "existing.txt").write_text("secret", encoding="utf-8")
    ws = tmp_path / "ws"
    project = tmp_path / "proj"
    project.mkdir()
    provider = EchoProvider(
        [
            tool_turn(call("write", {"path": str(data / "blocked.txt"), "content": "x"})),
            tool_turn(call("bash", {"command": "pwd", "cwd": str(project)})),
            tool_turn(call("read", {"path": str(data / "existing.txt")})),
            tool_turn(call("skill", {"name": "demo"})),
            text_turn("done"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=ws,
        provider=provider,
        nini_home=data,
        skills_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        assert runtime.agent.project_writes_auto is False
        await runtime.register_workspace(project)
        session = await runtime.create_session("ask-mode", cwd=str(project))
        await runtime.prompt(session.id, "everything should ask")
        await wait_idle(runtime, session.id)

        events = await runtime.replay(0)
        asked = requested_tools(events)
        assert "write" in asked and "bash" in asked and "skill" in asked
        assert "external_path" in asked, "read outside the workspace must ask too"
        parts = tool_parts(await runtime.store.list_parts_for_session(session.id))
        assert [part["state"]["status"] for part in parts] == ["denied"] * 4
        assert not (data / "blocked.txt").exists()
        assert resolved_policy(events) == []
    finally:
        await runtime.stop()


# ------------------------------------------------- 5) skill deny is unchanged
async def test_deny_skill_stays_denied_inside_trusted_root(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    write_skill(data, "locked", permission="deny", body="LOCKED-BODY")
    provider = EchoProvider(
        [tool_turn(call("skill", {"name": "locked"})), text_turn("done")]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        nini_home=data,
        skills_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        session = await runtime.create_session("deny")
        await runtime.prompt(session.id, "load locked")
        await wait_idle(runtime, session.id)
        parts = tool_parts(await runtime.store.list_parts_for_session(session.id))
        assert parts[0]["state"]["status"] == "denied"
        assert parts[0]["state"].get("code") == "skill_denied"
        events = await runtime.replay(0)
        assert requested_tools(events) == []
        assert "LOCKED-BODY" not in str(provider.calls)
    finally:
        await runtime.stop()


# --------------------------------------------------------- 6) scratch dir
async def test_scratch_dir_in_prompt_and_bash_tmpdir(tmp_path, monkeypatch):
    data = tmp_path / "data"
    monkeypatch.setenv("TMPDIR", str(tmp_path / "inherited-tmp"))
    provider = EchoProvider(
        [
            tool_turn(
                call(
                    "bash",
                    {
                        "command": 'printf "%s|%s|%s\\n" "$TMPDIR" "$TMP" "$TEMP"; '
                        'printf hi > "$TMPDIR/from-bash.txt"'
                    },
                )
            ),
            text_turn("done"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        nini_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        scratch = data / "tmp"
        assert not scratch.exists()
        session = await runtime.create_session("scratch")
        await runtime.prompt(session.id, "where is tmp")
        await wait_idle(runtime, session.id)

        system = str(provider.calls[0][0]["content"])
        assert "- tmp/scratch dir:" in system
        assert str(scratch.resolve()) in system
        parts = tool_parts(await runtime.store.list_parts_for_session(session.id))
        output = str(parts[0]["state"]["output"])
        lines = output.strip().splitlines()
        assert lines == [f"{scratch.resolve()}|{scratch.resolve()}|{scratch.resolve()}"]
        assert scratch.is_dir()
        assert stat.S_IMODE(os.stat(scratch).st_mode) == 0o700
        assert (scratch / "from-bash.txt").read_text(encoding="utf-8") == "hi"
        events = await runtime.replay(0)
        assert requested_tools(events) == []
    finally:
        await runtime.stop()


async def test_bash_respects_explicit_ctx_env_tmpdir(tmp_path):
    workspace = tmp_path / "ws"
    workspace.mkdir()
    scratch = tmp_path / "scratch"
    custom = tmp_path / "custom-tmp"
    custom.mkdir()
    ctx = ToolContext(
        workspace=workspace,
        scratch_dir=scratch,
        env={"TMPDIR": str(custom)},
    )
    result = await BashTool().run({"command": 'printf "%s" "$TMPDIR"'}, ctx)
    assert result.ok, result.error
    assert result.output == str(custom)
    assert scratch.is_dir()
    assert stat.S_IMODE(os.stat(scratch).st_mode) == 0o700


# ------------------------------------------- 7) guest cannot spawn trust
async def test_guest_spawned_subagent_does_not_inherit_trusted_root(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    target = data / "guest-child.txt"
    provider = RoutingProvider(
        parent_turns=[
            tool_turn(call("task", {"prompt": "write it", "label": "writer"})),
            text_turn("done"),
        ],
        child_turns=[
            tool_turn(call("write", {"path": str(target), "content": "x"})),
            text_turn("blocked"),
        ],
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        nini_home=data,
        permission_timeout=0.05,
    )
    await runtime.start()
    try:
        parent = await runtime.create_session("guest-root")
        await runtime.prompt(
            parent.id,
            "delegate",
            author={"kind": "guest", "id": "pair-1", "label": "访客"},
        )
        await wait_idle(runtime, parent.id)
        pages = await runtime.store.list_sessions_page(include_all=True, parent_id=parent.id)
        child_rows = pages[0]
        assert len(child_rows) == 1
        child_id = child_rows[0]["id"]
        assert not target.exists(), "guest-spawned child must not get trusted-root auto-approval"
        child_parts = tool_parts(await runtime.store.list_parts_for_session(child_id))
        state = child_parts[0]["state"]
        assert state["status"] == "denied"
        assert state.get("reason") == "no_approval_channel"
    finally:
        await runtime.stop()
