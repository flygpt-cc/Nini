"""FastAPI application for nini-relay.

Responsibilities, in order of importance:

1. Keep the machine (service daemon) side reachable through NAT by accepting an
   outbound `/v1/agent` websocket.
2. Let a client in with a short-lived 6-digit pairing code (`/v1/client`).
3. Pump opaque frames both ways, assign channel ids, clean up on disconnect.
4. Never look inside a payload, never persist, never hold business state.

Client addresses are handled separately, and only one way: as an in-memory
rate-limit key. They are never logged (not even masked), never written to the
registry, and never forwarded to a machine — the `open` frame carries no `peer`
unless an operator opts in with `NINI_RELAY_SHARE_PEER=1` for an old machine.

Read this file top-down: `create_app` wires storage/settings, then the HTTP
pairing endpoint, then the two websocket handlers, then the small helpers that
implement channel and machine teardown. The exact frame order is documented in
`apps/nini-relay/README.md`.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import math
import time
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response
from pydantic import BaseModel, Field
from starlette.websockets import WebSocketDisconnect

from nini_relay import __version__
from nini_relay.admin import ADMIN_HTML, prometheus_text
from nini_relay.logging_ import (
    LOGGER_NAME,
    configure_access_log,
    configure_logging,
    log_event,
)
from nini_relay.metrics import RelayMetrics
from nini_relay.pairing import (
    CODE_CHARS,
    CROCKFORD,
    HASH_CHARS,
    client_token_hash,
    is_pairing_code_hash,
    new_client_token,
    normalize_pairing_code,
    pairing_code_hash,
)
from nini_relay.protocol import (
    CLOSE_BAD_REQUEST,
    CLOSE_HEARTBEAT_TIMEOUT,
    CLOSE_INTERNAL,
    CLOSE_INVALID_CODE,
    CLOSE_INVALID_TOKEN,
    CLOSE_MACHINE_GONE,
    CLOSE_MACHINE_OFFLINE,
    CLOSE_NORMAL,
    CLOSE_RATE_LIMITED,
    CLOSE_REPLACED,
    CLOSE_TOO_BIG,
    CLOSE_UNSUPPORTED,
    E_BAD_CHANNEL,
    E_BAD_FRAME,
    E_BAD_PAYLOAD,
    E_BAD_REQUEST,
    E_CODE_TAKEN,
    E_FRAME_TOO_BIG,
    E_INVALID_CODE,
    E_INVALID_KEY,
    E_INVALID_TOKEN,
    E_MACHINE_NOT_REGISTERED,
    E_MACHINE_OFFLINE,
    E_MACHINE_REPLACED,
    E_RATE_LIMITED,
    E_UNKNOWN_TYPE,
    E_UNSUPPORTED_BINARY,
    E_WECHAT_ERROR,
    T_CLOSE,
    T_FRAME,
    T_OPEN,
    T_PING,
    T_PONG,
    T_READY,
    T_ROUTE,
    PayloadError,
    decode_payload,
    dumps,
    error,
    frame,
)
from nini_relay.ratelimit import SlidingWindowLimiter
from nini_relay.registry import (
    AgentConn,
    Channel,
    PairingCodeTaken,
    Registry,
    build_registry,
    random_legacy_code,
)
from nini_relay.settings import Settings
from nini_relay.wechat import WeChatClient, WeChatError

_SAFE_CODE_HASH_LEN = 8


@dataclass(slots=True)
class RelayContext:
    settings: Settings
    registry: Registry
    limiter: SlidingWindowLimiter
    metrics: RelayMetrics
    # `None` unless `NINI_RELAY_WX_APPID` + `NINI_RELAY_WX_SECRET` are both set.
    wx: WeChatClient | None = None
    wx_limiter: SlidingWindowLimiter | None = None


class PairingRequest(BaseModel):
    """Legacy `POST /v1/pairing` (contract v1.2). Kept for 30 days (§16)."""

    machine: str = Field(min_length=1, max_length=128)
    key: str = Field(min_length=1, max_length=512)
    code: str | None = Field(default=None, pattern=r"^[0-9]{6}$")
    ttl: float | None = Field(default=None, gt=0, le=3600)


class PairingRegister(BaseModel):
    """`POST /v1/pairing/register` — the service owns the code, relay gets a hash."""

    machine: str = Field(min_length=1, max_length=128)
    key: str = Field(min_length=1, max_length=512)
    code_hash: str = Field(min_length=HASH_CHARS, max_length=HASH_CHARS)
    single_use: bool = True
    ttl: float | None = Field(default=None, gt=0, le=3600)


class MachineRotate(BaseModel):
    """`POST /v1/machine/rotate` — authenticated by the *old* key (contract §19)."""

    machine: str = Field(min_length=1, max_length=128)
    old_key: str = Field(min_length=1, max_length=512)
    new_key: str = Field(min_length=1, max_length=512)


def create_app(settings: Settings | None = None, registry: Registry | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    if not logging.getLogger(LOGGER_NAME).handlers:
        configure_logging(settings.log_level)
    if settings.access_log:
        # Env-configured access log: still only ever a network prefix.
        configure_access_log()

    if registry is None:
        registry = build_registry(
            settings.backend,
            redis_url=settings.redis_url,
            env=settings.env,
            path=settings.registry_path,
        )

    ctx = RelayContext(
        settings=settings,
        registry=registry,
        limiter=SlidingWindowLimiter(settings.rate_limit_per_min, settings.rate_limit_window),
        metrics=RelayMetrics(),
        wx=(
            WeChatClient(settings.wx_appid, settings.wx_secret)
            if settings.wx_appid and settings.wx_secret
            else None
        ),
        wx_limiter=SlidingWindowLimiter(settings.wx_rate_limit_per_min, settings.rate_limit_window),
    )

    @asynccontextmanager
    async def _lifespan(_: FastAPI) -> Any:
        try:
            yield
        finally:
            with suppress(Exception):
                await ctx.registry.aclose()

    app = FastAPI(title="nini-relay", version=__version__, lifespan=_lifespan)
    app.state.ctx = ctx
    app.state.settings = settings
    app.state.registry = ctx.registry
    app.state.limiter = ctx.limiter
    app.state.metrics = ctx.metrics

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=400,
            content=error(E_BAD_REQUEST, "invalid request", detail=str(exc.errors()[:1])),
        )

    # -- health ------------------------------------------------------------
    @app.get("/health")
    async def health() -> dict[str, Any]:
        await ctx.registry.purge_expired_codes()
        machines, clients = ctx.registry.counts()
        return {
            "ok": True,
            "name": "nini-relay",
            "version": __version__,
            "machines": machines,
            "clients": clients,
            "backend": ctx.registry.describe(),
            # E2E (contract §17) is not implemented by this relay yet.
            "capabilities": [],
        }

    # -- admin dashboard (opt-in: NINI_RELAY_ADMIN_TOKEN) ------------------
    # Not configured -> the routes do not exist (404), so an unconfigured relay
    # never advertises an admin surface. Configured -> the HTML shell is public
    # (it holds no data) and every number needs `Authorization: Bearer <token>`.
    admin_headers = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": (
            "default-src 'none'; style-src 'unsafe-inline'; "
            "script-src 'unsafe-inline'; connect-src 'self'; img-src data:"
        ),
    }

    @app.get("/admin")
    async def admin_page() -> Response:
        if not settings.admin_token:
            return _admin_404()
        return HTMLResponse(ADMIN_HTML, headers=admin_headers)

    @app.get("/admin/api/stats")
    async def admin_stats(request: Request) -> Response:
        if not settings.admin_token:
            return _admin_404()
        if not _admin_authorised(settings, request):
            return JSONResponse(
                {"ok": False, "error": "unauthorized"},
                status_code=401,
                headers={
                    **admin_headers,
                    "WWW-Authenticate": 'Bearer realm="nini-relay-admin"',
                },
            )
        await ctx.registry.purge_expired_codes()
        snapshot = ctx.metrics.snapshot(pairing_active=_pairing_active(ctx.registry))
        return JSONResponse(snapshot, headers=admin_headers)

    @app.get("/metrics")
    async def metrics_view(request: Request) -> Response:
        if not settings.admin_token:
            return _admin_404()
        if not _admin_authorised(settings, request):
            return PlainTextResponse(
                "unauthorized\n",
                status_code=401,
                headers={
                    **admin_headers,
                    "WWW-Authenticate": 'Bearer realm="nini-relay-admin"',
                },
            )
        await ctx.registry.purge_expired_codes()
        active = _pairing_active(ctx.registry)
        snapshot = ctx.metrics.snapshot(pairing_active=active)
        return PlainTextResponse(
            prometheus_text(snapshot),
            headers={**admin_headers, "Content-Type": "text/plain; version=0.0.4; charset=utf-8"},
        )

    # -- WeChat JS-SDK signature (public share pages) ----------------------
    @app.get("/wx/jsconfig")
    async def wx_jsconfig(request: Request, url: str = "") -> Response:
        """Sign one share-page URL for `wx.config` (see `nini_relay.wechat`).

        Same-origin on purpose: Caddy proxies `nini.flygpt.cc/wx/jsconfig` here,
        so the share page needs no CORS and the ticket never leaves the relay.
        404 when unconfigured, 400 for a URL outside `wx_allowed_hosts`, 429
        past the per-IP signature budget, 502 when WeChat refuses the ticket.
        """
        if ctx.wx is None:
            return _admin_404()
        target = url.strip()
        if not _wx_url_allowed(target, settings):
            return JSONResponse(
                status_code=400,
                content=error(E_BAD_REQUEST, "url must be a page on an allowed host"),
            )
        if ctx.wx_limiter is not None:
            allowed, retry_after = ctx.wx_limiter.allow(_client_ip(request, settings))
            if not allowed:
                return JSONResponse(
                    status_code=429,
                    headers={"Retry-After": str(max(1, math.ceil(retry_after)))},
                    content=error(E_RATE_LIMITED, "too many requests"),
                )
        try:
            payload = await ctx.wx.jsconfig(target)
        except WeChatError as exc:
            log_event("wx.jsconfig.failed", level=logging.WARNING, reason=str(exc)[:200])
            return JSONResponse(
                status_code=502, content=error(E_WECHAT_ERROR, "wechat api unavailable")
            )
        except Exception as exc:  # noqa: BLE001 - network failure fetching the ticket
            log_event("wx.jsconfig.failed", level=logging.WARNING, reason=type(exc).__name__)
            return JSONResponse(
                status_code=502, content=error(E_WECHAT_ERROR, "wechat api unavailable")
            )
        return JSONResponse(payload, headers={"Cache-Control": "no-store"})

    # -- pairing (machine side, HTTP) --------------------------------------
    @app.post("/v1/pairing/register")
    async def register_pairing(payload: PairingRegister, request: Request) -> JSONResponse:
        """Register a service-generated code hash (contract v1.3 §16).

        The relay never receives the code, so it cannot leak it: only
        `code_hash = base64url(sha256(utf8(canonical_code)))` is stored.
        """
        ctx.metrics.http_pairing_request()
        ip = _client_ip(request, settings)
        limited = _rate_limited(ctx, ip, "pairing")
        if limited is not None:
            return limited

        if not is_pairing_code_hash(payload.code_hash):
            # Also catches a caller that forgot to hash (e.g. sent the 10-char code).
            ctx.metrics.pairing_failed()
            log_event(
                "pairing.rejected",
                level=logging.WARNING,
                machine=payload.machine,
                reason=E_BAD_REQUEST,
            )
            return JSONResponse(
                status_code=400,
                content=error(E_BAD_REQUEST, "code_hash must be base64url(sha256(code))"),
            )

        denied = await _authorise_machine(ctx, payload.machine, payload.key)
        if denied is not None:
            ctx.metrics.pairing_failed()
            return denied

        ttl = min(payload.ttl or settings.pairing_ttl, settings.max_pairing_ttl)
        try:
            entry = await ctx.registry.register_code(
                payload.machine,
                payload.code_hash,
                ttl=ttl,
                single_use=payload.single_use,
            )
        except PairingCodeTaken:
            ctx.metrics.pairing_failed()
            return JSONResponse(status_code=409, content=error(E_CODE_TAKEN, "code already in use"))

        ctx.metrics.pairing_registered()
        log_event(
            "pairing.registered",
            machine=payload.machine,
            ttl_s=ttl,
            single_use=payload.single_use,
            code_hash=entry.code_hash[:_SAFE_CODE_HASH_LEN],  # hash prefix, never the code
        )
        return JSONResponse(
            {"expires_at": _iso(entry.expires_at)},
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/v1/pairing")
    async def create_pairing(payload: PairingRequest, request: Request) -> JSONResponse:
        """Legacy v1.2 pairing: the relay mints a 6-digit code (30-day compat).

        The code is returned once to the caller and stored as a hash, so even
        this compatibility path keeps plaintext out of the registry.
        """
        ctx.metrics.http_pairing_request()
        ip = _client_ip(request, settings)
        limited = _rate_limited(ctx, ip, "pairing")
        if limited is not None:
            return limited

        denied = await _authorise_machine(ctx, payload.machine, payload.key)
        if denied is not None:
            ctx.metrics.pairing_failed()
            return denied

        ttl = min(payload.ttl or settings.pairing_ttl, settings.max_pairing_ttl)
        code = payload.code or await _fresh_legacy_code(ctx)
        try:
            entry = await ctx.registry.register_code(
                payload.machine,
                pairing_code_hash(code),
                ttl=ttl,
                single_use=True,
                legacy=True,
            )
        except PairingCodeTaken:
            ctx.metrics.pairing_failed()
            return JSONResponse(status_code=409, content=error(E_CODE_TAKEN, "code already in use"))

        ctx.metrics.pairing_registered()
        log_event(
            "pairing.issued",
            machine=payload.machine,
            ttl_s=ttl,
            code_hash=entry.code_hash[:_SAFE_CODE_HASH_LEN],
        )
        return JSONResponse(
            {"code": code, "expires_at": _iso(entry.expires_at)},
            headers={"Cache-Control": "no-store"},
        )

    @app.post("/v1/machine/rotate")
    async def rotate_machine_key(payload: MachineRotate, request: Request) -> JSONResponse:
        """Rotate a machine key; the old key and its connection die immediately (§19)."""
        ip = _client_ip(request, settings)
        limited = _rate_limited(ctx, ip, "rotate")
        if limited is not None:
            return limited

        known = await ctx.registry.machine_key(payload.machine)
        if known is None:
            ctx.metrics.error("auth")
            return JSONResponse(
                status_code=401,
                content=error(E_MACHINE_NOT_REGISTERED, "connect /v1/agent before rotating"),
            )
        if not _keys_equal(known, payload.old_key):
            ctx.metrics.error("auth")
            log_event(
                "machine.rotate_rejected",
                level=logging.WARNING,
                machine=payload.machine,
                reason=E_INVALID_KEY,
            )
            return JSONResponse(
                status_code=401, content=error(E_INVALID_KEY, "machine key mismatch")
            )
        if not payload.new_key.strip():
            return JSONResponse(status_code=400, content=error(E_BAD_REQUEST, "new_key is empty"))

        await ctx.registry.register_machine(payload.machine, payload.new_key)
        revoked = await ctx.registry.revoke_machine_tokens(payload.machine)
        old = ctx.registry.get_agent(payload.machine)
        if old is not None:
            log_event(
                "machine.rotated",
                machine=payload.machine,
                conn=old.conn_id,
                tokens_revoked=revoked,
            )
            await _kick_replaced(ctx, old)
        else:
            log_event("machine.rotated", machine=payload.machine, tokens_revoked=revoked)

        return JSONResponse(
            {"rotated": True, "machine": payload.machine},
            headers={"Cache-Control": "no-store"},
        )

    # -- machine (service daemon) side -------------------------------------
    @app.websocket("/v1/agent")
    async def agent_endpoint(websocket: WebSocket) -> None:
        # The address is a rate-limit key and nothing else: it never reaches a
        # log line, the registry, or the machine.
        ip = _client_ip(websocket, settings)
        allowed, retry_after = ctx.limiter.allow(ip)
        if not allowed:
            ctx.metrics.error("rate_limited")
            log_event(
                "conn.rate_limited",
                level=logging.WARNING,
                kind="agent",
                retry_after=round(retry_after, 2),
            )
            await _deny(websocket, 429, E_RATE_LIMITED, "too many connections", retry_after)
            return

        machine = (websocket.query_params.get("machine") or "").strip()
        key = websocket.query_params.get("key") or ""
        if not machine or not key or len(machine) > 128 or len(key) > 512:
            ctx.metrics.error("other")
            await _deny(websocket, 400, E_BAD_REQUEST, "machine and key are required")
            return

        known = await ctx.registry.machine_key(machine)
        if known is not None and not _keys_equal(known, key):
            ctx.metrics.error("auth")
            log_event(
                "machine.rejected",
                level=logging.WARNING,
                machine=machine,
                reason=E_INVALID_KEY,
            )
            await _deny(websocket, 401, E_INVALID_KEY, "machine key mismatch")
            return

        await websocket.accept()
        if known is None:
            # First contact: remember the key so pairing/rotation can authenticate.
            try:
                await ctx.registry.register_machine(machine, key)
            except Exception as exc:  # noqa: BLE001 - store outage must not hang a socket
                log_event(
                    "machine.error",
                    level=logging.ERROR,
                    machine=machine,
                    error=f"registry unavailable: {exc!r}",
                )
                with suppress(Exception):
                    await websocket.close(code=CLOSE_INTERNAL)
                return
        conn = AgentConn(
            machine_id=machine,
            key=key,
            ws=websocket,
            conn_id="",
            connected_at=datetime.now(UTC),
        )
        replaced = ctx.registry.bind_agent(conn)
        if replaced is not None and not _keys_equal(replaced.key, key):
            # A different key claimed the machine: every client token dies with it.
            await ctx.registry.revoke_machine_tokens(machine)
        if replaced is not None:
            log_event("machine.replaced", machine=machine, old=replaced.conn_id, new=conn.conn_id)
            await _kick_replaced(ctx, replaced)

        await conn.send({"t": T_READY, "machine": machine, "v": 1})
        ctx.metrics.agent_connected(machine)
        log_event("machine.connected", machine=machine, conn=conn.conn_id)

        heartbeat = asyncio.create_task(_heartbeat_loop(ctx, conn))
        reason = "unknown"
        try:
            reason = await _agent_loop(ctx, conn)
        except WebSocketDisconnect:
            reason = "disconnect"
        except Exception as exc:  # noqa: BLE001 - never let one peer kill the app
            log_event(
                "machine.error",
                level=logging.ERROR,
                machine=machine,
                conn=conn.conn_id,
                error=repr(exc),
            )
            reason = "error"
        finally:
            heartbeat.cancel()
            with suppress(asyncio.CancelledError):
                await heartbeat
            # Bookkeeping first: a cancelled teardown (TestClient shutdown, server
            # stop) must still clear the "online" gauge, and the registry's own
            # detach bookkeeping happens synchronously inside `_shutdown_agent`.
            ctx.metrics.agent_disconnected(machine)
            await _shutdown_agent(ctx, conn, reason)

    # -- client side -------------------------------------------------------
    @app.websocket("/v1/client")
    async def client_endpoint(websocket: WebSocket) -> None:
        # Rate-limit key only (see agent_endpoint).
        ip = _client_ip(websocket, settings)
        allowed, retry_after = ctx.limiter.allow(ip)
        if not allowed:
            ctx.metrics.error("rate_limited")
            log_event(
                "conn.rate_limited",
                level=logging.WARNING,
                kind="client",
                retry_after=round(retry_after, 2),
            )
            await _deny(websocket, 429, E_RATE_LIMITED, "too many connections", retry_after)
            return

        raw_token = (websocket.query_params.get("ct") or "").strip()
        await websocket.accept()

        client_token: str | None = None
        if raw_token:
            # Reconnect with the token minted by the first successful code route:
            # no pairing code is involved, so a single-use code stays consumed.
            if not _is_client_token_shape(raw_token):
                ctx.metrics.error("auth")
                await _reject_client(
                    websocket, E_INVALID_TOKEN, "malformed client token", CLOSE_INVALID_TOKEN
                )
                return
            machine_id = await ctx.registry.resolve_client_token(client_token_hash(raw_token))
            if machine_id is None:
                ctx.metrics.error("auth")
                await _reject_client(
                    websocket,
                    E_INVALID_TOKEN,
                    "expired or revoked client token; pair again",
                    CLOSE_INVALID_TOKEN,
                )
                return
            agent = ctx.registry.get_agent(machine_id)
            if agent is None:
                ctx.metrics.error("other")
                await _reject_client(
                    websocket,
                    E_MACHINE_OFFLINE,
                    "machine is not connected",
                    CLOSE_MACHINE_OFFLINE,
                )
                return
        else:
            digest = _query_digest(websocket)
            if digest is None:
                ctx.metrics.error("auth")
                await _reject_client(
                    websocket,
                    E_INVALID_CODE,
                    "pairing code, code hash or client token required",
                    CLOSE_INVALID_CODE,
                )
                return

            entry = await ctx.registry.resolve_code(digest)
            if entry is None:
                ctx.metrics.pairing_failed()
                ctx.metrics.error("auth")
                await _reject_client(
                    websocket, E_INVALID_CODE, "unknown or expired code", CLOSE_INVALID_CODE
                )
                return

            agent = ctx.registry.get_agent(entry.machine_id)
            if agent is None:
                # Do not consume: the code stays valid until TTL so a retry works.
                ctx.metrics.error("other")
                await _reject_client(
                    websocket,
                    E_MACHINE_OFFLINE,
                    "machine is not connected",
                    CLOSE_MACHINE_OFFLINE,
                )
                return

            # Atomic claim *after* the machine is known to be online. For a
            # single-use code exactly one concurrent client wins.
            machine_id = await ctx.registry.consume_code(digest)
            if machine_id is None:
                ctx.metrics.pairing_failed()
                ctx.metrics.error("auth")
                await _reject_client(
                    websocket, E_INVALID_CODE, "code already used", CLOSE_INVALID_CODE
                )
                return

            ctx.metrics.pairing_consumed()

            # Mint the reconnect credential for this (machine, client) pair.
            client_token = new_client_token()
            await ctx.registry.register_client_token(
                machine_id, client_token_hash(client_token), ttl=settings.client_token_ttl
            )

        channel = ctx.registry.bind_channel(agent, websocket)
        ctx.metrics.client_opened()
        log_event("channel.opened", machine=machine_id, ch=channel.ch)

        route: dict[str, Any] = {"t": T_ROUTE, "machine": machine_id, "ch": channel.ch}
        if client_token is not None:
            route["client_token"] = client_token
        routed = await channel.send(route)
        opened_frame: dict[str, Any] = {"t": T_OPEN, "ch": channel.ch}
        if settings.share_peer:
            # Opt-in compatibility only (`NINI_RELAY_SHARE_PEER=1`): the default
            # relay never hands a client address to the machine.
            opened_frame["peer"] = ip
        opened = routed and await agent.send(opened_frame)
        if not opened:
            await _drop_channel(
                ctx.registry,
                channel,
                reason="machine_gone",
                notify_agent=False,
                notify_client=True,
                client_error=E_MACHINE_OFFLINE,
                client_close=CLOSE_MACHINE_GONE,
            )
            ctx.metrics.client_closed()
            return

        reason = "unknown"
        try:
            reason = await _client_loop(ctx, channel)
        except WebSocketDisconnect:
            reason = "disconnect"
        except Exception as exc:  # noqa: BLE001
            log_event(
                "channel.error",
                level=logging.ERROR,
                machine=machine_id,
                ch=channel.ch,
                error=repr(exc),
            )
            reason = "error"
        finally:
            try:
                await _drop_channel(
                    ctx.registry,
                    channel,
                    reason=reason,
                    notify_agent=True,
                    notify_client=True,
                    client_error=E_FRAME_TOO_BIG if reason == "oversize" else None,
                    client_close=CLOSE_TOO_BIG if reason == "oversize" else CLOSE_NORMAL,
                )
            finally:
                ctx.metrics.client_closed()

    return app


# ---------------------------------------------------------------------------
# machine side loop
# ---------------------------------------------------------------------------


async def _agent_loop(ctx: RelayContext, conn: AgentConn) -> str:
    settings = ctx.settings
    while True:
        if conn.closed:
            return "replaced"
        raw, kind = await _recv(conn.ws)
        if kind == "disconnect":
            return "disconnect"
        # Any inbound traffic proves the machine is alive, so a service that never
        # answers our `ping` explicitly still stays connected.
        conn.last_pong = time.monotonic()
        if kind == "binary":
            ctx.metrics.error("other")
            await conn.send(error(E_UNSUPPORTED_BINARY, "relay frames must be JSON text"))
            return "binary_frame"
        text: str = raw  # type: ignore[assignment]
        size = len(text.encode("utf-8"))
        if size > settings.frame_limit():
            ctx.metrics.error("other")
            log_event(
                "frame.oversize",
                level=logging.WARNING,
                machine=conn.machine_id,
                conn=conn.conn_id,
                direction="agent",
                size=size,
                limit=settings.frame_limit(),
            )
            return "oversize"

        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            ctx.metrics.error("bad_frame")
            await conn.send(error(E_BAD_FRAME, "frame must be JSON"))
            continue
        if not isinstance(msg, dict):
            ctx.metrics.error("bad_frame")
            await conn.send(error(E_BAD_FRAME, "frame must be a JSON object"))
            continue

        kind_ = msg.get("t")
        if kind_ == T_PONG:
            continue
        elif kind_ == T_PING:
            await conn.send({"t": T_PONG})
        elif kind_ == T_FRAME:
            outcome = await _agent_frame(ctx, conn, msg)
            if outcome is not None:
                return outcome
        elif kind_ == T_CLOSE:
            ch = msg.get("ch")
            channel = conn.channels.get(ch) if isinstance(ch, str) else None
            if channel is None:
                ctx.metrics.error("bad_frame")
                await conn.send(error(E_BAD_CHANNEL, ch=ch if isinstance(ch, str) else None))
            else:
                await _drop_channel(
                    ctx.registry,
                    channel,
                    reason="machine_close",
                    notify_agent=False,
                    notify_client=True,
                    client_close=CLOSE_NORMAL,
                )
        else:
            ctx.metrics.error("bad_frame")
            await conn.send(error(E_UNKNOWN_TYPE, f"unexpected frame type {kind_!r}"))


async def _agent_frame(ctx: RelayContext, conn: AgentConn, msg: dict[str, Any]) -> str | None:
    ch = msg.get("ch")
    channel = conn.channels.get(ch) if isinstance(ch, str) else None
    if channel is None:
        ctx.metrics.error("bad_frame")
        await conn.send(
            error(
                E_BAD_CHANNEL,
                "channel not owned by this machine",
                ch=ch if isinstance(ch, str) else None,
            )
        )
        return None
    try:
        payload = decode_payload(msg.get("payload"))
    except PayloadError:
        ctx.metrics.error("bad_frame")
        await conn.send(error(E_BAD_PAYLOAD, "payload must be base64", ch=channel.ch))
        return None
    if len(payload) > ctx.settings.max_payload_bytes:
        ctx.metrics.error("other")
        log_event(
            "frame.oversize",
            level=logging.WARNING,
            machine=conn.machine_id,
            ch=channel.ch,
            direction="agent",
            size=len(payload),
            limit=ctx.settings.max_payload_bytes,
        )
        return "oversize"

    channel.frames_m2c += 1
    ctx.metrics.frame("m2c", len(payload), conn.machine_id)
    if not await channel.send(frame(channel.ch, payload)):
        await _drop_channel(
            ctx.registry,
            channel,
            reason="client_gone",
            notify_agent=True,
            notify_client=False,
        )
    return None


# ---------------------------------------------------------------------------
# client side loop
# ---------------------------------------------------------------------------


async def _client_loop(ctx: RelayContext, channel: Channel) -> str:
    settings = ctx.settings
    while True:
        if channel.closed:
            return "machine_gone"
        raw, kind = await _recv(channel.client)
        if kind == "disconnect":
            return "disconnect"
        if kind == "binary":
            ctx.metrics.error("other")
            await channel.send(
                error(E_UNSUPPORTED_BINARY, "relay frames must be JSON text", ch=channel.ch)
            )
            return "binary_frame"
        text: str = raw  # type: ignore[assignment]
        size = len(text.encode("utf-8"))
        if size > settings.frame_limit():
            ctx.metrics.error("other")
            log_event(
                "frame.oversize",
                level=logging.WARNING,
                machine=channel.machine_id,
                ch=channel.ch,
                direction="client",
                size=size,
                limit=settings.frame_limit(),
            )
            return "oversize"

        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            ctx.metrics.error("bad_frame")
            await channel.send(error(E_BAD_FRAME, "frame must be JSON", ch=channel.ch))
            continue
        if not isinstance(msg, dict):
            ctx.metrics.error("bad_frame")
            await channel.send(error(E_BAD_FRAME, "frame must be a JSON object", ch=channel.ch))
            continue

        kind_ = msg.get("t")
        if kind_ == T_PONG:
            continue
        if kind_ == T_PING:
            await channel.send({"t": T_PONG})
        elif kind_ == T_FRAME:
            if msg.get("ch") != channel.ch:
                ctx.metrics.error("bad_frame")
                await channel.send(
                    error(E_BAD_CHANNEL, f"this client is ch={channel.ch}", ch=channel.ch)
                )
                continue
            try:
                payload = decode_payload(msg.get("payload"))
            except PayloadError:
                ctx.metrics.error("bad_frame")
                await channel.send(error(E_BAD_PAYLOAD, "payload must be base64", ch=channel.ch))
                continue
            if len(payload) > settings.max_payload_bytes:
                ctx.metrics.error("other")
                log_event(
                    "frame.oversize",
                    level=logging.WARNING,
                    machine=channel.machine_id,
                    ch=channel.ch,
                    direction="client",
                    size=len(payload),
                    limit=settings.max_payload_bytes,
                )
                return "oversize"
            if not await _forward_to_machine(ctx, channel, payload):
                return "machine_gone"
        elif kind_ == T_CLOSE:
            return "client_close"
        else:
            ctx.metrics.error("bad_frame")
            await channel.send(
                error(E_UNKNOWN_TYPE, f"unexpected frame type {kind_!r}", ch=channel.ch)
            )


async def _forward_to_machine(ctx: RelayContext, channel: Channel, payload: bytes) -> bool:
    agent = channel.agent
    if agent is None or agent.closed or not await agent.send(frame(channel.ch, payload)):
        await _drop_channel(
            ctx.registry,
            channel,
            reason="machine_gone",
            notify_agent=False,
            notify_client=True,
            client_error=E_MACHINE_OFFLINE,
            client_close=CLOSE_MACHINE_GONE,
        )
        return False
    channel.frames_c2m += 1
    ctx.metrics.frame("c2m", len(payload), channel.machine_id)
    return True


# ---------------------------------------------------------------------------
# heartbeat / teardown
# ---------------------------------------------------------------------------


async def _heartbeat_loop(ctx: RelayContext, conn: AgentConn) -> None:
    settings = ctx.settings
    if settings.ping_interval <= 0:
        return
    while not conn.closed:
        try:
            await asyncio.sleep(settings.ping_interval)
        except asyncio.CancelledError:
            raise
        if conn.closed:
            return
        idle = time.monotonic() - conn.last_pong
        if idle > settings.pong_timeout:
            log_event(
                "machine.heartbeat_timeout",
                level=logging.WARNING,
                machine=conn.machine_id,
                conn=conn.conn_id,
                idle_s=round(idle, 1),
            )
            await _shutdown_agent(ctx, conn, "heartbeat_timeout")
            return
        if not await conn.send({"t": T_PING}):
            return


async def _shutdown_agent(ctx: RelayContext, conn: AgentConn, reason: str) -> None:
    """Close every channel of a machine, notify its clients, then close the agent.

    Bookkeeping is done synchronously first so a cancelled task (process shutdown,
    test harness teardown) can never leave a half-registered machine behind; the
    notifications that follow are best effort.
    """
    if conn.closed and not conn.channels:
        return
    conn.closed = True
    channels = [ch for ch in ctx.registry.channels_of(conn) if _detach_channel(ctx.registry, ch)]
    ctx.registry.unbind_agent(conn)
    log_event(
        "machine.closed",
        machine=conn.machine_id,
        conn=conn.conn_id,
        reason=reason,
        channels_closed=len(channels),
        uptime_s=round((datetime.now(UTC) - conn.connected_at).total_seconds(), 3),
    )
    for channel in channels:
        await _notify_channel_closed(
            channel,
            reason=f"machine_{reason}",
            notify_agent=False,
            notify_client=True,
            client_error=E_MACHINE_OFFLINE,
            client_close=CLOSE_MACHINE_GONE,
        )
    close_code = {
        "heartbeat_timeout": CLOSE_HEARTBEAT_TIMEOUT,
        "oversize": CLOSE_TOO_BIG,
        "binary_frame": CLOSE_UNSUPPORTED,
    }.get(reason, CLOSE_NORMAL)
    with suppress(Exception):
        await conn.ws.close(code=close_code)


async def _kick_replaced(ctx: RelayContext, old: AgentConn) -> None:
    """A newer connection for the same machine_id wins; the old one is dropped."""
    old.closed = True
    channels = [ch for ch in ctx.registry.channels_of(old) if _detach_channel(ctx.registry, ch)]
    ctx.registry.unbind_agent(old)
    log_event(
        "machine.kicked", machine=old.machine_id, conn=old.conn_id, channels_closed=len(channels)
    )
    for channel in channels:
        await _notify_channel_closed(
            channel,
            reason="machine_replaced",
            notify_agent=False,
            notify_client=True,
            client_error=E_MACHINE_REPLACED,
            client_close=CLOSE_MACHINE_GONE,
        )
    with suppress(Exception):
        await old.ws.close(code=CLOSE_REPLACED)


def _detach_channel(registry: Registry, channel: Channel) -> bool:
    """Forget a channel. Synchronous and idempotent; returns False if already gone."""
    if channel.closed:
        return False
    channel.closed = True
    registry.drop_channel(channel.ch)
    return True


async def _notify_channel_closed(
    channel: Channel,
    *,
    reason: str,
    notify_agent: bool,
    notify_client: bool,
    client_error: str | None = None,
    client_close: int = CLOSE_NORMAL,
) -> None:
    if notify_client:
        if client_error:
            await channel.send(error(client_error, ch=channel.ch))
        with suppress(Exception):
            await channel.client.close(code=client_close)
    if notify_agent and channel.agent is not None and not channel.agent.closed:
        await channel.agent.send({"t": T_CLOSE, "ch": channel.ch, "reason": reason})

    log_event(
        "channel.closed",
        machine=channel.machine_id,
        ch=channel.ch,
        reason=reason,
        frames_c2m=channel.frames_c2m,
        frames_m2c=channel.frames_m2c,
        lifetime_s=round(time.monotonic() - channel.created_at_mono, 3),
    )


async def _drop_channel(
    registry: Registry,
    channel: Channel,
    *,
    reason: str,
    notify_agent: bool,
    notify_client: bool,
    client_error: str | None = None,
    client_close: int = CLOSE_NORMAL,
) -> None:
    """Idempotent channel teardown: forget the route, then notify both sides."""
    if not _detach_channel(registry, channel):
        return
    await _notify_channel_closed(
        channel,
        reason=reason,
        notify_agent=notify_agent,
        notify_client=notify_client,
        client_error=client_error,
        client_close=client_close,
    )


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


async def _recv(websocket: Any) -> tuple[str | bytes, str]:
    """Receive one message; classify it as text/binary/disconnect without raising."""
    try:
        msg = await websocket.receive()
    except RuntimeError:  # starlette raises once the socket is already disconnected
        return "", "disconnect"
    msg_type = msg.get("type")
    if msg_type == "websocket.disconnect":
        return "", "disconnect"
    if msg_type == "websocket.receive":
        text = msg.get("text")
        if text is not None:
            return text, "text"
        return msg.get("bytes") or b"", "binary"
    return "", "disconnect"


async def _deny(
    websocket: WebSocket,
    status: int,
    code: str,
    message: str,
    retry_after: float = 0.0,
) -> None:
    """Reject a websocket handshake with a real HTTP status (429/400/401)."""
    headers = {"Retry-After": str(max(1, math.ceil(retry_after)))} if status == 429 else None
    try:
        await websocket.send_denial_response(
            JSONResponse(status_code=status, content=error(code, message), headers=headers)
        )
    except Exception:  # noqa: BLE001 - server without websocket denial support
        with suppress(Exception):
            await websocket.accept()
            await websocket.send_text(dumps(error(code, message)))
            await websocket.close(
                code=CLOSE_RATE_LIMITED
                if status == 429
                else (CLOSE_INVALID_CODE if status == 401 else CLOSE_BAD_REQUEST)
            )


async def _reject_client(websocket: WebSocket, code: str, message: str, close_code: int) -> None:
    await websocket.send_text(dumps(error(code, message)))
    with suppress(Exception):
        await websocket.close(code=close_code)
    log_event("client.rejected", reason=code)


def _client_ip(obj: Any, settings: Settings) -> str:
    """The client address, used **only** as an in-memory rate-limit key."""
    if settings.trust_proxy:
        forwarded = obj.headers.get("x-forwarded-for")
        if forwarded:
            return forwarded.split(",")[0].strip() or "unknown"
    client = getattr(obj, "client", None)
    host = getattr(client, "host", None) if client else None
    return host or "unknown"


def _wx_url_allowed(url: str, settings: Settings) -> bool:
    """`url` is an `https` page on `wx_allowed_hosts`, with no `#fragment`.

    The signature covers the exact string (WeChat hashes it verbatim), so the
    relay accepts only what it would sign anyway — never `http`, a userinfo
    host trick, or another origin riding on the app's ticket.
    """
    if not url or "#" in url or any(c.isspace() for c in url):
        return False
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    return (
        parts.scheme == "https"
        and port in (None, 443)
        and parts.username is None
        and parts.password is None
        and host in settings.wx_allowed_hosts
    )


def _keys_equal(expected: str, received: str) -> bool:
    """Constant-time compare that tolerates non-ASCII input (compare_digest on str does not)."""
    return hmac.compare_digest(expected.encode("utf-8"), received.encode("utf-8"))


def _iso(moment: datetime | None) -> str | None:
    if moment is None:  # no expiry (ttl <= 0)
        return None
    return moment.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _admin_404() -> PlainTextResponse:
    """Same body/status as an unmounted route: no hint that an admin page exists."""
    return PlainTextResponse("Not Found", status_code=404)


def _admin_bearer_token(request: Request) -> str | None:
    """Read the token from the `Authorization: Bearer` header only.

    Deliberately not `?token=`: query strings land in access logs, browser
    history and proxy caches, which is exactly what this dashboard must avoid.
    """
    header = request.headers.get("authorization") or ""
    scheme, _, value = header.partition(" ")
    if scheme.lower() != "bearer":
        return None
    token = value.strip()
    return token or None


def _admin_authorised(settings: Settings, request: Request) -> bool:
    if not settings.admin_token:
        return False
    presented = _admin_bearer_token(request)
    if presented is None:
        return False
    return hmac.compare_digest(settings.admin_token.encode("utf-8"), presented.encode("utf-8"))


def _pairing_active(registry: Registry) -> int | None:
    """Live pairing-code count when the backend can answer it cheaply.

    The in-memory registry knows its own table; a shared Redis backend would need
    a scan per poll, so it reports `null` instead of a guessed number.
    """
    counter = getattr(registry, "code_count", None)
    if not callable(counter):
        return None
    try:
        return int(counter())
    except Exception:  # noqa: BLE001 - stats must never 500 the dashboard
        return None


def _rate_limited(ctx: RelayContext, ip: str, kind: str) -> JSONResponse | None:
    allowed, retry_after = ctx.limiter.allow(ip)
    if allowed:
        return None
    ctx.metrics.error("rate_limited")
    log_event(
        "conn.rate_limited",
        level=logging.WARNING,
        kind=kind,
        retry_after=round(retry_after, 2),
    )
    return JSONResponse(
        status_code=429,
        content=error(E_RATE_LIMITED, "too many requests"),
        headers={"Retry-After": str(max(1, math.ceil(retry_after)))},
    )


async def _authorise_machine(ctx: RelayContext, machine: str, key: str) -> JSONResponse | None:
    """Shared machine-key check for the pairing endpoints. None means allowed."""
    known = await ctx.registry.machine_key(machine)
    if known is None:
        log_event(
            "pairing.rejected",
            level=logging.WARNING,
            machine=machine,
            reason=E_MACHINE_NOT_REGISTERED,
        )
        return JSONResponse(
            status_code=401,
            content=error(E_MACHINE_NOT_REGISTERED, "connect /v1/agent before pairing"),
        )
    if not _keys_equal(known, key):
        log_event(
            "pairing.rejected",
            level=logging.WARNING,
            machine=machine,
            reason=E_INVALID_KEY,
        )
        return JSONResponse(status_code=401, content=error(E_INVALID_KEY, "machine key mismatch"))
    return None


async def _fresh_legacy_code(ctx: RelayContext) -> str:
    """A 6-digit code whose hash is not already registered."""
    for _ in range(1000):
        candidate = random_legacy_code()
        if await ctx.registry.resolve_code(pairing_code_hash(candidate)) is None:
            return candidate
    raise RuntimeError("pairing code space exhausted")  # pragma: no cover


def _query_digest(websocket: WebSocket) -> str | None:
    """Resolve `?h=` / legacy `?code=` to a code hash, or None when malformed."""
    raw_hash = (websocket.query_params.get("h") or "").strip()
    if raw_hash:
        return raw_hash if is_pairing_code_hash(raw_hash) else None
    # Legacy `?code=` (§16 30-day compat): hashed locally, never stored. Accepts
    # the v1 6-digit code and a 10-char Crockford code pasted by an old client.
    code = (websocket.query_params.get("code") or "").strip()
    if not is_pairing_code_like(code):
        return None
    return pairing_code_hash(code)


def _is_client_token_shape(value: str) -> bool:
    """32 random bytes urlsafe (43 chars); the relay only ever sees the hash."""
    return 16 <= len(value) <= 128 and all(
        ch.isascii() and (ch.isalnum() or ch in "-_") for ch in value
    )


def is_pairing_code_like(value: str) -> bool:
    """True for a v1 6-digit code or a v1.3 10-char Crockford code (dash optional)."""
    canonical = normalize_pairing_code(value)
    if len(canonical) == 6:
        return all("0" <= char <= "9" for char in canonical)
    return len(canonical) == CODE_CHARS and all(char in CROCKFORD for char in canonical)


app = create_app()
