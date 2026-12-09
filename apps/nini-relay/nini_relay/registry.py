"""Routing state for the relay: machines, pairing codes and channels.

`Registry` is the seam between the relay app and its store (contract v1.3 §20).
Two implementations ship in v1:

* `InMemoryRegistry` — one process, no dependencies (default).
* `RedisRegistry` — shared `machine -> key` and `code_hash -> machine` state in
  Redis so several relay instances agree on who may pair. Atomic single-use
  consumption is a Lua script (`consume_code`).

Deliberately *not* shared: live websockets and channels. A bridged client can
only travel through the process that owns the machine socket, so those maps stay
local (see the relay README for the known horizontal-scaling gap).

Pairing codes are stored **only as hashes** (contract §16): the plaintext code
exists in exactly two places — the service that generated it and the response of
the legacy `POST /v1/pairing` call that had to mint a 6-digit code for old
clients. Nothing in this module can hold a plaintext code.
"""

from __future__ import annotations

import abc
import asyncio
import json
import math
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from nini_relay.protocol import dumps


class PairingCodeTaken(Exception):
    """A `code_hash` is already bound to another machine."""


@dataclass(slots=True)
class CodeEntry:
    """One registered pairing code. `code_hash` only — never the code."""

    code_hash: str
    machine_id: str
    single_use: bool = True
    # `deadline` (monotonic) drives in-memory expiry, immune to wall-clock jumps;
    # `expires_at` is what the API returns to the service. `math.inf` / `None`
    # means "no expiry" (`ttl <= 0`): the code lives until it is superseded,
    # consumed, or the machine is dropped.
    deadline: float = math.inf
    expires_at: datetime | None = None
    legacy: bool = False

    def expired(self, now: float | None = None) -> bool:
        return self.deadline <= (time.monotonic() if now is None else now)


@dataclass(slots=True)
class ClientToken:
    """A reconnect credential: the relay stores `sha256(token)` only.

    Minted on the first successful code route so an auto-reconnecting client does
    not have to burn another single-use pairing code. `deadline = inf` /
    `expires_at = None` means it never expires; it is still revoked by a machine
    key rotation or `drop_machine`.
    """

    token_hash: str
    machine_id: str
    deadline: float = math.inf
    expires_at: datetime | None = None

    def expired(self, now: float | None = None) -> bool:
        return self.deadline <= (time.monotonic() if now is None else now)


@dataclass
class Channel:
    """One bridged client session. Owned by the registry while open.

    No client address is stored: the relay only counts connections per address in
    the limiter, so a channel carries the socket and counters and nothing else.
    """

    ch: str
    machine_id: str
    client: Any
    agent: AgentConn | None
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
    """One machine (service daemon) connection. Holds no client address."""

    machine_id: str
    key: str
    ws: Any
    conn_id: str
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
    """Store seam.

    Store-backed calls are `async` so Redis can be driven without blocking the
    loop. Connection and channel bookkeeping stays synchronous: it touches live
    websockets that must be usable from `finally:` teardown paths.
    """

    # -- machines: shared store ------------------------------------------
    @abc.abstractmethod
    async def register_machine(self, machine_id: str, key: str) -> None: ...

    @abc.abstractmethod
    async def drop_machine(self, machine_id: str) -> bool: ...

    @abc.abstractmethod
    async def machine_key(self, machine_id: str) -> str | None: ...

    # -- machines: live connections (local) ------------------------------
    @abc.abstractmethod
    def bind_agent(self, conn: AgentConn) -> AgentConn | None: ...

    @abc.abstractmethod
    def unbind_agent(self, conn: AgentConn) -> bool: ...

    @abc.abstractmethod
    def get_agent(self, machine_id: str) -> AgentConn | None: ...

    # -- pairing codes: shared store -------------------------------------
    @abc.abstractmethod
    async def register_code(
        self,
        machine_id: str,
        code_hash: str,
        *,
        ttl: float,
        single_use: bool = True,
        legacy: bool = False,
    ) -> CodeEntry: ...

    @abc.abstractmethod
    async def resolve_code(self, code_hash: str) -> CodeEntry | None: ...

    @abc.abstractmethod
    async def consume_code(self, code_hash: str) -> str | None: ...

    @abc.abstractmethod
    async def purge_expired_codes(self) -> int: ...

    # -- reconnect tokens: shared store ----------------------------------
    @abc.abstractmethod
    async def register_client_token(
        self, machine_id: str, token_hash: str, *, ttl: float
    ) -> ClientToken: ...

    @abc.abstractmethod
    async def resolve_client_token(self, token_hash: str) -> str | None: ...

    @abc.abstractmethod
    async def revoke_client_token(self, token_hash: str) -> bool: ...

    @abc.abstractmethod
    async def revoke_machine_tokens(self, machine_id: str) -> int: ...

    # -- channels (local) ------------------------------------------------
    @abc.abstractmethod
    def bind_channel(self, agent: AgentConn, client: Any) -> Channel: ...

    @abc.abstractmethod
    def drop_channel(self, ch: str) -> Channel | None: ...

    @abc.abstractmethod
    def get_channel(self, ch: str) -> Channel | None: ...

    @abc.abstractmethod
    def channels_of(self, agent: AgentConn) -> list[Channel]: ...

    # -- health -----------------------------------------------------------
    @abc.abstractmethod
    def counts(self) -> tuple[int, int]: ...

    async def aclose(self) -> None:  # noqa: B027 - optional hook, memory needs no teardown
        """Release store resources (no-op for memory)."""

    def describe(self) -> str:
        return type(self).__name__


class _LocalSockets:
    """Live connection + channel bookkeeping shared by every backend."""

    def __init__(self) -> None:
        self._agents: dict[str, AgentConn] = {}
        self._channels: dict[str, Channel] = {}
        self._ch_seq = 0
        self._conn_seq = 0

    # -- agents ----------------------------------------------------------
    def bind_agent(self, conn: AgentConn) -> AgentConn | None:
        self._conn_seq += 1
        conn.conn_id = f"conn-{self._conn_seq:04d}"
        old = self._agents.get(conn.machine_id)
        if old is not None and old is not conn:
            old.closed = True  # new connection wins; old one is being kicked
        self._agents[conn.machine_id] = conn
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

    # -- channels --------------------------------------------------------
    def bind_channel(self, agent: AgentConn, client: Any) -> Channel:
        self._ch_seq += 1
        ch = f"ch_{self._ch_seq:06d}"
        channel = Channel(
            ch=ch,
            machine_id=agent.machine_id,
            client=client,
            agent=agent,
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

    def counts(self) -> tuple[int, int]:
        machines = sum(1 for conn in self._agents.values() if not conn.closed)
        return machines, len(self._channels)


class InMemoryRegistry(_LocalSockets, Registry):
    """Single-process registry: dicts behind the same interface."""

    def __init__(self) -> None:
        super().__init__()
        self._machine_keys: dict[str, str] = {}
        self._codes: dict[str, CodeEntry] = {}  # keyed by code_hash
        self._tokens: dict[str, ClientToken] = {}  # keyed by token_hash

    # -- machines --------------------------------------------------------
    async def register_machine(self, machine_id: str, key: str) -> None:
        self._machine_keys[machine_id] = key

    async def drop_machine(self, machine_id: str) -> bool:
        self._machine_keys.pop(machine_id, None)
        for digest in [h for h, e in self._codes.items() if e.machine_id == machine_id]:
            self._codes.pop(digest, None)
        await self.revoke_machine_tokens(machine_id)
        return True

    async def machine_key(self, machine_id: str) -> str | None:
        return self._machine_keys.get(machine_id)

    # -- pairing ---------------------------------------------------------
    async def register_code(
        self,
        machine_id: str,
        code_hash: str,
        *,
        ttl: float,
        single_use: bool = True,
        legacy: bool = False,
    ) -> CodeEntry:
        await self.purge_expired_codes()
        existing = self._codes.get(code_hash)
        if existing is not None and existing.machine_id != machine_id:
            raise PairingCodeTaken(code_hash)
        # One live code per machine: re-requesting invalidates the previous one.
        self._revoke_machine_codes(machine_id)
        now = time.monotonic()
        entry = CodeEntry(
            code_hash=code_hash,
            machine_id=machine_id,
            single_use=single_use,
            deadline=now + ttl if ttl > 0 else math.inf,
            expires_at=datetime.now(UTC) + timedelta(seconds=ttl) if ttl > 0 else None,
            legacy=legacy,
        )
        self._codes[code_hash] = entry
        return entry

    async def resolve_code(self, code_hash: str) -> CodeEntry | None:
        entry = self._codes.get(code_hash)
        if entry is None:
            return None
        if entry.expired():
            self._codes.pop(code_hash, None)  # lazy reclamation
            return None
        return entry

    async def consume_code(self, code_hash: str) -> str | None:
        entry = await self.resolve_code(code_hash)
        if entry is None:
            return None
        if entry.single_use:
            # Single-threaded event loop: pop() is the atomic consumption.
            self._codes.pop(code_hash, None)
        return entry.machine_id

    async def purge_expired_codes(self) -> int:
        now = time.monotonic()
        expired = [digest for digest, entry in self._codes.items() if entry.deadline <= now]
        for digest in expired:
            self._codes.pop(digest, None)
        return len(expired)

    def _revoke_machine_codes(self, machine_id: str) -> int:
        doomed = [digest for digest, entry in self._codes.items() if entry.machine_id == machine_id]
        for digest in doomed:
            self._codes.pop(digest, None)
        return len(doomed)

    def code_count(self) -> int:
        return len(self._codes)

    # -- reconnect tokens -------------------------------------------------
    async def register_client_token(
        self, machine_id: str, token_hash: str, *, ttl: float
    ) -> ClientToken:
        now = time.monotonic()
        token = ClientToken(
            token_hash=token_hash,
            machine_id=machine_id,
            deadline=now + ttl if ttl > 0 else math.inf,
            expires_at=datetime.now(UTC) + timedelta(seconds=ttl) if ttl > 0 else None,
        )
        self._tokens[token_hash] = token
        return token

    async def resolve_client_token(self, token_hash: str) -> str | None:
        token = self._tokens.get(token_hash)
        if token is None:
            return None
        if token.expired():
            self._tokens.pop(token_hash, None)
            return None
        return token.machine_id

    async def revoke_client_token(self, token_hash: str) -> bool:
        return self._tokens.pop(token_hash, None) is not None

    async def revoke_machine_tokens(self, machine_id: str) -> int:
        doomed = [h for h, t in self._tokens.items() if t.machine_id == machine_id]
        for token_hash in doomed:
            self._tokens.pop(token_hash, None)
        return len(doomed)

    def token_count(self) -> int:
        return len(self._tokens)

    def describe(self) -> str:
        return "InMemoryRegistry"


class RedisRegistry(_LocalSockets, Registry):
    """Shared machine keys and pairing-code hashes in Redis (contract §20).

    Key layout under `prefix` (default `nini:{env}:`):

    * `machine:<machine_id>` — JSON `{"key": ...}`. No TTL: an offline machine
      keeps its identity so it can reconnect (and old keys stay revoked).
    * `code:<code_hash>` — JSON `{"machine","single_use","legacy"}` with the
      pairing TTL. Single-use codes are claimed with `GETDEL`, which is atomic on
      the server (contract §20 allows `SET NX`/atomic primitives, no Lua needed).
    * `mcode:<machine_id>` — set of that machine's live code hashes, used to
      revoke the previous code when a new one is issued.
    * `ct:<token_hash>` — machine id, 7-day TTL: reconnect credentials.
    * `mct:<machine_id>` — set of that machine's token hashes, for revocation.
    """

    def __init__(
        self,
        url: str = "redis://127.0.0.1:6379/0",
        *,
        prefix: str = "nini:dev:",
        client: Any | None = None,
    ) -> None:
        super().__init__()
        self.url = url
        self.prefix = prefix
        self._client = client

    # -- plumbing --------------------------------------------------------
    @property
    def client(self) -> Any:
        if self._client is None:
            import redis.asyncio as aioredis

            self._client = aioredis.from_url(
                self.url, decode_responses=True, socket_connect_timeout=5
            )
        return self._client

    def _k(self, suffix: str) -> str:
        return f"{self.prefix}{suffix}"

    async def aclose(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            try:
                await client.aclose()
            except Exception:  # noqa: BLE001 - shutdown must not raise
                pass

    def describe(self) -> str:
        return f"RedisRegistry({self.url})"

    # -- machines --------------------------------------------------------
    async def register_machine(self, machine_id: str, key: str) -> None:
        await self.client.set(self._k(f"machine:{machine_id}"), json.dumps({"key": key}))

    async def drop_machine(self, machine_id: str) -> bool:
        codes = await self.client.smembers(self._k(f"mcode:{machine_id}"))
        pipe = self.client.pipeline()
        pipe.delete(self._k(f"machine:{machine_id}"))
        if codes:
            pipe.delete(*[self._k(f"code:{digest}") for digest in codes])
        pipe.delete(self._k(f"mcode:{machine_id}"))
        await pipe.execute()
        await self.revoke_machine_tokens(machine_id)
        return True

    async def machine_key(self, machine_id: str) -> str | None:
        raw = await self.client.get(self._k(f"machine:{machine_id}"))
        if not raw:
            return None
        try:
            value = json.loads(raw).get("key")
        except ValueError:  # pragma: no cover - corrupt key entry
            return None
        return value if isinstance(value, str) else None

    # -- pairing ---------------------------------------------------------
    async def register_code(
        self,
        machine_id: str,
        code_hash: str,
        *,
        ttl: float,
        single_use: bool = True,
        legacy: bool = False,
    ) -> CodeEntry:
        key = self._k(f"code:{code_hash}")
        owner = await self.resolve_code(code_hash)
        if owner is not None and owner.machine_id != machine_id:
            raise PairingCodeTaken(code_hash)

        await self._revoke_machine_codes(machine_id)

        value = json.dumps(
            {
                "machine": machine_id,
                "single_use": single_use,
                "legacy": legacy,
            }
        )
        pipe = self.client.pipeline()
        if ttl > 0:
            millis = max(1, int(round(ttl * 1000)))
            pipe.set(key, value, px=millis)
        else:  # no expiry: only revocation / machine drop removes it
            millis = 0
            pipe.set(key, value)
        pipe.sadd(self._k(f"mcode:{machine_id}"), code_hash)
        if millis:
            pipe.pexpire(self._k(f"mcode:{machine_id}"), millis)
        await pipe.execute()
        return CodeEntry(
            code_hash=code_hash,
            machine_id=machine_id,
            single_use=single_use,
            deadline=time.monotonic() + ttl if ttl > 0 else math.inf,
            expires_at=datetime.now(UTC) + timedelta(seconds=ttl) if ttl > 0 else None,
            legacy=legacy,
        )

    async def resolve_code(self, code_hash: str) -> CodeEntry | None:
        key = self._k(f"code:{code_hash}")
        raw = await self.client.get(key)
        if not raw:
            return None
        try:
            value = json.loads(raw)
        except ValueError:  # pragma: no cover - corrupt code entry
            return None
        ttl_ms = await self.client.pttl(key)
        if ttl_ms == -1:  # key exists with no expiry
            deadline = math.inf
            expires_at = None
        else:
            ttl = max(0.0, ttl_ms / 1000.0) if ttl_ms and ttl_ms > 0 else 0.0
            deadline = time.monotonic() + ttl
            expires_at = datetime.now(UTC) + timedelta(seconds=ttl)
        return CodeEntry(
            code_hash=code_hash,
            machine_id=str(value.get("machine") or ""),
            single_use=bool(value.get("single_use", True)),
            deadline=deadline,
            expires_at=expires_at,
            legacy=bool(value.get("legacy", False)),
        )

    async def consume_code(self, code_hash: str) -> str | None:
        key = self._k(f"code:{code_hash}")
        entry = await self.resolve_code(code_hash)
        if entry is None:
            return None
        if not entry.single_use:
            return entry.machine_id
        # Single-use: GETDEL claims the code server-side, so two concurrent
        # clients cannot both win (one of them gets nil).
        claimed = await self.client.getdel(key)
        if not claimed:
            return None
        try:
            return str(json.loads(claimed).get("machine") or "")
        except ValueError:  # pragma: no cover - corrupt code entry
            return None

    async def purge_expired_codes(self) -> int:
        return 0  # Redis TTLs do the reclaiming

    # -- reconnect tokens -------------------------------------------------
    async def register_client_token(
        self, machine_id: str, token_hash: str, *, ttl: float
    ) -> ClientToken:
        key = self._k(f"ct:{token_hash}")
        pipe = self.client.pipeline()
        if ttl > 0:
            millis = max(1, int(round(ttl * 1000)))
            pipe.set(key, machine_id, px=millis)
        else:  # no expiry: revoked only by a key rotation / machine drop
            pipe.set(key, machine_id)
        # The index outlives individual tokens; revocation prunes dead hashes.
        pipe.sadd(self._k(f"mct:{machine_id}"), token_hash)
        await pipe.execute()
        return ClientToken(
            token_hash=token_hash,
            machine_id=machine_id,
            deadline=time.monotonic() + ttl if ttl > 0 else math.inf,
            expires_at=datetime.now(UTC) + timedelta(seconds=ttl) if ttl > 0 else None,
        )

    async def resolve_client_token(self, token_hash: str) -> str | None:
        machine = await self.client.get(self._k(f"ct:{token_hash}"))
        return str(machine) if machine else None

    async def revoke_client_token(self, token_hash: str) -> bool:
        removed = await self.client.delete(self._k(f"ct:{token_hash}"))
        return bool(removed)

    async def revoke_machine_tokens(self, machine_id: str) -> int:
        index = self._k(f"mct:{machine_id}")
        hashes = await self.client.smembers(index)
        if not hashes:
            return 0
        pipe = self.client.pipeline()
        pipe.delete(*[self._k(f"ct:{digest}") for digest in hashes])
        pipe.delete(index)
        await pipe.execute()
        return len(hashes)

    async def _revoke_machine_codes(self, machine_id: str) -> int:
        index = self._k(f"mcode:{machine_id}")
        codes = await self.client.smembers(index)
        if not codes:
            return 0
        pipe = self.client.pipeline()
        pipe.delete(*[self._k(f"code:{digest}") for digest in codes])
        pipe.delete(index)
        await pipe.execute()
        return len(codes)


class FileRegistry(_LocalSockets, Registry):
    """SQLite-backed registry: state survives a relay restart, no extra service.

    Same contract as :class:`RedisRegistry`, minus horizontal sharing — one file
    holds ``machine -> key``, pairing-code hashes and reconnect tokens. This is
    what a single-container deployment needs: a recreated container keeps every
    paired client working, because the token table is on disk
    (``NINI_RELAY_BACKEND=file`` + ``NINI_RELAY_REGISTRY_PATH``).
    """

    SCHEMA = """
    CREATE TABLE IF NOT EXISTS machines (
        machine_id TEXT PRIMARY KEY,
        key TEXT NOT NULL,
        updated_at REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS codes (
        code_hash TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        single_use INTEGER NOT NULL DEFAULT 1,
        expires_at REAL,
        legacy INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL,
        expires_at REAL
    );
    CREATE INDEX IF NOT EXISTS codes_by_machine ON codes(machine_id);
    CREATE INDEX IF NOT EXISTS tokens_by_machine ON tokens(machine_id);
    """

    def __init__(self, path: str | Path) -> None:
        super().__init__()
        self.path = Path(path).expanduser()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._db = sqlite3.connect(str(self.path), check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=NORMAL")
        self._db.executescript(self.SCHEMA)
        self._db.commit()

    # -- machines --------------------------------------------------------
    async def register_machine(self, machine_id: str, key: str) -> None:
        with self._lock:
            self._db.execute(
                "INSERT INTO machines(machine_id, key, updated_at) VALUES(?,?,?)"
                " ON CONFLICT(machine_id) DO UPDATE SET key=excluded.key,"
                " updated_at=excluded.updated_at",
                (machine_id, key, time.time()),
            )
            self._db.commit()

    async def drop_machine(self, machine_id: str) -> bool:
        with self._lock:
            cursor = self._db.execute("DELETE FROM machines WHERE machine_id=?", (machine_id,))
            self._db.execute("DELETE FROM codes WHERE machine_id=?", (machine_id,))
            self._db.execute("DELETE FROM tokens WHERE machine_id=?", (machine_id,))
            self._db.commit()
        return cursor.rowcount > 0

    async def machine_key(self, machine_id: str) -> str | None:
        row = self._db.execute(
            "SELECT key FROM machines WHERE machine_id=?", (machine_id,)
        ).fetchone()
        return str(row["key"]) if row is not None else None

    # -- pairing ---------------------------------------------------------
    @staticmethod
    def _entry(row: sqlite3.Row) -> CodeEntry:
        expires = row["expires_at"]
        deadline = math.inf
        expires_at = None
        if expires is not None:
            expires_at = datetime.fromtimestamp(float(expires), UTC)
            # Stored as wall clock so it survives a restart; monotonic is only
            # used for the in-process comparison `expired()`.
            deadline = time.monotonic() + max(0.0, float(expires) - time.time())
        return CodeEntry(
            code_hash=str(row["code_hash"]),
            machine_id=str(row["machine_id"]),
            single_use=bool(row["single_use"]),
            deadline=deadline,
            expires_at=expires_at,
            legacy=bool(row["legacy"]),
        )

    async def register_code(
        self,
        machine_id: str,
        code_hash: str,
        *,
        ttl: float,
        single_use: bool = True,
        legacy: bool = False,
    ) -> CodeEntry:
        await self.purge_expired_codes()
        with self._lock:
            existing = self._db.execute(
                "SELECT machine_id FROM codes WHERE code_hash=?", (code_hash,)
            ).fetchone()
            if existing is not None and str(existing["machine_id"]) != machine_id:
                raise PairingCodeTaken(code_hash)
            # One live code per machine: a new request supersedes the old one.
            self._db.execute("DELETE FROM codes WHERE machine_id=?", (machine_id,))
            expires = time.time() + ttl if ttl > 0 else None
            self._db.execute(
                "INSERT INTO codes(code_hash, machine_id, single_use, expires_at, legacy)"
                " VALUES(?,?,?,?,?)",
                (code_hash, machine_id, 1 if single_use else 0, expires, 1 if legacy else 0),
            )
            self._db.commit()
            row = self._db.execute("SELECT * FROM codes WHERE code_hash=?", (code_hash,)).fetchone()
        return self._entry(row)

    async def resolve_code(self, code_hash: str) -> CodeEntry | None:
        row = self._db.execute("SELECT * FROM codes WHERE code_hash=?", (code_hash,)).fetchone()
        if row is None:
            return None
        entry = self._entry(row)
        if entry.expired():
            with self._lock:
                self._db.execute("DELETE FROM codes WHERE code_hash=?", (code_hash,))
                self._db.commit()
            return None
        return entry

    async def consume_code(self, code_hash: str) -> str | None:
        entry = await self.resolve_code(code_hash)
        if entry is None:
            return None
        if entry.single_use:
            with self._lock:
                self._db.execute("DELETE FROM codes WHERE code_hash=?", (code_hash,))
                self._db.commit()
        return entry.machine_id

    async def purge_expired_codes(self) -> int:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM codes WHERE expires_at IS NOT NULL AND expires_at <= ?",
                (time.time(),),
            )
            self._db.commit()
        return max(0, cursor.rowcount)

    # -- reconnect tokens -------------------------------------------------
    async def register_client_token(
        self, machine_id: str, token_hash: str, *, ttl: float
    ) -> ClientToken:
        expires = time.time() + ttl if ttl > 0 else None
        with self._lock:
            self._db.execute(
                "INSERT INTO tokens(token_hash, machine_id, expires_at) VALUES(?,?,?)"
                " ON CONFLICT(token_hash) DO UPDATE SET machine_id=excluded.machine_id,"
                " expires_at=excluded.expires_at",
                (token_hash, machine_id, expires),
            )
            self._db.commit()
        return ClientToken(
            token_hash=token_hash,
            machine_id=machine_id,
            deadline=math.inf if expires is None else time.monotonic() + ttl,
            expires_at=datetime.fromtimestamp(expires, UTC) if expires is not None else None,
        )

    async def resolve_client_token(self, token_hash: str) -> str | None:
        row = self._db.execute(
            "SELECT machine_id, expires_at FROM tokens WHERE token_hash=?", (token_hash,)
        ).fetchone()
        if row is None:
            return None
        expires = row["expires_at"]
        if expires is not None and float(expires) <= time.time():
            with self._lock:
                self._db.execute("DELETE FROM tokens WHERE token_hash=?", (token_hash,))
                self._db.commit()
            return None
        return str(row["machine_id"])

    async def revoke_client_token(self, token_hash: str) -> bool:
        with self._lock:
            cursor = self._db.execute("DELETE FROM tokens WHERE token_hash=?", (token_hash,))
            self._db.commit()
        return cursor.rowcount > 0

    async def revoke_machine_tokens(self, machine_id: str) -> int:
        with self._lock:
            cursor = self._db.execute("DELETE FROM tokens WHERE machine_id=?", (machine_id,))
            self._db.commit()
        return max(0, cursor.rowcount)

    def code_count(self) -> int:
        row = self._db.execute("SELECT COUNT(*) AS n FROM codes").fetchone()
        return int(row["n"])

    def token_count(self) -> int:
        row = self._db.execute("SELECT COUNT(*) AS n FROM tokens").fetchone()
        return int(row["n"])

    async def aclose(self) -> None:
        with self._lock:
            self._db.close()

    def describe(self) -> str:
        return f"FileRegistry({self.path})"


def build_registry(
    backend: str,
    *,
    redis_url: str,
    env: str,
    path: str | Path | None = None,
) -> Registry:
    """`NINI_RELAY_BACKEND=memory|redis|file` selector (contract §20)."""
    backend = (backend or "memory").strip().lower()
    if backend == "redis":
        return RedisRegistry(redis_url, prefix=f"nini:{env}:")
    if backend in {"file", "sqlite"}:
        target = Path(path).expanduser() if path else Path("~/.nini/relay/registry.db").expanduser()
        return FileRegistry(target)
    if backend != "memory":
        raise ValueError(f"unknown NINI_RELAY_BACKEND={backend!r} (use memory|redis|file)")
    return InMemoryRegistry()


def code_entry_json(entry: CodeEntry) -> str:
    """Debug/serialisation helper; contains the hash only, never a code."""
    return json.dumps(
        {
            "code_hash": entry.code_hash,
            "machine_id": entry.machine_id,
            "single_use": entry.single_use,
            "expires_at": entry.expires_at.isoformat() if entry.expires_at else None,
            "legacy": entry.legacy,
        }
    )


def random_legacy_code() -> str:
    """The v1 6-digit code, still minted for pre-v1.3 clients (§16 compat)."""
    return f"{secrets.randbelow(1_000_000):06d}"


__all__ = [
    "AgentConn",
    "Channel",
    "ClientToken",
    "CodeEntry",
    "InMemoryRegistry",
    "PairingCodeTaken",
    "RedisRegistry",
    "Registry",
    "build_registry",
    "code_entry_json",
    "random_legacy_code",
]
