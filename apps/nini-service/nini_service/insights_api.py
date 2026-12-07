"""``GET /api/insights/context`` — which budget trimmed the transcript, aggregated.

Why this exists
---------------
``message.completed`` now carries ``extra["context"]`` (see
:func:`nini_core.context.assemble_context`): how many stored messages were sent,
how many were dropped by the **count window** vs the **char budget**, and a
``trigger`` naming the one that fired. The Web board asks one question of that
data — *when the prompt cache misses, which budget is to blame?* — and this
module answers it from the persisted event log in one read-only pass:

* ``cached_ratio`` — ``cached_tokens / input_tokens`` per step (the provider's
  own cache hit), weighted plus p50/p90, because a mean hides the bimodal
  "either the prefix held or it did not" distribution;
* ``non_cached_tokens`` — what a cache miss actually cost, summed and its median
  per turn;
* ``triggers`` — how many steps were trimmed by the window, the char budget,
  both, neither, or carry no ``context`` at all (pre-instrumentation rows);
* ``context_health`` — how often the pinned history floor left the fetch page,
  how often the fetch was widened, how many rows the first page held, and how
  many steps moved the request prefix. Pre-telemetry rows are excluded from the
  denominators; the ``triggers`` buckets are unchanged;
* ``series`` / ``sessions`` — the same numbers per UTC day and per session, so
  the board can plot a trend and point at the worst offenders.

Imported history (``sessions.source IS NOT NULL`` — opencode's ``oc_…`` rows)
is **not** mixed in: those rows have no ``context`` payload and their cache
semantics belong to another client, and one 2 870-step import was enough to wash
out every native session on a real daemon. The dropped steps are reported as
``excluded_imported`` so the board can say what it left out.

Everything is read-only: no table is created, no index is added, no row is
written. Percentiles are computed in Python (``statistics``); SQL only returns
the per-step numbers it can extract from the JSON payloads.
"""

from __future__ import annotations

import logging
import sqlite3
import statistics
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from typing import Any

import aiosqlite
from fastapi import APIRouter, Request

from nini_service.errors import unprocessable
from nini_service.models import iso, now

log = logging.getLogger("nini_service.insights")

router = APIRouter(prefix="/api")

#: Capability string in ``/api/info.capabilities``. Declared only by a runtime
#: whose event log this daemon can actually read (never in adapter mode: the
#: events live on the far side of the adapter, so the numbers would be a lie).
INSIGHTS_CONTEXT = "insights.context"

DAYS_MIN, DAYS_MAX, DAYS_DEFAULT = 1, 90, 7
LIMIT_MIN, LIMIT_MAX, LIMIT_DEFAULT = 1, 200, 50

#: The four values :func:`nini_core.context.trim_trigger` can produce. Anything
#: else — a missing ``context`` block (pre-instrumentation data), a missing
#: ``trigger``, or a value written by a newer core — is counted as ``unknown``
#: instead of crashing the reader.
KNOWN_TRIGGERS = ("none", "message_count", "char_count", "both")
TRIGGER_BUCKETS = (*KNOWN_TRIGGERS, "unknown")

_STEPS_SQL = """
SELECT session, seq, ts,
       json_extract(data, '$.usage.input_tokens')  AS input_tokens,
       json_extract(data, '$.usage.cached_tokens') AS cached_tokens,
       json_extract(data, '$.context.trigger')     AS trigger,
       json_extract(data, '$.context.window_moved') AS window_moved,
       json_extract(data, '$.context.floor_lost')   AS floor_lost,
       json_extract(data, '$.context.refetched')    AS refetched,
       json_extract(data, '$.context.rows_fetched') AS rows_fetched
  FROM events
 WHERE type = 'message.completed'
   AND ts >= ?
   AND json_valid(data)
   AND json_extract(data, '$.usage') IS NOT NULL
   AND COALESCE(json_extract(data, '$.usage_scope'), '') <> 'turn'
"""

_TURNS_SQL = """
SELECT session, seq FROM events
 WHERE type = 'turn.finished' AND ts >= ?
 ORDER BY seq ASC
"""

#: Sessions that came from an import, not from this daemon. `source` is the
#: provenance column (`nini_core/store.py`: "`source` stays NULL for local
#: rows"), set by the opencode importer on every session it upserts
#: (`import_upsert(..., source='opencode')`) and copied verbatim by
#: `nini_core.migrate`. Testing the column beats guessing from the id: the
#: `oc_` prefix is an importer convention, while `source` is the documented
#: meaning, and it keeps working for the next importer too.
_IMPORTED_SQL = "SELECT id FROM sessions WHERE source IS NOT NULL"


# ----------------------------------------------------------------- data source
def event_db_path(runtime: Any, settings: Any) -> Path | None:
    """The sqlite file holding this daemon's ``events`` table, or ``None``.

    Core keeps events in its own store database; the stub keeps them in the
    service event log. An adapter owns its events remotely — there is no local
    file that could answer this endpoint honestly.
    """
    if getattr(runtime, "kind", "") == "adapter":
        return None
    store = getattr(runtime, "store", None)
    for candidate in (getattr(store, "path", None), getattr(runtime, "db_path", None)):
        if candidate:
            return Path(candidate)
    return Path(settings.local_db_path)


def insights_available(runtime: Any) -> bool:
    """Whether ``/api/info`` should advertise the endpoint for this runtime."""
    return getattr(runtime, "kind", "") != "adapter"


@asynccontextmanager
async def _reader(runtime: Any, settings: Any) -> AsyncIterator[aiosqlite.Connection | None]:
    """A read-only handle on the event log (``None`` when there is nothing to read).

    Core's ``store.db`` connection is reused as-is — opening a second handle on a
    WAL database of a live writer is avoidable work. The stub/local log is read
    through a ``mode=ro`` URI so this endpoint can never write to it.
    """
    path = event_db_path(runtime, settings)
    if path is None:
        yield None
        return
    try:
        connection = getattr(getattr(runtime, "store", None), "db", None)
    except Exception:  # noqa: BLE001 - an unopened store is "no data", not a 500
        connection = None
    if connection is not None:
        yield connection
        return
    if not path.exists():
        yield None
        return
    try:
        connection = await aiosqlite.connect(f"file:{path}?mode=ro", uri=True)
    except (sqlite3.Error, OSError) as exc:
        log.warning("insights: cannot open %s read-only (%s); reporting no data", path, exc)
        yield None
        return
    try:
        yield connection
    finally:
        await connection.close()


async def _fetch(connection: aiosqlite.Connection | None, sql: str, args: tuple) -> list[Any]:
    if connection is None:
        return []
    try:
        cursor = await connection.execute(sql, args)
        rows = await cursor.fetchall()
    except sqlite3.OperationalError as exc:
        # No `events` table yet (a fresh home), or a database written by a
        # different implementation: treat as "no data" — an empty board, not a 500.
        log.info("insights: event log not queryable (%s)", exc)
        return []
    return list(rows)


async def _imported_session_ids(connection: aiosqlite.Connection | None) -> set[str]:
    """Ids of sessions that came from an import (``source IS NOT NULL``).

    A stub/local event database has no ``sessions`` table (or an older one
    without the provenance column): ``_fetch`` swallows the ``OperationalError``,
    which reads as "nothing was imported here" — exactly right for that file.
    """
    return {str(row[0]) for row in await _fetch(connection, _IMPORTED_SQL, ())}


async def _session_titles(
    connection: aiosqlite.Connection | None, runtime: Any, session_ids: list[str]
) -> dict[str, str]:
    """Titles for the session cards; a missing table falls back to the runtime."""
    if not session_ids:
        return {}
    placeholders = ",".join("?" for _ in session_ids)
    rows = await _fetch(
        connection,
        f"SELECT id, title FROM sessions WHERE id IN ({placeholders})",
        tuple(session_ids),
    )
    titles = {str(row[0]): str(row[1] or "") for row in rows}
    missing = [session_id for session_id in session_ids if session_id not in titles]
    if not missing:
        return titles
    try:
        sessions = await runtime.list_sessions(limit=LIMIT_MAX)
    except Exception:  # noqa: BLE001 - titles are decoration, never a failure
        return titles
    for session in sessions:
        session_id = getattr(session, "id", None) or (
            session.get("id") if isinstance(session, dict) else None
        )
        if not session_id or session_id not in missing:
            continue
        title = getattr(session, "title", None) or (
            session.get("title") if isinstance(session, dict) else None
        )
        titles[str(session_id)] = str(title or "")
    return titles


# -------------------------------------------------------------------- statistics
def _percentile(values: list[float], fraction: float) -> float:
    """The ``fraction``-th percentile (0..1) with linear interpolation.

    ``statistics.quantiles`` is used for the general case; n == 1 has no cut
    points, so the single value is returned as-is.
    """
    if not values:
        return 0.0
    if len(values) == 1:
        return float(values[0])
    cuts = statistics.quantiles([float(value) for value in values], n=100, method="inclusive")
    index = max(0, min(len(cuts) - 1, round(fraction * 100) - 1))
    return float(cuts[index])


def _ratio(cached: int, input_tokens: int) -> float:
    if input_tokens <= 0:
        return 0.0
    return max(0.0, min(float(cached) / float(input_tokens), 1.0))


def _zero_triggers() -> dict[str, int]:
    return dict.fromkeys(TRIGGER_BUCKETS, 0)


def _bucket(raw: Any) -> str:
    return raw if raw in KNOWN_TRIGGERS else "unknown"


def _round(value: float) -> float:
    return round(float(value), 4)


class _Step:
    """One measured ``message.completed`` row (already normalised)."""

    __slots__ = (
        "session",
        "seq",
        "date",
        "input_tokens",
        "cached_tokens",
        "trigger",
        "window_moved",
        "floor_lost",
        "refetched",
        "rows_fetched",
    )

    def __init__(self, row: Any) -> None:
        self.session = str(row[0] or "")
        self.seq = int(row[1] or 0)
        self.date = str(row[2] or "")[:10]
        self.input_tokens = max(int(row[3] or 0), 0)
        cached = max(int(row[4] or 0), 0)
        # A provider that reports more cached than input is reporting nonsense;
        # clamping keeps a single row from pushing a ratio above 100 %.
        self.cached_tokens = min(cached, self.input_tokens)
        self.trigger = _bucket(row[5])
        # Health fields are `None` for events written before they existed; the
        # aggregator excludes those from the denominators instead of counting
        # them as `False` / `0` (which would bend the ratios). Rows handed in by
        # tests may predate the extra SELECT columns, so length is checked.
        self.window_moved = row[6] if len(row) > 6 else None
        self.floor_lost = row[7] if len(row) > 7 else None
        self.refetched = row[8] if len(row) > 8 else None
        self.rows_fetched = row[9] if len(row) > 9 else None

    @property
    def measured(self) -> bool:
        return self.input_tokens > 0

    @property
    def non_cached(self) -> int:
        return self.input_tokens - self.cached_tokens


def _aggregate(
    *,
    steps: list[_Step],
    boundaries: dict[str, list[int]],
    titles: dict[str, str],
    excluded_imported: int,
    window_days: int,
    limit: int,
    generated_at: str,
) -> dict[str, Any]:
    """Fold per-step rows into the response body (pure; no I/O)."""
    total_steps = len(steps)
    measured = [step for step in steps if step.measured]

    triggers = _zero_triggers()
    for step in steps:
        triggers[step.trigger] += 1

    # -- context health ----------------------------------------------------
    # Only steps that actually carry the field feed each denominator: events
    # written before the telemetry existed have `None` here and must not be
    # counted as "healthy" (that would dilute the signal to zero).
    moved_values = [step.window_moved for step in steps if step.window_moved is not None]
    floor_values = [step.floor_lost for step in steps if step.floor_lost is not None]
    refetched_values = [step.refetched for step in steps if step.refetched is not None]
    fetched_values = [int(step.rows_fetched) for step in steps if step.rows_fetched is not None]
    context_health = {
        "window_moved_steps": sum(1 for value in moved_values if int(value) != 0),
        "floor_lost_steps": sum(1 for value in floor_values if int(value) != 0),
        "refetched_steps": sum(1 for value in refetched_values if int(value) != 0),
        "avg_rows_fetched": _round(sum(fetched_values) / len(fetched_values))
        if fetched_values
        else 0.0,
    }

    # -- overall ratios ----------------------------------------------------
    total_input = sum(step.input_tokens for step in measured)
    total_cached = sum(step.cached_tokens for step in measured)
    ratios = [_ratio(step.cached_tokens, step.input_tokens) for step in measured]
    non_cached_total = sum(step.non_cached for step in measured)

    # -- non-cached per turn (a turn may span several steps) ---------------
    turn_totals: list[int] = []
    by_session: dict[str, list[_Step]] = {}
    for step in steps:
        by_session.setdefault(step.session, []).append(step)
    for session_id, session_steps in by_session.items():
        session_steps.sort(key=lambda item: item.seq)
        marks = boundaries.get(session_id) or []
        cursor = 0
        running = 0
        # `count` keeps a boundary with no steps on its side (an aborted turn)
        # from adding a 0 to the median.
        count = 0
        for step in session_steps:
            while cursor < len(marks) and marks[cursor] < step.seq:
                if count:
                    turn_totals.append(running)
                running = 0
                count = 0
                cursor += 1
            running += step.non_cached
            count += 1
        if count:
            turn_totals.append(running)

    # -- per UTC day -------------------------------------------------------
    days: dict[str, list[_Step]] = {}
    for step in steps:
        days.setdefault(step.date, []).append(step)
    series = []
    for date in sorted(days):
        day_steps = days[date]
        day_measured = [step for step in day_steps if step.measured]
        day_input = sum(step.input_tokens for step in day_measured)
        day_cached = sum(step.cached_tokens for step in day_measured)
        day_triggers = _zero_triggers()
        for step in day_steps:
            day_triggers[step.trigger] += 1
        series.append(
            {
                "date": date,
                "steps": len(day_steps),
                "cached_ratio": _round(_ratio(day_cached, day_input)),
                "non_cached": sum(step.non_cached for step in day_measured),
                "triggers": day_triggers,
            }
        )

    # -- per session (worst cache miss first) ------------------------------
    sessions = []
    for session_id, session_steps in by_session.items():
        session_input = sum(step.input_tokens for step in session_steps)
        session_cached = sum(step.cached_tokens for step in session_steps)
        session_triggers = {key: 0 for key in TRIGGER_BUCKETS}
        for step in session_steps:
            session_triggers[step.trigger] += 1
        sessions.append(
            {
                "id": session_id,
                "title": titles.get(session_id, ""),
                "steps": len(session_steps),
                "cached_ratio": _round(_ratio(session_cached, session_input)),
                "non_cached": sum(step.non_cached for step in session_steps),
                # Only the triggers that actually happened: a card reads
                # `triggers.char_count` and must not print "none: 0".
                "triggers": {key: count for key, count in session_triggers.items() if count},
            }
        )
    sessions.sort(key=lambda item: (-item["non_cached"], -item["steps"], item["id"]))
    sessions = sessions[:limit]

    return {
        "window_days": window_days,
        "generated_at": generated_at,
        "steps": {"total": total_steps, "measured": len(measured)},
        # Steps dropped because their session is imported history. Exposed so
        # the board says "2870 steps of opencode history are not in here"
        # instead of silently reporting a number that does not add up.
        "excluded_imported": excluded_imported,
        "cached_ratio": {
            "weighted": _round(_ratio(total_cached, total_input)),
            "p50": _round(_percentile(ratios, 0.50)),
            "p90": _round(_percentile(ratios, 0.90)),
        },
        "non_cached_tokens": {
            "total": non_cached_total,
            "per_turn_p50": int(_percentile([float(value) for value in turn_totals], 0.50)),
        },
        "triggers": triggers,
        "context_health": context_health,
        "series": series,
        "sessions": sessions,
    }


async def build_report(runtime: Any, settings: Any, *, days: int, limit: int) -> dict[str, Any]:
    """Read the event log and fold it into the ``/api/insights/context`` body.

    Imported history (``sessions.source`` set — today that is opencode's
    ``oc_…`` sessions) is filtered out before folding: it has no ``context``
    payload and its cache numbers come from a different client, so mixing it in
    drowned the native sessions the board exists for. The dropped step count
    survives as ``excluded_imported``.
    """
    at = now()
    since = iso(at - timedelta(days=days))
    async with _reader(runtime, settings) as connection:
        rows = await _fetch(connection, _STEPS_SQL, (since,))
        boundaries: dict[str, list[int]] = {}
        for turn in await _fetch(connection, _TURNS_SQL, (since,)):
            boundaries.setdefault(str(turn[0] or ""), []).append(int(turn[1] or 0))
        imported = await _imported_session_ids(connection)
        steps: list[_Step] = []
        excluded_imported = 0
        for row in rows:
            step = _Step(row)
            if step.session in imported:
                excluded_imported += 1
                continue
            steps.append(step)
        # Titles only for the sessions that can actually make the cut, ranked
        # with the same key `_aggregate` sorts by (a tie at the cut must not
        # leave a card without its title).
        ranked: dict[str, list[int]] = {}
        for step in steps:
            entry = ranked.setdefault(step.session, [0, 0])
            entry[0] += step.non_cached
            entry[1] += 1
        top_ids = [
            session_id
            for session_id, _ in sorted(
                ranked.items(), key=lambda item: (-item[1][0], -item[1][1], item[0])
            )[:limit]
        ]
        titles = await _session_titles(connection, runtime, top_ids)

    return _aggregate(
        steps=steps,
        boundaries=boundaries,
        titles=titles,
        excluded_imported=excluded_imported,
        window_days=days,
        limit=limit,
        generated_at=iso(at),
    )


# --------------------------------------------------------------- mid-turn delivery
# Design §9 answers four questions about mid-turn delivery from the same event
# log the context board reads: did the user actually steer instead of queueing
# (``steer_used``), how often did the 90 s steer timeout give up
# (``steer_timeout``), did the context window evict a steer the model had read
# (``steer_evict``), and how often was a live turn broken (``break``). Counts
# are reported next to the rates so a rate can always be re-derived by hand.
#
# Every rate carries ``insufficient`` instead of pretending "0 of 3" is a rate:
# under :data:`DELIVERY_MIN_SAMPLE` denominator events the value is withheld and
# the board prints 「数据不足（样本 n）」. That three-state rule is §9's, not an
# invention here — a 1-steer week reading "100 %" is worse than no number.

#: Below this many samples a rate is withheld (`insufficient: true`).
DELIVERY_MIN_SAMPLE = 20
#: `steers_evicted / turn.steered` above this means `budget.messages` and the
#: real steer volume disagree (§7.6): the warning the board must show.
EVICT_WARN_RATIO = 0.03

#: The five reasons `turn.steer_dropped` can carry (`Agent._settle_steers`
#: passes ``no_boundary`` / ``timeout`` / ``aborted`` / ``failed``, and a user
#: withdrawal is ``user``). Anything else is a newer core: it still feeds the
#: denominators, it just has no bucket of its own.
DROP_REASONS = ("timeout", "no_boundary", "aborted", "failed", "user")

#: Event types folded into `/api/insights/delivery`. A single pass, so the
#: counts and the rates are guaranteed to describe the same rows.
DELIVERY_EVENTS = (
    "turn.steered",
    "turn.steer_dropped",
    "turn.finished",
    "turn.broken",
    "turn.break_failed",
    "turn.started",
    "prompt.queued",
)

_DELIVERY_SQL = f"""
SELECT type,
       json_extract(data, '$.reason')          AS reason,
       json_extract(data, '$.steers_evicted')  AS steers_evicted,
       json_extract(data, '$.step')            AS step,
       json_extract(data, '$.submitted_step')  AS submitted_step
  FROM events
 WHERE ts >= ?
   AND json_valid(data)
   AND type IN ({", ".join("?" for _ in DELIVERY_EVENTS)})
"""


def _as_int(value: Any) -> int:
    """A JSON number from ``json_extract``, tolerant of strings and ``null``.

    A hand-edited row or a newer core writing ``"3"`` must not turn a metrics
    read into a 500 — the counter is decoration for a rate that is already
    guarded by the three-state rule.
    """
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def _three_state(numerator: int, denominator: int) -> dict[str, Any]:
    """One rate plus the evidence needed to read it (design §9 three-state rule).

    * ``denominator == 0``  → no events at all: ``value: null``, ``sample: 0``;
    * ``denominator < 20``  → too few to read: ``value: null``, ``sample: n``;
    * otherwise             → ``value`` in ``0..1`` and ``sample: n``.

    ``insufficient: true`` always means "do not print a percentage", which is
    why ``value`` is ``null`` rather than 0 — the two are different claims.
    """
    if denominator <= 0:
        return {"value": None, "insufficient": True, "sample": 0}
    if denominator < DELIVERY_MIN_SAMPLE:
        return {"value": None, "insufficient": True, "sample": denominator}
    return {
        "value": _round(numerator / denominator),
        "insufficient": False,
        "sample": denominator,
    }


def _delivery_aggregate(rows: list[Any], *, window_days: int, generated_at: str) -> dict[str, Any]:
    """Fold the delivery event rows into the response body (pure; no I/O)."""
    dropped: dict[str, int] = dict.fromkeys(DROP_REASONS, 0)
    dropped_total = 0
    steered = queued_busy = broken = break_failed = turns = 0
    evicted_total = 0
    lags: list[float] = []

    for row in rows:
        kind = str(row[0] or "")
        if kind == "turn.steered":
            steered += 1
            step, submitted = row[3], row[4]
            if step is not None and submitted is not None:
                # §9: `step - submitted_step` is a **step count**, never
                # seconds. A negative value can only come from a future core
                # (the two fields are stamped inside one turn); it is clamped
                # so one bad row cannot drag p50 below zero, and it still
                # counts as a sample.
                lags.append(float(max(0, _as_int(step) - _as_int(submitted))))
        elif kind == "turn.steer_dropped":
            dropped_total += 1
            reason = str(row[1] or "")
            if reason in dropped:
                dropped[reason] += 1
        elif kind == "turn.finished":
            evicted_total += _as_int(row[2])
        elif kind == "turn.broken":
            broken += 1
        elif kind == "turn.break_failed":
            break_failed += 1
        elif kind == "turn.started":
            turns += 1
        elif kind == "prompt.queued":
            # §9 / P1-3: a prompt that had to wait is the counterfactual to a
            # steer — the user wanted in, but delivery had no boundary to use.
            queued_busy += 1

    # §9 denominators, verbatim:
    #   steer_used    = steered / (steered + queued_busy)
    #   steer_timeout = dropped(timeout) / (steered + all dropped)
    #   steer_evict   = sum(steers_evicted) / steered
    #   break         = broken / turn.started
    steer_used = _three_state(steered, steered + queued_busy)
    steer_timeout = _three_state(dropped["timeout"], steered + dropped_total)
    steer_evict = _three_state(evicted_total, steered)
    break_rate = _three_state(broken, turns)

    return {
        "generated_at": generated_at,
        "window_days": window_days,
        "counts": {
            "steered": steered,
            "dropped": dropped,
            "broken": broken,
            "break_failed": break_failed,
            "evicted_total": evicted_total,
            "queued_busy": queued_busy,
            "turns": turns,
        },
        "rates": {
            "steer_used": steer_used,
            "steer_timeout": steer_timeout,
            "steer_evict": steer_evict,
            "break": break_rate,
        },
        "step_lag": {
            "p50": _round(_percentile(lags, 0.50)) if lags else None,
            "p95": _round(_percentile(lags, 0.95)) if lags else None,
            "samples": len(lags),
        },
        "flags": {
            # The warn is only meaningful once the rate itself is readable: a
            # single evicted steer in a 1-steer week is 100 % and says nothing.
            "steer_evict_over_budget": bool(
                steer_evict["value"] is not None and steer_evict["value"] > EVICT_WARN_RATIO
            ),
            "steer_evict_threshold": EVICT_WARN_RATIO,
        },
    }


async def build_delivery_report(runtime: Any, settings: Any, *, days: int) -> dict[str, Any]:
    """Read the event log and fold it into the ``/api/insights/delivery`` body.

    Imported opencode history needs no filter here: the importer writes
    sessions/messages/parts, never ``turn.*`` or ``prompt.queued`` events, so
    imported rows cannot reach these denominators.
    """
    at = now()
    since = iso(at - timedelta(days=days))
    async with _reader(runtime, settings) as connection:
        rows = await _fetch(connection, _DELIVERY_SQL, (since, *DELIVERY_EVENTS))
    return _delivery_aggregate(rows, window_days=days, generated_at=iso(at))


# ----------------------------------------------------------------------- route
@router.get("/insights/delivery")
async def insights_delivery(request: Request, days: int = DAYS_DEFAULT):
    """``GET /api/insights/delivery?days=7`` — read-only mid-turn delivery board.

    * ``days`` — 1..90 (422 otherwise), the window over ``events.ts``.

    A brand-new home (no ``events`` table, or no delivery events in the window)
    is not an error: every counter is 0 and every rate is ``insufficient`` with
    ``sample: 0``, which the board renders as 「还没有中途投递数据」.
    """
    if not DAYS_MIN <= days <= DAYS_MAX:
        raise unprocessable(f"days must be between {DAYS_MIN} and {DAYS_MAX}")
    runtime = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise unprocessable("no runtime is attached to this daemon")
    return await build_delivery_report(runtime, request.app.state.settings, days=days)


@router.get("/insights/context")
async def insights_context(request: Request, days: int = DAYS_DEFAULT, limit: int = LIMIT_DEFAULT):
    """``GET /api/insights/context?days=7&limit=50`` — read-only aggregate.

    * ``days``  — 1..90 (422 otherwise), the window over ``events.ts``;
    * ``limit`` — 1..200 (422 otherwise), how many sessions to return.

    An empty (or not yet created) event log is not an error: the body is all
    zeros with an empty ``series``, exactly like a quiet week.
    """
    if not DAYS_MIN <= days <= DAYS_MAX:
        raise unprocessable(f"days must be between {DAYS_MIN} and {DAYS_MAX}")
    if not LIMIT_MIN <= limit <= LIMIT_MAX:
        raise unprocessable(f"limit must be between {LIMIT_MIN} and {LIMIT_MAX}")
    runtime = getattr(request.app.state, "runtime", None)
    if runtime is None:
        raise unprocessable("no runtime is attached to this daemon")
    return await build_report(runtime, request.app.state.settings, days=days, limit=limit)


__all__ = [
    "DELIVERY_MIN_SAMPLE",
    "EVICT_WARN_RATIO",
    "INSIGHTS_CONTEXT",
    "build_delivery_report",
    "build_report",
    "event_db_path",
    "insights_available",
    "router",
]
