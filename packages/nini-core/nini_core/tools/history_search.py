"""``history_search`` — search this session's own (already stored) transcript.

The provider context is lossy: once a message is folded by ``/compact`` or
slides out of the window, it is gone from the request even though the row is
still in the store. The model used to have no way to recover an exact path or
number it had already seen, so it guessed or re-read whole files. This tool
answers that question from the store's full-text index (including messages
before the compaction floor), scoped to the current session.
"""

from __future__ import annotations

import json
from typing import Any

from .base import Tool, ToolContext, ToolResult, require_str

MAX_LIMIT = 20
DEFAULT_LIMIT = 10


class HistorySearchTool(Tool):
    name = "history_search"
    description = (
        "Search this session's earlier messages when compaction or the context "
        "window dropped them. Use it to recover an exact path, number, command or "
        "error you saw before the summary — do not guess and do not re-read the "
        "whole file. Returns [{message_id, at, role, snippet}], newest/best first; "
        "an empty array means no match."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "Exact text, path, number or command to find.",
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": MAX_LIMIT,
                "description": f"Max results (default {DEFAULT_LIMIT}, cap {MAX_LIMIT}).",
            },
        },
        "required": ["query"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        query = require_str(args, "query")
        try:
            limit = int(args.get("limit") or DEFAULT_LIMIT)
        except (TypeError, ValueError):
            limit = DEFAULT_LIMIT
        limit = max(1, min(limit, MAX_LIMIT))
        store = ctx.store
        if store is None or not ctx.session_id:
            # No store attached: an empty answer is honest ("I found no rows"),
            # never a crash and never invented results.
            return ToolResult(
                ok=True,
                output="[]",
                meta={"items": [], "note": "transcript search is unavailable here"},
            )
        try:
            items = await store.search_session_messages(ctx.session_id, query, limit=limit)
        except Exception as exc:  # noqa: BLE001 - a search failure must not fail the turn
            return ToolResult(
                ok=True,
                output="[]",
                meta={"items": [], "note": f"search failed: {type(exc).__name__}"},
            )
        return ToolResult(
            ok=True,
            output=json.dumps(items, ensure_ascii=False),
            meta={"items": items, "count": len(items)},
        )


__all__ = ["HistorySearchTool", "MAX_LIMIT"]
