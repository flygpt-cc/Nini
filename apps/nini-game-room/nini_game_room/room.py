"""Pure room state machine for NGE private rooms (no FastAPI/WebSocket imports).

The gateway app and the offline ``LoopbackHub`` both drive this registry, so the
rules (2–8 seats, 6-digit code, host-authoritative relay, 10s reconnect grace,
TTL, host exit) are tested once and cannot drift between online and offline.
"""

from __future__ import annotations

import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from random import SystemRandom
from typing import Any

from nini_game_room.protocol import (
    MAX_PLAYERS,
    MIN_PLAYERS,
    NAME_MAX_LENGTH,
    TOKEN_RE,
    is_valid_room_code,
    relay_payload_bytes,
    relay_target,
)

DEFAULT_NAMES = (
    "host",
    "player-2",
    "player-3",
    "player-4",
    "player-5",
    "player-6",
    "player-7",
    "player-8",
)


class RoomError(Exception):
    """A room rule violation that maps to a ``room.error`` frame."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(slots=True)
class Seat:
    seat: int
    name: str
    seat_token: str
    host_token: str | None = None
    connected: bool = True
    disconnected_at: float | None = None
    last_seq: int = -1

    @property
    def is_host(self) -> bool:
        return self.host_token is not None


@dataclass(slots=True)
class Room:
    code: str
    pack_id: str
    pack_version: str
    mode: str
    max_players: int
    host_seat: int
    seats: dict[int, Seat] = field(default_factory=dict)
    status: str = "lobby"
    created_at: float = 0.0
    last_activity: float = 0.0
    host_grace_until: float | None = None
    closed_reason: str | None = None

    def seat_for_token(self, token: str) -> Seat | None:
        for seat in self.seats.values():
            if secrets.compare_digest(seat.seat_token, token):
                return seat
        return None


@dataclass(slots=True)
class LeaveOutcome:
    room: Room
    seat: Seat
    closed_reason: str | None


@dataclass(slots=True)
class DisconnectOutcome:
    room: Room
    seat: Seat
    paused: bool
    grace_until: float


@dataclass(slots=True)
class SweepResult:
    closed: list[tuple[Room, str]] = field(default_factory=list)
    left: list[tuple[Room, Seat, str]] = field(default_factory=list)


def _default_code() -> str:
    return f"{SystemRandom().randrange(0, 1_000_000):06d}"


def _default_token() -> str:
    return secrets.token_urlsafe(24)


class RoomRegistry:
    def __init__(
        self,
        *,
        reconnect_grace: float = 10.0,
        room_ttl: float = 1800.0,
        max_rooms: int = 10_000,
        max_relay_payload_bytes: int = 16 * 1024,
        clock: Callable[[], float] = time.monotonic,
        code_factory: Callable[[], str | int] | None = None,
        token_factory: Callable[[], str] | None = None,
    ) -> None:
        self.reconnect_grace = reconnect_grace
        self.room_ttl = room_ttl
        self.max_rooms = max_rooms
        self.max_relay_payload_bytes = max_relay_payload_bytes
        self._clock = clock
        self._code_factory = code_factory or _default_code
        self._token_factory = token_factory or _default_token
        self._rooms: dict[str, Room] = {}

    # ------------------------------------------------------------- helpers
    def _now(self, now: float | None) -> float:
        return self._clock() if now is None else now

    def _new_token(self) -> str:
        for _ in range(8):
            token = self._token_factory()
            if isinstance(token, str) and TOKEN_RE.match(token):
                return token
        raise RoomError("internal", "token generator produced an invalid token")

    def _unique_code(self) -> str:
        for _ in range(100):
            raw = self._code_factory()
            code = f"{raw:06d}" if isinstance(raw, int) else str(raw)
            if is_valid_room_code(code) and code not in self._rooms:
                return code
        raise RoomError("internal", "could not allocate a free room code")

    def _close(self, room: Room, reason: str) -> None:
        existing = self._rooms.get(room.code)
        if existing is room:
            del self._rooms[room.code]
        room.status = "closed"
        room.closed_reason = reason
        room.host_grace_until = None

    def _alive(self, code: str, now: float | None = None) -> Room:
        if not is_valid_room_code(code):
            raise RoomError("invalid_room", "code must be 6 digits")
        room = self._rooms.get(code)
        if room is None:
            raise RoomError("not_found", "room not found")
        tnow = self._now(now)
        if room.last_activity + self.room_ttl <= tnow:
            self._close(room, "ttl_expired")
            raise RoomError("not_found", "room expired")
        return room

    # ------------------------------------------------------------ commands
    def create(
        self,
        pack_id: str,
        pack_version: str,
        mode: str,
        max_players: int,
        name: str | None = None,
        now: float | None = None,
    ) -> tuple[Room, Seat, str]:
        if len(self._rooms) >= self.max_rooms:
            raise RoomError("internal", "room capacity reached")
        if not (MIN_PLAYERS <= max_players <= MAX_PLAYERS):
            raise RoomError("bad_message", f"maxPlayers must be {MIN_PLAYERS}-{MAX_PLAYERS}")
        if mode not in ("turn", "realtime"):
            raise RoomError("bad_message", "mode must be turn|realtime")
        tnow = self._now(now)
        code = self._unique_code()
        host_token = self._new_token()
        seat_token = self._new_token()
        seat_name = (name or DEFAULT_NAMES[0])[:NAME_MAX_LENGTH]
        room = Room(
            code=code,
            pack_id=pack_id,
            pack_version=pack_version,
            mode=mode,
            max_players=max_players,
            host_seat=0,
            status="lobby",
            created_at=tnow,
            last_activity=tnow,
        )
        seat = Seat(seat=0, name=seat_name, seat_token=seat_token, host_token=host_token)
        room.seats[0] = seat
        self._rooms[code] = room
        return room, seat, host_token

    def join(
        self,
        code: str,
        name: str | None = None,
        now: float | None = None,
    ) -> tuple[Room, Seat, str]:
        room = self._alive(code, now)
        if room.status == "paused":
            raise RoomError("not_started", "room is paused")
        taken = set(room.seats)
        free = next((i for i in range(room.max_players) if i not in taken), None)
        if free is None:
            raise RoomError("room_full", "room is full")
        tnow = self._now(now)
        seat_token = self._new_token()
        fallback = DEFAULT_NAMES[free] if free < len(DEFAULT_NAMES) else f"player-{free + 1}"
        seat_name = (name if name else fallback)[:NAME_MAX_LENGTH]
        seat = Seat(seat=free, name=seat_name, seat_token=seat_token, host_token=None)
        room.seats[free] = seat
        room.last_activity = tnow
        return room, seat, seat_token

    def reconnect(
        self,
        code: str,
        seat_token: str,
        now: float | None = None,
    ) -> tuple[Room, Seat, bool]:
        room = self._alive(code, now)
        seat = room.seat_for_token(seat_token)
        if seat is None:
            raise RoomError("bad_token", "seat token is not valid for this room")
        tnow = self._now(now)
        seat.connected = True
        seat.disconnected_at = None
        room.last_activity = tnow
        resumed = False
        if room.status == "paused":
            if seat.seat == room.host_seat:
                room.status = "active"
                room.host_grace_until = None
                resumed = True
            else:
                raise RoomError("not_started", "room is paused waiting for the host")
        return room, seat, resumed

    def start(self, code: str, seat_no: int, now: float | None = None) -> Room:
        room = self._alive(code, now)
        seat = room.seats.get(seat_no)
        if seat is None:
            raise RoomError("not_seated", "seat does not exist")
        if seat_no != room.host_seat:
            raise RoomError("not_host", "only the host can start the room")
        if room.status == "paused":
            raise RoomError("not_started", "room is paused")
        if room.status == "active":
            return room
        room.status = "active"
        room.last_activity = self._now(now)
        return room

    def relay(
        self,
        code: str,
        seat_no: int,
        kind: str,
        seq: int,
        tick: int,
        payload: Any,
        now: float | None = None,
    ) -> tuple[Room, Seat, str]:
        room = self._alive(code, now)
        if room.status != "active":
            raise RoomError("not_started", f"room is {room.status}")
        seat = room.seats.get(seat_no)
        if seat is None or not seat.connected:
            raise RoomError("not_seated", "seat is not connected")
        target = relay_target(kind, seat_no == room.host_seat)
        if target == "rejected":
            raise RoomError("not_host", "only the host may send authoritative frames")
        size = relay_payload_bytes(payload)
        if size is None or size > self.max_relay_payload_bytes:
            raise RoomError("too_big", "relay payload is too large")
        if seq <= seat.last_seq:
            raise RoomError("bad_message", "relay seq must strictly increase")
        seat.last_seq = seq
        room.last_activity = self._now(now)
        return room, seat, target

    def leave(self, code: str, seat_no: int, now: float | None = None) -> LeaveOutcome:
        room = self._alive(code, now)
        seat = room.seats.get(seat_no)
        if seat is None:
            raise RoomError("not_seated", "seat does not exist")
        if seat_no == room.host_seat:
            self._close(room, "host_left")
            return LeaveOutcome(room=room, seat=seat, closed_reason="host_left")
        del room.seats[seat_no]
        room.last_activity = self._now(now)
        if not room.seats:
            self._close(room, "empty")
            return LeaveOutcome(room=room, seat=seat, closed_reason="empty")
        return LeaveOutcome(room=room, seat=seat, closed_reason=None)

    def disconnect(
        self, code: str, seat_no: int, now: float | None = None
    ) -> DisconnectOutcome | None:
        room = self._rooms.get(code)
        if room is None:
            return None
        seat = room.seats.get(seat_no)
        if seat is None:
            return None
        tnow = self._now(now)
        seat.connected = False
        seat.disconnected_at = tnow
        room.last_activity = tnow
        if seat_no == room.host_seat:
            room.status = "paused"
            room.host_grace_until = tnow + self.reconnect_grace
            return DisconnectOutcome(
                room=room, seat=seat, paused=True, grace_until=room.host_grace_until
            )
        return DisconnectOutcome(
            room=room, seat=seat, paused=False, grace_until=tnow + self.reconnect_grace
        )

    # --------------------------------------------------------------- sweep
    def sweep(self, now: float | None = None) -> SweepResult:
        tnow = self._now(now)
        result = SweepResult()
        for room in list(self._rooms.values()):
            if room.last_activity + self.room_ttl <= tnow:
                self._close(room, "ttl_expired")
                result.closed.append((room, "ttl_expired"))
                continue
            if (
                room.status == "paused"
                and room.host_grace_until is not None
                and tnow >= room.host_grace_until
            ):
                self._close(room, "host_timeout")
                result.closed.append((room, "host_timeout"))
                continue
            expired_seats = [
                seat
                for seat in list(room.seats.values())
                if not seat.connected
                and seat.seat != room.host_seat
                and seat.disconnected_at is not None
                and tnow - seat.disconnected_at >= self.reconnect_grace
            ]
            for seat in expired_seats:
                if seat.seat not in room.seats:
                    continue
                del room.seats[seat.seat]
                result.left.append((room, seat, "disconnected_timeout"))
            if expired_seats and not room.seats:
                self._close(room, "empty")
                result.closed.append((room, "empty"))
        return result

    # ---------------------------------------------------------------- views
    def get(self, code: str, now: float | None = None) -> Room:
        return self._alive(code, now)

    def room_view(self, room: Room, now: float | None = None) -> dict[str, Any]:
        tnow = self._now(now)
        remaining = max(0, int(round(room.last_activity + self.room_ttl - tnow)))
        return {
            "code": room.code,
            "status": room.status,
            "mode": room.mode,
            "packId": room.pack_id,
            "packVersion": room.pack_version,
            "maxPlayers": room.max_players,
            "hostSeat": room.host_seat,
            "players": [
                {
                    "seat": seat.seat,
                    "name": seat.name,
                    "connected": seat.connected,
                    "isHost": seat.seat == room.host_seat,
                }
                for seat in sorted(room.seats.values(), key=lambda item: item.seat)
            ],
            "ttlSecondsRemaining": remaining,
        }

    def connected_seats(self, room: Room) -> list[int]:
        return sorted(seat.seat for seat in room.seats.values() if seat.connected)

    def stats(self) -> dict[str, int]:
        rooms = len(self._rooms)
        players = sum(len(room.seats) for room in self._rooms.values())
        connected = sum(
            1 for room in self._rooms.values() for seat in room.seats.values() if seat.connected
        )
        return {"rooms": rooms, "players": players, "connected": connected}

    def __len__(self) -> int:
        return len(self._rooms)
