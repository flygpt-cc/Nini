"""``edit`` — exact string replacement inside a workspace file."""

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


class EditTool(Tool):
    name = "edit"
    description = (
        "Replace exact `old_string` with `new_string` in a workspace file. Output: "
        "`replaced N occurrence(s) in <path>`. Fails not_found when absent; "
        "ambiguous_match if repeated (add context or replace_all=true)."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "path": {"type": "string"},
            "old_string": {"type": "string", "description": "Exact text to replace."},
            "new_string": {"type": "string", "description": "Replacement text."},
            "replace_all": {"type": "boolean", "default": False},
        },
        "required": ["path", "old_string", "new_string"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        raw_path = require_str(args, "path")
        old = require_str(args, "old_string")
        new = args.get("new_string")
        if not isinstance(new, str):
            raise ToolError("argument new_string must be a string", code="bad_arguments")
        replace_all = bool(args.get("replace_all"))
        path = await resolve_path(ctx, raw_path, must_exist=True)
        if path.is_dir():
            raise ToolError(f"is a directory: {raw_path}", code="is_directory")

        text = path.read_text(encoding="utf-8", errors="replace")
        occurrences = text.count(old)
        if occurrences == 0:
            raise ToolError(f"old_string not found in {raw_path}", code="not_found")
        if occurrences > 1 and not replace_all:
            raise ToolError(
                f"old_string appears {occurrences} times in {raw_path}; "
                "pass replace_all=true or add more context",
                code="ambiguous_match",
            )
        updated = text.replace(old, new) if replace_all else text.replace(old, new, 1)
        # T1275/T1292: atomic whole-file replace, preserving the file's mode.
        atomic_write_bytes(path, updated.encode("utf-8"))
        rel = relative(ctx.workspace, path)
        replaced = occurrences if replace_all else 1
        return ToolResult(
            ok=True,
            output=f"replaced {replaced} occurrence(s) in {rel}",
            meta={
                "path": rel,
                "kind": "modified",
                "replacements": replaced,
                # T807: a content-free summary for the working-state ledger.
                "old_chars": len(old),
                "new_chars": len(new),
            },
        )


__all__ = ["EditTool"]
