"""Git worktree coordination + probe tests for the Nini Agent Workstation.

Covers: ``**``-aware diff-scope globs, command probe pass/fail/timeout, workspace
and linked-worktree tree snapshots, the worktree ledger (create / idempotent
reuse / worker / commit / merge gate / conflict / delivery apply guards), and
cleanup/GC/orphan handling.
"""

from __future__ import annotations

import hashlib
import subprocess
from datetime import timedelta
from pathlib import Path

import pytest
from nini_core.workstation import (
    DEFAULT_DIFF_DENY,
    Check,
    MergeConflict,
    NotGitRepository,
    PatchScopeError,
    ProbeError,
    Task,
    TreeMismatch,
    WorkspaceDirty,
    WorkstationStore,
    WorktreeDirtyError,
    WorktreeError,
    WorktreeManager,
    git_changed_files,
    glob_match,
    is_git_worktree,
    run_command_probe,
    run_diff_scope_probe,
    snapshot_tree,
    task_branch,
    task_worktree_path,
    utc_now,
    validate_diff_scope,
    worker_branch,
    worker_worktree_path,
)

GATE_SCRIPT = """#!/usr/bin/env bash
set -e
if [ -f FAIL ]; then
  echo "gate: FAIL marker present"
  exit 1
fi
echo "gate ok"
"""


def _git(cwd: Path, *args: str, check: bool = True) -> str:
    proc = subprocess.run(
        ["git", "-C", str(cwd), *args], capture_output=True, text=True, check=False
    )
    if check and proc.returncode != 0:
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


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------------------
# probes: diff scope + globs
# ---------------------------------------------------------------------------


def test_glob_match_supports_double_star() -> None:
    assert glob_match("src/a.py", "src/**")
    assert glob_match("src/deep/b.py", "src/**")
    assert not glob_match("other/a.py", "src/**")
    assert glob_match("y.pem", "**/*.pem")
    assert glob_match("x/y/z.pem", "**/*.pem")
    assert not glob_match("x/y.pem.bak", "**/*.pem")
    assert glob_match(".env", ".env")
    assert glob_match("sub/.env", "**/.env")
    assert glob_match("anything/at/all.txt", "**")


def test_validate_diff_scope_allow_and_deny() -> None:
    ok = validate_diff_scope(["src/a.py", "src/deep/b.py"], ["src/**"], [])
    assert ok["status"] == "pass"
    assert ok["violations"] == []

    outside = validate_diff_scope(["README.md"], ["src/**"], [])
    assert outside["status"] == "fail"
    assert outside["violations"][0]["reason"] == "not_allowed"

    denied = validate_diff_scope(["src/a.pem"], ["**"], ["**/*.pem"])
    assert denied["status"] == "fail"
    assert denied["violations"][0]["reason"] == "denied"
    assert denied["violations"][0]["pattern"] == "**/*.pem"

    secrets = validate_diff_scope(["sub/.env", "ok.py"], ["**"], list(DEFAULT_DIFF_DENY))
    assert secrets["status"] == "fail"
    assert [v["path"] for v in secrets["violations"]] == ["sub/.env"]

    empty_allow = validate_diff_scope(["anything.txt"], [], [])
    assert empty_allow["status"] == "pass"


# ---------------------------------------------------------------------------
# probes: command probe
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_command_probe_pass_fail_timeout(tmp_path: Path) -> None:
    ok = await run_command_probe(tmp_path, "ok", "echo hello-probe")
    assert ok["status"] == "pass"
    assert ok["exit_code"] == 0
    assert "hello-probe" in ok["excerpt"]
    assert ok["log_digest"].startswith("sha256:")
    assert ok["failure_class"] is None
    assert ok["missing_blob"] is False
    assert ok["id"] == "ok" and ok["type"] == "command"

    failed = await run_command_probe(tmp_path, "tests", "echo boom && exit 3")
    assert failed["status"] == "fail"
    assert failed["exit_code"] == 3
    assert failed["failure_class"] == "test"
    assert "boom" in failed["excerpt"]

    timed_out = await run_command_probe(tmp_path, "slow", "sleep 5", timeout_s=0.3)
    assert timed_out["status"] == "timeout"
    assert timed_out["failure_class"] == "infra"
    assert timed_out["duration_ms"] < 3000

    big = await run_command_probe(
        tmp_path, "big", "for i in $(seq 1 200); do echo line-$i; done", max_output=120
    )
    assert big["status"] == "pass"
    assert len(big["excerpt"]) <= 120 + 60
    assert "truncated" in big["excerpt"]


# ---------------------------------------------------------------------------
# probes: snapshot + diff scope probe
# ---------------------------------------------------------------------------


def test_snapshot_tree_workspace_includes_uncommitted_changes(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    base = _git(repo, "rev-parse", "HEAD")
    (repo / "src" / "app.py").write_text("VALUE = 2\n", encoding="utf-8")
    (repo / "src" / "new.py").write_text("X = 1\n", encoding="utf-8")

    snap = snapshot_tree(repo)
    assert snap["mode"] == "workspace"
    assert snap["base_sha"] == base
    assert snap["head_sha"] == base
    assert snap["tree_sha"] != _git(repo, "rev-parse", "HEAD^{tree}")
    assert snap["changed_files"] == ["src/app.py", "src/new.py"]
    assert len(snap["patch_sha256"]) == 64

    with pytest.raises(NotGitRepository):
        snapshot_tree(tmp_path)  # plain directory


def test_diff_scope_probe_reports_scope_and_secrets(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    (repo / "src" / "app.py").write_text("VALUE = 2\n", encoding="utf-8")
    snap = snapshot_tree(repo)

    good = Check(
        id="diff", type="diff_scope", allow=["src/**"], deny=list(DEFAULT_DIFF_DENY), source="host"
    )
    result = run_diff_scope_probe(repo, good, snap["base_sha"], snap["tree_sha"])
    assert result["status"] == "pass"
    assert result["failure_class"] is None
    assert result["changed_files"] == ["src/app.py"]
    assert result["log_digest"].startswith("sha256:")

    (repo / ".env").write_text("SECRET=1\n", encoding="utf-8")
    (repo / "README.md").write_text("changed\n", encoding="utf-8")
    snap2 = snapshot_tree(repo)
    result2 = run_diff_scope_probe(repo, good, snap2["base_sha"], snap2["tree_sha"])
    assert result2["status"] == "fail"
    assert result2["failure_class"] == "contract"
    reasons = {(v["path"], v["reason"]) for v in result2["violations"]}
    assert (".env", "denied") in reasons
    assert ("README.md", "not_allowed") in reasons

    missing = run_diff_scope_probe(repo, good, None, None)
    assert missing["status"] == "fail"
    assert missing["failure_class"] == "infra"
    assert missing["reason"] == "missing_snapshot"

    with pytest.raises(ProbeError):
        git_changed_files(repo, "0" * 40, snap["tree_sha"])


# ---------------------------------------------------------------------------
# WorktreeManager: create / reuse / snapshot / errors
# ---------------------------------------------------------------------------


def test_create_task_worktree_and_idempotent_reuse(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)
    base = _git(repo, "rev-parse", "HEAD")

    record = manager.create_task_worktree("task_abc", repo)
    path = Path(record["path"])
    assert path == task_worktree_path(manager.home, repo.resolve(), "task_abc")
    assert path.is_dir()
    assert record["branch"] == task_branch("task_abc") == "nini/task/task_abc"
    assert record["role"] == "task"
    assert record["status"] == "active"
    assert record["base_sha"] == base
    assert record["head_sha"] == base
    assert record["reused"] is False

    ledger = manager.ledger_load()
    assert list(ledger) == [str(path)]
    assert ledger[str(path)]["task_id"] == "task_abc"
    assert manager.ledger_path.is_file()

    again = manager.create_task_worktree("task_abc", repo)
    assert again["reused"] is True
    assert again["path"] == record["path"]
    assert len(manager.ledger_load()) == 1

    # a fresh non-git directory must fail loudly, never fall back to the shared cwd
    with pytest.raises(WorktreeError):
        manager.create_task_worktree("task_x", tmp_path / "plain")
    bare = tmp_path / "bare.git"
    subprocess.run(["git", "init", "--bare", "-q", str(bare)], check=True, capture_output=True)
    with pytest.raises(WorktreeError):
        manager.create_task_worktree("task_y", bare)

    assert is_git_worktree(path)
    assert not is_git_worktree(tmp_path / "plain")


@pytest.mark.asyncio
async def test_commit_all_and_worktree_snapshot(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)
    base = _git(repo, "rev-parse", "HEAD")
    record = manager.create_task_worktree("task_snap", repo)
    wt = Path(record["path"])

    # nothing to commit -> current HEAD
    same = await manager.commit_all(wt, "noop")
    assert same == base

    (wt / "src" / "app.py").write_text("VALUE = 9\n", encoding="utf-8")
    (wt / "src" / "extra.py").write_text("X = 2\n", encoding="utf-8")
    sha = await manager.commit_all(wt, "change app")
    assert sha != base
    assert manager.ledger_load()[str(wt)]["head_sha"] == sha

    snap = await manager.snapshot_tree(wt, base)
    assert snap["mode"] == "worktree"
    assert snap["base_sha"] == base
    assert snap["tree_sha"] == _git(wt, "rev-parse", "HEAD^{tree}")
    expected_patch = subprocess.run(
        ["git", "-C", str(wt), "diff", "--binary", base, sha],
        capture_output=True,
        check=True,
    ).stdout
    assert snap["patch_sha256"] == sha256_bytes(expected_patch)
    assert snap["changed_files"] == ["src/app.py", "src/extra.py"]


# ---------------------------------------------------------------------------
# WorktreeManager: worker worktree + serialised merge gate
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_worker_worktree_branch_and_apply_worker_patch(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)

    # worker before any task branch: canonical branch name is usable
    solo = manager.create_worker_worktree("task_solo", "sub_a", repo)
    assert solo["branch"] == worker_branch("task_solo", "sub_a")
    assert solo["branch_fallback"] is False
    assert Path(solo["path"]) == worker_worktree_path(
        manager.home, repo.resolve(), "task_solo", "sub_a"
    )

    # with the task branch present, git refs collide -> documented fallback
    task_rec = manager.create_task_worktree("task_merge", repo)
    task_wt = Path(task_rec["path"])
    base = task_rec["base_sha"]
    worker = manager.create_worker_worktree("task_merge", "sub_1", repo)
    worker_wt = Path(worker["path"])
    assert worker["branch_fallback"] is True
    assert worker["branch"] == "nini/task/task_merge--sub/sub_1"
    assert worker_wt.parent == task_wt  # nested layout from isolation.worker_worktree_path

    (worker_wt / "src" / "w.py").write_text("W = 1\n", encoding="utf-8")
    await manager.commit_all(worker_wt, "worker change")

    result = await manager.apply_worker_patch(task_wt, worker_wt, base_sha=base)
    assert result["ok"] is True
    assert result["merged_sha"] != base
    assert result["changed_files"] == ["src/w.py"]
    assert len(result["patch_sha256"]) == 64
    assert (task_wt / "src" / "w.py").read_text(encoding="utf-8") == "W = 1\n"

    # nested worker dir shows up in raw porcelain but not in the manager's dirtiness check
    assert "sub_1/" in _git(task_wt, "status", "--porcelain")
    assert manager._dirty_paths(task_wt) == []  # noqa: SLF001 - internal guard under test

    # allowed_paths rejects out-of-scope worker patches
    worker2 = manager.create_worker_worktree("task_merge", "sub_2", repo)
    worker2_wt = Path(worker2["path"])
    (worker2_wt / "src" / "w.py").write_text("W = 2\n", encoding="utf-8")
    await manager.commit_all(worker2_wt, "worker 2")
    with pytest.raises(PatchScopeError):
        await manager.apply_worker_patch(
            task_wt,
            worker2_wt,
            base_sha=worker2["base_sha"],
            allowed_paths=["docs/**"],
        )

    # uncommitted worker changes are archived and rejected
    (worker2_wt / "src" / "dirty.py").write_text("D = 1\n", encoding="utf-8")
    with pytest.raises(WorktreeDirtyError) as dirty_exc:
        await manager.apply_worker_patch(task_wt, worker2_wt, base_sha=worker2["base_sha"])
    archive = Path(dirty_exc.value.archive_path or "")
    assert archive.is_file()
    assert "dirty.py" in archive.read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_apply_worker_patch_conflict_and_merge_gate_rollback(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)
    task_rec = manager.create_task_worktree("task_conf", repo)
    task_wt = Path(task_rec["path"])
    base = task_rec["base_sha"]

    # merge_gate failure rolls the commit back
    worker_ok = manager.create_worker_worktree("task_conf", "sub_ok", repo)
    worker_ok_wt = Path(worker_ok["path"])
    (worker_ok_wt / "src" / "gate.py").write_text("G = 1\n", encoding="utf-8")
    await manager.commit_all(worker_ok_wt, "gate candidate")
    before_head = _git(task_wt, "rev-parse", "HEAD")

    failed = await manager.apply_worker_patch(
        task_wt,
        worker_ok_wt,
        base_sha=worker_ok["base_sha"],
        merge_gate=lambda sha: {"passed": False, "reason": "probe failed", "sha": sha},
    )
    assert failed["ok"] is False
    assert failed["error"] == "merge_gate_failed"
    assert failed["gate"]["passed"] is False
    assert _git(task_wt, "rev-parse", "HEAD") == before_head
    assert not (task_wt / "src" / "gate.py").exists()
    assert manager._dirty_paths(task_wt) == []  # noqa: SLF001

    # merge_gate pass keeps the commit
    passed = await manager.apply_worker_patch(
        task_wt,
        worker_ok_wt,
        base_sha=worker_ok["base_sha"],
        merge_gate=lambda sha: {"passed": True, "sha": sha},
    )
    assert passed["ok"] is True
    assert (task_wt / "src" / "gate.py").exists()

    # conflict: worker and task both edit the same line -> MergeConflict + rollback
    worker_c = manager.create_worker_worktree("task_conf", "sub_c", repo)
    worker_c_wt = Path(worker_c["path"])
    (worker_c_wt / "src" / "app.py").write_text("VALUE = 100\n", encoding="utf-8")
    await manager.commit_all(worker_c_wt, "worker edit")
    (task_wt / "src" / "app.py").write_text("VALUE = 200\n", encoding="utf-8")
    await manager.commit_all(task_wt, "task edit")
    conflict_head = _git(task_wt, "rev-parse", "HEAD")

    with pytest.raises(MergeConflict) as conf_exc:
        await manager.apply_worker_patch(
            task_wt, worker_c_wt, base_sha=worker_c["base_sha"], commit_message="merge worker"
        )
    assert conf_exc.value.evidence_path and Path(conf_exc.value.evidence_path).is_file()
    assert "src/app.py" in conf_exc.value.conflicts
    assert _git(task_wt, "rev-parse", "HEAD") == conflict_head
    assert "UU " not in _git(task_wt, "status", "--porcelain")
    assert (task_wt / "src" / "app.py").read_text(encoding="utf-8") == "VALUE = 200\n"
    assert manager._dirty_paths(task_wt) == []  # noqa: SLF001
    assert base


# ---------------------------------------------------------------------------
# delivery: apply_task_to_workspace guards
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_apply_task_to_workspace_guards_and_success(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)
    record = manager.create_task_worktree("task_deliver", repo)
    wt = Path(record["path"])
    (wt / "src" / "app.py").write_text("VALUE = 42\n", encoding="utf-8")
    (wt / "src" / "added.py").write_text("ADDED = 1\n", encoding="utf-8")
    await manager.commit_all(wt, "deliverable")
    snap = await manager.snapshot_tree(wt, record["base_sha"])
    verified_tree = snap["tree_sha"]
    verified_patch = snap["patch_sha256"]

    # dirty target is never overwritten
    (repo / "dirty.txt").write_text("mine\n", encoding="utf-8")
    with pytest.raises(WorkspaceDirty):
        await manager.apply_task_to_workspace(
            wt, repo, verified_tree_sha=verified_tree, verified_patch_sha256=verified_patch
        )
    (repo / "dirty.txt").unlink()

    # wrong tree / wrong patch fingerprints are refused
    with pytest.raises(TreeMismatch):
        await manager.apply_task_to_workspace(
            wt, repo, verified_tree_sha="0" * 40, verified_patch_sha256=verified_patch
        )
    with pytest.raises(TreeMismatch):
        await manager.apply_task_to_workspace(
            wt, repo, verified_tree_sha=verified_tree, verified_patch_sha256="0" * 64
        )

    # dry-run reports the files without touching the workspace
    dry = await manager.apply_task_to_workspace(
        wt,
        repo,
        verified_tree_sha=verified_tree,
        verified_patch_sha256=verified_patch,
        dry_run=True,
    )
    assert dry["dry_run"] is True
    assert dry["files"] == ["src/added.py", "src/app.py"]
    assert _git(repo, "status", "--porcelain") == ""

    # real delivery applies the patch and the resulting tree == verified_tree_sha
    applied = await manager.apply_task_to_workspace(
        wt, repo, verified_tree_sha=verified_tree, verified_patch_sha256=verified_patch
    )
    assert applied["ok"] is True
    assert applied["tree_matches_verified"] is True
    assert applied["target_tree"] == verified_tree
    assert applied["files"] == ["src/added.py", "src/app.py"]
    assert (repo / "src" / "app.py").read_text(encoding="utf-8") == "VALUE = 42\n"
    assert (repo / "src" / "added.py").read_text(encoding="utf-8") == "ADDED = 1\n"
    assert _git(repo, "write-tree") == verified_tree


@pytest.mark.asyncio
async def test_apply_task_to_workspace_conflict_rolls_back(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)
    record = manager.create_task_worktree("task_clash", repo)
    wt = Path(record["path"])
    (wt / "src" / "app.py").write_text("VALUE = 100\n", encoding="utf-8")
    await manager.commit_all(wt, "task edit")
    snap = await manager.snapshot_tree(wt, record["base_sha"])

    # advance the target HEAD with a conflicting edit of the same line
    (repo / "src" / "app.py").write_text("VALUE = 200\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "user edit")
    target_head = _git(repo, "rev-parse", "HEAD")

    with pytest.raises(MergeConflict) as exc:
        await manager.apply_task_to_workspace(
            wt,
            repo,
            verified_tree_sha=snap["tree_sha"],
            verified_patch_sha256=snap["patch_sha256"],
        )
    assert exc.value.evidence_path and Path(exc.value.evidence_path).is_file()
    assert _git(repo, "rev-parse", "HEAD") == target_head
    assert _git(repo, "status", "--porcelain") == ""
    assert (repo / "src" / "app.py").read_text(encoding="utf-8") == "VALUE = 200\n"

    # a mismatched verified tree is still refused on a clean, compatible target
    _git(repo, "reset", "--hard", record["base_sha"])
    with pytest.raises(TreeMismatch):
        await manager.apply_task_to_workspace(
            wt,
            repo,
            verified_tree_sha="1" * 40,
            verified_patch_sha256=snap["patch_sha256"],
        )
    assert _git(repo, "status", "--porcelain") == ""


# ---------------------------------------------------------------------------
# cleanup / GC / discard / ledger projection
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_discard_and_cleanup_gc_with_orphans_and_quota(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)

    rec_a = manager.create_task_worktree("task_a", repo)
    rec_b = manager.create_task_worktree("task_b", repo)
    worker = manager.create_worker_worktree("task_a", "sub_1", repo)

    # default cleanup keeps active, young worktrees
    first = await manager.cleanup()
    assert first["removed"] == []
    reasons = {item["path"]: item["reason"] for item in first["skipped"]}
    assert reasons[rec_a["path"]] == "not_eligible"

    # active path protection wins over eligibility
    manager.mark_merged(rec_a["path"], rec_a["head_sha"])
    all_paths = [rec_a["path"], rec_b["path"], worker["path"]]
    protected = await manager.cleanup(
        active_paths=all_paths, now=utc_now() + timedelta(hours=48), keep_hours=0
    )
    assert protected["removed"] == []
    skipped_by_path = {item["path"]: item["reason"] for item in protected["skipped"]}
    assert skipped_by_path[rec_a["path"]] == "active_path"

    # discard removes the directory + branch and marks the ledger abandoned
    discarded = await manager.discard(worker, reason="test discard")
    assert discarded["status"] == "abandoned"
    assert not Path(worker["path"]).exists()
    branches = _git(repo, "branch", "--format=%(refname:short)")
    assert worker["branch"] not in branches
    assert manager.ledger_load()[worker["path"]]["status"] == "abandoned"

    # pinned records are never cleaned (rec_a protected by active_paths, worker dead entry)
    ledger = manager.ledger_load()
    ledger[rec_b["path"]]["pinned"] = True
    manager.ledger_save(ledger)
    pinned = await manager.cleanup(
        active_paths=[rec_a["path"]], now=utc_now() + timedelta(hours=100), keep_hours=0
    )
    assert rec_a["path"] not in pinned["removed"]
    assert rec_b["path"] not in pinned["removed"]
    assert any(
        item["path"] == rec_b["path"] and item["reason"] == "pinned"
        for item in pinned["skipped"]
    )
    assert any(
        item["path"] == worker["path"] and item["reason"] == "missing_path"
        for item in pinned["skipped"]
    )
    ledger = manager.ledger_load()
    assert rec_b["path"] in ledger and worker["path"] not in ledger
    ledger[rec_b["path"]]["pinned"] = False
    manager.ledger_save(ledger)

    # unknown directory under <home>/worktrees is registered as orphan, never deleted
    orphan_dir = manager.worktrees_root / "repo" / "orphan-task"
    orphan_dir.parent.mkdir(parents=True, exist_ok=True)
    _git(repo, "worktree", "add", "-q", "-b", "orphan-branch", str(orphan_dir), "HEAD")
    swept = await manager.cleanup(task_id="task_missing")
    assert str(orphan_dir.resolve()) in swept["orphan_dirs"]
    assert orphan_dir.is_dir()
    ledger = manager.ledger_load()
    assert ledger[str(orphan_dir.resolve())]["managed"] is False
    assert ledger[str(orphan_dir.resolve())]["orphan"] is True

    # global quota evicts the oldest eligible managed worktree first
    manager.mark_merged(rec_b["path"], rec_b["head_sha"])
    quota = await manager.cleanup(
        task_id="task_a", max_bytes=1, now=utc_now() + timedelta(hours=1), keep_hours=24
    )
    assert rec_a["path"] in quota["removed"]
    assert not Path(rec_a["path"]).exists()
    assert quota["bytes_freed"] > 0
    # task_b was out of scope for the task_id filter
    assert Path(rec_b["path"]).exists()
    assert rec_b["path"] in manager.ledger_load()

    gc_result = await manager.gc(task_id="task_b", max_bytes=1, keep_hours=24)
    assert rec_b["path"] in gc_result["removed"]
    assert not Path(rec_b["path"]).exists()
    assert {"removed", "skipped", "bytes_freed", "orphan_dirs"} <= set(gc_result)
    assert orphan_dir.is_dir()  # orphans survive GC
    assert rec_a["path"] not in manager.ledger_load()
    assert rec_b["path"] not in manager.ledger_load()


@pytest.mark.asyncio
async def test_reconcile_projection_writes_store_rows(tmp_path: Path) -> None:
    home = tmp_path / "home"
    repo = make_repo(tmp_path / "repo")
    manager = WorktreeManager(home)
    store = WorkstationStore(tmp_path / "nini.db")
    await store.open()
    try:
        task = Task(id="task_proj", title="proj", goal="g", cwd=str(repo))
        await store.create_task(task)
        record = manager.create_task_worktree("task_proj", repo)
        worker = manager.create_worker_worktree("task_proj", "sub_p", repo)
        result = await manager.reconcile_projection(store, "task_proj")
        assert result["tasks"] == 1
        assert result["records"] == 2
        rows = await store.list_worktrees("task_proj")
        by_path = {row["path"]: row for row in rows}
        assert by_path[record["path"]]["role"] == "task"
        assert by_path[record["path"]]["branch"] == "nini/task/task_proj"
        assert by_path[record["path"]]["base_sha"] == record["base_sha"]
        assert by_path[worker["path"]]["role"] == "worker"
        assert by_path[worker["path"]]["status"] == "active"
        # idempotent rebuild
        await manager.reconcile_projection(store, "task_proj")
        assert len(await store.list_worktrees("task_proj")) == 2
        # unknown task id does not raise for a missing task row
        empty = await manager.reconcile_projection(store, "task_absent")
        assert empty["records"] == 0
    finally:
        await store.close()


def test_ledger_load_save_atomic_and_write_tree_alias(tmp_path: Path) -> None:
    home = tmp_path / "home"
    manager = WorktreeManager(home)
    assert manager.ledger_load() == {}
    manager.ledger_save({"/xor/a": {"path": "/xor/a", "task_id": "t", "status": "active"}})
    loaded = manager.ledger_load()
    assert loaded["/xor/a"]["task_id"] == "t"
    # write_tree is the documented alias of ledger_save
    manager.write_tree({"/xor/b": {"path": "/xor/b", "task_id": "t2"}})
    assert set(manager.ledger_load()) == {"/xor/b"}
    leftovers = [p.name for p in home.iterdir() if p.suffix == ".tmp"]
    assert leftovers == []


def test_worktree_config_defaults(tmp_path: Path) -> None:
    manager = WorktreeManager(tmp_path / "h2")
    assert manager.timeout_s == 60.0
    assert manager.git_bin == "git"
    assert str(manager.ledger_path).endswith("worktrees.json")
    lock = manager.delivery_lock_path(tmp_path / "repo")
    assert lock.parent == manager.delivery_locks_dir
    assert lock.name.endswith(".lock") and len(lock.stem) == 16
