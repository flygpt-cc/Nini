"""Routines: a prompt plus a cron plan, fired by the daemon itself (docs/ROUTINES.md).

The "always-on" half of this repo is a process that survives the terminal; a
routine is what makes it do something *without being asked at 08:00*. One row is
``{name, schedule, prompt, cwd?, model?, enabled}``:

* **schedule** is the 5-field cron subset in :mod:`nini_core.schedule`,
  interpreted on the **local wall clock** (``0 8 * * 1-5`` = 08:00 where the
  machine stands);
* **prompt** is sent as an ordinary host turn in a **new session** — a routine
  never reuses yesterday's context, and its session shows up in the normal
  list with title ``routine: <name>``;
* **last_fired_at** is durable (its own sqlite file, `settings.home /
  "routines.db"`), so a restart does not replay this morning's run. Every slot
  missed while the daemon was down is **coalesced into one** firing: the
  scheduler compares the *latest* scheduled minute at or before now with
  `last_fired_at`, so a three-day outage means one run, not three.

A new routine gets `last_fired_at = now` at creation: it starts at the next
scheduled slot and never backfills slots from before it existed. ``POST
/api/routines/{id}/run`` is the explicit "do it now" button and shares the same
firing path, so `last_session_id` / `last_error` mean the same thing either way.

routines are **host-only**. No `ROUTE_RULES` entry exists for `/api/routines`,
and an unmatched path is a deny for a guest (§43) — the host is the only caller
the allow-list carve-out lets through. That is deliberate: a routine is the
machine owner's standing instruction to spend the owner's model quota.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import uuid
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import aiosqlite
from fastapi import APIRouter, Request
from nini_core.schedule import Schedule, parse_schedule
from nini_core.workstation import TERMINAL_STATUSES
from pydantic import BaseModel

from nini_service.errors import ApiError, not_found, unprocessable
from nini_service.models import iso, now

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

#: How many routines one daemon keeps. A schedule fires on its own; a hundred of
#: them is already an unusually busy machine, and the cap keeps the tick loop
#: (one `list()` per tick) trivially cheap.
ROUTINES_LIMIT = 100
#: A prompt is an ordinary turn's text; the same 64 KiB ceiling favourites use.
PROMPT_MAX_BYTES = 64 * 1024
NAME_MAX = 80

_SCHEMA = """
CREATE TABLE IF NOT EXISTS routines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    schedule TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cwd TEXT,
    model TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_fired_at TEXT,
    last_session_id TEXT,
    last_error TEXT,
    acknowledged INTEGER NOT NULL DEFAULT 0,
    task_mode INTEGER NOT NULL DEFAULT 0,
    last_task_id TEXT
);
CREATE TABLE IF NOT EXISTS routine_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT NOT NULL,
    fired_at TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL,
    mode TEXT NOT NULL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS routine_runs_by_routine
    ON routine_runs (routine_id, id DESC);
"""

#: How many runs one routine keeps in its ledger. The ledger is a *notice*
#: outlet ("did my 08:00 run actually do anything?"), not an archive: the
#: session it names keeps the transcript, this only keeps the receipt.
RUNS_KEEP = 200
#: Default page for `GET /api/routines/{id}/runs`.
RUNS_PAGE = 50

_COLUMNS = (
    "id, name, schedule, prompt, cwd, model, enabled, created_at, updated_at, "
    "last_fired_at, last_session_id, last_error, acknowledged, task_mode, last_task_id"
)

#: `publish(action, routine_id, session_id)` — the app wires this to the event
#: stream so every client refreshes on its own; a test may pass `None`.
Publisher = Callable[[str, str | None, str | None], Awaitable[None]]


def _uuid() -> str:
    return f"rtn_{uuid.uuid4().hex[:12]}"


def _next_fire(schedule: str, at_local: datetime | None = None) -> str | None:
    """UTC ISO of the next slot, or `None` when the schedule never fires."""
    try:
        parsed = parse_schedule(schedule)
    except ValueError:
        return None
    try:
        moment = parsed.next_fire(at_local or datetime.now())
    except ValueError:
        return None
    return _stamp(moment)


def _wire(row: tuple[Any, ...]) -> dict[str, Any]:
    schedule = row[2]
    return {
        "id": row[0],
        "name": row[1],
        "schedule": schedule,
        "prompt": row[3],
        "cwd": row[4],
        "model": row[5],
        "enabled": bool(row[6]),
        "createdAt": row[7],
        "updatedAt": row[8],
        "lastFiredAt": row[9],
        "lastSessionId": row[10],
        "lastError": row[11],
        "acknowledged": bool(row[12]),
        "taskMode": bool(row[13]),
        "lastTaskId": row[14],
        "nextFireAt": _next_fire(schedule) if row[6] else None,
    }


def _wire_run(row: tuple[Any, ...]) -> dict[str, Any]:
    return {
        "id": row[0],
        "routineId": row[1],
        "firedAt": row[2],
        "sessionId": row[3],
        "status": row[4],
        "mode": row[5],
        "detail": row[6],
    }


def _optional(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


# ------------------------------------------------------------------ payloads
class RoutineIn(BaseModel):
    name: str
    schedule: str
    prompt: str
    cwd: str | None = None
    model: str | None = None
    enabled: bool = True
    #: `True` = "I know this fires while I am not watching, and every tool call
    #: it makes is approved for me". Required by `POST /api/routines`: without it
    #: the run is stuck at the first tool call, i.e. not a 24H routine at all.
    acknowledged: bool = False
    #: `True` = run each slot as an Agent Workstation Task (tracked delivery)
    #: instead of a fresh plain session. Falls back to the session path when the
    #: task orchestrator is unavailable or disabled.
    task_mode: bool = False


class RoutinePatch(BaseModel):
    """Every field optional; only the keys the client sent are touched."""

    name: str | None = None
    schedule: str | None = None
    prompt: str | None = None
    cwd: str | None = None
    model: str | None = None
    enabled: bool | None = None
    acknowledged: bool | None = None
    task_mode: bool | None = None


def _clean(value: dict[str, Any]) -> dict[str, Any]:
    """Validate one write into the store's row shape (``422`` on any violation)."""
    name = (value.get("name") or "").strip()
    if not name:
        raise unprocessable("name: a routine needs a name")
    if len(name) > NAME_MAX:
        raise unprocessable(f"name: must be at most {NAME_MAX} characters")
    try:
        parse_schedule(value.get("schedule") or "")
    except ValueError as exc:
        raise unprocessable(f"schedule: {exc}") from exc
    prompt = value.get("prompt") or ""
    if not prompt.strip():
        raise unprocessable("prompt: a routine needs a prompt")
    raw = prompt.encode("utf-8")
    if len(raw) > PROMPT_MAX_BYTES:
        raise ApiError(
            422,
            "routine_prompt_too_large",
            f"prompt: must be at most {PROMPT_MAX_BYTES} bytes of UTF-8",
            details={"limit": PROMPT_MAX_BYTES, "actual": len(raw)},
        )
    return {
        "name": name,
        # parse_schedule normalises whitespace; store what was validated.
        "schedule": " ".join((value.get("schedule") or "").split()),
        "prompt": prompt,
        "cwd": _optional(value.get("cwd")),
        "model": _optional(value.get("model")),
        "enabled": 1 if value.get("enabled", True) else 0,
        "acknowledged": 1 if value.get("acknowledged", False) else 0,
        "task_mode": 1 if value.get("task_mode", False) else 0,
    }


# --------------------------------------------------------------------- store
async def _migrate(conn: aiosqlite.Connection) -> None:
    """Add columns a pre-existing `routines.db` predates (`CREATE IF NOT EXISTS`
    does not touch an existing table). Idempotent, so it runs on every open."""
    async with conn.execute("PRAGMA table_info(routines)") as cur:
        have = {row[1] for row in await cur.fetchall()}
    if "acknowledged" not in have:
        await conn.execute(
            "ALTER TABLE routines ADD COLUMN acknowledged INTEGER NOT NULL DEFAULT 0"
        )
    if "task_mode" not in have:
        await conn.execute("ALTER TABLE routines ADD COLUMN task_mode INTEGER NOT NULL DEFAULT 0")
    if "last_task_id" not in have:
        await conn.execute("ALTER TABLE routines ADD COLUMN last_task_id TEXT")


class RoutineStore:
    """Routines in `settings.home / "routines.db"` (its own file, like favourites)."""

    def __init__(
        self,
        db_path: str | Path,
        *,
        limit: int = ROUTINES_LIMIT,
        clock: Callable[[], datetime] = now,
    ) -> None:
        self.db_path = Path(db_path)
        self.limit = int(limit)
        self.clock = clock
        self._conn: aiosqlite.Connection | None = None
        self._init_lock = asyncio.Lock()
        self._lock = asyncio.Lock()

    # --------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        async with self._init_lock:
            if self._conn is not None:
                return
            self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            conn = await aiosqlite.connect(self.db_path)
            try:
                await conn.executescript(_SCHEMA)
                await _migrate(conn)
                await conn.execute("PRAGMA journal_mode=WAL")
                await conn.commit()
            except BaseException:
                await conn.close()
                raise
            self._conn = conn
            self._conn.row_factory = aiosqlite.Row

    async def stop(self) -> None:
        async with self._init_lock:
            if self._conn is not None:
                await self._conn.close()
                self._conn = None

    async def _db(self) -> aiosqlite.Connection:
        await self.start()
        conn = self._conn
        if conn is None:  # pragma: no cover - start() either connects or raises
            raise RuntimeError("routine store is not started")
        return conn

    # ------------------------------------------------------------------- reads
    async def list(self, *, enabled_only: bool = False) -> list[dict[str, Any]]:
        where = " WHERE enabled = 1" if enabled_only else ""
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                f"SELECT {_COLUMNS} FROM routines{where} ORDER BY created_at, id"
            ) as cur:
                rows = await cur.fetchall()
        return [_wire(tuple(row)) for row in rows]

    async def count(self) -> int:
        async with self._lock:
            conn = await self._db()
            async with conn.execute("SELECT COUNT(*) FROM routines") as cur:
                row = await cur.fetchone()
        return int(row[0]) if row else 0

    async def get(self, routine_id: str) -> dict[str, Any] | None:
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                f"SELECT {_COLUMNS} FROM routines WHERE id = ?", (routine_id,)
            ) as cur:
                row = await cur.fetchone()
        return _wire(tuple(row)) if row else None

    # ------------------------------------------------------------------ writes
    async def create(self, cleaned: dict[str, Any]) -> dict[str, Any]:
        async with self._lock:
            conn = await self._db()
            if await self._count(conn) >= self.limit:
                raise ApiError(
                    409,
                    "routines_full",
                    f"at most {self.limit} routines are kept; delete one first",
                    details={"limit": self.limit},
                )
            stamp = _stamp(self.clock())
            routine_id = _uuid()
            await conn.execute(
                "INSERT INTO routines (id, name, schedule, prompt, cwd, model, enabled, "
                "created_at, updated_at, last_fired_at, acknowledged, task_mode) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    routine_id,
                    cleaned["name"],
                    cleaned["schedule"],
                    cleaned["prompt"],
                    cleaned["cwd"],
                    cleaned["model"],
                    cleaned["enabled"],
                    stamp,
                    stamp,
                    # Starts at the next slot: never backfills slots from before it existed.
                    stamp,
                    cleaned.get("acknowledged", 0),
                    cleaned.get("task_mode", 0),
                ),
            )
            await conn.commit()
        created = await self.get(routine_id)
        assert created is not None
        return created

    async def update(self, routine_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        """Apply only the supplied keys; an unknown id raises `not_found`."""
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                "SELECT name, schedule, prompt, cwd, model, enabled, acknowledged, task_mode "
                "FROM routines WHERE id = ?",
                (routine_id,),
            ) as cur:
                row = await cur.fetchone()
            if row is None:
                raise not_found(f"unknown routine {routine_id}")
            merged = {
                "name": row[0],
                "schedule": row[1],
                "prompt": row[2],
                "cwd": row[3],
                "model": row[4],
                "enabled": bool(row[5]),
                "acknowledged": bool(row[6]),
                "task_mode": bool(row[7]),
            }
            for key, value in patch.items():
                if key in merged:
                    merged[key] = value
            cleaned = _clean(merged)
            await conn.execute(
                "UPDATE routines SET name = ?, schedule = ?, prompt = ?, cwd = ?, model = ?, "
                "enabled = ?, acknowledged = ?, task_mode = ?, updated_at = ? WHERE id = ?",
                (
                    cleaned["name"],
                    cleaned["schedule"],
                    cleaned["prompt"],
                    cleaned["cwd"],
                    cleaned["model"],
                    cleaned["enabled"],
                    cleaned["acknowledged"],
                    cleaned["task_mode"],
                    _stamp(self.clock()),
                    routine_id,
                ),
            )
            await conn.commit()
        updated = await self.get(routine_id)
        assert updated is not None
        return updated

    async def delete(self, routine_id: str) -> bool:
        async with self._lock:
            conn = await self._db()
            cur = await conn.execute("DELETE FROM routines WHERE id = ?", (routine_id,))
            await conn.execute("DELETE FROM routine_runs WHERE routine_id = ?", (routine_id,))
            await conn.commit()
            removed = cur.rowcount > 0
            await cur.close()
        return removed

    async def mark_fired(
        self,
        routine_id: str,
        *,
        fired_at: str,
        session_id: str | None,
        error: str | None,
        task_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Record one attempt; `last_fired_at` moves even when the run failed.

        It has to: a failed run that left `last_fired_at` alone would be retried
        every tick forever against a broken cwd or model.
        """
        async with self._lock:
            conn = await self._db()
            await conn.execute(
                "UPDATE routines SET last_fired_at = ?, last_session_id = ?, last_error = ?, "
                "last_task_id = ? WHERE id = ?",
                (fired_at, session_id, error, task_id, routine_id),
            )
            await conn.commit()
        return await self.get(routine_id)

    async def record_run(
        self,
        routine_id: str,
        *,
        fired_at: str,
        session_id: str | None,
        status: str,
        mode: str,
        detail: str | None = None,
    ) -> dict[str, Any]:
        """Append one receipt to the routine's ledger and trim it to `RUNS_KEEP`."""
        async with self._lock:
            conn = await self._db()
            await conn.execute(
                "INSERT INTO routine_runs (routine_id, fired_at, session_id, status, mode, detail) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (routine_id, fired_at, session_id, status, mode, detail),
            )
            await conn.execute(
                "DELETE FROM routine_runs WHERE routine_id = ? AND id NOT IN "
                "(SELECT id FROM routine_runs WHERE routine_id = ? ORDER BY id DESC LIMIT ?)",
                (routine_id, routine_id, RUNS_KEEP),
            )
            await conn.commit()
        runs = await self.list_runs(routine_id, limit=1)
        return runs[0]

    async def list_runs(self, routine_id: str, *, limit: int = RUNS_PAGE) -> list[dict[str, Any]]:
        """Newest first — the ledger is read as "what happened lately"."""
        limit = max(1, min(int(limit), RUNS_KEEP))
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                "SELECT id, routine_id, fired_at, session_id, status, mode, detail "
                "FROM routine_runs WHERE routine_id = ? ORDER BY id DESC LIMIT ?",
                (routine_id, limit),
            ) as cur:
                rows = await cur.fetchall()
        return [_wire_run(tuple(row)) for row in rows]

    @staticmethod
    async def _count(conn: aiosqlite.Connection) -> int:
        async with conn.execute("SELECT COUNT(*) FROM routines") as cur:
            row = await cur.fetchone()
        return int(row[0]) if row else 0


# ----------------------------------------------------------------- scheduler
class RoutineScheduler:
    """Wakes on a timer, asks each enabled routine "is there a slot since last?".

    The loop is deliberately dumb: one `list()` per tick, one `prev_fire` per
    routine, and a run only when that slot is newer than `last_fired_at`. Any
    exception in a tick is logged and swallowed — a broken routine must not
    take the daemon (or the next routine) down with it.
    """

    def __init__(
        self,
        store: RoutineStore,
        runtime: Any,
        *,
        publish: Publisher | None = None,
        tick_s: float = 20.0,
        clock: Callable[[], datetime] = datetime.now,
        keepawake: Any | None = None,
        task_orchestrator: Any | None = None,
    ) -> None:
        self.store = store
        self.runtime = runtime
        self.publish = publish
        self.tick_s = tick_s
        # `keepawake.SleepGuard`: holds the OS sleep assertion while at least one
        # routine is enabled (docs/ROUTINES.md). None in tests that do not care.
        self.keepawake = keepawake
        # Agent Workstation `TaskOrchestrator` (or a double): when present and
        # enabled, a `taskMode` routine creates a Task per slot instead of a
        # fresh plain session. None keeps the pre-task behaviour.
        self.task_orchestrator = task_orchestrator
        self.clock = clock  # naive local wall clock, what the schedule reads
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()

    # --------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        if self._task is not None:
            return
        self._stopping.clear()
        self._task = asyncio.create_task(self._loop(), name="nini-routines")
        # The first tick is one `tick_s` away; if a routine is already enabled
        # the assertion must be held from boot, not 20 s later.
        await self._refresh_keepawake()

    async def stop(self) -> None:
        self._stopping.set()
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        # Nothing will fire once the loop is gone; do not keep the box awake.
        self._sync_keepawake(False)

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            try:
                await asyncio.wait_for(self._stopping.wait(), timeout=self.tick_s)
                return
            except TimeoutError:
                pass
            try:
                await self.tick()
            except Exception:  # noqa: BLE001 - one bad tick must not end the loop
                log.exception("routines: tick failed")

    # ---------------------------------------------------------------- keepawake
    async def _refresh_keepawake(self) -> None:
        if self.keepawake is None:
            return
        try:
            enabled = bool(await self.store.list(enabled_only=True))
        except Exception:  # noqa: BLE001 - a bad read must not stop the loop
            log.exception("routines: could not read enabled routines for the sleep assertion")
            return
        self._sync_keepawake(enabled)

    def _sync_keepawake(self, enabled: bool) -> None:
        if self.keepawake is None:
            return
        try:
            self.keepawake.sync(enabled)
        except Exception:  # noqa: BLE001 - same: never take the scheduler down
            log.exception("routines: sleep assertion sync failed")

    # ------------------------------------------------------------------- firing
    async def tick(self, now_local: datetime | None = None) -> list[dict[str, Any]]:
        """Fire every enabled routine whose latest slot is newer than its last run."""
        moment = now_local or self.clock()
        fired: list[dict[str, Any]] = []
        enabled = await self.store.list(enabled_only=True)
        self._sync_keepawake(bool(enabled))
        for routine in enabled:
            try:
                slot = _latest_slot(routine["schedule"], moment)
            except ValueError:
                continue
            if slot is None:
                continue
            last = _parse_stamp(routine.get("lastFiredAt"))
            if last is not None and slot <= last:
                continue
            result = await self.fire(routine["id"], fired_at=moment)
            if result is not None:
                fired.append(result)
        return fired

    async def fire(
        self, routine_id: str, *, fired_at: datetime | None = None
    ) -> dict[str, Any] | None:
        """Run one routine now: a **new session**, then either the supervised
        loop or the prompt as a plain turn.

        An acknowledged routine on a loop-capable runtime starts the same
        all-approvals loop `POST /api/sessions/{id}/loop` starts. That is the
        point of an unattended run: a plain turn parks at its first tool call
        waiting for an approval nobody is there to give. The acknowledgement is
        the one taken at create time; the loop also requires it, and
        `acknowledged=True` here only forwards that existing confirmation.

        A previous run whose loop is still `running` makes this slot *skip*
        rather than stack a second loop on top of it. Skipped or not, the slot
        is consumed (`last_fired_at` moves) so the tick loop does not retry it,
        and the skip is written to the run ledger.
        """
        routine = await self.store.get(routine_id)
        if routine is None:
            return None
        moment = fired_at or self.clock()
        stamp = _stamp(moment)
        if bool(routine.get("taskMode")) and self._task_ready():
            return await self._fire_task(routine, stamp)
        use_loop = bool(routine.get("acknowledged")) and _loop_capable(self.runtime)
        mode = "loop" if use_loop else "prompt"
        previous = routine.get("lastSessionId")
        if use_loop and previous and await self._loop_running(previous):
            await self.store.record_run(
                routine_id,
                fired_at=stamp,
                session_id=previous,
                status="skipped",
                mode=mode,
                detail=f"loop still running in {previous}",
            )
            updated = await self.store.mark_fired(
                routine_id, fired_at=stamp, session_id=previous, error=None
            )
            await self._notify("skipped", routine_id, previous)
            return updated
        try:
            session = await self.runtime.create_session(
                title=f"routine: {routine['name']}",
                cwd=routine.get("cwd"),
                model=routine.get("model"),
            )
            session_id = getattr(session, "id", None) or str(session)
            if use_loop:
                await self.runtime.start_loop(session_id, routine["prompt"], acknowledged=True)
            else:
                await self.runtime.prompt(session_id, routine["prompt"])
            updated = await self.store.mark_fired(
                routine_id,
                fired_at=stamp,
                session_id=session_id,
                error=None,
            )
            await self.store.record_run(
                routine_id,
                fired_at=stamp,
                session_id=session_id,
                status="ok",
                mode=mode,
            )
        except Exception as exc:  # noqa: BLE001 - a routine is never fatal
            log.warning("routines: %s failed", routine_id, exc_info=True)
            detail = f"{type(exc).__name__}: {exc}"[:500]
            updated = await self.store.mark_fired(
                routine_id,
                fired_at=stamp,
                session_id=None,
                error=detail,
            )
            await self.store.record_run(
                routine_id,
                fired_at=stamp,
                session_id=None,
                status="failed",
                mode=mode,
                detail=detail,
            )
            await self._notify("failed", routine_id, None)
            return updated
        await self._notify("fired", routine_id, updated.get("lastSessionId") if updated else None)
        return updated

    def _task_ready(self) -> bool:
        orchestrator = self.task_orchestrator
        if orchestrator is None:
            return False
        if not callable(getattr(orchestrator, "create_task", None)):
            return False
        config = getattr(orchestrator, "config", None)
        if config is None:
            return True
        return bool(getattr(config, "enabled", True))

    async def _task_in_flight(self, task_id: str) -> bool:
        """True when `task_id` exists and is not in a terminal status.

        A probe that cannot answer (or cannot find the task) counts as "not in
        flight": the fire must not be blocked by a broken orchestrator.
        """
        hook = getattr(self.task_orchestrator, "get_task", None)
        if not callable(hook):
            return False
        try:
            task = await hook(task_id)
        except Exception:  # noqa: BLE001 - never block firing on a probe failure
            return False
        if task is None:
            return False
        if isinstance(task, Mapping):
            status = task.get("status")
        else:
            status = getattr(task, "status", None)
        status_value = getattr(status, "value", status)
        if not status_value:
            return False
        return str(status_value) not in TERMINAL_STATUSES

    async def _fire_task(self, routine: dict[str, Any], stamp: str) -> dict[str, Any] | None:
        """Task-mode firing: one Agent Workstation Task per slot.

        A previous Task still in flight makes this slot *skip* (and still move
        `last_fired_at`), the same no-stacking rule the loop path follows. Any
        exception is recorded exactly like a session fire failure: never fatal.
        """
        orchestrator = self.task_orchestrator
        routine_id = routine["id"]
        previous = routine.get("lastTaskId")
        if previous and await self._task_in_flight(previous):
            await self.store.record_run(
                routine_id,
                fired_at=stamp,
                session_id=None,
                status="skipped",
                mode="task",
                detail=f"task still active in {previous}",
            )
            updated = await self.store.mark_fired(
                routine_id,
                fired_at=stamp,
                session_id=None,
                error=None,
                task_id=previous,
            )
            await self._notify("skipped", routine_id, None)
            return updated
        try:
            task = await orchestrator.create_task(
                goal=routine["prompt"],
                cwd=routine.get("cwd"),
                title=f"routine: {routine['name']}",
                owner="routine",
                auto_start=True,
            )
            task_id = getattr(task, "id", None)
            if not task_id and isinstance(task, Mapping):
                task_id = task.get("id")
            if not task_id:
                task_id = str(task)
            updated = await self.store.mark_fired(
                routine_id,
                fired_at=stamp,
                session_id=None,
                error=None,
                task_id=task_id,
            )
            await self.store.record_run(
                routine_id,
                fired_at=stamp,
                session_id=None,
                status="ok",
                mode="task",
                detail=f"task:{task_id}",
            )
        except Exception as exc:  # noqa: BLE001 - a routine is never fatal
            log.warning("routines: %s task-mode fire failed", routine_id, exc_info=True)
            detail = f"{type(exc).__name__}: {exc}"[:500]
            updated = await self.store.mark_fired(
                routine_id,
                fired_at=stamp,
                session_id=None,
                error=detail,
                task_id=None,
            )
            await self.store.record_run(
                routine_id,
                fired_at=stamp,
                session_id=None,
                status="failed",
                mode="task",
                detail=detail,
            )
            await self._notify("failed", routine_id, None)
            return updated
        await self._notify("fired", routine_id, None)
        return updated

    async def _loop_running(self, session_id: str) -> bool:
        """True when `session_id` still carries a `running` loop. A probe that
        cannot answer counts as "not running": the fire must not be blocked by
        a runtime that cannot report."""
        hook = getattr(self.runtime, "loop_status", None)
        if not callable(hook):
            return False
        with contextlib.suppress(Exception):
            state = await hook(session_id)
            return bool(state) and state.get("status") == "running"
        return False

    async def _notify(self, action: str, routine_id: str, session_id: str | None) -> None:
        if self.publish is None:
            return
        with contextlib.suppress(Exception):
            await self.publish(action, routine_id, session_id)


def _loop_capable(runtime: Any) -> bool:
    """True when the live runtime can really serve ``/loop``.

    The same probe `routes._supports_loop` runs, repeated here so this module
    never imports the router: a multi-agent router reports `loop_supported`
    from its connected agents, and only without such a hook does a callable
    `start_loop` decide. A bare double or a pure-ACP daemon is not loop-capable,
    and a routine must not claim a bypass the daemon cannot grant.
    """
    probe = getattr(runtime, "loop_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never blow up
            return False
    return callable(getattr(runtime, "start_loop", None))


def _stamp(moment: datetime) -> str:
    """A clock reading → the stored UTC ISO stamp.

    A naive reading is the **local wall clock** (what a cron schedule is read
    against, and what a test's fake clock returns); `iso()` would label it
    UTC and put `last_fired_at` eight hours into the future here, silently
    delaying every routine. `astimezone(UTC)` resolves a naive value as local
    time, which is the same rule `_latest_slot` uses on the slot itself.
    """
    return iso(moment.astimezone(UTC))


def _parse_stamp(value: str | None) -> datetime | None:
    """A stored UTC ISO stamp → aware datetime, or `None`."""
    if not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _latest_slot(schedule: str, moment_local: datetime) -> datetime | None:
    """The latest scheduled minute at or before ``moment_local``, as aware UTC.

    ``moment_local`` is the naive local wall clock (what the schedule reads); the
    naive slot is interpreted as local time before being converted, so a
    comparison against the stored UTC `last_fired_at` is an instant comparison.
    """
    parsed: Schedule = parse_schedule(schedule)
    slot = parsed.prev_fire(moment_local)
    if slot is None:
        return None
    return slot.astimezone().astimezone(UTC)


# -------------------------------------------------------------------- events
def publisher_for(stream: Any) -> Publisher:
    """`routines.changed` on a stream, skipping a stream that cannot publish.

    A daemon without a live stream (a test app, a bare double) must still serve
    the write, so the missing stream is silently skipped — the same rule
    `favorites_api._publish` follows. A publish that raises is logged, never
    propagated: an event must not fail the write that caused it.
    """

    async def publish(action: str, routine_id: str | None, session_id: str | None) -> None:
        if stream is None or not hasattr(stream, "publish"):
            return
        try:
            await stream.publish(
                "routines.changed",
                None,
                {"action": action, "id": routine_id, "sessionId": session_id},
            )
        except Exception:  # noqa: BLE001 - an event must never fail the write
            log.warning("could not publish routines.changed (%s)", action, exc_info=True)

    return publish


async def _publish(request: Request, action: str, routine_id: str | None) -> None:
    await publisher_for(getattr(request.app.state, "stream", None))(action, routine_id, None)


# -------------------------------------------------------------------- routes
@router.get("/routines")
async def list_routines(request: Request) -> dict[str, Any]:
    store: RoutineStore = request.app.state.routines
    items = await store.list()
    return {"items": items, "total": len(items)}


@router.post("/routines")
async def create_routine(request: Request, body: RoutineIn) -> dict[str, Any]:
    """Create a routine — but only after the one-time acknowledgement.

    A routine fires when nobody is watching, so an un-acknowledged one is not a
    24H routine at all: its first tool call parks forever waiting for an
    approval. The gate is here so the 422 names the field instead of letting a
    routine look armed while it can never finish.
    """
    store: RoutineStore = request.app.state.routines
    if not body.acknowledged:
        raise ApiError(
            422,
            "routine_acknowledgement_required",
            "acknowledged: must be true — a routine runs unsupervised and every "
            "tool call it makes is approved on your behalf",
            details={"field": "acknowledged"},
        )
    created = await store.create(_clean(body.model_dump()))
    await _publish(request, "created", created["id"])
    return {"ok": True, "routine": created}


@router.patch("/routines/{routine_id}")
async def update_routine(request: Request, routine_id: str, body: RoutinePatch) -> dict[str, Any]:
    store: RoutineStore = request.app.state.routines
    patch = {k: v for k, v in body.model_dump(exclude_unset=True).items() if v is not None}
    if not patch:
        existing = await store.get(routine_id)
        if existing is None:
            raise not_found(f"unknown routine {routine_id}")
        return {"ok": True, "routine": existing}
    updated = await store.update(routine_id, patch)
    await _publish(request, "updated", routine_id)
    return {"ok": True, "routine": updated}


@router.delete("/routines/{routine_id}")
async def delete_routine(request: Request, routine_id: str) -> dict[str, Any]:
    store: RoutineStore = request.app.state.routines
    removed = await store.delete(routine_id)
    if removed:
        await _publish(request, "deleted", routine_id)
    return {"ok": True, "removed": removed}


@router.post("/routines/{routine_id}/run")
async def run_routine(request: Request, routine_id: str) -> dict[str, Any]:
    """Fire one routine immediately — the explicit "do it now" button."""
    scheduler: RoutineScheduler = request.app.state.routine_scheduler
    fired = await scheduler.fire(routine_id, fired_at=datetime.now())
    if fired is None:
        raise not_found(f"unknown routine {routine_id}")
    # `fire()` already published `routines.changed` ("fired" or "failed").
    return {
        "ok": fired.get("lastError") is None,
        "routine": fired,
        "sessionId": fired.get("lastSessionId"),
        "error": fired.get("lastError"),
    }


@router.get("/routines/{routine_id}/runs")
async def list_routine_runs(
    request: Request, routine_id: str, limit: int = RUNS_PAGE
) -> dict[str, Any]:
    """The run ledger — the *notice* outlet.

    Answers 'did my 08:00 run do anything, and where is the session it opened'.
    """
    store: RoutineStore = request.app.state.routines
    if await store.get(routine_id) is None:
        raise not_found(f"unknown routine {routine_id}")
    runs = await store.list_runs(routine_id, limit=limit)
    return {"items": runs, "total": len(runs)}


def seconds_until_next_slot(schedule: str, *, at_local: datetime | None = None) -> float | None:
    """Diagnostics helper: seconds from now to the next slot (``None`` if never)."""
    moment = at_local or datetime.now()
    try:
        nxt = parse_schedule(schedule).next_fire(moment)
    except ValueError:
        return None
    return max(0.0, (nxt - moment).total_seconds())
