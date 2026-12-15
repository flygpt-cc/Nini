"""T930/T1292: conditional-write settlement converges on `settle_conditionally`.

The four hand-written closers (runtime `_close_card`, the two `Agent` sweeps,
runtime `_expire_pending_permissions`) and the two in-memory stub resolvers all
used to re-implement "write → did it land? → announce?", and they had drifted:
the runtime woke waiters, the agent sweeps did not. These tests pin both the
shared seam and the unified wake-up rule.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime

pytestmark = pytest.mark.asyncio


async def test_the_hand_written_closers_call_the_shared_settle_seam() -> None:
    root = Path(__file__).resolve().parents[1] / "nini_core"
    agent = (root / "agent.py").read_text(encoding="utf-8")
    runtime = (root / "runtime.py").read_text(encoding="utf-8")
    for block in (
        agent.split("async def _settle_pending_permissions", 1)[1].split("\n    async def ", 1)[0],
        agent.split("async def _settle_pending_questions", 1)[1].split("\n    async def ", 1)[0],
    ):
        assert "settle_conditionally(" in block, "agent sweep must use the shared settle seam"
    for name in ("_close_card", "_expire_pending_permissions"):
        block = runtime.split(f"async def {name}", 1)[1].split("\n    async def ", 1)[0]
        assert "settle_conditionally(" in block, f"{name} must use the shared settle seam"


async def test_agent_sweeps_wake_the_manager_waiter_after_their_write_lands(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("settle-wake")
        question = asyncio.create_task(
            runtime.questions.request(
                session=session.id,
                questions=[
                    {
                        "question": "pick",
                        "header": "pick",
                        "options": [{"label": "a", "description": "first"}],
                    }
                ],
                tool_call_id="call_q",
                timeout=30.0,
            )
        )
        await wait_until(lambda: runtime.questions.pending_count == 1)
        await runtime.agent._settle_pending_questions(session.id, reason="aborted")
        outcome = await asyncio.wait_for(question, timeout=1.0)
        assert (outcome.by, outcome.reason) == ("system", "aborted")
        assert runtime.questions.pending_count == 0

        permission = asyncio.create_task(
            runtime.permissions.request(
                session=session.id,
                tool="bash",
                title="bash: ls",
                author={"kind": "host"},
                timeout=30.0,
            )
        )
        await wait_until(lambda: runtime.permissions.pending_count == 1)
        await runtime.agent._settle_pending_permissions(session.id, reason="aborted")
        # T930 wake parity: runtime._close_card woke question waiters; the
        # agent sweeps now wake permission waiters too (deny/system, the row's
        # own answer — not a bare CancelledError or a 120s timer).
        outcome = await asyncio.wait_for(permission, timeout=1.0)
        assert (outcome.decision, outcome.by) == ("deny", "system")
        assert runtime.permissions.pending_count == 0
    finally:
        await runtime.stop()


async def test_conditional_pending_updates_only_live_in_the_store() -> None:
    """T930 anti-recurrence: a new hand-written conditional close goes red.

    The single-writer guarantee is the SQL ``... WHERE id=? AND status='pending'``
    UPDATE. Only the store (SQL) and the shared settle seam (its contract
    docstring) may spell it; every closer must go through ``settle_conditionally``
    so a lost/absent write can never announce or wake.
    """
    import ast
    import re

    pattern = re.compile(
        r"UPDATE\s+(?:permissions|questions)\s+SET[\s\S]*?"
        r"WHERE\s+id=\?\s+AND\s+status='pending'"
    )
    root = Path(__file__).resolve().parents[1] / "nini_core"
    allowed = {"store.py", "_settle.py"}
    hits: list[str] = []
    for py in sorted(root.rglob("*.py")):
        if py.name in allowed:
            continue
        tree = ast.parse(py.read_text(encoding="utf-8"), filename=str(py))
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Constant)
                and isinstance(node.value, str)
                and pattern.search(node.value)
            ):
                hits.append(f"{py.name}:{getattr(node, 'lineno', '?')}")
    assert hits == [], f"hand-written conditional pending UPDATE outside store/_settle: {hits}"
    store = (root / "store.py").read_text(encoding="utf-8")
    tree = ast.parse(store)
    store_hits = sum(
        1
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and pattern.search(node.value)
    )
    assert store_hits >= 2, "the store is expected to own both conditional UPDATE clauses"
