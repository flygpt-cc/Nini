"""``read`` — read a UTF-8 text file inside the workspace."""

from __future__ import annotations

import asyncio
import hashlib
from pathlib import Path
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


def read_file(
    path: Path,
    raw_path: str,
    offset: int,
    limit: int | None,
    max_output: int,
    workspace: Path,
) -> ToolResult:
    """The blocking half of ``read``: stat, slurp, decode, slice, truncate.

    Called through ``asyncio.to_thread`` so a 2 MB file (or a slow/network
    volume) does not freeze the loop. It receives the already-resolved *path*
    plus plain scalars — no ``ToolContext`` callables — so nothing here can
    touch the runtime from a worker thread. The error codes and the byte-for-byte
    full-file output are the ones the inline version produced.
    """

    if path.is_dir():
        raise ToolError(f"is a directory: {raw_path}", code="is_directory")
    data = path.read_bytes()
    if b"\x00" in data[:4096]:
        raise ToolError(f"binary file: {raw_path}", code="binary_file")
    text = data[:MAX_READ_BYTES].decode("utf-8", "replace")
    lines = text.splitlines()
    # ``None`` means "no limit was asked for" — *not* "limit 0". A caller that
    # sent a truthy but zero-valued ``limit`` (``"0"``) used to get an empty
    # window, and still does; only a falsy argument gets the whole tail.
    window = lines[offset : offset + limit] if limit is not None else lines[offset:]
    if offset == 0 and limit is None:
        output = text  # preserve the file byte-for-byte, including the final newline
    else:
        output = "\n".join(window)
    output, dropped = truncate(output, max_output)
    if dropped:
        output += f"\n... [truncated {dropped} bytes]"
    return ToolResult(
        ok=True,
        output=output,
        meta={
            "path": relative(workspace, path),
            "bytes": len(data),
            "lines": len(lines),
            "returned_lines": len(window),
            # T807: the working-state ledger keeps a short content fingerprint
            # (never the content). Computed here because the bytes are already
            # in memory — hashing again at the hook would double the read I/O.
            "sha256_16": hashlib.sha256(data).hexdigest()[:16],
        },
    )


class ReadTool(Tool):
    name = "read"
    description = (
        "Read a text file inside the workspace; supports offset/limit (0-based lines). "
        "Output: file text (meta: path, bytes, lines). Fails with not_found, "
        "binary_file, is_directory, path_escape — pass a workspace-relative path."
    )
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
        # Argument coercion stays on the loop: a bad `offset`/`limit` must keep
        # surfacing as it did (ValueError -> `internal_error`), not as a timeout.
        offset = max(int(args.get("offset") or 0), 0)
        limit = args.get("limit")
        limit = int(limit) if limit else None
        return await asyncio.to_thread(
            read_file, path, raw_path, offset, limit, ctx.max_output, ctx.workspace
        )


__all__ = ["ReadTool"]
