"""Domain tests for the Nini Agent Workstation core package.

Covers the state machine (transitions + needs_human actions), workspace
isolation, acceptance contract detection/validation, verdict aggregation,
retry/escalation decisions, task budget reserve and role routing.
"""

from __future__ import annotations

import inspect
import json
import os
from pathlib import Path

import pytest
from nini_core.workstation import (
    ALLOWED_TRANSITIONS,
    DEFAULT_HOST_DENYLIST,
    AcceptanceContract,
    Check,
    InvalidTransition,
    RetryDecision,
    RoleConfig,
    TaskStatus,
    WorkspaceScope,
    aggregate_verdict,
    assert_transition,
    budget_allows_phase,
    can_transition,
    choose_role_model,
    classify_failure,
    command_error,
    contract_hash,
    default_task_budget,
    detect_contract,
    is_active,
    is_terminal,
    repo_leaf,
    resolve_needs_human_action,
    retry_decision,
    task_branch,
    task_worktree_path,
    validate_contract,
    worker_branch,
    worker_worktree_path,
)

ALL_STATUS_VALUES = {status.value for status in TaskStatus}

ALLOWED_SAMPLE = [
    ("pending", "planning"),
    ("pending", "cancelled"),
    ("planning", "executing"),
    ("planning", "awaiting_plan_approval"),
    ("planning", "needs_human"),
    ("planning", "cancelled"),
    ("awaiting_plan_approval", "executing"),
    ("awaiting_plan_approval", "planning"),
    ("awaiting_plan_approval", "cancelled"),
    ("executing", "verifying"),
    ("executing", "needs_human"),
    ("executing", "cancelled"),
    ("verifying", "passed"),
    ("verifying", "awaiting_merge"),
    ("verifying", "executing"),
    ("verifying", "needs_human"),
    ("verifying", "cancelled"),
    ("awaiting_merge", "passed"),
    ("awaiting_merge", "needs_human"),
    ("awaiting_merge", "cancelled"),
    ("needs_human", "planning"),
    ("needs_human", "executing"),
    ("needs_human", "awaiting_merge"),
    ("needs_human", "failed"),
    ("needs_human", "cancelled"),
    ("passed", "reverted"),
    ("passed", "executing"),
    ("reverted", "executing"),
]

FORBIDDEN_SAMPLE = [
    ("pending", "executing"),
    ("pending", "passed"),
    ("pending", "needs_human"),
    ("planning", "verifying"),
    ("planning", "passed"),
    ("planning", "failed"),
    ("awaiting_plan_approval", "verifying"),
    ("executing", "passed"),
    ("executing", "planning"),
    ("executing", "awaiting_merge"),
    ("verifying", "planning"),
    ("verifying", "failed"),
    ("awaiting_merge", "executing"),
    ("awaiting_merge", "planning"),
    ("needs_human", "passed"),
    ("needs_human", "reverted"),
    ("needs_human", "needs_human"),
    ("passed", "failed"),
    ("passed", "cancelled"),
    ("passed", "needs_human"),
    ("reverted", "passed"),
    ("reverted", "failed"),
    ("failed", "executing"),
    ("failed", "planning"),
    ("failed", "cancelled"),
    ("cancelled", "executing"),
    ("cancelled", "planning"),
    ("cancelled", "failed"),
]


def _contract_dict(required, optional=None, waiver=None, version=1):
    return {
        "version": version,
        "required": required,
        "optional": optional or [],
        "review": {"enabled": True},
        "browser": {"enabled": False},
        "waiver": waiver,
    }


def _cmd_check(check_id="unit", cmd="uv run pytest -q tests", **extra):
    item = {"id": check_id, "type": "command", "cmd": cmd, "timeout_s": 300}
    item.update(extra)
    return item


DIFF_CHECK = {"id": "diff", "type": "diff_scope", "allow": ["**"], "deny": [".env"]}


# ---------------------------------------------------------------------------
# state machine
# ---------------------------------------------------------------------------


def test_status_enum_and_transition_table_are_closed():
    assert ALL_STATUS_VALUES == set(ALLOWED_TRANSITIONS)
    assert {s.value for s in TaskStatus} == {
        "pending",
        "planning",
        "awaiting_plan_approval",
        "executing",
        "verifying",
        "awaiting_merge",
        "needs_human",
        "passed",
        "reverted",
        "failed",
        "cancelled",
    }
    for targets in ALLOWED_TRANSITIONS.values():
        assert targets <= ALL_STATUS_VALUES
    # failed / cancelled have no outgoing edges; only passed/reverted reopen.
    assert ALLOWED_TRANSITIONS["failed"] == frozenset()
    assert ALLOWED_TRANSITIONS["cancelled"] == frozenset()
    assert ALLOWED_TRANSITIONS["passed"] == frozenset({"reverted", "executing"})
    assert ALLOWED_TRANSITIONS["reverted"] == frozenset({"executing"})
    # verifying can retry into executing but never loop into itself or jump to planning.
    assert "executing" in ALLOWED_TRANSITIONS["verifying"]
    assert "verifying" not in ALLOWED_TRANSITIONS["verifying"]
    assert "planning" not in ALLOWED_TRANSITIONS["verifying"]


@pytest.mark.parametrize(("src", "dst"), ALLOWED_SAMPLE)
def test_allowed_transitions(src, dst):
    assert can_transition(src, dst) is True
    assert assert_transition(src, dst) == dst
    assert assert_transition(TaskStatus(src), TaskStatus(dst)) == dst


@pytest.mark.parametrize(("src", "dst"), FORBIDDEN_SAMPLE)
def test_forbidden_transitions(src, dst):
    assert can_transition(src, dst) is False
    with pytest.raises(InvalidTransition):
        assert_transition(src, dst)


def test_cancel_reaches_cancelled_only_from_non_terminal():
    for status in ALL_STATUS_VALUES:
        expected = status not in {"passed", "reverted", "failed", "cancelled"}
        assert can_transition(status, "cancelled") is expected, status


def test_unknown_status_is_rejected_and_assert_transition_raises():
    assert can_transition("bogus", "planning") is False
    assert can_transition("pending", "bogus") is False
    with pytest.raises(InvalidTransition):
        assert_transition("pending", "bogus")
    with pytest.raises(ValueError):
        assert_transition("pending", "bogus")


def test_is_terminal_and_is_active_and_phase():
    for status in {"passed", "reverted", "failed", "cancelled"}:
        assert is_terminal(status) is True
    for status in {"pending", "planning", "executing", "verifying", "needs_human"}:
        assert is_terminal(status) is False
    assert is_active("executing") is True
    assert is_active("passed") is False
    assert is_active("unknown") is False


# ---------------------------------------------------------------------------
# needs_human resolution
# ---------------------------------------------------------------------------


def test_needs_human_approve_by_blocked_from():
    assert resolve_needs_human_action("planning", "approve") == "planning"
    assert resolve_needs_human_action("executing", "approve") == "executing"
    assert resolve_needs_human_action("awaiting_merge", "approve") == "awaiting_merge"
    with pytest.raises(ValueError):
        resolve_needs_human_action("verifying", "approve")


def test_needs_human_verifying_only_retry_or_revise():
    assert resolve_needs_human_action("verifying", "retry_new_attempt") == "executing"
    assert resolve_needs_human_action("verifying", "revise_contract") == "planning"
    with pytest.raises(ValueError):
        resolve_needs_human_action("verifying", "extend_budget")


def test_needs_human_extend_budget_and_combinations():
    assert resolve_needs_human_action("planning", "extend_budget") == "planning"
    assert resolve_needs_human_action("executing", "extend_budget") == "executing"
    assert resolve_needs_human_action("awaiting_merge", "extend_budget") == "awaiting_merge"
    assert (
        resolve_needs_human_action("verifying", "extend_budget+retry_new_attempt")
        == "executing"
    )
    assert (
        resolve_needs_human_action("verifying", ["extend_budget", "retry_new_attempt"])
        == "executing"
    )
    with pytest.raises(ValueError):
        resolve_needs_human_action("verifying", "extend_budget+revise_contract")


def test_needs_human_reject_cancel_resume_and_invalid():
    assert resolve_needs_human_action("verifying", "reject") == "failed"
    assert resolve_needs_human_action("planning", "reject") == "failed"
    assert resolve_needs_human_action("executing", "cancel") == "cancelled"
    assert resolve_needs_human_action("awaiting_merge", "resume_merge") == "awaiting_merge"
    with pytest.raises(ValueError):
        resolve_needs_human_action("executing", "resume_merge")
    with pytest.raises(ValueError):
        resolve_needs_human_action("verifying", "teleport")
    with pytest.raises(ValueError):
        resolve_needs_human_action("needs_human", "approve")
    with pytest.raises(ValueError):
        resolve_needs_human_action("passed", "approve")
    with pytest.raises(ValueError):
        resolve_needs_human_action("verifying", "")


def test_every_resolved_needs_human_target_is_a_legal_edge():
    for blocked in ("planning", "executing", "verifying", "awaiting_merge"):
        for action in ("reject", "cancel", "retry_new_attempt", "revise_contract"):
            try:
                target = resolve_needs_human_action(blocked, action)
            except ValueError:
                continue
            assert can_transition("needs_human", target), (blocked, action, target)
        actions = ("approve", "extend_budget", "resume_merge", "extend_budget+retry_new_attempt")
        for action in actions:
            try:
                target = resolve_needs_human_action(blocked, action)
            except ValueError:
                continue
            assert can_transition("needs_human", target), (blocked, action, target)


# ---------------------------------------------------------------------------
# isolation
# ---------------------------------------------------------------------------


def test_branch_and_worktree_naming():
    assert task_branch("t42") == "nini/task/t42"
    assert worker_branch("t42", "s1") == "nini/task/t42/sub/s1"
    home = Path("/tmp/nini-home")
    assert task_worktree_path(home, "/Users/x/projects/nini", "t42") == (
        home / "worktrees" / "nini" / "t42"
    )
    assert worker_worktree_path(home, "/Users/x/projects/nini", "t42", "s1") == (
        home / "worktrees" / "nini" / "t42" / "s1"
    )
    # ids are sanitised, path traversal is refused
    with pytest.raises(ValueError):
        task_branch("../escape")
    with pytest.raises(ValueError):
        worker_branch("t1", "a/b")
    with pytest.raises(ValueError):
        task_branch("..")
    assert task_branch("task 42") == "nini/task/task-42"


def test_repo_leaf_is_safe():
    assert repo_leaf("/Users/jerry/projects/nini") == "nini"
    assert repo_leaf("nini/") == "nini"
    assert repo_leaf("acme/web.app") == "web.app"
    assert repo_leaf(".hidden") == "hidden"
    assert repo_leaf("..") == "repo"
    assert repo_leaf("") == "repo"
    assert repo_leaf("a b/c:d") == "c-d"
    assert "/" not in repo_leaf("../../etc/passwd")
    assert ".." not in repo_leaf("../../etc/passwd")


def test_workspace_scope_enforces_root(tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_text("secret")
    inner = root / "src" / "a.py"
    inner.parent.mkdir()
    inner.write_text("x")

    scope = WorkspaceScope(root)
    assert scope.root == root.resolve()
    assert scope.resolve("src/a.py") == inner.resolve()
    assert scope.resolve(inner) == inner.resolve()
    assert scope.contains("src/a.py") is True
    assert scope.contains(outside) is False
    assert "src/a.py" in scope
    assert scope.relative("src/a.py") == "src/a.py"

    with pytest.raises(PermissionError):
        scope.resolve("../outside.txt")
    with pytest.raises(PermissionError):
        scope.resolve(outside)
    with pytest.raises(PermissionError):
        scope.resolve(root / ".." / "outside.txt")
    with pytest.raises(PermissionError):
        scope.assert_within("/etc/passwd")


def test_workspace_scope_blocks_symlink_escape(tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("x")
    link = root / "link"
    os.symlink(outside, link)

    scope = WorkspaceScope(root)
    assert scope.contains("link/secret.txt") is False
    with pytest.raises(PermissionError):
        scope.resolve("link/secret.txt")
    with pytest.raises(PermissionError):
        scope.resolve("link")


def test_workspace_scope_rejects_empty_root(tmp_path):
    with pytest.raises(ValueError):
        WorkspaceScope("")


# ---------------------------------------------------------------------------
# command allow/deny list
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "cmd",
    [
        "true",
        ":",
        "echo ok",
        "exit 0",
        "sleep 5",
        "pwd",
        "ls -la",
        "true && echo done",
        "printf 'ok'",
    ],
)
def test_noop_commands_are_rejected(cmd):
    assert command_error(cmd) == "trivial_command"
    assert "true" in DEFAULT_HOST_DENYLIST and "echo" in DEFAULT_HOST_DENYLIST


@pytest.mark.parametrize(
    "cmd",
    [
        "uv run pytest -q packages/nini-core/tests",
        "pytest -q",
        "python -m pytest tests",
        "ruff check .",
        "npm test",
        "pnpm -C apps/web build",
        "pnpm run lint",
        "vitest run",
        "npx jest",
        "cargo test",
        "go test ./...",
        "make test",
        "node --test",
        "bash scripts/gate.sh",
        "./scripts/gate.sh",
        "cd apps/web && pnpm test",
        "uv run pytest -q 2>&1 | tail -20",
    ],
)
def test_known_runners_are_accepted(cmd):
    # "./scripts/gate.sh" is not a runner basename; everything else passes
    if cmd == "./scripts/gate.sh":
        assert command_error(cmd) == "command_not_allowlisted"
    else:
        assert command_error(cmd) is None


@pytest.mark.parametrize(
    "cmd",
    [
        "rm -rf /tmp/x",
        "curl http://example.com",
        "python -c 'print(1)'",
        "node -e 'console.log(1)'",
        "bash -c 'echo hi'",
        "cat README.md",
        "tail -5 log.txt",
        "grep foo bar.txt",
        "sleep 1 && rm -rf build",
    ],
)
def test_unlisted_or_side_effect_commands_are_rejected(cmd):
    assert command_error(cmd) == "command_not_allowlisted"


def test_command_error_empty_and_host_overrides():
    assert command_error("") == "empty_command"
    assert command_error(None) == "empty_command"
    assert command_error("my-custom-runner --all") == "command_not_allowlisted"
    assert command_error("my-custom-runner --all", host_allowlist=("my-custom-runner",)) is None
    assert command_error("pytest -q", host_denylist=["pytest"]) == "trivial_command"


# ---------------------------------------------------------------------------
# detected contract + validate_contract
# ---------------------------------------------------------------------------


def _make_python_repo(root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    (root / "pyproject.toml").write_text(
        "[tool.pytest.ini_options]\naddopts = '-q'\n[tool.ruff]\nline-length = 100\n"
    )
    (root / "tests").mkdir()
    (root / "tests" / "test_sample.py").write_text("def test_ok():\n    assert True\n")


def test_detect_contract_python_repo_auto_freezes(tmp_path):
    repo = tmp_path / "repo"
    _make_python_repo(repo)
    contract = detect_contract(repo)
    assert contract is not None
    ids = [check.id for check in contract.required]
    assert "diff" in ids
    assert "pytest" in ids
    assert "ruff" in ids
    diff = next(check for check in contract.required if check.type == "diff_scope")
    assert diff.source == "detected" and diff.template_id == "builtin.diff_scope"
    pytest_check = next(check for check in contract.required if check.id == "pytest")
    assert pytest_check.cmd is not None and "pytest" in pytest_check.cmd
    assert pytest_check.source == "detected"
    assert all(check.source == "detected" for check in contract.required)

    result = validate_contract(contract)
    assert result.errors == []
    assert result.auto_freeze is True
    assert result.requires_approval is False
    assert result.contract.required == contract.required


def test_detect_contract_gate_and_package_json(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "scripts").mkdir()
    (repo / "scripts" / "gate.sh").write_text("#!/bin/sh\nset -e\n")
    (repo / "package.json").write_text(
        json.dumps({"scripts": {"test": "vitest run", "lint": "eslint .", "build": "vite build"}})
    )
    contract = detect_contract(repo)
    assert contract is not None
    required_ids = {check.id for check in contract.required}
    optional_ids = {check.id for check in contract.optional}
    assert {"gate", "pkg_test", "pkg_lint"} <= required_ids
    assert "pkg_build" in optional_ids
    gate = next(check for check in contract.required if check.id == "gate")
    assert gate.cmd == "bash scripts/gate.sh"
    pkg_test = next(check for check in contract.required if check.id == "pkg_test")
    assert pkg_test.cmd == "npm test"
    assert pkg_test.template_id == "package.json:scripts.test"
    result = validate_contract(contract)
    assert result.errors == []
    assert result.auto_freeze is True


def test_detect_contract_only_build_is_promoted_to_required(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "package.json").write_text(json.dumps({"scripts": {"build": "tsc"}}))
    contract = detect_contract(repo)
    assert contract is not None
    assert any(check.id == "pkg_build" for check in contract.required)
    result = validate_contract(contract)
    assert result.errors == []
    assert result.auto_freeze is True


def test_detect_contract_returns_none_for_unknown_repo(tmp_path):
    repo = tmp_path / "empty"
    repo.mkdir()
    (repo / "README.md").write_text("# nothing to detect")
    assert detect_contract(repo) is None
    assert detect_contract(tmp_path / "missing-dir") is None


def test_validate_model_contract_requires_approval_and_has_no_errors():
    contract = _contract_dict(
        required=[
            DIFF_CHECK,
            _cmd_check("unit", "uv run pytest -q packages/nini-core/tests"),
            _cmd_check("lint", "uv run ruff check ."),
        ],
        optional=[_cmd_check("build", "pnpm -C apps/web build")],
    )
    result = validate_contract(contract)
    assert result.errors == []
    assert result.auto_freeze is False
    assert result.requires_approval is True
    # default source for unmarked checks is the untrusted "model"
    assert all(check.source == "model" for check in result.contract.required)


def test_validate_rejects_empty_required_and_missing_diff_scope():
    result = validate_contract(_contract_dict(required=[]))
    assert "required_empty" in result.errors
    assert "missing_diff_scope" in result.errors
    assert result.auto_freeze is False and result.requires_approval is False

    no_diff = _contract_dict(required=[_cmd_check("unit", "uv run pytest -q tests")])
    result = validate_contract(no_diff)
    assert "missing_diff_scope" in result.errors
    assert result.auto_freeze is False


def test_validate_rejects_optional_flag_inside_required():
    contract = _contract_dict(
        required=[
            DIFF_CHECK,
            _cmd_check("unit", "uv run pytest -q tests", optional=True, source="detected"),
        ]
    )
    result = validate_contract(contract)
    assert any(err.startswith("required_check_has_optional_field") for err in result.errors)
    assert result.auto_freeze is False and result.requires_approval is False


def test_validate_rejects_trivial_and_not_allowlisted_commands():
    for cmd in ("echo ok", "true", "exit 0", "sleep 10", "pwd", "ls"):
        contract = _contract_dict(
            required=[DIFF_CHECK, _cmd_check("unit", cmd, source="detected", template_id="x")]
        )
        result = validate_contract(contract)
        assert "trivial_command:unit" in result.errors, cmd
        assert result.auto_freeze is False

    bad = _contract_dict(required=[DIFF_CHECK, _cmd_check("unit", "rm -rf build")])
    result = validate_contract(bad)
    assert "command_not_allowlisted:unit" in result.errors
    assert "missing_deterministic_check" in result.errors


def test_validate_model_command_needs_approval_not_error():
    contract = _contract_dict(
        required=[DIFF_CHECK, _cmd_check("unit", "uv run pytest -q tests", source="model")]
    )
    result = validate_contract(contract)
    assert result.errors == []
    assert result.auto_freeze is False
    assert result.requires_approval is True


def test_validate_host_command_needs_approval_and_host_allowlist():
    contract = _contract_dict(
        required=[
            {**DIFF_CHECK, "source": "detected"},
            _cmd_check("unit", "custom-runner verify", source="host"),
        ]
    )
    result = validate_contract(contract)
    assert "command_not_allowlisted:unit" in result.errors

    result = validate_contract(contract, host_allowlist=("custom-runner",))
    assert result.errors == []
    assert result.auto_freeze is False
    assert result.requires_approval is True


def test_validate_auto_freeze_requires_detected_test_build_lint_command():
    contract = _contract_dict(
        required=[
            {**DIFF_CHECK, "source": "detected"},
            {
                "id": "prep",
                "type": "command",
                "cmd": "bash scripts/prepare.sh",
                "source": "detected",
                "template_id": "scripts/prepare.sh",
            },
        ]
    )
    result = validate_contract(contract)
    assert result.errors == []
    assert result.auto_freeze is False
    assert result.requires_approval is True

    with_tbl = _contract_dict(
        required=[
            {**DIFF_CHECK, "source": "detected"},
            {
                "id": "prep",
                "type": "command",
                "cmd": "bash scripts/prepare.sh",
                "source": "detected",
                "template_id": "scripts/prepare.sh",
            },
            {
                "id": "pytest",
                "type": "command",
                "cmd": "pytest -q",
                "source": "detected",
                "template_id": "detected:pytest",
            },
        ]
    )
    result = validate_contract(with_tbl)
    assert result.errors == []
    assert result.auto_freeze is True


def test_validate_high_risk_command_blocks_auto_freeze():
    contract = _contract_dict(
        required=[
            {**DIFF_CHECK, "source": "detected"},
            _cmd_check(
                "unit",
                "pytest -q",
                source="detected",
                template_id="detected:pytest",
            ),
            _cmd_check("net", "curl http://example.com", source="host"),
        ]
    )
    result = validate_contract(contract, host_allowlist=("curl",))
    assert result.errors == []
    assert result.auto_freeze is False
    assert result.requires_approval is True


def test_validate_waiver_rules():
    waiver = {"by": "host:jerry", "reason": "docs-only change", "at": "2027-01-02T00:00:00+00:00"}
    contract = _contract_dict(required=[{**DIFF_CHECK, "source": "detected"}], waiver=waiver)
    result = validate_contract(contract)
    assert result.errors == []
    # waiver never auto-freezes: host approval is recorded explicitly
    assert result.auto_freeze is False
    assert result.requires_approval is True

    # without waiver, diff_scope alone has no deterministic check -> rejected
    result = validate_contract(_contract_dict(required=[{**DIFF_CHECK, "source": "detected"}]))
    assert "missing_deterministic_check" in result.errors

    for bad in (
        {"by": "host", "reason": "x"},
        {"by": "host", "reason": "x", "at": ""},
        {"by": "", "reason": "x", "at": "now"},
        "host-said-ok",
    ):
        result = validate_contract(_contract_dict(required=[], waiver=bad))
        assert "invalid_waiver" in result.errors, bad
        assert result.auto_freeze is False and result.requires_approval is False


def test_validate_schema_errors_and_optional_failures_do_not_block_required():
    dup = _contract_dict(
        required=[DIFF_CHECK, _cmd_check("unit", "pytest -q"), _cmd_check("unit", "ruff check .")]
    )
    result = validate_contract(dup)
    assert "duplicate_check_id:unit" in result.errors

    bad_type = _contract_dict(required=[DIFF_CHECK, {"id": "x", "type": "weird", "cmd": "pytest"}])
    assert any(err.startswith("invalid_check_type:x") for err in validate_contract(bad_type).errors)

    bad_source = _contract_dict(
        required=[DIFF_CHECK, _cmd_check("unit", "pytest -q", source="trusted")]
    )
    assert any(
        err.startswith("invalid_check_source:unit") for err in validate_contract(bad_source).errors
    )

    bad_timeout = _contract_dict(
        required=[DIFF_CHECK, _cmd_check("unit", "pytest -q", timeout_s=-1)]
    )
    timeout_errors = validate_contract(bad_timeout).errors
    assert any(err.startswith("invalid_timeout:unit") for err in timeout_errors)

    missing_cmd = _contract_dict(required=[DIFF_CHECK, {"id": "unit", "type": "command"}])
    assert "missing_cmd:unit" in validate_contract(missing_cmd).errors

    bad_version = _contract_dict(required=[DIFF_CHECK, _cmd_check("unit", "pytest -q")], version=0)
    assert any(err.startswith("invalid_version") for err in validate_contract(bad_version).errors)


def test_validate_accepts_dict_and_contract_objects_and_contract_hash_is_stable():
    contract = AcceptanceContract.from_dict(_contract_dict(required=[DIFF_CHECK]))
    result = validate_contract(contract, mutates_files=False)
    assert "missing_deterministic_check" in result.errors or result.errors == []

    base = _contract_dict(required=[DIFF_CHECK, _cmd_check("unit", "pytest -q")])
    h1 = contract_hash(base)
    h2 = contract_hash(AcceptanceContract.from_dict(base))
    assert h1 == h2 and len(h1) == 64
    changed = _contract_dict(required=[DIFF_CHECK, _cmd_check("unit", "pytest -q tests")])
    assert contract_hash(changed) != h1


# ---------------------------------------------------------------------------
# verdict aggregation / failure classification
# ---------------------------------------------------------------------------


def _agg_contract():
    return _contract_dict(
        required=[
            DIFF_CHECK,
            _cmd_check("unit", "pytest -q tests"),
            _cmd_check("build", "npm run build"),
        ],
        optional=[_cmd_check("e2e", "pnpm run e2e")],
    )


def test_aggregate_verdict_pass_requires_evidence_and_verifier():
    contract = _agg_contract()
    checks = [
        {"id": "diff", "status": "pass", "evidence": {"files": 2}},
        {"id": "unit", "status": "pass", "exit_code": 0, "duration_ms": 100},
        {"id": "build", "status": "pass", "exit_code": 0},
        {"id": "e2e", "status": "pass", "exit_code": 0},
    ]
    result = aggregate_verdict(contract, checks, "pass")
    assert result.verdict == "pass"
    assert result.failure_class is None
    assert result.failures == [] and result.warnings == [] and result.missing == []


def test_aggregate_verdict_optional_failure_only_warns():
    contract = _agg_contract()
    checks = [
        {"id": "diff", "status": "pass", "evidence": {"files": 1}},
        {"id": "unit", "status": "pass", "exit_code": 0},
        {"id": "build", "status": "pass", "exit_code": 0},
        {"id": "e2e", "status": "fail", "exit_code": 1},
    ]
    result = aggregate_verdict(contract, checks, {"verdict": "pass"})
    assert result.verdict == "pass"
    assert len(result.warnings) == 1 and result.warnings[0]["check"] == "e2e"
    assert result.failures == []


def test_aggregate_verdict_required_fail_and_evidence_missing():
    contract = _agg_contract()

    failing = [
        {"id": "diff", "status": "pass", "evidence": {"files": 1}},
        {"id": "unit", "status": "fail", "exit_code": 1, "reason": "assertion"},
        {"id": "build", "status": "pass", "exit_code": 0},
    ]
    result = aggregate_verdict(contract, failing, "pass")
    assert result.verdict == "fail"
    assert result.failure_class == "test"
    assert any(item["check"] == "unit" for item in result.failures)

    no_evidence = [
        {"id": "diff", "status": "pass", "evidence": {"files": 1}},
        {"id": "unit", "status": "pass"},
        {"id": "build", "status": "pass", "exit_code": 0},
    ]
    result = aggregate_verdict(contract, no_evidence, "pass")
    assert result.verdict == "fail"
    assert "unit" in result.missing
    assert any(item.get("reason") == "missing_evidence" for item in result.failures)

    missing_result = [
        {"id": "diff", "status": "pass", "evidence": {"files": 1}},
        {"id": "unit", "status": "pass", "exit_code": 0},
    ]
    result = aggregate_verdict(contract, missing_result, "pass")
    assert result.verdict == "fail"
    assert "build" in result.missing
    assert result.failure_class == "build"

    # diff_scope failure classifies as contract
    diff_fail = [
        {"id": "diff", "status": "fail", "evidence": {"violations": [".env"]}},
        {"id": "unit", "status": "pass", "exit_code": 0},
        {"id": "build", "status": "pass", "exit_code": 0},
    ]
    result = aggregate_verdict(contract, diff_fail, "pass")
    assert result.verdict == "fail"
    assert result.failure_class == "contract"


def test_aggregate_verdict_timeout_is_infra_failure():
    contract = _agg_contract()
    checks = {
        "diff": {"status": "pass", "evidence": {"files": 1}},
        "unit": {"status": "timeout", "exit_code": 124},
        "build": {"status": "pass", "exit_code": 0},
    }
    result = aggregate_verdict(contract, checks, "pass")
    assert result.verdict == "fail"
    assert result.failure_class == "infra"


def test_aggregate_verdict_verifier_rules():
    contract = _agg_contract()
    checks = [
        {"id": "diff", "status": "pass", "evidence": {"files": 1}},
        {"id": "unit", "status": "pass", "exit_code": 0},
        {"id": "build", "status": "pass", "exit_code": 0},
    ]
    failed = aggregate_verdict(contract, checks, {"verdict": "fail", "failure_class": "code"})
    assert failed.verdict == "fail"
    assert failed.failure_class == "code"

    inferred = aggregate_verdict(
        contract, checks, {"verdict": "fail", "failures": [{"class": "test", "message": "x"}]}
    )
    assert inferred.verdict == "fail"
    assert inferred.failure_class == "test"

    error = aggregate_verdict(contract, checks, "error")
    assert error.verdict == "error"
    assert error.failure_class == "verifier_error"

    # missing verifier output never defaults to pass
    none_result = aggregate_verdict(contract, checks, None)
    assert none_result.verdict == "error"
    assert none_result.failure_class == "verifier_error"

    garbage = aggregate_verdict(contract, checks, {"verdict": "probably"})
    assert garbage.verdict == "error"
    assert garbage.failure_class == "verifier_error"


def test_classify_failure_maps_check_kinds():
    diff = Check(id="diff", type="diff_scope")
    unit = Check(id="unit", type="command", cmd="pytest -q tests")
    lint = Check(id="lint", type="command", cmd="ruff check .")
    build = Check(id="build", type="command", cmd="npm run build")
    other = Check(id="custom", type="command", cmd="make verify")
    assert classify_failure(diff, {"status": "fail"}) == "contract"
    assert classify_failure(unit, {"status": "fail", "exit_code": 1}) == "test"
    assert classify_failure(lint, {"status": "fail", "exit_code": 1}) == "code"
    assert classify_failure(build, {"status": "fail", "exit_code": 1}) == "build"
    assert classify_failure(other, {"status": "fail", "exit_code": 1}) == "code"
    assert classify_failure(unit, {"status": "timeout"}) == "infra"
    assert classify_failure(unit, {"status": "fail", "exit_code": 137}) == "infra"
    assert classify_failure({"id": "unit", "type": "command", "cmd": "pytest -q"}, None) == "test"


# ---------------------------------------------------------------------------
# retry / escalation decisions
# ---------------------------------------------------------------------------


def test_retry_decision_retry_escalate_and_exhausted():
    retry = retry_decision(1, 3, "test", "sha1", "sha2", 1)
    assert isinstance(retry, RetryDecision)
    assert (retry.action, retry.next_attempt, retry.use_escalate) == ("retry", 2, False)

    escalate = retry_decision(2, 3, "test", "sha1", "sha2", 2, escalate_after=2)
    assert (escalate.action, escalate.next_attempt, escalate.use_escalate) == (
        "escalate",
        3,
        True,
    )

    low_streak = retry_decision(2, 3, "test", "sha1", "sha2", 1, escalate_after=3)
    assert low_streak.action == "retry" and low_streak.use_escalate is False

    exhausted = retry_decision(3, 3, "test", "sha1", "sha2", 3)
    assert exhausted.action == "needs_human"
    assert exhausted.next_attempt is None
    assert exhausted.reason == "attempts_exhausted"


def test_retry_decision_no_progress_and_blocking_classes():
    no_progress = retry_decision(2, 3, "test", "same", "same", 2)
    assert no_progress.action == "needs_human"
    assert no_progress.reason == "no_progress"
    assert no_progress.next_attempt is None

    first_same_patch = retry_decision(1, 3, "test", "same", "same", 1)
    assert first_same_patch.action == "retry"

    missing_patch = retry_decision(1, 3, "test", None, "sha2", 1)
    assert missing_patch.action == "retry"

    budget = retry_decision(1, 3, "budget", "sha1", "sha2", 1)
    assert budget.action == "needs_human" and budget.reason == "budget_exhausted"

    conflict = retry_decision(1, 3, "conflict", "sha1", "sha2", 1)
    assert conflict.action == "needs_human" and conflict.reason == "conflict"


# ---------------------------------------------------------------------------
# budget
# ---------------------------------------------------------------------------


def test_default_task_budget_numbers_and_reserve():
    budget = default_task_budget()
    assert budget["task_total_tokens"] == 3_000_000
    assert budget["task_total_seconds"] == 3 * 3600
    assert budget["task_total_steps"] == 480
    assert budget["verify_reserve_tokens"] == 450_000
    assert budget["verify_reserve_seconds"] == 1620
    assert budget["execute_cap_tokens"] == 2_550_000
    assert budget["execute_cap_seconds"] == 9180
    assert budget["max_attempts"] == 3

    custom = default_task_budget(max_attempts=2, per_attempt_tokens=500_000, reserve_ratio=0.2)
    assert custom["task_total_tokens"] == 1_000_000
    assert custom["verify_reserve_tokens"] == 200_000
    assert custom["execute_cap_tokens"] == 800_000


def test_budget_allows_phase_respects_execute_cap_and_verify_reserve():
    budget = default_task_budget()
    # execute may only reach 85% (2.55M) — the reserve cannot be spent in execution
    assert budget_allows_phase(budget, {"tokens": 2_500_000}, "execute", {"tokens": 40_000})
    assert not budget_allows_phase(budget, {"tokens": 2_500_000}, "execute", {"tokens": 100_000})
    assert not budget_allows_phase(budget, {"tokens": 2_550_000}, "execute", 1)
    assert budget_allows_phase(budget, {"tokens": 2_550_000}, "execute", 0)
    # verify may draw on the reserve up to the full task total
    assert budget_allows_phase(budget, {"tokens": 2_500_000}, "verify", {"tokens": 400_000})
    assert not budget_allows_phase(budget, {"tokens": 2_500_000}, "verify", {"tokens": 600_000})
    # time-based caps
    assert not budget_allows_phase(budget, {"seconds": 9200}, "execute", {"seconds": 1})
    assert budget_allows_phase(budget, {"seconds": 9200}, "verify", {"seconds": 1000})
    # steps caps
    assert not budget_allows_phase(budget, {"steps": 400}, "execute", {"steps": 20})
    assert budget_allows_phase(budget, {"steps": 400}, "execute", {"steps": 5})
    assert budget_allows_phase(budget, {"steps": 400}, "verify", {"steps": 20})
    # aliases accepted and empty budget means unconstrained
    assert not budget_allows_phase(
        budget, {"total_tokens_used": 2_500_000}, "planning", {"total_tokens": 100_000}
    )
    assert budget_allows_phase({}, {"tokens": 99_000_000}, "execute", 1_000_000)


# ---------------------------------------------------------------------------
# routing
# ---------------------------------------------------------------------------


def test_role_config_normalises_empty_values():
    config = RoleConfig(
        plan="  ", execute="deepseek-mainland/deepseek-flash", verify="", escalate=None
    )
    assert config.plan is None
    assert config.verify is None
    assert config.execute == "deepseek-mainland/deepseek-flash"
    assert config.escalate is None
    assert config.is_empty() is False
    assert RoleConfig.from_dict({}).is_empty() is True
    assert RoleConfig.from_dict({"plan": "p"}).model_for("plan") == "p"
    assert config.model_for("unknown") is None


def test_choose_role_model_falls_back_to_default_when_unconfigured():
    model, role, reason = choose_role_model(None, "execute", "session/model")
    assert model == "session/model"
    assert role == "default"
    assert "default" in reason

    model, role, _ = choose_role_model(RoleConfig(), "plan", "session/model")
    assert model == "session/model" and role == "default"

    model, role, _ = choose_role_model({}, "verify", None, fallback="backup/model")
    assert model == "backup/model" and role == "fallback"


def test_choose_role_model_uses_phase_roles_at_phase_boundaries():
    roles = RoleConfig(
        plan="p/model",
        execute="e/model",
        verify="v/model",
        escalate="x/model",
    )
    assert choose_role_model(roles, "plan", "default")[:2] == ("p/model", "plan")
    assert choose_role_model(roles, "executing", "default")[:2] == ("e/model", "execute")
    assert choose_role_model(roles, "verify", "default")[:2] == ("v/model", "verify")
    assert choose_role_model(roles, "deliver", "default")[:2] == ("default", "deliver")
    with pytest.raises(ValueError):
        choose_role_model(roles, "unknown-phase", "default")


def test_choose_role_model_escalates_only_on_consecutive_failures():
    roles = {"plan": "p", "execute": "e", "verify": "v", "escalate": "x"}
    # below threshold -> remains on execute model
    model, role, _ = choose_role_model(
        roles, "execute", "default", attempt=2, consecutive_failures=1, escalate_after=2
    )
    assert (model, role) == ("e", "execute")
    # threshold reached with an attempt left -> escalate
    model, role, reason = choose_role_model(
        roles, "execute", "default", attempt=2, consecutive_failures=2, escalate_after=2
    )
    assert (model, role) == ("x", "escalate")
    assert reason == "consecutive_failures"
    # last attempt -> no escalation switch
    model, role, _ = choose_role_model(
        roles, "execute", "default", attempt=3, consecutive_failures=2, escalate_after=2
    )
    assert (model, role) == ("e", "execute")
    # no escalate model configured -> never escalates
    model, role, _ = choose_role_model(
        {"execute": "e"}, "execute", "default", attempt=2, consecutive_failures=2
    )
    assert (model, role) == ("e", "execute")
    # other phases never escalate
    model, role, _ = choose_role_model(
        roles, "verify", "default", attempt=2, consecutive_failures=5
    )
    assert (model, role) == ("v", "verify")


def test_choose_role_model_no_progress_and_budget_near():
    roles = {"execute": "e", "escalate": "x"}
    model, role, reason = choose_role_model(
        roles, "execute", "default", attempt=2, consecutive_failures=1, no_progress=True
    )
    assert (model, role, reason) == ("x", "escalate", "no_progress")

    model, role, reason = choose_role_model(
        roles,
        "execute",
        "default",
        attempt=2,
        consecutive_failures=5,
        budget_near=True,
    )
    assert (model, role) == ("e", "execute")
    assert "budget_near" in reason

    model, role, _ = choose_role_model(
        roles, "execute", "default", attempt=1, consecutive_failures=0, no_progress=True
    )
    assert (model, role) == ("x", "escalate")


def test_choose_role_model_never_switches_per_step():
    """The decision has no step/counter input and is deterministic for a phase."""
    signature = inspect.signature(choose_role_model)
    assert "step" not in signature.parameters
    roles = {"plan": "p", "execute": "e", "verify": "v", "escalate": "x"}
    first = choose_role_model(roles, "execute", "default", attempt=1, consecutive_failures=0)
    for _ in range(10):
        again = choose_role_model(
            roles, "execute", "default", attempt=1, consecutive_failures=0
        )
        assert again == first
