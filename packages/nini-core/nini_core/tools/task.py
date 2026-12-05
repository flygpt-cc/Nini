"""The ``task`` tool: delegate a self-contained question to a child session.

ADR-0020 ("agent as tool"): the model calls ``task`` like any other tool, and what
comes back is a *summary* — never the child's transcript. That is the whole point:
the parent's context pays ``children × ≤500`` tokens instead of
``children × full transcript``, which is what makes delegation cheaper than doing
the work inline.

Fan-out is inside one call (``tasks=[...]``) rather than "the model emits three
``task`` calls and the loop happens to overlap". The agent executes tool calls one
at a time, so three separate calls would run serially; a single call carrying a
list can fan out under the orchestrator's semaphores.
"""

from __future__ import annotations

import json
from typing import Any

from ..subagent import (
    SubagentHandle,
    SubagentLimitError,
    SubagentSpec,
    SubagentSpecError,
    detect_write_conflicts,
)
from .base import Tool, ToolContext, ToolError, ToolResult, require_str


class TaskTool(Tool):
    name = "task"
    # A child turn is legitimately minutes long; the subagent orchestrator owns
    # its own limits, so the generic tool deadline must not cut a delegation.
    deadline_s = None
    description = (
        "Delegate a self-contained question to a subagent and get a short summary "
        "back. The subagent has the same workspace and tools but its transcript "
        "never enters this conversation — only a ≤500-token summary does. Use it for "
        "broad search/exploration whose intermediate steps you do not need. Pass "
        "`tasks` to run several in parallel (at most 3 run at a time)."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "prompt": {"type": "string", "description": "What the subagent should do."},
            "label": {
                "type": "string",
                "description": "Short name for this subagent (shown in the UI).",
            },
            "detach": {
                "type": "boolean",
                "description": (
                    "Return immediately with a handle instead of waiting. The "
                    "subagent keeps running while you do other work in this same "
                    "turn, and its result reaches you before the turn ends. Use it "
                    "to overlap a slow delegation with work you can do now."
                ),
            },
            "tasks": {
                "type": "array",
                "description": "Several independent subagents to run in parallel.",
                "items": {
                    "type": "object",
                    "properties": {
                        "prompt": {"type": "string"},
                        "label": {"type": "string"},
                        "detach": {
                            "type": "boolean",
                            "description": "Detach this task; overrides the top-level flag.",
                        },
                        "depends_on": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": (
                                "Labels of sibling tasks that must finish first. "
                                "The task then starts only after they have, and is "
                                "skipped if any of them failed."
                            ),
                        },
                    },
                    "required": ["prompt"],
                },
            },
        },
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        orchestrator = ctx.subagents
        if orchestrator is None:
            # A runtime built without the orchestrator (MemoryRuntime, tests) has
            # no way to run a child turn. Say so instead of failing obscurely.
            raise ToolError(
                "subagents are not available in this runtime", code="subagent_unavailable"
            )
        if not ctx.session_id:
            raise ToolError("task requires a session context", code="subagent_unavailable")

        specs = self._specs(args)
        try:
            detached = await self._detached(orchestrator, ctx.session_id, specs)
            if detached is not None:
                # ADR-0024: the parent asked not to wait. What it gets back is a
                # handle, never a summary — the results arrive as an engine
                # directive before the turn ends.
                return ToolResult(
                    ok=True,
                    output=json.dumps([handle.to_dict() for handle in detached], indent=2),
                    meta={"detached": [handle.to_dict() for handle in detached]},
                )
            summaries = await orchestrator.run_many(ctx.session_id, specs)
        except (SubagentLimitError, SubagentSpecError) as exc:
            # Both are "nothing was spawned" refusals; the codes differ so the
            # model can tell "you asked for too much" from "your plan is broken"
            # and only retry the first kind.
            raise ToolError(str(exc), code=exc.code) from exc

        payload = [summary.to_dict() for summary in summaries]
        failed = [item for item in payload if not item.get("ok")]
        # ADR-0014 §4: the parent must be told when two children wrote the same
        # path, otherwise "the tests pass" from two shards can describe two
        # different files. Reported next to the summaries, never inside them —
        # a per-child view has no way to say "someone else also wrote this".
        conflicts = detect_write_conflicts(summaries)
        sections = [json.dumps(payload, ensure_ascii=False, indent=2)]
        if conflicts:
            sections.append(
                "conflicting writes (re-read these before trusting the summaries):\n"
                + json.dumps(conflicts, ensure_ascii=False, indent=2)
            )
        return ToolResult(
            ok=not failed,
            output="\n\n".join(sections),
            error=(f"{len(failed)} of {len(payload)} subagents failed" if failed else None),
            meta={"subagents": payload, "conflicts": conflicts},
        )

    @staticmethod
    async def _detached(
        orchestrator: Any, parent_id: str, specs: list[SubagentSpec]
    ) -> list[SubagentHandle] | None:
        """Spawn detached; ``None`` means "no detaching asked for".

        ``depends_on`` is refused here rather than silently ignored: a dependency
        chain is a *plan* that converges inside one call, while detaching exists
        to let the parent walk away. Honouring one and not the other would start
        a shard before its prerequisite without saying so.
        """

        if not any(spec.detach for spec in specs):
            return None
        if any(spec.depends_on for spec in specs):
            raise ToolError(
                "detach cannot be combined with depends_on; run the chain attached",
                code="bad_arguments",
            )
        handles: list[SubagentHandle] = []
        for spec in specs:
            handles.append(await orchestrator.run_detached(parent_id, spec))
        return handles

    @staticmethod
    def _specs(args: dict[str, Any]) -> list[SubagentSpec]:
        raw_tasks = args.get("tasks")
        if raw_tasks is None:
            # Single-task form: `prompt` is required, `label` is optional.
            prompt = require_str(args, "prompt")
            label = args.get("label") or "subagent"
            if not isinstance(label, str):
                raise ToolError("label must be a string", code="bad_arguments")
            return [SubagentSpec(prompt=prompt, label=label, detach=bool(args.get("detach")))]

        if not isinstance(raw_tasks, list) or not raw_tasks:
            raise ToolError("tasks must be a non-empty array", code="bad_arguments")
        specs: list[SubagentSpec] = []
        for index, item in enumerate(raw_tasks):
            if not isinstance(item, dict):
                raise ToolError(f"tasks[{index}] must be an object", code="bad_arguments")
            prompt = item.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip():
                raise ToolError(f"tasks[{index}].prompt must not be empty", code="bad_arguments")
            label = item.get("label") or f"subagent-{index + 1}"
            if not isinstance(label, str):
                raise ToolError(f"tasks[{index}].label must be a string", code="bad_arguments")
            specs.append(
                SubagentSpec(
                    prompt=prompt,
                    label=label,
                    depends_on=_deps(item.get("depends_on"), index),
                    detach=_detach(item, args),
                )
            )
        return specs


def _detach(item: dict[str, Any], args: dict[str, Any]) -> bool:
    """Per-task ``detach``, defaulting to the call-wide flag."""

    raw = item.get("detach")
    if raw is None:
        return bool(args.get("detach"))
    return bool(raw)


def _deps(raw: Any, index: int) -> tuple[str, ...]:
    """``tasks[i].depends_on`` as a tuple of labels.

    Kept permissive about a bare string (``"depends_on": "explore"``) because a
    model writing a single dependency reaches for the scalar more often than the
    one-element list, and rejecting it would cost a whole round trip.
    """

    if raw is None:
        return ()
    if isinstance(raw, str):
        return (raw,)
    if not isinstance(raw, list) or not all(isinstance(item, str) for item in raw):
        raise ToolError(
            f"tasks[{index}].depends_on must be a string or an array of strings",
            code="bad_arguments",
        )
    return tuple(raw)
