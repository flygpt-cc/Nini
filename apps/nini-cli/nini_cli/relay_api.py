"""Helpers for the v1.2 relay endpoints (``/api/relay/pair``, ``/api/relay/status``).

The Python SDK (``nini_client``) predates contract v1.2 and has no relay surface,
so the CLI talks to these two routes directly with the same bearer token.
"""

from __future__ import annotations

from typing import Any

import httpx
from nini_protocol import trust_env_for_url

from nini_cli.cli_util import service_token
from nini_cli.config import Config

MISSING_STATUS = {404, 405, 501}


def headers() -> dict[str, str]:
    values = {"Accept": "application/json"}
    token = service_token()
    if token:
        values["Authorization"] = f"Bearer {token}"
    return values


def client(cfg: Config, timeout: float = 10.0) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        base_url=cfg.service_url,
        headers=headers(),
        timeout=timeout,
        trust_env=trust_env_for_url(cfg.service_url),
    )


async def get_status(cfg: Config, *, timeout: float = 3.0) -> dict[str, Any] | None:
    """``GET /api/relay/status`` or ``None`` when the service cannot answer."""
    try:
        async with client(cfg, timeout=timeout) as http:
            response = await http.get("/api/relay/status")
    except httpx.HTTPError:
        return None
    if response.status_code != 200:
        return None
    try:
        payload = response.json()
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def is_missing(response: httpx.Response) -> bool:
    """True when the route (or the object it names) does not exist on this service."""
    if response.status_code in MISSING_STATUS:
        return True
    payload = json_body(response)
    if payload is None:
        return False
    code = payload.get("code")
    detail = payload.get("detail")
    if code == "not_found":
        return True
    return isinstance(detail, str) and detail.strip().lower() == "not found"


def json_body(response: httpx.Response) -> dict[str, Any] | None:
    try:
        payload = response.json()
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def error_code(response: httpx.Response) -> str | None:
    payload = json_body(response)
    if payload is None:
        return None
    code = payload.get("code")
    return code if isinstance(code, str) else None


def error_message(response: httpx.Response) -> str:
    payload = json_body(response)
    if payload is not None:
        for key in ("message", "detail"):
            value = payload.get(key)
            if isinstance(value, str) and value:
                return value
    return response.text[:200] or f"HTTP {response.status_code}"


__all__ = [
    "MISSING_STATUS",
    "client",
    "error_code",
    "error_message",
    "get_status",
    "headers",
    "is_missing",
    "json_body",
]
