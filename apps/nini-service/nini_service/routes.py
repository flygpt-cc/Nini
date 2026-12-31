"""REST surface for the daemon (contract §3, v1.1 §11)."""

from __future__ import annotations

import asyncio
import functools
import inspect
import logging
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import StreamingResponse
from nini_adapter.errors import SessionJobsUnsupported
from nini_adapter.signature import can_pass, note_drop, will_handle
from nini_adapter.signature import params as signature_params
from nini_core import settle_conditionally
from nini_core.authors import author_matches
from nini_core.errors import QuestionNotFound
from nini_core.roots import RootNotAllowed, real_path
from nini_protocol import PROTOCOL_VERSION
from pydantic import BaseModel, Field

from nini_service import __version__
from nini_service import approvals as approvals_mod
from nini_service import guest_policy as gp
from nini_service import usage as usage_mod
from nini_service.agents_api import AGENTS_MANAGE_CAPABILITY, agents_manage_supported
from nini_service.approvals import host_only_for_request
from nini_service.echo_area import echo_host
from nini_service.errors import ApiError, bad_request, forbidden, not_found, unprocessable
from nini_service.files import (
    RAW_CACHE_CONTROL,
    FileService,
    RangeNotSatisfiable,
    parse_byte_range,
)
from nini_service.insights_api import INSIGHTS_CONTEXT, INSIGHTS_MODEL, insights_available
from nini_service.media_token import MediaGrant, normalize_prefix
from nini_service.models import (
    ECHO_ENGINE,
    ECHO_PROJECT_ID,
    NINI_ENGINE,
    Message,
    Session,
    dump,
    iso,
    mask_model_name,
    mask_model_pair,
    now,
    parse_ts,
    session_wire,
)
from nini_service.paging import InvalidCursor, decode_before, encode_session_cursor
from nini_service.pairing_store import is_entry_id, iso_utc
from nini_service.redaction import sanitize_text
from nini_service.relay import RelayError, RelayOffline
from nini_service.restart_api import RESTART_CAPABILITY, restart_info
from nini_service.runtime_stub import Runtime
from nini_service.scope import scope_of
from nini_service.search_api import search_capabilities, search_status
from nini_service.skills_api import skills_observation
from nini_service.turn_state import turn_closing, turn_state
from nini_service.usage_api import USAGE_STATS, usage_stats_available

log = logging.getLogger("nini_service.routes")


def _pairing_admin_gate(request: Request) -> None:
    """T897: one role gate for every REST route that `ADMIN_ONLY_RULES` names.

    The RPC layer (`rpc._guest_gate`) already enforces `guest_policy.
    ADMIN_ONLY_RULES` before the capability map; this router-level dependency
    enforces the *same table* for every REST hit, so a route cannot be
    protected in one layer and not the other, and adding a route never means
    editing a second hard-coded list. Non-admin paths take one regex miss.
    """
    if gp.is_admin_only(request.method, request.url.path):
        _require_pairing_admin(request)


router = APIRouter(prefix="/api", dependencies=[Depends(_pairing_admin_gate)])

# Idempotency keys are opaque to the server; they only have to fit a DB column
# and not be empty. 200 chars is enough for a UUID/ULID and rejects junk early.
CLIENT_REQUEST_ID_MAX = 200
# Contract §35: a session title is `strip()`ed to 1..200 characters. Mirrors
# `nini_core.runtime.SESSION_TITLE_MAX`; the route is the one that turns a
# violation into the documented `422 invalid_title`.
SESSION_TITLE_MAX = 200


def answers_a_waiter(handler):
    """Run one HTTP handler under the **request's** write budget (T1104).

    Applies contract §52: the writes a handler performs *before it answers* are
    synchronous with the response, so a neighbour holding the sqlite write lock
    must cost this client one busy window, not a turn's twelve (~63 s). The
    store raises `StoreBusy` when that window is gone and `errors.install_error_
    handlers` turns it into `503 {"code": "store_busy", …}` — the client is told
    to retry instead of staring at a spinner.

    Wrapped rather than repeated, because the budget is a property of *who is
    waiting*: one scope per route, `REQUEST_WRITE_BUDGET` defined once. The turn
    a handler starts resets to the turn budget itself (`Agent.start`), so this
    decorator never shortens a turn's patience.
    """
    from nini_core.store import REQUEST_WRITE_BUDGET, write_budget_scope

    @functools.wraps(handler)
    async def wrapper(*args, **kwargs):
        with write_budget_scope(REQUEST_WRITE_BUDGET):
            return await handler(*args, **kwargs)

    return wrapper


# --------------------------------------------------------------------- payloads
class CreateSessionIn(BaseModel):
    title: str | None = None
    cwd: str | None = None
    model: str | None = None
    # ADR-0006: bind the new session to a configured agent. Omitted => the
    # router's `default` (single-agent runtimes keep the pre-multi-agent path).
    agent: str | None = None
    # Phase C: file the new session under a project. A project **id** or an
    # absolute path, resolved exactly like `GET /api/sessions?project=`
    # (id first, then `realpath` path). Omitted => the pre-Phase-C request:
    # `cwd` (or the daemon workspace) decides the row, byte-for-byte unchanged.
    project: str | None = None


class PatchSessionIn(BaseModel):
    """Body of ``PATCH /api/sessions/{id}`` (contract §35 + R2.2).

    ``title``, ``cwd`` and ``model`` are all optional, but **at least one** must
    be present (``422 invalid_patch`` otherwise). Unknown keys are ignored and the
    values are validated (strip → 1..200; cwd → the writable root set; model →
    the routing catalogue) by the route, not by pydantic, to keep the documented
    ``422 invalid_title`` / ``403 root_not_allowed`` / ``422 invalid_model_ref`` /
    ``422 model_not_found`` codes. None of them may become a back door for
    `updated_at` / `pinned_at` / `status`.

    ``model`` points the session's **future** turns at another catalogue model —
    the same "affects later turns only" semantics as ``cwd``.
    """

    title: str | None = None
    cwd: str | None = None
    model: str | None = None
    # T812: host-only rebinding. `"nini"` returns the session to the built-in
    # engine (model = explicit `model` or the runtime default, validated);
    # `"echo"` is 400; any configured id binds that agent (its own model, so a
    # `model` beside it is 422 model_not_applicable).
    agent: str | None = None
    # T812: move the session under a project (id or absolute path). A guest
    # needs `projects.select` (rpc gate); `"echo"` is 400 — it is storage-only.
    project: str | None = None


class CompactIn(BaseModel):
    """Body of ``POST /api/sessions/{id}/compact`` (2026-12-08).

    ``keep`` = how many of the newest *request units* stay verbatim. It is
    clamped to ``2..40`` by the route (a client asking for 0 would summarise the
    whole transcript with no verbatim tail; 10 000 would spend a model call to
    save nothing). ``None`` means the engine default (6).
    """

    keep: int | None = Field(default=None, ge=0)


class PromptIn(BaseModel):
    text: str = Field(min_length=0)
    attachments: list[dict[str, Any]] | None = None
    # Retry-safe prompt (see docs/API.md "Idempotency and deduplication"):
    # same session + same id within 24 h returns the first message_id and never
    # creates a second user message. `Idempotency-Key` header works too.
    client_request_id: str | None = Field(default=None, max_length=CLIENT_REQUEST_ID_MAX)
    # Contract §28: when a turn is already running, `queue=true` puts this prompt
    # in the session FIFO (202 + queue_id) instead of answering 409. Absent/false
    # keeps the old busy behaviour byte-for-byte.
    queue: bool = False
    # §28: only meaningful with `queue=true` while busy — insert at the head so
    # it runs right after the current turn instead of at the tail.
    priority: bool = False
    # Contract §36 / ADR-0007: mid-turn delivery. `None` (the default) keeps the
    # pre-§36 behaviour byte for byte — `queue`/`priority` above stay the whole
    # story and an old client cannot tell the difference.
    #
    # An explicit value switches to the new dimension, and then **`delivery`
    # wins**: `queue`/`priority` in the same body are ignored rather than
    # rejected (`delivery="queue"` is the same request as `queue=true`), so a
    # client may keep sending both while it migrates. An unknown string is a
    # pydantic 422 *before* the session is touched: no message row, no turn.
    delivery: Literal["auto", "queue", "steer", "break"] | None = None


class PermissionIn(BaseModel):
    """Body of ``POST /api/permissions/{id}`` (contract §21 + §23).

    ``scope`` is optional (default ``once``); an unknown value is rejected with
    422 by pydantic before the runtime sees it.

    ``source`` (T815) is typed ``str`` on purpose, like ``QuestionAnswerIn.reason``
    (T806): only ``user`` / ``auto`` / ``yes`` is a caller's to send, and anything
    else has to be the documented ``400 bad_source`` instead of a 422 naming a
    pydantic type.  It is optional, so the pre-T815 body (``decision`` + ``by`` +
    ``scope``/``tool``) stays valid and an old client defaults to ``user``.
    """

    decision: Literal["allow", "deny"]
    by: Literal["cli", "web", "mobile"] = "cli"
    scope: Literal["once", "turn", "session"] = "once"
    tool: str | None = Field(default=None, max_length=200)
    source: str | None = None


class QuestionAnswerIn(BaseModel):
    """Body of ``POST /api/questions/{id}`` (contract §40).

    ``answers`` is typed ``Any`` on purpose: a bad *shape* is the documented
    ``400 bad_answers`` (a fixable request), not pydantic's generic 422. ``by``
    is restricted to the three connected clients — ``system`` is not something a
    caller may claim.

    ``reason`` (T806) is typed ``str`` for the same reason: only
    ``"no_channel"`` is a caller's to send, and anything else has to be the
    documented ``400 bad_reason`` instead of a 422 naming a pydantic type. It is
    optional, so the pre-T806 body (``answers`` + ``by``) stays valid and a build
    of this daemon never refuses an old client.
    """

    answers: Any = None
    by: Literal["cli", "web", "mobile"] = "cli"
    reason: str | None = None


class WriteFileIn(BaseModel):
    path: str
    content: str
    expected_hash: str | None = None


class PtyIn(BaseModel):
    cwd: str | None = None
    session: str | None = None
    cols: int = 80
    rows: int = 24


class StartLoopIn(BaseModel):
    """Body of ``POST /api/sessions/{session_id}/loop`` (supervised loop mode).

    The route validates the shapes it can name (non-empty ``goal``, ``budgets``
    is an object of known numeric keys) and lets the core controller decide the
    rest. ``acknowledged`` is deliberately ``None``-defaulted, not ``False``: the
    engine refuses unless it is exactly ``True``, and this route must not help a
    client that forgot the field.
    """

    goal: str | None = None
    # `Any` on purpose: a list/string here is a 422 `bad_request` from
    # `_loop_budgets`, not pydantic's generic `validation_error`.
    budgets: Any = None
    acknowledged: bool | None = None


class StopLoopIn(BaseModel):
    """Body of ``DELETE /api/sessions/{session_id}/loop`` (optional)."""

    reason: str | None = Field(default=None, max_length=200)


class PatchLoopIn(BaseModel):
    """Body of ``PATCH /api/sessions/{session_id}/loop``.

    ``action`` is a plain string on purpose: an unknown value must answer the
    documented ``422 bad_request`` from the route, not pydantic's generic
    ``validation_error`` (the client switches on ``code``).
    """

    action: str = ""


class ShellJobIn(BaseModel):
    """Body of ``POST /api/shell/jobs`` — a background command.

    `session` is optional and only used for *routing* (the TUI shows the job's
    lines in that conversation); a job is not owned by the session and survives
    `DELETE /api/sessions/{id}`, exactly like a PTY (§30's TODO).
    """

    command: str
    cwd: str | None = None
    session: str | None = None
    # 0 = run until it exits or the daemon does. Anything else is a hard cap.
    timeout: float = Field(default=0.0, ge=0, le=86_400)


class ImportIn(BaseModel):
    """Body of ``POST /api/import/opencode`` (docs/IMPORT_OPENCODE.md §5)."""

    dry_run: bool = False
    # Contract §33: repair parent_id/kind/label of already-imported rows only.
    relink: bool = False
    # `YYYY-MM-DD` (CLI) or an ISO timestamp; parsed by `parse_since`.
    since: str | None = None
    session_ids: list[str] | None = None
    include_config: bool = True


class AdoptSessionIn(BaseModel):
    """Body of ``POST /api/agents/{id}/sessions/adopt`` (alias: ``…/import``).

    ``id`` is the agent's own session id (reused verbatim as the Nini id, so a
    retry targets the same row); ``title`` optionally renames it once adopted.
    Adopting continues the agent's thread — nothing is copied.
    """

    id: str = Field(min_length=1)
    title: str | None = Field(default=None, max_length=SESSION_TITLE_MAX)


# --------------------------------------------------------------------- helpers
def runtime_of(request: Request) -> Runtime:
    return request.app.state.runtime


def _actor_of(request: Request) -> dict[str, Any] | None:
    """The rpc actor (`scope["state"]["actor"]`); a real HTTP peer is the host."""
    return getattr(request.state, "actor", None)


def message_author(state: Any, actor: dict[str, Any] | None) -> dict[str, Any]:
    """The **public** identity to stamp on a message this actor writes (T816).

    One implementation for both prompt entry points (REST and the WS shortcut),
    because "who is this" must have exactly one answer. The host is ``host`` and
    nothing else. A guest is its pairing entry's stable `id` + current `label`;
    when the pairing store has no entry for the digest (a test actor, a code
    minted by a relay we no longer know) the kind is still `guest` but no id is
    invented — an id that cannot be joined back to a pairing is worse than none.

    The digest itself (`actor.code_id`) never leaves this function: it is a
    credential and a strategy key, not a name.
    """
    if gp.is_host_access(actor):
        return {"kind": "host"}
    code_id = (actor or {}).get("code_id")
    pairing = getattr(getattr(state, "relay", None), "pairing", None)
    entry = pairing.entry_for(code_id) if pairing is not None else None
    if entry is None or not entry.id:
        return {"kind": "guest"}
    return {"kind": "guest", "id": entry.id, "label": entry.label}


def _actor_can(request: Request, capability: str) -> bool:
    """True when the actor may use `capability` (the host always may).

    Used for the T812 binding decision, not for the route gate: a guest without
    `agents.use` is not refused, it falls back to echo (that is the whole point
    of the fallback). The rpc gate has already refused the request when create
    itself is denied.
    """
    actor = _actor_of(request)
    if gp.is_host_access(actor):
        return True
    policy = getattr(request.app.state, "guest_policy", None)
    if policy is None:
        return False
    return policy.state(capability, (actor or {}).get("code_id")) == gp.ALLOW


#: Policy bits whose capability depends on a daemon feature (T865).
#:
#: `effective` answers "what can **this caller** actually use **here**, right
#: now": policy allow AND this daemon serves the thing. Most policy bits are
#: backed by routes the daemon always mounts (sessions, files, git, settings…)
#: and need no entry. The conditional ones name the `/api/info.capabilities`
#: feature bit their routes probe — the same predicate the route itself checks,
#: not a second guess. A policy bit missing from this map is always served.
EFFECTIVE_DAEMON_GATES: dict[str, str] = {
    "pty.open": "pty",
    "shell.jobs": "shell.background",
    "projects.list": "projects.list",
    "media.generate": "media.generate",
    "questions.answer": "questions",
    "agents.manage": "agents.manage",
    "pairing.manage": "relay.pairings",
    "restart": RESTART_CAPABILITY,
    "insights.read": INSIGHTS_CONTEXT,
    "imports.run": "import.opencode",
    "workspaces.manage": "workspaces",
    "mcp.manage": "mcp",
    "guest.policy": "guest.policy",
}


def _effective_policy(request: Request, daemon_capabilities: list[str]) -> dict[str, Any]:
    """**This** caller's effective capability bits (contract §48, T834/T865).

    `/api/info.capabilities` answers "what can this *daemon* serve" (a feature
    bit list, identical for every caller). It cannot answer "may **I** create a
    session", which is what a client needs before it renders a disabled button —
    and `/api/policy/**` is host-only, so a guest had no way to ask. This is the
    one additive answer: the bits resolved for the actor this request already
    carries (`rpc.handle_rpc` → `scope["state"]["actor"]`), plus the tier they
    came from.

    T865: `effective` is `policy ∩ daemon_capabilities` — a bit appears only when
    the policy allows it **and** this daemon really serves it (e.g. `pty.open`
    needs the `pty` feature bit; `shell.jobs` needs `shell.background`). Policy
    is one axis, capability is another, and a client should not have to intersect
    them itself (that is how a host was told it could open a PTY on a daemon
    that answers 501). `source` is unchanged.

    The machine owner is not policy-gated, but the daemon-capability half still
    applies: `host` gets the whole matrix **minus** bits this daemon cannot
    serve. A guest gets the three-tier resolution (`code > user > default`),
    **allow-only** because the gate refuses `ask` exactly like `deny`
    (`rpc._guest_gate`). Nothing here names another pairing: the answer is bit
    names and one of four tier words.
    """
    served = set(daemon_capabilities)
    actor = _actor_of(request)
    if gp.is_host_access(actor):
        capabilities = [
            cap
            for cap in gp.CAPABILITIES
            if (gate := EFFECTIVE_DAEMON_GATES.get(cap)) is None or gate in served
        ]
        return {"capabilities": capabilities, "source": "host"}
    policy = getattr(request.app.state, "guest_policy", None)
    if policy is None:
        # No policy object at all: fail closed (the gate refuses everything
        # except what `info.read` already allowed us to answer with).
        return {"capabilities": [], "source": "default"}
    code_id = (actor or {}).get("code_id")
    snapshot = policy.snapshot(code_id)
    snapshot["capabilities"] = [
        cap
        for cap in snapshot["capabilities"]
        if (gate := EFFECTIVE_DAEMON_GATES.get(cap)) is None or gate in served
    ]
    return snapshot


def _invalid_agent(message: str) -> ApiError:
    return ApiError(400, "invalid_agent", message)


def _model_not_applicable(engine: str) -> ApiError:
    return ApiError(
        422,
        "model_not_applicable",
        f"该 agent 的模型由 agent 自己管理，不能在这里指定 (engine={engine!r})",
    )


async def _session_or_404(request: Request, session_id: str) -> Any:
    """The session, or 404 — **including** one another actor may not see (T803).

    The single row-level gate: a guest asking for a session outside its scope
    gets the same `404 unknown session` an unknown id gets (403 would confirm
    the id exists). The host path is unchanged: no scope lookup, one
    `runtime.get_session` call, the same error body.
    """
    return await scope_of(request).get_or_404(session_id)


def _field_of(row: Any, name: str) -> Any:
    """One field of a stored dict row or of a model object, or `None`."""
    if isinstance(row, Mapping):
        return row.get(name)
    return getattr(row, name, None)


def _is_subagent(session: Any) -> bool:
    """True when *session* is a read-only subagent (contract §33).

    ``kind`` is derived from ``parent_id`` (a session with a parent is a
    subagent), so either signal is enough; a Mapping (a raw wire row) and a
    model object are both accepted.
    """
    if isinstance(session, Mapping):
        parent_id, kind = session.get("parent_id"), session.get("kind")
    else:
        parent_id, kind = getattr(session, "parent_id", None), getattr(session, "kind", None)
    return bool(parent_id) or str(kind or "") == "subagent"


SNAPSHOT_LIMIT = 1000
#: T1157: how long `call_prompt` waits out a turn-closing tail before retrying
#: once (the measured tail is ~20-40 ms; 1 s is a hard ceiling, not a normal wait).
TURN_CLOSING_WAIT_S = 1.0
TURN_CLOSING_POLL_S = 0.005
# How much history one read may pull. One row *past* the serving window is what
# makes truncation provable instead of a guess: asking for 1001 tells "this
# session has exactly 1000 messages" (1000 rows back) apart from "the window is
# the first 1000 of ≥1001" (1001 rows back). Without that extra row both reads
# answer 1000 and the route had no way not to claim the history was complete.
HISTORY_READ_LIMIT = SNAPSHOT_LIMIT + 1
# History paging (`GET /sessions/{id}/messages`). A caller that omits `limit`
# keeps the pre-pagination default (200 messages, the old behaviour); a caller
# that pages asks for its own page size, capped at the same window the snapshot
# can serve.
MESSAGES_DEFAULT_LIMIT = 200
MESSAGE_PAGE_MAX = 1000


def _message_window(messages: list[Message]) -> tuple[list[Message], int]:
    """Split one history read into the serving window and what it dropped.

    Returns ``(window, dropped)``: the last `SNAPSHOT_LIMIT` messages, oldest
    first, and how many older rows this *read* handed back but this response will
    not carry. `dropped` is the window's 0-based offset inside the read, so the
    routes number the window ``seq = dropped + index + 1`` — one numbering scale
    shared by `/snapshot` and `/messages` (a cursor from one resumes in the
    other), and never `1` when the read itself was truncated.

    `dropped > 0` therefore means "this response is not the whole history", which
    is exactly what the additive `truncated` field reports.
    """
    if len(messages) > SNAPSHOT_LIMIT:
        return list(messages[-SNAPSHOT_LIMIT:]), len(messages) - SNAPSHOT_LIMIT
    return list(messages), 0


def _page_cursor(messages: list[Message], before: str | int | None, base: int = 0) -> int:
    """Index of the page boundary for `before` (`<seq>` or `<message_id>`).

    `seq` is the 1-based ordinal this route hands out (see `_paged`); it starts at
    ``base + 1`` for a truncated read, so a numeric cursor is shifted back by
    `base` before it is used as a list index. An unknown or out-of-window cursor
    yields an empty/clamped page rather than a 422: a client that kept a cursor
    across a session rewrite should stop, not crash.
    """
    if before is None or before == "":
        return len(messages)
    token = str(before).strip()
    if token.isdigit():
        return max(0, min(int(token) - 1 - base, len(messages)))
    for index, message in enumerate(messages):
        if message.id == token:
            return index
    return 0


def _paged(
    messages: list[Message],
    limit: int,
    before: str | int | None = None,
    *,
    base: int = 0,
    truncated: bool = False,
) -> tuple[list[Message], bool, int | None, int]:
    """Slice an ascending window into one page.

    Returns `(page, has_more, oldest_seq, start)`. `oldest_seq` is the seq of the
    first item in the page (``base + start + 1``), `None` for an empty page.

    `has_more` says whether *older* messages are reachable: either more rows are
    left inside the window (`start > 0`), or the page already reaches the window's
    head while the read itself was `truncated` — older messages exist, this route
    just cannot reach them. An empty page is always `has_more=False`, so "load
    older" cannot spin on a dead cursor.
    """
    end = _page_cursor(messages, before, base)
    start = max(0, end - limit)
    page = messages[start:end]
    has_more = start > 0 or (truncated and bool(page) and start == 0)
    oldest_seq = base + start + 1 if page else None
    return page, has_more, oldest_seq, start


def _dump_page_item(message: Message, seq: int) -> dict[str, Any]:
    """Message payload plus its window `seq` (the paging cursor clients echo back)."""
    payload = dump(message)
    payload["seq"] = seq
    return payload


def _as_messages(items: Any) -> list[Message]:
    """Coerce a runtime's message rows (models or wire dicts) to `Message`."""
    return [
        item if isinstance(item, Message) else Message.model_validate(_as_dict(item))
        for item in items or []
    ]


def _accepts_before(func: Any) -> bool:
    """True when `list_messages` names a `before` cursor of its own.

    A bare ``**kwargs`` is deliberately *not* enough (:func:`will_handle`, not
    :func:`can_pass`). A proxy that swallows the cursor and answers with the newest
    window still looks successful, and the route would then serve a page the
    runtime never sliced — the very "silently truncated" failure this paging
    exists to stop. An undeclared cursor is treated as absent, so the answer says
    `truncated` instead of guessing.
    """
    # T1026: commitment — the cursor is a promise the runtime must name.
    return will_handle(func, "before")


async def _forwarded_page(
    runtime: Runtime, session_id: str, page_limit: int, before: str | None
) -> dict[str, Any] | None:
    """One page taken straight from a runtime that owns the `before` cursor.

    Such a runtime answers `{items, has_more, oldest_seq}` (the ACP
    `messages.list` shape), so its own numbering is authoritative and there is
    nothing left to window or renumber: every message of the session is
    reachable, which is why this page is never `truncated` (unless the runtime
    itself says so — e.g. an agent whose transcript cache dropped its head).

    `None` means "no cursor support here" (no `before` at all, a bare list, or a
    mapping without the paging keys) and the caller falls back to the local
    window.
    """
    fn = runtime.list_messages
    if not _accepts_before(fn):
        return None
    kwargs: dict[str, Any] = {"limit": page_limit}
    if before not in (None, ""):
        kwargs["before"] = before
    raw = await fn(session_id, **kwargs)  # type: ignore[call-arg]
    if not isinstance(raw, Mapping):
        return None
    if not {"items", "has_more", "oldest_seq"} <= set(raw):
        return None
    items = _as_messages(raw.get("items"))
    oldest = raw.get("oldest_seq")
    if items and not isinstance(oldest, int):
        return None  # rows without their seq: no cursor to hand back, don't guess
    start = (int(oldest) - 1) if isinstance(oldest, int) else 0
    return {
        "items": [
            _dump_page_item(message, start + index + 1) for index, message in enumerate(items)
        ],
        "has_more": bool(raw.get("has_more")),
        "oldest_seq": int(oldest) if isinstance(oldest, int) else None,
        "truncated": bool(raw.get("truncated", False)),
    }


async def _window_page(
    runtime: Runtime, session_id: str, page_limit: int, before: str | None
) -> dict[str, Any] | None:
    """One page sliced off the store by a runtime that can do it (T1220).

    Core answers `history_page`: the same window semantics and seq scale as
    this route's local `_message_window` + `_paged`, but it reads the count and
    the page slice only — a 50-message cold open no longer materializes the
    1000-row serving window. `None` means the runtime has no such hook (the
    in-repo stub, adapter v1) and the caller falls back to reading the window.
    """
    hook = getattr(runtime, "history_page", None)
    if not callable(hook):
        return None
    raw = await hook(session_id, limit=page_limit, before=before, window=SNAPSHOT_LIMIT)
    if not isinstance(raw, Mapping):
        return None
    if not {"items", "has_more", "oldest_seq", "truncated"} <= set(raw):
        return None
    items = _as_messages(raw.get("items"))
    oldest = raw.get("oldest_seq")
    if items and not isinstance(oldest, int):
        return None  # rows without their seq: no cursor to hand back, don't guess
    start = (int(oldest) - 1) if isinstance(oldest, int) else 0
    return {
        "items": [
            _dump_page_item(message, start + index + 1) for index, message in enumerate(items)
        ],
        "has_more": bool(raw.get("has_more")),
        "oldest_seq": int(oldest) if isinstance(oldest, int) else None,
        "truncated": bool(raw.get("truncated")),
    }


async def _history_page(
    runtime: Runtime, session_id: str, page_limit: int, before: str | None
) -> dict[str, Any]:
    """One page of history, with the truncation actually disclosed.

    Prefer the runtime's own cursor (`_forwarded_page`); a runtime whose store
    can slice the window answers `_window_page`; otherwise read one row past
    the serving window and page locally, saying `truncated` when older messages
    exist that this route cannot reach.
    """
    sliced = await _window_page(runtime, session_id, page_limit, before)
    if sliced is not None:
        return sliced
    forwarded = await _forwarded_page(runtime, session_id, page_limit, before)
    if forwarded is not None:
        return forwarded
    raw = await runtime.list_messages(session_id, limit=HISTORY_READ_LIMIT)
    if isinstance(raw, Mapping):  # a paged-shape answer from a runtime with no cursor
        raw = raw.get("items") or []
    unproven = not _runtime_proves_complete(runtime)
    window, dropped = _message_window(_as_messages(raw))
    truncated = dropped > 0 or unproven
    base = dropped if dropped > 0 else (1 if unproven else 0)
    page, has_more, oldest_seq, start = _paged(
        window, page_limit, before, base=base, truncated=truncated
    )
    return {
        "items": [
            _dump_page_item(message, base + start + index + 1) for index, message in enumerate(page)
        ],
        "has_more": has_more,
        "oldest_seq": oldest_seq,
        "truncated": truncated,
    }


#: Sources a caller may attach to a permission decision (contract §21, T815).
PERMISSION_SOURCES = frozenset({"user", "auto", "yes"})


async def _resolve_permission(
    runtime: Runtime,
    request_id: str,
    decision: str,
    by: str,
    scope: str = "once",
    tool: str | None = None,
    source: str | None = None,
) -> Any:
    """Call `runtime.resolve_permission` with the kwargs it actually supports.

    Both `by` and `scope`/`tool` are additive contract extensions, so a v1 runtime
    (or the in-memory stub) keeps working while the core runtime gets the §23
    batch-approval arguments. Returns whatever the runtime gives back: the core
    runtime answers with the stored permission row (so the route can report the
    *effective* decision), a v1 runtime answers with nothing.
    """
    accepted = signature_params(runtime.resolve_permission)
    kwargs: dict[str, Any] = {}
    if "by" in accepted:
        kwargs["by"] = by
    if "scope" in accepted:
        kwargs["scope"] = scope
    if "tool" in accepted:
        kwargs["tool"] = tool
    if "source" in accepted:
        kwargs["source"] = source
    try:
        return await runtime.resolve_permission(request_id, decision, **kwargs)  # type: ignore[call-arg]
    except TypeError:
        return await runtime.resolve_permission(request_id, decision)


def _accepts_delivery(runtime: Any) -> bool:
    """True when *runtime* really serves contract §36's `delivery` dimension.

    Answers are read from explicit API — never guessed by `hasattr` on an
    optional attribute:

    * a runtime that owns a switch or a fleet answers for itself through
      ``delivery_supported`` (the multi-agent router does: "at least one agent
      that is up can be steered" — a fact only it can know). Not cached, because
      agents start and get reaped while the daemon runs;
    * otherwise `runtime.prompt` must name the kwarg (core does; the in-repo
      stub and a plain adapter proxy do not), and
    * a runtime that owns the kill switch must report it on. Core exposes
      `steer_enabled` (`NINI_STEER=off` → False) and then resolves *every*
      delivery to `queue`, so advertising the bit would be a lie.

    The signature probe is what keeps `/api/info` honest for an adapter: it
    forwards `delivery` only after an explicit feature check, so an old proxy
    can never be told "steer is here" and then silently queue.
    """
    probe = getattr(runtime, "delivery_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    fn = getattr(runtime, "prompt", None)
    if fn is None:  # pragma: no cover - every runtime has `prompt`
        return False
    # T1026: commitment — steer is advertised only for a runtime that names it.
    if not will_handle(fn, "delivery"):
        return False
    enabled = getattr(runtime, "steer_enabled", None)
    return True if enabled is None else bool(enabled)


def _supports_session_model(runtime: Any) -> bool:
    """True when *runtime* really serves contract §35.5's in-conversation switch.

    Mirrors :func:`_accepts_delivery`: an explicit ``model_supported`` answer wins
    (the multi-agent router reports "at least one connected agent can", which no
    ``hasattr`` on the router itself can tell — the router always *has* the
    method, because it must forward the per-session call). Only when there is no
    such hook does a callable ``set_session_model`` count, which is how the
    single-core runtime (the real engine) advertises the bit. The in-repo stub
    and an adapter proxy without the hook answer "no", so a client keeps the old
    "switch = new sessions only" behaviour instead of a 501 at click time.
    """
    probe = getattr(runtime, "model_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "set_session_model", None))


def _supports_projects(runtime: Any) -> bool:
    """True when the runtime can answer the Phase B project API.

    Mirrors :func:`_supports_session_model`: an explicit ``projects_supported``
    answer wins (the multi-agent router reports it from its *connected* core
    profile, because a project belongs to core and an ACP agent has none — a
    ``callable`` check on the router itself would always pass, since the router
    must own ``list_projects`` to delegate it). Only without such a hook does a
    callable ``list_projects`` count, which is how the single-core runtime (the
    real engine) advertises the bit. The in-repo stub and an adapter proxy
    without the hook answer "no", so a client keeps the flat list instead of
    rendering an always-empty project column.
    """
    probe = getattr(runtime, "projects_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "list_projects", None))


def _supports_turn_events(runtime: Any, runtime_info: Mapping[str, Any]) -> bool:
    """True when the live runtime publishes contract §29 turn events.

    ``turn.events`` is a runtime feature: the single-core runtime states it in
    its own ``info().capabilities``; a multi-agent router answers through
    ``turn_events_supported`` because its ``info()`` is core's and never carries
    an *agent's* capability list. Hook first, the runtime's own declaration
    second, exactly like :func:`_supports_projects`.
    """
    probe = getattr(runtime, "turn_events_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return "turn.events" in (runtime_info.get("capabilities") or [])


def _supports_turn_checkpoint(runtime: Any, runtime_info: Mapping[str, Any]) -> bool:
    """True when the live runtime emits contract §34 ``turn.checkpoint``.

    Mirrors :func:`_supports_turn_events`: a router answers from its connected
    agents, a single runtime from its own handshake.
    """
    probe = getattr(runtime, "turn_checkpoint_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return "turn.checkpoint" in (runtime_info.get("capabilities") or [])


def _supports_compact(runtime: Any) -> bool:
    """True when the live runtime can compact a session's own context.

    `/compact` rewrites the request window of the engine that owns the stored
    transcript; an ACP agent keeps its context on its own side, so the router
    answers ``compact_supported`` from its connected agents (a ``hasattr`` on
    the router itself proves nothing). Without such a probe a callable
    ``compact`` decides — which is how the single core runtime advertises the
    bit. A stub / pure-ACP daemon must not offer a button that answers 501.
    """
    probe = getattr(runtime, "compact_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "compact", None))


def _supports_console_log(runtime: Any) -> bool:
    """True when the live runtime can answer `/consolelog` reads.

    Mirrors :func:`_supports_subagents`: the multi-agent router answers
    ``console_log_supported`` from its connected agents (the router always owns
    the delegate, so a ``hasattr`` on it would lie); only without such a hook
    does a callable ``console_log`` / ``console_log_page`` count, which is how
    the single-core runtime (both hooks) and a single opencode adapter (T1375,
    paged history only) advertise the bit. A stub / pure-ACP daemon must not
    offer a window that answers 501 on open.
    """
    probe = getattr(runtime, "console_log_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "console_log", None)) or callable(
        getattr(runtime, "console_log_page", None)
    )


def _supports_subagents(runtime: Any) -> bool:
    """True when the live runtime can answer the read-only §33 subagent reads.

    Mirrors :func:`_supports_session_model`: the multi-agent router reports
    ``subagents_supported`` from its connected agents (the router itself always
    *has* the delegate, so a ``hasattr`` check on it would lie); only without
    such a hook does a callable ``subagent_summaries`` count, which is how the
    single-core runtime advertises the bit.
    """
    probe = getattr(runtime, "subagents_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "subagent_summaries", None))


def _supports_session_jobs(runtime: Any) -> bool:
    """T1376: True when a connected agent can answer per-session job reads/ends.

    Mirrors :func:`_supports_subagents`: the multi-agent router reports
    ``session_jobs_supported`` from its connected agents; only without such a
    hook (single adapter runtime) does a callable ``list_session_jobs`` /
    ``cancel_session_job`` count. Daemon shell jobs are tracked separately by
    ``shell.background``, so a core-only daemon never gains this bit.
    """
    probe = getattr(runtime, "session_jobs_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "list_session_jobs", None)) or callable(
        getattr(runtime, "cancel_session_job", None)
    )


def _merge_shell_jobs(*groups: Any) -> list[dict[str, Any]]:
    """Merge daemon + agent job rows, daemon first, one row per job id."""
    merged: list[dict[str, Any]] = []
    seen: set[str] = set()
    for group in groups:
        for item in group or ():
            if not isinstance(item, Mapping):
                continue
            row = dict(item)
            job_id = row.get("job_id") or row.get("id")
            if not isinstance(job_id, str) or not job_id or job_id in seen:
                continue
            seen.add(job_id)
            merged.append(row)
    return merged


# ------------------------------------------------------------------ loop mode
#: Budget keys the core controller understands (``nini_core.loop``). A key that
#: is not listed here is rejected instead of silently dropped: the caller asked
#: for a guard rail that would not exist.
LOOP_BUDGET_KEYS = frozenset(
    ("max_rounds", "max_wall_s", "no_progress_rounds", "explore_rounds", "force_converge_round")
)

#: Core's loop errors carry a `code` but a 500 `http_status` (they are engine
#: errors, not HTTP ones). The route is what names the client-facing status, so
#: a refused acknowledgement is a 409 the client can act on, not a 500.
LOOP_ERROR_STATUS: dict[str, int] = {
    "loop_not_acknowledged": 409,
    "loop_already_running": 409,
    "loop_not_paused": 409,
    "loop_not_running": 409,
    "loop_not_found": 404,
    "loop_unsupported": 501,
    "bad_request": 422,
}

#: What ``PATCH /loop`` accepts. ``resume`` shares the engine hook with
#: ``POST .../loop/resume`` (same semantics, two doors) so a client that models
#: the run as one resource does not need a second endpoint.
LOOP_PATCH_ACTIONS = frozenset(("pause", "resume", "done"))


def _supports_loop(runtime: Any) -> bool:
    """True when the live runtime can really serve ``/loop``.

    Probed like :func:`_supports_subagents`: the multi-agent router reports
    ``loop_supported`` from its connected agents (its own ``hasattr`` proves
    nothing), and only without such a hook does a callable ``start_loop`` decide —
    which is how the single core runtime advertises the bit. A stub or a pure-ACP
    daemon has no hook, so it must not advertise a bypass it cannot grant.
    """
    probe = getattr(runtime, "loop_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "start_loop", None)) and callable(
        getattr(runtime, "loop_status", None)
    )


def _loop_budgets(raw: Any) -> dict[str, int | float] | None:
    """Validate ``budgets``: a plain object of known numeric knobs, or ``422``.

    Rejected loudly (never silently ignored) because these are the run's only
    hard limits: a typo like ``max_round`` would otherwise leave the default 30
    rounds in force while the client shows the value it sent.
    """
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ApiError(422, "bad_request", "budgets must be a JSON object")
    unknown = sorted(set(raw) - LOOP_BUDGET_KEYS)
    if unknown:
        raise ApiError(
            422,
            "bad_request",
            f"unknown loop budget key(s): {', '.join(unknown)} "
            f"(allowed: {', '.join(sorted(LOOP_BUDGET_KEYS))})",
        )
    budgets: dict[str, int | float] = {}
    for key, value in raw.items():
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise ApiError(422, "bad_request", f"loop budget {key!r} must be a number")
        budgets[key] = float(value) if key == "max_wall_s" else int(value)
    return budgets


async def _loop_call(call: Any, *args: Any, **kwargs: Any) -> Any:
    """Run one loop operation and map its engine errors to the documented status.

    Only the loop codes in :data:`LOOP_ERROR_STATUS` are rewritten; everything
    else (`session_busy`, `session_not_found`, …) keeps the engine handler's
    mapping, so this route never invents a status for a failure it does not own.
    """
    try:
        return await call(*args, **kwargs)
    except Exception as exc:  # noqa: BLE001 - re-raised unless it is a loop code
        code = getattr(exc, "code", None)
        status = LOOP_ERROR_STATUS.get(code) if isinstance(code, str) else None
        if status is None:
            raise
        raise ApiError(status, str(code), str(exc)) from None


def _loop_hook_of(runtime: Any, name: str) -> Any:
    """The runtime's loop hook, or ``501 loop_unsupported`` when it has none."""
    hook = getattr(runtime, name, None)
    if not callable(hook):
        raise ApiError(
            501,
            "loop_unsupported",
            "this runtime cannot serve loop mode (no core loop support)",
        )
    return hook


def _supports_loop_audit(runtime: Any) -> bool:
    """True when the live runtime can answer ``GET .../loop/audit``.

    The bit is never inferred from the route existing: a runtime that cannot
    read the audit log would advertise an endpoint that answers 501 on click.
    """
    if not _supports_loop(runtime):
        return False
    probe = getattr(runtime, "loop_audit_supported", None)
    if probe is not None:
        try:
            return bool(probe() if callable(probe) else probe)
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    return callable(getattr(runtime, "loop_audit", None))


def _accepts_agent(func: Any) -> bool:
    """Feature-detect the ADR-0006 `agent` kwarg on `create_session`."""
    # T1026: safe forwarding (can_pass) — not a commitment bit.
    return can_pass(func, "agent")


def _servable_agent_ids(runtime: Any) -> set[str]:
    """Ids this daemon can *really* bind a session to (no directory, no I/O).

    Three shapes answer here, and this is the one place that knows them:

    * a router has a registry whose own catalogue lists every profile it can
      serve (``describe()`` — a real registry lists all configured profiles, a
      test double lists what it serves);
    * a single external adapter serves exactly its own id (`agent_id`, which is
      ``"default"`` for a pre-multi-agent config) — there is no built-in store
      behind the daemon, so ``nini`` is *not* servable there;
    * every other runtime (core, stub) **is** the built-in engine, so only
      ``nini`` can serve.
    """
    ids: set[str] = set()
    registry = getattr(runtime, "registry", None)
    describe = getattr(registry, "describe", None)
    if callable(describe):
        for row in (describe() or {}).get("items") or []:
            if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]:
                ids.add(row["id"])
    own = getattr(runtime, "agent_id", None)
    if isinstance(own, str) and own:
        ids.add(own)
    ids |= _builtin_engine_ids(runtime)
    return ids


def _builtin_engine_ids(runtime: Any) -> set[str]:
    """The id(s) that name the daemon's *own* store — the built-in engine.

    T1034: a session row with no `agent` lives in that store, so naming its id
    must return those rows (`?agent=nini` on a core daemon is the whole list),
    and a create naming it must bind to the store instead of an adapter. A
    proxied external agent owns no such store: there `nini` is recognised (the
    directory lists it) but can serve nothing.
    """
    registry = getattr(runtime, "registry", None)
    if registry is not None:
        core_spec = getattr(registry, "core_spec", None)
        spec = core_spec() if callable(core_spec) else None
        # Same reading of "core profile" as `_can_serve_nini`, on purpose.
        if spec is None or str(getattr(spec, "transport", "") or "") not in {"core", ""}:
            return set()
        return {spec.id}
    if getattr(runtime, "spec", None) is not None:
        # `RemoteRuntime`: the one engine behind this daemon is the adapter.
        return set()
    return {NINI_ENGINE}


def _builtin_agent_id(runtime: Any) -> str:
    """The id the daemon's built-in engine row answers to (T1106).

    One reading of "core profile" with :func:`_builtin_engine_ids`: a router
    names its core profile (`core_spec().id`, which may be configured as e.g.
    `core`), every other runtime is the built-in engine called `nini`. Used by
    `_ensure_builtin_agent` so the directory row and the binder judgement name
    the same id.
    """
    registry = getattr(runtime, "registry", None)
    if registry is not None:
        core_spec = getattr(registry, "core_spec", None)
        spec = core_spec() if callable(core_spec) else None
        if spec is not None and str(getattr(spec, "transport", "") or "") in {"core", ""}:
            spec_id = getattr(spec, "id", None)
            if isinstance(spec_id, str) and spec_id:
                return spec_id
    return NINI_ENGINE


async def _agent_catalogue(runtime: Any) -> dict[str, Any]:
    """The exact payload ``GET /api/agents`` answers — **the** agent directory.

    T1034: every check that has to know "is this an agent id at all" reads this
    same function (`?agent=` filter, create binding, agent history), so the
    directory and those checks cannot drift apart (docs/protocol §51). Router
    mode answers ``registry.describe()``; a multi-agent adapter proxied by
    ``RemoteRuntime`` answers ``agents.list``; a single-agent daemon answers one
    built-in row instead of 404 (T812).
    """
    registry = getattr(runtime, "registry", None)
    if registry is not None:
        result = dict(registry.describe())
        _ensure_builtin_agent(result, runtime)
        return result
    getter = getattr(runtime, "agents", None)
    if callable(getter):
        result = getter()
        if inspect.isawaitable(result):
            result = await result
        if isinstance(result, dict):
            result = dict(result)
            _ensure_builtin_agent(result, runtime)
            return result
    builtin_id = _builtin_agent_id(runtime)
    return {
        "default": builtin_id,
        "items": [_builtin_agent_row(runtime, default=True, agent_id=builtin_id)],
    }


async def _directory_agent_ids(runtime: Any) -> set[str]:
    """Every id the directory lists — the ids a client may name.

    A catalogue read that fails (an adapter that cannot answer ``agents.list``
    right now) degrades to "no extra ids" instead of 500ing a read: the ids this
    daemon can serve are checked *before* this call, so a degraded directory can
    only make an unknown id stay unknown — never bind something it should not.
    """
    try:
        payload = await _agent_catalogue(runtime)
    except Exception:  # noqa: BLE001 - a degraded catalogue must not 500 a filter
        log.warning("agent catalogue unavailable while checking an agent id", exc_info=True)
        return set()
    return {
        row["id"]
        for row in payload.get("items") or []
        if isinstance(row, dict) and isinstance(row.get("id"), str) and row["id"]
    }


async def _require_bindable_agent(runtime: Any, requested: str | None) -> None:
    """An **explicit** `agent` must be one this daemon can really bind, or nothing.

    T1034: the directory and the create path agree. ``nini`` on a daemon that
    only proxies an external adapter is *listed* by ``/api/agents`` but has no
    store behind it, so the request is refused with ``422 agent_not_available``
    — it used to answer 201 and quietly bind the session to the adapter instead
    (the client asked for Nini and got another engine). An id that is neither
    servable nor listed stays ``422 unknown_agent``.

    T1049: this is **the** judgement for every write that names an agent, not
    just create — `PATCH /api/sessions/{id} {"agent": …}` calls the same
    function, so the rebind entry point cannot keep a variant of the hole the
    create path closed.

    T1089: and it is the **only** implementation of it. The pre-§51 copy
    (``_validate_agent``) judged the same ids with the *same* pass set but the
    *wrong* refusal — ``422 unknown_agent`` for an id ``/api/agents`` lists
    (``nini`` with no core store behind the daemon), which is the one answer
    T1034 exists to prevent. Two copies that only agree because the strict one
    happens to run first is a trap, not a design: the next edit to either would
    split create and PATCH silently. So the write paths call this one function —
    create also feeds it the *resolved* binding, so "what we are about to write"
    is judged by exactly the rule that judged the request.
    """
    explicit = (requested or "").strip()
    if not explicit or explicit == ECHO_ENGINE:
        # No explicit engine, or the server-only echo bucket: the existing
        # binding rules decide and this check has nothing to add.
        return
    if explicit in _servable_agent_ids(runtime):
        return
    if explicit in await _directory_agent_ids(runtime):
        raise ApiError(
            422,
            "agent_not_available",
            f"agent {explicit!r} is listed by this daemon but cannot serve sessions "
            "here (it has no store behind it); pick an agent this daemon really runs",
        )
    raise ApiError(422, "unknown_agent", f"unknown agent {explicit!r}")


async def create_session_on(
    runtime: Any,
    *,
    title: str,
    cwd: str | None,
    model: str | None,
    agent: str | None = None,
    project_marker: str | None = None,
    owner_code_id: str | None = None,
) -> Any:
    """Call `runtime.create_session`, forwarding additive kwargs it accepts."""
    fn = runtime.create_session
    inner = getattr(fn, "__func__", fn)
    kwargs: dict[str, Any] = {"title": title, "cwd": cwd, "model": model}
    if agent is not None and can_pass(inner, "agent"):
        kwargs["agent"] = agent
    if project_marker is not None and can_pass(inner, "project_marker"):
        kwargs["project_marker"] = project_marker
    # T803: only a guest-created session carries an owner; the host's stays
    # `NULL` exactly as before (a `None` here changes nothing, and a runtime
    # that predates the column simply ignores it).
    if owner_code_id is not None and can_pass(inner, "owner_code_id"):
        kwargs["owner_code_id"] = owner_code_id
    return await fn(**kwargs)


def _runtime_label(runtime: Any) -> str:
    """A short name for *runtime* in a drop warning (agent id when it has one)."""
    agent_id = getattr(runtime, "agent_id", None)
    name = type(runtime).__name__
    return f"{name} agent {agent_id!r}" if agent_id else name


async def call_prompt(
    runtime: Runtime,
    session_id: str,
    text: str,
    attachments: list[dict[str, Any]] | None = None,
    client_request_id: str | None = None,
    *,
    queue: bool = False,
    priority: bool = False,
    delivery: str | None = None,
    author: dict[str, Any] | None = None,
) -> Any:
    """Call `runtime.prompt`, passing only the optional kwargs it supports.

    The REST route and the WS `{"type":"prompt"}` shortcut both go through here,
    so the two entry points cannot drift on retry / queue semantics. A runtime
    without the §28 extension ignores `queue` and keeps answering 409 when busy.

    Contract §36 (`delivery`) takes precedence over `queue`/`priority`: when it
    is given, the two §28 flags are not forwarded at all. Forwarding is decided
    by the **signature**, not by the capability bit: the multi-agent router names
    `delivery` and then decides per session (it answers `409 delivery_unsupported`
    for an agent that cannot steer), so a router must still receive the value and
    refuse the one session it cannot honour. A runtime that cannot take
    `delivery` at all (an old core, a plain adapter proxy) degrades to the §28
    queue instead of dropping the message — "steer 不支持的运行时 → queue 送达",
    never a fabricated steer receipt.

    `author` (T816) follows the same rule: a runtime whose `prompt` cannot name
    an `author` kwarg (the stub, an old adapter) simply gets no identity, and its
    messages read back `{"kind": "unknown"}` — never a guessed `host`.

    T847: "simply gets no identity" used to mean *silently*. Now a drop is a
    warning naming the runtime plus the consequence, because the operator's only
    other clue was every bubble in the UI saying 「未知」 with nothing in the log.
    The same goes for `client_request_id`, whose loss quietly costs retry
    idempotency. This hop must be as loud as the router's and core's.
    """
    fn = runtime.prompt
    kwargs: dict[str, Any] = {}
    if client_request_id and can_pass(fn, "client_request_id"):
        kwargs["client_request_id"] = client_request_id
    elif client_request_id:
        note_drop(
            log,
            runtime,
            "routes.prompt",
            "client_request_id",
            "%s does not declare 'client_request_id' on prompt: dropping it (a retry of this "
            "prompt is no longer idempotent there)",
            _runtime_label(runtime),
        )
    if author is not None:
        # T1026: commitment — a `**kwargs` sink that swallows `author` would
        # silently lose the speaker identity; only a named parameter counts.
        if will_handle(fn, "author"):
            kwargs["author"] = author
        else:
            note_drop(
                log,
                runtime,
                "routes.prompt",
                "author",
                "%s does not declare 'author' on prompt: dropping the speaker identity for "
                "session %s (its messages will read back {'kind': 'unknown'})",
                _runtime_label(runtime),
                session_id,
            )
    # T1026: commitment — steer is a promise, not a safe pass: only a runtime
    # that *names* the kwarg is told to cut in. A `**kwargs` sink could swallow
    # it and queue.
    if delivery is not None and will_handle(fn, "delivery"):
        kwargs["delivery"] = delivery
    # T1026: commitment — `queue` is a promise too (a `**kwargs` sink that
    # ignores it would make us answer "queued" for a busy turn).
    elif delivery is not None and will_handle(fn, "queue"):
        # §36 degrade: no `delivery` on this runtime → run it as a queued prompt.
        kwargs["queue"] = True
    # T1026: commitment
    elif queue and will_handle(fn, "queue"):
        kwargs["queue"] = True
        # T1026: commitment
        if priority and will_handle(fn, "priority"):
            kwargs["priority"] = True
    try:
        return await fn(session_id, text, attachments=attachments, **kwargs)
    except Exception as exc:  # noqa: BLE001 - only the closing `session_busy` is retried
        if getattr(exc, "code", None) != "session_busy":
            raise
        # T1157: a turn task stays alive for ~ms after its turn id is popped
        # (publishing `turn.finished`, cleanup). A prompt landing in that tail
        # is not a genuinely busy turn — wait the tail out (≤1 s) and retry once,
        # so a client that just saw `message.completed` gets 200, not 409.
        if not turn_closing(runtime, session_id):
            raise
        deadline = asyncio.get_running_loop().time() + TURN_CLOSING_WAIT_S
        while asyncio.get_running_loop().time() < deadline:
            await asyncio.sleep(TURN_CLOSING_POLL_S)
            if not turn_closing(runtime, session_id):
                break
        return await fn(session_id, text, attachments=attachments, **kwargs)


def client_request_id_of(body: Any, request: Request) -> str | None:
    """`body.client_request_id` or the `Idempotency-Key` header; blank = absent."""
    raw = getattr(body, "client_request_id", None)
    if raw is None:
        raw = request.headers.get("Idempotency-Key")
    if raw is None:
        return None
    value = str(raw).strip()
    if not value:
        return None
    if len(value) > CLIENT_REQUEST_ID_MAX:
        raise unprocessable(f"client_request_id is longer than {CLIENT_REQUEST_ID_MAX} characters")
    return value


def _as_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json")
    return dict(value)


def _coerce_snapshot(raw: Any) -> tuple[Any, list[Any]] | None:
    if not isinstance(raw, dict) or raw.get("session") is None or raw.get("messages") is None:
        return None
    try:
        session = raw["session"]
        if not isinstance(session, Session):
            session = Session.model_validate(_as_dict(session))
        messages = [
            message if isinstance(message, Message) else Message.model_validate(_as_dict(message))
            for message in raw["messages"]
        ]
    except Exception:  # noqa: BLE001 - degrade, never fail the endpoint
        log.warning("runtime.snapshot shape is not usable; using list_messages", exc_info=True)
        return None
    return session, messages


def _runtime_proves_complete(runtime: Any) -> bool:
    """T1231: can this runtime's unpaged read be trusted as the whole session?

    In-process runtimes (`MemoryRuntime`, a direct `SqliteRuntime`) own their
    transcript, and `CoreAgentRuntime` wraps the daemon's own store (``.runtime``).
    A runtime exposing a ``capabilities`` mapping is adapter-facing: unless its
    handshake declares ``messages.paging`` (and the code already prefers the
    `history_page` / `before` cursor paths above it), a short unpaged read proves
    nothing — an adapter can silently clamp its transcript (a bridge-like
    1000-row cap, `RemoteRuntime.snapshot`'s 200-row default) without saying so.
    """
    caps = getattr(runtime, "capabilities", None)
    if not isinstance(caps, dict):
        return True
    if caps.get("messages.paging"):
        return True
    return hasattr(runtime, "runtime")


async def _snapshot_state(request: Request, session_id: str) -> tuple[Any, list[Any], bool]:
    """Prefer `runtime.snapshot()`; degrade to `list_messages` when absent (v1.1).

    A snapshot that comes back as large as the serving window proves nothing: the
    core runtime caps its own snapshot at the same `SNAPSHOT_LIMIT`, so "1000
    rows" cannot be told apart from "the first 1000 of 3000". In that case the
    message list is re-read one row past the window (`HISTORY_READ_LIMIT`) — the
    *extra* row, present or absent, is what makes truncation provable instead of
    a guess. Sessions that fit the window keep their snapshot list and pay
    nothing extra.

    T1231: the same proof is required of an adapter-facing runtime. When
    `_runtime_proves_complete` is false, the read is re-taken through
    `list_messages(HISTORY_READ_LIMIT)` and the third return value is `True`
    ("unproven") — the caller must answer `truncated: true` instead of claiming
    a complete history from a short page. In-process runtimes keep the old fast
    path and pay nothing extra.

    T803: the scope gate runs **first**, before `runtime.snapshot()` — a guest
    must not reach a snapshot of a session it cannot see through the shortcut
    that skips the plain `get_session` read.
    """
    runtime = runtime_of(request)
    session = await _session_or_404(request, session_id)
    provable = _runtime_proves_complete(runtime)
    snapshot = getattr(runtime, "snapshot", None)
    if callable(snapshot):
        try:
            raw = await snapshot(session_id)
        except NotImplementedError:
            raw = None
        except Exception:  # noqa: BLE001 - a half-built core must not break cold start
            log.warning("runtime.snapshot failed; using list_messages", exc_info=True)
            raw = None
        coerced = _coerce_snapshot(raw) if raw is not None else None
        if coerced is not None:
            session, messages = coerced
            if provable and len(messages) < SNAPSHOT_LIMIT:
                return session, messages, False
            read = await runtime.list_messages(session_id, limit=HISTORY_READ_LIMIT)
            return session, read, not provable
    messages = await runtime.list_messages(session_id, limit=HISTORY_READ_LIMIT)
    return session, messages, not provable


# --------------------------------------------------------------------- meta
def _agent_history_supported(runtime: Any) -> bool:
    """True when at least one agent behind *runtime* can browse its own history.

    A single adapter answers from its handshake (``sessions.remote``); a router
    asks the agents it currently has up, because capabilities exist only after a
    handshake — its default profile is warmed at boot, so a normally configured
    daemon reports the bit from the first ``/api/info``.
    """
    probe = getattr(runtime, "history_supported", None)
    if callable(probe):
        try:
            return bool(probe())
        except Exception:  # noqa: BLE001 - a capability probe must never 500
            return False
    caps = getattr(runtime, "capabilities", None)
    if not isinstance(caps, dict) or not caps.get("sessions.remote"):
        return False
    return callable(getattr(runtime, "remote_sessions", None))


def _supports_project_skills(runtime: Any) -> bool:
    """True when the runtime resolves project skills per session (core registry).

    The service fallback can still read ``<workspace>/.nini/skills`` for a
    stub/adapter; the bit says the live runtime owns the full ``project > nini >
    remote`` registry (per-session cwd isolation, LRU index). A capability probe
    must never raise.
    """

    try:
        return callable(getattr(runtime, "reload_skills", None)) or hasattr(runtime, "skills")
    except (AttributeError, TypeError):
        return False


def _turn_budget_info(runtime_info: dict[str, Any], settings: Any) -> dict[str, Any]:
    """Contract §34 numbers as `/api/info` publishes them.

    Every field stays ``None`` for a runtime that does not implement §34 (stub,
    pure external adapter) — clients hide the budget bar when they are absent.
    The auto-continue switch is part of the same config block: when a
    core-backed runtime reports the four numbers but predates the flag, the
    daemon's own configured value is the truth it applies.
    """
    result: dict[str, Any] = {
        "max_iterations": runtime_info.get("max_iterations"),
        "max_auto_continues": runtime_info.get("max_auto_continues"),
        "max_turn_steps": runtime_info.get("max_turn_steps"),
        "turn_budget_seconds": runtime_info.get("turn_budget_seconds"),
        "turn_budget_tokens": runtime_info.get("turn_budget_tokens"),
        "auto_continue_on_budget": runtime_info.get("auto_continue_on_budget"),
        "turn_total_seconds": runtime_info.get("turn_total_seconds"),
        "turn_total_tokens": runtime_info.get("turn_total_tokens"),
    }
    core_backed = any(
        result[key] is not None
        for key in (
            "max_iterations",
            "max_auto_continues",
            "turn_budget_seconds",
            "turn_budget_tokens",
        )
    )
    if core_backed:
        configured_auto = getattr(settings, "auto_continue_on_budget", None)
        if result["auto_continue_on_budget"] is None and isinstance(configured_auto, bool):
            result["auto_continue_on_budget"] = configured_auto
        # T1383 whole-task ceilings: the daemon forwards its own configured
        # values to core, so they are the truth even for a core build that
        # predates the fields in `info()`.
        if result["turn_total_seconds"] is None:
            total_seconds = getattr(settings, "turn_total_seconds", None)
            if isinstance(total_seconds, (int, float)) and not isinstance(total_seconds, bool):
                result["turn_total_seconds"] = float(total_seconds)
        if result["turn_total_tokens"] is None:
            total_tokens = getattr(settings, "turn_total_tokens", None)
            if isinstance(total_tokens, int) and not isinstance(total_tokens, bool):
                result["turn_total_tokens"] = total_tokens
        # 2026-12-31 stop-loss: the daemon forwards its own configured step cap
        # even to a core build whose `info()` predates `max_turn_steps`.
        if result["max_turn_steps"] is None:
            max_steps = getattr(settings, "max_turn_steps", None)
            if isinstance(max_steps, int) and not isinstance(max_steps, bool):
                result["max_turn_steps"] = max_steps
    return result


@router.get("/info")
async def info(request: Request) -> dict[str, Any]:
    settings = request.app.state.settings
    runtime = getattr(request.app.state, "runtime", None)
    runtime_info = {}
    if runtime is not None and hasattr(runtime, "info"):
        try:
            runtime_info = runtime.info()
        except Exception:  # a broken runtime must not break /api/info
            runtime_info = {}
    turn_budget = _turn_budget_info(runtime_info, settings)
    capabilities = [
        "sessions",
        "messages",
        "events.replay",
        "permissions",
        "permission.scope",
        "prompt.idempotency",
        "prompt.queue",
        "files.tree",
        "files.content",
        "files.diff",
        "files.search",
        # T1378: `GET /api/files/link-preview` — read-only preview for a local
        # file link in a chat message (host absolute paths included).
        "files.linkPreview",
        # Contract §41: `GET /api/files/raw` — the read-only byte pipe every
        # client uses for image/audio/video preview (Range + ETag). An older
        # daemon does not carry the bit, so the client falls back to showing a
        # filename and size instead of an `<img>` that would 404.
        "files.raw",
        "pty",
        # Background `!cmd`: POST starts, kill stops, `/ws` streams. Absent when
        # the adapter owns the shell (no honest way to proxy a process).
        "shell.background",
        "file.watch",
        "snapshot",
        "messages.page",
        "sessions.page",
        "rpc",
        "relay",
        "relay.pairing.hash",
        "relay.rotate_key",
        # T799/T867: `GET/PATCH/DELETE /api/relay/pairings`, `POST …/revoke-all`
        # and the `pair`/`rotate-key` admin gate exist. A client without this
        # bit must render **no** pairing-management entry at all (an older
        # daemon would answer 404/405 and, worse, would not gate on
        # `admin_required`).
        "relay.pairings",
        # Contract §43: `GET/PUT /api/policy/guest` — the host-only capability
        # policy for relayed clients (plus the denial audit).
        "guest.policy",
        "mcp",
        "import.opencode",
        # R1: workspace ∪ projects.path is what a client may set as `cwd`
        # (`GET/POST /api/workspaces`).
        "workspaces",
        # Contract §38: `GET/POST/DELETE /api/favorites` + the server-pushed
        # `favorites.changed` event. A client checks this bit before it offers
        # "sync favourites across devices" (an older daemon has no such route,
        # and the web client keeps its localStorage list instead).
        "favorites",
        # Routines (`docs/ROUTINES.md`): `GET/POST/PATCH/DELETE /api/routines`,
        # `POST …/run` and the `GET …/runs` ledger. §21.8: a client that does
        # not see this bit renders no routine entry at all — an older daemon
        # answers 404 on every one of those paths.
        "routines",
        # R2.1: `/api/files/*` accepts `?root=<abs path>` from the same set.
        "files.roots",
        # Remote restart: `POST /api/service/restart` (any paired client may ask
        # the daemon to replace itself; the helper does the actual start).
        RESTART_CAPABILITY,
        # T812: the guest can bind new sessions to built-in Nini (agents.use),
        # the daemon supports the echo fallback, and /api/agents lists the
        # built-in engine in single-agent mode.
        "agents.use",
        "agent.echo",
        "agents.builtin",
    ]
    # A routine only fires by itself while the scheduler loop is running
    # (`settings.routines_tick_s > 0`). The CRUD and `…/run` still work without
    # it, so this is a second, honest bit: a client should say "automatic
    # firing is off" instead of promising a 24H routine the daemon never runs.
    scheduler = getattr(request.app.state, "routine_scheduler", None)
    if settings.routines_tick_s > 0 and scheduler is not None:
        capabilities.append("routines.scheduler")
    # Background shell jobs: advertised only when the daemon really serves them
    # (`/api/shell/jobs` 404s otherwise — an adapter owns its own terminal, §25).
    if getattr(request.app.state, "shelljobs", None) is not None:
        capabilities.append("shell.background")
    # Contract §40: decision cards are a runtime feature — never advertise the
    # bit for an adapter/router that has no `question` tool behind it (a client
    # would render a card UI that can never open). Core and the stub both answer.
    if callable(getattr(runtime, "list_questions", None)) and callable(
        getattr(runtime, "resolve_question", None)
    ):
        capabilities.append("questions")
    # Contract §29 is a runtime feature, not a daemon one: only advertise the
    # turn events when the live runtime says it publishes them (the in-repo stub
    # and an adapter that does not implement §29 stay honest). The multi-agent
    # router answers through its own hook — its `info()` is core's and would
    # otherwise drop every *agent* capability bit (`turn.events`,
    # `turn.checkpoint`, `sessions.subagents`).
    if _supports_turn_events(runtime, runtime_info):
        capabilities.append("turn.events")
    # Contract §34: `turn.checkpoint` is a runtime feature too — a client asks
    # this before promising "自动继续" instead of guessing from the version.
    if _supports_turn_checkpoint(runtime, runtime_info):
        capabilities.append("turn.checkpoint")
    # Contract §32 is a runtime feature too (an adapter proxy may not pin).
    if "sessions.pin" not in capabilities and callable(getattr(runtime, "pin_session", None)):
        capabilities.append("sessions.pin")
    # Phase B ("project → many sessions"): `GET /api/projects` plus the
    # `?project=` filter on the session list. Probed exactly like §32 — a
    # runtime that cannot answer `list_projects` (an adapter proxy, the demo
    # stub) must not advertise it, so a client keeps the flat list instead of
    # rendering an always-empty project column. The multi-agent router answers
    # through `projects_supported`: a project belongs to its core profile, and
    # an ACP agent has none, so the bit follows the connected core — not the
    # router's own (always present) delegate.
    if "projects.list" not in capabilities and _supports_projects(runtime):
        capabilities.append("projects.list")
    # Contract §35: `PATCH /api/sessions/{id}`. Same rule as §32 — the daemon
    # advertises what the live runtime can actually serve (`rename_unsupported`).
    if "sessions.rename" not in capabilities and callable(getattr(runtime, "rename_session", None)):
        capabilities.append("sessions.rename")
    # Model switching for an existing session (contract §35.5). Probed the same
    # way as §32/§36: an adapter proxy that cannot rewrite `sessions.model` stays
    # honest, and the multi-agent router answers from its connected agents — so a
    # client keeps the old "switch = new sessions only" behaviour instead of
    # discovering a 501 when it probes `set_session_model` on the router itself.
    if "sessions.model" not in capabilities and _supports_session_model(runtime):
        capabilities.append("sessions.model")
    # Contract §33: read-only subagent listing (stub/core both implement it).
    # Probed like §35.5: the multi-agent router answers from its connected
    # agents, because it owns the delegate whether or not an agent can serve it.
    if _supports_subagents(runtime):
        capabilities.append("sessions.subagents")
    # T1376: per-agent background jobs (opencode's job table). A daemon-level
    # extension in the same union style as `sessions.subagents`; clients still
    # gate per session with `/api/agents` so a core session does not claim it.
    if _supports_session_jobs(runtime):
        capabilities.append("sessions.jobs")
    # `/consolelog` (2026-12-08): the per-call ring is a core feature. Advertised
    # only when the live runtime (or a connected agent behind the router) keeps
    # it, so a pure-ACP daemon never renders a window that answers 501.
    if _supports_console_log(runtime):
        capabilities.append("console.log")
    # `/compact` (2026-12-08): folding the older transcript into a summary is a
    # core-engine feature. Advertised only when a connected agent really has the
    # hook, so a pure-ACP daemon never renders the entry (it would 501).
    if _supports_compact(runtime):
        capabilities.append("context.compact")
    # Supervised loop mode (``/loop``): a session-wide unconditional tool bypass.
    # Advertised only when a connected agent can really serve it (core is in);
    # a pure-ACP daemon must not offer an entry that answers 501 on click, and a
    # per-session refusal stays possible even when the bit is on.
    if _supports_loop(runtime):
        capabilities.append("loop")
    # The audit read (`GET .../loop/audit`) is a separate bit: a client may show
    # the run chip without offering the audit trail, and only a runtime that can
    # really answer it may advertise it. `loop.checks` is deliberately **not**
    # advertised: verification commands are not implemented yet (docs/API.md §21).
    if _supports_loop_audit(runtime):
        capabilities.append("loop.audit")
    # Insights board: `GET /api/insights/context` reads the persisted event log.
    # Declared only when the events are on this machine (never in adapter mode,
    # where the numbers would describe someone else's log).
    if insights_available(runtime):
        capabilities.append(INSIGHTS_CONTEXT)
        # The model-flow board reads `console_calls` from the same local
        # database, so it has exactly the same "the data must be on this
        # machine" requirement.
        capabilities.append(INSIGHTS_MODEL)
    # T823: token usage stats reads the same local `console_calls` table.
    if usage_stats_available(runtime):
        capabilities.append(USAGE_STATS)
    # Transcript search (`GET /api/search`, §25). The bits follow what the live
    # runtime can answer *right now* — index-backed (`fts5`), a LIKE/scan path,
    # or nothing — so a client never advertises a search box against a 500 or
    # guesses the mode/threshold. T670.
    capabilities.extend(search_capabilities(runtime))
    # T794: media generation (contract §50). The daemon advertises the bit only
    # while at least one generator is actually usable on this host — the probe
    # (binary + arkcli credential/resource) is cached in `state.media`, never
    # run here, so `/api/info` stays a cheap read.
    media = getattr(request.app.state, "media", None)
    if media is not None and media.any_available():
        capabilities.append("media.generate")
    # A capability must be advertised once. Several rules above append a bit the
    # base list already carries (background shell jobs are the historical case:
    # `shell.background` sits in the base list *and* the `shelljobs` guard used
    # to append it again). Collapse duplicates here, keeping the first (base-list)
    # position so the published order does not change; the pty/shell removals
    # below then see exactly one entry each and cannot leave a stale duplicate.
    capabilities = list(dict.fromkeys(capabilities))
    if not getattr(request.app.state, "pty_available", True):
        capabilities.remove("pty")
        # Same rule for background jobs: `app.state.shelljobs` is None exactly
        # when the adapter owns the terminal, so the flag never outlives it.
        if "shell.background" in capabilities:
            capabilities.remove("shell.background")
    # ADR-0006: a multi-agent router reports its catalogue and the one bit that
    # tells a client it may name `agent` on create. A single adapter reports
    # neither, so its `/api/info` payload is exactly what it was before.
    agents_info = runtime_info.get("agents")
    if isinstance(agents_info, dict):
        agents_info = dict(agents_info)
        # T812: the info catalogue matches /api/agents — built-in nini always
        # present, reserved echo never listed.
        _ensure_builtin_agent(agents_info, runtime)
        capabilities.append("agents.multi")
        # The catalogue itself is `agents.items` (ADR-0006 §"selector"): a client
        # may fetch `/api/agents` and offer "built-in + external" choices.
        if "agents.items" in (runtime_info.get("capabilities") or []):
            capabilities.append("agents.items")
    # Agent history: browse an external agent's own sessions and import one.
    # Declared only when some agent really serves `sessions.remote` — a client
    # that renders "from this agent" tabs must not discover a 501 at click time.
    if _agent_history_supported(runtime):
        capabilities.append("agents.history")
    # Contract §34 turn budgets: a core-backed runtime reports the four numbers
    # + the auto-continue switch, so the chat UI may draw the remaining-budget
    # bar. A stub / pure external adapter reports null (no bit → clients hide it).
    if (
        turn_budget["turn_budget_seconds"] is not None
        or turn_budget["turn_budget_tokens"] is not None
    ):
        capabilities.append("turn.budget")
    # Contract §36 / ADR-0007: mid-turn steer. Advertised only when the live
    # runtime accepts `delivery` *and* the steer switch is on (`NINI_STEER=off`
    # answers `queue` for every delivery), so a client that renders the steer
    # affordance never meets a silent downgrade. Absent for an adapter proxy.
    if runtime is not None and _accepts_delivery(runtime):
        capabilities.append("prompt.steer")
    # 「添加 Agent」 (`agents.manage`): presets / POST / DELETE. Declared only when
    # the daemon reads its agents from a local config.toml it can actually write
    # (core / adapter, never the stub or a remote proxy), so the entry is never
    # rendered against a 501. `agents_manage_supported` is the same predicate the
    # routes enforce.
    if agents_manage_supported(request):
        capabilities.append(AGENTS_MANAGE_CAPABILITY)
    # T1288: open skill engineering system. `skills.project` says the live
    # runtime resolves project `.nini/skills` (per session cwd) and exposes the
    # ≤300-token index/trim observability; `instructions.agents` says
    # `/api/info.instructions` carries the AGENTS.md file statuses. Both are
    # advertised only when the live runtime really produces them.
    if _supports_project_skills(runtime):
        capabilities.append("skills.project")
    if isinstance(runtime_info.get("instructions"), dict):
        capabilities.append("instructions.agents")
    # T844: the reserved demo engine's name never reaches a client. With no
    # provider configured the runtime reports `model="echo"` (EchoProvider's own
    # name) and `model_source="echo"`, and both are rendered as a *model* by the
    # pickers. Mask them as a pair (`null`): clients derive 「演示模型」 from
    # their own `source ?? 'echo'` fallback, so the label survives unchanged
    # while the reserved word stays server-side. A real provider is untouched.
    info_model, info_model_source = mask_model_pair(
        runtime_info.get("model"), runtime_info.get("model_source", "echo")
    )
    payload = {
        "server_id": settings.server_id(),
        "name": settings.name,
        "version": __version__,
        "protocol": PROTOCOL_VERSION,
        "workspace": str(settings.workspace),
        # Stable machine identity (docs/IDENTITY.md). Not a data key/account.
        "user_id": getattr(getattr(request.app.state, "identity", None), "user_id", None),
        # Workspace identity files that were appended to the system prompt
        # (docs/IDENTITY-FILES.md). Names/statuses only — never the contents.
        # Always an object so a client can render "no files" without null checks.
        "identity": {
            "files": list((runtime_info.get("identity") or {}).get("files") or []),
            "chars": int((runtime_info.get("identity") or {}).get("chars") or 0),
        },
        # Runtime AGENTS.md project instructions (docs/AGENTS.md, T1286/T1288):
        # file metadata only (name/path/source/status/bytes + chars), never the
        # body. Always an object so a client can render "no files" without null.
        "instructions": {
            "files": list((runtime_info.get("instructions") or {}).get("files") or []),
            "chars": int((runtime_info.get("instructions") or {}).get("chars") or 0),
        },
        # Skills observability (T1288): count / stale / unavailable sources /
        # per-source status / ≤300-token index included+trimmed / LRU recent.
        "skills": skills_observation(request),
        "capabilities": capabilities,
        # Transcript search, as the runtime serves it *now* (§25.7, T670):
        # `{available, mode, minChars, maxLimit}`. Computed per request, never
        # cached, so a daemon that fell back to LIKE says so.
        "search": await search_status(runtime),
        "runtime": request.app.state.runtime_source,
        # Why an adapter fell back to the stub (null when nothing failed). Contract §25:
        # a degraded runtime must say so instead of pretending the agent is live.
        "runtime_error": getattr(runtime, "runtime_error", None),
        # Model the agent will use; clients label "演示模型" when source=echo.
        # T844: `null` here when the reserved demo engine is what answered.
        "model": info_model,
        "model_source": info_model_source,
        "provider_id": runtime_info.get("provider_id"),
        # 2026-12-31 stop-loss: the configured provider/model fallback reference
        # (null when the runtime has no fallback configured).
        "fallback_model": runtime_info.get("fallback_model"),
        # Bounded-context stats of the last transcript assembly + configured
        # limits (null with the stub runtime, which never calls a model).
        "context": runtime_info.get("context"),
        # Prompt-engineering metadata (docs/PROMPT.md): version/profile/sizes
        # only, never prompt text or identity contents. Null for a runtime that
        # does not compose prompts (stub/adapter).
        "prompt": (
            runtime_info.get("prompt") if isinstance(runtime_info.get("prompt"), dict) else None
        ),
        # Contract §34: the checkpoint interval is `max_iterations` (it used to be
        # one turn's hard limit, so the key keeps its name for old clients), plus
        # the automatic-continuation ceiling and the hard budgets. Every field is
        # null when the live runtime does not implement §34 (stub / adapter).
        "max_iterations": turn_budget["max_iterations"],
        # Contract §34: the same numbers, flat, so a client (and `nini status`)
        # can read them without knowing the nested shape. `auto_continue_on_budget`
        # says whether a checkpoint continues by itself or waits for a user.
        "max_auto_continues": turn_budget["max_auto_continues"],
        "max_turn_steps": turn_budget["max_turn_steps"],
        "turn_budget_seconds": turn_budget["turn_budget_seconds"],
        "turn_budget_tokens": turn_budget["turn_budget_tokens"],
        "auto_continue_on_budget": turn_budget["auto_continue_on_budget"],
        "turn_total_seconds": turn_budget["turn_total_seconds"],
        "turn_total_tokens": turn_budget["turn_total_tokens"],
        "turn": {
            "steps": turn_budget["max_iterations"],
            "max_auto_continues": turn_budget["max_auto_continues"],
            "max_turn_steps": turn_budget["max_turn_steps"],
            "budget_seconds": turn_budget["turn_budget_seconds"],
            "budget_tokens": turn_budget["turn_budget_tokens"],
            "auto_continue_on_budget": turn_budget["auto_continue_on_budget"],
            "total_seconds": turn_budget["turn_total_seconds"],
            "total_tokens": turn_budget["turn_total_tokens"],
        },
        # Present but null when every connector loaded; a string when
        # ~/.nini/mcp.json is unusable, so the desktop UI can point at the file.
        "mcp_error": getattr(request.app.state.mcp, "error", None),
        # Relay reachability + where the URL came from (`default` = the built-in
        # official relay). Additive: clients that ignore it keep working.
        "relay": _relay_info(request),
        # True while a `POST /api/import/opencode` is running (desktop pill).
        "importing": bool(getattr(request.app.state, "importer", None))
        and bool(request.app.state.importer.active),
        # T824: **this** caller's role — `host`, `admin` or `member`. Never the
        # role of anybody else: the answer is derived from the actor the request
        # already carries (resolved from the guest table in `handle_rpc`).
        "actor_role": gp.actor_role(_actor_of(request)),
        # T904 (contract §49.3): the effective §17 mode, so a client can warn
        # that "revoke" only deletes the code record while E2E is off (no
        # handshake ⇒ an already-paired reconnect is not blocked).
        "e2e": settings.e2e,
        # T834 (contract §48): **this** caller's own effective capability bits —
        # `{capabilities: [...], source: "host|code|user|default"}`. Additive and
        # separate from `capabilities` above, which keeps meaning "what this
        # daemon serves": a client prefers `effective` and falls back to the
        # contract defaults only when a daemon predates it. Never names another
        # pairing (bit names + one tier word, nothing else).
        "effective": _effective_policy(request, capabilities),
    }
    if isinstance(agents_info, dict):
        payload["agents"] = agents_info
    # Remote restart: "requested / failed" markers any client can render. Omitted
    # entirely when nothing happened, so old clients see an unchanged payload.
    restart = restart_info(settings.home)
    if restart is not None:
        payload["restart"] = restart
    return payload


@router.get("/agents")
async def agents(request: Request) -> dict[str, Any]:
    """ADR-0006 + T812: the selectable agents, always including built-in Nini.

    One implementation, :func:`_agent_catalogue`, shared with every id check
    (T1034) so the directory and `?agent=` / create can never disagree: an id
    listed here is recognised, and an id recognised here is listed.
    """
    return await _agent_catalogue(runtime_of(request))


def _builtin_agent_row(
    runtime: Any, *, default: bool = False, agent_id: str = NINI_ENGINE
) -> dict[str, Any]:
    info: dict[str, Any] = {}
    reader = getattr(runtime, "info", None)
    if callable(reader):
        try:
            loaded = reader()
            if isinstance(loaded, dict):
                info = loaded
        except Exception:  # noqa: BLE001 - a broken runtime must not break the picker
            info = {}
    model = info.get("model") or getattr(runtime, "default_model", None)
    return {
        # T1106: the built-in row names *this daemon's* core profile id, not a
        # constant — a core profile may be configured under another id (e.g.
        # `core`), and the directory must not offer an id the binder refuses.
        "id": agent_id,
        "name": "Nini",
        "transport": "core",
        "builtin": True,
        # T844/T855: with no provider configured the runtime's default model
        # *is* the reserved demo engine (`echo`), which a picker would render as
        # a model name. Report "no model" instead — `null` is the documented
        # shape for a row that has nothing to report, and it keeps the key present.
        "model": mask_model_name(model),
        "default": default,
    }


def _ensure_builtin_agent(result: dict[str, Any], runtime: Any) -> None:
    """Add the built-in engine row when the catalogue lacks it, drop echo (T812).

    T1106: "the built-in row" is named by this daemon's core profile id
    (:func:`_builtin_agent_id`), not by a hard-coded `nini`. A core profile
    configured as `id = "core"` used to make the directory advertise a `nini`
    row that `_require_bindable_agent` always refuses (`422 agent_not_available`)
    — the listed id and the servable id are one reading now.

    A router whose config has no `transport="core"` entry still gets the `nini`
    row (T1034: every listed id is queryable; an id with no store behind it
    answers 422 on create); an entry literally named ``echo`` is the reserved
    fallback and must never reach a client.
    """
    builtin_id = _builtin_agent_id(runtime)
    items = [item for item in result.get("items") or [] if item.get("id") != ECHO_ENGINE]
    if not any(item.get("id") == builtin_id for item in items):
        items.insert(
            0,
            _builtin_agent_row(
                runtime,
                default=result.get("default") == builtin_id,
                agent_id=builtin_id,
            ),
        )
    result["items"] = items


# ------------------------------------------------------- agent history (browse)
#: `GET /api/agents/{id}/sessions` page size when the caller does not ask.
AGENT_HISTORY_DEFAULT_LIMIT = 50
#: Hard cap on one page of the agent's own sessions (clamped, not rejected).
AGENT_HISTORY_MAX_LIMIT = 200


def _agent_history_unsupported(agent_id: str) -> ApiError:
    return ApiError(
        501,
        "agent_history_unsupported",
        f"agent {agent_id!r} cannot list its own sessions (no `sessions.remote`)",
    )


async def _require_known_agent(runtime: Any, agent_id: str) -> None:
    """404 only for an id that is neither servable nor listed — never a silent default.

    T1034: the directory wins. An id `GET /api/agents` lists is *known* even
    when this daemon cannot bind to it (a ``nini`` row on a daemon that only
    proxies an external adapter), because the client's own picker offers it —
    404ing it would contradict the directory the same client just read. Such an
    id simply owns no sessions here, so the filtered read answers its true
    (empty) set; the *create* path refuses it loudly (`422 agent_not_available`).
    """
    if agent_id in _servable_agent_ids(runtime):
        return
    if agent_id in await _directory_agent_ids(runtime):
        return
    raise ApiError(404, "unknown_agent", f"unknown agent {agent_id!r}")


@router.get("/agents/{agent_id}/sessions")
async def agent_remote_sessions(
    request: Request,
    agent_id: str,
    limit: int = AGENT_HISTORY_DEFAULT_LIMIT,
    before: str | None = None,
    scope: str = "workspace",
    include_subagents: bool = False,
) -> dict[str, Any]:
    """The sessions an external agent keeps on its own (not Nini-created).

    Rows carry ``id`` / ``title`` / ``cwd`` / ``updated_at`` and ``messages``
    when the agent knows the count. Nothing is stored: adopting one (continuing
    its conversation in Nini) is ``POST /api/agents/{id}/sessions/adopt``. Paged
    like ``/api/sessions`` (``limit`` + opaque ``before`` → ``has_more`` /
    ``next_before``).

    ``scope`` is ``workspace`` (default) or ``all``. An agent's history is
    machine-wide, so the default only offers sessions whose own ``cwd`` sits in
    the daemon workspace — the user's other projects are not one click away from
    a "from this agent" tab. ``all`` is the explicit, visible opt-in and means
    "do not filter by directory at all".

    ``include_subagents`` (default **false**) mirrors the same-named
    ``sessions.remote`` parameter: an agent that delegates (opencode) lists every
    child session in its own history, and those belong to a parent turn, not to
    the user's session list — so they are hidden unless a debugging caller asks
    for them explicitly. Both switches are forwarded only to an agent that
    accepts them (an older bridge ignores them and answers its default page).
    """
    runtime = runtime_of(request)
    await _require_known_agent(runtime, agent_id)
    hook = getattr(runtime, "remote_sessions", None)
    if not callable(hook):
        raise _agent_history_unsupported(agent_id)
    chosen = (scope or "workspace").strip().lower()
    if chosen not in ("workspace", "all"):
        raise bad_request("scope must be 'workspace' or 'all'", code="invalid_scope")
    cwd = str(request.app.state.settings.workspace) if chosen == "workspace" else None
    size = max(1, min(int(limit), AGENT_HISTORY_MAX_LIMIT))
    # `cwd=None` on its own is *not* "everything" (an omitted argument is not an
    # opt-out), so `scope` travels with it: the agent is the one that may drop
    # the filter, and it only does so when it is told to.
    kwargs: dict[str, Any] = {"before": before, "cwd": cwd}
    if can_pass(hook, "scope"):
        kwargs["scope"] = chosen
    if include_subagents:
        if can_pass(hook, "include_subagents"):
            kwargs["include_subagents"] = True
        else:
            # An agent whose `sessions.remote` predates the switch keeps its own
            # default (child sessions hidden): never silently invent a filter
            # here, and never fail a browse over a debug flag.
            log.info(
                "agent %s cannot forward include_subagents; answering the default page", agent_id
            )
    try:
        if getattr(runtime, "registry", None) is not None:
            result = await hook(agent_id, size, **kwargs)
        else:
            result = await hook(size, **kwargs)
    except NotImplementedError:
        raise _agent_history_unsupported(agent_id) from None
    payload = dict(result) if isinstance(result, dict) else {}
    return {
        "items": [dict(item) for item in payload.get("items") or () if isinstance(item, dict)],
        "has_more": bool(payload.get("has_more", False)),
        "next_before": payload.get("next_before"),
    }


async def _adopt_agent_session(
    request: Request, agent_id: str, body: AdoptSessionIn
) -> dict[str, Any]:
    """The one implementation behind ``/adopt`` and its ``/import`` alias.

    This *adopts* a session, it does not copy one: the agent's own session id is
    reused verbatim and the row stays the agent's. The first history read replays
    the agent's transcript over ACP (``session/load``) into the local cache for
    rendering; every later ``prompt`` goes over ACP to the agent itself. A second
    call for the same id answers ``already: true`` with the same row and creates
    nothing — the dedupe judge is the agent's own store (the bridge's
    ``sessions.json``), so the host has no table of its own to keep in sync.

    (Copying an agent's log is a different feature: ``nini import opencode``
    migrates rows under new ``oc_*`` ids and is unrelated to this endpoint.)
    """
    runtime = runtime_of(request)
    await _require_known_agent(runtime, agent_id)
    adopt_session = getattr(runtime, "adopt_session", None)
    if not callable(adopt_session):
        raise _agent_history_unsupported(agent_id)
    # Router mode takes the agent id first; a single-adapter daemon addresses
    # the one session directly. Exactly one call site, whichever shape is run.
    router_mode = getattr(runtime, "registry", None) is not None
    positional = (agent_id, body.id) if router_mode else (body.id,)
    try:
        session, already = await adopt_session(*positional, title=body.title)
    except NotImplementedError:
        raise _agent_history_unsupported(agent_id) from None
    except LookupError:
        raise not_found(f"unknown session {body.id}") from None
    return {"session": _as_dict(session), "already": bool(already)}


@router.post("/agents/{agent_id}/sessions/adopt")
async def adopt_agent_session(
    request: Request, agent_id: str, body: AdoptSessionIn
) -> dict[str, Any]:
    """Adopt («接入 / 继续对话») one of an external agent's sessions (idempotent).

    Canonical path. The session keeps its id and its owner: Nini resumes the
    agent's thread instead of copying it, and later prompts are sent to the agent
    over ACP. Response is ``{session, already}`` — see ``_adopt_agent_session``.
    """
    return await _adopt_agent_session(request, agent_id, body)


@router.post("/agents/{agent_id}/sessions/import")
async def import_agent_session(
    request: Request, agent_id: str, body: AdoptSessionIn
) -> dict[str, Any]:
    """Deprecated alias of ``/adopt`` — the semantics are adopt, not copy.

    Kept so older clients keep working; it shares ``_adopt_agent_session`` byte
    for byte with ``POST …/sessions/adopt``. Despite the name nothing is copied:
    the agent's session id is reused verbatim and prompts continue on the agent.
    """
    return await _adopt_agent_session(request, agent_id, body)


def _relay_info(request: Request) -> dict[str, Any] | None:
    relay = getattr(request.app.state, "relay", None)
    if relay is None or not hasattr(relay, "status"):
        return None
    try:
        return dict(relay.status())
    except Exception:  # noqa: BLE001 - a status read must never break /api/info
        log.warning("relay.status() failed", exc_info=True)
        return None


# --------------------------------------------------------------------- sessions
#: `GET /api/sessions` page size when the caller does not ask for one.
SESSIONS_DEFAULT_LIMIT = 30
#: Hard cap on a single page; larger `limit` values are clamped, not rejected.
SESSIONS_MAX_LIMIT = 200
#: Contract §32: how many pinned sessions the `pinned` block may carry.
PINNED_LIMIT = 50


def _queue_len_of(runtime: Any, session_id: Any) -> int:
    """Derived ``queue_len`` (contract §28); 0 for v1 runtimes without a queue."""
    if not isinstance(session_id, str) or not session_id:
        return 0
    fn = getattr(runtime, "queue_len", None)
    if not callable(fn):
        return 0
    try:
        return max(0, int(fn(session_id)))
    except Exception:  # noqa: BLE001 - a read-only decoration must never 500
        return 0


def _dump_session(runtime: Any, session: Any) -> dict[str, Any]:
    """Session payload plus the additive read-only ``queue_len`` (§28).

    T812: `session_wire` guarantees every payload carries `engine` and masks an
    echo row's agent/model, so list, detail and snapshot cannot diverge.
    """
    payload = session_wire(session)
    payload["queue_len"] = _queue_len_of(runtime, payload.get("id"))
    return payload


async def _subagent_summaries(runtime: Any, session_ids: list[str]) -> dict[str, dict[str, Any]]:
    """``runtime.subagent_summaries(ids)`` when available, else ``{}``.

    One aggregate call for a whole page — the per-session ``subagent_summary``
    is never called in a loop (contract §33: no N+1).
    """
    getter = getattr(runtime, "subagent_summaries", None)
    if not callable(getter) or not session_ids:
        return {}
    try:
        result = getter(session_ids)
        if inspect.isawaitable(result):
            result = await result
    except Exception:  # noqa: BLE001 - a read model must never fail the list
        log.warning("runtime.subagent_summaries failed", exc_info=True)
        return {}
    return result if isinstance(result, dict) else {}


async def _attach_summaries(runtime: Any, payloads: list[dict[str, Any]] | None) -> None:
    """Attach ``subagent_summary`` to sessions that actually have children.

    A session with no children keeps its pre-§33 payload byte-for-byte; only a
    parent gains the extra key. ``None`` is what a degraded ``_pinned_block``
    returns (unknown, *not* empty), so it is simply skipped.
    """
    if not payloads:
        return
    summaries = await _subagent_summaries(runtime, [str(item["id"]) for item in payloads])
    for payload in payloads:
        summary = summaries.get(str(payload.get("id")))
        if summary and summary.get("total"):
            payload["subagent_summary"] = summary


async def _last_turn_of(runtime: Any, session_id: str) -> dict[str, Any] | None:
    """``runtime.last_turn(session_id)`` when the runtime offers it (contract §29).

    Additive and optional: the adapter/stub runtimes simply do not have it and
    the key is omitted, so the session payload keeps its v1 shape. The core
    runtime answers synchronously; an async implementation is awaited.
    """
    getter = getattr(runtime, "last_turn", None)
    if not callable(getter):
        return None
    try:
        turn = getter(session_id)
        if inspect.isawaitable(turn):
            turn = await turn
    except Exception:  # noqa: BLE001 - a read model must never fail the endpoint
        log.warning("runtime.last_turn failed for %s", session_id, exc_info=True)
        return None
    return turn if isinstance(turn, dict) else None


def _sessions_limit(raw: str | None) -> int:
    """Parse `?limit=` (string, so bad input is a 400 rather than FastAPI's 422).

    Missing/empty means the default. Anything that is not a positive integer is
    `400 invalid_limit` — silently clamping to 1 used to hide client bugs.
    """
    if raw is None or not raw.strip():
        return SESSIONS_DEFAULT_LIMIT
    try:
        value = int(raw.strip())
    except ValueError:
        raise bad_request("limit must be an integer", code="invalid_limit") from None
    if value <= 0:
        raise bad_request("limit must be greater than 0", code="invalid_limit")
    return min(value, SESSIONS_MAX_LIMIT)


def _agent_of(session: Any) -> str | None:
    """The agent a session is bound to (`Session.agent`), or ``None``.

    Tolerates both the protocol model and the plain mapping an adapter stub
    hands back, so the two filter call sites (page rows, pin rows) share one
    rule instead of each poking at the row shape.
    """
    value = (
        session.get("agent") if isinstance(session, Mapping) else getattr(session, "agent", None)
    )
    return value if isinstance(value, str) and value else None


def _engine_of(session: Any) -> str:
    """The engine a row reports, computed exactly like ``session_wire`` does.

    An explicit `engine` wins; otherwise `agent == "echo"` is the echo bucket and
    anything else falls back to the built-in engine. Kept in lockstep with
    :func:`nini_service.models.session_wire` so the filter and the payload never
    disagree about what a row *is* (T1034).
    """
    raw = (
        session.get("engine") if isinstance(session, Mapping) else getattr(session, "engine", None)
    )
    if isinstance(raw, str) and raw:
        return raw
    agent = _agent_of(session)
    if agent == ECHO_ENGINE:
        return ECHO_ENGINE
    return agent or NINI_ENGINE


def _belongs_to_agent(runtime: Any, session: Any, agent_id: str) -> bool:
    """Whether *session* is one of *agent_id*'s sessions (`?agent=` filter).

    A row that carries no `agent` cannot be *proven* to belong to an external
    filter, so it is not returned — with two exceptions, both T1034:

    * the id names this daemon's **built-in store** (`nini` on a core daemon,
      where every row is stored with an empty `agent`): naming it must return
      the store's rows, not an empty list — the directory lists it and the list
      must honour it;
    * a single-runtime daemon that **is** one agent (`RemoteRuntime.agent_id`),
      whose rows are that agent's own.

    The echo bucket is *not* one of these: its visitor-area row lives in the core
    store and the router stamps the core profile's id onto it, but it belongs to
    **no** engine (it is a guest question nobody answered) — so the engine wins
    over the stamped agent and no `?agent=` view may claim it.
    """
    if _engine_of(session) == ECHO_ENGINE:
        return False
    own = _agent_of(session)
    if own is not None:
        return own == agent_id
    if agent_id in _builtin_engine_ids(runtime):
        return True
    return getattr(runtime, "agent_id", None) == agent_id


async def _pinned_block(
    runtime: Any,
    project_id: str | None = None,
    agent_id: str | None = None,
    *,
    scope: Any = None,
) -> list[dict[str, Any]] | None:
    """Contract §32: the `pinned` array for a session-list response.

    Additive and optional: a runtime that predates §32 (adapter/proxy) simply
    gets an empty block, exactly like it has no pinned sessions.

    `project_id` is the filter `GET /api/sessions?project=` resolved: the pin
    block must live in the same project as `items`, or project A's view would
    show project B's pins. `agent_id` (`?agent=`) narrows the block the same
    way and for the same reason: a filter that applied to `items` only would
    show another agent's pins above a list that excludes them.

    A *failure* is different from "there are no pins": returning `[]` for a
    transient error would make the client clear its pin block, so the failure
    degrades to `None` and the caller omits the `pinned` key entirely. Old
    clients read a missing key as "no pins" (they never got it either); new
    clients keep whatever pins they already rendered.
    """
    lister = getattr(runtime, "list_pinned_sessions", None)
    if not callable(lister):
        return []
    try:
        kwargs = {} if project_id is None else {"project_id": project_id}
        if agent_id is not None and can_pass(lister, "agent_id"):
            kwargs["agent_id"] = agent_id
        sessions = await lister(PINNED_LIMIT, **kwargs)
        if agent_id is not None:
            sessions = [
                session for session in sessions if _belongs_to_agent(runtime, session, agent_id)
            ]
        if scope is not None:
            # T803: the pin block is a session list too — same one filter.
            sessions = await scope.filter(sessions)
        # A pin is an explicit user decision taken before §33 folding existed, so a
        # pinned sub-session still has to come back in the pin block. Clients mark
        # those rows with a `↳` and keep folding only in the day timeline.
        return [_dump_session(runtime, session) for session in sessions]
    except Exception:  # noqa: BLE001 - a decorated read model must not 500 the list
        log.warning("runtime.list_pinned_sessions failed", exc_info=True)
        return None


async def _resolve_project(runtime: Any, raw: str, registry: Any | None = None) -> dict[str, Any]:
    """Resolve `?project=` (an id or an absolute path) to a project row.

    The runtime's project table is the first source; a writable root registered
    by `POST /api/workspaces` that has no session yet is the second (the
    switcher lists both, so selecting either must work). A runtime that cannot
    filter by project (an adapter proxy, the demo stub) answers 501 instead of
    silently ignoring the parameter: a client that thinks it filtered must never
    be handed the whole machine's sessions.
    """
    resolver = getattr(runtime, "get_project", None)
    if callable(resolver):
        row = resolver(raw)
        row = await row if inspect.isawaitable(row) else row
        if isinstance(row, dict) and row.get("id"):
            return row
    if registry is not None:
        try:
            roots = await registry.rows()
        except Exception:  # noqa: BLE001
            roots = []
        for root in roots:
            if raw in {str(root.get("id")), str(root.get("path")), str(root.get("name"))}:
                return {"id": root.get("id"), "path": root.get("path"), "name": root.get("name")}
    if not callable(resolver):
        raise ApiError(
            501,
            "projects_unsupported",
            "this runtime cannot list projects (no `project` filter support)",
        )
    raise ApiError(
        404,
        "project_not_found",
        f"no project matches {raw!r}; GET /api/projects lists the ids and paths",
    )


def _path_within(path: Path, root: Path) -> bool:
    """Whether `path` is `root` or below it (both already `realpath`-ed)."""
    return path == root or root in path.parents


async def _project_root_for_create(runtime: Any, raw: str | None) -> Path | None:
    """``POST /api/sessions {"project": …}`` → the project's root directory.

    `None` means the body carried no `project` (the request stays exactly what it
    was before Phase C). The identifier is resolved by the same rule as
    ``GET /api/sessions?project=`` (id first, then `realpath` path), so an id and
    its path always name the same project.

    The capability probe comes **first**: a runtime that does not advertise
    ``projects.list`` (the demo stub, an adapter proxy without a core profile)
    answers ``501 projects_unsupported`` instead of a misleading ``404`` — it
    cannot resolve any project, so "no project matches" would be a lie.
    """
    ident = (raw or "").strip()
    if not ident:
        return None
    if not _supports_projects(runtime):
        raise ApiError(
            501,
            "projects_unsupported",
            "this runtime cannot file a session under a project (no `projects.list`)",
        )
    row = await _resolve_project(runtime, ident)
    path = str(row.get("path") or "").strip()
    if not path:
        raise ApiError(
            404,
            "project_not_found",
            f"project {ident!r} has no root path; GET /api/projects lists the ids and paths",
        )
    return real_path(path)


@router.get("/projects")
async def list_projects(request: Request) -> dict[str, Any]:
    """Every project plus its root-session count, most recently used first.

    → ``{"items": [{id, path, name, remote, last_used, sessions}]}``.

    * `id` is the stable project id (`sessions.project_id`, 12 hex chars);
      `path` is the normalised absolute root and is equally accepted as
      ``GET /api/sessions?project=``;
    * `sessions` counts **root** sessions only (a subagent is part of its
      parent's conversation, not a row in the sidebar);
    * order is `last_used DESC`, unused projects last.

    Nothing to list is ``{"items": []}`` — an empty table, a runtime without a
    `projects` table and a degraded adapter all answer the same shape, never an
    error, so a client can render "no projects yet" without special cases. The
    `projects.list` capability tells a client whether that list can ever be
    non-empty (an old daemon does not advertise it).
    """
    runtime = runtime_of(request)
    lister = getattr(runtime, "list_projects", None)
    items: list[dict[str, Any]] = []
    if callable(lister):
        loaded = lister()
        loaded = await loaded if inspect.isawaitable(loaded) else loaded
        items = [
            dict(item)
            for item in loaded
            # T812: the echo bucket is a session bucket, not a project a client
            # can see or switch to.
            if str(item.get("id") or "") != ECHO_PROJECT_ID
        ]
    # Union the writable roots registered by `POST /api/workspaces`: a directory
    # the user just added may have no session yet, so the runtime's project table
    # does not know it — but the switcher must show it (and selecting it must
    # scope the list, which `_resolve_project` below handles the same way).
    registry = getattr(request.app.state, "workspaces", None)
    if registry is not None:
        try:
            roots = await registry.rows()
        except Exception:  # noqa: BLE001 - a broken registry never 500s the list
            roots = []
        known = {str(item.get("path")) for item in items}
        for root in roots:
            path = str(root.get("path") or "")
            if not path or path in known:
                continue
            known.add(path)
            items.append(
                {
                    "id": root.get("id"),
                    "path": path,
                    "name": root.get("name") or path,
                    "remote": root.get("remote"),
                    "last_used": root.get("last_used"),
                    "sessions": 0,
                }
            )
    echo_root = Path(request.app.state.settings.home).expanduser().resolve() / ECHO_ENGINE
    items = [
        item
        for item in items
        if not _path_within(Path(str(item.get("path") or "")).expanduser().resolve(), echo_root)
    ]
    return {"items": items}


@router.get("/sessions")
async def list_sessions(
    request: Request,
    limit: str | None = None,
    before: str | None = None,
    include: str | None = None,
    parent_id: str | None = None,
    project: str | None = None,
    agent: str | None = None,
) -> dict[str, Any]:
    """One page of sessions, newest first (`updated_at DESC, id DESC`).

    * `?limit=30` → up to 30 sessions (default 30, clamped at 200).
    * `?before=<next_before>` → the page after that cursor.
    * `?before=<updated_at>` → accepted too: pre-cursor Web/Mobile builds send
      the last listed session's timestamp. It names an instant, not a row, so
      rows in that same millisecond are skipped (never repeated); the response
      still carries a `next_before` cursor to continue exactly.
    * Neither form → `400 invalid_cursor`. Omit `before` for the first page.
    * `?project=<id | absolute path>` → only that project's sessions, in
      `items` **and** in `pinned`. The path is `realpath`-normalised, so it
      matches the `projects.path` row. An id or path that names no project is
      `404 project_not_found` (never "everything", which would look filtered).
      Omit it for the machine-wide list — that request is unchanged.
    * `?agent=<id>` → only that agent's sessions (ADR-0006), in `items` **and**
      in `pinned`, symmetric with `project`. Given together they intersect
      (`project`'s rows, then `agent`'s). An id this daemon does not configure
      is `404 unknown_agent` — the same rule `POST /api/sessions {agent}`
      follows, never a silently empty (or unfiltered) list. **Every id
      `GET /api/agents` lists is accepted** (T1034): a listed id that owns no
      store here (``nini`` on a daemon that only proxies an external adapter)
      answers its true — empty — set instead of a 404, because the client's own
      picker offers it. Omit it and the response is byte-for-byte the
      pre-`agent` payload.

    `has_more` says whether older sessions exist; `next_before` is the cursor to
    pass as `before` for the next page and `null` on the last page. The order is
    a total order (id breaks timestamp ties), so paging never skips or repeats a
    session, even while new sessions are being created. With `?project=` both
    describe the filtered list only, and the cursor resumes inside the filter.

    Contract §32 adds a separate `pinned` array (up to 50, `pinned_at DESC,
    updated_at DESC`). Those sessions are **not** in `items`, and neither
    `has_more` nor `next_before` describes them — the pin block never paginates.
    Pinned sessions beyond the 50-item window still appear in `items` with their
    `pinned_at` set. When the pin lookup itself fails the `pinned` key is
    omitted (additive/optional), never `null` or `[]`: "unknown" must not read
    as "no pins" and clear a block the client already shows.
    """
    size = _sessions_limit(limit)
    include_all = (include or "").strip().lower() == "all"
    if include and include.strip() and include.strip().lower() not in ("all", "root"):
        raise bad_request("include must be 'root' or 'all'", code="invalid_include")
    parent_filter = (parent_id or "").strip() or None
    bound: tuple[str, str] | datetime | None = None
    if before is not None and before.strip():
        try:
            bound = decode_before(before)
        except InvalidCursor:
            raise bad_request(
                "before is not a cursor issued by this server", code="invalid_cursor"
            ) from None
    runtime = runtime_of(request)
    project_filter = (project or "").strip() or None
    agent_filter = (agent or "").strip() or None
    # Validate before reading: an id neither servable nor listed is a 404, never
    # a silently empty list (or, worse, an unfiltered one). A listed id that
    # cannot serve here is *known* and answers its true (empty) set — T1034.
    if agent_filter is not None:
        await _require_known_agent(runtime, agent_filter)
        # An explicit `?agent=` read means "show me *that* agent's sessions":
        # wake it first, or a sleeping agent would answer an empty page and the
        # sidebar would look like its history disappeared. Only an id this
        # daemon can actually serve has an agent to wake (a listed-but-absent
        # row, T1034, owns no process).
        ensurer = getattr(runtime, "ensure_agent", None)
        if callable(ensurer) and agent_filter in _servable_agent_ids(runtime):
            await ensurer(agent_filter)
    # `parent_id` wins over `include` (a subagent list is already scoped); the
    # project filter is orthogonal and applies to both — a subagent never
    # crosses into another project.
    project_id = (
        str(
            (
                await _resolve_project(
                    runtime, project_filter, getattr(request.app.state, "workspaces", None)
                )
            )["id"]
        )
        if project_filter is not None
        else None
    )
    pager = getattr(runtime, "page_sessions", None)
    if callable(pager):
        kwargs: dict[str, Any] = {"include_all": include_all, "parent_id": parent_filter}
        if project_id is not None:
            kwargs["project_id"] = project_id
        if agent_filter is not None and can_pass(pager, "agent_id"):
            # The router asks *that* agent's runtime directly and returns its
            # own page/cursor; the other agents are never listed.
            kwargs["agent_id"] = agent_filter
        sessions, has_more, next_cursor = await pager(size, bound, **kwargs)
    else:
        # A v1 runtime (adapter/proxy) has no keyset support. The first page still
        # works; asking to resume must fail loudly instead of replaying page one
        # (the old behaviour legacy clients mistook for "end of list").
        if bound is not None:
            raise ApiError(
                501,
                "paging_unsupported",
                "this runtime cannot page the session list (no `before` support)",
            )
        if parent_filter is not None:
            raise ApiError(
                501,
                "subagents_unsupported",
                "this runtime cannot list subagents (no `parent_id` support)",
            )
        if project_id is not None:
            # Never answer an unfiltered list for a filtered request.
            raise ApiError(
                501,
                "projects_unsupported",
                "this runtime cannot filter the session list by project",
            )
        sessions = await runtime.list_sessions(limit=size)
        has_more, next_cursor = False, None
    if agent_filter is not None:
        # Safety net for runtimes without a direct agent page (and for rows the
        # engine still reports, e.g. the echo bucket): a page that already
        # belongs to that agent passes unchanged.
        sessions = [
            session for session in sessions if _belongs_to_agent(runtime, session, agent_filter)
        ]
    # T803: one scope filter for the page and for the pin block — a guest never
    # sees a session outside the echo bucket or its own. `has_more`/`next_before`
    # keep describing the underlying page (they carry no identifier), so a
    # filtered page can come back shorter; the cursor still terminates.
    scope = scope_of(request)
    sessions = await scope.filter(sessions)
    items = [_dump_session(runtime, session) for session in sessions]
    await _attach_summaries(runtime, items)
    pinned = await _pinned_block(runtime, project_id, agent_filter, scope=scope)
    await _attach_summaries(runtime, pinned)
    next_before = encode_session_cursor(*next_cursor) if has_more and next_cursor else None
    payload: dict[str, Any] = {"items": items}
    if pinned is not None:
        # §32 is additive and optional. A failed pin lookup omits the key instead
        # of answering `null`/`[]`, so a client that already drew the block keeps
        # it rather than reading "this account has no pins" and clearing it.
        payload["pinned"] = pinned
    payload["has_more"] = has_more
    payload["next_before"] = next_before
    return payload


@router.post("/sessions", status_code=201)
@answers_a_waiter
async def create_session(request: Request, body: CreateSessionIn | None = None) -> dict[str, Any]:
    """Create a session, optionally filed under a project (Phase C).

    The optional `project` (id or absolute path) is resolved like
    ``GET /api/sessions?project=`` and decides the row's project:

    * `project` + no `cwd` → the new session's `cwd` **is** the project root, so
      core's filing rule stores that `project_id` with `path == ""`;
    * `project` + `cwd` → `cwd` must be the project root or below it
      (`realpath` prefix), else ``422 cwd_outside_project`` with **nothing
      written**; a valid one is kept and `path` becomes the path relative to the
      root;
    * no `project` → the pre-Phase-C request, byte-for-byte: `cwd` (or the
      daemon workspace) decides the row and no new field appears anywhere.

    An id/path that names no project is ``404 project_not_found``; a runtime that
    does not advertise ``projects.list`` is ``501 projects_unsupported``.

    An explicit `agent` is bound to exactly that engine or refused (T1034):

    * an id this daemon can serve → the row carries that agent;
    * an id its directory lists but which cannot serve here (``nini`` on a
      daemon that only proxies an external adapter) → ``422 agent_not_available``,
      **never** a silent re-bind to the default engine;
    * an id neither → ``422 unknown_agent``.
    """
    payload = body or CreateSessionIn()
    runtime = runtime_of(request)
    # T1034/T1108 — check 1 of 2: guards the **request** (explicit engine id).
    # It runs *before* `_create_binding` maps the id, because that mapping turns
    # `agent:"nini"` on a single external adapter into `(None, NINI)` and the
    # session would silently land on the adapter (the T1034 absorption bug:
    # 201 for an engine that has no store behind the daemon). Deleting this
    # check cannot be compensated by check 2 — check 2 only sees the resolved
    # binding, which no longer contains the client's string.
    await _require_bindable_agent(runtime, payload.agent)
    # T812: decide the binding first. nini (no agent, `agents.use` allow) keeps
    # the model picker; any other engine owns its model; echo has none.
    stored_agent, engine = _create_binding(request, payload.agent, runtime)
    if payload.model is not None and engine != NINI_ENGINE:
        raise _model_not_applicable(engine)
    # T1089/T1108 — check 2 of 2: the **write-path invariant** on the binding
    # we are about to write. `_create_binding` may resolve an id the request
    # never named (a default/fallback id from the registry), so this is the
    # only judgement that sees it; without it a daemon whose resolved default
    # cannot serve here would still write a row bound to an unservable agent.
    # Both checks are required and must stay separate — check 1 defends the
    # client's explicit choice against absorption, check 2 defends the row
    # against any unservable resolved binding (never merge them).
    await _require_bindable_agent(runtime, stored_agent)
    if payload.project is not None and payload.project.strip() == ECHO_PROJECT_ID:
        raise ApiError(400, "invalid_project", "echo 是服务端兜底项目，不能显式指定")
    project_marker: str | None = None
    if engine == ECHO_ENGINE or not _actor_can(request, "projects.select"):
        # T812: agent and project are independent axes. A guest that may use
        # nini but not pick a project still gets a session; it is archived in
        # the echo bucket (`project_id="echo"` in storage, null on the wire).
        project_marker = ECHO_PROJECT_ID
        project_root, cwd = None, None
    else:
        project_root = await _project_root_for_create(runtime, payload.project)
        cwd = payload.cwd
    if cwd is None and project_root is not None:
        # "New session in this project" means the project root *is* the cwd; core
        # then files it under that root with an empty relative path.
        cwd = str(project_root)
    if cwd is not None and project_root is not None:
        # Validate against the project first: "cwd outside this project" is a
        # more precise answer than the generic `403 root_not_allowed`, and a
        # rejected request must never leave a session behind. A relative `cwd`
        # is relative to the project root — the same rule `RootSet.resolve`
        # applies to the workspace, so `cwd:"."`/`cwd:"src"` mean what a client
        # already believes they mean.
        candidate = Path(cwd).expanduser()
        if not candidate.is_absolute():
            candidate = project_root / candidate
        candidate = real_path(candidate)
        if not candidate.is_dir():
            raise unprocessable(f"cwd {cwd!r} is not a directory")
        if not _path_within(candidate, project_root):
            raise ApiError(
                422,
                "cwd_outside_project",
                f"cwd {candidate} is outside project {project_root}",
            )
        cwd = str(candidate)
    elif cwd is not None:
        # R1: the writable set is workspace ∪ registered project roots. The file
        # API keeps its own single root (FileService, R2), so this validates
        # through the registry instead of `files.resolve`.
        resolved = await request.app.state.workspaces.resolve(cwd)
        if not resolved.is_dir():
            raise unprocessable(f"cwd {cwd!r} is not a directory")
        cwd = str(resolved)
    if engine == NINI_ENGINE and payload.model is not None:
        # T812: nini keeps the model picker; validate before the row exists.
        validator = getattr(runtime, "validate_model_ref", None)
        if callable(validator):
            try:
                validator(payload.model)
            except Exception as exc:  # noqa: BLE001 - map the documented codes
                code = str(getattr(exc, "code", "") or "")
                if code in {"invalid_model_ref", "model_not_found"}:
                    raise ApiError(422, code, str(exc)) from None
                raise
    try:
        session = await create_session_on(
            runtime_of(request),
            title=payload.title or "New session",
            cwd=cwd,
            model=payload.model if engine == NINI_ENGINE else None,
            agent=stored_agent,
            project_marker=project_marker,
            # T803: stamp the pairer that created it (None for the host). This is
            # what makes "my session" a stored fact instead of a guess.
            owner_code_id=(
                _actor_of(request).get("code_id")
                if gp.is_guest(_actor_of(request)) and not gp.is_host_access(_actor_of(request))
                else None
            ),
        )
    except Exception as exc:  # noqa: BLE001 - map known model codes, re-raise the rest
        code = str(getattr(exc, "code", "") or "")
        if code in {"invalid_model_ref", "model_not_found"}:
            raise ApiError(422, code, str(exc)) from None
        raise
    return _dump_session(runtime_of(request), session)


def _create_binding(
    request: Request, requested: str | None, runtime: Any
) -> tuple[str | None, str]:
    """Resolve `POST /api/sessions` to `(stored_agent, engine)` (T812 §43).

    * explicit ``nini`` → built-in engine (requires ``agents.use``; the rpc gate
      already refused it otherwise);
    * explicit ``echo`` → 400, it is server-only;
    * explicit other id → that agent (the rpc gate required ``agents.select``);
    * no agent + ``agents.use`` → nini; no permission → echo.

    On a multi-agent router the ``nini`` id must be forwarded so the router picks
    its core profile; on the single core runtime it maps to stored agent `NULL`
    (nini *is* the runtime). Echo is the universal fallback: a guest that may not
    use nini still gets a session that stores its questions.

    T1034: this function only maps an id that was already validated as
    **bindable** (:func:`_require_bindable_agent`) — a single external adapter
    has no built-in store, so ``nini`` never reaches the `(None, NINI)` mapping
    there (that mapping is what used to absorb it into the adapter).
    """
    explicit = (requested or "").strip() or None
    if explicit == ECHO_ENGINE:
        raise _invalid_agent("echo 是服务端兜底，不能显式指定")
    multi = getattr(runtime, "registry", None) is not None
    if explicit == NINI_ENGINE:
        if multi:
            return NINI_ENGINE, NINI_ENGINE
        return None, NINI_ENGINE
    if explicit is not None:
        return explicit, explicit
    if _actor_can(request, "agents.use") and _can_serve_nini(runtime):
        return (NINI_ENGINE if multi else None), NINI_ENGINE
    if echo_host(runtime):
        # T833: the bucket exists wherever a store does — the single runtime, or
        # a router with a `transport = "core"` profile. Same row either way, and
        # the same judgement the boot seeder uses (`echo_host`), never a copy.
        return ECHO_ENGINE, ECHO_ENGINE
    registry = getattr(runtime, "registry", None)
    if registry is not None:
        # Only a *pure-adapter* router gets here: it owns no local store, so it
        # cannot host the echo bucket; fall back to its configured default agent
        # instead of a broken create.
        try:
            spec = registry.default_spec()
        except Exception:  # noqa: BLE001 - no default configured
            raise ApiError(
                503, "no_agent", "this daemon has no usable agent to create a session"
            ) from None
        return spec.id, spec.id
    return ECHO_ENGINE, ECHO_ENGINE


def _can_serve_nini(runtime: Any) -> bool:
    """False when a router has no `transport="core"` profile (T812 fallback)."""
    registry = getattr(runtime, "registry", None)
    if registry is None:
        return True
    try:
        spec = registry.spec(NINI_ENGINE)
    except Exception:  # noqa: BLE001 - UnknownAgent means no built-in profile
        return False
    return str(getattr(spec, "transport", "") or "") in {"core", ""}


@router.get("/sessions/{session_id}")
async def get_session(request: Request, session_id: str) -> dict[str, Any]:
    runtime = runtime_of(request)
    session = await _session_or_404(request, session_id)
    payload = _dump_session(runtime, session)
    # Contract §33: a parent session carries the collapsed-row aggregate.
    await _attach_summaries(runtime, [payload])
    # T816: who else spoke here (guests only, deduped by pairing id). Additive
    # and omitted when empty, so a host-only session keeps its old shape.
    participants = await _participants_of(runtime, session_id)
    if participants:
        payload["participants"] = participants
    # Contract §29: read-only turn summary for cold start ("完成 · N 步" / "空响应").
    last_turn = await _last_turn_of(runtime, session_id)
    if last_turn is not None:
        payload["last_turn"] = last_turn
    return payload


async def _participants_of(runtime: Runtime, session_id: str) -> list[dict[str, Any]]:
    """The session's guest roster, or `[]` for a runtime that keeps no authors.

    Reached through `getattr`: the core runtime owns the reader, the in-memory
    stub does not, and a roster is additive — never a reason for the detail
    route to fail.
    """
    reader = getattr(runtime, "participants", None)
    if not callable(reader):
        return []
    found = reader(session_id)
    if inspect.isawaitable(found):
        found = await found
    return [dict(item) for item in found or [] if isinstance(item, Mapping)]


@router.get("/sessions/{session_id}/children")
async def list_children(request: Request, session_id: str) -> dict[str, Any]:
    """Direct subagents of a parent + each child's status summary (contract §33).

    → ``{session_id, total, running, descendants, children: [...]}``. Clients
    cannot start/stop a subagent; this route is strictly read-only. ``descendants``
    counts every level below the session, ``children`` only the direct level.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    getter = getattr(runtime, "subagent_summary", None)
    if not callable(getter):
        raise ApiError(
            501,
            "subagents_unsupported",
            "this runtime cannot list subagents (no `subagent_summary` support)",
        )
    summary = getter(session_id)
    if inspect.isawaitable(summary):
        summary = await summary
    payload = {"session_id": session_id, **(summary if isinstance(summary, dict) else {})}
    payload.setdefault("total", 0)
    payload.setdefault("running", 0)
    payload.setdefault("descendants", 0)
    payload.setdefault("children", [])
    return payload


@router.patch("/sessions/{session_id}")
@answers_a_waiter
async def patch_session(
    request: Request,
    session_id: str,
    body: PatchSessionIn | None = None,
) -> dict[str, Any]:
    """Rename, move and/or re-model a session (contract §35 + R2.2 + §35.5).

    → ``{"session": Session}``.

    * `title` is `strip()`ed and must be 1..200 characters; otherwise
      ``422 invalid_title``. A blank/oversized value is the same error, so a
      client has one code to handle.
    * `cwd` moves the **future** turns only: messages are never rewritten, and
      the new directory must be a directory inside the writable root set
      (``403 root_not_allowed`` otherwise, ``422`` for a file). A move also
      refreshes `sessions.project_id` / `sessions.path` from the root that now
      holds it, so the session files under the right project.
    * `model` re-points the **future** turns at another catalogue model, exactly
      like `cwd` (a running turn keeps the provider it bound when it started).
      The ref must be `provider/model` and must route in `providers.json`;
      otherwise ``422 invalid_model_ref`` (malformed) / ``422 model_not_found``
      (not in the catalogue), with **nothing written** — the codes
      `PUT /api/providers/default` already uses. A runtime without the hook
      answers ``501 model_switch_unsupported``. A **subagent** session
      (``parent_id`` set / ``kind=subagent``) is read-only, so any patch carrying
      `model` answers ``409 subagent_read_only`` (``{"session": id}``) and writes
      nothing; `title`/`cwd` keep their pre-§33 behaviour.
    * None of the three changes `updated_at` / `pinned_at` / `status` — an edit
      must never reorder `items`, invalidate a paging cursor, or move a pinned
      row.
    * `agent` rebinds the **future** turns to that engine (T812, host-only). The
      id must be one this daemon can really serve, judged by the **same**
      function the create path uses (``_require_bindable_agent``, T1049): a
      listed-but-unservable id (``nini`` with no core store behind the daemon)
      answers ``422 agent_not_available`` and writes nothing — never the ``501``
      that means "this daemon has no rebind hook at all", and never a 200 whose
      row was quietly absorbed by the built-in engine.
    * A body without any field (or with all empty) is ``422 invalid_patch``.
    * Unknown session → ``404 not_found``. One `session.updated` is published per
      changed field group (a `title`+`cwd` pair still emits one; a `model`
      switch emits its own).
    * The payload is the same dump as ``GET /api/sessions/{id}`` (including the
      optional `last_turn`), so a client can replace its cached row with it.
    """
    runtime = runtime_of(request)
    raw_title = body.title if body is not None else None
    raw_cwd = body.cwd if body is not None else None
    raw_model = body.model if body is not None else None
    raw_agent = body.agent if body is not None else None
    raw_project = body.project if body is not None else None
    title: str | None = None
    if raw_title is not None:
        title = raw_title.strip()
        if not 1 <= len(title) <= SESSION_TITLE_MAX:
            raise ApiError(
                422,
                "invalid_title",
                f"title must be 1..{SESSION_TITLE_MAX} characters after trimming",
            )
    clean_cwd = (raw_cwd or "").strip() or None
    model_ref = (raw_model or "").strip() or None
    clean_project = (raw_project or "").strip() or None
    if clean_project is not None and clean_project == ECHO_PROJECT_ID:
        raise ApiError(400, "invalid_project", "echo 是服务端兜底项目，不能显式指定")
    target_agent: str | None = None
    if raw_agent is not None:
        target_agent = raw_agent.strip()
        if not target_agent:
            raise _invalid_agent("agent must not be blank")
    if (
        title is None
        and clean_cwd is None
        and model_ref is None
        and target_agent is None
        and clean_project is None
    ):
        raise ApiError(
            422,
            "invalid_patch",
            'PATCH /api/sessions/{id} needs "title", "cwd", "project", "model" and/or "agent"',
        )
    project_root: Path | None = None
    if clean_project is not None:
        # T812: `project` moves the session to a project root (same resolution
        # as `POST /api/sessions`); a guest without `projects.select` was
        # refused by the rpc gate before reaching here.
        project_root = await _project_root_for_create(runtime, clean_project)
        if project_root is None:
            raise not_found(f"project {clean_project!r} has no root path")
        if clean_cwd is None:
            clean_cwd = str(project_root)
    cwd: str | None = None
    if clean_cwd is not None:
        if project_root is not None:
            candidate = Path(clean_cwd).expanduser()
            if not candidate.is_absolute():
                candidate = project_root / candidate
            candidate = real_path(candidate)
            if not candidate.is_dir():
                raise unprocessable(f"cwd {clean_cwd!r} is not a directory")
            if not _path_within(candidate, project_root):
                raise ApiError(
                    422,
                    "cwd_outside_project",
                    f"cwd {candidate} is outside project {project_root}",
                )
            cwd = str(candidate)
        else:
            # R1's writable set: workspace ∪ registered project roots. The
            # registry raises the same `403 root_not_allowed` as create.
            resolved = await request.app.state.workspaces.resolve(clean_cwd)
            if not resolved.is_dir():
                raise unprocessable(f"cwd {clean_cwd!r} is not a directory")
            cwd = str(resolved)
    session = await _session_or_404(request, session_id)
    current_engine = str(session_wire(session).get("engine") or NINI_ENGINE)
    if model_ref is not None and _is_subagent(session):
        # Contract §33: a subagent session is read-only in the UI (it is part of
        # its parent's turn, not a conversation the user drives). Switching its
        # model would rewrite a row the user cannot otherwise edit, so the whole
        # model field is refused — `title`/`cwd` keep their pre-§33 behaviour.
        raise ApiError(
            409,
            "subagent_read_only",
            f"session {session_id} is a read-only subagent; its model cannot be switched",
            extra={"session": session_id},
        )
    if target_agent is not None and model_ref is not None and target_agent != NINI_ENGINE:
        # T812 model matrix: only nini keeps the model picker. Decided before
        # the runtime hook so a router without `bind_session_agent` still
        # answers the documented 422 instead of a 501.
        raise _model_not_applicable(target_agent)
    if target_agent is not None:
        # T1049/T1090: a rebind is the create path's judgement, not a second one.
        # Reachability note (T1090): the real `AgentRouter` carries no
        # `bind_session_agent` (only core / the stub / test doubles do), so the
        # "router has a binder but no core profile" shape is not reachable from a
        # shipped config today — this ordering check is defensive hardening for a
        # future router that proxies core, not a fix for a known live path.
        # The very same `_require_bindable_agent` decides here, so an id the
        # directory lists but this daemon cannot serve (`nini` on a daemon with
        # no core store — single adapter, or a router without a
        # `transport="core"` profile) is `422 agent_not_available`, **before**
        # the capability check: "the operation is unsupported" (501) and "the
        # agent you named is not available here" (422) are different answers,
        # and a client acts on them differently. Without this, a runtime that
        # *does* have a binder silently wrote the row onto the built-in engine
        # (the same absorption T1034 removed from `POST /api/sessions`).
        await _require_bindable_agent(runtime, target_agent)
        # T1089: `echo` is a *judgement* refusal (400 `invalid_agent`), not a
        # capability one, so it is decided here with the judgement — before the
        # binder probe, which is what `POST /api/sessions` already does
        # (`_create_binding`). Otherwise a daemon that has no `bind_session_agent`
        # answers `501 agent_switch_unsupported` to a body the create path calls
        # `400`: "this daemon cannot rebind" is not what is wrong with naming the
        # reserved bucket.
        if target_agent == ECHO_ENGINE:
            raise _invalid_agent("echo 是服务端兜底，不能显式指定")
    binder = getattr(runtime, "bind_session_agent", None)
    if target_agent is not None and not callable(binder):
        raise ApiError(
            501,
            "agent_switch_unsupported",
            "this runtime cannot bind a session to an agent (no `bind_session_agent`)",
        )
    if (
        model_ref is not None
        and target_agent is None
        and not callable(getattr(runtime, "set_session_model", None))
    ):
        raise ApiError(
            501,
            "model_switch_unsupported",
            "this runtime cannot switch a session's model (no `set_session_model` support)",
        )
    renamer = getattr(runtime, "rename_session", None)
    if (title is not None or cwd is not None) and not callable(renamer):
        raise ApiError(
            501,
            "rename_unsupported",
            "this runtime cannot rename sessions (no `rename_session` support)",
        )
    updater = getattr(runtime, "update_session", None)
    if cwd is not None and not callable(updater):
        raise ApiError(
            501,
            "cwd_unsupported",
            "this runtime cannot move a session (no `update_session` support)",
        )
    session: Any = None
    if target_agent is not None:
        # T812: host-only rebinding. `nini` keeps the model picker (validated by
        # the runtime), every other agent owns its model so naming one beside
        # `model` is explicitly refused. `echo` was already refused above, by the
        # judgement (T1089), exactly like `_create_binding` refuses it on create.
        if target_agent == NINI_ENGINE:
            engine = NINI_ENGINE
            stored: str | None = None
        else:
            # T1089: no second judgement here. `target_agent` is byte-for-byte
            # what `_require_bindable_agent` above just accepted (both read the
            # same stripped value), so re-deciding it — let alone with a copy of
            # the rule — could only ever disagree with the create path.
            engine = target_agent
            stored = target_agent
        if model_ref is not None and engine != NINI_ENGINE:
            raise _model_not_applicable(engine)
        try:
            session = await binder(session_id, stored, model_ref if engine == NINI_ENGINE else None)
        except Exception as exc:  # noqa: BLE001 - map core/stub typed codes
            code = str(getattr(exc, "code", "") or "")
            if code in {"invalid_model_ref", "model_not_found"}:
                raise ApiError(422, code, str(exc)) from None
            raise
    elif model_ref is not None:
        if current_engine != NINI_ENGINE:
            raise _model_not_applicable(current_engine)
        # Model first: it is the only field that can still fail *after* the 404
        # (catalogue validation), so a rejected ref leaves title/cwd unwritten.
        session = await _switch_session_model(runtime, session_id, model_ref)
    if title is not None or cwd is not None:
        if callable(updater):
            session = await updater(session_id, title=title, cwd=cwd)
        else:  # title-only on a §35 runtime: exactly the pre-R2 call
            session = await renamer(session_id, title or "")
    if session is None:
        session = await _session_or_404(request, session_id)
    payload = _dump_session(runtime, session)
    await _attach_summaries(runtime, [payload])
    last_turn = await _last_turn_of(runtime, session_id)
    if last_turn is not None:
        payload["last_turn"] = last_turn
    return {"session": payload}


async def _switch_session_model(runtime: Any, session_id: str, ref: str) -> Any:
    """``runtime.set_session_model`` with the catalogue codes mapped to 422.

    Core raises typed errors with a machine ``code`` but a 500 status (it is not
    an HTTP layer), and the in-repo stub does the same; the route is the one
    place that turns them into the documented ``422`` body. An unknown session
    (``SessionNotFound`` is a ``LookupError``) stays a 404.
    """
    try:
        return await runtime.set_session_model(session_id, ref)
    except (LookupError, KeyError):
        raise not_found(f"unknown session {session_id}") from None
    except Exception as exc:  # noqa: BLE001 - map known core codes, re-raise the rest
        code = str(getattr(exc, "code", "") or "")
        if code in {"invalid_model_ref", "model_not_found"}:
            raise ApiError(422, code, str(exc)) from None
        raise


@router.delete("/sessions/{session_id}")
async def delete_session(request: Request, session_id: str) -> dict[str, Any]:
    await _session_or_404(request, session_id)
    await runtime_of(request).delete_session(session_id)
    return {"ok": True, "session_id": session_id}


@router.post("/sessions/{session_id}/pin")
async def pin_session(request: Request, session_id: str) -> dict[str, Any]:
    """Pin a session (contract §32). Idempotent: re-pinning changes nothing.

    → ``{ok: true, session: Session}`` with `pinned_at` set. The runtime
    publishes one `session.updated` carrying the full session when the stored
    state actually changed; `updated_at` is deliberately left alone so pinning
    never reorders `items`. Unknown session → `404 not_found`.
    """
    return await _set_pin(request, session_id, pinned=True)


@router.delete("/sessions/{session_id}/pin")
async def unpin_session(request: Request, session_id: str) -> dict[str, Any]:
    """Unpin a session (contract §32). Idempotent: unpinning an unpinned session is a no-op."""
    return await _set_pin(request, session_id, pinned=False)


async def _set_pin(request: Request, session_id: str, *, pinned: bool) -> dict[str, Any]:
    runtime = runtime_of(request)
    pinner = getattr(runtime, "pin_session", None)
    if not callable(pinner):
        raise ApiError(
            501,
            "pin_unsupported",
            "this runtime cannot pin sessions (no `pin_session` support)",
        )
    await _session_or_404(request, session_id)
    session = await pinner(session_id, pinned=pinned)
    return {"ok": True, "session": _dump_session(runtime, session)}


@router.post("/sessions/{session_id}/loop", status_code=201)
async def start_loop(request: Request, session_id: str, body: StartLoopIn) -> dict[str, Any]:
    """Start supervised loop mode on one session (``/loop``, core only).

    → ``201 {"loop": <state>}``. While it runs, **every** tool call of this
    session (and of its subagent tree) is auto-approved without a dialog; the
    only retained behaviours are the acknowledgement, the ``loop.auto_approved``
    audit and this DELETE. See ``docs/API.md`` §21 for the risk statement.

    * an empty/blank ``goal`` → ``422 bad_request`` (nothing started);
    * ``acknowledged`` missing or not literally ``true`` → the engine refuses
      (**409 loop_not_acknowledged**) *before* any state or bypass exists;
    * a run is already active → ``409 loop_already_running``;
    * an agent that cannot serve ``/loop`` (opencode/ACP) → ``501
      loop_unsupported`` — a core profile may not lend its bit to it.
    """
    goal = str(body.goal or "").strip()
    if not goal:
        raise ApiError(422, "bad_request", "loop goal must not be empty")
    budgets = _loop_budgets(body.budgets)
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook = _loop_hook_of(runtime, "start_loop")
    state = await _loop_call(
        hook,
        session_id,
        goal,
        budgets=budgets,
        acknowledged=body.acknowledged is True,
    )
    return {"loop": state}


@router.get("/sessions/{session_id}/loop")
async def get_loop(request: Request, session_id: str) -> dict[str, Any]:
    """Current loop state, or ``{"loop": null}`` when there is none (200).

    No loop is the ordinary case, not an error: a client polls this to render
    "no run" without treating 404 as a failure. A state read back from disk
    after a daemon restart is reported as ``paused`` (it never resumes itself).
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook = _loop_hook_of(runtime, "loop_status")
    return {"loop": await _loop_call(hook, session_id)}


@router.delete("/sessions/{session_id}/loop")
async def stop_loop(
    request: Request, session_id: str, body: StopLoopIn | None = None
) -> dict[str, Any]:
    """Stop the run (idempotent), reporting the final state or ``null``.

    Core clears the tool bypass **before** it aborts the turn, so a tool that is
    about to run while the abort unwinds can never be auto-approved one last
    time. Calling this again (or on a session that never looped) is a 200:
    stopping something already stopped is not a client mistake.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    status_hook = _loop_hook_of(runtime, "loop_status")
    if await _loop_call(status_hook, session_id) is None:
        return {"loop": None}
    hook = _loop_hook_of(runtime, "stop_loop")
    reason = (body.reason if body and body.reason else "stopped") or "stopped"
    return {"loop": await _loop_call(hook, session_id, reason)}


@router.post("/sessions/{session_id}/loop/resume")
async def resume_loop(request: Request, session_id: str) -> dict[str, Any]:
    """Continue a **paused** run (a restart always restores it as paused).

    → ``200 {"loop": <state>}`` with ``status == "running"``. Resuming anything
    that is not paused is ``409 loop_not_paused`` — including a run that already
    finished, which must be started again (a new acknowledgement) instead.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook = _loop_hook_of(runtime, "resume_loop")
    return {"loop": await _loop_call(hook, session_id)}


@router.patch("/sessions/{session_id}/loop")
async def patch_loop(request: Request, session_id: str, body: PatchLoopIn) -> dict[str, Any]:
    """One resource, three verbs (design §6.2):

    * ``{"action": "pause"}`` → ``200``, ``status == "paused"``. Stops opening
      rounds but **keeps the tool grant** (design §3.4: pause is not a stop), so
      ``resume`` continues without a new acknowledgement. Pausing a paused run is
      a 200 no-op; pausing a stopped/done run is ``409 loop_not_running``.
    * ``{"action": "resume"}`` → the same engine call as ``POST .../loop/resume``
      (``409 loop_not_paused`` when the run is not paused).
    * ``{"action": "done"}`` → the user judges the run complete: ``status ==
      "done"``, ``last_reason == "user_done"``, and the bypass is **cleared**.
      Idempotent for an already-done run.

    An unknown action is ``422 bad_request`` and changes nothing.
    """
    action = str(body.action or "").strip().lower()
    if action not in LOOP_PATCH_ACTIONS:
        raise ApiError(
            422,
            "bad_request",
            f"unknown loop action {body.action!r} "
            f"(allowed: {', '.join(sorted(LOOP_PATCH_ACTIONS))})",
        )
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook_name = {"pause": "pause_loop", "resume": "resume_loop", "done": "done_loop"}[action]
    hook = _loop_hook_of(runtime, hook_name)
    return {"loop": await _loop_call(hook, session_id)}


@router.get("/sessions/{session_id}/loop/audit")
async def loop_audit(
    request: Request,
    session_id: str,
    last: int = 50,
    round: int | None = None,
) -> dict[str, Any]:
    """The newest ``loop.auto_approved`` calls of this session (read-only).

    → ``{"items": [{"tool", "argv_digest", "at", "round"}, …]}``, oldest-first.
    ``last`` defaults to 50 and is clamped to ``1..200``; ``round`` narrows to
    one round. A session that never looped answers an empty list — auditing is a
    read, not a resource that has to exist.

    Only the digest is returned (``sha256(json(argv))[:16]``): argv may hold
    secrets, so the audit trail is a one-way fingerprint, never the command.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook = _loop_hook_of(runtime, "loop_audit")
    items = await _loop_call(hook, session_id, last=last, round=round)
    return {"items": list(items or [])}


@router.get("/sessions/{session_id}/console-log")
async def console_log(
    request: Request, session_id: str, limit: int = 50, before: str | None = None
) -> dict[str, Any]:
    """One page of model-call history (`/consolelog`, 2026-12-08).

    → ``{"items": [...], "has_more": bool, "next_before": str|null,
    "source": "db"|"memory"}``, newest first.

    Finished calls come from the v9 ``console_calls`` table (they survive a
    daemon restart), a call still streaming is prepended from the in-memory
    ring. A record is a *summary*: message/tool counts, provider usage, a
    200-char preview and the prefix fingerprint (hashes only) — never the
    transcript or tool arguments.

    ``limit`` defaults to 50 and is capped at 200. ``before`` is the opaque
    ``call_id`` of the last row the client already has (exclusive, keyset on
    ``(started_at, rowid)`` so same-millisecond calls cannot be skipped).
    A runtime with no such hook (an agent that keeps no model-call history)
    answers ``501 console_log_unsupported``.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook = getattr(runtime, "console_log_page", None)
    if callable(hook):
        page = await hook(session_id, limit=limit, before=before)
        return dict(page)
    legacy = getattr(runtime, "console_log", None)
    if not callable(legacy):
        raise ApiError(
            501,
            "console_log_unsupported",
            "this runtime keeps no model-call log (no `console_log`)",
        )
    result = legacy(session_id, limit=limit)
    if inspect.isawaitable(result):
        result = await result
    items = [dict(item) for item in (result or [])]
    return {"items": items, "has_more": False, "next_before": None, "source": "memory"}


#: `/compact` (2026-12-08): how many newest request units may stay verbatim.
#: Mirrors `nini_core.agent.COMPACT_KEEP_MIN/MAX` — duplicated here because the
#: service maps the *request* onto a documented range before the engine sees it
#: (a client asking for 999 gets 40, not a silent engine-side clamp it cannot
#: predict). Also the engine clamps again, so a direct runtime caller is safe.
COMPACT_KEEP_MIN = 2
COMPACT_KEEP_MAX = 40


def _compact_keep(raw: int | None) -> int:
    """Clamp a client ``keep`` into ``2..40`` (``None`` = the engine default 6)."""
    if raw is None:
        return 6
    return max(COMPACT_KEEP_MIN, min(COMPACT_KEEP_MAX, int(raw)))


@router.post("/sessions/{session_id}/compact")
async def compact_session(
    request: Request, session_id: str, payload: CompactIn | None = None
) -> dict[str, Any]:
    """Fold the older transcript into a summary (`/compact`, 2026-12-08).

    Manual and **lossless**: the summary changes the *request window* only — the
    stored messages all stay readable through ``GET …/messages``. The body is
    optional (``{"keep": 6}``); ``keep`` is clamped into ``2..40``.

    → ``{"session", "floor", "count", "summary_chars", "dropped_messages",
    "kept_messages", "before_chars", "after_chars", "usage": {...}}``.

    ``before_chars`` / ``after_chars`` are **estimates** of what the next request
    would carry, measured in characters: the rendered length of the folded
    segment plus the kept tail, versus the summary plus that same tail (see
    ``docs/API.md`` — not a token count, and images count as their text only).

    Typed refusals, all leaving the session untouched:

    * ``409 turn_running`` — a turn is live (the transcript it would summarise is
      still growing);
    * ``409 compact_running`` — another compaction holds this session;
    * ``400 nothing_to_compact`` — fewer than two request units would be folded;
    * ``502 compact_failed`` — the model call failed or returned nothing;
    * ``501 compact_unsupported`` — the owning agent keeps its context on its own
      side (an ACP agent behind the router).
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    hook = getattr(runtime, "compact", None)
    if not callable(hook):
        raise ApiError(
            501,
            "compact_unsupported",
            "this runtime cannot compact a session's context (no `compact`)",
        )
    keep = _compact_keep(payload.keep if payload is not None else None)
    try:
        result = await hook(session_id, keep=keep)
    except Exception as exc:  # noqa: BLE001 - only `session_busy` is renamed
        if getattr(exc, "code", None) != "session_busy":
            raise
        # The client-facing contract calls *this* refusal `turn_running`: "a turn
        # holds the transcript, retry after it finishes" — distinct from a plain
        # prompt collision, and the body still carries `running_ms`.
        running_ms = int(getattr(exc, "running_ms", 0) or 0)
        raise ApiError(
            409,
            "turn_running",
            f"a turn is still running for this session ({running_ms / 1000:.1f}s)"
            if running_ms
            else "a turn is still running for this session",
            extra={"running_ms": running_ms},
        ) from None
    return dict(result)


@router.get("/sessions/{session_id}/messages")
async def list_messages(
    request: Request,
    session_id: str,
    limit: int | None = None,
    before: str | None = None,
) -> dict[str, Any]:
    """One page of history, newest page by default.

    * `?limit=50` → the **last** 50 messages, ascending (ready to append/render).
    * `?limit=50&before=<oldest_seq>` → the 50 messages before that page.
    * `before` also accepts a `message_id`.
    * No `limit` → the pre-pagination default (200), so old clients are unaffected.

    `truncated` (additive, bool) says whether this answer covers the *whole*
    session. It is `true` when older messages exist that this route cannot hand
    out — the serving window (`SNAPSHOT_LIMIT`) or an agent-side cap ended the
    read — and `false` when `has_more` alone explains it (page back with
    `before`). A runtime that owns a `before` cursor of its own (ACP bridge) is
    read straight through, so it pages to the first message and reports
    `truncated: false`; a runtime without one (core, adapter v1) is windowed
    locally, and its window edge is reported as `truncated: true` with
    `has_more: true` — never as "the history starts here".

    Ordering and event semantics are untouched: this is a read-only REST view, and
    `last_seq` is not involved.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    page_limit = (
        MESSAGES_DEFAULT_LIMIT if limit is None else max(1, min(int(limit), MESSAGE_PAGE_MAX))
    )
    return await _history_page(runtime, session_id, page_limit, before)


@router.get("/sessions/{session_id}/snapshot")
async def session_snapshot(
    request: Request, session_id: str, limit: int | None = None
) -> dict[str, Any]:
    """Cold start in one call (v1.1 §11.2): session, messages with parts, last_seq.

    `last_seq` is captured *before* reading state so a client that reconnects with
    `?since=last_seq` can only see duplicates (dedupe by seq), never gaps.

    `?limit=50` returns only the newest 50 messages and says `has_more` /
    `oldest_seq`, which is what makes "open at the latest message" cheap for a
    long session. `last_seq` is unaffected.

    `truncated` (additive, bool) says whether these messages are the whole
    session; without a limit the read still stops at `SNAPSHOT_LIMIT`, so a long
    session answers `truncated: true` and `oldest_seq` points at the oldest row it
    actually carries instead of claiming `1`.

    T1220: on a runtime that answers `history_page` the store serves the asked
    page directly, so `?limit=50` reads 50 message rows instead of materializing
    the whole 1000-row window (twice on core's snapshot path).
    """
    state = request.app.state
    last_seq = state.stream.seq
    runtime = runtime_of(request)
    session = await _session_or_404(request, session_id)
    page_limit = SNAPSHOT_LIMIT if limit is None else max(1, min(int(limit), MESSAGE_PAGE_MAX))
    sliced = await _window_page(runtime, session_id, page_limit, None)
    if sliced is not None:
        return {
            "session": _dump_session(state.runtime, session),
            "messages": sliced["items"],
            "last_seq": last_seq,
            "has_more": sliced["has_more"],
            "oldest_seq": sliced["oldest_seq"],
            "truncated": sliced["truncated"],
        }
    session, messages, unproven = await _snapshot_state(request, session_id)
    window, dropped = _message_window(_as_messages(messages))
    truncated = dropped > 0 or unproven
    base = dropped if dropped > 0 else (1 if unproven else 0)
    page_limit = len(window) if limit is None else max(1, min(int(limit), MESSAGE_PAGE_MAX))
    page, has_more, oldest_seq, start = _paged(window, page_limit, base=base, truncated=truncated)
    return {
        "session": _dump_session(state.runtime, session),
        "messages": [
            _dump_page_item(message, base + start + index + 1) for index, message in enumerate(page)
        ],
        "last_seq": last_seq,
        "has_more": has_more,
        "oldest_seq": oldest_seq,
        "truncated": truncated,
    }


@router.post("/sessions/{session_id}/prompt")
@answers_a_waiter
async def prompt(
    request: Request, session_id: str, body: PromptIn, response: Response
) -> dict[str, Any]:
    # An image on its own is a valid prompt ("what is wrong with this screen?"),
    # so the empty-text guard only applies when there is nothing attached.
    if not body.text.strip() and not body.attachments:
        raise unprocessable("prompt text must not be empty")
    client_request_id = client_request_id_of(body, request)
    await _session_or_404(request, session_id)
    # T825 (contract §43.9.8): a guest over its user-level token quota refuses
    # a NEW prompt with 429 quota_exceeded; an already-running turn is untouched.
    refusal = await usage_mod.prompt_quota_refusal(request.app.state, _actor_of(request))
    if refusal is not None:
        raise refusal
    result = await call_prompt(
        runtime_of(request),
        session_id,
        body.text,
        body.attachments,
        client_request_id,
        queue=body.queue,
        priority=body.priority,
        delivery=body.delivery,
        author=message_author(request.app.state, _actor_of(request)),
    )
    status, payload = _prompt_receipt(session_id, result)
    response.status_code = status
    return payload


def _prompt_receipt(session_id: str, result: Any) -> tuple[int, dict[str, Any]]:
    """Map what `runtime.prompt` returned to (HTTP status, body) — §28 + §36.

    The runtime owns the semantics; the route only *classifies* the answer, and
    never rewrites or invents a field (`delivery_state`, `kept_partial`,
    `position` … are all the runtime's, so a client cannot be told a state the
    engine did not report).

    | runtime result                                    | status | body                      |
    | ------------------------------------------------- | ------ | ------------------------- |
    | `{"delivered": "steer", ...}` (live turn)          | 200    | verbatim (§36 steer)      |
    | `{"delivered": "turn", ...}` (steer on idle)       | 200    | verbatim (§36 degrade)    |
    | `{"aborted": …, "queued_next": false}` (break A)   | 200    | verbatim (new turn runs)  |
    | `{"aborted": …, "queued_next": true}` (break B)    | 202    | verbatim (sits at head)   |
    | any other dict — §28 receipt, or an older runtime  | 202    | verbatim (§28 default)    |
    | a plain message id (str)                           | 200    | `{session, message_id}`   |

    The last two rows are the pre-§36 contract, which is why a request without
    `delivery` behaves exactly as it did before: a queued prompt is a dict
    (202 + `queue_id`/`position`), a started turn is an id (200).
    """
    if not isinstance(result, dict):
        return 200, {"session": session_id, "message_id": result}
    delivered = result.get("delivered")
    if isinstance(delivered, str) and delivered in {"steer", "turn"}:
        # §5: `delivered` only ever says steer/turn; break uses `aborted`.
        return 200, result
    if "aborted" in result:
        # break: exit A retired the old turn (its message *is* the next turn),
        # exit B did not, so the message is a 202 head-of-queue receipt.
        return (202 if result.get("queued_next") else 200), result
    return 202, result


async def _maybe_await(value: Any) -> Any:
    """Runtimes may expose queue helpers as sync (in-memory) or async methods."""
    if inspect.isawaitable(value):
        return await value
    return value


@router.get("/sessions/{session_id}/queue")
async def get_queue(request: Request, session_id: str) -> dict[str, Any]:
    """Contract §28: the waiting prompts, oldest first (never base64)."""
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    fn = getattr(runtime, "queue_items", None)
    if not callable(fn):
        return {"items": []}
    return {"items": list(await _maybe_await(fn(session_id)) or [])}


@router.delete("/sessions/{session_id}/queue")
async def clear_queue(request: Request, session_id: str) -> dict[str, Any]:
    """Contract §28: drop every waiting prompt and report what was removed."""
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    fn = getattr(runtime, "clear_queue", None)
    if not callable(fn):
        return {"removed": 0, "items": []}
    result = await _maybe_await(fn(session_id, reason="user"))
    return {"removed": int(result.get("removed") or 0), "items": result.get("items") or []}


@router.delete("/sessions/{session_id}/queue/{queue_id}")
async def remove_queue_item(request: Request, session_id: str, queue_id: str) -> dict[str, Any]:
    """Contract §28: drop one waiting prompt (404 when it is not queued)."""
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    fn = getattr(runtime, "remove_queue_item", None)
    if not callable(fn):
        raise not_found(f"unknown queue item {queue_id}")
    removed = bool(await _maybe_await(fn(session_id, queue_id, reason="user")))
    if not removed:
        raise not_found(f"unknown queue item {queue_id}")
    return {"removed": True}


@router.post("/sessions/{session_id}/queue/{queue_id}/promote")
async def promote_queue_item(request: Request, session_id: str, queue_id: str) -> dict[str, Any]:
    """Contract §28: move one waiting prompt to the head (stable move)."""
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    fn = getattr(runtime, "promote_queue_item", None)
    if not callable(fn):
        raise ApiError(404, "queue_item_not_found", f"unknown queue item {queue_id}")
    result = await _maybe_await(fn(session_id, queue_id))
    if not result:
        raise ApiError(404, "queue_item_not_found", f"unknown queue item {queue_id}")
    return result


@router.post("/sessions/{session_id}/abort")
async def abort(request: Request, session_id: str) -> dict[str, Any]:
    await _session_or_404(request, session_id)
    runtime = runtime_of(request)
    # Contract §28: abort also clears the queue and reports the dropped drafts.
    detailed = getattr(runtime, "abort_with_cleared", None)
    if callable(detailed):
        result = await detailed(session_id)
        return {
            "ok": True,
            "session_id": session_id,
            "aborted": bool(result.get("aborted")),
            "cleared": result.get("cleared") or [],
        }
    # Idempotent: with no turn running this publishes nothing and reports
    # `aborted: false`, so a client that retries after a timeout is harmless.
    result = await runtime.abort(session_id)
    return {"ok": True, "session_id": session_id, "aborted": bool(result), "cleared": []}


@router.get("/sessions/{session_id}/turn")
async def session_turn(request: Request, session_id: str) -> dict[str, Any]:
    """Read-only turn lifecycle probe: ``{running, closing, since_ms}`` (T1157/T1158).

    A client that just saw `message.completed` / row `idle` / `turn.finished`
    asks this instead of guessing whether the next prompt would collide with a
    still-closing turn task. It is also the read-only replacement for using
    `POST /force-idle` as a probe (a write route must not be used to ask a
    question): `running: false, closing: false, since_ms: 0` is the same gate
    `POST /prompt` uses, without any side effect.
    """
    await _session_or_404(request, session_id)
    return turn_state(runtime_of(request), session_id)


@router.post("/sessions/{session_id}/force-idle")
async def force_idle(request: Request, session_id: str) -> dict[str, Any]:
    """Recover from a stuck ``running`` row — never from a live turn.

    The client calls this after a ``409 session_busy`` whose body says the turn
    has been running for 0 ms (a status row nobody reset), then retries once. A
    runtime that still has a live task answers 409 here too, so this endpoint
    cannot kill real work; it only clears bookkeeping + settles stale approvals.
    """
    runtime = runtime_of(request)
    await _session_or_404(request, session_id)
    reset = getattr(runtime, "force_idle", None)
    if callable(reset):
        return await reset(session_id)  # type: ignore[no-any-return]
    agent = getattr(runtime, "agent", None)
    if agent is not None and hasattr(agent, "is_running") and agent.is_running(session_id):
        info = agent.running_info(session_id) if hasattr(agent, "running_info") else {}
        running_ms = int(info.get("running_ms") or 0)
        raise ApiError(
            409,
            "session_busy",
            f"a turn is still running for this session ({running_ms / 1000:.1f}s)",
            extra={"running_ms": running_ms},
        )
    raise ApiError(
        501,
        "force_idle_unsupported",
        "this runtime cannot reset a session status",
    )


# --------------------------------------------------------------------- permissions
@router.get("/permissions")
async def list_permissions(
    request: Request, session: str | None = Query(default=None)
) -> dict[str, Any]:
    """The host-only approval queue (T804 rule ③).

    The host reads the whole queue (optionally narrowed by `?session=`); a guest
    reads **only the requests it opened**. The filter is the caller's identity,
    not the query: passing another session id cannot surface somebody else's
    request (the answer is just shorter).
    """
    approvals = getattr(request.app.state, "approvals", None)
    if approvals is None:
        return {"items": [], "total": 0}
    # A row past `timeout_s` is settled here, before anybody reads it — the same
    # lazy sweep a resolve does, so a queued ask cannot outlive its window just
    # because no host clicked.
    await approvals.expire_due()
    actor = _actor_of(request)
    items = approvals.visible(request.app.state, actor, session=session)
    # T929: the *runtime* ledger's pending approvals are the other truth a
    # reconnecting client has to be able to pull (`GET` used to answer only the
    # host-only queue, so a lost `permission.requested` was unrecoverable and a
    # replay could redraw a card the row had already closed). Only **pending**
    # rows are listed here, so a settled one disappears on the next resync.
    runtime = getattr(request.app.state, "runtime", None)
    lister = getattr(runtime, "pending_permissions", None)
    if callable(lister):
        scope = scope_of(request)
        rows = await lister(session)
        for row in rows or []:
            rid = row.get("id")
            if not isinstance(rid, str) or not rid:
                continue
            if gp.is_guest(actor) and not gp.is_host_access(actor):
                # Same caller-identity filter as the host-only queue: a visitor
                # sees the requests its own turn opened, never another's.
                if not _pending_row_owned_by_guest(row, scope.guest_identity()):
                    continue
            view = await approvals_mod.pending_permission_view(request.app.state, row)
            items.append(_runtime_permission_view(view, host_only=bool(view.get("host_only"))))
    return {"items": items, "total": len(items)}


@router.get("/permissions/{request_id}")
async def get_permission(request: Request, request_id: str) -> dict[str, Any]:
    """T1129: one approval's state over HTTP (host only, no tool payload).

    The e2e check "this ask is still pending" used to open the daemon's sqlite
    file read-only — a storage-shape assumption whose failure looked like an
    empty product bug. This read answers the state from the two ledgers the
    daemon already owns: the host-only queue and the runtime permission row
    (core's `permissions` table / adapter / stub). `payload` is deliberately
    omitted: it can carry command text, file contents or diff bodies.
    """
    if not gp.is_host_access(_actor_of(request)):
        raise ApiError(
            403,
            "guest_forbidden",
            "only the host may read an approval",
            extra={"capability": "sessions.read", "reason": "host_only"},
        )
    approvals = getattr(request.app.state, "approvals", None)
    if approvals is not None:
        await approvals.expire_due()
        host_row = approvals.lookup(request_id)
        if host_row is not None:
            return _permission_read_view(host_row.view(), request_id, host_only=True)
    row = await approvals_mod.permission_row(request.app.state, request_id)
    if row is None:
        runtime = getattr(request.app.state, "runtime", None)
        lister = getattr(runtime, "pending_permissions", None)
        if callable(lister):
            for candidate in await lister() or []:
                if isinstance(candidate, Mapping) and candidate.get("id") == request_id:
                    row = dict(candidate)
                    break
    if row is None:
        raise not_found(f"unknown permission {request_id}")
    view = await approvals_mod.pending_permission_view(request.app.state, row)
    return _permission_read_view(view, request_id, host_only=bool(view.get("host_only")))


def _permission_read_view(
    row: Mapping[str, Any], request_id: str, *, host_only: bool
) -> dict[str, Any]:
    """The narrow read shape of one approval — never `payload`."""
    capability = row.get("capability") or row.get("tool")
    out: dict[str, Any] = {
        "id": row.get("id") or request_id,
        "session": row.get("session"),
        "message_id": row.get("message_id"),
        "tool": row.get("tool") or capability,
        "capability": capability,
        "title": row.get("title") or "",
        "status": row.get("status") or "pending",
        "decision": row.get("decision"),
        "by": row.get("by"),
        "reason": row.get("reason"),
        "resolved_by_source": row.get("resolved_by_source"),
        "host_only": host_only,
        "created_at": _wire_ts(row.get("created_at")),
        "expires_at": _wire_ts(row.get("expires_at")),
        "resolved_at": _wire_ts(row.get("resolved_at")),
    }
    if isinstance(row.get("author"), Mapping):
        out["author"] = dict(row["author"])
    if isinstance(row.get("requested_by"), Mapping):
        out["requested_by"] = dict(row["requested_by"])
    return out


def _wire_ts(value: Any) -> str | None:
    """A ledger timestamp as the wire ISO string (``None`` stays ``None``)."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return iso(value)
    if isinstance(value, str):
        try:
            return iso(parse_ts(value))
        except ValueError:
            return value
    return None


def _pending_row_owned_by_guest(row: Mapping[str, Any], identity: str | None) -> bool:
    """Does this ledger row's `author` name the calling visitor (T1137 set)?"""
    return author_matches(row.get("author"), identity)


def _runtime_permission_view(row: Mapping[str, Any], *, host_only: bool) -> dict[str, Any]:
    """One pending runtime approval row in the §21 read shape."""
    return {
        "id": row.get("id"),
        "session": row.get("session"),
        "message_id": row.get("message_id"),
        "tool": row.get("tool"),
        "title": row.get("title") or "",
        "payload": row.get("payload") or {},
        "status": row.get("status") or "pending",
        "host_only": bool(host_only),
        "created_at": _wire_ts(row.get("created_at")),
        "expires_at": _wire_ts(row.get("expires_at")),
    }


@router.post("/permissions/{request_id}")
async def resolve_permission(
    request: Request, request_id: str, body: PermissionIn
) -> dict[str, Any]:
    if body.source is not None and body.source not in PERMISSION_SOURCES:
        raise bad_request(
            "source may only be 'user', 'auto', or 'yes'",
            code="bad_source",
        )
    source = body.source or "user"
    approvals = getattr(request.app.state, "approvals", None)
    host_only = approvals.lookup(request_id) if approvals is not None else None
    if host_only is not None:
        # T804 rule ①-2: only the machine owner settles a host-only request. The
        # rpc gate refuses a guest before the route runs; this is the second
        # lock (a direct HTTP caller with a guest actor, or a future transport).
        if not gp.is_host_access(_actor_of(request)):
            raise ApiError(
                403,
                "host_only_approval",
                "only the host may resolve a host-only approval",
                extra={
                    "request_id": request_id,
                    "capability": sanitize_text(host_only.capability),
                },
            )
        row = await approvals.resolve(request_id, body.decision, body.by, source=source)
        effective = row.view() if row is not None else host_only.view()
        return {
            "ok": True,
            "request_id": request_id,
            "decision": effective.get("decision") or body.decision,
            "status": effective.get("status") or "resolved",
            "by": effective.get("by") or body.by,
            "scope": "once",
            "tool": None,
            "source": effective.get("resolved_by_source") or source,
            "host_only": True,
            "requested_by": effective.get("requested_by"),
            "channel": (effective.get("requested_by") or {}).get("channel"),
        }
    # T1028: the same second lock for a **model-initiated** ask. The rpc gate
    # already refused a guest before this route ran; this is the direct-HTTP /
    # future-transport answer, and it asks the same one question — who initiated
    # the turn — instead of "which capability is this". Only a guest pays for the
    # ledger read: the host is never gated by it.
    if gp.is_guest(_actor_of(request)) and not gp.is_host_access(_actor_of(request)):
        initiated = await host_only_for_request(request.app.state, request_id)
        if initiated is not None:
            tool, author = initiated
            # T1123: `row is None => host-only` is fail-closed, but an unknown
            # id and a guest's own turn used to look the same (and both answer
            # 403, not 404, so existence is never leaked). Name the reason:
            # `host_only_guest` = this visitor's own turn asked; anything else
            # (no ledger row / unattributed) is `host_only_unattributed`.
            raise ApiError(
                403,
                "host_only_approval",
                "only the host may resolve an approval the visitor's own turn triggered",
                extra={
                    "request_id": request_id,
                    "capability": sanitize_text(tool) if tool else tool,
                    "reason": "host_only_guest" if author else "host_only_unattributed",
                },
            )
    try:
        row = await _resolve_permission(
            runtime_of(request),
            request_id,
            body.decision,
            body.by,
            body.scope,
            body.tool,
            source,
        )
    except (LookupError, KeyError):
        raise not_found(f"unknown permission request {request_id}") from None
    # Report what the store holds, not what this caller asked for: a duplicate
    # (or conflicting) decision must not be echoed back as if it had applied.
    effective = row if isinstance(row, dict) else {}
    decision = effective.get("decision") or body.decision
    # §23 / T966 / T936: the effective scope is only meaningful for an allow, a
    # deny grants nothing, and the core runtime now says what it actually stored
    # (`scope`) plus an explicit downgrade when a `turn`/`session` request had
    # no live waiter (or the scope could not be stored). Echo *that*, not the
    # caller's requested scope — otherwise a UI shows a standing rule that was
    # never created.
    scope = (effective.get("scope") or body.scope) if decision == "allow" else "once"
    # Echo the tool the grant actually covers. The caller may omit it (`null` means
    # "this request's own tool"), so read it back from the stored row instead of
    # answering `null` to a UI that has to render "allowed for …".
    tool = None
    if decision == "allow":
        tool = body.tool or effective.get("tool") or None
    response: dict[str, Any] = {
        "ok": True,
        "request_id": request_id,
        "decision": decision,
        "status": effective.get("status") or "resolved",
        "by": effective.get("by") or body.by,
        "scope": scope,
        "tool": tool,
        "source": effective.get("resolved_by_source") or source,
    }
    if decision == "allow":
        for key in ("downgraded_from", "downgrade_reason", "downgrade_message"):
            if effective.get(key) is not None:
                response[key] = effective[key]
    return response


# --------------------------------------------------------------------- questions
def _question_payload(row: Mapping[str, Any]) -> dict[str, Any]:
    """One stored card -> the §40 ``Request`` shape (no internal columns)."""
    created = row.get("created_at")
    expires = row.get("expires_at")
    return {
        "id": row["id"],
        "session": row.get("session"),
        "tool_call_id": row.get("tool_call_id"),
        "created_at": iso(parse_ts(created)) if not isinstance(created, datetime) else iso(created),
        "expires_at": None
        if not expires
        else (iso(parse_ts(expires)) if not isinstance(expires, datetime) else iso(expires)),
        "questions": row.get("questions") or [],
    }


def _valid_answers(answers: Any) -> bool:
    if not isinstance(answers, list):
        return False
    return all(
        isinstance(item, list) and all(isinstance(entry, str) for entry in item) for item in answers
    )


#: Reasons a *caller* may attach to a submission (contract §40.4, T806).
#: ``no_channel`` is the one a client is entitled to report: it has no channel to
#: the user (non-tty ``nini run``, ``--yes``, CI), so "nobody was asked" must not
#: be stored as "the user picked nothing". ``timeout`` / ``aborted`` / ``restart``
#: / ``loop`` describe what the **engine** did, so a caller may not claim them.
CLIENT_QUESTION_REASONS = frozenset({"no_channel"})


def _accepts_reason(resolver: Any) -> bool:
    """True when the engine's ``resolve_question`` grew the T806 ``reason`` keyword.

    Checked instead of version-sniffing: the built-in engine records the reason
    itself once it has the keyword, and an engine that does not is served by
    :func:`_close_without_channel` below.
    """
    # T1026: commitment — the engine records the reason itself.
    return will_handle(resolver, "reason")


async def _close_without_channel(runtime: Any, request_id: str, by: str) -> dict[str, Any]:
    """Store ``expired`` / ``no_channel`` on an engine whose API cannot carry it.

    Used only when :func:`_accepts_reason` says the engine's ``resolve_question``
    predates T806. The three seams below are the ones the engine itself uses to
    close a card nobody answered — the conditional ``store`` write (first writer
    wins), the ``question.resolved`` event, and the waiting tool call — so the row
    and the event every client reads are the documented ones, and a card that was
    already answered keeps its first answer.

    A runtime without those seams (a remote adapter that cannot record a reason)
    answers ``501 reason_unsupported``: better to say the reason was not stored
    than to record "the user answered nothing".
    """
    store = getattr(runtime, "store", None)
    bus = getattr(runtime, "bus", None)
    if not callable(getattr(store, "get_question", None)) or not callable(
        getattr(store, "resolve_question", None)
    ):
        raise ApiError(
            501,
            "reason_unsupported",
            "this runtime cannot record why a decision card was closed",
        )
    row = await store.get_question(request_id)
    if row is None:
        raise ApiError(404, "unknown_question", f"unknown question {request_id}") from None
    if row.get("status") != "pending":
        return dict(row)  # idempotent: first answer wins, never rewritten
    answers = [[] for _ in (row.get("questions") or [])]
    # T930: the shared conditional-write + announce/wake gate (core public seam).
    settled = await settle_conditionally(
        lambda: store.resolve_question(
            request_id,
            answers=answers,
            by=by,
            reason="no_channel",
            status="expired",
            resolved_at=now().isoformat(),
        ),
        read_back=store.get_question,
        row_id=request_id,
        what=f"question {request_id}",
    )
    if settled.may_announce:
        if callable(getattr(bus, "publish", None)):
            await bus.publish(
                "question.resolved",
                row.get("session"),
                {
                    "request_id": request_id,
                    "answers": answers,
                    "by": by,
                    "tool_call_id": row.get("tool_call_id"),
                    "reason": "no_channel",
                },
            )
        # Release the tool call: the row is closed, so the model must not sit on
        # the 1800 s timer. The manager stays silent here (it only persists and
        # announces the outcomes it produces itself), so this is one event.
        waiter = getattr(runtime, "questions", None)
        if callable(getattr(waiter, "resolve", None)):
            waiter.resolve(request_id, answers, by)
    return dict(await store.get_question(request_id) or row)


async def _answer_question(
    runtime: Any, request_id: str, answers: Any, by: str, reason: str | None
) -> dict[str, Any]:
    """Submit one answer, honouring an optional caller ``reason`` (contract §40.4)."""
    resolver = getattr(runtime, "resolve_question", None)
    if not callable(resolver):
        raise ApiError(501, "questions_unsupported", "this runtime has no decision cards")
    if reason is None:
        return await resolver(request_id, answers, by)  # pre-T806 path, unchanged
    if _accepts_reason(resolver):
        return await resolver(request_id, answers, by, reason=reason)
    return await _close_without_channel(runtime, request_id, by)


@router.get("/questions")
async def list_questions(request: Request, session: str | None = None) -> dict[str, Any]:
    """``GET /api/questions?session=`` — pending cards, oldest first (§40).

    T803: a question carries the prompt it is asking, so it is session-class
    data. An explicit `?session=` outside the actor's scope answers 404 (the
    same answer an unknown id gets); without one, rows from invisible sessions
    are dropped — the host sees every card, unchanged.
    """
    runtime = runtime_of(request)
    lister = getattr(runtime, "list_questions", None)
    if not callable(lister):
        raise ApiError(501, "questions_unsupported", "this runtime has no decision cards")
    scope = scope_of(request)
    if session is not None and scope.is_guest:
        await _session_or_404(request, session)
    rows = await lister(session)
    if scope.is_guest:
        rows = [row for row in rows or [] if await scope.may_see(str(_field_of(row, "session")))]
    return {"questions": [_question_payload(row) for row in rows or []]}


@router.post("/questions/{request_id}")
async def answer_question(
    request: Request, request_id: str, body: QuestionAnswerIn
) -> dict[str, Any]:
    """``POST /api/questions/{id}`` — idempotent, first answer wins (§40)."""
    if not _valid_answers(body.answers):
        raise bad_request("answers must be an array of arrays of strings", code="bad_answers")
    if body.reason is not None and body.reason not in CLIENT_QUESTION_REASONS:
        raise bad_request(
            "reason may only be 'no_channel'; the others are the engine's to produce",
            code="bad_reason",
        )
    runtime = runtime_of(request)
    scope = scope_of(request)
    if scope.is_guest:
        # T803: answering a card raises a prompt/writes state on its session, so
        # it is only allowed on a session the guest can see. The pending row is
        # looked up **before** the answer is applied (a refusal must not have
        # answered anything), and an invisible card answers exactly what an
        # unknown one does.
        lister = getattr(runtime, "list_questions", None)
        candidate = None
        if callable(lister):
            for item in await lister(None) or []:
                if str(_field_of(item, "id")) == request_id:
                    candidate = item
                    break
        if candidate is None or not await scope.may_see(str(_field_of(candidate, "session"))):
            raise ApiError(404, "unknown_question", f"unknown question {request_id}")
        # T1124: visibility is not permission. The echo bucket is a *shared*
        # visitor area (T803), so a second guest can see — and used to settle —
        # a card raised by the host's turn or by another visitor's. The card
        # belongs to the initiator of the turn that asked it: `questions.author`
        # (same `turn_author` that writes `permissions.author`), read here and
        # judged by `approvals.may_answer_question` — one rule, one source.
        card_row = await approvals_mod.question_row(request.app.state, request_id)
        if not approvals_mod.may_answer_question(
            card_row, _actor_of(request), identity=scope.guest_identity()
        ):
            raise ApiError(
                403,
                "question_not_yours",
                "this decision card was raised by another turn; only the person "
                "who was asked (or the machine owner) may answer it",
                extra={"request_id": request_id},
            )
    try:
        row = await _answer_question(runtime, request_id, body.answers, body.by, body.reason)
    except QuestionNotFound:
        raise ApiError(404, "unknown_question", f"unknown question {request_id}") from None
    except KeyError:
        # T1326: the adapter router reports "no such card" with the adapter
        # boundary's KeyError sentinel (every other adapter-backed route maps
        # it to 404). A plain KeyError from an internal store stays a 500
        # (T901); only `kind == "adapter"` gets the translation here.
        if getattr(runtime, "kind", None) == "adapter":
            raise ApiError(404, "unknown_question", f"unknown question {request_id}") from None
        log.exception("answering question %s failed", request_id)
        raise
    except Exception:
        # T901: only `QuestionNotFound` is a 404. Anything else (an unexpected
        # `KeyError` in the store, a programming bug) is a 500 and must be logged
        # with its traceback instead of masquerading as "no such card".
        log.exception("answering question %s failed", request_id)
        raise
    row = row if isinstance(row, Mapping) else {}
    status = str(row.get("status") or "resolved")
    answers = row.get("answers")
    if answers is None:
        answers = [[] for _ in (row.get("questions") or [])]
    return {
        "ok": True,
        "request_id": request_id,
        "status": status,
        "answers": answers,
        "by": row.get("by") or body.by,
        "tool_call_id": row.get("tool_call_id"),
        # T892: echo the reason actually stored on the row (null for a normal
        # resolve, "no_channel" for expired/no_channel). An old daemon that
        # silently ignored `reason` answered 200 with no reason field — the
        # client can detect that here instead of needing a second GET.
        "reason": row.get("reason"),
    }


# --------------------------------------------------------------------- files
# R2.1: every route takes an optional `root=<abs path>` (default = the daemon
# workspace, byte-identical to the pre-R2 behaviour). The value is validated
# against `workspace ∪ projects.path`, plus the **active session's cwd**
# (`session=<id>`, user decision 2026-12-09): a session's mapped directory is not
# a boundary, so an ACP agent that runs in `$HOME` still gets its tree.
async def _files_of(request: Request, root: str | None, session: str | None = None) -> FileService:
    """The `FileService` one request may address.

    The host keeps the pre-T803 rule byte-for-byte (workspace ∪ project roots ∪
    the active session's cwd). A **guest** gets a different, much smaller root
    set (T803):

        echo bucket (``$NINI_HOME/echo``) ∪ the cwds of sessions it created

    so a paired visitor can never read the owner's workspace just by omitting
    `?root=`. Both parameters are *inputs* to that rule: `?root=` must resolve
    inside the allowed set and `?session=` only contributes a cwd when the guest
    **owns** the session (a session that is merely visible — another guest's echo
    session — does not hand over its directory). Out of scope is the existing
    `403 path_escape`, never a 500 and never a silent fallback to the workspace.
    """
    scope = scope_of(request)
    if scope.is_guest:
        return await _guest_files_of(request, scope, root, session)
    extra: list[str] = []
    if session:
        try:
            row = await runtime_of(request).get_session(session)
        except Exception:  # noqa: BLE001 - an unknown id just skips the extra root
            row = None
        cwd = getattr(row, "cwd", None)
        if isinstance(cwd, str) and cwd:
            extra.append(cwd)
    return await request.app.state.files.scoped(root, extra=extra)


def _echo_root_of(request: Request) -> Path:
    """`$NINI_HOME/echo` — the echo bucket's directory (never a writable root)."""
    home = Path(request.app.state.settings.home).expanduser()
    return real_path(home / ECHO_ENGINE)


async def _guest_files_of(
    request: Request, scope: Any, root: str | None, session: str | None
) -> FileService:
    """The guest root set (T803): echo bucket ∪ the visitor's own session cwds.

    T836 opens exactly one subtree of `$NINI_HOME`: the echo bucket, and only
    when this actor's scope holds a visible echo session (`sees_echo_bucket` —
    the same rule `may_see_row` already answers, asked once). Everything else
    under the home keeps the §41.6 refusal, including the home itself.

    A `?session=` outside the actor's scope is `404`, not `403` (§43): a 403
    would confirm the id exists. That check runs before `owned_cwd` so the two
    answers can never disagree.
    """
    service: FileService = request.app.state.files
    echo_root = _echo_root_of(request)
    session_root: Path | None = None
    if session:
        if not await scope.may_see(session):
            raise not_found(f"unknown session {session}")
        cwd = await scope.owned_cwd(session)
        if cwd:
            session_root = real_path(Path(cwd))
    echo_visible = await scope.sees_echo_bucket()
    # The echo bucket joins the allowed set only while it is visible; a guest
    # whose scope holds no echo row therefore cannot even *name* it as `?root=`
    # (and the default base below ends in the pre-T836 403).
    allowed: list[Path] = [echo_root] if echo_visible else []
    if session_root is not None:
        allowed.append(session_root)
    # Default base: the guest's own session directory when it names one (that is
    # the "workspace" a visitor actually works in), else the echo bucket. An
    # explicit `?root=` overrides both, inside the allowed set only.
    base = session_root or echo_root
    if root is not None and root.strip():
        candidate = Path(root.strip()).expanduser()
        if not candidate.is_absolute():
            candidate = echo_root / candidate
        resolved = real_path(candidate)
        if not any(_path_within(resolved, item) for item in allowed):
            raise forbidden(f"{resolved} is outside the guest file scope", code="path_escape")
        base = resolved
    # The private-home refusal is *narrowed*, never lifted: the bucket is carved
    # out only while it is in scope, and the carve-out list is empty otherwise,
    # so the pre-T836 403 stays for the home, its siblings and the bucket itself
    # when no echo session is visible.
    carve: list[Path] = [echo_root] if echo_visible and _path_within(base, echo_root) else []
    scoped = service.in_root(base, private_allow=carve)
    if scoped.is_private(base):
        raise forbidden(
            f"{base} is inside the daemon's private home and is never servable",
            code="path_escape",
        )
    return scoped


@router.get("/files/tree")
async def file_tree(
    request: Request,
    path: str = ".",
    depth: int = 2,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    return (await _files_of(request, root, session)).tree(path, depth=depth)


@router.get("/files/search")
async def file_search(
    request: Request,
    q: str = "",
    limit: int = 20,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    """`@` completion backend: fuzzy paths inside the root, best first."""

    return (await _files_of(request, root, session)).search(q, limit=limit)


@router.get("/files/content")
async def file_content(
    request: Request, path: str, root: str | None = None, session: str | None = None
) -> dict[str, Any]:
    return (await _files_of(request, root, session)).read(path)


async def _link_preview_service(
    request: Request,
    root: str | None,
    session: str | None,
) -> tuple[FileService, bool]:
    """`(service, allow_outside)` for `GET /api/files/link-preview` (T1378).

    The host may open an absolute path outside every registered root, so
    `allow_outside` is true for the host and false for a guest (a guest keeps
    the exact scope `_files_of` handed it — out of scope stays `403`). Relative
    paths resolve against the active session's cwd when no explicit `root=` is
    given, which is what a chat link like `docs/notes.md` means.
    """
    scope = scope_of(request)
    service = await _files_of(request, root, session)
    if scope.is_guest:
        return service, False
    if not (root and root.strip()) and session:
        try:
            row = await runtime_of(request).get_session(session)
        except Exception:  # noqa: BLE001 - an unknown id just skips the cwd base
            row = None
        cwd = getattr(row, "cwd", None)
        if isinstance(cwd, str) and cwd:
            try:
                service = await request.app.state.files.scoped(cwd, extra=[cwd])
            except RootNotAllowed:
                pass
    return service, True


@router.get("/files/link-preview")
async def file_link_preview(
    request: Request,
    path: str,
    root: str | None = None,
    session: str | None = None,
    media: bool = False,
) -> dict[str, Any]:
    """Read-only preview for a local file link clicked in a conversation.

    `media=true` (T1401) answers the bytes of a whitelisted image as base64
    (`{path, mime, size, hash, encoding, content}`) so a chat link to a png/jpg
    renders instead of "unsupported"; every other type stays a text preview.
    """
    service, allow_outside = await _link_preview_service(request, root, session)
    if media:
        return service.read_link_media(path, allow_outside=allow_outside)
    return service.read_link_preview(path, allow_outside=allow_outside)


@router.put("/files/content")
async def write_file(
    request: Request,
    body: WriteFileIn,
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    return (await _files_of(request, root, session)).write(
        body.path, body.content, body.expected_hash
    )


@router.get("/files/diff")
async def file_diff(
    request: Request,
    path: str = ".",
    root: str | None = None,
    session: str | None = None,
) -> dict[str, Any]:
    return (await _files_of(request, root, session)).diff(path)


def _etag_matches(header: str | None, etag: str) -> bool:
    """`If-None-Match` hit (weak comparison, RFC 9110 §13.1.2)."""
    if not header:
        return False
    for candidate in header.split(","):
        candidate = candidate.strip()
        if candidate == "*":
            return True
        if candidate.removeprefix("W/") == etag:
            return True
    return False


# ------------------------------------------------------- media tokens (§41.8)
class MediaTokenIn(BaseModel):
    """`POST /api/files/raw/token` body.

    `path` is the scope: the file the player is about to open, or a directory
    whose subtree it may read. `root`/`session` resolve exactly like the byte
    route's query parameters, so a token can never be minted for a root the
    caller could not read in the first place.
    """

    path: str
    root: str | None = None
    session: str | None = None
    ttl: float | None = None


MEDIA_TOKEN_REASONS = {
    "unknown": "media token is not recognised",
    "expired": "media token has expired; mint a new one",
    "scope": "media token does not cover this path",
    "root": "media token was issued for a different root",
}


def _media_subject(request: Request) -> str:
    """Who the grant was issued to (audit only; never used for authorization)."""
    actor = _actor_of(request)
    if not gp.is_host_access(actor):
        code_id = (actor or {}).get("code_id")
        return f"guest:{code_id or 'unknown'}"
    return "host"


def _media_token_error(reason: str) -> ApiError:
    return ApiError(
        401,
        "media_token_invalid",
        MEDIA_TOKEN_REASONS.get(reason, "media token is invalid"),
        details={"reason": reason},
        headers={"WWW-Authenticate": "Bearer"},
    )


async def _publish_media_event(request: Request, event: str, payload: dict[str, Any]) -> None:
    """Best-effort audit event; a broken stream must never change the answer."""
    stream = getattr(request.app.state, "stream", None)
    if stream is None:
        return
    try:
        await stream.publish(event, None, payload)
    except Exception:  # noqa: BLE001 - observability is not the request
        log.debug("media token event dropped: %s", event, exc_info=True)


async def _reject_media_token(
    request: Request,
    reason: str,
    *,
    claimed_prefix: str | None = None,
) -> Any:
    """Record the refusal (ring + stream, no token) and raise the 401."""
    audit = getattr(request.app.state, "media_token_audit", None)
    recorded = True
    if audit is not None:
        recorded = (
            audit.record_rejection(
                reason,
                method=request.method,
                path=str(request.url.path),
                claimed_prefix=(claimed_prefix or "")[:200] or None,
            )
            is not None
        )
    if recorded:
        await _publish_media_event(
            request,
            "media.token.rejected",
            {
                "reason": reason,
                "method": request.method,
                "route": str(request.url.path),
                "claimed_prefix": claimed_prefix,
            },
        )
    raise _media_token_error(reason)


def _check_media_grant(
    request: Request,
    mt: str,
    service: FileService,
) -> tuple[MediaGrant | None, str | None]:
    """`(grant, None)` when `mt` may read under `service`, else `(None, reason)`.

    Order matters: *unknown → expired → wrong root → wrong path*, because each
    answer tells the client something different (re-mint vs. re-mint with the
    right root vs. you asked for a file you were never granted). The path check
    lives in `file_raw` after `service.raw()` has canonicalised the target — a
    prefix compared against the raw string would be fooled by `a/b/../c`.
    """
    store = request.app.state.media_tokens
    grant = store.lookup(mt)
    if grant is None:
        return None, "unknown"
    if grant.expires_at <= store.now():
        store.drop(mt)
        return None, "expired"
    if grant.root != str(service.root):
        return None, "root"
    return grant, None


@router.post("/files/raw/token")
async def issue_media_token(request: Request, body: MediaTokenIn) -> dict[str, Any]:
    """Mint a short-lived, path-scoped token for the byte pipe (contract §41.8).

    The scope is resolved through *the same* `_files_of()` the byte route uses
    (`workspace ∪ projects.path ∪ session cwd`, or the guest's echo bucket), so
    "what this token is good for" and "what this caller may read" cannot drift.
    `FileService.resolve()` then canonicalises the prefix (symlinks, `..`) and
    `is_private()` keeps the daemon's own home out of every grant — the same two
    calls `raw()` makes, not a second copy of the rule.
    """
    try:
        wanted = normalize_prefix(body.path)
    except ValueError as exc:
        raise bad_request(str(exc), code="invalid_scope") from None
    service = await _files_of(request, body.root, body.session)
    # `resolve` canonicalises (a symlink is replaced by its target) and refuses
    # anything that leaves the root; `is_private` keeps `$NINI_HOME` shut.
    target = service.resolve(wanted, code="path_escape")
    if service.is_private(target):
        raise forbidden(
            f"{body.path!r} is inside the daemon's private home and is never servable",
            code="path_escape",
        )
    prefix = service.relative(target)
    if prefix in ("", "."):
        # A whole-root grant is not a preview: `path` names the file being
        # opened, so refusing here keeps every token as small as it looks.
        raise bad_request("scope path must name a file or a directory", code="invalid_scope")
    grant = request.app.state.media_tokens.issue(
        prefix=prefix,
        root=str(service.root),
        subject=_media_subject(request),
        ttl=body.ttl,
    )
    expires_at = iso(datetime.fromtimestamp(grant.expires_at, UTC))
    payload = {
        "prefix": grant.prefix,
        "root": grant.root,
        "expires_at": expires_at,
        "subject": grant.subject,
    }
    audit = getattr(request.app.state, "media_token_audit", None)
    if audit is not None:
        audit.record("media.token.issued", **payload)
    await _publish_media_event(request, "media.token.issued", payload)
    return {
        "token": grant.token,
        "expires_at": expires_at,
        "scope": {"prefix": grant.prefix, "root": grant.root},
    }


@router.api_route("/files/raw", methods=["GET", "HEAD"])
async def file_raw(
    request: Request,
    path: str,
    root: str | None = None,
    session: str | None = None,
    mt: str | None = None,
) -> Response:
    """Read-only byte pipe for image/audio/video preview (contract §41).

    The *only* binary channel: `/files/content` is UTF-8 text with a JSON body,
    so a client that renders media needs the raw bytes plus the HTTP semantics a
    media element already understands — `Content-Type` by extension,
    `If-None-Match`/`304` so a re-render is free, and a real `Range`/`206`
    implementation because audio/video seeking does not work without it.

    Root validation is `_files_of` (workspace ∪ projects.path ∪ the session cwd),
    i.e. exactly what `/files/tree|content|search` use; `FileService.raw()`
    reuses `resolve()` for containment. There is no write method and no listing:
    a directory is `400 not_a_file`.

    `HEAD` is served with exactly the GET headers and no body (RFC 9110 §9.3.2):
    both clients probe `Accept-Ranges` with `HEAD` to decide whether the seek
    bar is draggable, so a 405 here would look like "this server cannot seek"
    even though every Range request succeeds.

    §41.8: `?mt=` (a short-lived media token) is accepted **instead of** the
    bearer. It is validated here — an unknown/expired token, a token minted for
    another root, or one whose prefix does not cover the *canonical* target is
    `401 media_token_invalid`, never a 403 (the client's reaction is "re-mint",
    and a 403 would read as "never allowed"). Without `mt` the bearer path is
    byte-for-byte the pre-T811 behaviour.
    """
    service = await _files_of(request, root, session)
    grant: MediaGrant | None = None
    if mt is not None:
        grant, reason = _check_media_grant(request, mt, service)
        if grant is None:
            await _reject_media_token(request, reason or "unknown", claimed_prefix=path)
    item = service.raw(path)
    if grant is not None and not grant.covers(service.relative(item.path)):
        # The check runs on the resolved path, so `a/b/../c.txt` and a symlink
        # that points out of the granted subtree are caught by the same line
        # that catches a plain out-of-scope name.
        await _reject_media_token(request, "scope", claimed_prefix=path)
    validators = {
        "ETag": item.etag,
        "Cache-Control": RAW_CACHE_CONTROL,
        "Accept-Ranges": "bytes",
    }
    # Revalidation comes before Range: a 304 has no body, so a conditional
    # *range* request still ends as 304 (RFC 9110 §13.2.2 precedence).
    if _etag_matches(request.headers.get("if-none-match"), item.etag):
        return Response(status_code=304, headers=validators)
    headers = {**validators, "Content-Length": str(item.size)}
    if request.method == "HEAD":
        # RFC 9110 §14.2: `Range` on a HEAD is optional and may be ignored —
        # never 206 and never 416, just the full-entity length. A probe must not
        # be able to make the client think the file is unseekable.
        return Response(status_code=200, media_type=item.media_type, headers=headers)
    try:
        span = parse_byte_range(request.headers.get("range"), item.size)
    except RangeNotSatisfiable:
        raise ApiError(
            416,
            "range_not_satisfiable",
            f"requested range cannot be satisfied for a {item.size}-byte file",
            headers={**validators, "Content-Range": f"bytes */{item.size}"},
        ) from None
    if span is None:
        return StreamingResponse(item.stream(), media_type=item.media_type, headers=headers)
    start, end = span
    length = end - start + 1
    partial = {
        **headers,
        "Content-Length": str(length),
        "Content-Range": f"bytes {start}-{end}/{item.size}",
    }
    return StreamingResponse(
        item.stream(start, length),
        status_code=206,
        media_type=item.media_type,
        headers=partial,
    )


# --------------------------------------------------------------------- pty
@router.post("/pty")
async def create_pty(request: Request, body: PtyIn | None = None) -> dict[str, Any]:
    payload = body or PtyIn()
    # User decision 2026-12-09: a session's mapped directory is not a boundary,
    # so a terminal opened at its cwd skips the workspace/project check. Prefer
    # the explicit `session`; fall back to matching `cwd` against known sessions
    # so a client that has not been updated yet still works.
    extra: list[str] = []
    runtime = runtime_of(request)
    scope = scope_of(request)
    if payload.session:
        if scope.is_guest:
            # T803: a guest only widens the terminal root with a session it
            # **created** — never with one that merely happens to be visible.
            cwd = await scope.owned_cwd(payload.session)
            if cwd:
                extra.append(cwd)
        else:
            try:
                row = await runtime.get_session(payload.session)
            except Exception:  # noqa: BLE001 - unknown id just skips the extra root
                row = None
            cwd = getattr(row, "cwd", None)
            if isinstance(cwd, str) and cwd:
                extra.append(cwd)
    elif payload.cwd and not scope.is_guest:
        try:
            sessions = await runtime.list_sessions(limit=200)
        except Exception:  # noqa: BLE001
            sessions = []
        for row in sessions:
            cwd = getattr(row, "cwd", None)
            if isinstance(cwd, str) and cwd == payload.cwd:
                extra.append(cwd)
                break
    handle = await request.app.state.pty.create(
        cwd=payload.cwd, cols=payload.cols, rows=payload.rows, extra=extra
    )
    return {
        "pty_id": handle.id,
        "pid": handle.pid,
        "cwd": handle.cwd,
        "cols": handle.cols,
        "rows": handle.rows,
    }


# ------------------------------------------------------------- shell (bg jobs)
def _shelljobs(request: Request) -> Any:
    """The manager, or a clear refusal when the adapter owns the shell (§25)."""

    manager = getattr(request.app.state, "shelljobs", None)
    if manager is None:
        raise ApiError(
            404,
            "shell_unavailable",
            "this runtime owns its terminal (capabilities.pty=true); "
            "background shell jobs are served by the daemon only",
        )
    return manager


@router.post("/shell/jobs")
async def create_shell_job(request: Request, body: ShellJobIn) -> dict[str, Any]:
    """Start a background command; returns at once, output arrives on `/ws`.

    Deliberately *not* a long poll: the whole point (opencode's shell mode) is
    that the user can keep typing while `npm run dev` prints.
    """

    manager = _shelljobs(request)
    job = await manager.create(
        body.command, cwd=body.cwd, session=body.session, timeout=body.timeout
    )
    return job.snapshot()


@router.get("/shell/jobs")
async def list_shell_jobs(request: Request, session: str | None = None) -> dict[str, Any]:
    """List background jobs; a session-scoped read merges daemon + agent jobs.

    Daemon jobs (`app.state.shelljobs`) stay first and win on duplicate ids.
    When the session belongs to an agent that declared ``sessions.jobs``
    (opencode's ``job`` table), its rows are appended. A runtime without either
    is the historical ``404 shell_unavailable``; an agent that cannot serve this
    particular session degrades to the daemon half instead of failing the poll.
    """
    manager = getattr(request.app.state, "shelljobs", None)
    runtime = runtime_of(request)
    agent_supported = bool(session) and _supports_session_jobs(runtime)
    hook = getattr(runtime, "list_session_jobs", None) if agent_supported else None
    if manager is None and not callable(hook):
        # Preserve the old refusal when nobody can answer this read.
        return {"items": _shelljobs(request).list(session=session)}
    daemon_items = manager.list(session=session) if manager is not None else []
    agent_items: list[Any] = []
    if session and callable(hook):
        try:
            raw = await hook(session)
            agent_items = list(raw or ())
        except (KeyError, SessionJobsUnsupported):
            agent_items = []
        except Exception as exc:  # noqa: BLE001 - a read model must not 500 a poll
            log.warning("agent session jobs failed for %s: %s", session, exc)
            agent_items = []
    return {"items": _merge_shell_jobs(daemon_items, agent_items)}


@router.get("/shell/jobs/{job_id}")
async def get_shell_job(request: Request, job_id: str, limit: int | None = None) -> dict[str, Any]:
    """One job plus its buffered output, newest `limit` characters only.

    A client that only wants "what did it print at the end" asks for a tail
    instead of pulling a 200 KB build log over the wire.
    """

    job = _shelljobs(request).get(job_id)
    full = job.output()
    output = full[-limit:] if limit is not None and limit > 0 else full
    return {**job.snapshot(), "output": output, "truncated": len(output) < len(full)}


@router.delete("/shell/jobs/{job_id}")
async def kill_shell_job(request: Request, job_id: str) -> dict[str, Any]:
    """Stop a running job (idempotent: a finished one just reports its state).

    Daemon jobs are killed through the in-process manager first (its historical
    ``404 not_found`` for an unknown id is preserved); a job id the manager does
    not know falls through to the owning agent's real cancel hook when one is
    connected (T1376: opencode ``POST /api/experimental/job/{id}/cancel``).
    """
    manager = getattr(request.app.state, "shelljobs", None)
    runtime = runtime_of(request)
    hook = getattr(runtime, "cancel_session_job", None) if _supports_session_jobs(runtime) else None
    if manager is not None:
        try:
            job = await manager.kill(job_id)
            return job.snapshot()
        except ApiError as exc:
            if exc.status_code != 404:
                raise
    if callable(hook):
        try:
            result = await hook(job_id)
        except (KeyError, SessionJobsUnsupported, NotImplementedError):
            result = None
        if isinstance(result, Mapping):
            payload = dict(result)
            payload.setdefault("ok", True)
            payload.setdefault("job_id", job_id)
            return payload
        if result is not None:
            return {"ok": True, "job_id": job_id}
    if manager is None and not callable(hook):
        _shelljobs(request)  # raises the historical 404 shell_unavailable
    raise not_found(f"no such job: {job_id}")


# --------------------------------------------------------------------- relay
# T799 (contract §49): every endpoint below that changes pairing state admits on
# `guest_policy.is_super_admin(actor)` **and nothing else** — the owner always
# passes, a paired visitor passes only while the user holding their code carries
# `role == "admin"`. One implementation of that question exists (§43.9.6); these
# routes must not re-derive it from `actor["kind"]`, a header, or a peer address.
#
# The refusal is `403 admin_required`, which is **not** `host_only`:
#   host_only      — only the machine owner; no role exists that widens it.
#   admin_required — the owner **or** a guest whose user role is `admin`.
# `resolve_actor` re-reads the role on every call, so a demotion takes effect on
# the caller's next request; an open channel is not exempt (test:
# `test_a_demoted_admin_loses_pairing_admin_on_the_next_call`).
def _require_pairing_admin(request: Request) -> dict[str, Any]:
    """Raise `403 admin_required` unless this caller is a super admin (§49)."""
    resolved = gp.resolve_actor(request.app.state, _actor_of(request))
    if gp.is_super_admin(resolved):
        return resolved
    gp.record_denial(
        request.app.state,
        resolved,
        None,
        gp.DENY,
        method=request.method,
        path=request.url.path,
    )
    raise ApiError(
        403,
        "admin_required",
        "only the host or an admin guest may manage pairings",
        extra={"capability": None, "reason": "admin_required"},
    )


class PairIn(BaseModel):
    ttl: float | None = Field(default=None, gt=0, le=3600)
    # One code onboards CLI + web + mobile, so service-level pairing is multi-use
    # by default (contract §16 allows `single_use=false`; the relay default stays
    # true when the field is absent).
    single_use: bool = False
    # T1299: `nini pair --admin` asks for a super-admin pairing code. Only a
    # super admin can reach this route (`_pairing_admin_gate`), and the code's
    # new guest user row is created with `role == "admin"`.
    admin: bool = False
    # T1303: `nini pair --host` asks for a host-level pairing code. Only the
    # real local host (not a guest actor, not even an admin guest) may request
    # it; the new user row gets `role == "host"` (host-equivalent except the
    # local-only `/api/policy/**` and `/api/guest/**` management APIs).
    host: bool = False


@router.post("/relay/pair")
async def relay_pair(request: Request, body: PairIn | None = None) -> dict[str, Any]:
    """Mint a 10-char pairing code here and register its hash with the relay (§16).

    This response is the **only** place the plaintext code ever appears (§49.1):
    the store keeps `id = base64url(sha256(canonical_code))`, the relay is told
    the same digest, and no log line or event carries the code.
    """
    payload = body or PairIn()
    if payload.admin and payload.host:
        raise ApiError(
            422,
            "bad_request",
            "admin and host cannot both be true",
        )
    if payload.host and gp.is_guest(_actor_of(request)):
        resolved = gp.resolve_actor(request.app.state, _actor_of(request))
        gp.record_denial(
            request.app.state,
            resolved,
            None,
            gp.DENY,
            method=request.method,
            path=request.url.path,
        )
        raise ApiError(
            403,
            "guest_forbidden",
            "only the machine host may mint a host-level pairing code",
            extra={"capability": None, "reason": "host_only"},
        )
    relay = request.app.state.relay
    try:
        return await relay.request_pair(
            ttl=payload.ttl,
            single_use=payload.single_use,
            admin=payload.admin,
            host=payload.host,
        )
    except RelayOffline as exc:
        raise ApiError(503, "relay_offline", str(exc)) from None
    except RelayError as exc:
        raise ApiError(502, "relay_error", str(exc)) from None


@router.post("/relay/rotate-key")
async def relay_rotate_key(request: Request) -> dict[str, Any]:
    """Rotate the machine key, persist it and redial the relay (contract §19)."""
    relay = request.app.state.relay
    try:
        return await relay.rotate_key()
    except RelayOffline as exc:
        raise ApiError(503, "relay_offline", str(exc)) from None
    except RelayError as exc:
        raise ApiError(502, "relay_error", str(exc)) from None


@router.get("/relay/status")
async def relay_status(request: Request) -> dict[str, Any]:
    """Reachability + how many codes are live (`pairings`, T799). Never a code."""
    return request.app.state.relay.status()


class PairingLabelIn(BaseModel):
    label: str | None = Field(default=None, max_length=64)


def _pairing_row(
    entry: Any, users: dict[str, str], activity: dict[str, dict[str, Any]] | None = None
) -> dict[str, Any]:
    """One roster row (§49.2).

    T908/T1247: alongside the host-typed label, a row carries non-sensitive
    corroboration for the revoke confirmation — created time (already there),
    currently-connected channel count, total connections seen since this daemon
    started, and last activity time. Never a digest, device name, IP or code.

    T866: **no digest.** A pairing code is 50 bits (`pairing.py`), so its sha256
    is not a fingerprint but a reversible encoding: a GPU rig walks the whole
    50-bit space in hours and the digest becomes a login. The only identity a
    row carries is `pairing_id`, the stable uuid that `DELETE` / `PATCH` and
    `participants[].id` address. There is also no device name: this daemon never
    learns which device used a code (the relay token is opaque), so the only
    honest label is the one the host typed.
    """
    stats = (activity or {}).get(str(getattr(entry, "code_sha256", "") or "")) or {}
    last_active = stats.get("last_active_at")
    return {
        "pairing_id": entry.id,
        "label": entry.label,
        "created_at": iso_utc(entry.created_at) if entry.created_at else None,
        "expires_at": iso_utc(entry.expires_at) if entry.expires_at is not None else None,
        "revoked_at": iso_utc(entry.revoked_at) if entry.revoked_at is not None else None,
        "user_id": entry.user_id or None,
        "user_name": users.get(entry.user_id or ""),
        # T908: non-sensitive corroboration (in-memory, resets on restart;
        # plaintext e2e=off channels have no digest so are not attributed).
        "connected": int(stats.get("connected") or 0),
        "connections": int(stats.get("connections") or 0),
        "last_active_at": iso_utc(float(last_active)) if last_active else None,
    }


def _roster_order(entry: Any) -> tuple[int, int, float]:
    """未撤销按到期升序（永不过期排最后），已撤销排其后 (§49.2)."""
    return (
        1 if entry.revoked_at is not None else 0,
        1 if entry.expires_at is None else 0,
        float(entry.expires_at) if entry.expires_at is not None else 0.0,
    )


def _pairing_store(request: Request) -> Any:
    store = getattr(getattr(request.app.state, "relay", None), "pairing", None)
    if store is None:  # pragma: no cover - the relay client always builds one
        raise ApiError(503, "relay_offline", "the pairing store is not available")
    return store


def _is_pairing_id(value: str) -> bool:
    """A `pairing_id` is `uuid4().hex`: 32 lowercase hex chars, nothing else.

    T866: the path parameter is checked, not merely looked up. A digest
    (`base64url(sha256(code))`, 43 chars) must answer `404` — accepting it as a
    compatibility spelling would keep exactly the leak this card removes. The
    shape check is also what separates "malformed" (`404`) from "well-formed but
    gone" (idempotent `200 {"revoked": false}`, §49.2).
    """
    return is_entry_id(value)


def _pairing_of(store: Any, pairing_id: str) -> Any:
    """Resolve one `pairing_id` to its entry, or `None`.

    One spelling only (T866). `store.by_id` is the stable-identity index, the
    same value `participants[].id` and a message author snapshot carry.
    """
    return store.by_id(pairing_id)


@router.get("/relay/pairings")
async def list_pairings(request: Request) -> dict[str, Any]:
    """The pairing roster, with each code named by its stable uuid (§49.2).

    `enabled` / `connected` are **not** errors: a daemon whose relay is switched
    off still answers `200` with `enabled=false` and the rows it remembers, so a
    UI can render "this machine cannot pair right now" instead of an empty
    error state (a `503` here would look like "no pairings").

    T866: nothing here is credential material. The digest of a 50-bit code is a
    plaintext to anyone who can run sha256 at GPU speed, so the answer carries
    the uuid, the host-typed label and second-precision timestamps — no digest
    under any name, and no `client_token_hash`.
    """
    relay = request.app.state.relay
    store = _pairing_store(request)
    status = relay.status()
    users = {user.id: user.name for user in store.users()}
    activity_reader = getattr(relay, "pairing_activity", None)
    activity = activity_reader() if callable(activity_reader) else {}
    rows = [
        _pairing_row(entry, users, activity)
        for entry in sorted(store.all_codes(), key=_roster_order)
    ]
    return {
        "enabled": bool(status.get("enabled")),
        "connected": bool(status.get("connected")),
        "relay_url": status.get("relay_url"),
        "machine_id": status.get("machine_id"),
        "paired_clients": int(status.get("paired_clients") or 0),
        "pairings": rows,
        "capability": {"device_names": False},
    }


@router.get("/relay/channels")
async def list_relay_channels(request: Request) -> dict[str, Any]:
    """T1247 appendix-1: which relay channels are open right now (host/admin).

    Each row is non-sensitive presence: the opaque channel id (also its display
    prefix), when it was established, its last activity and idle time. No
    pairing digest, device name, IP or code is ever on this payload.
    """
    relay = request.app.state.relay
    snapshots = getattr(relay, "channels_snapshot", None)
    items = snapshots() if callable(snapshots) else []
    return {
        "items": items,
        "paired_clients": int(getattr(relay, "paired_clients", 0) or 0),
        "enabled": bool(getattr(relay, "enabled", False)),
        "connected": bool(getattr(relay, "connected", False)),
    }


@router.post("/relay/channels/{ch}/close")
async def close_relay_channel(request: Request, ch: str) -> dict[str, Any]:
    """T1247 appendix-1 / T905: drop ONE channel, leaving other devices alone."""
    relay = request.app.state.relay
    channels = getattr(relay, "channels", {}) or {}
    existed = ch in channels
    closer = getattr(relay, "close_channel", None)
    if not callable(closer):
        raise ApiError(503, "relay_offline", "relay channels are not available")
    try:
        await closer(ch, reason="host_closed")
    except RelayOffline as exc:
        raise ApiError(503, "relay_offline", str(exc)) from None
    return {"ok": True, "channel": ch, "closed": existed}


@router.delete("/relay/pairings/{pairing_id}")
async def revoke_pairing(request: Request, pairing_id: str) -> dict[str, Any]:
    """Revoke one code by `pairing_id` (uuid). Idempotent (§49.2).

    Revocation is a timestamp on the row, not a delete: the code leaves the
    handshake allow-list (`PairingStore.digests`) at once, while its identity
    keeps naming the messages it already wrote. A channel that is **already
    open** is not touched — it holds a token the relay minted, so this daemon
    has nothing to close. `POST /api/relay/rotate-key` is the only "kick
    everyone" (one relay identity, one link).

    T866: a digest is not a `pairing_id`, so `DELETE .../<sha256>` is a `404` —
    there is no compatibility spelling that would keep the digest addressable.
    """
    if not _is_pairing_id(pairing_id):
        raise not_found(f"unknown pairing {pairing_id}")
    store = _pairing_store(request)
    entry = _pairing_of(store, pairing_id)
    if entry is None:
        # Idempotent, and not a 404: "this code is not working" is already true.
        return {"revoked": False, "pairing_id": pairing_id}
    stored = store.revoke_code(entry.user_id, entry.id)
    users = {user.id: user.name for user in store.users()}
    return {"revoked": True, "pairing": _pairing_row(stored, users)}


@router.post("/relay/pairings/revoke-all")
async def revoke_all_pairings(request: Request) -> dict[str, Any]:
    """Revoke every code of every user, in one transaction (§49.2).

    `revoked` counts the codes this call killed (`0` on a repeat — the work is
    already done), and `pairings` lists exactly those rows.
    """
    store = _pairing_store(request)
    revoked = store.revoke_all()
    users = {user.id: user.name for user in store.users()}
    return {
        "revoked": len(revoked),
        "pairings": [_pairing_row(entry, users) for entry in revoked],
    }


@router.patch("/relay/pairings/{pairing_id}")
async def rename_pairing(
    request: Request, pairing_id: str, body: PairingLabelIn | None = None
) -> dict[str, Any]:
    """Rename one pairing (default 「访客」). History keeps its snapshots (T816).

    Addressed by `pairing_id` only (T866) — a digest path answers `404`, the
    same rule as `DELETE`. Renaming is not revoking: the code keeps working,
    only the name a host sees changes.

    T867: renaming is *administration*, not a plain `pairing.manage` action. A
    `label` is the only human-readable name for who a code is
    (`device_names: false`, §49.3.4), so a member who could relabel another
    user's code would turn guest A into "guest B" for every later audit and
    revocation. Admission is `is_super_admin(actor)` — the same rule as the
    other five pairing endpoints (§49.4).
    """
    label = (body.label if body is not None else None) or ""
    if not _is_pairing_id(pairing_id):
        raise not_found(f"unknown pairing {pairing_id}")
    store = _pairing_store(request)
    entry = _pairing_of(store, pairing_id)
    if entry is None:
        raise not_found(f"unknown pairing {pairing_id}")
    renamed = store.set_label(entry.id, label)
    if renamed is None:  # pragma: no cover - resolved a moment ago
        raise not_found(f"unknown pairing {pairing_id}")
    return {"pairing": renamed.as_json()}


# --------------------------------------------------------------------- imports
@router.post("/import/opencode")
async def import_opencode(request: Request, body: ImportIn | None = None) -> dict[str, Any]:
    """Import opencode history (+ optional MCP/model config); idempotent.

    ``dry_run=true`` scans and reports without writing. A real import is one
    long request whose progress is polled through ``GET .../status``; it never
    publishes ``message.created`` events, so connected clients are not flooded
    with 100k historical messages.
    """
    from nini_service.imports import ImportOptions, parse_since

    payload = body or ImportIn()
    options = ImportOptions(
        dry_run=payload.dry_run,
        since=parse_since(payload.since),
        session_ids=[item.strip() for item in (payload.session_ids or []) if item.strip()] or None,
        include_config=payload.include_config,
        relink=payload.relink,
    )
    return await request.app.state.importer.run(options)


@router.get("/import/opencode/status")
async def import_opencode_status(request: Request) -> dict[str, Any]:
    """Last run, cursor and live counters (polled while an import runs)."""
    return await request.app.state.importer.status()
