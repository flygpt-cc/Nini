"""Daemon log tails over HTTP (web parity with the desktop's "open logs")."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Request

from nini_service.errors import unprocessable

router = APIRouter(prefix="/api/logs")

LOG_FILES = {"service": "service.log", "restart": "restart.log"}
MAX_TAIL = 2000


@router.get("")
async def read_logs(request: Request, name: str = "service", tail: int = 200) -> dict[str, object]:
    """The last *tail* lines of one daemon log; a missing file is an empty list."""
    if name not in LOG_FILES:
        raise unprocessable(f"unknown log: {name!r} (use service | restart)")
    count = max(1, min(int(tail), MAX_TAIL))
    path = Path(request.app.state.settings.home).expanduser() / "logs" / LOG_FILES[name]
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except FileNotFoundError:
        text = ""
    except OSError as exc:
        raise unprocessable(f"cannot read {path}: {exc}") from None
    lines = text.splitlines()[-count:]
    return {"path": str(path), "lines": lines}


__all__ = ["LOG_FILES", "router"]
