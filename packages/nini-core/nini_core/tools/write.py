"""``write`` — create or overwrite a file inside the workspace."""

from __future__ import annotations

from typing import Any

from .base import (
    Tool,
    ToolContext,
    ToolError,
    ToolResult,
    atomic_write_bytes,
    relative,
    require_str,
    resolve_path,
)


class WriteTool(Tool):
    name = "write"
    description = (
        "Create or overwrite a whole workspace file (parent dirs created). Output: "
        "`wrote N bytes to <path>`. Prefer edit for small changes. Fails with "
        "path_escape, is_directory."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "File path (relative to workspace)."},
            "content": {"type": "string", "description": "Full file content."},
        },
        "required": ["path", "content"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        raw_path = require_str(args, "path")
        content = args.get("content")
        if not isinstance(content, str):
            content = "" if content is None else str(content)
        path = await resolve_path(ctx, raw_path)
        if path.is_dir():
            raise ToolError(f"is a directory: {raw_path}", code="is_directory")
        existed = path.exists()
        payload = content.encode("utf-8")
        # T1275/T1292: whole-file replace via same-dir temp + fsync + os.replace.
        atomic_write_bytes(path, payload)
        rel = relative(ctx.workspace, path)
        return ToolResult(
            ok=True,
            output=f"wrote {len(payload)} bytes to {rel}",
            meta={"path": rel, "bytes": len(payload), "kind": "modified" if existed else "created"},
        )


__all__ = ["WriteTool"]
