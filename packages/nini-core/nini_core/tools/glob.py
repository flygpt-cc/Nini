"""``glob`` — list workspace paths matching a glob pattern."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from .base import Tool, ToolContext, ToolError, ToolResult, relative, require_str, resolve_path

MAX_RESULTS = 1000


def match_paths(base: Path, pattern: str, workspace: Path) -> tuple[list[str], int]:
    """The blocking half of ``glob``: the walk plus the per-match ``resolve()``.

    Called through ``asyncio.to_thread`` so a ``**/*`` over a deep tree cannot
    stall the loop. Returns only plain data (``relative`` strings and the true
    match count), which is all ``_run`` needs to format the same output it always
    produced — including the truncation note, which stays next to the count.
    """

    try:
        matches = sorted(base.glob(pattern))
    except (NotImplementedError, ValueError) as exc:
        raise ToolError(f"invalid glob pattern: {exc}", code="bad_arguments") from None
    return [relative(workspace, path) for path in matches[:MAX_RESULTS]], len(matches)


class GlobTool(Tool):
    name = "glob"
    description = (
        "List workspace paths matching a glob pattern (e.g. `**/*.py`), optional base "
        "`path`. Output: newline-separated relative paths (capped at 1000). Fails "
        "bad_arguments for absolute/`..` patterns, not_a_directory, path_escape."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "pattern": {"type": "string", "description": "Glob, e.g. '**/*.py'."},
            "path": {"type": "string", "description": "Base directory (default workspace)."},
        },
        "required": ["pattern"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        pattern = require_str(args, "pattern")
        base = await resolve_path(ctx, args.get("path") or ".", must_exist=True, for_read=True)
        if not base.is_dir():
            raise ToolError("path must be a directory for glob", code="not_a_directory")
        if pattern.startswith("/"):
            raise ToolError("pattern must be relative", code="bad_arguments")
        # `..` would walk out of `base` and enumerate files nobody approved —
        # and `base` is itself an approved-or-exempt directory, so the walk has
        # to stay beneath it rather than merely beneath the workspace.
        if ".." in Path(pattern).parts:
            raise ToolError("pattern must not contain '..'", code="bad_arguments")

        results, count = await asyncio.to_thread(match_paths, base, pattern, ctx.workspace)
        output = "\n".join(results)
        if count > MAX_RESULTS:
            output += f"\n... [truncated after {MAX_RESULTS} entries]"
        return ToolResult(ok=True, output=output, meta={"count": count, "pattern": pattern})


__all__ = ["GlobTool"]
