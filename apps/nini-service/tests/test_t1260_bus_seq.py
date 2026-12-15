"""T935 — a failed persist must not leave a hole in the event `seq`.

`EventBus.publish` used to bump `_seq` *before* the `INSERT`. If the write
raised, the next successful event skipped that number and a client following
`?since=` would keep asking for an event that never existed. Core's bus already
advances its counter only after the durable write succeeds; the service bus
must do the same.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from nini_service.bus import EventBus


class _FailingConn:
    """Wrap a real connection so only INSERT raises (commit still delegates)."""

    def __init__(self, inner: object, fail_on: str = "INSERT") -> None:
        self._inner = inner
        self._fail_on = fail_on

    async def execute(self, sql: str, params: tuple[object, ...] = ()):
        if self._fail_on in sql.upper():
            raise RuntimeError("simulated insert failure")
        return await self._inner.execute(sql, params)  # type: ignore[attr-defined]

    def __getattr__(self, name: str) -> object:
        return getattr(self._inner, name)


def test_failed_persist_does_not_advance_seq(tmp_path: Path) -> None:
    async def scenario() -> None:
        bus = EventBus(tmp_path / "events.db")
        await bus.start()
        try:
            first = await bus.publish("turn.started")
            assert first["seq"] == 1
            real = bus._conn
            assert real is not None
            bus._conn = _FailingConn(real)  # type: ignore[assignment]
            try:
                try:
                    await bus.publish("turn.failed")
                except RuntimeError as exc:
                    assert "simulated insert failure" in str(exc)
                else:  # pragma: no cover - the fake always raises
                    raise AssertionError("publish must propagate the INSERT failure")
            finally:
                bus._conn = real

            assert bus.seq == 1, "T935: _seq must not advance when the INSERT fails"
            assert [event["seq"] for event in await bus.replay(0)] == [1]

            second = await bus.publish("turn.retried")
            assert second["seq"] == 2, "the failed insert must not leave a gap"
            assert [event["seq"] for event in await bus.replay(0)] == [1, 2]
        finally:
            await bus.stop()

    asyncio.run(scenario())


def test_ephemeral_publish_does_not_move_seq(tmp_path: Path) -> None:
    """Regression: the `persist=False` branch already did not advance `_seq`."""

    async def scenario() -> None:
        bus = EventBus(tmp_path / "events.db")
        await bus.start()
        try:
            await bus.publish("turn.started")
            ephemeral = await bus.publish("file.changed", persist=False)
            assert ephemeral["seq"] == 1 and ephemeral.get("ephemeral") is True
            assert bus.seq == 1
        finally:
            await bus.stop()

    asyncio.run(scenario())
