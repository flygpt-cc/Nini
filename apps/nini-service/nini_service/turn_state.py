"""Read-only turn lifecycle view (T1157, T1158).

A core turn's task stays alive for a short tail after its turn id is popped:
the `finally` block is publishing `turn.finished`, settling permissions/steers
and cleaning up. `is_running` (which is the task's liveness) is therefore still
`true` for ~ms while `running_info()["turn_id"]` is already `None`. A prompt
that lands in that tail is refused with `409 session_busy` although the client
was told the turn was over (`message.completed`, row `idle`, even
`turn.finished`).

This module is the one place that names the two states:

* `running` — a turn task is alive (`agent.is_running`);
* `closing` — that task is alive but its turn id is gone: the turn is wrapping
  up, not doing new work. It is safe to wait for it and retry; it is **not** a
  stuck status row (that has `running == false, closing == false`).

`since_ms` is the elapsed time since the current turn started (`running_ms` from
the engine), `0` when idle — the same number `409 session_busy` reports.

The helper walks the runtime wrappers a daemon may put around the engine
(`CoreAgentRuntime.runtime`, `AgentRouter.core_runtime`, `SqliteRuntime.agent`)
so the service route, the 409 body and `call_prompt`'s short wait read the same
answer. Service-only by design: `packages/nini-core` keeps its own semantics.
"""

from __future__ import annotations

from typing import Any


def _turn_source(runtime: Any) -> Any | None:
    """The object that owns `is_running` / `running_info`, walking wrappers."""
    seen: set[int] = set()
    current = runtime
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if callable(getattr(current, "is_running", None)):
            return current
        current = (
            getattr(current, "runtime", None)
            or getattr(current, "agent", None)
            or getattr(current, "core_runtime", None)
        )
    return None


def turn_state(runtime: Any, session_id: str) -> dict[str, Any]:
    """``{running, closing, since_ms}`` for *session_id* on *runtime* (T1157).

    Fail-safe: a runtime with no turn lifecycle (an adapter proxy, a stub
    without turn ids) reports idle/closing=false rather than guessing.
    """
    source = _turn_source(runtime)
    if source is None:
        return {"running": False, "closing": False, "since_ms": 0}
    try:
        running = bool(source.is_running(session_id))
        info = getattr(source, "running_info", None)
        payload = info(session_id) if callable(info) else {}
    except Exception:  # noqa: BLE001 - a read-only probe must never 500
        return {"running": False, "closing": False, "since_ms": 0}
    if not isinstance(payload, dict):
        payload = {}
    # Prefer the agent's explicit flag (T1292: a starting turn also has
    # `turn_id=None`, so the old `turn_id is None` heuristic could mistake a
    # genuine busy session for the closing tail). Doubles that only expose
    # `turn_id` keep the documented heuristic.
    if "closing" in payload:
        closing = bool(running and payload.get("closing"))
    else:
        closing = bool(running and "turn_id" in payload and payload.get("turn_id") is None)
    since_ms = int(payload.get("running_ms") or 0) if running else 0
    return {"running": running, "closing": closing, "since_ms": since_ms}


def turn_closing(runtime: Any, session_id: str) -> bool:
    """True when *session_id* is in the turn-closing tail (T1157)."""
    return bool(turn_state(runtime, session_id)["closing"])
