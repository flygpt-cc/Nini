"""``note`` — write a durable conclusion into the session's working-state ledger.

The ledger is injected into the system prompt after compaction (see
:mod:`nini_core.workstate`), so a note survives the transcript window. The tool
is deliberately narrow: one line, one of three kinds, no free-form prose. The
description teaches the model the distinction between a *conclusion* (worth
keeping) and *process* (already in the transcript).
"""

from __future__ import annotations

from typing import Any

from ..workstate import NOTE_KINDS, NOTE_MAX_CHARS
from .base import Tool, ToolContext, ToolError, ToolResult, require_str


class NoteTool(Tool):
    name = "note"
    description = (
        "Record one durable conclusion for later turns (survives trimming; shown under "
        "工作台状态). kind: facts | dead_ends | next. Write one line (max "
        f"{NOTE_MAX_CHARS} chars) with exact paths/numbers. Output: stored note; Fails "
        "bad_arguments or workstate_unavailable."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "text": {
                "type": "string",
                "description": (
                    "One-line conclusion or next step (max 300 chars). State the "
                    "fact/reason precisely, including paths and numbers."
                ),
            },
            "kind": {
                "type": "string",
                "enum": list(NOTE_KINDS),
                "description": "facts | dead_ends | next",
            },
        },
        "required": ["text", "kind"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        text = require_str(args, "text")
        kind = args.get("kind")
        if kind not in NOTE_KINDS:
            raise ToolError(f"kind must be one of {', '.join(NOTE_KINDS)}", code="bad_arguments")
        if ctx.workstate_note is None:
            # No ledger attached (a bare registry in a test or an embedding):
            # report it plainly instead of pretending the note was kept.
            return ToolResult(
                ok=False,
                error="working-state ledger is not attached to this session",
                code="workstate_unavailable",
            )
        added = await ctx.workstate_note(kind, text)
        return ToolResult(
            ok=True,
            output="noted" if added else "already noted (hit count increased)",
            meta={"kind": kind, "new": bool(added)},
        )


__all__ = ["NoteTool"]
