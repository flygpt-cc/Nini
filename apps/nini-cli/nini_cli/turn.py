"""One prompt turn driven by the WS event stream (shared by ``run`` and ``attach``).

The turn owns the whole lifecycle so both commands behave identically:

* take a cold-start snapshot to learn ``last_seq`` (contract v1.1 §11),
* subscribe with ``since=last_seq`` and only then send the prompt (so nothing is
  lost between the snapshot and the subscription),
* trace assistant messages, stream deltas, answer permission requests,
* stop on ``message.completed`` or the session returning to ``idle``,
* on cancellation (Ctrl-C) abort the turn on the service before returning.
"""

from __future__ import annotations

import asyncio
import contextlib
import signal
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from nini_client import NiniClient, NiniClientError

from nini_cli.events import EventPrinter

PermissionAnswer = Callable[[dict[str, Any]], Awaitable[str | None]]


@dataclass(slots=True)
class TurnResult:
    status: str = "done"  # done | interrupted | error
    usage: dict[str, Any] = field(default_factory=dict)
    message_id: str | None = None
    error: str | None = None
    elapsed: float = 0.0


async def run_turn(
    client: NiniClient,
    session_id: str,
    text: str,
    printer: EventPrinter,
    *,
    on_permission: PermissionAnswer | None = None,
    timeout: float = 0.0,
) -> TurnResult:
    started = time.monotonic()
    result = TurnResult()
    try:
        snapshot = await client.snapshot(session_id)
        since = int(snapshot.get("last_seq") or 0)
        result.message_id = await client.prompt(session_id, text)
        await _consume(client, session_id, result, printer, since, on_permission, timeout)
    except asyncio.CancelledError:
        await _abort(client, session_id)
        result.status = "interrupted"
    except TimeoutError:
        result.status = "error"
        result.error = f"no events for {timeout:g}s"
        await _abort(client, session_id)
    finally:
        result.elapsed = time.monotonic() - started
    return result


async def _consume(
    client: NiniClient,
    session_id: str,
    result: TurnResult,
    printer: EventPrinter,
    since: int,
    on_permission: PermissionAnswer | None,
    timeout: float,
) -> None:
    user_message_id = result.message_id
    assistant: set[str] = set()
    seen_deltas: set[str] = set()
    stream = client.events(since=since)
    try:
        while True:
            try:
                if timeout > 0:
                    event = await asyncio.wait_for(anext(stream), timeout)
                else:
                    event = await anext(stream)
            except StopAsyncIteration:  # pragma: no cover - generator only ends on close
                result.status = "error"
                result.error = "event stream closed"
                return
            printer.event(event)
            etype = event.get("type")
            data = event.get("data") or {}
            if event.get("session") not in (session_id, None):
                continue

            if etype == "message.created":
                message = data.get("message") or {}
                if message.get("role") == "assistant" and message.get("id"):
                    assistant.add(message["id"])
            elif etype == "part.delta":
                message_id = data.get("message_id")
                if message_id == user_message_id:
                    continue
                if message_id:
                    assistant.add(message_id)
                part_id = data.get("part_id")
                if part_id:
                    seen_deltas.add(part_id)
                printer.delta(data.get("delta") or "")
            elif etype == "part.updated":
                part = data.get("part") or {}
                if data.get("message_id") == user_message_id or (
                    part.get("message_id") == user_message_id
                ):
                    continue  # the user's own message is already known
                if part.get("type") == "text" and part.get("id") and part["id"] not in seen_deltas:
                    seen_deltas.add(part["id"])
                    printer.delta(part.get("text") or "")
            elif etype == "tool.call":
                printer.tool_call(data)
            elif etype == "tool.result":
                printer.tool_result(data)
            elif etype == "permission.requested":
                await _answer_permission(client, printer, data.get("request") or {}, on_permission)
            elif etype == "message.completed":
                if data.get("message_id") != user_message_id:
                    result.usage = data.get("usage") or {}
                    result.status = "done"
                    return
            elif etype == "session.updated":
                session = data.get("session") or {}
                if session.get("id") != session_id:
                    continue
                status = session.get("status")
                if status == "error":
                    result.status = "error"
                    result.error = "session entered error state"
                    return
                if status == "idle" and (assistant or seen_deltas):
                    result.status = "done"
                    return
            elif etype == "error":
                result.status = "error"
                result.error = f"{data.get('code')}: {data.get('message')}"
                printer.notice(f"service error: {result.error}", style="red")
                return
            elif etype == "resync.required":
                printer.notice("event log was trimmed; rebuilding from snapshot", style="yellow")
                snapshot = await client.snapshot(session_id)
                since = int(snapshot.get("last_seq") or 0)
                with contextlib.suppress(Exception):
                    await stream.aclose()
                stream = client.events(since=since)
    finally:
        with contextlib.suppress(Exception):
            await stream.aclose()


async def _answer_permission(
    client: NiniClient,
    printer: EventPrinter,
    request: dict[str, Any],
    on_permission: PermissionAnswer | None,
) -> None:
    request_id = request.get("id")
    if not request_id:
        return
    decision = "deny"
    auto = True
    if on_permission is not None:
        answer = await on_permission(request)
        if answer in {"allow", "deny"}:
            decision = answer
            auto = False
    printer.permission(request, decision, auto=auto)
    printer.local("nini.permission", {"request_id": request_id, "decision": decision})
    try:
        await client.resolve_permission(request_id, decision)
    except (NiniClientError, OSError) as exc:
        printer.notice(f"could not send permission decision: {exc}", style="yellow")


async def _abort(client: NiniClient, session_id: str) -> None:
    task = asyncio.ensure_future(client.abort(session_id))
    with contextlib.suppress(Exception):
        await asyncio.shield(task)


def install_interrupt_handler(
    loop: asyncio.AbstractEventLoop, on_interrupt: Callable[[], None]
) -> bool:
    """Make Ctrl-C cancel the current turn instead of killing the REPL."""
    try:
        loop.add_signal_handler(signal.SIGINT, on_interrupt)
    except (NotImplementedError, RuntimeError, ValueError):
        return False
    return True


def remove_interrupt_handler(loop: asyncio.AbstractEventLoop) -> None:
    with contextlib.suppress(NotImplementedError, RuntimeError, ValueError):
        loop.remove_signal_handler(signal.SIGINT)


async def ask_permission(request: dict[str, Any]) -> str:
    """Interactive y/N for a permission request (used by ``nini run`` on a TTY)."""
    from nini_cli.cli_util import ask_yes_no

    label = request.get("tool") or "tool"
    title = request.get("title") or ""
    question = f"Allow {label} {title}".rstrip() + "? [y/N] "
    allowed = await asyncio.to_thread(ask_yes_no, question)
    return "allow" if allowed else "deny"


async def denied_by_default(request: dict[str, Any]) -> None:
    """Non-interactive answer: no human decision, so the request is denied."""
    del request
    return None


def with_interrupt_guard(fn: Callable[[], Awaitable[TurnResult]]):
    """Run ``fn`` in a task that Ctrl-C cancels (returns ``interrupted``)."""

    async def guarded() -> TurnResult:
        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        installed = install_interrupt_handler(
            loop, lambda: task.cancel() if task is not None else None
        )
        try:
            return await fn()
        finally:
            if installed:
                remove_interrupt_handler(loop)

    return guarded


__all__ = [
    "EventPrinter",
    "TurnResult",
    "ask_permission",
    "denied_by_default",
    "install_interrupt_handler",
    "remove_interrupt_handler",
    "run_turn",
    "with_interrupt_guard",
]
