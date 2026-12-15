"""T804 — who may approve a guest's `ask` capability (contract §43.5).

A paired visitor is not the machine owner, so a capability the host set to
`ask` cannot be settled by the guest that tripped it. Before T804 an `ask` bit
was simply a refusal with `reason:"ask"`; this module turns it into a
**host-only approval queue**:

* ``policy.approval.mode = "deny"`` — an `ask` bit is a plain refusal: no
  ``permission.requested`` is published, nothing is queued (the pre-T804
  behaviour, kept as an operator opt-out).
* ``policy.approval.mode = "ask-host"`` (the shipped default) — the gate opens
  one request, publishes ``permission.requested`` **with `host_only: true`**,
  and refuses the guest with `reason:"ask"` plus the request id. Only the
  machine owner may resolve it; a guest that calls ``POST /api/permissions/{id}``
  gets ``403 host_only_approval`` and **the request stays pending**.
* a request nobody answers within ``policy.approval.timeout_s`` settles exactly
  like §21: ``{decision:"deny", by:"system", reason:"timeout"}``.

Two invariants the rest of the daemon relies on:

* **The queue never carries a credential.** A request is named by its own id;
  the guest that opened it is identified by the pairing entry's *stable id*
  (the same id message authors use, §44.2), never by `actor.code_id` (a
  digest) and never by a request body.
* **Time is injected.** ``bind_clock`` replaces the time source (the same seam
  `MediaTokenStore` uses), so timeout tests never sleep — CI cannot flake on a
  slow runner.

The store is in memory only: an approval that does not survive the daemon is
useless (the refused call is long gone), and §21's restart sweep owns the
runtime's own rows.
"""

from __future__ import annotations

import inspect
import logging
import secrets
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from nini_core.authors import author_matches

from nini_service import guest_policy as gp
from nini_service.guest_policy import is_guest
from nini_service.models import iso

log = logging.getLogger("nini_service.approvals")

MODE_DENY = "deny"
MODE_ASK_HOST = "ask-host"
MODES: tuple[str, ...] = (MODE_DENY, MODE_ASK_HOST)
#: The contract's reading of `ask` is "wait for the host" (§43.2), so that is
#: the shipped default; `deny` is the operator's opt-out.
DEFAULT_MODE = MODE_ASK_HOST
DEFAULT_TIMEOUT_S = 120.0
#: How many requests the ring keeps (pending ones are never evicted).
CAPACITY = 200


@dataclass
class ApprovalPolicy:
    """`policy.approval` — the host-owned knobs behind the queue."""

    mode: str = DEFAULT_MODE
    timeout_s: float = DEFAULT_TIMEOUT_S

    def __post_init__(self) -> None:
        self.mode = str(self.mode or "").strip().lower()
        if self.mode not in MODES:
            self.mode = DEFAULT_MODE
        try:
            timeout = float(self.timeout_s)
        except (TypeError, ValueError):
            timeout = DEFAULT_TIMEOUT_S
        self.timeout_s = timeout if timeout > 0 else DEFAULT_TIMEOUT_S

    @property
    def ask_host(self) -> bool:
        return self.mode == MODE_ASK_HOST

    def as_json(self) -> dict[str, Any]:
        return {"mode": self.mode, "timeout_s": self.timeout_s}


def requester_identity(state: Any, actor: Mapping[str, Any] | None) -> dict[str, Any]:
    """`{id, label, channel}` for a guest, resolved from the pairing store.

    The `id` is the pairing entry's stable id (never the digest). A guest whose
    code is unknown to the store keeps `id: None` — an id nobody can join back
    to a person is worse than none, and the event filter then fails closed.
    """
    code_id = (actor or {}).get("code_id") if is_guest(actor) else None
    pairing = getattr(getattr(state, "relay", None), "pairing", None)
    entry = pairing.entry_for(code_id) if pairing is not None and code_id else None
    return {
        "id": getattr(entry, "id", None) if entry is not None else None,
        "label": getattr(entry, "label", None) if entry is not None else None,
        "channel": (actor or {}).get("channel"),
    }


def session_from_path(path: str) -> str | None:
    """The session a refused route names, if it names one.

    `POST /api/sessions/{id}/prompt` → `{id}`; a route with no session (a file
    write, a PTY) answers `None`, and its request is listed without a session
    filter instead of being filed under a made-up id.
    """
    prefix = "/api/sessions/"
    if not path.startswith(prefix):
        return None
    rest = path[len(prefix) :]
    if not rest or rest.startswith(":"):
        return None
    candidate = rest.split("/", 1)[0]
    return candidate or None


# --------------------------------------------------------------------- T1028
#: Who may settle a **model-initiated** ask (`write` / `bash` / `edit` / an MCP
#: tool). T804's queue covers the gate doors (a route bit, a prompt, a PTY); it
#: cannot cover these, because the runtime creates that request from inside a
#: turn and T804 had no record of *which visitor opened the turn*. The rule this
#: adds is one sentence long:
#:
#:     the ask is host-only unless the daemon knows the host opened the turn.
#:
#: Deliberately **not** "if the tool is write/bash": a whitelist of dangerous
#: capability names is the shape T1017/T1015 were burned by — it silently misses
#: every capability added later, which is exactly the class of bug being fixed.
#: The initiator is read from the ledger (`permissions.author`, written by core
#: when the row is created), so it is one fact and it survives a second client
#: of the same database.
#:
#: T1109 — the same rule, for a ledger the daemon does not own. An adapter's
#: ``permission.requested`` is created in **the agent's** process, so there is no
#: local row to read; the pre-T1028 feature-detect then answered "no author" and
#: a granted visitor could sign off the ``write`` its own sentence caused, which
#: the agent executed on the host's disk. The question the gate asks is therefore
#: not "do I have a row" but "**can I name the initiator?**" — and an ask nobody
#: can attribute is the machine owner's to settle. Two honest ways to name it:
#:
#: * core's own ledger row (``attributed`` is implicit: the daemon wrote it, so
#:   ``{"kind": "unknown"}`` is a positive statement that no visitor opened it);
#: * an adapter that echoes the identity the daemon handed it on ``prompt``
#:   (``prompt.author``, T816/T847) back on its request (contract §25
#:   ``PermissionRequest.author``). ``RemoteRuntime`` marks those rows
#:   ``attributed: True``; an adapter that says nothing keeps ``False`` and its
#:   asks stay host-only, which is T1109's answer to "what about old adapters".


async def permission_row(state: Any, request_id: str) -> dict[str, Any] | None:
    """What the live runtime can say about `request_id`, or `None` when nothing.

    Three shapes reach this reader, and the caller must not conflate them:

    * core (`SqliteRuntime.permission_row`) — a real ledger row of *this*
      process, ``author`` included, no ``attributed`` key (implicitly true);
    * an adapter (`RemoteRuntime.permission_row`) — the announcement the agent
      pushed, with ``attributed`` saying whether the agent named the initiator;
    * a runtime that declares no reader at all — the in-memory stub, a third
      party embedder. It answers ``None`` and the caller fails closed.
    """
    runtime = getattr(state, "runtime", None)
    reader = getattr(runtime, "permission_row", None)
    if not callable(reader):
        return None
    try:
        row = reader(request_id)
        if inspect.isawaitable(row):
            row = await row
    except Exception:  # noqa: BLE001 - a ledger read must never 500 the gate
        log.exception("could not read permission %s", request_id)
        return None
    if not isinstance(row, Mapping):
        return None
    result = dict(row)
    if "attributed" not in result and getattr(runtime, "store", None) is not None:
        # T1121: the service's own core ledger (a runtime that owns a store) is
        # the daemon's own statement, so its row is attributed implicitly true
        # — the exact marker `nini_core.runtime.permission_row` should carry
        # explicitly (recorded as a core gap in the T1255 report). Every other
        # runtime that omits the key is treated fail-closed (see below).
        result["attributed"] = True
    return result


def initiated_by_guest(author: Any) -> bool:
    """True when the identity that initiated the ask is a paired visitor.

    The judgement is the initiator's *identity* (`authors` kind), nothing else. An
    unknown initiator answers `False`: an unattributed turn is the pre-v14/direct
    ``start()`` case, and treating it as a guest would silently revoke the
    ``permissions.approve`` a host granted to an admin visitor for dialogs that
    have nothing to do with them. The reverse question — "may a visitor settle an
    ask nobody attributed?" — is **not** answered here: it is answered by
    :func:`host_only_for_request` as a fail-closed branch, because the two cases
    live in different ledgers (see the T1109 note above).
    """
    return is_guest(author if isinstance(author, Mapping) else None)


async def host_only_for_request(
    state: Any, request_id: str | None
) -> tuple[str | None, dict[str, Any]] | None:
    """`(tool, author)` when this request is the machine owner's to settle.

    `None` means "a visitor may settle it": the daemon named the initiator and it
    was not a guest. Every other answer is host-only, including the two the
    pre-T1109 gate let through:

    * no row anywhere (the runtime keeps no ledger in this process, or the id is
      not one of ours) — nobody can say who asked;
    * a row whose transport cannot attribute it (an adapter announcing a dialog
      without echoing the turn's ``author``).

    Shared by the RPC gate and the REST route so the two doors cannot answer
    differently. ``author`` is ``{}`` when the request is host-only for want of an
    attribution: the callers only quote the *tool* back to the refused client.
    """
    if not request_id:
        return None
    row = await permission_row(state, request_id)
    if row is None:
        return None, {}
    tool = str(row.get("tool") or "") or None
    # T1121: a row that does not positively say "attributed" is fail-closed.
    # Adapters (`RemoteRuntime.permission_row`) and the in-memory stub state it
    # explicitly; core's own ledger is marked above (and, once core adds the
    # explicit key, this default is the only guard anyone needs).
    if not row.get("attributed", False):
        return tool, {}
    author = row.get("author")
    if not initiated_by_guest(author):
        return None
    return tool, dict(author)


# --------------------------------------------------------------------- T1124
#: Who may settle a **decision card** (the `question` tool). The family it
#: belongs to: T804 (who may settle a guest's `ask` bit), T1028 (`permissions
#: .author`), T1109 (an adapter that cannot attribute). T1124 is the third door:
#: a card asks *a person* to decide, and before this the answer route only asked
#: "may this actor see the session the card sits in?" — which is not the same
#: question at all. The echo bucket is a **shared** visitor area (T803: every
#: guest sees every echo session), so a card raised in a visitor's own turn was
#: answerable by any other visitor — the same "who decides for whom" defect,
#: with a smaller blast radius than an approval but the same rule behind it:
#:
#:     the card belongs to the initiator of the turn that asked; host-only when
#:     nobody can say who that was.
#:
#: Deliberately not "only the session owner": in the shared area the session's
#: owner is the *first* visitor to speak, and a second visitor's turn raises its
#: own card in a conversation that already belongs to someone else. Not "only a
#: host": that would make a visitor's question unanswerable and park their turn
#: on the 1800 s timeout. Not a role name either (T1017/T1015's lesson).
#:
#: The initiator is read from the ledger (`questions.author`, written by core
#: from the same `turn_author` that writes `permissions.author`), so the two
#: doors cannot drift: one fact, two ledgers.


async def question_row(state: Any, request_id: str) -> dict[str, Any] | None:
    """One stored card, `author` included (T1124), or `None` when nothing.

    Three shapes reach this reader, exactly like :func:`permission_row`:

    * core (`SqliteRuntime.question_row`) — the ledger row, `author` decoded to
      the `authors` wire shape (``{"kind": "unknown"}`` for a pre-v17 card);
    * a runtime that declares no reader (an adapter profile, a third-party
      embedder) — ``None``, and the caller fails closed;
    * a card that does not exist — also ``None``; the *route* has already
      answered 404 for that case, so this reader never has to tell them apart.
    """
    runtime = getattr(state, "runtime", None)
    reader = getattr(runtime, "question_row", None)
    if not callable(reader):
        return None
    try:
        row = reader(request_id)
        if inspect.isawaitable(row):
            row = await row
    except Exception:  # noqa: BLE001 - a ledger read must never 500 the answer
        log.exception("could not read question %s", request_id)
        return None
    return dict(row) if isinstance(row, Mapping) else None


def may_answer_question(
    row: Mapping[str, Any] | None,
    actor: Mapping[str, Any] | None,
    *,
    identity: str | None,
) -> bool:
    """May **this** caller answer the card `row`? (T1124, one sentence)

    * the machine owner may answer anything — it owns the machine, and nothing
      here restricts the host (T804's reading of `ask`, unchanged);
    * a visitor may answer only a card its **own** turn asked: the recorded
      `author` is a guest and its pairing id is this caller's (`identity`, the
      stable id `authors`/T804 already use — never the digest);
    * everything else is host-only: a card the host asked, a card whose author
      names no person (a code the pairing store no longer knows), and — T1109's
      lesson — a card nobody can attribute at all (no ledger, a pre-v17 row).

    Callers pass the *row*, so the answer is a function of the ledger. There is
    no second copy of "who asked this" anywhere in the service.
    """
    if not is_guest(actor):
        return True
    author = row.get("author") if isinstance(row, Mapping) else None
    if not initiated_by_guest(author):
        return False
    # T1137: a turn steered by several visitors carries every steering guest in
    # `author.authors` (the primary `id` is only the last one). Membership is a
    # set test — `author_matches` / `author_ids` — so each of them may answer,
    # not just the last steerer.
    return author_matches(author, identity)


@dataclass
class HostOnlyRequest:
    """One queued approval. `code_id` stays internal (see the module docstring)."""

    id: str
    code_id: str | None
    session: str | None
    capability: str
    title: str
    method: str | None
    path: str | None
    payload: dict[str, Any]
    requested_by_id: str | None
    requested_by_label: str | None
    channel: str | None
    created_at: float
    expires_at: float
    status: str = "pending"
    decision: str | None = None
    by: str | None = None
    reason: str | None = None
    resolved_by_source: str | None = None
    resolved_at: float | None = None

    def view(self) -> dict[str, Any]:
        """The wire/queue shape: no digest, no request body beyond the payload."""
        return {
            "id": self.id,
            "session": self.session,
            "capability": self.capability,
            "tool": self.capability,
            "title": self.title,
            "payload": dict(self.payload),
            "host_only": True,
            "status": self.status,
            "decision": self.decision,
            "by": self.by,
            "reason": self.reason,
            "resolved_by_source": self.resolved_by_source,
            "requested_by": {
                "id": self.requested_by_id,
                "label": self.requested_by_label,
                "channel": self.channel,
            },
            "created_at": _iso(self.created_at),
            "expires_at": _iso(self.expires_at),
            "resolved_at": _iso(self.resolved_at) if self.resolved_at is not None else None,
        }

    def event_data(self) -> dict[str, Any]:
        """`permission.requested` / `.resolved` data shared by both ends."""
        return {
            "host_only": True,
            "capability": self.capability,
            "requested_by": {
                "id": self.requested_by_id,
                "label": self.requested_by_label,
                "channel": self.channel,
            },
        }


Publisher = Callable[[str, str | None, dict[str, Any]], Awaitable[Any]]
AuditFn = Callable[[HostOnlyRequest, str, str], None]


def _iso(seconds: float) -> str:
    return iso(datetime.fromtimestamp(float(seconds), UTC))


class HostOnlyApprovals:
    """The in-memory host-only queue (see the module docstring)."""

    def __init__(self, policy: ApprovalPolicy | None = None, *, capacity: int = CAPACITY) -> None:
        self.policy = policy or ApprovalPolicy()
        self.capacity = capacity
        self._clock: Callable[[], float] = time.time
        self._publish: Publisher | None = None
        self._audit: AuditFn | None = None
        self._requests: dict[str, HostOnlyRequest] = {}
        #: One-shot allowances a host approval hands back to the gate.
        self._grants: list[tuple[str | None, str, str | None]] = []

    # -- wiring --------------------------------------------------------
    def bind_clock(self, clock: Callable[[], float]) -> None:
        """Replace the time source (a test's fake clock, never per request)."""
        self._clock = clock

    def bind_publisher(self, publish: Publisher) -> None:
        self._publish = publish

    def bind_audit(self, audit: AuditFn) -> None:
        self._audit = audit

    def now(self) -> float:
        return self._clock()

    # -- queue ---------------------------------------------------------
    def lookup(self, request_id: str | None) -> HostOnlyRequest | None:
        return self._requests.get(request_id or "")

    def pending(self, session: str | None = None) -> list[HostOnlyRequest]:
        return [
            request
            for request in self._requests.values()
            if request.status == "pending" and (session is None or request.session == session)
        ]

    def visible(
        self,
        state: Any,
        actor: Mapping[str, Any] | None,
        *,
        session: str | None = None,
    ) -> list[dict[str, Any]]:
        """The rows this caller may see (T804 rule ③).

        The host sees the whole queue; a guest sees **only the requests it
        opened** — another guest's queue is not a thing a visitor may read.
        """
        rows = [
            request
            for request in self._requests.values()
            if session is None or request.session == session
        ]
        if is_guest(actor):
            code_id = (actor or {}).get("code_id")
            rows = [request for request in rows if code_id and request.code_id == code_id]
        return [request.view() for request in rows]

    async def create(
        self,
        state: Any,
        actor: Mapping[str, Any] | None,
        capability: str,
        *,
        session: str | None = None,
        method: str | None = None,
        path: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> HostOnlyRequest | None:
        """Open (or return the still-pending twin of) one host-only request.

        Returns `None` when the policy mode is `deny`: the gate then answers a
        plain refusal and **no** ``permission.requested`` is published.
        """
        if not self.policy.ask_host:
            return None
        # Lazy sweep first: a queue nobody reads must not grow for ever, and a
        # pending row past its window must not swallow this new ask by dedupe.
        await self.expire_due()
        code_id = (actor or {}).get("code_id") if is_guest(actor) else None
        for existing in self.pending(session=session):
            if existing.code_id == code_id and existing.capability == capability:
                return existing
        identity = requester_identity(state, actor)
        created = self.now()
        label = identity["label"] or "访客"
        request = HostOnlyRequest(
            id=f"apv_{secrets.token_hex(8)}",
            code_id=code_id,
            session=session,
            capability=capability,
            title=f"{label} 请求：{capability}",
            method=method,
            path=path,
            payload=dict(payload or {}),
            requested_by_id=identity["id"],
            requested_by_label=identity["label"],
            channel=identity["channel"],
            created_at=created,
            expires_at=created + self.policy.timeout_s,
        )
        self._requests[request.id] = request
        self._prune()
        await self._emit(
            "permission.requested",
            session,
            {**request.event_data(), "request": request.view(), "action": capability},
        )
        return request

    async def resolve(
        self,
        request_id: str,
        decision: str,
        by: str,
        *,
        channel: str | None = None,
        source: str | None = None,
    ) -> HostOnlyRequest | None:
        """Settle one request (idempotent); a timed-out row settles as deny.

        `channel` is the **resolving** channel when the client names one; the
        triggering channel is kept on the request and echoed either way (§T804
        rule ④ names the trigger, so that is what the audit/event carries).
        """
        request = self.lookup(request_id)
        if request is None:
            return None
        await self.expire_due()
        if request.status == "resolved":
            return request
        self._settle(request, decision, by=by, reason=None, source=source)
        if decision == "allow" and request.code_id:
            self._grants.append((request.code_id, request.capability, request.session))
        await self._announce_resolved(request)
        return request

    async def expire_due(self) -> list[HostOnlyRequest]:
        """Settle every request past `timeout_s` as §21's system deny."""
        now = self.now()
        expired = [
            request
            for request in self._requests.values()
            if request.status == "pending" and request.expires_at <= now
        ]
        for request in expired:
            self._settle(request, "deny", by="system", reason="timeout")
            await self._announce_resolved(request)
        return expired

    def consume_grant(self, code_id: str | None, capability: str, session: str | None) -> bool:
        """Burn one host approval for exactly this actor + bit (+ session).

        A grant is consumed by the gate **instead of** opening a second request:
        the host said yes once, and the next identical call is what that yes was
        for. A request without a session grants the bit wherever the guest
        triggers it next.
        """
        for index, (grant_code, grant_cap, grant_session) in enumerate(self._grants):
            if grant_code != code_id or grant_cap != capability:
                continue
            if grant_session is not None and grant_session != session:
                continue
            self._grants.pop(index)
            return True
        return False

    # -- internals -----------------------------------------------------
    def _settle(
        self,
        request: HostOnlyRequest,
        decision: str,
        *,
        by: str,
        reason: str | None,
        source: str | None = None,
    ) -> None:
        request.status = "resolved"
        request.decision = decision
        request.by = by
        request.reason = reason
        request.resolved_by_source = source
        # T1030: `resolved_at` is the **settle** moment (lazy sweep, so possibly
        # later than the deadline); `expires_at` is the deadline. UI/audit must
        # display `expires_at` for "expired at" and never read `resolved_at` as one.
        request.resolved_at = self.now()

    async def _announce_resolved(self, request: HostOnlyRequest) -> None:
        data = {
            **request.event_data(),
            "request_id": request.id,
            "decision": request.decision,
            "by": request.by,
            # §T804 rule ④: the audit trail names the channel that *triggered*
            # the request, so "who asked, through which pipe" stays joinable.
            "channel": request.channel,
        }
        if request.reason is not None:
            data["reason"] = request.reason
        if request.resolved_by_source is not None:
            data["source"] = request.resolved_by_source
        if request.decision == "allow":
            # T1029: an approval releases the *next* attempt (there is no waiter
            # in this queue for the call that was already refused). Say so on
            # the event so a client can tell the visitor "approved — re-run it"
            # instead of leaving them wondering whether the click did anything.
            data["retry"] = True
            data["message"] = "已批准，可重试"
            data["message_en"] = "Approved — retry the action"
        await self._emit("permission.resolved", request.session, data)
        if self._audit is not None:
            self._audit(request, request.decision or "deny", request.by or "system")

    async def _emit(self, type_: str, session: str | None, data: dict[str, Any]) -> None:
        if self._publish is None:
            return
        result = self._publish(type_, session, data)
        if hasattr(result, "__await__"):
            await result  # type: ignore[misc]

    def _prune(self) -> None:
        """Drop the oldest **settled** rows; a pending request is never evicted."""
        if len(self._requests) <= self.capacity:
            return
        for request_id in list(self._requests):
            if len(self._requests) <= self.capacity:
                break
            if self._requests[request_id].status == "resolved":
                self._requests.pop(request_id, None)


async def pending_permission_view(state: Any, row: Mapping[str, Any]) -> dict[str, Any]:
    """One runtime pending approval row, tagged with its service-derived host_only.

    The read route (`GET /api/permissions`, T929) asks the same T1028 judgement
    the two resolving doors ask — kept here so there is still one implementation
    of "is this the host's to settle".
    """
    request_id = row.get("id")
    initiated = await host_only_for_request(
        state, request_id if isinstance(request_id, str) else None
    )
    return {**dict(row), "host_only": initiated is not None}


async def gate_decision(
    state: Any,
    actor: Mapping[str, Any] | None,
    capability: str,
    *,
    session: str | None = None,
    method: str | None = None,
    path: str | None = None,
) -> tuple[str, str | None]:
    """What a guest's `ask` bit means for one call: allow / refuse-reason / id.

    Shared by the REST gate (`rpc._guest_gate`) and the socket paths (prompt,
    PTY) so "the host said yes once" and "the host is being asked" answer the
    same way on every door. Returns `(reason, approval_id)`; `allow` is only
    ever produced by consuming a one-shot grant.
    """
    approvals = getattr(state, "approvals", None)
    if approvals is None:
        return MODE_DENY, None
    code_id = (actor or {}).get("code_id")
    if approvals.consume_grant(code_id, capability, session):
        return "allow", None
    request = await approvals.create(
        state,
        actor,
        capability,
        session=session,
        method=method,
        path=path,
    )
    if request is not None:
        return "ask", request.id
    return MODE_DENY, None


async def tools_decision(
    state: Any,
    actor: Mapping[str, Any] | None,
    session_id: str,
    *,
    method: str | None = None,
    path: str | None = None,
) -> tuple[str, str | None]:
    """What `agents.tools` says about one guest prompt (T1141), like `gate_decision`.

    Shared by the REST gate (`rpc._guest_gate`) and the socket prompt frame
    (`ws._prompt`), because the socket is a prompt door too: a bit enforced on
    only one of them is not enforced.

    The verdict is the **session's engine**, never the route or the body that
    created the session, and an engine that cannot be read is treated as
    tool-capable (fail closed). Returns `(allow | deny | ask, approval_id)` —
    the caller renders its own 403 shape, exactly as it does for
    `sessions.prompt`.
    """
    engine = await session_engine(state, session_id)
    for capability in gp.session_tool_capabilities(engine):
        policy = getattr(state, "guest_policy", None)
        code_id = (actor or {}).get("code_id")
        decision = policy.state(capability, code_id) if policy is not None else gp.DENY
        if decision == gp.ALLOW:
            continue
        if decision == gp.ASK:
            return await gate_decision(
                state,
                actor,
                capability,
                session=session_id,
                method=method,
                path=path,
            )
        return decision, None
    return gp.ALLOW, None


async def session_engine(state: Any, session_id: str) -> str | None:
    """`engine` of one session row, or `None` when no source can say (T1141).

    `None` is not "no engine": it is "this row did not say", which
    `guest_policy.session_tool_capabilities` treats as tool-capable.
    """
    runtime = getattr(state, "runtime", None)
    getter = getattr(runtime, "get_session", None)
    if not callable(getter):
        return None
    try:
        row = await getter(session_id)
    except (LookupError, KeyError):
        return None
    except Exception:  # noqa: BLE001 - an unreadable engine must not open the gate
        log.warning("session engine probe failed", exc_info=True)
        return None
    return gp.engine_of(row)


__all__ = [
    "CAPACITY",
    "DEFAULT_MODE",
    "DEFAULT_TIMEOUT_S",
    "MODE_ASK_HOST",
    "MODE_DENY",
    "MODES",
    "ApprovalPolicy",
    "HostOnlyApprovals",
    "HostOnlyRequest",
    "gate_decision",
    "host_only_for_request",
    "initiated_by_guest",
    "may_answer_question",
    "pending_permission_view",
    "permission_row",
    "question_row",
    "requester_identity",
    "session_engine",
    "session_from_path",
    "tools_decision",
]
