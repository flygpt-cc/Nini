"""T828 — the host's shared visitor area: one `echo` session, seeded once.

The problem this closes: after T803/T812 the echo bucket is where guests land,
but **nobody may create a session in it explicitly** — `POST /api/sessions` with
`agent="echo"` or `project="echo"` is a 400 (echo is the server-side fallback,
not a client-chosen engine). So on a fresh install a paired guest would open the
app and find an empty list with no way to leave a message. The bucket has to be
*seeded by the daemon*.

The recipe (frozen by the task card, 2026-12-13):

    project_id = "echo"   # guests can see it (T803's SessionScope rule)
    agent      = "echo"   # engine = "echo": the prompt is stored, never answered
    owner_code_id = NULL  # the host owns it, so the host can PATCH it to nini
    title      = "访客区"  # fixed, never translated: one row, one name

Four decisions worth spelling out:

* **Seeded on the relay, not unconditionally.** The visitor area only means
  something when a guest can arrive; a machine with the relay off gets no row.
  "Enabled later" is a *restart* in this daemon (nini-cli writes
  `machine.json` and says "restart nini-service"), so the boot check right
  after `relay.start()` is also the catch-up: no marker + relay on ⇒ seed then.
  `ensure()` stays re-callable without the marker for exactly that reason.
* **"Seeded once" is a file, not a row.** `<home>/echo-area.json` (0600) is the
  durable fact "this machine has already had its visitor area". The *session* is
  the host's to edit or delete — a deleted area must stay deleted, so the check
  is the marker, never "does an echo session exist?" (that question is only a
  duplicate guard for the case where the marker was lost with an old home).
* **Exclusive claim before the insert.** Two daemons booting against one home
  (or a test starting two lifespans) must not both seed. `O_CREAT|O_EXCL` on
  the marker is the cross-process lock; an in-process `asyncio.Lock` covers the
  same-process case. A create that fails removes the claim, so the next boot
  retries instead of silently never seeding.
* **A pure-adapter router is skipped, not failed.** A router with no
  ``transport = "core"`` profile owns no local store, so it cannot host the echo
  bucket. T833: that is now the *router's* own answer (``echo_supported()``),
  read through :func:`echo_host` — the same judgement `POST /api/sessions` uses
  for a guest with no ``agents.use``, so the seed and the fallback can never
  disagree again. With a core profile the router does file the row, and this
  seeder runs on it like on the single runtime.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import logging
import os
import time
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from nini_service.models import ECHO_ENGINE, ECHO_PROJECT_ID, iso, now

log = logging.getLogger("nini_service.echo_area")

#: The marker's file name under `$NINI_HOME`. Its **existence** is the flag; the
#: JSON inside is a receipt for a human debugging a machine ("did this seed?").
FILE_NAME = "echo-area.json"

#: Fixed on purpose: the task card asks for one name on every UI language, so
#: two guests with different locales cannot end up describing the same row by
#: two different titles.
ECHO_AREA_TITLE = "访客区"

#: T848: a `state="creating"` marker/claim older than this (or whose pid is
#: gone) is a crash leftover and may be taken over. A live claim is left alone.
CLAIM_STALE_SECONDS = 10 * 60

#: How many echo rows one duplicate-guard read looks at. An echo bucket has one
#: seeded row in practice; the cap only exists so a pathological history cannot
#: turn a boot check into a full table scan.
_GUARD_PAGE = 50


def marker_path(home: str | Path) -> Path:
    """`$NINI_HOME/echo-area.json` — the durable "already seeded" flag."""
    return Path(home).expanduser() / FILE_NAME


def _write_receipt(path: Path, payload: Mapping[str, Any]) -> None:
    """Atomically write the marker (0600): a torn file must never exist."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(dict(payload), handle, ensure_ascii=False)
        handle.write("\n")
    os.replace(temp, path)


def _claim(path: Path) -> bool:
    """Create the marker exclusively; `False` when another seeder got there first."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        # `state="creating"`: claimed, row not written yet. `_remember` turns it
        # into the final receipt. Only a hard crash can leave it behind — and
        # `_marker_state` then lets the next boot finish the job instead of
        # mistaking the claim for a seeded install.
        json.dump(
            {
                "seeded": True,
                "state": "creating",
                # T848: freshness says whether this claim's owner is still alive.
                "pid": os.getpid(),
                "started_at": time.time(),
            },
            handle,
        )
        handle.write("\n")
    return True


def _pid_alive(pid: object) -> bool:
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:  # exists, owned by someone else
        return True
    except OSError:
        return False
    return True


def _fresh_claim(data: Mapping[str, Any]) -> bool:
    """`creating` with a live pid inside the staleness window (T848)."""
    started = data.get("started_at")
    if not isinstance(started, (int, float)) or isinstance(started, bool):
        return False
    age = time.time() - float(started)
    if age < 0 or age > CLAIM_STALE_SECONDS:
        return False
    return _pid_alive(data.get("pid"))


def _takeover_lock_path(path: Path) -> Path:
    return path.with_name(path.name + ".lock")


def _acquire_takeover_lock(path: Path) -> bool:
    """Serialize finishing a crash-left `creating` claim (T848).

    Two daemons booting against one home both see the stale claim; only the one
    that creates the lock file exclusively may finish it. A lock left by a dead
    or over-age owner is taken over the same way the claim itself is.
    """
    lock = _takeover_lock_path(path)
    for _ in range(2):
        try:
            fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            try:
                existing = json.loads(lock.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                existing = {}
            if isinstance(existing, dict) and _fresh_claim(existing):
                return False
            with contextlib.suppress(OSError):
                lock.unlink()
            continue
        except OSError:
            return False
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"pid": os.getpid(), "started_at": time.time()}, handle)
            handle.write("\n")
        return True
    return False


def _release_takeover_lock(path: Path) -> None:
    with contextlib.suppress(OSError):
        _takeover_lock_path(path).unlink()


def _field(row: Any, name: str) -> Any:
    """One field of a stored dict row or of a `Session` model, or `None`."""
    if isinstance(row, Mapping):
        return row.get(name)
    return getattr(row, name, None)


def echo_host(runtime: Any) -> bool:
    """Can this runtime file a session into the echo bucket? **The one judgement.**

    Two call sites ask this question and neither is allowed its own copy
    (T833 — the seeder and T812's guest fallback drifted apart exactly that way,
    so a multi-agent install had no visitor area *and* no echo landing place):

    * :meth:`EchoAreaSeeder.ensure` — "seed the visitor area at boot?" and
    * ``routes._create_binding`` — "a guest that may not use `agents.use` lands
      in the bucket, right?" (``POST /api/sessions``).

    The answer, in order of authority:

    1. a runtime that states it (``echo_supported()``) is believed — that is
       how `AgentRouter` answers, because the bucket lives in the daemon's own
       store and only a ``transport = "core"`` profile owns one. A pure-adapter
       router says ``False``;
    2. otherwise the signature decides: the row can only be filed if
       ``create_session`` takes ``project_marker`` (and ``agent``, the engine
       marker). Core's `SqliteRuntime` and the in-memory double both do; a
       router-style runtime that forwards nothing does not.

    A ``False`` is never an error: it means "this daemon has no visitor area",
    and both callers degrade honestly (no seed; the guest gets the router's
    default agent) instead of writing a row outside the bucket.
    """
    probe = getattr(runtime, "echo_supported", None)
    if callable(probe):
        try:
            return bool(probe())
        except Exception:  # noqa: BLE001 - a capability probe must never block boot
            log.warning("echo_supported() probe failed", exc_info=True)
            return False
    create = getattr(runtime, "create_session", None)
    if not callable(create):
        return False
    inner = getattr(create, "__func__", create)
    try:
        parameters = inspect.signature(inner).parameters
    except (TypeError, ValueError):  # pragma: no cover - exotic callables
        return False
    return {"agent", "project_marker"} <= set(parameters)


class EchoAreaSeeder:
    """Seeds the shared visitor area at most once per install."""

    def __init__(
        self,
        runtime: Any,
        home: str | Path,
        *,
        relay_enabled: Callable[[], bool],
    ) -> None:
        self.runtime = runtime
        self.path = marker_path(home)
        self._relay_enabled = relay_enabled
        #: In-process memo of "the marker exists" so a second call is one
        #: boolean check. It is **not** set when the seed was skipped (relay
        #: off, adapter router): those must be re-checkable later.
        self._seeded = False
        self._lock = asyncio.Lock()

    # ------------------------------------------------------------------ checks
    def _marker_state(self) -> str | None:
        """`None` = no marker, `"done"` = seeded, `"creating"` = claim unfinished.

        Existence alone is the flag **except** for the one state that does not
        describe a row: a process killed between `_claim()` and the insert. That
        claim is finished by the next boot rather than read as "already seeded"
        (which would mean no visitor area, ever). An unreadable or corrupt file
        counts as `"done"`: a duplicate row is worse than a missing feature, and
        the marker is the only thing that can prevent one.
        """
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        except OSError:
            log.warning("echo area marker %s is unreadable; treating it as seeded", self.path)
            return "done"
        try:
            data = json.loads(raw)
        except ValueError:
            log.warning("echo area marker %s is corrupt; treating it as seeded", self.path)
            return "done"
        if isinstance(data, dict) and data.get("state") == "creating":
            # T848: a live claim is mid-seed in another process; a dead/old one
            # (or the pre-T848 marker without pid/started_at) is crash residue.
            return "creating_live" if _fresh_claim(data) else "creating"
        return "done"

    def seeded(self) -> bool:
        return self._seeded or self._marker_state() == "done"

    async def ensure(self) -> Any | None:
        """Seed the visitor area when it is due; return the new session or `None`.

        Idempotent and safe to call on every boot (and again after the relay is
        turned on at runtime): the marker is the only thing that stops a second
        row from being created.
        """
        if self.seeded() or not self._relay_enabled():
            return None
        async with self._lock:
            if self.seeded() or not self._relay_enabled():
                return None
            if not echo_host(self.runtime):
                log.warning(
                    "echo area not seeded: this runtime has no echo bucket to file a "
                    "row into (no core store and no `project_marker` support)"
                )
                return None
            state = self._marker_state()
            if state == "creating_live":
                # Another process is inside the seed right now (T848).
                return None
            found = await self._find_area()
            if found is not None:
                # The marker went missing with an older home but the row is
                # still there: adopt it instead of creating a duplicate.
                self._remember(found, adopted=True)
                log.info("echo area already present (%s); recorded the marker", found)
                return None
            takeover = state == "creating"
            if takeover and not _acquire_takeover_lock(self.path):
                return None  # another daemon is finishing the stale claim
            if not takeover and not _claim(self.path):
                return None  # another process seeded while we read the list
            try:
                if takeover:
                    # Re-read inside the lock: the winner may have just finished.
                    found = await self._find_area()
                    if found is not None:
                        self._remember(found, adopted=True)
                        log.info("echo area already present (%s); recorded the marker", found)
                        return None
                session = await self._create()
            except BaseException:
                # Never leave a marker behind for a row that does not exist:
                # otherwise a fixed environment never gets its visitor area.
                with contextlib.suppress(OSError):
                    self.path.unlink()
                raise
            finally:
                if takeover:
                    _release_takeover_lock(self.path)
            session_id = str(_field(session, "id") or "")
            self._remember(session_id, adopted=False)
            log.info("seeded the shared visitor area as session %s", session_id)
            return session

    # ------------------------------------------------------------------ inside
    async def _find_area(self) -> str | None:
        """Id of an existing root session in the echo bucket, or `None`.

        Reads the **stored** rows (`store.list_sessions_page(project_id=…)`)
        because `build_session` masks an echo row's `project_id` (T812). A
        runtime without a store (the in-memory double) falls back to
        `list_sessions`, whose models still carry `engine == "echo"`.
        """
        store = getattr(self.runtime, "store", None)
        pager = getattr(store, "list_sessions_page", None)
        if callable(pager):
            try:
                result = pager(_GUARD_PAGE, None, include_all=True, project_id=ECHO_PROJECT_ID)
                rows = await result if inspect.isawaitable(result) else result
            except Exception:  # noqa: BLE001 - a read model never blocks boot
                log.warning("echo area duplicate check could not read the store", exc_info=True)
                return None
            for row in (rows[0] if isinstance(rows, tuple) else rows) or []:
                if str(_field(row, "kind") or "root") != "root":
                    continue
                if _field(row, "project_id") == ECHO_PROJECT_ID:
                    return str(_field(row, "id") or "") or None
            return None
        lister = getattr(self.runtime, "list_sessions", None)
        if not callable(lister):
            return None
        with contextlib.suppress(Exception):
            sessions = await lister(limit=_GUARD_PAGE)
            for session in sessions or []:
                if str(_field(session, "kind") or "root") != "root":
                    continue
                if (
                    _field(session, "project_id") == ECHO_PROJECT_ID
                    or _field(session, "engine") == ECHO_ENGINE
                ):
                    return str(_field(session, "id") or "") or None
        return None

    async def _create(self) -> Any:
        """One root session: echo engine + echo project, host-owned, fixed title."""
        from nini_service.routes import create_session_on

        return await create_session_on(
            self.runtime,
            title=ECHO_AREA_TITLE,
            cwd=None,
            model=None,
            agent=ECHO_ENGINE,
            project_marker=ECHO_PROJECT_ID,
            owner_code_id=None,
        )

    def _remember(self, session_id: str, *, adopted: bool) -> None:
        """Write the receipt (the marker was claimed just before, unless adopted)."""
        with contextlib.suppress(OSError):
            _write_receipt(
                self.path,
                {
                    "seeded": True,
                    "session_id": session_id,
                    "at": iso(now()),
                    "adopted": adopted,
                },
            )
        self._seeded = True


__all__ = ["ECHO_AREA_TITLE", "EchoAreaSeeder", "echo_host", "marker_path"]
