"""Permission policy + async approval handshake.

Policy (contract v1)
--------------------
* ``read`` / ``grep`` / ``glob`` are auto-allowed — no event, no wait.
* ``write`` / ``edit`` / ``bash`` (configurable) require an explicit decision.
* A request that is not resolved within ``timeout`` (default 120s) is **denied**.
* ``resolve()`` is idempotent and concurrency-safe: it only wakes the exact
  waiter for ``request_id`` and never raises for unknown/expired ids.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from ._compat import build_permission_request, new_id, now

log = logging.getLogger("nini_core.permission")

DEFAULT_AUTO_ALLOW = frozenset({"read", "grep", "glob"})
DEFAULT_TIMEOUT = 120.0

CLIENT_DECIDERS = frozenset({"cli", "web", "mobile"})
"""Who may approve over REST/WS; ``system`` is produced internally only (§21)."""

_ALLOW = {"allow", "allowed", "approve", "approved", "yes", "true", "ok"}
_DENY = {"deny", "denied", "no", "false", "reject", "rejected", "cancel", "cancelled"}

PublishFn = Callable[[str, str | None, dict[str, Any]], Awaitable[int]]
PersistFn = Callable[[dict[str, Any]], Awaitable[None]]
ResolveFn = Callable[[str, str, str], Awaitable[Any]]


def normalize_decision(decision: str) -> str:
    value = str(decision or "").strip().lower()
    if value in _ALLOW:
        return "allow"
    if value in _DENY:
        return "deny"
    raise ValueError(f"invalid permission decision: {decision!r} (expected 'allow' or 'deny')")


@dataclass(slots=True)
class PermissionOutcome:
    request_id: str | None
    decision: str
    by: str
    auto: bool = False
    timed_out: bool = False
    reason: str | None = None

    @property
    def allowed(self) -> bool:
        return self.decision == "allow"


class PermissionManager:
    def __init__(
        self,
        *,
        publish: PublishFn | None = None,
        persist_created: PersistFn | None = None,
        persist_resolved: ResolveFn | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        auto_allow: set[str] | frozenset[str] | None = None,
    ) -> None:
        self.publish = publish
        self.persist_created = persist_created
        self.persist_resolved = persist_resolved
        self.timeout = float(timeout)
        self.auto_allow = frozenset(auto_allow if auto_allow is not None else DEFAULT_AUTO_ALLOW)
        self._pending: dict[str, asyncio.Future[tuple[str, str]]] = {}
        self._lock = asyncio.Lock()

    # -- policy ------------------------------------------------------------
    def needs_approval(self, tool: str) -> bool:
        return tool not in self.auto_allow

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

    # -- request / resolve -------------------------------------------------
    async def request(
        self,
        *,
        session: str,
        tool: str,
        title: str,
        payload: dict[str, Any] | None = None,
        message_id: str | None = None,
        timeout: float | None = None,
    ) -> PermissionOutcome:
        if not self.needs_approval(tool):
            return PermissionOutcome(request_id=None, decision="allow", by="policy", auto=True)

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
        }
        future: asyncio.Future[tuple[str, str]] = asyncio.get_running_loop().create_future()
        async with self._lock:
            self._pending[request_id] = future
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
                decision, by = await asyncio.wait_for(future, timeout=effective_timeout)
            except TimeoutError:
                timed_out = True
                # Contract §21: nobody approved this. Reporting it as "cli"
                # (the local service) lied about who decided, so the timeout is
                # attributed to the system with an explicit reason.
                decision, by = "deny", "system"
            resolved_payload: dict[str, Any] = {
                "request_id": request_id,
                "decision": decision,
                "by": by,
            }
            if timed_out:
                resolved_payload["reason"] = "timeout"
            if self.publish is not None:
                await self.publish("permission.resolved", session, resolved_payload)
            if self.persist_resolved is not None:
                await self.persist_resolved(request_id, decision, by)
            return PermissionOutcome(
                request_id=request_id,
                decision=decision,
                by=by,
                timed_out=timed_out,
                reason="timeout" if timed_out else None,
            )
        finally:
            async with self._lock:
                self._pending.pop(request_id, None)

    def resolve(self, request_id: str, decision: str, by: str = "cli") -> bool:
        """Wake the waiter for ``request_id``. Idempotent, never raises.

        ``by`` must be a connected client (``cli|web|mobile``): ``system`` is
        reserved for decisions the service makes by itself (contract §21), so a
        client cannot claim to be the system.
        """
        try:
            normalized = normalize_decision(decision)
        except ValueError:
            log.warning("ignoring invalid decision %r for %s", decision, request_id)
            return False
        if by not in CLIENT_DECIDERS:
            log.warning("ignoring permission resolution with invalid by=%r (%s)", by, request_id)
            return False
        future = self._pending.get(request_id)
        if future is None or future.done():
            return False
        future.set_result((normalized, by))
        return True

    def cancel(self, request_id: str) -> bool:
        future = self._pending.get(request_id)
        if future is None or future.done():
            return False
        future.cancel()
        return True

    async def cancel_all(self) -> None:
        async with self._lock:
            futures = list(self._pending.values())
        for future in futures:
            if not future.done():
                future.cancel()

    @property
    def pending_count(self) -> int:
        return len(self._pending)


__all__ = [
    "CLIENT_DECIDERS",
    "DEFAULT_AUTO_ALLOW",
    "DEFAULT_TIMEOUT",
    "PermissionManager",
    "PermissionOutcome",
    "normalize_decision",
]
