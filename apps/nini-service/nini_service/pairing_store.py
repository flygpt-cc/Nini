"""Guest users, their pairing codes, and the §17 key material (contract §43.9).

**What changed in T824.** This module used to own one JSON file
(`~/.nini/pairing.json`) keyed by `base64url(sha256(canonical_code))`. That
shape has one code = one identity, which is wrong for the product: a person
pairs a phone *and* a laptop, and permissions, quotas and a display name belong
to the **person**, not to the device they happen to hold. So the rows now live
in the daemon database (`guest_users`, schema v15) as

    one row = one user, ``codes`` = the JSON array of codes that user holds

and a code is a *member of* a user, not a user. The old file is **migrated
once** and renamed (never deleted, never rewritten — see :meth:`PairingStore.load`).

**Why the codes stay inside the row.** A code is `(digest, label, expiry,
revocation timestamp)` and the list is always read and written as a unit ("the
codes this person holds"), 0–3 entries long. A `pairings` table would turn every
add/revoke into two-table write for that, and losing the second write would leave
a code that authenticates but belongs to nobody. The cost is that `codes` is a
read-modify-write of a whole column, which is exactly why every writer takes
`BEGIN IMMEDIATE` (see `guest_db.txn`) — and why there is a concurrency test that
races two writers and demands both codes survive.

**What is still never stored:** the pairing code itself. Only the digest, which
is what the KDF needs and what the relay already holds; inverting it is a 2^50
brute force.

**Public projection.** `PairingEntry.as_json()` is `{id, label, expires_at}`
exactly (T816, contract §44.2): `code_sha256` / `machine_id` /
`client_token_hash` are credential material and are not part of it. **No
answer names a code by its digest** (T871, §44.3): the host-only guest API used
to expose `code_id`, and a digest is the code after a ~2^50 brute force, so it
was a credential on the wire. A code is addressed by its stable `id` in every
response and in the revoke path; the digest stays where it is needed — the
stored column and the KDF (§43.9.1).
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from nini_service import guest_db
from nini_service.pairing import normalize_pairing_code

log = logging.getLogger("nini_service.pairing_store")

#: The pre-T824 file. Still read once (migration) and still the reason the
#: module knows how to parse a `machine_id`; never written again.
FILE_NAME = "pairing.json"
#: Legacy default (7 days); `None` means a code never expires.
DEFAULT_TTL_S: float | None = None
#: The old file capped live digests so it stayed small. Rows are history now,
#: so nothing is evicted; the constant survives for import compatibility.
MAX_ENTRIES = 64
DEFAULT_LABEL = "访客"
"""What a code is called until a human renames it (T816)."""
LABEL_MAX = 64
PLACEHOLDER_NAME = "未命名"
"""A migrated user's name. Never invented: the old file carried no names."""
ROLE_MEMBER = "member"
ROLE_ADMIN = "admin"
ROLE_HOST = "host"
ROLES = (ROLE_MEMBER, ROLE_ADMIN, ROLE_HOST)
NAME_MAX = 64
NOTE_MAX = 2000
EMAIL_MAX = 254
AVATAR_MAX = 512
TAGS_MAX = 16
TAG_MAX = 32


def pairing_path(home: str | Path) -> Path:
    """The legacy `pairing.json` path (migration input only)."""
    return Path(home).expanduser() / FILE_NAME


def code_sha256(code: str) -> str:
    """`base64url(sha256(utf8(canonical_code)))` — the §16 code hash, unpadded.

    This string is the `code_id` used by the policy API and by `sessions.
    owner_code_id`; it is a credential and never leaves the machine.
    """
    digest = hashlib.sha256(normalize_pairing_code(code).encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def digest_bytes(key: str) -> bytes:
    value = str(key).replace("-", "+").replace("_", "/")
    value += "=" * (-len(value) % 4)
    return base64.b64decode(value)


def iso_utc(ts: float) -> str:  # re-exported: the module's wire format
    return guest_db.iso_utc(ts)


def parse_iso(text: Any) -> float | None:
    return guest_db.parse_iso(text)


def new_entry_id() -> str:
    """A stable pairing identity: a uuid4 hex. Never the code digest."""
    return uuid.uuid4().hex


def is_entry_id(value: Any) -> bool:
    """T866/T873: a `pairing_id` is `uuid4().hex` — 32 lowercase hex chars.

    One predicate for the route shape check and the legacy migration: a
    hand-edited legacy `id` outside this shape would be listable but 404 on
    `PATCH` / `DELETE` (it is shape-rejected), so the migration mints a real
    uuid instead of preserving an unmanageable one.
    """
    return (
        isinstance(value, str)
        and len(value) == 32
        and all(ch in "0123456789abcdef" for ch in value)
    )


def new_user_id() -> str:
    """A stable user identity: a uuid4 hex (the `guest_users.id`)."""
    return uuid.uuid4().hex


def clean_label(value: Any) -> str:
    """A display name: trimmed, single-line, bounded; blank means the default."""
    if not isinstance(value, str):
        return DEFAULT_LABEL
    text = " ".join(value.split())
    return text[:LABEL_MAX] or DEFAULT_LABEL


def clean_name(value: Any) -> str:
    """A user's name: trimmed, single-line, bounded; blank is the placeholder."""
    if not isinstance(value, str):
        return PLACEHOLDER_NAME
    text = " ".join(value.split())
    return text[:NAME_MAX] or PLACEHOLDER_NAME


def clean_text(value: Any, *, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(value.split())[:limit]


def clean_tags(value: Any) -> list[str]:
    """`["朋友", "qa"]`: at most 16 tags of at most 32 chars, order kept."""
    if value is None:
        return []
    items = value.split(",") if isinstance(value, str) else value
    if not isinstance(items, Iterable):
        return []
    out: list[str] = []
    for item in items:
        if not isinstance(item, str):
            continue
        tag = " ".join(item.split())[:TAG_MAX]
        if tag and tag not in out:
            out.append(tag)
        if len(out) >= TAGS_MAX:
            break
    return out


class GuestStoreError(ValueError):
    """A refused write; the API maps each subclass to one status code."""


class NameConflict(GuestStoreError):
    """Another user already carries that name (`409`)."""


class CodeConflict(GuestStoreError):
    """That code already belongs to a different user (`409`)."""


class UserHasActiveCodes(GuestStoreError):
    """Deleting would silently drop a working code (`409`)."""


class LastAdmin(GuestStoreError):
    """Refusing to demote the only super admin (`409`)."""


class UnknownUser(GuestStoreError):
    """No such `guest_users.id` (`404`)."""


@dataclass(slots=True)
class PairingEntry:
    """One pairing code, as a member of a user.

    `code_sha256` is both the storage key inside `codes` (as `code_id`) and the
    KDF input; `id` is what a message author points at (T816) and survives a
    rename, a restart and a re-add.
    """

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
    #: The user that holds this code (`guest_users.id`, T824).
    user_id: str = ""
    #: Revoked codes keep their row (history, attribution) but stop working.
    revoked_at: float | None = None
    created_at: float | None = None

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
        """The **pre-T824 on-disk** shape, still produced for the migration.

        Kept because `pairing.json` is what a downgrade (or a hand-inspection of
        the archive the migration leaves behind) reads; the database itself
        stores :meth:`to_column` instead.
        """
        return {
            "machine_id": self.machine_id,
            "client_token_hash": self.client_token_hash,
            "expires_at": iso_utc(self.expires_at) if self.expires_at is not None else None,
            "id": self.id,
            "label": self.label,
        }

    def to_column(self) -> dict[str, Any]:
        """One element of `guest_users.codes` (the v15 column shape)."""
        return {
            "code_id": self.code_sha256,
            "id": self.id,
            "label": self.label,
            "machine_id": self.machine_id,
            "client_token_hash": self.client_token_hash,
            "created_at": iso_utc(self.created_at) if self.created_at is not None else None,
            "expires_at": iso_utc(self.expires_at) if self.expires_at is not None else None,
            "revoked_at": iso_utc(self.revoked_at) if self.revoked_at is not None else None,
        }

    def public_json(self) -> dict[str, Any]:
        """What the **host-only** guest API shows about one code.

        No `code_id` (T871): the digest is the credential, and the host does not
        need it on the wire — the stable `id` addresses the row in the revoke
        path (`DELETE /api/guest/users/{id}/codes/{entry_id}`) exactly as it
        already addresses the message author (§44.2). Keeping the digest here
        made §44.3's "no response body carries a digest" false, and a browser,
        an extension or a screenshot would carry it off the machine.
        """
        return {
            "id": self.id,
            "label": self.label,
            "created_at": iso_utc(self.created_at) if self.created_at is not None else None,
            "expires_at": iso_utc(self.expires_at) if self.expires_at is not None else None,
            "revoked_at": iso_utc(self.revoked_at) if self.revoked_at is not None else None,
        }


@dataclass(slots=True)
class GuestUser:
    """One paired person: profile, quotas, role and the codes they hold."""

    id: str
    name: str = PLACEHOLDER_NAME
    note: str = ""
    avatar: str | None = None
    email: str | None = None
    tags: list[str] = field(default_factory=list)
    enabled: bool = True
    token_quota_in: int | None = None
    token_quota_out: int | None = None
    role: str = ROLE_MEMBER
    created_at: float = 0.0
    updated_at: float = 0.0
    codes: list[PairingEntry] = field(default_factory=list)

    def live_codes(self, now: float) -> list[PairingEntry]:
        """Codes that can open a channel right now (enabled, unrevoked, unexpired).

        Machine identity is *not* checked here: that is the store's rule (a code
        minted under a previous `machine.json` may not open a channel), and this
        dataclass deliberately knows nothing about the machine it came from.
        """
        if not self.enabled:
            return []
        return [entry for entry in self.codes if _is_live(entry, now)]

    def as_json(self) -> dict[str, Any]:
        """The **host-only** projection (the roster API). Never a guest payload.

        Each code is named by its stable `id` + `label` (T871), never by the
        digest: `PairingEntry.public_json()` is the single place that decides
        what a code row may say, and it says no digest.
        """
        return {
            "id": self.id,
            "name": self.name,
            "note": self.note,
            "avatar": self.avatar,
            "email": self.email,
            "tags": list(self.tags),
            "enabled": bool(self.enabled),
            "token_quota_in": self.token_quota_in,
            "token_quota_out": self.token_quota_out,
            "role": self.role,
            "created_at": iso_utc(self.created_at) if self.created_at else None,
            "updated_at": iso_utc(self.updated_at) if self.updated_at else None,
            "codes": [entry.public_json() for entry in self.codes],
        }


def _is_live(entry: PairingEntry, now: float) -> bool:
    if entry.revoked_at is not None:
        return False
    return entry.expires_at is None or entry.expires_at > now


def _entries_from_column(raw: Any) -> list[PairingEntry]:
    """Parse `guest_users.codes`; a garbage element is skipped, never fatal."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return []
    if not isinstance(raw, list):
        return []
    out: list[PairingEntry] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        code_id = item.get("code_id")
        if not isinstance(code_id, str) or not code_id:
            continue
        created = parse_iso(item.get("created_at"))
        out.append(
            PairingEntry(
                code_sha256=code_id,
                machine_id=str(item.get("machine_id") or ""),
                client_token_hash=(
                    item.get("client_token_hash")
                    if isinstance(item.get("client_token_hash"), str)
                    else None
                ),
                expires_at=parse_iso(item.get("expires_at")),
                id=str(item.get("id") or new_entry_id()),
                label=clean_label(item.get("label")),
                revoked_at=parse_iso(item.get("revoked_at")),
                created_at=created,
            )
        )
    return out


def _column_from_entries(entries: Iterable[PairingEntry]) -> str:
    return json.dumps([entry.to_column() for entry in entries], ensure_ascii=False)


_USER_COLUMNS = (
    "id",
    "name",
    "note",
    "avatar",
    "email",
    "tags",
    "enabled",
    "token_quota_in",
    "token_quota_out",
    "codes",
    "role",
    "created_at",
    "updated_at",
)


def _tags_from_column(raw: Any) -> list[str]:
    """`guest_users.tags` is a JSON array; a bare string is still accepted."""
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("["):
            try:
                raw = json.loads(text)
            except ValueError:
                raw = [part for part in text.split(",")]
        else:
            raw = [text] if text else []
    return clean_tags(raw)


def _user_from_row(row: sqlite3.Row) -> GuestUser:
    return GuestUser(
        id=str(row["id"]),
        name=str(row["name"]),
        note=str(row["note"] or ""),
        avatar=row["avatar"],
        email=row["email"],
        tags=_tags_from_column(row["tags"]),
        enabled=bool(row["enabled"]),
        token_quota_in=row["token_quota_in"],
        token_quota_out=row["token_quota_out"],
        role=str(row["role"] or ROLE_MEMBER),
        created_at=parse_iso(row["created_at"]) or 0.0,
        updated_at=parse_iso(row["updated_at"]) or 0.0,
        codes=_entries_from_column(row["codes"]),
    )


class PairingStore:
    """`guest_users` + the codes inside it, backed by the daemon database."""

    def __init__(
        self,
        path: str | Path,
        machine_id: str,
        *,
        ttl: float | None = DEFAULT_TTL_S,
        persist: bool = True,
        clock: Callable[[], float] = time.time,
        legacy_path: str | Path | None = None,
    ) -> None:
        #: The sqlite database (`settings.db_path`), not a JSON file any more.
        self.path = Path(path)
        self.machine_id = machine_id
        self.ttl = None if ttl is None else float(ttl)
        self.persist = bool(persist)
        self.clock = clock
        #: Where the pre-T824 file would be; only `load()` reads it.
        self.legacy_path = (
            Path(legacy_path) if legacy_path is not None else self.path.parent / FILE_NAME
        )
        self._lock = threading.RLock()
        self._conn = guest_db.connect(self.path, persist=self.persist)
        #: Evidence for the caller/log: what the one migration pass imported.
        self.migrated = {"codes": 0, "users": 0}

    # -- lifecycle -----------------------------------------------------
    def _now(self) -> float:
        """The store's clock, truncated to the precision the rows keep.

        `created_at` / `revoked_at` are ISO strings with whole seconds, so a
        float with microseconds would come back different after one read — and
        "revoke twice is idempotent" would compare two timestamps that differ by
        the round trip.
        """
        return float(int(self.clock()))

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def __enter__(self) -> PairingStore:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def load(self) -> int:
        """Migrate the legacy file (once) and return the number of live codes.

        A file written before T824 has one record per code and no notion of a
        user, so each record becomes **its own user** named `未命名` (the file
        carried no name; inventing one would be a lie) holding that one code.
        The whole import is one transaction: either every record is in the
        database and the file is renamed to `pairing.json.migrated.<ts>`, or
        nothing is written and the file is left exactly as it was. A damaged
        file is logged and left alone — the daemon keeps serving with whatever
        the database already holds.
        """
        with self._lock:
            if self.persist:
                self._migrate_legacy_file()
            return len(self.digests())

    # -- public API (T816 shapes, T824 storage) ------------------------
    def add(
        self,
        code: str,
        *,
        client_token_hash: str | None = None,
        label: str | None = None,
        role: Any = ROLE_MEMBER,
    ) -> PairingEntry:
        """Remember one code; **re-adding the same code keeps its identity.**

        Pairing is multi-use (CLI + web + mobile share one code), so `add` is
        called again for a code that is already known. Muting the entry would
        strand every message already attributed to its previous `id`, so the
        existing `id` (and a custom label) is preserved and only the digest-bound
        fields are refreshed. A code nobody holds yet becomes its own
        `未命名` user — that is what `nini pair` produces, and the host renames
        or merges it afterwards.

        T1299: `role` applies to a **new** user only. Re-adding an existing
        code never changes its user's role — a privileged flag on a colliding
        code must not promote somebody else's member user (the caller checks
        the effective role). T1303 adds `ROLE_HOST` to the accepted roles, with
        the same new-user-only rule. The default stays `member`.
        """
        target_role = _role(role)
        key = code_sha256(code)
        now = self._now()
        expires_at = now + self.ttl if self.ttl is not None else None
        with self._lock, guest_db.txn(self._conn):
            found = self._find_code(key)
            if found is None:
                entry = PairingEntry(
                    code_sha256=key,
                    machine_id=self.machine_id,
                    client_token_hash=client_token_hash,
                    expires_at=expires_at,
                    id=new_entry_id(),
                    label=clean_label(label) if label is not None else DEFAULT_LABEL,
                    created_at=now,
                )
                user = replace(self._new_user(now), role=target_role)
                entry.user_id = user.id
                self._insert_user(replace(user, codes=[entry]), now)
                return replace(entry)
            user, existing = found
            entry = replace(
                existing,
                machine_id=self.machine_id,
                client_token_hash=client_token_hash,
                expires_at=expires_at,
                label=(
                    clean_label(label)
                    if label is not None
                    else (existing.label if existing.label else DEFAULT_LABEL)
                ),
                user_id=user.id,
            )
            self._write_codes(
                user,
                [entry if item.code_sha256 == key else item for item in user.codes],
                now,
            )
            return entry

    def entry_for(self, code_id: str | None) -> PairingEntry | None:
        """The entry a `code_id` (pairing digest) names, or ``None``.

        This is the actor → identity hop: `actor.code_id` is the digest the
        handshake matched. Every code is searched, including a revoked or
        disabled one, because a message that was already written keeps its
        author — attribution is history, not an authorisation check.
        """
        if not code_id:
            return None
        with self._lock:
            found = self._find_code(code_id)
        if found is None:
            return None
        user, entry = found
        return replace(entry, user_id=user.id)

    def by_id(self, entry_id: str | None) -> PairingEntry | None:
        """The entry a stable `PairingEntry.id` names, or ``None``."""
        if not entry_id:
            return None
        with self._lock:
            for user in self._rows_as_users():
                for entry in user.codes:
                    if entry.id == entry_id:
                        return replace(entry, user_id=user.id)
        return None

    def set_label(self, entry_id: str, label: str) -> PairingEntry | None:
        """Rename one code. Returns the entry, or ``None`` for an unknown id.

        The rename is **not** retroactive: each message keeps the label it was
        written with (a snapshot), which is what makes the row say who was there
        at the time rather than who they are now.
        """
        now = self._now()
        with self._lock, guest_db.txn(self._conn):
            for user in self._rows_as_users():
                for index, entry in enumerate(user.codes):
                    if entry.id != entry_id:
                        continue
                    renamed = replace(entry, label=clean_label(label), user_id=user.id)
                    codes = list(user.codes)
                    codes[index] = renamed
                    self._write_codes(user, codes, now)
                    return renamed
        return None

    def digests(self) -> list[bytes]:
        """The **handshake allow-list**: every digest a live code may prove.

        A disabled user takes all of their codes out of this list at once
        (§43.9.3), and a revoked or expired code never appears. A code minted
        under a *previous* `machine.json` does not appear either: the relay
        channel it could open belongs to an identity this daemon no longer
        holds, which is the rule the pre-T824 file implemented by dropping
        those records. Their rows stay — history, not authorisation.
        """
        now = self._now()
        out: list[bytes] = []
        with self._lock:
            for user in self._rows_as_users():
                for entry in self._live_codes(user, now):
                    out.append(digest_bytes(entry.code_sha256))
        return out

    def entries(self) -> list[PairingEntry]:
        """Every live code (the same set as :meth:`digests`), for the UI."""
        now = self._now()
        with self._lock:
            out: list[PairingEntry] = []
            for user in self._rows_as_users():
                out.extend(replace(entry, user_id=user.id) for entry in self._live_codes(user, now))
        return out

    def _live_codes(self, user: GuestUser, now: float) -> list[PairingEntry]:
        """`user.live_codes` narrowed to this machine's pairing identity."""
        return [
            entry
            for entry in user.live_codes(now)
            if not entry.machine_id or entry.machine_id == self.machine_id
        ]

    def prune(self) -> int:
        """Kept for API compatibility; the rows are history now, so nothing goes.

        The pre-T824 file had to evict (`MAX_ENTRIES`) to stay small and to stop
        re-minting identities on every boot. Rows do not have that problem, and
        deleting a revoked code would drop the only record that it ever existed.
        """
        return 0

    # -- users ---------------------------------------------------------
    def users(self) -> list[GuestUser]:
        with self._lock:
            return self._rows_as_users()

    def user(self, user_id: str) -> GuestUser | None:
        with self._lock:
            return self._user_row(user_id)

    def create_user(
        self,
        *,
        name: Any = None,
        note: Any = "",
        avatar: Any = None,
        email: Any = None,
        tags: Any = None,
        enabled: Any = True,
        token_quota_in: Any = None,
        token_quota_out: Any = None,
        role: Any = ROLE_MEMBER,
    ) -> GuestUser:
        now = self._now()
        user = GuestUser(
            id=new_user_id(),
            name=clean_name(name),
            note=clean_text(note, limit=NOTE_MAX),
            avatar=clean_text(avatar, limit=AVATAR_MAX) or None,
            email=clean_text(email, limit=EMAIL_MAX) or None,
            tags=clean_tags(tags),
            enabled=bool(enabled),
            token_quota_in=_quota(token_quota_in),
            token_quota_out=_quota(token_quota_out),
            role=_role(role),
            created_at=now,
            updated_at=now,
        )
        with self._lock, guest_db.txn(self._conn):
            if self._name_taken(user.name, excluding=None):
                raise NameConflict(user.name)
            self._insert_user(user, now)
        return user

    def update_user(self, user_id: str, **fields: Any) -> GuestUser:
        """Patch the fields that were actually sent (`None` is a real value).

        `name` collides with another user's real name → :class:`NameConflict`
        (the partial unique index makes this the database's answer too, not just
        this function's). Quotas accept `None` = unlimited.
        """
        now = self._now()
        with self._lock, guest_db.txn(self._conn):
            user = self._require_user(user_id)
            changes: dict[str, Any] = {}
            if "name" in fields:
                changes["name"] = clean_name(fields["name"])
                if self._name_taken(changes["name"], excluding=user.id):
                    raise NameConflict(changes["name"])
            if "note" in fields:
                changes["note"] = clean_text(fields["note"], limit=NOTE_MAX)
            if "avatar" in fields:
                changes["avatar"] = clean_text(fields["avatar"], limit=AVATAR_MAX) or None
            if "email" in fields:
                changes["email"] = clean_text(fields["email"], limit=EMAIL_MAX) or None
            if "tags" in fields:
                changes["tags"] = clean_tags(fields["tags"])
            if "enabled" in fields:
                changes["enabled"] = bool(fields["enabled"])
            if "token_quota_in" in fields:
                changes["token_quota_in"] = _quota(fields["token_quota_in"])
            if "token_quota_out" in fields:
                changes["token_quota_out"] = _quota(fields["token_quota_out"])
            if not changes:
                return user
            updated = replace(user, updated_at=now, **changes)
            try:
                self._update_user_row(updated, now)
            except sqlite3.IntegrityError as exc:  # the unique index, not our check
                raise NameConflict(updated.name) from exc
        return updated

    def set_role(self, user_id: str, role: Any) -> GuestUser:
        """Promote/demote a user; the **last** admin cannot be demoted (409).

        T1303: `host` is minted only through `nini pair --host`; the roster
        role endpoint keeps accepting `member` / `admin` only, so a host-level
        role cannot be granted (or handed out casually) through the API.
        """
        target = _role(role)
        if target == ROLE_HOST:
            raise GuestStoreError(f"role must be one of {[ROLE_MEMBER, ROLE_ADMIN]}")
        now = self._now()
        with self._lock, guest_db.txn(self._conn):
            user = self._require_user(user_id)
            if user.role == ROLE_ADMIN and target != ROLE_ADMIN:
                others = [
                    row
                    for row in self._rows_as_users()
                    if row.role == ROLE_ADMIN and row.id != user.id
                ]
                if not others:
                    raise LastAdmin(user.id)
            updated = replace(user, role=target, updated_at=now)
            self._update_user_row(updated, now)
        return updated

    def delete_user(self, user_id: str) -> GuestUser:
        """Remove a user who holds no working code.

        A live code would keep authenticating after its owner row disappeared,
        which is the one thing a delete must not do silently, so it answers
        `409` and the host revokes the codes first (which keeps their history).
        """
        now = self._now()
        with self._lock, guest_db.txn(self._conn):
            user = self._require_user(user_id)
            live = self._live_codes(user, now)
            if live:
                raise UserHasActiveCodes(user.id)
            self._conn.execute("DELETE FROM guest_users WHERE id=?", (user.id,))
        return user

    # -- codes ---------------------------------------------------------
    def add_code(
        self,
        user_id: str,
        code: str,
        *,
        label: Any = None,
        expires_at: float | None = None,
        client_token_hash: str | None = None,
    ) -> PairingEntry:
        """Attach one code to an existing user (the "two codes, one person" path).

        Attaching a code that already belongs to *another* user is refused: moving
        it would silently change who a message author points at.
        """
        key = code_sha256(code)
        now = self._now()
        with self._lock, guest_db.txn(self._conn):
            user = self._require_user(user_id)
            found = self._find_code(key)
            if found is not None:
                owner, existing = found
                if owner.id != user.id:
                    raise CodeConflict(key)
                entry = replace(
                    existing,
                    label=clean_label(label) if label is not None else existing.label,
                    expires_at=expires_at if expires_at is not None else existing.expires_at,
                    client_token_hash=(
                        client_token_hash
                        if client_token_hash is not None
                        else existing.client_token_hash
                    ),
                    user_id=user.id,
                )
            else:
                entry = PairingEntry(
                    code_sha256=key,
                    machine_id=self.machine_id,
                    client_token_hash=client_token_hash,
                    expires_at=expires_at,
                    id=new_entry_id(),
                    label=clean_label(label) if label is not None else DEFAULT_LABEL,
                    user_id=user.id,
                    created_at=now,
                )
            codes = [item for item in user.codes if item.code_sha256 != key]
            codes.append(entry)
            self._write_codes(user, codes, now)
        return entry

    def revoke_code(self, user_id: str, entry_id: str) -> PairingEntry:
        """Stop a code working **without deleting the row** (§43.9.4).

        Addressed by the code's stable `PairingEntry.id`, not by its digest
        (T871): the digest never leaves the machine, so a caller — the route, a
        UI, a test — has no business holding one. A positional index was the
        other candidate and is worse: re-adding a known code re-appends it, so a
        stale index would revoke a different device of the same person.

        Revocation is a timestamp, not a delete: the code immediately leaves
        :meth:`digests` (so no new handshake succeeds) while its `id` stays
        resolvable, so every message it ever wrote still names its author.
        """
        now = self._now()
        with self._lock, guest_db.txn(self._conn):
            user = self._require_user(user_id)
            for index, entry in enumerate(user.codes):
                if entry.id != entry_id:
                    continue
                if entry.revoked_at is not None:
                    return replace(entry, user_id=user.id)
                revoked = replace(entry, revoked_at=now, user_id=user.id)
                codes = list(user.codes)
                codes[index] = revoked
                self._write_codes(user, codes, now)
                return revoked
            raise KeyError(entry_id)

    def revoke_all(self) -> list[PairingEntry]:
        """Revoke **every** live code in one transaction (T799 `revoke-all`).

        Returns only the codes this call actually revoked, so a second call
        answers "nothing left" instead of re-reporting history. An already
        revoked code keeps the timestamp it was given the first time — that
        timestamp is the record of when the credential died.
        """
        now = self._now()
        revoked: list[PairingEntry] = []
        with self._lock, guest_db.txn(self._conn):
            for user in self._rows_as_users():
                if not user.codes:
                    continue
                codes: list[PairingEntry] = []
                fresh: list[PairingEntry] = []
                for entry in user.codes:
                    if entry.revoked_at is None:
                        entry = replace(entry, revoked_at=now)
                        fresh.append(entry)
                    codes.append(entry)
                if not fresh:
                    continue
                self._write_codes(user, codes, now)
                revoked.extend(fresh)
        return revoked

    def all_codes(self) -> list[PairingEntry]:
        """Every code **of this machine**, revoked and expired ones included.

        The roster's input (T799). Same `machine_id` rule as :meth:`digests`: a
        code minted under a *previous* `machine.json` cannot open a channel, so
        it must not appear as a pairing either. One rule, three surfaces — the
        handshake allow-list, the roster, and `status.pairings`.
        """
        with self._lock:
            out: list[PairingEntry] = []
            for user in self._rows_as_users():
                for entry in user.codes:
                    if entry.machine_id and entry.machine_id != self.machine_id:
                        continue
                    out.append(replace(entry, user_id=user.id))
        return out

    def codes(self) -> list[PairingEntry]:
        """Every code of every user, revoked and expired ones included."""
        with self._lock:
            out: list[PairingEntry] = []
            for user in self._rows_as_users():
                out.extend(replace(entry, user_id=user.id) for entry in user.codes)
        return out

    def user_for_code(self, code_id: str | None) -> str | None:
        """The `guest_users.id` that holds `code_id` (the middle policy tier)."""
        if not code_id:
            return None
        with self._lock:
            found = self._find_code(code_id)
        return None if found is None else found[0].id

    def role_for_code(self, code_id: str | None) -> str:
        """`host` / `admin` / `member` for the user behind a digest (never a digest back).

        A **disabled** user answers `member`: their codes are out of the
        handshake list, so an already-open channel must not keep super-admin
        powers while the host has switched the person off (§43.9.3, fail closed).
        """
        if not code_id:
            return ROLE_MEMBER
        with self._lock:
            found = self._find_code(code_id)
        if found is None:
            return ROLE_MEMBER
        user, entry = found
        if not user.enabled or entry.revoked_at is not None:
            return ROLE_MEMBER
        return user.role

    # -- sqlite plumbing -----------------------------------------------
    def _rows_as_users(self) -> list[GuestUser]:
        cursor = self._conn.execute(
            f"SELECT {', '.join(_USER_COLUMNS)} FROM guest_users ORDER BY created_at, id"
        )
        return [_user_from_row(row) for row in cursor.fetchall()]

    def _user_row(self, user_id: str) -> GuestUser | None:
        cursor = self._conn.execute(
            f"SELECT {', '.join(_USER_COLUMNS)} FROM guest_users WHERE id=?", (user_id,)
        )
        row = cursor.fetchone()
        return None if row is None else _user_from_row(row)

    def _require_user(self, user_id: str) -> GuestUser:
        user = self._user_row(user_id)
        if user is None:
            raise UnknownUser(user_id)
        return user

    def _find_code(self, code_id: str) -> tuple[GuestUser, PairingEntry] | None:
        """`(user, entry)` for one digest, via SQLite's JSON table function.

        A live lookup (not a cached index) so a second connection that just
        attached a code is visible immediately — `json_each` over a handful of
        rows is cheaper than the staleness it removes.
        """
        cursor = self._conn.execute(
            f"SELECT {', '.join('u.' + name for name in _USER_COLUMNS)}"
            " FROM guest_users AS u, json_each(u.codes) AS j"
            " WHERE json_extract(j.value, '$.code_id') = ?"
            " LIMIT 1",
            (code_id,),
        )
        row = cursor.fetchone()
        if row is None:
            return None
        user = _user_from_row(row)
        for entry in user.codes:
            if entry.code_sha256 == code_id:
                return user, entry
        return None

    def _name_taken(self, name: str, *, excluding: str | None) -> bool:
        if name == PLACEHOLDER_NAME:
            return False  # the placeholder is not a name; several may share it
        cursor = self._conn.execute(
            "SELECT 1 FROM guest_users WHERE name=? AND id<>? LIMIT 1",
            (name, excluding or ""),
        )
        return cursor.fetchone() is not None

    def _new_user(self, now: float) -> GuestUser:
        return GuestUser(
            id=new_user_id(),
            name=PLACEHOLDER_NAME,
            role=ROLE_MEMBER,
            created_at=now,
            updated_at=now,
        )

    def _insert_user(self, user: GuestUser, now: float) -> None:
        self._conn.execute(
            f"INSERT INTO guest_users ({', '.join(_USER_COLUMNS)})"
            f" VALUES ({', '.join('?' * len(_USER_COLUMNS))})",
            (
                user.id,
                user.name,
                user.note,
                user.avatar,
                user.email,
                json.dumps(list(user.tags), ensure_ascii=False),
                1 if user.enabled else 0,
                user.token_quota_in,
                user.token_quota_out,
                _column_from_entries(user.codes),
                user.role,
                iso_utc(user.created_at or now),
                iso_utc(user.updated_at or now),
            ),
        )

    def _update_user_row(self, user: GuestUser, now: float) -> None:
        self._conn.execute(
            "UPDATE guest_users SET name=?, note=?, avatar=?, email=?, tags=?, enabled=?,"
            " token_quota_in=?, token_quota_out=?, codes=?, role=?, updated_at=? WHERE id=?",
            (
                user.name,
                user.note,
                user.avatar,
                user.email,
                json.dumps(list(user.tags), ensure_ascii=False),
                1 if user.enabled else 0,
                user.token_quota_in,
                user.token_quota_out,
                _column_from_entries(user.codes),
                user.role,
                iso_utc(now),
                user.id,
            ),
        )

    def _write_codes(self, user: GuestUser, codes: list[PairingEntry], now: float) -> None:
        """Rewrite one user's `codes` column (caller holds the write lock)."""
        self._conn.execute(
            "UPDATE guest_users SET codes=?, updated_at=? WHERE id=?",
            (
                _column_from_entries([replace(entry, user_id=user.id) for entry in codes]),
                iso_utc(now),
                user.id,
            ),
        )

    # -- legacy migration ----------------------------------------------
    def _migrate_legacy_file(self) -> None:
        """`pairing.json` → one user row per record, then rename the file.

        All-or-nothing: the rows and the rename happen only after the whole
        document parsed and the transaction committed. Anything else leaves the
        file untouched (a half-migrated file that was also renamed would lose
        the only copy of the key material).
        """
        path = self.legacy_path
        if not path.exists():
            return
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            log.warning("%s is unreadable; leaving it alone and starting empty", path)
            return
        if not isinstance(raw, dict):
            log.warning("%s is not a JSON object; leaving it alone", path)
            return
        imported = 0
        now = self._now()
        try:
            with self._lock, guest_db.txn(self._conn):
                # T860: a migrated user gets a *distinguishable* name instead of
                # every row being `未命名`: the code's label when it had one, else
                # `未命名-1`, `未命名-2`, … in import order (stable, and the
                # `existing_names` set keeps a re-run from minting a new suffix).
                existing_names = {user.name for user in self.users()}
                next_unnamed = 1
                while f"{PLACEHOLDER_NAME}-{next_unnamed}" in existing_names:
                    next_unnamed += 1
                for key, value in raw.items():
                    entry = _parse_legacy_entry(key, value)
                    if entry is None:
                        continue
                    existing = self._find_code(entry.code_sha256)
                    if existing is not None:
                        continue  # already migrated by an earlier pass
                    raw_label = value.get("label") if isinstance(value, dict) else None
                    explicit = (
                        clean_label(raw_label)
                        if isinstance(raw_label, str) and raw_label.strip()
                        else None
                    )
                    if explicit is not None:
                        candidate = explicit
                        suffix = 2
                        while self._name_taken(candidate, excluding=None):
                            candidate = f"{explicit[: NAME_MAX - len(str(suffix)) - 1]}-{suffix}"
                            suffix += 1
                    else:
                        candidate = f"{PLACEHOLDER_NAME}-{next_unnamed}"
                        while candidate in existing_names or self._name_taken(
                            candidate, excluding=None
                        ):
                            next_unnamed += 1
                            candidate = f"{PLACEHOLDER_NAME}-{next_unnamed}"
                        next_unnamed += 1
                    existing_names.add(candidate)
                    user = replace(self._new_user(now), name=candidate, codes=[entry])
                    entry.user_id = user.id
                    self._insert_user(replace(user, codes=[entry]), now)
                    imported += 1
            self.migrated = {"codes": imported, "users": imported}
        except sqlite3.Error:
            log.warning("could not migrate %s; it is left untouched", path, exc_info=True)
            return
        if imported:
            log.info("migrated %d pairing code(s) from %s into guest_users", imported, path)
        _rename_aside(path)

    # -- test/debug helpers --------------------------------------------
    def raw_rows(self) -> list[sqlite3.Row]:
        """Every `guest_users` row (tests assert the stored bytes)."""
        with self._lock:
            return list(self._conn.execute("SELECT * FROM guest_users"))


def _quota(value: Any) -> int | None:
    if value is None:
        return None
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise GuestStoreError("quota must be an integer or null") from None
    return max(0, number)


def _role(value: Any) -> str:
    text = str(value or "").strip().lower()
    if text not in ROLES:
        raise GuestStoreError(f"role must be one of {list(ROLES)}")
    return text


def _rename_aside(path: Path) -> None:
    """`pairing.json` → `pairing.json.migrated.<ts>` (evidence, never deleted)."""
    guest_db.rename_aside(path)


def _parse_legacy_entry(key: Any, value: Any) -> PairingEntry | None:
    """One `pairing.json` record → `PairingEntry`; `None` when unusable."""
    if not isinstance(key, str) or not key or not isinstance(value, dict):
        return None
    if "expires_at" not in value:  # v1 always wrote it; a missing key is corrupt
        return None
    raw_expiry = value.get("expires_at")
    if raw_expiry is None:
        expires_at: float | None = None  # explicit "never"
    else:
        expires_at = parse_iso(raw_expiry)
        if expires_at is None:
            return None
    raw_id = value.get("id")
    candidate = raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else None
    if candidate is not None and not is_entry_id(candidate):
        # T873: the rest of the API addresses a code by a 32-hex uuid (T866),
        # so a hand-edited legacy id would list but 404 on PATCH/DELETE. Mint a
        # real id; real installs have no such id (and message_authors has no
        # rows pointing at one), so the author snapshot loses nothing.
        log.warning("legacy pairing entry has a non-uuid id; minting a new entry id")
        candidate = None
    entry_id = candidate or new_entry_id()
    label = value.get("label")
    token_hash = value.get("client_token_hash")
    return PairingEntry(
        code_sha256=key,
        machine_id=str(value.get("machine_id") or ""),
        client_token_hash=token_hash if isinstance(token_hash, str) else None,
        expires_at=expires_at,
        id=entry_id,
        label=clean_label(label) if isinstance(label, str) else DEFAULT_LABEL,
        created_at=None,
    )


__all__ = [
    "CodeConflict",
    "DEFAULT_LABEL",
    "DEFAULT_TTL_S",
    "FILE_NAME",
    "GuestStoreError",
    "GuestUser",
    "LABEL_MAX",
    "LastAdmin",
    "MAX_ENTRIES",
    "NAME_MAX",
    "NameConflict",
    "PLACEHOLDER_NAME",
    "PairingEntry",
    "PairingStore",
    "ROLES",
    "ROLE_ADMIN",
    "ROLE_HOST",
    "ROLE_MEMBER",
    "UnknownUser",
    "UserHasActiveCodes",
    "clean_label",
    "clean_name",
    "clean_tags",
    "code_sha256",
    "digest_bytes",
    "is_entry_id",
    "iso_utc",
    "new_entry_id",
    "new_user_id",
    "pairing_path",
    "parse_iso",
]
