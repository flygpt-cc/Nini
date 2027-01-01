"""SQLite store for the Nini Agent Workstation (infra.store-sqlite / task-store port).

The workstation tables live in the *existing* ``nini.db`` (or any sqlite path a
test hands in) and are created with ``CREATE TABLE IF NOT EXISTS`` — the legacy
session/message schema is never touched. All timestamps are ISO-8601 UTC
strings; every returned dict is snake_case (interface layers may re-case).

Invariants enforced at the database level:

* partial unique index ``task_runs(task_id) WHERE status IN ('running','verifying')``
  — at most one active run per task (:class:`ActiveRunConflict`);
* partial unique index ``task_verifications(task_id, attempt, scope) WHERE
  final = 1 AND scope = 'task_verify'`` — one final task_verify row per attempt
  (:class:`FinalVerificationConflict`); ``scope='merge_gate'`` rows are
  unconstrained evidence only;
* :meth:`WorkstationStore.transition` validates the state machine and writes the
  task row + ``task_audit`` + ``task_event_outbox`` in ONE sqlite transaction;
* :meth:`WorkstationStore.account_usage` accumulates the task-level budget
  ledger in one transaction;
* ``task_audit`` is append-only and long-lived; ``task_event_outbox`` is a
  bounded transport buffer (see :meth:`WorkstationStore.prune_outbox`).

A single connection guarded by an ``asyncio.Lock`` serialises concurrent
callers; writes use ``BEGIN IMMEDIATE``/``COMMIT`` (WAL + busy_timeout).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import sqlite3
from collections.abc import AsyncIterator, Iterable, Mapping, Sequence
from dataclasses import fields as dataclass_fields
from datetime import timedelta
from pathlib import Path
from typing import Any

import aiosqlite

from .models import (
    AuditRecord,
    OutboxEvent,
    RoleDecision,
    Task,
    TaskArtifact,
    TaskRun,
    TaskVerification,
    WorktreeRecord,
    iso_now,
    new_id,
    to_iso,
    utc_now,
)
from .state import (
    RUN_STATUSES,
    assert_transition,
    phase_for_status,
    status_value,
)

# --- table names / tunables ------------------------------------------------

TASKS = "tasks"
TASK_RUNS = "task_runs"
TASK_ARTIFACTS = "task_artifacts"
TASK_VERIFICATIONS = "task_verifications"
TASK_WORKTREES = "task_worktrees"
ROLE_DECISIONS = "role_decisions"
TASK_AUDIT = "task_audit"
TASK_EVENT_OUTBOX = "task_event_outbox"

#: the 8 workstation tables (self-checked by :meth:`WorkstationStore.all_tables`).
WORKSTATION_TABLES: tuple[str, ...] = (
    TASKS,
    TASK_RUNS,
    TASK_ARTIFACTS,
    TASK_VERIFICATIONS,
    TASK_WORKTREES,
    ROLE_DECISIONS,
    TASK_AUDIT,
    TASK_EVENT_OUTBOX,
)

BUSY_TIMEOUT_MS = 5000
#: unpublished outbox rows kept per task when overflow pruning kicks in.
RESYNC_KEEP_PER_TASK = 50
VERIFICATION_SCOPES: frozenset[str] = frozenset({"task_verify", "merge_gate"})
VERIFICATION_VERDICTS: frozenset[str] = frozenset({"pass", "fail", "error"})

SCHEMA_STATEMENTS: tuple[str, ...] = (
    f"""
    CREATE TABLE IF NOT EXISTS {TASKS} (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL DEFAULT '',
        cwd TEXT,
        base_ref TEXT,
        delivery_mode TEXT NOT NULL DEFAULT 'workspace',
        workspace_strategy TEXT NOT NULL DEFAULT 'shared',
        acceptance_json TEXT,
        contract_version INTEGER NOT NULL DEFAULT 0,
        contract_hash TEXT,
        contract_approved_by TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        blocked_from TEXT,
        phase TEXT NOT NULL DEFAULT 'plan',
        budget_json TEXT,
        budget_used_json TEXT,
        total_tokens_used INTEGER NOT NULL DEFAULT 0,
        active_ms_used INTEGER NOT NULL DEFAULT 0,
        tool_ms_used INTEGER NOT NULL DEFAULT 0,
        roles_json TEXT,
        isolation TEXT NOT NULL DEFAULT 'shared',
        owner TEXT,
        resync_required INTEGER NOT NULL DEFAULT 0,
        resync_required_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        reverted_at TEXT,
        revert_reason TEXT
    )
    """,
    f"""
    CREATE TABLE IF NOT EXISTS {TASK_RUNS} (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        parent_run_id TEXT,
        session_id TEXT,
        phase TEXT,
        role TEXT,
        model_ref TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        stop_reason TEXT,
        summary TEXT,
        error TEXT,
        tokens_in INTEGER NOT NULL DEFAULT 0,
        tokens_out INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        active_ms INTEGER NOT NULL DEFAULT 0,
        tool_ms INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        finished_at TEXT
    )
    """,
    f"""
    CREATE UNIQUE INDEX IF NOT EXISTS uq_task_runs_active
        ON {TASK_RUNS}(task_id) WHERE status IN ('running', 'verifying')
    """,
    f"CREATE INDEX IF NOT EXISTS idx_task_runs_task ON {TASK_RUNS}(task_id, attempt)",
    f"""
    CREATE TABLE IF NOT EXISTS {TASK_ARTIFACTS} (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT,
        kind TEXT NOT NULL DEFAULT 'evidence',
        retention TEXT NOT NULL DEFAULT 'evidence',
        path TEXT,
        sha256 TEXT,
        bytes INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT,
        created_at TEXT NOT NULL
    )
    """,
    f"CREATE INDEX IF NOT EXISTS idx_task_artifacts_task ON {TASK_ARTIFACTS}(task_id, created_at)",
    f"""
    CREATE TABLE IF NOT EXISTS {TASK_VERIFICATIONS} (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        contract_version INTEGER NOT NULL DEFAULT 0,
        contract_hash TEXT,
        verified_tree_sha TEXT,
        verified_patch_sha256 TEXT,
        base_sha TEXT,
        scope TEXT NOT NULL DEFAULT 'task_verify',
        executor_run_id TEXT,
        verifier_session_id TEXT,
        verifier_run_id TEXT,
        verdict TEXT NOT NULL,
        final INTEGER NOT NULL DEFAULT 0,
        checks_json TEXT,
        evidence_json TEXT,
        failure_class TEXT,
        summary TEXT,
        created_at TEXT NOT NULL
    )
    """,
    f"""
    CREATE UNIQUE INDEX IF NOT EXISTS uq_task_verifications_final
        ON {TASK_VERIFICATIONS}(task_id, attempt, scope)
        WHERE final = 1 AND scope = 'task_verify'
    """,
    f"CREATE INDEX IF NOT EXISTS idx_task_verifications_task "
    f"ON {TASK_VERIFICATIONS}(task_id, attempt)",
    f"""
    CREATE TABLE IF NOT EXISTS {TASK_WORKTREES} (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        session_id TEXT,
        role TEXT NOT NULL DEFAULT 'task',
        repo_root TEXT,
        path TEXT,
        branch TEXT,
        base_sha TEXT,
        head_sha TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        retained_until TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT
    )
    """,
    f"CREATE INDEX IF NOT EXISTS idx_task_worktrees_task ON {TASK_WORKTREES}(task_id)",
    f"""
    CREATE TABLE IF NOT EXISTS {ROLE_DECISIONS} (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        run_id TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        phase TEXT NOT NULL DEFAULT 'execute',
        from_role TEXT,
        chosen_role TEXT NOT NULL DEFAULT 'execute',
        model_ref TEXT,
        reason TEXT,
        budget_json TEXT,
        created_at TEXT NOT NULL
    )
    """,
    f"CREATE INDEX IF NOT EXISTS idx_role_decisions_task ON {ROLE_DECISIONS}(task_id, created_at)",
    f"""
    CREATE TABLE IF NOT EXISTS {TASK_AUDIT} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        attempt INTEGER,
        type TEXT NOT NULL,
        payload_json TEXT,
        actor TEXT NOT NULL DEFAULT 'system',
        ts TEXT NOT NULL
    )
    """,
    f"CREATE INDEX IF NOT EXISTS idx_task_audit_task ON {TASK_AUDIT}(task_id, id)",
    f"""
    CREATE TABLE IF NOT EXISTS {TASK_EVENT_OUTBOX} (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT,
        ts TEXT NOT NULL,
        published_at TEXT
    )
    """,
    f"CREATE INDEX IF NOT EXISTS idx_task_event_outbox_task "
    f"ON {TASK_EVENT_OUTBOX}(task_id, seq)",
    f"CREATE INDEX IF NOT EXISTS idx_task_event_outbox_unpublished "
    f"ON {TASK_EVENT_OUTBOX}(published_at) WHERE published_at IS NULL",
)

_TRANSITION_EVENTS: dict[str, str] = {
    "passed": "task.passed",
    "failed": "task.failed",
    "needs_human": "task.needs_human",
    "reverted": "task.reverted",
    "cancelled": "task.cancelled",
    "awaiting_merge": "task.awaiting_merge",
}


# --- errors -----------------------------------------------------------------


class WorkstationStoreError(RuntimeError):
    """Base class for store-level invariant failures."""


class ActiveRunConflict(WorkstationStoreError):
    """A task already has a run in ``running`` / ``verifying`` status."""


class FinalVerificationConflict(WorkstationStoreError):
    """A final ``task_verify`` verification already exists for the attempt."""


class TaskNotFound(LookupError):
    """The referenced task id does not exist."""


class RunNotFound(LookupError):
    """The referenced run id does not exist."""


# --- field maps -------------------------------------------------------------

TASK_FIELDS: frozenset[str] = frozenset(f.name for f in dataclass_fields(Task))
RUN_FIELDS: frozenset[str] = frozenset(f.name for f in dataclass_fields(TaskRun))
ARTIFACT_FIELDS: frozenset[str] = frozenset(f.name for f in dataclass_fields(TaskArtifact))
VERIFICATION_FIELDS: frozenset[str] = frozenset(
    f.name for f in dataclass_fields(TaskVerification)
)
ROLE_FIELDS: frozenset[str] = frozenset(f.name for f in dataclass_fields(RoleDecision))
WORKTREE_FIELDS: frozenset[str] = frozenset(f.name for f in dataclass_fields(WorktreeRecord))

_TASK_JSON_COLUMNS: dict[str, str] = {
    "acceptance": "acceptance_json",
    "budget": "budget_json",
    "budget_used": "budget_used_json",
    "roles": "roles_json",
}
_ARTIFACT_JSON_COLUMNS: dict[str, str] = {"meta": "meta_json"}
_VERIFICATION_JSON_COLUMNS: dict[str, str] = {
    "checks": "checks_json",
    "evidence": "evidence_json",
}
_ROLE_JSON_COLUMNS: dict[str, str] = {"budget": "budget_json"}


# --- json / record helpers --------------------------------------------------


def _json_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, default=str)


def _json_load(raw: Any, default: Any = None) -> Any:
    if raw is None:
        return default
    if isinstance(raw, (dict, list, bool, int, float)):
        return raw
    text = str(raw)
    if not text.strip():
        return default
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


def _merge_record(
    record_cls: type[Any], record: Any, overrides: Mapping[str, Any]
) -> dict[str, Any]:
    base: dict[str, Any] = {}
    if record is not None:
        if isinstance(record, record_cls):
            base = record.to_dict()
        elif isinstance(record, Mapping):
            base = dict(record)
        else:
            raise TypeError(
                f"expected {record_cls.__name__} or mapping, got {type(record).__name__}"
            )
    base.update(overrides)
    try:
        obj = record_cls(**base)
    except TypeError as exc:
        raise ValueError(f"invalid {record_cls.__name__} fields: {exc}") from exc
    return obj.to_dict()


def _encode_fields(
    data: Mapping[str, Any],
    json_columns: Mapping[str, str],
    valid_fields: frozenset[str],
    bool_fields: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in data.items():
        if key in json_columns:
            out[json_columns[key]] = _json_text(value)
        elif key in bool_fields:
            out[key] = 1 if value else 0
        elif key in valid_fields:
            out[key] = value
        else:
            raise ValueError(f"unknown field: {key!r}")
    return out


def _task_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {name: row.get(name) for name in TASK_FIELDS}
    out["acceptance"] = _json_load(row.get("acceptance_json"), None)
    out["budget"] = _json_load(row.get("budget_json"), {}) or {}
    out["budget_used"] = _json_load(row.get("budget_used_json"), {}) or {}
    out["roles"] = _json_load(row.get("roles_json"), {}) or {}
    out["resync_required"] = bool(row.get("resync_required"))
    out["contract_version"] = int(row.get("contract_version") or 0)
    out["total_tokens_used"] = int(row.get("total_tokens_used") or 0)
    out["active_ms_used"] = int(row.get("active_ms_used") or 0)
    out["tool_ms_used"] = int(row.get("tool_ms_used") or 0)
    return out


def _simple_from_row(row: Mapping[str, Any], valid_fields: frozenset[str]) -> dict[str, Any]:
    return {name: row.get(name) for name in valid_fields}


def _run_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    out = _simple_from_row(row, RUN_FIELDS)
    out["attempt"] = int(row.get("attempt") or 0)
    for key in (
        "tokens_in",
        "tokens_out",
        "cached_tokens",
        "reasoning_tokens",
        "active_ms",
        "tool_ms",
    ):
        out[key] = int(row.get(key) or 0)
    return out


def _artifact_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    out = _simple_from_row(row, ARTIFACT_FIELDS)
    out["meta"] = _json_load(row.get("meta_json"), {}) or {}
    out["bytes"] = int(row.get("bytes") or 0)
    return out


def _verification_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    out = _simple_from_row(row, VERIFICATION_FIELDS)
    out["checks"] = _json_load(row.get("checks_json"), []) or []
    out["evidence"] = _json_load(row.get("evidence_json"), {}) or {}
    out["attempt"] = int(row.get("attempt") or 0)
    out["contract_version"] = int(row.get("contract_version") or 0)
    out["final"] = bool(row.get("final"))
    return out


def _role_decision_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    out = _simple_from_row(row, ROLE_FIELDS)
    out["budget"] = _json_load(row.get("budget_json"), {}) or {}
    out["attempt"] = int(row.get("attempt") or 0)
    return out


def _worktree_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return _simple_from_row(row, WORKTREE_FIELDS)


def _audit_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": int(row["id"]) if row.get("id") is not None else None,
        "task_id": row.get("task_id"),
        "attempt": row.get("attempt"),
        "type": row.get("type"),
        "payload": _json_load(row.get("payload_json"), {}) or {},
        "actor": row.get("actor"),
        "ts": row.get("ts"),
    }


def _outbox_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "seq": int(row["seq"]) if row.get("seq") is not None else None,
        "task_id": row.get("task_id"),
        "type": row.get("type"),
        "payload": _json_load(row.get("payload_json"), {}) or {},
        "ts": row.get("ts"),
        "published_at": row.get("published_at"),
    }


def _run_status(value: Any) -> str:
    target = str(value or "").strip().lower()
    if target not in RUN_STATUSES:
        raise ValueError(f"unknown run status: {value!r}")
    return target


# --- low-level SQL helpers --------------------------------------------------


async def _fetchall(
    db: aiosqlite.Connection, sql: str, params: Sequence[Any] = ()
) -> list[dict[str, Any]]:
    cursor = await db.execute(sql, list(params))
    rows = await cursor.fetchall()
    await cursor.close()
    return [dict(row) for row in rows]


async def _fetchone(
    db: aiosqlite.Connection, sql: str, params: Sequence[Any] = ()
) -> dict[str, Any] | None:
    cursor = await db.execute(sql, list(params))
    row = await cursor.fetchone()
    await cursor.close()
    return dict(row) if row is not None else None


async def _execute(db: aiosqlite.Connection, sql: str, params: Sequence[Any] = ()) -> int:
    cursor = await db.execute(sql, list(params))
    count = cursor.rowcount if cursor.rowcount is not None else 0
    await cursor.close()
    return int(count)


async def _insert(db: aiosqlite.Connection, sql: str, params: Sequence[Any] = ()) -> int:
    cursor = await db.execute(sql, list(params))
    lastrowid = cursor.lastrowid
    await cursor.close()
    return int(lastrowid or 0)


async def _insert_row(
    db: aiosqlite.Connection, table: str, encoded: Mapping[str, Any]
) -> int:
    columns = list(encoded.keys())
    placeholders = ", ".join("?" for _ in columns)
    sql = f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({placeholders})"
    cursor = await db.execute(sql, [encoded[c] for c in columns])
    lastrowid = cursor.lastrowid
    await cursor.close()
    return int(lastrowid or 0)


def _chunks(values: Sequence[Any], size: int) -> Iterable[Sequence[Any]]:
    for start in range(0, len(values), size):
        yield values[start : start + size]


class WorkstationStore:
    """Async SQLite store for the workstation domain tables."""

    def __init__(self, db_path: str | Path) -> None:
        self.path = Path(db_path)
        self._db: aiosqlite.Connection | None = None
        self._lock = asyncio.Lock()

    # -- lifecycle ----------------------------------------------------------

    async def open(self) -> None:
        if self._db is not None:
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        db = await aiosqlite.connect(str(self.path), isolation_level=None)
        try:
            db.row_factory = aiosqlite.Row
            await db.execute("PRAGMA journal_mode=WAL")
            await db.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
            await db.execute("PRAGMA foreign_keys=OFF")
            await db.execute("BEGIN IMMEDIATE")
            try:
                for statement in SCHEMA_STATEMENTS:
                    await db.execute(statement)
            except BaseException:
                with contextlib.suppress(Exception):
                    await db.execute("ROLLBACK")
                raise
            await db.execute("COMMIT")
        except BaseException:
            await db.close()
            raise
        self._db = db

    async def close(self) -> None:
        db = self._db
        self._db = None
        if db is not None:
            await db.close()

    async def __aenter__(self) -> WorkstationStore:
        await self.open()
        return self

    async def __aexit__(self, *exc_info: Any) -> None:
        await self.close()

    def _require_db(self) -> aiosqlite.Connection:
        if self._db is None:
            raise RuntimeError("WorkstationStore is not open; call await store.open() first")
        return self._db

    @contextlib.asynccontextmanager
    async def _tx(self) -> AsyncIterator[aiosqlite.Connection]:
        db = self._require_db()
        async with self._lock:
            await db.execute("BEGIN IMMEDIATE")
            try:
                yield db
            except BaseException:
                with contextlib.suppress(Exception):
                    await db.execute("ROLLBACK")
                raise
            else:
                await db.execute("COMMIT")

    @contextlib.asynccontextmanager
    async def _read(self) -> AsyncIterator[aiosqlite.Connection]:
        db = self._require_db()
        async with self._lock:
            yield db

    async def _ensure_task(self, db: aiosqlite.Connection, task_id: str) -> None:
        row = await _fetchone(db, f"SELECT id FROM {TASKS} WHERE id = ?", (task_id,))
        if row is None:
            raise TaskNotFound(f"task not found: {task_id}")

    # -- schema self-check --------------------------------------------------

    async def all_tables(self) -> list[str]:
        """Return the sorted workstation tables present; raise if any is missing."""
        async with self._read() as db:
            rows = await _fetchall(db, "SELECT name FROM sqlite_master WHERE type = 'table'")
        existing = {str(row["name"]) for row in rows}
        missing = [name for name in WORKSTATION_TABLES if name not in existing]
        if missing:
            raise WorkstationStoreError(f"missing workstation tables: {missing}")
        return sorted(WORKSTATION_TABLES)

    # -- tasks --------------------------------------------------------------

    async def create_task(
        self,
        task: Task | Mapping[str, Any] | None = None,
        *,
        actor: str = "system",
        **overrides: Any,
    ) -> dict[str, Any]:
        data = _merge_record(Task, task, overrides)
        if not data.get("id"):
            data["id"] = new_id("tsk")
        data["id"] = str(data["id"])
        status = status_value(data.get("status") or "pending")
        data["status"] = status
        if not data.get("phase"):
            data["phase"] = phase_for_status(status) or "plan"
        now = iso_now()
        data["created_at"] = data.get("created_at") or now
        data["updated_at"] = data.get("updated_at") or now
        encoded = _encode_fields(
            data,
            _TASK_JSON_COLUMNS,
            TASK_FIELDS,
            bool_fields=frozenset({"resync_required"}),
        )
        payload = {
            "task_id": data["id"],
            "title": data.get("title") or "",
            "status": status,
            "phase": data.get("phase"),
            "delivery_mode": data.get("delivery_mode"),
            "project_id": data.get("project_id"),
            "cwd": data.get("cwd"),
        }
        try:
            async with self._tx() as db:
                await _insert_row(db, TASKS, encoded)
                await self._append_audit(
                    db, data["id"], "task.created", payload, actor=actor, ts=now
                )
                await self._append_outbox(db, data["id"], "task.created", payload, ts=now)
        except sqlite3.IntegrityError as exc:
            raise WorkstationStoreError(f"task already exists: {data['id']}") from exc
        return await self.get_task(data["id"])  # type: ignore[return-value]

    async def get_task(self, task_id: str) -> dict[str, Any] | None:
        async with self._read() as db:
            row = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
        return _task_from_row(row) if row is not None else None

    async def list_tasks(
        self,
        status: str | Iterable[str] | None = None,
        *,
        project_id: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if status is not None:
            if isinstance(status, str):
                clauses.append("status = ?")
                params.append(status_value(status))
            else:
                values = [status_value(item) for item in status]
                if values:
                    placeholders = ", ".join("?" for _ in values)
                    clauses.append(f"status IN ({placeholders})")
                    params.extend(values)
        if project_id is not None:
            clauses.append("project_id = ?")
            params.append(project_id)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT * FROM {TASKS}{where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"
        params.extend([int(limit), int(offset)])
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_task_from_row(row) for row in rows]

    async def update_task(self, task_id: str, **fields: Any) -> dict[str, Any] | None:
        """Update plain task fields (never ``status`` — use :meth:`transition`)."""
        if "status" in fields:
            raise ValueError("update_task() cannot change status; use transition()")
        forbidden = {"id", "created_at"} & set(fields)
        if forbidden:
            raise ValueError(f"update_task() cannot change fields: {sorted(forbidden)}")
        fields.pop("updated_at", None)
        unknown = sorted(set(fields) - TASK_FIELDS)
        if unknown:
            raise ValueError(f"unknown task field(s): {unknown}")
        now = iso_now()
        fields["updated_at"] = now
        encoded = _encode_fields(
            fields,
            _TASK_JSON_COLUMNS,
            TASK_FIELDS,
            bool_fields=frozenset({"resync_required"}),
        )
        sets = ", ".join(f"{column} = ?" for column in encoded)
        async with self._tx() as db:
            exists = await _fetchone(db, f"SELECT id FROM {TASKS} WHERE id = ?", (task_id,))
            if exists is None:
                return None
            await _execute(
                db,
                f"UPDATE {TASKS} SET {sets} WHERE id = ?",
                [*encoded.values(), task_id],
            )
            row = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
        return _task_from_row(row) if row is not None else None

    async def transition(
        self,
        task_id: str,
        to: str,
        reason: str | None = None,
        **fields: Any,
    ) -> dict[str, Any]:
        """Validate + apply a state transition, writing audit and outbox atomically.

        Extra keyword arguments:

        * ``actor`` (str, default ``"system"``), ``attempt`` (int|null, audit only),
          ``audit_type`` / ``event_type`` (override the emitted event type),
          ``payload`` (dict merged into the audit payload), ``blocked_from``
          (override for ``needs_human``; cleared on any other target);
        * any other keyword must be a writable :class:`Task` field (``phase``,
          ``contract_version``, ``contract_hash``, ``contract_approved_by``,
          ``revert_reason`` ...).

        Returns ``{"task": {...}, "audit": {...}, "outbox": {...}}``.
        Raises :class:`InvalidTransition` for a disallowed edge,
        :class:`TaskNotFound` for a missing task.
        """
        actor = str(fields.pop("actor", "system"))
        audit_type = fields.pop("audit_type", None) or fields.pop("event_type", None)
        extra_payload = fields.pop("payload", None)
        attempt = fields.pop("attempt", None)
        blocked_override = fields.pop("blocked_from", None)
        immutable = {"id", "status", "created_at", "updated_at"}
        bad = sorted(set(fields) & immutable)
        if bad:
            raise ValueError(f"transition() cannot set fields: {bad}")
        unknown = sorted(set(fields) - TASK_FIELDS)
        if unknown:
            raise ValueError(f"unknown task field(s): {unknown}")

        async with self._tx() as db:
            row = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
            if row is None:
                raise TaskNotFound(f"task not found: {task_id}")
            current = _task_from_row(row)
            src = status_value(current["status"])
            dst = assert_transition(src, to, reason=reason)
            now = iso_now()
            updates: dict[str, Any] = dict(fields)
            updates["status"] = dst
            updates["updated_at"] = now
            if dst == "needs_human":
                updates["blocked_from"] = blocked_override or src
            elif blocked_override is not None:
                updates["blocked_from"] = blocked_override
            else:
                updates["blocked_from"] = None
            if "phase" not in updates:
                mapped = phase_for_status(dst)
                if mapped is not None:
                    updates["phase"] = mapped
            if dst in {"passed", "failed", "cancelled"}:
                updates.setdefault("finished_at", now)
            elif dst == "reverted":
                updates.setdefault("finished_at", now)
                updates["reverted_at"] = updates.get("reverted_at") or now
                if not updates.get("revert_reason"):
                    updates["revert_reason"] = reason
            else:
                updates["finished_at"] = None

            encoded = _encode_fields(
                updates,
                _TASK_JSON_COLUMNS,
                TASK_FIELDS,
                bool_fields=frozenset({"resync_required"}),
            )
            sets = ", ".join(f"{column} = ?" for column in encoded)
            await _execute(
                db,
                f"UPDATE {TASKS} SET {sets} WHERE id = ?",
                [*encoded.values(), task_id],
            )

            changed_fields = sorted(fields.keys())
            audit_payload: dict[str, Any] = {
                "task_id": task_id,
                "from": src,
                "to": dst,
                "status": dst,
                "reason": reason,
                "blocked_from": updates.get("blocked_from"),
                "phase": updates.get("phase"),
                "fields": changed_fields,
            }
            if isinstance(extra_payload, Mapping):
                audit_payload.update(dict(extra_payload))
            event_type = str(audit_type or _TRANSITION_EVENTS.get(dst, "task.transitioned"))
            audit = await self._append_audit(
                db, task_id, event_type, audit_payload, attempt=attempt, actor=actor, ts=now
            )
            outbox_payload = {
                "task_id": task_id,
                "from": src,
                "to": dst,
                "status": dst,
                "reason": reason,
                "blocked_from": updates.get("blocked_from"),
                "phase": updates.get("phase"),
                "fields": changed_fields,
            }
            if attempt is not None:
                outbox_payload["attempt"] = attempt
            outbox = await self._append_outbox(db, task_id, event_type, outbox_payload, ts=now)
            updated_row = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
            task_dict = _task_from_row(updated_row) if updated_row is not None else None
        return {"task": task_dict, "audit": audit, "outbox": outbox}

    # -- runs ---------------------------------------------------------------

    async def add_run(
        self, run: TaskRun | Mapping[str, Any] | None = None, **overrides: Any
    ) -> dict[str, Any]:
        data = _merge_record(TaskRun, run, overrides)
        task_id = str(data.get("task_id") or "")
        if not task_id:
            raise ValueError("run.task_id is required")
        if not data.get("id"):
            data["id"] = new_id("run")
        data["id"] = str(data["id"])
        data["task_id"] = task_id
        data["status"] = _run_status(data.get("status") or "running")
        data["started_at"] = data.get("started_at") or iso_now()
        data["attempt"] = int(data.get("attempt") or 1)
        for key in (
            "tokens_in",
            "tokens_out",
            "cached_tokens",
            "reasoning_tokens",
            "active_ms",
            "tool_ms",
        ):
            data[key] = int(data.get(key) or 0)
        encoded = _encode_fields(data, {}, RUN_FIELDS)
        try:
            async with self._tx() as db:
                await self._ensure_task(db, task_id)
                await _insert_row(db, TASK_RUNS, encoded)
        except sqlite3.IntegrityError as exc:
            raise ActiveRunConflict(
                f"task {task_id} already has an active run ({data['status']}): {exc}"
            ) from exc
        return await self.get_run(data["id"])  # type: ignore[return-value]

    async def get_run(self, run_id: str) -> dict[str, Any] | None:
        async with self._read() as db:
            row = await _fetchone(db, f"SELECT * FROM {TASK_RUNS} WHERE id = ?", (run_id,))
        return _run_from_row(row) if row is not None else None

    async def finish_run(
        self,
        run_id: str,
        status: str = "finished",
        *,
        stop_reason: str | None = None,
        summary: str | None = None,
        error: str | None = None,
        tokens_in: int | None = None,
        tokens_out: int | None = None,
        cached_tokens: int | None = None,
        reasoning_tokens: int | None = None,
        active_ms: int | None = None,
        tool_ms: int | None = None,
    ) -> dict[str, Any]:
        target = _run_status(status)
        updates: dict[str, Any] = {
            "status": target,
            "finished_at": None if target in {"running", "verifying"} else iso_now(),
        }
        if stop_reason is not None:
            updates["stop_reason"] = stop_reason
        if summary is not None:
            updates["summary"] = summary
        if error is not None:
            updates["error"] = error
        for key, value in (
            ("tokens_in", tokens_in),
            ("tokens_out", tokens_out),
            ("cached_tokens", cached_tokens),
            ("reasoning_tokens", reasoning_tokens),
            ("active_ms", active_ms),
            ("tool_ms", tool_ms),
        ):
            if value is not None:
                updates[key] = int(value)
        sets = ", ".join(f"{column} = ?" for column in updates)
        try:
            async with self._tx() as db:
                exists = await _fetchone(db, f"SELECT id FROM {TASK_RUNS} WHERE id = ?", (run_id,))
                if exists is None:
                    raise RunNotFound(f"run not found: {run_id}")
                await _execute(
                    db,
                    f"UPDATE {TASK_RUNS} SET {sets} WHERE id = ?",
                    [*updates.values(), run_id],
                )
                row = await _fetchone(db, f"SELECT * FROM {TASK_RUNS} WHERE id = ?", (run_id,))
        except sqlite3.IntegrityError as exc:
            raise ActiveRunConflict(
                f"conflicting active run while finishing {run_id}: {exc}"
            ) from exc
        return _run_from_row(row) if row is not None else {}

    async def list_runs(
        self,
        task_id: str,
        *,
        attempt: int | None = None,
        status: str | None = None,
        phase: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        clauses = ["task_id = ?"]
        params: list[Any] = [task_id]
        if attempt is not None:
            clauses.append("attempt = ?")
            params.append(int(attempt))
        if status is not None:
            clauses.append("status = ?")
            params.append(_run_status(status))
        if phase is not None:
            clauses.append("phase = ?")
            params.append(str(phase))
        params.append(int(limit))
        sql = (
            f"SELECT * FROM {TASK_RUNS} WHERE {' AND '.join(clauses)} "
            "ORDER BY attempt ASC, started_at ASC, id ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_run_from_row(row) for row in rows]

    # -- artifacts ----------------------------------------------------------

    async def add_artifact(
        self, artifact: TaskArtifact | Mapping[str, Any] | None = None, **overrides: Any
    ) -> dict[str, Any]:
        data = _merge_record(TaskArtifact, artifact, overrides)
        task_id = str(data.get("task_id") or "")
        if not task_id:
            raise ValueError("artifact.task_id is required")
        if not data.get("id"):
            data["id"] = new_id("art")
        data["id"] = str(data["id"])
        data["task_id"] = task_id
        data["kind"] = data.get("kind") or "evidence"
        data["retention"] = data.get("retention") or "evidence"
        data["bytes"] = int(data.get("bytes") or 0)
        data["created_at"] = data.get("created_at") or iso_now()
        encoded = _encode_fields(data, _ARTIFACT_JSON_COLUMNS, ARTIFACT_FIELDS)
        async with self._tx() as db:
            await self._ensure_task(db, task_id)
            await _insert_row(db, TASK_ARTIFACTS, encoded)
            row = await _fetchone(db, f"SELECT * FROM {TASK_ARTIFACTS} WHERE id = ?", (data["id"],))
        return _artifact_from_row(row) if row is not None else {}

    async def list_artifacts(
        self,
        task_id: str,
        *,
        run_id: str | None = None,
        kind: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        clauses = ["task_id = ?"]
        params: list[Any] = [task_id]
        if run_id is not None:
            clauses.append("run_id = ?")
            params.append(run_id)
        if kind is not None:
            clauses.append("kind = ?")
            params.append(kind)
        params.append(int(limit))
        sql = (
            f"SELECT * FROM {TASK_ARTIFACTS} WHERE {' AND '.join(clauses)} "
            "ORDER BY created_at ASC, id ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_artifact_from_row(row) for row in rows]

    # -- verifications (append-only) ----------------------------------------

    async def add_verification(
        self,
        verification: TaskVerification | Mapping[str, Any] | None = None,
        **overrides: Any,
    ) -> dict[str, Any]:
        data = _merge_record(TaskVerification, verification, overrides)
        task_id = str(data.get("task_id") or "")
        if not task_id:
            raise ValueError("verification.task_id is required")
        if not data.get("id"):
            data["id"] = new_id("ver")
        data["id"] = str(data["id"])
        data["task_id"] = task_id
        scope = str(data.get("scope") or "task_verify")
        if scope not in VERIFICATION_SCOPES:
            raise ValueError(f"unknown verification scope: {scope!r}")
        data["scope"] = scope
        verdict = str(data.get("verdict") or "").strip().lower()
        if verdict not in VERIFICATION_VERDICTS:
            raise ValueError(f"unknown verification verdict: {data.get('verdict')!r}")
        data["verdict"] = verdict
        data["attempt"] = int(data.get("attempt") or 1)
        data["contract_version"] = int(data.get("contract_version") or 0)
        final_flag = bool(data.get("final"))
        data["final"] = final_flag
        data["created_at"] = data.get("created_at") or iso_now()
        encoded = _encode_fields(data, _VERIFICATION_JSON_COLUMNS, VERIFICATION_FIELDS)
        try:
            async with self._tx() as db:
                await self._ensure_task(db, task_id)
                await _insert_row(db, TASK_VERIFICATIONS, encoded)
        except sqlite3.IntegrityError as exc:
            if final_flag and scope == "task_verify":
                raise FinalVerificationConflict(
                    f"final verification already exists for task {task_id} "
                    f"attempt {data['attempt']} scope {scope}"
                ) from exc
            raise WorkstationStoreError(f"verification insert conflict: {exc}") from exc
        return await self.get_verification(data["id"])  # type: ignore[return-value]

    async def get_verification(self, verification_id: str) -> dict[str, Any] | None:
        async with self._read() as db:
            row = await _fetchone(
                db, f"SELECT * FROM {TASK_VERIFICATIONS} WHERE id = ?", (verification_id,)
            )
        return _verification_from_row(row) if row is not None else None

    async def list_verifications(
        self,
        task_id: str,
        *,
        scope: str | None = None,
        attempt: int | None = None,
        final_only: bool = False,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        clauses = ["task_id = ?"]
        params: list[Any] = [task_id]
        if scope is not None:
            clauses.append("scope = ?")
            params.append(str(scope))
        if attempt is not None:
            clauses.append("attempt = ?")
            params.append(int(attempt))
        if final_only:
            clauses.append("final = 1")
        params.append(int(limit))
        sql = (
            f"SELECT * FROM {TASK_VERIFICATIONS} WHERE {' AND '.join(clauses)} "
            "ORDER BY attempt ASC, created_at ASC, id ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_verification_from_row(row) for row in rows]

    async def get_final_verification(
        self,
        task_id: str,
        *,
        attempt: int | None = None,
        scope: str = "task_verify",
    ) -> dict[str, Any] | None:
        clauses = ["task_id = ?", "scope = ?", "final = 1"]
        params: list[Any] = [task_id, scope]
        if attempt is not None:
            clauses.append("attempt = ?")
            params.append(int(attempt))
        sql = (
            f"SELECT * FROM {TASK_VERIFICATIONS} WHERE {' AND '.join(clauses)} "
            "ORDER BY attempt DESC, created_at DESC, id DESC LIMIT 1"
        )
        async with self._read() as db:
            row = await _fetchone(db, sql, params)
        return _verification_from_row(row) if row is not None else None

    # -- role decisions -----------------------------------------------------

    async def add_role_decision(
        self, decision: RoleDecision | Mapping[str, Any] | None = None, **overrides: Any
    ) -> dict[str, Any]:
        data = _merge_record(RoleDecision, decision, overrides)
        task_id = str(data.get("task_id") or "")
        if not task_id:
            raise ValueError("role_decision.task_id is required")
        if not data.get("id"):
            data["id"] = new_id("role")
        data["id"] = str(data["id"])
        data["task_id"] = task_id
        data["attempt"] = int(data.get("attempt") or 1)
        data["phase"] = data.get("phase") or "execute"
        data["chosen_role"] = data.get("chosen_role") or "execute"
        data["created_at"] = data.get("created_at") or iso_now()
        encoded = _encode_fields(data, _ROLE_JSON_COLUMNS, ROLE_FIELDS)
        async with self._tx() as db:
            await self._ensure_task(db, task_id)
            await _insert_row(db, ROLE_DECISIONS, encoded)
            row = await _fetchone(db, f"SELECT * FROM {ROLE_DECISIONS} WHERE id = ?", (data["id"],))
        return _role_decision_from_row(row) if row is not None else {}

    async def list_role_decisions(
        self, task_id: str, *, limit: int = 200
    ) -> list[dict[str, Any]]:
        sql = (
            f"SELECT * FROM {ROLE_DECISIONS} WHERE task_id = ? "
            "ORDER BY created_at ASC, id ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, (task_id, int(limit)))
        return [_role_decision_from_row(row) for row in rows]

    # -- worktree projection (read-only mirror of worktrees.json) -----------

    async def set_worktree_projection(
        self,
        task_id: str,
        records: Iterable[WorktreeRecord | Mapping[str, Any]] | None,
    ) -> list[dict[str, Any]]:
        task_id = str(task_id or "")
        if not task_id:
            raise ValueError("task_id is required")
        encoded_records: list[dict[str, Any]] = []
        for record in records or []:
            data = _merge_record(WorktreeRecord, record, {})
            record_task = str(data.get("task_id") or task_id)
            if record_task != task_id:
                raise ValueError(
                    f"worktree record belongs to task {record_task!r}, not {task_id!r}"
                )
            data["task_id"] = task_id
            if not data.get("id"):
                data["id"] = new_id("wt")
            data["id"] = str(data["id"])
            data["role"] = data.get("role") or "task"
            data["status"] = data.get("status") or "active"
            data["created_at"] = data.get("created_at") or iso_now()
            encoded_records.append(_encode_fields(data, {}, WORKTREE_FIELDS))
        async with self._tx() as db:
            await self._ensure_task(db, task_id)
            await _execute(db, f"DELETE FROM {TASK_WORKTREES} WHERE task_id = ?", (task_id,))
            for encoded in encoded_records:
                await _insert_row(db, TASK_WORKTREES, encoded)
        return await self.list_worktrees(task_id=task_id, limit=max(200, len(encoded_records)))

    async def list_worktrees(
        self,
        task_id: str | None = None,
        *,
        status: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if task_id is not None:
            clauses.append("task_id = ?")
            params.append(task_id)
        if status is not None:
            clauses.append("status = ?")
            params.append(str(status))
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(int(limit))
        sql = (
            f"SELECT * FROM {TASK_WORKTREES}{where} "
            "ORDER BY task_id ASC, created_at ASC, id ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_worktree_from_row(row) for row in rows]

    # -- audit (append-only, long-term) -------------------------------------

    async def _append_audit(
        self,
        db: aiosqlite.Connection,
        task_id: str,
        event_type: str,
        payload: Mapping[str, Any] | None = None,
        *,
        attempt: int | None = None,
        actor: str = "system",
        ts: str | None = None,
    ) -> dict[str, Any]:
        stamp = ts or iso_now()
        body = dict(payload or {})
        audit_id = await _insert(
            db,
            f"INSERT INTO {TASK_AUDIT} (task_id, attempt, type, payload_json, actor, ts) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (task_id, attempt, event_type, _json_text(body) or "{}", actor, stamp),
        )
        return {
            "id": audit_id,
            "task_id": task_id,
            "attempt": attempt,
            "type": event_type,
            "payload": body,
            "actor": actor,
            "ts": stamp,
        }

    async def append_audit(
        self,
        task_id: str,
        type: str,
        payload: Mapping[str, Any] | None = None,
        *,
        attempt: int | None = None,
        actor: str = "system",
    ) -> dict[str, Any]:
        if not isinstance(type, str) or not type.strip():
            raise ValueError("audit type is required")
        async with self._tx() as db:
            await self._ensure_task(db, task_id)
            return await self._append_audit(
                db, task_id, type, payload, attempt=attempt, actor=actor
            )

    async def list_audit(
        self,
        task_id: str | None = None,
        *,
        since_id: int = 0,
        type: str | None = None,
        limit: int = 200,
    ) -> list[dict[str, Any]]:
        clauses = ["id > ?"]
        params: list[Any] = [int(since_id)]
        if task_id is not None:
            clauses.append("task_id = ?")
            params.append(task_id)
        if type is not None:
            clauses.append("type = ?")
            params.append(str(type))
        params.append(int(limit))
        sql = (
            f"SELECT * FROM {TASK_AUDIT} WHERE {' AND '.join(clauses)} ORDER BY id ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_audit_from_row(row) for row in rows]

    # -- outbox (bounded transport buffer) ----------------------------------

    async def _append_outbox(
        self,
        db: aiosqlite.Connection,
        task_id: str,
        event_type: str,
        payload: Mapping[str, Any] | None = None,
        *,
        ts: str | None = None,
    ) -> dict[str, Any]:
        stamp = ts or iso_now()
        body = dict(payload or {})
        seq = await _insert(
            db,
            f"INSERT INTO {TASK_EVENT_OUTBOX} (task_id, type, payload_json, ts) "
            "VALUES (?, ?, ?, ?)",
            (task_id, event_type, _json_text(body) or "{}", stamp),
        )
        return {
            "seq": seq,
            "task_id": task_id,
            "type": event_type,
            "payload": body,
            "ts": stamp,
            "published_at": None,
        }

    async def append_outbox(
        self,
        task_id: str,
        type: str,
        payload: Mapping[str, Any] | None = None,
        *,
        ts: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(type, str) or not type.strip():
            raise ValueError("outbox event type is required")
        async with self._tx() as db:
            await self._ensure_task(db, task_id)
            return await self._append_outbox(db, task_id, type, payload, ts=ts)

    async def list_outbox(
        self,
        since_task_seq: int = 0,
        limit: int = 500,
        *,
        task_id: str | None = None,
        include_published: bool = True,
    ) -> list[dict[str, Any]]:
        clauses = ["seq > ?"]
        params: list[Any] = [int(since_task_seq)]
        if task_id is not None:
            clauses.append("task_id = ?")
            params.append(task_id)
        if not include_published:
            clauses.append("published_at IS NULL")
        params.append(int(limit))
        sql = (
            f"SELECT * FROM {TASK_EVENT_OUTBOX} WHERE {' AND '.join(clauses)} "
            "ORDER BY seq ASC LIMIT ?"
        )
        async with self._read() as db:
            rows = await _fetchall(db, sql, params)
        return [_outbox_from_row(row) for row in rows]

    async def mark_outbox_published(self, seqs: Iterable[int]) -> int:
        values = [int(seq) for seq in seqs]
        if not values:
            return 0
        stamp = iso_now()
        updated = 0
        async with self._tx() as db:
            for chunk in _chunks(values, 400):
                placeholders = ", ".join("?" for _ in chunk)
                count = await _execute(
                    db,
                    f"UPDATE {TASK_EVENT_OUTBOX} SET published_at = ? "
                    f"WHERE published_at IS NULL AND seq IN ({placeholders})",
                    [stamp, *chunk],
                )
                updated += max(count, 0)
        return updated

    async def prune_outbox(
        self,
        published_cutoff_iso: str,
        max_rows: int = 100_000,
        max_age_days: float = 7,
        *,
        keep_per_task: int = RESYNC_KEEP_PER_TASK,
    ) -> dict[str, Any]:
        """Trim the bounded outbox; never touches ``task_audit``.

        Order (architecture doc §5.7):

        1. delete published rows older than ``published_cutoff_iso`` (or older
           than ``max_age_days``);
        2. delete unpublished rows older than ``max_age_days`` while keeping the
           most recent ``keep_per_task`` unpublished rows of every task;
        3. if still above ``max_rows``: delete oldest already-published rows,
           then oldest unprotected unpublished rows, then (hard cap) oldest
           protected rows.

        Any task that loses unpublished rows is flagged
        ``tasks.resync_required=1`` so clients are forced to pull a snapshot.
        Returns ``{"published_deleted", "unpublished_deleted", "deleted",
        "resync_required", "remaining"}``.
        """
        now = utc_now()
        age_cutoff_iso = to_iso(now - timedelta(days=float(max_age_days))) or ""
        limit = int(max_rows)
        keep = max(int(keep_per_task), 0)
        async with self._tx() as db:
            published_deleted = await _execute(
                db,
                f"DELETE FROM {TASK_EVENT_OUTBOX} "
                "WHERE published_at IS NOT NULL AND (published_at < ? OR ts < ?)",
                (published_cutoff_iso, age_cutoff_iso),
            )
            published_deleted = max(published_deleted, 0)

            rows = await _fetchall(
                db,
                f"SELECT seq, task_id, ts, published_at FROM {TASK_EVENT_OUTBOX} "
                "ORDER BY seq ASC",
            )
            total = len(rows)
            unpublished = [row for row in rows if row["published_at"] is None]
            by_task: dict[str, list[int]] = {}
            for row in unpublished:
                by_task.setdefault(str(row["task_id"]), []).append(int(row["seq"]))
            protected: set[int] = set()
            if keep > 0:
                for seqs in by_task.values():
                    protected.update(seqs[-keep:])

            to_delete: set[int] = set()
            # 2. aged unpublished beyond the protected tail
            for row in unpublished:
                seq = int(row["seq"])
                if seq in protected:
                    continue
                if str(row["ts"]) < age_cutoff_iso:
                    to_delete.add(seq)

            # 3. overflow
            remaining = total - len(to_delete)
            if remaining > limit:
                excess = remaining - limit
                published_seqs = [
                    int(row["seq"])
                    for row in rows
                    if row["published_at"] is not None and int(row["seq"]) not in to_delete
                ]
                for seq in published_seqs[:excess]:
                    to_delete.add(seq)
                excess = total - len(to_delete) - limit
                if excess > 0:
                    unprotected = [
                        int(row["seq"])
                        for row in unpublished
                        if int(row["seq"]) not in protected and int(row["seq"]) not in to_delete
                    ]
                    for seq in unprotected[:excess]:
                        to_delete.add(seq)
                    excess = total - len(to_delete) - limit
                if excess > 0:
                    hard = [
                        int(row["seq"])
                        for row in unpublished
                        if int(row["seq"]) not in to_delete
                    ]
                    for seq in hard[:excess]:
                        to_delete.add(seq)

            affected_tasks: list[str] = []
            unpublished_deleted = 0
            if to_delete:
                unpublished_deleted = sum(
                    1 for row in unpublished if int(row["seq"]) in to_delete
                )
                affected_tasks = sorted(
                    {str(row["task_id"]) for row in unpublished if int(row["seq"]) in to_delete}
                )
                for chunk in _chunks(sorted(to_delete), 400):
                    placeholders = ", ".join("?" for _ in chunk)
                    await _execute(
                        db,
                        f"DELETE FROM {TASK_EVENT_OUTBOX} WHERE seq IN ({placeholders})",
                        list(chunk),
                    )
                if affected_tasks:
                    stamp = iso_now()
                    placeholders = ", ".join("?" for _ in affected_tasks)
                    await _execute(
                        db,
                        f"UPDATE {TASKS} SET resync_required = 1, resync_required_at = ?, "
                        f"updated_at = ? WHERE id IN ({placeholders})",
                        [stamp, stamp, *affected_tasks],
                    )

            remaining_row = await _fetchone(db, f"SELECT COUNT(*) AS n FROM {TASK_EVENT_OUTBOX}")
            remaining_rows = int(remaining_row["n"]) if remaining_row is not None else 0
            return {
                "published_deleted": published_deleted,
                "unpublished_deleted": int(unpublished_deleted),
                "deleted": published_deleted + int(unpublished_deleted),
                "resync_required": affected_tasks,
                "affected_tasks": list(affected_tasks),
                "remaining": remaining_rows,
            }

    # -- budget ledger ------------------------------------------------------

    async def account_usage(
        self,
        task_id: str,
        tokens: int = 0,
        seconds: float = 0.0,
        tool_ms: int = 0,
        *,
        steps: int = 0,
        tokens_in: int | None = None,
        tokens_out: int | None = None,
        cached_tokens: int | None = None,
        reasoning_tokens: int | None = None,
    ) -> dict[str, Any]:
        """Accumulate task-level usage in one transaction (all runs/verifiers count)."""
        async with self._tx() as db:
            row = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
            if row is None:
                raise TaskNotFound(f"task not found: {task_id}")
            current = _task_from_row(row)
            total_tokens = int(current.get("total_tokens_used") or 0) + int(tokens or 0)
            active_ms = int(current.get("active_ms_used") or 0) + int(
                round(float(seconds or 0) * 1000)
            )
            tool_total = int(current.get("tool_ms_used") or 0) + int(tool_ms or 0)
            used = dict(current.get("budget_used") or {})
            used["tokens"] = total_tokens
            used["seconds"] = active_ms / 1000.0
            used["tool_ms"] = tool_total
            used["steps"] = int(used.get("steps") or 0) + int(steps or 0)
            for key, value in (
                ("tokens_in", tokens_in),
                ("tokens_out", tokens_out),
                ("cached_tokens", cached_tokens),
                ("reasoning_tokens", reasoning_tokens),
            ):
                if value is not None:
                    used[key] = int(used.get(key) or 0) + int(value)
            stamp = iso_now()
            await _execute(
                db,
                f"UPDATE {TASKS} SET total_tokens_used = ?, active_ms_used = ?, "
                "tool_ms_used = ?, budget_used_json = ?, updated_at = ? WHERE id = ?",
                (total_tokens, active_ms, tool_total, _json_text(used), stamp, task_id),
            )
            updated = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
        return _task_from_row(updated) if updated is not None else {}

    # -- snapshot / metrics -------------------------------------------------

    async def snapshot(self, task_id: str, since_task_seq: int = 0) -> dict[str, Any] | None:
        """Full client projection of one task plus outbox events after ``since_task_seq``."""
        since = int(since_task_seq)
        async with self._read() as db:
            task_row = await _fetchone(db, f"SELECT * FROM {TASKS} WHERE id = ?", (task_id,))
            if task_row is None:
                return None
            task = _task_from_row(task_row)
            run_rows = await _fetchall(
                db,
                f"SELECT * FROM {TASK_RUNS} WHERE task_id = ? "
                "ORDER BY attempt ASC, started_at ASC, id ASC",
                (task_id,),
            )
            artifact_rows = await _fetchall(
                db,
                f"SELECT * FROM {TASK_ARTIFACTS} WHERE task_id = ? "
                "ORDER BY created_at ASC, id ASC",
                (task_id,),
            )
            verification_rows = await _fetchall(
                db,
                f"SELECT * FROM {TASK_VERIFICATIONS} WHERE task_id = ? "
                "ORDER BY attempt ASC, created_at ASC, id ASC",
                (task_id,),
            )
            worktree_rows = await _fetchall(
                db,
                f"SELECT * FROM {TASK_WORKTREES} WHERE task_id = ? "
                "ORDER BY created_at ASC, id ASC",
                (task_id,),
            )
            role_rows = await _fetchall(
                db,
                f"SELECT * FROM {ROLE_DECISIONS} WHERE task_id = ? "
                "ORDER BY created_at ASC, id ASC",
                (task_id,),
            )
            audit_rows = await _fetchall(
                db,
                f"SELECT * FROM {TASK_AUDIT} WHERE task_id = ? ORDER BY id ASC",
                (task_id,),
            )
            event_rows = await _fetchall(
                db,
                f"SELECT * FROM {TASK_EVENT_OUTBOX} WHERE task_id = ? AND seq > ? ORDER BY seq ASC",
                (task_id, since),
            )
            seq_row = await _fetchone(
                db,
                f"SELECT MAX(seq) AS max_seq FROM {TASK_EVENT_OUTBOX} WHERE task_id = ?",
                (task_id,),
            )
        last_seq = (
            int(seq_row["max_seq"])
            if seq_row is not None and seq_row.get("max_seq") is not None
            else since
        )
        return {
            "task": task,
            "runs": [_run_from_row(row) for row in run_rows],
            "artifacts": [_artifact_from_row(row) for row in artifact_rows],
            "verifications": [_verification_from_row(row) for row in verification_rows],
            "worktrees": [_worktree_from_row(row) for row in worktree_rows],
            "role_decisions": [_role_decision_from_row(row) for row in role_rows],
            "audit": [_audit_from_row(row) for row in audit_rows],
            "events": [_outbox_from_row(row) for row in event_rows],
            "since_task_seq": since,
            "last_task_seq": last_seq,
            "last_seq": last_seq,
            "resync_required": bool(task.get("resync_required")),
            "generated_at": iso_now(),
        }

    async def metrics(self, project_id: str | None = None) -> dict[str, Any]:
        """Basic task metrics (delivery success, verification, rework, routing, storage)."""
        proj = " AND t.project_id = ?" if project_id is not None else ""
        params: tuple[Any, ...] = (project_id,) if project_id is not None else ()
        async with self._read() as db:
            task_rows = await _fetchall(
                db,
                "SELECT t.status AS status, COUNT(*) AS n FROM tasks t "
                f"WHERE 1 = 1{proj} GROUP BY t.status",
                params,
            )
            reverted_row = await _fetchone(
                db,
                f"SELECT COUNT(*) AS n FROM tasks t WHERE t.reverted_at IS NOT NULL{proj}",
                params,
            )
            final_rows = await _fetchall(
                db,
                "SELECT v.task_id AS task_id, v.attempt AS attempt, v.verdict AS verdict, "
                "v.failure_class AS failure_class FROM task_verifications v "
                "JOIN tasks t ON t.id = v.task_id "
                f"WHERE v.scope = 'task_verify' AND v.final = 1{proj}",
                params,
            )
            run_rows = await _fetchall(
                db,
                "SELECT r.status AS status, COUNT(*) AS n, "
                "COALESCE(SUM(r.tokens_in), 0) AS tokens_in, "
                "COALESCE(SUM(r.tokens_out), 0) AS tokens_out, "
                "COALESCE(SUM(r.cached_tokens), 0) AS cached_tokens, "
                "COALESCE(SUM(r.reasoning_tokens), 0) AS reasoning_tokens, "
                "COALESCE(SUM(r.active_ms), 0) AS active_ms, "
                "COALESCE(SUM(r.tool_ms), 0) AS tool_ms FROM task_runs r "
                f"JOIN tasks t ON t.id = r.task_id WHERE 1 = 1{proj} GROUP BY r.status",
                params,
            )
            role_row = await _fetchone(
                db,
                "SELECT COUNT(*) AS n, "
                "COALESCE(SUM(CASE WHEN d.chosen_role = 'escalate' THEN 1 ELSE 0 END), 0) AS esc "
                f"FROM role_decisions d JOIN tasks t ON t.id = d.task_id WHERE 1 = 1{proj}",
                params,
            )
            worktree_row = await _fetchone(
                db,
                "SELECT COUNT(*) AS n, "
                "COALESCE(SUM(CASE WHEN w.status = 'active' THEN 1 ELSE 0 END), 0) AS active "
                f"FROM task_worktrees w JOIN tasks t ON t.id = w.task_id WHERE 1 = 1{proj}",
                params,
            )
            artifact_row = await _fetchone(
                db,
                "SELECT COUNT(*) AS n, COALESCE(SUM(a.bytes), 0) AS total_bytes "
                f"FROM task_artifacts a JOIN tasks t ON t.id = a.task_id WHERE 1 = 1{proj}",
                params,
            )
            audit_row = await _fetchone(
                db,
                "SELECT COUNT(*) AS n FROM task_audit u "
                f"JOIN tasks t ON t.id = u.task_id WHERE 1 = 1{proj}",
                params,
            )
            outbox_row = await _fetchone(
                db,
                "SELECT COUNT(*) AS n, "
                "COALESCE(SUM(CASE WHEN o.published_at IS NULL THEN 1 ELSE 0 END), 0) AS unpub "
                f"FROM task_event_outbox o JOIN tasks t ON t.id = o.task_id WHERE 1 = 1{proj}",
                params,
            )

        by_status = {str(row["status"]): int(row["n"]) for row in task_rows}
        total_tasks = sum(by_status.values())
        passed = by_status.get("passed", 0)
        failed = by_status.get("failed", 0)
        reverted_status = by_status.get("reverted", 0)
        cancelled = by_status.get("cancelled", 0)
        terminal_count = passed + failed + reverted_status + cancelled
        delivered_denom = passed + failed + reverted_status
        delivered_pass_rate = (passed / delivered_denom) if delivered_denom else None

        by_verdict = {"pass": 0, "fail": 0, "error": 0}
        by_failure_class: dict[str, int] = {}
        max_attempt: dict[str, int] = {}
        first_pass_tasks: set[str] = set()
        for row in final_rows:
            verdict = str(row["verdict"] or "")
            by_verdict[verdict] = by_verdict.get(verdict, 0) + 1
            if verdict != "pass" and row.get("failure_class"):
                failure_class = str(row["failure_class"])
                by_failure_class[failure_class] = by_failure_class.get(failure_class, 0) + 1
            task_key = str(row["task_id"])
            attempt_no = int(row["attempt"] or 0)
            max_attempt[task_key] = max(max_attempt.get(task_key, 0), attempt_no)
            if attempt_no == 1 and verdict == "pass":
                first_pass_tasks.add(task_key)
        tasks_with_final = len(max_attempt)
        avg_attempts = (
            (sum(max_attempt.values()) / tasks_with_final) if tasks_with_final else None
        )
        first_pass_rate = (
            (len(first_pass_tasks) / tasks_with_final) if tasks_with_final else None
        )

        runs_by_status: dict[str, int] = {}
        run_totals = {
            "total": 0,
            "tokens_in": 0,
            "tokens_out": 0,
            "cached_tokens": 0,
            "reasoning_tokens": 0,
            "active_ms": 0,
            "tool_ms": 0,
        }
        for row in run_rows:
            count = int(row["n"] or 0)
            runs_by_status[str(row["status"])] = count
            run_totals["total"] += count
            for key in (
                "tokens_in",
                "tokens_out",
                "cached_tokens",
                "reasoning_tokens",
                "active_ms",
                "tool_ms",
            ):
                run_totals[key] += int(row.get(key) or 0)

        return {
            "project_id": project_id,
            "tasks": {
                "total": total_tasks,
                "by_status": by_status,
                "in_progress": total_tasks - terminal_count,
                "passed": passed,
                "failed": failed,
                "reverted": reverted_status,
                "cancelled": cancelled,
                "reverted_total": int(reverted_row["n"]) if reverted_row is not None else 0,
            },
            "delivered_pass_rate": delivered_pass_rate,
            "verifications": {
                "final": len(final_rows),
                "pass": by_verdict.get("pass", 0),
                "fail": by_verdict.get("fail", 0),
                "error": by_verdict.get("error", 0),
                "by_failure_class": by_failure_class,
                "first_pass": len(first_pass_tasks),
                "first_pass_rate": first_pass_rate,
                "avg_attempts": avg_attempts,
            },
            "runs": {"by_status": runs_by_status, **run_totals},
            "role_decisions": {
                "total": int(role_row["n"]) if role_row is not None else 0,
                "escalations": int(role_row["esc"]) if role_row is not None else 0,
            },
            "worktrees": {
                "total": int(worktree_row["n"]) if worktree_row is not None else 0,
                "active": int(worktree_row["active"]) if worktree_row is not None else 0,
            },
            "artifacts": {
                "total": int(artifact_row["n"]) if artifact_row is not None else 0,
                "bytes": int(artifact_row["total_bytes"]) if artifact_row is not None else 0,
            },
            "audit": {"total": int(audit_row["n"]) if audit_row is not None else 0},
            "outbox": {
                "total": int(outbox_row["n"]) if outbox_row is not None else 0,
                "unpublished": int(outbox_row["unpub"]) if outbox_row is not None else 0,
            },
        }


__all__ = [
    "BUSY_TIMEOUT_MS",
    "RESYNC_KEEP_PER_TASK",
    "SCHEMA_STATEMENTS",
    "WORKSTATION_TABLES",
    "ActiveRunConflict",
    "AuditRecord",
    "FinalVerificationConflict",
    "OutboxEvent",
    "RoleDecision",
    "RunNotFound",
    "Task",
    "TaskArtifact",
    "TaskNotFound",
    "TaskRun",
    "TaskVerification",
    "WorkstationStore",
    "WorkstationStoreError",
    "WorktreeRecord",
]
