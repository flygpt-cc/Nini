"""``glob`` — list workspace paths matching a glob pattern."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .base import Tool, ToolContext, ToolError, ToolResult, relative, require_str, resolve_path

MAX_RESULTS = 1000


class GlobTool(Tool):
    name = "glob"
    description = "List files/directories in the workspace matching a glob pattern."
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
        try:
            matches = sorted(base.glob(pattern))
        except (NotImplementedError, ValueError) as exc:
            raise ToolError(f"invalid glob pattern: {exc}", code="bad_arguments") from None
        results = [relative(ctx.workspace, path) for path in matches[:MAX_RESULTS]]
        output = "\n".join(results)
        if len(matches) > MAX_RESULTS:
            output += f"\n... [truncated after {MAX_RESULTS} entries]"
        return ToolResult(ok=True, output=output, meta={"count": len(matches), "pattern": pattern})


__all__ = ["GlobTool"]
