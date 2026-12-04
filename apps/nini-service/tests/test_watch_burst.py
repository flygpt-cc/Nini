"""Watcher dedup/limit: one event per path per second, 20/s globally, drops on the heartbeat.

The numbers in `test_five_thousand_writes_stay_bounded` are the acceptance
measurement for this module. On the development machine:

    before: 5,000 writes -> 5,030 file.changed (peak 3,123/s), 3 duplicate pairs
    after:  5,000 writes -> 20 x write-seconds events (40-80; peak exactly 20/s)
             + the rest reported on `server.heartbeat.file_events_dropped`
             (one run: 60 published / 4,941 dropped = 5,001 accounted)

`seq` is assigned by the bus *after* coalescing, so dropping never leaves holes.
"""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from typing import Any

import pytest
from nini_service import watcher
from nini_service.bus import EventBus
from nini_service.watcher import Coalescer, WatchStats, watch_workspace
from nini_service.ws import _heartbeat, heartbeat_data


class Recorder:
    """Publisher stub that records events (and receives `watch_stats`)."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []
        self.stamps: list[float] = []

    async def publish(
        self, type_: str, session: str | None = None, data: dict[str, Any] | None = None
    ) -> Any:
        if type_ == "file.changed":
            self.stamps.append(time.monotonic())
        self.events.append({"type": type_, "session": session, "data": dict(data or {})})
        return None

    @property
    def changed(self) -> list[dict[str, Any]]:
        return [event for event in self.events if event["type"] == "file.changed"]

    @property
    def pairs(self) -> list[tuple[str, str]]:
        return [(event["data"]["path"], event["data"]["kind"]) for event in self.changed]


class Clock:
    def __init__(self, value: float = 1000.0) -> None:
        self.value = value

    def __call__(self) -> float:
        return self.value

    def advance(self, seconds: float) -> None:
        self.value += seconds


def _coalescer(recorder: Recorder, clock: Clock, stats: WatchStats | None = None) -> Coalescer:
    return Coalescer(
        recorder,
        window_s=watcher.MERGE_WINDOW_S,
        per_second=watcher.MAX_EVENTS_PER_SECOND,
        stats=stats if stats is not None else WatchStats(),
        clock=clock,
    )


async def _wait_until(predicate: Any, timeout: float = 2.0, interval: float = 0.01) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    raise AssertionError("condition not met in time")


# -- layer 2: same-path merge ------------------------------------------------


def test_same_path_within_the_window_publishes_once_with_the_first_kind() -> None:
    recorder, clock = Recorder(), Clock()
    coal = _coalescer(recorder, clock)

    coal.note("a.py", "created")
    clock.advance(0.2)
    coal.note("a.py", "modified")
    clock.advance(0.2)
    coal.note("a.py", "modified")

    asyncio.run(coal.flush_due())
    assert recorder.pairs == []  # still inside the 1 s window

    clock.advance(1.0)
    asyncio.run(coal.flush_due())
    assert recorder.pairs == [("a.py", "created")]


def test_deleted_wins_inside_the_window() -> None:
    recorder, clock = Recorder(), Clock()
    coal = _coalescer(recorder, clock)

    coal.note("a.py", "created")
    clock.advance(0.3)
    coal.note("a.py", "deleted")
    clock.advance(1.0)
    asyncio.run(coal.flush_due())

    assert recorder.pairs == [("a.py", "deleted")]


def test_same_path_outside_the_window_is_a_new_event() -> None:
    recorder, clock = Recorder(), Clock()
    coal = _coalescer(recorder, clock)

    coal.note("a.py", "modified")
    clock.advance(1.0)
    asyncio.run(coal.flush_due())
    coal.note("a.py", "modified")
    clock.advance(1.0)
    asyncio.run(coal.flush_due())

    assert recorder.pairs == [("a.py", "modified"), ("a.py", "modified")]


def test_distinct_paths_are_not_merged() -> None:
    recorder, clock = Recorder(), Clock()
    coal = _coalescer(recorder, clock)

    coal.note("a.py", "created")
    coal.note("b.py", "created")
    clock.advance(1.0)
    asyncio.run(coal.flush_due())

    assert sorted(recorder.pairs) == [("a.py", "created"), ("b.py", "created")]


# -- layer 3: global rate limit ---------------------------------------------


def test_at_most_twenty_events_per_rolling_second_and_drops_are_counted() -> None:
    recorder, clock = Recorder(), Clock()
    stats = WatchStats()
    coal = _coalescer(recorder, clock, stats)

    for index in range(100):
        coal.note(f"f{index:03d}.py", "created")
    clock.advance(1.0)
    asyncio.run(coal.flush_due())

    assert len(recorder.changed) == watcher.MAX_EVENTS_PER_SECOND
    assert stats.dropped_total == 80

    # A second later the window has room again (ticks are 50 ms apart in practice).
    clock.advance(1.05)
    for index in range(50):
        coal.note(f"g{index:03d}.py", "created")
    clock.advance(1.05)
    asyncio.run(coal.flush_due())

    assert len(recorder.changed) == 40
    assert stats.dropped_total == 110


def test_burst_end_is_marked_once_after_the_quiet_window() -> None:
    recorder, clock = Recorder(), Clock()
    stats = WatchStats()
    coal = _coalescer(recorder, clock, stats)

    for index in range(30):
        coal.note(f"f{index}.py", "created")
    clock.advance(1.0)
    asyncio.run(coal.flush_due())
    assert stats.dropped_total == 10
    assert stats.burst_serial == 0

    waiting = stats.burst_event
    clock.advance(watcher.BURST_QUIET_S)
    asyncio.run(coal.flush_due())
    assert stats.burst_serial == 1
    assert waiting.is_set(), "the pre-burst signal must wake the heartbeat"
    assert not stats.burst_event.is_set(), "a fresh signal is armed for the next burst"

    # No further drops -> no further bursts.
    clock.advance(5.0)
    asyncio.run(coal.flush_due())
    assert stats.burst_serial == 1


# -- heartbeat carries the counter (no new event type) -----------------------


def _state(stream: Any, heartbeat_s: float = 30.0) -> Any:
    return SimpleNamespace(
        settings=SimpleNamespace(heartbeat_s=heartbeat_s),
        started_at=time.monotonic(),
        stream=stream,
    )


def test_heartbeat_data_only_carries_the_field_when_something_was_dropped() -> None:
    stream = SimpleNamespace(watch_stats=WatchStats(dropped_total=7))
    data = heartbeat_data(_state(stream))
    assert data["file_events_dropped"] == 7
    assert data["uptime_s"] >= 0

    stream.watch_stats.dropped_total = 0
    assert "file_events_dropped" not in heartbeat_data(_state(stream))

    # Watching disabled: no stats object at all -> plain heartbeat.
    assert "file_events_dropped" not in heartbeat_data(_state(SimpleNamespace()))


def test_heartbeat_sends_an_extra_beat_when_a_burst_ends() -> None:
    async def scenario() -> None:
        stats = WatchStats()
        stream = SimpleNamespace(seq=0, watch_stats=stats)
        sent: list[dict[str, Any]] = []

        class Sender:
            async def send(self, item: dict[str, Any]) -> None:
                sent.append(item)

        task = asyncio.create_task(_heartbeat(_state(stream, heartbeat_s=30.0), Sender()))
        try:
            await asyncio.sleep(0.2)
            assert sent == [], "the 30 s cadence must not fire early"

            stats.dropped_total = 3
            stats.finish_burst()

            await _wait_until(lambda: len(sent) == 1)
            assert sent[0]["type"] == "server.heartbeat"
            assert sent[0]["data"]["file_events_dropped"] == 3
            assert sent[0].get("ephemeral") is True
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

    asyncio.run(scenario())


# -- layer 1: ignored directories / $HOME -----------------------------------


def test_ignored_parts_are_filtered() -> None:
    from watchfiles import Change

    for path in (
        "/w/.git/HEAD",
        "/w/node_modules/x/index.js",
        "/w/.venv/lib.py",
        "/w/__pycache__/m.pyc",
        "/w/Library/Logs/a",
        "/w/.nini/token",
        "/w/dist/bundle.js",
        "/w/target/debug/app",
        "/w/.pytest_cache/v",
        "/w/.ruff_cache/v",
        "/w/.expo/state.json",
    ):
        assert watcher._interesting(Change.modified, path) is False, path
    assert watcher._interesting(Change.modified, "/w/src/app.py") is True


def test_home_workspace_is_not_watched_without_explicit_subdirs(monkeypatch, tmp_path) -> None:
    home = tmp_path / "home"
    (home / "src").mkdir(parents=True)
    (home / "Library").mkdir()
    monkeypatch.setattr(watcher.Path, "home", staticmethod(lambda: home))

    assert watcher._watch_roots(home, ()) == ([], home)
    roots, base = watcher._watch_roots(home, ("src", "packages"))
    assert roots == [home / "src"] and base == home  # missing entry skipped
    assert watcher._watch_roots(home / "project", ()) == ([home / "project"], home / "project")


def test_home_workspace_emits_nothing_and_warns_once(monkeypatch, tmp_path, caplog) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(watcher.Path, "home", staticmethod(lambda: home))

    async def scenario() -> Recorder:
        recorder = Recorder()
        stop = asyncio.Event()
        task = asyncio.create_task(watch_workspace(home, recorder, stop_event=stop, subdirs=()))
        (home / "loose.txt").write_text("x")
        await asyncio.sleep(0.3)
        stop.set()
        await asyncio.wait_for(task, 5)
        return recorder

    with caplog.at_level("WARNING", logger="nini.watch"):
        recorder = asyncio.run(scenario())

    assert recorder.changed == []
    warnings = [record for record in caplog.records if "not watching it" in record.getMessage()]
    assert len(warnings) == 1


def test_ignored_directories_produce_no_events(tmp_path) -> None:
    async def scenario() -> Recorder:
        workspace = tmp_path / "ws"
        workspace.mkdir()
        recorder = Recorder()
        stop = asyncio.Event()
        task = asyncio.create_task(watch_workspace(workspace, recorder, stop_event=stop))
        try:
            await asyncio.sleep(0.4)
            for target in (
                ".git/HEAD",
                "node_modules/x/index.js",
                "dist/bundle.js",
                "target/debug/app",
                "Library/Logs/a.log",
                ".nini/token",
                "__pycache__/m.pyc",
            ):
                path = workspace / target
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("x")
            (workspace / "src").mkdir()
            # A recursive watcher learns about a *new* directory a beat after the
            # mkdir; a write that lands inside that gap is reported for `src`
            # only (or not at all), which made this test pass on a fast laptop
            # and fail on a loaded CI box.  Keep writing until the event for the
            # file shows up, then let the merge window drain.
            deadline = time.monotonic() + 10.0
            while time.monotonic() < deadline:
                (workspace / "src" / "app.py").write_text("print('hi')")
                await asyncio.sleep(0.2)
                if any(event["data"]["path"] == "src/app.py" for event in recorder.changed):
                    break
            await asyncio.sleep(0.5)
        finally:
            stop.set()
            await asyncio.wait_for(task, 10)
        return recorder

    recorder = asyncio.run(scenario())
    paths = [event["data"]["path"] for event in recorder.changed]
    assert "src/app.py" in paths, paths
    for ignored in (".git", "node_modules", "dist", "target", "Library", ".nini", "__pycache__"):
        assert not any(part.split("/")[0] == ignored for part in paths), (ignored, paths)


# -- acceptance: 5,000 writes ------------------------------------------------


def _peak_per_second(stamps: list[float]) -> int:
    peak, left = 0, 0
    for right, stamp in enumerate(stamps):
        while stamp - stamps[left] > 1.0:
            left += 1
        peak = max(peak, right - left + 1)
    return peak


def test_five_thousand_writes_stay_bounded(tmp_path) -> None:
    """5,000 files in one directory: bounded by 20/s, <=20 in any second, all accounted."""

    async def scenario() -> tuple[Recorder, float]:
        workspace = tmp_path / "ws"
        (workspace / "src").mkdir(parents=True)
        recorder = Recorder()
        stop = asyncio.Event()
        task = asyncio.create_task(watch_workspace(workspace, recorder, stop_event=stop))
        try:
            await asyncio.sleep(0.4)  # let FSEvents/inotify attach

            def work() -> None:
                for index in range(5000):
                    (workspace / "src" / f"f{index:05d}.txt").write_text(str(index))

            started = time.monotonic()
            await asyncio.to_thread(work)
            write_seconds = time.monotonic() - started
            await asyncio.sleep(3.0)  # merge window + quiet window + slack
        finally:
            stop.set()
            await asyncio.wait_for(task, 15)
        return recorder, write_seconds

    recorder, write_seconds = asyncio.run(scenario())
    changed = len(recorder.changed)
    stats = recorder.watch_stats
    peak = _peak_per_second(recorder.stamps)
    print(
        f"\n5,000 writes -> {changed} file.changed, {stats.dropped_total} dropped, "
        f"peak {peak}/s, writes took {write_seconds:.2f}s"
    )
    # Upper bound follows the write duration: 20/s while writes land, then the
    # merge window drains. A fixed constant would only encode this machine's disk.
    assert changed <= watcher.MAX_EVENTS_PER_SECOND * (write_seconds + 2.5) + 10, changed
    assert changed > 0
    assert peak <= watcher.MAX_EVENTS_PER_SECOND, peak
    assert stats.dropped_total > 0
    # Every write is either published or counted as dropped (plus the src/ dir).
    assert changed + stats.dropped_total >= 5000
    assert write_seconds < 15
    # No duplicates: each path appears at most once.
    paths = [event["data"]["path"] for event in recorder.changed]
    assert len(paths) == len(set(paths)), "duplicate paths escaped the 1 s merge"


# -- seq stays a dense, durable sequence ------------------------------------


def test_dropped_events_do_not_punch_holes_in_seq(tmp_path) -> None:
    async def scenario() -> list[dict[str, Any]]:
        bus = EventBus(tmp_path / "events.db")
        await bus.start()
        try:
            clock = Clock()
            stats = WatchStats()
            coal = Coalescer(
                bus,
                window_s=0.0,  # publish immediately; this test is about seq
                per_second=watcher.MAX_EVENTS_PER_SECOND,
                stats=stats,
                clock=clock,
            )
            await bus.publish("server.hello", None, {"before": True})
            for index in range(100):
                coal.note(f"f{index}.py", "created")
                clock.advance(0.001)
            await coal.flush_due()
            await bus.publish("server.hello", None, {"after": True})
            assert stats.dropped_total == 80
            return await bus.replay(0, 1000)
        finally:
            await bus.stop()

    events = asyncio.run(scenario())
    seqs = [int(event["seq"]) for event in events]
    assert seqs == list(range(1, len(seqs) + 1)), seqs  # dense: no holes, no reuse
    changed = [event for event in events if event["type"] == "file.changed"]
    assert len(changed) == watcher.MAX_EVENTS_PER_SECOND
    assert all(not event.get("ephemeral") for event in changed)  # still durable
    assert events[0]["type"] == "server.hello" and events[-1]["type"] == "server.hello"
