"""Runtime settings for the relay (env-overridable, no config file)."""

from __future__ import annotations

import os
from dataclasses import dataclass, fields

from nini_relay.privacy import SHARE_PEER_ENV
from nini_relay.protocol import MAX_PAYLOAD_BYTES, message_guard


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    value = _env_float(name, float(default))
    return int(value)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_hosts(name: str, default: tuple[str, ...]) -> tuple[str, ...]:
    """Comma-separated host allow-list; unset/blank keeps the default."""
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    hosts = tuple(h.strip().lower() for h in raw.split(",") if h.strip())
    return hosts or default


@dataclass(frozen=True, slots=True)
class Settings:
    """Tunables. Tests build these directly; production reads `NINI_RELAY_*`."""

    # Heartbeat: relay pings every `ping_interval`; drop the peer when no pong
    # arrived for `pong_timeout` seconds.
    ping_interval: float = 25.0
    pong_timeout: float = 60.0
    # Pairing codes. The code itself stays short-lived (5 min) on purpose: it is
    # the thing a human types, so a leaked code must die quickly.
    pairing_ttl: float = 300.0
    max_pairing_ttl: float = 3600.0
    # Reconnect tokens minted on the first successful code route. Default is a
    # finite 7 days (contract §22): a stolen token must not stay usable forever.
    # `<= 0` opts out to "never expires", revoked only when the machine key
    # rotates or the machine is dropped.
    client_token_ttl: float = 604800.0
    # Registry backend (contract §20): memory (single process) or redis (shared
    # machine keys + code hashes). `env` is the redis key namespace: nini:{env}:
    backend: str = "memory"
    redis_url: str = "redis://127.0.0.1:6379/0"
    # `backend = "file"`: where the SQLite registry lives (mount it as a volume).
    registry_path: str = "~/.nini/relay/registry.db"
    env: str = "dev"
    # Frame limits. `max_payload_bytes` is the cap on one decoded bridged payload
    # (16 MiB by default: fits an 8 MiB contract §15 RPC body and a 10 MiB
    # contract §41 `files.raw` base64 result). `max_message_bytes` caps the raw
    # JSON text frame; leave it None to derive it from the payload cap.
    max_payload_bytes: int = MAX_PAYLOAD_BYTES
    max_message_bytes: int | None = None
    # Connection rate limit per IP.
    rate_limit_per_min: int = 60
    rate_limit_window: float = 60.0
    # Set when the relay sits behind a trusted reverse proxy.
    trust_proxy: bool = False
    log_level: str = "INFO"
    # uvicorn access log: off by default, and masked (network prefix) when on.
    access_log: bool = False
    # Privacy: the client address is kept in memory only (rate-limit key) and is
    # never logged, persisted or handed to machines. `share_peer` re-enables the
    # legacy `peer` field on the `open` frame for old machines; default off.
    share_peer: bool = False
    # Admin dashboard (`/admin`, `/admin/api/stats`, `/metrics`). Empty means the
    # dashboard is not mounted at all: the routes answer 404, not 401, so an
    # unconfigured relay never advertises that it has one. Non-empty requires
    # `Authorization: Bearer <token>` (never `?token=`).
    admin_token: str = ""
    # WeChat JS-SDK signing for the public share pages (`/wx/jsconfig`). Both
    # `wx_appid` and `wx_secret` must be set; otherwise the route answers 404
    # (same pattern as `admin_token`). `wx_allowed_hosts` is the allow-list of
    # hosts whose page URLs may be signed — never sign the whole internet with
    # the app's ticket.
    wx_appid: str = ""
    wx_secret: str = ""
    wx_allowed_hosts: tuple[str, ...] = ("nini.flygpt.cc",)
    # Signature requests per IP per minute: a page view mints one signature, so
    # this is separate from (and more generous than) the connection limiter.
    wx_rate_limit_per_min: int = 120

    def __post_init__(self) -> None:
        if self.max_message_bytes is None:
            object.__setattr__(self, "max_message_bytes", message_guard(self.max_payload_bytes))

    def frame_limit(self) -> int:
        """Raw JSON text frame cap. Always at least `message_guard(payload)`."""
        return self.max_message_bytes or message_guard(self.max_payload_bytes)

    @classmethod
    def from_env(cls) -> Settings:
        defaults = {f.name: f.default for f in fields(cls)}
        # `NINI_RELAY_MAX_PAYLOAD` (contract-aligned name); the older
        # `NINI_RELAY_MAX_PAYLOAD_BYTES` is still accepted for compatibility.
        payload_bytes = _env_int(
            "NINI_RELAY_MAX_PAYLOAD",
            _env_int("NINI_RELAY_MAX_PAYLOAD_BYTES", defaults["max_payload_bytes"]),
        )
        return cls(
            ping_interval=_env_float("NINI_RELAY_PING_INTERVAL", defaults["ping_interval"]),
            pong_timeout=_env_float("NINI_RELAY_PONG_TIMEOUT", defaults["pong_timeout"]),
            pairing_ttl=_env_float("NINI_RELAY_PAIRING_TTL", defaults["pairing_ttl"]),
            max_pairing_ttl=_env_float("NINI_RELAY_MAX_PAIRING_TTL", defaults["max_pairing_ttl"]),
            client_token_ttl=_env_float(
                "NINI_RELAY_CLIENT_TOKEN_TTL", defaults["client_token_ttl"]
            ),
            backend=os.environ.get("NINI_RELAY_BACKEND", defaults["backend"]),
            redis_url=os.environ.get("NINI_RELAY_REDIS_URL", defaults["redis_url"]),
            registry_path=os.environ.get("NINI_RELAY_REGISTRY_PATH", defaults["registry_path"]),
            env=os.environ.get("NINI_RELAY_ENV", defaults["env"]),
            max_payload_bytes=payload_bytes,
            max_message_bytes=_env_int(
                "NINI_RELAY_MAX_MESSAGE_BYTES", message_guard(payload_bytes)
            ),
            rate_limit_per_min=_env_int(
                "NINI_RELAY_RATE_LIMIT_PER_MIN", defaults["rate_limit_per_min"]
            ),
            rate_limit_window=_env_float(
                "NINI_RELAY_RATE_LIMIT_WINDOW", defaults["rate_limit_window"]
            ),
            trust_proxy=_env_bool("NINI_RELAY_TRUST_PROXY", defaults["trust_proxy"]),
            log_level=os.environ.get("NINI_RELAY_LOG_LEVEL", defaults["log_level"]),
            access_log=_env_bool("NINI_RELAY_ACCESS_LOG", defaults["access_log"]),
            share_peer=_env_bool(SHARE_PEER_ENV, defaults["share_peer"]),
            admin_token=os.environ.get("NINI_RELAY_ADMIN_TOKEN", defaults["admin_token"]),
            wx_appid=os.environ.get("NINI_RELAY_WX_APPID", defaults["wx_appid"]),
            wx_secret=os.environ.get("NINI_RELAY_WX_SECRET", defaults["wx_secret"]),
            wx_allowed_hosts=_env_hosts(
                "NINI_RELAY_WX_ALLOWED_HOSTS", defaults["wx_allowed_hosts"]
            ),
            wx_rate_limit_per_min=_env_int(
                "NINI_RELAY_WX_RATE_LIMIT_PER_MIN", defaults["wx_rate_limit_per_min"]
            ),
        )
