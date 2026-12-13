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
        "expires_at": "2026-12-09T06:58:11Z",
        "id": "9f0c…uuid…",
        "label": "访客"
      }
    }

`client_token_hash` is `null` in v1: the relay mints client tokens and only tells
the *client*, so the machine never learns them. The field exists so a future
relay→machine event can bind a digest to the token that opened it.

What is on disk is exactly what the relay already stores (`code_hash`): inverting
it is a 2^50 brute force of a 10-char Crockford code, i.e. it is not a secret the
relay does not already have. The plaintext code never leaves the machine's
`nini pair` output.

`id` (T816) is the **stable identity** of a pairing, and `label` is the display
name a human gave it (default 「访客」). Both are what a message author points at:
the digest is a credential (a strategy key, never shown), while `id` is a uuid
that survives a code rotation and a restart, so history and the participant
roster can keep saying "the visitor" long after the code is gone. A file written
before T816 gains an `id` on first load and is rewritten once; the digest stays
the *storage key* (it is what the KDF needs), but it is never part of any public
projection — `as_json()` carries `id`/`label`/`expires_at` only, and
`to_record()` (the on-disk shape) is the only writer of `machine_id` /
`client_token_hash`.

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
import uuid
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
DEFAULT_LABEL = "访客"
"""What a pairing is called until a human renames it (T816)."""
LABEL_MAX = 64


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


def new_entry_id() -> str:
    """A stable pairing identity: a uuid4 hex. Never the code digest."""
    return uuid.uuid4().hex


def clean_label(value: Any) -> str:
    """A display name: trimmed, single-line, bounded; blank means the default."""
    if not isinstance(value, str):
        return DEFAULT_LABEL
    text = " ".join(value.split())
    return text[:LABEL_MAX] or DEFAULT_LABEL


@dataclass(slots=True)
class PairingEntry:
    code_sha256: str
    machine_id: str
    client_token_hash: str | None
    # `None` = never expires (the relay token has no TTL either).
    expires_at: float | None
    #: Stable identity (T816) — what a message author, a participant row and a
    #: rename all point at. Generated on first sight; never a digest.
    id: str = ""
    #: Display name; a snapshot of this value is stored per message.
    label: str = DEFAULT_LABEL

    def as_json(self) -> dict[str, Any]:
        """**Public** projection: what a REST caller may see.

        No `code_sha256`, no `machine_id`, no `client_token_hash`: every one of
        them is a digest or a machine key, and the pairing identity a UI needs is
        exactly `id` + `label` + expiry. Tests grep whole response bodies for
        `sha256`/digest material, so this shape is the contract.
        """
        return {
            "id": self.id,
            "label": self.label,
            "expires_at": iso_utc(self.expires_at) if self.expires_at is not None else None,
        }

    def to_record(self) -> dict[str, Any]:
        """The **on-disk** shape (the file is keyed by the digest already)."""
        return {
            "machine_id": self.machine_id,
            "client_token_hash": self.client_token_hash,
            "expires_at": iso_utc(self.expires_at) if self.expires_at is not None else None,
            "id": self.id,
            "label": self.label,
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
        """Read the file, keeping only live entries for this machine.

        A file written before T816 has no `id` / `label`; one is minted on the
        way in and the file is rewritten in the same pass, so the identity a
        message already points at never changes on a *second* restart.
        """
        if not self.persist:
            return 0
        raw = self._read()
        entries: dict[str, PairingEntry] = {}
        minted = 0
        for key, value in raw.items():
            entry, created = _parse_entry(key, value)
            if entry is None:
                continue
            minted += int(created)
            if entry.machine_id != self.machine_id:
                continue
            if entry.expires_at is not None and entry.expires_at <= self.clock():
                continue
            entries[key] = entry
        self._entries = entries
        if len(entries) != len(raw) or minted:
            # Something expired / belonged to a previous machine / predates the
            # `id` column: rewrite so the file neither accumulates dead digests
            # nor keeps minting a fresh identity on every boot.
            self._save()
        return len(entries)

    def add(
        self,
        code: str,
        *,
        client_token_hash: str | None = None,
        label: str | None = None,
    ) -> PairingEntry:
        """Remember one code; **re-adding the same code keeps its identity.**

        Pairing is multi-use (CLI + web + mobile share one code), so `add` is
        called again for a code that is already known. Muting the entry would
        strand every message already attributed to its previous `id`, so the
        existing `id` (and a custom label) is preserved and only the digest-bound
        fields are refreshed.
        """
        key = code_sha256(code)
        existing = self._entries.get(key)
        entry = PairingEntry(
            code_sha256=key,
            machine_id=self.machine_id,
            client_token_hash=client_token_hash,
            expires_at=self.clock() + self.ttl if self.ttl is not None else None,
            id=existing.id if existing is not None else new_entry_id(),
            label=(
                clean_label(label)
                if label is not None
                else (existing.label if existing else DEFAULT_LABEL)
            ),
        )
        self._entries[key] = entry
        self._evict()
        self._save()
        return entry

    def entry_for(self, code_id: str | None) -> PairingEntry | None:
        """The entry a `code_id` (pairing digest) names, or ``None``.

        This is the actor → identity hop: `actor.code_id` is the digest the
        handshake matched, and it is the storage key. The returned entry's `id` /
        `label` are the *public* half.
        """
        if not code_id:
            return None
        self.prune()
        return self._entries.get(code_id)

    def by_id(self, entry_id: str | None) -> PairingEntry | None:
        """The entry a stable `PairingEntry.id` names, or ``None``."""
        if not entry_id:
            return None
        self.prune()
        for entry in self._entries.values():
            if entry.id == entry_id:
                return entry
        return None

    def set_label(self, entry_id: str, label: str) -> PairingEntry | None:
        """Rename one pairing. Returns the entry, or ``None`` for an unknown id.

        The rename is **not** retroactive: each message keeps the label it was
        written with (a snapshot), which is what makes the row say who was there
        at the time rather than who they are now.
        """
        entry = self.by_id(entry_id)
        if entry is None:
            return None
        entry.label = clean_label(label)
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
        payload = {key: entry.to_record() for key, entry in self._entries.items()}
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


def _parse_entry(key: Any, value: Any) -> tuple[PairingEntry | None, bool]:
    """``(entry, minted_id)`` for one stored pair; ``(None, False)`` when unusable.

    ``minted_id`` tells :meth:`PairingStore.load` it has to rewrite the file:
    an entry written before T816 has no `id`, and without the rewrite every boot
    would hand history a *different* identity.
    """
    if not isinstance(key, str) or not isinstance(value, dict):
        return None, False
    if "expires_at" not in value:  # v1 always wrote it; a missing key is corrupt
        return None, False
    machine_id = value.get("machine_id")
    raw_expiry = value.get("expires_at")
    if raw_expiry is None:
        expires_at: float | None = None  # explicit "never"
    else:
        expires_at = parse_iso(raw_expiry)
        if expires_at is None:
            return None, False
    if not isinstance(machine_id, str) or not machine_id:
        return None, False
    token_hash = value.get("client_token_hash")
    raw_id = value.get("id")
    entry_id = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else ""
    minted = not entry_id
    if minted:
        entry_id = new_entry_id()
    label = value.get("label")
    return (
        PairingEntry(
            code_sha256=key,
            machine_id=machine_id,
            client_token_hash=token_hash if isinstance(token_hash, str) else None,
            expires_at=expires_at,
            id=entry_id,
            label=clean_label(label) if isinstance(label, str) else DEFAULT_LABEL,
        ),
        minted,
    )


__all__ = [
    "DEFAULT_LABEL",
    "DEFAULT_TTL_S",
    "LABEL_MAX",
    "FILE_NAME",
    "MAX_ENTRIES",
    "PairingEntry",
    "PairingStore",
    "clean_label",
    "new_entry_id",
    "code_sha256",
    "digest_bytes",
    "iso_utc",
    "pairing_path",
    "parse_iso",
]
