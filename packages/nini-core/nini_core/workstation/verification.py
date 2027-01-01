"""Task verification runner for the Nini Agent Workstation (app.verification-runner).

Reference: architecture doc §5.4 (execution order + verdict aggregation).

``VerificationRunner.run_task_verification`` is the single entry point used by
the orchestrator for one verification attempt:

1. run every acceptance check through :func:`probes.run_probes` (diff scope,
   command probes, optional browser);
2. assemble a verifier payload with **only** the acceptance contract, the diff
   summary/stat and the probe result summary — never the executor's reasoning;
3. call the injected verifier (``async (payload) -> dict``) and require strict
   JSON ``{verdict: pass|fail, failures: [], evidence: []}``; an invalid reply,
   timeout or exception is retried once and then becomes
   ``verdict="error", failure_class="verifier_error"`` (never a default pass);
4. aggregate the verdict with :func:`policy.aggregate_verdict` and append the
   final ``task_verify`` row binding ``(attempt, contract_version,
   contract_hash, verified_tree_sha, verified_patch_sha256)``.

``run_merge_gate`` uses the same probe implementation to record a
``scope="merge_gate"`` row (``final=False``): it is evidence only and never
participates in the task-verify uniqueness constraint or metrics.
"""

from __future__ import annotations

import asyncio
import dataclasses
import inspect
import json
import time
from collections.abc import Mapping, Sequence
from typing import Any

from . import probes
from .models import TaskVerification
from .policy import (
    AcceptanceContract,
    Check,
    aggregate_verdict,
    contract_hash,
)

DEFAULT_PROBE_PARALLEL = 4
DEFAULT_PROBE_TOTAL_SECONDS = 600.0
DEFAULT_VERIFIER_TIMEOUT_S = 300.0
#: how much of a probe log excerpt goes to the verifier payload
PAYLOAD_EXCERPT_CHARS = 1500

VERIFIER_PROMPT = (
    "You are the independent verifier. You only see the acceptance contract, the "
    "diff summary and the deterministic probe results. Reply with strict JSON: "
    '{"verdict": "pass" | "fail", "failures": [...], "evidence": [...]}. '
    "You cannot relax the contract; missing evidence is a failure."
)


def _field(obj: Any, name: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, Mapping):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _verification_object(record: Mapping[str, Any]) -> TaskVerification:
    valid = {field.name for field in dataclasses.fields(TaskVerification)}
    return TaskVerification(**{key: value for key, value in record.items() if key in valid})


def _validate_verifier_output(raw: Any) -> dict[str, Any] | None:
    """Parse + validate a verifier reply; ``None`` when it is not strict JSON."""
    data: Any = raw
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", errors="replace")
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("```"):
            # refuse fenced prose: the contract is strict JSON, not markdown
            return None
        try:
            data = json.loads(text)
        except ValueError:
            return None
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except ValueError:
            return None
    if not isinstance(data, Mapping):
        return None
    verdict = str(data.get("verdict") or "").strip().lower()
    if verdict not in {"pass", "fail", "error"}:
        return None
    failures = data.get("failures", [])
    evidence = data.get("evidence", [])
    if not isinstance(failures, list) or not isinstance(evidence, list):
        return None
    out: dict[str, Any] = {
        "verdict": verdict,
        "failures": list(failures),
        "evidence": list(evidence),
    }
    failure_class = data.get("failure_class")
    if isinstance(failure_class, str) and failure_class.strip():
        out["failure_class"] = failure_class.strip()
    summary = data.get("summary")
    if isinstance(summary, str) and summary.strip():
        out["summary"] = summary.strip()
    return out


def _diff_summary(cwd: str | Any, base_sha: str | None, tree_sha: str | None) -> dict[str, Any]:
    if not base_sha or not tree_sha:
        return {"stat": "", "files": [], "changed_count": 0}
    try:
        files = probes.git_changed_files(cwd, base_sha, tree_sha)
    except probes.ProbeError as exc:
        return {"stat": "", "files": [], "changed_count": 0, "error": str(exc)}
    stat = ""
    try:
        code, out, _err = probes._run_git(  # noqa: SLF001 - same package helper
            cwd, ["diff", "--stat", base_sha, tree_sha], timeout=60.0
        )
        if code == 0:
            stat = out.decode("utf-8", errors="replace").strip()[:4000]
    except probes.ProbeError:
        stat = ""
    return {
        "stat": stat,
        "files": files[:400],
        "changed_count": len(files),
        "truncated": len(files) > 400,
    }


def _checks_payload(results: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in results:
        out.append(
            {
                "id": item.get("id"),
                "type": item.get("type"),
                "required": bool(item.get("required")),
                "status": item.get("status"),
                "exit_code": item.get("exit_code"),
                "duration_ms": item.get("duration_ms"),
                "failure_class": item.get("failure_class"),
                "log_digest": item.get("log_digest"),
                "cmd": item.get("cmd"),
                "source": item.get("source"),
                "excerpt": str(item.get("excerpt") or "")[:PAYLOAD_EXCERPT_CHARS],
                "violations": item.get("violations"),
                "changed_files": (item.get("changed_files") or [])[:200] or None,
            }
        )
    return out


def _summarize_verdict(
    attempt: int,
    verdict: str,
    failure_class: str | None,
    results: Sequence[Mapping[str, Any]],
    failures: Sequence[Mapping[str, Any]],
    verifier_error: str | None,
) -> str:
    passed = sum(1 for item in results if item.get("status") == "pass")
    parts = [f"attempt {attempt}: {verdict}"]
    if failure_class:
        parts[0] += f" ({failure_class})"
    parts.append(f"checks {passed}/{len(results)} pass")
    if failures:
        labels = []
        for failure in failures[:4]:
            label = str(failure.get("check") or failure.get("reason") or "?")
            reason = str(failure.get("reason") or failure.get("status") or "")
            labels.append(f"{label}:{reason}" if reason and reason != label else label)
        parts.append("failures: " + ", ".join(labels))
    if verifier_error:
        parts.append(f"verifier_error: {verifier_error}")
    return "; ".join(parts)[:600]


class VerificationRunner:
    """Runs probes + the independent verifier for one task attempt."""

    def __init__(
        self,
        store: Any,
        *,
        config: Any = None,
        verifier: Any = None,
    ) -> None:
        self.store = store
        self.config = config
        self.verifier = verifier

    # -- config helpers -----------------------------------------------------

    def _cfg(self, key: str, default: Any) -> Any:
        cfg = self.config
        if cfg is None:
            return default
        if isinstance(cfg, Mapping):
            value = cfg.get(key, default)
        else:
            value = getattr(cfg, key, default)
        return default if value is None else value

    # -- verifier invocation -------------------------------------------------

    async def _invoke_verifier(
        self,
        verifier: Any,
        payload: Mapping[str, Any],
        *,
        review_enabled: bool,
    ) -> tuple[dict[str, Any], int, str | None]:
        """Call the verifier (one retry on invalid output/timeout/exception).

        Returns ``(normalized_verdict, attempts_used, error_reason)``.
        """
        if verifier is None:
            if review_enabled:
                return (
                    {
                        "verdict": "error",
                        "failures": [
                            {
                                "reason": "verifier_missing",
                                "message": (
                                    "contract.review.enabled is true but no verifier was provided"
                                ),
                                "failure_class": "verifier_error",
                            }
                        ],
                        "evidence": [],
                        "failure_class": "verifier_error",
                    },
                    0,
                    "verifier_missing",
                )
            return {"verdict": "pass", "failures": [], "evidence": []}, 0, None
        timeout = float(self._cfg("verifier_timeout_s", DEFAULT_VERIFIER_TIMEOUT_S))
        last_error = "verifier_error"
        for index in range(2):
            try:
                reply = verifier(dict(payload))
                if inspect.isawaitable(reply):
                    reply = await asyncio.wait_for(reply, timeout=timeout)
                parsed = _validate_verifier_output(reply)
            except TimeoutError:
                last_error = f"verifier timeout after {timeout}s"
                parsed = None
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - any verifier crash is a verifier error
                last_error = f"{type(exc).__name__}: {exc}"
                parsed = None
            if parsed is not None:
                if parsed.get("verdict") == "error" and not parsed.get("failure_class"):
                    parsed["failure_class"] = "verifier_error"
                return parsed, index + 1, None
            if index == 0:
                last_error = last_error if last_error != "verifier_error" else "invalid_json"
        return (
            {
                "verdict": "error",
                "failures": [
                    {
                        "reason": "verifier_error",
                        "message": str(last_error),
                        "failure_class": "verifier_error",
                    }
                ],
                "evidence": [],
                "failure_class": "verifier_error",
            },
            2,
            str(last_error),
        )

    # -- task verification ---------------------------------------------------

    async def run_task_verification(
        self,
        task: Any,
        contract: AcceptanceContract | Mapping[str, Any] | str,
        *,
        cwd: str | Any,
        base_sha: str | None,
        tree_sha: str | None,
        patch_sha256: str | None,
        attempt: int,
        executor_run_id: str | None = None,
        verifier_session_id: str | None = None,
        verifier_run_id: str | None = None,
        model_ref: str | None = None,
        verifier: Any = None,
    ) -> TaskVerification:
        """Verify one attempt of ``task`` against the frozen contract."""
        parsed = AcceptanceContract.from_dict(contract)
        task_id = str(_field(task, "id") or "")
        if not task_id:
            raise ValueError("task.id is required for verification")
        attempt_no = int(attempt)
        version = int(_field(task, "contract_version") or 0) or int(parsed.version or 1)
        chash = contract_hash(parsed)
        started = time.monotonic()
        results = await probes.run_probes(
            cwd,
            parsed,
            base_sha,
            tree_sha,
            max_parallel=int(self._cfg("probe_parallel", DEFAULT_PROBE_PARALLEL)),
            total_seconds=float(self._cfg("probe_total_seconds", DEFAULT_PROBE_TOTAL_SECONDS)),
        )
        diff_info = await asyncio.to_thread(_diff_summary, cwd, base_sha, tree_sha)
        payload: dict[str, Any] = {
            "task": {
                "id": task_id,
                "title": _field(task, "title") or "",
                "goal": _field(task, "goal") or "",
                "delivery_mode": _field(task, "delivery_mode") or "workspace",
                "attempt": attempt_no,
                "contract_version": version,
                "contract_hash": chash,
            },
            "contract": parsed.to_dict(),
            "diff": {
                "base_sha": base_sha,
                "tree_sha": tree_sha,
                "patch_sha256": patch_sha256,
                **diff_info,
            },
            "checks": _checks_payload(results),
            "instruction": VERIFIER_PROMPT,
        }
        review_cfg = parsed.review or {}
        review_enabled = bool(review_cfg.get("enabled", False))
        chosen_verifier = verifier if verifier is not None else self.verifier
        verifier_verdict, verifier_attempts, verifier_error = await self._invoke_verifier(
            chosen_verifier, payload, review_enabled=review_enabled
        )
        aggregate = aggregate_verdict(parsed, results, verifier_verdict)
        verdict = aggregate.verdict if aggregate.verdict in {"pass", "fail", "error"} else "fail"
        failure_class = aggregate.failure_class
        if verdict == "error" and not failure_class:
            failure_class = "verifier_error"
        summary = _summarize_verdict(
            attempt_no, verdict, failure_class, results, aggregate.failures, verifier_error
        )
        evidence: dict[str, Any] = {
            "attempt": attempt_no,
            "verdict": verdict,
            "failure_class": failure_class,
            "contract_version": version,
            "contract_hash": chash,
            "base_sha": base_sha,
            "tree_sha": tree_sha,
            "patch_sha256": patch_sha256,
            "probe_results": results,
            "verifier": {
                "verdict": verifier_verdict.get("verdict"),
                "failures": verifier_verdict.get("failures") or [],
                "evidence": verifier_verdict.get("evidence") or [],
                "attempts": verifier_attempts,
                "error": verifier_error,
                "model_ref": model_ref,
                "enabled": bool(chosen_verifier is not None),
            },
            "failures": aggregate.failures,
            "warnings": aggregate.warnings,
            "missing": aggregate.missing,
            "diff": diff_info,
            "duration_ms": int((time.monotonic() - started) * 1000),
        }
        record = await self.store.add_verification(
            task_id=task_id,
            attempt=attempt_no,
            contract_version=version,
            contract_hash=chash,
            verified_tree_sha=tree_sha,
            verified_patch_sha256=patch_sha256,
            base_sha=base_sha,
            scope="task_verify",
            executor_run_id=executor_run_id,
            verifier_session_id=verifier_session_id,
            verifier_run_id=verifier_run_id,
            verdict=verdict,
            final=True,
            checks=results,
            evidence=evidence,
            failure_class=failure_class,
            summary=summary,
        )
        return _verification_object(record)

    # -- merge gate ----------------------------------------------------------

    async def run_merge_gate(
        self,
        task: Any,
        checks: Any,
        *,
        cwd: str | Any,
        tree_sha: str | None,
        patch_sha256: str | None,
        attempt: int,
        base_sha: str | None = None,
    ) -> dict[str, Any]:
        """Run deterministic merge-gate probes and record ``scope=merge_gate``.

        ``checks`` may be an :class:`AcceptanceContract`, a contract mapping, or
        a list of :class:`Check` (all treated as required). No reviewer model is
        involved: a merge gate passes only on deterministic probes. The row is
        appended with ``final=False`` so it never blocks a later task_verify row
        and never enters the task-verify metrics.
        """
        task_id = str(_field(task, "id") or "")
        if not task_id:
            raise ValueError("task.id is required for merge gate")
        if isinstance(checks, AcceptanceContract):
            parsed = checks
        elif isinstance(checks, Mapping):
            parsed = AcceptanceContract.from_dict(checks)
        elif isinstance(checks, (list, tuple, Sequence)) and not isinstance(checks, (str, bytes)):
            parsed = AcceptanceContract(
                version=1, required=[Check.from_dict(item) for item in checks], optional=[]
            )
        else:
            raise ValueError(f"unsupported merge-gate checks: {type(checks).__name__}")
        attempt_no = int(attempt)
        version = int(_field(task, "contract_version") or 0) or int(parsed.version or 1)
        chash = contract_hash(parsed)
        resolved_base = base_sha
        resolved_tree = tree_sha
        if (resolved_base is None or resolved_tree is None) and probes.is_git_worktree(cwd):
            try:
                snapshot = await asyncio.to_thread(
                    probes.snapshot_tree, cwd, _field(task, "base_ref") or "HEAD"
                )
                resolved_base = resolved_base or snapshot.get("base_sha")
                resolved_tree = resolved_tree or snapshot.get("tree_sha")
            except probes.ProbeError:
                pass
        results = await probes.run_probes(
            cwd,
            parsed,
            resolved_base,
            resolved_tree,
            max_parallel=int(self._cfg("probe_parallel", DEFAULT_PROBE_PARALLEL)),
            total_seconds=float(self._cfg("probe_total_seconds", DEFAULT_PROBE_TOTAL_SECONDS)),
        )
        aggregate = aggregate_verdict(
            parsed, results, {"verdict": "pass", "failures": [], "evidence": []}
        )
        verdict = aggregate.verdict if aggregate.verdict in {"pass", "fail", "error"} else "fail"
        passed = verdict == "pass"
        evidence: dict[str, Any] = {
            "attempt": attempt_no,
            "scope": "merge_gate",
            "verdict": verdict,
            "failure_class": aggregate.failure_class,
            "contract_hash": chash,
            "base_sha": resolved_base,
            "tree_sha": resolved_tree,
            "patch_sha256": patch_sha256,
            "probe_results": results,
            "failures": aggregate.failures,
            "warnings": aggregate.warnings,
        }
        summary = _summarize_verdict(
            attempt_no,
            verdict,
            aggregate.failure_class,
            results,
            aggregate.failures,
            None,
        )
        record = await self.store.add_verification(
            task_id=task_id,
            attempt=attempt_no,
            contract_version=version,
            contract_hash=chash,
            verified_tree_sha=resolved_tree,
            verified_patch_sha256=patch_sha256,
            base_sha=resolved_base,
            scope="merge_gate",
            verdict=verdict,
            final=False,
            checks=results,
            evidence=evidence,
            failure_class=aggregate.failure_class,
            summary=summary,
        )
        return {
            "passed": passed,
            "verdict": verdict,
            "failure_class": aggregate.failure_class,
            "results": results,
            "failures": aggregate.failures,
            "warnings": aggregate.warnings,
            "base_sha": resolved_base,
            "tree_sha": resolved_tree,
            "patch_sha256": patch_sha256,
            "attempt": attempt_no,
            "verification_id": record.get("id"),
        }


__all__ = [
    "DEFAULT_PROBE_PARALLEL",
    "DEFAULT_PROBE_TOTAL_SECONDS",
    "DEFAULT_VERIFIER_TIMEOUT_S",
    "VERIFIER_PROMPT",
    "VerificationRunner",
]
