"""``grep`` — regex search across workspace files (pure Python, deterministic)."""

from __future__ import annotations

import asyncio
import os
import re
from collections.abc import Iterator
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

SKIP_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".pytest_cache",
}
MAX_FILE_BYTES = 2_000_000
MAX_MATCHES_CAP = 1000


def iter_files(root: Path) -> Iterator[Path]:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
        for name in filenames:
            if name.startswith("."):
                continue
            yield Path(dirpath) / name


def search(
    base: Path,
    name_glob: str | None,
    regex: re.Pattern[str],
    max_results: int,
    workspace: Path,
) -> tuple[list[str], int]:
    """The blocking half of ``grep``: walk, stat, read, scan, format.

    Runs on a worker thread via ``asyncio.to_thread`` — a 1000-file tree used to
    freeze the loop for the whole wall time of the scan (see
    ``scripts/bench_event_latency.py``, scenario ``grep``). It reads nothing but
    paths and a compiled pattern, both safe to touch off the loop's thread, and
    it keeps the truncation/limit decisions with the data so the returned
    ``(lines, matched_files)`` pair is exactly what the old inline loop produced.
    """

    files: list[Path]
    if base.is_file():
        files = [base]
    else:
        files = [path for path in iter_files(base) if name_glob is None or path.match(name_glob)]

    lines: list[str] = []
    matched_files = 0
    for file_path in sorted(files):
        try:
            if file_path.stat().st_size > MAX_FILE_BYTES:
                continue
            with file_path.open("rb") as handle:
                head = handle.read(4096)
            if b"\x00" in head:
                continue
            text = file_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        hit_any = False
        for lineno, line in enumerate(text.splitlines(), start=1):
            if regex.search(line):
                hit_any = True
                lines.append(f"{relative(workspace, file_path)}:{lineno}:{line}")
                if len(lines) >= max_results:
                    break
        if hit_any:
            matched_files += 1
        if len(lines) >= max_results:
            lines.append(f"... [stopped at {max_results} matches]")
            break
    return lines, matched_files


class GrepTool(Tool):
    name = "grep"
    description = (
        "Search workspace files with a Python regex (optional path, glob filter, "
        "literal=true). Output: `path:line:text` matches. Fails bad_pattern for invalid "
        "regex or path_escape; narrow with path/glob if there are too many hits."
    )
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {
            "pattern": {"type": "string", "description": "Python regex."},
            "path": {"type": "string", "description": "Directory or file to search."},
            "glob": {"type": "string", "description": "Filename glob filter, e.g. '*.py'."},
            "ignore_case": {"type": "boolean", "default": False},
            "fixed": {
                "type": "boolean",
                "default": False,
                "description": "Treat pattern literally.",
            },
            "max_results": {"type": "integer", "default": 200},
        },
        "required": ["pattern"],
    }

    async def _run(self, args: dict[str, Any], ctx: ToolContext) -> ToolResult:
        pattern = require_str(args, "pattern")
        base = await resolve_path(ctx, args.get("path") or ".", must_exist=True, for_read=True)
        name_glob = args.get("glob") or None
        flags = re.IGNORECASE if args.get("ignore_case") else 0
        try:
            regex = re.compile(re.escape(pattern) if args.get("fixed") else pattern, flags)
        except re.error as exc:
            raise ToolError(f"invalid regex: {exc}", code="bad_pattern") from None
        try:
            max_results = min(max(int(args.get("max_results") or 200), 1), MAX_MATCHES_CAP)
        except (TypeError, ValueError):
            max_results = 200

        lines, matched_files = await asyncio.to_thread(
            search, base, name_glob, regex, max_results, ctx.workspace
        )

        output, dropped = truncate("\n".join(lines), ctx.max_output)
        if dropped:
            output += f"\n... [truncated {dropped} bytes]"
        return ToolResult(
            ok=True,
            output=output,
            meta={
                "matches": min(len(lines), max_results),
                "files": matched_files,
                "pattern": pattern,
            },
        )


__all__ = ["GrepTool"]
