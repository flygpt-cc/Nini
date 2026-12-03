"""Event pump: read the stream, coalesce writes, expose connection health.

One reader task pulls from ``client.events(since=store.last_seq)``; one flusher
task applies the buffer to the store at most once per ``flush_interval`` (16 ms,
i.e. one display frame).  A torrent of ``part.delta`` frames therefore costs one
repaint per frame instead of one per token.

The flusher is **event driven**: it sleeps on an ``asyncio.Event`` that the reader
sets, so an idle TUI wakes up zero times per second.  The old fixed 40 ms sleep
polled forever, which burned CPU (and battery) on an empty session.

The SDK's own ``events()`` is asked for ``reconnect=False`` on purpose: the TUI
needs to *see* the drop so the status dot can turn red and say 「重连中」, and it
must reconnect itself with the last applied ``seq`` (never with a gap).  That is
still the same wire contract — just the reconnect policy moved up one level.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Callable, Mapping
from typing import Any

from nini_cli.tui.models import Change
from nini_cli.tui.store import TuiStore

FLUSH_INTERVAL = 0.016
"""Seconds between UI folds: one 60 Hz frame, the shortest worth repainting."""

INITIAL_BACKOFF = 0.5
MAX_BACKOFF = 5.0


class EventPump:
    def __init__(
        self,
        client: Any,
        store: TuiStore,
        *,
        on_change: Callable[[Change], None],
        on_status: Callable[[str, str], None] | None = None,
        on_resync: Callable[[], Any] | None = None,
        flush_interval: float = FLUSH_INTERVAL,
        initial_backoff: float = INITIAL_BACKOFF,
        max_backoff: float = MAX_BACKOFF,
    ) -> None:
        self.client = client
        self.store = store
        self.on_change = on_change
        self.on_status = on_status
        self.on_resync = on_resync
        self.flush_interval = flush_interval
        self.initial_backoff = initial_backoff
        self.max_backoff = max_backoff

        self._buffer: list[Mapping[str, Any]] = []
        self._tasks: list[asyncio.Task[None]] = []
        self._wake = asyncio.Event()
        self._closed = False
        self.reader_alive = False
        self.last_error = ""

    # ------------------------------------------------------------- lifecycle
    def start(self) -> None:
        if self._tasks or self._closed:
            return
        self._tasks = [
            asyncio.create_task(self._read_loop(), name="nini-tui-events"),
            asyncio.create_task(self._flush_loop(), name="nini-tui-flush"),
        ]

    async def stop(self) -> None:
        self._closed = True
        self._wake.set()
        for task in self._tasks:
            task.cancel()
        for task in self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._tasks = []

    @property
    def buffered(self) -> int:
        return len(self._buffer)

    def _queue(self, event: Mapping[str, Any]) -> None:
        self._buffer.append(event)
        self._wake.set()

    # ---------------------------------------------------------------- reader
    def _status(self, state: str, detail: str = "") -> None:
        if self.on_status is not None:
            self.on_status(state, detail)

    async def _read_loop(self) -> None:
        backoff = self.initial_backoff
        while not self._closed:
            if self.store.active_session is None:
                await asyncio.sleep(0.05)
                continue
            connected = False
            try:
                async for event in self.client.events(
                    since=self.store.last_seq, reconnect=False
                ):
                    if self._closed:
                        return
                    if not connected:
                        connected = True
                        backoff = self.initial_backoff
                        self._status("connected", "")
                    if isinstance(event, Mapping):
                        self._queue(event)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 — a dropped socket is normal
                self.last_error = f"{type(exc).__name__}: {exc}"
            if self._closed:
                return
            if not connected:
                self.last_error = self.last_error or "无法连接事件流"
            self._status("reconnecting", self.last_error or "事件流已断开")
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, self.max_backoff)

    # --------------------------------------------------------------- flusher
    async def _flush_loop(self) -> None:
        while not self._closed:
            # Zero wakeups while idle: the reader rings the bell, not a timer.
            await self._wake.wait()
            self._wake.clear()
            if self.flush_interval > 0:
                # One frame's worth of coalescing: a burst of deltas becomes a
                # single store.apply + a single repaint.
                await asyncio.sleep(self.flush_interval)
            if not self._buffer:
                continue
            batch = self._buffer
            self._buffer = []
            try:
                change = self.store.apply(batch)
            except Exception as exc:  # noqa: BLE001 — one bad frame must not stop the UI
                self.last_error = f"apply failed: {exc}"
                continue
            if change.resync:
                # Buffered events belong to the stale cursor; the snapshot is the
                # authority now (contract §11.3), exactly like the web console.
                self._buffer = []
                if self.on_resync is not None:
                    await self.on_resync()
                continue
            if not change.empty:
                self.on_change(change)


__all__ = ["EventPump"]
