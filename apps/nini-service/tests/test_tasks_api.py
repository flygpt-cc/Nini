"""Agent Workstation HTTP surface (`/api/tasks*`, `/api/roles/config`) + runtime adapters.

Pinned here (the behaviour a client would notice going wrong):

* the workstation can be switched off (`workstation_enabled=False`): every
  `/api/tasks*` path is 404 while the rest of the daemon is untouched;
* `POST /api/tasks` validates its body (empty goal / bad enums -> 422), refuses
  a `cwd` outside the workspace ∪ projects trust root (403 `root_not_allowed`),
  and defaults `cwd` to the daemon workspace;
* the task state machine is only reachable through the API's action routes
  (`approve` / `retry` / `reject` / `cancel` / `extend-budget` / `approve-merge`),
  with `extend_budget+retry_new_attempt` as one compound action from a
  `needs_human(blocked_from=verifying)` block;
* a full execution flow runs to `passed` with an injected fake executor /
  verifier (workspace mode), and a worktree task waits in `awaiting_merge`
  until `POST …/approve-merge` delivers the verified tree into the repo;
* the outbox is published onto the event stream with `task_id` + `task_seq`;
* routes are host-only: no token -> 401, a guest actor -> 403 `guest_forbidden`;
* the runtime adapters (`RuntimeTaskExecutor` / `RuntimeVerifier`) open a fresh
  session per call, wait for the turn to finish, read the last assistant
  message, bound the wait with a timeout (aborting the session), and never turn
  an invalid verifier reply into a pass.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import subprocess
import time
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_core.workstation import (
    DEFAULT_DIFF_DENY,
    ActiveRunConflict,
    ExecResult,
    InvalidTransition,
    RoleConfig,
    Task,
    TaskNotFound,
    WorkspaceDirty,
)
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.errors import ApiError
from nini_service.guest_policy import required_capabilities
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime
from nini_service.task_runtime import (
    RuntimeTaskExecutor,
    RuntimeVerifier,
    parse_verifier_reply,
)
from nini_service.tasks_api import api_error, workstation_publisher

GATE_SCRIPT = "#!/usr/bin/env bash\nset -e\necho gate ok\n"


# --------------------------------------------------------------------- fixtures
@pytest.fixture(autouse=True)
def _isolated_git(monkeypatch: pytest.MonkeyPatch) -> None:
    """Never read the developer's ~/.gitconfig or the system git config."""
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", "/dev/null")
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")


def _make_app(tmp_path: Path, workspace: Path, **overrides: Any) -> Any:
    """A daemon with its own home, the stub runtime (`e2e="off"`, no watcher)."""
    settings = Settings(
        home=tmp_path / "home", workspace=workspace, e2e="off", watch_files=False, **overrides
    )
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def _client(app: Any) -> TestClient:
    client = TestClient(app, raise_server_exceptions=False)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


# ------------------------------------------------------------------- git repo
def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, check=False
    )
    if proc.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout.strip()


def _make_repo(path: Path) -> Path:
    """A throwaway git repo (identity configured in *this* repo only)."""
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", str(path)], check=True, capture_output=True)
    _git(path, "config", "user.email", "t@example.com")
    _git(path, "config", "user.name", "Test")
    for rel, text in (
        ("README.md", "demo\n"),
        ("src/app.py", "VALUE = 1\n"),
        ("scripts/gate.sh", GATE_SCRIPT),
    ):
        target = path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    _git(path, "add", "-A")
    _git(path, "commit", "-qm", "init")
    return path


def _gate_contract() -> dict[str, Any]:
    """Valid `detected`-source contract: auto-freezes and passes on a clean diff."""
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


# ------------------------------------------------------- fake executor/verifier
class FakeExecutor:
    """Records every call; `handler(task, attempt, feedback, work_cwd) -> ExecResult`."""

    def __init__(self, handler: Any = None) -> None:
        self.handler = handler
        self.calls: list[dict[str, Any]] = []

    async def __call__(
        self,
        task: Task,
        phase: str,
        model_ref: str | None,
        attempt: int,
        feedback: str | None,
        work_cwd: str,
    ) -> ExecResult:
        self.calls.append(
            {
                "task_id": task.id,
                "phase": phase,
                "model_ref": model_ref,
                "attempt": attempt,
                "feedback": feedback,
                "cwd": work_cwd,
            }
        )
        if phase == "plan" or self.handler is None:
            return ExecResult(ok=True, summary=f"{phase} noop")
        result = self.handler(task, attempt, feedback, Path(work_cwd))
        if asyncio.iscoroutine(result):
            result = await result
        return result


class FakeVerifier:
    def __init__(self, reply: dict[str, Any] | None = None) -> None:
        self.reply = reply or {"verdict": "pass", "failures": [], "evidence": []}
        self.payloads: list[dict[str, Any]] = []

    async def __call__(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.payloads.append(payload)
        return dict(self.reply)


def _wait_task(
    client: TestClient,
    task_id: str,
    statuses: set[str],
    *,
    timeout: float = 20.0,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: dict[str, Any] | None = None
    while time.monotonic() < deadline:
        response = client.get(f"/api/tasks/{task_id}")
        assert response.status_code == 200, response.text
        last = response.json()["task"]
        if last["status"] in statuses:
            return last
        time.sleep(0.02)
    raise AssertionError(
        f"task {task_id} stuck in {last and last.get('status')!r} (wanted {sorted(statuses)})"
    )


# =========================================================================
# 1. the enabled/disabled switch
# =========================================================================
def test_disabled_switch_unmounts_every_task_route(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace, workstation_enabled=False)
    assert app.state.task_orchestrator is None
    with _client(app) as client:
        assert client.get("/api/tasks").status_code == 404
        assert client.post("/api/tasks", json={"goal": "x"}).status_code == 404
        assert client.get("/api/tasks/snapshot").status_code == 404
        assert client.post("/api/tasks/cleanup").status_code == 404
        assert client.get("/api/roles/config").status_code == 404
        # the rest of the daemon still boots and answers
        assert client.get("/api/info").status_code == 200


# =========================================================================
# 2. create / list / detail / validation
# =========================================================================
def test_create_list_detail_and_validation(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    assert app.state.task_orchestrator is not None
    assert app.state.tasks is app.state.task_orchestrator
    repo = _make_repo(workspace / "repo-create")
    with _client(app) as client:
        # goal is required and must be non-empty
        assert client.post("/api/tasks", json={}).status_code == 422
        empty = client.post("/api/tasks", json={"goal": "   "})
        assert empty.status_code == 422
        # illegal enum values are 422
        assert (
            client.post("/api/tasks", json={"goal": "g", "delivery_mode": "bogus"}).status_code
            == 422
        )
        assert (
            client.post("/api/tasks", json={"goal": "g", "isolation": "bogus"}).status_code == 422
        )
        # cwd outside the workspace/projects trust root is 403 root_not_allowed
        outside = tmp_path / "outside"
        outside.mkdir()
        escaped = client.post("/api/tasks", json={"goal": "g", "cwd": str(outside)})
        assert escaped.status_code == 403, escaped.text
        assert escaped.json()["code"] == "root_not_allowed"
        assert client.get("/api/tasks").json()["total"] == 0

        # cwd defaults to the daemon workspace; a JSON-string acceptance is accepted
        contract = _gate_contract()
        created = client.post(
            "/api/tasks",
            json={
                "goal": "first goal",
                "title": "First",
                "project_id": "proj-1",
                "acceptance": json.dumps(contract),
                "auto_start": False,
            },
        )
        assert created.status_code == 200, created.text
        task = created.json()["task"]
        assert task["id"].startswith("task_")
        assert task["title"] == "First"
        assert task["status"] == "pending" and task["phase"] == "plan"
        assert task["cwd"] == str(workspace.resolve())
        assert task["project_id"] == "proj-1"
        assert task["acceptance"]["required"][0]["id"] == "diff"
        assert task["base_ref"] == "HEAD"

        # a dict acceptance + explicit repo cwd, also left pending
        second = client.post(
            "/api/tasks",
            json={
                "goal": "second goal",
                "cwd": str(repo),
                "project_id": "proj-2",
                "acceptance": contract,
                "auto_start": False,
            },
        )
        assert second.status_code == 200, second.text
        second_task = second.json()["task"]
        assert second_task["cwd"] == str(repo.resolve())
        assert second_task["status"] == "pending"
        assert client.get(f"/api/tasks/{second_task['id']}").json()["runs"] == []

        # list + filters + paging
        listing = client.get("/api/tasks")
        body = listing.json()
        assert body["total"] == 2
        assert {item["id"] for item in body["items"]} == {task["id"], second_task["id"]}
        filtered = client.get(
            "/api/tasks", params={"status": "pending", "project_id": "proj-1"}
        ).json()
        assert [item["id"] for item in filtered["items"]] == [task["id"]]
        assert filtered["total"] == 1
        paged = client.get("/api/tasks", params={"limit": 1, "offset": 1}).json()
        assert len(paged["items"]) == 1 and paged["total"] == 2
        assert client.get("/api/tasks", params={"status": "bogus"}).status_code == 422
        assert client.get("/api/tasks", params={"limit": 0}).status_code == 422
        assert client.get("/api/tasks", params={"offset": -1}).status_code == 422

        # detail carries every projection section
        detail = client.get(f"/api/tasks/{task['id']}").json()
        for key in (
            "task",
            "runs",
            "verifications",
            "artifacts",
            "worktrees",
            "role_decisions",
            "audit",
            "events",
            "last_task_seq",
            "resync_required",
        ):
            assert key in detail, key
        assert detail["task"]["id"] == task["id"]
        assert detail["audit"][0]["type"] == "task.created"
        assert detail["last_task_seq"] >= 1
        for section in ("runs", "verifications", "artifacts", "worktrees"):
            payload = client.get(f"/api/tasks/{task['id']}/{section}").json()
            assert payload == {"items": [], "total": 0}

        # unknown task: 404 everywhere
        assert client.get("/api/tasks/task_missing").status_code == 404
        assert client.get("/api/tasks/task_missing").json()["code"] == "not_found"
        for suffix in ("runs", "verifications", "artifacts", "worktrees"):
            assert client.get(f"/api/tasks/task_missing/{suffix}").status_code == 404
        assert (
            client.post("/api/tasks/task_missing/cancel", json={"reason": "x"}).status_code == 404
        )
        assert client.post("/api/tasks/task_missing/approve-merge").status_code == 404


# =========================================================================
# 3. snapshot: monotonic seqs + incremental replay
# =========================================================================
def test_snapshot_replays_events_incrementally(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        first = client.post("/api/tasks", json={"goal": "one", "auto_start": False}).json()["task"]
        second = client.post("/api/tasks", json={"goal": "two", "auto_start": False}).json()["task"]
        cancelled = client.post(f"/api/tasks/{first['id']}/cancel", json={"reason": "done"})
        assert cancelled.status_code == 200

        snap = client.get("/api/tasks/snapshot").json()
        assert snap["resync_required"] is False
        assert {t["id"] for t in snap["tasks"]} == {first["id"], second["id"]}
        seqs = [ev["seq"] for ev in snap["events"]]
        assert seqs == sorted(seqs) and len(seqs) == len(set(seqs))
        assert snap["latest_task_seq"] == seqs[-1]
        cancel_events = [ev for ev in snap["events"] if ev["type"] == "task.cancelled"]
        assert cancel_events and cancel_events[0]["task_id"] == first["id"]

        # incremental replay: nothing newer than the cursor
        tail = client.get("/api/tasks/snapshot", params={"since_task_seq": seqs[-1]}).json()
        assert tail["events"] == []
        assert tail["latest_task_seq"] == seqs[-1]

        # one new transition -> exactly its events, all with seq > cursor
        assert client.post(f"/api/tasks/{second['id']}/cancel").status_code == 200
        after = client.get("/api/tasks/snapshot", params={"since_task_seq": seqs[-1]}).json()
        assert after["events"], after
        assert all(ev["seq"] > seqs[-1] for ev in after["events"])
        assert {ev["task_id"] for ev in after["events"]} == {second["id"]}
        assert after["latest_task_seq"] == max(ev["seq"] for ev in after["events"])

        # single-task projection only carries that task + its events
        one = client.get("/api/tasks/snapshot", params={"task_id": first["id"]}).json()
        assert [t["id"] for t in one["tasks"]] == [first["id"]]
        assert one["events"] and all(ev["task_id"] == first["id"] for ev in one["events"])
        # a negative cursor is refused
        assert client.get("/api/tasks/snapshot", params={"since_task_seq": -1}).status_code == 422


# =========================================================================
# 4. full workspace execution flow
# =========================================================================
def test_workspace_task_runs_to_passed_through_the_api(tmp_path: Path, workspace: Path) -> None:
    repo = _make_repo(workspace / "repo-flow")
    app = _make_app(tmp_path, workspace)
    orch = app.state.task_orchestrator

    def handler(task: Task, attempt: int, feedback: str | None, cwd: Path) -> ExecResult:
        (cwd / "src" / "app.py").write_text("VALUE = 2\n", encoding="utf-8")
        return ExecResult(
            ok=True,
            summary="changed app value",
            tokens_in=10,
            tokens_out=5,
            artifacts=[{"kind": "evidence", "path": "reports/evidence.txt"}],
        )

    executor = FakeExecutor(handler)
    verifier = FakeVerifier({"verdict": "pass", "failures": [], "evidence": ["gate ok"]})
    orch.executor = executor
    orch.verifier = verifier

    with _client(app) as client:
        created = client.post(
            "/api/tasks",
            json={
                "goal": "bump value",
                "title": "value bump",
                "cwd": str(repo),
                "acceptance": _gate_contract(),
            },
        )
        assert created.status_code == 200, created.text
        task_id = created.json()["task"]["id"]

        task = _wait_task(client, task_id, {"passed", "needs_human", "failed"})
        assert task["status"] == "passed", task
        assert task["phase"] == "deliver"
        assert task["contract_version"] == 1
        assert task["contract_approved_by"] == "auto"
        assert task["finished_at"]

        detail = client.get(f"/api/tasks/{task_id}").json()
        # the contract was supplied, so only the execute phase ran
        assert [call["phase"] for call in executor.calls] == ["execute"]
        assert executor.calls[0]["cwd"] == str(repo.resolve())
        runs = detail["runs"]
        assert [run["phase"] for run in runs] == ["execute"]
        assert runs[0]["status"] == "finished"
        assert runs[0]["tokens_in"] == 10 and runs[0]["tokens_out"] == 5

        verifications = detail["verifications"]
        assert len(verifications) == 1
        assert verifications[0]["verdict"] == "pass" and verifications[0]["final"] is True
        assert verifications[0]["verified_tree_sha"]
        assert verifier.payloads and verifier.payloads[0]["task"]["attempt"] == 1
        assert (repo / "src" / "app.py").read_text(encoding="utf-8") == "VALUE = 2\n"

        artifacts = detail["artifacts"]
        assert artifacts and artifacts[0]["kind"] == "evidence"
        assert artifacts[0]["path"] == "reports/evidence.txt"

        assert client.get(f"/api/tasks/{task_id}/runs").json()["items"][0]["id"] == runs[0]["id"]
        assert client.get(f"/api/tasks/{task_id}/artifacts").json()["total"] == len(artifacts)
        assert (
            client.get(f"/api/tasks/{task_id}/verifications").json()["items"][0]["verdict"]
            == "pass"
        )
        assert client.get(f"/api/tasks/{task_id}/worktrees").json() == {"items": [], "total": 0}

        audit_types = [row["type"] for row in detail["audit"]]
        for expected in (
            "task.created",
            "contract.frozen",
            "task.run.started",
            "task.run.finished",
            "verification.started",
            "verification.completed",
            "task.passed",
        ):
            assert expected in audit_types, expected

        snap = client.get("/api/tasks/snapshot", params={"task_id": task_id}).json()
        seqs = [ev["seq"] for ev in snap["events"]]
        assert seqs == sorted(seqs) and seqs[-1] == snap["latest_task_seq"]

    # the orchestrator outbox was flushed through our publisher: every event row
    # carries `published_at` after the run (the stream itself is unit-tested
    # below; this proves the app wired a publisher at all).
    with sqlite3.connect(app.state.settings.db_path) as conn:
        rows = conn.execute(
            "SELECT type, published_at FROM task_event_outbox WHERE task_id = ?", (task_id,)
        ).fetchall()
    assert rows, "no outbox rows were written for the task"
    assert {row[0] for row in rows} >= {"task.created", "task.passed"}
    assert all(row[1] for row in rows), rows


# =========================================================================
# 5. worktree flow: awaiting_merge -> approve-merge -> passed
# =========================================================================
def test_worktree_task_awaits_merge_then_approves(tmp_path: Path, workspace: Path) -> None:
    repo = _make_repo(workspace / "repo-worktree")
    head = _git(repo, "rev-parse", "HEAD")
    app = _make_app(tmp_path, workspace)
    orch = app.state.task_orchestrator
    seen: dict[str, str] = {}

    def handler(task: Task, attempt: int, feedback: str | None, cwd: Path) -> ExecResult:
        seen["cwd"] = str(cwd)
        (cwd / "src" / "app.py").write_text("VALUE = 3\n", encoding="utf-8")
        return ExecResult(ok=True, summary="worktree edit", tokens_in=4, tokens_out=2)

    orch.executor = FakeExecutor(handler)
    orch.verifier = FakeVerifier()

    with _client(app) as client:
        created = client.post(
            "/api/tasks",
            json={
                "goal": "bump value in a worktree",
                "cwd": str(repo),
                "acceptance": _gate_contract(),
                "delivery_mode": "worktree",
                "isolation": "worktree",
                "base_ref": head,
            },
        )
        assert created.status_code == 200, created.text
        task = created.json()["task"]
        assert task["delivery_mode"] == "worktree" and task["isolation"] == "worktree"
        task_id = task["id"]

        waiting = _wait_task(client, task_id, {"awaiting_merge", "needs_human", "failed"})
        assert waiting["status"] == "awaiting_merge", waiting
        # the executor ran inside the task worktree, not the user's repo
        worktrees_root = str((tmp_path / "home" / "worktrees").resolve())
        assert seen["cwd"] and seen["cwd"] != str(repo.resolve())
        assert seen["cwd"].startswith(worktrees_root), (seen["cwd"], worktrees_root)
        # the repo is untouched until the merge is approved
        assert (repo / "src" / "app.py").read_text(encoding="utf-8") == "VALUE = 1\n"

        worktrees = client.get(f"/api/tasks/{task_id}/worktrees").json()
        assert worktrees["total"] >= 1
        assert worktrees["items"][0]["branch"] and worktrees["items"][0]["path"]
        detail = client.get(f"/api/tasks/{task_id}").json()
        assert detail["verifications"][-1]["verdict"] == "pass"

        merged = client.post(f"/api/tasks/{task_id}/approve-merge", json={"reason": "looks good"})
        assert merged.status_code == 200, merged.text
        assert merged.json()["task"]["status"] == "passed"
        assert (repo / "src" / "app.py").read_text(encoding="utf-8") == "VALUE = 3\n"

        # per-task + bulk cleanup answer the documented shape after delivery
        one = client.post(f"/api/tasks/{task_id}/cleanup")
        assert one.status_code == 200, one.text
        for key in ("removed", "skipped", "bytes_freed", "orphan_dirs"):
            assert key in one.json()
        bulk = client.post("/api/tasks/cleanup")
        assert bulk.status_code == 200
        for key in ("removed", "skipped", "bytes_freed", "orphan_dirs"):
            assert key in bulk.json()


# =========================================================================
# 6. needs_human action mapping
# =========================================================================
def test_revise_contract_then_cancel(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        created = client.post(
            "/api/tasks",
            json={
                "goal": "invalid contract",
                "cwd": str(workspace),
                "acceptance": {"version": 1, "required": [], "optional": []},
            },
        )
        assert created.status_code == 200, created.text
        task_id = created.json()["task"]["id"]
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "planning"

        revised = client.post(
            f"/api/tasks/{task_id}/approve",
            json={"action": "revise_contract", "reason": "rewrite the contract"},
        )
        assert revised.status_code == 200, revised.text
        assert revised.json()["task"]["status"] == "planning"
        detail = client.get(f"/api/tasks/{task_id}").json()
        assert detail["task"]["acceptance"] is None
        assert detail["task"]["contract_version"] == 1
        audit_types = [row["type"] for row in detail["audit"]]
        assert "task.contract_revise_requested" in audit_types

        cancelled = client.post(f"/api/tasks/{task_id}/cancel", json={"reason": "not needed"})
        assert cancelled.status_code == 200, cancelled.text
        assert cancelled.json()["task"]["status"] == "cancelled"
        assert "task.cancelled" in [
            row["type"] for row in client.get(f"/api/tasks/{task_id}").json()["audit"]
        ]


def test_needs_human_reject_is_final_and_illegal_moves_are_422(
    tmp_path: Path, workspace: Path
) -> None:
    app = _make_app(tmp_path, workspace)
    with _client(app) as client:
        created = client.post(
            "/api/tasks",
            json={
                "goal": "invalid contract",
                "acceptance": {"version": 1, "required": [], "optional": []},
            },
        )
        task_id = created.json()["task"]["id"]
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "planning"

        rejected = client.post(f"/api/tasks/{task_id}/reject", json={"reason": "bad idea"})
        assert rejected.status_code == 200, rejected.text
        assert rejected.json()["task"]["status"] == "failed"

        # `failed` is terminal: no action route may move it
        for action, body in (
            ("approve", {"action": "approve"}),
            ("retry", {"reason": "again"}),
            ("reject", {"reason": "again"}),
            ("cancel", {"reason": "again"}),
        ):
            response = client.post(f"/api/tasks/{task_id}/{action}", json=body)
            assert response.status_code == 422, (action, response.status_code, response.text)
        # unknown action name -> 422 (orchestrator rejects it before any transition)
        assert (
            client.post(
                f"/api/tasks/{task_id}/approve", json={"action": "not_a_real_action"}
            ).status_code
            == 422
        )


def test_failed_executor_parks_needs_human_and_approve_retry_resume(
    tmp_path: Path, workspace: Path
) -> None:
    repo = _make_repo(workspace / "repo-exec-fail")
    app = _make_app(tmp_path, workspace)
    orch = app.state.task_orchestrator
    orch.executor = FakeExecutor(
        lambda task, attempt, feedback, cwd: ExecResult(ok=False, error="boom", summary="failed")
    )
    orch.verifier = FakeVerifier()

    with _client(app) as client:
        created = client.post(
            "/api/tasks",
            json={
                "goal": "fails every attempt",
                "cwd": str(repo),
                "acceptance": _gate_contract(),
            },
        )
        task_id = created.json()["task"]["id"]
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "executing"

        # approve (blocked_from=executing) resumes execution on the next attempt
        approved = client.post(
            f"/api/tasks/{task_id}/approve", json={"action": "approve", "reason": "try again"}
        )
        assert approved.status_code == 200, approved.text
        assert approved.json()["task"]["status"] == "executing"
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "executing"
        runs = client.get(f"/api/tasks/{task_id}/runs").json()["items"]
        assert [run["attempt"] for run in runs] == [1, 2]

        # POST …/retry also resumes needs_human(blocked_from=executing)
        retried = client.post(f"/api/tasks/{task_id}/retry", json={"reason": "one more"})
        assert retried.status_code == 200, retried.text
        assert retried.json()["task"]["status"] == "executing"
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "executing"
        runs = client.get(f"/api/tasks/{task_id}/runs").json()["items"]
        assert [run["attempt"] for run in runs] == [1, 2, 3]


def test_verifying_block_needs_the_compound_extend_budget_action(
    tmp_path: Path, workspace: Path
) -> None:
    repo = _make_repo(workspace / "repo-verify-fail")
    app = _make_app(tmp_path, workspace)
    orch = app.state.task_orchestrator
    # one attempt is enough to exhaust the retry budget -> needs_human(verifying)
    orch.config.max_verification_attempts = 1
    orch.executor = FakeExecutor(
        lambda task, attempt, feedback, cwd: ExecResult(
            ok=True, summary="ok", tokens_in=5, tokens_out=2
        )
    )
    orch.verifier = FakeVerifier(
        {"verdict": "fail", "failures": [{"check": "gate", "reason": "red"}], "evidence": []}
    )

    with _client(app) as client:
        created = client.post(
            "/api/tasks",
            json={
                "goal": "fails verification",
                "cwd": str(repo),
                "acceptance": _gate_contract(),
            },
        )
        task_id = created.json()["task"]["id"]
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "verifying"
        assert task["budget"]["max_attempts"] == 1
        before_tokens = task["budget"]["task_total_tokens"]

        # a bare extension is not a legal move from needs_human(verifying)
        bare = client.post(f"/api/tasks/{task_id}/extend-budget", json={"tokens": 500})
        assert bare.status_code == 422, bare.text
        assert "retry_new_attempt" in bare.json()["message"]
        # explicit numbers cannot ride the compound action from verifying either
        mixed = client.post(
            f"/api/tasks/{task_id}/extend-budget",
            json={"tokens": 500, "action": "extend_budget+retry_new_attempt"},
        )
        assert mixed.status_code == 422, mixed.text
        # a non-positive grant is refused before touching the task
        assert (
            client.post(f"/api/tasks/{task_id}/extend-budget", json={"tokens": -5}).status_code
            == 422
        )

        # the compound action extends by the configured allowance and retries
        compounded = client.post(
            f"/api/tasks/{task_id}/extend-budget",
            json={"action": "extend_budget+retry_new_attempt", "reason": "more budget"},
        )
        assert compounded.status_code == 200, compounded.text
        assert compounded.json()["task"]["status"] == "executing"
        task = _wait_task(client, task_id, {"needs_human"})
        assert task["blocked_from"] == "verifying"
        assert task["budget"]["extensions"] == 1
        assert task["budget"]["task_total_tokens"] > before_tokens
        runs = client.get(f"/api/tasks/{task_id}/runs").json()["items"]
        assert [run["attempt"] for run in runs] == [1, 2]

        # a standalone explicit grant is fine on needs_human(blocked_from=planning)
        bad = client.post(
            "/api/tasks",
            json={
                "goal": "bad contract",
                "acceptance": {"version": 1, "required": [], "optional": []},
            },
        )
        bad_id = bad.json()["task"]["id"]
        _wait_task(client, bad_id, {"needs_human"})
        before = client.get(f"/api/tasks/{bad_id}").json()["task"]["budget"]["task_total_tokens"]
        extended = client.post(
            f"/api/tasks/{bad_id}/extend-budget", json={"tokens": 500, "seconds": 60}
        )
        assert extended.status_code == 200, extended.text
        assert extended.json()["task"]["status"] == "needs_human"
        assert extended.json()["task"]["budget"]["extensions"] == 1
        assert extended.json()["task"]["budget"]["task_total_tokens"] == before + 500


# =========================================================================
# 7. error mapping (409 conflict / 404 / 422 / 503)
# =========================================================================
def test_api_error_mapping_is_specific() -> None:
    not_found = api_error(TaskNotFound("task gone"))
    assert isinstance(not_found, ApiError) and not_found.status_code == 404
    illegal = api_error(InvalidTransition("executing", "passed", "nope"))
    assert isinstance(illegal, ApiError) and illegal.status_code == 409
    assert illegal.details == {"error": "InvalidTransition"}
    active = api_error(ActiveRunConflict("run already active"))
    assert isinstance(active, ApiError) and active.status_code == 409
    dirty = api_error(WorkspaceDirty("dirty", paths=["src/app.py"]))
    assert isinstance(dirty, ApiError) and dirty.status_code == 409
    assert dirty.details["paths"] == ["src/app.py"]
    assert isinstance(api_error(ValueError("bad action")), ApiError)
    assert api_error(ValueError("bad action")).status_code == 422
    unavailable = api_error(RuntimeError("WorkstationStore is not open"))
    assert unavailable is not None and unavailable.status_code == 503
    assert api_error(KeyError("unrelated")) is None


def test_illegal_transition_surfaces_as_409(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app = _make_app(tmp_path, workspace)
    orch = app.state.task_orchestrator

    async def _boom(task_id: str, *args: Any, **kwargs: Any) -> Any:
        raise InvalidTransition("cancelled", "executing", "nope")

    monkeypatch.setattr(orch, "cancel_task", _boom)
    with _client(app) as client:
        task = client.post("/api/tasks", json={"goal": "stuck", "auto_start": False}).json()["task"]
        response = client.post(f"/api/tasks/{task['id']}/cancel")
        assert response.status_code == 409, response.text
        body = response.json()
        assert body["code"] == "conflict"
        assert body["details"]["error"] == "InvalidTransition"


# =========================================================================
# 8. roles/config (redacted) + cleanup routes
# =========================================================================
def test_roles_config_is_redacted_and_cleanup_shapes(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(
        tmp_path,
        workspace,
        workstation_roles={
            "plan": "prov/model-plan",
            "execute": "prov/model-exec",
            "verify": "prov/model-verify",
        },
        workstation_allowlist=("pytest",),
    )
    orch = app.state.task_orchestrator
    assert isinstance(orch.config.roles, RoleConfig)
    assert orch.config.roles.model_for("plan") == "prov/model-plan"
    assert orch.config.allowlist == ("pytest",)

    with _client(app) as client:
        task = client.post("/api/tasks", json={"goal": "roles task", "auto_start": False}).json()[
            "task"
        ]
        bulk = client.post("/api/tasks/cleanup")
        assert bulk.status_code == 200, bulk.text
        for key in ("removed", "skipped", "bytes_freed", "orphan_dirs"):
            assert key in bulk.json()
        one = client.post(f"/api/tasks/{task['id']}/cleanup")
        assert one.status_code == 200 and "removed" in one.json()
        assert client.post("/api/tasks/task_missing/cleanup").status_code == 404

        roles = client.get("/api/roles/config")
        assert roles.status_code == 200, roles.text
        body = roles.json()
        assert body == {
            "enabled": True,
            "reserve_ratio": 0.15,
            "roles": {
                "plan": "prov/model-plan",
                "execute": "prov/model-exec",
                "verify": "prov/model-verify",
                "escalate": None,
            },
            "default_model": None,
            "escalate_after_failures": 2,
            "max_verification_attempts": 3,
            "auto_freeze": True,
        }
        raw = json.dumps(body).lower()
        for leaked in ("api_key", "apikey", "secret", "password", "token"):
            assert leaked not in raw, leaked


# =========================================================================
# 9. auth: 401 without a token, 403 for a guest
# =========================================================================
def test_unauthenticated_task_requests_are_401(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    with TestClient(app, raise_server_exceptions=False) as bare:
        assert bare.get("/api/tasks").status_code == 401
        assert bare.post("/api/tasks", json={"goal": "x"}).status_code == 401
        assert bare.get("/api/tasks/snapshot").status_code == 401
        assert bare.get("/api/roles/config").status_code == 401


@pytest.mark.asyncio
async def test_a_guest_is_denied_every_task_route(tmp_path: Path, workspace: Path) -> None:
    app = _make_app(tmp_path, workspace)
    guest = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
    for method, path in (
        ("GET", "/api/tasks"),
        ("POST", "/api/tasks"),
        ("GET", "/api/tasks/snapshot"),
        ("POST", "/api/tasks/cleanup"),
        ("GET", "/api/tasks/task_1"),
        ("POST", "/api/tasks/task_1/cancel"),
        ("GET", "/api/roles/config"),
    ):
        frame = {"type": "rpc", "id": "g", "method": method, "path": path}
        result = await handle_rpc(app, frame, guest)
        assert result["status"] == 403, (method, path, result)
        assert result["body"]["code"] == "guest_forbidden", (method, path, result)
    # host-only by the allow-list default: no ROUTE_RULES entry matches
    for path in (
        "/api/tasks",
        "/api/tasks/snapshot",
        "/api/tasks/cleanup",
        "/api/tasks/task_1/cancel",
        "/api/roles/config",
    ):
        assert required_capabilities("GET", path) is None
        assert required_capabilities("POST", path) is None


# =========================================================================
# 10. Settings: workstation knobs
# =========================================================================
def test_settings_parse_workstation_roles_and_allowlist(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(
        "[runtime]\n"
        "workstation_enabled = false\n"
        "\n"
        "[runtime.roles]\n"
        'plan = "prov/plan-model"\n'
        "execute = 42\n"
        'verify = ""\n'
        'escalate = "prov/esc-model"\n',
        encoding="utf-8",
    )
    for name in (
        "NINI_WORKSTATION_ENABLED",
        "NINI_WORKSTATION_ALLOWLIST",
        "NINI_ROLES_PLAN",
        "NINI_ROLES_EXECUTE",
        "NINI_ROLES_VERIFY",
        "NINI_ROLES_ESCALATE",
    ):
        monkeypatch.delenv(name, raising=False)

    settings = Settings.from_env(home=home, workspace=workspace)
    assert settings.workstation_enabled is False
    # illegal entries are ignored: execute=42 (not a string), verify="" (blank)
    assert settings.workstation_roles == {
        "plan": "prov/plan-model",
        "escalate": "prov/esc-model",
    }
    assert settings.workstation_allowlist == ()

    # env overrides config.toml; blank env values do not clobber the file value
    monkeypatch.setenv("NINI_WORKSTATION_ENABLED", "1")
    monkeypatch.setenv("NINI_ROLES_EXECUTE", "prov/env-exec")
    monkeypatch.setenv("NINI_ROLES_PLAN", "   ")
    monkeypatch.setenv("NINI_WORKSTATION_ALLOWLIST", "pytest, ruff ,, ")
    settings = Settings.from_env(home=home, workspace=workspace)
    assert settings.workstation_enabled is True
    assert settings.workstation_roles == {
        "plan": "prov/plan-model",
        "execute": "prov/env-exec",
        "escalate": "prov/esc-model",
    }
    assert settings.workstation_allowlist == ("pytest", "ruff")


def test_settings_workstation_defaults_and_budget_wiring(
    tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in ("NINI_WORKSTATION_ENABLED", "NINI_WORKSTATION_ALLOWLIST"):
        monkeypatch.delenv(name, raising=False)
    defaults = Settings(home=tmp_path / "home-default", workspace=workspace)
    assert defaults.workstation_enabled is True
    assert defaults.workstation_roles == {}
    assert defaults.workstation_allowlist == ()

    # direct construction: invalid values warn and fall back (never raise)
    direct = Settings(
        home=tmp_path / "home-direct",
        workspace=workspace,
        workstation_enabled="maybe",  # type: ignore[arg-type]
        workstation_roles={"plan": "  ", "execute": 3, "bogus": "x"},  # type: ignore[dict-item]
        workstation_allowlist="pytest,",
    )
    assert direct.workstation_enabled is True
    assert direct.workstation_roles == {}
    assert direct.workstation_allowlist == ("pytest",)

    # a task's default budget is 3 × the per-attempt (turn) ceiling
    app = _make_app(tmp_path, workspace)
    cfg = app.state.task_orchestrator.config
    assert cfg.enabled is True
    assert cfg.per_attempt_tokens == app.state.settings.turn_total_tokens
    assert cfg.per_attempt_seconds == int(app.state.settings.turn_total_seconds)
    assert cfg.per_attempt_steps == app.state.settings.max_turn_steps
    with _client(app) as client:
        task = client.post("/api/tasks", json={"goal": "budget", "auto_start": False}).json()[
            "task"
        ]
    assert task["budget"]["max_attempts"] == 3
    assert task["budget"]["task_total_tokens"] == 3 * app.state.settings.turn_total_tokens
    assert task["budget"]["per_attempt_seconds"] == int(app.state.settings.turn_total_seconds)


# =========================================================================
# 11. event publisher (outbox -> stream)
# =========================================================================
@pytest.mark.asyncio
async def test_workstation_publisher_forwards_events_with_task_seq() -> None:
    class Stream:
        def __init__(self) -> None:
            self.events: list[tuple[str, Any, dict[str, Any]]] = []

        async def publish(
            self, type_: str, session: str | None = None, data: dict[str, Any] | None = None
        ) -> None:
            if type_ == "task.explodes":
                raise RuntimeError("stream down")
            self.events.append((type_, session, dict(data or {})))

    stream = Stream()
    publish = workstation_publisher(stream)
    await publish(
        [
            {"seq": 7, "task_id": "task_1", "type": "task.passed", "payload": {"status": "passed"}},
            {"seq": 8, "task_id": "task_1", "type": "task.explodes", "payload": {}},
            {"seq": 9, "task_id": "task_2", "type": "task.annexed", "payload": {"status": "x"}},
        ]
    )
    # the failing publish is swallowed and the next event still goes out
    assert [event[0] for event in stream.events] == ["task.passed", "task.annexed"]
    first_type, first_session, first_data = stream.events[0]
    assert first_type == "task.passed" and first_session is None
    assert first_data == {"status": "passed", "task_id": "task_1", "task_seq": 7}
    assert stream.events[1][2] == {"status": "x", "task_id": "task_2", "task_seq": 9}

    # a stream-less daemon is a no-op (never raises)
    await workstation_publisher(None)([{"seq": 1, "task_id": "t", "type": "task.x"}])


# =========================================================================
# 12. runtime adapters (executor + verifier)
# =========================================================================
class _FakePart:
    def __init__(self, text: str, type_: str = "text") -> None:
        self.text = text
        self.type = type_


class _FakeMessage:
    def __init__(self, role: str, text: str = "", data: dict[str, Any] | None = None) -> None:
        self.role = role
        self.parts = [_FakePart(text)] if text else []
        self.data = data or {}


class _FakeSession:
    def __init__(self, id_: str, title: str | None, cwd: str | None, model: str | None) -> None:
        self.id = id_
        self.title = title
        self.cwd = cwd
        self.model = model
        self.status = "idle"
        self.parent_id = None


class FakeAsyncRuntime:
    """Async runtime double: a prompt starts a turn that finishes after `ticks` yields.

    `never_finish=True` keeps the turn running until `abort()` is called.
    Without `is_running` (the base class) the wait has to use `get_session().status`.
    """

    def __init__(
        self,
        reply: str = "done",
        *,
        ticks: int = 3,
        fail_prompt: bool = False,
        never_finish: bool = False,
        usage: dict[str, int] | None = None,
    ) -> None:
        self.reply = reply
        self.ticks = ticks
        self.fail_prompt = fail_prompt
        self.never_finish = never_finish
        self.usage = usage or {}
        self.sessions: dict[str, _FakeSession] = {}
        self.created: list[dict[str, Any]] = []
        self.prompts: list[tuple[str, str]] = []
        self.aborted: list[str] = []
        self._messages: dict[str, list[_FakeMessage]] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._running: set[str] = set()

    async def create_session(
        self, title: str | None = None, cwd: str | None = None, model: str | None = None
    ) -> _FakeSession:
        sid = f"ses_test_{len(self.sessions) + 1}"
        session = _FakeSession(sid, title, cwd, model)
        self.sessions[sid] = session
        self.created.append({"id": sid, "title": title, "cwd": cwd, "model": model})
        return session

    async def get_session(self, session_id: str) -> _FakeSession:
        return self.sessions[session_id]

    async def prompt(self, session_id: str, text: str) -> str:
        self.prompts.append((session_id, text))
        if self.fail_prompt:
            raise RuntimeError("provider exploded")
        self._running.add(session_id)
        self.sessions[session_id].status = "running"
        self._messages[session_id] = [_FakeMessage("user", text)]
        self._tasks[session_id] = asyncio.create_task(self._turn(session_id))
        return "msg_1"

    async def _turn(self, session_id: str) -> None:
        try:
            if self.never_finish:
                await asyncio.Event().wait()
            for _ in range(max(1, self.ticks)):
                await asyncio.sleep(0)
            self._messages[session_id].append(
                _FakeMessage("assistant", self.reply, {"usage": self.usage} if self.usage else {})
            )
        finally:
            self._running.discard(session_id)
            self.sessions[session_id].status = "idle"

    async def list_messages(self, session_id: str, limit: int = 200) -> list[_FakeMessage]:
        return list(self._messages.get(session_id, []))[-limit:]

    async def abort(self, session_id: str) -> bool:
        self.aborted.append(session_id)
        task = self._tasks.pop(session_id, None)
        if task is not None and not task.done():
            task.cancel()
        self._running.discard(session_id)
        if session_id in self.sessions:
            self.sessions[session_id].status = "idle"
        return True


class FakeRunningRuntime(FakeAsyncRuntime):
    """Same double, but exposes `is_running()` (the core / stub shape)."""

    def is_running(self, session_id: str) -> bool:
        return session_id in self._running


@pytest.mark.asyncio
async def test_runtime_executor_opens_a_fresh_session_and_summarises(
    tmp_path: Path,
) -> None:
    runtime = FakeRunningRuntime(
        reply="implemented the change",
        usage={"input_tokens": 12, "output_tokens": 7, "cached_tokens": 2, "reasoning_tokens": 1},
    )
    executor = RuntimeTaskExecutor(runtime, default_model="prov/exec-model", timeout_s=2.0)
    task = Task(id="task_abc123", title="demo", goal="do the thing")
    work_cwd = tmp_path / "repo"
    work_cwd.mkdir()

    result = await executor(task, "execute", None, 2, "previous gate failed", str(work_cwd))

    assert result.ok is True
    assert result.summary == "implemented the change"
    assert (result.tokens_in, result.tokens_out) == (12, 7)
    assert (result.cached_tokens, result.reasoning_tokens) == (2, 1)
    # exactly one fresh session: title names the task + phase + attempt, cwd is
    # the work dir, model falls back to the adapter default
    assert len(runtime.created) == 1
    created = runtime.created[0]
    assert "task_abc123" in created["title"] and "execute" in created["title"]
    assert "#2" in created["title"]
    assert created["cwd"] == str(work_cwd)
    assert created["model"] == "prov/exec-model"
    # the prompt carries goal / phase / attempt / feedback and the verify note
    assert runtime.prompts and runtime.prompts[0][0] == created["id"]
    prompt = runtime.prompts[0][1]
    assert "do the thing" in prompt
    assert "attempt 2" in prompt
    assert "previous gate failed" in prompt
    assert "separate, independent session" in prompt

    # an explicit model_ref (from role routing) wins over the default
    explicit = await executor(task, "plan", "prov/plan-model", 1, None, str(work_cwd))
    assert explicit.ok is True
    assert runtime.created[1]["model"] == "prov/plan-model"
    assert "planning phase" in runtime.prompts[1][1]


@pytest.mark.asyncio
async def test_runtime_executor_waits_on_session_status_without_is_running(
    tmp_path: Path,
) -> None:
    # no `is_running`: the adapter must wait via `get_session().status == running`
    runtime = FakeAsyncRuntime(reply="status-only done", ticks=3)
    assert not hasattr(runtime, "is_running")
    executor = RuntimeTaskExecutor(runtime, timeout_s=2.0)
    task = Task(id="task_status", goal="g")
    result = await executor(task, "execute", None, 1, None, str(tmp_path))
    assert result.ok is True
    assert result.summary == "status-only done"
    assert runtime.aborted == []


@pytest.mark.asyncio
async def test_runtime_executor_timeout_aborts_the_session(tmp_path: Path) -> None:
    runtime = FakeRunningRuntime(never_finish=True)
    executor = RuntimeTaskExecutor(runtime, timeout_s=0.05)
    task = Task(id="task_slow", goal="g")
    result = await executor(task, "execute", None, 1, None, str(tmp_path))
    assert result.ok is False
    assert "timeout" in (result.error or "")
    assert runtime.aborted == [runtime.created[0]["id"]]
    await asyncio.sleep(0)  # let the cancelled turn settle


@pytest.mark.asyncio
async def test_runtime_executor_turns_a_crash_into_a_failed_run(tmp_path: Path) -> None:
    runtime = FakeRunningRuntime(fail_prompt=True)
    executor = RuntimeTaskExecutor(runtime, timeout_s=2.0)
    result = await executor(Task(id="task_bad", goal="g"), "execute", None, 1, None, str(tmp_path))
    assert result.ok is False
    assert "provider exploded" in (result.error or "")
    # a failed prompt still tries to clean up its session
    assert runtime.aborted == [runtime.created[0]["id"]]


def _verify_payload() -> dict[str, Any]:
    return {
        "task": {
            "id": "task_verify01",
            "title": "verify me",
            "goal": "ship the change",
            "attempt": 2,
            "contract_version": 1,
        },
        "contract": {"version": 1, "required": [{"id": "gate", "type": "command"}]},
        "diff": {"stat": "1 file changed", "files": ["src/app.py"]},
        "checks": [{"id": "gate", "type": "command", "status": "pass", "excerpt": "gate ok"}],
        "instruction": "Reply with strict JSON",
    }


@pytest.mark.asyncio
async def test_runtime_verifier_parses_fenced_json_in_an_independent_session(
    tmp_path: Path,
) -> None:
    reply = (
        "Here is my verdict:\n"
        "```json\n"
        '{"verdict": "fail", "failures": [{"check": "gate", "reason": "red"}], '
        '"evidence": ["log line"]}\n'
        "```\n"
    )
    runtime = FakeRunningRuntime(reply=reply)
    verifier = RuntimeVerifier(runtime, default_model="prov/verify-model", timeout_s=2.0)

    result = await verifier(_verify_payload())

    assert result["verdict"] == "fail"
    assert result["failures"] == [{"check": "gate", "reason": "red"}]
    assert result["evidence"] == ["log line"]
    # a brand-new session, in its own throwaway cwd, never the executor's
    assert len(runtime.created) == 1
    created = runtime.created[0]
    assert "task_verify01" in created["title"] and "verify" in created["title"]
    assert created["model"] == "prov/verify-model"
    assert created["cwd"] and created["cwd"] != str(tmp_path)
    assert not Path(created["cwd"]).exists()  # ephemeral dir cleaned up afterwards
    prompt = runtime.prompts[0][1]
    assert "task_verify01" in prompt
    assert "ship the change" in prompt
    assert "1 file changed" in prompt
    assert "gate" in prompt
    assert "strict JSON" in prompt


@pytest.mark.asyncio
async def test_runtime_verifier_invalid_output_is_an_error_not_a_pass() -> None:
    runtime = FakeRunningRuntime(reply="looks fine to me, ship it")
    verifier = RuntimeVerifier(runtime, timeout_s=2.0)
    result = await verifier(_verify_payload())
    assert result["verdict"] == "error"
    assert result["failure_class"] == "verifier_error"
    assert result["failures"] and result["failures"][0]["failure_class"] == "verifier_error"


@pytest.mark.asyncio
async def test_runtime_verifier_timeout_and_crash_are_errors() -> None:
    slow = FakeRunningRuntime(never_finish=True)
    verifier = RuntimeVerifier(slow, timeout_s=0.05)
    timeout = await verifier(_verify_payload())
    assert timeout["verdict"] == "error"
    assert "timeout" in json.dumps(timeout)
    assert slow.aborted == [slow.created[0]["id"]]

    crashing = FakeRunningRuntime(fail_prompt=True)
    crash = await RuntimeVerifier(crashing, timeout_s=2.0)(_verify_payload())
    assert crash["verdict"] == "error"
    assert "provider exploded" in json.dumps(crash)


@pytest.mark.asyncio
async def test_runtime_verifier_error_struct_is_never_a_pass() -> None:
    """The invalid-reply dict must be accepted by the core reply validator."""
    from nini_core.workstation.verification import _validate_verifier_output

    runtime = FakeRunningRuntime(reply="not json")
    result = await RuntimeVerifier(runtime, timeout_s=2.0)(_verify_payload())
    parsed = _validate_verifier_output(result)
    assert parsed is not None
    assert parsed["verdict"] == "error"
    assert parsed["failure_class"] == "verifier_error"


def test_parse_verifier_reply_shapes() -> None:
    assert parse_verifier_reply('{"verdict": "pass", "failures": [], "evidence": []}') == {
        "verdict": "pass",
        "failures": [],
        "evidence": [],
    }
    fenced = parse_verifier_reply('```json\n{"verdict":"PASS"}\n```')
    assert fenced == {"verdict": "pass", "failures": [], "evidence": []}
    prose = parse_verifier_reply(
        'Sure! {"verdict": "fail", "failures": ["x"], "evidence": ["y"], '
        '"failure_class": "test", "summary": "gate red"} hope that helps'
    )
    assert prose == {
        "verdict": "fail",
        "failures": ["x"],
        "evidence": ["y"],
        "failure_class": "test",
        "summary": "gate red",
    }
    # not a verdict / not JSON / empty -> None (the caller turns that into error)
    assert parse_verifier_reply('{"verdict": "maybe"}') is None
    assert parse_verifier_reply("no json here") is None
    assert parse_verifier_reply("") is None
    assert parse_verifier_reply("[1, 2, 3]") is None
