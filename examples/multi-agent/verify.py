"""Local end-to-end check for multi-agent coexistence (ADR-0006).

Runs two real adapter subprocesses through `AgentRegistry` — no cloud keys, no
network — and prints what a daemon would see: which agent answered, its own
sessions, and streamed events tagged with the agent that produced them.

    uv run python examples/multi-agent/verify.py

Uses the SDK's echo agent (`examples/echo-agent`) for both halves, so it proves
the *plumbing* — lazy start, isolation, concurrent turns — not any one vendor.
"""

from __future__ import annotations

import asyncio
import sys
import tempfile
import time
from pathlib import Path

from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry


def profile(agent_id: str, state: Path) -> AgentSpec:
    return AgentSpec(
        command=[
            sys.executable,
            "-m",
            "echo_agent",
            "--nini-adapter",
            "--state-dir",
            str(state),
        ],
        id=agent_id,
        name=agent_id.capitalize(),
        default=agent_id == "alpha",
        restart=False,
    )


async def collect(
    runtime, agent_id: str, session_id: str, types: dict[str, set[str]], *, quiet: float = 1.0
) -> int:
    """Count one turn's events, returning once the stream goes quiet.

    There is no single "turn over" frame every agent must send (`turn.finished`
    is optional), so the honest rule is: keep reading until the agent stops
    talking for `quiet` seconds.
    """
    stream = runtime.subscribe()
    count = 0
    try:
        while True:
            try:
                event = await asyncio.wait_for(stream.__anext__(), quiet)
            except TimeoutError:
                return count
            if event.get("session") in (None, session_id):
                count += 1
                types.setdefault(agent_id, set()).add(event["type"])
    finally:
        await stream.aclose()


async def main() -> int:
    root = Path(tempfile.mkdtemp(prefix="nini-multi-"))
    registry = AgentRegistry([profile("alpha", root / "a"), profile("beta", root / "b")])
    print(f"profiles: {[spec.id for spec in registry.specs]}")
    print(f"default : {registry.default_spec().id}")
    print(f"running : {registry.running()}  <- nothing started yet\n")

    TYPES: dict[str, set[str]] = {}
    sessions: dict[str, str] = {}
    turns: dict[str, asyncio.Task[int]] = {}
    try:
        for agent_id in ("alpha", "beta"):
            runtime = await registry.acquire(agent_id)
            session = await runtime.create_session()
            sessions[agent_id] = session.id
            turns[agent_id] = asyncio.create_task(collect(runtime, agent_id, session.id, TYPES))
            print(f"{agent_id}: started pid={runtime.pid} session={session.id}")

        print()
        for agent_id in ("alpha", "beta"):
            runtime = registry.runtime(agent_id)
            await runtime.prompt(sessions[agent_id], f"hello from {agent_id}")
        for agent_id in ("alpha", "beta"):
            count = await turns[agent_id]
            kinds = ", ".join(sorted(TYPES[agent_id]))
            print(f"{agent_id}: {count} events -> {kinds}")

        print()
        for agent_id in ("alpha", "beta"):
            runtime = registry.runtime(agent_id)
            rows = await runtime.list_sessions()
            ids = [row.id for row in rows]
            print(f"{agent_id}: sees {len(rows)} session(s) {ids}")
            # Each agent keeps its own store: mine is there, the other's is not.
            assert sessions[agent_id] in ids, "the agent lost the session it just created"
            others = [sid for other, sid in sessions.items() if other != agent_id]
            assert not set(ids) & set(others), "an agent's sessions leaked across agents"

        print()
        status = registry.describe()
        for item in status["items"]:
            print(
                f"  {item['id']:6} running={item['running']!s:5} pid={item['pid']} "
                f"caps={sorted(k for k, v in item['capabilities'].items() if v)}"
            )
        print(f"  default={status['default']}")

        # Idle reaping: nothing holds these agents any more, so after the idle
        # window they stop instead of costing a process for the daemon's lifetime.
        for agent_id in sessions:
            registry.release(agent_id)
        far = time.monotonic() + registry.idle_timeout + 1
        print(f"\nreap after {registry.idle_timeout:.0f}s idle: {await registry.reap(now=far)}")
        print(f"running after reap: {registry.running()}")
    finally:
        await registry.aclose()
    print(f"\nstopped everything; running={registry.running()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
