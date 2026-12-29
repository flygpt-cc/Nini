"""Projects: the project context of a shell — a row and a filter, not a daemon.

This is the CLI half of ``docs/PROJECTS.md`` / ``docs/IDENTITY.md``. The default
answer to "which service should this shell talk to?" is *the one local host*
(see :func:`host_target`): the endpoint and token do not depend on the cwd, and
the cwd only decides which project row is shown and stored on a new session.

The **legacy** per-project model (opt-in via ``NINI_PROJECTS=1``) is described
below and kept for rollback and tests:

* **root**: ``git rev-parse --show-toplevel`` in the launch cwd, falling back to
  ``realpath(cwd)``. A subdirectory of a repository maps to the repository root;
  two worktrees are two roots.
* **id**: ``sha256(realpath(root))[:12]``.
* **state dir**: ``~/.nini/projects/<id>/`` (``NINI_HOME`` for the daemon), with
  ``token`` (0600), ``nini.db``, ``uploads/`` and the identity documents.
* **registry**: ``~/.nini/projects.json`` (0600, ``path -> entry``), written
  atomically under an exclusive flock on ``~/.nini/projects.lock``.
* **port**: recorded per project; ``4096`` for the first one, otherwise the
  lowest free port in ``4096–4200``. A recorded port occupied by a foreign
  process is never reused.

Design note (2026-12-03, N122): per-project daemons are **retired**. The
default is one local host: every ``nini`` invocation resolves to the same
endpoint (``service_url``, 4096) and the same token, and the cwd only decides
which project *context* (a row / a filter) is shown. The legacy code remains so
``NINI_PROJECTS=1`` can still reproduce the N96 behaviour; nothing writes the
registry any more on the default path.

Project mode is **off** unless ``NINI_PROJECTS`` is explicitly truthy (``1`` /
``true`` / ``yes`` / ``on``). It is also off when the shell pins its own state
with ``NINI_HOME`` or an explicit service URL (``NINI_SERVICE_URL`` /
``service_url`` in ``config.toml``).
"""

from __future__ import annotations

import contextlib
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from nini_core.roots import project_id as core_project_id
from nini_core.roots import project_name as core_project_name

from nini_cli.config import Config, load_config, nini_home
from nini_cli.workspace import (
    DIR_MODE,
    FILE_MODE,
    WorkspaceStore,
    ensure_dir,
    templates,
    write_private,
)

try:  # pragma: no cover - the CLI targets macOS/Linux
    import fcntl
except ImportError:  # pragma: no cover - Windows has no flock
    fcntl = None  # type: ignore[assignment]

#: Registry / lock / per-project state live under the CLI home.
PROJECTS_DIRNAME = "projects"
REGISTRY_NAME = "projects.json"
LOCK_NAME = "projects.lock"

#: Port window for project daemons (docs/PROJECTS.md §Ports).
PORT_START = 4096
PORT_END = 4200
DEFAULT_PORT = 4096

#: How long a fresh daemon gets to answer ``/health`` + ``/api/info``.
START_TIMEOUT_S = 15.0
PROBE_TIMEOUT_S = 0.6
#: A registry read-modify-write should never wait long: the holder only writes.
LOCK_WAIT_S = 10.0

#: Opt-in switch for the retired per-project daemon mode (N96). Default **off**:
#: one local host serves every project (see ``docs/IDENTITY.md``).
_PROJECTS_ENV = "NINI_PROJECTS"
_TRUE_VALUES = {"1", "true", "yes", "on"}

#: Registry entry used to pick the host's ``--workspace`` when it starts cold.
DEFAULT_HOST_WORKSPACE = "nini"


class ProjectError(Exception):
    """A readable project problem (unknown project, exhausted port range)."""

    exit_code = 2


class PortRangeExhausted(ProjectError):
    """No free port between :data:`PORT_START` and :data:`PORT_END`."""


# --------------------------------------------------------------------- helpers


def iso_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def realpath(path: str | Path) -> Path:
    """``realpath`` that tolerates a path that no longer exists."""
    try:
        return Path(os.path.realpath(str(path)))
    except OSError:  # pragma: no cover - os.path.realpath does not raise on POSIX
        return Path(path).expanduser().absolute()


def _same_path(left: str | Path | None, right: str | Path | None) -> bool:
    if not left or not right:
        return False
    return realpath(left) == realpath(right)


def _git(args: list[str], cwd: Path) -> str | None:
    """Run ``git`` without letting it block or write; ``None`` when it fails."""
    try:
        completed = subprocess.run(
            ["git", *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if completed.returncode != 0:
        return None
    out = completed.stdout.strip()
    return out or None


def resolve_root(cwd: str | Path | None = None) -> Path:
    """Project root of ``cwd``: git worktree root, else the real path itself."""
    start = realpath(cwd or Path.cwd())
    if not start.is_dir():
        return start
    toplevel = _git(["rev-parse", "--show-toplevel"], start)
    if toplevel:
        return realpath(toplevel)
    return start


def git_meta(root: str | Path) -> tuple[str | None, str | None]:
    """``(git_common_dir, remote)`` for a repository root; both ``None`` outside git."""
    base = realpath(root)
    common = _git(["rev-parse", "--path-format=absolute", "--git-common-dir"], base)
    if common is None:
        relative = _git(["rev-parse", "--git-common-dir"], base)
        common = str(realpath(base / relative)) if relative else None
    remote = _git(["config", "--get", "remote.origin.url"], base)
    return (common, remote)


def project_id(root: str | Path) -> str:
    """``sha256(realpath)[:12]`` — one implementation, shared with the daemon (R1).

    The service writes the same id into ``projects.id`` when it registers a root
    at runtime, so a shell and `POST /api/workspaces` cannot fork two rows for
    one directory.
    """
    return core_project_id(root)


def project_name(root: str | Path, id_: str | None = None) -> str:
    """``"<basename>-<first 8 of id>"`` — same row name the daemon writes."""
    return core_project_name(root, id_)


def projects_root() -> Path:
    return nini_home() / PROJECTS_DIRNAME


def registry_path() -> Path:
    return nini_home() / REGISTRY_NAME


def lock_path() -> Path:
    return nini_home() / LOCK_NAME


# ----------------------------------------------------------------------- model


@dataclass(slots=True)
class ProjectEntry:
    """One row of ``projects.json``.

    ``state_dir`` is only serialised when it differs from
    ``~/.nini/projects/<id>``: that is the legacy-adoption case, where the
    project keeps the daemon's existing token/database instead of a fresh
    directory (no session loss, no token rotation).
    """

    id: str
    name: str
    path: str
    port: int
    last_used: str | None = None
    git_common_dir: str | None = None
    remote: str | None = None
    state_dir: str | None = None

    def to_dict(self) -> dict[str, object]:
        data: dict[str, object] = {
            "id": self.id,
            "name": self.name,
            "path": self.path,
            "port": self.port,
            "last_used": self.last_used,
            "git_common_dir": self.git_common_dir,
            "remote": self.remote,
        }
        if self.state_dir:
            data["state_dir"] = self.state_dir
        return data

    @classmethod
    def from_dict(cls, path: str, data: object) -> ProjectEntry | None:
        if not isinstance(data, dict):
            return None
        ident = data.get("id")
        if not isinstance(ident, str) or not ident:
            return None
        port = data.get("port")
        return cls(
            id=ident,
            name=str(data.get("name") or project_name(path, ident)),
            path=str(data.get("path") or path),
            port=int(port) if isinstance(port, int) else 0,
            last_used=data.get("last_used") if isinstance(data.get("last_used"), str) else None,
            git_common_dir=(
                data["git_common_dir"] if isinstance(data.get("git_common_dir"), str) else None
            ),
            remote=data.get("remote") if isinstance(data.get("remote"), str) else None,
            state_dir=data.get("state_dir") if isinstance(data.get("state_dir"), str) else None,
        )


def state_dir_of(entry: ProjectEntry) -> Path:
    """``NINI_HOME`` for this project's daemon."""
    if entry.state_dir:
        return Path(entry.state_dir).expanduser()
    return projects_root() / entry.id


def token_of(entry: ProjectEntry) -> str | None:
    """``NINI_TOKEN`` wins over the project's token file (same rule as before)."""
    env = os.environ.get("NINI_TOKEN", "").strip()
    return env or read_token(state_dir_of(entry))


def read_token(directory: Path) -> str | None:
    try:
        value = (directory / "token").read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


# -------------------------------------------------------------------- registry


def _atomic_write(path: Path, body: str) -> Path:
    """0600 file, temp in the same directory, fsync then rename."""
    ensure_dir(path.parent)
    descriptor, temp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    temp_path = Path(temp)
    try:
        os.fchmod(descriptor, FILE_MODE)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(body)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
        os.chmod(path, FILE_MODE)
    finally:
        temp_path.unlink(missing_ok=True)
    return path


@dataclass
class Registry:
    """Read/write ``projects.json``; every mutation happens under the flock."""

    path: Path = field(default_factory=registry_path)

    @property
    def lock(self) -> Path:
        return self.path.with_name(LOCK_NAME)

    def read(self) -> dict[str, ProjectEntry]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if isinstance(raw, dict) and isinstance(raw.get("projects"), dict):
            raw = raw["projects"]  # tolerate a wrapped form from older drafts
        if not isinstance(raw, dict):
            return {}
        entries: dict[str, ProjectEntry] = {}
        for path, data in raw.items():
            if not isinstance(path, str):
                continue
            entry = ProjectEntry.from_dict(path, data)
            if entry is not None:
                entries[path] = entry
        return entries

    def write(self, entries: dict[str, ProjectEntry]) -> None:
        payload = {path: entry.to_dict() for path, entry in sorted(entries.items())}
        body = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
        _atomic_write(self.path, body)

    @contextlib.contextmanager
    def locked(self, *, wait: float = LOCK_WAIT_S):
        """Exclusive flock on ``projects.lock``; yields ``False`` on timeout."""
        ensure_dir(self.path.parent)
        try:
            descriptor = os.open(self.lock, os.O_CREAT | os.O_RDWR, FILE_MODE)
            handle = os.fdopen(descriptor, "a+")
        except OSError:
            yield True  # cannot lock: still better than refusing to run
            return
        acquired = _acquire(handle, wait)
        try:
            yield acquired
        finally:
            if acquired and fcntl is not None:
                with contextlib.suppress(OSError):
                    fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            handle.close()

    def find_by_path(self, root: str | Path) -> ProjectEntry | None:
        for path, entry in self.read().items():
            if _same_path(path, root):
                return entry
        return None

    def find(self, term: str) -> ProjectEntry | None:
        """Look a project up by path, id, full name, or unique name prefix."""
        wanted = term.strip()
        if not wanted:
            return None
        entries = self.read()
        candidate = realpath(wanted)
        for path, entry in entries.items():
            if _same_path(path, candidate) or _same_path(entry.path, candidate):
                return entry
        for entry in entries.values():
            if entry.id == wanted or entry.name == wanted:
                return entry
        matches = [entry for entry in entries.values() if entry.id.startswith(wanted)]
        if len(matches) == 1:
            return matches[0]
        matches = [entry for entry in entries.values() if entry.name.startswith(wanted)]
        return matches[0] if len(matches) == 1 else None


def _acquire(handle, wait: float) -> bool:
    if fcntl is None:  # pragma: no cover - non-POSIX
        return True
    deadline = time.monotonic() + max(wait, 0.0)
    while True:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.02)


# -------------------------------------------------------------- port allocation


def port_is_free(port: int, *, host: str = "127.0.0.1") -> bool:
    """True when nothing is bound on ``host:port`` (bind test, not connect)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind((host, port))
        except OSError:
            return False
    return True


def allocate_port(
    *,
    start: int = PORT_START,
    end: int = PORT_END,
    host: str = "127.0.0.1",
    avoid: set[int] | None = None,
) -> int:
    """Lowest free port in the window, excluding ports recorded for peers."""
    skip = avoid or set()
    for port in range(start, end + 1):
        if port in skip:
            continue
        if port_is_free(port, host=host):
            return port
    raise PortRangeExhausted(
        f"no free port between {start} and {end}; stop a project daemon and retry"
    )


def _reserved_ports(
    entries: dict[str, ProjectEntry], *, exclude_path: str | None = None
) -> set[int]:
    return {
        entry.port
        for path, entry in entries.items()
        if entry.port and not _same_path(path, exclude_path)
    }


# ---------------------------------------------------------------- state layout


def ensure_state_dir(entry: ProjectEntry, *, root: str | Path | None = None) -> Path:
    """Create the project's state directory without disturbing an existing one.

    ``token`` (0600), ``uploads/`` (0700) and the four identity documents are
    only written when missing: re-running ``nini`` must never rotate a token or
    overwrite a document the user edited.
    """
    directory = state_dir_of(entry)
    ensure_dir(directory, DIR_MODE)
    ensure_dir(directory / "uploads", DIR_MODE)
    token = directory / "token"
    if not token.exists():
        write_private(token, f"{secrets.token_hex(32)}\n")
    if root is not None:
        for name, body in templates(project_name(root, entry.id)):
            path = directory / name
            if not path.exists():
                write_private(path, body)
    return directory


def ensure_entry(
    root: str | Path,
    *,
    registry: Registry | None = None,
    port: int | None = None,
) -> ProjectEntry:
    """Register ``root`` (idempotent) and create its state directory."""
    reg = registry or Registry()
    canonical = str(realpath(root))
    common, remote = git_meta(canonical)
    with reg.locked():
        entries = reg.read()
        entry = entries.get(canonical)
        if entry is None:
            ident = project_id(canonical)
            chosen = port or allocate_port(avoid=_reserved_ports(entries))
            entry = ProjectEntry(
                id=ident,
                name=project_name(canonical, ident),
                path=canonical,
                port=chosen,
                last_used=iso_now(),
                git_common_dir=common,
                remote=remote,
            )
            entries[canonical] = entry
        else:
            entry.last_used = iso_now()
            entry.git_common_dir = common
            entry.remote = remote
            if not entry.port:
                entry.port = port or allocate_port(
                    avoid=_reserved_ports(entries, exclude_path=canonical)
                )
        reg.write(entries)
    ensure_state_dir(entry, root=canonical)
    return entry


def update_port(
    entry: ProjectEntry, port: int, *, registry: Registry | None = None
) -> ProjectEntry:
    reg = registry or Registry()
    with reg.locked():
        entries = reg.read()
        current = entries.get(entry.path)
        if current is None:
            entries[entry.path] = entry
        else:
            current.port = port
            entry = current
        entry.port = port
        reg.write(entries)
    return entry


def adopt(
    entry: ProjectEntry, *, port: int, state_dir: Path, registry: Registry | None = None
) -> ProjectEntry:
    """Bind an existing daemon's state directory to the project (no rebuilding)."""
    reg = registry or Registry()
    with reg.locked():
        entries = reg.read()
        current = entries.get(entry.path) or entry
        current.port = port
        current.state_dir = str(realpath(state_dir))
        current.last_used = iso_now()
        entries[current.path] = current
        reg.write(entries)
    return current


# --------------------------------------------------------------------- probing


@dataclass(frozen=True, slots=True)
class Probe:
    """``healthy`` / ``down`` / ``foreign`` / ``token_mismatch`` + workspace."""

    state: str
    workspace: str | None = None
    detail: str = ""


def probe_port(
    port: int,
    token: str | None,
    *,
    host: str = "127.0.0.1",
    timeout: float = PROBE_TIMEOUT_S,
) -> Probe:
    """``/health`` proves "a nini-service"; ``/api/info`` proves the workspace."""
    base = f"http://{host}:{port}"
    try:
        health = httpx.get(f"{base}/health", timeout=timeout, trust_env=False)
    except httpx.HTTPError:
        return Probe("down")
    if health.status_code != 200:
        return Probe("foreign", detail=f"/health → HTTP {health.status_code}")
    try:
        payload = health.json()
    except ValueError:
        payload = None
    name = payload.get("name") if isinstance(payload, dict) else None
    if not (name == "nini-service" or (name is None and isinstance(payload, dict))):
        return Probe("foreign", detail=f"not nini-service ({name!r})")

    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        info = httpx.get(f"{base}/api/info", headers=headers, timeout=timeout, trust_env=False)
    except httpx.HTTPError:
        return Probe("healthy")
    if info.status_code in {401, 403}:
        return Probe("token_mismatch", detail=f"/api/info → HTTP {info.status_code}")
    try:
        body = info.json()
    except ValueError:
        return Probe("healthy")
    workspace = body.get("workspace") if isinstance(body, dict) else None
    return Probe("healthy", workspace=workspace if isinstance(workspace, str) else None)


def _listening(port: int, *, host: str = "127.0.0.1", timeout: float = 0.15) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def legacy_state_dirs() -> list[Path]:
    """State directories a pre-projects install could have left behind."""
    home = nini_home()
    directories: list[Path] = []
    workspaces = home / "workspaces"
    if workspaces.is_dir():
        found = [d for d in workspaces.iterdir() if d.is_dir() and (d / "token").exists()]
        found.sort(key=lambda d: (d.name != "default", -_mtime(d)))
        directories.extend(found)
    if (home / "token").exists() and home not in directories:
        directories.append(home)
    return directories


def _mtime(path: Path) -> float:
    with contextlib.suppress(OSError):
        return path.stat().st_mtime
    return 0.0


def find_legacy_daemon(
    root: str | Path,
    *,
    ports: range | tuple[int, ...] | None = None,
    host: str = "127.0.0.1",
    timeout: float = PROBE_TIMEOUT_S,
) -> tuple[int, Path] | None:
    """A running pre-projects daemon whose ``workspace`` is ``root``.

    Matched by *workspace equality*, never by name: ``default`` is just a legacy
    label. Returns ``(port, state_dir)``; the caller decides whether to adopt.
    """
    candidates = [d for d in legacy_state_dirs() if read_token(d)]
    if not candidates:
        return None
    for port in ports if ports is not None else range(PORT_START, PORT_END + 1):
        if not _listening(port, host=host):
            continue
        for directory in candidates:
            probe = probe_port(port, read_token(directory), host=host, timeout=timeout)
            if probe.state == "healthy" and _same_path(probe.workspace, root):
                return port, directory
    return None


# ------------------------------------------------------------ nested-home guard
#
# Incident 2026-12-29: the desktop shell handed the daemon
# ``NINI_HOME=~/.nini/workspaces/default`` while the real database lived one
# level deeper (``…/default/workspaces/default/nini.db``). The start silently
# created an empty database with a new ``server_id``, so every session and the
# desktop's per-``server_id`` cache looked like it had vanished. The helpers
# below let ``nini serve`` refuse that start and ``nini status`` say it out
# loud; the decision itself is pure (read-only sqlite counts).


def db_sessions(path: Path) -> int | None:
    """Session count of a database, or ``None`` when it is missing/unreadable.

    Read-only and cheap (the count rides an index) so a start can say out loud
    which database it is about to use. A database without a ``sessions`` table
    (or an unreadable one) counts as "unknown", never as "empty-and-safe".
    """
    if not path.is_file():
        return None
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except sqlite3.Error:
        return None
    try:
        row = connection.execute("select count(*) from sessions").fetchone()
        return int(row[0]) if row else None
    except sqlite3.Error:
        return None
    finally:
        connection.close()


def nested_databases(home: Path) -> list[tuple[Path, int]]:
    """``home/workspaces/*/nini.db`` databases that still hold sessions.

    Exactly one level deep: that is the shape a nested legacy home leaves
    behind. Sibling workspaces of ``home`` (``home.parent/…``) are *not* listed
    here — they are a normal layout and must never block a start.
    """
    found: list[tuple[Path, int]] = []
    for candidate in sorted(home.glob("workspaces/*/nini.db")):
        count = db_sessions(candidate)
        if count:
            found.append((candidate, count))
    return found


@dataclass(frozen=True, slots=True)
class NestedHome:
    """An outer home whose database is empty while a nested copy holds sessions."""

    home: Path
    db: Path
    #: ``None`` = the outer database is missing; ``0`` = it exists but is empty.
    sessions: int | None
    nested: tuple[tuple[Path, int], ...]

    @property
    def start_home(self) -> Path:
        """The ``NINI_HOME`` that serves the nested data (the richest database)."""
        return max(self.nested, key=lambda item: item[1])[0].parent


def nested_home_conflict(home: Path) -> NestedHome | None:
    """The nested-home situation, or ``None`` when starting ``home`` is safe.

    Triggers only when **both** hold, so a first install, a normal workspace
    switch and a plain multi-workspace layout never trip it:

    * ``home/nini.db`` is missing (or has 0 sessions), **and**
    * ``home/workspaces/*/nini.db`` has at least one database with sessions.

    ``home.parent/nini.db`` is deliberately not consulted: a sibling workspace
    with data is the healthy case, not a nested legacy home.
    """
    if not home.is_dir():
        return None  # nothing on disk yet: a first install
    sessions = db_sessions(home / "nini.db")
    if sessions:  # a database with sessions is the real one — never block it
        return None
    nested = nested_databases(home)
    if not nested:
        return None
    return NestedHome(home=home, db=home / "nini.db", sessions=sessions, nested=tuple(nested))


# ------------------------------------------------------------- target + resolve


@dataclass(slots=True)
class ServiceTarget:
    """Where a command should connect, and which project that is."""

    url: str
    token: str | None = None
    entry: ProjectEntry | None = None
    state_dir: Path | None = None
    root: str | None = None
    started: bool = False
    adopted: bool = False
    note: str = ""

    @property
    def project_name(self) -> str:
        return self.entry.name if self.entry is not None else ""

    @property
    def project_id(self) -> str:
        return self.entry.id if self.entry is not None else ""


_REQUESTED: str | None = None


def set_requested_project(term: str | None) -> None:
    """``nini --project <name|id>``: target another project without changing cwd."""
    global _REQUESTED
    _REQUESTED = term.strip() if term else None


def requested_project() -> str | None:
    return _REQUESTED


def lookup_requested(registry: Registry | None = None) -> ProjectEntry | None:
    term = requested_project()
    if not term:
        return None
    if registry is not None:
        entry = registry.find(term)
    else:
        entry = find_project(term)
    if entry is None:
        raise ProjectError(
            f"unknown project {term!r} — pass a registry name/id, a known path, or see `nini ls`"
        )
    return entry


def resolve_current_root() -> Path:
    entry = lookup_requested()
    if entry is not None:
        return realpath(entry.path)
    return resolve_root(Path.cwd())


def project_mode(config: Config | None = None) -> bool:
    """Legacy per-project daemons: **opt-in** via ``NINI_PROJECTS=1``.

    The default (unset / ``0`` / any false value) is the single-host model: one
    endpoint, one token, the cwd only picks the project *context*.
    """
    flag = os.environ.get(_PROJECTS_ENV)
    if flag is None or flag.strip().lower() not in _TRUE_VALUES:
        return False
    if os.environ.get("NINI_HOME", "").strip():
        return False
    if os.environ.get("NINI_SERVICE_URL", "").strip():
        return False
    if os.environ.get("NINI_URL", "").strip():
        return False
    if config is not None:
        return not getattr(config, "service_url_explicit", False)
    try:
        cfg = load_config()
    except Exception:  # noqa: BLE001 — a broken config falls back to the host
        return False
    return not getattr(cfg, "service_url_explicit", False)


def target_from_entry(entry: ProjectEntry, *, started: bool = False) -> ServiceTarget:
    port = entry.port or DEFAULT_PORT
    return ServiceTarget(
        url=f"http://127.0.0.1:{port}",
        token=token_of(entry),
        entry=entry,
        state_dir=state_dir_of(entry),
        root=entry.path,
        started=started,
    )


def peek_target(config: Config | None = None) -> ServiceTarget | None:
    """Read-only view of the project this shell talks to (never starts, never writes)."""
    if not project_mode(config):
        return None
    entry = lookup_requested()
    if entry is not None:
        return target_from_entry(entry)
    root = resolve_root(Path.cwd())
    entry = Registry().find_by_path(root)
    if entry is not None:
        return target_from_entry(entry)
    legacy = find_legacy_daemon(root, timeout=0.3)
    if legacy is not None:
        port, directory = legacy
        entry = ProjectEntry(
            id=project_id(root),
            name=project_name(root),
            path=str(root),
            port=port,
            state_dir=str(directory),
        )
        target = target_from_entry(entry)
        target.adopted = True
        target.note = f"legacy daemon on :{port} ({directory})"
        return target
    return None


def current_state_dir(config: Config | None = None) -> Path | None:
    """State directory this shell's project uses (or would use), if any."""
    if not project_mode(config):
        return None
    entry = lookup_requested()
    if entry is None:
        root = resolve_root(Path.cwd())
        entry = Registry().find_by_path(root)
        if entry is None:
            legacy = find_legacy_daemon(root, timeout=0.3)
            if legacy is not None:
                return legacy[1]
            return projects_root() / project_id(root)
    return state_dir_of(entry)


# ---------------------------------------------------------------- single host
#
# One local service per machine + data directory (``docs/IDENTITY.md``). Every
# command addresses it through the helpers below; the cwd only contributes the
# *project context* (a row / a filter, plus the ``cwd`` of a new session).


def host_home() -> Path:
    """``NINI_HOME`` of the one local host (pinned > active workspace > root).

    A pre-merge install kept its state in ``~/.nini``; the workspace layout moved
    it to ``~/.nini/workspaces/<active>``. ``NINI_HOME`` may point at either the
    root or one workspace — ``workspace_root()`` walks back up in the second
    case — and the value returned here is handed to ``nini serve`` too, so the
    CLI and the daemon it spawns never disagree about the database/token.
    """
    try:
        store = WorkspaceStore()
        active = store.active_name()
    except Exception:  # noqa: BLE001 — an unreadable layout means the root home
        return nini_home()
    if active:
        return store.home_for(active)
    return nini_home()


def host_token_paths() -> list[Path]:
    """Token files the host may use, in documented priority order."""
    root = nini_home() / "token"
    home = host_home() / "token"
    paths = [root]
    if realpath(home) != realpath(root):
        paths.append(home)
    return paths


def _token_file_value(path: Path) -> str | None:
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return value or None


def _host_answers(service_url: str, *, timeout: float = 0.2) -> bool:
    """Cheap TCP check so a dead port costs no HTTP round-trips."""
    try:
        parts = urlsplit(service_url)
        host = parts.hostname or ""
        port = parts.port or 80
    except ValueError:
        return False
    if parts.scheme not in {"http", "https"}:
        return False
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _token_accepted(service_url: str, token: str, *, timeout: float = 0.5) -> bool:
    try:
        response = httpx.get(
            f"{service_url.rstrip('/')}/api/info",
            headers={"Authorization": f"Bearer {token}"},
            timeout=timeout,
            trust_env=False,
        )
    except httpx.HTTPError:
        return False
    return response.status_code == 200


_HOST_TOKEN_CACHE: dict[tuple[str, tuple[str, ...]], str] = {}


def host_token(service_url: str | None = None) -> str | None:
    """The one token every command sends, from any directory.

    Candidate order is ``NINI_TOKEN`` > ``~/.nini/token`` > ``<host home>/token``
    (``docs/IDENTITY.md``). When both files exist **and** a host answers, the
    first candidate the host *accepts* wins — a ``~/.nini/token`` left behind by
    a pre-merge root-home daemon must never shadow the token of the database in
    use. With no host (or nothing accepted) the host home's token is returned:
    that is the one ``nini serve`` reads from the ``NINI_HOME`` we would start,
    so the daemon we spawn accepts it on the first request.
    """
    env = os.environ.get("NINI_TOKEN", "").strip()
    if env:
        return env
    candidates = [
        (path, value) for path in host_token_paths() if (value := _token_file_value(path))
    ]
    if not candidates:
        return None
    if len(candidates) == 1 or not service_url:
        return candidates[-1][1]
    key = (service_url, tuple(value for _, value in candidates))
    cached = _HOST_TOKEN_CACHE.get(key)
    if cached is not None:
        return cached
    chosen = candidates[-1][1]
    if _host_answers(service_url):
        for _, value in candidates:
            if _token_accepted(service_url, value):
                chosen = value
                break
    _HOST_TOKEN_CACHE[key] = chosen
    return chosen


def host_token_source(service_url: str | None = None) -> Path:
    """Path of the token file :func:`host_token` reads (for ``nini token``)."""
    paths = host_token_paths()
    token = host_token(service_url)
    if token:
        for path in paths:
            if _token_file_value(path) == token:
                return path
    for path in paths:
        if path.exists():
            return path
    return host_home() / "token"


def host_db_path() -> Path:
    return host_home() / "nini.db"


_PROJECT_ROWS: dict[str, dict[str, dict[str, str]]] = {}


def db_projects(*, refresh: bool = False) -> dict[str, dict[str, str]]:
    """``projects`` rows of the host database, keyed by real path (read only).

    The registry is read-only metadata now, so this is the authoritative source
    for the display name of a directory. The database is opened ``mode=ro`` and
    is never created, migrated or written by this module.
    """
    db = host_db_path()
    key = str(db)
    if not refresh and key in _PROJECT_ROWS:
        return _PROJECT_ROWS[key]
    rows: dict[str, dict[str, str]] = {}
    connection = None
    try:
        import sqlite3

        connection = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2.0)
        for ident, name, path in connection.execute("SELECT id, name, path FROM projects"):
            if isinstance(path, str) and path:
                rows[str(realpath(path))] = {
                    "id": str(ident or ""),
                    "name": str(name or ""),
                    "path": path,
                }
    except Exception:  # noqa: BLE001 — a missing/locked db is "no rows", not an error
        rows = {}
    finally:
        if connection is not None:
            with contextlib.suppress(Exception):
                connection.close()
    _PROJECT_ROWS[key] = rows
    return rows


def _row_entry(row: dict[str, str], canonical: Path) -> ProjectEntry:
    ident = row.get("id") or project_id(canonical)
    return ProjectEntry(
        id=ident,
        name=row.get("name") or project_name(canonical, ident),
        path=str(canonical),
        port=0,
    )


def project_entry_for(root: str | Path) -> ProjectEntry:
    """Project context for ``root``: registry → DB row → synthesized.

    Pure read: the default path must not create ``~/.nini/projects/<id>`` or
    rewrite ``projects.json`` (N122).
    """
    canonical = realpath(root)
    entry = Registry().find_by_path(canonical)
    if entry is not None:
        return entry
    row = db_projects().get(str(canonical))
    if row is not None:
        return _row_entry(row, canonical)
    return ProjectEntry(
        id=project_id(canonical),
        name=project_name(canonical),
        path=str(canonical),
        port=0,
    )


def find_project(term: str) -> ProjectEntry | None:
    """Look a project up by path, id or name in the registry, then in the DB."""
    found = Registry().find(term)
    if found is not None:
        return found
    wanted = term.strip()
    if not wanted:
        return None
    rows = db_projects()
    target = realpath(wanted)
    for path, row in rows.items():
        if _same_path(path, target):
            return _row_entry(row, target)
    for path, row in rows.items():
        if row.get("id") == wanted or row.get("name") == wanted:
            return _row_entry(row, realpath(path))
    matches = [
        (path, row)
        for path, row in rows.items()
        if (row.get("id") or "").startswith(wanted) or (row.get("name") or "").startswith(wanted)
    ]
    if len(matches) == 1:
        return _row_entry(matches[0][1], realpath(matches[0][0]))
    return None


def host_workspace() -> Path:
    """Directory handed to ``serve --workspace`` when the host starts cold.

    The most recently used project in the registry (a real path), else
    ``~/nini`` when it exists, else the cwd. Phase B replaces this single global
    file root with a per-session one; until then a stable root beats a cwd that
    changes with wherever the first shell happened to be.
    """
    try:
        entries = Registry().read()
    except Exception:  # noqa: BLE001 — a broken registry must not block a start
        entries = {}
    if entries:
        newest = max(entries.values(), key=lambda item: item.last_used or "")
        path = realpath(newest.path)
        if path.is_dir():
            return path
    fallback = Path.home() / DEFAULT_HOST_WORKSPACE
    if fallback.is_dir():
        return realpath(fallback)
    return realpath(Path.cwd())


def host_root() -> Path:
    """Project root this shell is in (``--project`` wins over the cwd)."""
    requested = lookup_requested()
    if requested is not None:
        return realpath(requested.path)
    return resolve_root(Path.cwd())


def host_target(
    config: Config | None = None,
    *,
    root: str | Path | None = None,
    started: bool = False,
) -> ServiceTarget:
    """The one endpoint plus this shell's project context (never starts anything)."""
    cfg = config or load_config()
    project_root = realpath(root) if root is not None else host_root()
    return ServiceTarget(
        url=cfg.service_url,
        token=host_token(cfg.service_url),
        entry=project_entry_for(project_root),
        state_dir=host_home(),
        root=str(project_root),
        started=started,
    )


# ------------------------------------------------------------------ attach/start


def _spawn(port: int, state_dir: Path, root: Path, *, host: str = "127.0.0.1") -> None:
    """``nini serve --detach`` with the project's state dir as ``NINI_HOME``."""
    argv = [
        sys.executable,
        "-m",
        "nini_cli",
        "serve",
        "--detach",
        "--host",
        host,
        "--port",
        str(port),
        "--workspace",
        str(root),
    ]
    env = os.environ.copy()
    env["NINI_HOME"] = str(state_dir)
    env.pop("NINI_SERVICE_URL", None)
    try:
        completed = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=START_TIMEOUT_S + 20.0,
            env=env,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ProjectError(f"could not start project daemon: {exc}") from exc
    if completed.returncode != 0:
        detail = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part)
        raise ProjectError(f"project daemon exited {completed.returncode}: {detail}")


def _wait_ready(
    port: int, token: str | None, root: Path, *, timeout: float = START_TIMEOUT_S
) -> Probe:
    deadline = time.monotonic() + timeout
    probe = probe_port(port, token)
    while probe.state in {"down"} and time.monotonic() < deadline:
        time.sleep(0.15)
        probe = probe_port(port, token)
    return probe


@contextlib.contextmanager
def _project_lock(state_dir: Path, *, wait: float):
    """One starter per project (two shells racing in the same dir)."""
    ensure_dir(state_dir)
    try:
        handle = (state_dir / "service.lock").open("a+")
    except OSError:
        yield True
        return
    acquired = _acquire(handle, wait)
    try:
        yield acquired
    finally:
        if acquired and fcntl is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


def _attach(
    entry: ProjectEntry, root: Path, *, timeout: float = PROBE_TIMEOUT_S
) -> ServiceTarget | None:
    """Reuse the daemon recorded for this project, only when it is *this* root."""
    probe = probe_port(entry.port, token_of(entry), timeout=timeout)
    if probe.state == "healthy" and _same_path(probe.workspace, root):
        return target_from_entry(entry)
    return None


def _needs_new_port(entry: ProjectEntry, root: Path) -> bool:
    """True when the recorded port is taken by a foreign process / another root."""
    probe = probe_port(entry.port, token_of(entry))
    if probe.state == "down":
        return False  # the recorded port is ours to reuse
    return not (probe.state == "healthy" and _same_path(probe.workspace, root))


def _pid_of(state_dir: Path) -> int | None:
    try:
        return int((state_dir / "service.pid").read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def ensure_project_service(
    config: Config | None = None,
    *,
    reason: str = "",
    root: str | Path | None = None,
) -> ServiceTarget:
    """Attach to this project's daemon, adopting/starting one when needed.

    Order matches ``docs/PROJECTS.md``: reuse → adopt a matching legacy daemon →
    start on the recorded (or next free) port. A daemon belonging to another
    root is **never** attached to.
    """
    registry = Registry()
    requested = lookup_requested(registry)
    project_root = realpath(root or (requested.path if requested else Path.cwd()))
    if requested is not None:
        project_root = realpath(requested.path)

    entry = requested or registry.find_by_path(project_root)
    if entry is not None:
        attached = _attach(entry, project_root, timeout=PROBE_TIMEOUT_S)
        if attached is not None:
            return attached

    # Legacy adoption: reuse a running daemon whose workspace is this root and
    # register *its* state dir, so tokens/databases/sessions stay untouched.
    legacy = find_legacy_daemon(project_root)
    if legacy is not None:
        port, directory = legacy
        if entry is None:
            entry = ProjectEntry(
                id=project_id(project_root),
                name=project_name(project_root),
                path=str(project_root),
                port=port,
                git_common_dir=git_meta(project_root)[0],
                remote=git_meta(project_root)[1],
            )
        adopted = adopt(entry, port=port, state_dir=directory, registry=registry)
        target = target_from_entry(adopted)
        target.adopted = True
        target.note = f"adopted legacy daemon on :{port} ({directory})"
        return target

    if entry is None:
        entry = ensure_entry(project_root, registry=registry)

    state_dir = ensure_state_dir(entry, root=project_root)
    with _project_lock(state_dir, wait=START_TIMEOUT_S + 5.0):
        again = _attach(entry, project_root)
        if again is not None:
            return again
        port = entry.port or DEFAULT_PORT
        if _needs_new_port(entry, project_root):
            entries = registry.read()
            port = allocate_port(
                avoid=_reserved_ports(entries, exclude_path=entry.path) | {entry.port}
            )
            entry = update_port(entry, port, registry=registry)
        _spawn(port, state_dir, project_root)
        probe = _wait_ready(port, token_of(entry), project_root)
        if probe.state != "healthy" or not _same_path(probe.workspace, project_root):
            detail = probe.detail or probe.state
            raise ProjectError(
                f"project daemon on :{port} did not become healthy ({detail}); "
                f"see {state_dir / 'logs' / 'service.log'}"
            )
        target = target_from_entry(entry, started=True)
        return target


def wait_hint(target: ServiceTarget) -> str:
    if target.entry is None:
        return ""
    return f"project {target.entry.name} · {target.root} · :{target.entry.port}"


__all__ = [
    "DEFAULT_HOST_WORKSPACE",
    "DEFAULT_PORT",
    "PORT_END",
    "PORT_START",
    "NestedHome",
    "ProjectEntry",
    "ProjectError",
    "PortRangeExhausted",
    "Probe",
    "Registry",
    "ServiceTarget",
    "adopt",
    "allocate_port",
    "current_state_dir",
    "db_projects",
    "db_sessions",
    "ensure_entry",
    "ensure_project_service",
    "ensure_state_dir",
    "find_legacy_daemon",
    "find_project",
    "git_meta",
    "host_db_path",
    "host_home",
    "host_root",
    "host_target",
    "host_token",
    "host_token_paths",
    "host_token_source",
    "host_workspace",
    "iso_now",
    "legacy_state_dirs",
    "nested_databases",
    "nested_home_conflict",
    "peek_target",
    "port_is_free",
    "probe_port",
    "project_entry_for",
    "project_id",
    "project_mode",
    "project_name",
    "projects_root",
    "read_token",
    "realpath",
    "registry_path",
    "requested_project",
    "resolve_current_root",
    "resolve_root",
    "set_requested_project",
    "state_dir_of",
    "target_from_entry",
    "token_of",
    "update_port",
]
