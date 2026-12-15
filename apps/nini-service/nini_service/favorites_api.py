"""Favourited turns: ``/api/favorites`` (contract §38).

A favourite is one **turn snapshot** — the message text, its session title and
model, and the two timestamps — not a pointer into the transcript, so it
survives a deleted session and needs no join to render. Until §38 this list
lived only in `apps/web`'s `localStorage` (`nini.web.favorites`), which made it
per-browser; two clients of the same daemon then held two different lists. The
daemon is the one machine every client can reach, so the list becomes daemon
state and is fanned out live as ``favorites.changed`` (a client never has to
poll or re-open the screen to see another device's write).

Storage is its own sqlite file (`settings.home / "favorites.db"`), never the
session database: favourites are client-authored text, and keeping them apart
means an import, a migration or a session purge cannot touch them.

Rules (all in the contract):

* ``id`` is the message id and the **idempotency key**: a repeat POST returns
  the stored row untouched, ``saved_at`` included, and publishes no event.
* The list is capped at :data:`FAVORITES_LIMIT` (200). A write past the cap
  evicts the oldest rows by ``(saved_at, id)``, so eviction is deterministic
  even when several turns are saved inside the same millisecond. The row the
  request just saved never takes part, so an insert cannot vanish on insert.
* DELETE is idempotent: an unknown id answers ``200 {"removed": false}``, not
  404 — a retried ``DELETE`` after another device already removed the row must
  not surface an error on the client.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

import aiosqlite
from fastapi import APIRouter, Request
from pydantic import BaseModel

from nini_service.errors import ApiError, unprocessable
from nini_service.models import is_reserved_engine, iso, now
from nini_service.scope import scope_of

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

#: Mirrors the web client's own cap (`FAVORITES_LIMIT` in
#: `apps/web/src/lib/favorites.ts`) so a migration never has to drop rows.
FAVORITES_LIMIT = 200
#: One turn's text, UTF-8 encoded. Long enough for any answer a chat client
#: renders, small enough that 200 of them (≈ 12 MiB worst case) stay a file we
#: can read into memory without thinking about it.
FAVORITE_TEXT_MAX_BYTES = 64 * 1024
#: The message id doubles as the primary key; bound it like a request id.
FAVORITE_ID_MAX = 256

_SCHEMA = """
CREATE TABLE IF NOT EXISTS favorites (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    session_title TEXT,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    model TEXT,
    at TEXT,
    saved_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS favorites_saved_at_idx ON favorites (saved_at);
"""

# Column order shared by every statement below, so a row tuple maps to the
# wire shape in exactly one place.
_COLUMNS = "id, session_id, session_title, role, text, model, at, saved_at"


def _wire(row: tuple[Any, ...]) -> dict[str, Any]:
    """One stored row in the client shape (camelCase, like `FavoriteTurn`).

    T856: the model column is historical client data and can still hold the
    reserved demo engine (`echo`) — the same word T854 masks on session rows.
    One predicate (`models.is_reserved_engine`), wire-only: the DB column keeps
    what was stored, exactly like T854.
    """
    return {
        "id": row[0],
        "sessionId": row[1],
        "sessionTitle": row[2],
        "role": row[3],
        "text": row[4],
        "model": None if is_reserved_engine(row[5]) else row[5],
        "at": row[6],
        "savedAt": row[7],
    }


class FavoriteStore:
    """The daemon's favourites, in `settings.home / "favorites.db"`.

    The connection is opened on first use *and* by the lifespan, so a route
    still works under a test client that never ran the startup hooks; the
    lifespan's ``stop()`` is what makes "close, reopen, data is still there"
    observable.
    """

    def __init__(
        self,
        db_path: str | Path,
        *,
        limit: int = FAVORITES_LIMIT,
        clock: Callable[[], datetime] = now,
    ) -> None:
        self.db_path = Path(db_path)
        self.limit = int(limit)
        self.clock = clock
        self._conn: aiosqlite.Connection | None = None
        self._init_lock = asyncio.Lock()
        # Serialises the read-count → insert → evict sequence, so the cap is
        # enforced against one consistent view. SQLite itself would serialise
        # the writes, but not the count that decides how many to evict.
        self._lock = asyncio.Lock()

    # ------------------------------------------------------------- lifecycle
    async def start(self) -> None:
        async with self._init_lock:
            if self._conn is not None:
                return
            self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            conn = await aiosqlite.connect(self.db_path)
            try:
                await conn.executescript(_SCHEMA)
                await conn.execute("PRAGMA journal_mode=WAL")
                await conn.commit()
            except BaseException:
                await conn.close()
                raise
            self._conn = conn

    async def stop(self) -> None:
        async with self._init_lock:
            if self._conn is not None:
                await self._conn.close()
                self._conn = None

    async def _db(self) -> aiosqlite.Connection:
        await self.start()
        conn = self._conn
        if conn is None:  # pragma: no cover - start() either connects or raises
            raise RuntimeError("favorite store is not started")
        return conn

    # ----------------------------------------------------------------- reads
    async def list(self) -> list[dict[str, Any]]:
        """Newest first (``saved_at`` desc, ``id`` desc for a stable tie)."""
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                f"SELECT {_COLUMNS} FROM favorites ORDER BY saved_at DESC, id DESC"
            ) as cur:
                rows = await cur.fetchall()
        return [_wire(row) for row in rows]

    async def count(self) -> int:
        async with self._lock:
            return await self._count(await self._db())

    async def get(self, favorite_id: str) -> dict[str, Any] | None:
        """One stored row, or `None`. T803: the delete scope needs its session."""
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                f"SELECT {_COLUMNS} FROM favorites WHERE id = ?", (favorite_id,)
            ) as cur:
                row = await cur.fetchone()
        return _wire(row) if row else None

    # ---------------------------------------------------------------- writes
    async def add(self, item: dict[str, Any]) -> tuple[dict[str, Any], bool, int]:
        """Insert one turn; ``(row, created, total)``.

        ``created`` is ``False`` — and the stored row is returned unchanged —
        when ``item["id"]`` already exists, which is what makes the POST
        idempotent. Nothing is overwritten: the first save's text and
        ``saved_at`` win, matching the web client's "already there" branch.
        """
        saved_at = iso(self.clock())
        async with self._lock:
            conn = await self._db()
            async with conn.execute(
                f"INSERT INTO favorites ({_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
                " ON CONFLICT(id) DO NOTHING",
                (
                    item["id"],
                    item.get("session_id"),
                    item.get("session_title"),
                    item["role"],
                    item["text"],
                    item.get("model"),
                    item.get("at"),
                    saved_at,
                ),
            ) as cur:
                created = (cur.rowcount or 0) > 0
            if created:
                total = await self._count(conn)
                excess = total - self.limit
                if excess > 0:
                    # Oldest out first; `id` breaks the tie so a burst of saves
                    # inside one millisecond still evicts the same rows on every
                    # run. The row just inserted is excluded: it is the newest
                    # by `saved_at`, and protecting it keeps a same-millisecond
                    # burst from evicting the very turn this request saved.
                    await conn.execute(
                        "DELETE FROM favorites WHERE id IN ("
                        " SELECT id FROM favorites WHERE id != ?"
                        " ORDER BY saved_at ASC, id ASC LIMIT ?)",
                        (item["id"], excess),
                    )
            await conn.commit()
            total = await self._count(conn)
            async with conn.execute(
                f"SELECT {_COLUMNS} FROM favorites WHERE id = ?", (item["id"],)
            ) as cur:
                row = await cur.fetchone()
        if row is None:  # pragma: no cover - the eviction query excludes it
            raise RuntimeError("favorite vanished on insert")
        return _wire(row), created, total

    async def remove(self, favorite_id: str) -> tuple[bool, int]:
        """Delete one id; ``(removed, total)`` — ``removed`` is ``False`` if absent."""
        async with self._lock:
            conn = await self._db()
            async with conn.execute("DELETE FROM favorites WHERE id = ?", (favorite_id,)) as cur:
                removed = (cur.rowcount or 0) > 0
            await conn.commit()
            total = await self._count(conn)
        return removed, total

    async def clear(self) -> int:
        """Delete every row; returns how many were removed."""
        async with self._lock:
            conn = await self._db()
            total = await self._count(conn)
            if total:
                await conn.execute("DELETE FROM favorites")
                await conn.commit()
        return total

    @staticmethod
    async def _count(conn: aiosqlite.Connection) -> int:
        async with conn.execute("SELECT COUNT(*) FROM favorites") as cur:
            row = await cur.fetchone()
        return int(row[0]) if row else 0


# ---------------------------------------------------------------- payloads
class FavoriteIn(BaseModel):
    """``POST /api/favorites`` body — the web client's ``FavoriteTurn``.

    ``savedAt`` is **server-owned** (when the daemon stored the row); a client
    that sends one is ignored rather than trusted. ``role`` defaults to
    ``"assistant"`` and blank optional strings are stored as ``NULL`` so the
    client renders "unknown" instead of an empty label.
    """

    id: str
    sessionId: str | None = None
    sessionTitle: str | None = None
    role: str | None = None
    text: str
    model: str | None = None
    at: str | None = None


def _clean(body: FavoriteIn) -> dict[str, Any]:
    """Validate one POST into the store's row shape (``422`` on any violation).

    Mirrors the web client's `parseFavorite`: a blank id or blank text is not a
    favourite at all, so it is refused instead of stored.
    """
    favorite_id = (body.id or "").strip()
    if not favorite_id:
        raise unprocessable("id: a message id is required")
    if len(favorite_id) > FAVORITE_ID_MAX:
        raise unprocessable(f"id: must be at most {FAVORITE_ID_MAX} characters")
    text = body.text or ""
    if not text.strip():
        raise unprocessable("text: the turn text is required")
    if len(text.encode("utf-8")) > FAVORITE_TEXT_MAX_BYTES:
        raise ApiError(
            422,
            "favorite_too_large",
            f"text: must be at most {FAVORITE_TEXT_MAX_BYTES} bytes of UTF-8",
            details={"limit": FAVORITE_TEXT_MAX_BYTES, "actual": len(text.encode("utf-8"))},
        )
    return {
        "id": favorite_id,
        "session_id": _optional(body.sessionId),
        "session_title": _optional(body.sessionTitle),
        "role": (body.role or "").strip() or "assistant",
        "text": text,
        "model": _optional(body.model),
        "at": _optional(body.at),
    }


def _optional(value: str | None) -> str | None:
    """Trimmed label, or ``None`` when the client sent nothing useful."""
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


# ------------------------------------------------------------------- events
async def _publish(request: Request, action: str, favorite_id: str | None, count: int) -> None:
    """One best-effort ``favorites.changed`` (§38).

    A daemon without a live stream (a test app, a runtime that owns the log)
    must still serve the write, so a missing/unstarted stream is silently
    skipped — the same rule `agents_api._record` applies to `agent.added`.
    """
    stream = getattr(request.app.state, "stream", None)
    if stream is None or not hasattr(stream, "publish"):
        return
    try:
        await stream.publish(
            "favorites.changed",
            None,
            {"action": action, "id": favorite_id, "count": count},
        )
    except Exception:  # noqa: BLE001 - an event must never fail the write
        log.warning("could not publish favorites.changed (%s)", action, exc_info=True)


# ------------------------------------------------------------------- routes
@router.get("/favorites")
async def list_favorites(request: Request) -> dict[str, Any]:
    """All favourites, newest first → ``{"items": [FavoriteTurn], "total": n}``.

    T803: a favourite is a *turn snapshot* — the text of somebody's session — so
    the list is scoped to the sessions the actor may see (the host: every row,
    unchanged). A favourite whose session was deleted has no session to check
    and is therefore host-only.
    """
    store: FavoriteStore = request.app.state.favorites
    items = await store.list()
    scope = scope_of(request)
    if scope.is_guest:
        kept: list[dict[str, Any]] = []
        for item in items:
            session_id = item.get("sessionId")
            if isinstance(session_id, str) and session_id and await scope.may_see(session_id):
                kept.append(item)
        items = kept
    return {"items": items, "total": len(items)}


@router.post("/favorites")
async def save_favorite(request: Request, body: FavoriteIn) -> dict[str, Any]:
    """Save one turn snapshot; idempotent by ``id`` (§38).

    → ``{"ok": true, "favorite": FavoriteTurn, "created": bool, "total": n}``.
    A repeat POST returns the **stored** row (``saved_at`` unchanged) with
    ``created: false`` and publishes no event — two clients saving the same
    turn must not make both lists refresh for nothing.

    T803: a guest may only save a turn of a session it can see (the echo bucket
    or its own), answered `404 unknown session` otherwise — a favourite from a
    session the actor cannot open is a copy of somebody else's transcript.
    """
    store: FavoriteStore = request.app.state.favorites
    scope = scope_of(request)
    cleaned = _clean(body)
    if scope.is_guest:
        session_id = cleaned.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            raise ApiError(
                404, "unknown_session", "a guest may only favourite a session it can see"
            )
        if not await scope.may_see(session_id):
            raise ApiError(404, "unknown_session", f"unknown session {session_id}")
    favorite, created, total = await store.add(cleaned)
    if created:
        await _publish(request, "added", favorite["id"], total)
        log.info("favorite added id=%s total=%d", favorite["id"], total)
    return {"ok": True, "favorite": favorite, "created": created, "total": total}


@router.delete("/favorites/{favorite_id}")
async def delete_favorite(request: Request, favorite_id: str) -> dict[str, Any]:
    """Remove one favourite by message id; idempotent (§38).

    → ``{"ok": true, "removed": bool, "total": n}``. An unknown id is
    ``removed: false`` (200, not 404): a retried delete after another device
    already removed the row is success, not an error.

    T803: a row whose session the actor cannot see answers `removed: false`, the
    same reply an unknown id gets — a guest must not be able to probe or delete
    another session's favourites (and the identical reply leaks nothing).
    """
    store: FavoriteStore = request.app.state.favorites
    scope = scope_of(request)
    if scope.is_guest:
        row = await store.get(favorite_id)
        session_id = row.get("sessionId") if row else None
        if row is None or not isinstance(session_id, str) or not await scope.may_see(session_id):
            total = await store.count()
            return {"ok": True, "removed": False, "total": total}
    removed, total = await store.remove(favorite_id)
    if removed:
        await _publish(request, "removed", favorite_id, total)
        log.info("favorite removed id=%s total=%d", favorite_id, total)
    return {"ok": True, "removed": removed, "total": total}


@router.delete("/favorites")
async def clear_favorites(request: Request) -> dict[str, Any]:
    """Remove every favourite → ``{"ok": true, "removed": n}`` (§38).

    Publishes one ``cleared`` event (``id: null``) only when something was
    actually removed, so an empty daemon stays quiet.

    T803: a guest clears only the favourites of sessions it can see; "clear
    everything" is a host action. Without this a visitor could wipe the owner's
    saved turns in one request.
    """
    store: FavoriteStore = request.app.state.favorites
    scope = scope_of(request)
    removed = 0
    if scope.is_guest:
        for item in await store.list():
            session_id = item.get("sessionId")
            if isinstance(session_id, str) and session_id and await scope.may_see(session_id):
                gone, _total = await store.remove(str(item["id"]))
                removed += 1 if gone else 0
    else:
        removed = await store.clear()
    if removed:
        await _publish(request, "cleared", None, 0)
        log.info("favorites cleared (%d rows)", removed)
    return {"ok": True, "removed": removed}


__all__ = [
    "FAVORITES_LIMIT",
    "FAVORITE_ID_MAX",
    "FAVORITE_TEXT_MAX_BYTES",
    "FavoriteIn",
    "FavoriteStore",
    "router",
]
