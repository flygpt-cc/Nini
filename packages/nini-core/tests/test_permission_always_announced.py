"""A resolved approval is announced exactly once — waiter or not (T927).

``RuntimeBase.resolve_permission`` used to write the row and then only *wake* the
in-process waiter; the ``permission.resolved`` event was the waiter's job. That
works while the waiter is parked in the same process, and fails silently for
every other case: an approval left over from a previous daemon, a decision made
from another process / another client of the ledger — the row goes ``resolved``
and **no event is ever published**. Nothing repaired it either (the permission
table had no startup sweep until T928, and there is no ``GET /api/permissions``
to poll), so the silence was permanent: a reconnecting client kept showing a
dialog that could no longer be answered, and a transcript replay could not tell
what the model was allowed to do.

The ownership rule is now the one the two sweeps already followed: **whoever's
conditional write closes the row announces it, and nobody else.** So the count is
one in both worlds below, the event says what the row says, and the woken tool is
never sequenced ahead of the approval that let it run.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn

pytestmark = pytest.mark.asyncio


def _pending_row(request_id: str, session: str, *, tool: str = "bash") -> dict[str, Any]:
    """A row shaped like the one a killed daemon leaves behind (no waiter)."""
    return {
        "id": request_id,
        "session": session,
        "message_id": "msg_1",
        "tool": tool,
        "title": f"{tool}: ls",
        "payload": {"cmd": "ls"},
        "status": "pending",
        "created_at": "2026-12-13T00:00:00+00:00",
        "expires_at": "2026-12-13T00:02:00+00:00",
    }


async def _resolved(runtime: SqliteRuntime, request_id: str | None = None) -> list[dict[str, Any]]:
    return [
        event_data(item)
        for item in await runtime.replay(0)
        if event_type(item) == "permission.resolved"
        and (request_id is None or event_data(item).get("request_id") == request_id)
    ]


async def test_a_resolution_with_a_live_waiter_is_announced_exactly_once(tmp_path):
    """The waiter wakes; the **route** announces, because the route wrote the row.

    Also pins the order the transcript needs: the approval is sequenced before
    anything the woken tool publishes, so a replay never shows work that was
    already allowed before the approval that allowed it.
    """
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("perm-waiter")

        async def tool_call() -> Any:
            outcome = await runtime.permissions.request(
                session=session.id, tool="bash", title="bash: ls", author={"kind": "host"}
            )
            # What the tool loop does the instant the approval returns.
            await runtime.bus.publish("tool.started", session.id, {"marker": 1})
            return outcome

        waiter = asyncio.create_task(tool_call())
        await wait_until(lambda: runtime.permissions.pending_count == 1)
        request_id = runtime.permissions.pending_ids[0]

        row = await runtime.resolve_permission(request_id, "allow", by="web", scope="session")
        outcome = await asyncio.wait_for(waiter, timeout=5)

        assert row["status"] == "resolved"
        # T966: with a live waiter the session scope is really stored.
        assert runtime.permissions.match_scope(session.id, "bash") == "session"
        assert (row["decision"], row["by"]) == ("allow", "web")
        # The waiter is told what the row says, and keeps the grant it was given.
        assert outcome.allowed is True
        assert (outcome.decision, outcome.by, outcome.scope) == ("allow", "web", "session")

        resolved = await _resolved(runtime, request_id)
        assert len(resolved) == 1, f"{len(resolved)} permission.resolved events for one request"
        event = resolved[0]
        assert (event["decision"], event["by"]) == ("allow", "web")
        # §23 echo: the stored scope + the request's own tool, not `once`.
        assert (event["scope"], event["tool"]) == ("session", "bash")
        assert "reason" not in event

        kinds = [event_type(item) for item in await runtime.replay(0)]
        assert kinds.index("permission.resolved") < kinds.index("tool.started"), (
            "the woken tool published before the approval that allowed it"
        )
    finally:
        await runtime.stop()


async def test_a_resolution_without_a_live_waiter_is_also_announced_exactly_once(tmp_path):
    """The T927 hole: a row with nobody parked on it used to close in silence.

    No waiter exists (restart leftover / another process), so there is no grant
    table entry to echo: the event carries the row's decision + by and no
    ``scope`` — absent means ``once`` on the wire, which is exactly what was
    stored. What it may not do is say nothing.
    """
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("perm-orphan")
        await runtime.store.insert_permission(_pending_row("perm_orphan", session.id))
        # The row really is pending (and nobody is parked on it) before the resolve.
        assert [item["id"] for item in await runtime.pending_permissions()] == ["perm_orphan"]
        assert runtime.permissions.pending_ids == []

        row = await runtime.resolve_permission("perm_orphan", "allow", by="web")
        assert (row["status"], row["decision"], row["by"]) == ("resolved", "allow", "web")
        # A plain `once` approval has nothing to downgrade.
        assert "downgraded_from" not in row

        resolved = await _resolved(runtime, "perm_orphan")
        assert len(resolved) == 1, "a row closed with no waiter was announced by nobody"
        assert resolved[0] == {"request_id": "perm_orphan", "decision": "allow", "by": "web"}

        # A retry is a no-op on the row, so it must not announce again.
        again = await runtime.resolve_permission("perm_orphan", "deny", by="cli")
        assert (again["decision"], again["by"]) == ("allow", "web")
        assert len(await _resolved(runtime, "perm_orphan")) == 1
        assert await runtime.pending_permissions() == []
    finally:
        await runtime.stop()


async def test_a_denial_without_a_live_waiter_says_deny_not_allow(tmp_path):
    """The event follows the write, in the direction that fails closed."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("perm-orphan-deny")
        await runtime.store.insert_permission(_pending_row("perm_deny", session.id, tool="write"))
        await runtime.resolve_permission("perm_deny", "deny", by="cli", scope="session")

        resolved = await _resolved(runtime, "perm_deny")
        assert len(resolved) == 1
        # A refusal never carries a scope, even when the client sent one (§23).
        assert resolved[0] == {"request_id": "perm_deny", "decision": "deny", "by": "cli"}
    finally:
        await runtime.stop()


@pytest.mark.parametrize("scope", ["session", "turn"])
async def test_a_scope_without_a_live_waiter_is_explicitly_downgraded(tmp_path, scope):
    """T966: no waiter can hold a standing grant — say so, do not drop it silently.

    There is no pending entry to hang ``turn``/``session`` on, so the approval
    can only apply once. The event keeps the §21 shape (absent scope = once),
    and the returned row names the downgrade so REST/UI can tell the user
    "this one was only once" instead of pretending the standing rule exists.
    """
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")])
    )
    await runtime.start()
    try:
        session = await runtime.create_session(f"perm-downgrade-{scope}")
        await runtime.store.insert_permission(_pending_row("perm_scope", session.id))
        assert runtime.permissions.pending_ids == []

        row = await runtime.resolve_permission("perm_scope", "allow", by="web", scope=scope)

        assert row["status"] == "resolved"
        assert (row["decision"], row["by"]) == ("allow", "web")
        assert row["scope"] == "once"
        assert row["downgraded_from"] == scope
        assert row["downgrade_reason"] == "no_live_waiter"
        assert "once" in row["downgrade_message"]
        assert runtime.permissions.session_scopes(session.id) == set()
        assert runtime.permissions.turn_scopes(session.id, "turn") == set()

        resolved = await _resolved(runtime, "perm_scope")
        assert resolved == [{"request_id": "perm_scope", "decision": "allow", "by": "web"}]
    finally:
        await runtime.stop()
