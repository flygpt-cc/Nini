"""SQLite store tests for the Nini Agent Workstation (tmp_path/nini.db).

Covers schema/self-check (coexisting with legacy nini.db tables), state
transitions writing task row + audit + outbox in one transaction, partial unique
indexes (active run / final verification), budget ledger accumulation, outbox
publish + bounded pruning (per-task keep 50 + ``resync_required``), snapshot and
metrics.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from nini_core.workstation import (
    WORKSTATION_TABLES,
    ActiveRunConflict,
    FinalVerificationConflict,
    InvalidTransition,
    RunNotFound,
    TaskNotFound,
    WorkstationStore,
    WorkstationStoreError,
    resolve_needs_human_action,
    task_branch,
)

pytestmark = pytest.mark.asyncio

FUTURE_CUTOFF = "9999-12-31T00:00:00+00:00"


@asynccontextmanager
async def open_store(path: Path):
    store = WorkstationStore(path)
    await store.open()
    try:
        yield store
    finally:
        await store.close()


async def _clear_outbox(store: WorkstationStore) -> None:
    """Publish + prune every existing outbox row so later counts are exact."""
    events = await store.list_outbox(limit=1_000_000)
    seqs = [event["seq"] for event in events if event["published_at"] is None]
    if seqs:
        await store.mark_outbox_published(seqs)
    result = await store.prune_outbox(FUTURE_CUTOFF)
    assert result["remaining"] == 0


async def _walk(store: WorkstationStore, task_id: str, *targets: str) -> None:
    for target in targets:
        await store.transition(task_id, target, reason=f"to_{target}")


# ---------------------------------------------------------------------------
# schema
# ---------------------------------------------------------------------------


async def test_open_creates_tables_alongside_legacy_and_is_idempotent(tmp_path):
    db_path = tmp_path / "nini.db"
    # pre-existing legacy nini.db content must survive untouched
    legacy = sqlite3.connect(db_path)
    legacy.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT)")
    legacy.execute("INSERT INTO sessions (id, title) VALUES ('ses_1', 'legacy')")
    legacy.commit()
    legacy.close()

    async with open_store(db_path) as store:
        assert await store.all_tables() == sorted(WORKSTATION_TABLES)
        conn = sqlite3.connect(db_path)
        try:
            journal_mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            assert str(journal_mode).lower() == "wal"
            names = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'index' "
                    "AND name NOT LIKE 'sqlite_%'"
                )
            }
            assert "uq_task_runs_active" in names
            assert "uq_task_verifications_final" in names
            active_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE name = 'uq_task_runs_active'"
            ).fetchone()[0]
            final_sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE name = 'uq_task_verifications_final'"
            ).fetchone()[0]
            assert "WHERE status IN ('running', 'verifying')" in active_sql
            assert "WHERE final = 1 AND scope = 'task_verify'" in final_sql
            legacy_row = conn.execute("SELECT title FROM sessions WHERE id = 'ses_1'").fetchone()
            assert legacy_row == ("legacy",)
        finally:
            conn.close()
        await store.create_task(id="t_persist", title="kept")

    # re-opening the same file is a no-op schema-wise and keeps the data
    async with open_store(db_path) as store:
        assert await store.all_tables() == sorted(WORKSTATION_TABLES)
        task = await store.get_task("t_persist")
        assert task is not None and task["title"] == "kept"
        tasks = await store.list_tasks()
        assert [item["id"] for item in tasks] == ["t_persist"]


async def test_methods_require_open(tmp_path):
    store = WorkstationStore(tmp_path / "nini.db")
    with pytest.raises(RuntimeError):
        await store.all_tables()
    await store.close()  # closing a never-opened store is a no-op


# ---------------------------------------------------------------------------
# tasks / transition
# ---------------------------------------------------------------------------


async def test_task_create_get_list_update_and_created_events(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        task = await store.create_task(
            id="t1",
            title="fix bug",
            goal="make tests pass",
            project_id="p1",
            cwd="/repo",
            budget={"task_total_tokens": 10},
            acceptance={"version": 1, "required": []},
            roles={"execute": "m/x"},
        )
        assert task["id"] == "t1"
        assert task["status"] == "pending"
        assert task["phase"] == "plan"
        assert task["budget"] == {"task_total_tokens": 10}
        assert task["acceptance"] == {"version": 1, "required": []}
        assert task["roles"] == {"execute": "m/x"}
        assert task["created_at"] and task["updated_at"]
        assert task["blocked_from"] is None and task["finished_at"] is None

        auto = await store.create_task(title="auto id")
        assert auto["id"].startswith("tsk_")

        fetched = await store.get_task("t1")
        assert fetched == task
        assert await store.get_task("missing") is None

        with pytest.raises(WorkstationStoreError):
            await store.create_task(id="t1", title="dup")

        await store.create_task(id="t2", title="other", project_id="p2")
        assert {item["id"] for item in await store.list_tasks()} >= {"t1", "t2", auto["id"]}
        p1_tasks = await store.list_tasks(project_id="p1")
        assert [item["id"] for item in p1_tasks] == ["t1"]
        assert {item["id"] for item in await store.list_tasks(status="pending")} >= {"t1", "t2"}
        pending_ids = {item["id"] for item in await store.list_tasks(status=["pending"])}
        assert pending_ids == {"t1", "t2", auto["id"]}

        updated = await store.update_task("t1", title="renamed", budget={"x": 1})
        assert updated is not None
        assert updated["title"] == "renamed"
        assert updated["budget"] == {"x": 1}
        assert updated["updated_at"] >= task["updated_at"]

        with pytest.raises(ValueError):
            await store.update_task("t1", status="planning")
        with pytest.raises(ValueError):
            await store.update_task("t1", bogus="field")
        assert await store.update_task("missing", title="x") is None

        # creation emits task.created to both audit (long term) and outbox
        audit = await store.list_audit("t1")
        outbox = await store.list_outbox(task_id="t1")
        assert len(audit) == 1 and audit[0]["type"] == "task.created"
        assert audit[0]["payload"]["title"] == "fix bug"
        assert len(outbox) == 1 and outbox[0]["type"] == "task.created"
        assert outbox[0]["task_id"] == "t1" and outbox[0]["published_at"] is None


async def test_transition_writes_task_audit_and_outbox_atomically(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="demo")
        result = await store.transition("t1", "planning", "start", actor="tester", attempt=1)
        assert set(result) == {"task", "audit", "outbox"}
        assert result["task"]["status"] == "planning"
        assert result["task"]["phase"] == "plan"
        assert result["task"]["updated_at"] >= result["task"]["created_at"]

        audit = result["audit"]
        assert audit["type"] == "task.transitioned"
        assert audit["actor"] == "tester"
        assert audit["attempt"] == 1
        assert audit["payload"]["from"] == "pending"
        assert audit["payload"]["to"] == "planning"
        assert audit["payload"]["reason"] == "start"

        outbox = result["outbox"]
        assert outbox["seq"] > 0
        assert outbox["type"] == "task.transitioned"
        assert outbox["payload"]["from"] == "pending"
        assert outbox["payload"]["to"] == "planning"
        assert outbox["payload"]["reason"] == "start"

        assert len(await store.list_audit("t1")) == 2
        assert len(await store.list_outbox(task_id="t1")) == 2

        # illegal edge: no task/audit/outbox change at all
        with pytest.raises(InvalidTransition):
            await store.transition("t1", "passed", "skip")
        assert (await store.get_task("t1"))["status"] == "planning"
        assert len(await store.list_audit("t1")) == 2
        assert len(await store.list_outbox(task_id="t1")) == 2
        # global outbox only holds this task's two events (task.created + transition)
        assert len(await store.list_outbox()) == 2

        with pytest.raises(TaskNotFound):
            await store.transition("missing", "planning")
        with pytest.raises(ValueError):
            await store.transition("t1", "executing", bogus=1)
        with pytest.raises(ValueError):
            await store.transition("t1", "executing", status="executing")

        # explicit fields + custom event type + payload merge
        moved = await store.transition(
            "t1",
            "executing",
            "contract_valid",
            phase="execute",
            contract_version=1,
            contract_hash="abc123",
            contract_approved_by="host:jerry",
            audit_type="task.contract_frozen",
            payload={"note": "auto"},
        )
        assert moved["task"]["phase"] == "execute"
        assert moved["task"]["contract_version"] == 1
        assert moved["task"]["contract_hash"] == "abc123"
        assert moved["task"]["contract_approved_by"] == "host:jerry"
        assert moved["audit"]["type"] == "task.contract_frozen"
        assert moved["audit"]["payload"]["note"] == "auto"
        assert moved["audit"]["payload"]["fields"] == sorted(
            ["phase", "contract_version", "contract_hash", "contract_approved_by"]
        )
        assert moved["outbox"]["type"] == "task.contract_frozen"


async def test_transition_blocked_terminal_fields_and_reopen(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        # blocked_from + approving back to executing
        await store.create_task(id="t1", title="block flow")
        await _walk(store, "t1", "planning", "executing", "verifying")
        blocked = await store.transition("t1", "needs_human", "verification_exhausted")
        assert blocked["task"]["status"] == "needs_human"
        assert blocked["task"]["blocked_from"] == "verifying"
        assert blocked["task"]["finished_at"] is None
        assert blocked["outbox"]["type"] == "task.needs_human"

        target = resolve_needs_human_action(blocked["task"]["blocked_from"], "retry_new_attempt")
        resumed = await store.transition("t1", target, "human_retry", attempt=2)
        assert resumed["task"]["status"] == "executing"
        assert resumed["task"]["blocked_from"] is None
        assert resumed["task"]["phase"] == "execute"
        assert resumed["outbox"]["payload"]["attempt"] == 2

        # reject from needs_human -> failed is terminal
        await _walk(store, "t1", "verifying")
        await store.transition("t1", "needs_human", "stuck")
        failed = await store.transition(
            "t1", resolve_needs_human_action("verifying", "reject"), "rejected"
        )
        assert failed["task"]["status"] == "failed"
        assert failed["task"]["finished_at"] is not None
        assert failed["outbox"]["type"] == "task.failed"
        with pytest.raises(InvalidTransition):
            await store.transition("t1", "executing", "reopen")

        # pass -> reverted -> reopen keeps revert history, clears finished_at
        await store.create_task(id="t2", title="false done")
        await _walk(store, "t2", "planning", "executing", "verifying", "passed")
        passed = await store.get_task("t2")
        assert passed["status"] == "passed"
        assert passed["finished_at"] is not None
        assert passed["phase"] == "deliver"
        outbox_types = [event["type"] for event in await store.list_outbox(task_id="t2")]
        assert "task.passed" in outbox_types

        reverted = await store.transition("t2", "reverted", "false_done_found")
        assert reverted["task"]["reverted_at"] is not None
        assert reverted["task"]["revert_reason"] == "false_done_found"
        assert reverted["outbox"]["type"] == "task.reverted"

        reopened = await store.transition("t2", "executing", "user_reopen")
        assert reopened["task"]["status"] == "executing"
        assert reopened["task"]["finished_at"] is None
        assert reopened["task"]["reverted_at"] is not None  # history kept for metrics

        # worktree delivery: awaiting_merge -> needs_human -> resume -> passed
        await store.create_task(id="t3", title="merge flow", delivery_mode="worktree")
        await _walk(store, "t3", "planning", "executing", "verifying", "awaiting_merge")
        assert (await store.get_task("t3"))["phase"] == "deliver"
        await store.transition("t3", "needs_human", "merge_conflict")
        assert (await store.get_task("t3"))["blocked_from"] == "awaiting_merge"
        resume = resolve_needs_human_action("awaiting_merge", "resume_merge")
        await store.transition("t3", resume, "resume_merge")
        assert (await store.get_task("t3"))["status"] == "awaiting_merge"
        done = await store.transition("t3", "passed", "merged")
        assert done["task"]["status"] == "passed"


# ---------------------------------------------------------------------------
# runs
# ---------------------------------------------------------------------------


async def test_active_run_unique_index_and_finish_run(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="run flow")
        run1 = await store.add_run(
            task_id="t1", attempt=1, phase="execute", role="execute", model_ref="m/x"
        )
        assert run1["id"].startswith("run_")
        assert run1["status"] == "running" and run1["finished_at"] is None

        with pytest.raises(ActiveRunConflict):
            await store.add_run(task_id="t1", attempt=1)

        finished = await store.finish_run(
            run1["id"],
            "finished",
            stop_reason="done",
            summary="all good",
            tokens_in=100,
            tokens_out=50,
            cached_tokens=10,
            reasoning_tokens=5,
            active_ms=1000,
            tool_ms=200,
        )
        assert finished["status"] == "finished"
        assert finished["finished_at"] is not None
        assert finished["stop_reason"] == "done"
        assert finished["tokens_in"] == 100 and finished["tokens_out"] == 50
        assert finished["cached_tokens"] == 10 and finished["reasoning_tokens"] == 5
        assert finished["active_ms"] == 1000 and finished["tool_ms"] == 200

        run2 = await store.add_run(task_id="t1", attempt=2, phase="execute")
        verifying = await store.finish_run(run2["id"], "verifying")
        assert verifying["status"] == "verifying"
        assert verifying["finished_at"] is None  # still active
        with pytest.raises(ActiveRunConflict):
            await store.add_run(task_id="t1", attempt=3)
        cancelled = await store.finish_run(run2["id"], "cancelled", error="aborted")
        assert cancelled["status"] == "cancelled" and cancelled["error"] == "aborted"

        run3 = await store.add_run(task_id="t1", attempt=3, phase="execute")
        assert run3["status"] == "running"

        runs = await store.list_runs("t1")
        assert [run["attempt"] for run in runs] == [1, 2, 3]
        assert [run["id"] for run in await store.list_runs("t1", attempt=2)] == [run2["id"]]
        assert [run["id"] for run in await store.list_runs("t1", status="running")] == [run3["id"]]
        assert [run["id"] for run in await store.list_runs("t1", phase="execute")] == [
            run["id"] for run in runs
        ]

        with pytest.raises(RunNotFound):
            await store.finish_run("missing-run", "finished")
        with pytest.raises(TaskNotFound):
            await store.add_run(task_id="missing-task", attempt=1)
        with pytest.raises(ValueError):
            await store.add_run(attempt=1)  # missing task_id
        with pytest.raises(ValueError):
            await store.finish_run(run3["id"], "bogus")


# ---------------------------------------------------------------------------
# verifications (append-only) / artifacts / role decisions / worktrees
# ---------------------------------------------------------------------------


async def test_final_verification_unique_and_merge_gate_scope(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="verify flow")
        draft = await store.add_verification(
            task_id="t1", attempt=1, verdict="fail", final=False, scope="task_verify"
        )
        assert draft["final"] is False and draft["created_at"]

        final = await store.add_verification(
            task_id="t1",
            attempt=1,
            verdict="pass",
            final=True,
            scope="task_verify",
            verified_tree_sha="tree1",
            verified_patch_sha256="patch1",
            base_sha="base0",
            contract_version=1,
            contract_hash="hash1",
            checks=[{"id": "unit", "status": "pass", "exit_code": 0}],
            evidence={"checks": {"unit": {"exit_code": 0}}},
        )
        assert final["id"].startswith("ver_")
        assert final["final"] is True
        assert final["checks"][0]["id"] == "unit"
        assert final["evidence"]["checks"]["unit"]["exit_code"] == 0
        assert final["verified_tree_sha"] == "tree1"

        with pytest.raises(FinalVerificationConflict):
            await store.add_verification(
                task_id="t1", attempt=1, verdict="fail", final=True, scope="task_verify"
            )

        # another attempt is a separate final slot
        attempt2 = await store.add_verification(
            task_id="t1", attempt=2, verdict="fail", final=True, scope="task_verify"
        )
        assert attempt2["attempt"] == 2
        with pytest.raises(FinalVerificationConflict):
            await store.add_verification(
                task_id="t1", attempt=2, verdict="pass", final=True, scope="task_verify"
            )

        # merge_gate rows never participate in the final unique constraint
        gate1 = await store.add_verification(
            task_id="t1",
            attempt=1,
            verdict="pass",
            final=True,
            scope="merge_gate",
            checks=[{"id": "diff", "status": "pass"}],
        )
        gate2 = await store.add_verification(
            task_id="t1", attempt=1, verdict="fail", final=True, scope="merge_gate"
        )
        assert gate1["scope"] == "merge_gate" and gate2["scope"] == "merge_gate"

        rows = await store.list_verifications("t1")
        assert len(rows) == 5
        task_verify_attempt1 = await store.list_verifications(
            "t1", scope="task_verify", attempt=1, final_only=True
        )
        assert [row["id"] for row in task_verify_attempt1] == [final["id"]]
        assert [row["id"] for row in await store.list_verifications("t1", scope="merge_gate")] == [
            gate1["id"],
            gate2["id"],
        ]
        latest = await store.get_final_verification("t1")
        assert latest is not None and latest["id"] == attempt2["id"]
        first = await store.get_final_verification("t1", attempt=1)
        assert first is not None and first["id"] == final["id"]
        assert await store.get_final_verification("t1", scope="merge_gate", attempt=1) is not None

        with pytest.raises(ValueError):
            await store.add_verification(task_id="t1", verdict="pass", scope="bogus")
        with pytest.raises(ValueError):
            await store.add_verification(task_id="t1", verdict="great")
        with pytest.raises(TaskNotFound):
            await store.add_verification(task_id="missing", verdict="pass")
        with pytest.raises(ValueError):
            await store.add_verification(verdict="pass")


async def test_artifacts_role_decisions_and_worktree_projection(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="misc flow")
        artifact = await store.add_artifact(
            task_id="t1",
            run_id="run_x",
            kind="diff",
            retention="evidence",
            path="/artifacts/t1/diff.patch",
            sha256="deadbeef",
            bytes=42,
            meta={"files": ["a.py", "b.py"]},
        )
        assert artifact["id"].startswith("art_")
        assert artifact["meta"] == {"files": ["a.py", "b.py"]}
        assert artifact["bytes"] == 42
        await store.add_artifact(task_id="t1", kind="scratch", path="/tmp/log.txt")
        assert len(await store.list_artifacts("t1")) == 2
        assert [row["id"] for row in await store.list_artifacts("t1", kind="diff")] == [
            artifact["id"]
        ]
        assert [row["id"] for row in await store.list_artifacts("t1", run_id="run_x")] == [
            artifact["id"]
        ]
        with pytest.raises(TaskNotFound):
            await store.add_artifact(task_id="missing", path="/x")

        decision = await store.add_role_decision(
            task_id="t1",
            run_id="run_1",
            attempt=2,
            phase="execute",
            from_role="execute",
            chosen_role="escalate",
            model_ref="deepseek-mainland/deepseek-v4-pro",
            reason="consecutive_failures",
            budget={"used_tokens": 100},
        )
        assert decision["id"].startswith("role_")
        assert decision["budget"] == {"used_tokens": 100}
        assert decision["chosen_role"] == "escalate"
        decisions = await store.list_role_decisions("t1")
        assert len(decisions) == 1 and decisions[0]["id"] == decision["id"]
        with pytest.raises(TaskNotFound):
            await store.add_role_decision(task_id="missing", chosen_role="execute")

        records = [
            {
                "role": "task",
                "repo_root": "/repo",
                "path": "/home/worktrees/repo/t1",
                "branch": task_branch("t1"),
                "status": "active",
                "head_sha": "abc",
            },
            {
                "role": "worker",
                "session_id": "ses_w1",
                "path": "/home/worktrees/repo/t1/sub1",
                "branch": "nini/task/t1/sub/sub1",
                "status": "merged",
            },
        ]
        projected = await store.set_worktree_projection("t1", records)
        assert len(projected) == 2
        assert {row["role"] for row in projected} == {"task", "worker"}
        assert all(row["task_id"] == "t1" and row["id"].startswith("wt_") for row in projected)
        assert len(await store.list_worktrees()) == 2
        assert len(await store.list_worktrees(status="merged")) == 1

        # projection is replaced as a whole on every reconciliation
        replaced = await store.set_worktree_projection(
            "t1", [{"role": "task", "path": "/home/worktrees/repo/t1", "status": "active"}]
        )
        assert len(replaced) == 1 and replaced[0]["role"] == "task"
        assert len(await store.list_worktrees("t1")) == 1

        with pytest.raises(ValueError):
            await store.set_worktree_projection("t1", [{"task_id": "other", "role": "task"}])
        with pytest.raises(TaskNotFound):
            await store.set_worktree_projection("missing", [])


# ---------------------------------------------------------------------------
# budget ledger
# ---------------------------------------------------------------------------


async def test_account_usage_accumulates_and_serialises(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="budget flow")
        first = await store.account_usage(
            "t1",
            tokens=1000,
            seconds=1.5,
            tool_ms=200,
            steps=2,
            tokens_in=600,
            tokens_out=400,
            cached_tokens=100,
            reasoning_tokens=50,
        )
        assert first["total_tokens_used"] == 1000
        assert first["active_ms_used"] == 1500
        assert first["tool_ms_used"] == 200
        used = first["budget_used"]
        assert used["tokens"] == 1000
        assert used["seconds"] == 1.5
        assert used["tool_ms"] == 200
        assert used["steps"] == 2
        assert used["tokens_in"] == 600 and used["tokens_out"] == 400
        assert used["cached_tokens"] == 100 and used["reasoning_tokens"] == 50

        second = await store.account_usage("t1", tokens=500, seconds=0.25, tool_ms=100, steps=1)
        assert second["total_tokens_used"] == 1500
        assert second["active_ms_used"] == 1750
        assert second["tool_ms_used"] == 300
        assert second["budget_used"]["seconds"] == 1.75
        assert second["budget_used"]["steps"] == 3

        # concurrent writers are serialised by the store lock; nothing is lost
        await asyncio.gather(*(store.account_usage("t1", tokens=100) for _ in range(10)))
        final = await store.get_task("t1")
        assert final["total_tokens_used"] == 1500 + 1000
        assert final["budget_used"]["tokens"] == 2500

        with pytest.raises(TaskNotFound):
            await store.account_usage("missing", tokens=1)


# ---------------------------------------------------------------------------
# outbox pruning
# ---------------------------------------------------------------------------


async def test_outbox_publish_prune_overflow_keeps_50_and_marks_resync(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="one", project_id="p1")
        await store.create_task(id="t2", title="two", project_id="p1")
        await _clear_outbox(store)
        audit_before = len(await store.list_audit())

        t1_seqs = [
            (await store.append_outbox("t1", "task.updated", {"n": i}))["seq"] for i in range(60)
        ]
        t2_seqs = [
            (await store.append_outbox("t2", "task.updated", {"n": i}))["seq"] for i in range(60)
        ]
        assert len(await store.list_outbox(limit=1000)) == 120

        # publish the oldest 5 of t1; marking is idempotent
        assert await store.mark_outbox_published(t1_seqs[:5]) == 5
        assert await store.mark_outbox_published(t1_seqs[:5]) == 0
        assert await store.mark_outbox_published([]) == 0

        result = await store.prune_outbox(FUTURE_CUTOFF, max_rows=100, max_age_days=7)
        # 5 published rows dropped; t1 keeps its latest 50 unpublished (55 left -> 5 dropped),
        # t2 keeps its latest 50 unpublished (60 left -> 10 dropped) => exactly 100 remain.
        assert result["published_deleted"] == 5
        assert result["unpublished_deleted"] == 15
        assert result["deleted"] == 20
        assert result["resync_required"] == ["t1", "t2"]
        assert result["remaining"] == 100

        kept_t1 = await store.list_outbox(task_id="t1", limit=1000)
        kept_t2 = await store.list_outbox(task_id="t2", limit=1000)
        assert [row["seq"] for row in kept_t1] == t1_seqs[-50:]
        assert [row["seq"] for row in kept_t2] == t2_seqs[-50:]
        assert all(row["published_at"] is None for row in kept_t1 + kept_t2)

        t1_task = await store.get_task("t1")
        t2_task = await store.get_task("t2")
        assert t1_task["resync_required"] is True and t1_task["resync_required_at"]
        assert t2_task["resync_required"] is True and t2_task["resync_required_at"]
        assert (await store.snapshot("t1"))["resync_required"] is True

        # audit is long-term and untouched by outbox pruning
        assert len(await store.list_audit()) == audit_before
        snap = await store.snapshot("t1")
        assert any(row["type"] == "task.created" for row in snap["audit"])


async def test_outbox_prune_aged_unpublished_and_published_cutoff(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t3", title="aged")
        await _clear_outbox(store)

        old_ts = "2020-01-01T00:00:00+00:00"
        old_seqs = [
            (await store.append_outbox("t3", "task.updated", {"n": i}, ts=old_ts))["seq"]
            for i in range(5)
        ]
        recent_seqs = [
            (await store.append_outbox("t3", "task.updated", {"n": i}))["seq"] for i in range(50)
        ]

        # aged unpublished rows outside the protected last-50 tail are deleted
        result = await store.prune_outbox(
            "1970-01-01T00:00:00+00:00", max_rows=100_000, max_age_days=7
        )
        assert result["published_deleted"] == 0
        assert result["unpublished_deleted"] == 5
        assert result["resync_required"] == ["t3"]
        assert result["remaining"] == 50
        remaining = await store.list_outbox(task_id="t3", limit=1000)
        assert [row["seq"] for row in remaining] == recent_seqs
        assert not (set(old_seqs) & {row["seq"] for row in remaining})

        # published rows are trimmed by published cutoff (or age), never audit
        await store.create_task(id="t4", title="published")
        await _clear_outbox(store)
        published = [
            (await store.append_outbox("t4", "task.updated", {"n": i}))["seq"] for i in range(3)
        ]
        assert await store.mark_outbox_published(published) == 3
        # cutoff in the past / huge max age -> nothing deleted
        keep = await store.prune_outbox(
            "1970-01-01T00:00:00+00:00", max_rows=100_000, max_age_days=3650
        )
        assert keep["deleted"] == 0
        assert len(await store.list_outbox(task_id="t4")) == 3
        # future publish cutoff -> published rows deleted
        trimmed = await store.prune_outbox(
            FUTURE_CUTOFF, max_rows=100_000, max_age_days=3650
        )
        assert trimmed["published_deleted"] == 3
        assert trimmed["unpublished_deleted"] == 0
        assert trimmed["resync_required"] == []
        assert await store.list_outbox(task_id="t4") == []


# ---------------------------------------------------------------------------
# snapshot
# ---------------------------------------------------------------------------


async def test_snapshot_incremental_and_missing_task(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        assert await store.snapshot("missing") is None
        await store.create_task(id="t1", title="snap")
        await _walk(store, "t1", "planning", "executing")
        run = await store.add_run(task_id="t1", attempt=1, phase="execute", role="execute")
        await store.add_artifact(task_id="t1", run_id=run["id"], kind="diff", sha256="a" * 64)
        await store.add_role_decision(
            task_id="t1", run_id=run["id"], phase="execute", chosen_role="execute", model_ref="m"
        )
        await store.add_verification(
            task_id="t1", attempt=1, verdict="pass", final=True, scope="task_verify"
        )
        await store.set_worktree_projection(
            "t1", [{"role": "task", "path": "/wt/t1", "branch": task_branch("t1")}]
        )

        snap = await store.snapshot("t1")
        assert snap is not None
        assert snap["task"]["id"] == "t1" and snap["task"]["status"] == "executing"
        assert len(snap["runs"]) == 1 and snap["runs"][0]["id"] == run["id"]
        assert len(snap["artifacts"]) == 1
        assert len(snap["verifications"]) == 1
        assert len(snap["role_decisions"]) == 1
        assert len(snap["worktrees"]) == 1 and snap["worktrees"][0]["role"] == "task"
        assert snap["resync_required"] is False
        assert snap["generated_at"]

        events = snap["events"]
        # create + 2 transitions + verification? outbox only from create/transitions
        assert [event["type"] for event in events][:3] == [
            "task.created",
            "task.transitioned",
            "task.transitioned",
        ]
        assert snap["last_task_seq"] == events[-1]["seq"]
        assert snap["since_task_seq"] == 0

        # incremental replay: nothing new
        again = await store.snapshot("t1", since_task_seq=snap["last_task_seq"])
        assert again["events"] == []
        assert again["last_task_seq"] == snap["last_task_seq"]

        await store.transition("t1", "verifying", "phase_done")
        delta = await store.snapshot("t1", since_task_seq=snap["last_task_seq"])
        assert len(delta["events"]) == 1
        assert delta["events"][0]["payload"]["to"] == "verifying"
        assert delta["last_task_seq"] > snap["last_task_seq"]


# ---------------------------------------------------------------------------
# metrics
# ---------------------------------------------------------------------------


async def test_metrics_aggregates_and_project_filter(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        # t_pass: first-attempt pass, role escalation + artifact + worktree
        await store.create_task(id="t_pass", title="pass", project_id="p1")
        await _walk(
            store, "t_pass", "planning", "executing", "verifying", "passed"
        )
        await store.add_verification(
            task_id="t_pass", attempt=1, verdict="pass", final=True, scope="task_verify"
        )
        await store.add_role_decision(
            task_id="t_pass", phase="execute", chosen_role="execute", model_ref="m1"
        )
        await store.add_role_decision(
            task_id="t_pass",
            phase="execute",
            chosen_role="escalate",
            model_ref="m2",
            reason="consecutive_failures",
        )
        await store.add_artifact(task_id="t_pass", kind="diff", bytes=123)
        await store.set_worktree_projection(
            "t_pass", [{"role": "task", "path": "/wt/t_pass", "status": "active"}]
        )
        await store.add_run(task_id="t_pass", attempt=1, status="finished")

        # t_fail: failed after verification failure (needs_human -> reject)
        await store.create_task(id="t_fail", title="fail", project_id="p1")
        await _walk(store, "t_fail", "planning", "executing", "verifying")
        await store.add_verification(
            task_id="t_fail",
            attempt=1,
            verdict="fail",
            final=True,
            scope="task_verify",
            failure_class="test",
        )
        await store.transition("t_fail", "needs_human", "verification_exhausted")
        await store.transition("t_fail", "failed", "rejected")
        await store.add_run(task_id="t_fail", attempt=1, status="finished")

        # t_run: still in progress with an active run
        await store.create_task(id="t_run", title="running", project_id="p1")
        await _walk(store, "t_run", "planning", "executing")
        await store.add_run(task_id="t_run", attempt=1, phase="execute", role="execute")

        # t_cancel: cancelled from planning (excluded from pass-rate denominator)
        await store.create_task(id="t_cancel", title="cancel", project_id="p1")
        await _walk(store, "t_cancel", "planning", "cancelled")

        # another project, still pending
        await store.create_task(id="t_other", title="other", project_id="p2")

        metrics = await store.metrics()
        assert metrics["tasks"]["total"] == 5
        assert metrics["tasks"]["by_status"] == {
            "passed": 1,
            "failed": 1,
            "executing": 1,
            "cancelled": 1,
            "pending": 1,
        }
        assert metrics["tasks"]["passed"] == 1
        assert metrics["tasks"]["failed"] == 1
        assert metrics["tasks"]["cancelled"] == 1
        assert metrics["tasks"]["in_progress"] == 2  # executing + pending
        assert metrics["tasks"]["reverted_total"] == 0
        assert metrics["delivered_pass_rate"] == pytest.approx(0.5)

        verifications = metrics["verifications"]
        assert verifications["final"] == 2
        assert verifications["pass"] == 1
        assert verifications["fail"] == 1
        assert verifications["error"] == 0
        assert verifications["by_failure_class"] == {"test": 1}
        assert verifications["first_pass"] == 1
        assert verifications["first_pass_rate"] == pytest.approx(0.5)
        assert verifications["avg_attempts"] == pytest.approx(1.0)

        runs = metrics["runs"]
        assert runs["total"] == 3
        assert runs["by_status"] == {"running": 1, "finished": 2}

        assert metrics["role_decisions"] == {"total": 2, "escalations": 1}
        assert metrics["worktrees"] == {"total": 1, "active": 1}
        assert metrics["artifacts"] == {"total": 1, "bytes": 123}
        assert metrics["outbox"]["total"] > 0
        assert metrics["outbox"]["unpublished"] == metrics["outbox"]["total"]
        assert metrics["audit"]["total"] > 0

        p1 = await store.metrics(project_id="p1")
        assert p1["tasks"]["total"] == 4
        assert p1["tasks"]["in_progress"] == 1
        assert p1["tasks"]["cancelled"] == 1
        assert p1["delivered_pass_rate"] == pytest.approx(0.5)

        p2 = await store.metrics(project_id="p2")
        assert p2["tasks"]["total"] == 1
        assert p2["tasks"]["by_status"] == {"pending": 1}
        assert p2["delivered_pass_rate"] is None
        assert p2["verifications"]["final"] == 0
        assert p2["verifications"]["first_pass_rate"] is None
        assert p2["verifications"]["avg_attempts"] is None
        assert p2["role_decisions"] == {"total": 0, "escalations": 0}


async def test_metrics_counts_reverted_and_reopens(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="false done")
        await _walk(store, "t1", "planning", "executing", "verifying", "passed")
        await store.add_verification(
            task_id="t1", attempt=1, verdict="pass", final=True, scope="task_verify"
        )
        await store.transition("t1", "reverted", "false_done")
        # reopened task gets an attempt 2 final verification and fails
        await store.transition("t1", "executing", "reopen")
        await _walk(store, "t1", "verifying", "needs_human")
        await store.add_verification(
            task_id="t1",
            attempt=2,
            verdict="fail",
            final=True,
            scope="task_verify",
            failure_class="code",
        )
        await store.transition("t1", "failed", "rejected")

        metrics = await store.metrics()
        assert metrics["tasks"]["passed"] == 0
        assert metrics["tasks"]["failed"] == 1
        assert metrics["tasks"]["reverted"] == 0
        assert metrics["tasks"]["reverted_total"] == 1
        assert metrics["delivered_pass_rate"] == 0.0
        assert metrics["verifications"]["final"] == 2
        assert metrics["verifications"]["pass"] == 1
        assert metrics["verifications"]["fail"] == 1
        assert metrics["verifications"]["avg_attempts"] == pytest.approx(2.0)
        assert metrics["verifications"]["first_pass_rate"] == pytest.approx(1.0)


# ---------------------------------------------------------------------------
# audit + concurrency
# ---------------------------------------------------------------------------


async def test_audit_append_only_and_filters(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="audit")
        await store.create_task(id="t2", title="audit2")
        first = await store.append_audit(
            "t1", "permission.resolved", {"tool": "write", "decision": "allow"}, actor="gate"
        )
        second = await store.append_audit("t1", "role.decided", {"role": "escalate"})
        await store.append_audit("t2", "permission.resolved", {"tool": "bash"})

        all_rows = await store.list_audit()
        assert [row["id"] for row in all_rows] == sorted(row["id"] for row in all_rows)
        assert all_rows[0]["type"] == "task.created"
        assert first["payload"] == {"tool": "write", "decision": "allow"}
        assert first["actor"] == "gate"
        assert second["id"] > first["id"]

        since = await store.list_audit("t1", since_id=first["id"])
        assert [row["id"] for row in since] == [second["id"]]
        typed = await store.list_audit(type="permission.resolved")
        assert {row["task_id"] for row in typed} == {"t1", "t2"}
        assert len(await store.list_audit("t1", type="role.decided")) == 1
        assert len(await store.list_audit("t2")) == 2  # created + permission

        with pytest.raises(ValueError):
            await store.append_audit("t1", "")
        with pytest.raises(TaskNotFound):
            await store.append_audit("missing", "task.updated")


async def test_concurrent_calls_are_serialised(tmp_path):
    async with open_store(tmp_path / "nini.db") as store:
        await store.create_task(id="t1", title="race")

        # two transitions from pending: exactly one wins, the other is rejected
        results = await asyncio.gather(
            store.transition("t1", "planning", "a"),
            store.transition("t1", "planning", "b"),
            return_exceptions=True,
        )
        successes = [r for r in results if isinstance(r, dict)]
        errors = [r for r in results if isinstance(r, Exception)]
        assert len(successes) == 1
        assert len(errors) == 1 and isinstance(errors[0], InvalidTransition)
        audit = await store.list_audit("t1")
        assert len(audit) == 2  # task.created + exactly one transition

        await store.transition("t1", "executing", "go")
        run_results = await asyncio.gather(
            *(store.add_run(task_id="t1", attempt=1) for _ in range(5)),
            return_exceptions=True,
        )
        runs = [r for r in run_results if isinstance(r, dict)]
        conflicts = [r for r in run_results if isinstance(r, ActiveRunConflict)]
        assert len(runs) == 1 and len(conflicts) == 4
        assert len(await store.list_runs("t1")) == 1


async def test_database_file_is_shared_with_legacy_schema(tmp_path):
    """Opening the store never drops or alters the legacy session tables."""
    db_path = tmp_path / "nini.db"
    async with open_store(db_path) as store:
        await store.create_task(id="t1", title="shared")
    conn = sqlite3.connect(db_path)
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        assert set(WORKSTATION_TABLES) <= tables
        row = conn.execute("SELECT title, status FROM tasks WHERE id = 't1'").fetchone()
        assert row == ("shared", "pending")
        payload = conn.execute(
            "SELECT payload_json FROM task_audit WHERE task_id = 't1' ORDER BY id LIMIT 1"
        ).fetchone()[0]
        assert json.loads(payload)["task_id"] == "t1"
    finally:
        conn.close()
