"""Process-local counters behind the relay admin dashboard.

This module is where the relay is allowed to *count* things. The privacy rule
does not move: nothing here holds a payload, a client address or a user id. The
only identifier it remembers is a `machine_id` — an id an operator picks for its
own daemon — and it keeps it for as long as the process lives, nothing more.

Two consequences worth stating up front:

* **A restart is a zero.** Counters, the per-machine table and the 60-minute
  series all start empty in a new process; the dashboard shows `since` so an
  operator can tell. Nothing is persisted by design.
* **"Users" do not exist here.** The dashboard says *machines* (service daemons
  connected over `/v1/agent`) and *clients* (channel sockets opened over
  `/v1/client`). A single person can be several clients; nothing is deduplicated
  or guessed, so the page never invents a user count.

Counters are incremented from the single asyncio event loop, so there is no lock
and snapshot reads are coherent enough for a 5-second dashboard poll.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

#: One series bucket covers this many seconds (the dashboard shows 60 of them).
BUCKET_SECONDS = 60
#: Ring size: the last hour, one bucket per minute.
BUCKET_COUNT = 60
#: Error buckets reported by the dashboard. Everything unclassified is `other`.
ERROR_KINDS = ("bad_frame", "rate_limited", "auth", "other")
#: Bound on the per-machine table so a reconnect storm cannot grow memory.
MAX_MACHINES = 500
#: Machine ids are truncated before they are remembered (control chars dropped).
MAX_MACHINE_ID_LEN = 128


def _iso(epoch: float) -> str:
    """UTC ISO-8601 with a `Z`, second precision, matching the relay logs."""
    moment = datetime.fromtimestamp(epoch, UTC)
    return moment.isoformat(timespec="seconds").replace("+00:00", "Z")


def clean_machine_id(value: str) -> str:
    """Strip control/non-printable characters and cap the length of a machine id."""
    text = "".join(ch for ch in value if ch.isprintable())[:MAX_MACHINE_ID_LEN]
    return text or "<unnamed>"


class _Bucket:
    """One minute of traffic: frames, bytes and the peak concurrent clients."""

    __slots__ = ("minute", "frames", "bytes", "clients")

    def __init__(self, minute: int) -> None:
        self.minute = minute
        self.frames = 0
        self.bytes = 0
        self.clients = 0

    def as_json(self) -> dict[str, Any]:
        return {
            "ts": _iso(self.minute * BUCKET_SECONDS),
            "epoch": self.minute * BUCKET_SECONDS,
            "frames": self.frames,
            "bytes": self.bytes,
            "clients": self.clients,
        }


@dataclass(slots=True)
class MachineStat:
    """Per-machine totals. `machine_id` is the only key the relay remembers."""

    connections: int = 0
    active: int = 0
    frames: int = 0
    bytes: int = 0
    last_seen: float | None = None


@dataclass(slots=True)
class RelayMetrics:
    """All in-process counters. Build one per app; discard it on restart."""

    clock: Callable[[], float] = time.time
    started_at: str = field(default="", init=False)
    _started: float = field(default=0.0, init=False)
    machines: dict[str, MachineStat] = field(default_factory=dict, init=False)
    machines_total_connects: int = field(default=0, init=False)
    clients_online: int = field(default=0, init=False)
    clients_seen: int = field(default=0, init=False)
    channels_total: int = field(default=0, init=False)
    frames_c2m: int = field(default=0, init=False)
    frames_m2c: int = field(default=0, init=False)
    bytes_c2m: int = field(default=0, init=False)
    bytes_m2c: int = field(default=0, init=False)
    pairings_registered: int = field(default=0, init=False)
    pairings_consumed: int = field(default=0, init=False)
    pairings_failed: int = field(default=0, init=False)
    errors: dict[str, int] = field(default_factory=dict, init=False)
    http_pairing_requests: int = field(default=0, init=False)
    _buckets: list[_Bucket] = field(default_factory=list, init=False)

    def __post_init__(self) -> None:
        self._started = self.clock()
        self.started_at = _iso(self._started)
        self.errors = dict.fromkeys(ERROR_KINDS, 0)
        minute = int(self._started) // BUCKET_SECONDS
        # Chronological, ending at the current (partial) minute.
        self._buckets = [
            _Bucket(minute - (BUCKET_COUNT - 1 - index)) for index in range(BUCKET_COUNT)
        ]

    # -- time series ------------------------------------------------------
    def _advance(self) -> None:
        """Slide the ring forward; skipped minutes become empty buckets."""
        minute = int(self.clock()) // BUCKET_SECONDS
        delta = minute - self._buckets[-1].minute
        if delta <= 0:
            return
        if delta >= BUCKET_COUNT:
            self._buckets = [
                _Bucket(minute - (BUCKET_COUNT - 1 - index)) for index in range(BUCKET_COUNT)
            ]
            return
        for _ in range(delta):
            self._buckets.pop(0)
            self._buckets.append(_Bucket(self._buckets[-1].minute + 1))

    def _machine(self, machine_id: str) -> MachineStat | None:
        stat = self.machines.get(machine_id)
        if stat is not None:
            return stat
        if len(self.machines) >= MAX_MACHINES:
            self._evict_offline()
            if len(self.machines) >= MAX_MACHINES:
                # Everything is live: keep counting globally, stop tracking ids.
                return None
        stat = MachineStat()
        self.machines[machine_id] = stat
        return stat

    def _evict_offline(self) -> None:
        idle = sorted(
            (mid for mid, stat in self.machines.items() if stat.active == 0),
            key=lambda mid: self.machines[mid].last_seen or 0.0,
        )
        for machine_id in idle:
            self.machines.pop(machine_id, None)
            if len(self.machines) < MAX_MACHINES:
                return

    # -- machines ---------------------------------------------------------
    def agent_connected(self, machine_id: str) -> None:
        self._advance()
        stat = self._machine(clean_machine_id(machine_id))
        self.machines_total_connects += 1
        if stat is None:
            return
        stat.connections += 1
        stat.active += 1
        stat.last_seen = self.clock()

    def agent_disconnected(self, machine_id: str) -> None:
        self._advance()
        stat = self.machines.get(clean_machine_id(machine_id))
        if stat is None:
            return
        stat.active = max(0, stat.active - 1)
        stat.last_seen = self.clock()

    # -- clients (channels) ----------------------------------------------
    def client_opened(self) -> None:
        self._advance()
        self.clients_online += 1
        self.clients_seen += 1
        self.channels_total += 1
        bucket = self._buckets[-1]
        bucket.clients = max(bucket.clients, self.clients_online)

    def client_closed(self) -> None:
        self.clients_online = max(0, self.clients_online - 1)

    # -- traffic ----------------------------------------------------------
    def frame(self, direction: str, size: int, machine_id: str | None = None) -> None:
        """Count one bridged frame. Only its direction and length are seen."""
        self._advance()
        size = max(0, int(size))
        if direction == "c2m":
            self.frames_c2m += 1
            self.bytes_c2m += size
        else:
            self.frames_m2c += 1
            self.bytes_m2c += size
        bucket = self._buckets[-1]
        bucket.frames += 1
        bucket.bytes += size
        if machine_id:
            stat = self._machine(clean_machine_id(machine_id))
            if stat is not None:
                stat.frames += 1
                stat.bytes += size
                stat.last_seen = self.clock()

    # -- pairing ----------------------------------------------------------
    def pairing_registered(self) -> None:
        self.pairings_registered += 1

    def pairing_consumed(self) -> None:
        self.pairings_consumed += 1

    def pairing_failed(self) -> None:
        self.pairings_failed += 1

    def http_pairing_request(self) -> None:
        self.http_pairing_requests += 1

    # -- errors -----------------------------------------------------------
    def error(self, kind: str) -> None:
        if kind not in self.errors:
            kind = "other"
        self.errors[kind] += 1

    # -- read side --------------------------------------------------------
    def snapshot(self, *, pairing_active: int | None = None) -> dict[str, Any]:
        """Stable JSON shape for `/admin/api/stats` (documented in the README)."""
        self._advance()
        now = self.clock()
        table = [
            {
                "machine": machine_id,
                "online": stat.active > 0,
                "connections": stat.connections,
                "frames": stat.frames,
                "bytes": stat.bytes,
                "last_seen": _iso(stat.last_seen) if stat.last_seen is not None else None,
            }
            for machine_id, stat in sorted(
                self.machines.items(),
                key=lambda item: (item[1].active == 0, item[0]),
            )
        ]
        online = sum(1 for stat in self.machines.values() if stat.active > 0)
        errors = dict(self.errors)
        return {
            "ok": True,
            "name": "nini-relay",
            "generated_at": _iso(now),
            "since": self.started_at,
            "uptime_seconds": round(max(0.0, now - self._started), 3),
            "buckets": {"count": len(self._buckets), "seconds": BUCKET_SECONDS},
            "machines": {
                "online": online,
                "seen": len(self.machines),
                "total_connects": self.machines_total_connects,
            },
            "clients": {
                "online": self.clients_online,
                "seen": self.clients_seen,
                "channels_total": self.channels_total,
            },
            "pairings": {
                "registered": self.pairings_registered,
                "consumed": self.pairings_consumed,
                "failed": self.pairings_failed,
                "active": pairing_active,
            },
            "frames": {
                "c2m": self.frames_c2m,
                "m2c": self.frames_m2c,
                "total": self.frames_c2m + self.frames_m2c,
            },
            "bytes": {
                "c2m": self.bytes_c2m,
                "m2c": self.bytes_m2c,
                "total": self.bytes_c2m + self.bytes_m2c,
            },
            "errors": {**errors, "total": sum(errors.values())},
            "http": {"pairing_requests": self.http_pairing_requests},
            "series": [bucket.as_json() for bucket in self._buckets],
            "machine_table": table,
        }
