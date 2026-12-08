"""Read-only reader for an agent's sqlite session index (``--session-db``).

Some ACP agents (WorkBuddy / CodeBuddy) keep their conversation index in a
local sqlite file but do **not** advertise ACP ``session/list`` — the method
answers ``-32601 Method not found``. They do honour ``session/load``, so every
id is resumable; the only missing piece is *which ids exist*. ``--session-db``
points the bridge at that file and the bridge reads it read-only, out of band,
to rebuild the list ACP refuses to give — **without ever touching ACP auth**
(listing and importing need no login; only a prompt does).

The promised shape is deliberately tiny and fixed::

    sessions(id, cwd, title, custom_title, status, created_at, updated_at,
             deleted_at)

* ``deleted_at`` — ``NULL`` or a *negative* sentinel both mean "live"; only a
  real timestamp (``>= 0``) marks a deleted row. WorkBuddy uses ``NULL`` for new
  rows and ``-1`` for old ones, and both groups are real conversations.
* ``created_at`` / ``updated_at`` — epoch **milliseconds** (integers).
* the title is ``coalesce(nullif(custom_title, ''), title)``.

Two guarantees the bridge relies on:

1. **Read-only.** The connection opens with ``file:...?mode=ro`` so a bug (or a
   concurrent writer) can never mutate the agent's index.
2. **Never raises.** A missing file, a schema that lacks ``sessions``, a locked
   database or a truncated file all degrade to "no rows" plus **one** warning per
   process — a failing history source must not turn ``sessions.remote`` into a
   500. The SQL is a module constant: nothing from a request is ever spliced
   into it.
"""

from __future__ import annotations

import logging
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any
from urllib.parse import quote

log = logging.getLogger("nini_acp_bridge.session_db")

PROBE_SQL = "SELECT id FROM sessions LIMIT 1"
"""Startup probe: the file opens **and** the ``sessions`` table is readable."""

ROWS_SQL = """
SELECT id,
       coalesce(nullif(custom_title, ''), title) AS title,
       cwd,
       status,
       created_at,
       updated_at
FROM sessions
WHERE deleted_at IS NULL OR deleted_at < 0
ORDER BY updated_at DESC
"""
"""Fixed column list, fixed filter: ``-1`` and ``NULL`` are both "not deleted"."""

TIMEOUT = 2.0
"""Seconds sqlite waits on a lock before giving up (then: no rows, one warning)."""


class SessionDB:
    """A read-only view of an agent's sqlite session index.

    ``ok`` is decided **once**, at construction: file exists and ``sessions`` is
    queryable. It is the capability bit behind ``sessions.remote``; ``rows()``
    still re-checks every read (a file can vanish mid-process) but a failure
    there only means "empty page", never an exception.
    """

    def __init__(self, path: str | Path) -> None:
        self.path = Path(str(path)).expanduser()
        self._uri = f"file:{quote(str(self.path))}?mode=ro"
        self._warned = False
        self.ok = self._probe()

    # ------------------------------------------------------------------ reads
    def rows(self) -> list[dict[str, Any]]:
        """Every live row, newest first; ``[]`` on any failure (never raises)."""
        if not self.ok:
            return []
        try:
            with closing(self._connect()) as con:
                cursor = con.execute(ROWS_SQL)
                columns = [column[0] for column in cursor.description or ()]
                return [dict(zip(columns, row, strict=False)) for row in cursor.fetchall()]
        except sqlite3.Error as exc:
            self._warn(f"reading {self.path}", exc)
            return []

    # --------------------------------------------------------------- probing
    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self._uri, uri=True, timeout=TIMEOUT)

    def _probe(self) -> bool:
        if not self.path.is_file():
            self._warn(f"no such file: {self.path}", None)
            return False
        try:
            with closing(self._connect()) as con:
                con.execute(PROBE_SQL).fetchone()
        except sqlite3.Error as exc:
            self._warn(f"probing {self.path}", exc)
            return False
        log.info("session index: %s", self.path)
        return True

    def _warn(self, what: str, exc: sqlite3.Error | None) -> None:
        """One warning per process: a broken index must not spam every request."""
        if self._warned:
            return
        self._warned = True
        if exc is None:
            log.warning("session index unavailable (%s); agent history will be empty", what)
        else:
            log.warning(
                "session index unavailable (%s: %s); agent history will be empty", what, exc
            )


__all__ = ["PROBE_SQL", "ROWS_SQL", "SessionDB"]
