"""In-memory registry of machines, pairing codes and channels.

`Registry` is the seam for a future shared store (Redis) — V1 uses
`InMemoryRegistry` in a single process. All methods are synchronous and must be
called from the relay's single event loop; they never await, so no locking is
needed for bookkeeping.

What lives here is deliberately *routing* state only: which machine owns which
websocket, which pairing code points at which machine, which channel joins which
client to which machine. No business data, no payloads, no event log.
"""

from __future__ import annotations

import abc
import asyncio
import secrets
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from nini_relay.protocol import dumps


class PairingCodeTaken(Exception):
    """A caller-supplied `code` is already bound to another machine."""


@dataclass(slots=True)
class PairingCode:
    code: str
    machine_id: str
    # `deadline` drives expiry (immune to wall-clock jumps); `expires_at` is
    # what the API returns.
    deadline: float
    expires_at: datetime


@dataclass
class Channel:
    """One bridged client session. Owned by the registry while open."""

    ch: str
    machine_id: str
    client: Any
    agent: AgentConn | None
    client_ip: str
    created_at: datetime
    created_at_mono: float
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    closed: bool = False
    frames_c2m: int = 0
    frames_m2c: int = 0

    async def send(self, obj: dict[str, Any]) -> bool:
        """Send one control frame to the client. False when the socket is gone."""
        async with self.send_lock:
            try:
                await self.client.send_text(dumps(obj))
                return True
            except Exception:  # noqa: BLE001 - any transport error means "gone"
                return False


@dataclass
class AgentConn:
    """One machine (service daemon) connection."""

    machine_id: str
    key: str
    ws: Any
    conn_id: str
    ip: str
    connected_at: datetime
    last_pong: float = field(default_factory=time.monotonic)
    channels: dict[str, Channel] = field(default_factory=dict)
    closed: bool = False
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    async def send(self, obj: dict[str, Any]) -> bool:
        async with self.send_lock:
            try:
                await self.ws.send_text(dumps(obj))
                return True
            except Exception:  # noqa: BLE001
                return False

    @property
    def alive(self) -> bool:
        return not self.closed


class Registry(abc.ABC):
    """Routing state seam. Swap for Redis in V2 without touching the app layer."""

    # machines -------------------------------------------------------------
    @abc.abstractmethod
    def bind_agent(self, conn: AgentConn) -> AgentConn | None: ...

    @abc.abstractmethod
    def unbind_agent(self, conn: AgentConn) -> bool: ...

    @abc.abstractmethod
    def get_agent(self, machine_id: str) -> AgentConn | None: ...

    @abc.abstractmethod
    def machine_key(self, machine_id: str) -> str | None: ...

    # pairing --------------------------------------------------------------
    @abc.abstractmethod
    def issue_pairing_code(
        self, machine_id: str, ttl: float, code: str | None = None
    ) -> PairingCode: ...

    @abc.abstractmethod
    def resolve_code(self, code: str) -> str | None: ...

    @abc.abstractmethod
    def purge_expired_codes(self) -> int: ...

    # channels -------------------------------------------------------------
    @abc.abstractmethod
    def open_channel(self, agent: AgentConn, client: Any, client_ip: str) -> Channel: ...

    @abc.abstractmethod
    def drop_channel(self, ch: str) -> Channel | None: ...

    @abc.abstractmethod
    def get_channel(self, ch: str) -> Channel | None: ...

    # health ---------------------------------------------------------------
    @abc.abstractmethod
    def counts(self) -> tuple[int, int]: ...


class InMemoryRegistry(Registry):
    def __init__(self) -> None:
        self._agents: dict[str, AgentConn] = {}
        self._machine_keys: dict[str, str] = {}
        self._codes: dict[str, PairingCode] = {}
        self._channels: dict[str, Channel] = {}
        self._ch_seq = 0
        self._conn_seq = 0

    # -- machines ----------------------------------------------------------
    def bind_agent(self, conn: AgentConn) -> AgentConn | None:
        self._conn_seq += 1
        conn.conn_id = f"conn-{self._conn_seq:04d}"
        old = self._agents.get(conn.machine_id)
        if old is not None and old is not conn:
            old.closed = True  # new connection wins; old one is being kicked
        self._agents[conn.machine_id] = conn
        self._machine_keys.setdefault(conn.machine_id, conn.key)
        return old if old is not conn else None

    def unbind_agent(self, conn: AgentConn) -> bool:
        current = self._agents.get(conn.machine_id)
        if current is conn:
            self._agents.pop(conn.machine_id, None)
            return True
        return False

    def get_agent(self, machine_id: str) -> AgentConn | None:
        conn = self._agents.get(machine_id)
        if conn is None or conn.closed:
            return None
        return conn

    def machine_key(self, machine_id: str) -> str | None:
        return self._machine_keys.get(machine_id)

    # -- pairing -----------------------------------------------------------
    def issue_pairing_code(
        self, machine_id: str, ttl: float, code: str | None = None
    ) -> PairingCode:
        self.purge_expired_codes()
        if code is not None:
            existing = self._codes.get(code)
            if existing is not None and existing.machine_id != machine_id:
                raise PairingCodeTaken(code)
        else:
            code = self._new_code()
        # One live code per machine: re-requesting invalidates the old one.
        self._revoke_machine_codes(machine_id)
        now = time.monotonic()
        entry = PairingCode(
            code=code,
            machine_id=machine_id,
            deadline=now + ttl,
            expires_at=datetime.now(UTC) + timedelta(seconds=ttl),
        )
        self._codes[code] = entry
        return entry

    def resolve_code(self, code: str) -> str | None:
        entry = self._codes.get(code)
        if entry is None:
            return None
        if entry.deadline <= time.monotonic():
            self._codes.pop(code, None)  # lazy reclamation
            return None
        return entry.machine_id

    def purge_expired_codes(self) -> int:
        now = time.monotonic()
        expired = [code for code, entry in self._codes.items() if entry.deadline <= now]
        for code in expired:
            self._codes.pop(code, None)
        return len(expired)

    def code_count(self) -> int:
        return len(self._codes)

    def _revoke_machine_codes(self, machine_id: str) -> int:
        doomed = [code for code, entry in self._codes.items() if entry.machine_id == machine_id]
        for code in doomed:
            self._codes.pop(code, None)
        return len(doomed)

    def _new_code(self) -> str:
        for _ in range(1000):
            candidate = f"{secrets.randbelow(1_000_000):06d}"
            if candidate not in self._codes:
                return candidate
        raise RuntimeError("pairing code space exhausted")  # pragma: no cover

    # -- channels ----------------------------------------------------------
    def open_channel(self, agent: AgentConn, client: Any, client_ip: str) -> Channel:
        self._ch_seq += 1
        ch = f"ch_{self._ch_seq:06d}"
        channel = Channel(
            ch=ch,
            machine_id=agent.machine_id,
            client=client,
            agent=agent,
            client_ip=client_ip,
            created_at=datetime.now(UTC),
            created_at_mono=time.monotonic(),
        )
        self._channels[ch] = channel
        agent.channels[ch] = channel
        return channel

    def drop_channel(self, ch: str) -> Channel | None:
        channel = self._channels.pop(ch, None)
        if channel is None:
            return None
        if channel.agent is not None:
            channel.agent.channels.pop(ch, None)
        return channel

    def get_channel(self, ch: str) -> Channel | None:
        return self._channels.get(ch)

    def channels_of(self, agent: AgentConn) -> list[Channel]:
        return list(agent.channels.values())

    # -- health ------------------------------------------------------------
    def counts(self) -> tuple[int, int]:
        machines = sum(1 for conn in self._agents.values() if not conn.closed)
        return machines, len(self._channels)
