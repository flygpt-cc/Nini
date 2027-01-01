"""VerificationRunner tests for the Nini Agent Workstation.

Covers the probe->verifier->aggregate pipeline, verifier strict-JSON retry and
``verifier_error`` handling (never a default pass), optional-probe warnings,
the merge-gate scope isolation from ``task_verify``, browser probe stubs and
``run_probes`` total-timeout semantics.
"""

from __future__ import annotations

import asyncio
import subprocess
from pathlib import Path

import pytest
from nini_core.workstation import (
    DEFAULT_DIFF_DENY,
    AcceptanceContract,
    Check,
    FinalVerificationConflict,
    Task,
    VerificationRunner,
    WorkstationStore,
    run_browser_probe,
    run_probes,
    snapshot_tree,
)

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


def contract_dict(
    *,
    required: list[dict] | None = None,
    optional: list[dict] | None = None,
    review: bool = True,
) -> dict:
    if required is None:
        required = [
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
        ]
    return {
        "version": 1,
        "required": required,
        "optional": optional or [],
        "review": {"enabled": review},
        "browser": {"enabled": False},
    }


def make_task(task_id: str = "task_v", **overrides) -> Task:
    data = {
        "id": task_id,
        "title": "verify me",
        "goal": "change app value",
        "contract_version": 1,
    }
    data.update(overrides)
    return Task(**data)


class FakeVerifier:
    def __init__(self, replies: list[object]) -> None:
        self.replies = list(replies)
        self.payloads: list[dict] = []

    async def __call__(self, payload: dict) -> object:
        self.payloads.append(payload)
        reply = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(reply, BaseException):
            raise reply
        return reply


async def open_store(tmp_path: Path) -> WorkstationStore:
    store = WorkstationStore(tmp_path / "nini.db")
    await store.open()
    return store


async def ensure_task(store: WorkstationStore, task: Task) -> Task:
    if await store.get_task(task.id) is None:
        await store.create_task(task)
    return task


@pytest.mark.asyncio
async def test_run_task_verification_pass_with_fake_verifier(tmp_path: Path) -> None:
    store = await open_store(tmp_path)
    try:
        repo = make_repo(tmp_path / "repo")
        (repo / "src" / "app.py").write_text("VALUE = 2\n", encoding="utf-8")
        snap = snapshot_tree(repo)
        contract = AcceptanceContract.from_dict(contract_dict())
        task = make_task()
        await store.create_task(task, acceptance=contract.to_dict())
        verifier = FakeVerifier(
            [{"verdict": "pass", "failures": [], "evidence": [{"kind": "diff"}]}]
        )
        runner = VerificationRunner(store, config={"probe_parallel": 4, "probe_total_seconds": 60})

        verification = await runner.run_task_verification(
            task,
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            executor_run_id="run_1",
            verifier_session_id="ses_v",
            model_ref="m/verify",
            verifier=verifier,
        )
        assert verification.verdict == "pass"
        assert verification.final is True
        assert verification.scope == "task_verify"
        assert verification.verified_tree_sha == snap["tree_sha"]
        assert verification.verified_patch_sha256 == snap["patch_sha256"]
        assert verification.base_sha == snap["base_sha"]
        assert verification.contract_version == 1
        assert verification.contract_hash
        assert verification.failure_class is None
        assert verification.executor_run_id == "run_1"
        assert verification.verifier_session_id == "ses_v"
        assert len(verification.checks) == 2
        assert {c["id"] for c in verification.checks} == {"diff", "gate"}
        assert all(c["status"] == "pass" for c in verification.checks)
        assert all("log_digest" in c and "excerpt" in c for c in verification.checks)
        assert verification.evidence["verifier"]["verdict"] == "pass"
        assert verification.evidence["verifier"]["attempts"] == 1
        assert verification.evidence["diff"]["files"] == ["src/app.py"]

        # verifier payload: contract + diff summary + probe summary only
        assert len(verifier.payloads) == 1
        payload = verifier.payloads[0]
        assert set(payload) == {"task", "contract", "diff", "checks", "instruction"}
        assert payload["task"]["attempt"] == 1
        assert payload["contract"]["required"][0]["id"] == "diff"
        assert payload["diff"]["tree_sha"] == snap["tree_sha"]
        assert payload["diff"]["changed_count"] == 1
        assert {c["id"] for c in payload["checks"]} == {"diff", "gate"}
        assert "feedback" not in payload and "reasoning" not in payload

        rows = await store.list_verifications(task.id, scope="task_verify", final_only=True)
        assert len(rows) == 1
        assert rows[0]["id"] == verification.id
        final = await store.get_final_verification(task.id)
        assert final is not None and final["verdict"] == "pass"

        # a second final row for the same attempt conflicts
        with pytest.raises(FinalVerificationConflict):
            await runner.run_task_verification(
                task,
                contract,
                cwd=repo,
                base_sha=snap["base_sha"],
                tree_sha=snap["tree_sha"],
                patch_sha256=snap["patch_sha256"],
                attempt=1,
                verifier=FakeVerifier([{"verdict": "pass", "failures": [], "evidence": []}]),
            )
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_verdicts_from_probe_failure_and_verifier_fail_and_optional_warning(
    tmp_path: Path,
) -> None:
    store = await open_store(tmp_path)
    try:
        repo = make_repo(tmp_path / "repo")
        contract = contract_dict()
        task = await ensure_task(store, make_task("task_f", contract_version=1))

        # 1) failing required probe fails even when the verifier says pass
        (repo / "FAIL").write_text("x\n", encoding="utf-8")
        snap = snapshot_tree(repo)
        runner = VerificationRunner(store)
        failed = await runner.run_task_verification(
            task,
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=FakeVerifier([{"verdict": "pass", "failures": [], "evidence": []}]),
        )
        assert failed.verdict == "fail"
        assert failed.final is True
        assert failed.failure_class == "code"
        gate = next(c for c in failed.checks if c["id"] == "gate")
        assert gate["status"] == "fail" and gate["exit_code"] == 1
        assert "FAIL marker" in gate["excerpt"]
        assert any(f["check"] == "gate" for f in failed.evidence["failures"])
        (repo / "FAIL").unlink()

        # 2) passing probes but verifier says fail -> fail with the verifier's class
        snap2 = snapshot_tree(repo)
        verifier_fail = await runner.run_task_verification(
            task,
            contract,
            cwd=repo,
            base_sha=snap2["base_sha"],
            tree_sha=snap2["tree_sha"],
            patch_sha256=snap2["patch_sha256"],
            attempt=2,
            verifier=FakeVerifier(
                [
                    {
                        "verdict": "fail",
                        "failures": [{"type": "missing test", "failure_class": "test"}],
                        "evidence": [],
                    }
                ]
            ),
        )
        assert verifier_fail.verdict == "fail"
        assert verifier_fail.failure_class == "test"
        assert verifier_fail.evidence["verifier"]["verdict"] == "fail"

        # 3) failing optional check only produces warnings, verdict stays pass
        optional_contract = contract_dict(
            optional=[
                {
                    "id": "optional_lint",
                    "type": "command",
                    "cmd": "bash scripts/optional.sh",
                    "timeout_s": 30,
                    "source": "host",
                }
            ]
        )
        (repo / "scripts" / "optional.sh").write_text(
            "#!/usr/bin/env bash\nexit 1\n", encoding="utf-8"
        )
        snap3 = snapshot_tree(repo)
        optional = await runner.run_task_verification(
            task,
            optional_contract,
            cwd=repo,
            base_sha=snap3["base_sha"],
            tree_sha=snap3["tree_sha"],
            patch_sha256=snap3["patch_sha256"],
            attempt=3,
            verifier=FakeVerifier([{"verdict": "pass", "failures": [], "evidence": []}]),
        )
        assert optional.verdict == "pass"
        optional_check = next(c for c in optional.checks if c["id"] == "optional_lint")
        assert optional_check["status"] == "fail"
        assert optional_check["required"] is False
        assert any(w["check"] == "optional_lint" for w in optional.evidence["warnings"])
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_verifier_invalid_json_retried_then_error(tmp_path: Path) -> None:
    store = await open_store(tmp_path)
    try:
        repo = make_repo(tmp_path / "repo")
        snap = snapshot_tree(repo)
        contract = contract_dict()
        runner = VerificationRunner(store)
        for task_id in ("task_bad", "task_fence", "task_enum", "task_flaky", "task_boom"):
            await ensure_task(store, make_task(task_id))
        await ensure_task(store, make_task("task_slow"))

        # always invalid -> exactly two calls (first + one retry) then verifier_error
        always_bad = FakeVerifier(["not json at all"])
        errored = await runner.run_task_verification(
            make_task("task_bad"),
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=always_bad,
        )
        assert errored.verdict == "error"
        assert errored.failure_class == "verifier_error"
        assert errored.final is True
        assert len(always_bad.payloads) == 2
        assert errored.evidence["verifier"]["attempts"] == 2
        assert errored.evidence["verifier"]["error"]
        verifier_failures = errored.evidence["verifier"]["failures"]
        assert any(f.get("reason") == "verifier_error" for f in verifier_failures)

        # fenced markdown is not strict JSON either
        fenced = FakeVerifier(['```json\n{"verdict":"pass","failures":[],"evidence":[]}\n```'])
        assert (
            await runner.run_task_verification(
                make_task("task_fence"),
                contract,
                cwd=repo,
                base_sha=snap["base_sha"],
                tree_sha=snap["tree_sha"],
                patch_sha256=snap["patch_sha256"],
                attempt=1,
                verifier=fenced,
            )
        ).verdict == "error"

        # invalid verdict value is rejected
        bad_enum = FakeVerifier([{"verdict": "looks_fine", "failures": [], "evidence": []}])
        enum_result = await runner.run_task_verification(
            make_task("task_enum"),
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=bad_enum,
        )
        assert enum_result.verdict == "error"

        # first reply invalid, retry valid -> pass with attempts == 2
        flaky = FakeVerifier(
            [
                "not json",
                {"verdict": "pass", "failures": [], "evidence": []},
            ]
        )
        recovered = await runner.run_task_verification(
            make_task("task_flaky"),
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=flaky,
        )
        assert recovered.verdict == "pass"
        assert recovered.evidence["verifier"]["attempts"] == 2
        assert len(flaky.payloads) == 2

        # verifier exception and timeout are retried once then error
        boom = FakeVerifier([RuntimeError("provider down")])
        boomed = await runner.run_task_verification(
            make_task("task_boom"),
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=boom,
        )
        assert boomed.verdict == "error" and boomed.failure_class == "verifier_error"
        assert len(boom.payloads) == 2

        async def slow_verifier(payload: dict) -> dict:
            await asyncio.sleep(2)
            return {"verdict": "pass", "failures": [], "evidence": []}

        fast_timeout = VerificationRunner(store, config={"verifier_timeout_s": 0.05})
        timed = await fast_timeout.run_task_verification(
            make_task("task_slow"),
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=slow_verifier,
        )
        assert timed.verdict == "error"
        assert timed.failure_class == "verifier_error"
        assert "timeout" in (timed.evidence["verifier"]["error"] or "")
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_missing_verifier_depends_on_review_flag(tmp_path: Path) -> None:
    store = await open_store(tmp_path)
    try:
        repo = make_repo(tmp_path / "repo")
        snap = snapshot_tree(repo)
        runner = VerificationRunner(store)
        await ensure_task(store, make_task("task_review_on"))
        await ensure_task(store, make_task("task_review_off"))

        review_on = await runner.run_task_verification(
            make_task("task_review_on"),
            contract_dict(review=True),
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=None,
        )
        assert review_on.verdict == "error"
        assert review_on.failure_class == "verifier_error"
        assert review_on.evidence["verifier"]["verdict"] == "error"

        review_off = await runner.run_task_verification(
            make_task("task_review_off"),
            contract_dict(review=False),
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=None,
        )
        assert review_off.verdict == "pass"
        assert review_off.failure_class is None
        assert all(c["status"] == "pass" for c in review_off.checks)
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_run_merge_gate_does_not_touch_task_verify_metrics(tmp_path: Path) -> None:
    store = await open_store(tmp_path)
    try:
        repo = make_repo(tmp_path / "repo")
        (repo / "src" / "app.py").write_text("VALUE = 3\n", encoding="utf-8")
        snap = snapshot_tree(repo)
        contract = contract_dict(review=False)
        base_task = Task(
            id="task_gate", title="gate", goal="g", contract_version=1, base_ref="HEAD"
        )
        await store.create_task(base_task, acceptance=contract)
        runner = VerificationRunner(store, config={"probe_parallel": 2, "probe_total_seconds": 60})

        gate_checks = [
            Check(
                id="diff",
                type="diff_scope",
                allow=["**"],
                deny=list(DEFAULT_DIFF_DENY),
                source="host",
            ),
            Check(
                id="gate",
                type="command",
                cmd="bash scripts/gate.sh",
                timeout_s=30,
                source="host",
            ),
        ]
        result = await runner.run_merge_gate(
            base_task,
            gate_checks,
            cwd=repo,
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            base_sha=snap["base_sha"],
        )
        assert result["passed"] is True
        assert result["verdict"] == "pass"
        assert {c["id"] for c in result["results"]} == {"diff", "gate"}
        rows = await store.list_verifications(base_task.id, scope="merge_gate")
        assert len(rows) == 1
        assert rows[0]["final"] is False
        assert rows[0]["scope"] == "merge_gate"
        assert rows[0]["verdict"] == "pass"

        # merge gate rows do not count as final task_verify rows in metrics
        metrics = await store.metrics()
        assert metrics["verifications"]["final"] == 0
        assert await store.get_final_verification(base_task.id) is None

        # a later task_verify for the same attempt is not blocked by the gate row
        task_verify = await runner.run_task_verification(
            base_task,
            contract,
            cwd=repo,
            base_sha=snap["base_sha"],
            tree_sha=snap["tree_sha"],
            patch_sha256=snap["patch_sha256"],
            attempt=1,
            verifier=FakeVerifier([{"verdict": "pass", "failures": [], "evidence": []}]),
        )
        assert task_verify.verdict == "pass"
        metrics = await store.metrics()
        assert metrics["verifications"]["final"] == 1
        assert metrics["verifications"]["pass"] == 1

        # failing gate: FAIL marker makes the gate command fail
        (repo / "FAIL").write_text("x\n", encoding="utf-8")
        snap2 = snapshot_tree(repo)
        failed = await runner.run_merge_gate(
            base_task,
            gate_checks,
            cwd=repo,
            tree_sha=snap2["tree_sha"],
            patch_sha256=snap2["patch_sha256"],
            attempt=2,
        )
        assert failed["passed"] is False
        assert failed["verdict"] == "fail"
        assert failed["failure_class"] == "code"
        assert failed["base_sha"] == snap["base_sha"]
        gate_row = next(c for c in failed["results"] if c["id"] == "gate")
        assert gate_row["status"] == "fail"

        # gate rows never create final rows
        assert await store.get_final_verification(base_task.id, attempt=2) is None
        merges = await store.list_verifications(base_task.id, scope="merge_gate")
        assert len(merges) == 2
    finally:
        await store.close()


@pytest.mark.asyncio
async def test_browser_probe_stub_and_defaults(tmp_path: Path) -> None:
    calls: list[str] = []

    async def ok_fetcher(url: str, timeout_s: float) -> dict:
        calls.append(url)
        return {"status": 200, "text": "<html>ok</html>"}

    passed = await run_browser_probe(
        "http://127.0.0.1:9/index.html", ["console_error", "network_5xx"], fetcher=ok_fetcher
    )
    assert passed["status"] == "pass"
    assert passed["required"] is False
    assert passed["http_status"] == 200
    assert passed["check_results"]["console_error"]["unverified"] is True
    assert calls == ["http://127.0.0.1:9/index.html"]

    def server_error_fetcher(url: str, timeout_s: float) -> dict:
        return {"status": 503, "text": "nope"}

    failed = await run_browser_probe(
        "http://127.0.0.1:9/index.html", ["network_5xx"], fetcher=server_error_fetcher
    )
    assert failed["status"] == "fail"
    assert failed["warning"] is True
    assert failed["failure_class"] == "infra"
    assert "network_5xx" in failed["excerpt"]

    def raising_fetcher(url: str, timeout_s: float) -> dict:
        raise OSError("connection refused")

    unavailable = await run_browser_probe("http://127.0.0.1:9/", [], fetcher=raising_fetcher)
    assert unavailable["status"] == "fail"
    assert unavailable["warning"] is True

    # disabled by default: a detected contract has browser disabled
    contract = AcceptanceContract.from_dict({"browser": {"enabled": False}})
    assert contract.browser.get("enabled") is False


@pytest.mark.asyncio
async def test_run_probes_order_parallel_cap_and_total_timeout(tmp_path: Path) -> None:
    repo = make_repo(tmp_path / "repo")
    snap = snapshot_tree(repo)
    contract = contract_dict(
        required=[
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
                "timeout_s": 10,
                "source": "detected",
            },
            {
                "id": "slow_check",
                "type": "command",
                "cmd": "sleep 5",
                "timeout_s": 30,
                "source": "host",
            },
        ],
        optional=[
            {
                "id": "note",
                "type": "command",
                "cmd": "echo optional-note",
                "timeout_s": 10,
                "source": "host",
            }
        ],
    )
    results = await run_probes(
        repo,
        contract,
        snap["base_sha"],
        snap["tree_sha"],
        max_parallel=2,
        total_seconds=0.5,
    )
    assert [r["id"] for r in results] == ["diff", "gate", "slow_check", "note"]
    by_id = {r["id"]: r for r in results}
    assert by_id["diff"]["status"] == "pass" and by_id["diff"]["required"] is True
    assert by_id["gate"]["status"] == "pass"
    slow = by_id["slow_check"]
    assert slow["status"] == "fail"
    assert slow["failure_class"] == "infra"
    assert slow["reason"] == "total_timeout"
    assert slow["missing_blob"] is False
    assert by_id["note"]["required"] is False
    for item in results:
        assert {
            "id",
            "type",
            "required",
            "status",
            "exit_code",
            "duration_ms",
            "log_digest",
            "excerpt",
            "artifact_ref",
            "failure_class",
            "missing_blob",
            "cmd",
            "source",
        } <= set(item)

    # all-fast contract completes well under the cap
    fast = await run_probes(
        repo,
        contract_dict(),
        snap["base_sha"],
        snap["tree_sha"],
        max_parallel=4,
        total_seconds=30,
    )
    assert [r["id"] for r in fast] == ["diff", "gate"]
    assert all(r["status"] == "pass" for r in fast)
