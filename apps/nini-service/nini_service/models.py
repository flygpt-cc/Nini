"""Wire models for the service surface (contract §2 core objects).

`nini-protocol` is the long-term home of these types. Until it exports the
frozen contract shape (see the hand-off note in this task), the service keeps an
exact copy here so the HTTP/WS surface never drifts from the document.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from nini_protocol import SessionCompaction
from pydantic import BaseModel, Field, field_serializer

Role = Literal["user", "assistant", "system"]
PartType = Literal["text", "tool", "reasoning", "file"]
SessionStatus = Literal["idle", "running", "error"]


def now() -> datetime:
    return datetime.now(UTC)


def iso(value: datetime) -> str:
    """`2026-12-02T04:33:00.123Z` — the format used by every envelope."""
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_ts(value: str | None) -> datetime:
    if not value:
        return now()
    text = value.replace("Z", "+00:00")
    parsed = datetime.fromisoformat(text)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


class Part(BaseModel):
    id: str
    message_id: str
    type: PartType = "text"
    text: str | None = None
    tool: str | dict[str, Any] | None = None
    state: dict[str, Any] | None = None


class Message(BaseModel):
    id: str
    session: str
    role: Role = "user"
    created_at: datetime = Field(default_factory=now)
    # `parts` is an additive extension: history reads need the text/tool blocks.
    parts: list[Part] = Field(default_factory=list)
    # Additive: the turn that produced this assistant message (id only), so the
    # `/consolelog` window can join call metrics to the transcript text.
    turn: str | None = None
    # Additive (2026-12-09): what the row carries beyond its parts — `turn`,
    # `usage`, and, for a turn that died before producing prose, `error` /
    # `provider_id` / `detail`. The snapshot re-validates every message into this
    # model, so a field missing here is dropped on reload and a failed turn comes
    # back as an empty assistant bubble (用户反馈：「会话中历史消息丢失」).
    # Omitted when empty: an ordinary message keeps the byte-identical shape.
    content: str = Field(default="", exclude_if=lambda value: not value)
    data: dict[str, Any] = Field(default_factory=dict, exclude_if=lambda value: not value)

    @field_serializer("created_at")
    def _ts(self, value: datetime) -> str:
        return iso(value)

    def text(self) -> str:
        return "".join(part.text or "" for part in self.parts if part.type == "text")


class Session(BaseModel):
    id: str
    title: str = "New session"
    cwd: str | None = None
    model: str | None = None
    status: SessionStatus = "idle"
    # Contract §32: pin instant; `None` = not pinned. Kept out of
    # `updated_at` on purpose — pinning must not reorder the history list.
    pinned_at: datetime | None = None
    # Contract §33: subagent linkage (absent for a root session).
    parent_id: str | None = Field(default=None, exclude_if=lambda value: value is None)
    kind: str = Field(default="root", exclude_if=lambda value: value == "root")
    label: str | None = Field(default=None, exclude_if=lambda value: value is None)
    # ADR-0006: the configured agent that owns this session. Host-owned and
    # additive — absent for single-agent installs, so their payload is unchanged.
    agent: str | None = Field(default=None, exclude_if=lambda value: value is None)
    # `/compact` state (count / at / floor / summary_chars). Additive and
    # optional: a session that was never compacted has no key at all, and the
    # snapshot has to carry it too — a cold start draws the divider from here.
    compaction: SessionCompaction | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    created_at: datetime = Field(default_factory=now)
    updated_at: datetime = Field(default_factory=now)

    @field_serializer("created_at", "updated_at", "pinned_at")
    def _ts(self, value: datetime | None) -> str | None:
        return iso(value) if value else None


class PermissionRequest(BaseModel):
    id: str
    session: str
    message_id: str | None = None
    tool: str = ""
    title: str = ""
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=now)
    expires_at: datetime | None = None

    @field_serializer("created_at", "expires_at")
    def _ts(self, value: datetime | None) -> str | None:
        return iso(value) if value else None


class QuestionRequest(BaseModel):
    """In-memory decision card of the stub runtime (contract §40)."""

    id: str
    session: str
    message_id: str | None = None
    tool_call_id: str | None = None
    questions: list[dict[str, Any]] = Field(default_factory=list)
    created_at: datetime = Field(default_factory=now)
    expires_at: datetime | None = None
    status: str = "pending"
    answers: list[list[str]] | None = None
    by: str | None = None
    reason: str | None = None

    @field_serializer("created_at", "expires_at")
    def _ts(self, value: datetime | None) -> str | None:
        return iso(value) if value else None


def envelope(
    seq: int,
    type_: str,
    *,
    session: str | None = None,
    data: dict[str, Any] | None = None,
    ephemeral: bool = False,
    agent: str | None = None,
) -> dict[str, Any]:
    """Build an event envelope (contract §1).

    ``agent`` (ADR-0006) tags an event with the agent that produced it. It is
    omitted unless known, so single-agent streams keep the exact §1 shape.
    """
    event: dict[str, Any] = {
        "v": 1,
        "seq": seq,
        "ts": iso(now()),
        "type": type_,
        "session": session,
        "data": data or {},
    }
    if ephemeral:
        event["ephemeral"] = True
    if agent:
        event["agent"] = agent
    return event


def dump(model: BaseModel) -> dict[str, Any]:
    return model.model_dump(mode="json")


def dump_message(message: Message, *, with_parts: bool = True) -> dict[str, Any]:
    """REST payloads carry parts (v1.1 §11.1); WS events never do."""
    if with_parts:
        return message.model_dump(mode="json")
    return message.model_dump(mode="json", exclude={"parts"})
