"""Supervised loop mode, phase 1: a round scheduler on top of ordinary turns.

What this is
------------
``/loop`` does not add a second execution flow. Every round is an ordinary turn
(§34 budgets, §36 steer, §23 permissions keep working); this controller only
looks at a session *after* ``turn.finished`` and decides whether to open the
next round or stop. The permission side is the radical part, and it is a user
decision (2026-12-07): while a loop runs, **every** tool call of that session
(and of its subagent tree) is auto-approved. No ``permission.requested`` is
published and no command is screened -- ``rm -rf ~`` included. The three things
that are *not* guards but are still kept:

1. **acknowledgement** -- :meth:`LoopController.start` refuses to run without
   ``acknowledged=True``; the client asks the human, this layer only honours it;
2. **audit** -- every auto-approval publishes ``loop.auto_approved`` with
   ``argv_digest`` (a digest, never the command), produced by the agent;
3. **stop** -- :meth:`LoopController.stop` drops the bypass *first*, then aborts
   the running turn.

Bypass scope
------------
The bypass is a memory-only set of session ids. It is *not* written to the
``once``/``turn``/``session`` rule tables, so it cannot be resurrected by a later
approval and it cannot outlive the process. ``stop_loop``, daemon exit and any
restart clear it; a loop read back from ``sessions.metadata`` comes back as
``paused`` and never resumes by itself.

Phases
------
``round <= explore_rounds`` (2 by default) is ``explore``; later rounds are
``converge``. ``force_converge_round`` (12) is a hard ceiling that overrides a
larger ``explore_rounds`` -- a run may not explore forever.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Callable
from datetime import datetime
from typing import Any

from ._compat import iso_now, new_id, now
from .errors import NiniError, SessionBusy, SessionNotFound

log = logging.getLogger("nini_core.loop")

LOOP_METADATA_KEY = "loop"
"""Key inside ``sessions.metadata`` where the loop state is persisted."""

EXPLORE = "explore"
CONVERGE = "converge"

RUNNING = "running"
PAUSED = "paused"
STOPPED = "stopped"
DONE = "done"

DEFAULT_LOOP_BUDGETS: dict[str, Any] = {
    "max_rounds": 30,
    "max_wall_s": 4 * 60 * 60,
    "no_progress_rounds": 3,
    "explore_rounds": 2,
    "force_converge_round": 12,
}
"""Defaults from the design (§4.2); ``start(budgets=...)`` may override them."""

_BUDGET_KEYS = frozenset(DEFAULT_LOOP_BUDGETS)

_ROUND_PROMPT = (
    "Loop goal (fixed; do not rewrite, narrow or re-interpret it):\n"
    "{goal}\n"
    "\n"
    "Phase: {phase} (round {round} of at most {max_rounds}).\n"
    "{directive}\n"
    "\n"
    "Last round: {last_summary}\n"
    "\n"
    "Continue working on the goal from where the last round stopped. "
    "Do not restate the goal; take the next concrete step."
)

_EXPLORE_DIRECTIVE = (
    "Explore: get a runnable skeleton verified by a real probe (run/build/curl). "
    "You may add or replace structure; do not write final tests yet."
)
_CONVERGE_DIRECTIVE = (
    "Converge: freeze the architecture and dependencies. Make only the smallest "
    "verifiable increment; do not rewrite the directory structure."
)


def argv_digest(arguments: Any) -> str | None:
    """``sha256(json(argv))[:16]`` or ``None`` when there is no argv to hash.

    Only the digest is ever published/stored: argv may contain secrets, so the
    audit trail must be a one-way fingerprint, never the command itself.
    """
    if not isinstance(arguments, dict):
        return None
    try:
        raw = json.dumps(arguments, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):  # pragma: no cover - defensive
        return None
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def merge_budgets(overrides: dict[str, Any] | None) -> dict[str, Any]:
    """Validate overrides against :data:`DEFAULT_LOOP_BUDGETS`."""
    merged = dict(DEFAULT_LOOP_BUDGETS)
    for key, value in (overrides or {}).items():
        if key not in _BUDGET_KEYS:
            raise ValueError(f"unknown loop budget: {key!r}")
        if key == "max_wall_s":
            merged[key] = max(float(value), 0.0)
        else:
            merged[key] = max(int(value), 0)
    return merged


def compute_phase(round_number: int, budgets: dict[str, Any]) -> str:
    """``explore`` for the first ``explore_rounds``, then ``converge``.

    ``force_converge_round`` wins even when ``explore_rounds`` is larger: the
    forced switch exists to stop a run that would otherwise explore forever.
    """
    explore_rounds = int(budgets.get("explore_rounds", DEFAULT_LOOP_BUDGETS["explore_rounds"]))
    force = int(budgets.get("force_converge_round", DEFAULT_LOOP_BUDGETS["force_converge_round"]))
    if round_number >= force:
        return CONVERGE
    return EXPLORE if round_number <= explore_rounds else CONVERGE


def render_round_prompt(state: dict[str, Any]) -> str:
    """The fixed template every scheduled round is opened with.

    The goal comes from the controller state, never from the model: a round
    prompt cannot rename the objective or drift into "what the last answer
    suggested". The last-round summary is a mechanical line (reason/steps/tools),
    not prose written by the model.
    """
    budgets = state.get("budgets") or DEFAULT_LOOP_BUDGETS
    phase = str(state.get("phase") or EXPLORE)
    return _ROUND_PROMPT.format(
        goal=state.get("goal") or "",
        phase=phase,
        round=int(state.get("round") or 1),
        max_rounds=int(budgets.get("max_rounds", DEFAULT_LOOP_BUDGETS["max_rounds"])),
        directive=_EXPLORE_DIRECTIVE if phase == EXPLORE else _CONVERGE_DIRECTIVE,
        last_summary=state.get("last_summary") or "none (first round)",
    )


def _metadata_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str) and raw.strip():
        try:
            value = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}
    return {}


def _parse_started_at(value: Any) -> datetime | None:
    try:
        return datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None


def _restored_status(value: Any) -> str:
    """A persisted ``running`` cannot be true after a restart: it becomes paused.

    ``stopped``/``done``/``paused`` are kept verbatim so a finished run is not
    resurrected as "paused and resumable" by reading the row.
    """
    stored = str(value or PAUSED)
    return PAUSED if stored == RUNNING else stored


def _summarize_turn(summary: dict[str, Any], tool_success: bool) -> str:
    reason = str(summary.get("reason") or "unknown")
    steps = int(summary.get("steps") or 0)
    duration_ms = int(summary.get("duration_ms") or 0)
    tools = "tool succeeded" if tool_success else "no tool succeeded"
    return f"{reason} · {steps} steps · {tools} · {duration_ms} ms"


class LoopController:
    """One loop per session: phase, round, budgets, bypass and persistence.

    Dependencies are injected (agent/store/permissions/bus) so the controller is
    testable without a service; ``agent`` only has to expose ``start_round``,
    ``abort``, ``last_turn`` and ``is_running``.
    """

    def __init__(
        self,
        *,
        agent: Any,
        store: Any,
        permissions: Any,
        bus: Any,
        budgets: dict[str, Any] | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.agent = agent
        self.store = store
        self.permissions = permissions
        self.bus = bus
        self.default_budgets = merge_budgets(budgets)
        self._states: dict[str, dict[str, Any]] = {}
        # Sessions whose scheduled round has not been accounted for yet. It is
        # what makes `on_turn_finished` idempotent when the runtime's turn-end
        # hook and a client both report the same finished turn.
        self._awaiting: set[str] = set()
        self._finishing: set[str] = set()
        self._tasks: set[asyncio.Task[Any]] = set()
        # One lock per session, shared by `_begin_round` and `stop`: opening a
        # round awaits (persist, publish, insert) and a `stop()` landing inside
        # that window used to return first and let the resumed start open a turn
        # on an already stopped run. The lock makes "start a round" and "stop the
        # run" mutually exclusive, so `stop()` returns only after a scheduled
        # start has settled (either it started a turn that `stop()` then aborts,
        # or it saw the stopped state and gave up).
        self._round_locks: dict[str, asyncio.Lock] = {}
        self._clock = clock or now

    # -- public API --------------------------------------------------------
    async def start(
        self,
        session_id: str,
        goal: str,
        *,
        budgets: dict[str, Any] | None = None,
        acknowledged: bool = False,
    ) -> dict[str, Any]:
        """Start a supervised run. Refuses without an explicit acknowledgement.

        ``acknowledged`` is the only thing standing between the user and an
        unconditional tool bypass, so it is checked *before* any state or bypass
        is created: a refused start leaves the session exactly as it was.
        """
        if acknowledged is not True:
            raise NiniError(
                "loop mode auto-approves every tool call and needs an explicit acknowledgement",
                code="loop_not_acknowledged",
            )
        text = str(goal or "").strip()
        if not text:
            raise NiniError("loop goal must not be empty", code="bad_request")
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        if self.agent.is_running(session_id):
            raise SessionBusy(session_id)
        current = self._states.get(session_id)
        if current is not None and current.get("status") == RUNNING:
            raise NiniError(
                "a loop is already running for this session", code="loop_already_running"
            )
        effective = merge_budgets({**self.default_budgets, **(budgets or {})})
        state: dict[str, Any] = {
            "session": session_id,
            "goal": text,
            "phase": EXPLORE,
            "round": 1,
            "started_at": iso_now(),
            "status": RUNNING,
            "budgets": effective,
            "spent": {"rounds": 1, "no_progress": 0, "elapsed_ms": 0},
            "last_reason": None,
            "last_summary": "",
        }
        state["phase"] = compute_phase(1, effective)
        self._states[session_id] = state
        self.permissions.begin_bypass(session_id)
        await self._persist(state)
        await self._publish(
            "loop.started",
            session_id,
            {"goal": text, "phase": state["phase"], "budgets": effective},
        )
        await self._begin_round(state)
        return self._public(state)

    async def stop(self, session_id: str, reason: str = "stopped") -> dict[str, Any] | None:
        """End the run: drop the bypass first, then abort the live turn.

        The order matters: clearing the bypass before aborting means a tool that
        is about to be executed while the abort unwinds can never be
        auto-approved one last time. The state flip happens under the round lock
        (see ``__init__``), so a round start that was already scheduled by the
        turn-end hook cannot open a turn *after* this call returned.
        """
        state = self._states.get(session_id) or await self._load(session_id)
        if state is None:
            raise NiniError("no loop for this session", code="loop_not_found")
        if state.get("status") in {STOPPED, DONE}:
            # Already finished/stopped: idempotent, but still make sure no
            # bypass survives a second stop.
            self.permissions.end_bypass(session_id)
            return self._public(state)
        async with self._round_lock(session_id):
            self.permissions.end_bypass(session_id)
            self._awaiting.discard(session_id)
            state["status"] = STOPPED
            state["last_reason"] = str(reason)
            elapsed_ms = self._elapsed_ms(state)
            state["spent"]["elapsed_ms"] = elapsed_ms
            await self._persist(state)
            await self._publish(
                "loop.finished",
                session_id,
                {
                    "reason": str(reason),
                    "round": int(state["round"]),
                    "phase": state["phase"],
                    "elapsed_ms": elapsed_ms,
                },
            )
        try:
            await self.agent.abort(session_id, wait=True)
        except Exception:  # noqa: BLE001 - stopping must never raise
            log.debug("could not abort %s while stopping its loop", session_id, exc_info=True)
        return self._public(state)

    async def resume(self, session_id: str) -> dict[str, Any]:
        """Continue a paused run (``/loop resume``). Never resumes on its own."""
        state = self._states.get(session_id) or await self._load(session_id)
        if state is None:
            raise NiniError("no loop for this session", code="loop_not_found")
        if state.get("status") != PAUSED:
            raise NiniError("loop is not paused", code="loop_not_paused")
        if self.agent.is_running(session_id):
            raise SessionBusy(session_id)
        budgets = state.get("budgets") or self.default_budgets
        elapsed_ms = self._elapsed_ms(state)
        if int(state["round"]) >= int(budgets.get("max_rounds", 30)):
            return await self._finish(state, "budget_rounds")
        if elapsed_ms >= float(budgets.get("max_wall_s", 0)) * 1000:
            return await self._finish(state, "budget_wall")
        state["status"] = RUNNING
        state["spent"]["no_progress"] = 0
        self.permissions.begin_bypass(session_id)
        state["round"] = int(state["round"]) + 1
        await self._begin_round(state)
        return self._public(state)

    async def status(self, session_id: str) -> dict[str, Any] | None:
        """Current state, or ``None``; a state read back from disk is ``paused``."""
        state = self._states.get(session_id)
        if state is None:
            state = await self._load(session_id)
        if state is None:
            return None
        state["spent"]["elapsed_ms"] = self._elapsed_ms(state)
        return self._public(state)

    async def on_turn_finished(self, session_id: str, reason: str) -> dict[str, Any] | None:
        """Decide the next round after a round's turn ended.

        A no-op unless this controller is ``running`` and the finished turn is
        the one it scheduled. Budget order is explicit: rounds, wall clock,
        no-progress -- so a single-round run always reports ``budget_rounds``
        rather than whatever else happened to be true as well.
        """
        state = self._states.get(session_id)
        if state is None or state.get("status") != RUNNING:
            return self._public(state) if state is not None else None
        if session_id not in self._awaiting:
            return self._public(state)
        if self.agent.is_running(session_id):
            # The turn is still winding down; the real end will notify again.
            return self._public(state)
        self._awaiting.discard(session_id)
        turn_reason = str(reason or "")
        summary = self.agent.last_turn(session_id) or {}
        tool_success = await self._turn_had_tool_success(summary)
        state["last_reason"] = turn_reason
        state["last_summary"] = _summarize_turn(summary, tool_success)
        if turn_reason == "aborted":
            return await self._finish(state, "stopped")
        if turn_reason == "error":
            return await self._finish(state, "error")
        spent = state["spent"]
        spent["no_progress"] = 0 if tool_success else int(spent.get("no_progress") or 0) + 1
        elapsed_ms = self._elapsed_ms(state)
        spent["elapsed_ms"] = elapsed_ms
        budgets = state.get("budgets") or self.default_budgets
        if int(state["round"]) >= int(budgets.get("max_rounds", 30)):
            return await self._finish(state, "budget_rounds")
        if elapsed_ms >= float(budgets.get("max_wall_s", 0)) * 1000:
            return await self._finish(state, "budget_wall")
        no_progress_limit = int(budgets.get("no_progress_rounds", 0) or 0)
        if no_progress_limit > 0 and spent["no_progress"] >= no_progress_limit:
            return await self._finish(state, "no_progress")
        state["round"] = int(state["round"]) + 1
        await self._begin_round(state)
        return self._public(state)

    # -- runtime turn-end hook --------------------------------------------
    def forget(self, session_id: str) -> None:
        """Drop every trace of a deleted session (no events, no bypass)."""
        self.permissions.end_bypass(session_id)
        self._states.pop(session_id, None)
        self._awaiting.discard(session_id)
        self._round_locks.pop(session_id, None)

    def notify_turn_finished(self, session_id: str) -> None:
        """Sync hook for the agent's done-callback: schedule the decision task."""
        state = self._states.get(session_id)
        if state is None or state.get("status") != RUNNING:
            return
        if session_id in self._finishing:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:  # pragma: no cover - shutdown without a loop
            return
        self._finishing.add(session_id)
        task = loop.create_task(self._finish_scheduled_round(session_id))
        self._tasks.add(task)

        def _done(finished: asyncio.Task[Any], sid: str = session_id) -> None:
            self._tasks.discard(finished)
            self._finishing.discard(sid)

        task.add_done_callback(_done)

    async def _finish_scheduled_round(self, session_id: str) -> None:
        summary = self.agent.last_turn(session_id) or {}
        reason = str(summary.get("reason") or "error")
        try:
            await self.on_turn_finished(session_id, reason)
        except Exception:  # noqa: BLE001 - a scheduler bug must not kill the daemon
            log.exception("loop round decision failed for %s", session_id)

    # -- internals ---------------------------------------------------------
    def _round_lock(self, session_id: str) -> asyncio.Lock:
        lock = self._round_locks.get(session_id)
        if lock is None:
            lock = self._round_locks[session_id] = asyncio.Lock()
        return lock

    async def _begin_round(self, state: dict[str, Any]) -> None:
        session_id = state["session"]
        async with self._round_lock(session_id):
            # A `stop()` may have won the lock while this round was already
            # scheduled (the turn-end hook decided before the stop landed). A
            # stopped/done run must never open another turn.
            if state.get("status") != RUNNING:
                self._awaiting.discard(session_id)
                return
            state["phase"] = compute_phase(int(state["round"]), state["budgets"])
            state["spent"]["rounds"] = int(state["round"])
            self._awaiting.add(session_id)
            await self._persist(state)
            # `loop.round` is awaited before the turn starts, so the event order
            # is loop.started -> loop.round -> turn.started for every round.
            await self._publish(
                "loop.round", session_id, {"round": int(state["round"]), "phase": state["phase"]}
            )
            try:
                await self.agent.start_round(
                    session_id,
                    render_round_prompt(state),
                    message_id=new_id("msg"),
                    extra_data={"loop_round": int(state["round"]), "loop_phase": state["phase"]},
                )
            except Exception:
                # Never leave a phantom round waiting for an `on_turn_finished`
                # that cannot arrive (e.g. the user's prompt won the race).
                self._awaiting.discard(session_id)
                raise

    async def _finish(self, state: dict[str, Any], reason: str) -> dict[str, Any]:
        session_id = state["session"]
        self.permissions.end_bypass(session_id)
        self._awaiting.discard(session_id)
        state["status"] = STOPPED if reason in {"stopped", "error"} else DONE
        state["last_reason"] = reason
        elapsed_ms = self._elapsed_ms(state)
        state["spent"]["elapsed_ms"] = elapsed_ms
        await self._persist(state)
        await self._publish(
            "loop.finished",
            session_id,
            {
                "reason": reason,
                "round": int(state["round"]),
                "phase": state["phase"],
                "elapsed_ms": elapsed_ms,
            },
        )
        return self._public(state)

    async def _turn_had_tool_success(self, summary: dict[str, Any]) -> bool:
        """A round made progress when at least one tool completed successfully."""
        return int(summary.get("tools_ok") or 0) > 0

    def _elapsed_ms(self, state: dict[str, Any]) -> int:
        started = _parse_started_at(state.get("started_at"))
        if started is None:
            return 0
        return max(0, int((self._clock() - started).total_seconds() * 1000))

    def _public(self, state: dict[str, Any]) -> dict[str, Any]:
        return {
            "session": state["session"],
            "goal": state["goal"],
            "phase": state["phase"],
            "round": int(state["round"]),
            "started_at": state["started_at"],
            "status": state["status"],
            "budgets": dict(state["budgets"]),
            "spent": dict(state["spent"]),
            "last_reason": state.get("last_reason"),
            "last_summary": state.get("last_summary") or "",
        }

    async def _persist(self, state: dict[str, Any]) -> None:
        """Write the loop state under ``sessions.metadata.loop`` (best effort)."""
        session_id = state["session"]
        try:
            row = await self.store.get_session(session_id)
            if row is None:
                return
            meta = _metadata_dict(row.get("metadata"))
            meta[LOOP_METADATA_KEY] = {
                "goal": state["goal"],
                "phase": state["phase"],
                "round": int(state["round"]),
                "started_at": state["started_at"],
                "status": state["status"],
                "budgets": dict(state["budgets"]),
                "spent": dict(state["spent"]),
                "last_reason": state.get("last_reason"),
                "last_summary": state.get("last_summary") or "",
            }
            await self.store.update_session(session_id, metadata=meta)
        except Exception:  # noqa: BLE001 - persistence must never break a round
            log.warning("could not persist loop state for %s", session_id, exc_info=True)

    async def _load(self, session_id: str) -> dict[str, Any] | None:
        """Read the loop state back from the session row, as ``paused``.

        The bypass table is memory-only and dies with the process, so a state
        that says ``running`` on disk is a lie: it becomes ``paused`` and needs an
        explicit ``resume``. Nothing is scheduled here.
        """
        try:
            row = await self.store.get_session(session_id)
        except Exception:  # noqa: BLE001 - a read model must not raise
            return None
        if row is None:
            return None
        raw = _metadata_dict(row.get("metadata")).get(LOOP_METADATA_KEY)
        if not isinstance(raw, dict):
            return None
        state: dict[str, Any] = {
            "session": session_id,
            "goal": str(raw.get("goal") or ""),
            "phase": str(raw.get("phase") or EXPLORE),
            "round": int(raw.get("round") or 0),
            "started_at": raw.get("started_at") or iso_now(),
            "status": _restored_status(raw.get("status")),
            "budgets": merge_budgets(raw.get("budgets") if isinstance(raw, dict) else None),
            "spent": dict(raw.get("spent") or {"rounds": 0, "no_progress": 0, "elapsed_ms": 0}),
            "last_reason": raw.get("last_reason"),
            "last_summary": raw.get("last_summary") or "",
        }
        self._states[session_id] = state
        await self._persist(state)
        return state

    async def _publish(self, event: str, session_id: str, data: dict[str, Any]) -> None:
        try:
            await self.bus.publish(event, session_id, data)
        except Exception:  # noqa: BLE001 - a bus hiccup must not stop the loop
            log.exception("could not publish %s for %s", event, session_id)


__all__ = [
    "CONVERGE",
    "DEFAULT_LOOP_BUDGETS",
    "DONE",
    "EXPLORE",
    "LOOP_METADATA_KEY",
    "PAUSED",
    "RUNNING",
    "STOPPED",
    "LoopController",
    "argv_digest",
    "compute_phase",
    "merge_budgets",
    "render_round_prompt",
]
