"""T803 — which sessions a caller may see, in exactly one place.

The bug this closes: T802/T812 answered only *"may this actor call this route"*.
`/api/sessions` then happily handed a paired guest **every** session on the
machine — the host's work conversations included — and `/ws` replayed every
`message.created` of every project to every connection. Row-level scope is a
different question than route-level capability, and it must not be answered
twice in two subtly different ways.

The rule (frozen by the task card, 2026-12-13):

    guest sees  = (session.project_id == "echo")      # the shared visitor area
                | (session.owner_code_id == actor.code_id)   # their own session
    host sees   = every session

Three consequences worth spelling out, because each one is a deliberate choice:

* **The echo bucket is a shared area, not a private one.** Every guest may see
  every echo session — that is what "所有访客都能看到其中同一个会话" means. It is
  *not* "only my own".
* **A subagent session is never listed or replayed for a guest.** It is folded
  into its parent (contract §33), its id is not addressable by a guest, and
  half-showing it (events without a readable session) would be worse than not
  showing it at all. The parent's own events carry the subagent aggregate.
* **Out of scope answers 404, never 403.** A 403 on `GET /api/sessions/{id}`
  confirms "this id exists"; the card asks for the same answer an unknown id
  gets. Every route in `routes.py` already goes through `_session_or_404`, so
  routing that helper through `SessionScope.get_or_404` scopes the detail,
  children, messages, snapshot, console-log, loop, queue, prompt and abort
  routes in one edit instead of twenty.

Where the *raw* row comes from matters: `build_session` masks an echo row's
`project_id` to `None` on the wire (T812), so a wire payload cannot answer
"is this in the echo bucket". The scope therefore reads the stored row
(`runtime.store.get_session`, the same probe `search_api`/`insights_api` use)
and falls back to the runtime's own `Session` object only for runtimes that keep
no store (the in-memory stub, whose model still carries the unmasked value).
An adapter runtime that reports nothing recognisable is treated as **not
visible** — fail closed.

**The router topology (T1016)** has neither shape on its own: an `AgentRouter`
keeps no store, so the `project_id` half used to read the *masked* wire row and
silently judged nothing — a guest's row filed in the echo bucket (`engine`
``nini``, `project_id="echo"` in storage) looked like neither "echo" nor "mine"
to the *other* visitors, and `/api/sessions` plus `/api/sessions/{id}` went
404/filtered for a row the T803 rule says is shared. Two host-side sources are
asked instead, and neither is the wire:

* the **core profile's store** — in-process, so its rows still carry the real
  `project_id` (set by the service on `AgentRouter.core_runtime`, the same hook
  the importer uses). It is durable, so the answer survives a restart;
* the router's **own row** — the adapter-local overlay (T845: `owner_code_id`
  lives in `agent_sessions.json`, not in the agent's store).

A question is answered by the first source that says *visible*; every source is
judged by :func:`_is_echo_row`/`may_see_row` and an unclear answer is *hidden*,
never "visible because we could not tell". A plain runtime has exactly one
source (its store, or its live row), so single-adapter and core-direct
behaviour is unchanged.
"""

from __future__ import annotations

import inspect
import logging
from collections import OrderedDict
from collections.abc import Callable, Mapping
from typing import Any

from nini_core.authors import author_matches

from nini_service import approvals as approvals_mod
from nini_service.errors import not_found
from nini_service.guest_policy import is_guest, is_host_access
from nini_service.models import ECHO_ENGINE, ECHO_PROJECT_ID
from nini_service.redaction import sanitize_permission_event

log = logging.getLogger("nini_service.scope")

#: Event types a guest connection may receive **without** a session scope:
#: the handshake pair the client cannot work without, and the one event that
#: makes it rebuild from the (scoped) REST reads after falling behind.
GUEST_CONTROL_EVENTS: frozenset[str] = frozenset(
    {"server.hello", "server.heartbeat", "resync.required"}
)

#: `guest.denied` / `guest.ask` are per-code audit events: another guest must
#: never learn that a *different* pairing code was refused (it would leak both
#: the existence of that code and what it tried to do).
GUEST_DENIAL_EVENTS: frozenset[str] = frozenset({"guest.denied", "guest.ask"})

#: Every session-scoped event family. A guest gets one of these only when the
#: `session` it names is in scope. Everything **not** listed is dropped for a
#: guest (fail closed): `file.changed` carries host paths, `favorites.changed`
#: carries another session's message id, `pty.*` carries a shell's output with
#: no session at all, `agents.*` / `projects.*` are host administration.
#:
#: A new event type added by a later round is dropped for guests until it is
#: added here on purpose — the safe direction for a security boundary.
GUEST_SESSION_EVENT_PREFIXES: tuple[str, ...] = (
    "session.",
    "message.",
    "part.",
    "tool.",
    "permission.",
    "question.",
    "turn.",
    "queue.",
    "context.",
    "console.",
)

SESSION_KIND_SUBAGENT = "subagent"

#: T837: default bound for the per-connection visibility memo. A long-lived
#: guest `/ws` connection asks about every session in replay + live traffic;
#: without a bound the map is a function of how many sessions exist. 2048
#: covers the active page many times over and keeps the memory ceiling fixed
#: (`NINI_GUEST_SCOPE_CACHE` / `Settings.guest_scope_cache` overrides it).
SEEN_CACHE_CAPACITY = 2048

#: How many stored rows the echo-bucket probe looks at. The bucket is one row
#: per visitor area (plus the visitors' own echo sessions); a page is not a
#: sample — it is the whole question, because only the *existence* of one
#: visible echo row is asked.
ECHO_BUCKET_PAGE = 200


def _field(row: Any, name: str) -> Any:
    """One field of a stored dict row or of a `Session` model, or `None`."""
    if isinstance(row, Mapping):
        return row.get(name)
    return getattr(row, name, None)


def _is_echo_row(row: Any) -> bool:
    """Is this stored row filed in the echo bucket? (the same test `may_see_row`)

    Kept next to the rule it belongs to: `project_id == "echo"` in storage, and
    `engine == "echo"` as the belt-and-braces half for a runtime that reports the
    engine but not the (wire-masked) project id.
    """
    return bool(
        _field(row, "project_id") == ECHO_PROJECT_ID or _field(row, "engine") == ECHO_ENGINE
    )


def _session_id_of(row: Any) -> str | None:
    value = _field(row, "id")
    return value if isinstance(value, str) and value else None


def _event_request_id(event: Mapping[str, Any]) -> str | None:
    """The approval/card id an event names (`data.request.id` or `request_id`)."""
    data = event.get("data")
    if not isinstance(data, Mapping):
        return None
    request = data.get("request")
    if isinstance(request, Mapping):
        rid = request.get("id")
        if isinstance(rid, str) and rid:
            return rid
    rid = data.get("request_id")
    return rid if isinstance(rid, str) and rid else None


class SessionScope:
    """The visibility rule for one actor, memoised per request/connection."""

    def __init__(
        self,
        state: Any,
        actor: dict[str, Any] | None = None,
        *,
        pty_ids: Callable[[], set[str]] | None = None,
        seen_capacity: int | None = None,
    ) -> None:
        self.state = state
        self.actor = actor
        self.runtime = getattr(state, "runtime", None)
        # T1303: a host-level guest goes through the host branch everywhere
        # below (see `is_guest`); keeping `code_id` unset for it is the same
        # host behaviour the machine owner has.
        self._restricted_guest = is_guest(actor) and not is_host_access(actor)
        self.code_id = (actor or {}).get("code_id") if self._restricted_guest else None
        #: The PTY ids *this connection* opened (`pty.data`/`pty.exit` carry a
        #: `pty_id` instead of a session, so they cannot be scoped by session).
        self._pty_ids = pty_ids
        #: T837: a bounded LRU. A miss (first sight or eviction) re-runs the
        #: visibility rule against the store — it never defaults to "allow", so
        #: eviction cannot leak a hidden session's event.
        configured = getattr(getattr(state, "settings", None), "guest_scope_cache", None)
        capacity = seen_capacity if seen_capacity is not None else configured
        self._seen_capacity = (
            int(capacity) if isinstance(capacity, int) and capacity > 0 else SEEN_CACHE_CAPACITY
        )
        self._seen: OrderedDict[str, bool] = OrderedDict()
        #: T836: memoised "is the echo bucket servable?" (one store probe per
        #: request, not one per file route).
        self._echo_bucket: bool | None = None
        #: T804: this guest's pairing entry id (its public identity), memoised.
        self._identity: str | None | bool = False

    # ------------------------------------------------------------------ identity
    @property
    def is_guest(self) -> bool:
        """True for a *restricted* guest; a host-level guest is treated as host.

        T1303: `SessionScope`'s host branch is exactly "everything visible,
        every event delivered, nothing redacted". A host-role guest is
        host-equivalent for data/events, so it takes that branch too — the
        only two APIs that stay local-only refuse it in their own `_require_host`
        via `guest_policy.is_guest`.
        """
        return self._restricted_guest

    def guest_identity(self) -> str | None:
        """This guest's pairing entry id (never the digest), or `None`.

        Used by the T804 event filter: a host-only approval is addressed to the
        *stable id* the pairing store gave this code (the id message authors
        carry, §44.2), so the filter never has to expose or compare a digest.
        """
        if self._identity is not False:
            return self._identity  # type: ignore[return-value]
        value: str | None = None
        if self.is_guest and self.code_id:
            pairing = getattr(getattr(self.state, "relay", None), "pairing", None)
            entry = pairing.entry_for(self.code_id) if pairing is not None else None
            value = getattr(entry, "id", None) if entry is not None else None
        self._identity = value
        return value

    def may_see_row(self, row: Any) -> bool:
        """The rule itself, over a stored row (or a `Session` model).

        Kept synchronous and tiny so a list page can be filtered without an
        `await` per row once the raw rows are in hand.
        """
        if not self.is_guest:
            return True
        # A subagent follows its parent: it is folded into the parent's row and
        # is never addressable by a guest, so it is not a list row and not an
        # event source of its own.
        if str(_field(row, "kind") or "") == SESSION_KIND_SUBAGENT:
            return False
        if _is_echo_row(row):
            return True
        owner = _field(row, "owner_code_id")
        return bool(owner) and bool(self.code_id) and str(owner) == self.code_id

    # ---------------------------------------------------------------- raw access
    def _store(self) -> Any:
        """The store that keeps the **unmasked** rows, or `None`.

        A runtime's own store is preferred. A router has none, but the core
        profile behind it is in-process and its store is the host-side record of
        the echo bucket (`AgentRouter.core_runtime`, set by the service exactly
        like the importer's hook) — reading it never touches the wire, and the
        masked `project_id` on the router's own row cannot undo it.
        """
        store = getattr(self.runtime, "store", None)
        if store is not None:
            return store
        return getattr(getattr(self.runtime, "core_runtime", None), "store", None)

    async def _stored_row(self, session_id: str) -> Any:
        """The **stored** row for `session_id`, or `None` when there is no row.

        Storage is the only source that still carries an echo row's real
        `project_id` (`build_session` masks it on the way out), so it is asked
        first wherever a store is reachable at all.
        """
        store = self._store()
        getter = getattr(store, "get_session", None)
        if not callable(getter):
            return None
        try:
            row = getter(session_id)
            if inspect.isawaitable(row):
                row = await row
        except (LookupError, KeyError):
            return None
        except Exception:  # noqa: BLE001 - one dead source must not 500 a guest read
            # A store that cannot answer (never opened, closed mid-request) is a
            # *missing source*, not a missing row: the other source still speaks,
            # and an unanswered question stays hidden (fail closed). `_probe_
            # echo_rows` takes the same line for the file carve-out.
            # T1033: degrade loudly — the structured event is what an operator
            # (and a test) can join to this request instead of a bare warning.
            log.warning(
                "stored row probe failed",
                exc_info=True,
                extra={
                    "event": "scope.stored_row_probe_failed",
                    "session_id": session_id,
                    "code_id": self.code_id,
                },
            )
            return None
        if isinstance(row, Mapping):
            return dict(row)
        return row

    async def _live_row(self, session_id: str) -> Any:
        """The runtime's **own** row for `session_id`, or `None`.

        On a router this is the agent's row plus the adapter-local overlay
        (T845: the guest that created it); on the in-memory stub it is the model
        that still carries the unmasked values. A `project_id` an adapter row
        reports cannot be trusted either way — the mask is what T1016 is about —
        so the row is judged by the same rule as any other.
        """
        getter = getattr(self.runtime, "get_session", None)
        if not callable(getter):
            return None
        try:
            return await getter(session_id)
        except (LookupError, KeyError):
            return None

    async def _raw_row(self, session_id: str) -> Any:
        """The **stored** row for `session_id` when there is one, else the live row.

        Kept as the single accessor for the consumers that only need "the row"
        (`owned_cwd`); the visibility question asks both sources itself, because
        on a router neither one is complete (see :meth:`_visible`).
        """
        stored = await self._stored_row(session_id)
        if stored is not None:
            return stored
        return await self._live_row(session_id)

    async def _visible(self, session_id: str) -> bool:
        """The rule over **every** source that can answer for `session_id`.

        A plain runtime answers from one place — its store (the built-in
        runtime) or its live row (an adapter, the in-memory stub) — and the
        first answer is the only answer. A **router** (T1016) is the one shape
        with two: the core profile's store carries the real `project_id` and the
        router's own row carries the adapter-local owner. Both are asked, each
        fail-closed on its own, so a row the store calls echo is visible and a
        row only the overlay calls "mine" is visible too — but a row neither
        recognises stays hidden.
        """
        stored = await self._stored_row(session_id)
        if stored is not None and self.may_see_row(stored):
            return True
        # T1032: always ask the live/overlay row too. A runtime that owns a store
        # may still carry the T845 adapter-local owner overlay; neither source
        # speaks for the other, so an early `store is not None => False` turned
        # an unwritten invariant into a silent 404 for the overlay's owner.
        live = await self._live_row(session_id)
        return live is not None and self.may_see_row(live)

    async def may_see(self, session_id: str) -> bool:
        """Is `session_id` in scope? Memoised for the life of this scope (bounded LRU)."""
        cached = self._seen.get(session_id)
        if cached is not None:
            self._seen.move_to_end(session_id)
            return cached
        if not self.is_guest:
            return True
        visible = await self._visible(session_id)
        self._seen[session_id] = visible
        self._seen.move_to_end(session_id)
        while len(self._seen) > self._seen_capacity:
            self._seen.popitem(last=False)
        return visible

    # -------------------------------------------------------------- route helpers
    async def get_or_404(self, session_id: str) -> Any:
        """The session, or the same 404 an unknown id gets when it is out of scope."""
        if self.is_guest and not await self.may_see(session_id):
            raise not_found(f"unknown session {session_id}")
        getter = getattr(self.runtime, "get_session", None)
        if not callable(getter):
            raise not_found(f"unknown session {session_id}")
        try:
            return await getter(session_id)
        except (LookupError, KeyError):
            raise not_found(f"unknown session {session_id}") from None

    async def filter(self, sessions: Any) -> list[Any]:
        """`sessions` minus the rows this actor may not see (host: unchanged)."""
        rows = list(sessions or [])
        if not self.is_guest:
            return rows
        kept: list[Any] = []
        for row in rows:
            session_id = _session_id_of(row)
            if session_id is not None and await self.may_see(session_id):
                kept.append(row)
        return kept

    async def owned_cwd(self, session_id: str) -> str | None:
        """The cwd of a session **this guest created**, else `None`.

        Used by the file routes: a guest's readable roots are the echo bucket
        plus the directories of its *own* sessions, never a session that merely
        happens to be visible (another guest's echo session is visible but its
        cwd is not the visitor's to browse).
        """
        if not self.is_guest or not self.code_id:
            return None
        row = await self._raw_row(session_id)
        if row is None or str(_field(row, "kind") or "") == SESSION_KIND_SUBAGENT:
            return None
        owner = _field(row, "owner_code_id")
        if not (owner and str(owner) == self.code_id):
            return None
        cwd = _field(row, "cwd")
        return str(cwd) if isinstance(cwd, str) and cwd else None

    async def sees_echo_bucket(self) -> bool:
        """May this actor read the **files** of the shared echo bucket? (T836)

        The question is the visibility rule again, not a new one: the bucket on
        disk (`$NINI_HOME/echo`) is servable exactly when a stored echo session
        is in scope (`may_see_row`). Two consequences worth stating:

        * a guest whose scope holds no echo row keeps the pre-T836 refusal even
          if the directory exists — the carve-out is a *visibility* fact, never
          a path rule;
        * the host is `False`. Contract §41.6 keeps the daemon home out of the
          byte pipe for its owner too (`token`, `nini.db`); the echo bucket is a
          visitor area, not a host feature.

        A runtime that cannot enumerate its sessions fails closed (`False`), the
        same direction every other "unknown" answer takes.
        """
        if not self.is_guest:
            return False
        if self._echo_bucket is None:
            self._echo_bucket = await self._probe_echo_rows()
        return self._echo_bucket

    async def _probe_echo_rows(self) -> bool:
        """Is one stored, in-scope echo row present? (bounded, never raises)

        Two sources, because both stores lift **pinned** rows out of the ordinary
        page (contract §32) and pinning the visitor area is a normal host action:
        the project-filtered page plus that project's pins. Each candidate is then
        judged by `may_see_row`, so neither source is trusted on its own.
        """
        rows: list[Any] = []
        for source in (self._echo_page, self._echo_pins):
            try:
                rows.extend(await source())
            except Exception:  # noqa: BLE001 - one dead source must not close/over-open
                log.warning("echo bucket probe source failed", exc_info=True)
        return any(_is_echo_row(row) and self.may_see_row(row) for row in rows)

    async def _echo_page(self) -> list[Any]:
        # T1016: `_store()` — not `runtime.store` — so a router's echo rows are
        # read from the core profile's store (unmasked). Falling through to the
        # router's own list is kept for a runtime with no store at all.
        pager = getattr(self._store(), "list_sessions_page", None)
        if callable(pager):
            result = pager(ECHO_BUCKET_PAGE, None, include_all=True, project_id=ECHO_PROJECT_ID)
            rows = await result if inspect.isawaitable(result) else result
            return list(rows[0] if isinstance(rows, tuple) else rows or [])
        lister = getattr(self.runtime, "list_sessions", None)
        if not callable(lister):
            return []
        result = lister(limit=ECHO_BUCKET_PAGE)
        rows = await result if inspect.isawaitable(result) else result
        return list(rows or [])

    async def _echo_pins(self) -> list[Any]:
        lister = getattr(self._store(), "list_pinned_sessions", None) or getattr(
            self.runtime, "list_pinned_sessions", None
        )
        if not callable(lister):
            return []
        try:
            result = lister(project_id=ECHO_PROJECT_ID)
        except TypeError:  # a runtime whose pin list predates the project filter
            result = lister()
        rows = await result if inspect.isawaitable(result) else result
        return list(rows or [])

    # -------------------------------------------------------------- event filter
    async def delivers(self, event: Mapping[str, Any]) -> bool:
        """Should this connection receive `event`? (host: always, and unchanged.)"""
        if not self.is_guest:
            return True
        type_ = str(event.get("type") or "")
        if type_ in GUEST_CONTROL_EVENTS:
            return True
        if type_ in GUEST_DENIAL_EVENTS:
            data = event.get("data")
            code_id = data.get("code_id") if isinstance(data, Mapping) else None
            return bool(code_id) and code_id == self.code_id
        if type_.startswith("permission."):
            data = event.get("data")
            if isinstance(data, Mapping) and data.get("host_only"):
                # T804 rule ②/③: a host-only approval is addressed to the guest
                # that triggered it. Without this filter every guest sharing the
                # session (the echo bucket is shared!) would receive another
                # visitor's request — a queue leak, even with no body.
                requested_by = data.get("requested_by")
                requester = requested_by.get("id") if isinstance(requested_by, Mapping) else None
                identity = self.guest_identity()
                return bool(requester) and bool(identity) and requester == identity
            # T1143: an ask announced by an adapter (or core) carries no
            # `host_only` flag on the wire yet. The *service* is the one that can
            # answer who asked (same `host_only_for_request` the resolve gate
            # uses), so it derives the flag here and keeps the event away from
            # every visitor except the initiator(s). A host-only ask whose
            # initiator cannot be named goes to nobody but the host.
            request_id = _event_request_id(event)
            initiated = await approvals_mod.host_only_for_request(self.state, request_id)
            if initiated is not None:
                _tool, author = initiated
                identity = self.guest_identity()
                return bool(identity) and author_matches(author, identity)
        if type_.startswith("pty."):
            # A PTY frame names a `pty_id`, not a session: it is this
            # connection's own shell or nobody's. Without this a guest granted
            # `pty.open` would get a terminal with no output, and — worse — a
            # session-less `pty.data` from *the host's* shell would be delivered
            # to every guest on the machine.
            data = event.get("data")
            pty_id = data.get("pty_id") if isinstance(data, Mapping) else None
            owned = self._pty_ids() if self._pty_ids is not None else set()
            return bool(pty_id) and pty_id in owned
        if not type_.startswith(GUEST_SESSION_EVENT_PREFIXES) and type_ != "error":
            return False
        session = event.get("session")
        if not isinstance(session, str) or not session:
            return False
        visible = await self.may_see(session)
        if type_ == "session.deleted" and visible:
            # The row is gone; drop the memo so nothing else rides on a stale
            # "visible" answer for an id that no longer exists.
            self._seen.pop(session, None)
        if not visible:
            return False
        if type_.startswith("question."):
            # T1136: the echo bucket is shared, but a card is answerable only by
            # the visitor(s) whose turn asked it (or the host). Sending the card
            # to every guest produced "you can see it, but clicking answers
            # 403" — a modal that can only fail. Deliver it only to its authors.
            return await self._may_receive_question(_event_request_id(event))
        return True

    async def _may_receive_question(self, request_id: str | None) -> bool:
        """May this guest be shown / updated about decision card `request_id`?

        Same fact the answer gate reads (`questions.author`), same membership
        rule (`author_matches`, T1137 multi-steer set). No ledger row / an
        unattributed card answers `False` (host-only, fail closed).
        """
        if not request_id:
            return False
        row = await approvals_mod.question_row(self.state, request_id)
        if not isinstance(row, Mapping):
            return False
        return author_matches(row.get("author"), self.guest_identity())

    # ------------------------------------------------------------- wire shaping
    async def prepare(self, event: Mapping[str, Any]) -> dict[str, Any] | None:
        """The copy of `event` this connection may receive, or `None` to drop it.

        One shaping point for every connection (`ws._forward`), so `delivers`
        keeps its boolean answer and the two additive changes live together:

        * **T1143** — a `permission.requested` / `.resolved` that arrived without
          a `host_only` flag gets one derived by the service (from
          `host_only_for_request`), so both ends see the same field and the
          guest filter above can act on it;
        * **T1144** — a guest-bound approval event is sanitized at the service
          boundary (host absolute paths → relative/basename, raw tool input /
          content stripped). The durable event in the bus keeps the host's
          original; only this connection's copy is redacted.
        """
        if self.is_guest and not await self.delivers(event):
            return None
        shaped = dict(event)
        type_ = str(shaped.get("type") or "")
        if type_ == "question.requested":
            # T1361: `QuestionRequest.author` is an attribution-only carrier the
            # adapter echoes for the T1124 answer gate. It is never client data:
            # the durable bus copy keeps it for `questions.author`, while every
            # connection (host and guest alike) gets a copy with it removed —
            # matching `_question_payload` on `GET /api/questions`.
            data = shaped.get("data")
            if isinstance(data, Mapping) and isinstance(data.get("request"), Mapping):
                request = data["request"]
                if "author" in request:
                    data = dict(data)
                    request = dict(request)
                    request.pop("author", None)
                    data["request"] = request
                    shaped["data"] = data
            return shaped
        if type_ != "permission.requested" and type_ != "permission.resolved":
            return shaped
        data = shaped.get("data")
        if not isinstance(data, Mapping):
            return shaped
        data = dict(data)
        if "host_only" not in data:
            initiated = await approvals_mod.host_only_for_request(
                self.state, _event_request_id(shaped)
            )
            data["host_only"] = initiated is not None
        if self.is_guest:
            workspace = getattr(getattr(self.state, "settings", None), "workspace", None)
            data = sanitize_permission_event(data, str(workspace) if workspace else None)
        shaped["data"] = data
        return shaped


def scope_of(request: Any) -> SessionScope:
    """The request's `SessionScope`, built once and cached on `request.state`.

    `rpc.handle_rpc` dispatches over the in-process ASGI stack with
    `scope["state"]["actor"]`, so a relayed guest's actor arrives here exactly
    like a real HTTP peer's (`None` = host), and both routing paths share one
    visibility implementation.
    """
    existing = getattr(request.state, "session_scope", None)
    if isinstance(existing, SessionScope):
        return existing
    scope = SessionScope(request.app.state, getattr(request.state, "actor", None))
    request.state.session_scope = scope
    return scope


__all__ = [
    "GUEST_CONTROL_EVENTS",
    "GUEST_DENIAL_EVENTS",
    "GUEST_SESSION_EVENT_PREFIXES",
    "SessionScope",
    "scope_of",
]
