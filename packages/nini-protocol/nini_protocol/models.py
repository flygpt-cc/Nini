"""Nini wire protocol models — the single source of truth (contract v1).

Every field here is taken from ``docs/nini/protocol/20261202-nini-contract-v1.md``
(sections 1, 2, 7 and the REST shapes in section 3).  TypeScript types in
``packages/nini-sdk-ts/src/types.ts`` mirror this file; the generated JSON Schemas
in ``packages/nini-protocol/schema/`` are produced from these models by
``scripts/export_schema.py``.

Design rules
------------
* Parsing is tolerant: an unknown ``Event.type`` never raises, ``data`` is kept
  verbatim and :attr:`Event.known` is ``False`` (contract §7).
* Forward compatible: models use ``extra="allow"`` (not ``ignore``) so fields added by
  a newer service survive a round-trip instead of being silently dropped (§7).
  The exception is the envelope itself, where the internal ``id`` handle is
  ``exclude=True`` so the wire always carries exactly ``v, seq, ts, type, session,
  data``.
* Timestamps are serialised as UTC ISO-8601 with milliseconds and a ``Z`` suffix,
  matching the envelope example in contract §1.
"""

from __future__ import annotations

from datetime import UTC, datetime
from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    PlainSerializer,
    field_validator,
)

PROTOCOL_VERSION = 1
"""Contract §7: clients receiving ``v > 1`` must refuse writes and ask for upgrade."""

NINI_ENGINE = "nini"
"""Session `engine` for the built-in main engine (core). Stored `agent` is NULL."""

ECHO_ENGINE = "echo"
"""Session `engine` for the virtual echo fallback (contract §43 / T812).

Also the reserved **agent id** the server writes for echo sessions: it is never
returned to clients (`agent` is masked to null, no `engine` name in the UI) and
a client naming it is `400 invalid_agent`. The id is stored so the engine can
short-circuit a prompt without a second column; `build_session` masks it.
"""

ECHO_PROJECT_ID = "echo"
"""Virtual project id for echo sessions; never listed by /api/projects."""


def utcnow() -> datetime:
    """Timezone-aware UTC now (single clock entry point for the whole stack)."""
    return datetime.now(UTC)


def _ensure_utc(value: datetime) -> datetime:
    """Normalise naive datetimes to UTC and truncate to ms (the wire precision)."""
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    else:
        value = value.astimezone(UTC)
    return value.replace(microsecond=value.microsecond - value.microsecond % 1000)


def _dump_timestamp(value: datetime) -> str:
    """Serialise as ``2026-12-02T04:33:00.123Z`` (contract §1 envelope example)."""
    return _ensure_utc(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _coerce_timestamp(value: Any) -> Any:
    """Treat a missing/None timestamp as "now" instead of failing the whole object.

    Producers that omit an informational timestamp should not lose a whole event
    (nini-core would otherwise fall back to ``model_construct`` and drop validation).
    """
    if value is None:
        return utcnow()
    return value


Timestamp = Annotated[
    datetime,
    BeforeValidator(_coerce_timestamp),
    AfterValidator(_ensure_utc),
    PlainSerializer(_dump_timestamp, return_type=str, when_used="json"),
]
"""UTC timestamp; JSON form is ISO-8601 with ``Z`` suffix and ms precision."""


class NiniModel(BaseModel):
    """Base model for every wire object.

    ``extra="allow"`` keeps forward compatibility (contract §7: adding fields must
    not break older clients, and newer clients must not silently drop them).
    """

    model_config = ConfigDict(
        extra="allow",
        validate_assignment=False,
        populate_by_name=True,
        # run validators on default_factory values too, so `created_at` defaults are
        # ms-truncated exactly like parsed values (keeps JSON round-trips lossless)
        validate_default=True,
    )


# ---------------------------------------------------------------------------
# Enumerations (contract §2 / §3)
# ---------------------------------------------------------------------------


class EventType(StrEnum):
    """The contract §2 event types plus the §29 turn lifecycle pair."""

    SERVER_HELLO = "server.hello"
    SERVER_HEARTBEAT = "server.heartbeat"
    SESSION_CREATED = "session.created"
    SESSION_UPDATED = "session.updated"
    SESSION_DELETED = "session.deleted"
    SESSION_SUBAGENTS = "session.subagents"
    MESSAGE_CREATED = "message.created"
    MESSAGE_UPDATED = "message.updated"
    MESSAGE_COMPLETED = "message.completed"
    PART_UPDATED = "part.updated"
    PART_DELTA = "part.delta"
    TOOL_CALL = "tool.call"
    TOOL_RESULT = "tool.result"
    PERMISSION_REQUESTED = "permission.requested"
    PERMISSION_RESOLVED = "permission.resolved"
    # 决策卡 (contract §40, additive): the agent asks the *user* to pick an
    # answer and the turn continues once the choice arrives. A client that does
    # not know these types keeps working (it ignores them, `Event.known`).
    QUESTION_REQUESTED = "question.requested"
    QUESTION_RESOLVED = "question.resolved"
    PTY_DATA = "pty.data"
    PTY_EXIT = "pty.exit"
    FILE_CHANGED = "file.changed"
    TURN_STARTED = "turn.started"
    TURN_CHECKPOINT = "turn.checkpoint"
    TURN_FINISHED = "turn.finished"
    # `/consolelog` (2026-12-08): the dev window follows a live call. Additive
    # frames an older client ignores (`Event.known` covers them for new ones).
    CONSOLE_CALL_STARTED = "console.call.started"
    CONSOLE_CALL_FINISHED = "console.call.finished"
    # `/compact` (2026-12-08): the older transcript was folded into a hand-over
    # summary. Additive — a client that ignores it still gets a working session,
    # it just cannot draw the "earlier messages were summarized" divider.
    CONTEXT_COMPACTED = "context.compacted"
    # T808: an automatic compaction attempt produced no summary (too_small /
    # disabled / already_running / failed). Additive and *always* published —
    # "nothing happened" must never be silent.
    CONTEXT_COMPACT_SKIPPED = "context.compact_skipped"
    # T1287 (ADR-0004): progressive-disclosure skill events. Additive — older
    # clients ignore unknown types (Event.known covers them for new clients).
    SKILL_INDEX_LOADED = "skill.index.loaded"
    SKILL_BODY_LOADED = "skill.body.loaded"
    SKILL_DENIED = "skill.denied"
    ERROR = "error"
    RESYNC_REQUIRED = "resync.required"


KNOWN_EVENT_TYPES: frozenset[str] = frozenset(t.value for t in EventType)
"""Raw string set, used for tolerant ``Event.known`` checks."""


class SessionStatus(StrEnum):
    IDLE = "idle"
    RUNNING = "running"
    ERROR = "error"


class SessionKind(StrEnum):
    """Contract §33: a root session or a subagent session.

    ``kind`` is always derived from ``parent_id`` — a session with a parent is a
    subagent, one without is a root. The wire field is informational; clients
    must treat a missing ``kind`` as ``root`` (pre-§33 payloads).
    """

    ROOT = "root"
    SUBAGENT = "subagent"


class MessageRole(StrEnum):
    USER = "user"
    ASSISTANT = "assistant"
    SYSTEM = "system"
    #: P0-2b: harness-authored `<system-update>` content, replayed to the model
    #: as a `user` message. Clients render it as a system-update chip, not a
    #: user bubble.
    SYNTHETIC = "synthetic"


class PartType(StrEnum):
    TEXT = "text"
    TOOL = "tool"
    REASONING = "reasoning"
    FILE = "file"


class FileChangeKind(StrEnum):
    CREATED = "created"
    MODIFIED = "modified"
    DELETED = "deleted"


class FileNodeType(StrEnum):
    FILE = "file"
    DIR = "dir"


PermissionDecision = Literal["allow", "deny"]
PermissionScope = Literal["once", "turn", "session"]
"""How long an approval lasts (contract §23)."""
PERMISSION_SCOPES: tuple[PermissionScope, ...] = ("once", "turn", "session")
"""The three legal scopes, in the order a UI should render them."""
DEFAULT_PERMISSION_SCOPE: PermissionScope = "once"
ALL_TOOLS_SCOPE = "*"
"""``tool="*"`` in a resolution: the scope covers *every* tool (§23)."""
ClientKind = Literal["cli", "web", "mobile"]
"""Who is *connected* (client hello / attribution of a user action)."""
DecidedBy = Literal["cli", "web", "mobile", "external", "system", "policy"]
"""``permission.resolved.by`` (contract §21 + §23): the connected clients plus
the external TUI and server-side deciders.

* ``external`` — a reply made outside Nini (an opencode TUI/desktop window, T1242);
  a real person's decision that is neither one of our clients nor the system;
* ``system`` — timeouts / lost clients / daemon sweep (§21);
* ``policy`` — an approval served from the scope table (§23), i.e. a decision the
  user already made once in this turn/session; never attributed to a client.
"""
PermissionReason = Literal["timeout", "client_lost", "policy", "no_approval_channel", "restart"]
"""Optional ``permission.resolved.reason`` (contract §21).

Every value is emitted by the daemon: ``timeout`` / ``client_lost`` / ``policy``
are the three original server-side reasons, ``no_approval_channel`` is the
immediate deny for a headless (subagent) session with no client to answer
(``nini_core.permission.UNATTENDED_REASON``), and ``restart`` is the boot sweep
closing a row left ``pending`` by a killed daemon (T928)."""
COMPACT_SKIP_REASON = Literal["too_small", "disabled", "already_running", "failed"]
"""``context.compact_skipped.reason`` (T808) — a closed, structured set."""


# ---------------------------------------------------------------------------
# Core objects (contract §2 "核心对象")
# ---------------------------------------------------------------------------


class SubagentInfo(NiniModel):
    """One row of ``subagent_summary.children`` (contract §33).

    ``status`` reuses :class:`SessionStatus`; ``started_at`` is the child's
    creation instant and ``finished_at`` is its last update once it is no longer
    ``running`` (``null`` while it still runs). ``tool_calls`` / ``tokens`` are
    aggregates over the child's own rows and events — the parent timeline never
    loads the child transcript to draw the collapsed row. Both timestamps and
    ``cost`` are always serialised (``null`` when unknown) so this model and the
    REST payload carry exactly the same keys.
    """

    id: str
    label: str | None = None
    status: SessionStatus = SessionStatus.IDLE
    started_at: Timestamp | None = None
    finished_at: Timestamp | None = None
    tool_calls: int = 0
    tokens: int = 0
    cost: float | None = None


class SubagentSummary(NiniModel):
    """``subagent_summary`` on a parent session (contract §33).

    ``children`` lists **direct** children (what the expanded card shows);
    ``total`` is their count and ``descendants`` counts every level below this
    parent (what the collapsed `↳ N 个子代理` row shows).
    """

    total: int = 0
    running: int = 0
    descendants: int = 0
    children: list[SubagentInfo] = Field(default_factory=list)


class SessionCompaction(NiniModel):
    """``compaction`` on a session: a hand-over summary is in effect (``/compact``).

    Optional and additive (contract §7): absent means the session was never
    compacted, so the request window is the plain sliding window. ``floor`` is
    the id of the oldest message the *next* request still sends verbatim —
    everything before it is represented by ``summary`` only. The summary text
    itself is never on this object (it can be thousands of chars); clients read
    ``summary_chars`` to size the collapsed block and the model reads the text
    through the system prompt.
    """

    count: int = 0
    at: Timestamp | None = None
    floor: str | None = Field(default=None, exclude_if=lambda value: value is None)
    summary_chars: int = 0


class MessageAuthor(NiniModel):
    """Who sent one message — **for humans, never for the model** (T816).

    A session can be spoken to by the host and by several paired visitors. The
    wire carries that fact so a shared transcript is readable; the provider
    payload, the compaction input and every other model-facing view must not
    (identity pollutes the reasoning and is a prompt-injection surface).

    ``kind`` is closed:

    * ``host``    — the machine owner. No ``id``/``label``: the host has nothing
      to be told apart from.
    * ``guest``   — a paired visitor. ``id`` is the stable pairing id (a uuid,
      *not* the code digest), ``label`` the display name **as of that message**
      (a snapshot: renaming or revoking later never rewrites history).
    * ``unknown`` — no record (a pre-v14 message, or a runtime that cannot
      attribute). Deliberately not ``host``: claiming the owner said it would be
      a false statement about a shared conversation.
    """

    kind: Literal["host", "guest", "unknown"] = "unknown"
    id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    label: str | None = Field(default=None, exclude_if=lambda value: value is None)


class Participant(NiniModel):
    """One entry of ``GET /api/sessions/{id}.participants`` (T816).

    Deduped by pairing id — ``at`` is the visitor's first message in the session
    and ``label`` the most recent name recorded for them. The host is not a
    participant (it is the owner), so a host-only session carries no entries and
    the key is omitted entirely.
    """

    id: str
    label: str | None = Field(default=None, exclude_if=lambda value: value is None)
    at: Timestamp | None = Field(default=None, exclude_if=lambda value: value is None)


class Session(NiniModel):
    """``Session { id, title, cwd, model, status, pinned_at?, created_at, updated_at }``.

    ``pinned_at`` (contract §32) is the pin instant; ``None``/absent means the
    session is not pinned. It is *not* a status flag and does not affect
    ``updated_at`` — pinning never reorders history.

    Contract §33 adds the subagent linkage. All three fields are optional and
    only serialised when they carry information, so a root session keeps the
    exact pre-§33 wire shape (a missing ``kind`` means ``root``)::

        parent_id  # parent session id, or absent for a root
        kind       # "root" | "subagent"; absent ⇒ root
        label      # short subagent name (e.g. "explorer"), or absent
    """

    id: str
    title: str = "New session"
    cwd: str | None = None
    model: str | None = None
    status: SessionStatus = SessionStatus.IDLE
    pinned_at: Timestamp | None = None
    created_at: Timestamp = Field(default_factory=utcnow)
    updated_at: Timestamp = Field(default_factory=utcnow)
    parent_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    kind: SessionKind = Field(
        default=SessionKind.ROOT,
        exclude_if=lambda value: value in (SessionKind.ROOT, "root"),
    )
    label: str | None = Field(default=None, exclude_if=lambda value: value is None)
    agent: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """Which configured agent owns this session (ADR-0006), or absent.

    Host-owned: the daemon stamps the id of the runtime that answered, so a
    session can be reattached after a restart instead of re-guessing from
    ``[runtime] default``. Single-agent installs never see the key, so the wire
    shape is unchanged for them (and for every pre-ADR-0006 adapter).
    """
    engine: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """What runs this session (T812), or absent on an older daemon.

    ``"nini"`` = built-in core engine (`agent` null), ``"echo"`` = virtual
    fallback (`agent`/`model` masked to null, nothing ever reaches a provider),
    otherwise the configured agent id (same value as ``agent``). Clients use it
    to tell the main engine apart from echo, which are both `agent: null`.
    """
    project_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """T812: the project this session is filed under, or absent.

    The virtual echo bucket (`project_id="echo"` in storage) is masked to null
    on the wire, together with `path` — clients never see an "echo" project.
    """
    path: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """Path relative to the project root; masked to null for the echo bucket."""
    owner_code_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    """T803: the pairing-code digest that created this session, or absent.

    `NULL`/absent means the **host** created it. A guest-created row carries the
    same `code_id` the guest policy is keyed by, so the daemon can tell "my
    session" from "another guest's session" without trusting a header. The host
    reads it for audit; it is *never* rendered into a model prompt or into
    anything the agent sees. Additive and optional: every pre-T803 row reads
    back absent, so the wire shape of an existing session is unchanged.
    """
    subagent_summary: SubagentSummary | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    participants: list[Participant] = Field(
        default_factory=list, exclude_if=lambda value: not value
    )
    """T816: the guests who spoke in this session (deduped, `GET …/{id}` only).

    Omitted when empty, so the list payloads, the snapshot and every host-only
    session keep their pre-T816 wire shape.
    """
    compaction: SessionCompaction | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    """`/compact` state: absent when the session was never compacted."""
    """Aggregate of the direct children (contract §33.1), parents only.

    Additive and optional: a session with no children never carries the key, so
    a leaf keeps the pre-§33 wire shape byte-for-byte. Read-only for clients.
    """


class Part(NiniModel):
    """``Part { id, message_id, type, text?, tool?, state? }``.

    Contract leaves ``tool`` / ``state`` untyped.  ``tool`` accepts either the tool
    name (``"bash"``) or a full tool object — nini-core sends both spellings — and
    ``state`` is an open mapping (status/input/output/error) or a bare status string.
    """

    id: str
    message_id: str
    type: PartType
    text: str | None = None
    tool: str | dict[str, Any] | None = None
    state: dict[str, Any] | None = None

    @field_validator("state", mode="before")
    @classmethod
    def _coerce_state(cls, value: Any) -> Any:
        """Accept a bare string state (e.g. ``"pending"``) from simple producers."""
        if isinstance(value, str):
            return {"status": value}
        return value


class Message(NiniModel):
    """``Message { id, session, role, created_at, parts? }``.

    Contract v1.1 §11.1:

    * WS events carry a bare ``Message`` and stream content via ``part.updated``;
    * REST responses carry ``parts`` in part order — the only reliable cold-start
      source for web/mobile.

    ``parts`` is therefore omitted from the wire when unset (``exclude_if``), exactly
    like :attr:`Event.id`, so an WS event never grows an empty ``"parts": null``.
    """

    id: str
    session: str
    role: MessageRole
    created_at: Timestamp = Field(default_factory=utcnow)
    parts: list[Part] | None = Field(default=None, exclude_if=lambda value: value is None)
    # Additive (contract §7, `/consolelog`, 2026-12-08): the turn that produced
    # this assistant message. Only an id — never content — so a client can join
    # a call record (which carries `turn`) to the transcript. Omitted when the
    # row predates the column, so an old shape stays byte-identical.
    turn: str | None = Field(default=None, exclude_if=lambda value: value is None)
    # Additive (2026-12-09): the row's metadata — `turn`, `usage`, and, for a turn
    # that died before producing prose, `error` / `provider_id` / `detail`.
    #
    # The snapshot path re-validates each message into *this* model, so a field
    # missing here is silently dropped on reload: the failed turn came back as an
    # empty assistant bubble and the transcript looked like it had lost history.
    # Omitted when empty, so an ordinary message keeps the byte-identical shape.
    content: str = Field(default="", exclude_if=lambda value: not value)
    data: dict[str, Any] = Field(default_factory=dict, exclude_if=lambda value: not value)
    author: MessageAuthor = Field(default_factory=MessageAuthor)
    """T816: who sent this message, for the UI — and never for the model.

    Always present (``{"kind": "unknown"}`` when nothing was recorded), because
    a client must be able to tell "we do not know" from "the host said it". It is
    attached by the REST/event layer from `message_authors`; it is **not** part of
    the row the transcript/provider builder reads.
    """

    # Additive (T1229): the client-generated retry key that produced this
    # message (`client_request_id` / `Idempotency-Key` on the prompt). A client
    # can use it to fold its optimistic echo onto the server row even when the
    # prompt had no text (pure attachment). Resolved read-side from the
    # idempotency ledger, never stored on the message row; omitted when unknown
    # (assistant rows, pre-T1229 rows, unkeyed prompts) so old shapes stay
    # byte-identical.
    client_request_id: str | None = Field(default=None, exclude_if=lambda value: value is None)


class Attachment(NiniModel):
    """User attachment on ``POST /api/sessions/{id}/prompt``.

    NOTE: the contract mentions ``attachments?[]`` but never defines the shape;
    this is the minimal object the service/CLI/web/mobile agree on (reported as a
    contract gap).  ``path`` refers to a path inside the service workspace,
    ``data`` is optional inline base64 for remote clients.
    """

    name: str
    id: str | None = None
    mime: str | None = None
    size: int | None = None
    path: str | None = None
    data: str | None = None


class Usage(NiniModel):
    """Token usage reported by ``message.completed``."""

    input_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    cached_tokens: int = 0


class SessionSnapshot(NiniModel):
    """``GET /api/sessions/{id}/snapshot`` (contract v1.1 §11.2).

    Cold start calls this once, renders ``messages`` (each carrying ``parts``), then
    subscribes with ``?since=last_seq``.  ``resync.required`` is handled the same way:
    rebuild from snapshot, reconnect from ``last_seq`` (§11.3).
    """

    session: Session
    messages: list[Message] = Field(default_factory=list)
    last_seq: int = Field(default=0, ge=0)


class Items[T](NiniModel):
    """Generic list envelope: ``{"items": [...]}`` (contract v1.1 §11.4).

    Every list endpoint answers with this shape; v1 clients that expect a bare array
    are still tolerated by the SDKs.
    """

    items: list[T] = Field(default_factory=list)


class SessionPage(NiniModel):
    """One page of ``GET /api/sessions`` (contract §27 + §32).

    ``pinned`` is the §32 pin block: up to 50 pinned sessions ordered by
    ``pinned_at DESC, updated_at DESC``. It is **not** part of the pagination —
    ``items`` already excludes those rows, and ``has_more`` / ``next_before``
    only describe ``items``. Pinned sessions beyond the 50-item window stay in
    ``items`` with their ``pinned_at`` intact.

    ``next_before`` is an **opaque** cursor: pass it back as the ``before`` query
    parameter to load the next page, or stop when it is ``None`` (last page).
    Clients must not rebuild it from ``Session.updated_at`` — the wire timestamp
    is millisecond-truncated while the cursor carries the stored timestamp plus
    the id, so a rebuilt cursor could skip a session written in the same
    millisecond.
    """

    items: list[Session] = Field(default_factory=list)
    pinned: list[Session] = Field(default_factory=list)
    has_more: bool = False
    next_before: str | None = None


class PermissionRequest(NiniModel):
    """``PermissionRequest { id, session, message_id, tool, title, payload, ... }``.

    ``scope_options`` (contract §23) is the list of scopes the requester supports,
    so a UI renders only choices the service understands. It defaults to the three
    contract scopes and never contains anything else.

    ``author`` (T1109, contract §25) is **who opened the turn that caused this
    ask** — the same shape a message carries (T816), and the same fact core keeps
    in ``permissions.author``. It is optional and omitted (not ``null``) when the
    adapter cannot say, which keeps the pre-T1109 wire byte-identical. An adapter
    that *can* say must echo the identity the daemon handed it on ``prompt``
    (``capability: prompt.author``); the daemon treats an ask with no author as
    the machine owner's to settle, because an unattributable ask is not a
    visitor's to sign off.
    """

    id: str
    session: str
    message_id: str | None
    tool: str
    title: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: Timestamp = Field(default_factory=utcnow)
    expires_at: Timestamp | None = None
    scope_options: list[PermissionScope] = Field(default_factory=lambda: list(PERMISSION_SCOPES))
    author: MessageAuthor | None = Field(default=None, exclude_if=lambda value: value is None)

    @field_validator("scope_options")
    @classmethod
    def _check_scope_options(cls, value: list[PermissionScope]) -> list[PermissionScope]:
        """Reject unknown/duplicate scopes; keep the caller's order (UI order)."""
        seen: list[PermissionScope] = []
        for item in value:
            if item not in PERMISSION_SCOPES:
                raise ValueError(f"unknown permission scope: {item!r}")
            if item not in seen:
                seen.append(item)
        return seen


QuestionBy = Literal["cli", "web", "mobile", "system"]
"""``question.resolved.by`` (contract §40): a connected client or ``system``."""
QuestionReason = Literal["timeout", "no_channel", "aborted", "restart", "loop"]
"""Why a decision card was closed without a user answer (contract §40)."""
QUESTION_MAX_QUESTIONS = 8
QUESTION_MAX_OPTIONS = 20
QUESTION_MAX_HEADER = 30
QUESTION_MAX_QUESTION = 500
QUESTION_MAX_LABEL = 120
QUESTION_MAX_DESCRIPTION = 300
"""Frozen upper bounds (contract §40); the tool schema mirrors them."""


class QuestionOption(NiniModel):
    """One selectable line of a decision card (contract §40).

    ``label`` is what the user picks (1–5 words); ``description`` explains the
    consequence. The client appends a "type your own" entry itself, so the model
    never adds an ``Other`` option.
    """

    label: str = Field(min_length=1, max_length=QUESTION_MAX_LABEL)
    description: str = Field(max_length=QUESTION_MAX_DESCRIPTION)


class QuestionPrompt(NiniModel):
    """One question of a decision card (contract §40).

    ``multiple`` allows several labels; a single-select question is answered by
    the first click. ``header`` is the极短 label the client renders on the tab.
    """

    question: str = Field(min_length=1, max_length=QUESTION_MAX_QUESTION)
    header: str = Field(min_length=1, max_length=QUESTION_MAX_HEADER)
    options: list[QuestionOption] = Field(min_length=1, max_length=QUESTION_MAX_OPTIONS)
    multiple: bool = False


class QuestionRequest(NiniModel):
    """``question.requested.request`` / ``GET /api/questions`` item (contract §40).

    ``author`` (T1361, contract §40.2 / §40.4.1) is **who opened the turn that
    asked this question** — the same shape a message carries (T816), and the same
    fact the daemon keeps in ``questions.author``. It is optional and omitted (not
    ``null``) when the adapter cannot say, which keeps the pre-T1361 wire
    byte-identical. An adapter that *can* say must echo the identity the daemon
    handed it on ``prompt`` (``capability: prompt.author``); the daemon treats a
    card with no author as the machine owner's to answer (host-only,
    fail-closed). ``GET /api/questions`` strips the field: it is attribution only,
    never client-visible card data.
    """

    id: str
    session: str
    tool_call_id: str | None = None
    created_at: Timestamp = Field(default_factory=utcnow)
    expires_at: Timestamp | None = None
    questions: list[QuestionPrompt] = Field(min_length=1, max_length=QUESTION_MAX_QUESTIONS)
    author: MessageAuthor | None = Field(default=None, exclude_if=lambda value: value is None)


# ---------------------------------------------------------------------------
# REST payload objects (contract §3) — shared by service, CLI, SDK
# ---------------------------------------------------------------------------


class HealthResponse(NiniModel):
    """``GET /health`` → ``{ok, name, version}`` (no auth)."""

    ok: bool = True
    name: str = "nini-service"
    version: str = "0.1.0"


class ServerInfo(NiniModel):
    """``GET /api/info`` → ``{server_id, version, protocol, workspace, capabilities[]}``."""

    server_id: str
    version: str
    protocol: int = PROTOCOL_VERSION
    workspace: str
    capabilities: list[str] = Field(default_factory=list)


class CreateSessionInput(NiniModel):
    """``POST /api/sessions`` body — every field optional."""

    title: str | None = None
    cwd: str | None = None
    model: str | None = None


class PromptInput(NiniModel):
    """``POST /api/sessions/{id}/prompt`` body."""

    text: str
    attachments: list[Attachment] | None = None


class PromptResult(NiniModel):
    """``POST /api/sessions/{id}/prompt`` → ``{message_id}``."""

    message_id: str


class ResolvePermissionInput(NiniModel):
    """``POST /api/permissions/{id}`` body (idempotent; contract §23).

    ``scope`` defaults to ``once``; ``tool="*"`` with ``scope="turn"`` means
    "every tool for the rest of this turn".
    """

    decision: PermissionDecision
    scope: PermissionScope = DEFAULT_PERMISSION_SCOPE
    tool: str | None = None


class AnswerQuestionsInput(NiniModel):
    """``POST /api/questions/{id}`` body (contract §40).

    ``answers[i]`` is the list of labels picked for question *i*; an empty list
    means "not answered". A hand-typed reply travels verbatim as an extra entry
    of that question's list (it may contain no label at all). ``by`` attributes
    the answer to the client that sent it.
    """

    answers: list[list[str]] = Field(default_factory=list)
    by: ClientKind = "cli"


class FileNode(NiniModel):
    """Entry of ``GET /api/files/tree``.

    T911: a file whose ``stat()`` failed is **not** an empty file. ``size`` is
    ``null`` (not the historical ``0``) and ``error`` says why (currently
    ``"unreadable"``); a real 0-byte file keeps ``size: 0`` with no ``error``.
    """

    name: str
    path: str
    type: FileNodeType
    size: int | None = None
    children: list[FileNode] | None = None
    error: str | None = None


class FileTree(NiniModel):
    """``GET /api/files/tree`` result (root node + depth used)."""

    path: str = "."
    depth: int = 2
    children: list[FileNode] = Field(default_factory=list)


class FileContent(NiniModel):
    """``GET /api/files/content`` → ``{path, content, hash}``."""

    path: str
    content: str
    hash: str


class WriteFileInput(NiniModel):
    """``PUT /api/files/content`` body."""

    path: str
    content: str
    expected_hash: str | None = None


class WriteFileResult(NiniModel):
    """``PUT /api/files/content`` → ``{hash}``; a stale hash yields HTTP 409."""

    hash: str


class FileDiff(NiniModel):
    """``GET /api/files/diff`` result.

    NOTE: the contract does not pin this shape; ``diff`` is the unified diff text
    (empty when the file is clean or git is unavailable) — reported as a gap.
    """

    path: str
    diff: str = ""


class PtyCreateInput(NiniModel):
    """``POST /api/pty`` body."""

    cwd: str | None = None
    cols: int = 80
    rows: int = 24


class PtyCreateResult(NiniModel):
    """``POST /api/pty`` → ``{pty_id}``."""

    pty_id: str


# ---------------------------------------------------------------------------
# Event payloads (contract §2 table) — one model per event type
# ---------------------------------------------------------------------------


class ServerHelloData(NiniModel):
    server_id: str
    name: str
    version: str
    protocol: int = PROTOCOL_VERSION
    workspace: str


class ServerHeartbeatData(NiniModel):
    uptime_s: float


class SessionCreatedData(NiniModel):
    session: Session


class SessionUpdatedData(NiniModel):
    session: Session


class SessionDeletedData(NiniModel):
    session_id: str


class SessionSubagentsData(NiniModel):
    """``session.subagents`` — pushed on the **parent** stream (contract §33).

    Clients update the collapsed row (`↳ N 个子代理`) from this event without
    loading any child session. Child messages/tools keep the child's
    ``session_id`` and never enter the parent stream.
    """

    session_id: str
    total: int = 0
    running: int = 0
    descendants: int = 0
    children: list[SubagentInfo] = Field(default_factory=list)


class MessageCreatedData(NiniModel):
    message: Message


class MessageUpdatedData(NiniModel):
    message: Message


class MessageCompletedData(NiniModel):
    """``message.completed`` — ``usage`` plus the §24 error surface.

    ``error="max_iterations"`` with ``iterations=N`` means the tool-round budget
    ran out; the client should offer to continue instead of pretending the turn
    finished cleanly.
    """

    message_id: str
    usage: Usage = Field(default_factory=Usage)
    error: str | None = Field(default=None, exclude_if=lambda value: value is None)
    iterations: int | None = Field(default=None, exclude_if=lambda value: value is None)


class PartUpdatedData(NiniModel):
    message_id: str
    part: Part


class TurnReason(StrEnum):
    """Contract §29: why a turn ended. Every turn ends with exactly one of these.

    ``MAX_ITERATIONS`` is legacy: since §34 the tool-round budget is a *checkpoint*
    interval, so a turn that runs out of automatic continuations ends with
    ``CHECKPOINT_EXHAUSTED``. The old value stays because replayed event logs and
    pre-§34 daemons still carry it.
    """

    COMPLETED = "completed"
    ABORTED = "aborted"
    ERROR = "error"
    MAX_ITERATIONS = "max_iterations"
    EMPTY = "empty"
    CHECKPOINT_EXHAUSTED = "checkpoint_exhausted"


class TurnStartedData(NiniModel):
    """``turn.started`` — a user message landed and the agent is about to run.

    Published after ``message.created`` (the user message) and before the first
    model call; ``message_id`` is that user message, i.e. the turn's identity.
    """

    message_id: str
    started_at: Timestamp = Field(default_factory=utcnow)


class TurnFinishedData(NiniModel):
    """``turn.finished`` — the last event of a turn (contract §29).

    ``duration_ms`` covers the whole turn including tool execution; ``steps`` is
    the number of model rounds (the "N 步" a TUI shows). ``error`` is a one-line
    summary and only present for ``reason="error"``. ``iterations`` echoes the
    ``max_iterations`` limit when that budget was the reason. ``checkpoints`` is
    the number of automatic continuations this turn performed (contract §34),
    absent (not ``0``) for turns that never reached a checkpoint.
    """

    message_id: str
    reason: TurnReason
    duration_ms: int = 0
    steps: int = 0
    error: str | None = Field(default=None, exclude_if=lambda value: value is None)
    iterations: int | None = Field(default=None, exclude_if=lambda value: value is None)
    checkpoints: int | None = Field(default=None, exclude_if=lambda value: value is None)
    # Contract §34 rule 4: which cap ended the turn, when one did. `tokens` /
    # `seconds` are the per-segment budgets; `total_tokens` / `total_seconds`
    # are the whole-turn safety ceilings (never reset by an auto-continuation).
    budget_hit: str | None = Field(default=None, exclude_if=lambda value: value is None)
    tokens_used: int | None = Field(default=None, exclude_if=lambda value: value is None)
    # Unit follows `budget_hit`: tokens (int) or seconds (float). Additive, so a
    # pre-§34 client ignores all three fields and still reads `reason`.
    budget: int | float | None = Field(default=None, exclude_if=lambda value: value is None)


class TurnCheckpointData(NiniModel):
    """``turn.checkpoint`` — the tool-round budget was reached (contract §34).

    The turn does **not** end here: the engine keeps the same ``turn_id``, the
    same transcript and the same user message, and simply continues. ``step`` is
    the model round at which the checkpoint fired, ``attempt`` the 1-based
    automatic continuation this event starts, and ``max_auto_continues`` the
    configured ceiling. ``tokens_used`` / ``elapsed_ms`` are whole-turn totals
    (both optional on the wire).
    """

    message_id: str
    step: int = 0
    attempt: int = 1
    max_auto_continues: int = 0
    auto: bool = True
    tokens_used: int | None = Field(default=None, exclude_if=lambda value: value is None)
    elapsed_ms: int | None = Field(default=None, exclude_if=lambda value: value is None)
    # Contract §34 (2026-12-24): accurate segment/budget visibility. `segment` is
    # the 1-based segment this checkpoint opens; `budget_hit` names what ended
    # the previous segment (`steps` / `tokens` / `seconds`) and `budget` is that
    # cap in its own unit (steps / tokens / seconds). All optional, additive.
    segment: int | None = Field(default=None, exclude_if=lambda value: value is None)
    budget_hit: str | None = Field(default=None, exclude_if=lambda value: value is None)
    budget: int | float | None = Field(default=None, exclude_if=lambda value: value is None)
    segment_tokens_used: int | None = Field(default=None, exclude_if=lambda value: value is None)
    auto_continue_on_budget: bool | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class PartDeltaData(NiniModel):
    message_id: str
    part_id: str
    delta: str


class ConsoleCallRequestData(NiniModel):
    """Request summary of one model call — counts only, no message content."""

    messages: int = 0
    chars: int = 0
    tools: int = 0
    roles: dict[str, int] = Field(default_factory=dict)


class ConsolePrefixData(NiniModel):
    """Why the cached prefix may have broken (hashes only, never the text)."""

    system_hash: str = ""
    tools_hash: str = ""
    common_prefix: int | None = Field(default=None, exclude_if=lambda value: value is None)
    diverged_at: int | None = Field(default=None, exclude_if=lambda value: value is None)
    reason: str = "first_call"


class ConsoleCallStartedData(NiniModel):
    """``console.call.started`` — one model request is about to go out."""

    call_id: str
    session: str | None = None
    turn: str | None = None
    model: str | None = None
    request: ConsoleCallRequestData = Field(default_factory=ConsoleCallRequestData)
    prefix: ConsolePrefixData = Field(default_factory=ConsolePrefixData)
    started_at: Timestamp = Field(default_factory=utcnow)


class ConsoleCallUsageData(NiniModel):
    input: int = 0
    output: int = 0
    cached: int = 0
    reasoning: int = 0


class ConsoleCallResponseData(NiniModel):
    text_chars: int = 0
    tool_calls: int = 0
    preview: str = ""


class ConsoleCallFinishedData(NiniModel):
    """``console.call.finished`` — success or failure of one model call."""

    call_id: str
    usage: ConsoleCallUsageData = Field(default_factory=ConsoleCallUsageData)
    cache_hit_rate: float | None = None
    duration_ms: int = 0
    response: ConsoleCallResponseData = Field(default_factory=ConsoleCallResponseData)
    error: str | None = Field(default=None, exclude_if=lambda value: value is None)
    # Additive (contract §7): the *final* attribution. `provider_cache_miss`
    # cannot be known at `started` (it needs this call's usage), so a client
    # that wants the settled reason reads it here.
    prefix: ConsolePrefixData | None = None


class CompactionUsageData(NiniModel):
    """Token usage of the summarisation call itself (never part of a turn budget)."""

    input: int = 0
    output: int = 0
    cached: int = 0
    reasoning: int = 0


class ContextCompactedData(NiniModel):
    """``context.compacted`` — the older transcript became one summary.

    ``before_chars`` / ``after_chars`` are the *estimate* of what the next
    request would carry: the rendered length of everything that was folded in
    plus the kept tail, versus the summary plus that same tail (see
    ``docs/API.md`` — they are a rough character gauge, not token counts).

    T808 adds ``kept_units`` / ``dropped_units`` (request *units*, which may
    expand to several wire messages) and ``mode`` (``manual`` / ``auto``). They
    default to the old values/shape so a pre-T808 payload still validates.
    """

    session: str | None = None
    floor: str
    count: int = 1
    summary_chars: int = 0
    dropped_messages: int = 0
    kept_messages: int = 0
    before_chars: int = 0
    after_chars: int = 0
    usage: CompactionUsageData = Field(default_factory=CompactionUsageData)
    kept_units: int = 0
    dropped_units: int = 0
    mode: str = "manual"


class ContextCompactSkippedData(NiniModel):
    """``context.compact_skipped`` — a background attempt produced no summary.

    ``reason`` is a closed set (:data:`COMPACT_SKIP_REASONS`); ``detail`` is a
    human-readable one-liner for logs/UI. The event is additive: a client that
    does not know it ignores it (``Event.known``) and the session is unaffected.
    """

    session: str | None = None
    reason: COMPACT_SKIP_REASON = "failed"
    detail: str | None = Field(default=None, exclude_if=lambda value: value is None)
    mode: str = "auto"


class ToolCallData(NiniModel):
    """``tool.call`` — one tool invocation started.

    T1293: ``call_id`` is the model's tool-call id (``call_…``), the same value
    the snapshot tool part carries under ``tool.call_id`` and the decision card
    echoes as ``question.requested.request.tool_call_id``. The part id is a
    separate namespace (``part_…``); clients need this id to link the two.
    Optional with ``exclude_if`` so a pre-T1293 producer keeps the v1 shape.
    """

    message_id: str
    part_id: str
    tool: str
    input: dict[str, Any] = Field(default_factory=dict)
    call_id: str | None = Field(default=None, exclude_if=lambda value: value is None)


class ToolResultData(NiniModel):
    message_id: str
    part_id: str
    status: str
    output: Any = None
    duration_ms: int | None = None


class PermissionRequestedData(NiniModel):
    """``permission.requested`` — contract §21 / §43.5.2 (T1110).

    ``host_only`` is the service's one-bit answer to "may this caller settle
    it?": ``true`` means only the machine owner may approve; every client, and
    above all a paired visitor, must render a waiting state rather than an
    approve button that can only answer ``403 host_only_approval``. It carries a
    boolean only — never the initiator's identity (that lives on
    ``request.author``, T1109/§25). The field defaults to ``false`` so a
    pre-T1110 daemon that omits it keeps the old behaviour (the service still
    refuses a guest's settle with 403 — safe, just less discoverable), and a
    host-only queue row also echoes ``host_only`` on the nested request.
    """

    request: PermissionRequest
    host_only: bool = False


class PermissionResolvedData(NiniModel):
    """``permission.resolved`` — contract §21 + §23.

    A timeout is ``{"decision": "deny", "by": "system", "reason": "timeout"}``.
    A policy approval is ``{"decision": "allow", "by": "policy", "scope": "turn"}``
    (no ``reason``, no client attribution). A reply made in an external TUI is
    ``by:"external"`` (T1242), distinct from both.
    """

    request_id: str
    decision: PermissionDecision
    by: DecidedBy
    # Omitted (not `null`) when the decision came from a client — a plain
    # `{decision, by}` stays byte-identical to the v1.0 wire format.
    reason: PermissionReason | None = Field(default=None, exclude_if=lambda value: value is None)
    # §23: echo of the granted scope / tool so every client can render
    # "allowed for this session". Absent means `once` (the pre-§23 wire shape).
    scope: PermissionScope | None = Field(default=None, exclude_if=lambda value: value is None)
    tool: str | None = Field(default=None, exclude_if=lambda value: value is None)

    @property
    def effective_scope(self) -> PermissionScope:
        """The granted scope; an absent field is ``once`` (§23)."""
        return self.scope or DEFAULT_PERMISSION_SCOPE


class QuestionRequestedData(NiniModel):
    """``question.requested`` — contract §40."""

    request: QuestionRequest


class QuestionResolved(NiniModel):
    """``question.resolved`` payload (contract §40).

    ``answers`` is per question: ``answers[i]`` are the labels picked for
    question *i*; ``[]`` means unanswered. A timeout / abort / restart closes the
    card with every list empty, ``by="system"`` and a ``reason`` that says why —
    the *tool* still answers ``ok=true`` (the turn continues); only a human
    refusal would ever be an error, and this system has none.
    """

    request_id: str
    answers: list[list[str]] = Field(default_factory=list)
    by: QuestionBy
    tool_call_id: str | None = None
    reason: QuestionReason | None = None


class PtyDataData(NiniModel):
    """``pty.data`` — ``data`` is base64 of the raw terminal bytes."""

    pty_id: str
    data: str


class PtyExitData(NiniModel):
    pty_id: str
    code: int


class FileChangedData(NiniModel):
    path: str
    kind: FileChangeKind


class ErrorData(NiniModel):
    code: str
    message: str


class ResyncRequiredData(NiniModel):
    since: int
    latest: int


class SkillIndexLoadedData(NiniModel):
    """``skill.index.loaded`` — the ≤300-token index entered a turn's prompt."""

    names: list[str] = Field(default_factory=list)
    sources: list[str] = Field(default_factory=list)
    count: int = 0
    tokens_est: float = 0.0
    max_tokens: int = 300
    trimmed: list[str] = Field(default_factory=list)


class SkillBodyLoadedData(NiniModel):
    """``skill.body.loaded`` — the `skill` tool loaded one capped body."""

    name: str
    source: str
    permission: str = "ask"
    bytes: int = 0
    tokens_est: float = 0.0
    truncated: bool = False


class SkillDeniedData(NiniModel):
    """``skill.denied`` — a skill body was refused (policy/permission/unknown)."""

    name: str
    reason: str
    source: str | None = None
    permission: str | None = None


EVENT_DATA_MODELS: dict[EventType, type[NiniModel]] = {
    EventType.SERVER_HELLO: ServerHelloData,
    EventType.SERVER_HEARTBEAT: ServerHeartbeatData,
    EventType.SESSION_CREATED: SessionCreatedData,
    EventType.SESSION_UPDATED: SessionUpdatedData,
    EventType.SESSION_DELETED: SessionDeletedData,
    EventType.SESSION_SUBAGENTS: SessionSubagentsData,
    EventType.MESSAGE_CREATED: MessageCreatedData,
    EventType.MESSAGE_UPDATED: MessageUpdatedData,
    EventType.MESSAGE_COMPLETED: MessageCompletedData,
    EventType.PART_UPDATED: PartUpdatedData,
    EventType.PART_DELTA: PartDeltaData,
    EventType.TOOL_CALL: ToolCallData,
    EventType.TOOL_RESULT: ToolResultData,
    EventType.PERMISSION_REQUESTED: PermissionRequestedData,
    EventType.PERMISSION_RESOLVED: PermissionResolvedData,
    EventType.QUESTION_REQUESTED: QuestionRequestedData,
    EventType.QUESTION_RESOLVED: QuestionResolved,
    EventType.PTY_DATA: PtyDataData,
    EventType.PTY_EXIT: PtyExitData,
    EventType.FILE_CHANGED: FileChangedData,
    EventType.TURN_STARTED: TurnStartedData,
    EventType.TURN_CHECKPOINT: TurnCheckpointData,
    EventType.TURN_FINISHED: TurnFinishedData,
    EventType.CONSOLE_CALL_STARTED: ConsoleCallStartedData,
    EventType.CONSOLE_CALL_FINISHED: ConsoleCallFinishedData,
    EventType.CONTEXT_COMPACTED: ContextCompactedData,
    EventType.CONTEXT_COMPACT_SKIPPED: ContextCompactSkippedData,
    EventType.SKILL_INDEX_LOADED: SkillIndexLoadedData,
    EventType.SKILL_BODY_LOADED: SkillBodyLoadedData,
    EventType.SKILL_DENIED: SkillDeniedData,
    EventType.ERROR: ErrorData,
    EventType.RESYNC_REQUIRED: ResyncRequiredData,
}
"""Typed payload model per known event type (used by SDKs and tests)."""


# ---------------------------------------------------------------------------
# Event envelope (contract §1)
# ---------------------------------------------------------------------------


class Event(NiniModel):
    """``{v, seq, ts, type, session, data}``.

    ``seq`` starts at 1 in the service (contract §1) and resumes from the sqlite
    max on restart; ``0`` means "not assigned yet" and is only ever produced by
    :meth:`make` before the event bus stamps it.
    """

    v: int = PROTOCOL_VERSION
    seq: int = Field(default=0, ge=0)
    ts: Timestamp = Field(default_factory=utcnow)
    type: str
    session: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)
    # Internal handle for the store/bus (nini-core stamps it); never sent on the wire,
    # so the envelope keeps exactly the six keys from contract §1.
    id: str | None = Field(default=None, exclude=True)

    @property
    def known(self) -> bool:
        """``False`` for event types this protocol version does not know (§7)."""
        return self.type in KNOWN_EVENT_TYPES

    @property
    def event_type(self) -> EventType | None:
        """Enum form of :attr:`type`, or ``None`` when unknown."""
        if not self.known:
            return None
        return EventType(self.type)

    @property
    def is_server_event(self) -> bool:
        """Session-less events (``server.*``, ``resync.required``, …)."""
        return self.session is None

    def payload(self) -> NiniModel | None:
        """Parse :attr:`data` into its typed model, or ``None`` if unknown/invalid.

        Never raises: a broken payload must not kill the client event loop.
        """
        model = EVENT_DATA_MODELS.get(self.event_type) if self.event_type else None
        if model is None:
            return None
        try:
            return model.model_validate(self.data)
        except Exception:  # noqa: BLE001 — tolerant by design (contract §7)
            return None

    @classmethod
    def make(
        cls,
        type: str | EventType,
        data: dict[str, Any] | None = None,
        session: str | None = None,
        *,
        seq: int = 0,
        ts: datetime | None = None,
    ) -> Event:
        """Build an event with ``v`` / ``ts`` filled in automatically."""
        return cls(
            v=PROTOCOL_VERSION,
            seq=seq,
            ts=ts or utcnow(),
            type=str(type.value if isinstance(type, EventType) else type),
            session=session,
            data=dict(data or {}),
        )


# ---------------------------------------------------------------------------
# Schema export registry
# ---------------------------------------------------------------------------

CORE_MODELS: tuple[type[NiniModel], ...] = (
    # core objects
    Session,
    SessionCompaction,
    SubagentInfo,
    SubagentSummary,
    Part,
    Message,
    MessageAuthor,
    Participant,
    Attachment,
    Usage,
    PermissionRequest,
    QuestionOption,
    QuestionPrompt,
    QuestionRequest,
    SessionSnapshot,
    # generic envelopes (contract v1.1 §11.4)
    Items,
    # cursor-paged list (contract §27)
    SessionPage,
    # event envelope + payloads
    Event,
    ServerHelloData,
    ServerHeartbeatData,
    SessionCreatedData,
    SessionUpdatedData,
    SessionDeletedData,
    SessionSubagentsData,
    MessageCreatedData,
    MessageUpdatedData,
    MessageCompletedData,
    PartUpdatedData,
    PartDeltaData,
    ToolCallData,
    ToolResultData,
    PermissionRequestedData,
    PermissionResolvedData,
    QuestionRequestedData,
    QuestionResolved,
    PtyDataData,
    PtyExitData,
    FileChangedData,
    TurnStartedData,
    TurnCheckpointData,
    TurnFinishedData,
    ConsoleCallStartedData,
    ConsoleCallFinishedData,
    ConsoleCallRequestData,
    ConsoleCallResponseData,
    ConsoleCallUsageData,
    ConsolePrefixData,
    CompactionUsageData,
    ContextCompactedData,
    ContextCompactSkippedData,
    SkillIndexLoadedData,
    SkillBodyLoadedData,
    SkillDeniedData,
    ErrorData,
    ResyncRequiredData,
    # REST shapes
    HealthResponse,
    ServerInfo,
    CreateSessionInput,
    PromptInput,
    PromptResult,
    ResolvePermissionInput,
    AnswerQuestionsInput,
    FileNode,
    FileTree,
    FileContent,
    WriteFileInput,
    WriteFileResult,
    FileDiff,
    PtyCreateInput,
    PtyCreateResult,
)
"""Every model that gets a JSON Schema in ``packages/nini-protocol/schema/``."""


# Typed list envelopes the service returns (contract v1.1 §11.4).
SessionItems = Items[Session]
MessageItems = Items[Message]
FileNodeItems = Items[FileNode]

PARAMETERIZED_MODELS: dict[str, type[NiniModel]] = {
    "items_session": SessionItems,
    "items_message": MessageItems,
    "items_file_node": FileNodeItems,
}
"""Concrete ``Items[T]`` instantiations exported as their own schemas."""
