"""FastAPI application for nini-game-room (``nge.room/1``).

The gateway only routes room control and host-authoritative frames; it never
parses game rules. State lives in :class:`RoomRegistry` so the same rules are
reused by the offline :class:`LoopbackHub`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Callable
from contextlib import asynccontextmanager, suppress
from typing import Any

from fastapi import FastAPI, WebSocket
from fastapi.responses import JSONResponse

from nini_game_room import __version__
from nini_game_room.protocol import (
    ProtocolError,
    dumps,
    error_frame,
    validate_client_message,
)
from nini_game_room.ratelimit import SlidingWindowLimiter
from nini_game_room.room import Room, RoomError, RoomRegistry, SweepResult
from nini_game_room.settings import Settings

LOGGER = logging.getLogger("nini_game_room")


def create_app(
    settings: Settings | None = None,
    *,
    clock: Callable[[], float] = time.monotonic,
    registry: RoomRegistry | None = None,
) -> FastAPI:
    cfg = settings or Settings.from_env()
    reg = registry or RoomRegistry(
        reconnect_grace=cfg.reconnect_grace,
        room_ttl=cfg.room_ttl,
        max_rooms=cfg.max_rooms,
        max_relay_payload_bytes=cfg.max_relay_payload_bytes,
        clock=clock,
    )
    connections: dict[tuple[str, int], WebSocket] = {}
    owners: dict[WebSocket, tuple[str, int]] = {}
    started_at = clock()

    def now() -> float:
        return clock()

    async def send(ws: WebSocket, frame: dict[str, Any]) -> None:
        try:
            await ws.send_text(dumps(frame))
        except Exception:  # noqa: BLE001 - a dead socket is cleaned up on disconnect
            pass

    async def broadcast(
        room: Room,
        frame: dict[str, Any],
        *,
        exclude: int | None = None,
        code: str | None = None,
    ) -> None:
        room_code = code or room.code
        for (cc, seat_no), ws in list(connections.items()):
            if cc != room_code or (exclude is not None and seat_no == exclude):
                continue
            await send(ws, frame)

    async def send_to_seat(room_code: str, seat_no: int, frame: dict[str, Any]) -> bool:
        ws = connections.get((room_code, seat_no))
        if ws is None:
            return False
        await send(ws, frame)
        return True

    async def close_room_connections(room_code: str) -> None:
        for (cc, _seat_no), ws in list(connections.items()):
            if cc != room_code:
                continue
            owners.pop(ws, None)
            connections.pop((cc, _seat_no), None)
            with suppress(Exception):
                await ws.close(code=1000)

    async def sweep_and_notify() -> SweepResult:
        result = reg.sweep(now=now())
        for room, seat, reason in result.left:
            await broadcast(room, {"t": "room.left", "seat": seat.seat, "reason": reason})
            await broadcast(
                room,
                {"t": "room.state", "room": reg.room_view(room, now=now())},
            )
        for room, reason in result.closed:
            await broadcast(room, {"t": "room.closed", "reason": reason}, code=room.code)
            await close_room_connections(room.code)
        return result

    async def sweep_loop() -> None:
        grace = cfg.reconnect_grace
        interval = cfg.sweep_interval
        if grace > 0:
            interval = min(interval, max(0.01, grace / 4.0))
        interval = max(0.01, interval)
        while True:
            await asyncio.sleep(interval)
            try:
                await sweep_and_notify()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - keep the sweeper alive
                LOGGER.exception("sweep failed")

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        task = asyncio.create_task(sweep_loop())
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    app = FastAPI(title="nini-game-room", version=__version__, lifespan=lifespan)
    app.state.settings = cfg
    app.state.registry = reg

    @app.get("/health")
    async def health() -> dict[str, Any]:
        await sweep_and_notify()
        stats = reg.stats()
        return {
            "ok": True,
            "name": "nini-game-room",
            "version": __version__,
            "rooms": stats["rooms"],
            "players": stats["players"],
            "connected": stats["connected"],
            "uptimeSeconds": round(max(0.0, now() - started_at), 3),
        }

    @app.get("/v1/game/rooms/{code}")
    async def room_info(code: str) -> Any:
        await sweep_and_notify()
        try:
            room = reg.get(code, now=now())
        except RoomError as exc:
            return JSONResponse(
                status_code=404, content={"error": exc.code, "message": exc.message}
            )
        return reg.room_view(room, now=now())

    @app.websocket("/v1/game/ws")
    async def game_ws(ws: WebSocket) -> None:
        await ws.accept()
        limiter = SlidingWindowLimiter(cfg.rate_limit_messages, cfg.rate_limit_window, clock=clock)
        seat_key: tuple[str, int] | None = None
        was_current = True
        try:
            while True:
                event = await ws.receive()
                if event["type"] == "websocket.disconnect":
                    break
                text = event.get("text")
                if text is None:
                    await send(ws, error_frame("bad_message", "text frames only"))
                    continue
                if len(text.encode("utf-8")) > cfg.max_message_bytes:
                    await send(ws, error_frame("too_big", "frame exceeds max message bytes"))
                    with suppress(Exception):
                        await ws.close(code=1009)
                    break
                allowed, retry_after = limiter.allow()
                if not allowed:
                    await send(
                        ws,
                        error_frame("rate_limited", f"retry after {retry_after:.1f}s"),
                    )
                    with suppress(Exception):
                        await ws.close(code=1008)
                    break
                try:
                    parsed = json.loads(text)
                except (json.JSONDecodeError, ValueError):
                    await send(ws, error_frame("bad_message", "invalid JSON"))
                    continue
                try:
                    msg = validate_client_message(
                        parsed, max_relay_payload_bytes=cfg.max_relay_payload_bytes
                    )
                except ProtocolError as exc:
                    await send(ws, error_frame(exc.code, exc.message))
                    if exc.code == "bad_token":
                        with suppress(Exception):
                            await ws.close(code=1008)
                        break
                    continue

                await sweep_and_notify()
                try:
                    if seat_key is None:
                        seat_key = await handshake(ws, msg)
                        continue
                    await dispatch_seated(ws, seat_key, msg)
                    if msg["t"] == "room.leave":
                        break
                except RoomError as exc:
                    await send(ws, error_frame(exc.code, exc.message))
                    if exc.code in ("bad_token", "closed", "not_found"):
                        with suppress(Exception):
                            await ws.close(code=1008)
                        break
        except Exception:  # noqa: BLE001 - TestClient disconnect / socket teardown
            pass
        finally:
            if seat_key is not None:
                current = connections.get(seat_key)
                was_current = current is ws
                if was_current:
                    connections.pop(seat_key, None)
            owners.pop(ws, None)
        if seat_key is not None and was_current:
            try:
                await sweep_and_notify()
                outcome = reg.disconnect(seat_key[0], seat_key[1], now=now())
                if outcome is not None:
                    if outcome.paused:
                        await broadcast(
                            outcome.room,
                            {
                                "t": "room.paused",
                                "reason": "host_offline",
                                "graceSeconds": cfg.reconnect_grace,
                            },
                        )
                    else:
                        await broadcast(
                            outcome.room,
                            {"t": "room.state", "room": reg.room_view(outcome.room, now=now())},
                        )
            except Exception:  # noqa: BLE001 - teardown must not crash the server
                LOGGER.exception("disconnect handling failed")

    async def handshake(ws: WebSocket, msg: dict[str, Any]) -> tuple[str, int] | None:
        kind = msg["t"]
        if kind == "room.create":
            room, seat, created_host_token = reg.create(
                msg["packId"],
                msg["packVersion"],
                msg["mode"],
                msg["maxPlayers"],
                msg.get("name"),
                now=now(),
            )
            key = (room.code, seat.seat)
            connections[key] = ws
            owners[ws] = key
            await send(
                ws,
                {
                    "t": "room.created",
                    "code": room.code,
                    "seat": seat.seat,
                    "hostToken": created_host_token,
                    "seatToken": seat.seat_token,
                    "room": reg.room_view(room, now=now()),
                },
            )
            return key
        if kind == "room.join":
            room, seat, seat_token = reg.join(msg["code"], msg.get("name"), now=now())
            key = (room.code, seat.seat)
            connections[key] = ws
            owners[ws] = key
            await send(
                ws,
                {
                    "t": "room.joined",
                    "code": room.code,
                    "seat": seat.seat,
                    "seatToken": seat_token,
                    "room": reg.room_view(room, now=now()),
                },
            )
            await broadcast(
                room,
                {"t": "room.state", "room": reg.room_view(room, now=now())},
                exclude=seat.seat,
            )
            return key
        if kind == "room.reconnect":
            room, seat, resumed = reg.reconnect(msg["code"], msg["seatToken"], now=now())
            key = (room.code, seat.seat)
            old = connections.get(key)
            connections[key] = ws
            owners[ws] = key
            if old is not None and old is not ws:
                owners.pop(old, None)
                with suppress(Exception):
                    await old.close(code=4000)
            frame: dict[str, Any] = {
                "t": "room.reconnected",
                "code": room.code,
                "seat": seat.seat,
                "seatToken": seat.seat_token,
                "room": reg.room_view(room, now=now()),
            }
            if seat.seat == room.host_seat and seat.host_token is not None:
                frame["hostToken"] = seat.host_token
            await send(ws, frame)
            if resumed:
                await broadcast(room, {"t": "room.resumed"})
            await broadcast(
                room,
                {"t": "room.state", "room": reg.room_view(room, now=now())},
                exclude=seat.seat,
            )
            return key
        await send(
            ws,
            error_frame("bad_message", "first message must be room.create/join/reconnect"),
        )
        return None

    async def dispatch_seated(ws: WebSocket, key: tuple[str, int], msg: dict[str, Any]) -> None:
        code, seat_no = key
        kind = msg["t"]
        if kind in ("room.create", "room.join", "room.reconnect"):
            await send(ws, error_frame("bad_message", "already seated"))
            return
        if kind == "room.leave":
            outcome = reg.leave(code, seat_no, now=now())
            if outcome.closed_reason is not None:
                await broadcast(
                    outcome.room,
                    {"t": "room.closed", "reason": outcome.closed_reason},
                    code=outcome.room.code,
                )
                await close_room_connections(outcome.room.code)
            else:
                await broadcast(
                    outcome.room,
                    {"t": "room.left", "seat": seat_no, "reason": "left"},
                )
                await broadcast(
                    outcome.room,
                    {"t": "room.state", "room": reg.room_view(outcome.room, now=now())},
                )
            connections.pop(key, None)
            owners.pop(ws, None)
            with suppress(Exception):
                await ws.close(code=1000)
            return
        if kind == "room.start":
            room = reg.start(code, seat_no, now=now())
            await broadcast(room, {"t": "room.state", "room": reg.room_view(room, now=now())})
            return
        if kind == "room.relay":
            room, seat, target = reg.relay(
                code,
                seat_no,
                msg["kind"],
                msg["seq"],
                msg["tick"],
                msg["payload"],
                now=now(),
            )
            frame = {
                "t": "room.relay",
                "from": seat_no,
                "kind": msg["kind"],
                "seq": msg["seq"],
                "tick": msg["tick"],
                "payload": msg["payload"],
            }
            if target == "host":
                sent = await send_to_seat(room.code, room.host_seat, frame)
                if not sent:
                    raise RoomError("not_seated", "host is not connected")
            else:
                await broadcast(room, frame, exclude=seat_no)
            return
        if kind == "room.ping":
            await send(ws, {"t": "room.pong", "ts": msg["ts"]})
            return
        await send(ws, error_frame("bad_message", f"unhandled message: {kind}"))

    return app
