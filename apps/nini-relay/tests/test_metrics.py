"""Unit tests for the process-local dashboard counters (`nini_relay.metrics`).

The point of these tests is the privacy contract as much as the arithmetic: the
snapshot may carry a machine id and numbers, and nothing else.
"""

from __future__ import annotations

import json

from nini_relay.metrics import (
    BUCKET_COUNT,
    ERROR_KINDS,
    MAX_MACHINE_ID_LEN,
    RelayMetrics,
    clean_machine_id,
)

BASE = 1_700_000_040.0  # aligned to a minute boundary for readable buckets


class FakeClock:
    def __init__(self, start: float = BASE) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def test_new_metrics_are_all_zero_and_restart_resets() -> None:
    first = RelayMetrics(clock=FakeClock())
    first.agent_connected("mac-1")
    first.client_opened()
    first.frame("c2m", 10, "mac-1")
    first.pairing_registered()
    first.error("auth")
    first.http_pairing_request()

    second = RelayMetrics(clock=FakeClock())
    snapshot = second.snapshot()
    assert snapshot["uptime_seconds"] == 0
    assert snapshot["machines"] == {"online": 0, "seen": 0, "total_connects": 0}
    assert snapshot["clients"] == {"online": 0, "seen": 0, "channels_total": 0}
    assert snapshot["pairings"]["registered"] == 0
    assert snapshot["frames"] == {"c2m": 0, "m2c": 0, "total": 0}
    assert snapshot["bytes"] == {"c2m": 0, "m2c": 0, "total": 0}
    assert snapshot["errors"]["total"] == 0
    assert snapshot["http"]["pairing_requests"] == 0
    assert len(snapshot["series"]) == BUCKET_COUNT
    assert all(bucket["frames"] == 0 for bucket in snapshot["series"])
    assert snapshot["machine_table"] == []


def test_machine_connect_disconnect_tracks_online_and_totals() -> None:
    clock = FakeClock()
    metrics = RelayMetrics(clock=clock)
    metrics.agent_connected("mac-1")
    metrics.agent_connected("mac-2")
    snapshot = metrics.snapshot()
    assert snapshot["machines"] == {"online": 2, "seen": 2, "total_connects": 2}
    row = {item["machine"]: item for item in snapshot["machine_table"]}
    assert row["mac-1"]["online"] is True
    assert row["mac-1"]["connections"] == 1

    metrics.agent_disconnected("mac-1")
    snapshot = metrics.snapshot()
    assert snapshot["machines"]["online"] == 1
    assert snapshot["machines"]["seen"] == 2
    row = {item["machine"]: item for item in snapshot["machine_table"]}
    assert row["mac-1"]["online"] is False
    assert row["mac-1"]["last_seen"] is not None

    # A reconnect increments connections but keeps one distinct machine.
    metrics.agent_connected("mac-1")
    snapshot = metrics.snapshot()
    assert snapshot["machines"] == {"online": 2, "seen": 2, "total_connects": 3}
    row = {item["machine"]: item for item in snapshot["machine_table"]}
    assert row["mac-1"]["connections"] == 2


def test_replacement_counts_two_connections_but_one_online_machine() -> None:
    metrics = RelayMetrics(clock=FakeClock())
    metrics.agent_connected("mac-1")
    metrics.agent_connected("mac-1")  # new socket claims the same machine id
    # `online` counts distinct machine ids, so one id stays one online machine.
    assert metrics.snapshot()["machines"]["online"] == 1
    metrics.agent_disconnected("mac-1")
    snapshot = metrics.snapshot()
    assert snapshot["machines"]["online"] == 1
    assert snapshot["machines"]["total_connects"] == 2


def test_clients_and_frames_by_direction() -> None:
    metrics = RelayMetrics(clock=FakeClock())
    metrics.client_opened()
    metrics.client_opened()
    metrics.frame("c2m", 100, "mac-1")
    metrics.frame("m2c", 250, "mac-1")
    metrics.frame("m2c", 50, "mac-1")
    snapshot = metrics.snapshot()
    assert snapshot["clients"] == {"online": 2, "seen": 2, "channels_total": 2}
    assert snapshot["frames"] == {"c2m": 1, "m2c": 2, "total": 3}
    assert snapshot["bytes"] == {"c2m": 100, "m2c": 300, "total": 400}
    row = snapshot["machine_table"][0]
    assert row["machine"] == "mac-1"
    assert row["frames"] == 3
    assert row["bytes"] == 400

    metrics.client_closed()
    metrics.client_closed()
    metrics.client_closed()  # never below zero
    assert metrics.snapshot()["clients"]["online"] == 0


def test_pairing_and_error_buckets() -> None:
    metrics = RelayMetrics(clock=FakeClock())
    metrics.pairing_registered()
    metrics.pairing_registered()
    metrics.pairing_consumed()
    metrics.pairing_failed()
    metrics.http_pairing_request()
    metrics.http_pairing_request()
    for kind in ERROR_KINDS:
        metrics.error(kind)
    metrics.error("something-new")  # unclassified falls back to `other`
    snapshot = metrics.snapshot(pairing_active=1)
    assert snapshot["pairings"] == {
        "registered": 2,
        "consumed": 1,
        "failed": 1,
        "active": 1,
    }
    assert snapshot["errors"] == {
        "bad_frame": 1,
        "rate_limited": 1,
        "auth": 1,
        "other": 2,
        "total": 5,
    }
    assert snapshot["http"]["pairing_requests"] == 2


def test_pairing_active_is_null_when_the_backend_cannot_answer() -> None:
    metrics = RelayMetrics(clock=FakeClock())
    assert metrics.snapshot()["pairings"]["active"] is None


def test_series_keeps_sixty_one_minute_buckets() -> None:
    clock = FakeClock()
    metrics = RelayMetrics(clock=clock)
    metrics.frame("c2m", 10, "mac-1")
    first = metrics.snapshot()["series"]
    assert len(first) == BUCKET_COUNT
    assert first[-1]["frames"] == 1
    assert first[-1]["epoch"] == int(BASE // 60) * 60
    assert first[-2]["frames"] == 0

    clock.advance(61)
    metrics.frame("m2c", 20)
    series = metrics.snapshot()["series"]
    assert len(series) == BUCKET_COUNT
    assert series[-1]["epoch"] == first[-1]["epoch"] + 60
    assert series[-1]["frames"] == 1
    assert series[-1]["bytes"] == 20
    assert series[-2]["frames"] == 1  # previous minute is retained
    # Chronological order, one minute apart.
    epochs = [bucket["epoch"] for bucket in series]
    assert epochs == sorted(epochs)
    assert all(right - left == 60 for left, right in zip(epochs, epochs[1:], strict=False))


def test_series_rotates_and_clears_after_a_long_gap() -> None:
    clock = FakeClock()
    metrics = RelayMetrics(clock=clock)
    metrics.frame("c2m", 10, "mac-1")
    clock.advance(61 * 90)  # an hour and a half later
    series = metrics.snapshot()["series"]
    assert len(series) == BUCKET_COUNT
    assert all(bucket["frames"] == 0 for bucket in series)
    assert series[-1]["epoch"] == (int(clock.now) // 60) * 60


def test_client_peak_per_minute_is_recorded() -> None:
    clock = FakeClock()
    metrics = RelayMetrics(clock=clock)
    metrics.client_opened()
    metrics.client_opened()
    metrics.client_closed()
    metrics.frame("c2m", 1)
    assert metrics.snapshot()["series"][-1]["clients"] == 2


def test_machine_table_holds_no_address_or_peer_field() -> None:
    metrics = RelayMetrics(clock=FakeClock())
    metrics.agent_connected("mac-1")
    snapshot = metrics.snapshot()
    row = snapshot["machine_table"][0]
    assert set(row) == {"machine", "online", "connections", "frames", "bytes", "last_seen"}
    blob = json.dumps(snapshot)
    for forbidden in ("testclient", "peer", "127.0.0.1", "client_ip", "user_id"):
        assert forbidden not in blob


def test_machine_id_is_truncated_and_sanitised() -> None:
    assert clean_machine_id("mac\n1\x00") == "mac1"
    assert clean_machine_id("") == "<unnamed>"
    assert len(clean_machine_id("x" * 500)) == MAX_MACHINE_ID_LEN
    metrics = RelayMetrics(clock=FakeClock())
    metrics.agent_connected("x" * 500)
    row = metrics.snapshot()["machine_table"][0]
    assert row["machine"] == "x" * MAX_MACHINE_ID_LEN


def test_many_machine_ids_are_bounded() -> None:
    from nini_relay.metrics import MAX_MACHINES

    metrics = RelayMetrics(clock=FakeClock())
    for index in range(MAX_MACHINES + 25):
        metrics.agent_connected(f"mac-{index}")
        metrics.agent_disconnected(f"mac-{index}")
    assert len(metrics.machines) <= MAX_MACHINES
