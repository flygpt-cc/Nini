"""The Runtime seam: the only thing `apps/nini-service` is allowed to depend on.

Signatures are copied verbatim from contract v1 §9 (FROZEN), plus three *additive*
optional extensions. Every one is default-compatible, so a v1 implementation
still satisfies the protocol; the service feature-detects them (`inspect`) and
degrades to the v1 call when they are missing:

* ``prompt(..., client_request_id=None)`` — idempotency key for
  ``POST /api/sessions/{id}/prompt`` (see `runtime.RuntimeBase.prompt`);
* ``abort() -> bool`` — whether a turn was actually cancelled (idle ⇒ no event);
* ``resolve_permission(..., by="cli", scope="once", tool=None, source=None) -> dict | None`` —
  the stored row, so a duplicate decision answers with the *effective* state
  instead of an echo; ``scope``/``tool`` implement batch approval (contract §23),
  ``source`` records how it was resolved (contract §21, T815);
* ``open_stream(since, limit) -> (events, subscription)`` — replay + subscribe in
  one bus critical section, so a `/ws` client never sees an event twice.

Additional (non-contract) conveniences implemented by the runtimes — `latest_seq`,
`list_parts`, `info`, `workspace`, `search_messages` — are documented in
`runtime.py`; service must treat them as optional (`getattr`).
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any, Protocol, runtime_checkable

from ._compat import EventModel as Event
from ._compat import MessageModel as Message
from ._compat import SessionModel as Session

__all__ = ["Event", "Message", "Runtime", "Session"]

PROTOCOL_VERSION = 1


@runtime_checkable
class Runtime(Protocol):
    """Contract v1 §9. `nini-service` depends on this Protocol only."""

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def list_sessions(self, limit: int = 50) -> list[Session]: ...

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session: ...

    async def get_session(self, session_id: str) -> Session: ...

    async def rename_session(self, session_id: str, title: str) -> Session: ...

    async def delete_session(self, session_id: str) -> None: ...

    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]: ...

    async def snapshot(self, session_id: str) -> dict: ...

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
        queue: bool = False,
    ) -> str | dict:  # message_id, or a §28 queue receipt when queue=True
        ...

    async def abort(self, session_id: str) -> bool | None: ...

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
        source: str | None = None,
    ) -> dict | None: ...

    async def replay(self, since: int, limit: int = 5000) -> list[Event]: ...

    async def open_stream(self, since: int, limit: int = 5000) -> tuple[list[Event], Any]: ...

    def subscribe(self) -> AsyncIterator[Event]: ...


# ---------------------------------------------------------------------------
# Concrete implementations.
#
# `apps/nini-service` imports `SqliteRuntime` from *this* module
# (`from nini_core.api import SqliteRuntime`), so keep the convenience re-export
# here even though the classes live in runtime.py / memory.py.
# ---------------------------------------------------------------------------

from .memory import MemoryRuntime  # noqa: E402
from .runtime import RuntimeBase, SqliteRuntime  # noqa: E402

__all__ += ["MemoryRuntime", "RuntimeBase", "SqliteRuntime"]
