"""``read`` — read a UTF-8 text file inside the workspace."""

from __future__ import annotations

from typing import Any

from .base import (
    Tool,
    ToolContext,
    ToolError,
    ToolResult,
    relative,
    require_str,
    resolve_path,
    truncate,
)

MAX_READ_BYTES = 2_000_000


class ReadTool(Tool):
    name = "read"
    description = "Read a text file from the workspace. Supports line offset/limit."
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "File path (relative to workspace)."},
            "offset": {"type": "integer", "description": "0-based line offset."},
            "limit": {"type": "integer", "description": "Maximum number of lines."},
        },
        "required": ["path"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        raw_path = require_str(args, "path")
        path = await resolve_path(ctx, raw_path, must_exist=True, for_read=True)
        if path.is_dir():
            raise ToolError(f"is a directory: {raw_path}", code="is_directory")
        data = path.read_bytes()
        if b"\x00" in data[:4096]:
            raise ToolError(f"binary file: {raw_path}", code="binary_file")
        text = data[:MAX_READ_BYTES].decode("utf-8", "replace")
        lines = text.splitlines()
        offset = max(int(args.get("offset") or 0), 0)
        limit = args.get("limit")
        window = lines[offset : offset + int(limit)] if limit else lines[offset:]
        if offset == 0 and not limit:
            output = text  # preserve the file byte-for-byte, including the final newline
        else:
            output = "\n".join(window)
        output, dropped = truncate(output, ctx.max_output)
        if dropped:
            output += f"\n... [truncated {dropped} bytes]"
        return ToolResult(
            ok=True,
            output=output,
            meta={
                "path": relative(ctx.workspace, path),
                "bytes": len(data),
                "lines": len(lines),
                "returned_lines": len(window),
            },
        )


__all__ = ["ReadTool"]
