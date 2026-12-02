"""`GET /ws` — the main event channel (contract §4).

On connect the daemon sends `server.hello`, replays every event with
`seq > since` (up to `REPLAY_LIMIT`, otherwise `resync.required`), then streams
live events. Clients may send `{"type": "ping"}`, the REST-equivalent
`{"type": "prompt", "session": ..., "text": ...}` shortcut, or an
`{"type": "rpc", ...}` frame (contract §15) that is dispatched into this app's own
ASGI stack. A 30 s heartbeat keeps NAT mappings alive. A client that stops
reading is dropped, never awaited.

`serve_stream()` is the single implementation of that session: `/ws` calls it
with the real `WebSocket`, and the relay calls it with a `RelayChannel` that
speaks the same four methods (`send_json`, `send_text`, `receive_text`, `close`).
That is the whole trick behind "relay sessions are just `/ws` sessions" — there
is no second code path to keep in sync.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import time
from typing import Any, Protocol

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from nini_protocol import PROTOCOL_VERSION

from nini_service import __version__
from nini_service.bus import SlowSubscriber
from nini_service.errors import ApiError
from nini_service.models import envelope, iso, now
from nini_service.rpc import handle_rpc
from nini_service.stream import EventStream

router = APIRouter()


class SocketLike(Protocol):
    """The four socket methods a `/ws` session needs (real WS or relay channel)."""

    async def send_json(self, data: Any) -> None: ...

    async def send_text(self, data: str) -> None: ...

    async def receive_text(self) -> str: ...

    async def close(self, code: int = 1000, reason: str = "") -> None: ...


class SocketClosed(Exception):
    """The peer vanished while we were writing to it."""


class _Sender:
    """Single writer for a socket: nothing else calls `send_json`/`send_text`."""

    def __init__(self, websocket: SocketLike) -> None:
        self.websocket = websocket
        self.queue: asyncio.Queue[tuple[str, Any] | None] = asyncio.Queue()
        self.failure: BaseException | None = None
        self.task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        try:
            while True:
                item = await self.queue.get()
                if item is None:
                    return
                kind, payload = item
                if kind == "json":
                    await self.websocket.send_json(payload)
                else:
                    await self.websocket.send_text(payload)
        except Exception as exc:  # socket died; surface it to the supervisor
            self.failure = SocketClosed(str(exc) or exc.__class__.__name__)

    async def send(self, item: dict[str, Any]) -> None:
        if self.failure is not None:
            raise self.failure
        await self.queue.put(("json", item))

    async def send_text(self, text: str) -> None:
        if self.failure is not None:
            raise self.failure
        await self.queue.put(("text", text))

    async def stop(self) -> None:
        self.task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await self.task


def _hello(app_state: Any) -> dict[str, Any]:
    settings = app_state.settings
    return envelope(
        0,
        "server.hello",
        data={
            "server_id": settings.server_id(),
            "name": settings.name,
            "version": __version__,
            "protocol": PROTOCOL_VERSION,
            "workspace": str(settings.workspace),
        },
    )


@router.websocket("/ws")
async def ws_channel(websocket: WebSocket, since: int = 0) -> None:
    await websocket.accept()
    await serve_stream(websocket, websocket.app, since)


async def serve_stream(socket: SocketLike, app: Any, since: int = 0) -> None:
    """One event-stream session (contract §4/§15) over any `SocketLike`.

    Reached from `/ws` with a real websocket and from `relay.RelayClient` with a
    virtual channel, so relay clients get hello/replay/heartbeat/ping/prompt/rpc
    for free and by construction.
    """
    state = app.state
    stream: EventStream = state.stream
    sender = _Sender(socket)
    since = max(0, since)
    try:
        await sender.send(_hello(state))
        # `replay` returns a single `resync.required` when the backlog is too big,
        # in which case the client rebuilds from /snapshot and reconnects.
        for event in await stream.replay(since, stream.replay_limit):
            await sender.send(event)
        await _supervise(socket, app, sender)
    except SlowSubscriber:
        with contextlib.suppress(Exception):
            await socket.close(code=1011, reason="client too slow")
    except (WebSocketDisconnect, RuntimeError, SocketClosed):
        pass
    finally:
        await sender.stop()


async def _supervise(socket: SocketLike, app: Any, sender: _Sender) -> None:
    tasks = {
        asyncio.create_task(_forward(sender, app.state.stream)),
        asyncio.create_task(_receive(socket, app, sender)),
        asyncio.create_task(_heartbeat(app.state, sender)),
    }
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            exception = task.exception()
            if exception is not None:
                raise exception
    finally:
        for task in tasks:
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.gather(*tasks, return_exceptions=True)


async def _forward(sender: _Sender, stream: EventStream) -> None:
    async for event in stream.subscribe():
        await sender.send(event)


async def _heartbeat(state: Any, sender: _Sender) -> None:
    interval = float(state.settings.heartbeat_s or 30.0)
    while True:
        await asyncio.sleep(interval)
        started = state.started_at or time.monotonic()
        await sender.send(
            envelope(
                state.stream.seq,
                "server.heartbeat",
                data={"uptime_s": int(time.monotonic() - started)},
                ephemeral=True,
            )
        )


async def _receive(socket: SocketLike, app: Any, sender: _Sender) -> None:
    state = app.state
    while True:
        raw = await socket.receive_text()
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            await _error(sender, state, "bad_request", "frame is not valid JSON")
            continue
        if not isinstance(payload, dict):
            await _error(sender, state, "bad_request", "frame must be a JSON object")
            continue
        kind = payload.get("type")
        if kind == "ping":
            await sender.send({"type": "pong", "seq": state.stream.seq})
        elif kind == "prompt":
            await _prompt(payload, state, sender)
        elif kind == "rpc":
            # Contract §15: the same app, the same auth, no loopback socket.
            await sender.send(await handle_rpc(app, payload))
        else:
            await _error(sender, state, "unsupported", f"unknown frame type {kind!r}")


async def _prompt(payload: dict[str, Any], state: Any, sender: _Sender) -> None:
    session = payload.get("session") or payload.get("session_id")
    text = payload.get("text") or ""
    if not session:
        await _error(sender, state, "bad_request", "prompt needs a session")
        return
    try:
        message_id = await state.runtime.prompt(session, text, payload.get("attachments"))
    except (LookupError, KeyError):
        await _error(sender, state, "not_found", f"unknown session {session}")
        return
    except ApiError as exc:
        await _error(sender, state, exc.code, exc.message)
        return
    await sender.send(
        {
            "v": 1,
            "seq": state.stream.seq,
            "ts": iso(now()),
            "type": "ack",
            "session": session,
            "data": {"message_id": message_id},
        }
    )


async def _error(sender: _Sender, state: Any, code: str, message: str) -> None:
    await sender.send(
        envelope(
            state.stream.seq,
            "error",
            data={"code": code, "message": message},
            ephemeral=True,
        )
    )


# --------------------------------------------------------------------- pty channel
@router.websocket("/api/pty/{pty_id}")
async def pty_channel(websocket: WebSocket, pty_id: str) -> None:
    state = websocket.app.state
    manager = state.pty
    await websocket.accept()
    handle = manager.get(pty_id)
    if handle is None:
        await websocket.send_json(
            {"type": "error", "code": "not_found", "message": f"unknown pty {pty_id}"}
        )
        await websocket.close(code=4404)
        return

    sender = _Sender(websocket)
    queue = manager.attach(handle)
    tasks = {
        asyncio.create_task(_pty_output(sender, handle, queue)),
        asyncio.create_task(_pty_input(websocket, manager, handle, sender)),
    }
    try:
        snapshot = handle.snapshot()
        if snapshot:
            await sender.send_text(snapshot)
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            exception = task.exception()
            if exception is not None and not isinstance(exception, WebSocketDisconnect):
                raise exception
    except (WebSocketDisconnect, RuntimeError, SocketClosed):
        pass
    finally:
        manager.detach(handle, queue)
        for task in tasks:
            task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await asyncio.gather(*tasks, return_exceptions=True)
        await sender.stop()
        with contextlib.suppress(Exception):
            await websocket.close()


async def _pty_output(sender: _Sender, handle: Any, queue: asyncio.Queue[str | None]) -> None:
    while True:
        chunk = await queue.get()
        if chunk is None:
            await sender.send({"type": "pty.exit", "code": handle.exit_code})
            return
        await sender.send_text(chunk)


async def _pty_input(websocket: WebSocket, manager: Any, handle: Any, sender: _Sender) -> None:
    while True:
        text = await websocket.receive_text()
        control = _parse_control(text)
        if control is not None:
            kind, payload = control
            if kind == "resize":
                manager.resize(handle, payload["cols"], payload["rows"])
                continue
            if kind == "ping":
                await sender.send({"type": "pong"})
                continue
        await manager.write(handle, text)


def _parse_control(text: str) -> tuple[str, dict[str, int]] | None:
    stripped = text.strip()
    if not stripped.startswith("{"):
        return None
    try:
        payload = json.loads(stripped)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, dict):
        return None
    if isinstance(payload.get("resize"), dict):
        resize = payload["resize"]
        return (
            "resize",
            {"cols": int(resize.get("cols", 80)), "rows": int(resize.get("rows", 24))},
        )
    if payload.get("type") == "ping":
        return ("ping", {})
    return None
