"""Relay client: the daemon dials **out** so NAT-bound users are reachable (§14).

The relay (`apps/nini-relay`) forwards opaque base64 frames between a machine
(this daemon) and paired clients. This module is the machine half:

* `RelayConfig` — where to connect and who we are. Env wins (`NINI_RELAY_URL`,
  `NINI_MACHINE_ID`, `NINI_MACHINE_KEY`), then `~/.nini/machine.json`, which is
  created on first use with a stable `machine_id` (`<hostname>-<6 chars>`) and a
  32-byte urlsafe `machine_key`, mode 0600.
* The relay itself is **on by default**: with no env and no `relay_url` in
  `machine.json` the daemon dials the official relay (`DEFAULT_RELAY_URL`).
  `NINI_RELAY_URL=off|none|disabled|""`, `NINI_RELAY_ENABLED=0|false|no`, or
  `"enabled": false` / `"relay_url": null` in `machine.json` turn it off. A
  self-hosted URL (env or file) takes precedence over the default.
* `RelayClient` — one long-lived connection with 1/2/4/8/16/30 s backoff that
  *never* gives up. It answers `ping`, turns every relay `open` into a virtual
  session and every relay `close` into that session's teardown.
* `RelayChannel` — a `SocketLike` (see `nini_service.ws.SocketLike`) whose
  buffered frames are `frame` payloads. `ws.serve_stream()` runs on it, so relay
  sessions are literally `/ws` sessions: hello, `since` replay, heartbeat,
  ping/pong, the prompt shortcut and RPC all reuse the same code.

Nothing here parses events or holds business state: a dropped connection closes
every virtual session (releasing their subscriptions) and the client keeps
redialling.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import os
import secrets
import socket
import string
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from nini_service.e2e import E2EFailed, server_handshake
from nini_service.pairing import display_pairing_code, generate_pairing_code, pairing_code_hash
from nini_service.pairing_store import (
    ROLE_ADMIN,
    ROLE_HOST,
    ROLE_MEMBER,
    PairingEntry,
    PairingStore,
    iso_utc,
)

log = logging.getLogger("nini_service.relay")

DEFAULT_BACKOFF: tuple[float, ...] = (1.0, 2.0, 4.0, 8.0, 16.0, 30.0)
#: The official relay every install dials unless configured otherwise. Kept out
#: of `machine.json` on purpose: an upgrade can move it without a migration.
DEFAULT_RELAY_URL = "wss://relay.flygpt.cc"
#: `NINI_RELAY_URL` values that mean "do not connect at all" (the relay stays
#: optional). An empty string counts as off too, so `NINI_RELAY_URL=` in a unit
#: file cannot silently fall back to the official relay in a test.
RELAY_OFF_VALUES = frozenset({"off", "none", "disabled"})
MACHINE_KEY_BYTES = 32
MACHINE_ID_SUFFIX = 6
ID_ALPHABET = string.ascii_lowercase + string.digits
AGENT_PATH = "/v1/agent"
PAIRING_PATH = "/v1/pairing"
# v1.3: the service owns the code and registers only its hash.
PAIRING_REGISTER_PATH = "/v1/pairing/register"
# v1.3 §19: old key authenticates the swap, relay kicks the old connection (4409).
MACHINE_ROTATE_PATH = "/v1/machine/rotate"
# Relays older than v1.3 do not have these routes; fall back to `POST /v1/pairing`.
MISSING_ROUTES = {404, 405, 501}
#: Frames are JSON text carrying one bridged payload. The relay's default cap
#: is 16 MiB of decoded payload (T1003: sized for a 10 MiB `files.raw` result
#: base64'd inside `rpc.result`, while an 8 MiB rpc `body` still fits). The
#: websockets client's `max_size` is the *text* frame (base64 of the payload +
#: the control envelope), so derive it the same way the relay does.
RELAY_MAX_PAYLOAD = 16 * 1024 * 1024
RELAY_MAX_MESSAGE = (RELAY_MAX_PAYLOAD * 4) // 3 + 4096
# A client may open with {"type":"resume","since":n}; give it a moment to arrive
# before replaying from 0, and never longer than this.
DEFAULT_RESUME_GRACE = 0.1
# §17 key material must survive as long as a reconnect token can. The relay now
# mints non-expiring tokens by default (`client_token_ttl <= 0`), so digests are
# kept until the count cap evicts them (`MAX_ENTRIES`) instead of being pruned by
# time. `None` = never expire.
CODE_RETENTION_S: float | None = None
MAX_REMEMBERED_CODES = 64


# --------------------------------------------------------------------- errors
class RelayOffline(RuntimeError):
    """The relay is disabled or not connected right now."""


class RelayError(RuntimeError):
    """The relay answered a machine request with an error."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


# --------------------------------------------------------------------- config
def _env(environ: dict[str, str], key: str) -> str | None:
    value = environ.get(key)
    if value is None:
        return None
    value = value.strip()
    return value or None


def _truthy(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"1", "true", "yes", "on"}:
            return True
        if lowered in {"0", "false", "no", "off"}:
            return False
    return default


def generate_machine_id(hostname: str | None = None) -> str:
    raw = (hostname or socket.gethostname() or "nini").split(".")[0].lower()
    host = "".join(char if char.isalnum() or char == "-" else "-" for char in raw).strip("-")
    host = host or "nini"
    suffix = "".join(secrets.choice(ID_ALPHABET) for _ in range(MACHINE_ID_SUFFIX))
    return f"{host[:56]}-{suffix}"


def generate_machine_key() -> str:
    return secrets.token_urlsafe(MACHINE_KEY_BYTES)


def normalize_agent_url(relay_url: str) -> str:
    """Accept `wss://host`, `wss://host/v1/agent` or `wss://host/` alike."""
    value = relay_url.strip()
    if not value:
        raise ValueError("relay url is empty")
    parts = urlsplit(value)
    if parts.scheme not in {"ws", "wss"}:
        raise ValueError(f"relay url must be ws:// or wss://, got {parts.scheme!r}")
    path = parts.path.rstrip("/")
    if not path:
        path = AGENT_PATH
    elif not path.endswith(AGENT_PATH):
        path = f"{path}{AGENT_PATH}"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def http_base_of(agent_url: str) -> str:
    parts = urlsplit(agent_url)
    scheme = "https" if parts.scheme == "wss" else "http"
    return urlunsplit((scheme, parts.netloc, "", "", ""))


@dataclass(slots=True)
class RelayConfig:
    machine_id: str
    machine_key: str
    relay_url: str | None = None
    allow: bool = True  # persisted intent, `enabled` in machine.json
    enabled: bool = False  # computed: intent *and* a usable relay_url
    #: Where the effective URL came from: `env`, `file`, `default` (the official
    #: relay below) or `generated` (first boot: `machine.json` was just created).
    source: str = "default"
    #: True when `relay_url` was explicitly configured (env or file) and should
    #: therefore survive a rewrite of `machine.json`.
    pinned: bool = False
    #: Layer that explicitly turned the relay off (`env` / `file`); `None` when
    #: it was never turned off. Only a file-level off is persisted.
    disabled_by: str | None = None

    @property
    def agent_url(self) -> str | None:
        return normalize_agent_url(self.relay_url) if self.relay_url else None

    @property
    def http_base(self) -> str | None:
        agent = self.agent_url
        return http_base_of(agent) if agent else None

    @property
    def uses_default_url(self) -> bool:
        """The effective URL is the built-in official relay, not a pinned one."""
        return (
            self.relay_url == DEFAULT_RELAY_URL
            and not self.pinned
            and self.source in {"default", "generated"}
        )

    @property
    def source_label(self) -> str:
        """`default` / `env` / `file` / `off` — what `status` and logs print."""
        if self.relay_url is None:
            return "off"
        return "default" if self.source == "generated" else self.source

    def describe(self) -> str:
        """`wss://relay.flygpt.cc/v1/agent (default)` or `disabled (off)`."""
        if not self.enabled:
            detail = self.agent_url or self.relay_url
            if detail:
                return f"disabled — {detail} ({self.source_label})"
            return f"disabled ({self.source_label})"
        with contextlib.suppress(ValueError):
            return f"{self.agent_url} ({self.source_label})"
        return f"{self.relay_url} ({self.source_label})"

    def as_file(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "machine_id": self.machine_id,
            "machine_key": self.machine_key,
            "enabled": self.allow,
        }
        # Only pin what the user pinned: the official default stays out of the
        # file so switching to a self-hosted relay later leaves no stale URL
        # behind, and a one-run `NINI_RELAY_URL=off` writes nothing.
        if self.pinned and self.relay_url:
            payload["relay_url"] = self.relay_url
        elif self.disabled_by == "file":
            payload["relay_url"] = None
        return payload

    @classmethod
    def resolve(
        cls,
        home: str | Path,
        environ: dict[str, str] | None = None,
    ) -> RelayConfig:
        """Read env over `machine.json`, creating (and persisting) what is missing."""
        environ = dict(os.environ if environ is None else environ)
        path = machine_path(home)
        stored: dict[str, Any] = {}
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                stored = loaded
        except FileNotFoundError:
            stored = {}
        except (OSError, ValueError):
            log.warning("machine.json at %s is unreadable; regenerating", path, exc_info=True)
            stored = {}

        machine_id = (
            _env(environ, "NINI_MACHINE_ID")
            or (stored.get("machine_id") if isinstance(stored.get("machine_id"), str) else None)
            or generate_machine_id()
        )
        machine_key = (
            _env(environ, "NINI_MACHINE_KEY")
            or (stored.get("machine_key") if isinstance(stored.get("machine_key"), str) else None)
            or generate_machine_key()
        )
        relay_url, source, pinned, disabled_by = cls._resolve_url(environ, stored)
        allow = _truthy(stored.get("enabled", True), True)
        env_enabled = _env(environ, "NINI_RELAY_ENABLED")
        if env_enabled is not None:
            allow = _truthy(env_enabled, True)

        config = cls(
            machine_id=machine_id,
            machine_key=machine_key,
            relay_url=relay_url,
            allow=allow,
            enabled=allow and bool(relay_url),
            source=source,
            pinned=pinned,
            disabled_by=disabled_by,
        )
        complete = isinstance(stored.get("machine_id"), str) and isinstance(
            stored.get("machine_key"), str
        )
        if complete:
            with contextlib.suppress(OSError):
                os.chmod(path, 0o600)
        else:
            write_machine_file(path, config)
        return config

    @staticmethod
    def _resolve_url(
        environ: dict[str, str], stored: dict[str, Any]
    ) -> tuple[str | None, str, bool, str | None]:
        """Pick the effective relay URL: env, then file, then the official default.

        Returns `(url, source, pinned, disabled_by)`. `pinned` means a URL was
        explicitly configured, so `machine.json` may keep it; `disabled_by` names
        the layer that said "off" (only `file` is persisted).
        """
        raw_env = environ.get("NINI_RELAY_URL")
        env_url = _env(environ, "NINI_RELAY_URL")
        if raw_env is not None and (env_url is None or env_url.lower() in RELAY_OFF_VALUES):
            # `NINI_RELAY_URL=off|none|disabled|""` — the strongest "do not dial".
            return None, "env", False, "env"
        if env_url is not None:
            return env_url, "env", True, None

        if "relay_url" in stored:
            stored_url = stored.get("relay_url")
            if stored_url is not None and not isinstance(stored_url, str):
                log.warning(
                    "machine.json relay_url=%r is not a string; treating the relay as off",
                    stored_url,
                )
            file_url = stored_url.strip() if isinstance(stored_url, str) else ""
            if file_url:
                return file_url, "file", True, None
            # `"relay_url": null` (or "") is a deliberate opt-out.
            return None, "file", False, "file"

        return DEFAULT_RELAY_URL, ("default" if stored else "generated"), False, None


def machine_path(home: str | Path) -> Path:
    return Path(home).expanduser() / "machine.json"


def write_machine_file(path: Path, config: RelayConfig) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    payload = json.dumps(config.as_file(), indent=2) + "\n"
    temporary = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(payload)
    os.replace(temporary, path)
    with contextlib.suppress(OSError):
        os.chmod(path, 0o600)


# ------------------------------------------------------------------- backoff
def backoff_delay(attempt: int, backoff: tuple[float, ...] = DEFAULT_BACKOFF) -> float:
    """1/2/4/8/16/30 s, then 30 s forever (contract §14: never give up)."""
    if not backoff:
        return 0.0
    return float(backoff[min(max(attempt, 0), len(backoff) - 1)])


# --------------------------------------------------------------- http pairing
def _default_connect(url: str, timeout: float) -> Any:
    import websockets

    return websockets.connect(url, open_timeout=timeout, max_size=RELAY_MAX_MESSAGE)


def post_json(url: str, payload: dict[str, Any], timeout: float = 10.0) -> tuple[int, Any]:
    """POST JSON with stdlib only (no runtime httpx dependency), proxy-free."""
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"content-type": "application/json", "accept": "application/json"},
        method="POST",
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=timeout) as response:
            return int(response.status), _loads(response.read())
    except urllib.error.HTTPError as exc:
        with contextlib.suppress(Exception):
            return int(exc.code), _loads(exc.read())
        return int(exc.code), {}


def _loads(raw: bytes) -> Any:
    try:
        return json.loads(raw or b"{}")
    except ValueError:
        return {}


# -------------------------------------------------------------------- channel
class RelayChannel:
    """One bridged client as a `/ws`-shaped socket.

    Inbound `frame` payloads land in `queue` **as raw bytes**: after the §17
    handshake those bytes are ciphertext, so nothing here may assume UTF-8.
    `receive_text()` decodes them (plaintext mode) while `e2e.SecureChannel`
    wraps this class and decrypts instead.
    """

    # Contract §43: every relay channel is a guest, regardless of e2e mode.
    # `pairing_digest` is filled in by `SecureChannel` when §17 is in use.
    is_guest = True
    pairing_digest: bytes | None = None

    def __init__(self, client: RelayClient, ch: str) -> None:
        self.client = client
        self.ch = ch
        self.queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        self._pushed: list[bytes] = []
        self.closed = False
        self.task: asyncio.Task[None] | None = None
        # Appendix-1 (T805/T1247): channel listing needs non-sensitive presence
        # (established / last activity). `code_id` is set after the sealed
        # handshake identified the pairing; it is never sent on the wire.
        now = time.time()
        self.created_at = now
        self.last_activity = now
        self.code_id: str | None = None

    def snapshot(self) -> dict[str, Any]:
        """One channel's non-sensitive presence row for `/api/relay/channels`."""
        now = time.time()
        return {
            "channel": self.ch,
            "prefix": self.ch[:6],
            "created_at": iso_utc(self.created_at),
            "last_activity_at": iso_utc(self.last_activity),
            "idle_ms": max(0, int((now - self.last_activity) * 1000)),
            "closed": bool(self.closed),
        }

    async def send_json(self, data: Any) -> None:
        await self.send_payload(json.dumps(data).encode())

    async def send_text(self, data: str) -> None:
        await self.send_payload(str(data).encode())

    async def send_payload(self, payload: bytes) -> None:
        """Raw payload bytes (the client base64-encodes them inside `frame`).

        T1205: a channel that has been `shutdown()` must refuse to emit. Before
        this guard a task that survived its cancellation could still hand bytes
        to the relay after the machine had already sent `{"t":"close"}` for that
        channel; the relay-side consumer is gone and the frame is a write on a
        dead connection.
        """
        if self.closed:
            raise RuntimeError(f"relay channel {self.ch} is closed")
        self.last_activity = time.time()
        await self.client.send_payload(self.ch, payload)

    async def next_payload(self) -> bytes:
        if self._pushed:
            return self._pushed.pop(0)
        item = await self.queue.get()
        if item is None:
            raise RuntimeError(f"relay channel {self.ch} closed")
        return item

    async def receive_text(self) -> str:
        return (await self.next_payload()).decode("utf-8")

    async def close(self, code: int = 1000, reason: str = "") -> None:
        await self.client.close_channel(self.ch, reason=reason)

    async def hangup(self, reason: str = "") -> None:
        """Ask the relay to drop the bridge **without** cancelling our own task.

        Called from inside the channel's session task (handshake refusal, failed
        decryption), where `close()` would mean `await`ing itself.
        """
        await self.client.close_remote(self.ch)
        self.shutdown(reason or "closed")

    # -- relay side ----------------------------------------------------
    def feed(self, payload: bytes) -> None:
        if not self.closed:
            self.last_activity = time.time()
            self.queue.put_nowait(payload)

    def shutdown(self, reason: str = "") -> None:
        if reason:
            log.info("relay channel %s closing: %s", self.ch, reason)
        self.closed = True
        self.queue.put_nowait(None)

    async def first_text(self, timeout: float) -> str | None:
        """The client's opening frame, if it arrives inside `timeout`."""
        try:
            blob = await asyncio.wait_for(self.next_payload(), timeout)
        except TimeoutError:
            return None
        return blob.decode("utf-8")

    def push_back(self, text: str) -> None:
        self._pushed.insert(0, str(text).encode())


# --------------------------------------------------------------------- client
class RelayClient:
    """Outbound relay connection plus the virtual sessions it carries."""

    kind = "relay"

    def __init__(
        self,
        settings: Any,
        config: RelayConfig | None = None,
        *,
        app: Any | None = None,
        connect: Callable[..., Any] | None = None,
        pairing_post: Callable[..., tuple[int, Any]] | None = None,
        control_post: Callable[..., tuple[int, Any]] | None = None,
        backoff: tuple[float, ...] = DEFAULT_BACKOFF,
        resume_grace: float = DEFAULT_RESUME_GRACE,
        timeout: float = 10.0,
    ) -> None:
        self.settings = settings
        self.config = config if config is not None else RelayConfig.resolve(settings.home)
        self.app = app
        self._connect = connect
        self._pairing_post = pairing_post or post_json
        self._control_post = control_post or self._pairing_post
        self.backoff = tuple(backoff)
        self.resume_grace = float(resume_grace)
        self.timeout = float(timeout)
        self.channels: dict[str, RelayChannel] = {}
        # Per-`code_id` visit stats (in-memory; resets on restart). Counts and
        # timestamps only — never a digest, device name or IP (T866/T908).
        self._pairing_visits: dict[str, dict[str, Any]] = {}
        self._task: asyncio.Task[None] | None = None
        self._stop: asyncio.Event | None = None
        self._ready: asyncio.Event | None = None
        self._ws: Any | None = None
        self._send_lock: asyncio.Lock | None = None
        self._attempt = 0
        # §17: the KDF needs `sha256(code)`, never the code itself. The digests
        # live in the daemon database (`guest_users.codes`, schema v15) since
        # T824 — one row per *person*, with the codes they hold — so a `?ct=`
        # reconnect keeps working after a restart and two codes can belong to
        # one human. `persist=False` when NINI_E2E=off: a disabled feature
        # writes nothing and migrates nothing (in-memory database).
        self.pairing = PairingStore(
            settings.db_path,
            self.config.machine_id,
            ttl=CODE_RETENTION_S,
            persist=settings.e2e_required,
        )
        self.pairing.load()

    # -- introspection ------------------------------------------------
    @property
    def enabled(self) -> bool:
        return bool(self.config.enabled and self.config.relay_url)

    @property
    def connected(self) -> bool:
        return self._ready is not None and self._ready.is_set()

    @property
    def paired_clients(self) -> int:
        return len(self.channels)

    @property
    def agent_url(self) -> str | None:
        with contextlib.suppress(ValueError):
            return self.config.agent_url
        return None

    def status(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "connected": self.connected,
            "relay_url": self.agent_url,
            "machine_id": self.config.machine_id,
            "paired_clients": self.paired_clients,
            # T799: how many codes this machine can hand out right now (live =
            # enabled user, unrevoked, unexpired, minted under this machine id).
            # A count only — the roster with `created_at`/`user_name` is
            # `GET /api/relay/pairings`, and a code is always a digest.
            "pairings": self.pairing_count(),
            # Where the URL came from (`default` / `env` / `file` / `off`) so
            # `nini status`, `/api/info` and clients can label "official relay".
            "source": self.config.source_label,
            "default_url": self.config.uses_default_url,
        }

    def channels_snapshot(self) -> list[dict[str, Any]]:
        """Open relay channels (non-sensitive presence; host/admin only route)."""
        rows = [channel.snapshot() for channel in self.channels.values()]
        rows.sort(key=lambda row: (row["created_at"] or "", row["channel"]))
        return rows

    def pairing_activity(self) -> dict[str, dict[str, Any]]:
        """`code_id -> {connected, connections, last_active_at (epoch)}`."""
        out: dict[str, dict[str, Any]] = {}
        for code_id, stats in self._pairing_visits.items():
            out[code_id] = {
                "connected": 0,
                "connections": int(stats.get("connections") or 0),
                "last_active_at": stats.get("last_active_at"),
            }
        for channel in self.channels.values():
            code_id = getattr(channel, "code_id", None)
            if not code_id:
                continue
            entry = out.setdefault(
                code_id, {"connected": 0, "connections": 0, "last_active_at": None}
            )
            entry["connected"] += 1
            last = getattr(channel, "last_activity", None)
            if last and (not entry["last_active_at"] or last > entry["last_active_at"]):
                entry["last_active_at"] = last
        return out

    def _note_pairing_connect(self, channel: RelayChannel, code_id: str | None) -> None:
        if not code_id:
            return
        channel.code_id = code_id
        stats = self._pairing_visits.setdefault(code_id, {"connections": 0, "last_active_at": None})
        stats["connections"] = int(stats.get("connections") or 0) + 1
        stats["last_active_at"] = time.time()

    def _note_pairing_close(self, channel: RelayChannel) -> None:
        code_id = getattr(channel, "code_id", None)
        if not code_id:
            return
        stats = self._pairing_visits.setdefault(code_id, {"connections": 0, "last_active_at": None})
        last = getattr(channel, "last_activity", None)
        if last and (not stats["last_active_at"] or last > stats["last_active_at"]):
            stats["last_active_at"] = last

    def pairing_count(self) -> int:
        """Live codes for this machine (what `status.pairings` reports).

        A broken store must not break `GET /api/relay/status` — the count is
        diagnostics, and a client that cannot read it still pairs.
        """
        with contextlib.suppress(Exception):
            return len(self.pairing.entries())
        return 0

    def bind(self, app: Any) -> RelayClient:
        self.app = app
        return self

    # -- §17 key material ---------------------------------------------
    def remember_code(
        self,
        code: str,
        *,
        client_token_hash: str | None = None,
        role: str = ROLE_MEMBER,
    ) -> PairingEntry:
        """Persist `sha256(canonical code)` so later channels can derive the key.

        Returns the entry so a caller that has the only plaintext copy
        (`request_pair`) can answer with the code's `id` (= digest) and
        `created_at` without a second read. Only the digest is stored.
        T1299: `role` is used when the code creates a new user (default member).
        """
        return self.pairing.add(code, client_token_hash=client_token_hash, role=role)

    def code_digests(self) -> list[bytes]:
        return self.pairing.digests()

    # -- lifecycle ----------------------------------------------------
    async def start(self) -> None:
        if not self.enabled or self._task is not None:
            return
        log.info("relay: %s", self.config.describe())
        self._stop = asyncio.Event()
        self._ready = asyncio.Event()
        self._send_lock = asyncio.Lock()
        self._task = asyncio.create_task(self._run(), name="nini-relay")

    async def stop(self) -> None:
        if self._stop is not None:
            self._stop.set()
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        await self._close_channels("shutdown")
        self._ready = None

    async def _run(self) -> None:
        assert self._stop is not None
        while not self._stop.is_set():
            try:
                await self._connect_once()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - redial on *any* failure
                # The relay is on by default, so a machine with no network would
                # otherwise print a warning every 30 s forever. Keep the first
                # failures loud (the user just found out), then drop to debug
                # with a periodic reminder.
                if self._attempt < 3 or self._attempt % 20 == 0:
                    log.warning("relay connection failed: %r", exc)
                else:
                    log.debug("relay connection failed: %r", exc)
            finally:
                await self._teardown()
            if self._stop.is_set():
                return
            delay = backoff_delay(self._attempt, self.backoff)
            self._attempt += 1
            if self._attempt <= 3:
                log.info("relay reconnect in %.1fs (attempt %d)", delay, self._attempt)
            else:
                log.debug("relay reconnect in %.1fs (attempt %d)", delay, self._attempt)
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stop.wait(), delay)

    async def _connect_once(self) -> None:
        if not self.enabled:
            return
        url = self.agent_url
        if url is None:
            return
        query = urllib.parse.urlencode(
            {"machine": self.config.machine_id, "key": self.config.machine_key}
        )
        connector = self._connect
        if connector is None:

            def connector(target: str) -> Any:
                return _default_connect(target, self.timeout)

        async with connector(f"{url}?{query}") as ws:
            self._ws = ws
            try:
                await self._pump(ws)
            finally:
                self._ws = None

    async def _pump(self, ws: Any) -> None:
        async for raw in ws:
            if isinstance(raw, bytes | bytearray | memoryview):
                log.debug("relay sent a binary frame; ignoring")
                continue
            try:
                message = json.loads(raw)
            except ValueError:
                log.warning("relay control frame is not JSON; ignoring")
                continue
            if not isinstance(message, dict):
                continue
            await self._handle(message)

    async def _handle(self, message: dict[str, Any]) -> None:
        kind = message.get("t")
        if kind == "ready":
            self._attempt = 0
            if self._ready is not None:
                self._ready.set()
            log.info("relay connected as %s at %s", self.config.machine_id, self.agent_url)
        elif kind == "open":
            await self._open_channel(str(message.get("ch") or ""))
        elif kind == "close":
            await self._close_channel_local(str(message.get("ch") or ""), message.get("reason"))
        elif kind == "frame":
            channel = self.channels.get(str(message.get("ch") or ""))
            if channel is None:
                return
            try:
                payload = base64.b64decode(str(message.get("payload") or ""), validate=True)
            except (ValueError, TypeError):
                log.warning("relay frame payload is not base64; dropping")
                return
            channel.feed(payload)
        elif kind == "ping":
            await self._send({"t": "pong"})
        elif kind == "error":
            log.warning("relay error: %s %s", message.get("code"), message.get("message") or "")

    async def _open_channel(self, ch: str) -> None:
        if not ch:
            return
        if ch in self.channels:
            # The relay reuses channel ids across reconnects; the new session wins.
            await self._close_channel_local(ch, "reopened")
        channel = RelayChannel(self, ch)
        self.channels[ch] = channel
        channel.task = asyncio.create_task(self._serve(channel), name=f"nini-relay-{ch}")
        log.info("relay channel %s opened", ch)

    async def _serve(self, channel: RelayChannel) -> None:
        from nini_service.guest_policy import code_id_of
        from nini_service.ws import serve_stream

        socket: Any = channel
        try:
            if self.settings.e2e_required:
                # Contract §17: nothing is served, not even `server.hello`, before
                # the handshake. A failure already told the client `e2e_failed`.
                try:
                    socket = await server_handshake(channel, self.code_digests())
                except E2EFailed:
                    return
            digest = getattr(socket, "pairing_digest", None)
            self._note_pairing_connect(channel, code_id_of(digest))
            since = await self._resume_since(socket)
            await serve_stream(socket, self.app, since)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - one bad client never kills the relay link
            log.warning("relay channel %s session failed", channel.ch, exc_info=True)
        finally:
            self._note_pairing_close(channel)
            self.channels.pop(channel.ch, None)
            channel.shutdown()

    async def _resume_since(self, socket: Any) -> int:
        """Clients may open with `{"type":"resume","since":n}` to skip history."""
        if self.resume_grace <= 0:
            return 0
        try:
            first = await socket.first_text(self.resume_grace)
        except RuntimeError:
            return 0
        except E2EFailed:
            return 0
        if first is None:
            return 0
        try:
            frame = json.loads(first)
        except ValueError:
            frame = None
        if isinstance(frame, dict) and frame.get("type") in {"resume", "hello"}:
            since = frame.get("since")
            if isinstance(since, int) and since >= 0:
                return since
        socket.push_back(first)
        return 0

    async def _teardown(self) -> None:
        if self._ready is not None:
            self._ready.clear()
        await self._close_channels("disconnected")

    async def _close_channels(self, reason: str) -> None:
        channels = list(self.channels.values())
        for channel in channels:
            channel.shutdown(reason)
        for channel in channels:
            task = channel.task
            if task is None or task.done():
                continue
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self.channels.clear()

    async def _close_channel_local(self, ch: str, reason: Any = None) -> None:
        # T1205: same order as `_serve`'s finally — shut the channel down, await
        # its task, and only then drop it from the table. Popping first left a
        # window where the dict said "gone" while the task was still running.
        channel = self.channels.get(ch)
        if channel is None:
            return
        channel.shutdown(str(reason or "closed"))
        if channel.task is not None and not channel.task.done():
            channel.task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await channel.task
        if self.channels.get(ch) is channel:
            self.channels.pop(ch, None)

    # -- outbound frames ----------------------------------------------
    async def _send(self, message: dict[str, Any]) -> None:
        ws = self._ws
        if ws is None:
            raise RelayOffline("relay is not connected")
        lock = self._send_lock
        if lock is None:
            await ws.send(json.dumps(message, separators=(",", ":")))
            return
        async with lock:
            await ws.send(json.dumps(message, separators=(",", ":")))

    async def send_payload(self, ch: str, payload: bytes) -> None:
        # T1205: the transport refuses to write on a channel that is not open
        # (closed or already dropped). Callers keep the channel object, so this
        # is the second liveness gate behind `RelayChannel.send_payload`.
        channel = self.channels.get(ch)
        if channel is None or channel.closed:
            raise RuntimeError(f"relay channel {ch} is closed")
        await self._send(
            {"t": "frame", "ch": ch, "payload": base64.b64encode(payload).decode("ascii")}
        )

    async def close_channel(self, ch: str, reason: str = "") -> None:
        if ch in self.channels:
            with contextlib.suppress(RelayOffline, OSError, RuntimeError):
                await self._send({"t": "close", "ch": ch})
        await self._close_channel_local(ch, reason or "closed")

    async def close_remote(self, ch: str, reason: str = "") -> None:
        """Only tell the relay to drop the bridge; keep the local session task."""
        with contextlib.suppress(RelayOffline, OSError, RuntimeError):
            await self._send({"t": "close", "ch": ch})

    # -- pairing ------------------------------------------------------
    async def request_pair(
        self,
        ttl: float | None = None,
        *,
        single_use: bool = False,
        admin: bool = False,
        host: bool = False,
    ) -> dict[str, Any]:
        """Mint a pairing code locally, register its hash with the relay (§16).

        `single_use=False` by default at this layer: one code onboards CLI + web +
        mobile (`nini pair` prints it once), which is how the three-end E2E works.
        The relay's own default stays `true` when the field is omitted.

        T1299: `admin=True` creates the code's new guest user with
        `role == "admin"` (the caller, `POST /api/relay/pair`, is already
        gated on `is_super_admin`). T1303: `host=True` creates `role == "host"`
        (host-level guest, minted only by a real host). The response carries
        the effective `role`; a collision that would not land on the requested
        role is refused instead of answered with a downgraded code.
        """
        if admin and host:
            raise RelayError("admin and host cannot both be requested")
        if host:
            role = ROLE_HOST
        elif admin:
            role = ROLE_ADMIN
        else:
            role = ROLE_MEMBER
        base = self.config.http_base
        if not self.enabled or base is None:
            raise RelayOffline("relay is not configured")
        if not self.connected:
            raise RelayOffline("relay is not connected")

        code = generate_pairing_code()
        payload: dict[str, Any] = {
            "machine": self.config.machine_id,
            "key": self.config.machine_key,
            "code_hash": pairing_code_hash(code),
            "single_use": single_use,
        }
        if ttl is not None:
            payload["ttl"] = ttl
        status, body = await asyncio.to_thread(
            self._pairing_post, f"{base}{PAIRING_REGISTER_PATH}", payload, self.timeout
        )
        if status in MISSING_ROUTES:
            return await self._legacy_pair(base, ttl, role=role)
        if status != 200:
            message = body.get("message") if isinstance(body, dict) else None
            raise RelayError(message or f"relay refused pairing (status {status})", status=status)
        entry = self.remember_code(code, role=role)
        effective_role = self._effective_pair_role(entry, role)
        return {
            # The **only** place the plaintext code ever appears (T799): it is
            # not stored, not logged and not published on the event stream.
            "code": display_pairing_code(code),
            # T799: the code's stable identity and birthday, so a host UI can
            # say "this one is the iPhone, minted 10 minutes ago" without ever
            # holding the code. `pairing_id` (uuid, T872) is the address the
            # roster uses — a UI can carry it into PATCH/DELETE and reconcile
            # the row. `id` is `base64url(sha256(canonical_code))` and appears
            # **only here**, next to the plaintext it hashes (§44.3's one
            # exemption, T866): it is deprecated since T872 — new clients use
            # `pairing_id`; the roster never carries the digest.
            "pairing_id": entry.id,
            "id": entry.code_sha256,
            "created_at": iso_utc(entry.created_at) if entry.created_at else None,
            "expires_at": body.get("expires_at") if isinstance(body, dict) else None,
            "relay_url": self.agent_url,
            "machine_id": self.config.machine_id,
            "single_use": single_use,
            "role": effective_role,
        }

    def _effective_pair_role(self, entry: PairingEntry, requested: str) -> str:
        """The role the minted code actually carries; refuse a silent downgrade.

        `PairingStore.add` never promotes an existing user when a colliding code
        is re-added (T1299), so an `admin=True` / `host=True` request that
        landed on an existing user of another role must fail instead of
        answering with a downgraded (or different) code. The requested role
        must match the actual role **exactly** for both privileged roles.
        """
        actual = self.pairing.role_for_code(entry.code_sha256)
        if requested in (ROLE_ADMIN, ROLE_HOST) and actual != requested:
            raise RelayError(f"pairing code collides with an existing {actual} entry; retry")
        return actual

    async def _legacy_pair(
        self, base: str, ttl: float | None, *, role: str = ROLE_MEMBER
    ) -> dict[str, Any]:
        """v1.2 relay (no `/v1/pairing/register`): let it mint the 6-digit code."""
        payload: dict[str, Any] = {
            "machine": self.config.machine_id,
            "key": self.config.machine_key,
        }
        if ttl is not None:
            payload["ttl"] = ttl
        status, body = await asyncio.to_thread(
            self._pairing_post, f"{base}{PAIRING_PATH}", payload, self.timeout
        )
        if status != 200 or not isinstance(body, dict) or not body.get("code"):
            message = body.get("message") if isinstance(body, dict) else None
            raise RelayError(message or f"relay refused pairing (status {status})", status=status)
        entry = self.remember_code(str(body["code"]), role=role)
        effective_role = self._effective_pair_role(entry, role)
        return {
            "code": str(body["code"]),
            # T872: same stable addressing key as the roster; `id` is the
            # deprecated digest exemption (§44.3 / §49.1).
            "pairing_id": entry.id,
            "id": entry.code_sha256,
            "created_at": iso_utc(entry.created_at) if entry.created_at else None,
            "expires_at": body.get("expires_at"),
            "relay_url": self.agent_url,
            "machine_id": self.config.machine_id,
            "role": effective_role,
        }

    # -- key rotation --------------------------------------------------
    async def rotate_key(self, new_key: str | None = None) -> dict[str, Any]:
        """§19: relay authenticates the swap with the old key, then we persist + redial.

        Ordering matters: the relay must accept the new key *before* we drop the
        old one, otherwise a restart would leave this machine unable to connect.
        """
        if not self.enabled:
            raise RelayOffline("relay is not enabled")
        base = self.config.http_base
        if base is None:
            raise RelayOffline("relay is not configured")

        old_key = self.config.machine_key
        candidate = new_key or generate_machine_key()
        status, body = await asyncio.to_thread(
            self._control_post,
            f"{base}{MACHINE_ROTATE_PATH}",
            {
                "machine": self.config.machine_id,
                "old_key": old_key,
                "new_key": candidate,
            },
            self.timeout,
        )
        if status != 200:
            message = body.get("message") if isinstance(body, dict) else None
            raise RelayError(message or f"relay refused rotation (status {status})", status=status)

        updated = replace(self.config, machine_key=candidate)
        write_machine_file(machine_path(self.settings.home), updated)
        self.config = updated
        rotated_at = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        log.info("machine key rotated; redialling relay as %s", self.config.machine_id)
        await self.reconnect()
        # T907: the new machine_key is persisted above and never sent back on
        # the wire. It is a credential (same class as a password) and no client
        # uses it: the daemon is the only holder that authenticates to the relay.
        return {"rotated_at": rotated_at}

    async def reconnect(self) -> None:
        """Drop the current link (if any) and dial again with the current config."""
        stopped = self._task is not None
        await self.stop()
        if stopped or self.enabled:
            await self.start()
