"""Runtime settings for nini-game-room (env-overridable, no config file)."""

from __future__ import annotations

import os
from dataclasses import dataclass, fields


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    try:
        return float(raw)
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    return int(_env_float(name, float(default)))


@dataclass(frozen=True, slots=True)
class Settings:
    """Tunables. Tests build these directly; production reads ``NINI_GAME_ROOM_*``."""

    reconnect_grace: float = 10.0
    room_ttl: float = 1800.0
    sweep_interval: float = 0.1
    max_rooms: int = 10_000
    max_message_bytes: int = 64 * 1024
    max_relay_payload_bytes: int = 16 * 1024
    rate_limit_messages: int = 120
    rate_limit_window: float = 10.0
    log_level: str = "INFO"

    @classmethod
    def from_env(cls) -> Settings:
        defaults = {f.name: f.default for f in fields(cls)}
        return cls(
            reconnect_grace=_env_float(
                "NINI_GAME_ROOM_RECONNECT_GRACE", defaults["reconnect_grace"]
            ),
            room_ttl=_env_float("NINI_GAME_ROOM_TTL", defaults["room_ttl"]),
            sweep_interval=_env_float("NINI_GAME_ROOM_SWEEP_INTERVAL", defaults["sweep_interval"]),
            max_rooms=_env_int("NINI_GAME_ROOM_MAX_ROOMS", defaults["max_rooms"]),
            max_message_bytes=_env_int(
                "NINI_GAME_ROOM_MAX_MESSAGE_BYTES", defaults["max_message_bytes"]
            ),
            max_relay_payload_bytes=_env_int(
                "NINI_GAME_ROOM_MAX_RELAY_PAYLOAD_BYTES", defaults["max_relay_payload_bytes"]
            ),
            rate_limit_messages=_env_int(
                "NINI_GAME_ROOM_RATE_LIMIT", defaults["rate_limit_messages"]
            ),
            rate_limit_window=_env_float(
                "NINI_GAME_ROOM_RATE_WINDOW", defaults["rate_limit_window"]
            ),
            log_level=os.environ.get("NINI_GAME_ROOM_LOG_LEVEL", defaults["log_level"]),
        )
