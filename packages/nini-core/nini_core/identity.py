"""Stable machine identity: ``user_id`` derived from the host fingerprint.

The id is a one-way hash of the OS-level machine id and the OS user name, so it
survives app reinstall, a new ``NINI_HOME`` or a different project directory,
and changes only when the machine or the OS account changes.

Design: ``docs/IDENTITY.md``. Two rules drive this module:

* **Stable while the machine and OS account are unchanged.** No salt is stored
  in the app; the inputs come from the OS every time.
* **One-way only.** The raw platform UUID and user name never leave the
  process. The cache stores only ``user_id`` (already a hash), the platform
  name and when the id was first created.

``user_id`` is a machine identity for relay routing and display. It is **not**
a database primary key and not an account: sessions/messages keep their own ids.
"""

from __future__ import annotations

import base64
import getpass
import hashlib
import json
import logging
import os
import platform as _platform
import re
import socket
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

__all__ = [
    "IDENTITY_NAMESPACE",
    "IDENTITY_VERSION",
    "Identity",
    "compute_user_id",
    "default_identity_path",
    "load_identity",
    "os_username",
    "platform_fingerprint",
    "platform_id",
]

log = logging.getLogger("nini_core.identity")

#: Bumping this namespace is a deliberate machine-identity reset.
IDENTITY_NAMESPACE = b"nini-user-v1\0"
IDENTITY_VERSION = 1

#: ``u_`` + 26 base32 characters (130 bits of the sha256 digest).
USER_ID_PREFIX = "u_"
USER_ID_BODY_LEN = 26

_IO_PLATFORM_UUID = re.compile(r'"IOPlatformUUID"\s*=\s*"([^"]+)"')
_WINDOWS_MACHINE_GUID = re.compile(r"MachineGuid\s+REG_SZ\s+(\S+)", re.IGNORECASE)

#: Source labels stored in ``identity.json`` (never the raw fingerprint).
SOURCE_ENV = "env"
SOURCE_MACOS = "macos.ioreg"
SOURCE_LINUX = "linux.machine-id"
SOURCE_LINUX_DBUS = "linux.dbus-machine-id"
SOURCE_WINDOWS = "windows.registry"
SOURCE_FALLBACK = "fallback.hostname"


@dataclass(frozen=True, slots=True)
class Identity:
    """The resolved machine identity plus how it changed, if it did.

    ``changed`` is true only when a *previously stored* id differs from the
    freshly computed one (a first run creates the file without a change event).
    ``previous`` carries the old id for ``identity.changed``/log lines.
    """

    user_id: str
    platform: str
    platform_source: str
    created_at: str
    changed: bool = False
    previous: str | None = None
    cache_path: Path | None = None
    cache_error: str | None = None
    migrated_from: Path | None = None

    def as_payload(self) -> dict[str, object]:
        """The on-disk shape. Contains no raw UUID or user name by design."""
        return {
            "version": IDENTITY_VERSION,
            "user_id": self.user_id,
            "platform": self.platform,
            "platform_source": self.platform_source,
            "created_at": self.created_at,
        }


# --------------------------------------------------------------------- inputs
def _hostname_fingerprint() -> str:
    """Last-resort fingerprint: hostname + CPU architecture (stable per host)."""
    host = (socket.gethostname() or "").strip() or "unknown-host"
    machine = (_platform.machine() or "").strip() or "unknown-arch"
    return f"{host}-{machine}"


def _macos_platform_id() -> str | None:
    try:
        result = subprocess.run(
            ["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    match = _IO_PLATFORM_UUID.search(result.stdout or "")
    return match.group(1).strip() if match else None


def _linux_platform_id() -> tuple[str | None, str]:
    for path, source in (
        (Path("/etc/machine-id"), SOURCE_LINUX),
        (Path("/var/lib/dbus/machine-id"), SOURCE_LINUX_DBUS),
    ):
        try:
            value = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if value:
            return value, source
    return None, SOURCE_LINUX


def _windows_platform_id() -> str | None:
    try:
        result = subprocess.run(
            [
                "reg",
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    match = _WINDOWS_MACHINE_GUID.search(result.stdout or "")
    return match.group(1).strip() if match else None


def _raw_platform_id() -> tuple[str | None, str]:
    """Ask the OS for a machine id; ``(None, label)`` when it is unavailable."""
    system = sys.platform
    if system == "darwin":
        return _macos_platform_id(), SOURCE_MACOS
    if system.startswith("linux"):
        return _linux_platform_id()
    if os.name == "nt" or system.startswith("win"):
        return _windows_platform_id(), SOURCE_WINDOWS
    return None, SOURCE_FALLBACK


def platform_fingerprint() -> tuple[str, str]:
    """Return ``(platform_id, source)``; falls back to hostname+arch if needed.

    ``NINI_PLATFORM_ID`` overrides the OS lookup for tests/CI (source ``env``).
    The source is recorded in ``identity.json`` so a fallback identity is
    visible later instead of silently looking like a real machine id.
    """
    override = os.environ.get("NINI_PLATFORM_ID")
    if override and override.strip():
        return override.strip(), SOURCE_ENV
    raw, source = _raw_platform_id()
    if raw:
        return raw, source
    return _hostname_fingerprint(), SOURCE_FALLBACK


def platform_id() -> str:
    """The machine fingerprint used for ``user_id`` (see ``platform_fingerprint``)."""
    return platform_fingerprint()[0]


def os_username() -> str:
    """The OS account name, with ``NINI_USERNAME`` as the test/CI override."""
    override = os.environ.get("NINI_USERNAME")
    if override and override.strip():
        return override.strip()
    try:
        import pwd  # POSIX only; absent on Windows

        return pwd.getpwuid(os.getuid()).pw_name
    except (ImportError, KeyError, OSError, AttributeError):
        pass
    try:
        return getpass.getuser()
    except Exception:  # noqa: BLE001 - last resort must never fail identity
        return os.environ.get("USERNAME") or os.environ.get("USER") or "unknown"


# ----------------------------------------------------------------------- hash
def compute_user_id(platform_id_value: str, username: str) -> str:
    """``u_`` + lowercase unpadded base32(sha256(namespace+platform+user))[:26]."""
    digest = hashlib.sha256(
        IDENTITY_NAMESPACE + platform_id_value.encode("utf-8") + b"\0" + username.encode("utf-8")
    ).digest()
    body = base64.b32encode(digest).decode("ascii").lower().rstrip("=")
    return USER_ID_PREFIX + body[:USER_ID_BODY_LEN]


# ---------------------------------------------------------------------- cache
def default_identity_path() -> Path:
    """OS-user-global identity file: ``$NINI_IDENTITY_FILE`` or ``~/.nini/identity.json``.

    Deliberately **not** ``$NINI_HOME``: the home may point at a workspace or a
    project directory, and changing it must not change the machine identity.
    """
    override = os.environ.get("NINI_IDENTITY_FILE")
    if override and override.strip():
        return Path(override).expanduser()
    return Path.home() / ".nini" / "identity.json"


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def _read_cached(path: Path) -> dict[str, object] | None:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except OSError as exc:
        log.warning("identity cache %s is unreadable: %s", path, exc)
        return None
    try:
        payload = json.loads(raw)
    except ValueError:
        log.warning("identity cache %s is not valid json; recomputing", path)
        return None
    return payload if isinstance(payload, dict) else None


def _atomic_write(path: Path, data: bytes) -> None:
    """Atomically write bytes with mode 0600 (mkstemp + fsync + replace)."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(prefix=".identity-", suffix=".tmp", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise


def _write_cached(path: Path, payload: dict[str, object]) -> None:
    """Atomically write ``payload`` with mode 0600.

    Two concurrent processes can both write; each ``mkstemp`` name is unique
    and ``os.replace`` is atomic, so the file is always one complete document.
    """
    body = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    _atomic_write(path, body.encode("utf-8"))


def _legacy_identity_candidates(explicit: str | Path | None, target: Path) -> list[Path]:
    """Old per-``NINI_HOME`` identity files, most specific first, target excluded."""
    candidates: list[Path] = []
    if explicit is not None:
        candidates.append(Path(explicit).expanduser())
    env_home = os.environ.get("NINI_HOME")
    if env_home and env_home.strip():
        candidates.append(Path(env_home).expanduser() / "identity.json")
    target_key = target.resolve(strict=False)
    seen: set[Path] = {target_key}
    unique: list[Path] = []
    for candidate in candidates:
        key = candidate.resolve(strict=False)
        if key in seen:
            continue
        seen.add(key)
        unique.append(candidate)
    return unique


def _migrate_legacy_identity(target: Path, legacy_path: str | Path | None) -> Path | None:
    """Copy the first existing legacy identity to the global path (atomic 0600).

    The old file is left in place; if both exist the global one always wins.
    Returns the source path when a migration happened.
    """
    if target.exists():
        return None
    for candidate in _legacy_identity_candidates(legacy_path, target):
        try:
            if not candidate.is_file():
                continue
            _atomic_write(target, candidate.read_bytes())
        except OSError as exc:
            log.warning("could not migrate identity from %s: %s", candidate, exc)
            continue
        log.info("migrated machine identity from %s to %s", candidate, target)
        return candidate
    return None


def _cached_user_id(payload: dict[str, object] | None) -> str | None:
    if not payload or payload.get("version") != IDENTITY_VERSION:
        return None
    value = payload.get("user_id")
    return value if isinstance(value, str) and value else None


def _enforce_mode(path: Path) -> None:
    """Re-apply 0600 if an older/foreign writer left the cache too open."""
    if os.name != "posix":
        return
    try:
        if stat.S_IMODE(path.stat().st_mode) != 0o600:
            os.chmod(path, 0o600)
    except OSError as exc:  # a read-only cache is still usable
        log.debug("could not tighten identity cache mode on %s: %s", path, exc)


def load_identity(
    path: str | Path | None = None,
    *,
    platform_id_value: str | None = None,
    username: str | None = None,
    legacy_path: str | Path | None = None,
) -> Identity:
    """Compute the id, compare it with the cache, and persist the result.

    The default target is the OS-user-global ``~/.nini/identity.json``; it does
    not follow ``NINI_HOME`` (a workspace/project directory). When that global
    file is missing, a legacy ``<NINI_HOME>/identity.json`` (or ``legacy_path``)
    is copied over once and ``migrated_from`` reports the source. If both exist,
    the global file wins and the legacy file is untouched.

    Never raises for cache problems: an unwritable ``identity.json`` still
    yields an in-memory identity so the daemon can boot. ``NINI_IDENTITY_FILE``
    always wins over an explicit ``path`` (tests/CI) and disables migration.
    """
    env_path = os.environ.get("NINI_IDENTITY_FILE")
    if env_path and env_path.strip():
        target = Path(env_path).expanduser()
        migrated_from = None
    elif path is not None:
        target = Path(path).expanduser()
        migrated_from = _migrate_legacy_identity(target, legacy_path)
    else:
        target = default_identity_path()
        migrated_from = _migrate_legacy_identity(target, legacy_path)

    if platform_id_value is not None:
        fingerprint, source = platform_id_value.strip(), SOURCE_ENV
    else:
        fingerprint, source = platform_fingerprint()
    account = username if username is not None else os_username()
    user_id = compute_user_id(fingerprint, account)

    cached = _read_cached(target)
    previous = _cached_user_id(cached)
    if previous == user_id:
        _enforce_mode(target)
        created_at = cached.get("created_at") if isinstance(cached, dict) else None
        if not isinstance(created_at, str) or not created_at:
            created_at = _now()
        return Identity(
            user_id=user_id,
            platform=sys.platform,
            platform_source=source,
            created_at=created_at,
            changed=False,
            previous=None,
            cache_path=target,
            migrated_from=migrated_from,
        )

    identity = Identity(
        user_id=user_id,
        platform=sys.platform,
        platform_source=source,
        created_at=_now(),
        changed=previous is not None and previous != user_id,
        previous=previous if previous != user_id else None,
        cache_path=target,
        migrated_from=migrated_from,
    )
    try:
        _write_cached(target, identity.as_payload())
    except OSError as exc:
        log.warning("could not persist identity to %s: %s", target, exc)
        return Identity(
            user_id=identity.user_id,
            platform=identity.platform,
            platform_source=identity.platform_source,
            created_at=identity.created_at,
            changed=identity.changed,
            previous=identity.previous,
            cache_path=target,
            cache_error=str(exc),
            migrated_from=migrated_from,
        )
    if identity.changed:
        log.warning(
            "machine identity changed: %s -> %s (platform=%s, source=%s)",
            identity.previous,
            identity.user_id,
            identity.platform,
            identity.platform_source,
        )
    return identity
