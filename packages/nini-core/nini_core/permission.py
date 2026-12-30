"""Permission policy + async approval handshake + approval scopes (contract §23).

Policy (contract v1)
--------------------
* ``read`` / ``grep`` / ``glob`` are auto-allowed — no event, no wait. This is the
  configuration layer and it wins over everything else: a tool the config already
  allows never even consults the scope table.
* ``question`` is auto-allowed as well: asking the *user* a question is not a
  privileged operation (contract §40), so it must never raise a permission
  dialog before the decision card. The card itself is governed by
  :class:`~nini_core.question.QuestionManager`, not by this manager.
* ``task`` is auto-allowed too: it only *delegates*. The child runs under the same
  manager, so its own ``write`` / ``edit`` / ``bash`` still go through a decision
  — auto-allowing ``task`` does not widen what a child may do, it only stops the
  parent from asking why it wants to look something up. A standing **session**
  grant of the parent *does* reach the child (:meth:`PermissionManager.inherited_scope`):
  the user already said "writes are fine here", and the child is that same work.
  Without a grant the decision is *denied immediately* (``UNATTENDED_REASON``)
  rather than left to time out: a child has no dialog, and a subagent may not
  silently widen its own scope.
* ``write`` / ``edit`` / ``bash`` (configurable) require an explicit decision.
* A request that is not resolved within ``timeout`` (default 120s) is **denied**;
  the outcome keeps ``by="system"`` and ``reason="timeout"`` so callers can tell
  a timeout apart from a user clicking "no".
* ``resolve()`` is idempotent and concurrency-safe: it only wakes the exact
  waiter for ``request_id`` and never raises for unknown/expired ids. It never
  publishes: the row's writer announces (T927, contract §21).

Scopes (contract §23 — batch approval, so one task stops asking ten times)
-------------------------------------------------------------------------
An ``allow`` may be granted for ``once`` (default), ``turn`` or ``session``:

======================  ===========================================================
``session:<ses>:<tool>``  every later request of ``<tool>`` in that session
``session:<ses>:*``       every later request of *any* tool in that session
``turn:<ses>:<turn>:<tool>``  … until the turn ends (idle/abort)
``turn:<ses>:<turn>:*``       … every tool for the rest of the turn
======================  ===========================================================

The tables live **in memory only** (restart ⇒ cleared, contract §23); turn entries
are dropped by :meth:`PermissionManager.end_turn` when the agent finishes or aborts
a turn, session entries by :meth:`clear_session` when the session is deleted.

A hit is served *before* ``permission.requested`` is published: the caller gets an
allow outcome immediately and the bus receives
``permission.resolved{decision:"allow", by:"policy", scope, tool}`` so the other
clients can render "already allowed for this turn" instead of a dialog.

Loop mode (``/loop``, user decision 2026-12-07)
-----------------------------------------------
A running loop puts its session (and every subagent below it, via
:meth:`PermissionManager.register_child`) into an in-memory bypass set. While a
session is bypassed **every** tool call is allowed with ``by="policy",
scope="loop"``: no ``permission.requested``, no command screening, and no entry
in the scope tables. The bypass is cleared by ``stop_loop``, by the process exit
and by :meth:`clear_session`; nothing can turn it into a standing rule.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from ._compat import build_permission_request, new_id, now
from ._settle import WriteVerdict, settle_conditionally
from .authors import GUEST, UNKNOWN, author_fields
from .errors import ResolveWithoutWrite
from .review import VERDICT_DENY, ReviewFn, ReviewVerdict

log = logging.getLogger("nini_core.permission")

DEFAULT_AUTO_ALLOW = frozenset(
    {
        "read",
        "grep",
        "glob",
        "task",
        "question",
        # T807: `note` writes local ledger metadata (not files/commands), so it
        # must not need a dialog.
        "note",
        # T807: `history_search` is read-only, scoped to the current session, and
        # its snippets are truncated in the tool; like read/grep it needs no
        # per-call approval (an unattended subagent has no one to ask).
        "history_search",
    }
)
DEFAULT_TIMEOUT = 120.0

SCOPES = frozenset({"once", "turn", "session"})
"""Contract §23: the three legal approval scopes."""
DEFAULT_SCOPE = "once"
ALL_TOOLS = "*"
"""``tool="*"``: the entry covers every tool (wildcard)."""

CLIENT_DECIDERS = frozenset({"cli", "web", "mobile"})
"""Who may approve over REST/WS; ``system``/``policy`` are produced internally (§21/§23)."""

EXTERNAL_PATH_TOOL = "external_path"
"""Pseudo-tool used to ask before a tool leaves the workspace.

The workspace is the *default* place to work, not a cage: stepping outside it is
allowed once the user says so. Routing that question through the permission
manager (instead of a hard ``path_escape`` wall) is what makes the boundary
explainable — and it means the decision is attributed to a real decision maker
rather than silently refused.
"""

EXTERNAL_PATH_DENIED = "external_path_denied"
"""Tool-error code for an outside-workspace path the user refused.

Distinct from ``path_escape`` on purpose: ``path_escape`` means no approval
channel existed and the default was to refuse, while this means a decider was
asked and said no. The tool part is recorded as ``denied`` (not ``error``) so a
replayed transcript cannot make the model report a failed read for a refusal.
"""

LOOP_SCOPE = "loop"
"""Scope echoed for an auto-approval caused by an active ``/loop`` run.

Deliberately *not* one of :data:`SCOPES`: a loop bypass is never written to the
``once``/``turn``/``session`` tables, so it cannot be replayed by a later
approval and cannot outlive the run that granted it (see :mod:`nini_core.loop`).
"""

UNATTENDED_REASON = "no_approval_channel"
"""Why a request from an unstaffed session is denied without waiting.

A subagent is headless: no client is attached to its session, so a dialog has
nobody to answer it. Waiting the full timeout only converts *certain* denial
into a 120s stall, and the eventual "denied" then reads like a human said no.
"""

_ALLOW = {"allow", "allowed", "approve", "approved", "yes", "true", "ok"}
_DENY = {"deny", "denied", "no", "false", "reject", "rejected", "cancel", "cancelled"}

PublishFn = Callable[[str, str | None, dict[str, Any]], Awaitable[int]]
PersistFn = Callable[[dict[str, Any]], Awaitable[None]]
ResolveFn = Callable[[str, str, str], Awaitable[Any]]
ReadPermissionFn = Callable[[str], Awaitable[dict[str, Any] | None]]
"""Read one permission row back (T920: the row, not the caller, decides the event)."""


def normalize_decision(decision: str) -> str:
    value = str(decision or "").strip().lower()
    if value in _ALLOW:
        return "allow"
    if value in _DENY:
        return "deny"
    raise ValueError(f"invalid permission decision: {decision!r} (expected 'allow' or 'deny')")


def normalize_scope(scope: str | None) -> str:
    """Validate a scope; ``None`` means the contract default ``once``.

    Raises :class:`ValueError` for anything that is not the three contract values
    (the REST layer turns that into a 422 before it ever reaches this function).
    """
    if scope is None:
        return DEFAULT_SCOPE
    value = str(scope).strip().lower()
    if value not in SCOPES:
        raise ValueError(f"invalid permission scope: {scope!r} (expected one of {sorted(SCOPES)})")
    return value


def turn_author(turn: Mapping[str, Any] | None) -> dict[str, Any]:
    """Who initiated the turn an ask belongs to — T1028's host-only judgement.

    ``initiator`` is recorded once, when the turn starts, from the user message
    that opened it (the same ``message_authors`` row the transcript reads).
    ``guest_steered`` is set when a visitor steers a running turn: a steer *is* a
    visitor driving the very tool call that follows it, so the ask belongs to
    them and not to whoever opened the turn. ``guest_author`` keeps **which**
    visitor that was when the steer knew it (T1124): the permission verdict only
    looks at ``kind``, so it is unchanged, but a decision card has to name the
    person who may answer it. Two visitors steering one turn is not a case this
    can express — the last steer wins, exactly like the boolean beside it.

    The answer is an **identity**, never a tool or capability name: `write`,
    `bash`, and any capability added later are judged by the same question. A
    turn nobody can be shown to have caused answers ``unknown`` — deliberately
    *not* a guest, so a granted visitor is not locked out of dialogs that have
    nothing to do with them (the pre-T1028 behaviour, unchanged).
    """
    data = turn if isinstance(turn, Mapping) else {}
    if data.get("guest_steered"):
        # T1137: every visitor who took over the turn is recorded in steer
        # order (`steer_authors`). One visitor keeps the pre-T1137 shape
        # exactly; two or more return the last visitor as the primary
        # identity plus the ordered `authors` list, so membership can be
        # judged as a set instead of "last steer wins".
        ordered: list[dict[str, Any]] = []
        raw = data.get("steer_authors")
        if isinstance(raw, (list, tuple)):
            for item in raw:
                if not isinstance(item, Mapping):
                    continue
                if str(item.get("kind") or "") != GUEST:
                    continue
                if not str(item.get("id") or "").strip():
                    continue
                entry = dict(item)
                if not any(existing.get("id") == entry.get("id") for existing in ordered):
                    ordered.append(entry)
        if not ordered:
            steered = data.get("guest_author")
            if (
                isinstance(steered, Mapping)
                and str(steered.get("kind") or "") == GUEST
                and str(steered.get("id") or "").strip()
            ):
                ordered.append(dict(steered))
        if not ordered:
            return {"kind": GUEST}
        if len(ordered) == 1:
            return dict(ordered[0])
        primary = dict(ordered[-1])
        primary["authors"] = [dict(item) for item in ordered]
        return primary
    initiator = data.get("initiator")
    return dict(initiator) if isinstance(initiator, Mapping) else {"kind": UNKNOWN}


@dataclass(slots=True)
class PermissionOutcome:
    request_id: str | None
    decision: str
    by: str
    auto: bool = False
    timed_out: bool = False
    reason: str | None = None
    scope: str | None = None
    tool: str | None = None

    @property
    def allowed(self) -> bool:
        return self.decision == "allow"


@dataclass(slots=True)
class _Pending:
    """Everything needed to apply a grant when the decision arrives."""

    future: asyncio.Future[tuple[str, str, str]]
    session: str
    tool: str
    turn: str | None


class PermissionManager:
    def __init__(
        self,
        *,
        publish: PublishFn | None = None,
        persist_created: PersistFn | None = None,
        persist_resolved: ResolveFn | None = None,
        get_permission: ReadPermissionFn | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        auto_allow: set[str] | frozenset[str] | None = None,
        reviewer: ReviewFn | None = None,
    ) -> None:
        self.publish = publish
        self.persist_created = persist_created
        self.persist_resolved = persist_resolved
        self.get_permission = get_permission
        self.timeout = float(timeout)
        self.auto_allow = frozenset(auto_allow if auto_allow is not None else DEFAULT_AUTO_ALLOW)
        # `docs/AUTO-REVIEW.md`: the second model that looks at a call about to
        # run *unasked* (free tool, standing grant, /loop bypass, inside-project
        # write). `None` = no review configured; the caller's selector lives in
        # the injected callable, so this class never needs an env var.
        self.reviewer = reviewer
        self._pending: dict[str, _Pending] = {}
        self._lock = asyncio.Lock()
        # Sessions with no attached client (subagents). Their requests are
        # denied immediately instead of burning the timeout on a dialog that
        # cannot be answered; see ``UNATTENDED_REASON``.
        self._unattended: set[str] = set()
        # Contract §23 scope tables (memory only).
        self._session_scopes: dict[str, set[str]] = {}
        self._turn_scopes: dict[tuple[str, str], set[str]] = {}
        # Loop-mode bypass (user decision 2026-12-07): while a session is in this
        # set every tool call is auto-approved without a dialog and without a
        # scope-table entry. Memory only, so a restart cannot resurrect it.
        self._loop_bypass: set[str] = set()
        # ``child -> parent`` for sessions created as subagents, so the bypass of
        # a root session covers its whole tree (the child is *attended* by
        # nobody, which would otherwise deny it immediately).
        self._lineage: dict[str, str] = {}

    # -- attendance --------------------------------------------------------
    def mark_unattended(self, session: str) -> None:
        """No client can answer this session's dialogs (a subagent's turn)."""
        self._unattended.add(session)

    def mark_attended(self, session: str) -> None:
        self._unattended.discard(session)

    def is_unattended(self, session: str) -> bool:
        return session in self._unattended

    # -- policy ------------------------------------------------------------
    def needs_approval(self, tool: str, session: str | None = None) -> bool:
        """Whether *tool* needs a decision; a loop bypass answers for *session*."""
        if tool in self.auto_allow:
            return False
        if session is not None and self.in_bypass(session):
            return False
        return True

    # -- auto-review -------------------------------------------------------
    async def review_auto(
        self, *, session: str, tool: str, title: str, payload: Mapping[str, Any] | None
    ) -> PermissionOutcome | None:
        """Second-model check for a call that would run without asking anyone.

        Returns the denying outcome when the reviewer said no, ``None`` when the
        call may run (no reviewer, tool not selected, or the reviewer allowed).
        Whatever the reviewer does — raise, answer nonsense, time out — the
        answer here is a decision, never an exception (`docs/AUTO-REVIEW.md`).
        """
        if self.reviewer is None:
            return None
        try:
            verdict = await self.reviewer(
                session=session, tool=tool, title=title, payload=dict(payload or {})
            )
        except Exception as exc:  # noqa: BLE001 - a broken reviewer is a deny
            log.warning("auto-review callable failed for %s: %s", tool, exc)
            verdict = ReviewVerdict(VERDICT_DENY, f"reviewer error: {exc}")
        if verdict is None:
            return None
        if self.publish is not None:
            await self.publish(
                "review.decided",
                session,
                {
                    "tool": tool,
                    "decision": verdict.decision,
                    "reason": verdict.reason,
                    "at": now().isoformat(),
                },
            )
        if verdict.allowed:
            return None
        reason = f"auto_review: {verdict.reason}" if verdict.reason else "auto_review"
        return PermissionOutcome(
            request_id=None,
            decision="deny",
            by="policy",
            auto=True,
            reason=reason[:500],
            tool=tool,
        )

    # -- loop bypass -------------------------------------------------------
    def begin_bypass(self, session: str) -> None:
        """Auto-approve every tool call of *session* (and its subagent tree)."""
        self._loop_bypass.add(session)

    def end_bypass(self, session: str) -> None:
        self._loop_bypass.discard(session)

    def in_bypass(self, session: str) -> bool:
        """True when *session* or one of its ancestors is bypassed."""
        current: str | None = session
        seen: set[str] = set()
        while current and current not in seen:
            if current in self._loop_bypass:
                return True
            seen.add(current)
            current = self._lineage.get(current)
        return False

    def register_child(self, parent: str, child: str) -> None:
        """Remember a subagent link so a parent's bypass reaches the child."""
        if parent and child:
            self._lineage[child] = parent

    @property
    def bypass_sessions(self) -> set[str]:
        """Sessions with an active loop bypass (memory only, for tests/diagnostics)."""
        return set(self._loop_bypass)

    def add_auto_allow(self, *tools: str) -> None:
        """Auto-approve additional tools (e.g. an MCP connector with ``autoApprove``)."""
        extra = {str(tool) for tool in tools if tool}
        if not extra:
            return
        self.auto_allow = frozenset(set(self.auto_allow) | extra)

    def remove_auto_allow(self, *tools: str) -> None:
        extra = {str(tool) for tool in tools if tool}
        if not extra:
            return
        self.auto_allow = frozenset(set(self.auto_allow) - extra)

    @property
    def pending_ids(self) -> list[str]:
        return sorted(self._pending)

    def pending_tool(self, request_id: str) -> str | None:
        """Tool of a still-pending request (``None`` once it is resolved)."""
        pending = self._pending.get(request_id)
        return pending.tool if pending is not None else None

    # -- scope tables ------------------------------------------------------
    def match_scope(self, session: str, tool: str, turn: str | None = None) -> str | None:
        """``"turn"``/``"session"`` when a standing grant covers *tool*, else ``None``.

        The turn table is checked first: it is the narrower grant, and the returned
        scope is what the ``permission.resolved`` event echoes back to the clients.
        A session grant of an ancestor (subagent lineage) matches too, reported as
        ``"session"`` — see :meth:`inherited_scope`.
        """
        if turn is not None:
            granted = self._turn_scopes.get((session, turn), frozenset())
            if tool in granted or ALL_TOOLS in granted:
                return "turn"
        granted = self._session_scopes.get(session, frozenset())
        if tool in granted or ALL_TOOLS in granted:
            return "session"
        # A subagent has no client of its own (it is marked unattended), so it
        # can never answer a dialog: without inheritance every delegated
        # write/edit/bash would be denied outright even when the user had
        # already allowed that tool for the parent session. See
        # `inherited_scope` for why only session scopes travel down.
        if self.inherited_scope(session, tool) is not None:
            return "session"
        return None

    def inherited_scope(self, session: str, tool: str) -> str | None:
        """``"session"`` when a standing session grant of an ancestor covers *tool*.

        A session-scoped allow is a statement about *this work* ("writes are
        allowed here"), and a delegated child is still that work; the parent's
        ``/loop`` bypass already reaches the child the same way
        (:meth:`in_bypass`). Only **session** scopes are inherited: a ``turn``
        grant names one turn id of the parent, which a child's own turns never
        match, and its lifetime ends with that turn anyway.
        """
        seen: set[str] = {session}
        current = self._lineage.get(session)
        while current and current not in seen:
            seen.add(current)
            granted = self._session_scopes.get(current, frozenset())
            if tool in granted or ALL_TOOLS in granted:
                return "session"
            current = self._lineage.get(current)
        return None

    def grant(self, *, session: str, tool: str, scope: str, turn: str | None = None) -> bool:
        """Record a standing grant. Returns whether it was stored.

        ``turn`` grants need a turn id (a turn that already ended cannot be
        extended), so they are dropped with a warning instead of silently
        degrading into a session-wide approval.
        """
        scope = normalize_scope(scope)
        if scope == DEFAULT_SCOPE:
            return False
        name = tool or ALL_TOOLS
        if scope == "session":
            self._session_scopes.setdefault(session, set()).add(name)
            return True
        if turn is None:
            log.warning(
                "ignoring turn-scoped permission for %s in %s: no active turn", name, session
            )
            return False
        self._turn_scopes.setdefault((session, turn), set()).add(name)
        return True

    def session_scopes(self, session: str) -> set[str]:
        """Tools (or ``"*"``) standing allowed for the rest of *session*."""
        return set(self._session_scopes.get(session, ()))

    def turn_scopes(self, session: str, turn: str) -> set[str]:
        """Tools (or ``"*"``) standing allowed for the rest of one turn."""
        return set(self._turn_scopes.get((session, turn), ()))

    def end_turn(self, session: str, turn: str | None) -> None:
        """Drop the turn's grants (idle/abort — contract §23)."""
        if turn is None:
            return
        self._turn_scopes.pop((session, turn), None)

    def clear_session(self, session: str) -> None:
        """Drop every grant of a deleted session (session + its turns)."""
        self._session_scopes.pop(session, None)
        for key in [key for key in self._turn_scopes if key[0] == session]:
            self._turn_scopes.pop(key, None)
        # A deleted session must not keep a bypass or a stale lineage link.
        self._loop_bypass.discard(session)
        self._lineage.pop(session, None)
        for child in [child for child, parent in self._lineage.items() if parent == session]:
            self._lineage.pop(child, None)

    # -- request / resolve -------------------------------------------------
    async def request(
        self,
        *,
        session: str,
        tool: str,
        title: str,
        author: Mapping[str, Any],
        payload: dict[str, Any] | None = None,
        message_id: str | None = None,
        timeout: float | None = None,
        turn: str | None = None,
    ) -> PermissionOutcome:
        """Open one approval and wait for its decision.

        ``author`` (T1028) is **who initiated the turn this ask belongs to** —
        ``{"kind": "host"}`` or ``{"kind": "guest", "id", "label"}``, from
        :mod:`nini_core.authors`. It is stored on the row so the gate can tell a
        visitor's own dialog from the host's; without it every model-requested
        `write`/`bash` was settleable by any guest holding
        `permissions.approve`. It never reaches the model: like `message_authors`
        it is a column the transcript reader does not read.

        **Required keyword-only (T1111).** There is no default: omitting it is a
        ``TypeError``, and a non-mapping is rejected the same way. A direct
        ``start()`` / pre-v16 history has no attribution — that path passes
        ``turn_author(...)``'s explicit ``{"kind": "unknown"}`` mapping instead
        of silently relying on a missing argument. ``unknown`` stays non-guest
        at the gate (the pre-T1028 behaviour), but the caller has to say so.
        """
        if not isinstance(author, Mapping):
            raise TypeError(
                "PermissionManager.request() requires author=<identity mapping>; "
                "pass {'kind': 'unknown'} when no initiator is recorded"
            )
        if not self.needs_approval(tool):
            denied = await self.review_auto(
                session=session, tool=tool, title=title, payload=payload
            )
            if denied is not None:
                return denied
            return PermissionOutcome(request_id=None, decision="allow", by="policy", auto=True)

        # Loop mode (user decision 2026-12-07): during a supervised run the whole
        # session tree is auto-approved -- no dialog, no rule table, no command
        # screening. The audit event is published by the agent, which is the only
        # place that knows `message_id` and the tool arguments. Being before the
        # standing-grant table is deliberate: the bypass is not a grant and must
        # not be indistinguishable from one.
        if self.in_bypass(session):
            denied = await self.review_auto(
                session=session, tool=tool, title=title, payload=payload
            )
            if denied is not None:
                return denied
            return PermissionOutcome(
                request_id=None,
                decision="allow",
                by="policy",
                auto=True,
                scope=LOOP_SCOPE,
                tool=tool,
            )

        # Contract §23: a standing grant is served before anyone is asked. The
        # decision is announced on the bus so the UIs can explain *why* no dialog
        # appeared, and it is attributed to `policy`, never to a human.
        standing = self.match_scope(session, tool, turn)
        if standing is not None:
            denied = await self.review_auto(
                session=session, tool=tool, title=title, payload=payload
            )
            if denied is not None:
                return denied
            request_id = new_id("perm")
            if self.publish is not None:
                await self.publish(
                    "permission.resolved",
                    session,
                    {
                        "request_id": request_id,
                        "decision": "allow",
                        "by": "policy",
                        "scope": standing,
                        "tool": tool,
                    },
                )
            return PermissionOutcome(
                request_id=request_id,
                decision="allow",
                by="policy",
                auto=True,
                scope=standing,
                tool=tool,
            )

        # A headless child has nobody to answer the dialog. Deny now and say
        # *why*, so the parent reads "no approval channel" instead of mistaking
        # a 120s silence for a human refusal.
        if session in self._unattended:
            request_id = new_id("perm")
            if self.publish is not None:
                await self.publish(
                    "permission.resolved",
                    session,
                    {
                        "request_id": request_id,
                        "decision": "deny",
                        "by": "system",
                        "reason": UNATTENDED_REASON,
                        "tool": tool,
                    },
                )
            return PermissionOutcome(
                request_id=request_id,
                decision="deny",
                by="system",
                reason=UNATTENDED_REASON,
                tool=tool,
            )

        request_id = new_id("perm")
        effective_timeout = float(timeout if timeout is not None else self.timeout)
        created = now()
        row = {
            "id": request_id,
            "session": session,
            "message_id": message_id,
            "tool": tool,
            "title": title,
            "payload": payload or {},
            "status": "pending",
            "created_at": created.isoformat(),
            "expires_at": (created + timedelta(seconds=effective_timeout)).isoformat(),
            # T1028: who caused this ask. Written with the row (one INSERT), so a
            # row that exists always names its initiator; `None` means "nobody
            # recorded" (a direct `start()`), which the gate reads as unknown.
            "author": author_fields(author),
        }
        future: asyncio.Future[tuple[str, str, str]] = asyncio.get_running_loop().create_future()
        async with self._lock:
            self._pending[request_id] = _Pending(
                future=future, session=session, tool=tool, turn=turn
            )
        try:
            if self.persist_created is not None:
                await self.persist_created(row)
            if self.publish is not None:
                await self.publish(
                    "permission.requested",
                    session,
                    {"request": build_permission_request(row).model_dump(mode="json")},
                )
            timed_out = False
            try:
                decision, by, scope = await asyncio.wait_for(future, timeout=effective_timeout)
            except TimeoutError:
                timed_out = True
                # Contract §21: nobody approved this. Reporting it as "cli"
                # (the local service) lied about who decided, so the timeout is
                # attributed to the system with an explicit reason.
                decision, by, scope = "deny", "system", DEFAULT_SCOPE
            # T920: write first, announce second. This used to be the other way
            # round, so a *failed* write still put `allow` on the bus while the
            # row stayed `pending` — the next sweep then closed that row as
            # `deny`, i.e. two opposite events for one request, with the `allow`
            # first. The invariant: **the event says what the row says** (see
            # :mod:`nini_core._settle`).
            #
            # T927: and it is published by **whoever wrote the row**. This waiter
            # announces only when its own conditional write landed; when it lost
            # (``rowcount == 0``) the writer that won is the announcer — the
            # REST/CLI route, the turn's abort sweep, the restart sweep all
            # publish on the same write. That is the one rule that also holds
            # when there is no waiter at all, which is what used to keep an
            # approval resolved over REST silent forever.
            announce = self.persist_resolved is None
            if self.persist_resolved is not None:
                settled = await settle_conditionally(
                    lambda: self.persist_resolved(request_id, decision, by),
                    read_back=self.get_permission,
                    row_id=request_id,
                    what=f"permission {request_id}",
                    logger=log,
                )
                if settled.verdict is WriteVerdict.LOST:
                    stored = settled.row or {}
                    stored_decision = str(stored.get("decision") or "") or decision
                    stored_by = str(stored.get("by") or "") or by
                    if (stored_decision, stored_by) != (decision, by):
                        # The row was closed by a *different* writer than the one
                        # that woke us — e.g. a 120 s timeout that fired in the
                        # same tick a REST resolve won the row. That writer's
                        # decision is the one every replay hands a client, so it
                        # is the only one we may report to the caller.
                        # (Before T920 this path announced `deny/timeout` for a row
                        # — and an HTTP response — that already said `allow`.)
                        log.info(
                            "permission %s was closed as %s/%s while this waiter held %s/%s; "
                            "reporting the stored decision",
                            request_id,
                            stored_decision,
                            stored_by,
                            decision,
                            by,
                        )
                        # It is no longer a timeout: the stored row answered.
                        timed_out = False
                        decision, by = stored_decision, stored_by
                        # T936: the row has no `scope` column (only decision/by
                        # and metadata); a standing grant lives in this manager's
                        # in-memory scope tables. Adopt the grant that actually
                        # covers this request (the REST winner stored it before
                        # waking us) instead of blindly clearing the scope; an
                        # `allow` with no standing grant is an honest `once`.
                        if decision == "allow":
                            scope = self.match_scope(session, tool, turn) or DEFAULT_SCOPE
                        else:
                            scope = None
                    # Silent either way: the winner announced this row (T927).
                elif settled.may_announce:
                    announce = True
                else:
                    # The write did not land and nobody else closed the row
                    # (SQLITE_BUSY, full disk). Announcing anything here outruns
                    # the ledger: the row is still `pending`, the next sweep owns
                    # it and will announce it once, honestly. Failing loudly also
                    # keeps the caller from running a tool whose approval has no
                    # durable record.
                    log.warning(
                        "permission %s was %r but its write did not land; announcing nothing "
                        "(the row stays pending for the next sweep)",
                        request_id,
                        decision,
                    )
                    raise settled.error or RuntimeError(
                        f"permission {request_id}: decision could not be persisted"
                    )
            resolved_payload: dict[str, Any] = {
                "request_id": request_id,
                "decision": decision,
                "by": by,
            }
            if timed_out:
                resolved_payload["reason"] = "timeout"
            elif decision == "allow" and scope is not None:
                # §23: echo the granted scope + tool so every client can render
                # "allowed for this turn/session" next to the tool call.
                resolved_payload["scope"] = scope
                resolved_payload["tool"] = tool
            if announce and self.publish is not None:
                await self.publish("permission.resolved", session, resolved_payload)
            return PermissionOutcome(
                request_id=request_id,
                decision=decision,
                by=by,
                timed_out=timed_out,
                reason="timeout" if timed_out else None,
                scope=None if timed_out else scope,
                tool=tool,
            )
        finally:
            async with self._lock:
                self._pending.pop(request_id, None)

    async def resolve(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = DEFAULT_SCOPE,
        tool: str | None = None,
    ) -> PermissionOutcome | None:
        """Wake the waiter for ``request_id`` and remember the grant. Idempotent.

        **Caller must close the row first (T923).** When a ledger read-back is
        wired (``get_permission``), ``resolve`` verifies the row is no longer
        ``pending`` and raises :class:`~nini_core.errors.ResolveWithoutWrite`
        otherwise. The REST/CLI route and the timeout path both perform the
        conditional store write first; a caller that skips it must not be able
        to wake a tool (or let a resolution be announced) for a row the ledger
        never closed. Managers without a ledger (tests/embedders) keep the
        in-memory behaviour.

        **Wake only — this method never publishes** (T927). The
        ``permission.resolved`` event belongs to whoever closed the row in the
        store: the REST/CLI route, the turn's abort sweep, the restart sweep.
        That writer is the one thing that exists *whether or not* a waiter is
        parked here (an approval left over from a previous process has none), and
        it is the only one that may speak for the row. A waiter that is itself
        the writer — its own 120 s deadline — announces from :meth:`request`; a
        waiter woken from outside stays silent, or one decision would be
        published twice.

        ``by`` must be a connected client (``cli|web|mobile``): ``system`` and
        ``policy`` are reserved for decisions the service makes by itself
        (contract §21/§23), so a client cannot claim to be the system.

        * ``deny`` ignores ``scope`` — a refusal never becomes a standing rule.
        * ``scope="turn"`` needs a live turn; without one the grant is dropped
          (the request is still answered) rather than escalated to the session.
          The returned outcome carries the scope that was *actually* stored, which
          is what the waker must echo on the event.
        * ``tool="*"`` widens the grant to every tool; any other value that is not
          the request's own tool is ignored, so an approval for ``write`` cannot
          quietly whitelist ``bash``.

        Returns what the waiter was woken with, or ``None`` when nothing was
        woken (unknown/gone id, an already decided waiter, an invalid ``by`` or
        ``scope``). T936: a waiter whose future was cancelled by its own 120 s
        deadline in the same tick this route won the store write is still
        represented by its pending entry — the grant is stored and returned so
        the writer can echo the real scope even though nobody is left to wake.
        """
        try:
            normalized = normalize_decision(decision)
        except ValueError:
            log.warning("ignoring invalid decision %r for %s", decision, request_id)
            return None
        if by not in CLIENT_DECIDERS:
            log.warning("ignoring permission resolution with invalid by=%r (%s)", by, request_id)
            return None
        try:
            normalized_scope = normalize_scope(scope)
        except ValueError:
            log.warning("ignoring invalid scope %r for %s (using once)", scope, request_id)
            normalized_scope = DEFAULT_SCOPE
        pending = self._pending.get(request_id)
        if pending is None:
            return None
        if pending.future.done() and not pending.future.cancelled():
            return None
        if self.get_permission is not None:
            row = await self.get_permission(request_id)
            if row is None or row.get("status") == "pending":
                raise ResolveWithoutWrite(
                    f"permission {request_id} must be closed in the ledger before resolve()"
                )
        if normalized == "allow" and normalized_scope != DEFAULT_SCOPE:
            granted_tool = pending.tool
            if tool is not None and tool != pending.tool:
                if tool == ALL_TOOLS:
                    granted_tool = ALL_TOOLS
                else:
                    log.warning(
                        "ignoring tool=%r on %s: the request is for %r",
                        tool,
                        request_id,
                        pending.tool,
                    )
            stored = self.grant(
                session=pending.session,
                tool=granted_tool,
                scope=normalized_scope,
                turn=pending.turn,
            )
            if not stored:
                # Nothing was stored (turn already gone) — the event must say
                # `once`, so the UI never claims a rule that does not exist.
                normalized_scope = DEFAULT_SCOPE
        if not pending.future.done():
            pending.future.set_result((normalized, by, normalized_scope))
        return PermissionOutcome(
            request_id=request_id,
            decision=normalized,
            by=by,
            scope=normalized_scope,
            tool=pending.tool,
        )

    async def wake_closed(
        self,
        request_id: str,
        *,
        decision: str = "deny",
        by: str = "system",
    ) -> bool:
        """Wake a waiter whose row a system sweep just closed (T930).

        Unlike :meth:`resolve`, this stores no grant and produces no event: the
        sweep already performed the conditional write and published on it
        (T927). This only delivers the stored outcome to a parked ``request()``
        so the tool call ends with the ledger's answer instead of waiting for
        its own timer or a bare cancellation. The read-back guard is the same as
        :meth:`resolve`: only a row that is really closed may wake a tool.
        """
        try:
            normalized = normalize_decision(decision)
        except ValueError:
            return False
        pending = self._pending.get(request_id)
        if pending is None or pending.future.done():
            return False
        if self.get_permission is not None:
            row = await self.get_permission(request_id)
            if row is None or row.get("status") == "pending":
                raise ResolveWithoutWrite(
                    f"permission {request_id} must be closed in the ledger before wake_closed()"
                )
        pending.future.set_result((normalized, by, DEFAULT_SCOPE))
        return True

    def cancel(self, request_id: str) -> bool:
        pending = self._pending.get(request_id)
        if pending is None or pending.future.done():
            return False
        pending.future.cancel()
        return True

    async def cancel_all(self) -> None:
        async with self._lock:
            pendings = list(self._pending.values())
        for pending in pendings:
            if not pending.future.done():
                pending.future.cancel()

    @property
    def pending_count(self) -> int:
        return len(self._pending)


__all__ = [
    "ALL_TOOLS",
    "CLIENT_DECIDERS",
    "DEFAULT_AUTO_ALLOW",
    "DEFAULT_SCOPE",
    "DEFAULT_TIMEOUT",
    "LOOP_SCOPE",
    "SCOPES",
    "PermissionManager",
    "PermissionOutcome",
    "normalize_decision",
    "normalize_scope",
]
