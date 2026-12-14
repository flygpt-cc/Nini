"""The real ``asyncio.run()`` shutdown wave, in a child process (T1044).

`test_bus.py::test_a_cancelled_write_that_landed_is_counted_and_delivered`
is the fast first line: it reproduces the shutdown cancel wave by hand
(cancelling the actors and the shielded write task, sparing pytest's own
tasks). That is an *equivalent re-creation*, not the real thing — the real
wave comes from ``asyncio.run()`` cancelling every task in the loop when the
main coroutine returns, and it has only ever been probed outside the repo.

The probe cannot run in-process: ``aiosqlite``'s connection thread is not a
daemon, so a runtime whose stop is skipped hangs ``Py_FinalizeEx`` (T927).
Running it in a subprocess with a timeout turns "hung interpreter" into a
normal red test instead of a CI job timeout.
"""

from __future__ import annotations

import subprocess
import sys

import pytest

#: Guardrail for a wedged child process, not a behavioural bar: the probe
#: itself has no sleeps and finishes in a few hundred milliseconds.
_PROBE_TIMEOUT_S = 60

_PROBE = r'''
import asyncio
import sys

from nini_core.bus import EventBus
from nini_core.errors import DuplicateEvent


class DurableGatedStore:
    """A store whose row lands before the coroutine returns (aiosqlite shape)."""

    def __init__(self) -> None:
        self.rows = []
        self.landed = asyncio.Event()
        self.gate = asyncio.Event()

    async def max_seq(self) -> int:
        return 0

    async def append_event(self, *, seq, type, **kwargs) -> None:
        if any(existing == seq for existing, _ in self.rows):
            raise DuplicateEvent(f"event seq {seq} already exists ({type})")
        self.rows.append((seq, type))
        if type == "part.delta":
            self.landed.set()
            await self.gate.wait()

    async def count_since(self, since: int, until=None) -> int:
        cap = 10**9 if until is None else int(until)
        return sum(1 for seq, _ in self.rows if since < seq <= cap)


state = {}


async def main() -> None:
    store = DurableGatedStore()
    bus = EventBus(store)
    state["store"] = store
    state["bus"] = bus
    await bus.start()
    publisher = asyncio.create_task(bus.publish("part.delta", "ses_1", {"n": 1}))
    await store.landed.wait()

    followed = {}
    state["followed"] = followed

    async def shutdown_writer() -> None:
        # A shutdown path that swallows cancellation and goes on writing
        # (`runtime._watch` / `PtyBridge.close_all` shape).
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            pass
        try:
            followed["seq"] = await bus.publish("session.closed", "ses_1", {})
        except BaseException as exc:
            followed["error"] = repr(exc)

    writer = asyncio.create_task(shutdown_writer())
    await asyncio.sleep(0)
    # Returning here is the point: asyncio.run() cancels every remaining task
    # (publisher, writer and the shielded append_event task) and waits for
    # them to settle -- the real shutdown wave, not a hand-picked one.
    del publisher, writer


asyncio.run(main())

store = state["store"]
bus = state["bus"]
followed = state["followed"]
problems = []
if "error" in followed:
    problems.append(f"the shutdown writer's next publish failed: {followed['error']}")
elif followed.get("seq") != 2:
    problems.append(f"the shutdown writer took seq {followed.get('seq')!r}, expected 2")
if store.rows != [(1, "part.delta"), (2, "session.closed")]:
    problems.append(f"stored rows were {store.rows!r}")
if bus.latest_seq != 2:
    problems.append(f"bus.latest_seq was {bus.latest_seq!r}, expected 2")
if problems:
    for problem in problems:
        print(problem, file=sys.stderr)
    sys.exit(1)
print("shutdown probe ok: rows=[(1, 'part.delta'), (2, 'session.closed')] latest_seq=2")
'''


def test_real_asyncio_run_shutdown_keeps_a_landed_write_in_the_seq() -> None:
    """The probe must exit 0; a crashed or wedged child makes this test red."""
    try:
        completed = subprocess.run(
            [sys.executable, "-c", _PROBE],
            capture_output=True,
            text=True,
            timeout=_PROBE_TIMEOUT_S,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        pytest.fail(
            f"the shutdown probe hung for {_PROBE_TIMEOUT_S}s (a non-daemon "
            f"thread or an un-settled cancel wave): stdout={exc.stdout!r} "
            f"stderr={exc.stderr!r}"
        )
    assert completed.returncode == 0, (
        f"real asyncio.run() shutdown probe failed (rc={completed.returncode})\n"
        f"--- stdout ---\n{completed.stdout}\n--- stderr ---\n{completed.stderr}"
    )
    assert "shutdown probe ok" in completed.stdout, completed.stdout
