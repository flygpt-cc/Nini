"""Event stream seam between the daemon and whoever owns the event log.

Contract §9 says the runtime owns the bus and the service forwards it to `/ws`.
`CoreStream` is exactly that: it opens a stream through `runtime.open_stream()`
(replay + subscribe in one bus critical section, so `follow()` can never hand the
same `seq` to a connection twice), reads `runtime.latest_seq` and publishes
service-originated events (PTY, files) through `runtime.bus`. `LocalStream` is the
fallback used with the in-repo runtime stub: the service keeps its own sqlite log
with the same guarantees (monotonic seq, replay, bounded subscribers).

Both expose the same tiny surface, so routes/WS/PTY never branch on which one is
live. `seq` is synchronous on purpose — it is a cheap counter read, and tests can
assert on it from any thread.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Protocol, runtime_checkable

from nini_service.bus import EventBus

REPLAY_LIMIT = 5000


@runtime_checkable
class Publisher(Protocol):
    """Minimal surface PTY/watcher need: append one event to the stream."""

    async def publish(
        self,
        type_: str,
        session: str | None = None,
        data: dict[str, Any] | None = None,
    ) -> Any: ...


class EventStream(Publisher, Protocol):
    replay_limit: int

    @property
    def seq(self) -> int: ...

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def replay(self, since: int, limit: int | None = None) -> list[dict[str, Any]]: ...

    def subscribe(self) -> AsyncIterator[dict[str, Any]]: ...

    def follow(self, since: int, limit: int | None = None) -> AsyncIterator[dict[str, Any]]: ...


class LocalStream:
    """Service-owned log (used with `nini_service.runtime_stub.MemoryRuntime`)."""

    kind = "local"

    def __init__(self, bus: EventBus) -> None:
        self.bus = bus
        self.replay_limit = bus.replay_limit

    @property
    def seq(self) -> int:
        return self.bus.seq

    async def start(self) -> None:
        await self.bus.start()

    async def stop(self) -> None:
        await self.bus.stop()

    async def publish(
        self,
        type_: str,
        session: str | None = None,
        data: dict[str, Any] | None = None,
        *,
        agent: str | None = None,
    ) -> dict[str, Any]:
        return await self.bus.publish(type_, session, data, agent=agent)

    async def replay(self, since: int, limit: int | None = None) -> list[dict[str, Any]]:
        cap = self.replay_limit if limit is None else int(limit)
        return await self.bus.replay(max(int(since or 0), 0), cap)

    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        subscription = self.bus.subscribe()
        try:
            while True:
                yield await subscription.get()
        finally:
            self.bus.unsubscribe(subscription)

    async def follow(self, since: int, limit: int | None = None) -> AsyncIterator[dict[str, Any]]:
        """Replay then stream live, without a gap or a repeated `seq`."""
        events, subscription = await self.bus.open_stream(since, limit)
        try:
            for event in events:
                yield event
            while True:
                yield await subscription.get()
        finally:
            self.bus.unsubscribe(subscription)


class CoreStream:
    """Thin adapter over `nini_core`'s bus, which owns seq and persistence."""

    kind = "core"

    def __init__(self, runtime: Any, replay_limit: int = REPLAY_LIMIT) -> None:
        self.runtime = runtime
        self.replay_limit = int(replay_limit)

    @property
    def seq(self) -> int:
        return int(getattr(self.runtime, "latest_seq", 0) or 0)

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def publish(
        self,
        type_: str,
        session: str | None = None,
        data: dict[str, Any] | None = None,
    ) -> Any:
        return await self.runtime.bus.publish(type_, session, data)

    async def replay(self, since: int, limit: int | None = None) -> list[dict[str, Any]]:
        cap = self.replay_limit if limit is None else int(limit)
        events = await self.runtime.replay(max(int(since or 0), 0), cap)
        return [_to_wire(event) for event in events]

    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        subscription = self.runtime.subscribe()
        try:
            async for event in subscription:
                yield _to_wire(event)
        finally:
            close = getattr(subscription, "aclose", None)
            if callable(close):
                await close()

    async def follow(self, since: int, limit: int | None = None) -> AsyncIterator[dict[str, Any]]:
        """Replay then stream live, from one bus critical section.

        Doing it as two calls (`replay()` then `subscribe()`) raced the publisher:
        a core event that became durable in between was replayed *and* fanned out,
        so one connection saw the same `seq` twice.
        """
        cap = self.replay_limit if limit is None else int(limit)
        since = max(int(since or 0), 0)
        opener = getattr(self.runtime, "open_stream", None)
        if callable(opener):
            events, subscription = await opener(since, cap)
        else:  # pragma: no cover - runtimes that predate `open_stream()`
            events = await self.runtime.replay(since, cap)
            subscription = self.runtime.subscribe()
        try:
            for event in events:
                yield _to_wire(event)
            async for event in subscription:
                yield _to_wire(event)
        finally:
            close = getattr(subscription, "aclose", None)
            if callable(close):
                await close()


def _to_wire(event: Any) -> dict[str, Any]:
    """Normalise a core event (WireEvent dict or pydantic model) to contract §1."""
    if isinstance(event, dict):
        data = dict(event)
    else:
        dump = getattr(event, "model_dump", None)
        data = dump(mode="json") if callable(dump) else dict(event)
    return {
        "v": int(data.get("v") or 1),
        "seq": int(data["seq"]),
        "ts": _zulu(data.get("ts")),
        "type": str(data["type"]),
        "session": data.get("session"),
        "data": data.get("data") or {},
    }


def _zulu(value: Any) -> str:
    """Contract §1 shows `...Z`; core emits `+00:00`. Normalise at the edge."""
    if isinstance(value, datetime):
        moment = value if value.tzinfo else value.replace(tzinfo=UTC)
        return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, str) and value:
        return value.replace("+00:00", "Z")
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def build_stream(runtime: Any, settings: Any) -> tuple[EventStream, str]:
    """Pick the core-owned bus when the runtime exposes one, else the local log."""
    bus = getattr(runtime, "bus", None)
    usable = (
        callable(getattr(bus, "publish", None))
        and callable(getattr(runtime, "replay", None))
        and callable(getattr(runtime, "subscribe", None))
        and hasattr(runtime, "latest_seq")
    )
    if usable:
        return CoreStream(runtime), "core"
    return LocalStream(EventBus(settings.local_db_path)), "local"
