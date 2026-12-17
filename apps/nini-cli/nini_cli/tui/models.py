"""Mutable view models for the TUI transcript.

These are intentionally plain dataclasses (not pydantic): the TUI applies
*tolerant* wire data — a broken payload must never kill the event loop
(contract §7) — and only needs the handful of fields it renders.
"""

from __future__ import annotations

import re
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

TEXT_PART_TYPES = frozenset({"text", "reasoning"})
#: Roles drawn as transcript *chrome* (dim; no time stamp, no markdown, no
#: run ownership): `system` rows and the P0-2b `synthetic` rows that carry a
#: persisted `<system-update>` guide (protocol `MessageRole.SYNTHETIC`).
CHROME_ROLES = frozenset({"system", "synthetic"})
TOOL_PART_TYPES = frozenset({"tool"})
COLLAPSIBLE_TYPES = frozenset({"tool", "reasoning"})


@dataclass
class PartData:
    """One message part: text, reasoning, tool card or file attachment."""

    id: str
    message_id: str
    type: str = "text"
    text: str = ""
    tool_name: str = ""
    tool_input: object = None
    status: str = ""
    output: object = None
    error: str | None = None
    duration_ms: int | None = None
    #: ``time.monotonic()`` when a running tool started; drives the live
    #: `bash · 12s` label (the service sends only the final duration).
    started_at: float | None = None
    expanded: bool = False
    #: Reasoning cards are three-state: collapsed → preview (``expanded``, at
    #: most ``MAX_REASONING_PREVIEW`` rows) → full (``expanded_all``).  Tools
    #: stay binary and never set this.
    expanded_all: bool = False
    meta: dict = field(default_factory=dict)

    @property
    def collapsible(self) -> bool:
        return self.type in COLLAPSIBLE_TYPES

    @property
    def running(self) -> bool:
        return self.status in {"running", "pending", "pending_approval"}


@dataclass
class MessageData:
    """A transcript message, holding ordered part ids."""

    id: str
    session: str
    role: str = "assistant"
    created_at: str = ""
    parts: list[str] = field(default_factory=list)
    status: str = ""
    usage: dict = field(default_factory=dict)
    #: ADR-0007: a steer message carries ``steer_of`` / ``step`` / ``steer_state``
    #: in the wire ``message.data`` JSON column.  Kept verbatim; the transcript
    #: renders such a message as a delivery chip instead of a normal user turn.
    data: dict = field(default_factory=dict)


@dataclass
class SubagentChild:
    """One sub-session of a parent (``subagent_summary.children[]`` / ``/children``).

    The service owns the child sessions; the picker only needs the handful of
    fields it paints on an inline row.  Every accessor is tolerant: an older
    service simply omits the whole ``subagent_summary`` block (contract §7).
    """

    id: str
    #: ``explore`` / ``plan`` / … — the agent name, not the session title.
    label: str = "subagent"
    status: str = "unknown"
    started_at: str | None = None
    finished_at: str | None = None
    tool_calls: int = 0
    tokens: int = 0

    @property
    def running(self) -> bool:
        return self.status == "running"

    @classmethod
    def from_wire(cls, raw: Mapping[str, Any]) -> SubagentChild | None:
        def nonempty(key: str) -> str | None:
            value = raw.get(key)
            return value.strip() if isinstance(value, str) and value.strip() else None

        def count(key: str, other: str | None = None) -> int:
            value = raw.get(key)
            if value is None and other is not None:
                value = raw.get(other)
            return _as_count(value)

        child_id = nonempty("id") or nonempty("session_id")
        if not child_id:
            return None
        return cls(
            id=child_id,
            label=nonempty("label") or nonempty("agent") or nonempty("title") or "subagent",
            status=nonempty("status") or "unknown",
            started_at=nonempty("started_at") or nonempty("created_at"),
            finished_at=nonempty("finished_at") or nonempty("ended_at"),
            tool_calls=count("tool_calls", "tools"),
            tokens=count("tokens"),
        )


@dataclass
class SubagentSummary:
    """A parent's folded subagents (wire: ``subagent_summary``)."""

    #: Every subagent of this parent, not only the sample in ``children``.
    total: int = 0
    running: int = 0
    #: Sessions in the subtree (children of children included).
    descendants: int = 0
    #: A sample the service may have truncated (``len(children) <= total``).
    children: list[SubagentChild] = field(default_factory=list)

    @property
    def has_children(self) -> bool:
        return self.total > 0

    @property
    def badge(self) -> str:
        """Compact parent-row badge: ``↳ N`` (``↳ N · k▸`` while running)."""

        if self.total <= 0:
            return ""
        if self.running > 0:
            return f"↳ {self.total} · {self.running}▸"
        return f"↳ {self.total}"

    @property
    def needs_fetch(self) -> bool:
        """True when the sample cannot answer "show every child" on its own."""

        return len(self.children) < self.total

    @classmethod
    def from_wire(cls, raw: Any) -> SubagentSummary | None:
        if not isinstance(raw, Mapping):
            return None
        children: list[SubagentChild] = []
        raw_children = raw.get("children")
        if isinstance(raw_children, list):
            for item in raw_children:
                if isinstance(item, Mapping):
                    child = SubagentChild.from_wire(item)
                    if child is not None:
                        children.append(child)
        # A summary that lists children is authoritative about the count even
        # when ``total`` is missing; a service that only sends ``total`` folds
        # correctly.  ``total: 0`` means "no subagents" → no fold, no badge.
        total = max(_as_count(raw.get("total"), len(children)), len(children))
        if total <= 0:
            return None
        running = min(
            _as_count(raw.get("running"), sum(1 for child in children if child.running)),
            total,
        )
        descendants = max(_as_count(raw.get("descendants"), total), total)
        return cls(total=total, running=running, descendants=descendants, children=children)


def _as_count(value: Any, fallback: int = 0) -> int:
    """Tolerant non-negative int (bools and junk never raise)."""

    if isinstance(value, bool):
        return fallback
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, float):
        parsed = int(value)
    elif isinstance(value, str):
        try:
            parsed = int(float(value.strip()))
        except (TypeError, ValueError):
            return fallback
    else:
        return fallback
    return max(0, parsed)


@dataclass
class SessionData:
    id: str
    title: str = "New session"
    status: str = "idle"
    model: str | None = None
    cwd: str | None = None
    created_at: str = ""
    updated_at: str = ""
    #: Contract §32 pin instant; ``None`` means "not pinned". A pinned session
    #: is not a status — pinning never reorders ``updated_at``.
    pinned_at: str | None = None
    #: N140 folding: ``parent_id`` / ``kind`` say whether this row is a
    #: sub-session (the picker hides those from the timeline), ``label`` is the
    #: agent name and ``subagent_summary`` the parent's folded children.
    parent_id: str | None = None
    kind: str = ""
    label: str | None = None
    subagent_summary: SubagentSummary | None = None
    #: ADR-0006: the agent this session is bound to (`nini` / `opencode` / …);
    #: older rows omit it, which reads as "unknown ⇒ every entry stays on".
    agent: str | None = None

    @property
    def short_title(self) -> str:
        title = (self.title or "New session").strip() or "New session"
        return title if len(title) <= 34 else title[:31] + "..."

    @property
    def pinned(self) -> bool:
        return bool(self.pinned_at)

    @property
    def is_subagent(self) -> bool:
        """True for a child row (``parent_id`` set **or** ``kind: subagent``)."""

        return bool(self.parent_id) or self.kind == "subagent"

    @property
    def child_badge(self) -> str:
        return self.subagent_summary.badge if self.subagent_summary is not None else ""

    @property
    def project(self) -> str | None:
        """``basename`` of the session's working directory (the row's badge).

        Web and mobile label rows with it so two sessions sharing a title prefix
        stay distinguishable; a session without ``cwd`` has no project.
        """

        cwd = (self.cwd or "").strip().rstrip("/\\")
        if not cwd:
            return None
        parts = re.split(r"[/\\]", cwd)
        return parts[-1] or None

    @classmethod
    def from_wire(cls, raw: Mapping[str, Any]) -> SessionData:
        """Parse a wire session tolerantly (contract §7: a broken payload never
        kills the event loop — every field falls back instead of raising)."""

        def text(key: str, default: str = "") -> str:
            value = raw.get(key)
            return value if isinstance(value, str) else default

        def optional(key: str) -> str | None:
            value = raw.get(key)
            return value if isinstance(value, str) and value.strip() else None

        pinned = raw.get("pinned_at")
        return cls(
            id=text("id"),
            title=text("title", "New session"),
            status=text("status", "idle"),
            model=raw.get("model") if isinstance(raw.get("model"), str) else None,
            cwd=raw.get("cwd") if isinstance(raw.get("cwd"), str) else None,
            created_at=text("created_at"),
            updated_at=text("updated_at"),
            pinned_at=pinned if isinstance(pinned, str) and pinned else None,
            parent_id=optional("parent_id"),
            kind=text("kind"),
            label=optional("label"),
            subagent_summary=SubagentSummary.from_wire(raw.get("subagent_summary")),
            agent=optional("agent"),
        )


@dataclass
class PermissionEntry:
    """A ``permission.requested`` request plus its decision, if any."""

    request: dict
    decision: str | None = None
    by: str | None = None
    reason: str | None = None
    #: T1110: service-derived `host_only` (top level on runtime asks, echoed in
    #: the host-only queue view). Only the machine owner may settle it.
    host_only: bool = False

    @property
    def id(self) -> str:
        return str(self.request.get("id") or "")

    @property
    def tool(self) -> str:
        return str(self.request.get("tool") or "tool")

    @property
    def session(self) -> str:
        return str(self.request.get("session") or "")

    @property
    def title(self) -> str:
        return str(self.request.get("title") or "")

    @property
    def payload(self) -> dict:
        value = self.request.get("payload")
        return value if isinstance(value, dict) else {}


@dataclass
class PolicyGroup:
    """One folded bucket of §23 policy approvals: ``(tool, scope) → count``."""

    tool: str
    scope: str
    count: int
    ts: str = ""

    @property
    def key(self) -> tuple[str, str]:
        return (self.tool, self.scope)


@dataclass
class QueueItem:
    """One prompt waiting behind a running turn (contract §28).

    It is **not** a transcript message: the service has not persisted a user
    message yet, and inventing one would make the queue look like it already
    ran.  The TUI renders these as its own queue rows and removes them on
    ``prompt.dequeued`` (the real ``message.created`` arrives separately).
    """

    queue_id: str
    position: int = 0
    text: str = ""
    attachments: list = field(default_factory=list)
    created_at: str = ""

    @property
    def snippet(self) -> str:
        """First 40 characters, whitespace collapsed — the queue row's tail."""

        flat = " ".join((self.text or "").split())
        return flat if len(flat) <= 40 else flat[:40] + "…"


@dataclass
class SteerChip:
    """One mid-turn delivery's visible state (ADR-0007 §4.3 / §8).

    The chip is keyed by the steer ``message_id`` and is the *only* thing the
    transcript draws for that message: the wire steer row never becomes a normal
    user turn.  ``state`` mirrors ``steer_state`` (``pending`` / ``inflight`` /
    ``consumed`` / ``queued`` / ``discarded``) for steers, and the break states
    (``broken`` / ``broken_queued`` / ``break_failed``) for break messages.

    ``text`` is the user's intended message, kept so ``↑`` can take a still
    pending steer back into the input box.  ``accepted_at`` is a
    ``time.monotonic`` stamp: the pending seconds tick locally, but the client
    never decides a timeout (the service owns the 90 s rule).
    """

    message_id: str
    text: str = ""
    state: str = "pending"
    step: int | None = None
    position: int | None = None
    turn_id: str = ""
    origin: str = "steer"
    reason: str = ""
    accepted_at: float = field(default_factory=time.monotonic)

    #: ``pending`` and ``inflight`` share one visible state (ADR-0007 §4.3: no
    #: fifth visual state, so there is no "accepted → delivering" flip).
    @property
    def pending_visible(self) -> bool:
        return self.state in {"pending", "inflight"}

    @property
    def retractable(self) -> bool:
        """Only a still-pending steer can be taken back into the input box."""

        return self.origin == "steer" and self.pending_visible


@dataclass
class TranscriptWindow:
    """Where the loaded slice of one session's history starts and ends.

    The TUI never holds a whole session: a session opens with its newest page
    (``snapshot?limit=50``) and grows upwards on demand
    (``messages?before=<oldest_seq>&limit=50``).  This is the bookkeeping that
    makes that pagination visible — the top-of-transcript "load earlier" row,
    the bottom-line ``已加载 N 条 / 共 M 条`` counter and the memory cap.
    """

    #: Cursor for the *next* older page (``oldest_seq`` of the loaded page).
    oldest_seq: int | None = None
    #: True while the service says older messages exist before ``oldest_seq``.
    has_more: bool = False
    #: Messages in the whole session when the service tells us; ``None`` = unknown.
    total: int | None = None
    #: How many messages the per-session cap has already released (memory bound).
    dropped: int = 0
    #: Set when the cap stopped further upward paging.
    capped: bool = False


@dataclass
class Change:
    """What one batch of events changed, so the UI can repaint selectively."""

    touched_messages: set[str] = field(default_factory=set)
    structural: bool = False
    sessions_changed: bool = False
    permissions_changed: bool = False
    #: Contract §40: a decision card arrived / was resolved.
    questions_changed: bool = False
    usage_changed: bool = False
    resync: bool = False
    #: A policy approval was folded: the transcript's summary block must re-render.
    policy_changed: bool = False
    #: The active session's prompt queue gained/lost items: repaint the queue rows
    #: and the status bar's ``队列 N`` counter.
    queue_changed: bool = False
    #: The turn status line changed (started / tool / generating / finished).
    turn_changed: bool = False
    #: ADR-0007: a steer/break chip was added, retracted or retransitioned.
    steer_changed: bool = False
    notices: list[str] = field(default_factory=list)
    new_prompt: bool = False

    def merge(self, other: Change) -> Change:
        self.touched_messages |= other.touched_messages
        self.structural = self.structural or other.structural
        self.sessions_changed = self.sessions_changed or other.sessions_changed
        self.permissions_changed = self.permissions_changed or other.permissions_changed
        self.questions_changed = self.questions_changed or other.questions_changed
        self.usage_changed = self.usage_changed or other.usage_changed
        self.resync = self.resync or other.resync
        self.policy_changed = self.policy_changed or other.policy_changed
        self.queue_changed = self.queue_changed or other.queue_changed
        self.turn_changed = self.turn_changed or other.turn_changed
        self.steer_changed = self.steer_changed or other.steer_changed
        self.new_prompt = self.new_prompt or other.new_prompt
        self.notices.extend(other.notices)
        return self

    @property
    def empty(self) -> bool:
        return not (
            self.touched_messages
            or self.structural
            or self.sessions_changed
            or self.permissions_changed
            or self.questions_changed
            or self.usage_changed
            or self.resync
            or self.policy_changed
            or self.queue_changed
            or self.turn_changed
            or self.steer_changed
            or self.notices
        )


__all__ = [
    "COLLAPSIBLE_TYPES",
    "TEXT_PART_TYPES",
    "TOOL_PART_TYPES",
    "Change",
    "MessageData",
    "PartData",
    "PermissionEntry",
    "PolicyGroup",
    "QueueItem",
    "SessionData",
    "SteerChip",
    "SubagentChild",
    "SubagentSummary",
    "TranscriptWindow",
]
