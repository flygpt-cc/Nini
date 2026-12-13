"""An approval cannot outlive the daemon that was showing it (T928).

A decision card and a permission row are the same promise to the user: a dialog
is on screen and answering it changes what the model may do. Contract §40.5
settles the card case — ``RuntimeBase.start()`` expires every leftover card with
``reason="restart"`` and announces it, so a reconnecting client clears the
dialog instead of keeping one nobody can answer. The approval side had **no**
symmetric sweep: ``Agent._settle_pending_permissions`` only fires per session
when a turn ends abnormally (abort / failure / forced idle), so a row written by
a process that was killed stayed ``pending`` forever — no event (T927's
``resolve_permission`` used to stay silent without a live waiter) and no sweep.

What these tests pin, in the same two places T925's audit pointed at (§3.2):

* a row left ``pending`` by the previous process is closed ``deny`` / ``by=system``
  and announced **once** with ``reason="restart"`` — the row is the ledger, the
  event is how the clients hear about it (§21);
* the sweep is process-wide, so *every* leftover row is closed, each with its own
  event and its own session — one row never speaks for another;
* a row that some other writer already closed (a human `allow`) is left alone and
  announces nothing: a restart must not overwrite a real decision;
* a client that retries the resolve *after* the sweep closed the row announces
  nothing either (T927: the sweep's write won, so the sweep is the announcer —
  the retry is a no-op on the row). This is the pairing T927 had to get right:
  the sweep closes rows without a waiter, the route closes rows without a waiter,
  and the ledger must hear about each row exactly once from whichever of them won.
"""

from __future__ import annotations

from typing import Any

import pytest
from core_helpers import event_data, event_session, event_type
from nini_core import EchoProvider, SqliteRuntime, text_turn

pytestmark = pytest.mark.asyncio


def _permission(
    request_id: str,
    session: str,
    *,
    tool: str = "bash",
    message_id: str | None = "msg_1",
    status: str = "pending",
    decision: str | None = None,
    by: str | None = None,
    resolved_at: str | None = None,
) -> dict[str, Any]:
    """A row shaped like the one a killed daemon leaves behind."""
    return {
        "id": request_id,
        "session": session,
        "message_id": message_id,
        "tool": tool,
        "title": f"{tool}: ls",
        "payload": {"cmd": "ls"},
        "status": status,
        "decision": decision,
        "by": by,
        "created_at": "2026-12-13T00:00:00+00:00",
        "expires_at": "2026-12-13T00:02:00+00:00",
        "resolved_at": resolved_at,
    }


async def _resolved_events(runtime: SqliteRuntime) -> list[Any]:
    return [item for item in await runtime.replay(0) if event_type(item) == "permission.resolved"]


async def test_a_restart_denies_a_leftover_pending_permission_exactly_once(tmp_path):
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await first.start()
    try:
        session = await first.create_session("restart-permission")
        await first.store.insert_permission(_permission("perm_dead", session.id))
    finally:
        await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await second.start()
    try:
        row = await second.store.get_permission("perm_dead")
        assert row is not None
        assert row["status"] == "resolved", "an approval cannot survive the daemon"
        assert row["decision"] == "deny"
        assert row["by"] == "system"
        assert row["resolved_at"] is not None

        # `reason` is not a column on `permissions`: the row says who decided
        # (`deny`/`system`), the event says why (`restart`), and both are
        # replayable — the reason survives the restart on the event stream.
        resolved = await _resolved_events(second)
        assert [event_data(item) for item in resolved] == [
            {
                "request_id": "perm_dead",
                "decision": "deny",
                "by": "system",
                "reason": "restart",
            }
        ]
        assert event_session(resolved[0]) == session.id
        # Nothing is left dangling for a UI to render.
        assert await second.pending_permissions() == []
    finally:
        await second.stop()


async def test_the_restart_sweep_closes_every_leftover_and_spares_closed_rows(tmp_path):
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await first.start()
    try:
        alpha = await first.create_session("alpha")
        beta = await first.create_session("beta")
        # Two rows a dead process left pending, in different sessions and for
        # different tools: the sweep is process-wide, not per session.
        await first.store.insert_permission(_permission("perm_a", alpha.id, tool="bash"))
        await first.store.insert_permission(
            _permission("perm_b", beta.id, tool="write", message_id=None)
        )
        # A human already allowed this one before the restart: the sweep must
        # not rewrite it as `deny` nor announce a second decision.
        await first.store.insert_permission(
            _permission(
                "perm_kept",
                alpha.id,
                status="resolved",
                decision="allow",
                by="web",
                resolved_at="2026-12-13T00:00:30+00:00",
            )
        )
    finally:
        await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await second.start()
    try:
        for request_id in ("perm_a", "perm_b"):
            row = await second.store.get_permission(request_id)
            assert row is not None
            assert (row["status"], row["decision"], row["by"]) == ("resolved", "deny", "system")

        kept = await second.store.get_permission("perm_kept")
        assert kept is not None
        assert (kept["status"], kept["decision"], kept["by"]) == ("resolved", "allow", "web")

        resolved = await _resolved_events(second)
        # One event per leftover row, none for the row a human closed.
        assert sorted(event_data(item)["request_id"] for item in resolved) == [
            "perm_a",
            "perm_b",
        ]
        assert {event_data(item)["reason"] for item in resolved} == {"restart"}
        # Each event speaks about its own row: the session on the event is the
        # session that row belongs to.
        assert {event_data(item)["request_id"]: event_session(item) for item in resolved} == {
            "perm_a": alpha.id,
            "perm_b": beta.id,
        }
        assert await second.pending_permissions() == []
    finally:
        await second.stop()


async def test_a_retry_after_the_restart_sweep_announces_nothing_extra(tmp_path):
    """Two announcers, one row: the sweep won the write, the retry must be mute.

    A client that was showing the dialog before the restart still holds the
    request id and may answer it once the daemon is back. The sweep has already
    closed that row (``deny``/``system``/``restart``), so the retry's conditional
    write is a no-op — and a no-op announces nothing. Without that rule T927
    would fix one silence by creating one duplicate.
    """
    db = tmp_path / "nini.db"
    first = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await first.start()
    try:
        session = await first.create_session("restart-retry")
        await first.store.insert_permission(_permission("perm_retry", session.id))
    finally:
        await first.stop()

    second = SqliteRuntime(db, workspace=tmp_path / "ws", provider=EchoProvider([text_turn("x")]))
    await second.start()
    try:
        swept = await _resolved_events(second)
        assert [event_data(item)["request_id"] for item in swept] == ["perm_retry"]

        # The late client answers the card it still has on screen.
        row = await second.resolve_permission("perm_retry", "allow", by="web")
        assert (row["status"], row["decision"], row["by"]) == ("resolved", "deny", "system")

        after = await _resolved_events(second)
        assert len(after) == 1, "the retry announced a second decision for a closed row"
        assert event_data(after[0])["reason"] == "restart"
    finally:
        await second.stop()
