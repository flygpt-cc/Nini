"""The sqlite plumbing shared by `pairing_store` and `guest_policy` (T824).

T824 moved the guest tables **into the daemon's own database** (`nini.db`,
schema v15 — see `nini_core.store._DDL_V15`) because a pairing code stopped
being a standalone credential: one *person* (`guest_users`) can hold several
codes, and the capability policy resolves over three tiers (`code` > `user` >
`default`) that must be read from, and written to, one place.

Why a second connection instead of reusing `nini_core.store.SqliteStore`:

* this module is synchronous. `PairingStore` / `GuestPolicy` are called from
  sync code (`RelayClient.__init__`, the guest gate's `state()`, the audit
  trail), and turning them async would rewrite every call site and every test
  for no behavioural gain — the work is a handful of rows on a local file;
* the daemon already opens `nini.db` with `journal_mode=WAL` and a 5 s
  `busy_timeout`, so a second connection may write concurrently. That is the
  precondition for this module, not an optimisation: **a second writer without
  WAL and a busy timeout silently loses writes** (`SQLITE_BUSY` surfaces as an
  exception that a `load`/`add` path would swallow).

Every write here goes through :func:`txn`, which issues `BEGIN IMMEDIATE`, so a
read-modify-write of `guest_users.codes` (a JSON column rewritten as a whole)
cannot interleave with another writer — not even from another thread that
shares this connection, because `_lock` serialises those too.
"""

from __future__ import annotations

import contextlib
import logging
import sqlite3
import time
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nini_core.store import statements_for

log = logging.getLogger("nini_service.guest_db")

#: How long a writer waits for the other connection before `SQLITE_BUSY`.
#: Matches `nini_core.store.SqliteStore.open()`; anything shorter turns a busy
#: instant into a lost pairing code.
BUSY_TIMEOUT_MS = 5000

#: The version whose DDL owns the guest tables. Bumped only with `nini-core`'s
#: `SCHEMA_VERSION`; `statements_for` is the *single* definition of the DDL, so
#: the service can never create a shape the core migration would not.
GUEST_SCHEMA_VERSION = 15


#: What every sqlite file starts with; used to refuse a path that holds
#: something else (`guest_db.connect` falls back to memory rather than boot over
#: the owner's file).
SQLITE_HEADER = b"SQLite format 3\x00"


def _looks_like_sqlite(path: Path) -> bool:
    """True for a missing/empty file (about to become one) or a real sqlite file."""
    try:
        with path.open("rb") as handle:
            head = handle.read(len(SQLITE_HEADER))
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return not head or head == SQLITE_HEADER


def iso_utc(ts: float) -> str:
    """`2026-12-13T01:02:03Z` — the wire/DB timestamp format."""
    return (
        datetime.fromtimestamp(float(ts), UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    )


def parse_iso(text: Any) -> float | None:
    """Inverse of :func:`iso_utc`; `None` for anything that is not a timestamp."""
    if not isinstance(text, str) or not text:
        return None
    value = text.strip()
    if value.endswith("Z"):
        value = f"{value[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


def connect(path: str | Path, *, persist: bool = True) -> sqlite3.Connection:
    """Open the daemon database for the guest tables.

    `persist=False` (the `NINI_E2E=off` case) opens an in-memory database: the
    same schema and the same code path, but **nothing is written to disk and no
    legacy file is migrated** — a disabled feature must not leave state behind.

    ``isolation_level=None`` puts the connection in autocommit mode so
    :func:`txn` can issue `BEGIN IMMEDIATE` itself; `check_same_thread=False`
    because the relay task, the HTTP handlers and `asyncio.to_thread` callers
    legitimately share one store object (the module-level lock serialises them).
    """
    target = ":memory:" if not persist else str(path)
    if persist:
        # The daemon may be constructed before `settings.ensure_home()` runs (a
        # test builds `RelayClient` first), and sqlite refuses to create a file
        # in a missing directory. 0700: the file holds pairing key material.
        Path(target).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not _looks_like_sqlite(Path(target)):
            # Something else already occupies the path (a hand-placed file, a
            # truncated copy). Refusing to boot over it would take the whole
            # daemon down for a guest-only feature, and *overwriting* it would
            # destroy the owner's data, so the guest tables fall back to memory
            # and say so: pairing stops surviving a restart, everything else works.
            log.warning(
                "%s is not a sqlite database; guest pairing/policy will not persist",
                target,
            )
            target = ":memory:"
    connection = sqlite3.connect(
        target,
        isolation_level=None,
        timeout=BUSY_TIMEOUT_MS / 1000,
        check_same_thread=False,
    )
    connection.row_factory = sqlite3.Row
    if persist:
        # WAL is what makes "a second writer" legal at all; the busy timeout is
        # the second half (a WAL writer still has to wait for the write lock).
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
    connection.execute("PRAGMA foreign_keys=ON")
    ensure_schema(connection)
    return connection


def ensure_schema(connection: sqlite3.Connection) -> None:
    """Create the guest tables if this database does not have them yet.

    `nini_core`'s v15 migration owns the definition; this repeats its
    `CREATE … IF NOT EXISTS` statements because the daemon may need the tables
    *before* the core store opens them (the stub runtime has no core store at
    all). `user_version` is deliberately **not** stamped here: only the core
    migration may advance it.
    """
    for statement in statements_for(GUEST_SCHEMA_VERSION, {}):
        connection.execute(statement)


@contextlib.contextmanager
def txn(connection: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """`BEGIN IMMEDIATE … COMMIT`, rolling back on any exception.

    IMMEDIATE (not DEFERRED) takes the write lock *before* the first read, which
    is exactly the guarantee a read-modify-write of a JSON column needs: two
    writers cannot both read the old `codes` array and both write their own.
    """
    connection.execute("BEGIN IMMEDIATE")
    try:
        yield connection
    except BaseException:
        with contextlib.suppress(sqlite3.Error):
            connection.execute("ROLLBACK")
        raise
    connection.execute("COMMIT")


def rename_aside(path: Path) -> Path | None:
    """`<file>` → `<file>.migrated.<ts>`: the evidence a migration succeeded.

    Never deletes and never rewrites the original: the archived file is the only
    copy of what the pre-v15 shape looked like, and a rename that fails leaves
    the file in place (the next boot re-reads it; the import is idempotent).
    """
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    target = path.with_name(f"{path.name}.migrated.{stamp}")
    index = 1
    while target.exists():
        target = path.with_name(f"{path.name}.migrated.{stamp}.{index}")
        index += 1
    try:
        path.rename(target)
    except OSError:
        log.warning("migrated %s but could not rename it; it will be re-read next boot", path)
        return None
    return target


__all__ = [
    "BUSY_TIMEOUT_MS",
    "GUEST_SCHEMA_VERSION",
    "connect",
    "ensure_schema",
    "iso_utc",
    "parse_iso",
    "rename_aside",
    "txn",
]
