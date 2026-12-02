"""``nini pair`` — ask the daemon for a relay pairing code.

Relay pairing is a v1.1 surface: when the service has no ``POST /api/pair`` we
say so plainly instead of logging a stack trace.
"""

from __future__ import annotations

import asyncio
from typing import Annotated

import httpx
import typer

from nini_cli import ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.cli_util import service_token

MISSING_ENDPOINT = {
    404,
    405,
    501,
}


def pair(
    relay: Annotated[
        str | None,
        typer.Option("--relay", help="Relay base URL (defaults to relay_url in config)."),
    ] = None,
) -> None:
    """Generate a pairing code for the relay (service must support it)."""
    cfg = load_cli_config()
    relay_url = relay or cfg.relay_url
    if not relay_url:
        ui.error(
            "no relay configured — pass --relay wss://your-relay or set relay_url in "
            f"{cfg.home / 'config.toml'}"
        )
        raise typer.Exit(2)
    raise typer.Exit(asyncio.run(_pair(cfg.service_url, relay_url)))


async def _pair(service_url: str, relay_url: str) -> int:
    headers = {"Accept": "application/json"}
    token = service_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        async with httpx.AsyncClient(base_url=service_url, headers=headers, timeout=10.0) as http:
            response = await http.post("/api/pair", json={"relay_url": relay_url})
    except httpx.HTTPError as exc:
        ui.error(f"cannot reach {service_url}: {exc}")
        return 1

    if response.status_code in MISSING_ENDPOINT:
        ui.error(
            "service does not support relay pairing yet — upgrade nini-service "
            "(needs POST /api/pair)"
        )
        return 2
    if response.status_code >= 400:
        ui.error(f"pairing failed: HTTP {response.status_code} {response.text[:200]}")
        return 1

    try:
        payload = response.json()
    except ValueError:
        ui.error("pairing failed: service returned a non-JSON body")
        return 1
    if not isinstance(payload, dict) or not payload.get("code"):
        ui.error("pairing failed: response has no pairing code")
        return 1

    code = str(payload["code"])
    ttl = payload.get("expires_in") or payload.get("ttl")
    ui.ok(f"pairing code: {code}")
    if ttl:
        ui.line(f"  valid for {ttl}s — enter it in the client's `nini pair` prompt", style="dim")
    machine = payload.get("machine") or payload.get("machine_id") or payload.get("server_id")
    if machine:
        ui.line(f"  machine: {machine}", style="dim")
    ui.line(f"  relay:   {relay_url}", style="dim")
    return 0


__all__ = ["pair"]
