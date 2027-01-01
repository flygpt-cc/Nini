"""§5.7 — `EventBus` bounded retention.

The service event log keeps at most `retention_max_rows` prunable rows or
`retention_max_age_days` days of them (whichever comes first), without ever
deleting audit / task-class events (`task.*`, `verification.*`, `worktree.*`,
`role.*`, `permission.*`, `artifact.*`). Pruning never touches `seq`
monotonicity, subscribers or replay ordering, and `start()` converges a log
left oversized by a previous run.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path

from nini_service.bus import EventBus
from nini_service.models import iso

AUDIT_TYPES = (
    "task.started",
    "verification.passed",
    "worktree.created",
    "role.updated",
    "permission.requested",
    "artifact.created",
)


async def _seqs(bus: EventBus, *, since: int = 0) -> list[int]:
    return [int(event["seq"]) for event in await bus.replay(since, 10_000)]


async def _types(bus: EventBus) -> dict[int, str]:
    return {int(e["seq"]): str(e["type"]) for e in await bus.replay(0, 10_000)}


async def _backdate(bus: EventBus, seqs: list[int], when: datetime) -> None:
    assert bus._conn is not None
    for seq in seqs:
        await bus._conn.execute("UPDATE events SET ts = ? WHERE seq = ?", (iso(when), seq))
    await bus._conn.commit()


def test_over_max_rows_prunes_oldest_non_audit_events(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=5,
            retention_max_age_days=0,  # age dimension off: isolate the row cap
            retention_prune_every=0,
        )
        await bus.start()
        try:
            # 6 UI events + 6 audit events interleaved.
            ui_seqs: list[int] = []
            audit_seqs: list[int] = []
            for index in range(12):
                if index % 2 == 0:
                    event = await bus.publish("part.delta", "ses_1", {"i": index})
                    ui_seqs.append(int(event["seq"]))
                else:
                    event = await bus.publish(AUDIT_TYPES[index // 2], "ses_1", {"i": index})
                    audit_seqs.append(int(event["seq"]))

            report = await bus.prune()

            # Only the oldest of the 6 non-audit rows goes; the newest 5 stay.
            assert report == {"deleted": 1, "deleted_by_age": 0, "deleted_by_rows": 1}
            remaining = set(await _seqs(bus))
            assert ui_seqs[0] not in remaining
            assert set(ui_seqs[1:]) <= remaining
            # Every audit event survives, even the oldest one.
            assert set(audit_seqs) <= remaining
            assert len(remaining) == 11
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_at_the_cap_nothing_is_deleted(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=3,
            retention_max_age_days=0,
            retention_prune_every=0,
        )
        await bus.start()
        try:
            for _ in range(3):
                await bus.publish("part.delta")
            report = await bus.prune()
            assert report["deleted"] == 0
            assert await _seqs(bus) == [1, 2, 3]
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_max_age_prunes_old_non_audit_but_keeps_audit(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=0,  # row cap off: isolate the age dimension
            retention_max_age_days=7,
            retention_prune_every=0,
        )
        await bus.start()
        try:
            old = datetime.now(UTC) - timedelta(days=10)
            await bus.publish("task.started", "ses_1")  # seq 1 audit, old
            await bus.publish("part.delta", "ses_1")  # seq 2 ui, old -> deleted
            await bus.publish("permission.requested", "ses_1")  # seq 3 audit, old
            await bus.publish("part.delta", "ses_1")  # seq 4 ui, recent
            await bus.publish("role.updated", "ses_1")  # seq 5 audit, old
            await bus.publish("part.delta", "ses_1")  # seq 6 ui, recent
            await _backdate(bus, [1, 2, 3, 5], old)

            report = await bus.prune()

            assert report == {"deleted": 1, "deleted_by_age": 1, "deleted_by_rows": 0}
            assert await _seqs(bus) == [1, 3, 4, 5, 6]
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_prune_accepts_explicit_now(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=0,
            retention_max_age_days=7,
            retention_prune_every=0,
        )
        await bus.start()
        try:
            await bus.publish("part.delta")
            await bus.publish("task.started")
            future = datetime.now(UTC) + timedelta(days=8)
            report = await bus.prune(now=future)
            assert report["deleted_by_age"] == 1
            assert await _seqs(bus) == [2]  # the audit row outlives the cut
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_seq_stays_monotonic_and_replay_works_after_prune(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=2,
            retention_max_age_days=0,
            retention_prune_every=0,
        )
        await bus.start()
        try:
            sub = bus.subscribe()
            for _ in range(5):
                await bus.publish("part.delta")
            assert bus.seq == 5

            await bus.prune()
            assert await _seqs(bus) == [4, 5]
            assert bus.seq == 5  # pruning must not rewind or reuse seq

            sixth = await bus.publish("part.delta")
            assert sixth["seq"] == 6
            assert await _seqs(bus) == [4, 5, 6]
            assert await _seqs(bus, since=5) == [6]

            # Live subscriber still saw every event, including the pruned ones.
            received = []
            while not sub.queue.empty():
                received.append(sub.queue.get_nowait())
            assert [int(item["seq"]) for item in received] == [1, 2, 3, 4, 5, 6]
            assert sub.dropped is False
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_start_prunes_existing_oversized_log_by_rows(tmp_path: Path) -> None:
    async def scenario() -> None:
        path = tmp_path / "events.db"
        seed = EventBus(
            path,
            retention_max_rows=0,
            retention_max_age_days=0,
            retention_prune_every=0,
        )
        await seed.start()
        try:
            for index in range(20):
                type_ = "task.step" if index % 2 == 1 else "part.delta"
                await seed.publish(type_, "ses_1", {"i": index})
        finally:
            await seed.stop()

        bus = EventBus(
            path,
            retention_max_rows=5,
            retention_max_age_days=0,
            retention_prune_every=0,
        )
        await bus.start()
        try:
            remaining = set(await _seqs(bus))
            # Odd index -> UI non-audit (odd seq): 1,3,5,7,9,11,13,15,17,19.
            # Keep the newest 5 -> 11,13,15,17,19.
            kept_ui = {11, 13, 15, 17, 19}
            # Even index -> audit `task.step` (even seq): all 10 survive.
            kept_audit = {2, 4, 6, 8, 10, 12, 14, 16, 18, 20}
            assert remaining == kept_ui | kept_audit
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_start_prunes_existing_oversized_log_by_age(tmp_path: Path) -> None:
    async def scenario() -> None:
        path = tmp_path / "events.db"
        seed = EventBus(
            path,
            retention_max_rows=0,
            retention_max_age_days=0,
            retention_prune_every=0,
        )
        await seed.start()
        try:
            await seed.publish("task.started")
            await seed.publish("part.delta")
            await seed.publish("artifact.created")
            await seed.publish("part.delta")
            await _backdate(seed, [1, 2, 3, 4], datetime.now(UTC) - timedelta(days=30))
        finally:
            await seed.stop()

        bus = EventBus(
            path,
            retention_max_rows=0,
            retention_max_age_days=7,
            retention_prune_every=0,
        )
        await bus.start()
        try:
            types = await _types(bus)
            assert types == {1: "task.started", 3: "artifact.created"}
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_disabled_dimensions_never_prune(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=0,
            retention_max_age_days=0,
            retention_prune_every=1,  # auto trigger on, but both rules off
        )
        await bus.start()
        try:
            for _ in range(8):
                await bus.publish("part.delta")
            report = await bus.prune(now=datetime.now(UTC) + timedelta(days=365))
            assert report == {"deleted": 0, "deleted_by_age": 0, "deleted_by_rows": 0}
            assert await _seqs(bus) == list(range(1, 9))
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_publish_auto_prunes_on_counter_threshold(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=2,
            retention_max_age_days=0,
            retention_prune_every=3,
        )
        await bus.start()
        try:
            for _ in range(2):
                await bus.publish("part.delta")
            assert await _seqs(bus) == [1, 2]  # threshold not reached yet

            await bus.publish("part.delta")  # 3rd publish triggers a prune
            assert await _seqs(bus) == [2, 3]

            # Ephemeral publishes are not persisted and do not move the counter.
            await bus.publish("file.changed", persist=False)
            assert await _seqs(bus) == [2, 3]

            for _ in range(3):
                await bus.publish("part.delta")
            assert await _seqs(bus) == [5, 6]
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_maybe_prune_is_throttled(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(
            tmp_path / "events.db",
            retention_max_rows=2,
            retention_max_age_days=0,
            retention_prune_every=5,
        )
        await bus.start()
        try:
            for _ in range(4):
                await bus.publish("part.delta")
            assert await bus.maybe_prune() is None
            assert len(await _seqs(bus)) == 4  # throttled: nothing pruned yet
        finally:
            await bus.stop()

    asyncio.run(scenario())
