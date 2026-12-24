"""Persistence for sessions, messages, parts, events and permissions.

Two implementations are provided:

* :class:`SqliteStore` — durable, WAL, schema versioned through ``PRAGMA user_version``;
* :class:`MemoryStore` — pure in-process dicts (no sqlite, no files) used by
  :class:`nini_core.memory.MemoryRuntime` and by unit tests.

Both satisfy :class:`Store`, so the engine (bus/agent/runtime) is storage agnostic.

Canonical row shapes (all dicts, timestamps are ISO strings):

``session``     ``{id, title, cwd, model, status, created_at, updated_at}``
``message``     ``{id, session, role, content, data, created_at}``
``part``        ``{id, message_id, session, idx, type, text, tool, state, created_at}``
``event``       ``{seq, v, type, session, data, ts}``
``permission``  ``{id, session, message_id, tool, title, payload, status, decision,
                  by, created_at, expires_at, resolved_at}``
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import os
import re
import sqlite3
import time
from collections.abc import (
    AsyncIterator,
    Callable,
    Coroutine,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

import aiosqlite

from ._compat import iso_now, to_iso
from .authors import author_view
from .errors import DuplicateEvent, PromptKeyConflict, StoreBusy

log = logging.getLogger("nini_core.store")

#: Session-wide counters for the T1103 CI acceptance check. Every
#: ``store.busy_write{...}`` log line also bumps one of these so the pytest
#: terminal summary can print a single grep-able total even when every test
#: passes (pytest hides captured logs for passing tests).
BUSY_WRITE_TOTALS: dict[str, int] = {
    "locked": 0,
    "retry": 0,
    "exhausted": 0,
    "recovered": 0,
}

# v2 adds `prompt_keys` (idempotency for POST .../prompt). v3 adds the import
# provenance columns (`source`/`source_id` on sessions/messages/parts) and the
# `import_state` cursor. v4 adds `sessions.pinned_at` (contract §32 — pinned
# sessions). v5 adds the `projects` table plus `sessions.project_id` /
# `sessions.path`, the shape one daemon needs to serve every project on the
# machine (docs/IDENTITY.md "Data migration (v5)"). v6 adds the subagent
# columns (`parent_id`/`kind`/`label`, contract §33) plus their indexes. v7 adds
# `idx_parts_session_type` so the subagent tool-call rollup (contract §33) and
# message-usage scans stop full-scanning `parts`. v8 adds `sessions.agent` — the
# configured agent a session is bound to (ADR-0006), `NULL` for every session a
# single-agent install ever writes. v9 adds the `/consolelog` history table. v10
# adds the three `console_calls` telemetry columns (first-token / monotonic
# duration / provider id) the model-flow panels read; every column is nullable
# so the 1,032 v9 rows keep their meaning and read back as `NULL`. v12 adds
# `session_workstate` (T807): the runtime-observed working-state ledger,
# independent of `sessions.metadata.compaction`. v13 adds
# `sessions.owner_code_id` (T803): the pairing-code digest that created a
# session, `NULL` for every host-created row, which is what lets the service
# scope a guest to the echo bucket plus its own sessions. v14 adds
# `message_authors` (T816): one row per message naming its speaker (host vs a
# specific pairing id, with the label stored as a snapshot). It is a *separate
# table* precisely so identity cannot ride along on a `messages` row into a
# transcript or a provider payload (see `nini_core.authors`). v15 adds
# `guest_users` (T824): one row per paired *person* — the codes a person holds
# live in that row's `codes` JSON, so two codes can belong to one human — plus
# `guest_policy` (scope/ref/capability/state), which replaces
# `guest-policy.json` and adds the middle tier (`user`) beside `code`/`default`.
# v16 adds `permissions.author` (T1028): *who initiated* the ask, so a
# model-requested `write`/`bash` can be host-only when a visitor's own prompt
# caused it. One column, not a second table: the identity is created by the same
# INSERT that creates the row, so it cannot be missing for a row that exists.
# v17 adds `questions.author` (T1124): the same fact on the *decision card*.
# A card asks a person to decide, so "who may answer" is "who was asked" — the
# initiator of the turn, recorded exactly like `permissions.author` (same
# `turn_author`, same wire shape). A guest could otherwise settle a card another
# visitor's (or the host's) turn raised in a session both of them can see.
# v18 adds `permissions.resolved_by_source` (T815): *how* a permission was
# resolved (`user` / `auto` / `yes`), separate from `by` (which client channel
# answered). The CLI's `--yes` and unattended auto-deny used to be stored with
# the same `by="cli"` as a human click; `NULL` is every non-client closure
# (policy / timeout / restart), which never claimed a source on the wire.
# v19 adds `messages.client_request_id` (T1233): the idempotency key that
# produced the row is persisted beside it instead of being reverse-looked-up
# from the 24 h `prompt_keys` ledger, so it survives expiry/restart. Backfilled
# from the ledger on migration.
# v19 adds `messages.client_request_id` (T1233): the idempotency key that
# survived the in-memory ledger; v20 adds `console_calls(started_at)` (T823) so
# the token-usage aggregate can restrict its per-row `json_extract` work to a
# time window instead of scanning the call table on every query.
#
# Migrations are additive only: an existing older database opens, gains the
# new tables/columns and is stamped with the current ``SCHEMA_VERSION`` (below)
# without touching a single row (see `_migrate`).
SCHEMA_VERSION = 21

#: Provenance recorded in ``sessions``/``messages``/``parts``. Local rows keep
#: ``source = NULL`` and are invisible to the partial unique index, so nothing
#: that existed before v3 can collide with an imported row.
IMPORT_SOURCE_OPENCODE = "opencode"

_DDL_V1: list[str] = [
    """
    CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL DEFAULT 'New session',
        cwd        TEXT,
        model      TEXT,
        status     TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC)",
    """
    CREATE TABLE IF NOT EXISTS messages (
        id         TEXT PRIMARY KEY,
        session    TEXT NOT NULL,
        role       TEXT NOT NULL,
        content    TEXT NOT NULL DEFAULT '',
        data       TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session, created_at)",
    """
    CREATE TABLE IF NOT EXISTS parts (
        id         TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session    TEXT,
        idx        INTEGER NOT NULL DEFAULT 0,
        type       TEXT NOT NULL,
        text       TEXT,
        data       TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_parts_message ON parts(message_id, idx)",
    "CREATE INDEX IF NOT EXISTS idx_parts_session ON parts(session)",
    """
    CREATE TABLE IF NOT EXISTS events (
        seq     INTEGER PRIMARY KEY,
        v       INTEGER NOT NULL DEFAULT 1,
        type    TEXT NOT NULL,
        session TEXT,
        data    TEXT NOT NULL DEFAULT '{}',
        ts      TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_events_session ON events(session, seq)",
    "CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)",
    """
    CREATE TABLE IF NOT EXISTS permissions (
        id          TEXT PRIMARY KEY,
        session     TEXT NOT NULL,
        message_id  TEXT,
        tool        TEXT NOT NULL,
        title       TEXT NOT NULL DEFAULT '',
        payload     TEXT NOT NULL DEFAULT '{}',
        status      TEXT NOT NULL DEFAULT 'pending',
        decision    TEXT,
        by          TEXT,
        created_at  TEXT NOT NULL,
        expires_at  TEXT,
        resolved_at TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_permissions_pending ON permissions(status, session)",
]

_DDL_V2: list[str] = [
    # Idempotency ledger for `POST /api/sessions/{id}/prompt`:
    # (session, client_request_id) -> the message that call produced. The
    # primary key is the cross-process guarantee: a retry (even one that lands
    # on another daemon sharing this database) can never insert a second row,
    # so it can never create a second user message.
    """
    CREATE TABLE IF NOT EXISTS prompt_keys (
        session    TEXT NOT NULL,
        key        TEXT NOT NULL,
        message_id TEXT NOT NULL,
        body_hash  TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (session, key)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_prompt_keys_expires ON prompt_keys(expires_at)",
]

_DDL_V3: list[str] = [
    # Import provenance (docs/IMPORT_OPENCODE.md §3). `source` stays NULL for
    # local rows; the partial unique indexes only constrain imported rows, so
    # an existing database gains these columns without a single row changing.
    "ALTER TABLE sessions ADD COLUMN source TEXT",
    "ALTER TABLE sessions ADD COLUMN source_id TEXT",
    "ALTER TABLE messages ADD COLUMN source TEXT",
    "ALTER TABLE messages ADD COLUMN source_id TEXT",
    "ALTER TABLE parts ADD COLUMN source TEXT",
    "ALTER TABLE parts ADD COLUMN source_id TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_source"
    " ON sessions(source, source_id) WHERE source IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_source"
    " ON messages(source, source_id) WHERE source IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_parts_source"
    " ON parts(source, source_id) WHERE source IS NOT NULL",
    # Per-session cursor: an interrupted import resumes at `seq > last_message_seq`.
    """
    CREATE TABLE IF NOT EXISTS import_state (
        source           TEXT NOT NULL,
        session_id       TEXT NOT NULL,
        last_message_seq INTEGER NOT NULL DEFAULT 0,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (source, session_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_import_state_updated ON import_state(source, updated_at DESC)",
]

_DDL_V4: list[str] = [
    # Contract §32: a session is pinned when `pinned_at` is set (ISO-8601 UTC).
    # NULL keeps the pre-§32 meaning, so every existing row stays unpinned. The
    # column is added behind an explicit `PRAGMA table_info` check in `_migrate`
    # because `ALTER TABLE ... ADD COLUMN` is not idempotent.
    "ALTER TABLE sessions ADD COLUMN pinned_at TEXT",
    "CREATE INDEX IF NOT EXISTS idx_sessions_pinned"
    " ON sessions(pinned_at DESC) WHERE pinned_at IS NOT NULL",
]

_DDL_V5: list[str] = [
    # One host, one database (docs/IDENTITY.md): a project is a row, not a
    # process. `path` is the normalised absolute root and is UNIQUE, so
    # registering the same tree twice can never fork a second project.
    """
    CREATE TABLE IF NOT EXISTS projects (
        id             TEXT PRIMARY KEY,
        path           TEXT UNIQUE,
        name           TEXT NOT NULL DEFAULT '',
        git_common_dir TEXT,
        remote         TEXT,
        created_at     TEXT NOT NULL,
        last_used      TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_projects_path ON projects(path)",
    # `path` is the session cwd relative to the project root ('' = root itself,
    # NULL = unknown / legacy project without a filesystem root).
    "ALTER TABLE sessions ADD COLUMN project_id TEXT",
    "ALTER TABLE sessions ADD COLUMN path TEXT",
    "CREATE INDEX IF NOT EXISTS idx_sessions_project_updated"
    " ON sessions(project_id, updated_at DESC)",
]

_DDL_V6: list[str] = [
    # Contract §33 — subagent sessions. `parent_id` NULL means root; `kind` is
    # derived from it, `label` is the short display name. All three are added
    # behind the same `PRAGMA table_info` guard as v4/v5 (`ADD COLUMN` is not
    # idempotent), and the final UPDATE repairs any pre-existing mismatch so the
    # invariant "parent_id IS NULL <=> kind = 'root'" holds from the first open.
    "ALTER TABLE sessions ADD COLUMN parent_id TEXT",
    "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'root'",
    "ALTER TABLE sessions ADD COLUMN label TEXT",
    # Import-only provenance (opencode `fork_session_id`, token split, cost) as a
    # JSON object. Local sessions keep it NULL; no reader depends on it for the
    # core contract, but dropping the source fields would lose information.
    "ALTER TABLE sessions ADD COLUMN metadata TEXT",
    "CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_id)",
    # Root listing is the default; a partial index keeps `WHERE parent_id IS
    # NULL ORDER BY updated_at DESC` off the full-table sort.
    "CREATE INDEX IF NOT EXISTS idx_sessions_root_updated"
    " ON sessions(updated_at DESC) WHERE parent_id IS NULL",
    # `kind` follows `parent_id` (contract §33): no parent → root, parent →
    # subagent. Written once here so every legacy row is consistent at v6.
    "UPDATE sessions SET kind = CASE WHEN parent_id IS NULL THEN 'root' ELSE 'subagent' END",
]

_DDL_V7: list[str] = [
    # Contract §33 perf fix: the subagent rollup
    # (`SELECT session, COUNT(*) FROM parts WHERE type='tool' AND session IN (...)
    # GROUP BY session`) previously rode `idx_parts_session`, which is
    # non-covering: sqlite read every part of every child and filtered `type`
    # per row. That dominated `subagent_summaries` (and therefore the session
    # list) on a 210k-part database. A composite `(session, type)` index turns
    # the rollup into a covering index seek while still serving plain
    # `session = ?` lookups. `IF NOT EXISTS` plus the `PRAGMA index_list` guard
    # in `_migrate` keep repeated opens idempotent. Additive and
    # behaviour-free: no data is rewritten, no row count changes.
    "CREATE INDEX IF NOT EXISTS idx_parts_session_type ON parts(session, type)",
]

_DDL_V8: list[str] = [
    # ADR-0006: a session belongs to exactly one configured agent. The column is
    # additive and nullable, so every pre-multi-agent row (and every single-agent
    # install) stays `NULL` and its wire shape is unchanged. `ADD COLUMN` is not
    # idempotent, so `_migrate` skips it if a database already carries the column.
    "ALTER TABLE sessions ADD COLUMN agent TEXT",
]

_DDL_V9: list[str] = [
    # `/consolelog` history (2026-12-08): one row per **finished** model call,
    # so the dev window survives a daemon restart (the in-memory ring keeps only
    # the newest 50 and is empty after a restart). JSON columns store summaries
    # and hashes only — never message content or tool arguments. `call_id` is
    # the primary key, so a repeated `console.call.finished` is idempotent
    # (`INSERT OR REPLACE`); `started_at` + rowid is the keyset cursor.
    """
    CREATE TABLE IF NOT EXISTS console_calls (
        call_id       TEXT PRIMARY KEY,
        session       TEXT NOT NULL,
        turn          TEXT,
        model         TEXT,
        started_at    TEXT NOT NULL,
        finished_at   TEXT,
        request_json  TEXT NOT NULL,
        prefix_json   TEXT NOT NULL,
        usage_json    TEXT,
        response_json TEXT,
        error         TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_console_calls_session"
    " ON console_calls(session, started_at DESC)",
]

_DDL_V10: list[str] = [
    # Model-flow telemetry (2026-12-12, T691). Three nullable columns:
    # `first_token_ms` is the first streaming delta's distance from `started`
    # **in the monotonic clock** (never an absolute time: the only consumer is
    # `duration - first_token`), `duration_ms` is the same monotonic total the
    # in-memory record already carries (the row used to recompute it from two
    # wall-clock ISO strings, which mixes clock domains), and `provider` is the
    # provider id so `?provider=` can filter without reading a prefix hash.
    # Old rows stay `NULL` — history cannot be backfilled, and the API reports
    # `coverage.instrumented_from` instead of pretending otherwise.
    "ALTER TABLE console_calls ADD COLUMN first_token_ms INTEGER",
    "ALTER TABLE console_calls ADD COLUMN duration_ms INTEGER",
    "ALTER TABLE console_calls ADD COLUMN provider TEXT",
]

_DDL_V11: list[str] = [
    # Contract §40 — decision cards. `questions` is the frozen prompt payload
    # (JSON), `answers` is the per-question label list the user submitted (NULL
    # while pending). `status` is `pending` / `resolved` / `expired`; a timeout,
    # abort or restart closes the row as `expired` with the reason that says why,
    # while a real submission is `resolved`. `tool_call_id` ties the card back to
    # the exact tool part that asked it.
    """
    CREATE TABLE IF NOT EXISTS questions (
        id           TEXT PRIMARY KEY,
        session      TEXT NOT NULL,
        message_id   TEXT,
        tool_call_id TEXT,
        questions    TEXT NOT NULL DEFAULT '[]',
        answers      TEXT,
        status       TEXT NOT NULL DEFAULT 'pending',
        by           TEXT,
        reason       TEXT,
        created_at   TEXT NOT NULL,
        expires_at   TEXT,
        resolved_at  TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_questions_pending ON questions(status, session)",
]

_DDL_V12: list[str] = [
    # T807 — working-state ledger. One row per session; `state` is the five
    # JSON arrays (`files/commands/dead_ends/facts/next`). Kept in its own table
    # rather than `sessions.metadata` for two reasons: a ledger write is a
    # single-row upsert (no read-modify-write of the compaction blob, so the
    # two can never clobber each other), and `GET /api/sessions` does not
    # grow the row with text it never renders. Additive: a database without
    # the row is simply an empty ledger.
    """
    CREATE TABLE IF NOT EXISTS session_workstate (
        session    TEXT PRIMARY KEY,
        state      TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
    )
    """,
]

_DDL_V13: list[str] = [
    # T803 — guest data scope. `owner_code_id` is the pairing-code digest that
    # created the row, so "my session" is a stored fact rather than something
    # inferred from a header (a guest cannot claim another code's session).
    # Host-created rows keep `NULL`, which is also what every pre-T803 row reads
    # back as — the wire shape of an existing session is unchanged, and the
    # column is added behind the `PRAGMA table_info` guard in `_migrate` because
    # `ALTER TABLE ... ADD COLUMN` is not idempotent.
    "ALTER TABLE sessions ADD COLUMN owner_code_id TEXT",
    # A guest's own sessions are looked up by exactly this column on every list
    # page and on every event; without an index that is a full table scan.
    "CREATE INDEX IF NOT EXISTS idx_sessions_owner"
    " ON sessions(owner_code_id) WHERE owner_code_id IS NOT NULL",
]

_DDL_V14: list[str] = [
    # T816 — who spoke. One row per message; `actor_kind` is `host` / `guest`,
    # `pairing_id` is the stable `PairingEntry.id` (a uuid, **not** the code
    # digest) and `label` is a snapshot of the visitor's display name at the
    # moment they sent the message: revoking the code or renaming the visitor
    # later must not rewrite what the conversation says about who was there.
    #
    # Deliberately a *separate table*, never a column on `messages`: the
    # transcript reader (`Agent._transcript_units` → provider payload) and the
    # compaction input read message rows, so identity stored there would reach
    # the model. Kept apart, "the model cannot see the author" is structural —
    # and `Store.list_messages` still returns the pre-v14 column set unchanged.
    #
    # No foreign key to `messages`: a row is written right after its message in
    # the same call, `PRAGMA foreign_keys` is per-connection, and a delete
    # clears this table explicitly (`_delete_session_rows`) exactly like the
    # other per-session tables. A missing row is `{"kind":"unknown"}` on the
    # wire, which is also what every pre-v14 message reads back as.
    """
    CREATE TABLE IF NOT EXISTS message_authors (
        message_id TEXT PRIMARY KEY,
        session    TEXT NOT NULL,
        actor_kind TEXT,
        pairing_id TEXT,
        label      TEXT,
        at         TEXT
    )
    """,
    # The read path is always "every author of one session" (REST history, the
    # snapshot, `GET …/participants`), so the index is on `session`.
    "CREATE INDEX IF NOT EXISTS idx_message_authors_session ON message_authors(session)",
]

_DDL_V15: list[str] = [
    # T824 — a pairing code authenticates a *device*, but permissions belong to
    # a *person*. One row per person, and the codes that person holds live in
    # this row's `codes` JSON array (contract §43.9):
    #
    #   [{"code_id": "<base64url sha256>", "id": "<uuid>", "label": "访客",
    #     "machine_id": "…", "client_token_hash": null,
    #     "created_at": "…Z", "expires_at": "…Z"|null, "revoked_at": null}]
    #
    # A separate `pairings` table was rejected: "which codes belong to this
    # person" is always read and written as one unit (the list the UI shows),
    # and a second table would make every add/revoke a two-table transaction
    # for a value that is only ever 0–3 entries long. The whole column is
    # read-modify-written, so every writer takes `BEGIN IMMEDIATE` on this
    # table — a lost update here is a silently unusable pairing code.
    #
    # `name` is the placeholder `未命名` until a human renames it; the unique
    # index is **partial** so several not-yet-named visitors can share the
    # placeholder (the migration from `pairing.json` creates one row per code,
    # i.e. possibly several `未命名` rows) while every real name stays unique.
    """
    CREATE TABLE IF NOT EXISTS guest_users (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL DEFAULT '未命名',
        note            TEXT NOT NULL DEFAULT '',
        avatar          TEXT,
        email           TEXT,
        tags            TEXT NOT NULL DEFAULT '[]',
        enabled         INTEGER NOT NULL DEFAULT 1,
        token_quota_in  INTEGER,
        token_quota_out INTEGER,
        codes           TEXT NOT NULL DEFAULT '[]',
        role            TEXT NOT NULL DEFAULT 'member',
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
    )
    """,
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_guest_users_name"
    " ON guest_users(name) WHERE name <> '未命名'",
    # T824 — the capability policy, replacing `guest-policy.json`. `scope` is
    # `default` / `user` / `code` and `ref` is the empty string for `default`,
    # a `guest_users.id` for `user` and a code digest (`code_id`) for `code`;
    # resolution is code > user > default (§43.9.2). Only bits that differ from
    # the built-in default are stored, exactly like the JSON document stored
    # `codes[<id>]` as a diff, so a row per capability cannot rot into a full
    # copy of a matrix that later changes.
    """
    CREATE TABLE IF NOT EXISTS guest_policy (
        scope      TEXT NOT NULL,
        ref        TEXT NOT NULL DEFAULT '',
        capability TEXT NOT NULL,
        state      TEXT NOT NULL,
        PRIMARY KEY (scope, ref, capability)
    )
    """,
]

_DDL_V16: list[str] = [
    # T1028 — *who initiated* the ask. `permissions` records what the model asked
    # for; without an initiator nothing can tell "the visitor who typed the
    # prompt" from "the host", so a guest holding `permissions.approve` could
    # settle the `write` its own sentence caused. The column is the identity that
    # opened the turn (`nini_core.authors` view: `{"kind": "guest", "id", "label"}`
    # / `{"kind": "host"}`), written by the same INSERT as the row so a row that
    # exists always says who caused it. Read back only by the permission gate,
    # never by a provider payload.
    "ALTER TABLE permissions ADD COLUMN author TEXT",
]

_DDL_V18: list[str] = [
    # T815 — *how* the decision was reached, next to *which client* (`by`).
    # Written by the conditional resolve UPDATE; NULL for policy/timeout/restart
    # closures and pre-v18 rows, so "no source was claimed" is never guessed.
    "ALTER TABLE permissions ADD COLUMN resolved_by_source TEXT",
]

_DDL_V19: list[str] = [
    # T1233 — the prompt's idempotency key is stored on the message row itself.
    # The `prompt_keys` ledger expires after 24 h and is in-memory for the stub;
    # reverse-looking-up from it made old messages lose `client_request_id`.
    # Nullable: unkeyed/assistant/imported rows keep NULL, exactly absent on wire.
    "ALTER TABLE messages ADD COLUMN client_request_id TEXT",
]

#: T1233 v19 backfill, kept out of `_DDL_V19` because it reads `prompt_keys`:
#: a synthetic pre-v2 fixture (v9/v3 databases built from `MIGRATIONS[1]`)
#: never created that table, and SQLite rejects the statement at prepare time
#: even when `messages` is empty. Callers run it only when the ledger exists.
BACKFILL_V19_SQL = (
    "UPDATE messages SET client_request_id ="
    " (SELECT key FROM prompt_keys WHERE prompt_keys.message_id = messages.id"
    "  ORDER BY created_at LIMIT 1)"
    " WHERE client_request_id IS NULL"
    " AND EXISTS (SELECT 1 FROM prompt_keys WHERE prompt_keys.message_id = messages.id)"
)

_DDL_V20: list[str] = [
    # T823 — `/api/usage/stats` aggregates `console_calls.usage_json` over a
    # time window. The existing `idx_console_calls_session` starts with
    # `session`, so a range on `started_at` could not use it; this index lets
    # the range scan stop at the window's edges (the service reports the
    # EXPLAIN QUERY PLAN and a measured elapsed time). Additive: no row changes.
    "CREATE INDEX IF NOT EXISTS idx_console_calls_started ON console_calls(started_at, session)",
]

_DDL_V21: list[str] = [
    # P1 (2026-12-17): the instruction state. `session_instruction_state`
    # is "what this session's model was last told" — one row per source key
    # (`agents:<abs path>`, `core/date`) plus the special `section` row that
    # hashes the frozen AGENTS.md section kept in the system prompt.
    # `instruction_blob` is the text behind a hash (the frozen section and any
    # source text worth re-rendering); content-addressed, so writing the same
    # text twice is a no-op. Additive: no existing row changes.
    "CREATE TABLE IF NOT EXISTS session_instruction_state ("
    " session_id TEXT NOT NULL,"
    " key TEXT NOT NULL,"
    " hash TEXT NOT NULL,"
    " updated_at TEXT NOT NULL,"
    " PRIMARY KEY (session_id, key)"
    ")",
    "CREATE TABLE IF NOT EXISTS instruction_blob ("
    " hash TEXT PRIMARY KEY,"
    " text TEXT NOT NULL,"
    " created_at TEXT NOT NULL"
    ")",
]

_DDL_V17: list[str] = [
    # T1124 — the same fact on the decision card. `questions` records what the
    # model asked a person; without an initiator a visitor sharing the session
    # (the echo bucket is a shared area) could settle a card the *host's* turn —
    # or another visitor's turn — raised, which is the same "who decides for
    # whom" defect T1028 closed for approvals. Written by the same INSERT that
    # creates the row (`QuestionManager.request(author=…)`), so a row that exists
    # always says who was asked; read back only by the service's answer gate,
    # never by a provider payload or the wire (`_question_payload` whitelists).
    "ALTER TABLE questions ADD COLUMN author TEXT",
]

MIGRATIONS: dict[int, list[str]] = {
    1: _DDL_V1,
    2: _DDL_V2,
    3: _DDL_V3,
    4: _DDL_V4,
    5: _DDL_V5,
    6: _DDL_V6,
    7: _DDL_V7,
    8: _DDL_V8,
    9: _DDL_V9,
    10: _DDL_V10,
    11: _DDL_V11,
    12: _DDL_V12,
    13: _DDL_V13,
    14: _DDL_V14,
    15: _DDL_V15,
    16: _DDL_V16,
    17: _DDL_V17,
    18: _DDL_V18,
    19: _DDL_V19,
    20: _DDL_V20,
    21: _DDL_V21,
}

#: Indexes that must exist on any store this build opens, independent of the
#: stamped version: a database can be marked current yet miss an index (a
#: hand-edited file, a `DROP INDEX`, a VACUUM/replace restore). Checked against
#: `PRAGMA index_list` so re-opening is a no-op rather than a rebuild.
_REQUIRED_INDEXES: tuple[tuple[str, str, str], ...] = (
    # T673: the sort key of `GET /api/search/recent` is *message-level*
    # (`messages.created_at`, `messages.id`), so the index must be too. Building
    # it on `parts` (one message = many parts) would give the page a different
    # total order than the one it pages on — the exact defect the design fixed.
    # Created here rather than in a versioned migration so a database already
    # stamped at the current version still gets it (one pragma on a normal open).
    (
        "messages",
        "idx_messages_created",
        "CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC, id ASC)",
    ),
    (
        "parts",
        "idx_parts_session_type",
        "CREATE INDEX IF NOT EXISTS idx_parts_session_type ON parts(session, type)",
    ),
    (
        "console_calls",
        "idx_console_calls_session",
        "CREATE INDEX IF NOT EXISTS idx_console_calls_session"
        " ON console_calls(session, started_at DESC)",
    ),
    (
        "console_calls",
        "idx_console_calls_started",
        "CREATE INDEX IF NOT EXISTS idx_console_calls_started"
        " ON console_calls(started_at, session)",
    ),
    # T816: every author read is "by session", and a database stamped v14 can
    # still be missing the index (a hand-edited file, a DROP INDEX, a restore).
    (
        "message_authors",
        "idx_message_authors_session",
        "CREATE INDEX IF NOT EXISTS idx_message_authors_session ON message_authors(session)",
    ),
    # T824: `name` uniqueness is what turns "rename to a taken name" into a 409
    # instead of a silent duplicate person. Same rule as above — a stamped v15
    # database can still be missing it.
    (
        "guest_users",
        "idx_guest_users_name",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_guest_users_name"
        " ON guest_users(name) WHERE name <> '未命名'",
    ),
)


# ---------------------------------------------------------------------------
# Transcript search (`GET /api/search`)
#
# The visible text of a conversation lives in `parts.text` for `type='text'`
# rows, **not** in `messages.content`: the runtime writes the prompt and the
# answer as a part as well, and `messages.content` is the mirror that REST
# history and the next turn's transcript fall back to. Measured on a real
# 753-session database (111 k messages, 211 k parts): every one of the 19 k
# messages with a non-empty `content` has a non-empty text part, i.e. indexing
# both columns would double the index for the same sentence. So the index
# follows `parts` only.
#
# `reasoning` parts are excluded by default: they are the biggest text class on
# real data (132 MB against 12 MB of answers) and a chain-of-thought is not
# something a user searches their history for. `NINI_SEARCH_INDEX_REASONING=1`
# (`SqliteStore(index_reasoning=True)`) widens the corpus to `text` +
# `reasoning` for anyone who does want it; docs/API.md §25.8 has the measured
# size/latency/recall cost. `tool`/`file` parts carry no `text` at all.
#
# The index is FTS5 with the **trigram** tokenizer (SQLite 3.34+), the only
# built-in tokenizer that matches substrings of CJK text: `unicode61` treats a
# run of ideographs as one token, so `世界` would never match `你好世界`. The
# price is trigram's documented 3-character floor — a shorter query cannot use
# the index and is answered by a LIKE scan (reported as `degraded`), exactly
# like a SQLite build without fts5.
# ---------------------------------------------------------------------------

#: Switch for T672. Off unless set to an explicit truthy value — a typo must not
#: silently change what the index contains (and therefore what a search finds).
SEARCH_INDEX_REASONING_ENV = "NINI_SEARCH_INDEX_REASONING"

#: The corpus definition, as a stable tag. It is written into the bookkeeping row
#: and into the cursor `epoch`: flipping the switch changes the set of indexed
#: documents, so an old cursor must be rejected (`index_changed`) instead of
#: resuming over a corpus it was never computed against (T669 + T672).
SEARCH_FLAVOR_TEXT = "text"
SEARCH_FLAVOR_REASONING = "text+reasoning"


def search_index_reasoning(environ: Mapping[str, str] | None = None) -> bool:
    """Does the environment ask for `reasoning` parts in the index? (T672)

    `1` / `true` / `yes` / `on` (case-insensitive) turns it on; unset, empty,
    `0` and anything unrecognised keep the 0.5.0 default (text only). The switch
    is read once per store, at construction — flipping it is a restart, which is
    also what makes the cursor epoch change.
    """
    source = os.environ if environ is None else environ
    raw = (source.get(SEARCH_INDEX_REASONING_ENV) or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _search_type_sql(reasoning: bool) -> str:
    """The indexed `parts.type` set as an SQL literal list (never user input)."""
    return "'text','reasoning'" if reasoning else "'text'"


def _search_ddl(reasoning: bool = False) -> tuple[str, ...]:
    """FTS5 table, bookkeeping and sync triggers for one corpus definition.

    The rowid of an indexed row **is** the `parts.rowid`, so a write, an upsert
    (`ON CONFLICT(id) DO UPDATE`) and a delete each touch exactly one index row,
    and the join back to `parts` for the hit's metadata is a rowid lookup.

    The triggers are dropped and recreated on every open because the type
    predicate is part of what "the index" means: a daemon that flips the
    reasoning switch must not keep indexing the old type set through a trigger
    created by `IF NOT EXISTS`.
    """
    types = _search_type_sql(reasoning)
    return (
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS search_parts_fts USING fts5(
            body,
            tokenize='trigram'
        )
        """,
        # Back-fill bookkeeping: the highest `parts.rowid` already indexed, so a
        # re-open only catches up on rows written while the index was absent.
        # `flavor` records the corpus those rows were selected with.
        """
        CREATE TABLE IF NOT EXISTS search_index_meta (
            source     TEXT PRIMARY KEY,
            built_upto INTEGER NOT NULL DEFAULT 0,
            built_at   TEXT,
            flavor     TEXT
        )
        """,
        "DROP TRIGGER IF EXISTS parts_search_insert",
        # One trigger per event, and the update is a *single* statement: two
        # triggers would fire in an unspecified order, and an insert that runs
        # before its delete collides with the existing rowid (`constraint failed`).
        f"""
        CREATE TRIGGER parts_search_insert AFTER INSERT ON parts
        WHEN new.type IN ({types}) AND new.text IS NOT NULL AND length(new.text) > 0
        BEGIN
            INSERT INTO search_parts_fts(rowid, body) VALUES (new.rowid, new.text);
        END
        """,
        "DROP TRIGGER IF EXISTS parts_search_update",
        f"""
        CREATE TRIGGER parts_search_update
        AFTER UPDATE OF text, type ON parts
        BEGIN
            DELETE FROM search_parts_fts WHERE rowid = old.rowid;
            INSERT INTO search_parts_fts(rowid, body) SELECT new.rowid, new.text
             WHERE new.type IN ({types}) AND new.text IS NOT NULL AND length(new.text) > 0;
        END
        """,
        "DROP TRIGGER IF EXISTS parts_search_delete",
        """
        CREATE TRIGGER parts_search_delete AFTER DELETE ON parts
        BEGIN
            DELETE FROM search_parts_fts WHERE rowid = old.rowid;
        END
        """,
    )


#: Source table of the index and its bookkeeping key in `search_index_meta`.
SEARCH_SOURCE = "parts"
#: The virtual table itself (also spelled out in `_search_ddl`).
SEARCH_FTS_TABLE = "search_parts_fts"


# ---------------------------------------------------------------------------
# CJK 2-char bigram index (T683)
#
# `trigram` cannot answer a 2-character query at all: the tokenizer emits one
# token per 3 characters, so `检索` is *zero* tokens and `MATCH '"检索"'` returns
# 0 rows without an error (measured; see the design doc §2). Those queries are
# answered today by a full `LIKE '%q%'` scan — 170–200 ms on the real database,
# 300–600× the indexed path — ordered by write time, i.e. by nothing.
#
# This second derived table fixes both halves for exactly one shape of query:
# **two CJK characters**. Its body is not the text but the text's adjacent
# CJK-CJK pairs (`今天我们来检索短查询` → `今天 天我 … 检索 索短 …`), written
# through `unicode61`, so each pair is one token and "does this text contain
# `检索`" is an exact token match. `bm25()` then supplies a real relevance
# signal (term frequency + length normalisation), and the page keeps the
# `(rank, parts.rowid)` keyset the trigram page already uses.
#
# Deliberate limits, each one a decision rather than an omission:
#
# * **CJK-CJK pairs only.** Generating a pair per character of a 10 KB English
#   log would inflate the index for a query nobody measured to be slow; ASCII
#   and punctuated 2-char queries keep the LIKE path, unchanged.
# * **Not a replacement for trigram.** `unicode61` does no substring matching,
#   so `messages`/`ssage`-style identifier queries must keep going to trigram.
# * **The write path only enqueues** (`search_bigram_queue`): building the body
#   synchronously in the `parts` trigger holds SQLite's single write lock for
#   191 ms on an 8 KB part. A background worker builds it in short batches.
# * **Derived data, not schema.** Like `search_parts_fts`, the tables live in
#   `_ensure_search_index()`, so a SQLite build without fts5 still opens the
#   database; rollback is three `DROP TABLE`s and one `DELETE FROM meta`.
# ---------------------------------------------------------------------------

#: The character blocks a bigram covers. **One definition, two readers**: the
#: generator (`_bigram_body`) and the query router (`_is_cjk_pair`) both derive
#: from this tuple, and the test suite pins them against the same sample. A
#: hand-written SQL range list is how `Extension A` / kana / hangul queries end
#: up silently returning zero rows — there is no error, just missing hits.
SEARCH_CJK_RANGES: tuple[tuple[int, int], ...] = (
    (0x1100, 0x11FF),  # Hangul Jamo (compatibility block)
    (0x3040, 0x30FF),  # Hiragana + Katakana
    (0x31F0, 0x31FF),  # Katakana phonetic extensions
    (0x3400, 0x4DBF),  # CJK Unified Ideographs Extension A
    (0x4E00, 0x9FFF),  # CJK Unified Ideographs
    (0xAC00, 0xD7AF),  # Hangul syllables
    (0xF900, 0xFAFF),  # CJK compatibility ideographs
    (0xFF66, 0xFF9F),  # Halfwidth Katakana
    (0x20000, 0x2FA1F),  # CJK Extensions B–F + compatibility supplement
)


def _cjk_char_class() -> str:
    """`SEARCH_CJK_RANGES` as a regex character-class body (`\\U00003400-\\U00004DBF`)."""
    return "".join(f"\\U{low:08x}-\\U{high:08x}" for low, high in SEARCH_CJK_RANGES)


#: Runs of CJK characters. Built once from the tuple above; `finditer` walks a
#: body at C speed, which is what keeps generation inside the worker's batch
#: budget: the SQL `WITH RECURSIVE` version of the same thing measured 190 ms for
#: 4 000 characters against 0.7 ms here (design doc §3.4 measured the trigger
#: version, i.e. what made an 8 KB part hold the write lock for 191 ms).
_BIGRAM_RUN = re.compile(f"[{_cjk_char_class()}]+")


def _is_cjk_char(char: str) -> bool:
    """Is `char` inside the bigram's alphabet? (`SEARCH_CJK_RANGES`, nothing else)"""
    if len(char) != 1:
        return False
    codepoint = ord(char)
    return any(low <= codepoint <= high for low, high in SEARCH_CJK_RANGES)


def _is_cjk_pair(query: str) -> bool:
    """Should this query take the bigram index? Exactly two CJK characters."""
    return len(query) == SEARCH_BIGRAM_MIN_CHARS and all(_is_cjk_char(ch) for ch in query)


def _bigram_body(text: str) -> str:
    """`text`'s adjacent CJK-CJK pairs, space separated (the FTS5 body).

    Pairs never straddle a non-CJK character: `检索 abc 短查询` yields
    `检索 短查 查询`, which is what makes "bigram hit ⇔ the text contains the
    pair" true, and therefore what makes the differential test in §6.2 a hard
    gate instead of a statistical one.
    """
    if not text:
        return ""
    pairs: list[str] = []
    for match in _BIGRAM_RUN.finditer(text):
        run = match.group()
        if len(run) > 1:
            pairs.extend(run[index : index + 2] for index in range(len(run) - 1))
    return " ".join(pairs)


#: Bookkeeping key of the bigram index in `search_index_meta` (its own row).
SEARCH_BIGRAM_SOURCE = "parts:bigram"
SEARCH_BIGRAM_FTS_TABLE = "search_bigram_fts"
#: `map` = "this part has been processed by the worker". The reconcile ANTI JOIN
#: reads it instead of the FTS shadow tables: it is a small index-only table
#: (25 k rows ≈ 200 KB), and a part whose text has no CJK pair still needs a row
#: here — otherwise every open would re-enqueue it forever.
SEARCH_BIGRAM_MAP_TABLE = "search_bigram_map"
#: The outbox: a `parts` write only inserts a rowid here (guarded by
#: `WHERE NOT EXISTS`, so a part rewritten five times queues once). Measured
#: ≈19 µs on top of a 108 µs `parts` write on the real copy.
SEARCH_BIGRAM_QUEUE_TABLE = "search_bigram_queue"
#: Version tag of the bigram criterion. Changing the alphabet or the pair rule
#: changes what a token means, so it changes this tag: the index is wiped, the
#: corpus re-enqueued, and every `bigram` cursor is restarted (T683 §5.4).
SEARCH_BIGRAM_FLAVOR = "cjk-bigram-v1"
#: The shortest query the bigram index can answer. `SEARCH_MIN_CHARS` stays the
#: trigram floor: lowering it to 2 would route 2-char queries into a tokenizer
#: that returns zero rows for them (measured), i.e. an empty page instead of a
#: slow one. Two facts, two names.
SEARCH_BIGRAM_MIN_CHARS = 2
#: The cursor `mode` value of a bigram page. **Never** reported by
#: `/api/info.mode`, whose vocabulary is `fts5` / `like` / `null` — this value
#: only travels inside the opaque cursor, where it stops a bigram anchor from
#: being resumed as a trigram (or LIKE) page.
SEARCH_BIGRAM_MODE = "bigram"
#: `BEGIN IMMEDIATE` budgets for one worker batch (design §3.4).
SEARCH_BIGRAM_BATCH_ROWS = 200
SEARCH_BIGRAM_BATCH_CHARS = 4000
#: Floor of the adaptive character budget: after an overrunning batch the budget
#: halves, but never below this (a batch must still make progress).
SEARCH_BIGRAM_BATCH_CHARS_MIN = 500
#: Idle behaviour of the background indexer: park on `stop` for this long, and
#: reconcile every this-many seconds (the only scan of `parts` in the design, so
#: it is deliberately not on a per-batch cadence).
BIGRAM_IDLE_SLEEP_S = 0.25
BIGRAM_REPAIR_INTERVAL_S = 300.0

#: How long one write waits *inside* SQLite for another connection's lock
#: before it gives up (``PRAGMA busy_timeout``). It is a stall budget, not a
#: correctness budget: a write that exceeds it is retried (see
#: :data:`BUSY_WRITE_ATTEMPTS`), because "the other writer was slow" must never
#: be turned into "this turn failed".
BUSY_TIMEOUT_MS = 5000
#: Attempts for a write SQLite already refused with ``SQLITE_BUSY``. Each
#: attempt may itself wait :data:`BUSY_TIMEOUT_MS`, so this is generous on
#: purpose: the alternative (one try) means a 2-vCPU CI box running the suite
#: turns a stalled neighbour into a killed turn — measured on run 49136061326,
#: where ``update_session`` raised ``database is locked`` and `_turn` logged
#: "turn failed", leaving the session with an ``error`` event and no
#: ``part.delta`` at all.
BUSY_WRITE_ATTEMPTS = 12
#: Low-frequency threshold for :attr:`SqliteStore.busy_progress` notifications
#: (T1149). A held 5 s busy window already separates attempts, so this is a
#: ceiling on chatter rather than a debounce of a spin: the reader gets at most
#: one progress signal per interval while a turn waits out a long lock.
BUSY_PROGRESS_INTERVAL_MS = 2000
#: T1392: rows per single-statement `DELETE` when `SqliteStore.delete_events`
#: removes verified archive rows from `events`. Each chunk is one autocommit
#: statement through `_write` (busy-retried, one write lock hold of a few ms),
#: so a 50 000-row retention batch never becomes one long write lock and a
#: turn write can interleave between chunks.
EVENT_DELETE_CHUNK = 1000
#: T1005 import transaction chunking: messages (plus their parts) per
#: ``BEGIN IMMEDIATE ... COMMIT`` inside one :meth:`SqliteStore.import_upsert`
#: call. The service sends up to 500 messages per batch; 100 keeps one chunk's
#: lock hold well under the 5 s busy window even on a heavily loaded box, while
#: batches of at most 100 messages stay one atomic transaction as before.
#: Measured on a 8-core Mac during load ~200: 500 messages x 6 parts held the
#: write lock ~1.9 s per batch and an online ``append_event`` waited 7.7 s
#: (busy_timeout 5 s + one retry); see the T1258 report for the full numbers.
IMPORT_TX_MESSAGES = 100
#: When a shared-connection write is waiting for the file lock at a chunk
#: boundary, the importer pauses (checking every poll) at most this long so
#: SQLite's busy callback can acquire the lock. Zero cost when nobody waits.
IMPORT_TX_YIELD_POLL_S = 0.005
IMPORT_TX_YIELD_MAX_S = 0.5


@dataclass(frozen=True, slots=True)
class BusyWriteBudget:
    """How many busy/locked refusals one write absorbs before it gives up.

    One number, because one attempt has a known worst cost: the connection's
    ``PRAGMA busy_timeout`` (:data:`BUSY_TIMEOUT_MS`). ``attempts=1`` is
    therefore "wait at most one busy window"; ``attempts=12`` is "the file may
    legitimately be held for a minute" (see :data:`BUSY_WRITE_ATTEMPTS`).

    **Which budget a write gets is not a property of the statement.** The same
    ``INSERT INTO messages`` serves a turn (nobody is blocked on a response —
    the user is already watching the stream) and an ``POST /api/sessions/{id}
    /prompt`` (a client is waiting on the other end, and 63 s of it is a hang).
    It is a property of *who is waiting*, so it is injected instead of retyped:
    :func:`write_budget_scope` sets it for one HTTP request, and a turn task
    resets to :data:`TURN_WRITE_BUDGET` when it starts (T1104). Two numbers,
    one definition each — never a second copy at a call site.
    """

    #: ``turn`` / ``request``; appears in the log line and in the 503 body.
    name: str
    #: How many ``SQLITE_BUSY`` refusals the write absorbs. ``1`` means "no
    #: retry at all": the single attempt already spends up to one busy window.
    attempts: int
    #: What a ``503 store_busy`` tells the client to wait before retrying. The
    #: turn path never answers a client, so it only carries the same number its
    #: patience is made of.
    retry_after_ms: int

    @property
    def worst_ms(self) -> float:
        """Worst wall time of one write under this budget (docs, logs, tests).

        Derived, never stored: every attempt may spend a full
        :data:`BUSY_TIMEOUT_MS` inside SQLite, and the pauses between attempts
        come from the same :func:`_busy_backoff_s` the loop uses — so the number
        printed by a doc cannot drift from the number the loop spends.
        """
        backoff_ms = sum(_busy_backoff_s(attempt) for attempt in range(1, self.attempts)) * 1000
        return self.attempts * BUSY_TIMEOUT_MS + backoff_ms


def _busy_backoff_s(attempt: int) -> float:
    """The pause after refusal number *attempt* (1-based), in seconds.

    Small and capped: the wait that matters happens *inside* SQLite
    (:data:`BUSY_TIMEOUT_MS`); this only stops a retry loop from becoming a spin.
    """
    return min(0.05 * attempt, 0.5)


#: The budget for **turn** bookkeeping (status rows, messages, parts, events).
#: Long on purpose: the user is watching a stream, a stalled neighbour must
#: never become "this turn failed" (T1098, CI run 49136061326).
TURN_WRITE_BUDGET = BusyWriteBudget(
    name="turn",
    attempts=BUSY_WRITE_ATTEMPTS,
    retry_after_ms=BUSY_TIMEOUT_MS,
)
#: The budget for a write made **inside an HTTP request** (T1104).
#:
#: One attempt — no application-level retry, but the attempt is still allowed
#: its full SQLite busy window, so a transient neighbour (a bigram batch commit,
#: the console/import transaction) is ridden out exactly as before. What it no
#: longer does is spend *twelve* windows: past the first one the client is told
#: ``503 store_busy`` with a concrete ``retry_after_ms`` instead of being held
#: for a minute. The request path's worst case is `BUSY_TIMEOUT_MS` by
#: construction (`worst_ms`), and it is a *refusal*, not a silent success:
#: nothing was written.
REQUEST_WRITE_BUDGET = BusyWriteBudget(
    name="request",
    attempts=1,
    retry_after_ms=1000,
)

#: The budget a write gets when its caller injected none. ``TURN`` is the
#: conservative default: code that forgets to scope keeps today's patience
#: instead of acquiring a new, shorter one by accident.
_write_budget: contextvars.ContextVar[BusyWriteBudget] = contextvars.ContextVar(
    "nini_write_budget", default=TURN_WRITE_BUDGET
)

#: True while the current task (or a child task it spawned) is inside
#: ``SqliteStore._write_transaction()``. ``EventBus.publish`` consults this via
#: :attr:`SqliteStore.in_transaction` so a publish inside a transaction cannot
#: silently broadcast first and roll back afterwards (T1020). It is task-local
#: on purpose: a *concurrent* publish from another coroutine while a console /
#: import transaction is open on the dedicated connection is normal and safe
#: (that writer writes on `_tx_conn`, the event on the shared `_db`).
_in_write_transaction: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "nini_in_write_transaction", default=False
)


def current_write_budget() -> BusyWriteBudget:
    """The budget a write in this context gets (see :func:`write_budget_scope`)."""
    return _write_budget.get()


@contextlib.contextmanager
def write_budget_scope(budget: BusyWriteBudget) -> Iterator[None]:
    """Run a block with *budget* as the patience of every write inside it.

    The one place an HTTP handler says "a human is waiting on this": the service
    wraps the routes that answer a request whose writes are synchronous with the
    response (``POST /api/sessions``, ``PATCH /api/sessions/{id}``,
    ``POST /api/sessions/{id}/prompt``) in ``write_budget_scope(
    REQUEST_WRITE_BUDGET)``, and every store write those handlers reach —
    messages, authors, parts, events, project rows — refuses with
    :class:`~nini_core.errors.StoreBusy` after one busy window instead of
    retrying for a minute.

    A task spawned *inside* the scope inherits it (that is how ``ContextVar``
    works), which is right for a helper that finishes the same response and
    wrong for anything that outlives the request — a turn (``Agent.start``) or
    any other background task (:func:`spawn_in_turn`). Both reset to
    :data:`TURN_WRITE_BUDGET`, and ``test_write_budget_by_path.py`` pins it.
    """
    token = _write_budget.set(budget)
    try:
        yield
    finally:
        _write_budget.reset(token)


def spawn_in_turn[T](coro: Coroutine[Any, Any, T], *, name: str | None = None) -> asyncio.Task[T]:
    """Start a long-lived background task on :data:`TURN_WRITE_BUDGET` (T1146).

    ``asyncio.create_task`` copies the *creating* context, so a background task
    started from an HTTP handler (queue drain, break retire watcher, steer
    timeout, scheduled loop round, background compaction) would silently inherit
    the handler's ``REQUEST_WRITE_BUDGET`` and give up on the first busy window —
    the exact regression T1098/T1104 fixed for turns, one layer down. This
    helper opens a fresh ``write_budget_scope(TURN_WRITE_BUDGET)`` inside the
    new task before awaiting *coro*; the caller's own scope is untouched.

    **Every background task launch point in core that can be reached from a
    request handler must go through this helper.** A raw ``create_task`` /
    ``ensure_future`` at such a point is a bug.
    """

    async def _run() -> T:
        with write_budget_scope(TURN_WRITE_BUDGET):
            return await coro

    task = asyncio.create_task(_run(), name=name)

    def _dispose_unstarted(_finished: asyncio.Task[T]) -> None:
        # A task cancelled before its first step never entered ``_run``; close
        # the inner coroutine so it is not garbage-collected "never awaited".
        if getattr(coro, "cr_frame", None) is not None:
            coro.close()

    task.add_done_callback(_dispose_unstarted)
    return task


#: The **title tier**, as SQL. `?2` is the query's `%literal%` LIKE pattern
#: (built by :func:`_search_like_pattern`), and a session whose **title**
#: contains the query sorts ahead of the rest: `0` for a title hit, `1` else.
#:
#: This is a *tier*, not a score offset. Measured on the 180-query set (T679,
#: focus n=166): adding it as a leading sort key moved MRR by **+0.030**
#: (95% paired-bootstrap CI [+0.009, +0.057]) while Recall@5 stayed flat
#: (+0.006, CI [−0.002, +0.015]); a `rank + k*tier` variant is a different
#: order and has not been measured, so it is not what this constant is.
#:
#: It is spelled once and the statement is built from it, so a test can assert
#: `SEARCH_TITLE_TIER_SQL in SEARCH_MESSAGES_SQL` instead of retyping the CASE.
SEARCH_TITLE_TIER_SQL = "CASE WHEN s.title LIKE ?2 ESCAPE '\\' THEN 0 ELSE 1 END"

#: Identity of the ordering that :data:`SEARCH_TITLE_TIER_SQL` introduces. It
#: travels **only** in the trigram page's cursor epoch: a cursor is a position
#: in one ordering, so a page issued by the pre-tier order must not be resumed
#: by the tiered one (its `(rank, rowid)` anchor has no tier to compare).
#: A LIKE or bigram page keeps its epoch byte-for-byte — neither orders by tier.
SEARCH_RANKER_TITLE_TIER = "ranker:v2-title"

#: The indexed statement. Parameters: `?1` the MATCH phrase, `?2` the `%q%`
#: pattern the title tier compares against, `?3`/`?4`/`?5` the keyset anchor
#: (**tier, rank, rowid**; all NULL on a first page), `?6` the row cap.
#:
#: Two invariants make this pageable (T669; `LIMIT`/`OFFSET` is deliberately
#: not used — an offset walk gets slower the deeper it goes and, under a
#: mutating index, silently repeats or skips rows):
#:
#: 1. **A total order.** `bm25()` is *lower is better* and ties are the rule,
#:    not the exception: two messages with the same text score exactly the same
#:    (measured: 80 matching rows → 18 distinct bm25 values), so `ORDER BY rank`
#:    alone leaves SQLite free to return tied rows in any order per statement —
#:    which is how a strict `rank > cursor` page drops the rest of a tie group.
#:    `(tier, rank, parts.rowid)` is unique per row, so it is a stable keyset.
#:    The tier is *leading* on purpose: it is the whole point of the change, and
#:    putting it after `rank` would make it a no-op (bm25 ties are the exception,
#:    not the rule). Because it leads, the keyset has three keys, not two.
#: 2. **One row per message.** A message can own several matching text parts
#:    (a notice appended mid-turn); `ROW_NUMBER() … PARTITION BY message_id`
#:    keeps its best part, so `has_more`/the cursor describe *messages*, and a
#:    later page can never re-list a message an earlier page already showed.
#:    (Two parts of one message straddling a page boundary is exactly the
#:    duplicate that per-page de-duplication cannot see.)
#:
#: The rowid join is what makes this a lookup
#: (`SEARCH p USING INTEGER PRIMARY KEY (rowid=?)`) instead of a second scan —
#: `EXPLAIN QUERY PLAN` is asserted in the tests, and it still holds through
#: the CTE (`SCAN ranked` is a scan of the materialised matches, never a
#: `SCAN parts`). The `LEFT JOIN sessions` that supplies the title is a second
#: rowid lookup per match; measured as latency-neutral (T679's `A+join` control
#: was byte-identical to `A` in every metric), and `LEFT` so a part whose
#: session row is gone still ranks (at tier 1) instead of vanishing.
_SEARCH_MESSAGES_TEMPLATE = """
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           bm25(search_parts_fts) AS rank,
           p.rowid AS rowid,
           {tier} AS tier
      FROM search_parts_fts
      JOIN parts p ON p.rowid = search_parts_fts.rowid
      LEFT JOIN sessions s ON s.id = p.session
     WHERE search_parts_fts MATCH ?1
),
ranked AS (
    SELECT session, message_id, body, rank, rowid, tier,
           ROW_NUMBER() OVER (
               PARTITION BY message_id ORDER BY tier, rank, rowid
           ) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid, tier
  FROM ranked
 WHERE rn = 1
   AND (
           ?3 IS NULL
        OR tier > ?3
        OR (tier = ?3 AND (rank > ?4 OR (rank = ?4 AND rowid > ?5)))
       )
 ORDER BY tier, rank, rowid
 LIMIT ?6
"""


def search_messages_sql() -> str:
    """The trigram page: title tier, then bm25, then `parts.rowid`."""
    return _SEARCH_MESSAGES_TEMPLATE.format(tier=SEARCH_TITLE_TIER_SQL)


#: Module-level constant because the eval script reads statements off this
#: module by name (`scripts/eval/search/eval_search_rank.py`).
SEARCH_MESSAGES_SQL = search_messages_sql()

#: The degraded statement: no index, newest first (a `rowid DESC` walk can stop
#: as soon as `LIMIT` hits land; an unanchored LIKE cannot seek either way).
#: Parameters: `?1` the `%q%` pattern, `?2` unused (the trigram page's rank
#: anchor; kept so the store has one call shape), `?3` the `rowid` anchor, `?4`
#: the row cap. A LIKE page has no ranking — its keyset is `parts.rowid` alone,
#: descending. The
#: `ROW_NUMBER()` representative is the message's **newest** matching part, which
#: keeps the LIKE cursor consistent with the `rowid DESC` order.
#:
#: `{types}` is the corpus's `parts.type` literal list (`_search_type_sql`), so a
#: daemon that indexes reasoning degrades to exactly the same set of documents.
_SEARCH_MESSAGES_LIKE_TEMPLATE = """
WITH matched AS (
    SELECT session AS session,
           message_id AS message_id,
           text AS body,
           0.0 AS rank,
           rowid AS rowid
      FROM parts
     WHERE type IN ({types}) AND text LIKE ?1 ESCAPE '\\'
),
best AS (
    SELECT session, message_id, body, rank, rowid,
           ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY rowid DESC) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid
  FROM best
 WHERE rn = 1
   AND (?3 IS NULL OR rowid < ?3)
 ORDER BY rowid DESC
 LIMIT ?4
"""


def search_like_sql(reasoning: bool = False) -> str:
    """The LIKE/downgrade page statement for one corpus definition."""
    return _SEARCH_MESSAGES_LIKE_TEMPLATE.format(types=_search_type_sql(reasoning))


SEARCH_MESSAGES_LIKE_SQL = search_like_sql(False)


def _bigram_ddl(reasoning: bool = False) -> tuple[str, ...]:
    """Tables and triggers of the CJK 2-char index (T683).

    Three tables, three triggers, and not one of them may fail the open: a
    SQLite build without fts5 (or without `unicode61`) simply keeps answering
    2-char queries from LIKE, i.e. exactly what 0.5.0 did.

    The triggers **only enqueue**. Building the pair body inside the `parts`
    trigger was the first design: measured 0.16 ms on a 160-char part but
    **191 ms on an 8 KB one** (recursive CTE + `group_concat` + one long FTS
    write), and SQLite has a single writer, so one pasted log held every other
    write for 191 ms. Enqueueing costs ≈19 µs and the tail is paid by the worker
    in its own short transactions.

    `AFTER UPDATE` carries `WHEN old.text IS NOT new.text OR old.type IS NOT
    new.type`: the streaming upsert (`ON CONFLICT(id) DO UPDATE`) rewrites the
    same part on every token, and without the guard each rewrite would enqueue
    an empty batch and move `applied_seq` — i.e. restart every open cursor for
    no change at all.
    """
    types = _search_type_sql(reasoning)
    eligible = f"new.type IN ({types}) AND new.text IS NOT NULL AND new.text <> ''"
    was_eligible = f"old.type IN ({types}) AND old.text IS NOT NULL AND old.text <> ''"
    #: `INSERT … WHERE NOT EXISTS`, **not** `INSERT OR IGNORE`: inside a trigger
    #: fired by `INSERT … ON CONFLICT(id) DO UPDATE`, SQLite applies the *outer*
    #: statement's conflict policy to the trigger body, so `OR IGNORE` becomes
    #: ABORT and the streaming upsert raises `UNIQUE constraint failed` the first
    #: time it rewrites a part whose queue row is still pending. The guard makes
    #: the duplicate impossible instead of asking to have it ignored.
    enqueue = (
        f"INSERT INTO {SEARCH_BIGRAM_QUEUE_TABLE}(part_rowid, enqueued_at)"
        " SELECT new.rowid, datetime('now')"
        f" WHERE NOT EXISTS (SELECT 1 FROM {SEARCH_BIGRAM_QUEUE_TABLE}"
        " WHERE part_rowid = new.rowid)"
    )
    return (
        # `unicode61` on a body that is already space-separated 2-char tokens:
        # a query of two CJK characters is then exactly one token.
        f"""
        CREATE VIRTUAL TABLE IF NOT EXISTS {SEARCH_BIGRAM_FTS_TABLE} USING fts5(
            body,
            tokenize='unicode61'
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS {SEARCH_BIGRAM_MAP_TABLE} (
            part_rowid INTEGER PRIMARY KEY
        )
        """,
        f"""
        CREATE TABLE IF NOT EXISTS {SEARCH_BIGRAM_QUEUE_TABLE} (
            part_rowid  INTEGER PRIMARY KEY,
            enqueued_at TEXT NOT NULL
        )
        """,
        "DROP TRIGGER IF EXISTS parts_bigram_insert",
        f"""
        CREATE TRIGGER parts_bigram_insert AFTER INSERT ON parts
        WHEN {eligible}
        BEGIN
            {enqueue};
        END
        """,
        "DROP TRIGGER IF EXISTS parts_bigram_update",
        # No type filter on the *new* side: a part that stops being indexed
        # (`text` → `tool`, or the text emptied) still has to lose its index
        # row, so the worker must hear about it. The `OR` below enqueues only
        # when one of the two states is indexable, so a tool part's streaming
        # updates do not fill the queue.
        f"""
        CREATE TRIGGER parts_bigram_update
        AFTER UPDATE OF text, type ON parts
        WHEN (old.text IS NOT new.text OR old.type IS NOT new.type)
         AND ({eligible} OR {was_eligible})
        BEGIN
            {enqueue};
        END
        """,
        # Deletes are O(1), so they stay inside the writer's transaction: a
        # surviving index row for a deleted part is a dead link that would eat
        # a top-5 slot even though `_hit` drops it.
        "DROP TRIGGER IF EXISTS parts_bigram_delete",
        f"""
        CREATE TRIGGER parts_bigram_delete AFTER DELETE ON parts
        BEGIN
            DELETE FROM {SEARCH_BIGRAM_FTS_TABLE} WHERE rowid = old.rowid;
            DELETE FROM {SEARCH_BIGRAM_MAP_TABLE} WHERE part_rowid = old.rowid;
            DELETE FROM {SEARCH_BIGRAM_QUEUE_TABLE} WHERE part_rowid = old.rowid;
        END
        """,
    )


#: The bigram page. Same five-parameter shape as :data:`SEARCH_MESSAGES_SQL`
#: plus `?5` (the `%q%` re-check), and the same total order
#: `(bm25 ASC, parts.rowid ASC)` with `ROW_NUMBER()` over messages taken
#: **before** the keyset filter — a message with two matching parts must not be
#: listed twice across a page boundary (T669/T673).
#:
#: `p.text LIKE ?5` re-checks each candidate against the raw text: if the
#: generator and the query ever disagree (a missed character block), the pair
#: body can contain a token the text does not, and this line keeps that false
#: positive out of the page. It cannot catch the opposite (a missing index row);
#: that is what the differential test and the reconcile are for.
_SEARCH_MESSAGES_BIGRAM_TEMPLATE = """
WITH matched AS (
    SELECT p.session AS session,
           p.message_id AS message_id,
           p.text AS body,
           bm25(search_bigram_fts) AS rank,
           p.rowid AS rowid
      FROM search_bigram_fts
      JOIN parts p ON p.rowid = search_bigram_fts.rowid
     WHERE search_bigram_fts MATCH ?1
       AND p.type IN ({types})
       AND p.text LIKE ?5 ESCAPE '\\'
),
ranked AS (
    SELECT session, message_id, body, rank, rowid,
           ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY rank, rowid) AS rn
      FROM matched
)
SELECT session, message_id, body, rank, rowid
  FROM ranked
 WHERE rn = 1
   AND (?2 IS NULL OR rank > ?2 OR (rank = ?2 AND rowid > ?3))
 ORDER BY rank, rowid
 LIMIT ?4
"""


def search_bigram_sql(reasoning: bool = False) -> str:
    """The bigram page statement for one corpus definition."""
    return _SEARCH_MESSAGES_BIGRAM_TEMPLATE.format(types=_search_type_sql(reasoning))


#: Module-level constant because the eval script reads statements off this
#: module by name (`scripts/eval/search/eval_search_rank.py`).
SEARCH_MESSAGES_BIGRAM_SQL = search_bigram_sql(False)


def _bigram_eligible_sql(types: str, prefix: str = "") -> str:
    """The "this part belongs in the index" predicate, as SQL.

    One spelling, used by the one-shot enqueue and by both directions of the
    reconcile; the worker applies the same predicate to the same columns
    (`type in types and text is not None and text != ""`). If it were wider
    here than in the worker, every reconcile would re-enqueue rows the worker
    refuses to build: the queue would never drain and 2-char queries would stay
    on LIKE forever (design §3.4, rule 1).
    """
    return f"{prefix}type IN ({types}) AND {prefix}text IS NOT NULL AND {prefix}text <> ''"


def search_bigram_missing_sql(reasoning: bool = False) -> str:
    """Forward ANTI JOIN: rows that should be indexed but are in neither table."""
    types = _search_type_sql(reasoning)
    return f"""
SELECT p.rowid
  FROM parts p
 WHERE {_bigram_eligible_sql(types, "p.")}
   AND NOT EXISTS (SELECT 1 FROM {SEARCH_BIGRAM_MAP_TABLE} m WHERE m.part_rowid = p.rowid)
   AND NOT EXISTS (SELECT 1 FROM {SEARCH_BIGRAM_QUEUE_TABLE} q WHERE q.part_rowid = p.rowid)
"""


def search_bigram_orphan_sql(reasoning: bool = False) -> str:
    """Backward ANTI JOIN: map rows whose part is gone or no longer indexable."""
    types = _search_type_sql(reasoning)
    return f"""
SELECT m.part_rowid
  FROM {SEARCH_BIGRAM_MAP_TABLE} m
  LEFT JOIN parts p ON p.rowid = m.part_rowid
 WHERE p.rowid IS NULL OR p.type NOT IN ({types}) OR p.text IS NULL OR p.text = ''
"""


# ---------------------------------------------------------------------------
# Newest-first search (`GET /api/search/recent`, T673)
#
# A federated page merges several machines on **one** quantity that exists and
# is comparable everywhere: time. So this endpoint's sort key and its paging key
# are the same total order, `(messages.created_at DESC, messages.id ASC)` —
# `created_at` is the *message's* (not the matching part's) time, so a message
# sorts in one place no matter which of its parts matched.
#
# The bm25 cursor of `/api/search` (`(rank, parts.rowid)`) is deliberately **not**
# reused: its anchor is not the merge order, so two hits inside one millisecond
# would repeat or vanish across a page boundary. This is a separate keyset, and
# the two cursors never cross (`/api/search` keeps its wire shape untouched).
#
# SQLITE text: `created_at` is written by `to_iso`, so both the column and the
# anchor are the same ISO-UTC string and the comparison is a plain string
# compare. A client must echo `next.t` verbatim; re-formatting it (`Z` vs
# `+00:00`, dropped milliseconds) is a different string and therefore a
# different instant in a lexicographic order.
# ---------------------------------------------------------------------------

#: The indexed page. Parameters: `?1` MATCH phrase, `?2`/`?3` the keyset anchor
#: (`before_t`, `before_message_id`; `?2` NULL on a first page), `?4` row cap
#: (`limit + 1`, the extra row is `has_more`).
#:
#: `ROW_NUMBER()` picks **one** row per message (lowest part `idx`) *before* the
#: keyset filter: filtering first would let two parts of one message straddle a
#: page boundary and list the message twice. The representative part supplies
#: the snippet; `messages.created_at` supplies the sort key.
SEARCH_RECENT_SQL = """
WITH matched AS (
    SELECT p.message_id AS message_id,
           p.session AS session,
           p.text AS body,
           m.created_at AS created_at,
           bm25(search_parts_fts) AS rank,
           p.idx AS part_idx,
           p.rowid AS part_rowid
      FROM search_parts_fts
      JOIN parts p    ON p.rowid = search_parts_fts.rowid
      JOIN messages m ON m.id = p.message_id
     WHERE search_parts_fts MATCH ?1
),
best AS (
    SELECT message_id, session, body, created_at, rank,
           ROW_NUMBER() OVER (PARTITION BY message_id
                              ORDER BY part_idx, part_rowid) AS rn
      FROM matched
)
SELECT message_id, session, body, created_at, rank
  FROM best
 WHERE rn = 1
   AND (?2 IS NULL OR created_at < ?2 OR (created_at = ?2 AND message_id > ?3))
 ORDER BY created_at DESC, message_id ASC
 LIMIT ?4
"""

#: The degraded page (short query, no fts5, or a broken index). Driven from
#: `messages` so the *same* `(created_at DESC, id ASC)` index walks it in page
#: order and `LIMIT` can stop early; each message probes its own parts once
#: (the `EXISTS`) and the representative text is read only for rows that survive
#: the `LIMIT`. Anchored on the same `(created_at, message_id)` pair as the
#: indexed page — a degraded machine must still be mergeable, so its cursor may
#: not be a `rowid DESC` (that is `/api/search`'s LIKE cursor, a different
#: order, and crossing the two is how rows go missing).
_SEARCH_RECENT_LIKE_TEMPLATE = """
SELECT m.id AS message_id,
       m.session AS session,
       m.created_at AS created_at,
       0.0 AS rank,
       (SELECT p.text
          FROM parts p
         WHERE p.message_id = m.id
           AND p.type IN ({types})
           AND p.text LIKE ?1 ESCAPE '\\'
         ORDER BY p.idx, p.rowid
         LIMIT 1) AS body
  FROM messages m
 WHERE (?2 IS NULL OR m.created_at < ?2 OR (m.created_at = ?2 AND m.id > ?3))
   AND EXISTS (SELECT 1
                 FROM parts p
                WHERE p.message_id = m.id
                  AND p.type IN ({types})
                  AND p.text LIKE ?1 ESCAPE '\\')
 ORDER BY m.created_at DESC, m.id ASC
 LIMIT ?4
"""


def search_recent_like_sql(reasoning: bool = False) -> str:
    """The newest-first LIKE/downgrade page statement for one corpus definition."""
    return _SEARCH_RECENT_LIKE_TEMPLATE.format(types=_search_type_sql(reasoning))


SEARCH_RECENT_LIKE_SQL = search_recent_like_sql(False)

#: Trigram queries shorter than this cannot use the index (SQLite floor). Kept
#: as the trigram floor on purpose: the 2-character CJK case is answered by the
#: bigram table (`SEARCH_BIGRAM_MIN_CHARS`), never by lowering this to 2 — a
#: 2-character MATCH against a trigram index returns **zero rows** (measured),
#: i.e. an empty page instead of a slow one.
SEARCH_MIN_CHARS = 3
#: Service-facing bounds, mirrored by `GET /api/search` (`limit` clamp).
SEARCH_LIMIT_DEFAULT = 20
SEARCH_LIMIT_MAX = 50
#: Rows added to: rewritten per back-fill statement, so a first open of a large
#: database grows the WAL in bounded chunks instead of one huge transaction.
_SEARCH_BACKFILL_CHUNK = 5000

#: Why a page was *not* answered by the index (T669). It travels next to
#: `degraded: true` so the client can say something better than "slow": a
#: two-character CJK query is answered this way by design (`short_query`), a
#: SQLite build without fts5 is answered this way forever (`no_fts5`), and a
#: single broken query that fell back is `like_fallback`. `None` means the page
#: came from the index.
SEARCH_DEGRADED_SHORT_QUERY = "short_query"
SEARCH_DEGRADED_NO_FTS5 = "no_fts5"
SEARCH_DEGRADED_LIKE_FALLBACK = "like_fallback"
SEARCH_DEGRADED_UNAVAILABLE = "unavailable"

#: Why a supplied cursor could not be used, so the answer is page 1 again
#: (`restarted: true`). Same vocabulary as the client-data port (§12.2):
#: a rebuilt/grown index makes bm25 scores incomparable (`index_changed`), a
#: cursor for another query is not a page of this one (`query_changed`), and an
#: undecodable payload is `cursor_unreadable`. An **absent** cursor is none of
#: these — it is a normal first page and must not set `restarted`.
SEARCH_RESTART_QUERY_CHANGED = "query_changed"
SEARCH_RESTART_INDEX_CHANGED = "index_changed"
SEARCH_RESTART_UNREADABLE = "cursor_unreadable"

#: Keyset cursor payload. Deliberately a plain JSON-able dict: the opaque
#: base64 envelope belongs to the wire layer (`nini_service.search_api`), which
#: must not have to import this package to encode it.
#:
#:   ``{"query": str, "mode": str, "epoch": str, "rank": float, "rowid": int}``
#:
#: plus ``"tier": int`` on a **trigram** page (T682): the tier is the leading
#: sort key there, so the anchor needs all three of `(tier, rank, rowid)`. A
#: LIKE/bigram/memory page has no tier and emits no key — their cursors stay
#: byte-identical to the pre-T682 shape.
#:
#: `mode` is the answering path (`fts5` / `like` / `bigram` / `memory`): a cursor
#: from one is never a page of the other. `bigram` (T683) never leaves the
#: cursor — `/api/info.mode` keeps its three values. `epoch` is the index
#: high-water mark (:meth:`SqliteStore._search_epoch`) — see the note there for
#: why `built_upto` alone is not enough, and why the trigram epoch also carries
#: the ranker tag.
SearchCursor = dict[str, Any]


def _search_phrase(query: str) -> str:
    """`query` as an FTS5 phrase literal.

    A bare user string is FTS5 *syntax* (`-`, `*`, `OR`, `NEAR`, `"`…): an
    unbalanced quote or a stray operator raises `OperationalError` instead of
    matching nothing. Quoting it turns every character into data.
    """
    return '"' + str(query).replace('"', '""') + '"'


def _search_like_pattern(query: str) -> str:
    """`%query%` with LIKE's metacharacters escaped (`ESCAPE '\\'`)."""
    escaped = str(query).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _snippet_around(text: Any, needle: str, limit: int = 300) -> str:
    """A short window around the first match (``limit`` chars, ellipses marked).

    Used by `history_search`: the tool wants the *line* that answers "where did
    I see this number", not a 4 000-character tool result replayed into the
    request. A miss (should not happen; SQL already matched) falls back to the
    head of the text.
    """
    body = str(text or "")
    if limit <= 0 or len(body) <= limit:
        return body
    index = body.casefold().find(str(needle).casefold())
    if index < 0:
        return body[: max(limit - 1, 0)] + "…"
    half = max(limit // 2, 1)
    start = max(index - half, 0)
    end = min(start + limit, len(body))
    start = max(end - limit, 0)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(body) else ""
    room = max(limit - len(prefix) - len(suffix), 1)
    return prefix + body[start : start + room].strip() + suffix


def _merge_search_hits(rows: Iterable[Any], limit: int) -> tuple[list[dict[str, Any]], bool]:
    """Best row per message, in the order the SQL returned them.

    `rows` arrives already ranked (best first, or newest first for the LIKE
    scan), so the first row seen for a message id is the one to keep. Returns
    `(items, has_more)`; `has_more` is "a further message matched", which is
    what a paging client would need.

    Paged reads (:meth:`SqliteStore.search_messages`) use
    :func:`_page_search_rows` instead: they also need the key of the last row
    they kept, and they order rows so that a message appears once *across*
    pages, not merely within one.
    """
    seen: set[str] = set()
    items: list[dict[str, Any]] = []
    for row in rows:
        message_id = row["message_id"]
        session = row["session"]
        if not message_id or not session or message_id in seen:
            # An index row without its message/session cannot be opened by a
            # client; dropping it beats handing out a dead link.
            continue
        seen.add(message_id)
        score = -float(row["rank"] or 0.0)
        items.append(
            {
                "session": str(session),
                "message_id": str(message_id),
                "body": str(row["body"] or ""),
                # bm25 is negative and lower-is-better; report the inverse so
                # `score` reads "higher is better" on the wire (0.0 for LIKE).
                "score": 0.0 if score == 0 else round(score, 6),
            }
        )
    return items[:limit], len(items) > limit


def _page_search_rows(
    rows: Iterable[Any], limit: int
) -> tuple[list[dict[str, Any]], bool, dict[str, float | int] | None]:
    """Shape one page of already-deduplicated rows: `(items, has_more, last_key)`.

    `rows` comes from a statement that guarantees **one row per message** and a
    total order (`(tier, rank, rowid)` on the trigram page, `(rank, rowid)` on
    the bigram one, `rowid DESC` for a LIKE page), and is fetched with `limit + 1`
    rows. That extra row is the whole `has_more` answer — no candidate factor, no
    over-fetch guess: if it exists there is another message after this page, and
    `last_key` (the full sort key of the last row *kept*) is exactly where the
    next page resumes.

    `last_key` carries `tier` **only when the row has one** (the trigram page
    since T682); a LIKE/bigram/memory row has no such column, and inventing a
    `None` there would change those cursors' bytes for no reason. Its absence is
    also the signal the store uses to restart a pre-tier trigram cursor instead
    of resuming it on `(rank, rowid)` alone.

    A row with no message/session cannot be opened by a client and is skipped;
    it must not become `last_key`, or the next page would start past a row the
    caller never saw.
    """
    items: list[dict[str, Any]] = []
    last_key: dict[str, float | int] | None = None
    for row in rows:
        message_id = row["message_id"]
        session = row["session"]
        if not message_id or not session:
            continue
        if len(items) >= limit:
            return items, True, last_key
        score = -float(row["rank"] or 0.0)
        items.append(
            {
                "session": str(session),
                "message_id": str(message_id),
                "body": str(row["body"] or ""),
                "score": 0.0 if score == 0 else round(score, 6),
            }
        )
        last_key = {"rank": float(row["rank"] or 0.0), "rowid": int(row["rowid"])}
        if "tier" in row.keys():
            last_key["tier"] = int(row["tier"])
    return items, False, last_key


def _page_recent_rows(
    rows: Iterable[Any], limit: int
) -> tuple[list[dict[str, Any]], bool, dict[str, str] | None]:
    """Shape one newest-first page: `(items, has_more, last_key)`.

    The T673 twin of :func:`_page_search_rows`, and different in exactly the way
    that matters: `last_key` is the *merge* key `{"t": created_at, "message_id":
    id}` — the same total order the page is sorted by — so the next page resumes
    strictly after the last row this page **kept**, with no second ordering to
    translate between.

    `rows` is fetched with `limit + 1` rows for the `has_more` answer, already
    one row per message and sorted `(created_at DESC, message_id ASC)`. A row
    without message/session is dropped and can never become `last_key`.
    """
    items: list[dict[str, Any]] = []
    last_key: dict[str, str] | None = None
    for row in rows:
        message_id = row["message_id"]
        session = row["session"]
        if not message_id or not session:
            continue
        if len(items) >= limit:
            return items, True, last_key
        score = -float(row["rank"] or 0.0)
        created_at = str(row["created_at"] or "")
        items.append(
            {
                "session": str(session),
                "message_id": str(message_id),
                "body": str(row["body"] or ""),
                "created_at": created_at,
                # bm25 is negative and lower-is-better; report the inverse so
                # `score` reads "higher is better" (0.0 on the LIKE path).
                "score": 0.0 if score == 0 else round(score, 6),
            }
        )
        last_key = {"t": created_at, "message_id": str(message_id)}
    return items, False, last_key


def _after_recent_anchor(
    created_at: str, message_id: str, before_t: str | None, before_message_id: str | None
) -> bool:
    """Is `(created_at, message_id)` strictly *after* the anchor in merge order?

    `(created_at DESC, message_id ASC)` means "later in the list" = older time,
    or the same time and a bigger id. This is the in-Python twin of the SQL
    condition, used by :class:`MemoryStore`; the two must agree or the fake and
    the real store page differently.
    """
    if before_t is None:
        return True
    if created_at < before_t:
        return True
    if created_at == before_t and before_message_id is not None:
        return message_id > before_message_id
    return False


def _parse_search_cursor(raw: Any) -> dict[str, Any] | None:
    """A cursor payload, or `None` when it cannot be trusted.

    Shape-only validation: whether the payload still *fits* this query/index is
    the caller's business (`query`/`mode`/`epoch` are compared there). Anything
    partial, mistyped or extra is rejected wholesale — a half-understood cursor
    is how paging silently skips rows.

    `tier` is **optional** and only a trigram page emits it (T682): the payload
    is otherwise byte-identical, so a LIKE or bigram cursor keeps its exact old
    shape. A payload that *does* carry one must carry an integer, and it is
    surfaced as `tier` so :meth:`SqliteStore.search_messages` can tell a tiered
    anchor from a pre-tier one — the latter has to restart, never be resumed.
    """
    if not isinstance(raw, dict):
        return None
    query = raw.get("query")
    mode = raw.get("mode")
    epoch = raw.get("epoch")
    rank = raw.get("rank")
    rowid = raw.get("rowid")
    tier = raw.get("tier")
    if not isinstance(query, str) or not isinstance(mode, str) or not isinstance(epoch, str):
        return None
    if isinstance(rank, bool) or not isinstance(rank, (int, float)):
        return None
    if isinstance(rowid, bool) or not isinstance(rowid, int):
        return None
    if tier is not None and (isinstance(tier, bool) or not isinstance(tier, int)):
        return None
    parsed: dict[str, Any] = {
        "query": query,
        "mode": mode,
        "epoch": epoch,
        "rank": float(rank),
        "rowid": int(rowid),
    }
    if tier is not None:
        parsed["tier"] = int(tier)
    return parsed


def statements_for(version: int, columns: Mapping[str, set[str]]) -> list[str]:
    """`MIGRATIONS[version]`, minus `ADD COLUMN`s whose column already exists.

    *columns* maps a table name to its current column set (`PRAGMA table_info`
    of every table a migration may `ALTER`). A database can legitimately carry
    a column while still stamped one version lower (a hand-fixed file, a
    split-brain backup, or a resumed upgrade), and `ALTER TABLE ... ADD COLUMN`
    is not idempotent — replaying it aborts the whole migration. Guarding on
    ``(table, column)`` rather than "sessions only" is what lets v10 add the
    three `console_calls` columns safely.

    Shared by the async store migration and the offline v5 merge
    (:mod:`nini_core.migrate`), so both use exactly one definition of what a
    version upgrade does.
    """
    statements: list[str] = []
    for statement in MIGRATIONS[version]:
        match = _ADD_COLUMN_RE.match(statement.strip())
        if match and match.group(2) in columns.get(match.group(1), set()):
            continue
        statements.append(statement)
    return statements


_SESSION_FIELDS = {
    "title",
    "cwd",
    "model",
    "status",
    "pinned_at",
    "updated_at",
    "project_id",
    "path",
    "parent_id",
    "kind",
    "label",
    "metadata",
    "agent",
}
_MESSAGE_FIELDS = {"content", "role", "data", "created_at"}

#: ``ALTER TABLE <table> ADD COLUMN <name>`` — the statements that are not
#: idempotent and therefore must be skipped when the column already exists.
#: Every table is captured (v10 adds `console_calls` columns, not only v4's
#: `sessions.pinned_at`), so the guard is keyed by ``(table, column)``.
_ADD_COLUMN_RE = re.compile(r"ALTER TABLE (\w+) ADD COLUMN (\w+)")


def _dumps(value: Any) -> str:
    return json.dumps(value if value is not None else {}, ensure_ascii=False, default=str)


def _metadata_text(value: Any) -> str | None:
    """Session ``metadata`` column: dict → JSON text, everything else as-is."""
    if value is None:
        return None
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False, default=str)
    return str(value)


def _loads(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {"value": value}


def _author_text(author: Any) -> str | None:
    """`permissions.author` (T1028): the initiator as JSON text, `None` = unknown.

    The value written is what `authors.author_fields` produced — the same row
    shape a `message_authors` entry keeps — so "who opened this turn" is one
    fact, read the same way wherever it is stored.
    """
    if not isinstance(author, Mapping):
        return None
    return json.dumps(dict(author), ensure_ascii=False, default=str)


def _loads_author(raw: Any) -> dict[str, Any] | None:
    """Read `permissions.author` back; anything unparseable is "no row" (unknown)."""
    if not raw:
        return None
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _json_list(raw: Any) -> list[Any] | None:
    """Decode a JSON *array* column (questions list / answers matrix).

    ``_loads`` is deliberately dict-shaped (most columns are objects); a list
    wrapped through it would come back as ``{"value": [...]}``, which is exactly
    the kind of silent shape drift that makes clients read an answer matrix as
    an object. ``None``/blank stays ``None``.
    """
    if raw is None or raw == "":
        return None
    if isinstance(raw, list):
        return raw
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, list) else None


def _console_duration_ms(started_at: Any, finished_at: Any) -> int:
    if not started_at or not finished_at:
        return 0
    try:
        delta = datetime.fromisoformat(str(finished_at)) - datetime.fromisoformat(str(started_at))
    except (TypeError, ValueError):
        return 0
    return max(0, int(delta.total_seconds() * 1000))


def _memory_console_row(row: dict[str, Any]) -> dict[str, Any]:
    """One MemoryStore row in the same shape `SqliteStore._console_row` returns."""
    data = dict(row)
    usage = dict(data.get("usage") or {})
    tokens_in = int(usage.get("input") or 0)
    cached = int(usage.get("cached") or 0)
    stored_duration = data.get("duration_ms")
    record = {
        "id": data["id"],
        "at": data.get("started_at"),
        "started_at": data.get("started_at"),
        "finished_at": data.get("finished_at"),
        "turn": data.get("turn") or "",
        "model": data.get("model") or "",
        "status": "done",
        "request": dict(data.get("request") or {}),
        "prefix": dict(data.get("prefix") or {}),
        "usage": usage,
        "response": dict(data.get("response") or {}),
        "cache_hit_rate": (cached / tokens_in) if tokens_in else None,
        "duration_ms": (
            max(0, int(stored_duration))
            if stored_duration is not None
            else _console_duration_ms(data.get("started_at"), data.get("finished_at"))
        ),
        "source": "memory",
    }
    if data.get("error"):
        record["error"] = data["error"]
    # v10 telemetry — absent for a row written before it existed (same rule as
    # `error`: the key simply does not appear rather than showing a fake 0).
    if data.get("first_token_ms") is not None:
        record["first_token_ms"] = max(0, int(data["first_token_ms"]))
    if data.get("provider"):
        record["provider"] = str(data["provider"])
    return record


SESSION_KIND_ROOT = "root"
SESSION_KIND_SUBAGENT = "subagent"


def wire_ts(value: Any) -> str | None:
    """Stored timestamp → contract envelope form (UTC, milliseconds, ``Z``)."""
    if value is None or value == "":
        return None
    try:
        parsed = (
            value
            if isinstance(value, datetime)
            else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        )
    except (TypeError, ValueError):
        return str(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    parsed = parsed.astimezone(UTC)
    return parsed.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def derive_kind(parent_id: Any) -> str:
    """Contract §33: ``kind`` is a function of ``parent_id``, never the reverse."""
    return SESSION_KIND_SUBAGENT if parent_id else SESSION_KIND_ROOT


def session_label(parent_id: Any, label: Any) -> str | None:
    """Roots carry no label; a subagent falls back to ``"subagent"``."""
    if not parent_id:
        return None
    text = str(label).strip() if label is not None else ""
    return text or SESSION_KIND_SUBAGENT


def summarise_children(
    children: Sequence[dict[str, Any]],
    tool_calls: dict[str, int],
    tokens: dict[str, int],
    descendants: dict[str, int] | None = None,
    costs: dict[str, float] | None = None,
) -> dict[str, Any]:
    """One parent's ``subagent_summary`` from its child rows + aggregates.

    Pure function shared by both stores so sqlite and the in-memory double can
    never answer a different shape. ``children`` must already be ordered
    (creation order); `running` counts ``status == "running"``; a finished child
    exposes ``updated_at`` as ``finished_at``. ``descendants`` is the transitive
    count under this parent (direct children included); it defaults to the
    direct count when a caller has no deeper information.
    """
    items: list[dict[str, Any]] = []
    running = 0
    for row in children:
        status = str(row.get("status") or "idle")
        if status == "running":
            running += 1
        child_id = str(row["id"])
        items.append(
            {
                "id": child_id,
                "label": row.get("label") or SESSION_KIND_SUBAGENT,
                "status": status,
                "started_at": wire_ts(row.get("created_at")),
                "finished_at": None if status == "running" else wire_ts(row.get("updated_at")),
                "tool_calls": int(tool_calls.get(child_id) or 0),
                "tokens": int(tokens.get(child_id) or 0),
                "cost": (costs or {}).get(child_id),
            }
        )
    parent_key = str(children[0].get("parent_id")) if children else None
    return {
        "total": len(items),
        "running": running,
        "descendants": int((descendants or {}).get(parent_key, len(items))),
        "children": items,
    }


# ---------------------------------------------------------------------------
# import upserts (docs/IMPORT_OPENCODE.md §3)
#
# Every statement is idempotent by construction: the conflict target is the
# partial unique index on (source, source_id), so re-importing the same opencode
# session updates the same row instead of adding a second one. `created` vs
# `updated` is decided by a prefetch of the ids in the batch (SQLite cannot tell
# an ON CONFLICT-updated row from a freshly inserted one).
# ---------------------------------------------------------------------------

_IMPORT_SESSION_SQL = """
    INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at,
                         parent_id, kind, label, metadata, source, source_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source, source_id) WHERE source IS NOT NULL DO UPDATE SET
        title=excluded.title,
        cwd=excluded.cwd,
        model=excluded.model,
        updated_at=excluded.updated_at,
        status=excluded.status,
        parent_id=excluded.parent_id,
        kind=excluded.kind,
        label=excluded.label,
        metadata=excluded.metadata
"""

_IMPORT_MESSAGE_SQL = """
    INSERT INTO messages(id, session, role, content, data, created_at, source, source_id)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(source, source_id) WHERE source IS NOT NULL DO UPDATE SET
        session=excluded.session,
        role=excluded.role,
        content=excluded.content,
        data=excluded.data,
        created_at=excluded.created_at
"""

_IMPORT_PART_SQL = """
    INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at, source,
                      source_id)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source, source_id) WHERE source IS NOT NULL DO UPDATE SET
        message_id=excluded.message_id,
        session=excluded.session,
        idx=excluded.idx,
        type=excluded.type,
        text=excluded.text,
        data=excluded.data,
        created_at=excluded.created_at
"""

_IMPORT_STATE_SQL = """
    INSERT INTO import_state(source, session_id, last_message_seq, updated_at)
    VALUES(?,?,?,?)
    ON CONFLICT(source, session_id) DO UPDATE SET
        last_message_seq=MAX(import_state.last_message_seq, excluded.last_message_seq),
        updated_at=excluded.updated_at
"""


# ---------------------------------------------------------------------------
# Store protocol
# ---------------------------------------------------------------------------

#: Keyset cursor for `list_sessions_page`: the `(updated_at, id)` of the last row
#: an earlier page returned. Both halves are the *stored* strings, so the SQL
#: comparison stays exact (the wire timestamp is truncated to milliseconds and
#: must not be used to resume a page).
SessionCursor = tuple[str, str]

#: What `list_sessions_page` accepts as a resume point.
#:
#: * `SessionCursor` — keyset cursor (exact: timestamp **and** id);
#: * `datetime` — a *legacy* cursor: the value a pre-cursor client sent as
#:   `?before=<updated_at>`. It names an instant, not a row, so there is no id to
#:   break ties with: every row at or after that instant is skipped. Clients that
#:   send the timestamp of the last session they rendered have already seen the
#:   rows at that exact instant, so the only loss is "sessions written in the same
#:   millisecond as the boundary" (bounded and documented in contract §27.5).
SessionBefore = SessionCursor | datetime

#: Total order of the session list: newest first, `id` breaks ties so two rows
#: sharing a timestamp can never be skipped or repeated across pages.
SESSION_ORDER_BY = "updated_at DESC, id DESC"

#: Contract §32: how many pinned sessions the `pinned` array may carry. Pinned
#: rows beyond this window stay in `items` (with `pinned_at` intact), so a user
#: with hundreds of pinned sessions never loses access to the rest of the list.
PINNED_LIMIT = 50

#: Order inside the pinned block: most recently pinned first, `updated_at` then
#: `id` break ties (same total-order discipline as `SESSION_ORDER_BY`, so the
#: array is stable between two reads of an unchanged database).
PINNED_ORDER_BY = "pinned_at DESC, updated_at DESC, id DESC"

#: SQLite allows at most 999 bound variables per statement; stay under it while
#: keeping the number of round-trips low for large pages.
_PARTS_ID_CHUNK = 900


def _as_utc(value: Any) -> datetime | None:
    """Parse a stored ISO timestamp into an aware UTC datetime (`None` if junk).

    Only the in-memory store needs this (sqlite compares the stored text against
    `to_iso(...)`, which is dialect-free); a row written by hand with an
    unparseable `updated_at` cannot be placed relative to a legacy instant and is
    therefore left out of a legacy page.
    """
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


@runtime_checkable
class Store(Protocol):
    async def open(self) -> None: ...

    async def close(self) -> None: ...

    # sessions
    async def insert_session(self, row: dict[str, Any]) -> None: ...

    async def get_session(self, session_id: str) -> dict[str, Any] | None: ...

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]: ...

    async def list_sessions_page(
        self,
        limit: int = 50,
        before: SessionBefore | None = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], bool]: ...

    async def list_pinned_sessions(
        self, limit: int = PINNED_LIMIT, *, project_id: str | None = None
    ) -> list[dict[str, Any]]: ...

    async def set_session_pinned(self, session_id: str, pinned_at: str | None) -> bool: ...

    async def update_session(self, session_id: str, **fields: Any) -> bool: ...

    async def delete_session(self, session_id: str) -> None: ...

    # working-state ledger (T807): one JSON object per session
    # (`{files, commands, dead_ends, facts, next}`). `None` = never written.
    async def get_workstate(self, session_id: str) -> dict[str, Any] | None: ...

    async def save_workstate(self, session_id: str, state: dict[str, Any]) -> None: ...

    # instruction state (P1): per-session source key -> hash the model was told
    # about; `None` in `put_instruction_state` deletes that key's row.
    async def get_instruction_state(self, session_id: str) -> dict[str, str]: ...

    async def put_instruction_state(
        self, session_id: str, updates: Mapping[str, str | None]
    ) -> None: ...

    async def put_instruction_blob(self, sha256: str, text: str) -> None: ...

    async def get_instruction_blob(self, sha256: str) -> str | None: ...

    # subagents (contract §33)
    async def descendant_ids(self, session_id: str) -> list[str]: ...

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]: ...

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]: ...

    # ADR-0014 §3: a child's own token spend, so the parent can report it
    # separately from its own turn budget instead of silently absorbing it.
    async def session_tokens(self, session_id: str) -> int: ...

    async def relink_import_sessions(
        self, source: str, rows: Sequence[dict[str, Any]]
    ) -> dict[str, int]: ...

    # projects (v5): one row per writable root, the daemon's RootSet allow-list
    async def list_projects(self) -> list[dict[str, Any]]: ...

    async def get_project(self, project_id: str) -> dict[str, Any] | None: ...

    async def find_project(self, path: str) -> dict[str, Any] | None: ...

    async def count_root_sessions(self, project_ids: Sequence[str]) -> dict[str, int]: ...

    async def upsert_project(self, row: dict[str, Any]) -> None: ...

    async def delete_project(self, path: str) -> bool: ...

    async def list_sessions_under(
        self, root: str, limit: int = 5
    ) -> tuple[list[dict[str, Any]], int]: ...

    # messages
    async def insert_message(self, row: dict[str, Any]) -> None: ...

    async def get_message(self, message_id: str) -> dict[str, Any] | None: ...

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]: ...

    async def count_messages(self, session_id: str) -> int: ...

    async def list_messages_slice(
        self, session_id: str, offset: int, limit: int
    ) -> list[dict[str, Any]]: ...

    async def messages_window_page(
        self,
        session_id: str,
        *,
        window: int,
        limit: int,
        before: str | None = None,
    ) -> dict[str, Any]: ...

    async def message_newer_count(self, session_id: str, message_id: str) -> int | None: ...

    async def list_all_messages(self, session_id: str) -> list[dict[str, Any]]: ...

    async def update_message(self, message_id: str, **fields: Any) -> None: ...

    # message authors (T816): who spoke, kept **outside** the message row so it
    # can never reach a transcript or a provider payload (see `nini_core.authors`).
    # `set_message_author` is write-once per message (the label is a snapshot);
    # `message_authors` answers `{message_id: {"kind", "id"?, "label"?}}` for one
    # session (`unknown` for any row without a record), and
    # `session_participants` answers the deduped guest roster
    # `[{"id", "label", "at"}]`.
    async def set_message_author(
        self,
        message_id: str,
        session: str,
        *,
        kind: str,
        pairing_id: str | None = None,
        label: str | None = None,
        at: str | None = None,
    ) -> None: ...

    async def message_authors(
        self, session_id: str, *, message_ids: Sequence[str] | None = None
    ) -> dict[str, dict[str, Any]]: ...

    async def session_participants(self, session_id: str) -> list[dict[str, Any]]: ...

    async def reset_running_sessions(self) -> list[str]: ...

    # transcript search (`GET /api/search`): one keyset page —
    # `{items, has_more, degraded, degraded_reason, restarted, restart_reason,
    # cursor}`, items = `{session, message_id, body, score}`, best hit first.
    # `cursor` is the previous page's payload: the page resumes strictly after
    # the `(rank, rowid)` it names (`LIMIT`/`OFFSET` is never used), and a
    # cursor that no longer fits the query/index is answered with
    # `restarted=True` + a reason, never silently.
    async def search_messages(
        self, query: str, limit: int = 20, *, cursor: SearchCursor | None = None
    ) -> dict[str, Any]: ...

    # session-scoped transcript search (T807, `history_search` tool): best hits
    # first over **one session only**, including rows before the compaction
    # floor. Items are `{message_id, at, role, snippet}`; an empty list means
    # "no match", never an error.
    async def search_session_messages(
        self, session_id: str, query: str, limit: int = 20
    ) -> list[dict[str, Any]]: ...

    # newest-first search (`GET /api/search/recent`, T673): one keyset page on
    # the merge order `(messages.created_at DESC, messages.id ASC)` —
    # `{items, has_more, degraded, degraded_reason, partial, partial_reason,
    # next, epoch, built_upto}`, items = `{session, message_id, body,
    # created_at, score}`. `next` = `{t, message_id}` of the last row kept.
    async def search_recent(
        self,
        query: str,
        limit: int = 20,
        *,
        before_t: str | None = None,
        before_message_id: str | None = None,
    ) -> dict[str, Any]: ...

    # parts
    async def upsert_part(self, row: dict[str, Any]) -> None: ...

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]: ...

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]: ...

    async def list_parts_for_messages(self, message_ids: Sequence[str]) -> list[dict[str, Any]]: ...

    # T951: every tool part a dead process left `status:"pending"` (restart
    # reconciliation). Returns the full part rows so the runtime can rewrite
    # the state with the same `reason="restart"` the permission sweep uses.
    async def list_pending_tool_parts(self) -> list[dict[str, Any]]: ...

    # events
    async def append_event(
        self,
        *,
        seq: int,
        v: int,
        type: str,
        session: str | None,
        data: dict[str, Any],
        ts: str,
    ) -> None: ...

    # T1172: batched append in one SQLite statement / one commit. Each row
    # keeps its own seq; order is caller-assigned. Optional on stores so fake
    # stores in tests need only implement `append_event` (EventBus falls back
    # to a per-event append when this is missing).
    async def append_events(self, rows: Sequence[Mapping[str, Any]]) -> None: ...

    async def max_seq(self) -> int: ...

    async def has_seq(self, seq: int) -> bool: ...

    async def events_since(self, since: int, limit: int) -> list[dict[str, Any]]: ...

    # Read-only: the newest event of one type for one session. Backed by
    # `idx_events_session(session, seq)`, so a caller never scans the table just
    # to learn how a session's last turn ended.
    async def last_event(self, session_id: str, type: str) -> dict[str, Any] | None: ...

    # Read model for `/loop` audit: the newest `limit` events of one session,
    # optionally narrowed to one type, returned oldest-first so a client appends
    # them in order. Same index as `last_event`, so no table scan.
    async def events_for_session(
        self, session_id: str, *, type: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]: ...

    async def count_since(self, since: int, until: int | None = None) -> int: ...

    # `/consolelog` history (2026-12-08): finished model calls, newest first.
    # `save_console_call` is `INSERT OR REPLACE` + the per-session 500-row prune
    # in one transaction; `list_console_calls` pages by `(started_at, rowid)`
    # strictly after the row named by `before` (a `call_id`).
    async def save_console_call(self, row: dict[str, Any], *, retain: int = 500) -> None: ...

    async def list_console_calls(
        self, session_id: str, limit: int = 50, before: str | None = None
    ) -> tuple[list[dict[str, Any]], bool, str | None]: ...

    # permissions
    async def insert_permission(self, row: dict[str, Any]) -> None: ...

    async def get_permission(self, permission_id: str) -> dict[str, Any] | None: ...

    async def resolve_permission(
        self,
        permission_id: str,
        decision: str,
        by: str,
        resolved_at: str,
        source: str | None = None,
    ) -> bool: ...

    async def list_permissions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]: ...

    # decision cards (contract §40)
    # `row["author"]` (T1124) travels with the INSERT, like `permissions`: the
    # card that exists always says who was asked, and `get_question` reads it
    # back in the `authors` wire shape (`{"kind": "unknown"}` for a pre-v17 row).
    async def insert_question(self, row: dict[str, Any]) -> None: ...

    async def get_question(self, question_id: str) -> dict[str, Any] | None: ...

    async def resolve_question(
        self,
        question_id: str,
        *,
        answers: Sequence[Sequence[str]],
        by: str,
        reason: str | None,
        status: str,
        resolved_at: str,
    ) -> bool: ...

    async def list_questions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]: ...

    # idempotency (POST .../prompt)
    async def claim_prompt_key(
        self,
        *,
        session: str,
        key: str,
        message_id: str,
        body_hash: str,
        created_at: str,
        expires_at: str,
    ) -> tuple[str, bool]: ...

    async def release_prompt_key(self, session: str, key: str, message_id: str) -> None: ...

    async def get_prompt_key(self, session: str, key: str) -> dict[str, Any] | None: ...

    async def prompt_keys_for_messages(
        self, session: str, message_ids: Sequence[str]
    ) -> dict[str, str]: ...

    # import provenance (docs/IMPORT_OPENCODE.md §3)
    async def import_upsert(
        self,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]] = (),
        messages: Sequence[dict[str, Any]] = (),
        parts: Sequence[dict[str, Any]] = (),
        states: Sequence[dict[str, Any]] = (),
    ) -> dict[str, int]: ...

    async def imported_session_ids(self, source: str) -> set[str]: ...

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None: ...

    async def imported_counts(self, source: str) -> dict[str, int]: ...

    async def import_cursor(self, source: str) -> dict[str, Any] | None: ...

    # uploads (contract §30)
    async def referenced_uploads(self, needles: Iterable[str]) -> set[str]: ...


# ---------------------------------------------------------------------------
# sqlite implementation
# ---------------------------------------------------------------------------


class SqliteStore:
    """Durable store. Single writer (the service owns the file)."""

    #: History survives a process restart (the `/consolelog` page says "db").
    persistent = True

    def __init__(self, path: str | Path, *, index_reasoning: bool | None = None) -> None:
        self.path = Path(path).expanduser()
        self._db: aiosqlite.Connection | None = None
        #: How `search_messages` answers: `"fts5"` once the index is up,
        #: `"like"` when this build's SQLite cannot create it. Filled by `open`.
        self.search_mode = "unavailable"
        #: Whether the index also holds `reasoning` parts (T672). Read from
        #: `NINI_SEARCH_INDEX_REASONING` unless the constructor says otherwise;
        #: fixed for the lifetime of this store, because the corpus it describes
        #: is baked into the index rows and the cursor epoch.
        self.index_reasoning = (
            search_index_reasoning() if index_reasoning is None else bool(index_reasoning)
        )
        #: The CJK 2-char index is built and describes the current alphabet.
        #: False means "not created" (no fts5/unicode61) or "wiped and waiting
        #: for the worker": either way 2-char CJK queries answer from LIKE.
        self._bigram_index = False
        #: The indexer's own connection (see `_bigram_connection`); `None` until
        #: the first batch, and never used for a `:memory:` database.
        self._bigram_conn: aiosqlite.Connection | None = None
        #: The connection the multi-statement writers (`save_console_call`,
        #: `import_upsert`) run their `BEGIN IMMEDIATE … COMMIT` on, and the
        #: lock that serialises them (see `_write_transaction`, T958). `None`
        #: until the first such write. A `:memory:` store is refused (T1006).
        self._tx_conn: aiosqlite.Connection | None = None
        self._tx_lock = asyncio.Lock()
        #: Hard ceiling for one worker batch's write lock (design §3.4: 5 ms
        #: target, 8 ms hard). Exceeding it is logged; it never spams.
        self.bigram_batch_budget_ms = 8.0
        #: Durations of the most recent batches, for the budget test and for a
        #: look at what the indexer actually costs after the fact.
        self.bigram_batch_times_ms: list[float] = []
        #: `(lock wait, statements, commit, rows)` per batch: ms for the three
        #: phases, then how many queue rows the batch held. A slow batch is only
        #: diagnosable with this split — waiting for the writer, a commit that
        #: had to fsync, and one oversized row look identical from outside.
        self.bigram_batch_phases_ms: list[tuple[float, float, float, int]] = []
        self._bigram_char_budget = SEARCH_BIGRAM_BATCH_CHARS
        self._bigram_next_repair = 0.0
        self._bigram_age_warned_at = 0.0
        #: How many bookkeeping writes came back `SQLITE_BUSY` and were retried
        #: instead of failing (see `_write`). Observability for the same reason
        #: `bigram_batch_phases_ms` exists: "the box was slow" is only a
        #: diagnosis if the number is visible.
        self.busy_write_retries = 0
        #: Optional low-frequency progress sink (T1149), called with
        #: ``{"type": "store.busy", "phase": "waiting"|"recovered"|"exhausted",
        #: "retries": int, "waited_ms": int, "budget": str, "session": str}``
        #: while a write waits out a held lock. A durable bus event cannot be
        #: published here — its own INSERT would wait on the very lock this
        #: reports — so the service forwards this as a transient frame (e.g. an
        #: additive field on ``server.heartbeat``) and the client renders
        #: 「正在等待存储（已等待 N ms）」. None by default; never raises into
        #: the write path.
        self.busy_progress: Callable[[dict[str, Any]], None] | None = None
        #: Shared-connection writes currently inside ``db.execute`` (T1005).
        #: An import chunk boundary checks this to let a waiting writer in.
        self._waiting_writes = 0

    @property
    def search_flavor(self) -> str:
        """The corpus tag written to `search_index_meta` and the cursor epoch."""
        return SEARCH_FLAVOR_REASONING if self.index_reasoning else SEARCH_FLAVOR_TEXT

    # -- lifecycle ---------------------------------------------------------
    async def open(self) -> None:
        if self._db is not None:
            return
        if str(self.path) != ":memory:":
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self._db = await aiosqlite.connect(str(self.path), isolation_level=None)
        self._db.row_factory = aiosqlite.Row
        await self._db.execute("PRAGMA journal_mode=WAL")
        await self._db.execute("PRAGMA foreign_keys=ON")
        await self._db.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
        await self._migrate()
        await self._ensure_search_index()

    async def close(self) -> None:
        if self._tx_conn is not None:
            await self._tx_conn.close()
            self._tx_conn = None
        if self._bigram_conn is not None:
            await self._bigram_conn.close()
            self._bigram_conn = None
        if self._db is not None:
            await self._db.close()
            self._db = None

    @property
    def db(self) -> aiosqlite.Connection:
        if self._db is None:
            raise RuntimeError("SqliteStore.open() has not been called")
        return self._db

    @property
    def in_transaction(self) -> bool:
        """Whether this task is inside a write transaction on this store.

        True in two cases, both of which make ``EventBus.publish`` unsafe
        (T1020): the shared connection (the one ``append_event`` writes on) has
        a transaction open — e.g. a direct ``BEGIN`` or the ``:memory:``
        ``_write_transaction`` path, which reuses it — or the current task is
        inside ``_write_transaction()``. Publishing there would announce an
        event before the surrounding transaction commits, so a rollback leaves
        subscribers holding a state that never landed.

        The dedicated ``_tx_conn`` / ``_bigram_conn`` opened by *another*
        coroutine are deliberately not consulted: those are separate
        connections and concurrent publishing on ``_db`` is normal.
        """
        if _in_write_transaction.get():
            return True
        return bool(self._db is not None and self._db.in_transaction)

    def emit_busy_progress(
        self,
        *,
        phase: str,
        attempt: int,
        waited_ms: int,
        budget: str,
        session: str | None,
        last_ms: int | None = None,
    ) -> int | None:
        """Call :attr:`busy_progress` unless throttled; return the new stamp.

        ``last_ms`` is the ``waited_ms`` of the previous ``waiting`` notice for
        this write. The returned value is what the caller stores for the next
        attempt. ``recovered`` / ``exhausted`` always go out (they are the
        two ends of the wait). Listener failures are logged, never raised:
        observability must not break the write it observes.
        """
        sink = self.busy_progress
        if sink is None:
            return last_ms
        if phase == "waiting":
            if last_ms is not None and waited_ms - last_ms < BUSY_PROGRESS_INTERVAL_MS:
                return last_ms
        payload = {
            "type": "store.busy",
            "phase": phase,
            "retries": int(attempt),
            "waited_ms": int(waited_ms),
            "budget": budget,
            "session": session or "-",
        }
        try:
            sink(payload)
        except Exception:  # noqa: BLE001 - a broken listener must not fail the write
            log.warning("store.busy_progress listener failed", exc_info=True)
        return waited_ms if phase == "waiting" else last_ms

    async def _write(
        self,
        statement: str,
        parameters: Sequence[Any] = (),
        *,
        budget: BusyWriteBudget,
        session: str | None = None,
    ) -> aiosqlite.Cursor:
        """``execute`` for a write whose failure must not end a turn.

        The store has more than one connection per file (`_tx_conn` for the
        multi-statement writers, `_bigram_conn` for the indexer), so a busy file
        is a normal state, not an error: ``PRAGMA busy_timeout``
        (:data:`BUSY_TIMEOUT_MS`) already waits, and a write that *still* comes
        back ``SQLITE_BUSY`` is retried here instead of being turned into a
        failed turn. Only bookkeeping writes use this path — a caller that
        wanted an error (a duplicate ``seq``, a constraint) still gets it,
        because nothing but busy/locked is retried.

        Retrying is safe only for a single statement in autocommit mode
        (``isolation_level=None``): the statement either committed or it did
        not, so a retry cannot double-apply it. Explicit transactions
        (`_write_transaction`, the bigram batches) run their own
        ``BEGIN IMMEDIATE`` and are not routed through here.

        *budget* is how long this write may keep trying, and it is **not** read
        from the statement: the same ``INSERT`` serves a turn (twelve busy
        windows) and an HTTP request (one, then ``503 store_busy``). It is a
        **required** keyword parameter (T1146): the calling store method passes
        :func:`current_write_budget` explicitly (the request/turn scope), and a
        call that omits it is a ``TypeError`` rather than a silent default read.
        The error carries the **measured** wait, never the budget.

        T1103 observability: every locked/busy refusal and retry emits a
        grep-able ``store.busy_write{phase=...}`` warning with ``attempt``,
        ``busy_write_retries`` (the cumulative store counter), ``budget``,
        ``session`` and wait timing. ``phase=locked`` is "the lock was hit",
        ``phase=retry`` is "the retry loop ran", ``phase=recovered`` is "the
        retry absorbed it" and ``phase=exhausted`` is the StoreBusy path. The
        retry policy itself is unchanged.
        """

        limit = budget
        attempt = 0
        started = time.monotonic()
        session_label = session or "-"
        last_progress_ms: int | None = None
        while True:
            try:
                self._waiting_writes += 1
                try:
                    cursor = await self.db.execute(statement, parameters)
                finally:
                    self._waiting_writes -= 1
            except sqlite3.OperationalError as exc:
                message = str(exc).lower()
                if "locked" not in message and "busy" not in message:
                    raise
                attempt += 1
                self.busy_write_retries += 1
                waited_ms = int((time.monotonic() - started) * 1000)
                BUSY_WRITE_TOTALS["locked"] += 1
                log.warning(
                    "store.busy_write{phase=locked, attempt=%d, busy_write_retries=%d, "
                    "budget=%s, session=%s, waited_ms=%d}",
                    attempt,
                    self.busy_write_retries,
                    limit.name,
                    session_label,
                    waited_ms,
                )
                last_progress_ms = self.emit_busy_progress(
                    phase="waiting",
                    attempt=attempt,
                    waited_ms=waited_ms,
                    budget=limit.name,
                    session=session_label,
                    last_ms=last_progress_ms,
                )
                if attempt >= limit.attempts:
                    BUSY_WRITE_TOTALS["exhausted"] += 1
                    log.warning(
                        "store.busy_write{phase=exhausted, attempt=%d, "
                        "busy_write_retries=%d, budget=%s, session=%s, waited_ms=%d} "
                        "write gave up",
                        attempt,
                        self.busy_write_retries,
                        limit.name,
                        session_label,
                        waited_ms,
                    )
                    self.emit_busy_progress(
                        phase="exhausted",
                        attempt=attempt,
                        waited_ms=waited_ms,
                        budget=limit.name,
                        session=session_label,
                        last_ms=last_progress_ms,
                    )
                    raise StoreBusy(
                        f"the store stayed busy for {waited_ms} ms"
                        f" ({attempt} attempt(s), {limit.name} budget)",
                        budget=limit.name,
                        attempts=attempt,
                        waited_ms=waited_ms,
                        retry_after_ms=limit.retry_after_ms,
                    ) from exc
                backoff_s = _busy_backoff_s(attempt)
                BUSY_WRITE_TOTALS["retry"] += 1
                log.warning(
                    "store.busy_write{phase=retry, attempt=%d, busy_write_retries=%d, "
                    "budget=%s, session=%s, backoff_ms=%d}",
                    attempt,
                    self.busy_write_retries,
                    limit.name,
                    session_label,
                    int(backoff_s * 1000),
                )
                await asyncio.sleep(backoff_s)
            else:
                if attempt:
                    waited_ms = int((time.monotonic() - started) * 1000)
                    BUSY_WRITE_TOTALS["recovered"] += 1
                    log.warning(
                        "store.busy_write{phase=recovered, retries=%d, "
                        "busy_write_retries=%d, budget=%s, session=%s, waited_ms=%d}",
                        attempt,
                        self.busy_write_retries,
                        limit.name,
                        session_label,
                        waited_ms,
                    )
                    self.emit_busy_progress(
                        phase="recovered",
                        attempt=attempt,
                        waited_ms=waited_ms,
                        budget=limit.name,
                        session=session_label,
                        last_ms=last_progress_ms,
                    )
                return cursor

    async def _migrate(self) -> None:
        cursor = await self.db.execute("PRAGMA user_version")
        row = await cursor.fetchone()
        current = int(row[0]) if row else 0
        for version in sorted(MIGRATIONS):
            if version <= current:
                continue
            # One immediate transaction per version: v3's `ALTER TABLE ... ADD
            # COLUMN` is not idempotent, so a crash halfway must not leave a
            # database stamped v2 that already has some v3 columns. The version
            # is re-read *inside* the lock because a second process may have
            # migrated the file while this one was waiting for the write lock.
            await self.db.execute("BEGIN IMMEDIATE")
            try:
                cursor = await self.db.execute("PRAGMA user_version")
                row = await cursor.fetchone()
                locked_version = int(row[0]) if row else 0
                if locked_version >= version:
                    await self.db.execute("COMMIT")
                    current = locked_version
                    continue
                for statement in self._statements_for(version, await self._migration_columns()):
                    await self.db.execute(statement)
                if version == 19:
                    await self._backfill_v19_client_request_id()
                await self.db.execute(f"PRAGMA user_version={version}")
                await self.db.execute("COMMIT")
            except BaseException:
                await self.db.execute("ROLLBACK")
                raise
            current = version
        await self._ensure_required_indexes()

    async def _backfill_v19_client_request_id(self) -> None:
        """Backfill `messages.client_request_id` when the `prompt_keys` table exists.

        T1233: at most one live key per message (abandoned claims are released,
        so `ORDER BY created_at LIMIT 1` is the one), and only for legacy rows
        with no key yet. Skipped for synthetic old fixtures that never created
        the v2 ledger table (see :data:`BACKFILL_V19_SQL`).
        """
        cursor = await self.db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompt_keys'"
        )
        if await cursor.fetchone() is None:
            return
        await self.db.execute(BACKFILL_V19_SQL)

    async def _ensure_required_indexes(self) -> None:
        """Create any :data:`_REQUIRED_INDEXES` entry missing from its table.

        Kept separate from the versioned migration so a database already stamped
        at the current version still gets a dropped index back (contract §33
        perf: the subagent rollup relies on `idx_parts_session_type`). The
        `PRAGMA index_list` guard means a normal open costs one pragma and no
        I/O; only a genuinely missing index triggers a build.
        """
        for table, name, statement in _REQUIRED_INDEXES:
            cursor = await self.db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
            )
            if await cursor.fetchone() is None:
                continue
            cursor = await self.db.execute(f"PRAGMA index_list({table})")
            existing = {str(row[1]) for row in await cursor.fetchall()}
            if name not in existing:
                await self.db.execute(statement)

    async def schema_version(self) -> int:
        cursor = await self.db.execute("PRAGMA user_version")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    # -- search index ------------------------------------------------------
    async def _ensure_search_index(self) -> None:
        """Create, repair and back-fill the FTS5 index; never fail the open.

        Deliberately *not* a `MIGRATIONS` entry: `CREATE VIRTUAL TABLE … USING
        fts5` fails on a SQLite build without the fts5 module (or without the
        trigram tokenizer, 3.34+), and a versioned migration that raises would
        abort the open of a perfectly good database. The index is derived data,
        so it is created here behind a try: a build that cannot have it keeps
        working and `search_messages` answers with a LIKE scan (`degraded`).

        Idempotent: `IF NOT EXISTS` for the DDL, and `search_index_meta`
        remembers the highest `parts.rowid` already indexed, so a re-open only
        catches up on the rows that arrived while the index was absent (a first
        open of a legacy database, a crash between two back-fill chunks). The
        triggers keep it current in between.
        """
        if not await self._has_table(SEARCH_SOURCE):
            # A hand-built or pre-v1 database: nothing to index yet.
            self.search_mode = "unavailable"
            return
        try:
            for statement in _search_ddl(self.index_reasoning):
                await self.db.execute(statement)
            await self._ensure_search_meta_flavor()
        except sqlite3.OperationalError as exc:  # no fts5 / no trigram tokenizer
            log.warning("search index unavailable (%s); /api/search uses LIKE", exc)
            self.search_mode = "like"
            return
        self.search_mode = "fts5"
        await self._backfill_search_index()
        # Its own try: a bigram table that cannot be created (no `unicode61`, a
        # database mid-upgrade) must leave the trigram index — and the daemon —
        # exactly as they were.
        await self._ensure_bigram_index()

    async def _ensure_search_meta_flavor(self) -> None:
        """Add `search_index_meta.flavor` to a database created before T672.

        `CREATE TABLE IF NOT EXISTS` leaves an existing table alone, so an
        upgraded file keeps its three columns; the guard is one pragma, and the
        `ALTER` runs once. A missing value means "built by a text-only daemon"
        (see :meth:`_backfill_search_index`).

        `applied_seq` (T683) rides along: the bigram index needs a counter that
        moves only when a batch really changed an index row, which is a column
        on the same bookkeeping row rather than a second meta table.
        """
        cursor = await self.db.execute("PRAGMA table_info(search_index_meta)")
        columns = {str(row[1]) for row in await cursor.fetchall()}
        if "flavor" not in columns:
            await self.db.execute("ALTER TABLE search_index_meta ADD COLUMN flavor TEXT")
        if "applied_seq" not in columns:
            await self.db.execute(
                "ALTER TABLE search_index_meta ADD COLUMN applied_seq INTEGER NOT NULL DEFAULT 0"
            )

    async def _has_table(self, name: str) -> bool:
        cursor = await self.db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
        )
        return await cursor.fetchone() is not None

    async def _backfill_search_index(self) -> None:
        """Index whatever `search_index_meta` has not covered yet.

        No meta row (`built_upto = 0`) means "never built". An index table that
        exists but holds no row while the meta claims a build means somebody
        dropped it, and that also restarts from zero — both checks are one
        `LIMIT 1` probe, never a `COUNT(*)` over the index.

        `flavor` decides *what* is covered: a row written under the other corpus
        definition (the reasoning switch was flipped) does not describe this one,
        so the index is wiped and rebuilt. A missing flavor is a pre-T672 build,
        which only ever indexed `text` — adopting it is safe for the default
        flavor, and triggers the rebuild when reasoning was just turned on.
        """
        flavor = self.search_flavor
        types = _search_type_sql(self.index_reasoning)
        cursor = await self.db.execute(
            "SELECT built_upto, flavor FROM search_index_meta WHERE source=?", (SEARCH_SOURCE,)
        )
        row = await cursor.fetchone()
        built = int(row[0]) if row else 0
        stored_flavor = str(row[1]) if row is not None and row[1] else SEARCH_FLAVOR_TEXT
        if row is not None and stored_flavor != flavor:
            await self.db.execute(f"DELETE FROM {SEARCH_FTS_TABLE}")
            built = 0
        if built:
            cursor = await self.db.execute(f"SELECT 1 FROM {SEARCH_FTS_TABLE} LIMIT 1")
            if await cursor.fetchone() is None:
                built = 0
        cursor = await self.db.execute(f"SELECT COALESCE(MAX(rowid), 0) FROM {SEARCH_SOURCE}")
        row = await cursor.fetchone()
        top = int(row[0]) if row else 0
        while built < top:
            upper = built + _SEARCH_BACKFILL_CHUNK
            # `OR REPLACE`: a row may already be indexed (the trigger wrote it,
            # or a previous chunk committed before a crash), and FTS5 raises
            # `constraint failed` on a plain duplicate rowid insert.
            await self.db.execute(
                f"INSERT OR REPLACE INTO {SEARCH_FTS_TABLE}(rowid, body)"
                f" SELECT rowid, text FROM {SEARCH_SOURCE}"
                f" WHERE rowid > ? AND rowid <= ? AND type IN ({types})"
                "   AND text IS NOT NULL AND length(text) > 0",
                (built, upper),
            )
            built = upper
        await self.db.execute(
            "INSERT OR REPLACE INTO search_index_meta(source, built_upto, built_at, flavor)"
            " VALUES(?, ?, ?, ?)",
            (SEARCH_SOURCE, top, to_iso(datetime.now(UTC)), flavor),
        )

    # -- bigram index (T683) ----------------------------------------------
    async def _ensure_bigram_index(self) -> None:
        """Create/repair the CJK 2-char index; never fail the open.

        Two questions, in this order:

        1. **Do the tables exist?** `IF NOT EXISTS` handles a first open of any
           database. A table that was *dropped* behind our back is detected by
           looking at `sqlite_master` **before** the DDL runs: `CREATE … IF NOT
           EXISTS` would otherwise recreate it empty while `search_bigram_map`
           still claimed every row was built, and 2-char queries would silently
           return nothing (the reconcile cannot see that difference — its
           forward pass asks "is it mapped", and it is).
        2. **Does the bookkeeping describe this alphabet?** A missing/flipped
           `flavor` means the tokens mean something else: wipe and re-enqueue.

        The re-enqueue is a single `INSERT … SELECT` over the corpus (25 264
        rows: 109 ms measured on a warm real-database copy, 1.58 s on the first
        cold touch of the file). It runs **once**, at the first open after an
        upgrade — never on a normal open, and never on the query path — and the
        worker drains it in the background while 2-char queries keep answering
        from LIKE.
        """
        tables_before = await self._has_table(SEARCH_BIGRAM_FTS_TABLE)
        try:
            for statement in _bigram_ddl(self.index_reasoning):
                await self.db.execute(statement)
            await self._reconcile_bigram_meta(existed=tables_before)
        except sqlite3.OperationalError as exc:  # no fts5 / no unicode61
            log.warning("bigram index unavailable (%s); 2-char CJK queries use LIKE", exc)
            self._bigram_index = False
            return
        self._bigram_index = True

    async def _reconcile_bigram_meta(self, *, existed: bool) -> None:
        """Wipe-and-enqueue when the bookkeeping does not fit the built tables."""
        cursor = await self.db.execute(
            "SELECT built_upto, flavor FROM search_index_meta WHERE source=?",
            (SEARCH_BIGRAM_SOURCE,),
        )
        row = await cursor.fetchone()
        stored = str(row[1]) if row is not None and row[1] else None
        if existed and row is not None and stored == SEARCH_BIGRAM_FLAVOR:
            # Everything the worker built is still there and still means the
            # same thing: incremental writes are already queued by the triggers.
            return
        types = _search_type_sql(self.index_reasoning)
        top = await self._max_parts_rowid()
        for statement in (
            f"DELETE FROM {SEARCH_BIGRAM_FTS_TABLE}",
            f"DELETE FROM {SEARCH_BIGRAM_MAP_TABLE}",
            f"DELETE FROM {SEARCH_BIGRAM_QUEUE_TABLE}",
            f"INSERT OR IGNORE INTO {SEARCH_BIGRAM_QUEUE_TABLE}(part_rowid, enqueued_at)"
            f" SELECT rowid, datetime('now') FROM parts WHERE {_bigram_eligible_sql(types)}",
        ):
            await self.db.execute(statement)
        await self.db.execute(
            "INSERT OR REPLACE INTO search_index_meta(source, built_upto, built_at, flavor,"
            " applied_seq) VALUES(?, ?, ?, ?, 0)",
            (SEARCH_BIGRAM_SOURCE, top, to_iso(datetime.now(UTC)), SEARCH_BIGRAM_FLAVOR),
        )

    async def _bigram_connection(self) -> aiosqlite.Connection:
        """The connection the indexer writes through.

        A **dedicated** connection for a file-backed database: the store's own
        connection is shared with every request, and a batch's
        `BEGIN IMMEDIATE … COMMIT` spans several awaits — another coroutine's
        `INSERT INTO parts` would join that transaction and be rolled back with
        it if the batch failed. Two connections also let the writer keep its own
        `busy_timeout` (5 s) while a batch waits for the lock.

        `:memory:` has no second connection to give; sharing the one connection
        would let another coroutine's write join (or be rolled back with) the
        batch, so it fails fast instead (T1006).
        """
        if str(self.path) == ":memory:":
            raise RuntimeError(
                ":memory: is not supported for the search indexer: SQLite keeps an "
                "in-memory database per connection, so the batch would have to share "
                "the store's one connection and could join/rollback a live write "
                "(T1006). Use a file-backed SqliteStore."
            )
        if self._bigram_conn is None:
            connection = await aiosqlite.connect(str(self.path), isolation_level=None)
            connection.row_factory = aiosqlite.Row
            await connection.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
            # NOTE: `synchronous=NORMAL` was tried here and **reverted**: on a
            # real copy it did not move the tail at all (still 21 ms), because
            # the tail is the WAL write / checkpoint I/O, not the commit fsync.
            # `busy_timeout` (5 s) is the only pragma this connection needs; the
            # writer's connection keeps SQLite's default durability.
            self._bigram_conn = connection
        return self._bigram_conn

    async def bigram_queue_size(self) -> int:
        """Rows waiting to be indexed. Non-zero ⇒ 2-char queries answer from LIKE."""
        if not self._bigram_index:
            return 0
        cursor = await self.db.execute(f"SELECT COUNT(*) FROM {SEARCH_BIGRAM_QUEUE_TABLE}")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def _bigram_pending(self) -> bool:
        """Is anything queued? One b-tree probe — safe on the query path."""
        if not self._bigram_index:
            return False
        cursor = await self.db.execute(f"SELECT 1 FROM {SEARCH_BIGRAM_QUEUE_TABLE} LIMIT 1")
        return await cursor.fetchone() is not None

    async def _bigram_applied_seq(self) -> int:
        if not self._bigram_index:
            return 0
        try:
            cursor = await self.db.execute(
                "SELECT applied_seq FROM search_index_meta WHERE source=?",
                (SEARCH_BIGRAM_SOURCE,),
            )
            row = await cursor.fetchone()
            return int(row[0]) if row is not None and row[0] is not None else 0
        except sqlite3.OperationalError:  # a file whose DDL never created the column
            return 0

    async def search_min_chars(self) -> int:
        """The shortest query that can be answered by an index, right now.

        `SEARCH_MIN_CHARS` stays the trigram floor; this is the *live* number a
        client should be told (`/api/info.search.minChars`). It is 2 only when
        the bigram index is built **and** its queue is empty: while it catches
        up, a 2-char page is still a LIKE scan, and saying "2" would promise a
        fast path that does not exist yet.
        """
        if self.search_mode != "fts5" or not self._bigram_index:
            return SEARCH_MIN_CHARS
        return SEARCH_MIN_CHARS if await self._bigram_pending() else SEARCH_BIGRAM_MIN_CHARS

    async def _bigram_usable(self) -> bool:
        """May this process answer a 2-char CJK query from the bigram index?"""
        if self.search_mode != "fts5" or not self._bigram_index:
            return False
        try:
            return not await self._bigram_pending()
        except sqlite3.OperationalError as exc:
            # The table went away under us: stop trusting it for this process
            # and let the query fall back to LIKE (correct, just slow).
            log.warning("bigram index unreadable (%s); 2-char CJK queries use LIKE", exc)
            self._bigram_index = False
            return False

    async def drain_bigram(
        self,
        *,
        max_batches: int | None = None,
        deadline_ms: float | None = None,
    ) -> int:
        """Apply queued rows. Returns the number of queue rows consumed.

        The CLI/tests call this directly; `app.py` runs :meth:`run_bigram_indexer`
        in the background instead. Both go through the same batch, so the write
        lock budget is measured on the code that actually serves writes.

        `max_batches` / `deadline_ms` exist so a caller can stay inside an
        interactive budget (one batch ≈ ≤ 8 ms of write lock) instead of
        draining a 25 k-row backlog in one blocking call.
        """
        if not self._bigram_index:
            return 0
        started = time.monotonic()
        total = 0
        batches = 0
        while True:
            if max_batches is not None and batches >= max_batches:
                break
            if deadline_ms is not None and (time.monotonic() - started) * 1000 >= deadline_ms:
                break
            consumed = await self._drain_bigram_batch()
            batches += 1
            total += consumed
            if not consumed:
                break
            await self._log_bigram_backlog()
        return total

    async def _drain_bigram_batch(self) -> int:
        """One `BEGIN IMMEDIATE`: queued rowids in, index rows out.

        Order of operations matters:

        1. read **rowids and lengths** outside the lock (a length never needs
           the text, and the budget must be decided before we write);
        2. `BEGIN IMMEDIATE`, then read the texts **inside** it, so the body we
           write corresponds to the text a reader can see — a text read before
           the lock could be rewritten in between, leaving an index row that
           describes a previous version of the part until the next batch;
        3. compare the new body with the one already indexed (`SELECT body`
           by rowid) and skip the write when they are equal: an unchanged part
           must not move `applied_seq`, or `WHEN`-guarded no-op updates would
           still restart every open cursor (design P2-1);
        4. bump `applied_seq` **once per batch**, and only when an index row
           was really added or removed.
        """
        connection = await self._bigram_connection()
        cursor = await connection.execute(
            f"SELECT q.part_rowid AS part_rowid, length(p.text) AS size"
            f"  FROM {SEARCH_BIGRAM_QUEUE_TABLE} q"
            f"  LEFT JOIN parts p ON p.rowid = q.part_rowid"
            f" ORDER BY q.part_rowid LIMIT ?",
            (SEARCH_BIGRAM_BATCH_ROWS,),
        )
        queued = list(await cursor.fetchall())
        if not queued:
            return 0
        batch: list[int] = []
        chars = 0
        for row in queued:
            size = int(row["size"] or 0)
            # The first row always joins: a single part longer than the whole
            # budget must still make progress, one batch at a time.
            if batch and chars + size > self._bigram_char_budget:
                break
            batch.append(int(row["part_rowid"]))
            chars += size

        types = ("text", "reasoning") if self.index_reasoning else ("text",)
        placeholders = ",".join("?" * len(batch))
        began = time.perf_counter()
        after_begin = began
        after_work = began
        changed = False
        try:
            await connection.execute("BEGIN IMMEDIATE")
            after_begin = time.perf_counter()
            cursor = await connection.execute(
                f"SELECT rowid, text, type FROM parts WHERE rowid IN ({placeholders})",
                tuple(batch),
            )
            rows = {int(row["rowid"]): row for row in await cursor.fetchall()}
            cursor = await connection.execute(
                f"SELECT rowid, body FROM {SEARCH_BIGRAM_FTS_TABLE}"
                f" WHERE rowid IN ({placeholders})",
                tuple(batch),
            )
            indexed = {int(row["rowid"]): row["body"] for row in await cursor.fetchall()}

            write: list[tuple[int, str]] = []
            mapped: list[tuple[int]] = []
            unmap: list[tuple[int]] = []
            unindex: list[tuple[int]] = []
            for rowid in batch:
                row = rows.get(rowid)
                text = None if row is None else row["text"]
                kind = None if row is None else row["type"]
                eligible = kind in types and text is not None and text != ""
                body = _bigram_body(text) if eligible else ""
                old = indexed.get(rowid)
                if not eligible:
                    # Gone, or no longer part of the corpus: the map row must go
                    # too, or the reconcile would keep seeing an orphan.
                    if old is not None:
                        unindex.append((rowid,))
                        changed = True
                    unmap.append((rowid,))
                elif not body:
                    # Processed, but there is no CJK pair to index. The mapping
                    # still has to exist: the reconcile's forward pass asks "has
                    # this part been processed", and without a row here every
                    # run would re-enqueue it forever (design §3.4, rule 1).
                    if old is not None:
                        unindex.append((rowid,))
                        changed = True
                    mapped.append((rowid,))
                elif body != old:
                    write.append((rowid, body))
                    mapped.append((rowid,))
                    changed = True
                else:
                    # Already indexed with exactly this body: only the mapping
                    # needs to exist (this is the path a re-enqueued row takes).
                    mapped.append((rowid,))
            # One statement per *kind* rather than per row: each `execute` is a
            # thread hop, and 5 of them per row is how a 10-row batch spends
            # more time in the queue than in SQLite.
            if write:
                await connection.executemany(
                    f"INSERT OR REPLACE INTO {SEARCH_BIGRAM_FTS_TABLE}(rowid, body) VALUES(?, ?)",
                    write,
                )
            if unindex:
                await connection.executemany(
                    f"DELETE FROM {SEARCH_BIGRAM_FTS_TABLE} WHERE rowid = ?", unindex
                )
            if mapped:
                await connection.executemany(
                    f"INSERT OR REPLACE INTO {SEARCH_BIGRAM_MAP_TABLE}(part_rowid) VALUES(?)",
                    mapped,
                )
            if unmap:
                await connection.executemany(
                    f"DELETE FROM {SEARCH_BIGRAM_MAP_TABLE} WHERE part_rowid = ?", unmap
                )
            await connection.executemany(
                f"DELETE FROM {SEARCH_BIGRAM_QUEUE_TABLE} WHERE part_rowid = ?",
                [(rowid,) for rowid in batch],
            )
            if changed:
                await connection.execute(
                    "UPDATE search_index_meta SET applied_seq = applied_seq + 1 WHERE source = ?",
                    (SEARCH_BIGRAM_SOURCE,),
                )
            after_work = time.perf_counter()
            await connection.execute("COMMIT")
        except BaseException:
            with contextlib.suppress(Exception):
                await connection.execute("ROLLBACK")
            raise
        finished = time.perf_counter()
        elapsed_ms = (finished - began) * 1000
        # Split the window into the only three things it can be: waiting for the
        # writer, our own statements (generation included), and the commit
        # (fsync, plus any WAL checkpoint this commit had to run). Without this,
        # a slow batch is unattributable and the log ends up guessing — which is
        # exactly what a 62.9 ms / 8-char batch would be.
        wait_ms = (after_begin - began) * 1000
        work_ms = (after_work - after_begin) * 1000
        commit_ms = (finished - after_work) * 1000
        self.bigram_batch_phases_ms.append((wait_ms, work_ms, commit_ms, len(batch)))
        del self.bigram_batch_phases_ms[:-512]
        self.bigram_batch_times_ms.append(elapsed_ms)
        del self.bigram_batch_times_ms[:-512]
        if elapsed_ms > self.bigram_batch_budget_ms:
            # Name the phase, never the cause: the same 60 ms shows up in `wait`
            # whether another connection held the lock or the event loop was
            # blocked while the BEGIN was outstanding (measured both ways), and
            # only the reader of the log can tell those apart.
            culprit = (
                f"lock wait {wait_ms:.1f} (another writer, or a blocked event loop)"
                if wait_ms >= max(work_ms, commit_ms)
                else (
                    f"commit {commit_ms:.1f} (fsync / WAL checkpoint I/O, not the index)"
                    if commit_ms >= work_ms
                    else f"statements {work_ms:.1f} (index work + generation)"
                )
            )
            if len(batch) > 1:
                # The design's answer to an overrunning batch is a smaller batch,
                # never a synchronous rebuild. Measured cost is dominated by the
                # commit and by waiting for the writer, which a smaller batch
                # does not fix — but it does bound the work in one window.
                leaner = max(SEARCH_BIGRAM_BATCH_CHARS_MIN, self._bigram_char_budget // 2)
                if leaner < self._bigram_char_budget:
                    self._bigram_char_budget = leaner
                    log.warning(
                        "bigram batch held the write lock for %.1f ms (budget %.1f ms, %d rows,"
                        " %d chars; mostly %s); character budget lowered to %d",
                        elapsed_ms,
                        self.bigram_batch_budget_ms,
                        len(batch),
                        chars,
                        culprit,
                        leaner,
                    )
                else:
                    log.warning(
                        "bigram batch held the write lock for %.1f ms (budget %.1f ms, %d rows;"
                        " mostly %s); character budget already at its floor of %d",
                        elapsed_ms,
                        self.bigram_batch_budget_ms,
                        len(batch),
                        culprit,
                        SEARCH_BIGRAM_BATCH_CHARS_MIN,
                    )
            else:
                log.warning(
                    "bigram batch held the write lock for %.1f ms (budget %.1f ms): 1 row of"
                    " %d chars, mostly %s",
                    elapsed_ms,
                    self.bigram_batch_budget_ms,
                    chars,
                    culprit,
                )
        elif (
            self._bigram_char_budget < SEARCH_BIGRAM_BATCH_CHARS
            and elapsed_ms < self.bigram_batch_budget_ms / 2
        ):
            # Recover from a shrink: the budget is a rate limit, not a sentence.
            self._bigram_char_budget = min(SEARCH_BIGRAM_BATCH_CHARS, self._bigram_char_budget * 2)
        return len(batch)

    async def _log_bigram_backlog(self) -> None:
        """Warn (once per second) when the queue is older than 2 s.

        Sustained writing does not guarantee the worker gets the lock; the
        promise is "2-char queries stay correct, just slow", so a growing queue
        is a metric, not an error — but it must be visible.
        """
        now = time.monotonic()
        if now - self._bigram_age_warned_at < 1.0:
            return
        connection = await self._bigram_connection()
        cursor = await connection.execute(
            f"SELECT MIN(enqueued_at) FROM {SEARCH_BIGRAM_QUEUE_TABLE}"
        )
        row = await cursor.fetchone()
        oldest = None if row is None else row[0]
        if not oldest:
            return
        try:
            enqueued = datetime.strptime(str(oldest), "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC)
        except ValueError:
            return
        age = (datetime.now(UTC) - enqueued).total_seconds()
        if age > 2.0:
            self._bigram_age_warned_at = now
            log.info("bigram index backlog: oldest queued row is %.1f s old", age)

    async def repair_bigram(self) -> dict[str, int]:
        """Reconcile the index with `parts` by **set difference** (§3.4).

        Row counts are only a suspicious signal: they cannot name the row and
        one missing + one orphan cancel out. Two ANTI JOINs, both with the
        worker's own eligibility predicate:

        * forward — indexable, in neither map nor queue → enqueue it (the worker
          builds it and decides whether anything really changed);
        * backward — mapped, but the part is gone or no longer indexable → drop
          the map row and the index row (an orphan in the index is a dead link
          that occupies a page slot).

        Never on the `open()` path: measured 671 ms cold / 139 ms warm on the
        real copy (a full `parts` scan with no usable index). The indexer calls
        it on an idle round; tests and CLIs call it directly.
        """
        if not self._bigram_index:
            return {"enqueued": 0, "orphans": 0}
        connection = await self._bigram_connection()
        cursor = await connection.execute(search_bigram_missing_sql(self.index_reasoning))
        missing = [int(row[0]) for row in await cursor.fetchall()]
        for rowid in missing:
            await connection.execute(
                f"INSERT OR IGNORE INTO {SEARCH_BIGRAM_QUEUE_TABLE}(part_rowid, enqueued_at)"
                " VALUES(?, datetime('now'))",
                (rowid,),
            )
        cursor = await connection.execute(search_bigram_orphan_sql(self.index_reasoning))
        orphans = [int(row[0]) for row in await cursor.fetchall()]
        if orphans:
            await connection.execute("BEGIN IMMEDIATE")
            removed = False
            try:
                for rowid in orphans:
                    probe = await connection.execute(
                        f"SELECT 1 FROM {SEARCH_BIGRAM_FTS_TABLE} WHERE rowid = ?", (rowid,)
                    )
                    if await probe.fetchone() is not None:
                        await connection.execute(
                            f"DELETE FROM {SEARCH_BIGRAM_FTS_TABLE} WHERE rowid = ?", (rowid,)
                        )
                        removed = True
                    await connection.execute(
                        f"DELETE FROM {SEARCH_BIGRAM_MAP_TABLE} WHERE part_rowid = ?", (rowid,)
                    )
                    await connection.execute(
                        f"DELETE FROM {SEARCH_BIGRAM_QUEUE_TABLE} WHERE part_rowid = ?", (rowid,)
                    )
                if removed:
                    # The index lost rows; a cursor anchored on its ranks must
                    # not be resumed. (`applied_seq` stays the only signal.)
                    await connection.execute(
                        "UPDATE search_index_meta SET applied_seq = applied_seq + 1"
                        " WHERE source = ?",
                        (SEARCH_BIGRAM_SOURCE,),
                    )
                await connection.execute("COMMIT")
            except BaseException:
                with contextlib.suppress(Exception):
                    await connection.execute("ROLLBACK")
                raise
        if missing or orphans:
            log.info(
                "bigram reconcile: %d re-enqueued, %d orphan(s) removed", len(missing), len(orphans)
            )
        return {"enqueued": len(missing), "orphans": len(orphans)}

    async def run_bigram_indexer(self, stop: asyncio.Event | None = None) -> None:
        """Background indexer: drain the outbox until `stop` is set (T683).

        Shape borrowed from the event pump (`app.py` `_lifespan`): one task,
        cancelled in `finally`. While the queue is empty it sleeps on `stop`
        with a timeout (no busy loop, no poll interval to tune) and occasionally
        runs the reconcile, which is the only place a lost row is found.

        A failing batch is logged and retried after a short pause: the index is
        derived data, so a bad batch must never take the daemon (or the writer)
        down with it.
        """
        if not self._bigram_index:
            return
        stop = stop or asyncio.Event()
        pending = await self.bigram_queue_size()
        if pending:
            log.info(
                "bigram index is catching up (%d parts queued); 2-char CJK queries answer from"
                " LIKE until it drains",
                pending,
            )
        while not stop.is_set():
            try:
                consumed = await self.drain_bigram(max_batches=4)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - derived data must not kill the daemon
                log.warning("bigram batch failed (%s); retrying", exc)
                consumed = 0
            if consumed:
                await asyncio.sleep(0)  # yield to request handlers
                continue
            now = time.monotonic()
            if now >= self._bigram_next_repair:
                self._bigram_next_repair = now + BIGRAM_REPAIR_INTERVAL_S
                try:
                    await self.repair_bigram()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    log.warning("bigram reconcile failed (%s)", exc)
                continue
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(stop.wait(), timeout=BIGRAM_IDLE_SLEEP_S)

    async def _search_epoch(self, *, bigram: bool = False, title_tier: bool = False) -> str:
        """The index high-water mark a cursor is pinned to (T669, T672, T682).

        Three numbers, because none alone is enough:

        * the **corpus flavor** (`text` / `text+reasoning`) — flipping the
          reasoning switch changes which parts are indexed without moving any
          rowid, so a rebuild that lands on the same `(built_upto, MAX(rowid))`
          must still invalidate a cursor computed over the other corpus.
        * `search_index_meta.built_upto` — the highest `parts.rowid` the
          **back-fill** has covered. It moves when the index is (re)built, so a
          cursor issued before a rebuild cannot be resumed after it.
        * `MAX(parts.rowid)` — the corpus high-water mark. The maintenance
          triggers index new rows **without** touching `built_upto`, so a part
          written mid-paging leaves `built_upto` unchanged while the corpus
          grows. bm25 is only comparable inside one corpus (its IDF and average
          document length are global), so an appended row moves every score and
          a keyset anchored on the old numbers would silently skip hits.

        `MAX(rowid)` is a single b-tree seek, not a scan. A **delete** that
        leaves both numbers unchanged is not detected; that is the standing
        caveat of keyset pagination over a mutating table and is documented in
        `docs/API.md` §25.

        A LIKE page (no fts5, or a short query) pins the same shape with an
        epoch of `0` for the build mark: there is no index to rebuild.

        A **bigram** page appends two more segments (T683): the bigram flavor
        and `applied_seq`. The trigram numbers cannot see a bigram rebuild or a
        worker batch — the corpus has not moved, only the derived table — and
        `MAX(parts.rowid)` moves when a part is *queued*, which is before the
        index has changed. `applied_seq` moves exactly when a batch changed an
        index row, i.e. exactly when the bm25 denominators did.

        A **trigram** page appends the ranker identity (`title_tier`, T682)
        because the tier is a *leading* sort key: a cursor from before it has
        `(rank, rowid)` and no tier, and resuming that on the tiered order would
        skip every row of the lower tier that sorts before the anchor. The tag
        is appended **only** on this path — LIKE and bigram pages must keep the
        exact epoch they had, or every cursor they issued yesterday would
        restart today for a change that does not touch them.
        """
        built = await self._search_built_upto()
        top = await self._max_parts_rowid()
        base = f"{self.search_flavor}:{built}:{top}"
        if bigram:
            return f"{base}:{SEARCH_BIGRAM_FLAVOR}:{await self._bigram_applied_seq()}"
        if title_tier:
            return f"{base}:{SEARCH_RANKER_TITLE_TIER}"
        return base

    async def _max_parts_rowid(self) -> int:
        cursor = await self.db.execute(f"SELECT COALESCE(MAX(rowid), 0) FROM {SEARCH_SOURCE}")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def _search_built_upto(self) -> int:
        """`search_index_meta.built_upto`, or `0` on a database without it.

        Split out of :meth:`_search_epoch` because T673's newest-first page
        reports the mark to the client as its own number (`builtUpto`), and two
        copies of this query would be two truths about the same row.
        """
        try:
            cursor = await self.db.execute(
                "SELECT built_upto FROM search_index_meta WHERE source=?", (SEARCH_SOURCE,)
            )
            row = await cursor.fetchone()
            return int(row[0]) if row else 0
        except sqlite3.OperationalError:  # a file whose DDL never created the meta table
            return 0

    async def _search_rows(self, sql: str, params: tuple[Any, ...]) -> list[Any]:
        cursor = await self.db.execute(sql, params)
        return list(await cursor.fetchall())

    async def search_messages(
        self,
        query: str,
        limit: int = 20,
        *,
        cursor: SearchCursor | None = None,
    ) -> dict[str, Any]:
        """Full-text search over the transcript, one **keyset page** at a time.

        `items` are `{session, message_id, body, score}` ordered best-first and
        de-duplicated per message (one message can own several text parts).
        `body` is the raw text; the service turns it into the client's snippet so
        the wire format stays out of the store.

        Paging (T669): `cursor` is the payload of the previous page's
        `cursor` field (opaque to the caller, a plain dict here). The page
        resumes **strictly after** the `(tier, rank, parts.rowid)` of the last
        row it returned — never with `OFFSET`, which gets slower per page and, on
        a mutating index, repeats or drops rows.

        A cursor that no longer applies is **said out loud**, never silently
        misused: another query → `restart_reason="query_changed"`; a rebuilt or
        grown index, a cursor from the other answering path (fts5 ↔ LIKE), or a
        **pre-tier** trigram cursor (no `tier` anchor, so it cannot be placed in
        the tiered order) → `"index_changed"`; a payload that does not even
        parse → `"cursor_unreadable"`. Each of those answers **page 1** with
        `restarted: True`. A missing/empty cursor is an ordinary first page and
        leaves `restarted` False.

        The trigram page orders by **title tier first** (T682): a session whose
        title contains the query precedes sessions that only match in the body,
        and bm25 orders inside each tier. That ordering, and therefore the
        cursor's leading `tier` key, exists on this path only.

        `degraded`/`degraded_reason` describe the answering path: the index
        (`False`/`None`), trigram's 3-character floor (`"short_query"`), a build
        without fts5 (`"no_fts5"`), a broken index caught per query
        (`"like_fallback"`), or a database with no `parts` at all
        (`"unavailable"`).

        A **two-character CJK** query is answered from the bigram index when it
        is built and caught up (`mode="bigram"` in the cursor, `degraded` false,
        a real bm25 `score`), and from the LIKE scan otherwise — the answer is
        never a *partial* index page: a non-empty queue means the newest writes
        are not in the index yet, and "search what I just said" is the most
        frequent short query there is.
        """
        needle = str(query or "").strip()
        capped = max(1, min(int(limit or SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX))
        empty = {
            "items": [],
            "has_more": False,
            "degraded": False,
            "degraded_reason": None,
            "restarted": False,
            "restart_reason": None,
            "cursor": None,
        }
        if not needle:
            return empty
        if self.search_mode == "unavailable":
            # A database without `parts` (hand-built, pre-v1): there is nothing
            # to search and nothing to scan, so answer empty instead of raising
            # an `OperationalError` out of the route.
            return {**empty, "degraded": True, "degraded_reason": SEARCH_DEGRADED_UNAVAILABLE}

        use_index = self.search_mode == "fts5" and len(needle) >= SEARCH_MIN_CHARS
        # Two CJK characters: one bigram token, so the index can answer it.
        # Everything else below `SEARCH_MIN_CHARS` (1 char, ASCII, punctuation)
        # stays on the LIKE path — the bigram index only covers CJK-CJK pairs.
        use_bigram = (
            not use_index
            and self.search_mode == "fts5"
            and _is_cjk_pair(needle)
            and await self._bigram_usable()
        )
        if use_bigram:
            mode = SEARCH_BIGRAM_MODE
        else:
            mode = "fts5" if use_index else "like"
        degraded_reason = None
        if not (use_index or use_bigram):
            degraded_reason = (
                SEARCH_DEGRADED_SHORT_QUERY
                if self.search_mode == "fts5"
                else SEARCH_DEGRADED_NO_FTS5
            )
        epoch = await self._search_epoch(bigram=use_bigram, title_tier=use_index)

        restarted = False
        restart_reason = None
        after_tier: int | None = None
        after_rank: float | None = None
        after_rowid: int | None = None
        if cursor is not None:
            parsed = _parse_search_cursor(cursor)
            if parsed is None:
                restarted, restart_reason = True, SEARCH_RESTART_UNREADABLE
            elif parsed["query"] != needle:
                # Same index, another question: a rank from that query means
                # nothing here, so this is page 1 of *this* query.
                restarted, restart_reason = True, SEARCH_RESTART_QUERY_CHANGED
            elif parsed["mode"] != mode or parsed["epoch"] != epoch:
                restarted, restart_reason = True, SEARCH_RESTART_INDEX_CHANGED
            elif use_index and parsed.get("tier") is None:
                # A trigram cursor from before the title tier: it anchors on
                # `(rank, rowid)`, and the tiered order is led by `tier`. There
                # is no honest way to place it ("which tier was the row in?"),
                # and guessing one would silently skip the other tier. The epoch
                # above already covers this (the ranker tag is new); this branch
                # is the second lock, for a hand-built payload that copied the
                # current epoch but omitted the key.
                restarted, restart_reason = True, SEARCH_RESTART_INDEX_CHANGED
            else:
                after_tier = parsed.get("tier")
                after_rank, after_rowid = parsed["rank"], parsed["rowid"]

        page_params: tuple[Any, ...]
        if use_bigram:
            page_params = (
                _search_phrase(needle),
                after_rank,
                after_rowid,
                capped + 1,
                _search_like_pattern(needle),
            )
            try:
                rows = await self._search_rows(search_bigram_sql(self.index_reasoning), page_params)
            except sqlite3.OperationalError as exc:
                # Same contract as the trigram path: one broken derived table
                # costs this query its speed, not its answer. `mode` becomes
                # `like` *and* the epoch is recomputed for it, so the cursor
                # this page hands out is a LIKE cursor (the old bigram cursor
                # cannot be mistaken for one: the mode differs, so it restarts).
                log.warning("bigram query failed (%s); /api/search downgrades to LIKE", exc)
                self._bigram_index = False
                use_bigram = False
                mode = "like"
                degraded_reason = SEARCH_DEGRADED_LIKE_FALLBACK
                if cursor is not None:
                    restarted, restart_reason = True, SEARCH_RESTART_INDEX_CHANGED
                after_tier, after_rank, after_rowid = None, None, None
                epoch = await self._search_epoch(bigram=False)
        if use_index:
            page_params = (
                _search_phrase(needle),
                _search_like_pattern(needle),
                after_tier,
                after_rank,
                after_rowid,
                capped + 1,
            )
            try:
                rows = await self._search_rows(SEARCH_MESSAGES_SQL, page_params)
            except sqlite3.OperationalError as exc:
                # A damaged/absent index entry can fail one query but not the
                # search feature: answer it from the LIKE scan, say so, and
                # stop trusting the index for the rest of this process (the
                # next page then computes the same `mode` *and* the same epoch,
                # so a cursor issued by this page still resumes instead of
                # restarting forever — the trigram epoch carries the ranker tag,
                # the LIKE one does not, so it has to be recomputed here too).
                log.warning("fts query failed (%s); /api/search downgrades to LIKE", exc)
                self.search_mode = "like"
                mode = "like"
                degraded_reason = SEARCH_DEGRADED_LIKE_FALLBACK
                if cursor is not None:
                    # There *was* a page to resume and it was anchored on index
                    # ranks that just stopped working; without a cursor this is
                    # simply page 1 and nothing "restarted".
                    restarted, restart_reason = True, SEARCH_RESTART_INDEX_CHANGED
                after_tier, after_rank, after_rowid = None, None, None
                use_index = False
                epoch = await self._search_epoch(bigram=False)
        if not use_index and not use_bigram:
            page_params = (_search_like_pattern(needle), after_rank, after_rowid, capped + 1)
            rows = await self._search_rows(search_like_sql(self.index_reasoning), page_params)

        items, has_more, last_key = _page_search_rows(rows, capped)
        next_cursor: SearchCursor | None = None
        if has_more and last_key is not None:
            next_cursor = {
                "query": needle,
                "mode": mode,
                "epoch": epoch,
                "rank": last_key["rank"],
                "rowid": last_key["rowid"],
            }
            if last_key.get("tier") is not None:
                # Only the trigram page has a tier; adding the key elsewhere
                # would change the LIKE/bigram cursor's bytes for nothing.
                next_cursor["tier"] = int(last_key["tier"])
        return {
            "items": items,
            "has_more": has_more,
            "degraded": not (use_index or use_bigram),
            "degraded_reason": None if (use_index or use_bigram) else degraded_reason,
            "restarted": restarted,
            "restart_reason": restart_reason,
            "cursor": next_cursor,
        }

    async def search_session_messages(
        self, session_id: str, query: str, limit: int = 20
    ) -> list[dict[str, Any]]:
        """Best matches of *query* in **one session**, including compacted rows (T807).

        This is the `history_search` tool's whole backend. It is deliberately
        simpler than :meth:`search_messages`: no cursor, no tiers, no cross-
        session ranking — the model asks one question and wants a small list.
        The FTS index is reused when it can answer (``len >= SEARCH_MIN_CHARS``);
        shorter queries fall back to a LIKE scan, so a 1–2 character token still
        finds its row. Rows are joined to ``messages`` for ``role``/``created_at``;
        a message's best part stands for the message (de-duplicated), and the
        returned snippet is at most 300 characters.

        An empty list means "no row matched". A database without the search
        index still answers from LIKE; there is no ``degraded`` flag because the
        tool does not page and does not rank across sessions.
        """
        needle = str(query or "").strip()
        if not needle or not session_id:
            return []
        capped = max(1, min(int(limit or SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX))
        accepted = ("text", "reasoning") if self.index_reasoning else ("text",)
        rows: list[Any] = []
        if self.search_mode == "fts5" and len(needle) >= SEARCH_MIN_CHARS:
            try:
                rows = await self._search_rows(
                    """
                    SELECT p.message_id AS message_id,
                           p.text AS body,
                           m.role AS role,
                           m.created_at AS created_at
                      FROM search_parts_fts
                      JOIN parts p ON p.rowid = search_parts_fts.rowid
                      LEFT JOIN messages m ON m.id = p.message_id
                     WHERE search_parts_fts MATCH ?1 AND p.session = ?2
                     ORDER BY bm25(search_parts_fts), p.rowid
                     LIMIT ?3
                    """,
                    (_search_phrase(needle), session_id, capped * 8),
                )
            except sqlite3.OperationalError as exc:
                # Same policy as `search_messages`: one broken index entry costs
                # this query its speed, not its answer.
                log.warning("session search fts query failed (%s); falling back to LIKE", exc)
                rows = []
        if not rows:
            placeholders = ",".join("?" for _ in accepted)
            rows = await self._search_rows(
                f"""
                SELECT p.message_id AS message_id,
                       p.text AS body,
                       m.role AS role,
                       m.created_at AS created_at
                  FROM parts p
                  LEFT JOIN messages m ON m.id = p.message_id
                 WHERE p.session = ? AND p.type IN ({placeholders})
                   AND p.text LIKE ? ESCAPE '\\'
                 ORDER BY m.created_at DESC, p.rowid DESC
                 LIMIT ?
                """,
                (session_id, *accepted, _search_like_pattern(needle), capped * 8),
            )
        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        for row in rows:
            message_id = str(row["message_id"] or "")
            if not message_id or message_id in seen:
                continue
            seen.add(message_id)
            items.append(
                {
                    "message_id": message_id,
                    "at": row["created_at"],
                    "role": row["role"] or "",
                    "snippet": _snippet_around(row["body"], needle),
                }
            )
            if len(items) >= capped:
                break
        return items

    async def search_recent(
        self,
        query: str,
        limit: int = SEARCH_LIMIT_DEFAULT,
        *,
        before_t: str | None = None,
        before_message_id: str | None = None,
    ) -> dict[str, Any]:
        """Newest-first search, one keyset page on the **merge** order (T673).

        `items` are `{session, message_id, body, created_at, score}` sorted
        `(messages.created_at DESC, messages.id ASC)` and de-duplicated per
        message. `created_at` is the *message's* time, not the matching part's,
        so a message sorts in exactly one place no matter which part matched —
        which is what makes this order comparable across machines.

        Paging is the same key as the ordering: `before_t` / `before_message_id`
        (the previous page's `next`) mean
        `created_at < t OR (created_at = t AND message_id > m)`. Passing only
        `before_t` is allowed and means "strictly older", which deliberately
        skips the rest of that millisecond; the aggregation layer always passes
        both. There is no `restarted` here and no epoch check: a time anchor
        stays valid across an index rebuild or a path change (`fts5` → `like`),
        which is precisely why this endpoint does not reuse the bm25 cursor.

        `degraded`/`degraded_reason` are limited to the three "answered, but
        slowly": `short_query` (trigram floor), `no_fts5` (no fts5 in this
        build), `like_fallback` (the index raised and this page scanned). A page
        that cannot be complete is **not** degraded — it is `partial` with a
        `partial_reason`: `unavailable` (no `parts` table, so *not* "no hits").
        The caller must keep the two apart (T673 §5.2).

        `epoch` / `built_upto` are reported for a client that wants to warn
        "the index is still back-filling"; they do not invalidate an anchor.
        """
        needle = str(query or "").strip()
        capped = max(1, min(int(limit or SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX))
        page: dict[str, Any] = {
            "items": [],
            "has_more": False,
            "degraded": False,
            "degraded_reason": None,
            "partial": False,
            "partial_reason": None,
            "next": None,
            "epoch": f"{self.search_flavor}:0:0",
            "built_upto": 0,
        }
        if not needle:
            return page
        if self.search_mode == "unavailable":
            # A database without `parts` (hand-built, pre-v1): nothing to search.
            # This is `unavailable`, never "searched and found nothing" — the two
            # must stay distinguishable all the way to the "no results" copy.
            return {**page, "partial": True, "partial_reason": SEARCH_DEGRADED_UNAVAILABLE}

        epoch = await self._search_epoch()
        built_upto = await self._search_built_upto()
        anchor_t = before_t or None
        anchor_id = before_message_id or None
        use_index = self.search_mode == "fts5" and len(needle) >= SEARCH_MIN_CHARS
        degraded_reason = None
        if not use_index:
            degraded_reason = (
                SEARCH_DEGRADED_SHORT_QUERY
                if self.search_mode == "fts5"
                else SEARCH_DEGRADED_NO_FTS5
            )
        rows: list[Any]
        if use_index:
            params: tuple[Any, ...] = (_search_phrase(needle), anchor_t, anchor_id, capped + 1)
            try:
                rows = await self._search_rows(SEARCH_RECENT_SQL, params)
            except sqlite3.OperationalError as exc:
                # A damaged/absent index entry fails one query, not the feature.
                # Unlike the bm25 page this needs no `restarted`: the anchor is a
                # time, so it still describes the same place on the LIKE path.
                log.warning(
                    "fts recent query failed (%s); /api/search/recent downgrades to LIKE", exc
                )
                self.search_mode = "like"
                use_index = False
                degraded_reason = SEARCH_DEGRADED_LIKE_FALLBACK
        if not use_index:
            rows = await self._search_rows(
                search_recent_like_sql(self.index_reasoning),
                (_search_like_pattern(needle), anchor_t, anchor_id, capped + 1),
            )

        items, has_more, last_key = _page_recent_rows(rows, capped)
        next_key: dict[str, str] | None = None
        if has_more and last_key is not None:
            next_key = {"t": last_key["t"], "messageId": last_key["message_id"]}
        return {
            "items": items,
            "has_more": has_more,
            "degraded": not use_index,
            "degraded_reason": None if use_index else degraded_reason,
            "partial": False,
            "partial_reason": None,
            "next": next_key,
            "epoch": epoch,
            "built_upto": built_upto,
        }

    async def _table_columns(self, table: str) -> set[str]:
        """Column names of *table* (empty when the table does not exist yet)."""
        cursor = await self.db.execute(f"PRAGMA table_info({table})")
        return {str(row[1]) for row in await cursor.fetchall()}

    async def _session_columns(self) -> set[str]:
        """Column names of `sessions` (the v4 guard: `ADD COLUMN` is not idempotent)."""
        return await self._table_columns("sessions")

    async def _console_columns(self) -> set[str]:
        """Column names of `console_calls` (the v10 guard, same reason)."""
        return await self._table_columns("console_calls")

    async def _permission_columns(self) -> set[str]:
        """Column names of `permissions` (the v16 guard: `author`, same reason)."""
        return await self._table_columns("permissions")

    async def _message_columns(self) -> set[str]:
        """Column names of `messages` (the v19 guard: `client_request_id`)."""
        return await self._table_columns("messages")

    async def _migration_columns(self) -> dict[str, set[str]]:
        """Every table a migration may `ALTER` → its current columns."""
        return {
            "sessions": await self._session_columns(),
            "console_calls": await self._console_columns(),
            "permissions": await self._permission_columns(),
            "messages": await self._message_columns(),
        }

    @staticmethod
    def _statements_for(version: int, columns: Mapping[str, set[str]]) -> list[str]:
        """Migration statements for `version`, minus ones whose end state exists.

        A database can legitimately carry a column while still stamped one
        version lower (a hand-fixed file, a split-brain backup, or a resumed
        upgrade). Re-running ``ALTER TABLE ... ADD COLUMN`` would abort the
        migration, so every added column is checked with ``PRAGMA table_info``
        first — v4 `sessions.pinned_at`, v5 `sessions.project_id`/`path`, and
        v10's three `console_calls` telemetry columns.
        """
        return statements_for(version, columns)

    # -- sessions ----------------------------------------------------------
    async def insert_session(self, row: dict[str, Any]) -> None:
        parent_id = row.get("parent_id") or None
        # `_write`, not `db.execute`: `POST /api/sessions` answers this row to a
        # waiting client (T1104), so a busy file must become the request's
        # budget's `503 store_busy` — not a raw `OperationalError` (a `500`) and
        # not a turn's minute of patience.
        await self._write(
            "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at,"
            " pinned_at, project_id, path, parent_id, kind, label, metadata, agent,"
            " owner_code_id)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("title") or "New session",
                row.get("cwd"),
                row.get("model"),
                row.get("status") or "idle",
                row["created_at"],
                row["updated_at"],
                row.get("pinned_at"),
                row.get("project_id"),
                row.get("path"),
                parent_id,
                derive_kind(parent_id),
                session_label(parent_id, row.get("label")),
                _metadata_text(row.get("metadata")),
                row.get("agent"),
                # T803: `NULL` for a host-created session, the guest's
                # pairing digest for a guest-created one.
                row.get("owner_code_id"),
            ),
            budget=current_write_budget(),
            session=row["id"],
        )

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM sessions WHERE id=?", (session_id,))
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        rows, _ = await self.list_sessions_page(limit)
        return rows

    async def list_sessions_page(
        self,
        limit: int = 50,
        before: SessionBefore | None = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        """One page of sessions, newest first, resuming strictly after `before`.

        Contract §33: the list is **roots only** by default. `include_all=True`
        returns every session; `parent_id="ses_…"` returns that parent's
        subagents. Both filters ride the `idx_sessions_parent` /
        `idx_sessions_root_updated` indexes — no "select everything then filter
        in Python".

        `project_id` narrows the page to one project (`WHERE project_id = ?`,
        `idx_sessions_project_updated`). It is orthogonal to the three filters
        above: a subagent list and an `include=all` list stay inside the same
        project. The pinned window follows the filter too, so "the first N pins"
        means the first N pins *of this project* — that is what keeps the
        `items`/`pinned` split consistent in a project view (a row can never be
        lifted out of `items` and then be missing from the project's `pinned`
        block because it belonged to another project).

        A project view is **core-owned rows only**: the multi-agent router serves
        a project read from the core profile alone, and an imported mirror
        (`source` set — e.g. an `oc_*` copy of an opencode session) is not
        addressable there. Such rows are filtered out *inside this query*
        (`AND source IS NULL`, only when `project_id` is set) rather than being
        removed by the router afterwards, so `limit + 1` and `has_more` are
        computed on the very set the caller will see. Filtering downstream would
        leave a short — even empty — page while `has_more` still said `True`, and
        a client that reads "empty page" as "end of list" would stop early.
        Without `project_id` the query is byte-for-byte unchanged: the
        machine-wide list still shows imported mirrors.

        `LIMIT ?` asks for `limit + 1` rows: the extra row is only there to
        answer `has_more` exactly (a page that happens to end on the last row
        must say `False`). Keyset paging (`< ts OR (= ts AND id <)`) keeps the
        `idx_sessions_updated` index usable and cannot skip rows when several
        sessions share an `updated_at`.

        A `datetime` boundary is the legacy `?before=<updated_at>` form: it has
        no id, so the whole instant it names is excluded (`updated_at < ts`).
        `to_iso` renders it in the same canonical text the runtime stores, which
        keeps the comparison exact instead of comparing two timestamp dialects.
        """
        size = max(int(limit), 0)
        if size == 0:
            return [], False
        # Contract §32: the pinned block is *not* part of this page. Only the
        # first PINNED_LIMIT pinned rows are lifted out; pinned rows beyond that
        # window remain in `items` (with `pinned_at` intact), so a client that
        # pages through items can still reach them.
        sql = "SELECT * FROM sessions WHERE id NOT IN ("
        sql += "SELECT id FROM sessions WHERE pinned_at IS NOT NULL"
        args: list[Any] = []
        if project_id is not None:
            sql += " AND source IS NULL AND project_id = ?"
            args.append(project_id)
        sql += f" ORDER BY {PINNED_ORDER_BY} LIMIT {PINNED_LIMIT})"
        if parent_id is not None:
            sql += " AND parent_id = ?"
            args.append(parent_id)
        elif not include_all:
            sql += " AND parent_id IS NULL"
        if project_id is not None:
            # A project view is core-owned rows only (see the docstring): the
            # imported mirrors the router hides live outside it, so they must
            # never occupy one of the `limit` slots here either.
            sql += " AND source IS NULL AND project_id = ?"
            args.append(project_id)
        if isinstance(before, datetime):
            sql += " AND updated_at < ?"
            args.append(to_iso(before))
        elif before is not None:
            ts, session_id = before
            sql += " AND (updated_at < ? OR (updated_at = ? AND id < ?))"
            args.extend([ts, ts, session_id])
        sql += f" ORDER BY {SESSION_ORDER_BY} LIMIT ?"
        args.append(size + 1)
        cursor = await self.db.execute(sql, args)
        rows = [dict(row) for row in await cursor.fetchall()]
        return rows[:size], len(rows) > size

    async def list_pinned_sessions(
        self, limit: int = PINNED_LIMIT, *, project_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Contract §32: pinned sessions, most recently pinned first.

        `project_id` restricts the block to one project, exactly like
        :meth:`list_sessions_page` does for `items` — a client looking at project
        A must not see project B's pins.
        """
        size = max(int(limit), 0)
        if size == 0:
            return []
        sql = "SELECT * FROM sessions WHERE pinned_at IS NOT NULL"
        args: list[Any] = []
        if project_id is not None:
            # Core-owned rows only, exactly like the `items` page: an imported
            # mirror is not a project pin (the router would hide it anyway).
            sql += " AND source IS NULL AND project_id = ?"
            args.append(project_id)
        sql += f" ORDER BY {PINNED_ORDER_BY} LIMIT ?"
        args.append(size)
        cursor = await self.db.execute(sql, args)
        return [dict(row) for row in await cursor.fetchall()]

    async def set_session_pinned(self, session_id: str, pinned_at: str | None) -> bool:
        """Atomically pin (`pinned_at` set) or unpin (`None`); `True` if changed.

        The `AND pinned_at IS [NOT] NULL` guard is the idempotency/concurrency
        guarantee: two clients pinning the same session at once both run this
        UPDATE, exactly one sees `rowcount == 1`, and the stored timestamp is the
        first one — no second timestamp, no duplicate row.
        """
        if pinned_at is None:
            cursor = await self.db.execute(
                "UPDATE sessions SET pinned_at=NULL WHERE id=? AND pinned_at IS NOT NULL",
                (session_id,),
            )
        else:
            cursor = await self.db.execute(
                "UPDATE sessions SET pinned_at=? WHERE id=? AND pinned_at IS NULL",
                (pinned_at, session_id),
            )
        changed = cursor.rowcount > 0
        await cursor.close()
        return changed

    async def update_session(self, session_id: str, **fields: Any) -> bool:
        """Update the named columns and return whether the stored row changed.

        T933: the return value is the *store's* answer (`rowcount` of a
        conditional UPDATE), not a caller's compare-then-write guess. Two
        writers racing to the same value therefore get ``changed=True`` for
        one and ``False`` for the other, and only the winner announces a
        ``session.updated``.

        ``updated_at`` is excluded from the change test (it is bookkeeping that
        a status write bumps), so writing the same status twice really is a
        no-op: the row is left byte-identical and no event is emitted. A call
        that passes *only* ``updated_at`` still applies it (tests use it to fix
        history order); there is no content field to compare then.
        """
        updates = {k: v for k, v in fields.items() if k in _SESSION_FIELDS}
        if not updates:
            return False
        # Contract §33: `kind`/`label` never contradict `parent_id`. A caller
        # that moves a session between parents (or back to root) gets the
        # derived kind in the same UPDATE, so the invariant cannot drift.
        if "parent_id" in updates:
            updates["parent_id"] = updates["parent_id"] or None
            updates["kind"] = derive_kind(updates["parent_id"])
        if "kind" in updates:
            parent = updates.get("parent_id")
            updates["kind"] = derive_kind(parent) if "parent_id" in updates else updates["kind"]
        if "metadata" in updates:
            updates["metadata"] = _metadata_text(updates["metadata"])
        assignments = ", ".join(f"{key}=?" for key in updates)
        content_keys = [key for key in updates if key != "updated_at"]
        condition = ""
        params: list[Any] = [*updates.values(), session_id]
        if content_keys:
            condition = " AND (" + " OR ".join(f"{key} IS NOT ?" for key in content_keys) + ")"
            params.extend(updates[key] for key in content_keys)
        # `_write`, not `db.execute`: a status change is turn bookkeeping
        # (contract §29 — `running` before the first model call, `idle` at the
        # end), and losing one to a neighbour's lock killed the whole turn on
        # CI run 49136061326 (`database is locked` out of `_set_status`).
        cursor = await self._write(
            f"UPDATE sessions SET {assignments} WHERE id=?{condition}",
            params,
            budget=current_write_budget(),
            session=session_id,
        )
        changed = cursor.rowcount > 0
        await cursor.close()
        return changed

    async def delete_session(self, session_id: str) -> None:
        """Delete a session and **every descendant subagent** (contract §33).

        Cascade is the chosen policy: a child has no meaning without the parent
        that owns its task, and leaving it behind would leak hidden rows into
        the database (and into `include=all`). Children are discovered with a
        recursive CTE, so multi-level subagents are covered too.
        """
        for target in [*await self.descendant_ids(session_id), session_id]:
            await self._delete_session_rows(target)

    async def _delete_session_rows(self, session_id: str) -> None:
        row = await self.get_session(session_id)
        if row and row.get("source") and row.get("source_id"):
            await self.db.execute(
                "DELETE FROM import_state WHERE source=? AND session_id=?",
                (row["source"], row["source_id"]),
            )
        await self.db.execute("DELETE FROM parts WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM messages WHERE session=?", (session_id,))
        # T816: identity rows outlive their message only if we let them; a
        # deleted session must not leave a roster of who used to be here.
        await self.db.execute("DELETE FROM message_authors WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM console_calls WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM permissions WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM questions WHERE session=?", (session_id,))
        # Contract §30: a delete is physical — no event of the dead session may
        # survive it. The runtime publishes `session.deleted` *after* this call,
        # so exactly one row (the tombstone clients need) remains for the id.
        await self.db.execute("DELETE FROM events WHERE session=?", (session_id,))
        # Idempotency ledger: a deleted session must not answer a later retry
        # with the message id of a row that no longer exists.
        await self.db.execute("DELETE FROM prompt_keys WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM session_workstate WHERE session=?", (session_id,))
        await self.db.execute(
            "DELETE FROM session_instruction_state WHERE session_id=?", (session_id,)
        )
        await self.db.execute("DELETE FROM sessions WHERE id=?", (session_id,))

    # -- working-state ledger (T807) ---------------------------------------
    async def get_workstate(self, session_id: str) -> dict[str, Any] | None:
        """The stored ledger for *session_id*, or ``None`` when never written."""
        cursor = await self.db.execute(
            "SELECT state FROM session_workstate WHERE session=?", (session_id,)
        )
        row = await cursor.fetchone()
        if row is None:
            return None
        raw = row[0]
        if isinstance(raw, dict):
            return raw
        try:
            value = json.loads(raw or "{}")
        except (TypeError, ValueError):
            log.warning("unreadable workstate blob for %s; treating it as empty", session_id)
            return None
        return value if isinstance(value, dict) else None

    async def save_workstate(self, session_id: str, state: dict[str, Any]) -> None:
        """Atomically upsert one session's ledger (single row, no read-modify-write)."""
        await self.db.execute(
            """
            INSERT INTO session_workstate(session, state, updated_at) VALUES(?, ?, ?)
            ON CONFLICT(session) DO UPDATE SET
                state=excluded.state, updated_at=excluded.updated_at
            """,
            (session_id, json.dumps(state, ensure_ascii=False, default=str), iso_now()),
        )

    # -- instruction state (P1) ---------------------------------------------
    async def get_instruction_state(self, session_id: str) -> dict[str, str]:
        """Every source key of *session_id* mapped to the hash last announced."""

        cursor = await self.db.execute(
            "SELECT key, hash FROM session_instruction_state WHERE session_id=?",
            (session_id,),
        )
        return {str(row[0]): str(row[1]) for row in await cursor.fetchall()}

    async def put_instruction_state(
        self, session_id: str, updates: Mapping[str, str | None]
    ) -> None:
        """Upsert (or delete, for a ``None`` value) several keys of one session."""

        if not updates:
            return
        now = iso_now()
        for key, value in updates.items():
            if value is None:
                await self.db.execute(
                    "DELETE FROM session_instruction_state WHERE session_id=? AND key=?",
                    (session_id, key),
                )
            else:
                await self.db.execute(
                    "INSERT INTO session_instruction_state(session_id, key, hash, updated_at)"
                    " VALUES(?, ?, ?, ?) ON CONFLICT(session_id, key) DO UPDATE SET"
                    " hash=excluded.hash, updated_at=excluded.updated_at",
                    (session_id, key, value, now),
                )

    async def put_instruction_blob(self, sha256: str, text: str) -> None:
        """Store the text behind a hash (content-addressed, idempotent)."""

        await self.db.execute(
            "INSERT OR IGNORE INTO instruction_blob(hash, text, created_at) VALUES(?, ?, ?)",
            (sha256, text, iso_now()),
        )

    async def get_instruction_blob(self, sha256: str) -> str | None:
        """The text stored for *sha256*, or ``None`` when the blob is gone."""

        cursor = await self.db.execute("SELECT text FROM instruction_blob WHERE hash=?", (sha256,))
        row = await cursor.fetchone()
        return None if row is None else str(row[0])

    # -- subagents (contract §33) -----------------------------------------
    async def descendant_ids(self, session_id: str) -> list[str]:
        """Every transitive child of `session_id`, parent-before-child order."""
        cursor = await self.db.execute(
            "WITH RECURSIVE tree(id, depth) AS ("
            " SELECT id, 0 FROM sessions WHERE parent_id=?"
            " UNION ALL"
            " SELECT s.id, tree.depth + 1 FROM sessions s JOIN tree ON s.parent_id=tree.id"
            ") SELECT id FROM tree ORDER BY depth, id",
            (session_id,),
        )
        return [str(row[0]) for row in await cursor.fetchall()]

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        return (await self.subagent_summaries([parent_id])).get(
            parent_id, {"total": 0, "running": 0, "descendants": 0, "children": []}
        )

    async def session_tokens(self, session_id: str) -> int:
        """Sum this session's persisted round usage (ADR-0014 §3).

        Mirrors the arithmetic of :meth:`subagent_summaries`: the
        ``usage_scope='turn'`` wrap-up row is skipped because its round rows are
        already counted, and a session imported from elsewhere reports its own
        ``metadata.tokens`` when present.
        """

        row = await self.get_session(session_id)
        if row is None:
            return 0
        meta = _loads(row.get("metadata"))
        if meta.get("tokens") is not None:
            return int(meta.get("tokens") or 0)
        cursor = await self.db.execute(
            "SELECT SUM(CASE WHEN json_valid(data) THEN"
            "   CASE WHEN COALESCE(json_extract(data,'$.usage_scope'),'') = 'turn'"
            "        THEN 0"
            "   ELSE"
            "     COALESCE(CAST(json_extract(data,'$.usage.input_tokens') AS INTEGER),0)"
            "   + COALESCE(CAST(json_extract(data,'$.usage.output_tokens') AS INTEGER),0)"
            "   END"
            " ELSE 0 END) AS tokens"
            " FROM messages WHERE session=?",
            (session_id,),
        )
        result = await cursor.fetchone()
        return int((result["tokens"] if result else 0) or 0)

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        """Aggregate subagent rows for many parents in a **fixed** number of queries.

        Three reads total regardless of parent count (never N+1):

        1. child session rows (status/label/timestamps),
        2. tool-part counts per child (`parts.type='tool'`),
        3. token totals per child (sum of persisted `data.usage`).

        Parents with no children are absent from the result; callers treat a
        missing key as `{total: 0, running: 0, children: []}`.
        """
        ids = [str(item) for item in parent_ids if item]
        if not ids:
            return {}
        marks = ",".join("?" for _ in ids)
        cursor = await self.db.execute(
            f"SELECT * FROM sessions WHERE parent_id IN ({marks}) ORDER BY created_at ASC, id ASC",
            ids,
        )
        children: dict[str, list[dict[str, Any]]] = {}
        for row in await cursor.fetchall():
            children.setdefault(str(row["parent_id"]), []).append(dict(row))
        child_ids = [str(row["id"]) for rows in children.values() for row in rows]
        tool_calls: dict[str, int] = {}
        tokens: dict[str, int] = {}
        costs: dict[str, float] = {}
        descendants: dict[str, int] = {}
        if child_ids:
            marks = ",".join("?" for _ in child_ids)
            cursor = await self.db.execute(
                f"SELECT session, COUNT(*) AS n FROM parts"
                f" WHERE type='tool' AND session IN ({marks}) GROUP BY session",
                child_ids,
            )
            tool_calls = {str(row["session"]): int(row["n"]) for row in await cursor.fetchall()}
            # Descendant counts per *root* (every level, direct children
            # included). One recursive CTE, no per-parent query.
            root_marks = ",".join("?" for _ in ids)
            cursor = await self.db.execute(
                "WITH RECURSIVE tree(root, id) AS ("
                f" SELECT parent_id, id FROM sessions WHERE parent_id IN ({root_marks})"
                " UNION ALL"
                " SELECT tree.root, s.id FROM sessions s JOIN tree ON s.parent_id = tree.id"
                ") SELECT root, COUNT(*) AS n FROM tree GROUP BY root",
                ids,
            )
            descendants = {str(row["root"]): int(row["n"]) for row in await cursor.fetchall()}
            # Imported sessions carry their source's token/cost split inside
            # `metadata`; fall back to persisted message usage for live ones.
            for row in (r for rows in children.values() for r in rows):
                meta = _loads(row.get("metadata"))
                if meta.get("tokens") is not None:
                    tokens[str(row["id"])] = int(meta.get("tokens") or 0)
                if meta.get("cost") is not None:
                    costs[str(row["id"])] = float(meta.get("cost") or 0)
            measured = [cid for cid in child_ids if cid not in tokens]
            if measured:
                marks_measured = ",".join("?" for _ in measured)
                # `usage_scope:'turn'` marks the row that *summarises* a whole turn
                # (the wrap-up message of a budget-stopped turn). Its round rows are
                # already in the table, so counting it too would double that turn.
                cursor = await self.db.execute(
                    f"SELECT session,"
                    f" SUM(CASE WHEN json_valid(data) THEN"
                    f"   CASE WHEN COALESCE(json_extract(data,'$.usage_scope'),'') = 'turn'"
                    f"        THEN 0"
                    f"   ELSE"
                    f"     COALESCE(CAST(json_extract(data,'$.usage.input_tokens') AS INTEGER),0)"
                    f"   + COALESCE(CAST(json_extract(data,'$.usage.output_tokens') AS INTEGER),0)"
                    f"   END"
                    f" ELSE 0 END) AS tokens"
                    f" FROM messages WHERE session IN ({marks_measured}) GROUP BY session",
                    measured,
                )
                for row in await cursor.fetchall():
                    tokens.setdefault(str(row["session"]), int(row["tokens"] or 0))
        return {
            parent_id: summarise_children(rows, tool_calls, tokens, descendants, costs)
            for parent_id, rows in children.items()
        }

    async def relink_import_sessions(
        self, source: str, rows: Sequence[dict[str, Any]]
    ) -> dict[str, int]:
        """Backfill `parent_id`/`kind`/`label` on already-imported rows.

        Two queries total regardless of row count (fetch existing, executemany
        the changed rows). ``--relink`` must never insert or re-read messages;
        comparing the stored values first makes a second run report
        ``unchanged`` instead of rewriting the same rows.
        """
        cursor = await self.db.execute(
            "SELECT id, source_id, parent_id, label, kind, metadata FROM sessions WHERE source=?",
            (source,),
        )
        existing = {str(row["source_id"]): dict(row) for row in await cursor.fetchall()}
        updates: list[tuple[Any, ...]] = []
        unchanged = 0
        matched = 0
        matched_roots = 0
        matched_subagents = 0
        for row in rows:
            current = existing.get(str(row["source_id"]))
            if current is None:
                continue
            matched += 1
            parent = row.get("parent_id") or None
            if parent:
                matched_subagents += 1
            else:
                matched_roots += 1
            kind = derive_kind(parent)
            label = session_label(parent, row.get("label"))
            metadata = (
                _metadata_text(row.get("metadata")) if "metadata" in row else current["metadata"]
            )
            if (
                current["parent_id"] == parent
                and current["label"] == label
                and current["kind"] == kind
                and current["metadata"] == metadata
            ):
                unchanged += 1
                continue
            updates.append((parent, kind, label, metadata, current["id"]))
        if updates:
            await self.db.executemany(
                "UPDATE sessions SET parent_id=?, kind=?, label=?, metadata=? WHERE id=?",
                updates,
            )
        return {
            "updated": len(updates),
            "unchanged": unchanged,
            "matched": matched,
            "matched_roots": matched_roots,
            "matched_subagents": matched_subagents,
        }

    # -- projects (v5) -----------------------------------------------------
    _PROJECT_COLUMNS = ("id", "path", "name", "git_common_dir", "remote", "created_at", "last_used")

    async def list_projects(self) -> list[dict[str, Any]]:
        """Every project row, most recently used first (the RootSet allow-list)."""
        cursor = await self.db.execute(
            "SELECT id, path, name, git_common_dir, remote, created_at, last_used"
            " FROM projects"
            " ORDER BY COALESCE(last_used, created_at) DESC, path ASC"
        )
        return [dict(row) for row in await cursor.fetchall()]

    async def upsert_project(self, row: dict[str, Any]) -> None:
        """Register a root idempotently: same ``path`` never forks a second row.

        A repeat registration only refreshes ``last_used`` (and any metadata the
        caller filled in); ``id``/``path``/``created_at`` stay put.

        `_write` for the same reason `insert_session` uses it: this row is
        upserted while serving `POST /api/sessions` and `PATCH /api/sessions
        /{id}` (T1104), so the request's budget decides how long it waits.
        """
        await self._write(
            "INSERT INTO projects(id, path, name, git_common_dir, remote, created_at, last_used)"
            " VALUES(?,?,?,?,?,?,?)"
            " ON CONFLICT(path) DO UPDATE SET"
            "  name=COALESCE(excluded.name, projects.name),"
            "  git_common_dir=COALESCE(excluded.git_common_dir, projects.git_common_dir),"
            "  remote=COALESCE(excluded.remote, projects.remote),"
            "  last_used=COALESCE(excluded.last_used, projects.last_used)",
            tuple(row.get(column) for column in self._PROJECT_COLUMNS),
            budget=current_write_budget(),
        )

    async def get_project(self, project_id: str) -> dict[str, Any] | None:
        """One project by id (``sha256(realpath)[:12]``), or ``None``."""
        cursor = await self.db.execute(
            "SELECT id, path, name, git_common_dir, remote, created_at, last_used"
            " FROM projects WHERE id=?",
            (project_id,),
        )
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def find_project(self, path: str) -> dict[str, Any] | None:
        """One project by its normalised root ``path`` (UNIQUE), or ``None``."""
        cursor = await self.db.execute(
            "SELECT id, path, name, git_common_dir, remote, created_at, last_used"
            " FROM projects WHERE path=?",
            (path,),
        )
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def count_root_sessions(self, project_ids: Sequence[str]) -> dict[str, int]:
        """``{project_id: root-session count}``; subagents are not counted.

        One aggregate query for the whole list — the projects endpoint must not
        run a COUNT per project (an N+1 on the sidebar's cold start).
        """
        ids = [str(item) for item in project_ids if item]
        if not ids:
            return {}
        placeholders = ",".join("?" * len(ids))
        # Only *core-owned* rows count: an imported mirror (`source` set, e.g. an
        # adopted opencode session) is not addressable from a project view (the
        # router hands a project read to the core profile only), so counting it
        # here would promise sessions the list then refuses to show.
        cursor = await self.db.execute(
            "SELECT project_id, COUNT(*) FROM sessions"
            f" WHERE parent_id IS NULL AND source IS NULL AND project_id IN ({placeholders})"
            " GROUP BY project_id",
            tuple(ids),
        )
        return {str(row[0]): int(row[1]) for row in await cursor.fetchall()}

    async def delete_project(self, path: str) -> bool:
        """Remove one root from the allow-list; ``False`` if it was not there.

        Idempotent by construction (``DELETE`` of a missing row is a no-op), and
        it never touches ``sessions.cwd``: the removal guard in the service is
        what decides whether that is acceptable.
        """
        cursor = await self.db.execute("DELETE FROM projects WHERE path=?", (path,))
        removed = cursor.rowcount > 0
        await cursor.close()
        return removed

    async def list_sessions_under(
        self, root: str, limit: int = 5
    ) -> tuple[list[dict[str, Any]], int]:
        """Sessions whose ``cwd`` is ``root`` or below it, plus the total count."""
        prefix = f"{root.rstrip('/')}/%"
        cursor = await self.db.execute(
            "SELECT COUNT(*) FROM sessions WHERE cwd=? OR cwd LIKE ?", (root, prefix)
        )
        row = await cursor.fetchone()
        await cursor.close()
        total = int(row[0]) if row else 0
        if total == 0 or limit <= 0:
            return [], total
        cursor = await self.db.execute(
            "SELECT id, title, cwd, updated_at FROM sessions"
            " WHERE cwd=? OR cwd LIKE ?"
            " ORDER BY updated_at DESC, id DESC LIMIT ?",
            (root, prefix, limit),
        )
        rows = [dict(item) for item in await cursor.fetchall()]
        await cursor.close()
        return rows, total

    # -- messages ----------------------------------------------------------
    async def insert_message(self, row: dict[str, Any]) -> None:
        await self._write(
            "INSERT INTO messages(id, session, role, content, data, created_at,"
            " client_request_id)"
            " VALUES(?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("session") or row.get("session_id"),
                row.get("role") or "assistant",
                row.get("content") or "",
                _dumps(row.get("data")),
                row["created_at"],
                row.get("client_request_id") or None,
            ),
            budget=current_write_budget(),
            session=row.get("session") or row.get("session_id"),
        )

    async def get_message(self, message_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM messages WHERE id=?", (message_id,))
        row = await cursor.fetchone()
        return self._message_row(row) if row else None

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM messages WHERE session=? ORDER BY rowid DESC LIMIT ?",
            (session_id, max(int(limit), 0)),
        )
        rows = [self._message_row(r) for r in await cursor.fetchall()]
        await cursor.close()
        rows.reverse()
        return rows

    async def count_messages(self, session_id: str) -> int:
        cursor = await self.db.execute(
            "SELECT COUNT(*) FROM messages WHERE session=?", (session_id,)
        )
        row = await cursor.fetchone()
        await cursor.close()
        return int(row[0]) if row else 0

    async def list_messages_slice(
        self, session_id: str, offset: int, limit: int
    ) -> list[dict[str, Any]]:
        """`limit` messages starting ``offset`` rows back from the newest.

        Oldest first, same order as :meth:`list_messages`. ``offset=0`` is the
        newest page, so a paged read (T1220) never materializes the rows it
        skips.
        """
        if limit <= 0:
            return []
        cursor = await self.db.execute(
            "SELECT * FROM messages WHERE session=? ORDER BY rowid DESC LIMIT ? OFFSET ?",
            (session_id, int(limit), max(int(offset), 0)),
        )
        rows = [self._message_row(r) for r in await cursor.fetchall()]
        await cursor.close()
        rows.reverse()
        return rows

    async def messages_window_page(
        self,
        session_id: str,
        *,
        window: int,
        limit: int,
        before: str | None = None,
    ) -> dict[str, Any]:
        """One page of the serving window from a single SQL statement (T1396).

        Counting, cursor resolution and page selection all run in the same
        statement, so an insert/delete that lands while a page is being read
        cannot leave the window width, the anchor offset and the returned rows
        describing different snapshots.

        ``before`` keeps the serving-window cursor contract: ``None``/``""``
        is the newest page, an all-digit token is a seq cursor, anything else
        is a message id. ``window`` is the newest-N serving window. Returns
        ``{rows, total, width, base, start, end}`` where ``rows`` is
        oldest-first, ``start``/``end`` are indices into that window and the
        seq scale is ``base + index + 1`` (see ``RuntimeBase.history_page``).
        """
        window = max(1, int(window))
        limit = max(0, int(limit))
        if before is None or before == "":
            kind = 0
            token_num = 0
            token_id = ""
        else:
            token = str(before).strip()
            if token.isdigit():
                kind = 1
                token_num = int(token)
                token_id = ""
            else:
                kind = 2
                token_num = 0
                token_id = token
        sql = """
        WITH stats(total) AS (
            SELECT COUNT(*) FROM messages WHERE session = :sid
        ),
        win AS (
            SELECT rowid AS _rid, * FROM messages
            WHERE session = :sid
            ORDER BY rowid DESC
            LIMIT :window
        ),
        numbered AS (
            SELECT win.*, ROW_NUMBER() OVER (ORDER BY win._rid DESC) AS _rn FROM win
        ),
        bounds AS (
            SELECT total, MIN(total, :window) AS width,
                   CASE WHEN total > :window THEN 1 ELSE 0 END AS base
            FROM stats
        ),
        cursor_bounds AS (
            SELECT total, width, base,
                   CASE :kind
                       WHEN 0 THEN width
                       WHEN 1 THEN MAX(0, MIN(:toknum - 1 - base, width))
                       ELSE COALESCE(
                           width - (SELECT _rn FROM numbered WHERE id = :tokid),
                           0)
                   END AS end
            FROM bounds
        ),
        page_bounds AS (
            SELECT total, width, base, end, MAX(0, end - :limit) AS start
            FROM cursor_bounds
        )
        SELECT page_bounds.total AS total, page_bounds.width AS width,
               page_bounds.base AS base, page_bounds.start AS start,
               page_bounds.end AS end, numbered.*
        FROM page_bounds
        LEFT JOIN numbered
          ON numbered._rn >= page_bounds.width - page_bounds.end + 1
         AND numbered._rn <= page_bounds.width - page_bounds.start
        ORDER BY numbered._rn DESC
        """
        cursor = await self.db.execute(
            sql,
            {
                "sid": session_id,
                "window": window,
                "limit": limit,
                "kind": kind,
                "toknum": token_num,
                "tokid": token_id,
            },
        )
        records = await cursor.fetchall()
        await cursor.close()
        meta: dict[str, int] | None = None
        rows: list[dict[str, Any]] = []
        for record in records:
            data = dict(record)
            if meta is None:
                meta = {
                    "total": int(data.get("total") or 0),
                    "width": int(data.get("width") or 0),
                    "base": int(data.get("base") or 0),
                    "start": int(data.get("start") or 0),
                    "end": int(data.get("end") or 0),
                }
            if data.get("id") is None:
                continue
            for key in ("total", "width", "base", "start", "end", "_rid", "_rn"):
                data.pop(key, None)
            rows.append(self._message_row(data))
        if meta is None:  # pragma: no cover - page_bounds always yields a row
            meta = {"total": 0, "width": 0, "base": 0, "start": 0, "end": 0}
        return {"rows": rows, **meta}

    async def message_newer_count(self, session_id: str, message_id: str) -> int | None:
        """Messages of ``session_id`` newer (higher rowid) than ``message_id``.

        ``None`` when the id is not a message of that session. Lets a message-id
        cursor become a window offset without reading the window (T1220).
        """
        cursor = await self.db.execute(
            "SELECT"
            " (SELECT COUNT(*) FROM messages WHERE session=? AND rowid > anchor.rowid)"
            " FROM messages AS anchor WHERE anchor.id=? AND anchor.session=?",
            (session_id, message_id, session_id),
        )
        row = await cursor.fetchone()
        await cursor.close()
        return int(row[0]) if row is not None else None

    async def list_all_messages(self, session_id: str) -> list[dict[str, Any]]:
        """Every message of one session, oldest first (no page limit).

        Contract §30 needs the *whole* history to know which uploads a deleted
        session referenced; :meth:`list_messages` is paged for the REST layer.
        """
        cursor = await self.db.execute(
            "SELECT * FROM messages WHERE session=? ORDER BY rowid", (session_id,)
        )
        return [self._message_row(r) for r in await cursor.fetchall()]

    async def referenced_uploads(self, needles: Iterable[str]) -> set[str]:
        """Subset of `needles` still present in any message/part payload (§30).

        ``instr`` is used instead of ``LIKE`` so no character of a sha256 or an
        upload id is a wildcard; a hit only *keeps* a file (a false positive
        leaks bytes, it never deletes something another row still uses).
        """
        found: set[str] = set()
        for needle in {value for value in needles if value}:
            for table in ("messages", "parts"):
                cursor = await self.db.execute(
                    f"SELECT 1 FROM {table} WHERE instr(data, ?) > 0 LIMIT 1", (needle,)
                )
                if await cursor.fetchone() is not None:
                    found.add(needle)
                    break
        return found

    async def reset_running_sessions(self) -> list[str]:
        """Boot reconciliation: a turn cannot outlive the process.

        A daemon stopped (or crashed) mid-turn leaves ``status='running'`` on the
        session row; every client then shows a spinner forever and the
        conversation looks stalled. Nothing is running after a restart, so the
        rows are reset here, once, before the first read.
        """
        cursor = await self.db.execute("SELECT id FROM sessions WHERE status='running'")
        ids = [str(row["id"]) for row in await cursor.fetchall()]
        if ids:
            await self.db.execute("UPDATE sessions SET status='idle' WHERE status='running'")
            await self.db.commit()
        return ids

    async def update_message(self, message_id: str, **fields: Any) -> None:
        updates = {k: v for k, v in fields.items() if k in _MESSAGE_FIELDS}
        if not updates:
            return
        if "data" in updates:
            updates["data"] = _dumps(updates["data"])
        assignments = ", ".join(f"{key}=?" for key in updates)
        await self._write(
            f"UPDATE messages SET {assignments} WHERE id=?",
            (*updates.values(), message_id),
            budget=current_write_budget(),
        )

    @staticmethod
    def _message_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["data"] = _loads(data.get("data"))
        return data

    # -- message authors (T816) -------------------------------------------
    async def set_message_author(
        self,
        message_id: str,
        session: str,
        *,
        kind: str,
        pairing_id: str | None = None,
        label: str | None = None,
        at: str | None = None,
    ) -> None:
        """Record the speaker of one message. **Write-once**: the snapshot wins.

        ``DO NOTHING`` on conflict is the point, not an optimisation: a retried
        prompt (same ``message_id`` via the prompt key) and a later rename must
        both leave the stored label alone, so the transcript keeps the name the
        visitor had when they sent *that* message.
        """
        await self._write(
            "INSERT INTO message_authors(message_id, session, actor_kind, pairing_id, label, at)"
            " VALUES(?,?,?,?,?,?) ON CONFLICT(message_id) DO NOTHING",
            (message_id, session, kind, pairing_id, label, at or iso_now()),
            budget=current_write_budget(),
            session=session,
        )

    async def message_authors(
        self, session_id: str, *, message_ids: Sequence[str] | None = None
    ) -> dict[str, dict[str, Any]]:
        """`{message_id: {"kind", "id"?, "label"?}}` for one session.

        A message with no row is simply absent here; the reader maps absence to
        ``{"kind": "unknown"}`` (`authors.author_view(None)`).

        ``message_ids`` bounds the read to one page. The REST/WS read path always
        has the page in hand, and a 10k-message session would otherwise read 10k
        author rows to decorate 50 bubbles. Chunked because a page can exceed
        SQLite's bound-parameter limit (`SNAPSHOT_LIMIT` is 1000).
        """
        if message_ids is not None:
            wanted = [str(item) for item in message_ids]
            views: dict[str, dict[str, Any]] = {}
            for start in range(0, len(wanted), 500):
                chunk = wanted[start : start + 500]
                placeholders = ",".join("?" for _ in chunk)
                cursor = await self.db.execute(
                    "SELECT message_id, actor_kind, pairing_id, label FROM message_authors"
                    f" WHERE session=? AND message_id IN ({placeholders})",
                    (session_id, *chunk),
                )
                for row in await cursor.fetchall():
                    views[str(row["message_id"])] = author_view(dict(row))
                await cursor.close()
            return views
        cursor = await self.db.execute(
            "SELECT message_id, actor_kind, pairing_id, label FROM message_authors WHERE session=?",
            (session_id,),
        )
        views = {str(row["message_id"]): author_view(dict(row)) for row in await cursor.fetchall()}
        await cursor.close()
        return views

    async def session_participants(self, session_id: str) -> list[dict[str, Any]]:
        """The guest roster of one session, deduped by `pairing_id`.

        Dedup rule (the one the card froze): **one entry per pairing id**, ordered
        by first appearance; ``at`` is that first appearance and ``label`` is the
        *most recent* snapshot for that pairing — the roster answers "who is here
        and what are they called now", while each message keeps its own frozen
        label. Rows without a `pairing_id` (host, and any legacy guest row) are
        not roster entries: the host is the owner, not a participant.
        """
        cursor = await self.db.execute(
            "SELECT pairing_id, label, at FROM message_authors"
            " WHERE session=? AND pairing_id IS NOT NULL"
            " ORDER BY at, rowid",
            (session_id,),
        )
        roster: dict[str, dict[str, Any]] = {}
        for row in await cursor.fetchall():
            pairing_id = str(row["pairing_id"])
            label = row["label"]
            entry = roster.get(pairing_id)
            if entry is None:
                roster[pairing_id] = {
                    "id": pairing_id,
                    "label": label or None,
                    "at": row["at"],
                }
            elif label:
                entry["label"] = label
        await cursor.close()
        return list(roster.values())

    # -- parts -------------------------------------------------------------
    async def upsert_part(self, row: dict[str, Any]) -> None:
        payload = _dumps({"tool": row.get("tool"), "state": row.get("state")})
        await self._write(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?,?,?,?,?,?,?,?)"
            " ON CONFLICT(id) DO UPDATE SET text=excluded.text, data=excluded.data,"
            " idx=excluded.idx, type=excluded.type",
            (
                row["id"],
                row["message_id"],
                row.get("session"),
                int(row.get("idx") or 0),
                row.get("type") or "text",
                row.get("text"),
                payload,
                row["created_at"],
            ),
            budget=current_write_budget(),
            session=row.get("session"),
        )

    @staticmethod
    def _part_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        blob = _loads(data.pop("data", None))
        data["tool"] = blob.get("tool")
        data["state"] = blob.get("state")
        return data

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM parts WHERE message_id=? ORDER BY idx, rowid", (message_id,)
        )
        return [self._part_row(r) for r in await cursor.fetchall()]

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM parts WHERE session=? ORDER BY message_id, idx, rowid", (session_id,)
        )
        return [self._part_row(r) for r in await cursor.fetchall()]

    async def list_pending_tool_parts(self) -> list[dict[str, Any]]:
        """T951: tool parts still ``pending`` across the whole database."""
        cursor = await self.db.execute(
            "SELECT * FROM parts WHERE type='tool' AND data LIKE '%\"pending\"%'"
        )
        rows = [self._part_row(r) for r in await cursor.fetchall()]
        return [
            part
            for part in rows
            if isinstance(part.get("state"), dict) and part["state"].get("status") == "pending"
        ]

    async def list_parts_for_messages(self, message_ids: Sequence[str]) -> list[dict[str, Any]]:
        """Parts of exactly the given messages, in the same total order as
        :meth:`list_parts_for_session` (``message_id, idx, rowid``).

        Ids are deduplicated first (callers may pass a page with repeats when
        paginating) and queried in chunks because a single ``IN (...)`` is
        bounded by SQLite's variable limit (999 by default). ``rowid`` is
        selected explicitly so the merged chunks can be re-sorted into the
        global order a one-shot query would have produced.
        """
        ids = list(dict.fromkeys(message_ids))
        if not ids:
            return []
        rows: list[tuple[Any, ...]] = []
        for start in range(0, len(ids), _PARTS_ID_CHUNK):
            chunk = ids[start : start + _PARTS_ID_CHUNK]
            placeholders = ",".join("?" * len(chunk))
            cursor = await self.db.execute(
                f"SELECT *, rowid AS _rowid FROM parts"
                f" WHERE message_id IN ({placeholders})"
                " ORDER BY message_id, idx, rowid",
                chunk,
            )
            rows.extend(await cursor.fetchall())
        rows.sort(key=lambda r: (r["message_id"], int(r["idx"] or 0), r["_rowid"]))
        parts = []
        for row in rows:
            data = dict(row)
            data.pop("_rowid", None)
            parts.append(self._part_row(data))
        return parts

    # -- events ------------------------------------------------------------
    async def append_event(
        self,
        *,
        seq: int,
        v: int,
        type: str,
        session: str | None,
        data: dict[str, Any],
        ts: str,
    ) -> None:
        """Persist one event; a repeated ``seq`` is refused, never overwritten."""
        try:
            # `_write`: `seq` is claimed in memory before the row lands, so a
            # lost append is a hole in the stream the client can never fill
            # (the same reason `part.delta` went missing on CI run
            # 49136061326). A busy file is retried, a duplicate is not.
            await self._write(
                "INSERT INTO events(seq, v, type, session, data, ts) VALUES(?,?,?,?,?,?)",
                (seq, v, type, session, _dumps(data), ts),
                budget=current_write_budget(),
                session=session,
            )
        except sqlite3.IntegrityError as exc:
            if "UNIQUE" not in str(exc).upper():
                raise
            raise DuplicateEvent(
                f"event seq {seq} already exists ({type}); refusing to overwrite"
            ) from None

    async def append_events(self, rows: Sequence[Mapping[str, Any]]) -> None:
        """Append several events in one statement (T1172).

        A steady stream of ``part.delta`` used to cost one autocommit + fsync per
        token. This multi-row ``INSERT`` is one SQLite statement, so it is still
        atomic and still goes through ``_write``'s busy retry budget, but pays a
        single commit for the whole batch. Duplicate ``seq`` is refused exactly
        like :meth:`append_event` (the statement rolls back as a unit).
        """
        items = list(rows)
        if not items:
            return
        values = ",".join("(?,?,?,?,?,?)" for _ in items)
        params: list[Any] = []
        for row in items:
            params.extend(
                (
                    int(row["seq"]),
                    int(row.get("v", 1)),
                    str(row["type"]),
                    row.get("session"),
                    _dumps(row.get("data") or {}),
                    row["ts"],
                )
            )
        first = items[0]
        try:
            await self._write(
                f"INSERT INTO events(seq, v, type, session, data, ts) VALUES {values}",
                params,
                budget=current_write_budget(),
                session=first.get("session"),
            )
        except sqlite3.IntegrityError as exc:
            if "UNIQUE" not in str(exc).upper():
                raise
            raise DuplicateEvent(
                f"event seq {int(first['seq'])}... already exists "
                f"({len(items)}-event batch); refusing to overwrite"
            ) from None

    async def max_seq(self) -> int:
        cursor = await self.db.execute("SELECT COALESCE(MAX(seq), 0) FROM events")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def has_seq(self, seq: int) -> bool:
        """Exact primary-key probe: is event *seq* present? (T1042)

        One b-tree lookup, not a range scan: the cancelled-write read-back uses
        this as its retry when ``count_since`` could not answer.
        """
        cursor = await self.db.execute("SELECT 1 FROM events WHERE seq=? LIMIT 1", (int(seq),))
        return await cursor.fetchone() is not None

    async def events_since(self, since: int, limit: int) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
            (max(int(since), 0), max(int(limit), 0)),
        )
        return [self._event_row(r) for r in await cursor.fetchall()]

    async def last_event(self, session_id: str, type: str) -> dict[str, Any] | None:
        """Newest event of ``type`` for one session (indexed, never a table scan)."""
        cursor = await self.db.execute(
            "SELECT * FROM events WHERE session=? AND type=? ORDER BY seq DESC LIMIT 1",
            (session_id, type),
        )
        row = await cursor.fetchone()
        return self._event_row(row) if row else None

    async def events_for_session(
        self, session_id: str, *, type: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        """Newest ``limit`` events of one session, oldest-first.

        The reverse of ``ORDER BY seq DESC`` is deliberate: an audit list reads
        top-down in the order the calls happened, while "the last N" is still
        answered by the index (``idx_events_session``) instead of a scan.
        """
        capped = max(int(limit), 0)
        if type is None:
            cursor = await self.db.execute(
                "SELECT * FROM events WHERE session=? ORDER BY seq DESC LIMIT ?",
                (session_id, capped),
            )
        else:
            cursor = await self.db.execute(
                "SELECT * FROM events WHERE session=? AND type=? ORDER BY seq DESC LIMIT ?",
                (session_id, type, capped),
            )
        rows = [self._event_row(r) for r in await cursor.fetchall()]
        rows.reverse()
        return rows

    async def count_since(self, since: int, until: int | None = None) -> int:
        """How many rows have ``since < seq`` (and ``seq <= until`` if given).

        The optional upper bound lets a reader act on a watermark it took
        earlier: `EventBus.open_stream()` counts only what it is about to
        replay, so events published while it reads are left for the tail.
        ``until=None`` keeps the original "count everything after `since`".
        """
        since = max(int(since), 0)
        if until is None:
            query, args = "SELECT COUNT(*) FROM events WHERE seq > ?", (since,)
        else:
            query = "SELECT COUNT(*) FROM events WHERE seq > ? AND seq <= ?"
            args = (since, max(int(until), 0))
        cursor = await self.db.execute(query, args)
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    @staticmethod
    def _event_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["data"] = _loads(data.get("data"))
        return data

    async def delete_events(
        self,
        seqs: Sequence[int],
        *,
        type: str | None = None,
        max_seq_guard: int | None = None,
        chunk: int = EVENT_DELETE_CHUNK,
    ) -> int:
        """Delete event rows by `seq`, in bounded single-statement chunks (T1392).

        Only `nini_core.event_retention` calls this, and only after those rows
        were archived and verified — the archive comes first, always. Each
        chunk is one autocommit `DELETE` through `_write` (so it inherits the
        store's busy retry and leaves `_tx_conn`'s serialised transactions
        alone), which keeps the write lock hold to a few milliseconds instead
        of one transaction over the whole batch.

        `type` and `max_seq_guard` are defence in depth: the DELETE itself
        refuses rows outside the caller's rule or below the watermark even if
        the seq list were wrong. Returns the number of rows actually deleted.
        """
        ordered = sorted({int(seq) for seq in seqs})
        if not ordered:
            return 0
        size = max(1, int(chunk))
        deleted = 0
        for start in range(0, len(ordered), size):
            part = ordered[start : start + size]
            placeholders = ",".join("?" for _ in part)
            sql = f"DELETE FROM events WHERE seq IN ({placeholders})"
            params: list[Any] = list(part)
            if type is not None:
                sql += " AND type = ?"
                params.append(type)
            if max_seq_guard is not None:
                sql += " AND seq <= ?"
                params.append(int(max_seq_guard))
            cursor = await self._write(
                sql,
                params,
                budget=current_write_budget(),
                session=None,
            )
            deleted += max(cursor.rowcount, 0)
        return deleted

    # -- multi-statement writers (T958) ------------------------------------
    #
    # `save_console_call` and `import_upsert` are the only writes that span
    # several statements between `BEGIN IMMEDIATE` and `COMMIT`. On the store's
    # shared connection that overlap is silent in two directions, both measured
    # (T958, 10/10 e2e runs):
    #
    # * a second `BEGIN IMMEDIATE` raises `cannot start a transaction within a
    #   transaction`; the losing writer is dropped, and its caller only logs it
    #   (`_persist_console_call`), which is why the e2e stayed 8/8 while a
    #   `/consolelog` row went missing;
    # * a plain `INSERT` from another coroutine (every `append_event`) joins the
    #   open transaction, so this writer's `ROLLBACK` deletes a row the bus
    #   already counted — an event lost with its `seq` still advanced.
    #
    # A cancelled writer is worse: `abort` cancels the turn inside
    # `_persist_console_call`'s `finally:`, the `BEGIN` has already run on the
    # aiosqlite thread, and the shared connection would stay inside a
    # transaction nothing ever commits — every later event on it becomes
    # invisible to a second connection (measured). These two writes therefore
    # get the `_bigram_connection` treatment: their own connection (one, reused,
    # so a cancelled writer cannot leak a thread) plus a lock, and the `BEGIN`
    # recovers a transaction that a cancelled run left open.

    async def _transaction_connection(self) -> aiosqlite.Connection:
        """The connection `save_console_call` / `import_upsert` write through.

        One dedicated connection for a file-backed database: its transactions
        are invisible to the shared connection, so nothing can join or nest
        them. `:memory:` has no second connection to give and reusing the
        store's one would reopen the T958 hole, so it fails fast (T1006).
        """
        if str(self.path) == ":memory:":
            raise RuntimeError(
                ":memory: does not support multi-statement write transactions "
                "(import_upsert / save_console_call): SQLite keeps an in-memory "
                "database per connection, so the batch would have to share the "
                "store's one connection and another coroutine could silently join "
                "or roll back its transaction (T1006). Use a file-backed "
                "SqliteStore."
            )
        if self._tx_conn is None:
            connection = await aiosqlite.connect(str(self.path), isolation_level=None)
            connection.row_factory = aiosqlite.Row
            await connection.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
            self._tx_conn = connection
        return self._tx_conn

    @contextlib.asynccontextmanager
    async def _write_transaction(self) -> AsyncIterator[aiosqlite.Connection]:
        """One `BEGIN IMMEDIATE … COMMIT` that no other coroutine can join."""
        connection = await self._transaction_connection()
        async with self._tx_lock:
            token = _in_write_transaction.set(True)
            try:
                await self._begin_transaction(connection)
                yield connection
                await connection.execute("COMMIT")
            except BaseException:
                await self._rollback(connection)
                raise
            finally:
                _in_write_transaction.reset(token)

    async def _begin_transaction(self, connection: aiosqlite.Connection) -> None:
        try:
            await connection.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as exc:
            if "within a transaction" not in str(exc):
                raise
            # A writer cancelled between its BEGIN and COMMIT left the
            # transaction open. Reclaim it here, where the lock is held: the
            # alternative is that every later write nests (or joins) a
            # transaction nobody will commit.
            await connection.execute("ROLLBACK")
            await connection.execute("BEGIN IMMEDIATE")

    async def _rollback(self, connection: aiosqlite.Connection) -> None:
        """Roll *connection* back even while the caller is being cancelled.

        The cancel that ends a turn (abort) is delivered at whatever await the
        transaction is inside — including the `BEGIN` itself, whose statement
        has already run on the aiosqlite thread. A one-shot `except … ROLLBACK`
        is not enough there: the re-delivered cancel kills the rollback too and
        the file's write lock stays held for the daemon's lifetime. Same rule
        as `EventBus.publish`: let the write finish, then re-raise.
        """
        task = asyncio.ensure_future(connection.execute("ROLLBACK"))
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
        with contextlib.suppress(sqlite3.OperationalError):
            # "cannot rollback - no transaction is active": already settled
            # (a COMMIT that landed before its await was cancelled).
            task.result()

    # -- `/consolelog` history (v9) ---------------------------------------
    async def save_console_call(self, row: dict[str, Any], *, retain: int = 500) -> None:
        """Upsert one finished call and prune this session to *retain* rows.

        One `BEGIN IMMEDIATE … COMMIT` per call: the rows and the prune must be
        atomic, otherwise a crash between them leaves a session above the cap
        until the next write (and a concurrent reader could see the overflow).
        `INSERT OR REPLACE` on `call_id` makes a repeated `console.call.finished`
        an update, not a second row. The transaction runs on the dedicated
        connection (`_write_transaction`), never on the shared one: two calls
        finish concurrently whenever two turns do.
        """
        async with self._write_transaction() as connection:
            await connection.execute(
                "INSERT OR REPLACE INTO console_calls(call_id, session, turn, model,"
                " started_at, finished_at, request_json, prefix_json, usage_json,"
                " response_json, error, first_token_ms, duration_ms, provider)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    row["id"],
                    row["session"],
                    row.get("turn"),
                    row.get("model"),
                    row["started_at"],
                    row.get("finished_at"),
                    _dumps(row.get("request")),
                    _dumps(row.get("prefix")),
                    _dumps(row.get("usage")),
                    _dumps(row.get("response")),
                    row.get("error"),
                    row.get("first_token_ms"),
                    row.get("duration_ms"),
                    row.get("provider"),
                ),
            )
            await connection.execute(
                "DELETE FROM console_calls WHERE session=? AND rowid NOT IN ("
                " SELECT rowid FROM console_calls WHERE session=?"
                " ORDER BY started_at DESC, rowid DESC LIMIT ?)",
                (row["session"], row["session"], max(int(retain), 1)),
            )

    async def list_console_calls(
        self, session_id: str, limit: int = 50, before: str | None = None
    ) -> tuple[list[dict[str, Any]], bool, str | None]:
        """One keyset page of finished calls, newest first.

        The cursor is compared on `(started_at, rowid)`, not `started_at` alone:
        two calls finishing in the same millisecond would otherwise be skipped
        (the exact bug `before=<timestamp>` has on the session list). `rowid`
        is the insertion order tiebreaker inside one timestamp.
        """
        size = max(1, min(int(limit), 200))
        args: list[Any] = [session_id]
        where = "session=?"
        if before:
            cursor = await self.db.execute(
                "SELECT started_at, rowid FROM console_calls WHERE session=? AND call_id=?",
                (session_id, before),
            )
            anchor = await cursor.fetchone()
            if anchor is not None:
                where += " AND (started_at < ? OR (started_at = ? AND rowid < ?))"
                args.extend([anchor["started_at"], anchor["started_at"], anchor["rowid"]])
        cursor = await self.db.execute(
            f"SELECT * FROM console_calls WHERE {where}"
            " ORDER BY started_at DESC, rowid DESC LIMIT ?",
            (*args, size + 1),
        )
        rows = [self._console_row(row) for row in await cursor.fetchall()]
        has_more = len(rows) > size
        page = rows[:size]
        next_before = page[-1]["id"] if has_more and page else None
        return page, has_more, next_before

    @staticmethod
    def _console_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        usage = _loads(data.get("usage_json")) or {}
        tokens_in = int(usage.get("input") or 0)
        cached = int(usage.get("cached") or 0)
        started, finished = data.get("started_at"), data.get("finished_at")
        # v10 stores the monotonic duration; a pre-v10 row has `NULL` and falls
        # back to the wall-clock ISO difference (the only number it ever had).
        stored_duration = data.get("duration_ms")
        duration_ms = (
            max(0, int(stored_duration))
            if stored_duration is not None
            else _console_duration_ms(started, finished)
        )
        record: dict[str, Any] = {
            "id": data["call_id"],
            "at": started,
            "started_at": started,
            "finished_at": finished,
            "turn": data.get("turn") or "",
            "model": data.get("model") or "",
            "status": "done",
            "request": _loads(data.get("request_json")) or {},
            "prefix": _loads(data.get("prefix_json")) or {},
            "usage": usage,
            "response": _loads(data.get("response_json")) or {},
            "cache_hit_rate": (cached / tokens_in) if tokens_in else None,
            "duration_ms": duration_ms,
            "source": "db",
        }
        if data.get("error"):
            record["error"] = data["error"]
        if data.get("first_token_ms") is not None:
            record["first_token_ms"] = max(0, int(data["first_token_ms"]))
        if data.get("provider"):
            record["provider"] = str(data["provider"])
        return record

    # -- permissions -------------------------------------------------------
    async def insert_permission(self, row: dict[str, Any]) -> None:
        await self.db.execute(
            "INSERT OR REPLACE INTO permissions(id, session, message_id, tool, title, payload,"
            " status, decision, by, created_at, expires_at, resolved_at, author,"
            " resolved_by_source) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("session"),
                row.get("message_id"),
                row.get("tool"),
                row.get("title") or "",
                _dumps(row.get("payload")),
                row.get("status") or "pending",
                row.get("decision"),
                row.get("by"),
                row["created_at"],
                row.get("expires_at"),
                row.get("resolved_at"),
                _author_text(row.get("author")),
                row.get("resolved_by_source"),
            ),
        )

    @staticmethod
    def _permission_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["payload"] = _loads(data.get("payload"))
        # T1028: the initiator travels with the row (never a second lookup), and
        # an old row (pre-v16) reads back as `{"kind": "unknown"}` — the honest
        # answer, which the gate treats exactly like the pre-T1028 behaviour.
        data["author"] = author_view(_loads_author(data.get("author")))
        return data

    async def get_permission(self, permission_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM permissions WHERE id=?", (permission_id,))
        row = await cursor.fetchone()
        return self._permission_row(row) if row else None

    async def resolve_permission(
        self,
        permission_id: str,
        decision: str,
        by: str,
        resolved_at: str,
        source: str | None = None,
    ) -> bool:
        cursor = await self.db.execute(
            "UPDATE permissions SET status='resolved', decision=?, by=?, resolved_at=?,"
            " resolved_by_source=? WHERE id=? AND status='pending'",
            (decision, by, resolved_at, source, permission_id),
        )
        return cursor.rowcount > 0

    async def list_permissions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        clauses, params = [], []
        if session is not None:
            clauses.append("session=?")
            params.append(session)
        if status is not None:
            clauses.append("status=?")
            params.append(status)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        cursor = await self.db.execute(
            f"SELECT * FROM permissions{where} ORDER BY created_at", tuple(params)
        )
        return [self._permission_row(r) for r in await cursor.fetchall()]

    # -- decision cards (contract §40) -------------------------------------
    async def insert_question(self, row: dict[str, Any]) -> None:
        await self.db.execute(
            "INSERT OR REPLACE INTO questions(id, session, message_id, tool_call_id,"
            " questions, answers, status, by, reason, created_at, expires_at, resolved_at,"
            " author)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("session"),
                row.get("message_id"),
                row.get("tool_call_id"),
                _dumps(row.get("questions") or []),
                _dumps(row["answers"]) if row.get("answers") is not None else None,
                row.get("status") or "pending",
                row.get("by"),
                row.get("reason"),
                row["created_at"],
                row.get("expires_at"),
                row.get("resolved_at"),
                # T1124: the initiator as JSON text — the very same encoding
                # `permissions.author` uses (`_author_text`), so one identity
                # shape covers both ledgers.
                _author_text(row.get("author")),
            ),
        )

    @staticmethod
    def _question_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["questions"] = _json_list(data.get("questions")) or []
        data["answers"] = _json_list(data.get("answers"))
        # T1124: like `_permission_row`, an old row (pre-v17) reads back as
        # `{"kind": "unknown"}` — the honest answer, which the answer gate treats
        # as "the host must answer this one".
        data["author"] = author_view(_loads_author(data.get("author")))
        return data

    async def get_question(self, question_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM questions WHERE id=?", (question_id,))
        row = await cursor.fetchone()
        return self._question_row(row) if row else None

    async def resolve_question(
        self,
        question_id: str,
        *,
        answers: Sequence[Sequence[str]],
        by: str,
        reason: str | None,
        status: str,
        resolved_at: str,
    ) -> bool:
        """First writer wins: only a still-``pending`` row is updated.

        The conditional ``WHERE status='pending'`` is the cross-path guarantee
        behind "idempotent, first answer wins": a second submission (or an abort
        racing a submission) changes nothing and simply reads back the stored row.
        """
        payload = _dumps([list(item) for item in answers])
        cursor = await self.db.execute(
            "UPDATE questions SET status=?, answers=?, by=?, reason=?, resolved_at=?"
            " WHERE id=? AND status='pending'",
            (status, payload, by, reason, resolved_at, question_id),
        )
        return cursor.rowcount > 0

    async def list_questions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        clauses, params = [], []
        if session is not None:
            clauses.append("session=?")
            params.append(session)
        if status is not None:
            clauses.append("status=?")
            params.append(status)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        cursor = await self.db.execute(
            f"SELECT * FROM questions{where} ORDER BY created_at, id", tuple(params)
        )
        return [self._question_row(r) for r in await cursor.fetchall()]

    # -- prompt idempotency ------------------------------------------------
    async def claim_prompt_key(
        self,
        *,
        session: str,
        key: str,
        message_id: str,
        body_hash: str,
        created_at: str,
        expires_at: str,
    ) -> tuple[str, bool]:
        """Atomically reserve ``(session, key)`` for ``message_id``.

        Returns ``(message_id, created)``. ``created`` is False when the key was
        already claimed and still valid, in which case the stored message id is
        returned and the caller must not create anything. An expired row is
        replaced in the same statement, so the 24 h window never needs a
        cleanup job to stay correct.

        The whole decision is one ``INSERT … ON CONFLICT``: SQLite holds the
        write lock for the statement, so two processes racing on the same
        database cannot both get ``created=True``.

        Timestamps come from ``_compat.iso_now`` (one fixed ISO-8601 UTC shape),
        which is why the expiry comparison can be done in SQL as text.

        `_write`, not `db.execute`: this is the first write of
        ``POST /api/sessions/{id}/prompt`` (T1104), so it runs under the
        caller's budget — one busy window for a request, twelve for the queue
        drain that reuses it inside a turn.
        """
        cursor = await self._write(
            "INSERT INTO prompt_keys(session, key, message_id, body_hash, created_at, expires_at)"
            " VALUES(?,?,?,?,?,?)"
            " ON CONFLICT(session, key) DO UPDATE SET"
            "   message_id=excluded.message_id,"
            "   body_hash=excluded.body_hash,"
            "   created_at=excluded.created_at,"
            "   expires_at=excluded.expires_at"
            " WHERE prompt_keys.expires_at <= excluded.created_at",
            (session, key, message_id, body_hash, created_at, expires_at),
            budget=current_write_budget(),
            session=session,
        )
        created = cursor.rowcount > 0
        if created:
            # Opportunistic hygiene: the ledger only has to answer for 24 h, so
            # drop expired rows while we are already writing. Never touches the
            # row we just claimed (its expiry is in the future).
            await self._write(
                "DELETE FROM prompt_keys WHERE expires_at <= ? AND NOT (session=? AND key=?)",
                (created_at, session, key),
                budget=current_write_budget(),
                session=session,
            )
        cursor = await self.db.execute(
            "SELECT message_id, body_hash FROM prompt_keys WHERE session=? AND key=?",
            (session, key),
        )
        row = await cursor.fetchone()
        if row is None:  # pragma: no cover - the insert above always leaves a row
            return message_id, created
        if not created and row["body_hash"] and body_hash and row["body_hash"] != body_hash:
            raise PromptKeyConflict(
                f"client_request_id {key!r} was already used for a different prompt"
            )
        return str(row["message_id"]), created

    async def release_prompt_key(self, session: str, key: str, message_id: str) -> None:
        """Give the key back when the original attempt failed before it landed."""
        await self.db.execute(
            "DELETE FROM prompt_keys WHERE session=? AND key=? AND message_id=?",
            (session, key, message_id),
        )

    async def get_prompt_key(self, session: str, key: str) -> dict[str, Any] | None:
        cursor = await self.db.execute(
            "SELECT * FROM prompt_keys WHERE session=? AND key=?", (session, key)
        )
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def prompt_keys_for_messages(
        self, session: str, message_ids: Sequence[str]
    ) -> dict[str, str]:
        """``message_id -> key`` for the read paths (T1229, T1233).

        T1233: the key lives on the message row (``messages.client_request_id``,
        schema v19), so it survives the ledger's 24 h expiry and a restart. The
        old reverse lookup from ``prompt_keys`` stays as a fallback for rows
        written by a pre-v19 store that skipped the migration backfill (or a
        store test that inserts only the ledger). Chunked like
        :meth:`message_authors` because a page can exceed SQLite's bound
        parameter limit. A message with no key anywhere (unkeyed prompt,
        assistant row) is simply absent from the answer.
        """
        wanted = [str(item) for item in message_ids]
        if not wanted:
            return {}
        keys: dict[str, str] = {}
        for start in range(0, len(wanted), 500):
            chunk = wanted[start : start + 500]
            placeholders = ",".join("?" for _ in chunk)
            cursor = await self.db.execute(
                "SELECT id, client_request_id FROM messages"
                f" WHERE session=? AND id IN ({placeholders})"
                " AND client_request_id IS NOT NULL AND client_request_id <> ''",
                (session, *chunk),
            )
            for row in await cursor.fetchall():
                keys[str(row["id"])] = str(row["client_request_id"])
            await cursor.close()
        missing = [item for item in wanted if item not in keys]
        for start in range(0, len(missing), 500):
            chunk = missing[start : start + 500]
            placeholders = ",".join("?" for _ in chunk)
            cursor = await self.db.execute(
                "SELECT message_id, key FROM prompt_keys"
                f" WHERE session=? AND message_id IN ({placeholders})"
                " ORDER BY created_at, key",
                (session, *chunk),
            )
            for row in await cursor.fetchall():
                keys.setdefault(str(row["message_id"]), str(row["key"]))
            await cursor.close()
        return keys

    # -- import provenance -------------------------------------------------
    async def _existing_import_ids(
        self,
        connection: aiosqlite.Connection,
        table: str,
        source: str,
        source_ids: Sequence[str],
    ) -> set[str]:
        """Source ids already present, queried in chunks small enough for sqlite.

        Reads on the writer's connection, inside its transaction: a second
        connection would not see this batch's own inserts.
        """
        found: set[str] = set()
        values = [value for value in source_ids if value]
        for start in range(0, len(values), 900):
            chunk = values[start : start + 900]
            marks = ",".join("?" for _ in chunk)
            cursor = await connection.execute(
                f"SELECT source_id FROM {table} WHERE source=? AND source_id IN ({marks})",
                (source, *chunk),
            )
            found.update(str(row[0]) for row in await cursor.fetchall())
        return found

    async def _import_apply_chunk(
        self,
        connection: aiosqlite.Connection,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]],
        messages: Sequence[dict[str, Any]],
        parts: Sequence[dict[str, Any]],
        states: Sequence[dict[str, Any]],
        counts: dict[str, int],
    ) -> None:
        """Apply one already-open import transaction's rows (see import_upsert)."""
        if sessions:
            existing = await self._existing_import_ids(
                connection, "sessions", source, [row["source_id"] for row in sessions]
            )
            await connection.executemany(
                _IMPORT_SESSION_SQL,
                [
                    (
                        row["id"],
                        row.get("title") or "New session",
                        row.get("cwd"),
                        row.get("model"),
                        row.get("status") or "idle",
                        row["created_at"],
                        row["updated_at"],
                        row.get("parent_id") or None,
                        derive_kind(row.get("parent_id")),
                        session_label(row.get("parent_id"), row.get("label")),
                        _metadata_text(row.get("metadata")),
                        source,
                        row["source_id"],
                    )
                    for row in sessions
                ],
            )
            counts["sessions_created"] += len(sessions) - len(existing)
            counts["sessions_updated"] += len(existing)
        if messages:
            existing = await self._existing_import_ids(
                connection, "messages", source, [row["source_id"] for row in messages]
            )
            await connection.executemany(
                _IMPORT_MESSAGE_SQL,
                [
                    (
                        row["id"],
                        row["session"],
                        row.get("role") or "assistant",
                        row.get("content") or "",
                        _dumps(row.get("data")),
                        row["created_at"],
                        source,
                        row["source_id"],
                    )
                    for row in messages
                ],
            )
            counts["messages_created"] += len(messages) - len(existing)
            counts["messages_updated"] += len(existing)
        if parts:
            existing = await self._existing_import_ids(
                connection, "parts", source, [row["source_id"] for row in parts]
            )
            await connection.executemany(
                _IMPORT_PART_SQL,
                [
                    (
                        row["id"],
                        row["message_id"],
                        row.get("session"),
                        int(row.get("idx") or 0),
                        row.get("type") or "text",
                        row.get("text"),
                        _dumps({"tool": row.get("tool"), "state": row.get("state")}),
                        row["created_at"],
                        source,
                        row["source_id"],
                    )
                    for row in parts
                ],
            )
            counts["parts_created"] += len(parts) - len(existing)
            counts["parts_updated"] += len(existing)
        if states:
            await connection.executemany(
                _IMPORT_STATE_SQL,
                [
                    (
                        source,
                        row["session_id"],
                        int(row.get("last_message_seq") or 0),
                        row["updated_at"],
                    )
                    for row in states
                ],
            )

    async def _yield_for_waiting_writers(self) -> None:
        """T1005: between import chunks, let a queued online writer take the lock.

        The import used to hold one ``BEGIN IMMEDIATE`` for the whole batch
        (500 messages x 6 parts, ~1.9 s on a loaded box), and a concurrent
        ``append_event`` waited in SQLite's busy handler: measured 7.7 s, past
        the 5 s busy window, so it needed a retry (and a request-scoped write
        would have answered ``503 store_busy``). Splitting the batch into chunks
        gives the lock back between chunks; this short pause (only when a
        shared-connection write is actually waiting, bounded by
        :data:`IMPORT_TX_YIELD_MAX_S`) gives SQLite's busy callback a window in
        which to acquire it, without slowing imports that no one is waiting on.
        """
        if self._waiting_writes <= 0:
            return
        deadline = time.monotonic() + IMPORT_TX_YIELD_MAX_S
        while self._waiting_writes > 0 and time.monotonic() < deadline:
            await asyncio.sleep(IMPORT_TX_YIELD_POLL_S)

    async def import_upsert(
        self,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]] = (),
        messages: Sequence[dict[str, Any]] = (),
        parts: Sequence[dict[str, Any]] = (),
        states: Sequence[dict[str, Any]] = (),
    ) -> dict[str, int]:
        """Upsert one import batch; return created/updated counters.

        Small batches (at most :data:`IMPORT_TX_MESSAGES` messages) still run
        as one ``BEGIN ... COMMIT``. Larger message batches are split into
        transactions of at most :data:`IMPORT_TX_MESSAGES` messages (plus
        their parts), with the state cursor written only by the *last* chunk
        (T1005): an interrupted import never advances the cursor past rows
        that were not written, and a re-run is idempotent. Between chunks the
        writer yields briefly to any queued online write (see
        :meth:`_yield_for_waiting_writers`), so a big import no longer starves
        ``append_event`` past its busy window — measured: 7.7 s publish wait
        before the split, at most one chunk's lock hold after. The transaction
        runs on the dedicated connection (`_write_transaction`), so a live
        turn's `console.call.finished` or `append_event` can neither nest in it
        nor be rolled back with it.
        """
        counts = {
            "sessions_created": 0,
            "sessions_updated": 0,
            "messages_created": 0,
            "messages_updated": 0,
            "parts_created": 0,
            "parts_updated": 0,
        }
        if len(messages) <= IMPORT_TX_MESSAGES:
            async with self._write_transaction() as connection:
                await self._import_apply_chunk(
                    connection,
                    source=source,
                    sessions=sessions,
                    messages=messages,
                    parts=parts,
                    states=states,
                    counts=counts,
                )
            return counts

        parts_by_message: dict[str, list[dict[str, Any]]] = {}
        for part in parts:
            parts_by_message.setdefault(str(part.get("message_id") or ""), []).append(part)
        seen_messages: set[str] = set()
        chunks: list[tuple[list[dict[str, Any]], list[dict[str, Any]]]] = []
        for start in range(0, len(messages), IMPORT_TX_MESSAGES):
            chunk = list(messages[start : start + IMPORT_TX_MESSAGES])
            chunk_parts: list[dict[str, Any]] = []
            for message in chunk:
                key = str(message.get("id") or "")
                seen_messages.add(key)
                chunk_parts.extend(parts_by_message.get(key, ()))
            chunks.append((chunk, chunk_parts))
        orphan_parts = [
            part for part in parts if str(part.get("message_id") or "") not in seen_messages
        ]
        if orphan_parts:
            chunks[0][1].extend(orphan_parts)
        for index, (chunk, chunk_parts) in enumerate(chunks):
            async with self._write_transaction() as connection:
                await self._import_apply_chunk(
                    connection,
                    source=source,
                    sessions=sessions if index == 0 else (),
                    messages=chunk,
                    parts=chunk_parts,
                    states=states if index == len(chunks) - 1 else (),
                    counts=counts,
                )
            if index < len(chunks) - 1:
                await self._yield_for_waiting_writers()
        return counts

    async def imported_session_ids(self, source: str) -> set[str]:
        cursor = await self.db.execute(
            "SELECT source_id FROM sessions WHERE source=? AND source_id IS NOT NULL", (source,)
        )
        return {str(row[0]) for row in await cursor.fetchall()}

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute(
            "SELECT * FROM import_state WHERE source=? AND session_id=?", (source, session_id)
        )
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def imported_counts(self, source: str) -> dict[str, int]:
        cursor = await self.db.execute(
            "SELECT (SELECT COUNT(*) FROM sessions WHERE source=?),"
            " (SELECT COUNT(*) FROM messages WHERE source=?)",
            (source, source),
        )
        row = await cursor.fetchone()
        return {"sessions": int(row[0]) if row else 0, "messages": int(row[1]) if row else 0}

    async def import_cursor(self, source: str) -> dict[str, Any] | None:
        cursor = await self.db.execute(
            "SELECT session_id, last_message_seq, updated_at FROM import_state"
            " WHERE source=? ORDER BY updated_at DESC LIMIT 1",
            (source,),
        )
        row = await cursor.fetchone()
        if row is None:
            return None
        return {
            "cursor": str(row[0]),
            "last_message_seq": int(row[1]),
            "last_run_at": str(row[2]),
        }


# ---------------------------------------------------------------------------
# in-memory implementation
# ---------------------------------------------------------------------------


class MemoryStore:
    """Volatile store with the same surface as :class:`SqliteStore`."""

    #: Nothing survives a restart (the `/consolelog` page says "memory").
    persistent = False

    #: `search_messages` reads the live dicts: there is no index to consult and
    #: no index to be degraded from (`SqliteStore` reports `fts5`/`like`).
    search_mode = "memory"

    def __init__(self, *, index_reasoning: bool | None = None) -> None:
        #: Same T672 switch as :class:`SqliteStore`, resolved the same way: the
        #: double has no index, but it must agree with the real store about what
        #: the corpus *is* or the two answer different questions.
        self.index_reasoning = (
            search_index_reasoning() if index_reasoning is None else bool(index_reasoning)
        )
        self.sessions: dict[str, dict[str, Any]] = {}
        self.messages: dict[str, dict[str, Any]] = {}
        self.parts: dict[str, dict[str, Any]] = {}
        self.events: list[dict[str, Any]] = []
        self.permissions: dict[str, dict[str, Any]] = {}
        # Decision cards (contract §40), same row shape as the sqlite table.
        self.questions: dict[str, dict[str, Any]] = {}
        # Message authors (T816), same row shape as `message_authors` in sqlite.
        # Insertion order is the write order, which is what `session_participants`
        # sorts by on the tie of equal timestamps.
        self.author_rows: dict[str, dict[str, Any]] = {}
        # (session, client_request_id) -> claim row; same contract as the sqlite
        # table, kept in dict form because a MemoryStore never outlives a process.
        self.prompt_keys: dict[tuple[str, str], dict[str, Any]] = {}
        # Import provenance indexes: (source, source_id) -> local row id.
        self._import_sessions: dict[tuple[str, str], str] = {}
        self._import_messages: dict[tuple[str, str], str] = {}
        self._import_parts: dict[tuple[str, str], str] = {}
        self.import_states: dict[tuple[str, str], dict[str, Any]] = {}
        self._message_order: list[str] = []
        self._part_order: list[str] = []
        # Projects (v5): path -> row, same shape as the sqlite table.
        self.projects: dict[str, dict[str, Any]] = {}
        # `/consolelog` history (v9): insertion order, per-session cap enforced
        # on write exactly like the sqlite prune.
        self.console_calls: dict[str, dict[str, Any]] = {}
        self._console_order: list[str] = []
        # Working-state ledger (T807), same row shape as `session_workstate`.
        self.workstates: dict[str, dict[str, Any]] = {}
        # Instruction state (P1): session -> {key: hash}, and hash -> text.
        self.instruction_states: dict[str, dict[str, str]] = {}
        self.instruction_blobs: dict[str, str] = {}
        self.opened = False

    async def open(self) -> None:
        self.opened = True

    async def close(self) -> None:
        self.opened = False

    # sessions
    async def insert_session(self, row: dict[str, Any]) -> None:
        stored = dict(row)
        stored.setdefault("pinned_at", None)
        # Parity with sqlite: the v8 column exists on every row, `NULL` for the
        # single-agent installs that never name one.
        stored.setdefault("agent", None)
        # Parity with sqlite v13 (T803): `NULL` = host-created.
        stored.setdefault("owner_code_id", None)
        parent_id = stored.get("parent_id") or None
        stored["parent_id"] = parent_id
        stored["kind"] = derive_kind(parent_id)
        stored["label"] = session_label(parent_id, stored.get("label"))
        self.sessions[row["id"]] = stored

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        row = self.sessions.get(session_id)
        return dict(row) if row else None

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        rows, _ = await self.list_sessions_page(limit)
        return rows

    async def list_sessions_page(
        self,
        limit: int = 50,
        before: SessionBefore | None = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
        project_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Same keyset contract as :meth:`SqliteStore.list_sessions_page`."""
        size = max(int(limit), 0)
        if size == 0:
            return [], False
        # Contract §32: lift only the top PINNED_LIMIT pinned rows out of the
        # page; pinned rows beyond that window stay in `items` like sqlite does.
        # With a project filter the window is the project's own, exactly like
        # the sqlite subselect.
        pinned_ids = {
            row["id"]
            for row in await self.list_pinned_sessions(PINNED_LIMIT, project_id=project_id)
        }
        rows = [
            row
            for row in self.sessions.values()
            if row["id"] not in pinned_ids
            and (
                project_id is None
                or (row.get("project_id") == project_id and not row.get("source"))
            )
            and (
                row.get("parent_id") == parent_id
                if parent_id is not None
                else (include_all or not row.get("parent_id"))
            )
        ]
        rows = sorted(
            rows,
            key=lambda r: (r.get("updated_at") or "", r["id"]),
            reverse=True,
        )
        if isinstance(before, datetime):
            # Legacy instant: parse the stored strings instead of comparing two
            # possible timestamp dialects textually.
            rows = [
                row
                for row in rows
                if (stamp := _as_utc(row.get("updated_at"))) is not None and stamp < before
            ]
        elif before is not None:
            rows = [row for row in rows if (row.get("updated_at") or "", row["id"]) < before]
        page = [dict(row) for row in rows[: size + 1]]
        return page[:size], len(page) > size

    async def list_pinned_sessions(
        self, limit: int = PINNED_LIMIT, *, project_id: str | None = None
    ) -> list[dict[str, Any]]:
        """Contract §32: pinned sessions, most recently pinned first."""
        size = max(int(limit), 0)
        if size == 0:
            return []
        rows = [
            row
            for row in self.sessions.values()
            if row.get("pinned_at")
            and (
                project_id is None
                or (row.get("project_id") == project_id and not row.get("source"))
            )
        ]
        rows.sort(
            key=lambda row: (
                row.get("pinned_at") or "",
                row.get("updated_at") or "",
                row["id"],
            ),
            reverse=True,
        )
        return [dict(row) for row in rows[:size]]

    async def set_session_pinned(self, session_id: str, pinned_at: str | None) -> bool:
        """Same atomic pin/unpin contract as :meth:`SqliteStore.set_session_pinned`."""
        row = self.sessions.get(session_id)
        if row is None:
            return False
        if pinned_at is None:
            if row.get("pinned_at") is None:
                return False
            row["pinned_at"] = None
            return True
        if row.get("pinned_at") is not None:
            return False
        row["pinned_at"] = pinned_at
        return True

    async def update_session(self, session_id: str, **fields: Any) -> bool:
        """Same return contract as :meth:`SqliteStore.update_session` (T933)."""
        row = self.sessions.get(session_id)
        if row is None:
            return False
        updates = {k: v for k, v in fields.items() if k in _SESSION_FIELDS}
        if not updates:
            return False
        if "parent_id" in updates:
            updates["parent_id"] = updates["parent_id"] or None
            updates["kind"] = derive_kind(updates["parent_id"])
        if "kind" in updates:
            parent = updates.get("parent_id")
            updates["kind"] = derive_kind(parent) if "parent_id" in updates else updates["kind"]
        content = {k: v for k, v in updates.items() if k != "updated_at"}
        if content:

            def same(key: str) -> bool:
                current = row.get(key)
                incoming = content[key]
                if key == "metadata":
                    return _metadata_text(current) == _metadata_text(incoming)
                return current == incoming

            if all(same(key) for key in content):
                return False
        row.update(updates)
        return True

    async def delete_session(self, session_id: str) -> None:
        """Cascade to every descendant, mirroring :class:`SqliteStore`."""
        for target in [*self.descendant_ids_sync(session_id), session_id]:
            self._delete_session_rows(target)

    # -- working-state ledger (T807) ---------------------------------------
    async def get_workstate(self, session_id: str) -> dict[str, Any] | None:
        state = self.workstates.get(session_id)
        return dict(state) if state is not None else None

    async def save_workstate(self, session_id: str, state: dict[str, Any]) -> None:
        self.workstates[session_id] = json.loads(json.dumps(state, ensure_ascii=False, default=str))

    # -- instruction state (P1) ---------------------------------------------
    async def get_instruction_state(self, session_id: str) -> dict[str, str]:
        return dict(self.instruction_states.get(session_id) or {})

    async def put_instruction_state(
        self, session_id: str, updates: Mapping[str, str | None]
    ) -> None:
        bucket = self.instruction_states.setdefault(session_id, {})
        for key, value in updates.items():
            if value is None:
                bucket.pop(key, None)
            else:
                bucket[key] = value

    async def put_instruction_blob(self, sha256: str, text: str) -> None:
        self.instruction_blobs.setdefault(sha256, text)

    async def get_instruction_blob(self, sha256: str) -> str | None:
        return self.instruction_blobs.get(sha256)

    def descendant_ids_sync(self, session_id: str) -> list[str]:
        found: list[str] = []
        frontier = [session_id]
        while frontier:
            parent = frontier.pop(0)
            children = sorted(
                row["id"] for row in self.sessions.values() if row.get("parent_id") == parent
            )
            for child in children:
                found.append(child)
                frontier.append(child)
        return found

    async def descendant_ids(self, session_id: str) -> list[str]:
        return self.descendant_ids_sync(session_id)

    def _delete_session_rows(self, session_id: str) -> None:
        imported = self.sessions.get(session_id) or {}
        self.sessions.pop(session_id, None)
        self.workstates.pop(session_id, None)
        self.instruction_states.pop(session_id, None)
        # T816: identity rows go with their session (same rule as sqlite).
        for mid in [
            mid for mid, row in self.author_rows.items() if row.get("session") == session_id
        ]:
            self.author_rows.pop(mid, None)
        for mid in [m["id"] for m in self.messages.values() if m.get("session") == session_id]:
            self.messages.pop(mid, None)
            self._message_order = [x for x in self._message_order if x != mid]
        for pid in [p["id"] for p in self.parts.values() if p.get("session") == session_id]:
            self.parts.pop(pid, None)
            self._part_order = [x for x in self._part_order if x != pid]
        for pid in [p["id"] for p in self.permissions.values() if p.get("session") == session_id]:
            self.permissions.pop(pid, None)
        for qid in [q["id"] for q in self.questions.values() if q.get("session") == session_id]:
            self.questions.pop(qid, None)
        for cid in [
            c for c in self._console_order if self.console_calls[c].get("session") == session_id
        ]:
            self.console_calls.pop(cid, None)
            self._console_order = [x for x in self._console_order if x != cid]
        # Contract §30: physical delete — no event or idempotency row survives.
        self.events = [event for event in self.events if event.get("session") != session_id]
        self.prompt_keys = {
            slot: value for slot, value in self.prompt_keys.items() if slot[0] != session_id
        }
        if imported.get("source") and imported.get("source_id"):
            slot = (str(imported["source"]), str(imported["source_id"]))
            self._import_sessions.pop(slot, None)
            self.import_states.pop(slot, None)
        self._import_sessions = {
            key: value for key, value in self._import_sessions.items() if value != session_id
        }
        self._import_messages = {
            key: value for key, value in self._import_messages.items() if value in self.messages
        }
        self._import_parts = {
            key: value for key, value in self._import_parts.items() if value in self.parts
        }
        self.import_states = {
            key: value
            for key, value in self.import_states.items()
            if value["session_id"] != session_id
        }

    # subagents (contract §33)
    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        return (await self.subagent_summaries([parent_id])).get(
            parent_id, {"total": 0, "running": 0, "descendants": 0, "children": []}
        )

    async def session_tokens(self, session_id: str) -> int:
        """Same arithmetic as sqlite, over the in-memory message dicts."""

        row = await self.get_session(session_id)
        if row is not None:
            meta = row.get("metadata")
            if isinstance(meta, dict) and meta.get("tokens") is not None:
                return int(meta.get("tokens") or 0)
        total = 0
        for message in self.messages.values():
            if str(message.get("session")) != str(session_id):
                continue
            data = message.get("data")
            usage = data.get("usage") if isinstance(data, dict) else None
            if not isinstance(usage, dict) or data.get("usage_scope") == "turn":
                continue
            total += int(usage.get("input_tokens") or 0) + int(usage.get("output_tokens") or 0)
        return total

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        """Same aggregate shape as sqlite, computed from the in-memory dicts."""
        ids = {str(item) for item in parent_ids if item}
        if not ids:
            return {}
        children: dict[str, list[dict[str, Any]]] = {}
        for row in self.sessions.values():
            parent = row.get("parent_id")
            if parent in ids:
                children.setdefault(str(parent), []).append(dict(row))
        tool_calls: dict[str, int] = {}
        for part in self.parts.values():
            if part.get("type") == "tool" and part.get("session"):
                key = str(part["session"])
                tool_calls[key] = tool_calls.get(key, 0) + 1
        tokens: dict[str, int] = {}
        costs: dict[str, float] = {}
        descendants: dict[str, int] = {}
        for parent_id in children:
            descendants[parent_id] = len(self.descendant_ids_sync(parent_id))
        for message in self.messages.values():
            session = message.get("session")
            if not session:
                continue
            data = message.get("data")
            usage = data.get("usage") if isinstance(data, dict) else None
            if not isinstance(usage, dict):
                continue
            # `usage_scope:'turn'` = the wrap-up row that summarises the whole turn;
            # its round rows are counted on their own (see the sqlite query).
            if data.get("usage_scope") == "turn":
                continue
            total = int(usage.get("input_tokens") or 0) + int(usage.get("output_tokens") or 0)
            if total:
                tokens[str(session)] = tokens.get(str(session), 0) + total
        for row in (r for rows in children.values() for r in rows):
            meta = row.get("metadata")
            if isinstance(meta, dict):
                if meta.get("tokens") is not None:
                    tokens[str(row["id"])] = int(meta.get("tokens") or 0)
                if meta.get("cost") is not None:
                    costs[str(row["id"])] = float(meta.get("cost") or 0)
        result: dict[str, dict[str, Any]] = {}
        for parent_id, rows in children.items():
            rows.sort(key=lambda row: (row.get("created_at") or "", row["id"]))
            result[parent_id] = summarise_children(rows, tool_calls, tokens, descendants, costs)
        return result

    async def relink_import_sessions(
        self, source: str, rows: Sequence[dict[str, Any]]
    ) -> dict[str, int]:
        updated = unchanged = matched = 0
        matched_roots = matched_subagents = 0
        for row in rows:
            local_id = self._import_sessions.get((source, str(row["source_id"])))
            if local_id is None:
                continue
            existing = self.sessions.get(local_id)
            if existing is None:
                continue
            matched += 1
            parent = row.get("parent_id") or None
            if parent:
                matched_subagents += 1
            else:
                matched_roots += 1
            kind = derive_kind(parent)
            label = session_label(parent, row.get("label"))
            metadata = row.get("metadata") if "metadata" in row else existing.get("metadata")
            if (
                existing.get("parent_id") == parent
                and existing.get("label") == label
                and existing.get("kind") == kind
                and existing.get("metadata") == metadata
            ):
                unchanged += 1
                continue
            existing.update(
                {"parent_id": parent, "kind": kind, "label": label, "metadata": metadata}
            )
            updated += 1
        return {
            "updated": updated,
            "unchanged": unchanged,
            "matched": matched,
            "matched_roots": matched_roots,
            "matched_subagents": matched_subagents,
        }

    # projects (v5) — dict-backed twin of the sqlite table
    async def list_projects(self) -> list[dict[str, Any]]:
        rows = [dict(row) for row in self.projects.values()]
        rows.sort(
            key=lambda row: (
                str(row.get("last_used") or row.get("created_at") or ""),
                row.get("path") or "",
            ),
            reverse=True,
        )
        return rows

    async def upsert_project(self, row: dict[str, Any]) -> None:
        current = self.projects.get(str(row.get("path")))
        if current is None:
            self.projects[str(row.get("path"))] = dict(row)
            return
        for key in ("name", "git_common_dir", "remote", "last_used"):
            value = row.get(key)
            if value is not None:
                current[key] = value

    async def delete_project(self, path: str) -> bool:
        return self.projects.pop(str(path), None) is not None

    async def get_project(self, project_id: str) -> dict[str, Any] | None:
        for row in self.projects.values():
            if str(row.get("id")) == project_id:
                return dict(row)
        return None

    async def find_project(self, path: str) -> dict[str, Any] | None:
        row = self.projects.get(str(path))
        return dict(row) if row else None

    async def count_root_sessions(self, project_ids: Sequence[str]) -> dict[str, int]:
        wanted = {str(item) for item in project_ids if item}
        counts: dict[str, int] = {}
        for row in self.sessions.values():
            if row.get("parent_id") or row.get("source"):
                continue
            pid = str(row.get("project_id") or "")
            if pid in wanted:
                counts[pid] = counts.get(pid, 0) + 1
        return counts

    async def list_sessions_under(
        self, root: str, limit: int = 5
    ) -> tuple[list[dict[str, Any]], int]:
        prefix = f"{root.rstrip('/')}/"
        found = [
            row
            for row in self.sessions.values()
            if isinstance(row.get("cwd"), str)
            and (row["cwd"] == root or row["cwd"].startswith(prefix))
        ]
        found.sort(key=lambda row: (str(row.get("updated_at") or ""), row["id"]), reverse=True)
        trimmed = [
            {
                "id": row["id"],
                "title": row.get("title"),
                "cwd": row.get("cwd"),
                "updated_at": row.get("updated_at"),
            }
            for row in found[: max(0, limit)]
        ]
        return trimmed, len(found)

    # messages
    async def insert_message(self, row: dict[str, Any]) -> None:
        self.messages[row["id"]] = dict(row)
        self._message_order.append(row["id"])

    async def get_message(self, message_id: str) -> dict[str, Any] | None:
        row = self.messages.get(message_id)
        return dict(row) if row else None

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]:
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        ids = ids[-max(int(limit), 0) :] if limit else []
        return [dict(self.messages[mid]) for mid in ids]

    async def count_messages(self, session_id: str) -> int:
        return sum(
            1 for mid in self._message_order if self.messages[mid].get("session") == session_id
        )

    async def list_messages_slice(
        self, session_id: str, offset: int, limit: int
    ) -> list[dict[str, Any]]:
        if limit <= 0:
            return []
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        end = len(ids) - max(int(offset), 0)
        if end <= 0:
            return []
        start = max(0, end - int(limit))
        return [dict(self.messages[mid]) for mid in ids[start:end]]

    async def messages_window_page(
        self,
        session_id: str,
        *,
        window: int,
        limit: int,
        before: str | None = None,
    ) -> dict[str, Any]:
        """In-memory twin of :meth:`SqliteStore.messages_window_page` (T1396).

        No await between reading the id list and slicing it, so the page is
        taken from one snapshot just like the single-statement SQL answer.
        """
        window = max(1, int(window))
        limit = max(0, int(limit))
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        total = len(ids)
        width = min(total, window)
        base = 1 if total > window else 0
        window_ids = ids[-width:] if width else []
        if before is None or before == "":
            end = width
        else:
            token = str(before).strip()
            if token.isdigit():
                end = max(0, min(int(token) - 1 - base, width))
            else:
                try:
                    end = window_ids.index(token)
                except ValueError:
                    end = 0
        start = max(0, end - limit)
        rows = [dict(self.messages[mid]) for mid in window_ids[start:end]]
        return {
            "rows": rows,
            "total": total,
            "width": width,
            "base": base,
            "start": start,
            "end": end,
        }

    async def message_newer_count(self, session_id: str, message_id: str) -> int | None:
        row = self.messages.get(message_id)
        if row is None or row.get("session") != session_id:
            return None
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        try:
            index = ids.index(message_id)
        except ValueError:
            return None
        return len(ids) - 1 - index

    async def list_all_messages(self, session_id: str) -> list[dict[str, Any]]:
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        return [dict(self.messages[mid]) for mid in ids]

    async def referenced_uploads(self, needles: Iterable[str]) -> set[str]:
        blobs = [
            json.dumps(row, ensure_ascii=False, default=str)
            for row in (*self.messages.values(), *self.parts.values())
        ]
        found: set[str] = set()
        for needle in {value for value in needles if value}:
            if any(needle in blob for blob in blobs):
                found.add(needle)
        return found

    async def update_message(self, message_id: str, **fields: Any) -> None:
        row = self.messages.get(message_id)
        if row is None:
            return
        row.update({k: v for k, v in fields.items() if k in _MESSAGE_FIELDS})

    # -- message authors (T816) -------------------------------------------
    async def set_message_author(
        self,
        message_id: str,
        session: str,
        *,
        kind: str,
        pairing_id: str | None = None,
        label: str | None = None,
        at: str | None = None,
    ) -> None:
        """Same contract as :meth:`SqliteStore.set_message_author` (write-once)."""
        if message_id in self.author_rows:
            return
        self.author_rows[message_id] = {
            "message_id": message_id,
            "session": session,
            "actor_kind": kind,
            "pairing_id": pairing_id,
            "label": label,
            "at": at or iso_now(),
        }

    async def message_authors(
        self, session_id: str, *, message_ids: Sequence[str] | None = None
    ) -> dict[str, dict[str, Any]]:
        wanted = None if message_ids is None else {str(item) for item in message_ids}
        return {
            message_id: author_view(row)
            for message_id, row in self.author_rows.items()
            if row.get("session") == session_id and (wanted is None or message_id in wanted)
        }

    async def session_participants(self, session_id: str) -> list[dict[str, Any]]:
        rows = [
            row
            for row in self.author_rows.values()
            if row.get("session") == session_id and row.get("pairing_id")
        ]
        rows.sort(key=lambda row: str(row.get("at") or ""))
        roster: dict[str, dict[str, Any]] = {}
        for row in rows:
            pairing_id = str(row["pairing_id"])
            entry = roster.get(pairing_id)
            if entry is None:
                roster[pairing_id] = {
                    "id": pairing_id,
                    "label": row.get("label") or None,
                    "at": row.get("at"),
                }
            elif row.get("label"):
                entry["label"] = row["label"]
        return list(roster.values())

    async def search_messages(
        self,
        query: str,
        limit: int = 20,
        *,
        cursor: SearchCursor | None = None,
    ) -> dict[str, Any]:
        """Exact substring search over the in-memory parts (no index, no floor).

        The double keeps the same answer shape and the same paging semantics as
        :class:`SqliteStore`; both are complete for the rows this process holds,
        so `degraded` stays False. Python's `casefold()` is used so the CJK and
        Latin answers agree with the sqlite implementation.

        Keyset anchor: the walk is newest-first over `_part_order`, so a part's
        position in that list stands in for `parts.rowid` (`rowid = index + 1`)
        and the cursor resumes strictly after it. `epoch` is the part count:
        appending a part changes it, so a cursor from before the write is
        reported as `index_changed` instead of being resumed over a corpus whose
        ordering it no longer describes.
        """
        needle = str(query or "").strip()
        capped = max(1, min(int(limit or SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX))
        empty = {
            "items": [],
            "has_more": False,
            "degraded": False,
            "degraded_reason": None,
            "restarted": False,
            "restart_reason": None,
            "cursor": None,
        }
        if not needle:
            return empty
        mode = self.search_mode
        # The flavor is part of the epoch for the same reason the sqlite store
        # carries it (T672): flipping the switch changes the corpus without
        # moving any part, so an old cursor must not be resumed over it.
        flavor = SEARCH_FLAVOR_REASONING if self.index_reasoning else SEARCH_FLAVOR_TEXT
        epoch = f"{flavor}:0:{len(self._part_order)}"
        accepted = ("text", "reasoning") if self.index_reasoning else ("text",)
        restarted = False
        restart_reason = None
        after_rowid: int | None = None
        if cursor is not None:
            parsed = _parse_search_cursor(cursor)
            if parsed is None:
                restarted, restart_reason = True, SEARCH_RESTART_UNREADABLE
            elif parsed["query"] != needle:
                restarted, restart_reason = True, SEARCH_RESTART_QUERY_CHANGED
            elif parsed["mode"] != mode or parsed["epoch"] != epoch:
                restarted, restart_reason = True, SEARCH_RESTART_INDEX_CHANGED
            else:
                after_rowid = parsed["rowid"]

        folded = needle.casefold()
        rows: list[dict[str, Any]] = []
        representatives: list[dict[str, Any]] = []
        seen: set[str] = set()
        # Newest first: `_part_order` is insertion order, so walk it backwards.
        for position, part_id in enumerate(reversed(self._part_order), start=1):
            rowid = len(self._part_order) - position + 1
            part = self.parts[part_id]
            if part.get("type") not in accepted:
                continue
            text = part.get("text")
            if not isinstance(text, str) or not text:
                continue
            if folded not in text.casefold():
                continue
            message_id = part.get("message_id")
            if message_id in seen:
                # One row per message, like the SQL's ROW_NUMBER(): the newest
                # matching part wins. This pass covers the **whole** match set,
                # not just the page: picking per page would let a message whose
                # older part sorts after the page break appear a second time.
                continue
            seen.add(message_id)
            representatives.append(
                {
                    "session": part.get("session"),
                    "message_id": message_id,
                    "body": text,
                    "rank": 0.0,
                    "rowid": rowid,
                }
            )
        rows = [row for row in representatives if after_rowid is None or row["rowid"] < after_rowid]
        items, has_more, last_key = _page_search_rows(rows[: capped + 1], capped)
        next_cursor: SearchCursor | None = None
        if has_more and last_key is not None:
            next_cursor = {
                "query": needle,
                "mode": mode,
                "epoch": epoch,
                "rank": last_key["rank"],
                "rowid": last_key["rowid"],
            }
        return {
            "items": items,
            "has_more": has_more,
            "degraded": False,
            "degraded_reason": None,
            "restarted": restarted,
            "restart_reason": restart_reason,
            "cursor": next_cursor,
        }

    async def search_session_messages(
        self, session_id: str, query: str, limit: int = 20
    ) -> list[dict[str, Any]]:
        """In-memory twin of :meth:`SqliteStore.search_session_messages` (T807)."""
        needle = str(query or "").strip()
        if not needle or not session_id:
            return []
        capped = max(1, min(int(limit or SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX))
        accepted = ("text", "reasoning") if self.index_reasoning else ("text",)
        folded = needle.casefold()
        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        for part_id in reversed(self._part_order):
            part = self.parts[part_id]
            if part.get("session") != session_id or part.get("type") not in accepted:
                continue
            text = part.get("text")
            if not isinstance(text, str) or folded not in text.casefold():
                continue
            message_id = str(part.get("message_id") or "")
            if not message_id or message_id in seen:
                continue
            seen.add(message_id)
            message = self.messages.get(message_id) or {}
            items.append(
                {
                    "message_id": message_id,
                    "at": message.get("created_at") or part.get("created_at"),
                    "role": message.get("role") or "",
                    "snippet": _snippet_around(text, needle),
                }
            )
            if len(items) >= capped:
                break
        return items

    async def search_recent(
        self,
        query: str,
        limit: int = SEARCH_LIMIT_DEFAULT,
        *,
        before_t: str | None = None,
        before_message_id: str | None = None,
    ) -> dict[str, Any]:
        """Newest-first page over the in-memory dicts (T673 twin).

        Same keyset, same ordering and same answer shape as
        :meth:`SqliteStore.search_recent`, so a test double and a real daemon
        page identically: `(messages.created_at DESC, messages.id ASC)`, one row
        per message (lowest part `idx`), `unavailable` never happens here (this
        store always has `parts`), and `degraded` stays False — there is no
        index to be degraded from, so every page is complete.
        """
        needle = str(query or "").strip()
        capped = max(1, min(int(limit or SEARCH_LIMIT_DEFAULT), SEARCH_LIMIT_MAX))
        flavor = SEARCH_FLAVOR_REASONING if self.index_reasoning else SEARCH_FLAVOR_TEXT
        page: dict[str, Any] = {
            "items": [],
            "has_more": False,
            "degraded": False,
            "degraded_reason": None,
            "partial": False,
            "partial_reason": None,
            "next": None,
            "epoch": f"{flavor}:0:{len(self._part_order)}",
            "built_upto": 0,
        }
        if not needle:
            return page
        accepted = ("text", "reasoning") if self.index_reasoning else ("text",)
        folded = needle.casefold()
        representatives: dict[str, dict[str, Any]] = {}
        for part_id in self._part_order:
            part = self.parts[part_id]
            if part.get("type") not in accepted:
                continue
            text = part.get("text")
            if not isinstance(text, str) or not text or folded not in text.casefold():
                continue
            message_id = part.get("message_id")
            if not message_id:
                continue
            idx = int(part.get("idx") or 0)
            current = representatives.get(str(message_id))
            if current is None or idx < current["idx"]:
                # Representative = the message's lowest-`idx` matching part, the
                # same choice the SQL's `ROW_NUMBER()` makes.
                representatives[str(message_id)] = {
                    "idx": idx,
                    "session": part.get("session"),
                    "body": text,
                    "message_id": str(message_id),
                }
        rows: list[dict[str, Any]] = []
        for message_id, hit in representatives.items():
            message = self.messages.get(message_id) or {}
            rows.append(
                {
                    "message_id": message_id,
                    "session": hit["session"] or message.get("session"),
                    "created_at": str(message.get("created_at") or ""),
                    "body": hit["body"],
                    "rank": 0.0,
                }
            )
        # `(created_at DESC, message_id ASC)`: two stable passes, because a
        # single `reverse=True` sort would also reverse the id tiebreak.
        rows.sort(key=lambda row: row["message_id"])
        rows.sort(key=lambda row: row["created_at"], reverse=True)
        rows = [
            row
            for row in rows
            if _after_recent_anchor(
                row["created_at"], row["message_id"], before_t or None, before_message_id or None
            )
        ]
        items, has_more, last_key = _page_recent_rows(rows[: capped + 1], capped)
        next_key: dict[str, str] | None = None
        if has_more and last_key is not None:
            next_key = {"t": last_key["t"], "messageId": last_key["message_id"]}
        return {**page, "items": items, "has_more": has_more, "next": next_key}

    # parts
    async def upsert_part(self, row: dict[str, Any]) -> None:
        if row["id"] not in self.parts:
            self._part_order.append(row["id"])
        self.parts[row["id"]] = dict(row)

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]:
        rows = [
            dict(self.parts[pid])
            for pid in self._part_order
            if self.parts[pid].get("message_id") == message_id
        ]
        return sorted(rows, key=lambda r: (int(r.get("idx") or 0),))

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]:
        return [
            dict(self.parts[pid])
            for pid in self._part_order
            if self.parts[pid].get("session") == session_id
        ]

    async def list_pending_tool_parts(self) -> list[dict[str, Any]]:
        rows = [dict(self.parts[pid]) for pid in self._part_order]
        return [
            row
            for row in rows
            if row.get("type") == "tool"
            and isinstance(row.get("state"), dict)
            and row["state"].get("status") == "pending"
        ]

    async def list_parts_for_messages(self, message_ids: Sequence[str]) -> list[dict[str, Any]]:
        wanted = set(message_ids)
        rows = [
            (pos, dict(self.parts[pid]))
            for pos, pid in enumerate(self._part_order)
            if self.parts[pid].get("message_id") in wanted
        ]
        rows.sort(key=lambda item: (item[1]["message_id"], int(item[1].get("idx") or 0), item[0]))
        return [row for _, row in rows]

    # events
    async def append_event(
        self,
        *,
        seq: int,
        v: int,
        type: str,
        session: str | None,
        data: dict[str, Any],
        ts: str,
    ) -> None:
        if any(event["seq"] == seq for event in self.events):
            raise DuplicateEvent(f"event seq {seq} already exists ({type}); refusing to overwrite")
        self.events.append(
            {"seq": seq, "v": v, "type": type, "session": session, "data": data, "ts": ts}
        )

    async def append_events(self, rows: Sequence[Mapping[str, Any]]) -> None:
        items = list(rows)
        existing = {event["seq"] for event in self.events}
        batch: set[int] = set()
        for row in items:
            seq = int(row["seq"])
            if seq in existing or seq in batch:
                raise DuplicateEvent(
                    f"event seq {seq} already exists ({row.get('type')}); refusing to overwrite"
                )
            batch.add(seq)
        for row in items:
            self.events.append(
                {
                    "seq": int(row["seq"]),
                    "v": int(row.get("v", 1)),
                    "type": str(row["type"]),
                    "session": row.get("session"),
                    "data": row.get("data") or {},
                    "ts": row["ts"],
                }
            )

    async def max_seq(self) -> int:
        return self.events[-1]["seq"] if self.events else 0

    async def has_seq(self, seq: int) -> bool:
        return any(event["seq"] == seq for event in self.events)

    async def events_since(self, since: int, limit: int) -> list[dict[str, Any]]:
        rows = [e for e in self.events if e["seq"] > int(since)]
        return [dict(e) for e in rows[: max(int(limit), 0)]]

    async def last_event(self, session_id: str, type: str) -> dict[str, Any] | None:
        for event in reversed(self.events):
            if event.get("session") == session_id and event.get("type") == type:
                return dict(event)
        return None

    async def events_for_session(
        self, session_id: str, *, type: str | None = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        rows = [
            dict(event)
            for event in self.events
            if event.get("session") == session_id and (type is None or event.get("type") == type)
        ]
        capped = max(int(limit), 0)
        return rows[-capped:] if capped else []

    async def count_since(self, since: int, until: int | None = None) -> int:
        since = int(since)
        if until is None:
            return sum(1 for e in self.events if e["seq"] > since)
        cap = int(until)
        return sum(1 for e in self.events if since < e["seq"] <= cap)

    # `/consolelog` history (v9)
    async def save_console_call(self, row: dict[str, Any], *, retain: int = 500) -> None:
        stored = dict(row)
        stored["finished_at"] = stored.get("finished_at")
        call_id = str(stored["id"])
        self.console_calls[call_id] = stored
        if call_id in self._console_order:
            self._console_order.remove(call_id)
        self._console_order.append(call_id)
        mine = [
            cid
            for cid in self._console_order
            if self.console_calls[cid].get("session") == stored["session"]
        ]
        overflow = len(mine) - max(int(retain), 1)
        for cid in mine[: max(overflow, 0)]:
            self.console_calls.pop(cid, None)
            self._console_order.remove(cid)

    async def list_console_calls(
        self, session_id: str, limit: int = 50, before: str | None = None
    ) -> tuple[list[dict[str, Any]], bool, str | None]:
        size = max(1, min(int(limit), 200))
        mine = [
            self.console_calls[cid]
            for cid in self._console_order
            if self.console_calls[cid].get("session") == session_id
        ]
        mine.sort(key=lambda row: (str(row.get("started_at") or ""), row["id"]), reverse=True)
        if before:
            anchor = self.console_calls.get(before)
            if anchor is not None:
                mine = [
                    row
                    for row in mine
                    if (str(row.get("started_at") or ""), row["id"])
                    < (str(anchor.get("started_at") or ""), before)
                ]
        rows = [_memory_console_row(row) for row in mine]
        has_more = len(rows) > size
        page = rows[:size]
        return page, has_more, (page[-1]["id"] if has_more and page else None)

    # permissions
    async def insert_permission(self, row: dict[str, Any]) -> None:
        # T1028: same read-back shape as `SqliteStore._permission_row`, so a test
        # double and the real store answer "who initiated this?" identically.
        stored = dict(row)
        stored["author"] = author_view(row.get("author"))
        self.permissions[row["id"]] = stored

    async def get_permission(self, permission_id: str) -> dict[str, Any] | None:
        row = self.permissions.get(permission_id)
        return dict(row) if row else None

    async def resolve_permission(
        self,
        permission_id: str,
        decision: str,
        by: str,
        resolved_at: str,
        source: str | None = None,
    ) -> bool:
        row = self.permissions.get(permission_id)
        if row is None or row.get("status") != "pending":
            return False
        row.update(
            {
                "status": "resolved",
                "decision": decision,
                "by": by,
                "resolved_at": resolved_at,
                "resolved_by_source": source,
            }
        )
        return True

    async def list_permissions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        rows = list(self.permissions.values())
        if session is not None:
            rows = [r for r in rows if r.get("session") == session]
        if status is not None:
            rows = [r for r in rows if r.get("status") == status]
        return [dict(r) for r in rows]

    # decision cards (contract §40)
    async def insert_question(self, row: dict[str, Any]) -> None:
        self.questions[row["id"]] = {
            **row,
            "questions": [dict(item) for item in (row.get("questions") or [])],
            "answers": row.get("answers"),
            # T1124: normalised to the wire shape here too, so a test that
            # builds a card by hand and the service gate read the same thing
            # out of either store (never `None` vs `{"kind": "unknown"}`).
            "author": author_view(row.get("author")),
        }

    async def get_question(self, question_id: str) -> dict[str, Any] | None:
        row = self.questions.get(question_id)
        return dict(row) if row else None

    async def resolve_question(
        self,
        question_id: str,
        *,
        answers: Sequence[Sequence[str]],
        by: str,
        reason: str | None,
        status: str,
        resolved_at: str,
    ) -> bool:
        row = self.questions.get(question_id)
        if row is None or row.get("status") != "pending":
            return False
        row.update(
            {
                "status": status,
                "answers": [list(item) for item in answers],
                "by": by,
                "reason": reason,
                "resolved_at": resolved_at,
            }
        )
        return True

    async def list_questions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        rows = [dict(row) for row in self.questions.values()]
        if session is not None:
            rows = [row for row in rows if row.get("session") == session]
        if status is not None:
            rows = [row for row in rows if row.get("status") == status]
        rows.sort(key=lambda row: (str(row.get("created_at") or ""), row["id"]))
        return rows

    # -- prompt idempotency ------------------------------------------------
    async def claim_prompt_key(
        self,
        *,
        session: str,
        key: str,
        message_id: str,
        body_hash: str,
        created_at: str,
        expires_at: str,
    ) -> tuple[str, bool]:
        slot = (session, key)
        claim = self.prompt_keys.get(slot)
        if claim is not None and str(claim["expires_at"]) > str(created_at):
            if claim["body_hash"] and body_hash and claim["body_hash"] != body_hash:
                raise PromptKeyConflict(
                    f"client_request_id {key!r} was already used for a different prompt"
                )
            return str(claim["message_id"]), False
        # Same opportunistic pruning as the sqlite store.
        for stale in [
            other
            for other, row in self.prompt_keys.items()
            if str(row["expires_at"]) <= str(created_at)
        ]:
            self.prompt_keys.pop(stale, None)
        self.prompt_keys[slot] = {
            "session": session,
            "key": key,
            "message_id": message_id,
            "body_hash": body_hash,
            "created_at": created_at,
            "expires_at": expires_at,
        }
        return message_id, True

    async def release_prompt_key(self, session: str, key: str, message_id: str) -> None:
        claim = self.prompt_keys.get((session, key))
        if claim is not None and claim["message_id"] == message_id:
            self.prompt_keys.pop((session, key), None)

    async def get_prompt_key(self, session: str, key: str) -> dict[str, Any] | None:
        claim = self.prompt_keys.get((session, key))
        return dict(claim) if claim else None

    async def prompt_keys_for_messages(
        self, session: str, message_ids: Sequence[str]
    ) -> dict[str, str]:
        wanted = {str(item) for item in message_ids}
        if not wanted:
            return {}
        keys: dict[str, str] = {}
        for message_id in wanted:
            row = self.messages.get(message_id)
            key = row.get("client_request_id") if isinstance(row, dict) else None
            if key:
                keys[message_id] = str(key)
        for (slot_session, key), row in self.prompt_keys.items():
            if slot_session != session:
                continue
            message_id = str(row.get("message_id") or "")
            if message_id in wanted and message_id not in keys:
                keys[message_id] = key
        return keys

    # -- import provenance -------------------------------------------------
    async def import_upsert(
        self,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]] = (),
        messages: Sequence[dict[str, Any]] = (),
        parts: Sequence[dict[str, Any]] = (),
        states: Sequence[dict[str, Any]] = (),
    ) -> dict[str, int]:
        counts = {
            "sessions_created": 0,
            "sessions_updated": 0,
            "messages_created": 0,
            "messages_updated": 0,
            "parts_created": 0,
            "parts_updated": 0,
        }
        for row in sessions:
            key = (source, row["source_id"])
            local_id = self._import_sessions.get(key)
            stored = dict(row)
            stored["source"] = source
            stored["source_id"] = row["source_id"]
            parent = stored.get("parent_id") or None
            stored["parent_id"] = parent
            stored["kind"] = derive_kind(parent)
            stored["label"] = session_label(parent, stored.get("label"))
            if local_id is not None:
                current = self.sessions[local_id]
                for field in (
                    "title",
                    "cwd",
                    "model",
                    "status",
                    "updated_at",
                    "parent_id",
                    "kind",
                    "label",
                ):
                    if field in stored:
                        current[field] = stored[field]
                counts["sessions_updated"] += 1
                continue
            parent = stored.get("parent_id") or None
            stored["parent_id"] = parent
            stored["kind"] = derive_kind(parent)
            stored["label"] = session_label(parent, stored.get("label"))
            self.sessions[row["id"]] = stored
            self._import_sessions[key] = row["id"]
            counts["sessions_created"] += 1
        for row in messages:
            key = (source, row["source_id"])
            local_id = self._import_messages.get(key)
            stored = dict(row)
            stored["source"] = source
            stored["source_id"] = row["source_id"]
            if local_id is not None:
                self.messages[local_id].update(stored)
                counts["messages_updated"] += 1
                continue
            self.messages[row["id"]] = stored
            self._message_order.append(row["id"])
            self._import_messages[key] = row["id"]
            counts["messages_created"] += 1
        for row in parts:
            key = (source, row["source_id"])
            local_id = self._import_parts.get(key)
            stored = dict(row)
            stored["source"] = source
            stored["source_id"] = row["source_id"]
            if local_id is not None:
                self.parts[local_id].update(stored)
                counts["parts_updated"] += 1
                continue
            self.parts[row["id"]] = stored
            self._part_order.append(row["id"])
            self._import_parts[key] = row["id"]
            counts["parts_created"] += 1
        for row in states:
            key = (source, row["session_id"])
            current = self.import_states.get(key)
            seq = int(row.get("last_message_seq") or 0)
            if current is None:
                self.import_states[key] = {
                    "source": source,
                    "session_id": row["session_id"],
                    "last_message_seq": seq,
                    "updated_at": row["updated_at"],
                }
            else:
                current["last_message_seq"] = max(int(current["last_message_seq"]), seq)
                current["updated_at"] = row["updated_at"]
        return counts

    async def imported_session_ids(self, source: str) -> set[str]:
        return {
            source_id for (row_source, source_id) in self._import_sessions if row_source == source
        }

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None:
        row = self.import_states.get((source, session_id))
        return dict(row) if row else None

    async def imported_counts(self, source: str) -> dict[str, int]:
        sessions = sum(1 for key in self._import_sessions if key[0] == source)
        messages = sum(1 for key in self._import_messages if key[0] == source)
        return {"sessions": sessions, "messages": messages}

    async def import_cursor(self, source: str) -> dict[str, Any] | None:
        rows = [row for (row_source, _), row in self.import_states.items() if row_source == source]
        if not rows:
            return None
        latest = max(rows, key=lambda row: str(row["updated_at"]))
        return {
            "cursor": latest["session_id"],
            "last_message_seq": int(latest["last_message_seq"]),
            "last_run_at": latest["updated_at"],
        }
