"""Persisted §17 key material (`~/.nini/pairing.json`, mode 0600).

Why a file at all: `key = HKDF(shared || sha256(code), …)` needs the *digest* of
the pairing code, not the code. Keeping digests only in RAM meant that a service
restart silently broke every `?ct=` reconnect (contract v1.3 §22 allows those for
7 days): the relay token was still valid, but the machine could no longer derive
the same AES key. This store fixes that without ever storing a pairing code.

File shape (exactly the structure the contract asks for)::

    {
      "<base64url(sha256(canonical_code))>": {
        "machine_id": "mac-1",
        "client_token_hash": null,
        "expires_at": "2026-12-09T06:58:11Z"
      }
    }

`client_token_hash` is `null` in v1: the relay mints client tokens and only tells
the *client*, so the machine never learns them. The field exists so a future
relay→machine event can bind a digest to the token that opened it.

What is on disk is exactly what the relay already stores (`code_hash`): inverting
it is a 2^50 brute force of a 10-char Crockford code, i.e. it is not a secret the
relay does not already have. The plaintext code never leaves the machine's
`nini pair` output.

Expiry mirrors the relay's `client_token_ttl`: a digest that is no longer
usable for a `?ct=` reconnect is pruned on load and on every write. `expires_at`
is `null` for a digest that never expires (the relay's default); the
`MAX_ENTRIES` cap still bounds the file. Entries for another `machine_id` are
dropped too (machine.json replaced).
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import logging
import math
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nini_service.pairing import normalize_pairing_code

log = logging.getLogger("nini_service.pairing_store")

FILE_NAME = "pairing.json"
# Legacy default (7 days); `None` means a digest never expires. The relay now
# mints non-expiring client tokens, so the machine keeps digests by count.
DEFAULT_TTL_S: float | None = None
MAX_ENTRIES = 64


def pairing_path(home: str | Path) -> Path:
    return Path(home).expanduser() / FILE_NAME


def code_sha256(code: str) -> str:
    """`base64url(sha256(utf8(canonical_code)))` — the §16 code hash, unpadded."""
    digest = hashlib.sha256(normalize_pairing_code(code).encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def digest_bytes(key: str) -> bytes:
    value = str(key).replace("-", "+").replace("_", "/")
    value += "=" * (-len(value) % 4)
    return base64.b64decode(value)


def iso_utc(ts: float) -> str:
    return (
        datetime.fromtimestamp(float(ts), UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    )


def parse_iso(text: Any) -> float | None:
    if not isinstance(text, str) or not text:
        return None
    value = text.strip()
    if value.endswith("Z"):
        value = f"{value[:-1]}+00:00"
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.timestamp()


@dataclass(slots=True)
class PairingEntry:
    code_sha256: str
    machine_id: str
    client_token_hash: str | None
    # `None` = never expires (the relay token has no TTL either).
    expires_at: float | None

    def as_json(self) -> dict[str, Any]:
        return {
            "machine_id": self.machine_id,
            "client_token_hash": self.client_token_hash,
            "expires_at": iso_utc(self.expires_at) if self.expires_at is not None else None,
        }


class PairingStore:
    """`~/.nini/pairing.json`: digests only, pruned by TTL and machine identity."""

    def __init__(
        self,
        path: str | Path,
        machine_id: str,
        *,
        ttl: float | None = DEFAULT_TTL_S,
        persist: bool = True,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.path = Path(path)
        self.machine_id = machine_id
        self.ttl = None if ttl is None else float(ttl)
        self.persist = bool(persist)
        self.clock = clock
        self._entries: dict[str, PairingEntry] = {}

    # -- public API ----------------------------------------------------
    def load(self) -> int:
        """Read the file, keeping only live entries for this machine."""
        if not self.persist:
            return 0
        raw = self._read()
        entries: dict[str, PairingEntry] = {}
        for key, value in raw.items():
            entry = _parse_entry(key, value)
            if entry is None:
                continue
            if entry.machine_id != self.machine_id:
                continue
            if entry.expires_at is not None and entry.expires_at <= self.clock():
                continue
            entries[key] = entry
        self._entries = entries
        if len(entries) != len(raw):
            # Something expired / belonged to a previous machine: rewrite so the
            # file never accumulates dead digests.
            self._save()
        return len(entries)

    def add(self, code: str, *, client_token_hash: str | None = None) -> PairingEntry:
        key = code_sha256(code)
        entry = PairingEntry(
            code_sha256=key,
            machine_id=self.machine_id,
            client_token_hash=client_token_hash,
            expires_at=self.clock() + self.ttl if self.ttl is not None else None,
        )
        self._entries[key] = entry
        self._evict()
        self._save()
        return entry

    def digests(self) -> list[bytes]:
        if self.prune():
            self._save()
        return [digest_bytes(key) for key in self._entries]

    def entries(self) -> list[PairingEntry]:
        self.prune()
        return list(self._entries.values())

    def prune(self) -> int:
        now = self.clock()
        dead = [
            key
            for key, entry in self._entries.items()
            if entry.expires_at is not None and entry.expires_at <= now
        ]
        for key in dead:
            self._entries.pop(key, None)
        return len(dead)

    # -- plumbing ------------------------------------------------------
    def _evict(self) -> None:
        if len(self._entries) <= MAX_ENTRIES:
            return
        # Evict the soonest-to-expire first; a never-expiring digest sorts last
        # so the durable pairings survive a burst of one-off codes.
        ordered = sorted(
            self._entries.values(),
            key=lambda entry: math.inf if entry.expires_at is None else entry.expires_at,
        )
        for entry in ordered[: len(self._entries) - MAX_ENTRIES]:
            self._entries.pop(entry.code_sha256, None)

    def _read(self) -> dict[str, Any]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError):
            log.warning("%s is unreadable; starting with no stored digests", self.path)
            return {}
        if not isinstance(raw, dict):
            log.warning("%s is not a JSON object; ignoring it", self.path)
            return {}
        return raw

    def _save(self) -> None:
        if not self.persist:
            return
        payload = {key: entry.as_json() for key, entry in self._entries.items()}
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            temporary = self.path.with_suffix(self.path.suffix + ".tmp")
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(payload, indent=2, sort_keys=True) + "\n")
            os.replace(temporary, self.path)
            with contextlib.suppress(OSError):
                os.chmod(self.path, 0o600)
        except OSError:
            log.warning(
                "could not persist %s; a reconnect after restart will need re-pairing",
                self.path,
            )


def _parse_entry(key: Any, value: Any) -> PairingEntry | None:
    if not isinstance(key, str) or not isinstance(value, dict):
        return None
    if "expires_at" not in value:  # v1 always wrote it; a missing key is corrupt
        return None
    machine_id = value.get("machine_id")
    raw_expiry = value.get("expires_at")
    if raw_expiry is None:
        expires_at: float | None = None  # explicit "never"
    else:
        expires_at = parse_iso(raw_expiry)
        if expires_at is None:
            return None
    if not isinstance(machine_id, str) or not machine_id:
        return None
    token_hash = value.get("client_token_hash")
    return PairingEntry(
        code_sha256=key,
        machine_id=machine_id,
        client_token_hash=token_hash if isinstance(token_hash, str) else None,
        expires_at=expires_at,
    )


__all__ = [
    "DEFAULT_TTL_S",
    "FILE_NAME",
    "MAX_ENTRIES",
    "PairingEntry",
    "PairingStore",
    "code_sha256",
    "digest_bytes",
    "iso_utc",
    "pairing_path",
    "parse_iso",
]
