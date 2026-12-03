"""Mutable view models for the TUI transcript.

These are intentionally plain dataclasses (not pydantic): the TUI applies
*tolerant* wire data — a broken payload must never kill the event loop
(contract §7) — and only needs the handful of fields it renders.
"""

from __future__ import annotations

from dataclasses import dataclass, field

TEXT_PART_TYPES = frozenset({"text", "reasoning"})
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
    expanded: bool = False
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


@dataclass
class SessionData:
    id: str
    title: str = "New session"
    status: str = "idle"
    model: str | None = None
    cwd: str | None = None
    created_at: str = ""
    updated_at: str = ""

    @property
    def short_title(self) -> str:
        title = (self.title or "New session").strip() or "New session"
        return title if len(title) <= 34 else title[:31] + "..."


@dataclass
class PermissionEntry:
    """A ``permission.requested`` request plus its decision, if any."""

    request: dict
    decision: str | None = None
    by: str | None = None
    reason: str | None = None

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
    usage_changed: bool = False
    resync: bool = False
    #: A policy approval was folded: the transcript's summary block must re-render.
    policy_changed: bool = False
    notices: list[str] = field(default_factory=list)
    new_prompt: bool = False

    def merge(self, other: Change) -> Change:
        self.touched_messages |= other.touched_messages
        self.structural = self.structural or other.structural
        self.sessions_changed = self.sessions_changed or other.sessions_changed
        self.permissions_changed = self.permissions_changed or other.permissions_changed
        self.usage_changed = self.usage_changed or other.usage_changed
        self.resync = self.resync or other.resync
        self.policy_changed = self.policy_changed or other.policy_changed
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
            or self.usage_changed
            or self.resync
            or self.policy_changed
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
    "SessionData",
    "TranscriptWindow",
]
