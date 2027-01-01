"""TaskOrchestrator state-machine tests for the Nini Agent Workstation.

Covers the full lifecycle (auto-detected + supplied contracts, retry/escalation,
needs_human approvals, verifier errors, noop/model-authored contracts, budget
reserve/exhaustion, worktree delivery + approve_merge, tree-mismatch guards),
plus events/outbox/audit, snapshot/detail/metrics and config handling.
"""

from __future__ import annotations

import asyncio
import inspect
import subprocess
from pathlib import Path
from typing import Any

import pytest
from nini_core.workstation import (
    DEFAULT_DIFF_DENY,
    AcceptanceContract,
    ExecResult,
    RoleConfig,
    Task,
    TaskOrchestrator,
    WorkstationConfig,
    WorkstationStore,
    WorktreeManager,
    budget_allows_phase,
    snapshot_tree,
    task_branch,
)
from nini_core.workstation import probes as probes_module

GATE_SCRIPT = """#!/usr/bin/env bash
set -e
if [ -f FAIL ]; then
  echo "gate: FAIL marker present"
  exit 1
fi
echo "gate ok"
"""


def _git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args], capture_output=True, text=True, check=False
    )
    if proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout.strip()


def make_repo(path: Path, files: dict[str, str] | None = None) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", str(path)], check=True, capture_output=True)
    _git(path, "config", "user.email", "t@example.com")
    _git(path, "config", "user.name", "Test")
    content: dict[str, str] = {
        "README.md": "demo\n",
        "src/app.py": "VALUE = 1\n",
        "scripts/gate.sh": GATE_SCRIPT,
        ".gitignore": "__pycache__/\n.pytest_cache/\n",
    }
    content.update(files or {})
    for rel, text in content.items():
        target = path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    _git(path, "add", "-A")
    _git(path, "commit", "-qm", "init")
    return path


class FakeVerifier:
    def __init__(self, replies: list[object] | None = None) -> None:
        self.replies = list(replies) if replies is not None else []
        self.payloads: list[dict[str, Any]] = []

    async def __call__(self, payload: dict[str, Any]) -> object:
        self.payloads.append(payload)
        if not self.replies:
            return {"verdict": "pass", "failures": [], "evidence": []}
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(reply, BaseException):
            raise reply
        if inspect.isawaitable(reply):
            return await reply
        return reply


class FakeExecutor:
    """Records every call; ``handler(task, attempt, feedback, work_cwd) -> ExecResult``."""

    def __init__(self, handler: Any = None) -> None:
        self.handler = handler
        self.calls: list[dict[str, Any]] = []

    def execute_calls(self) -> list[dict[str, Any]]:
        return [call for call in self.calls if call["phase"] == "execute"]

    async def __call__(
        self,
        task: Task,
        phase: str,
        model_ref: str | None,
        attempt: int,
        feedback: str | None,
        work_cwd: str,
    ) -> ExecResult:
        call = {
            "task_id": task.id,
            "phase": phase,
            "model_ref": model_ref,
            "attempt": attempt,
            "feedback": feedback,
            "cwd": work_cwd,
        }
        self.calls.append(call)
        if phase == "plan":
            return ExecResult(ok=True, summary="plan noop")
        if self.handler is None:
            return ExecResult(ok=True, summary="done", tokens_in=10, tokens_out=5)
        result = self.handler(task, attempt, feedback, Path(work_cwd))
        if inspect.isawaitable(result):
            result = await result
        return result


def gate_acceptance() -> dict[str, Any]:
    return {
        "version": 1,
        "required": [
            {
                "id": "diff",
                "type": "diff_scope",
                "allow": ["**"],
                "deny": list(DEFAULT_DIFF_DENY),
                "source": "detected",
            },
            {
                "id": "gate",
                "type": "command",
                "cmd": "bash scripts/gate.sh",
                "timeout_s": 30,
                "source": "detected",
            },
        ],
        "optional": [],
        "review": {"enabled": False},
    }


async def open_orch(
    tmp_path: Path,
    *,
    executor: Any = None,
    verifier: Any = None,
    config: Any = None,
    git: Any = None,
    publish: Any = None,
) -> tuple[WorkstationStore, TaskOrchestrator]:
    store = WorkstationStore(tmp_path / "nini.db")
    await store.open()
    orch = TaskOrchestrator(
        store,
        executor=executor,
        verifier=verifier,
        config=config,
        git=git,
        publish=publish,
        home=tmp_path / "ws-home",
    )
    return store, orch


def write_app(repo: Path, value: int) -> None:
    target = repo / "src" / "app.py"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(f"VALUE = {value}\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# 1) auto-detected contract -> planning -> executing -> verifying -> passed
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_auto_detected_contract_runs_to_passed_workspace(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, 2)
        return ExecResult(ok=True, summary="changed app", tokens_in=10, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    store, orch = await open_orch(tmp_path, executor=executor, verifier=verifier)
    try:
        task = await orch.create_task(goal="change app value", cwd=repo, title="value bump")
        assert task.id.startswith("task_")
        assert task.status == "pending"
        assert task.contract_version == 0
        assert task.budget["task_total_tokens"] == 3_000_000

        final = await orch.run_task(task.id)
        assert final is not None
        assert final.status == "passed"
        assert final.phase == "deliver"
        assert final.contract_version == 1
        assert final.contract_hash
        assert final.contract_approved_by == "auto"
        assert final.finished_at is not None

        plan_calls = [call for call in executor.calls if call["phase"] == "plan"]
        exec_calls = executor.execute_calls()
        assert len(plan_calls) == 1
        assert len(exec_calls) == 1
        assert exec_calls[0]["attempt"] == 1
        assert exec_calls[0]["model_ref"] is None
        assert exec_calls[0]["feedback"] is None
        assert exec_calls[0]["cwd"] == str(repo.resolve())

        runs = await store.list_runs(task.id)
        assert {run["phase"] for run in runs} == {"plan", "execute"}
        assert all(run["status"] == "finished" for run in runs)
        exec_run = next(run for run in runs if run["phase"] == "execute")
        assert exec_run["tokens_in"] == 10 and exec_run["tokens_out"] == 5

        verifications = await store.list_verifications(task.id, scope="task_verify")
        assert len(verifications) == 1
        v = verifications[0]
        assert v["verdict"] == "pass" and v["final"] is True
        assert v["attempt"] == 1
        assert v["verified_tree_sha"]
        assert v["verified_patch_sha256"]
        assert v["base_sha"] == _git(repo, "rev-parse", "HEAD")
        assert v["executor_run_id"] == exec_run["id"]
        snap_now = snapshot_tree(repo)
        assert snap_now["tree_sha"] == v["verified_tree_sha"]

        assert final.total_tokens_used == 15
        assert final.budget_used["tokens"] == 15

        audit_types = [row["type"] for row in await store.list_audit(task.id)]
        for expected in (
            "task.created",
            "task.phase_changed",
            "contract.frozen",
            "task.run.started",
            "task.run.finished",
            "verification.started",
            "verification.completed",
            "task.passed",
        ):
            assert expected in audit_types, expected

        # auto_start=True + wait()
        auto = await orch.create_task(goal="auto start task", cwd=repo, auto_start=True)
        awaited = await orch.wait(auto.id)
        assert awaited is not None and awaited.status == "passed"
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 2) verification fail -> retry attempt+1 -> passes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_failed_verification_retries_next_attempt_then_passes(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, attempt + 1)
        if attempt == 1:
            (work_cwd / "FAIL").write_text("marker\n", encoding="utf-8")
        else:
            (work_cwd / "FAIL").unlink(missing_ok=True)
        return ExecResult(ok=True, summary=f"attempt {attempt}", tokens_in=10, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    store, orch = await open_orch(tmp_path, executor=executor, verifier=verifier)
    try:
        task = await orch.create_task(goal="fix gate", cwd=repo)
        final = await orch.run_task(task.id)
        assert final is not None and final.status == "passed"

        finals = await store.list_verifications(task.id, scope="task_verify", final_only=True)
        assert [v["attempt"] for v in finals] == [1, 2]
        assert finals[0]["verdict"] == "fail"
        assert finals[0]["final"] is True
        assert finals[0]["failure_class"] == "code"
        assert finals[1]["verdict"] == "pass"
        assert finals[1]["final"] is True
        assert finals[1]["failure_class"] is None

        exec_calls = executor.execute_calls()
        assert [call["attempt"] for call in exec_calls] == [1, 2]
        assert exec_calls[0]["feedback"] is None
        assert exec_calls[1]["feedback"] is not None
        assert "attempt 1" in exec_calls[1]["feedback"]
        assert "gate" in exec_calls[1]["feedback"]

        runs = [run for run in await store.list_runs(task.id) if run["phase"] == "execute"]
        assert [run["attempt"] for run in runs] == [1, 2]
        assert final.total_tokens_used == 30
        audit_types = [row["type"] for row in await store.list_audit(task.id)]
        assert audit_types.count("verification.completed") == 2
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 3) two consecutive failures -> escalate model on the next attempt
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_escalation_model_after_two_consecutive_failures(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, attempt + 1)
        if attempt < 3:
            (work_cwd / "FAIL").write_text("marker\n", encoding="utf-8")
        else:
            (work_cwd / "FAIL").unlink(missing_ok=True)
        return ExecResult(ok=True, summary=f"attempt {attempt}", tokens_in=5, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    config = WorkstationConfig(
        roles={"execute": "m/exec", "escalate": "m/esc", "verify": "m/verify"},
        max_verification_attempts=3,
        escalate_after_failures=2,
    )
    store, orch = await open_orch(
        tmp_path, executor=executor, verifier=verifier, config=config
    )
    try:
        task = await orch.create_task(goal="escalate me", cwd=repo)
        final = await orch.run_task(task.id)
        assert final is not None and final.status == "passed"

        exec_calls = executor.execute_calls()
        assert [(call["attempt"], call["model_ref"]) for call in exec_calls] == [
            (1, "m/exec"),
            (2, "m/exec"),
            (3, "m/esc"),
        ]

        decisions = await store.list_role_decisions(task.id)
        execute_decisions = [d for d in decisions if d["phase"] == "execute"]
        assert [d["attempt"] for d in execute_decisions] == [1, 2, 3]
        assert [d["model_ref"] for d in execute_decisions] == [
            "m/exec",
            "m/exec",
            "m/esc",
        ]
        escalated = execute_decisions[-1]
        assert escalated["chosen_role"] == "escalate"
        assert escalated["reason"] == "consecutive_failures"
        assert escalated["budget"]["tokens_used"] >= 0
        assert escalated["budget"]["tokens_cap"] == task.budget["execute_cap_tokens"]

        verify_decisions = [d for d in decisions if d["phase"] == "verify"]
        assert verify_decisions and all(d["model_ref"] == "m/verify" for d in verify_decisions)

        metrics = await store.metrics()
        assert metrics["role_decisions"]["escalations"] == 1
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 4) attempts exhausted / no progress -> needs_human + approval transitions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_exhausted_attempts_retry_new_attempt_and_revise_contract(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    always_fail = {"enabled": True}

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, attempt + 1)
        if always_fail["enabled"]:
            (work_cwd / "FAIL").write_text(f"attempt {attempt}\n", encoding="utf-8")
        else:
            (work_cwd / "FAIL").unlink(missing_ok=True)
        return ExecResult(ok=True, summary=f"attempt {attempt}", tokens_in=5, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    store, orch = await open_orch(tmp_path, executor=executor, verifier=verifier)
    try:
        task = await orch.create_task(goal="never passes", cwd=repo)
        final = await orch.run_task(task.id)
        assert final is not None
        assert final.status == "needs_human"
        assert final.blocked_from == "verifying"
        finals = await store.list_verifications(task.id, scope="task_verify", final_only=True)
        assert [v["verdict"] for v in finals] == ["fail", "fail", "fail"]
        audits = await store.list_audit(task.id, type="task.needs_human")
        assert audits[-1]["payload"]["reason"] == "attempts_exhausted"

        # approve retry_new_attempt -> executing (new attempt 4), still fails -> needs_human
        started = await orch.approve_task(task.id, action="retry_new_attempt", actor="host")
        assert started.status == "executing"
        waited = await orch.wait(task.id)
        assert waited is not None and waited.status == "needs_human"
        runs = [r for r in await store.list_runs(task.id) if r["phase"] == "execute"]
        assert [r["attempt"] for r in runs] == [1, 2, 3, 4]

        # now the executor succeeds; retry_task creates attempt 5 and passes
        always_fail["enabled"] = False
        retried = await orch.retry_task(task.id, reason="fixed", actor="host")
        assert retried.status == "executing"
        passed = await orch.wait(task.id)
        assert passed is not None and passed.status == "passed"
        finals = await store.list_verifications(task.id, scope="task_verify", final_only=True)
        assert finals[-1]["attempt"] == 5 and finals[-1]["verdict"] == "pass"

        # reopen a passed task: new attempt (6) runs and passes again
        reopened = await orch.retry_task(task.id, reason="reopen")
        assert reopened.status == "executing"
        again = await orch.wait(task.id)
        assert again is not None and again.status == "passed"
        finals = await store.list_verifications(task.id, scope="task_verify", final_only=True)
        assert finals[-1]["attempt"] == 6 and finals[-1]["verdict"] == "pass"

        # needs_human -> revise_contract -> planning with contract_version+1
        bad_verifier_task = await orch.create_task(goal="verifier error task", cwd=repo)
        always_fail["enabled"] = False
        verifier.replies = ["not json at all"]
        await orch.run_task(bad_verifier_task.id)
        blocked = await orch.get_task(bad_verifier_task.id)
        assert blocked is not None and blocked.status == "needs_human"
        assert blocked.blocked_from == "verifying"
        revised = await orch.approve_task(
            bad_verifier_task.id, action="revise_contract", actor="host"
        )
        assert revised.status == "planning"
        assert revised.contract_version == 2
        assert revised.acceptance is None
        assert revised.contract_hash is None
        audit_types = [row["type"] for row in await store.list_audit(bad_verifier_task.id)]
        assert "task.contract_revise_requested" in audit_types
        # re-planning after revise keeps the bumped version and keeps failing on verifier
        verifier.replies = ["still bad"]
        replanned = await orch.run_task(bad_verifier_task.id)
        assert replanned is not None and replanned.status == "needs_human"
        assert replanned.contract_version == 2

        # reject from needs_human -> failed; cancel from needs_human -> cancelled
        reject_task = await orch.create_task(goal="reject me", cwd=repo)
        always_fail["enabled"] = True
        await orch.run_task(reject_task.id)
        rejected = await orch.approve_task(reject_task.id, action="reject", actor="host")
        assert rejected.status == "failed"
        cancelled_task = await orch.create_task(goal="cancel me", cwd=repo)
        await orch.run_task(cancelled_task.id)
        cancelled = await orch.cancel_task(cancelled_task.id, reason="stop")
        assert cancelled.status == "cancelled"
        with pytest.raises(ValueError):
            await orch.cancel_task(cancelled_task.id)
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 5) invalid verifier JSON -> verifier_error -> needs_human (+ extend_budget rules)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_verifier_error_blocks_pass_and_requires_combined_budget_retry(
    tmp_path: Path,
) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, attempt + 2)
        return ExecResult(ok=True, summary="edit", tokens_in=5, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier(["not-json {{"])
    store, orch = await open_orch(tmp_path, executor=executor, verifier=verifier)
    try:
        task = await orch.create_task(goal="verifier breaks", cwd=repo)
        final = await orch.run_task(task.id)
        assert final is not None
        assert final.status == "needs_human"
        assert final.blocked_from == "verifying"
        # two verifier calls (first + one retry), never a default pass
        assert len(verifier.payloads) == 2
        verifications = await store.list_verifications(task.id, scope="task_verify")
        assert len(verifications) == 1
        assert verifications[0]["verdict"] == "error"
        assert verifications[0]["failure_class"] == "verifier_error"
        assert verifications[0]["final"] is True

        # approve from blocked_from=verifying is not a legal single action
        with pytest.raises(ValueError):
            await orch.approve_task(task.id, action="approve")
        # bare extend_budget from verifying must be combined with retry_new_attempt
        with pytest.raises(ValueError):
            await orch.extend_budget(task.id, tokens=1000)
        budget_before = (await orch.get_task(task.id)).budget["task_total_tokens"]
        combined = await orch.approve_task(
            task.id, action="extend_budget+retry_new_attempt", actor="host"
        )
        assert combined.status == "executing"
        assert combined.budget["task_total_tokens"] == budget_before + 1_000_000
        waited = await orch.wait(task.id)
        assert waited is not None and waited.status == "needs_human"
        verifications = await store.list_verifications(task.id, scope="task_verify")
        assert [v["attempt"] for v in verifications] == [1, 2]
        assert all(v["verdict"] == "error" for v in verifications)
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 6) noop / model-authored contracts need approval or are rejected
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_noop_and_model_authored_contracts(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    verifier = FakeVerifier()
    store, orch = await open_orch(tmp_path, verifier=verifier)
    try:
        # trivial command `true` is rejected by the validator -> needs_human(planning)
        trivial = {
            "version": 1,
            "required": [
                {
                    "id": "diff",
                    "type": "diff_scope",
                    "allow": ["**"],
                    "deny": list(DEFAULT_DIFF_DENY),
                    "source": "model",
                },
                {"id": "noop", "type": "command", "cmd": "true", "source": "model"},
            ],
            "optional": [],
        }
        task_a = await orch.create_task(goal="noop check", cwd=repo, acceptance=trivial)
        final_a = await orch.run_task(task_a.id)
        assert final_a is not None
        assert final_a.status == "needs_human"
        assert final_a.blocked_from == "planning"
        invalid = await store.list_audit(task_a.id, type="task.contract_invalid")
        assert any(
            any(str(err).startswith("trivial_command") for err in row["payload"]["errors"])
            for row in invalid
        )
        # revise_contract from planning is allowed
        revised = await orch.approve_task(task_a.id, action="revise_contract")
        assert revised.status == "planning"
        assert revised.contract_version == 1

        # undetectable repo -> needs_human(planning) missing contract
        empty_repo = tmp_path / "empty-repo"
        empty_repo.mkdir()
        subprocess.run(["git", "init", "-q", str(empty_repo)], check=True, capture_output=True)
        _git(empty_repo, "config", "user.email", "t@example.com")
        _git(empty_repo, "config", "user.name", "Test")
        (empty_repo / "notes.txt").write_text("nothing to run\n", encoding="utf-8")
        _git(empty_repo, "add", "-A")
        _git(empty_repo, "commit", "-qm", "init")
        task_none = await orch.create_task(goal="no contract", cwd=empty_repo)
        final_none = await orch.run_task(task_none.id)
        assert final_none is not None and final_none.status == "needs_human"
        assert final_none.blocked_from == "planning"
        rows = await store.list_audit(task_none.id, type="task.contract_invalid")
        assert "no_contract" in rows[-1]["payload"]["errors"]

        # model-authored but valid contract -> awaiting_plan_approval (no auto freeze)
        pytest_repo = make_repo(
            tmp_path / "pytest-repo",
            files={"tests/test_ok.py": "def test_ok():\n    assert True\n"},
        )
        model_contract = {
            "version": 1,
            "required": [
                {
                    "id": "diff",
                    "type": "diff_scope",
                    "allow": ["**"],
                    "deny": list(DEFAULT_DIFF_DENY),
                    "source": "model",
                },
                {
                    "id": "tests",
                    "type": "command",
                    "cmd": "pytest -q tests",
                    "timeout_s": 60,
                    "source": "model",
                },
            ],
            "optional": [],
            "review": {"enabled": False},
        }
        task_b = await orch.create_task(
            goal="needs approval", cwd=pytest_repo, acceptance=model_contract
        )
        waiting = await orch.run_task(task_b.id)
        assert waiting is not None
        assert waiting.status == "awaiting_plan_approval"
        assert waiting.contract_version == 1
        assert waiting.contract_hash
        assert waiting.contract_approved_by is None
        # reject from awaiting_plan_approval -> cancelled
        rejected = await orch.approve_task(task_b.id, action="reject", actor="host")
        assert rejected.status == "cancelled"

        task_c = await orch.create_task(
            goal="approve me", cwd=pytest_repo, acceptance=model_contract
        )
        await orch.run_task(task_c.id)
        approved = await orch.approve_task(task_c.id, action="approve", actor="host")
        assert approved.status == "executing"
        assert approved.contract_approved_by == "host"
        done = await orch.wait(task_c.id)
        assert done is not None and done.status == "passed"
        assert len(verifier.payloads) >= 1

        # awaiting_plan_approval -> revise goes back to planning
        task_d = await orch.create_task(
            goal="revise plan", cwd=pytest_repo, acceptance=model_contract
        )
        await orch.run_task(task_d.id)
        back = await orch.approve_task(task_d.id, action="revise", actor="host")
        assert back.status == "planning"

        # auto_freeze disabled -> even a detected contract waits for approval
        strict = WorkstationConfig(auto_freeze=False)
        store2, orch2 = await open_orch(tmp_path / "strict", verifier=verifier, config=strict)
        try:
            task_e = await orch2.create_task(goal="manual freeze", cwd=repo)
            waited = await orch2.run_task(task_e.id)
            assert waited is not None
            assert waited.status == "awaiting_plan_approval"
            approved_e = await orch2.approve_task(task_e.id, action="approve")
            assert approved_e.status == "executing"
            done_e = await orch2.wait(task_e.id)
            assert done_e is not None and done_e.status == "passed"
        finally:
            await orch2.close()

        # workstation disabled -> create_task refuses
        disabled = TaskOrchestrator(store, config=WorkstationConfig(enabled=False))
        with pytest.raises(RuntimeError):
            await disabled.create_task(goal="x", cwd=repo)
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 7) budget reserve / exhaustion -> needs_human; extend_budget unblocks
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_budget_exhaustion_needs_human_and_extend_budget(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, attempt + 1)
        if attempt == 1:
            return ExecResult(ok=True, summary="expensive", tokens_in=50, tokens_out=50)
        return ExecResult(ok=True, summary="cheap", tokens_in=5, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    store, orch = await open_orch(tmp_path, executor=executor, verifier=verifier)
    try:
        task = await orch.create_task(
            goal="budget blowout",
            cwd=repo,
            budget={
                "task_total_tokens": 100,
                "execute_cap_tokens": 85,
                "verify_reserve_tokens": 15,
            },
        )
        final = await orch.run_task(task.id)
        assert final is not None
        assert final.status == "needs_human"
        assert final.blocked_from == "executing"
        assert final.total_tokens_used == 100
        assert not await store.list_verifications(task.id)
        # 15% verification reserve is intact while execute is capped at 85%
        assert budget_allows_phase(final.budget, final.budget_used, "execute") is False
        assert budget_allows_phase(final.budget, final.budget_used, "verify") is True
        audit_types = [row["type"] for row in await store.list_audit(task.id)]
        assert "task.budget_exhausted" in audit_types

        # standalone extend_budget updates the ceiling and keeps needs_human
        extended = await orch.extend_budget(task.id, tokens=1000, actor="host")
        assert extended.status == "needs_human"
        assert extended.budget["task_total_tokens"] == 1100
        assert extended.budget["execute_cap_tokens"] >= 100
        assert "task.budget_extended" in [
            row["type"] for row in await store.list_audit(task.id)
        ]

        # extend_budget + approve resumes execution (attempt 2 is cheap -> passes)
        resumed = await orch.approve_task(task.id, action="extend_budget+approve", actor="host")
        assert resumed.status == "executing"
        passed = await orch.wait(task.id)
        assert passed is not None and passed.status == "passed"
        assert [call["attempt"] for call in executor.execute_calls()] == [1, 2]
        assert passed.total_tokens_used == 110

        # a task whose execute usage stays under the cap passes without needing reserve
        cheap_task = await orch.create_task(
            goal="cheap task",
            cwd=repo,
            budget={
                "task_total_tokens": 100,
                "execute_cap_tokens": 85,
                "verify_reserve_tokens": 15,
            },
        )
        cheap_executor_task = cheap_task.id
        executor.handler = lambda task, attempt, feedback, cwd: ExecResult(
            ok=True, summary="cheap", tokens_in=20, tokens_out=5
        )
        cheap_final = await orch.run_task(cheap_executor_task)
        assert cheap_final is not None and cheap_final.status == "passed"
        assert cheap_final.total_tokens_used == 25
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 8) worktree delivery: create -> verify -> awaiting_merge -> approve_merge -> passed
# ---------------------------------------------------------------------------


def _worktree_handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
    (work_cwd / "src").mkdir(parents=True, exist_ok=True)
    (work_cwd / "src" / "new.py").write_text(f"NEW = {attempt}\n", encoding="utf-8")
    return ExecResult(ok=True, summary="worktree edit", tokens_in=10, tokens_out=5)


@pytest.mark.asyncio
async def test_worktree_delivery_and_approve_merge_and_cleanup(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    home = tmp_path / "ws-home"
    manager = WorktreeManager(home)
    executor = FakeExecutor(_worktree_handler)
    verifier = FakeVerifier()
    store, orch = await open_orch(
        tmp_path, executor=executor, verifier=verifier, git=manager
    )
    try:
        task = await orch.create_task(
            goal="worktree change",
            cwd=repo,
            delivery_mode="worktree",
            isolation="worktree",
        )
        waiting = await orch.run_task(task.id)
        assert waiting is not None
        assert waiting.status == "awaiting_merge"
        assert waiting.phase == "deliver"
        assert waiting.base_ref == _git(repo, "rev-parse", "HEAD")

        exec_calls = executor.execute_calls()
        assert len(exec_calls) == 1
        worktree_cwd = Path(exec_calls[0]["cwd"])
        assert worktree_cwd != repo
        assert str(worktree_cwd).startswith(str(home / "worktrees"))
        assert (worktree_cwd / "src" / "new.py").read_text(encoding="utf-8") == "NEW = 1\n"
        # isolation: the user workspace is untouched until the merge is approved
        assert not (repo / "src" / "new.py").exists()
        assert _git(repo, "status", "--porcelain") == ""

        record = manager.find_task_worktree(task.id)
        assert record is not None
        assert record["branch"] == task_branch(task.id) == f"nini/task/{task.id}"
        assert record["base_sha"] == waiting.base_ref
        projected = await store.list_worktrees(task.id)
        assert len(projected) == 1
        assert projected[0]["role"] == "task"
        assert projected[0]["status"] == "active"
        assert projected[0]["path"] == str(worktree_cwd)

        final_verification = await store.get_final_verification(task.id)
        assert final_verification is not None
        assert final_verification["verdict"] == "pass"
        assert final_verification["verified_tree_sha"] == _git(
            worktree_cwd, "rev-parse", "HEAD^{tree}"
        )
        verified_tree = final_verification["verified_tree_sha"]

        merged = await orch.approve_merge(task.id, reason="looks good", actor="host")
        assert merged.status == "passed"
        assert (repo / "src" / "new.py").read_text(encoding="utf-8") == "NEW = 1\n"
        assert "src/new.py" in _git(repo, "status", "--porcelain")
        assert _git(repo, "write-tree") == verified_tree
        assert _git(repo, "rev-parse", "HEAD") == waiting.base_ref  # no commit on user branch
        assert (await store.list_worktrees(task.id))[0]["status"] == "merged"
        audit_types = [row["type"] for row in await store.list_audit(task.id)]
        assert "worktree.created" in audit_types
        assert "worktree.merged" in audit_types

        # merged worktrees are cleaned up (dir + branch) and the projection follows
        cleaned = await orch.cleanup_worktrees(task.id)
        assert str(worktree_cwd) in cleaned["removed"]
        assert not worktree_cwd.exists()
        assert manager.find_task_worktree(task.id) is None
        assert await store.list_worktrees(task.id) == []
        branches = _git(repo, "branch", "--format=%(refname:short)")
        assert task_branch(task.id) not in branches

        # tree changed after verification -> approve_merge refuses (no silent delivery)
        task2 = await orch.create_task(
            goal="worktree change 2",
            cwd=repo,
            delivery_mode="worktree",
            isolation="worktree",
        )
        waiting2 = await orch.run_task(task2.id)
        assert waiting2 is not None and waiting2.status == "awaiting_merge"
        record2 = manager.find_task_worktree(task2.id)
        assert record2 is not None
        Path(record2["path"]).joinpath("src", "sneaky.py").write_text("S = 1\n", encoding="utf-8")
        await manager.commit_all(record2["path"], "post-verification change")

        blocked = await orch.approve_merge(task2.id, actor="host")
        assert blocked.status == "needs_human"
        assert blocked.blocked_from == "awaiting_merge"
        reasons = [row["payload"].get("reason") for row in await store.list_audit(task2.id)]
        assert any(str(reason).startswith("tree_mismatch") for reason in reasons)
        # the post-verification change was never delivered to the user workspace
        assert not (repo / "src" / "sneaky.py").exists()
        assert "src/sneaky.py" not in _git(repo, "status", "--porcelain")
        # resume_merge from needs_human(awaiting_merge) returns to awaiting_merge
        resumed = await orch.approve_task(task2.id, action="resume_merge", actor="host")
        assert resumed.status == "awaiting_merge"
    finally:
        await orch.close()


@pytest.mark.asyncio
async def test_workspace_tree_change_after_verification_blocks_pass(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, 7)
        return ExecResult(ok=True, summary="edit", tokens_in=5, tokens_out=5)

    async def sneaky_verifier(payload: dict[str, Any]) -> dict[str, Any]:
        # simulate "verify A, deliver B": the tree changes during verification
        (repo / "EXTRA.txt").write_text("appeared after probes\n", encoding="utf-8")
        return {"verdict": "pass", "failures": [], "evidence": []}

    executor = FakeExecutor(handler)
    store, orch = await open_orch(tmp_path, executor=executor, verifier=sneaky_verifier)
    try:
        task = await orch.create_task(goal="tree changes mid-verify", cwd=repo)
        final = await orch.run_task(task.id)
        assert final is not None
        assert final.status == "needs_human"
        assert final.blocked_from == "verifying"
        rows = await store.list_audit(task.id, type="task.needs_human")
        payload = rows[-1]["payload"]
        assert payload["reason"] == "tree_mismatch"
        assert payload["expected_tree_sha"] != payload["actual_tree_sha"]
        verification = await store.get_final_verification(task.id)
        assert verification is not None and verification["verdict"] == "pass"
        assert verification["verified_tree_sha"] != payload["actual_tree_sha"]
    finally:
        await orch.close()


@pytest.mark.asyncio
async def test_approve_merge_state_machine_without_git(tmp_path: Path) -> None:
    plain = tmp_path / "plain"
    plain.mkdir()
    store, orch = await open_orch(tmp_path, verifier=FakeVerifier())
    try:
        task = await orch.create_task(goal="manual merge", cwd=plain)
        # walk the legal edges to awaiting_merge without any git repository
        await store.transition(task.id, "planning", reason="test")
        await store.transition(task.id, "executing", reason="test")
        await store.transition(task.id, "verifying", reason="test")
        await store.transition(task.id, "awaiting_merge", reason="test")
        merged = await orch.approve_merge(task.id, reason="manual", actor="host")
        assert merged.status == "passed"
        with pytest.raises(ValueError):
            await orch.approve_merge(task.id)
        # reject from awaiting_merge blocks back to needs_human(blocked_from=awaiting_merge)
        task2 = await orch.create_task(goal="manual reject", cwd=plain)
        await store.transition(task2.id, "planning", reason="test")
        await store.transition(task2.id, "executing", reason="test")
        await store.transition(task2.id, "verifying", reason="test")
        await store.transition(task2.id, "awaiting_merge", reason="test")
        rejected = await orch.reject_task(task2.id, reason="no", actor="host")
        assert rejected.status == "needs_human"
        assert rejected.blocked_from == "awaiting_merge"
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 11) events / outbox / audit round-trip
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_events_outbox_audit_and_publish_roundtrip(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    published: list[dict[str, Any]] = []

    async def publish(events: list[dict[str, Any]]) -> None:
        published.extend(events)

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, 2)
        return ExecResult(ok=True, summary="edit", tokens_in=10, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    store, orch = await open_orch(
        tmp_path, executor=executor, verifier=verifier, publish=publish
    )
    try:
        task = await orch.create_task(goal="events task", cwd=repo, owner="host")
        final = await orch.run_task(task.id)
        assert final is not None and final.status == "passed"

        types = [event["type"] for event in published]
        for expected in (
            "task.created",
            "task.phase_changed",
            "contract.frozen",
            "task.run.started",
            "task.run.finished",
            "verification.started",
            "verification.completed",
            "task.passed",
        ):
            assert expected in types, expected
        seqs = [event["seq"] for event in published]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
        # every event carries the task id in its payload and was marked published
        assert all(event["payload"]["task_id"] == task.id for event in published)
        unpublished = await store.list_outbox(0, 1000, include_published=False)
        assert unpublished == []
        all_rows = await store.list_outbox(0, 1000, include_published=True)
        assert all(row["published_at"] is not None for row in all_rows)
        assert {row["seq"] for row in all_rows} == set(seqs)

        # human decision trail is audited with the actor
        task_b = await orch.create_task(
            goal="reject path",
            cwd=repo,
            acceptance={
                "version": 1,
                "required": [
                    {
                        "id": "diff",
                        "type": "diff_scope",
                        "allow": ["**"],
                        "deny": list(DEFAULT_DIFF_DENY),
                        "source": "model",
                    },
                    {"id": "noop", "type": "command", "cmd": "true", "source": "model"},
                ],
                "optional": [],
            },
        )
        await orch.run_task(task_b.id)
        rejected = await orch.approve_task(task_b.id, action="reject", actor="host", reason="nope")
        assert rejected.status == "failed"
        audit_rows = await store.list_audit(task_b.id)
        assert any(
            row["actor"] == "host" and row["type"] in {"task.failed", "task.approval"}
            for row in audit_rows
        )
        assert any(row["type"] == "task.failed" and row["actor"] == "host" for row in audit_rows)
        unpublished = await store.list_outbox(0, 1000, include_published=False)
        assert unpublished == []
        assert any(event["type"] == "task.failed" for event in published)
    finally:
        await orch.close()


# ---------------------------------------------------------------------------
# 12) snapshot / detail / metrics / roles_config
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_snapshot_detail_metrics_and_roles_config(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")

    def handler(task: Task, attempt: int, feedback: str | None, work_cwd: Path) -> ExecResult:
        write_app(work_cwd, attempt + 1)
        if task.goal == "flaky" and attempt == 1:
            (work_cwd / "FAIL").write_text("x\n", encoding="utf-8")
        else:
            (work_cwd / "FAIL").unlink(missing_ok=True)
        return ExecResult(ok=True, summary=f"attempt {attempt}", tokens_in=10, tokens_out=5)

    executor = FakeExecutor(handler)
    verifier = FakeVerifier()
    config = WorkstationConfig(default_model="m/default")
    store, orch = await open_orch(
        tmp_path, executor=executor, verifier=verifier, config=config
    )
    try:
        flaky = await orch.create_task(goal="flaky", cwd=repo, project_id="proj-a")
        flaky_final = await orch.run_task(flaky.id)
        assert flaky_final is not None and flaky_final.status == "passed"

        other = await orch.create_task(
            goal="noop in other project",
            cwd=repo,
            project_id="proj-b",
            acceptance={
                "version": 1,
                "required": [
                    {
                        "id": "diff",
                        "type": "diff_scope",
                        "allow": ["**"],
                        "deny": list(DEFAULT_DIFF_DENY),
                        "source": "model",
                    },
                    {"id": "noop", "type": "command", "cmd": "true", "source": "model"},
                ],
                "optional": [],
            },
        )
        other_final = await orch.run_task(other.id)
        assert other_final is not None and other_final.status == "needs_human"

        detail = await orch.task_detail(flaky.id)
        assert detail is not None
        assert {
            "task",
            "runs",
            "verifications",
            "artifacts",
            "worktrees",
            "role_decisions",
            "audit",
        } <= set(detail)
        assert detail["task"]["id"] == flaky.id
        assert detail["task"]["status"] == "passed"
        assert len(detail["verifications"]) == 2
        assert [v["attempt"] for v in detail["verifications"]] == [1, 2]
        assert len(detail["role_decisions"]) >= 4  # plan/execute/verify per attempt
        assert detail["role_decisions"][0]["model_ref"] == "m/default"
        assert detail["audit"]
        assert await orch.task_detail("task_missing") is None

        got = await orch.get_task(flaky.id)
        assert got is not None and got.id == flaky.id
        assert await orch.get_task("task_missing") is None
        passed_tasks = await orch.list_tasks(status="passed")
        assert {t.id for t in passed_tasks} == {flaky.id}
        proj_b = await orch.list_tasks(project_id="proj-b")
        assert [t.id for t in proj_b] == [other.id]

        single = await orch.snapshot(flaky.id)
        assert [t["id"] for t in single["tasks"]] == [flaky.id]
        assert single["events"]
        latest = single["latest_task_seq"]
        assert latest >= max(event["seq"] for event in single["events"])
        incremental = await orch.snapshot(flaky.id, since_task_seq=latest)
        assert incremental["events"] == []
        assert incremental["latest_task_seq"] == latest

        all_snap = await orch.snapshot()
        assert {t["id"] for t in all_snap["tasks"]} >= {flaky.id, other.id}
        assert all_snap["latest_task_seq"] >= latest

        proj_snap = await orch.snapshot(project_id="proj-b")
        assert [t["id"] for t in proj_snap["tasks"]] == [other.id]
        assert proj_snap["events"]
        assert all(event["task_id"] == other.id for event in proj_snap["events"])
        missing_snap = await orch.snapshot("task_missing")
        assert missing_snap["tasks"] == [] and missing_snap["events"] == []

        metrics = await store.metrics()
        assert metrics["tasks"]["total"] == 2
        assert metrics["tasks"]["passed"] == 1
        assert metrics["verifications"]["final"] == 2
        assert metrics["verifications"]["pass"] == 1
        assert metrics["verifications"]["fail"] == 1
        assert metrics["verifications"]["by_failure_class"]["code"] == 1
        assert metrics["runs"]["total"] >= 3
        assert metrics["role_decisions"]["total"] >= 4
        assert metrics["audit"]["total"] > 0
        assert metrics["outbox"]["unpublished"] > 0
        proj_metrics = await store.metrics(project_id="proj-b")
        assert proj_metrics["tasks"]["total"] == 1

        roles = orch.roles_config()
        assert roles["enabled"] is False
        assert roles["default_model"] == "m/default"
        assert roles["reserve_ratio"] == 0.15
        assert set(roles["roles"]) == {"plan", "execute", "verify", "escalate"}
        assert all(value is None for value in roles["roles"].values())
        assert "api_key" not in repr(roles)
    finally:
        await orch.close()


@pytest.mark.asyncio
async def test_workstation_config_and_close_cancels_background_tasks(tmp_path: Path) -> None:
    config = WorkstationConfig(roles={"execute": "m/e"}, allowlist=["pytest -q"])
    assert isinstance(config.roles, RoleConfig)
    assert config.roles.model_for("execute") == "m/e"
    assert config.allowlist == ("pytest -q",)
    assert WorkstationConfig().verifier_reserve_ratio == 0.15
    assert WorkstationConfig().worktree_max_bytes == 10 * 1024**3

    repo = make_repo(tmp_path / "repo")
    started = []

    async def slow_executor(task, phase, model_ref, attempt, feedback, work_cwd):
        started.append(phase)
        if phase == "execute":
            await asyncio.sleep(30)
        return ExecResult(ok=True, summary="slow")

    executor = slow_executor
    store, orch = await open_orch(tmp_path, executor=executor, verifier=FakeVerifier())
    task = await orch.create_task(goal="slow task", cwd=repo, auto_start=True)
    for _ in range(300):
        await asyncio.sleep(0.01)
        if "execute" in started:
            break
    assert "execute" in started
    handle = orch._handles.get(task.id)  # noqa: SLF001
    assert handle is not None and not handle.done()
    await orch.close()
    assert handle.done()
    with pytest.raises(RuntimeError):
        await store.get_task(task.id)


def test_probe_module_snapshot_helper_import() -> None:
    # sanity: the probes module used by orchestrator/verification is importable
    assert callable(probes_module.snapshot_tree)
    assert AcceptanceContract.from_dict(gate_acceptance()).version == 1
