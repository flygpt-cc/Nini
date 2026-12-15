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

Contract §18: PTY control frames (`pty.open` / `pty.input` / `pty.resize` /
`pty.close`) are handled by `PtyBridge` on this same socket. A relayed client
therefore gets a terminal without a second channel, while output and exit keep
flowing over the durable event stream as `pty.data` / `pty.exit`.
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
from nini_service import usage as usage_mod
from nini_service.approvals import gate_decision, tools_decision
from nini_service.bus import SlowSubscriber
from nini_service.errors import ApiError
from nini_service.guest_policy import (
    actor_from_socket,
    is_guest,
    is_host_access,
    record_denial,
    resolve_actor,
)
from nini_service.models import envelope, iso, now
from nini_service.redaction import sanitize_text
from nini_service.routes import call_prompt, message_author
from nini_service.rpc import ASK_MESSAGE, ASK_MESSAGE_EN, handle_rpc
from nini_service.scope import SessionScope
from nini_service.stream import EventStream
from nini_service.watcher import stats_of

router = APIRouter()

# Contract §18: PTY control rides the same WS as the event stream (so relay works).
PTY_FRAME_TYPES = frozenset({"pty.open", "pty.input", "pty.resize", "pty.close"})
PTY_MAX_SESSIONS = 4
PTY_MAX_FRAME_BYTES = 32 * 1024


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
    data: dict[str, Any] = {
        "server_id": settings.server_id(),
        "name": settings.name,
        "version": __version__,
        "protocol": PROTOCOL_VERSION,
        "workspace": str(settings.workspace),
    }
    # Machine identity, same value as `/api/info.user_id` (docs/IDENTITY.md).
    identity = getattr(app_state, "identity", None)
    if identity is not None:
        data["user_id"] = identity.user_id
    # `/api/info` is not the only way clients learn the model: the mobile app
    # boots from `server.hello`, so mirror the three additive fields here.
    runtime = getattr(app_state, "runtime", None)
    info = getattr(runtime, "info", None)
    if callable(info):
        try:
            state = info() or {}
        except Exception:  # noqa: BLE001 - hello must never fail
            state = {}
        for key in ("model", "model_source", "provider_id"):
            data[key] = state.get(key)
    return envelope(0, "server.hello", data=data)


@router.websocket("/ws")
async def ws_channel(websocket: WebSocket, since: int = 0) -> None:
    await websocket.accept()
    await serve_stream(websocket, websocket.app, since)


async def serve_stream(
    socket: SocketLike, app: Any, since: int = 0, actor: dict[str, Any] | None = None
) -> None:
    """One event-stream session (contract §4/§15) over any `SocketLike`.

    Reached from `/ws` with a real websocket and from `relay.RelayClient` with a
    virtual channel, so relay clients get hello/replay/heartbeat/ping/prompt/rpc
    for free and by construction. Contract §43: the transport marks itself as a
    guest (`RelayChannel` / `SecureChannel`); that marker — never a peer address
    — is what decides the `actor` used by every write path below.
    """
    state = app.state
    if actor is None:
        actor = actor_from_socket(socket)
    # T824: the actor carries the role of the user that holds its code, resolved
    # once here and refreshed per RPC call in `handle_rpc`.
    actor = resolve_actor(state, actor)
    stream: EventStream = state.stream
    sender = _Sender(socket)
    # Contract §18: every PTY opened on this socket belongs to this connection
    # and dies with it, whether it is a direct `/ws` or a relayed channel.
    ptys = PtyBridge(state, sender, actor)
    # T803: one scope for the whole connection. It is handed to the event
    # forwarder, so **replay and live events are filtered by the same rule** —
    # a `resync.required` (or a reconnect with `?since=`) rebuilds from the
    # scoped REST reads and then streams through this same filter again. The
    # `pty_ids` probe is what lets a guest's own terminal through without
    # handing it the host's shell output (`pty.*` carries no session).
    scope = SessionScope(state, actor, pty_ids=lambda: set(ptys.owned))
    since = max(0, since)
    try:
        await sender.send(_hello(state))
        # `follow` replays and subscribes in one bus critical section (a single
        # `resync.required` when the backlog is too big, in which case the client
        # rebuilds from /snapshot and reconnects) and then streams live events.
        await _supervise(socket, app, sender, ptys, since, stream.replay_limit, actor, scope)
    except SlowSubscriber:
        with contextlib.suppress(Exception):
            await socket.close(code=1011, reason="client too slow")
    except (WebSocketDisconnect, RuntimeError, SocketClosed):
        pass
    finally:
        with contextlib.suppress(Exception):
            await ptys.close_all()
        await sender.stop()


async def _supervise(
    socket: SocketLike,
    app: Any,
    sender: _Sender,
    ptys: PtyBridge,
    since: int = 0,
    replay_limit: int | None = None,
    actor: dict[str, Any] | None = None,
    scope: SessionScope | None = None,
) -> None:
    tasks = {
        asyncio.create_task(_forward(sender, app.state.stream, since, replay_limit, scope)),
        asyncio.create_task(_receive(socket, app, sender, ptys, actor, scope)),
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


async def _forward(
    sender: _Sender,
    stream: EventStream,
    since: int = 0,
    replay_limit: int | None = None,
    scope: SessionScope | None = None,
) -> None:
    """Forward the (replayed + live) stream, filtered by the actor's scope.

    T803: the filter sits **inside** the one loop that yields both the replay and
    the live tail, so there is no second code path that could forget it after a
    `resync.required`, and no ordering change: a dropped event simply never
    reaches the socket, and `seq` stays monotonic (the client's `since` cursor
    keeps working).
    """
    async for event in stream.follow(since, replay_limit):
        if scope is not None:
            # T1136/T1143/T1144: one shaping point — drop what this connection
            # may not see, add the service-derived `host_only`, and redact the
            # guest copy of an approval event (the bus keeps the host's copy).
            shaped = await scope.prepare(event)
            if shaped is None:
                continue
            event = shaped
        await sender.send(event)


async def _heartbeat(state: Any, sender: _Sender) -> None:
    """30 s NAT keepalive, plus one extra beat when a file-event burst goes quiet.

    The extra beat is what makes dropped `file.changed` visible without waiting for
    the periodic timer: `file_events_dropped` is a cumulative count carried as an
    additive field on `server.heartbeat` (contract §7), never a new event type and
    never a persisted event.
    """
    interval = float(state.settings.heartbeat_s or 30.0)
    stats = stats_of(state.stream)
    loop = asyncio.get_running_loop()
    seen_burst = stats.burst_serial if stats is not None else 0
    next_tick = loop.time() + interval
    while True:
        timeout = max(0.0, next_tick - loop.time())
        if stats is not None and stats.burst_serial != seen_burst:
            timeout = 0.0  # a drop burst just ended: report it now
        if timeout > 0.0:
            if stats is not None:
                # Snapshot the current signal: `finish_burst` swaps in a fresh
                # event per burst, so this one wakes exactly once.
                event = stats.burst_event
                try:
                    await asyncio.wait_for(event.wait(), timeout)
                except TimeoutError:
                    pass
            else:
                await asyncio.sleep(timeout)
        await sender.send(
            envelope(
                state.stream.seq,
                "server.heartbeat",
                data=heartbeat_data(state),
                ephemeral=True,
            )
        )
        if stats is not None:
            seen_burst = stats.burst_serial
        if loop.time() >= next_tick:
            next_tick = loop.time() + interval


def heartbeat_data(state: Any) -> dict[str, Any]:
    """`server.heartbeat` payload; `file_events_dropped` only when non-zero."""
    started = state.started_at or time.monotonic()
    data: dict[str, Any] = {"uptime_s": int(time.monotonic() - started)}
    stats = stats_of(state.stream)
    if stats is not None and stats.dropped_total:
        data["file_events_dropped"] = stats.dropped_total
    return data


async def _receive(
    socket: SocketLike,
    app: Any,
    sender: _Sender,
    ptys: PtyBridge,
    actor: dict[str, Any] | None = None,
    scope: SessionScope | None = None,
) -> None:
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
            await _prompt(payload, app, sender, actor, scope)
        elif kind in PTY_FRAME_TYPES:
            await ptys.handle(payload)
        elif kind == "rpc":
            # Contract §15: the same app, the same auth, no loopback socket.
            await sender.send(await handle_rpc(app, payload, actor))
        else:
            await _error(sender, state, "unsupported", f"unknown frame type {kind!r}")


async def _prompt(
    payload: dict[str, Any],
    app: Any,
    sender: _Sender,
    actor: dict[str, Any] | None = None,
    scope: SessionScope | None = None,
) -> None:
    state = app.state
    if is_guest(actor) and not is_host_access(actor):
        decision = state.guest_policy.state("sessions.prompt", actor.get("code_id"))
        if decision == "ask":
            # T804: an `ask` bit becomes a host-only approval; only a grant the
            # host already handed back lets this frame through.
            session_id = payload.get("session") or payload.get("session_id")
            decision, approval_id = await gate_decision(
                state,
                actor,
                "sessions.prompt",
                session=session_id if isinstance(session_id, str) else None,
                method="prompt",
                path=f"/api/sessions/{session_id}/prompt" if session_id else None,
            )
            if decision != "allow":
                record_denial(state, actor, "sessions.prompt", decision, method="prompt")
                await _guest_forbidden(sender, "sessions.prompt", decision, approval_id=approval_id)
                return
        elif decision != "allow":
            record_denial(state, actor, "sessions.prompt", decision, method="prompt")
            await _guest_forbidden(sender, "sessions.prompt", decision)
            return
    session = payload.get("session") or payload.get("session_id")
    text = payload.get("text") or ""
    raw_key = payload.get("client_request_id")
    # A malformed key is "no key" on the socket path: a bad frame must never
    # take the whole event stream down.
    client_request_id = raw_key if isinstance(raw_key, str) else None
    if not session:
        await _error(sender, state, "bad_request", "prompt needs a session")
        return
    # T803: the WS shortcut is a prompt route too, so it answers the same 404 an
    # out-of-scope session gets from `POST /api/sessions/{id}/prompt` — otherwise
    # the socket would be the one way to talk to somebody else's conversation.
    if scope is not None and not await scope.may_see(str(session)):
        await _error(sender, state, "not_found", f"unknown session {session}")
        return
    # T1141: the socket is a prompt door, so the tool gate has to be here too —
    # a bit enforced on only one door is not enforced. Same visibility order as
    # REST (404 first, then the 403), shared `tools_decision`, no second rule.
    if is_guest(actor) and not is_host_access(actor):
        decision, approval_id = await tools_decision(
            state,
            actor,
            str(session),
            method="prompt",
            path=f"/api/sessions/{session}/prompt",
        )
        if decision != "allow":
            record_denial(state, actor, "agents.tools", decision, method="prompt")
            await _guest_forbidden(
                sender,
                "agents.tools",
                decision,
                approval_id=approval_id,
                code="agent_tools_denied",
            )
            return
    # T825 (contract §43.9.8): the WS shortcut shares the exact quota judgement
    # with REST — one function, so the socket cannot be the door that bypasses it.
    refusal = await usage_mod.prompt_quota_refusal(state, actor)
    if refusal is not None:
        await sender.send(
            envelope(
                state.stream.seq,
                "error",
                data=refusal.body(),
                ephemeral=True,
            )
        )
        return
    try:
        # Same retry semantics as REST: the WS shortcut is a convenience for the
        # REST prompt, so it honours `client_request_id` identically.
        message_id = await call_prompt(
            state.runtime,
            session,
            text,
            payload.get("attachments"),
            client_request_id,
            # T816: the socket shortcut stamps the same identity the REST route
            # does — one implementation (`routes.message_author`), so a guest
            # cannot be attributed differently depending on which door it used.
            author=message_author(state, actor),
        )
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


async def _guest_forbidden(
    sender: _Sender,
    capability: str,
    decision: str,
    *,
    approval_id: str | None = None,
    code: str = "guest_forbidden",
) -> None:
    """Contract §43: a guest tried something the host's policy does not allow.

    Shape is the card's `{"type":"error","code":"guest_forbidden",
    "capability":...}`; `reason` only appears for the `ask` case, which T804
    routes into a host-only approval and names by `approval_id`. `code` is what
    a refusal names a *specific* gate by (T1141: `agent_tools_denied`), so a
    client never has to infer the reason from the capability name alone.
    """
    frame: dict[str, Any] = {
        "type": "error",
        "code": code,
        "capability": sanitize_text(capability) if isinstance(capability, str) else capability,
    }
    if decision == "ask":
        # T1029: an ask is not a failure — it unlocks the visitor's next try.
        frame["reason"] = "ask"
        frame["message"] = ASK_MESSAGE
        frame["message_en"] = ASK_MESSAGE_EN
    if approval_id is not None:
        frame["approval_id"] = approval_id
    await sender.send(frame)


# ------------------------------------------------------------------ pty over ws
class PtyBridge:
    """`pty.*` control frames on the event-stream socket (contract §18).

    The service treats the WS as the PTY *control* channel only: output and the
    child's exit keep flowing through the durable event stream as `pty.data` /
    `pty.exit` (both carry `pty_id`), so a relay client that already streams
    events needs no second socket. `id` is the client's own handle; several may
    live side by side, up to `PTY_MAX_SESSIONS` per socket.
    """

    def __init__(self, state: Any, sender: _Sender, actor: dict[str, Any] | None = None) -> None:
        self.state = state
        self.sender = sender
        self.manager = state.pty
        # Contract §43: `None` keeps the historical "host" behaviour for a direct
        # `/ws`; a relayed channel carries `{"kind": "guest", ...}`.
        self.actor = actor or {"kind": "host", "code_id": None, "channel": None}
        # client handle -> pty_id (the wire name the event stream uses)
        self.sessions: dict[str, str] = {}
        # Every pty_id this socket ever opened. T803's event filter needs it:
        # `pty.exit` is published while the handle is being closed, so a lookup
        # in `sessions` alone would already have forgotten the id by the time
        # the frame reaches the sender.
        self.owned: set[str] = set()

    # ---------------------------------------------------------------- dispatch
    async def handle(self, payload: dict[str, Any]) -> None:
        kind = payload.get("type")
        # The interactive shell is the most dangerous bit on this layer (it is
        # equivalent to ssh-ing into the host). A guest never reaches `_open`
        # unless the host explicitly set `pty.open` to `allow`.
        if is_guest(self.actor) and not is_host_access(self.actor):
            decision = self.state.guest_policy.state("pty.open", self.actor.get("code_id"))
            if decision == "ask":
                decision, approval_id = await gate_decision(
                    self.state,
                    self.actor,
                    "pty.open",
                    method=kind,
                    path="/api/pty",
                )
                if decision != "allow":
                    record_denial(self.state, self.actor, "pty.open", decision, method=kind)
                    await self._guest_forbidden(payload.get("id"), decision, approval_id)
                    return
            elif decision != "allow":
                record_denial(self.state, self.actor, "pty.open", decision, method=kind)
                await self._guest_forbidden(payload.get("id"), decision)
                return
        try:
            if kind == "pty.open":
                await self._open(payload)
            elif kind == "pty.input":
                await self._input(payload)
            elif kind == "pty.resize":
                await self._resize(payload)
            elif kind == "pty.close":
                await self._close(payload)
        except ApiError as exc:
            await self._error(exc.code, exc.message, payload.get("id"), extra=exc.extra)
        except OSError as exc:
            # A dead fd must never take the event stream down with it.
            await self._error("pty_failed", str(exc) or "pty io failed", payload.get("id"))

    async def close_all(self) -> None:
        """Contract §18: a dropped connection must not leak shell processes.

        Runs in the handler's `finally`, i.e. potentially *while* that handler
        is being cancelled (relay channel teardown, server shutdown); the
        manager finishes every id first and re-raises afterwards.
        """
        try:
            await self.manager.close_many(list(self.sessions.values()))
        finally:
            self.sessions.clear()

    # ------------------------------------------------------------------ frames
    async def _open(self, payload: dict[str, Any]) -> None:
        handle_id = payload.get("id")
        if not isinstance(handle_id, str) or not handle_id:
            await self._error("bad_request", "pty.open needs a client id")
            return
        sessions = self._live()
        if handle_id in sessions:
            await self._error("pty_exists", f"pty handle {handle_id!r} is already open", handle_id)
            return
        if len(sessions) >= PTY_MAX_SESSIONS:
            await self._error(
                "pty_limit_reached",
                f"a socket may open at most {PTY_MAX_SESSIONS} PTYs (contract §18)",
                handle_id,
            )
            return
        # A refused cwd (ApiError) is answered by `handle()`; the session is only
        # registered once the shell really exists.
        handle = await self.manager.create(
            payload.get("cwd"),
            payload.get("cols", 80),
            payload.get("rows", 24),
        )
        self.sessions[handle_id] = handle.id
        self.owned.add(handle.id)
        # Output may already be racing down the event stream; the client buffers
        # by `pty_id` until it sees this reply.
        await self.sender.send({"type": "pty.opened", "id": handle_id, "pty_id": handle.id})

    async def _input(self, payload: dict[str, Any]) -> None:
        handle_id = payload.get("id")
        data = payload.get("data")
        if not isinstance(data, str):
            await self._error("bad_request", "pty.input needs string data", handle_id)
            return
        # §18 caps one frame at 32 KiB. Oversized frames are refused, the socket
        # stays alive (a paste may be huge, a broken client must not kill the tab).
        if len(data.encode("utf-8")) > PTY_MAX_FRAME_BYTES:
            await self._error(
                "pty_frame_too_large",
                f"pty.input data exceeds {PTY_MAX_FRAME_BYTES} bytes",
                handle_id,
            )
            return
        handle = self._resolve(payload)
        if handle is None:
            await self._missing(payload)
            return
        await self.manager.write(handle, data)

    async def _resize(self, payload: dict[str, Any]) -> None:
        handle = self._resolve(payload)
        if handle is None:
            await self._missing(payload)
            return
        self.manager.resize(handle, payload.get("cols", 80), payload.get("rows", 24))

    async def _close(self, payload: dict[str, Any]) -> None:
        handle_id = payload.get("id")
        if not isinstance(handle_id, str):
            await self._error("bad_request", "pty.close needs a client id")
            return
        pty_id = self.sessions.pop(handle_id, None)
        if pty_id is None:
            await self._error("pty_not_found", f"no PTY handle {handle_id!r} on this socket")
            return
        await self.manager.close(pty_id)

    # ------------------------------------------------------------------ helpers
    def _live(self) -> dict[str, str]:
        """Drop handles whose shell exited on its own, freeing their slot."""
        for handle_id, pty_id in list(self.sessions.items()):
            if self.manager.get(pty_id) is None:
                self.sessions.pop(handle_id, None)
        return self.sessions

    def _resolve(self, payload: dict[str, Any]) -> Any:
        handle_id = payload.get("id")
        pty_id = self.sessions.get(handle_id) if isinstance(handle_id, str) else None
        handle = self.manager.get(pty_id) if pty_id else None
        if handle is None:
            return None
        return handle

    async def _missing(self, payload: dict[str, Any]) -> None:
        await self._error("pty_not_found", f"no PTY handle {payload.get('id')!r} on this socket")

    async def _error(
        self, code: str, message: str, handle_id: Any = None, extra: dict[str, Any] | None = None
    ) -> None:
        frame: dict[str, Any] = {"type": "error", "code": code, "message": message}
        if extra:
            # R4.2: `root_not_allowed` carries `hint`/`path` on the REST 403 body;
            # the WS frame keeps the same keys so a client needs one code path.
            frame.update(extra)
        if isinstance(handle_id, str):
            frame["id"] = handle_id
        await self.sender.send(frame)

    async def _guest_forbidden(
        self, handle_id: Any, decision: str, approval_id: str | None = None
    ) -> None:
        frame: dict[str, Any] = {
            "type": "error",
            "code": "guest_forbidden",
            "capability": "pty.open",
        }
        if decision == "ask":
            frame["reason"] = "ask"
            frame["message"] = ASK_MESSAGE
            frame["message_en"] = ASK_MESSAGE_EN
        if approval_id is not None:
            frame["approval_id"] = approval_id
        if isinstance(handle_id, str):
            frame["id"] = handle_id
        await self.sender.send(frame)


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
