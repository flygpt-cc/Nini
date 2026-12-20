from __future__ import annotations

import itertools

import pytest
from nini_game_room.loopback import LoopbackHub
from nini_game_room.room import RoomError, RoomRegistry


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


def registry_with(clock=None, codes=("111111", "222222", "333333", "444444"), **kwargs):
    tokens = itertools.count(1)
    codes_iter = iter(codes)
    return RoomRegistry(
        clock=clock or FakeClock(),
        code_factory=lambda: next(codes_iter),
        token_factory=lambda: f"token_{next(tokens):016d}",
        **kwargs,
    )


def test_create_room_retries_code_collision_and_uses_6_digits() -> None:
    clock = FakeClock()
    reg = RoomRegistry(
        clock=clock,
        code_factory=iter(["123456", "123456", "654321"]).__next__,
        token_factory=iter([f"tok_{i:020d}" for i in range(20)]).__next__,
    )
    room1, seat1, host_token = reg.create("com.p", "1.0.0", "turn", 4, "host")
    assert room1.code == "123456"
    assert seat1.seat == 0 and seat1.is_host
    assert host_token and len(host_token) >= 16
    room2, _, _ = reg.create("com.p", "1.0.0", "turn", 4)
    assert room2.code == "654321", "collision must retry until free"
    assert reg.stats()["rooms"] == 2


def test_join_full_and_paused_rules() -> None:
    clock = FakeClock()
    reg = registry_with(clock)
    room, host, _ = reg.create("com.p", "1.0.0", "turn", 2, "host")
    room2, guest, guest_token = reg.join(room.code, "guest")
    assert guest.seat == 1
    assert guest_token == guest.seat_token
    with pytest.raises(RoomError) as excinfo:
        reg.join(room.code, "third")
    assert excinfo.value.code == "room_full"

    reg.disconnect(room.code, 0)
    with pytest.raises(RoomError) as excinfo:
        reg.join(room.code, "late")
    assert excinfo.value.code == "not_started"


def test_create_rejects_bad_limits() -> None:
    reg = registry_with(FakeClock())
    with pytest.raises(RoomError):
        reg.create("com.p", "1.0.0", "turn", 1)
    with pytest.raises(RoomError):
        reg.create("com.p", "1.0.0", "turn", 9)
    with pytest.raises(RoomError):
        reg.create("com.p", "1.0.0", "solo", 4)


def test_start_and_host_only_relay_with_monotonic_seq() -> None:
    clock = FakeClock()
    reg = registry_with(clock)
    room, host, _ = reg.create("com.p", "1.0.0", "realtime", 4, "host")
    _, guest, guest_token = reg.join(room.code, "guest")

    with pytest.raises(RoomError) as excinfo:
        reg.relay(room.code, 0, "input", 0, 0, {})
    assert excinfo.value.code == "not_started"

    with pytest.raises(RoomError) as excinfo:
        reg.start(room.code, guest.seat)
    assert excinfo.value.code == "not_host"

    reg.start(room.code, 0)

    # client input → host; seq must strictly increase
    _, _, target = reg.relay(room.code, guest.seat, "input", 5, 1, {"move": [1, 0]})
    assert target == "host"
    with pytest.raises(RoomError) as excinfo:
        reg.relay(room.code, guest.seat, "input", 5, 2, {"move": [1, 0]})
    assert excinfo.value.code == "bad_message"

    # host authoritative frames → clients; non-host is rejected
    _, _, target = reg.relay(room.code, 0, "snapshot", 0, 1, {"state": {}})
    assert target == "clients"
    with pytest.raises(RoomError) as excinfo:
        reg.relay(room.code, guest.seat, "snapshot", 6, 1, {"state": {}})
    assert excinfo.value.code == "not_host"

    # guest cannot relay after disconnect (room stays active for a non-host drop)
    reg.disconnect(room.code, guest.seat)
    with pytest.raises(RoomError) as excinfo:
        reg.relay(room.code, guest.seat, "input", 7, 1, {})
    assert excinfo.value.code == "not_seated"
    assert guest_token


def test_non_host_disconnect_grace_removes_seat_and_keeps_room() -> None:
    clock = FakeClock()
    reg = registry_with(clock, reconnect_grace=10.0)
    room, host, _ = reg.create("com.p", "1.0.0", "turn", 4, "host")
    _, guest, guest_token = reg.join(room.code, "guest")
    reg.start(room.code, 0)

    outcome = reg.disconnect(room.code, guest.seat)
    assert outcome is not None and not outcome.paused
    assert reg.get(room.code).seats[guest.seat].connected is False

    # within grace: no sweep change, reconnect resumes the same seat
    clock.advance(5)
    assert reg.sweep().left == []
    _, seat, resumed = reg.reconnect(room.code, guest_token)
    assert seat.seat == guest.seat
    assert resumed is False
    assert seat.connected is True

    # disconnect again and let the grace expire → seat removed, room stays
    reg.disconnect(room.code, guest.seat)
    clock.advance(10.1)
    swept = reg.sweep()
    assert [(s.seat, reason) for _, s, reason in swept.left] == [
        (guest.seat, "disconnected_timeout")
    ]
    assert swept.closed == []
    assert guest.seat not in reg.get(room.code).seats
    assert reg.get(room.code).seats[0].connected is True
    assert host.seat == 0


def test_host_disconnect_pauses_and_reconnect_resumes_or_times_out() -> None:
    clock = FakeClock()
    reg = registry_with(clock, reconnect_grace=10.0)
    room, host, _host_token = reg.create("com.p", "1.0.0", "turn", 4, "host")
    _, guest, _ = reg.join(room.code, "guest")
    reg.start(room.code, 0)

    outcome = reg.disconnect(room.code, 0)
    assert outcome is not None and outcome.paused
    assert reg.get(room.code).status == "paused"
    assert reg.get(room.code).host_grace_until == 1010.0

    # within grace: host reconnect resumes the room
    clock.advance(3)
    _, seat, resumed = reg.reconnect(room.code, room.seats[0].seat_token)
    assert seat.seat == 0 and resumed is True
    assert reg.get(room.code).status == "active"

    # disconnect again and let the host grace expire → room closed host_timeout
    reg.disconnect(room.code, 0)
    clock.advance(10.1)
    swept = reg.sweep()
    assert [(r.code, reason) for r, reason in swept.closed] == [(room.code, "host_timeout")]
    with pytest.raises(RoomError) as excinfo:
        reg.get(room.code)
    assert excinfo.value.code == "not_found"


def test_reconnect_bad_token_and_leave_rules() -> None:
    clock = FakeClock()
    reg = registry_with(clock)
    room, host, _ = reg.create("com.p", "1.0.0", "turn", 4, "host")
    with pytest.raises(RoomError) as excinfo:
        reg.reconnect(room.code, "token_wrong_000000000000")
    assert excinfo.value.code == "bad_token"

    _, guest, _ = reg.join(room.code, "guest")
    out = reg.leave(room.code, guest.seat)
    assert out.closed_reason is None
    assert len(reg.get(room.code).seats) == 1

    out = reg.leave(room.code, host.seat)
    assert out.closed_reason == "host_left"
    with pytest.raises(RoomError):
        reg.get(room.code)


def test_room_ttl_expires_idle_rooms() -> None:
    clock = FakeClock()
    reg = registry_with(clock, room_ttl=30.0)
    room, _, _ = reg.create("com.p", "1.0.0", "turn", 4)
    clock.advance(29)
    assert reg.get(room.code) is not None
    clock.advance(2)
    swept = reg.sweep()
    assert [(r.code, reason) for r, reason in swept.closed] == [(room.code, "ttl_expired")]
    assert len(reg) == 0


def test_room_view_shape_and_stats() -> None:
    clock = FakeClock()
    reg = registry_with(clock, room_ttl=3600.0)
    room, host, _ = reg.create("com.p", "1.0.0", "turn", 4, "host")
    reg.join(room.code, "guest")
    view = reg.room_view(room)
    assert view["code"] == room.code
    assert view["status"] == "lobby"
    assert view["maxPlayers"] == 4
    assert view["hostSeat"] == 0
    assert [p["seat"] for p in view["players"]] == [0, 1]
    assert view["players"][0]["isHost"] is True
    assert view["ttlSecondsRemaining"] == 3600
    stats = reg.stats()
    assert stats["rooms"] == 1 and stats["players"] == 2 and stats["connected"] == 2


def test_loopback_hub_offline_hot_seat_flow() -> None:
    clock = FakeClock()
    registry = registry_with(clock)
    hub = LoopbackHub(registry)
    host, room = hub.create("com.p", "1.0.0", "realtime", 4, "host")
    created = hub.receive(host)
    assert created["t"] == "room.created"
    assert created["code"] == room.code

    guest = hub.join(room.code, "guest")
    joined = hub.receive(guest)
    assert joined["t"] == "room.joined" and joined["seat"] == 1
    host_state = hub.receive(host)
    assert host_state["t"] == "room.state" and len(host_state["room"]["players"]) == 2

    hub.start(host)
    assert hub.receive(host)["t"] == "room.state"
    assert hub.receive(guest)["t"] == "room.state"

    # client input goes to the host only
    assert hub.relay(guest, "input", 0, 1, {"axis": [0, 1]}) == "host"
    assert hub.receive(guest) is None
    forwarded = hub.receive(host)
    assert forwarded["t"] == "room.relay"
    assert forwarded["from"] == 1 and forwarded["kind"] == "input"

    # host snapshot broadcasts to the guest only
    assert hub.relay(host, "snapshot", 0, 1, {"score": 3}) == "clients"
    assert hub.receive(host) is None
    snap = hub.receive(guest)
    assert snap["t"] == "room.relay" and snap["from"] == 0 and snap["payload"] == {"score": 3}

    # non-host authoritative frame raises not_host
    with pytest.raises(RoomError) as excinfo:
        hub.relay(guest, "hash", 1, 1, {})
    assert excinfo.value.code == "not_host"

    # explicit host leave closes room and notifies both
    result = hub.leave(host)
    assert result.closed_reason == "host_left"
    assert hub.receive(host) == {"t": "room.closed", "reason": "host_left"}
    assert hub.receive(guest) == {"t": "room.closed", "reason": "host_left"}

    # ping/pong
    other, room2 = hub.create("com.p", "1.0.0", "turn", 2)
    hub.drain(other)
    pong = hub.ping(other, 42)
    assert pong == {"t": "room.pong", "ts": 42}
    assert hub.receive(other) == {"t": "room.pong", "ts": 42}
    assert room2.code != room.code


def test_loopback_hub_pause_and_reconnect() -> None:
    clock = FakeClock()
    registry = registry_with(clock, reconnect_grace=10.0)
    hub = LoopbackHub(registry)
    host, room = hub.create("com.p", "1.0.0", "turn", 4, "host")
    guest = hub.join(room.code, "guest")
    hub.drain(host)
    hub.drain(guest)
    hub.start(host)
    hub.drain(host)
    hub.drain(guest)

    hub.disconnect(host)
    paused = hub.receive(guest)
    assert paused["t"] == "room.paused" and paused["graceSeconds"] == 10.0

    reconnected, resumed = hub.reconnect(room.code, host.seat_token)
    assert resumed is True
    assert hub.receive(reconnected)["t"] == "room.reconnected"
    assert hub.receive(guest)["t"] == "room.resumed"
