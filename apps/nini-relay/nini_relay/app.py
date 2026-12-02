"""FastAPI application for nini-relay.

Responsibilities, in order of importance:

1. Keep the machine (service daemon) side reachable through NAT by accepting an
   outbound `/v1/agent` websocket.
2. Let a client in with a short-lived 6-digit pairing code (`/v1/client`).
3. Pump opaque frames both ways, assign channel ids, clean up on disconnect.
4. Never look inside a payload, never persist, never hold business state.

Read this file top-down: `create_app` wires storage/settings, then the HTTP
pairing endpoint, then the two websocket handlers, then the small helpers that
implement channel and machine teardown. The exact frame order is documented in
`apps/nini-relay/README.md`.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import math
import time
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from fastapi import FastAPI, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette.websockets import WebSocketDisconnect

from nini_relay import __version__
from nini_relay.logging_ import LOGGER_NAME, configure_logging, log_event
from nini_relay.protocol import (
    CLOSE_BAD_REQUEST,
    CLOSE_HEARTBEAT_TIMEOUT,
    CLOSE_INVALID_CODE,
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
    E_MACHINE_NOT_REGISTERED,
    E_MACHINE_OFFLINE,
    E_MACHINE_REPLACED,
    E_RATE_LIMITED,
    E_UNKNOWN_TYPE,
    E_UNSUPPORTED_BINARY,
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
    is_pairing_code,
)
from nini_relay.ratelimit import SlidingWindowLimiter
from nini_relay.registry import (
    AgentConn,
    Channel,
    InMemoryRegistry,
    PairingCodeTaken,
    Registry,
)
from nini_relay.settings import Settings

_SAFE_CODE_HASH_LEN = 8


@dataclass(slots=True)
class RelayContext:
    settings: Settings
    registry: Registry
    limiter: SlidingWindowLimiter


class PairingRequest(BaseModel):
    machine: str = Field(min_length=1, max_length=128)
    key: str = Field(min_length=1, max_length=512)
    code: str | None = Field(default=None, pattern=r"^[0-9]{6}$")
    ttl: float | None = Field(default=None, gt=0, le=3600)


def create_app(settings: Settings | None = None, registry: Registry | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    if not logging.getLogger(LOGGER_NAME).handlers:
        configure_logging(settings.log_level)

    ctx = RelayContext(
        settings=settings,
        registry=registry or InMemoryRegistry(),
        limiter=SlidingWindowLimiter(settings.rate_limit_per_min, settings.rate_limit_window),
    )

    app = FastAPI(title="nini-relay", version=__version__)
    app.state.ctx = ctx
    app.state.settings = settings
    app.state.registry = ctx.registry
    app.state.limiter = ctx.limiter

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=400,
            content=error(E_BAD_REQUEST, "invalid request", detail=str(exc.errors()[:1])),
        )

    # -- health ------------------------------------------------------------
    @app.get("/health")
    async def health() -> dict[str, Any]:
        ctx.registry.purge_expired_codes()
        machines, clients = ctx.registry.counts()
        return {
            "ok": True,
            "name": "nini-relay",
            "version": __version__,
            "machines": machines,
            "clients": clients,
        }

    # -- pairing (machine side, HTTP) --------------------------------------
    @app.post("/v1/pairing")
    async def create_pairing(payload: PairingRequest, request: Request) -> JSONResponse:
        ip = _client_ip(request, settings)
        allowed, retry_after = ctx.limiter.allow(ip)
        if not allowed:
            log_event(
                "conn.rate_limited",
                level=logging.WARNING,
                kind="pairing",
                ip=ip,
                retry_after=round(retry_after, 2),
            )
            return JSONResponse(
                status_code=429,
                content=error(E_RATE_LIMITED, "too many requests"),
                headers={"Retry-After": str(max(1, math.ceil(retry_after)))},
            )

        known = ctx.registry.machine_key(payload.machine)
        if known is None:
            log_event(
                "pairing.rejected",
                level=logging.WARNING,
                machine=payload.machine,
                ip=ip,
                reason=E_MACHINE_NOT_REGISTERED,
            )
            return JSONResponse(
                status_code=401,
                content=error(E_MACHINE_NOT_REGISTERED, "connect /v1/agent before pairing"),
            )
        if not _keys_equal(known, payload.key):
            log_event(
                "pairing.rejected",
                level=logging.WARNING,
                machine=payload.machine,
                ip=ip,
                reason=E_INVALID_KEY,
            )
            return JSONResponse(
                status_code=401, content=error(E_INVALID_KEY, "machine key mismatch")
            )

        ttl = min(payload.ttl or settings.pairing_ttl, settings.max_pairing_ttl)
        try:
            entry = ctx.registry.issue_pairing_code(payload.machine, ttl, payload.code)
        except PairingCodeTaken:
            return JSONResponse(status_code=409, content=error(E_CODE_TAKEN, "code already in use"))

        log_event(
            "pairing.issued",
            machine=payload.machine,
            ip=ip,
            ttl_s=ttl,
            code_hash=_hash_code(entry.code),
        )
        return JSONResponse(
            {"code": entry.code, "expires_at": _iso(entry.expires_at)},
            headers={"Cache-Control": "no-store"},
        )

    # -- machine (service daemon) side -------------------------------------
    @app.websocket("/v1/agent")
    async def agent_endpoint(websocket: WebSocket) -> None:
        ip = _client_ip(websocket, settings)
        allowed, retry_after = ctx.limiter.allow(ip)
        if not allowed:
            log_event(
                "conn.rate_limited",
                level=logging.WARNING,
                kind="agent",
                ip=ip,
                retry_after=round(retry_after, 2),
            )
            await _deny(websocket, 429, E_RATE_LIMITED, "too many connections", retry_after)
            return

        machine = (websocket.query_params.get("machine") or "").strip()
        key = websocket.query_params.get("key") or ""
        if not machine or not key or len(machine) > 128 or len(key) > 512:
            await _deny(websocket, 400, E_BAD_REQUEST, "machine and key are required")
            return

        known = ctx.registry.machine_key(machine)
        if known is not None and not _keys_equal(known, key):
            log_event(
                "machine.rejected",
                level=logging.WARNING,
                machine=machine,
                ip=ip,
                reason=E_INVALID_KEY,
            )
            await _deny(websocket, 401, E_INVALID_KEY, "machine key mismatch")
            return

        await websocket.accept()
        conn = AgentConn(
            machine_id=machine,
            key=key,
            ws=websocket,
            conn_id="",
            ip=ip,
            connected_at=datetime.now(UTC),
        )
        replaced = ctx.registry.bind_agent(conn)
        if replaced is not None:
            log_event(
                "machine.replaced", machine=machine, old=replaced.conn_id, new=conn.conn_id, ip=ip
            )
            await _kick_replaced(ctx, replaced)

        await conn.send({"t": T_READY, "machine": machine, "v": 1})
        log_event("machine.connected", machine=machine, conn=conn.conn_id, ip=ip)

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
            await _shutdown_agent(ctx, conn, reason)

    # -- client side -------------------------------------------------------
    @app.websocket("/v1/client")
    async def client_endpoint(websocket: WebSocket) -> None:
        ip = _client_ip(websocket, settings)
        allowed, retry_after = ctx.limiter.allow(ip)
        if not allowed:
            log_event(
                "conn.rate_limited",
                level=logging.WARNING,
                kind="client",
                ip=ip,
                retry_after=round(retry_after, 2),
            )
            await _deny(websocket, 429, E_RATE_LIMITED, "too many connections", retry_after)
            return

        code = (websocket.query_params.get("code") or "").strip()
        await websocket.accept()

        if not is_pairing_code(code):
            await _reject_client(
                websocket, ip, E_INVALID_CODE, "pairing code is 6 digits", CLOSE_INVALID_CODE
            )
            return

        machine_id = ctx.registry.resolve_code(code)
        if machine_id is None:
            await _reject_client(
                websocket, ip, E_INVALID_CODE, "unknown or expired code", CLOSE_INVALID_CODE
            )
            return

        agent = ctx.registry.get_agent(machine_id)
        if agent is None:
            await _reject_client(
                websocket, ip, E_MACHINE_OFFLINE, "machine is not connected", CLOSE_MACHINE_OFFLINE
            )
            return

        channel = ctx.registry.open_channel(agent, websocket, ip)
        log_event("channel.opened", machine=machine_id, ch=channel.ch, client=ip)

        routed = await channel.send({"t": T_ROUTE, "machine": machine_id, "ch": channel.ch})
        opened = routed and await agent.send({"t": T_OPEN, "ch": channel.ch, "peer": ip})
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
            await _drop_channel(
                ctx.registry,
                channel,
                reason=reason,
                notify_agent=True,
                notify_client=True,
                client_error=E_FRAME_TOO_BIG if reason == "oversize" else None,
                client_close=CLOSE_TOO_BIG if reason == "oversize" else CLOSE_NORMAL,
            )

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
            await conn.send(error(E_UNSUPPORTED_BINARY, "relay frames must be JSON text"))
            return "binary_frame"
        text: str = raw  # type: ignore[assignment]
        size = len(text.encode("utf-8"))
        if size > settings.max_message_bytes:
            log_event(
                "frame.oversize",
                level=logging.WARNING,
                machine=conn.machine_id,
                conn=conn.conn_id,
                direction="agent",
                size=size,
                limit=settings.max_message_bytes,
            )
            return "oversize"

        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            await conn.send(error(E_BAD_FRAME, "frame must be JSON"))
            continue
        if not isinstance(msg, dict):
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
            await conn.send(error(E_UNKNOWN_TYPE, f"unexpected frame type {kind_!r}"))


async def _agent_frame(ctx: RelayContext, conn: AgentConn, msg: dict[str, Any]) -> str | None:
    ch = msg.get("ch")
    channel = conn.channels.get(ch) if isinstance(ch, str) else None
    if channel is None:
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
        await conn.send(error(E_BAD_PAYLOAD, "payload must be base64", ch=channel.ch))
        return None
    if len(payload) > ctx.settings.max_payload_bytes:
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
            await channel.send(
                error(E_UNSUPPORTED_BINARY, "relay frames must be JSON text", ch=channel.ch)
            )
            return "binary_frame"
        text: str = raw  # type: ignore[assignment]
        size = len(text.encode("utf-8"))
        if size > settings.max_message_bytes:
            log_event(
                "frame.oversize",
                level=logging.WARNING,
                machine=channel.machine_id,
                ch=channel.ch,
                direction="client",
                size=size,
                limit=settings.max_message_bytes,
            )
            return "oversize"

        try:
            msg = json.loads(text)
        except json.JSONDecodeError:
            await channel.send(error(E_BAD_FRAME, "frame must be JSON", ch=channel.ch))
            continue
        if not isinstance(msg, dict):
            await channel.send(error(E_BAD_FRAME, "frame must be a JSON object", ch=channel.ch))
            continue

        kind_ = msg.get("t")
        if kind_ == T_PONG:
            continue
        if kind_ == T_PING:
            await channel.send({"t": T_PONG})
        elif kind_ == T_FRAME:
            if msg.get("ch") != channel.ch:
                await channel.send(
                    error(E_BAD_CHANNEL, f"this client is ch={channel.ch}", ch=channel.ch)
                )
                continue
            try:
                payload = decode_payload(msg.get("payload"))
            except PayloadError:
                await channel.send(error(E_BAD_PAYLOAD, "payload must be base64", ch=channel.ch))
                continue
            if len(payload) > settings.max_payload_bytes:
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
            if not await _forward_to_machine(ctx.registry, channel, payload):
                return "machine_gone"
        elif kind_ == T_CLOSE:
            return "client_close"
        else:
            await channel.send(
                error(E_UNKNOWN_TYPE, f"unexpected frame type {kind_!r}", ch=channel.ch)
            )


async def _forward_to_machine(registry: Registry, channel: Channel, payload: bytes) -> bool:
    agent = channel.agent
    if agent is None or agent.closed or not await agent.send(frame(channel.ch, payload)):
        await _drop_channel(
            registry,
            channel,
            reason="machine_gone",
            notify_agent=False,
            notify_client=True,
            client_error=E_MACHINE_OFFLINE,
            client_close=CLOSE_MACHINE_GONE,
        )
        return False
    channel.frames_c2m += 1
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
        client=channel.client_ip,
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


async def _reject_client(
    websocket: WebSocket, ip: str, code: str, message: str, close_code: int
) -> None:
    await websocket.send_text(dumps(error(code, message)))
    with suppress(Exception):
        await websocket.close(code=close_code)
    log_event("client.rejected", ip=ip, reason=code)


def _client_ip(obj: Any, settings: Settings) -> str:
    if settings.trust_proxy:
        forwarded = obj.headers.get("x-forwarded-for")
        if forwarded:
            return forwarded.split(",")[0].strip() or "unknown"
    client = getattr(obj, "client", None)
    host = getattr(client, "host", None) if client else None
    return host or "unknown"


def _keys_equal(expected: str, received: str) -> bool:
    """Constant-time compare that tolerates non-ASCII input (compare_digest on str does not)."""
    return hmac.compare_digest(expected.encode("utf-8"), received.encode("utf-8"))


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _hash_code(code: str) -> str:
    return hashlib.sha256(code.encode("utf-8")).hexdigest()[:_SAFE_CODE_HASH_LEN]


app = create_app()
