"""Workspace watcher: watchfiles, 200 ms debounce, `file.changed` events."""

from __future__ import annotations

import asyncio
from pathlib import Path

from watchfiles import Change, awatch

from nini_service.stream import Publisher

DEBOUNCE_MS = 200
IGNORED_PARTS = {
    ".git",
    ".venv",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".ruff_cache",
    "dist",
    ".expo",
}

_KIND = {
    Change.added: "created",
    Change.modified: "modified",
    Change.deleted: "deleted",
}


def _interesting(_change: Change, path: str) -> bool:
    parts = Path(path).parts
    return not any(part in IGNORED_PARTS for part in parts)


async def watch_workspace(
    root: str | Path,
    stream: Publisher,
    *,
    stop_event: asyncio.Event | None = None,
    debounce_ms: int = DEBOUNCE_MS,
) -> None:
    """Watch `root` until `stop_event` fires, publishing one event per change."""
    base = Path(root).expanduser().resolve()
    stop = stop_event or asyncio.Event()
    async for changes in awatch(
        base,
        stop_event=stop,
        debounce=debounce_ms,
        watch_filter=_interesting,
    ):
        seen: set[tuple[str, str]] = set()
        for change, raw_path in sorted(changes, key=lambda item: item[1]):
            try:
                relative = Path(raw_path).resolve().relative_to(base).as_posix()
            except (ValueError, OSError):
                continue
            kind = _KIND.get(change)
            if kind is None or (relative, kind) in seen:
                continue
            seen.add((relative, kind))
            await stream.publish("file.changed", None, {"path": relative, "kind": kind})
