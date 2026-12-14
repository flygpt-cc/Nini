"""Compatibility layer between nini-core's internal canonical dicts and the
``nini_protocol`` pydantic models.

``nini_protocol`` is owned by N2a and evolves in parallel with this package.
Every model construction therefore goes through the helpers below instead of
calling the protocol classes directly:

* the field names are mapped by alias (contract spelling first, then the legacy
  skeleton spelling), so a rename in the protocol package does not crash core;
* unknown canonical keys are dropped, never passed through;
* if the protocol model rejects an otherwise complete payload (for example a
  status literal that the frozen contract allows but the skeleton does not yet
  list), we fall back to ``model_construct`` instead of raising into the service.

The canonical dicts used inside core follow contract v1 exactly, e.g. an event
is ``{"v", "seq", "ts", "type", "session", "data"}``.
"""

from __future__ import annotations

import importlib
import json
import logging
import uuid
from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field, ValidationError

log = logging.getLogger("nini_core.compat")

# T812: the reserved fallback ids. Local copies (not an import) keep this module
# usable when `nini_protocol` is the older one without the constants.
ECHO_AGENT = "echo"
ECHO_PROJECT_ID = "echo"
NINI_ENGINE = "nini"

#: T854: `echo` is *both* the reserved engine/agent id above and the model name
#: of the built-in echo provider. One predicate decides whether a name is
#: server-side only; the service re-exports it as `is_reserved_engine` so the
#: whole stack has a single implementation instead of one copy per layer.
RESERVED_NAMES: frozenset[str] = frozenset({ECHO_AGENT})


def is_reserved_name(name: object) -> bool:
    """True when ``name`` is a reserved, server-side-only id (currently ``echo``).

    The reserved set is shared by the *engine* id and the *model* name of the
    echo provider, so both mask through this one call: an engine mask keeps
    `agent`/`model` off the wire, and a stored `model` that is literally the
    reserved word is dropped on its own (T854 — a historical row can carry it
    while its `engine` is a real one).
    """
    return isinstance(name, str) and name.strip().casefold() in RESERVED_NAMES


# ---------------------------------------------------------------------------
# fallback models (contract v1 shapes) — only used if nini_protocol lacks them
# ---------------------------------------------------------------------------


class _FallbackSession(BaseModel):
    id: str
    title: str = "New session"
    cwd: str | None = None
    model: str | None = None
    status: str = "idle"
    pinned_at: datetime | None = None
    parent_id: str | None = None
    kind: str = "root"
    label: str | None = None
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class _FallbackMessage(BaseModel):
    id: str
    session: str
    role: str
    content: str = ""
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    client_request_id: str | None = Field(default=None, exclude_if=lambda value: value is None)


class _FallbackPart(BaseModel):
    id: str
    message_id: str
    type: str
    text: str | None = None
    tool: dict[str, Any] | None = None
    state: dict[str, Any] | None = None


class _FallbackPermissionRequest(BaseModel):
    id: str
    session: str
    message_id: str | None = None
    tool: str
    title: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    expires_at: datetime | None = None


class _FallbackQuestionRequest(BaseModel):
    """Contract §40 ``question.requested.request`` (core fallback shape)."""

    id: str
    session: str
    tool_call_id: str | None = None
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    expires_at: datetime | None = None
    questions: list[dict[str, Any]] = Field(default_factory=list)


class _FallbackEvent(BaseModel):
    v: int = 1
    seq: int
    ts: datetime = Field(default_factory=lambda: datetime.now(UTC))
    type: str
    session: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# protocol model resolution
# ---------------------------------------------------------------------------

_MODULES = ("nini_protocol", "nini_protocol.models")


def _protocol_attr(name: str) -> type[BaseModel] | None:
    for module_name in _MODULES:
        try:
            module = importlib.import_module(module_name)
        except Exception:  # pragma: no cover - import problems are reported once
            continue
        candidate = getattr(module, name, None)
        if isinstance(candidate, type) and issubclass(candidate, BaseModel):
            return candidate
    return None


def _resolve(name: str, fallback: type[BaseModel]) -> type[BaseModel]:
    resolved = _protocol_attr(name)
    if resolved is not None:
        return resolved
    log.debug("nini_protocol has no %s, using core fallback model", name)
    return fallback


SessionModel = _resolve("Session", _FallbackSession)
MessageModel = _resolve("Message", _FallbackMessage)
PartModel = _resolve("Part", _FallbackPart)
PermissionRequestModel = _resolve("PermissionRequest", _FallbackPermissionRequest)
QuestionRequestModel = _resolve("QuestionRequest", _FallbackQuestionRequest)
EventModel = _resolve("Event", _FallbackEvent)

# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def now() -> datetime:
    return datetime.now(UTC)


def iso_now() -> str:
    return now().isoformat()


def to_iso(value: Any) -> str:
    """Best-effort timestamp -> ISO string (used for canonical dicts)."""
    if isinstance(value, str):
        return value
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        return value.astimezone(UTC).isoformat()
    return str(value)


def wire_timestamp(value: Any) -> str | None:
    """A stored timestamp in the contract §1 wire form (``…123Z``), else ``None``.

    The store keeps whatever the producer wrote (``iso_now()`` is microsecond
    precision with a ``+00:00`` offset), while every *wire* timestamp is
    millisecond precision with a ``Z`` (``nini_protocol.models.Timestamp``). A
    read model that returns a stored string verbatim would make a client parse
    two dialects for the same field, so the project list normalises through this
    helper. An unparseable value is returned untouched (never crash a read for a
    diagnostics-only field) and an empty/``None`` value stays ``None``.
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        stamp = value
    else:
        text = str(value).strip()
        if not text:
            return None
        try:
            stamp = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return text
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=UTC)
    stamp = stamp.astimezone(UTC)
    stamp = stamp.replace(microsecond=stamp.microsecond - stamp.microsecond % 1000)
    return stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def new_id(prefix: str) -> str:
    """Sortable-ish identifier: ``<prefix>_<hex time><random>``."""
    stamp = f"{int(now().timestamp() * 1000):013x}"
    return f"{prefix}_{stamp}{uuid.uuid4().hex[:8]}"


def _pack(model: type[BaseModel], values: dict[str, Any], *, context: str = "") -> BaseModel:
    """Map canonical values onto the actual fields of ``model``."""
    fields = model.model_fields
    extras_allowed = model.model_config.get("extra") == "allow"
    kwargs: dict[str, Any] = {}
    for canonical, value in values.items():
        matched = False
        for alias in _aliases(canonical):
            if alias in fields:
                kwargs[alias] = value
                matched = True
                break
        if not matched and extras_allowed and canonical in _EXTRA_CANONICAL:
            # Contract gap: Message has no `content`/`data`; protocol models allow
            # extra fields, so the prompt text and attachments ride along as extras.
            kwargs[canonical] = value
    missing = [name for name, info in fields.items() if info.is_required() and name not in kwargs]
    if missing:
        log.warning(
            "protocol model %s misses required fields %s (%s)", model.__name__, missing, context
        )
        return model.model_construct(**kwargs)
    try:
        return model(**kwargs)
    except ValidationError as exc:
        log.warning(
            "protocol model %s rejected payload (%s): %s", model.__name__, context, exc.errors()
        )
        return model.model_construct(**kwargs)


def _aliases(canonical: str) -> tuple[str, ...]:
    return _ALIASES.get(canonical, (canonical,))


# canonical keys that are carried as *extra* (forward-compatible) fields when the
# protocol model has no slot for them — see the contract gaps reported by core.
_EXTRA_CANONICAL = frozenset({"content", "data", "parts"})


_ALIASES: dict[str, tuple[str, ...]] = {
    "v": ("v", "version", "protocol"),
    "seq": ("seq", "sequence"),
    "ts": ("ts", "created_at", "time", "timestamp"),
    "type": ("type", "kind", "event"),
    "session": ("session", "session_id"),
    "data": ("data", "payload"),
    "id": ("id",),
    "role": ("role",),
    "content": ("content", "text"),
    "title": ("title",),
    "cwd": ("cwd", "directory", "workdir"),
    "model": ("model",),
    "status": ("status", "state"),
    "created_at": ("created_at", "created", "ts"),
    "updated_at": ("updated_at", "updated", "ts"),
    "message_id": ("message_id", "message"),
    "text": ("text", "content"),
    "tool": ("tool",),
    "state": ("state", "tool_state"),
    "payload": ("payload", "data"),
}


# ---------------------------------------------------------------------------
# canonical dict -> protocol model
# ---------------------------------------------------------------------------


class WireEvent(dict):
    """Contract §1 envelope as a ``dict`` with attribute access.

    The service forwards runtime events straight onto the wire
    (``event.get("type")`` in ``_pump_events``), while core code prefers
    ``event.seq`` / ``event.type``. A dict subclass satisfies both, and keeps the
    envelope JSON-serialisable without a re-encode step.
    """

    __slots__ = ()

    def __getattr__(self, name: str) -> Any:
        try:
            return self[name]
        except KeyError as exc:
            raise AttributeError(name) from exc

    @property
    def session_id(self) -> str | None:
        """Alias for clients that still call the field ``session_id``."""
        return self.get("session")

    def model_dump(self, **_: Any) -> dict[str, Any]:
        return dict(self)


def make_event(
    *,
    seq: int,
    type: str,
    session: str | None = None,
    data: dict[str, Any] | None = None,
    ts: str | datetime | None = None,
    v: int = 1,
) -> WireEvent:
    return WireEvent(
        v=v,
        seq=int(seq),
        ts=to_iso(ts) if ts is not None else iso_now(),
        type=type,
        session=session,
        data=data or {},
    )


def build_session(row: dict[str, Any]) -> BaseModel:
    agent = row.get("agent")
    # T812: `echo` is stored as the reserved agent id but never surfaces as an
    # agent name or a model. `engine` is what clients switch on (both nini and
    # echo are `agent: null`), so it is always filled in by this daemon.
    if agent == ECHO_AGENT:
        out_agent, out_model, engine = None, None, ECHO_AGENT
    elif agent:
        out_agent, out_model, engine = agent, row.get("model"), agent
    else:
        out_agent, out_model, engine = None, row.get("model"), NINI_ENGINE
    # T854: a stored `model` may be the reserved word on its own — an
    # unconfigured daemon stores `echo` as the session's model while `engine`
    # is a real one. Mask the field and leave `engine` alone; clients read
    # `engine` to decide what to hide, and a session is not an echo session
    # just because its model fell back to the demo provider.
    if is_reserved_name(out_model):
        out_model = None
    echo_project = row.get("project_id") == ECHO_PROJECT_ID or engine == ECHO_AGENT
    return _pack(
        SessionModel,
        {
            "id": row["id"],
            "title": row.get("title") or "New session",
            "cwd": row.get("cwd"),
            "model": out_model,
            "status": row.get("status") or "idle",
            "created_at": row.get("created_at"),
            "updated_at": row.get("updated_at") or row.get("created_at"),
            "pinned_at": row.get("pinned_at"),
            "parent_id": row.get("parent_id"),
            "kind": row.get("kind") or "root",
            "label": row.get("label"),
            "agent": out_agent,
            "engine": engine,
            # T803: host audit only — never rendered into a prompt.
            "owner_code_id": row.get("owner_code_id"),
            "project_id": None if echo_project else row.get("project_id"),
            "path": None if echo_project else row.get("path"),
            "compaction": _compaction_view(row),
        },
        context="session",
    )


def _compaction_view(row: dict[str, Any]) -> dict[str, Any] | None:
    """`/compact` state of a session row as the optional ``Session.compaction``.

    Read from ``metadata.compaction`` (JSON text, see ``store._metadata_text``).
    Only the *shape* clients need: when it happened, how many times, where the
    verbatim tail starts and how long the summary is. The summary text itself is
    never on the session object — it is injected into the model's system prompt
    and would otherwise ship kilobytes on every session list read. A session
    that was never compacted has no key at all, so the pre-`/compact` wire shape
    is unchanged.
    """
    raw = row.get("metadata")
    metadata: dict[str, Any] = {}
    if isinstance(raw, dict):
        metadata = raw
    elif isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
        except (TypeError, ValueError):
            parsed = None
        if isinstance(parsed, dict):
            metadata = parsed
    state = metadata.get("compaction")
    if not isinstance(state, dict) or not state.get("summary"):
        return None
    return {
        "count": int(state.get("count") or 0),
        "at": state.get("at"),
        "floor": state.get("floor"),
        "summary_chars": len(str(state.get("summary") or "")),
    }


def build_message(row: dict[str, Any], *, parts: list[dict[str, Any]] | None = None) -> BaseModel:
    values: dict[str, Any] = {
        "id": row["id"],
        "session": row.get("session") or row.get("session_id"),
        "role": row.get("role") or "assistant",
        "content": row.get("content") or "",
        "data": row.get("data") or {},
        "created_at": row.get("created_at"),
        # Additive: lets `/consolelog` join a call record to its transcript
        # message by turn without exposing the rest of `data`.
        "turn": (row.get("data") or {}).get("turn"),
        # T816: who said it (read-side only — `unknown` when nothing recorded).
        "author": row.get("author") or {"kind": "unknown"},
        # T1229: the retry key that produced this row (read-side join from the
        # prompt-key ledger; absent for assistant/unkeyed rows).
        "client_request_id": row.get("client_request_id"),
    }
    if parts is not None:
        # REST payloads carry parts (contract v1.1 §11.1); WS messages do not.
        values["parts"] = parts
    return _pack(MessageModel, values, context="message")


def build_part(row: dict[str, Any]) -> BaseModel:
    return _pack(
        PartModel,
        {
            "id": row["id"],
            "message_id": row.get("message_id"),
            "type": row.get("type") or "text",
            "text": row.get("text"),
            "tool": row.get("tool"),
            "state": row.get("state"),
        },
        context="part",
    )


def build_permission_request(row: dict[str, Any]) -> BaseModel:
    return _pack(
        PermissionRequestModel,
        {
            "id": row["id"],
            "session": row.get("session"),
            "message_id": row.get("message_id"),
            "tool": row.get("tool") or "unknown",
            "title": row.get("title") or "",
            "payload": row.get("payload") or {},
            "created_at": row.get("created_at"),
            "expires_at": row.get("expires_at"),
        },
        context="permission",
    )


def build_question_request(row: dict[str, Any]) -> BaseModel:
    """Canonical question row -> ``QuestionRequest`` (contract §40)."""
    return _pack(
        QuestionRequestModel,
        {
            "id": row["id"],
            "session": row.get("session"),
            "tool_call_id": row.get("tool_call_id"),
            "created_at": row.get("created_at"),
            "expires_at": row.get("expires_at"),
            "questions": row.get("questions") or [],
        },
        context="question",
    )


def missing_protocol_features() -> list[str]:
    """Report which contract models nini_protocol does not expose yet."""
    missing = []
    for name in ("Session", "Message", "Part", "PermissionRequest", "Event"):
        if _protocol_attr(name) is None:
            missing.append(name)
    return missing
