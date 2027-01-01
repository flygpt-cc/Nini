"""Runtime adapters for the Agent Workstation (task executor + independent verifier).

`TaskOrchestrator` drives two injected callables:

* **executor** — ``(task, phase, model_ref, attempt, feedback, work_cwd) -> ExecResult``
  (``phase`` is ``"plan"`` or ``"execute"``);
* **verifier** — ``async (payload: dict) -> dict`` returning strict JSON
  ``{"verdict": "pass|fail|error", "failures": [...], "evidence": [...]}``.

Both are implemented here on top of the service runtime seam (contract §9). The
rules they keep:

* **fresh session per call** — never the host's main session, never a child of
  it, so a task's work (and the verifier's reasoning) never enters the user's
  conversation;
* the verifier is **independent**: it gets a brand-new session in a throwaway
  cwd and only ever sees the verifier payload (contract + diff stat + probe
  results), never the executor's transcript;
* every wait is **bounded** — a turn that outlives ``timeout_s`` is aborted and
  reported as a failure / ``verdict="error"`` (never a silent pass);
* an invalid verifier reply (prose, truncated JSON, missing verdict) becomes
  ``verdict="error", failure_class="verifier_error"`` so the orchestrator parks
  the task in ``needs_human`` instead of guessing.
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
import logging
import tempfile
from collections.abc import Mapping
from typing import Any

from nini_core.workstation import ExecResult

log = logging.getLogger("nini_service.task_runtime")

DEFAULT_EXECUTOR_TIMEOUT_S = 900.0
DEFAULT_VERIFIER_TIMEOUT_S = 300.0
DEFAULT_POLL_S = 0.05
#: prompt size caps — the payload is bounded so a huge diff can never blow up
#: the verifier's context.
PROMPT_CONTRACT_CHARS = 4_000
PROMPT_FEEDBACK_CHARS = 2_000
PROMPT_DIFF_CHARS = 8_000
PROMPT_CHECKS_CHARS = 6_000
SUMMARY_CHARS = 2_000
EXCERPT_CHARS = 600


# ---------------------------------------------------------------------------
# tolerant field / message helpers (runtimes return pydantic models *or* dicts)
# ---------------------------------------------------------------------------


def _field(obj: Any, name: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, Mapping):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _session_id(session: Any) -> str:
    ident = _field(session, "id")
    return str(ident) if ident else str(session)


def _parts(message: Any) -> list[Any]:
    parts = _field(message, "parts")
    return list(parts) if isinstance(parts, (list, tuple)) else []


def _message_text(message: Any) -> str:
    chunks: list[str] = []
    for part in _parts(message):
        if str(_field(part, "type") or "text").strip().lower() != "text":
            continue
        text = _field(part, "text")
        if isinstance(text, str) and text:
            chunks.append(text)
    if chunks:
        return "".join(chunks)
    content = _field(message, "content")
    return content if isinstance(content, str) else ""


def _usage_of(message: Any) -> dict[str, int]:
    """Best-effort usage of one message (``data.usage`` written by core)."""
    data = _field(message, "data")
    usage: Any = data.get("usage") if isinstance(data, Mapping) else None
    if not isinstance(usage, Mapping):
        return {"tokens_in": 0, "tokens_out": 0, "cached_tokens": 0, "reasoning_tokens": 0}

    def pick(*keys: str) -> int:
        for key in keys:
            value = usage.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
                return int(value)
        return 0

    return {
        "tokens_in": pick("input_tokens", "input", "tokens_in", "prompt_tokens"),
        "tokens_out": pick("output_tokens", "output", "tokens_out", "completion_tokens"),
        "cached_tokens": pick("cached_tokens", "cached"),
        "reasoning_tokens": pick("reasoning_tokens", "reasoning"),
    }


def _last_assistant_text(messages: list[Any]) -> str:
    for message in reversed(messages):
        if str(_field(message, "role") or "").strip().lower() != "assistant":
            continue
        text = _message_text(message).strip()
        if text:
            return text
    return ""


def _sum_usage(messages: list[Any]) -> dict[str, int]:
    total = {"tokens_in": 0, "tokens_out": 0, "cached_tokens": 0, "reasoning_tokens": 0}
    for message in messages:
        if str(_field(message, "role") or "").strip().lower() != "assistant":
            continue
        for key, value in _usage_of(message).items():
            total[key] += int(value)
    return total


# ---------------------------------------------------------------------------
# runtime interactions
# ---------------------------------------------------------------------------


async def _create_session(runtime: Any, *, title: str, cwd: str | None, model: str | None) -> Any:
    """``runtime.create_session`` filtered to the kwargs its signature accepts."""
    creator = getattr(runtime, "create_session", None)
    if not callable(creator):
        raise RuntimeError("runtime has no create_session()")
    wanted = {"title": title, "cwd": cwd, "model": model}
    try:
        signature = inspect.signature(creator)
    except (TypeError, ValueError):
        result = creator(**wanted)
    else:
        params = signature.parameters
        forwarded = any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())
        if forwarded:
            kwargs = dict(wanted)
        else:
            kwargs = {
                key: value
                for key, value in wanted.items()
                if key in params
                and params[key].kind
                in {inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY}
            }
        result = creator(**kwargs)
    if inspect.isawaitable(result):
        result = await result
    return result


async def _prompt(runtime: Any, session_id: str, text: str, *, timeout_s: float) -> Any:
    prompter = getattr(runtime, "prompt", None)
    if not callable(prompter):
        raise RuntimeError("runtime has no prompt()")
    result = prompter(session_id, text)
    if inspect.isawaitable(result):
        result = await asyncio.wait_for(result, timeout=max(0.001, float(timeout_s)))
    return result


async def _abort(runtime: Any, session_id: str | None) -> None:
    """Best-effort abort so a timed-out turn never lingers in the background."""
    if not session_id:
        return
    aborter = getattr(runtime, "abort", None)
    if not callable(aborter):
        return
    with contextlib.suppress(Exception):
        result = aborter(session_id)
        if inspect.isawaitable(result):
            await result


def _turn_source(runtime: Any) -> Any | None:
    """The object owning ``is_running`` (walks the daemon's runtime wrappers)."""
    seen: set[int] = set()
    current = runtime
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if callable(getattr(current, "is_running", None)):
            return current
        current = (
            getattr(current, "runtime", None)
            or getattr(current, "agent", None)
            or getattr(current, "core_runtime", None)
        )
    return None


async def _session_running(runtime: Any, session_id: str) -> bool:
    """Is the session still running a turn?

    ``is_running()`` (when the runtime exposes one, possibly one wrapper down)
    is authoritative; a runtime without it (a remote adapter) answers through
    the session row's ``status`` field.
    """
    source = _turn_source(runtime)
    if source is not None:
        try:
            return bool(source.is_running(session_id))
        except Exception:  # noqa: BLE001 - fall through to the status row
            pass
    getter = getattr(runtime, "get_session", None)
    if not callable(getter):
        return False
    try:
        session = getter(session_id)
        if inspect.isawaitable(session):
            session = await session
    except Exception:  # noqa: BLE001 - no row == nothing running
        return False
    return str(_field(session, "status") or "").strip().lower() == "running"


async def _wait_until_idle(
    runtime: Any, session_id: str, *, timeout_s: float, poll_s: float
) -> bool:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.0, float(timeout_s))
    interval = max(0.005, float(poll_s))
    while True:
        if not await _session_running(runtime, session_id):
            return True
        remaining = deadline - loop.time()
        if remaining <= 0:
            return False
        await asyncio.sleep(min(interval, remaining))


async def _read_messages(runtime: Any, session_id: str, *, limit: int = 200) -> list[Any]:
    reader = getattr(runtime, "list_messages", None)
    if not callable(reader):
        return []
    try:
        raw = reader(session_id, limit=limit)
        if inspect.isawaitable(raw):
            raw = await raw
    except Exception:  # noqa: BLE001 - an unreadable transcript is an empty summary
        log.warning("workstation: could not read messages for %s", session_id, exc_info=True)
        return []
    return list(raw or [])


# ---------------------------------------------------------------------------
# prompt builders
# ---------------------------------------------------------------------------


def _contract_text(contract: Any) -> str:
    if not contract:
        return ""
    if isinstance(contract, str):
        return contract[:PROMPT_CONTRACT_CHARS]
    with contextlib.suppress(TypeError, ValueError):
        return json.dumps(contract, ensure_ascii=False, sort_keys=True)[:PROMPT_CONTRACT_CHARS]
    return str(contract)[:PROMPT_CONTRACT_CHARS]


def _executor_prompt(
    *,
    task: Any,
    phase: str,
    attempt: int,
    feedback: str | None,
    work_cwd: str,
) -> str:
    task_id = str(_field(task, "id") or "task")
    title = str(_field(task, "title") or task_id)
    goal = str(_field(task, "goal") or "").strip()
    contract = _contract_text(_field(task, "acceptance"))
    lines = [
        "You are the Nini Agent Workstation worker for this task.",
        f"Task: {task_id} — {title}",
        f"Phase: {phase} (attempt {attempt})",
        f"Working directory: {work_cwd or '(runtime default)'}",
        "",
        "Goal:",
        goal,
        "",
    ]
    if contract:
        lines += ["Acceptance contract (JSON, truncated):", contract, ""]
    if feedback and str(feedback).strip():
        lines += [
            "Feedback from the previous attempt:",
            str(feedback).strip()[:PROMPT_FEEDBACK_CHARS],
            "",
        ]
    if str(phase).strip().lower() == "plan":
        lines += [
            "This is the planning phase: do NOT edit files under the working directory. "
            "Produce a short plan for the goal. The host proposes and freezes the "
            "acceptance contract itself after this turn (deterministic checks win).",
        ]
    else:
        lines += [
            "Implement the goal in the working directory now. Stay inside that directory "
            "and keep the integrated diff scoped to the task.",
            "When the work is done, end your turn. The workstation verifies the resulting "
            "tree afterwards in a separate, independent session — do not wait for, run or "
            "simulate that verification yourself.",
        ]
    return "\n".join(lines)


def _checks_brief(checks: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not isinstance(checks, (list, tuple)):
        return out
    for item in checks[:40]:
        if not isinstance(item, Mapping):
            continue
        out.append(
            {
                "id": item.get("id"),
                "type": item.get("type"),
                "required": item.get("required"),
                "status": item.get("status"),
                "exit_code": item.get("exit_code"),
                "failure_class": item.get("failure_class"),
                "cmd": item.get("cmd"),
                "excerpt": str(item.get("excerpt") or "")[:EXCERPT_CHARS],
            }
        )
    return out


def _verifier_prompt(payload: Mapping[str, Any]) -> str:
    task = payload.get("task") if isinstance(payload.get("task"), Mapping) else {}
    contract = _contract_text(payload.get("contract"))
    diff = payload.get("diff") if isinstance(payload.get("diff"), Mapping) else {}
    checks = _checks_brief(payload.get("checks"))
    diff_text = ""
    with contextlib.suppress(TypeError, ValueError):
        diff_text = json.dumps(diff, ensure_ascii=False, sort_keys=True)[:PROMPT_DIFF_CHARS]
    checks_text = ""
    with contextlib.suppress(TypeError, ValueError):
        checks_text = json.dumps(checks, ensure_ascii=False, sort_keys=True)[:PROMPT_CHECKS_CHARS]
    lines = [
        "You are the independent verifier for a Nini Agent Workstation task.",
        "You did not write this change. Judge only from the material below; you "
        "cannot relax the contract, and missing evidence is a failure.",
        f"Task: {task.get('id')} — {task.get('title')} "
        f"(attempt {task.get('attempt')}, contract version {task.get('contract_version')})",
        "",
        "Goal:",
        str(task.get("goal") or "").strip(),
        "",
        "Acceptance contract (JSON, truncated):",
        contract,
        "",
        "Diff stat (JSON, truncated):",
        diff_text,
        "",
        "Deterministic probe results (JSON, truncated):",
        checks_text,
        "",
        "Reply with ONE strict JSON object and nothing else (no prose, no code fences):",
        '{"verdict": "pass" | "fail", "failures": [...], "evidence": [...]}',
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# verifier reply parsing
# ---------------------------------------------------------------------------


def _strip_code_fence(text: str) -> str:
    body = text.strip()
    if not body.startswith("```"):
        return body
    lines = body.splitlines()
    if lines and lines[0].strip().startswith("```"):
        lines = lines[1:]
    if lines and lines[-1].strip().startswith("```"):
        lines = lines[:-1]
    return "\n".join(lines).strip()


def _loads_object(text: str) -> Any:
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return None


def parse_verifier_reply(text: str) -> dict[str, Any] | None:
    """Parse the verifier model's final text into the strict reply shape.

    Tolerates a ```json fence and surrounding prose (first ``{`` to last ``}``),
    but validates the shape exactly like ``verification._validate_verifier_output``:
    ``verdict`` in ``pass|fail|error`` and list-valued ``failures``/``evidence``.
    Returns ``None`` when the text is not a usable reply.
    """
    candidate = _strip_code_fence(text or "")
    data = _loads_object(candidate)
    if not isinstance(data, Mapping):
        start = candidate.find("{")
        end = candidate.rfind("}")
        if start == -1 or end <= start:
            return None
        data = _loads_object(candidate[start : end + 1])
    if not isinstance(data, Mapping):
        return None
    verdict = str(data.get("verdict") or "").strip().lower()
    if verdict not in {"pass", "fail", "error"}:
        return None
    failures = data.get("failures")
    evidence = data.get("evidence")
    failures_list = list(failures) if isinstance(failures, (list, tuple)) else []
    evidence_list = list(evidence) if isinstance(evidence, (list, tuple)) else []
    if failures is not None and not isinstance(failures, list):
        failures_list = [failures]
    if evidence is not None and not isinstance(evidence, list):
        evidence_list = [evidence]
    out: dict[str, Any] = {
        "verdict": verdict,
        "failures": failures_list,
        "evidence": evidence_list,
    }
    failure_class = data.get("failure_class")
    if isinstance(failure_class, str) and failure_class.strip():
        out["failure_class"] = failure_class.strip()
    summary = data.get("summary")
    if isinstance(summary, str) and summary.strip():
        out["summary"] = summary.strip()
    return out


def _verifier_error(reason: str) -> dict[str, Any]:
    """The invalid-reply result: never a pass, always a verifier error."""
    return {
        "verdict": "error",
        "failures": [
            {
                "reason": "invalid_verifier_output",
                "message": reason[:500],
                "failure_class": "verifier_error",
            }
        ],
        "evidence": [],
        "failure_class": "verifier_error",
    }


# ---------------------------------------------------------------------------
# adapters
# ---------------------------------------------------------------------------


class RuntimeTaskExecutor:
    """Task executor: one fresh runtime session per ``(phase, attempt)`` call."""

    def __init__(
        self,
        runtime: Any,
        *,
        default_model: str | None = None,
        timeout_s: float = DEFAULT_EXECUTOR_TIMEOUT_S,
        poll_s: float = DEFAULT_POLL_S,
    ) -> None:
        self.runtime = runtime
        self.default_model = default_model
        self.timeout_s = float(timeout_s)
        self.poll_s = float(poll_s)

    async def __call__(
        self,
        task: Any,
        phase: str,
        model_ref: str | None,
        attempt: int,
        feedback: str | None,
        work_cwd: str,
    ) -> ExecResult:
        task_id = str(_field(task, "id") or "task")
        model = model_ref or self.default_model
        session_id: str | None = None
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.timeout_s
        try:
            session = await _create_session(
                self.runtime,
                title=f"task {task_id} {phase} #{attempt}",
                cwd=work_cwd or None,
                model=model,
            )
            session_id = _session_id(session)
            prompt = _executor_prompt(
                task=task,
                phase=phase,
                attempt=int(attempt or 1),
                feedback=feedback,
                work_cwd=str(work_cwd or ""),
            )
            await _prompt(
                self.runtime, session_id, prompt, timeout_s=max(0.001, deadline - loop.time())
            )
            finished = await _wait_until_idle(
                self.runtime,
                session_id,
                timeout_s=max(0.0, deadline - loop.time()),
                poll_s=self.poll_s,
            )
            messages = await _read_messages(self.runtime, session_id)
            summary = _last_assistant_text(messages)
            usage = _sum_usage(messages)
            if not finished:
                await _abort(self.runtime, session_id)
                return ExecResult(
                    ok=False,
                    error=f"executor timeout after {self.timeout_s:g}s",
                    summary=(summary[:SUMMARY_CHARS] or f"timed out in session {session_id}"),
                    **usage,
                )
            return ExecResult(
                ok=True,
                summary=(summary[:SUMMARY_CHARS] or f"{phase} finished in session {session_id}"),
                **usage,
            )
        except asyncio.CancelledError:
            await _abort(self.runtime, session_id)
            raise
        except TimeoutError:
            await _abort(self.runtime, session_id)
            return ExecResult(
                ok=False,
                error=f"executor timeout after {self.timeout_s:g}s",
                summary=f"timed out in session {session_id or '?'}",
            )
        except Exception as exc:  # noqa: BLE001 - a worker crash is a failed run
            await _abort(self.runtime, session_id)
            log.warning("workstation executor failed for %s", task_id, exc_info=True)
            return ExecResult(
                ok=False,
                error=f"{type(exc).__name__}: {exc}",
                summary=f"executor failed in session {session_id or '?'}",
            )


class RuntimeVerifier:
    """Independent verifier: fresh session, throwaway cwd, strict-JSON reply."""

    def __init__(
        self,
        runtime: Any,
        *,
        default_model: str | None = None,
        timeout_s: float = DEFAULT_VERIFIER_TIMEOUT_S,
        poll_s: float = DEFAULT_POLL_S,
        cwd: str | None = None,
    ) -> None:
        self.runtime = runtime
        self.default_model = default_model
        self.timeout_s = float(timeout_s)
        self.poll_s = float(poll_s)
        # ``None`` = an ephemeral temp directory per call (never the host's
        # workspace, never the executor's cwd / transcript).
        self.cwd = cwd

    async def __call__(self, payload: dict[str, Any]) -> dict[str, Any]:
        task = payload.get("task") if isinstance(payload.get("task"), Mapping) else {}
        task_id = str(task.get("id") or "task")
        attempt = task.get("attempt") or 1
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.timeout_s
        session_id: str | None = None
        tmpdir: tempfile.TemporaryDirectory[str] | None = None
        try:
            work_cwd = self.cwd
            if work_cwd is None:
                tmpdir = tempfile.TemporaryDirectory(prefix="nini-verify-")
                work_cwd = tmpdir.name
            session = await _create_session(
                self.runtime,
                title=f"task {task_id} verify #{attempt}",
                cwd=work_cwd,
                model=self.default_model,
            )
            session_id = _session_id(session)
            await _prompt(
                self.runtime,
                session_id,
                _verifier_prompt(payload),
                timeout_s=max(0.001, deadline - loop.time()),
            )
            finished = await _wait_until_idle(
                self.runtime,
                session_id,
                timeout_s=max(0.0, deadline - loop.time()),
                poll_s=self.poll_s,
            )
            if not finished:
                await _abort(self.runtime, session_id)
                return _verifier_error(f"verifier timeout after {self.timeout_s:g}s")
            messages = await _read_messages(self.runtime, session_id)
            text = _last_assistant_text(messages)
            parsed = parse_verifier_reply(text)
            if parsed is None:
                return _verifier_error(
                    "verifier reply was not the required strict JSON "
                    '{"verdict": "pass|fail", "failures": [], "evidence": []}'
                )
            return parsed
        except asyncio.CancelledError:
            await _abort(self.runtime, session_id)
            raise
        except TimeoutError:
            await _abort(self.runtime, session_id)
            return _verifier_error(f"verifier timeout after {self.timeout_s:g}s")
        except Exception as exc:  # noqa: BLE001 - any crash is a verifier error
            await _abort(self.runtime, session_id)
            log.warning("workstation verifier failed for %s", task_id, exc_info=True)
            return _verifier_error(f"{type(exc).__name__}: {exc}")
        finally:
            if tmpdir is not None:
                with contextlib.suppress(Exception):
                    tmpdir.cleanup()


__all__ = [
    "DEFAULT_EXECUTOR_TIMEOUT_S",
    "DEFAULT_POLL_S",
    "DEFAULT_VERIFIER_TIMEOUT_S",
    "RuntimeTaskExecutor",
    "RuntimeVerifier",
    "parse_verifier_reply",
]
