"""Minimal protocol models shared by every Nini component."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

PROTOCOL_VERSION = 1


def _now() -> datetime:
    return datetime.now(UTC)


class Message(BaseModel):
    """A single chat message inside a session."""

    id: str
    session_id: str
    role: Literal["system", "user", "assistant", "tool"]
    content: str
    created_at: datetime = Field(default_factory=_now)


class Event(BaseModel):
    """An append-only event. `seq` is monotonic per session and drives replay."""

    id: str
    session_id: str
    seq: int
    type: str
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=_now)


class Session(BaseModel):
    """A conversation with an agent."""

    id: str
    title: str = "Untitled"
    status: Literal["idle", "running", "archived"] = "idle"
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)
