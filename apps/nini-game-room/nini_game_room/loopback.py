"""Offline / hot-seat loopback transport over the same room state machine.

No sockets, no event loop: messages are validated with the same
``protocol.validate_client_message`` and routed with the same
``RoomRegistry`` rules, then appended to per-seat in-memory inboxes. This is
what local multiplayer / offline demos and the pure gateway tests drive.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from nini_game_room.protocol import (
    ROOM_DSL,
    ProtocolError,
    is_valid_room_code,
    validate_client_message,
)
from nini_game_room.room import Room, RoomError, RoomRegistry


@dataclass(slots=True, frozen=True)
class LoopbackSeat:
    code: str
    seat: int
    seat_token: str
    host_token: str | None = None


class LoopbackHub:
    def __init__(
        self,
        registry: RoomRegistry | None = None,
        *,
        max_relay_payload_bytes: int = 16 * 1024,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.registry = registry or RoomRegistry(clock=clock)
        self.max_relay_payload_bytes = max_relay_payload_bytes
        self._clock = clock
        self._inboxes: dict[tuple[str, int], list[dict[str, Any]]] = {}

    # ------------------------------------------------------------ plumbing
    def _push(self, code: str, seat: int, frame: dict[str, Any]) -> None:
        self._inboxes.setdefault((code, seat), []).append(frame)

    def _broadcast(
        self,
        room: Room,
        frame: dict[str, Any],
        *,
        exclude: int | None = None,
        connected_only: bool = True,
    ) -> None:
        for seat in room.seats.values():
            if exclude is not None and seat.seat == exclude:
                continue
            if connected_only and not seat.connected:
                continue
            self._push(room.code, seat.seat, frame)

    def receive(self, handle: LoopbackSeat, limit: int = 50) -> dict[str, Any] | None:
        inbox = self._inboxes.setdefault((handle.code, handle.seat), [])
        return inbox.pop(0) if inbox else None

    def drain(self, handle: LoopbackSeat) -> list[dict[str, Any]]:
        inbox = self._inboxes.setdefault((handle.code, handle.seat), [])
        out = list(inbox)
        inbox.clear()
        return out

    def _validate(self, raw: dict[str, Any]) -> dict[str, Any]:
        return validate_client_message(raw, max_relay_payload_bytes=self.max_relay_payload_bytes)

    # ------------------------------------------------------------ commands
    def create(
        self,
        pack_id: str,
        pack_version: str,
        mode: str,
        max_players: int,
        name: str | None = None,
        now: float | None = None,
    ) -> tuple[LoopbackSeat, Room]:
        raw: dict[str, Any] = {
            "t": "room.create",
            "protocol": ROOM_DSL,
            "packId": pack_id,
            "packVersion": pack_version,
            "mode": mode,
            "maxPlayers": max_players,
        }
        if name is not None:
            raw["name"] = name
        msg = self._validate(raw)
        room, seat, host_token = self.registry.create(
            msg["packId"],
            msg["packVersion"],
            msg["mode"],
            msg["maxPlayers"],
            msg.get("name"),
            now=now,
        )
        handle = LoopbackSeat(
            code=room.code, seat=seat.seat, seat_token=seat.seat_token, host_token=host_token
        )
        self._push(
            room.code,
            seat.seat,
            {
                "t": "room.created",
                "code": room.code,
                "seat": seat.seat,
                "hostToken": host_token,
                "seatToken": seat.seat_token,
                "room": self.registry.room_view(room, now=now),
            },
        )
        return handle, room

    def join(self, code: str, name: str | None = None, now: float | None = None) -> LoopbackSeat:
        raw: dict[str, Any] = {"t": "room.join", "protocol": ROOM_DSL, "code": code}
        if name is not None:
            raw["name"] = name
        msg = self._validate(raw)
        room, seat, seat_token = self.registry.join(msg["code"], msg.get("name"), now=now)
        handle = LoopbackSeat(code=room.code, seat=seat.seat, seat_token=seat_token)
        self._push(
            room.code,
            seat.seat,
            {
                "t": "room.joined",
                "code": room.code,
                "seat": seat.seat,
                "seatToken": seat_token,
                "room": self.registry.room_view(room, now=now),
            },
        )
        self._broadcast(
            room,
            {"t": "room.state", "room": self.registry.room_view(room, now=now)},
            exclude=seat.seat,
        )
        return handle

    def reconnect(
        self, code: str, seat_token: str, now: float | None = None
    ) -> tuple[LoopbackSeat, bool]:
        msg = self._validate(
            {"t": "room.reconnect", "protocol": ROOM_DSL, "code": code, "seatToken": seat_token}
        )
        room, seat, resumed = self.registry.reconnect(msg["code"], msg["seatToken"], now=now)
        handle = LoopbackSeat(
            code=room.code,
            seat=seat.seat,
            seat_token=seat.seat_token,
            host_token=seat.host_token,
        )
        frame: dict[str, Any] = {
            "t": "room.reconnected",
            "code": room.code,
            "seat": seat.seat,
            "seatToken": seat.seat_token,
            "room": self.registry.room_view(room, now=now),
        }
        if seat.host_token is not None:
            frame["hostToken"] = seat.host_token
        self._push(room.code, seat.seat, frame)
        if resumed:
            self._broadcast(room, {"t": "room.resumed"})
        return handle, resumed

    def start(self, handle: LoopbackSeat, now: float | None = None) -> Room:
        msg = self._validate({"t": "room.start"})
        assert msg["t"] == "room.start"
        room = self.registry.start(handle.code, handle.seat, now=now)
        self._broadcast(room, {"t": "room.state", "room": self.registry.room_view(room, now=now)})
        return room

    def relay(
        self,
        handle: LoopbackSeat,
        kind: str,
        seq: int,
        tick: int,
        payload: Any,
        now: float | None = None,
    ) -> str:
        msg = self._validate(
            {"t": "room.relay", "kind": kind, "seq": seq, "tick": tick, "payload": payload}
        )
        room, seat, target = self.registry.relay(
            handle.code,
            handle.seat,
            msg["kind"],
            msg["seq"],
            msg["tick"],
            msg["payload"],
            now=now,
        )
        frame = {
            "t": "room.relay",
            "from": seat.seat,
            "kind": msg["kind"],
            "seq": msg["seq"],
            "tick": msg["tick"],
            "payload": msg["payload"],
        }
        if target == "host":
            self._push(room.code, room.host_seat, frame)
        else:
            self._broadcast(room, frame, exclude=seat.seat)
        return target

    def leave(self, handle: LoopbackSeat, now: float | None = None) -> LeaveResult:
        msg = self._validate({"t": "room.leave"})
        assert msg["t"] == "room.leave"
        outcome = self.registry.leave(handle.code, handle.seat, now=now)
        if outcome.closed_reason is not None:
            self._broadcast(outcome.room, {"t": "room.closed", "reason": outcome.closed_reason})
            return LeaveResult(outcome.room, outcome.closed_reason)
        self._broadcast(
            outcome.room,
            {"t": "room.left", "seat": outcome.seat.seat, "reason": "left"},
        )
        self._broadcast(
            outcome.room,
            {"t": "room.state", "room": self.registry.room_view(outcome.room, now=now)},
        )
        return LeaveResult(outcome.room, None)

    def ping(self, handle: LoopbackSeat, ts: float) -> dict[str, Any]:
        msg = self._validate({"t": "room.ping", "ts": ts})
        assert msg["t"] == "room.ping"
        frame = {"t": "room.pong", "ts": msg["ts"]}
        self._push(handle.code, handle.seat, frame)
        return frame

    def disconnect(self, handle: LoopbackSeat, now: float | None = None) -> None:
        outcome = self.registry.disconnect(handle.code, handle.seat, now=now)
        if outcome is None:
            return
        if outcome.paused:
            self._broadcast(
                outcome.room,
                {
                    "t": "room.paused",
                    "reason": "host_offline",
                    "graceSeconds": self.registry.reconnect_grace,
                },
                connected_only=True,
            )
        else:
            self._broadcast(
                outcome.room,
                {"t": "room.state", "room": self.registry.room_view(outcome.room, now=now)},
            )

    def sweep(self, now: float | None = None) -> None:
        result = self.registry.sweep(now=now)
        for room, seat, reason in result.left:
            self._broadcast(room, {"t": "room.left", "seat": seat.seat, "reason": reason})
            self._broadcast(
                room, {"t": "room.state", "room": self.registry.room_view(room, now=now)}
            )
        for room, reason in result.closed:
            self._broadcast(room, {"t": "room.closed", "reason": reason})

    def view(self, code: str, now: float | None = None) -> dict[str, Any]:
        room = self.registry.get(code, now=now)
        return self.registry.room_view(room, now=now)


@dataclass(slots=True)
class LeaveResult:
    room: Room
    closed_reason: str | None


__all__ = [
    "LoopbackHub",
    "LoopbackSeat",
    "LeaveResult",
    "ProtocolError",
    "RoomError",
    "is_valid_room_code",
]
