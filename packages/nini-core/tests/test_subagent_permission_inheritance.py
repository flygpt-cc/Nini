"""A delegated child inherits the parent's session-scoped grant end to end.

``test_permission.py`` pins the manager rule and ``test_loop.py`` pins the
``/loop`` bypass. These two go through a real runtime: the parent's ``task``
spawns a child session, the child runs a ``bash`` tool call, and the only thing
that can let it through is the parent's standing ``session`` grant.

Without inheritance the second test is what every delegated write/edit/bash
looked like: denied with ``no_approval_channel`` because a headless child has
nobody to answer a dialog.

Both tests pin the PermissionManager inheritance gate itself, so they run with
``NINI_PROJECT_WRITES=ask``: that closes the trusted-root auto-approval (data
home / registered project roots, where a child's default-cwd ``bash`` is
otherwise allowed without asking) and leaves ``bash`` gated only by the parent's
standing session grant.
"""

from __future__ import annotations

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.permission import UNATTENDED_REASON

pytestmark = pytest.mark.asyncio

# Every tool a delegation needs *except* bash: bash stays behind the permission
# manager, so the child's call exercises the real gate, not an auto-allow.
AUTO_ALL_BUT_BASH = {"read", "grep", "glob", "write", "edit", "task"}


async def make_runtime(tmp_path, monkeypatch, script):
    # Trusted-root auto-approval (2026-12-31) would let a child's `bash` in the
    # workspace pass before the permission manager; `ask` turns it off so these
    # tests keep measuring session-grant inheritance only.
    monkeypatch.setenv("NINI_PROJECT_WRITES", "ask")
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        auto_allow=AUTO_ALL_BUT_BASH,
        permission_timeout=0.05,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=15.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def script_for_child_bash():
    return [
        # 1) parent delegates
        tool_turn(call("task", {"prompt": "run the command", "label": "runner"})),
        # 2) the child's own turn: bash goes through the permission manager
        tool_turn(call("bash", {"command": "echo hi-from-child"})),
        # 3) child summarises, parent wraps up
        text_turn("child finished"),
        text_turn("parent finished"),
    ]


async def only_child(runtime, parent_id):
    rows, _ = await runtime.store.list_sessions_page(include_all=True, parent_id=parent_id)
    assert len(rows) == 1
    return rows[0]


async def bash_part(runtime, session_id):
    parts = await runtime.store.list_parts_for_session(session_id)
    return next(p for p in parts if p["type"] == "tool" and p["tool"]["name"] == "bash")


async def test_child_bash_is_allowed_by_the_parents_session_grant(tmp_path, monkeypatch):
    runtime = await make_runtime(tmp_path, monkeypatch, script_for_child_bash())
    try:
        parent = await runtime.create_session("root")
        assert runtime.permissions.grant(session=parent.id, tool="bash", scope="session")
        await runtime.prompt(parent.id, "delegate a bash run")
        await wait_idle(runtime, parent.id)

        child = await only_child(runtime, parent.id)
        assert child["kind"] == "subagent"
        part = await bash_part(runtime, child["id"])
        assert part["state"]["status"] == "completed", part["state"]
        assert "hi-from-child" in (part["state"].get("output") or "")
        # The grant was served without a dialog, attributed to policy.
        assert runtime.permissions.pending_count == 0
    finally:
        await runtime.stop()


async def test_child_bash_without_a_grant_is_still_denied_as_unattended(tmp_path, monkeypatch):
    runtime = await make_runtime(tmp_path, monkeypatch, script_for_child_bash())
    try:
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "delegate a bash run")
        await wait_idle(runtime, parent.id)

        child = await only_child(runtime, parent.id)
        part = await bash_part(runtime, child["id"])
        assert part["state"]["status"] == "denied", part["state"]
        assert part["state"]["reason"] == UNATTENDED_REASON
        # The refusal is immediate: no dialog, no 120s wait, no human.
        assert part["state"]["by"] == "system"
        assert runtime.permissions.pending_count == 0
    finally:
        await runtime.stop()
