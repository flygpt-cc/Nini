"""Sibling `NINI_HOME` workspaces, read-only.

The desktop owns local workspace lifecycle (create/switch/delete restarts its
daemon with another `NINI_HOME`). A browser cannot spawn or kill local
processes, so this route only reports what exists and which daemon is running;
the console can point the user at the other daemon's URL.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request

router = APIRouter(prefix="/api/local-workspaces")


def _service_of(home: Path) -> dict[str, Any]:
    try:
        raw = json.loads((home / "service.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if isinstance(raw, dict) else {}


@router.get("")
async def list_local_workspaces(request: Request) -> dict[str, Any]:
    current = Path(request.app.state.settings.home).expanduser().resolve()
    root = current.parent
    items: list[dict[str, Any]] = []
    try:
        children = sorted(child for child in root.iterdir() if child.is_dir())
    except OSError:
        children = []
    for child in children:
        service = _service_of(child)
        raw_url = service.get("url")
        url = raw_url if isinstance(raw_url, str) and raw_url else None
        if url is None:
            host = service.get("host")
            port = service.get("port")
            if isinstance(port, int) and port > 0:
                url = f"http://{host if isinstance(host, str) and host else '127.0.0.1'}:{port}"
        pid = service.get("pid") if isinstance(service.get("pid"), int) else None
        items.append(
            {
                "name": child.name,
                "home": str(child),
                "url": url,
                "pid": pid,
                "running": bool(url),
                "active": child.resolve() == current,
            }
        )
    return {"items": items, "active": current.name}


__all__ = ["router"]
