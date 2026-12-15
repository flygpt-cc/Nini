"""A decision is announced only after the store holds it — and by its writer (T920, T927).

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
  decision is what the caller is told, and the waiter adds no event of its own;
* write loses the race, row agrees → still no event from the waiter — but the
  caller is handed the stored decision.

T927 changed *who* announces on the last two. Until then this module assumed the
REST route stayed silent and the loser announced on its behalf; that assumption
is exactly the hole T927 closed (a row closed with no live waiter was announced
by nobody). The rule is now uniform: **whoever's conditional write lands
publishes, and only they do** — so a loser stays silent in every case, and the
end-to-end "one row, one event" proof lives in
``test_permission_same_tick.py`` (both race winners) and
``test_permission_always_announced.py`` (waiter present / absent).
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.errors import ResolveWithoutWrite
from nini_core.permission import PermissionManager, PermissionOutcome

pytestmark = pytest.mark.asyncio

AUTHOR = {"kind": "host"}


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
    task = asyncio.create_task(
        manager.request(session="ses_t920", tool="bash", title="bash: ls", author=AUTHOR)
    )
    await wait_until(lambda: manager.pending_count == 1)
    assert await manager.resolve(manager.pending_ids[0], decision, by=by) is not None
    return task


async def test_a_failed_decision_write_announces_no_resolution_at_all():
    """The write dies: the bus must not carry an ``allow`` the row never held."""
    stored: list[tuple[str, str, str]] = []

    async def persist(request_id, decision, by):
        stored.append((request_id, decision, by))
        raise _Busy("database is locked")

    manager, published = _manager(persist=persist, row={"status": "pending"})
    # T923: resolve() now refuses an unwritten row, so drive the waiter's own
    # timeout path (the production way a failed decision write leaves the row
    # pending and raises to the caller).
    manager.timeout = 0.05
    task = asyncio.create_task(
        manager.request(session="ses_t920", tool="bash", title="bash: ls", author=AUTHOR)
    )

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
    # The red half of T920: before the fix this list said ``["allow"]``. Since
    # T927 it is empty: the writer that closed the row announced it, and a second
    # event from the loser would be the very duplicate the row exists to prevent.
    assert decisions == []
    # Fail closed: the ledger's deny is the answer the model gets, not the click.
    assert outcome.allowed is False
    assert (outcome.decision, outcome.by) == ("deny", "system")


async def test_a_lost_write_that_agrees_with_the_row_is_not_announced_again():
    """The REST path: the route writes the row **and announces it** (T927).

    ``runtime.resolve_permission`` writes the row *first* and only then wakes the
    waiter, so the waiter's own conditional write legitimately reports
    ``rowcount == 0``. Until T927 this test pinned the waiter as the announcer
    ("someone else owns the event" would drop every HTTP resolution) — a
    workaround that silently cost the event whenever no waiter existed at all.
    The route is the announcer now, so the waiter must add nothing: one row, one
    event, waiter or not.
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
    assert [kind for kind, _ in published] == ["permission.requested"]
    assert isinstance(outcome, PermissionOutcome)
    assert outcome.allowed is True
    # The caller is still handed the row's decision, not its own intent.
    assert (outcome.decision, outcome.by) == ("allow", "web")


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
        permissions.timeout = 0.05
        task = asyncio.create_task(
            permissions.request(session=session.id, tool="bash", title="bash: ls", author=AUTHOR)
        )
        await wait_until(lambda: permissions.pending_count == 1)
        request_id = permissions.pending_ids[0]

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


async def test_a_lost_same_direction_deny_adds_no_second_event():
    """T924: LOST no longer re-publishes the row's decision.

    A timeout fires at the same tick as the abort sweep; both close the row as
    ``deny/system``. The sweep's conditional write won (and announced it), so the
    waiter's own write loses with a row that *agrees* with what it wanted to say.
    Re-publishing the stored decision here would be a same-direction duplicate —
    the waiter must stay silent (T927's "whoever writes announces" rule).
    """
    published: list[tuple[str, dict]] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    async def persist(request_id, decision, by):
        return False

    async def get_permission(permission_id):
        return {"id": permission_id, "status": "resolved", "decision": "deny", "by": "system"}

    manager = PermissionManager(
        publish=publish,
        persist_resolved=persist,
        get_permission=get_permission,
        timeout=0.05,
    )
    outcome = await asyncio.wait_for(
        manager.request(session="ses_t924", tool="bash", title="bash: ls", author=AUTHOR),
        timeout=5,
    )
    assert [kind for kind, _ in published] == ["permission.requested"]
    assert (outcome.decision, outcome.by) == ("deny", "system")


async def test_resolve_before_the_row_is_closed_raises_a_named_error():
    """T923: the manager rejects a caller that skips the conditional write.

    The ledger still says ``pending``, so waking the waiter would let a tool run
    on an approval no row records. The guard reads the row back and raises
    :class:`ResolveWithoutWrite` instead of silently resolving (and the waiter
    stays parked, no resolution event is published).
    """
    published: list[tuple[str, dict]] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    async def get_permission(permission_id):
        return {"id": permission_id, "status": "pending"}

    manager = PermissionManager(publish=publish, get_permission=get_permission, timeout=5.0)
    task = asyncio.create_task(
        manager.request(session="ses_t923", tool="bash", title="bash: ls", author=AUTHOR)
    )
    await wait_until(lambda: manager.pending_count == 1)
    with pytest.raises(ResolveWithoutWrite):
        await manager.resolve(manager.pending_ids[0], "allow", by="web")
    assert [kind for kind, _ in published] == ["permission.requested"]
    assert manager.pending_count == 1
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
