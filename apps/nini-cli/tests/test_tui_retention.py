"""TUI cache honours ``local_retention`` (the CLI has no on-disk transcript).

The TUI keeps transcripts **in memory only** — the daemon owns the stored
bodies — so its one cleanup path is the cache: `cache_size` (size bound) and,
now, `local_retention` (age bound). `permanent` disables the age rule; the size
bound still applies, exactly as the package keeps `maxBytes` under a permanent
retention.
"""

from __future__ import annotations

from typing import Any

from nini_cli.retention import RETENTION_MONTH_SECONDS
from nini_cli.tui.store import TuiStore

MONTH = RETENTION_MONTH_SECONDS


class Clock:
    def __init__(self, now: float = 1_000.0) -> None:
        self.now = now

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def snapshot(session_id: str) -> dict[str, Any]:
    return {
        "session": {"id": session_id, "title": session_id, "status": "idle"},
        "messages": [],
        "last_seq": 0,
    }


def open_session(store: TuiStore, session_id: str) -> None:
    store.load_snapshot(snapshot(session_id), session_id=session_id)


def test_a_transcript_older_than_the_retention_is_dropped_on_the_next_touch() -> None:
    clock = Clock()
    store = TuiStore(retention=6, clock=clock)
    open_session(store, "ses_old")
    assert store.has_transcript("ses_old")

    clock.advance(7 * MONTH)
    open_session(store, "ses_new")

    assert not store.has_transcript("ses_old"), "six-month-old transcript must be evicted"
    assert store.has_transcript("ses_new")
    assert store.cached_sessions() == ["ses_new"]


def test_a_transcript_inside_the_window_survives() -> None:
    clock = Clock()
    store = TuiStore(retention=6, clock=clock)
    open_session(store, "ses_a")
    clock.advance(5 * MONTH)
    open_session(store, "ses_b")
    assert store.has_transcript("ses_a")
    assert store.has_transcript("ses_b")


def test_purge_expired_is_the_named_purge_entry_point() -> None:
    clock = Clock()
    store = TuiStore(retention=3, clock=clock)
    open_session(store, "ses_a")
    clock.advance(4 * MONTH)
    assert store.purge_expired() == ["ses_a"]
    assert not store.has_transcript("ses_a")
    # Nothing left to expire: the next purge is a no-op.
    assert store.purge_expired() == []


def test_permanent_turns_the_age_rule_off() -> None:
    clock = Clock()
    store = TuiStore(retention="permanent", clock=clock)
    open_session(store, "ses_old")
    clock.advance(24 * MONTH)
    open_session(store, "ses_new")
    assert store.has_transcript("ses_old"), "permanent retention must not evict by age"
    assert store.has_transcript("ses_new")
    assert store.purge_expired() == []


def test_permanent_still_obeys_the_size_bound() -> None:
    clock = Clock()
    store = TuiStore(retention="permanent", cache_size=1, clock=clock)
    open_session(store, "ses_a")
    clock.advance(MONTH)
    open_session(store, "ses_b")
    assert not store.has_transcript("ses_a"), "cache_size is the size half of the bound"
    assert store.has_transcript("ses_b")


def test_default_retention_is_six_months() -> None:
    assert TuiStore().retention == 6


def test_a_rejected_value_falls_back_to_the_default() -> None:
    # `nini config set` refuses 2; a hand-built store must still land on a
    # documented value instead of disabling (or shortening) eviction.
    assert TuiStore(retention=2).retention == 6


def test_the_app_passes_the_config_value_to_the_store() -> None:
    from nini_cli.config import Config
    from nini_cli.tui.app import NiniTUIApp

    assert NiniTUIApp(config=Config(local_retention=12)).store.retention == 12
    assert NiniTUIApp(config=Config(local_retention="permanent")).store.retention == "permanent"
