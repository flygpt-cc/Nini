"""T1028 — a permission row records **who initiated** the ask.

The threat this closes is a guest approving the ask *its own prompt* caused: a
model-requested `write` / `bash` used to carry no initiator, so nothing could
tell "the visitor who typed the prompt" apart from "the host". T804 covered the
gate doors only, because those are opened *by* the guest's capability check.

This file pins the core half — the `author` landing:

* `PermissionManager.request(author=…)` puts the identity on the row it
  persists, so the row that exists always says who caused it;
* the ledger reads it back in the wire shape `authors` already defines
  (`{"kind": "guest", "id", "label"}` / `{"kind": "host"}`), and a pre-v16 row
  reads back as `{"kind": "unknown"}` — never a guess;
* `turn_author` is the one mapping from a turn to an identity: the opener, or a
  guest that steered it; unattributed answers `unknown`, deliberately not guest;
* the service-side rule (host-only by initiator) is asserted end-to-end in
  `apps/nini-service/tests/test_permission_author_host_only.py`.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import wait_until
from nini_core._compat import iso_now
from nini_core.permission import PermissionManager, turn_author
from nini_core.store import MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio

GUEST = {"kind": "guest", "id": "pair_1", "label": "访客"}


async def _open_request(manager: PermissionManager, **kwargs) -> None:
    """Start one request and let it park, so its row reaches the store."""
    task = asyncio.create_task(
        manager.request(session="ses_1", tool="bash", title="bash: ls", **kwargs)
    )
    await wait_until(lambda: manager.pending_count == 1)
    row = manager.pending_ids[0]
    manager.resolve(row, "allow", by="web")
    await asyncio.wait_for(task, timeout=10.0)


async def test_the_row_carries_the_initiator(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        rows: list[dict] = []

        async def persist(row: dict) -> None:
            rows.append(dict(row))
            await store.insert_permission(row)

        manager = PermissionManager(persist_created=persist)
        await _open_request(manager, author=GUEST)

        # The row the manager handed to the store names the initiator...
        assert rows[0]["author"] == {"kind": "guest", "pairing_id": "pair_1", "label": "访客"}
        # ...and the ledger reads it back in the wire shape `authors` defines,
        # which is what the service gate compares (`kind == "guest"`).
        stored = await store.get_permission(rows[0]["id"])
        assert stored is not None
        assert stored["author"] == GUEST
    finally:
        await store.close()


async def test_a_host_and_an_unattributed_turn_are_not_guests(tmp_path):
    store = MemoryStore()
    manager = PermissionManager(persist_created=store.insert_permission)

    await _open_request(manager, author={"kind": "host"})
    await _open_request(manager)  # no author at all (a direct `start()`)

    rows = await store.list_permissions()
    assert [row["author"] for row in rows] == [{"kind": "host"}, {"kind": "unknown"}]


async def test_a_pre_v16_row_reads_back_unknown(tmp_path):
    """Rows written before the column existed must not claim an identity."""
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        await store.insert_permission(
            {
                "id": "perm_old",
                "session": "ses_1",
                "tool": "write",
                "title": "write: a.txt",
                "status": "pending",
                "created_at": iso_now(),
            }
        )
        row = await store.get_permission("perm_old")
        assert row is not None and row["author"] == {"kind": "unknown"}
    finally:
        await store.close()


async def test_turn_author_is_the_opener_or_a_guest_steer():
    assert turn_author({"initiator": {"kind": "guest", "id": "pair_1"}}) == {
        "kind": "guest",
        "id": "pair_1",
    }
    assert turn_author({"initiator": {"kind": "host"}}) == {"kind": "host"}
    # A visitor steering a running turn is driving the call that follows it, so
    # the ask belongs to them even though the host opened the turn.
    assert turn_author({"initiator": {"kind": "host"}, "guest_steered": True}) == {"kind": "guest"}
    # Nobody recorded: the pre-T1028 answer, never an invented guest.
    assert turn_author(None) == {"kind": "unknown"}
    assert turn_author({}) == {"kind": "unknown"}
