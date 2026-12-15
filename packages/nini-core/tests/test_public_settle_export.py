"""T930 + T1121 — core's public settle seam and explicit ledger attribution.

T930: ``settle_conditionally`` (and its verdict types) answered "did the
conditional write land?" for both managers, but lived in the private
``nini_core._settle`` module — the service could not reuse it without importing
a private module. It is now part of the package root, so a caller outside core
(``apps/nini-service`` next) depends on ``nini_core``, not ``nini_core._settle``.

T1121: a row read from *this* process's own core ledger is the daemon's own
statement — it can attribute the ask even when nobody opened the turn. The
explicit ``attributed: True`` key is what lets the service's fail-closed gate
trust it without keeping a second rule for "a runtime that owns a store".
"""

from __future__ import annotations

import nini_core
import pytest
from nini_core import (
    EchoProvider,
    Settled,
    SqliteRuntime,
    WriteVerdict,
    settle_conditionally,
    text_turn,
)

pytestmark = pytest.mark.asyncio


async def test_settle_conditionally_is_exported_from_the_package_root():
    assert "settle_conditionally" in nini_core.__all__
    assert "Settled" in nini_core.__all__
    assert "WriteVerdict" in nini_core.__all__
    # The root export is the same object the managers use — not a second copy.
    assert settle_conditionally is nini_core._settle.settle_conditionally
    assert Settled is nini_core._settle.Settled
    assert WriteVerdict is nini_core._settle.WriteVerdict

    async def write() -> bool:
        return True

    settled = await settle_conditionally(write)
    assert isinstance(settled, Settled)
    assert settled.verdict is WriteVerdict.WRITTEN
    assert settled.may_announce is True


async def test_a_lost_write_is_reported_through_the_public_settle():
    async def write() -> bool:
        return False

    async def read_back(_row_id: str) -> dict[str, object]:
        return {"id": "perm_1", "status": "resolved"}

    settled = await settle_conditionally(write, read_back=read_back, row_id="perm_1")
    assert settled.verdict is WriteVerdict.LOST
    assert settled.closed_by_someone_else is True
    assert settled.may_announce is False
    assert settled.row is not None and settled.row["status"] == "resolved"


async def test_core_permission_row_marks_the_ledger_row_attributed(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("x")]),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("attributed")
        await runtime.store.insert_permission(
            {
                "id": "perm_attr",
                "session": session.id,
                "message_id": "msg_1",
                "tool": "bash",
                "title": "bash: ls",
                "payload": {"cmd": "ls"},
                "status": "pending",
                "created_at": "2026-12-13T00:00:00+00:00",
                "expires_at": "2026-12-13T00:02:00+00:00",
                "author": {"kind": "guest", "pairing_id": "pair_1", "label": "访客"},
            }
        )

        row = await runtime.permission_row("perm_attr")
        assert row is not None
        # T1121: the explicit marker the service gate reads first.
        assert row["attributed"] is True
        # The initiator is still carried, unmodified.
        assert row["author"] == {"kind": "guest", "id": "pair_1", "label": "访客"}
        # An unknown id stays None — no fabricated row, no marker.
        assert await runtime.permission_row("perm_missing") is None
    finally:
        await runtime.stop()
