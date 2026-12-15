"""One prompt turn driven by the WS event stream (shared by ``run`` and ``attach``).

The turn owns the whole lifecycle so both commands behave identically:

* take a cold-start snapshot to learn ``last_seq`` (contract v1.1 §11),
* subscribe with ``since=last_seq`` and only then send the prompt (so nothing is
  lost between the snapshot and the subscription),
* trace assistant messages, stream deltas, answer permission requests,
* stop only once **all** of these hold: an assistant ``message.completed`` was
  seen, no permission request is still waiting for a decision, and the session
  reported ``idle`` — or the service explicitly completed the message as
  aborted,
* on cancellation (Ctrl-C outside a permission prompt) abort the turn on the
  service before returning.

Why the triple condition: the agent publishes ``message.completed`` *before* it
executes the tool call (``agent.py``), so a tool that needs approval emits
``permission.requested`` after the message is already complete. Returning on
``message.completed`` alone left the request unanswered and the next attempt hit
``session_busy`` (ADR-0003: approval must be answerable from the CLI).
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
from nini_cli.i18n import error_title, t
from nini_cli.permissions import Decision, PermissionBroker, permission_host_only
from nini_cli.questions import (
    BY,
    QuestionBroker,
    QuestionDeliveryError,
    submit,
    unanswered_resolution_text,
)


@dataclass(slots=True)
class TurnResult:
    status: str = "done"  # done | interrupted | error
    usage: dict[str, Any] = field(default_factory=dict)
    message_id: str | None = None
    error: str | None = None
    elapsed: float = 0.0
    decisions: list[dict[str, Any]] = field(default_factory=list)
    denials: int = 0
    refusals: int = 0  # the human (or Ctrl-C) said no — exit code 4 territory
    limit_reached: bool = False  # contract §24: the tool-round budget ran out
    #: One row per ``question.requested`` (§40): what we sent and, for a card
    #: nobody could answer, why (``no_channel`` / ``aborted``).
    questions: list[dict[str, Any]] = field(default_factory=list)


class PermissionDeliveryError(Exception):
    """The decision could not reach the service, so the request stays pending."""


async def run_turn(
    client: NiniClient,
    session_id: str,
    text: str,
    printer: EventPrinter,
    *,
    permissions: PermissionBroker | None = None,
    questions: QuestionBroker | None = None,
    timeout: float = 0.0,
) -> TurnResult:
    started = time.monotonic()
    result = TurnResult()
    broker = permissions or PermissionBroker(interactive=False)
    asker = questions or QuestionBroker(interactive=False)
    try:
        snapshot = await client.snapshot(session_id)
        since = int(snapshot.get("last_seq") or 0)
        result.message_id = await client.prompt(session_id, text)
        await _consume(client, session_id, result, printer, since, broker, asker, timeout)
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
    broker: PermissionBroker,
    asker: QuestionBroker,
    timeout: float,
) -> None:
    user_message_id = result.message_id
    seen_deltas: set[str] = set()
    pending: set[str] = set()
    answered: set[str] = set()
    #: §40: an unanswered decision card keeps the turn open exactly like a
    #: pending approval — the tool has not run yet, so completion/idle seen
    #: before it belong to the round *before* the tool call.
    pending_questions: set[str] = set()
    asked_questions: set[str] = set()
    completed = False
    idle = False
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
                result.error = "event stream closed before the turn finished"
                printer.notice(result.error, style="red")
                return
            printer.event(event)
            etype = event.get("type")
            data = event.get("data") or {}
            if event.get("session") not in (session_id, None):
                continue

            if etype == "part.delta":
                if data.get("message_id") == user_message_id:
                    continue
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
                request = data.get("request") or {}
                request_id = str(request.get("id") or "")
                if request_id and request_id in answered:
                    continue  # replayed after a resync: the decision is already sent
                if request_id:
                    pending.add(request_id)
                try:
                    decision = await _answer_permission(client, printer, request, broker, data=data)
                except PermissionDeliveryError as exc:
                    result.status = "error"
                    result.error = str(exc)
                    printer.notice(result.error, style="red")
                    return
                pending.discard(request_id)
                if request_id:
                    answered.add(request_id)
                _record(result, request, decision)
                # A request means the agent still has work to do: whatever
                # completion/idle we saw belongs to the round *before* the tool.
                completed = False
                idle = False
            elif etype == "question.requested":
                request = data.get("request") or {}
                request_id = str(request.get("id") or "")
                if request_id and request_id in asked_questions:
                    # Replayed after a resync, or the card was collapsed: ask at
                    # most once per turn — a second prompt for the same question
                    # is how a terminal ends up asking twice in a row.
                    continue
                if request_id:
                    asked_questions.add(request_id)
                    pending_questions.add(request_id)
                try:
                    outcome = await _answer_question(client, printer, request, asker)
                except QuestionDeliveryError as exc:
                    result.status = "error"
                    result.error = str(exc)
                    printer.notice(result.error, style="red")
                    return
                pending_questions.discard(request_id)
                if outcome:
                    result.questions.append(outcome)
                # Same reason as an approval: the tool has not run yet.
                completed = False
                idle = False
            elif etype == "question.resolved":
                request_id = str(data.get("request_id") or "")
                pending_questions.discard(request_id)
                _announce_resolution(printer, data, echo_of_ours=request_id in asked_questions)
            elif etype == "permission.resolved":
                pending.discard(str(data.get("request_id") or ""))
                # §23: a grant from the scope table is silent (no human decided).
                # Fold it and let `finish()` print one line per (tool, scope);
                # one line per event is what used to fill the terminal.
                if str(data.get("by") or "") == "policy":
                    printer.policy(data.get("tool"), data.get("scope"))
            elif etype == "message.completed":
                if data.get("message_id") == user_message_id:
                    continue
                result.usage = data.get("usage") or result.usage
                if data.get("aborted"):
                    result.status = "interrupted"
                    return
                if data.get("error") == "max_iterations":
                    # Contract §24: the budget ran out — say so instead of
                    # looking like a clean stop, and let the user send again.
                    result.limit_reached = True
                    printer.notice(
                        f"{t('error.maxIterations.title')} — "
                        + t(
                            "error.maxIterations.body",
                            n=data.get("iterations") or "?",
                        ),
                        style="yellow",
                    )
                completed = True
                if not pending and not pending_questions and idle:
                    result.status = "done"
                    return
            elif etype == "session.updated":
                session = data.get("session") or {}
                if session.get("id") != session_id:
                    continue
                status = session.get("status")
                if status == "error":
                    result.status = "error"
                    result.error = t("cli.turn.sessionError")
                    return
                if status == "idle":
                    idle = True
                    if completed and not pending and not pending_questions:
                        result.status = "done"
                        return
            elif etype == "error":
                result.status = "error"
                code = str(data.get("code") or "")
                message = str(data.get("message") or "")
                result.error = f"{code}: {message}"
                title = error_title(code)
                detail = t("cli.service.error", detail=result.error)
                printer.notice(f"{title} — {detail}" if title else detail, style="red")
                return
            elif etype == "resync.required":
                printer.notice(t("cli.turn.resync"), style="yellow")
                snapshot = await client.snapshot(session_id)
                since = int(snapshot.get("last_seq") or 0)
                with contextlib.suppress(Exception):
                    await stream.aclose()
                stream = client.events(since=since)
    finally:
        with contextlib.suppress(Exception):
            await stream.aclose()


def _record(result: TurnResult, request: dict[str, Any], decision: Decision) -> None:
    result.decisions.append(
        {
            "request_id": request.get("id"),
            "tool": request.get("tool"),
            "decision": decision.decision,
            "source": decision.source,
        }
    )
    if not decision.allowed:
        result.denials += 1
    if decision.refused:
        result.refusals += 1


async def _answer_question(
    client: NiniClient,
    printer: EventPrinter,
    request: dict[str, Any],
    asker: QuestionBroker,
) -> dict[str, Any] | None:
    """Ask the human (or fall back to ``no_channel``) and send the answers (§3)."""

    request_id = str(request.get("id") or "")
    if not request_id:
        return None
    outcome = await asker.decide(request)
    row = {"request_id": request_id, "answers": outcome.answers, "reason": outcome.reason}
    printer.local("nini.question", row)
    if not outcome.delivers:
        # Esc / Ctrl-C / the reader gave up: the request stays pending, so the
        # service's own 1800 s timer (or an abort) closes it later (§5/§7).
        return row
    try:
        await submit(client, request_id, outcome.answers, by=asker.by, reason=outcome.reason)
    except (NiniClientError, OSError) as exc:
        raise QuestionDeliveryError(t("cli.question.deliveryFailed", detail=exc)) from exc
    return row


def _announce_resolution(
    printer: EventPrinter, data: dict[str, Any], *, echo_of_ours: bool = False
) -> None:
    """Say what a ``question.resolved`` meant, in the reader's words (T813).

    A resolution that carries at least one label is an *answer*: keep naming the
    client that gave it.  One that answered nobody is the case this task exists
    for — the reason decides the sentence, and an event with no ``reason`` field
    says 「原因未知」 instead of being guessed into ``no_channel`` (§40.3).
    """

    unanswered = unanswered_resolution_text(data)
    if unanswered is not None:
        if echo_of_ours and str(data.get("by") or "") == BY:
            # The service echoed the submission this process just made: the
            # broker already printed that exact sentence for the card.
            return
        printer.notice(unanswered)
        return
    by = str(data.get("by") or "")
    if by in {"web", "mobile"}:
        # Somebody else answered first: say so instead of silently finishing
        # with an answer the reader never gave.
        printer.notice(t("cli.question.resolved", by=by))


async def _answer_permission(
    client: NiniClient,
    printer: EventPrinter,
    request: dict[str, Any],
    broker: PermissionBroker,
    *,
    data: dict[str, Any] | None = None,
) -> Decision:
    request_id = str(request.get("id") or "")
    if not request_id:
        return Decision("deny", "auto")
    host_only = permission_host_only(request, data)
    decision = await broker.decide(request, host_only=host_only)
    printer.permission(request, decision.decision, source=decision.source)
    if decision.source == "auto":
        printer.notice(f"skipped permission {request_id} (non-interactive)")
    printer.local(
        "nini.permission",
        {
            "request_id": request_id,
            "tool": request.get("tool"),
            "decision": decision.decision,
            "source": decision.source,
            "auto": decision.auto,
            "scope": decision.scope,
            "scoped_tool": decision.tool,
        },
    )
    if decision.source == "host_only":
        # T1110: a non-host caller must not submit a resolve (the service would
        # answer 403); the host settles it and the caller retries.
        return decision
    # T815: `by` names the channel, not *how* it was allowed. Only the two
    # unattended sources travel on the wire (`yes` = `--yes`, `auto` = no input
    # channel); an interactive/always/timeout/interrupt decision omits the field
    # so the body stays byte-identical to the pre-T815 request.
    source = decision.source if decision.source in {"yes", "auto"} else None
    kwargs: dict[str, Any] = {"scope": decision.scope, "tool": decision.tool}
    if source is not None:
        kwargs["source"] = source
    try:
        await client.resolve_permission(request_id, decision.decision, **kwargs)
    except (NiniClientError, OSError) as exc:
        raise PermissionDeliveryError(
            f"could not send the decision for permission {request_id}: {exc}"
        ) from exc
    return decision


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
    "PermissionDeliveryError",
    "QuestionDeliveryError",
    "TurnResult",
    "install_interrupt_handler",
    "remove_interrupt_handler",
    "run_turn",
    "with_interrupt_guard",
]
