"""Workspace watcher: watchfiles → debounce → per-path merge → global rate limit.

The watcher exists to tell clients "the tree may have changed", not to narrate
every write. A build touching 5,000 files is one tree change from the client's
point of view, so three layers keep the stream small:

1. **Ignored directories** (`.git`, `node_modules`, `.venv`, …) never produce
   events. A workspace that *is* `$HOME` is not watched at all — only explicit
   `NINI_WATCH_SUBDIRS=src,packages` entries are.
2. **Same-path merge**: changes to one path inside `MERGE_WINDOW_S` become a
   single `file.changed`; the first kind wins, `deleted` always wins.
3. **Global rate limit**: at most `MAX_EVENTS_PER_SECOND` `file.changed` per
   rolling second. The rest are dropped — not silently: the dropped total rides
   on the next `server.heartbeat` as `file_events_dropped` (an additive field,
   contract §7), and a burst that goes quiet for `BURST_QUIET_S` triggers one
   extra heartbeat so the count does not wait for the 30 s timer.

`seq` is untouched: coalescing happens *before* `stream.publish`, so every event
that is published still gets the bus's next seq, in order, with no gaps. Dropped
changes never had a seq. `file.changed` stays a durable (non-ephemeral) event;
clients must treat it as a hint to re-read the tree, never as a per-path delta.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from watchfiles import Change, awatch

from nini_service.config import parse_watch_subdirs
from nini_service.stream import Publisher

DEBOUNCE_MS = 200
MERGE_WINDOW_S = 1.0
MAX_EVENTS_PER_SECOND = 20
BURST_QUIET_S = 1.0
TICK_S = 0.05

IGNORED_PARTS = frozenset(
    {
        ".git",
        ".venv",
        "node_modules",
        "__pycache__",
        ".pytest_cache",
        ".ruff_cache",
        "Library",
        ".nini",
        "dist",
        "target",
        ".expo",
    }
)

_KIND = {
    Change.added: "created",
    Change.modified: "modified",
    Change.deleted: "deleted",
}

log = logging.getLogger("nini.watch")


def _interesting(_change: Change, path: str) -> bool:
    parts = Path(path).parts
    # T882: the atomic writer's sibling temp file is an implementation detail,
    # never a workspace change clients should hear about.
    if parts and parts[-1].startswith(".nini-write-") and parts[-1].endswith(".tmp"):
        return False
    return not any(part in IGNORED_PARTS for part in parts)


@dataclass
class WatchStats:
    """Drop counter shared with the WS heartbeat.

    `dropped_total` is cumulative for the life of the watcher, so every connected
    client sees the same number and can diff it. `burst_serial` / `burst_event`
    let `ws._heartbeat` send one extra beat as soon as a drop burst goes quiet
    instead of waiting for the periodic timer.

    `noted_total` counts distinct path/window entries accepted by the coalescer
    (`note` for a path not already pending; same-path merges inside a window are
    not entries). Each entry is later either published as `file.changed` or
    counted in `dropped_total`, so after shutdown
    `published + dropped_total == noted_total` is exact — that is the
    "no silent drop" invariant. It does *not* include changes the OS watcher
    never delivered (macOS FSEvents may replace a slice of a burst with a
    `MustScanSubDirs` rescan that watchfiles discards before Python sees it,
    T1296).
    """

    dropped_total: int = 0
    burst_serial: int = 0
    burst_event: asyncio.Event = field(default_factory=asyncio.Event)
    last_drop: float | None = None
    noted_total: int = 0

    def note_drop(self, now: float) -> None:
        self.dropped_total += 1
        self.last_drop = now

    def finish_burst(self) -> None:
        """Wake every heartbeat waiting for a burst, then start a fresh signal.

        The event is *replaced* rather than cleared: a shared event that is merely
        cleared would either wake nobody or spin the waiters, and each consumer
        re-reads `burst_serial` before deciding to send.
        """
        self.burst_serial += 1
        previous, self.burst_event = self.burst_event, asyncio.Event()
        previous.set()

    def maybe_finish_burst(self, now: float, quiet_s: float = BURST_QUIET_S) -> bool:
        """True exactly once per burst, one quiet window after the last drop."""
        if self.last_drop is None or now - self.last_drop < quiet_s:
            return False
        self.last_drop = None
        self.finish_burst()
        return True


def stats_of(stream: Any) -> WatchStats | None:
    """The stats the watcher attached to this stream (None when watching is off)."""
    stats = getattr(stream, "watch_stats", None)
    return stats if isinstance(stats, WatchStats) else None


class _Pending:
    __slots__ = ("kind", "first")

    def __init__(self, kind: str, first: float) -> None:
        self.kind = kind
        self.first = first

    def absorb(self, kind: str) -> None:
        if kind == "deleted":  # a delete inside the window always wins
            self.kind = "deleted"


class Coalescer:
    """Merge-then-limit front end for `file.changed` (clock injectable for tests)."""

    def __init__(
        self,
        stream: Publisher,
        *,
        window_s: float = MERGE_WINDOW_S,
        per_second: int = MAX_EVENTS_PER_SECOND,
        stats: WatchStats | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.stream = stream
        self.window_s = window_s
        self.per_second = max(1, int(per_second))
        self.stats = stats
        self.clock = clock
        self.pending: dict[str, _Pending] = {}
        self.recent: deque[float] = deque()
        self.published = 0

    # -- input -----------------------------------------------------------
    def note(self, path: str, kind: str) -> None:
        now = self.clock()
        current = self.pending.get(path)
        if current is None:
            self.pending[path] = _Pending(kind, now)
            if self.stats is not None:
                self.stats.noted_total += 1
        else:
            current.absorb(kind)

    # -- admission -------------------------------------------------------
    def _admit(self, now: float) -> bool:
        # Strict `>` (not `>=`): an event admitted exactly one second ago still
        # counts, so *any* closed 1 s window holds at most `per_second` events.
        while self.recent and now - self.recent[0] > 1.0:
            self.recent.popleft()
        if len(self.recent) >= self.per_second:
            if self.stats is not None:
                self.stats.note_drop(now)
            return False
        self.recent.append(now)
        return True

    async def _emit(self, path: str, item: _Pending, now: float) -> None:
        if not self._admit(now):
            return
        self.published += 1
        await self.stream.publish("file.changed", None, {"path": path, "kind": item.kind})

    # -- output ----------------------------------------------------------
    async def flush_due(self) -> int:
        """Publish every path whose merge window has elapsed. Returns the count."""
        now = self.clock()
        due = sorted(
            path for path, item in self.pending.items() if now - item.first >= self.window_s
        )
        for path in due:
            await self._emit(path, self.pending.pop(path), now)
        self._finish_burst(now)
        return len(due)

    async def drain(self) -> int:
        """Publish everything still buffered (shutdown path)."""
        now = self.clock()
        buffered = sorted(self.pending)
        for path in buffered:
            await self._emit(path, self.pending[path], now)
        self.pending.clear()
        self._finish_burst(now)
        return len(buffered)

    def _finish_burst(self, now: float) -> None:
        if self.stats is not None:
            self.stats.maybe_finish_burst(now)


def _watch_roots(base: Path, subdirs: Sequence[str]) -> tuple[list[Path], Path]:
    """Directories to watch, plus the base used for relative paths.

    A workspace exactly equal to `$HOME` is never watched wholesale: the user's
    home holds `Library/`, caches and every other project. Only explicitly
    configured subdirectories are watched, with paths still relative to home.
    """
    home = Path.home().resolve()
    if base != home:
        return [base], base
    if not subdirs:
        log.warning(
            "workspace is $HOME (%s); not watching it. "
            "Set NINI_WATCH_SUBDIRS=src,packages to watch specific project folders.",
            base,
        )
        return [], base
    roots: list[Path] = []
    for sub in subdirs:
        candidate = (base / sub).resolve()
        try:
            candidate.relative_to(base)
        except ValueError:
            log.warning("NINI_WATCH_SUBDIRS entry %r escapes the workspace; skipped", sub)
            continue
        if not candidate.is_dir():
            log.warning("NINI_WATCH_SUBDIRS entry %r is not a directory; skipped", sub)
            continue
        roots.append(candidate)
    if not roots:
        log.warning("NINI_WATCH_SUBDIRS matched no directory under %s; watcher disabled", base)
    return roots, base


def _relative(raw_path: str, base: Path) -> str | None:
    try:
        return Path(raw_path).resolve().relative_to(base).as_posix()
    except (ValueError, OSError):
        return None


async def watch_workspace(
    root: str | Path,
    stream: Publisher,
    *,
    stop_event: asyncio.Event | None = None,
    debounce_ms: int = DEBOUNCE_MS,
    subdirs: Sequence[str] | None = None,
    merge_window_s: float = MERGE_WINDOW_S,
    per_second: int = MAX_EVENTS_PER_SECOND,
    clock: Callable[[], float] = time.monotonic,
) -> None:
    """Watch `root` until `stop_event` fires.

    `subdirs` defaults to `NINI_WATCH_SUBDIRS` (only meaningful when the workspace
    is `$HOME`). `clock` is injectable so tests can drive the merge/quiet windows
    without sleeping.
    """
    base = Path(root).expanduser().resolve()
    stop = stop_event or asyncio.Event()
    if subdirs is None:
        subdirs = parse_watch_subdirs(os.environ.get("NINI_WATCH_SUBDIRS"))
    roots, relative_base = _watch_roots(base, subdirs)
    if not roots:
        return

    stats = WatchStats()
    stream.watch_stats = stats  # type: ignore[attr-defined]  # read by ws._heartbeat
    log.info(
        "watching %s (merge %.1fs, max %d/s, dropped count on server.heartbeat)",
        ", ".join(str(root) for root in roots),
        merge_window_s,
        per_second,
    )
    coalescer = Coalescer(
        stream,
        window_s=merge_window_s,
        per_second=per_second,
        stats=stats,
        clock=clock,
    )

    async def consume() -> None:
        async for changes in awatch(
            *roots,
            stop_event=stop,
            debounce=debounce_ms,
            watch_filter=_interesting,
        ):
            for change, raw_path in sorted(changes, key=lambda item: item[1]):
                kind = _KIND.get(change)
                if kind is None:
                    continue
                relative = _relative(raw_path, relative_base)
                if relative is None:
                    continue
                coalescer.note(relative, kind)

    consumer = asyncio.create_task(consume(), name="nini-watch-consumer")
    try:
        while not stop.is_set():
            await asyncio.sleep(TICK_S)
            await coalescer.flush_due()
        await coalescer.drain()
    finally:
        consumer.cancel()
        try:
            await consumer
        except (asyncio.CancelledError, Exception):  # noqa: BLE001 - shutdown path
            pass
