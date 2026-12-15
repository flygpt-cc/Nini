"""``nini pair`` — relay pairing code (v1.2 endpoint, legacy fallback).

Flow (contract v1.2 §14):

1. ``POST /api/relay/pair`` — the service asks its own relay for a code.
2. If that route is missing (404/405/501) or answers "not found", fall back to
   the v1 pre-release ``POST /api/pair`` with an explicit ``relay_url``.
3. Only when neither exists do we say the service predates relay support.

A ``503 relay_offline`` means the service is up but its relay link is down: that
needs a configuration hint, not "upgrade the service".
"""

from __future__ import annotations

import asyncio
from typing import Annotated, Any

import httpx
import typer

from nini_cli import relay_api, ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config, relay_off
from nini_cli.i18n import error_title, t
from nini_cli.service_boot import ensure_service_or_exit, start_hint


def pair(
    relay: Annotated[
        str | None,
        typer.Option(
            "--relay",
            help="Relay URL for the legacy /api/pair fallback (default: official relay).",
        ),
    ] = None,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
    admin: Annotated[
        bool,
        typer.Option("--admin", help="Mint a super-admin pairing code (requires a super admin)."),
    ] = False,
    host: Annotated[
        bool,
        typer.Option(
            "--host",
            help="Mint a host-level pairing code (host-equivalent except local-only APIs).",
        ),
    ] = False,
) -> None:
    """Generate a pairing code through the service's relay (v1.2)."""
    if admin and host:
        ui.error(t("cli.pair.hostAdminConflict"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    ensure_service_or_exit("nini pair", no_auto_start=no_auto_start, config=cfg)
    raise typer.Exit(asyncio.run(_pair(cfg, _relay_for(cfg, relay), admin=admin, host=host)))


def _relay_for(cfg: Config, explicit: str | None) -> str | None:
    """`--relay` wins; otherwise the official default, unless it was turned off."""
    if explicit is not None:
        return None if relay_off(explicit) else explicit.strip()
    return cfg.effective_relay_url


async def _pair(
    cfg: Config, relay_url: str | None, *, admin: bool = False, host: bool = False
) -> int:
    body: dict[str, Any] = {"host": True} if host else ({"admin": True} if admin else {})
    try:
        response = await _post(cfg, "/api/relay/pair", json=body)
    except httpx.HTTPError as exc:
        ui.unreachable(cfg.service_url, exc)
        ui.hint(start_hint())
        return 1

    if response.status_code == 200:
        payload = relay_api.json_body(response)
        if payload and payload.get("code"):
            if host and payload.get("role") != "host":
                ui.error(t("cli.pair.hostUnsupported"))
                return 1
            if admin and payload.get("role") != "admin":
                ui.error(t("cli.pair.adminUnsupported"))
                return 1
            return _print_code(
                code=str(payload["code"]),
                expires=payload.get("expires_at"),
                relay_url=payload.get("relay_url"),
                machine=payload.get("machine_id"),
                admin=admin,
                host=host,
            )
        return await _legacy_pair(cfg, relay_url, admin=admin, host=host)

    if relay_api.is_missing(response):
        return await _legacy_pair(cfg, relay_url, admin=admin, host=host)

    if response.status_code == 503 and relay_api.error_code(response) == "relay_offline":
        ui.error(f"{t('error.relayOffline.title')} — {t('error.relayOffline.body')}")
        return 2

    code = relay_api.error_code(response)
    title = error_title(code)
    detail = t(
        "cli.pair.failed", status=response.status_code, message=relay_api.error_message(response)
    )
    ui.error(f"{title} — {detail}" if title else detail)
    return 1


async def _legacy_pair(
    cfg: Config, relay_url: str | None, *, admin: bool = False, host: bool = False
) -> int:
    """v1 ``POST /api/pair`` — needs the relay URL from the client side."""
    if host:
        # The legacy route has no `host` field; never hand back a non-host code
        # as if it were a host-level one.
        ui.error(t("cli.pair.hostLegacyUnsupported"))
        return 2
    if admin:
        # The legacy route has no `admin` field; never hand back a member code
        # as if it were a super-admin one.
        ui.error(t("cli.pair.adminLegacyUnsupported"))
        return 2
    if not relay_url:
        ui.error(t("cli.pair.noRelay"))
        return 2

    try:
        response = await _post(cfg, "/api/pair", json={"relay_url": relay_url})
    except httpx.HTTPError as exc:
        ui.unreachable(cfg.service_url, exc)
        ui.hint(start_hint())
        return 1
    if relay_api.is_missing(response):
        ui.error(t("cli.pair.unsupported"))
        return 2
    if response.status_code >= 400:
        ui.error(
            t(
                "cli.pair.failed",
                status=response.status_code,
                message=relay_api.error_message(response),
            )
        )
        return 1

    payload = relay_api.json_body(response) or {}
    code = payload.get("code")
    if not code:
        ui.error(t("cli.pair.noCode"))
        return 1
    expires = payload.get("expires_at") if payload.get("expires_at") else payload.get("expires_in")
    return _print_code(
        code=str(code),
        expires=expires,
        relay_url=relay_url,
        machine=payload.get("machine") or payload.get("machine_id"),
    )


async def _post(cfg: Config, path: str, json: dict[str, Any]) -> httpx.Response:
    async with relay_api.client(cfg) as http:
        return await http.post(path, json=json)


def _print_code(
    *,
    code: str,
    expires: Any,
    relay_url: str | None,
    machine: str | None,
    admin: bool = False,
    host: bool = False,
) -> int:
    if host:
        ui.ok(t("cli.pair.hostBadge", code=code))
        ui.line(t("cli.pair.hostHint"), style="dim")
    elif admin:
        ui.ok(t("cli.pair.adminBadge", code=code))
        ui.line(t("cli.pair.adminHint"), style="dim")
    else:
        ui.ok(t("cli.pair.code", code=code))
    if isinstance(expires, (int, float)):
        ui.line(t("cli.pair.expiresIn", n=int(expires)), style="dim")
    elif isinstance(expires, str) and expires:
        ui.line(t("cli.pair.expiresAt", when=ui.fmt_ts(expires)), style="dim")
    ui.line(t("cli.pair.enterHint"), style="dim")
    if machine:
        ui.line(t("cli.pair.machine", machine=machine), style="dim")
    if relay_url:
        ui.line(t("cli.pair.relay", relay=relay_url), style="dim")
    ui.line(t("cli.pair.codeHint"), style="dim")
    return 0


__all__ = ["pair"]
