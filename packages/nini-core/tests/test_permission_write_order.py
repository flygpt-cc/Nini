"""A decision is announced only after the store holds it (T920).

``PermissionManager.request`` published ``permission.resolved`` *before* its
``persist_resolved`` write. When that write failed the bus already carried an
``allow`` while the row stayed ``pending``; the next sweep then closed the same
row as ``deny`` and announced a second, *opposite* event. A client that follows
the first event runs an operation the ledger says was refused — the mirror image
of T914 (which only duplicated one decision).

The invariant these tests pin: **the number of ``permission.resolved`` events a
client can act on is decided by the row, not by the caller's optimism.**

* write raises, row still ``pending`` → no resolution event, and the caller is
  never handed an ``allow`` it could execute;
* write loses the race (``rowcount == 0``), row says ``deny`` → the stored
  decision wins, no ``allow`` reaches the bus;
* write loses the race, row agrees → exactly one event (the REST resolve path:
  the route writes the row, the waiter announces it — silence here would leave
  every dialog open forever).
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.permission import PermissionManager, PermissionOutcome

pytestmark = pytest.mark.asyncio


class _Busy(Exception):
    """What a locked / full SQLite raises instead of ``rowcount == 0``."""


def _manager(*, persist, row):
    """Manager wired to a broken-but-inspectable store (``row`` is read back)."""

    published: list[tuple[str, dict]] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    async def get_permission(permission_id):
        return None if row is None else dict({"id": permission_id}, **row)

    manager = PermissionManager(
        publish=publish,
        persist_resolved=persist,
        get_permission=get_permission,
        timeout=5.0,
    )
    return manager, published


async def _ask_and_answer(manager, decision: str = "allow", by: str = "cli") -> asyncio.Task:
    task = asyncio.create_task(manager.request(session="ses_t920", tool="bash", title="bash: ls"))
    await wait_until(lambda: manager.pending_count == 1)
    assert manager.resolve(manager.pending_ids[0], decision, by=by) is True
    return task


async def test_a_failed_decision_write_announces_no_resolution_at_all():
    """The write dies: the bus must not carry an ``allow`` the row never held."""
    stored: list[tuple[str, str, str]] = []

    async def persist(request_id, decision, by):
        stored.append((request_id, decision, by))
        raise _Busy("database is locked")

    manager, published = _manager(persist=persist, row={"status": "pending"})
    task = await _ask_and_answer(manager)

    with pytest.raises(_Busy):
        await asyncio.wait_for(task, timeout=5)

    assert stored, "the failing write was never attempted"
    # The red half of T920: before the fix this list ended with an allow.
    assert [kind for kind, _ in published] == ["permission.requested"]
    assert manager.pending_count == 0


async def test_a_lost_write_never_turns_a_stored_deny_into_an_allow_event():
    """``rowcount == 0`` and the row says deny: the row owns the answer."""
    stored: list[tuple[str, str, str]] = []

    async def persist(request_id, decision, by):
        stored.append((request_id, decision, by))
        return False

    manager, published = _manager(
        persist=persist, row={"status": "resolved", "decision": "deny", "by": "system"}
    )
    task = await _ask_and_answer(manager, "allow")
    outcome = await asyncio.wait_for(task, timeout=5)

    assert stored, "the losing write was never attempted"
    decisions = [data["decision"] for kind, data in published if kind == "permission.resolved"]
    # The red half of T920: before the fix this list said ``["allow"]``.
    assert decisions == ["deny"]
    # Fail closed: the ledger's deny is the answer the model gets, not the click.
    assert outcome.allowed is False
    assert (outcome.decision, outcome.by) == ("deny", "system")


async def test_a_lost_write_that_agrees_with_the_row_is_announced_once():
    """The REST path: the route writes the row, the waiter announces it (1 event).

    ``runtime.resolve_permission`` writes the row *first* and only then wakes the
    waiter, so the waiter's own conditional write legitimately reports
    ``rowcount == 0``. Reading that as "someone else owns the event" would drop
    every resolution made through the HTTP API — the dialog would never close.
    """
    stored: list[tuple[str, str, str]] = []

    async def persist(request_id, decision, by):
        stored.append((request_id, decision, by))
        return False

    manager, published = _manager(
        persist=persist, row={"status": "resolved", "decision": "allow", "by": "web"}
    )
    task = await _ask_and_answer(manager, "allow", by="web")
    outcome = await asyncio.wait_for(task, timeout=5)

    assert stored
    assert [kind for kind, _ in published] == ["permission.requested", "permission.resolved"]
    assert published[1][1] == {
        "request_id": outcome.request_id,
        "decision": "allow",
        "by": "web",
        "scope": "once",
        "tool": "bash",
    }
    assert isinstance(outcome, PermissionOutcome)
    assert outcome.allowed is True


async def test_a_failed_write_then_the_abort_sweep_never_inverts_the_decision(tmp_path):
    """The exact sequence T914 reported, end to end on a real store (T920).

    A client says ``allow``; the decision write dies; the row stays ``pending``;
    the turn's abort sweep then closes that row as ``deny``. The ledger must
    carry **one** event and it must be the deny — before the fix it carried the
    ``allow`` first, i.e. the very operation the ledger now calls refused.
    """
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("hi")]),
    )
    await runtime.start()
    try:
        session = await runtime.create_session()
        permissions = runtime.agent.permissions

        async def busy(*_args, **_kwargs):
            raise _Busy("database is locked")

        permissions.persist_resolved = busy
        task = asyncio.create_task(
            permissions.request(session=session.id, tool="bash", title="bash: ls")
        )
        await wait_until(lambda: permissions.pending_count == 1)
        request_id = permissions.pending_ids[0]
        permissions.resolve(request_id, "allow", by="cli")

        with pytest.raises(_Busy):
            await asyncio.wait_for(task, timeout=5)

        await runtime.agent._settle_pending_permissions(session.id, reason="aborted")

        events = [
            (event["data"]["decision"], event["data"]["by"])
            for event in await runtime.replay(0)
            if event["type"] == "permission.resolved"
        ]
        assert events == [("deny", "system")]
        row = await runtime.store.get_permission(request_id)
        assert (row["status"], row["decision"], row["by"]) == ("resolved", "deny", "system")
    finally:
        await runtime.stop()
