"""Watcher dedup/limit: one event per path per second, 20/s globally, drops on the heartbeat.

The acceptance measurement for this module is 5,000 writes into one directory.
On the development machine the old watcher (200 ms debounce only) turned them
into 5,030 `file.changed` with 3 duplicate pairs and peaks of 3,123/s; merge +
20/s + the drop counter produces about one window per elapsed second and reports
the rest on `server.heartbeat.file_events_dropped` (one run: 60 published /
4,941 dropped = 5,001 accounted — 5,000 files plus the `src/` directory).

Those numbers are diagnostics, not assertions. What the tests assert is
*structure*: how many admission windows the test opened and how many events
each one let through. A wall-clock budget ("5000 writes must take < 15 s",
"at most 20 * (write_seconds + 2.5)") measures the disk of whatever box runs the
suite, so it goes red while the watcher is perfectly fine — see T1051.

Basis strength (T1072): **not reproduced**. The old wall-clock assertions
(`changed <= 20 * (write_seconds + 2.5) + 10`, `write_seconds < 15`) were never
seen red here: 8 runs in T1051 (load 71→293) and 5 more in T1072 (3 at load
150–180, 1 at load 333, 1 with 8 CPU spinners at load 278) all passed. Writes
took 0.47–1.56 s (worst bound 91, changed 41), nowhere near the 15 s limit or
the `changed` bound. So "CI's full shared runner goes red" remains an arithmetic
inference, not an observation: CI is an `ubuntu-latest` 4-vCPU runner with
serial `uv run pytest -q` (no pytest-xdist), where a slow disk and neighbours'
load can push `write_seconds` past 15 s. The new window/clock assertions do not
depend on wall time, so this suspicion is recorded here rather than left
implicit.

`seq` is assigned by the bus *after* coalescing, so dropping never leaves holes.
"""

from __future__ import annotations

import asyncio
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

    async def publish(
        self, type_: str, session: str | None = None, data: dict[str, Any] | None = None
    ) -> Any:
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


async def _wait_until(predicate: Any, attempts: int = 200, interval: float = 0.01) -> None:
    """Poll a predicate a bounded number of times — an attempt budget, not a deadline."""
    for _ in range(attempts):
        if predicate():
            return
        await asyncio.sleep(interval)
    raise AssertionError("condition not met within the attempt budget")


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
    # `started_at = 0.0` is falsy, so `heartbeat_data` falls back to "now" and
    # reports an uptime of 0; the test needs no clock of its own.
    return SimpleNamespace(
        settings=SimpleNamespace(heartbeat_s=heartbeat_s),
        started_at=0.0,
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
            # Yield once so `_heartbeat` snapshots `burst_serial` before the burst
            # ends; this is a scheduling step, not a timing assertion. The
            # cadence guard (the old `sleep(0.2); assert sent == []`) lives in
            # `test_the_first_beat_waits_for_one_full_interval` below, because a
            # fixed window cannot see a beat that fires at 0.3 s or 10 s.
            await asyncio.sleep(0)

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


def test_the_first_beat_waits_for_one_full_interval() -> None:
    """The keepalive cadence is `heartbeat_s`, measured, not "roughly soon".

    A fixed observation window cannot see this: `sleep(0.2); assert sent == []`
    passes for any cadence longer than the window, so a heartbeat that fires
    every 0.3 s (or every 10 s) instead of 30 s stays green — a bug that floods
    the socket or starves the NAT. Measuring the *first* beat against the
    configured interval closes it without a wall-clock race in the other
    direction: on a loaded box the beat arrives *later*, which the `>=` still
    accepts, so the test can only go red when the product is early.
    """

    async def scenario() -> None:
        interval = 0.4
        stats = WatchStats()
        stream = SimpleNamespace(seq=0, watch_stats=stats)
        sent: list[dict[str, Any]] = []

        class Sender:
            async def send(self, item: dict[str, Any]) -> None:
                sent.append(item)

        loop = asyncio.get_running_loop()
        task = asyncio.create_task(_heartbeat(_state(stream, heartbeat_s=interval), Sender()))
        try:
            started = loop.time()
            await _wait_until(lambda: len(sent) == 1)
            waited = loop.time() - started
            assert waited >= interval * 0.9, (
                f"the first beat arrived after {waited:.3f}s, before the {interval}s interval"
            )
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
            # file shows up, then let the merge window drain.  Bounded attempts,
            # not a deadline: the point is "it arrives", not "it arrives in N ms".
            for _ in range(50):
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


def test_five_thousand_writes_stay_bounded(tmp_path) -> None:
    """5,000 real writes: at most `per_second` per admission window, all accounted.

    The assertion is a *count*, not a duration. `watch_workspace` takes an
    injectable clock (that seam exists so tests can drive the merge/quiet windows
    without sleeping), so the number of admission windows is a counter this test
    advances — one `clock.advance()` per round — and the limiter may publish at
    most `per_second` events per window.

    What this replaces measured the box rather than the watcher: `write_seconds`
    is how fast *this machine* writes 5,000 files (≈0.5 s idle, 2–5 s at load
    280), and `20 * (write_seconds + 2.5) + 10` only holds as long as the drain
    after the writes stays inside the +2.5 s of budget, while the drain itself
    always spends the fixed 3 s sleep plus one `drain()` window — a margin of
    about one window of events. `write_seconds < 15` was pure disk speed. That is
    the failure T1034 reported from the full-suite run: red under load, green
    when the same file ran alone (T1051).

    The real filesystem writes are kept on purpose: the point of 5,000 is that a
    real FSEvents/inotify burst cannot flood `file.changed` nor lose a change
    silently *inside the watcher*: every entry the coalescer ingests is either
    published or counted in `dropped_total` (`published + dropped == noted_total`,
    exact after shutdown `drain()`).

    T1296: that invariant cannot be stated as `published + dropped >= 5000`.
    Those 5,000 writes are files on disk; they are not a guarantee that the OS
    watcher delivers 5,000 distinct paths to Python. Under load macOS FSEvents
    replaces a slice of the burst with a `MustScanSubDirs` rescan notice, notify
    maps it to `EventKind::Other`, and watchfiles drops that event in Rust
    (`raw-event=Other event.kind=Other no change detected`) before the watcher
    sees any path — the one full-repo gate failure showed 40 published + 4,928
    dropped = 4,968 over 601 windows (T1296 log). Nothing in `Coalescer` can
    count what it never received, and faking those as dropped would be a lie.
    The accounting assertion is therefore exact over `WatchStats.noted_total`
    (what the watcher actually ingested), while the 5,000 real writes still
    exercise the bound, the burst and path uniqueness.
    """
    window_step = watcher.MERGE_WINDOW_S + 0.05

    async def scenario() -> tuple[Recorder, int]:
        workspace = tmp_path / "ws"
        (workspace / "src").mkdir(parents=True)
        recorder = Recorder()
        clock = Clock()  # frozen: nothing is due until the test opens a window
        stop = asyncio.Event()
        task = asyncio.create_task(
            watch_workspace(workspace, recorder, stop_event=stop, clock=clock)
        )
        windows = 0
        try:
            await asyncio.sleep(0.4)  # let FSEvents/inotify attach

            def work() -> None:
                for index in range(5000):
                    (workspace / "src" / f"f{index:05d}.txt").write_text(str(index))

            await asyncio.to_thread(work)
            # The clock stands still while the writes land, so the coalescer can
            # only release what the test lets it release. Open one window per
            # round and stop once every write has been published or dropped.
            stats = recorder.watch_stats
            for _ in range(600):
                if len(recorder.changed) + stats.dropped_total >= 5000:
                    break
                clock.advance(window_step)
                windows += 1
                await asyncio.sleep(0.06)  # one TICK_S: let a flush_due run
        finally:
            stop.set()
            await asyncio.wait_for(task, 15)
            windows += 1  # shutdown `drain()` is one more admission window
        return recorder, windows

    recorder, windows = asyncio.run(scenario())
    stats = recorder.watch_stats
    changed = len(recorder.changed)
    print(
        f"\n5,000 writes -> {changed} file.changed over {windows} window(s), "
        f"{stats.dropped_total} dropped"
    )
    assert changed > 0, "a 5,000-file burst must publish something"
    # Structure: one admission window admits at most `per_second` events, however
    # long the writes took on this machine.
    assert changed <= watcher.MAX_EVENTS_PER_SECOND * windows, (changed, windows)
    # Every entry the watcher ingested is either published or counted as dropped:
    # exact, not `>= 5000` — see the docstring (FSEvents may drop paths before
    # watchfiles ever yields them; T1296).
    assert stats.noted_total > 0, stats
    assert changed + stats.dropped_total == stats.noted_total, (
        changed,
        stats.dropped_total,
        stats.noted_total,
    )
    # No duplicates: each path appears at most once.
    paths = [event["data"]["path"] for event in recorder.changed]
    assert len(paths) == len(set(paths)), "duplicate paths escaped the 1 s merge"


def test_five_thousand_notes_are_cut_to_twenty_per_window() -> None:
    """The limiter at 5,000 scale, with no clock and no filesystem involved.

    This is the per-window bound the burst test above relies on, measured where
    it is exact: 5,000 distinct paths that all come due in the same window can
    publish at most `per_second` events; the other 4,980 are counted as dropped;
    the limiter's admission bookkeeping stays `per_second` long instead of
    growing with the burst.

    The spacing check this replaces timed publish *stamps*: two batches admitted
    one whisker over a second apart in coalescer time (flush start) can land a
    whisker *under* a second apart on the wall clock (publish), so a busy box saw
    40 events in one measured second and went red. Counting admissions per
    window has no such gap — the window is the coalescer's own unit.
    """
    recorder, clock, stats = Recorder(), Clock(), WatchStats()
    coal = _coalescer(recorder, clock, stats)

    for index in range(5000):
        coal.note(f"f{index:05d}.txt", "modified")

    clock.advance(watcher.MERGE_WINDOW_S)
    assert asyncio.run(coal.flush_due()) == 5000  # every path came due

    per_second = watcher.MAX_EVENTS_PER_SECOND
    assert len(recorder.changed) == per_second
    assert stats.dropped_total == 5000 - per_second
    assert stats.noted_total == 5000
    assert len(recorder.changed) + stats.dropped_total == stats.noted_total
    # Bounded state: the limiter remembers `per_second` admissions, not 5,000.
    assert len(coal.recent) == per_second
    assert coal.pending == {}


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
