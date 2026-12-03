"""Merge every legacy state directory into one v5 database (dry-run + apply).

Background: ``docs/IDENTITY.md`` ("Data migration (v5)"). Before v5 the machine
kept one state directory per project (``~/.nini/projects/<id>``) plus a legacy
workspace (``~/.nini/workspaces/<name>``), so the same session could exist in
several databases. v5 makes a project a *row* in one database; this module is
the offline engine that folds the old directories into it.

Two entry points:

* :func:`plan` — read-only. It never opens a source for writing and never
  creates a file; it reports what an apply *would* do.
* :func:`apply` — backs up every database first (``sqlite3`` backup API, not a
  file copy), then merges in one transaction and stamps ``user_version=5``.

The rules, in one place:

* **Ids are kept.** A session keeps its id, so clients see the same session
  after the merge.
* **One row per id.** When two sources carry the same session id the row with
  the newest ``updated_at`` wins and its whole record (session + messages +
  parts + events) is copied; the older record is dropped entirely. Sub-rows are
  never mixed between copies — a half-old/half-new transcript would be worse
  than losing the stale copy.
* **Events are renumbered.** ``events.seq`` is only an ordering key for
  snapshot + replay; the old numbers are not meaningful across databases. New
  events get ``target_max_seq + 1, +2, …`` in source order, so replay stays
  monotonic. ``ts`` / ``type`` / ``data`` / ``session`` are preserved.
* **Process-local tables are not imported**: ``permissions``, ``prompt_keys``
  and the prompt queue describe a live process, not history.
* **Uploads are content-addressed.** The filename *is* the sha256, so merging
  two ``uploads/`` directories is a copy-if-absent per digest.
* **Projects are inferred per session**: the session's own ``cwd`` decides
  (git worktree root, else the directory itself), which is the only rule that
  survives several repositories living in one old state directory. The
  source's registry/workspace path is the fallback for sessions without a
  ``cwd``; ``legacy-<source>`` is the last resort.

Nothing here starts or stops a daemon: :func:`apply` *refuses* to run while any
involved state directory has a live daemon (pid file, held lock or a healthy
``/health``), because merging under a writer would silently lose rows.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import urllib.error
import urllib.request
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .store import SCHEMA_VERSION, statements_for

#: Name of the marker written into the target state directory.
MIGRATION_MARKER = "migration.json"
#: Legacy databases are additive v3/v4; v5 is already the destination shape.
SUPPORTED_SOURCE_VERSIONS = (3, 4, 5)
BACKUP_SUFFIX = ".pre-merge-"
_UTC_STAMP = "%Y%m%dT%H%M%SZ"
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")

#: Columns copied from a source session, in a stable order. A v3 source lacks
#: ``pinned_at`` and a pre-v5 target lacks ``project_id``/``path``; every read
#: and write below intersects this list with ``PRAGMA table_info``.
_SESSION_COLUMNS = (
    "id",
    "title",
    "cwd",
    "model",
    "status",
    "created_at",
    "updated_at",
    "pinned_at",
    "source",
    "source_id",
)
_MESSAGE_COLUMNS = ("id", "session", "role", "content", "data", "created_at", "source", "source_id")
_PART_COLUMNS = (
    "id",
    "message_id",
    "session",
    "idx",
    "type",
    "text",
    "data",
    "created_at",
    "source",
    "source_id",
)
_EVENT_COLUMNS = ("seq", "v", "type", "session", "data", "ts")

#: Tables whose rows belong to a session and follow it (or are dropped with it).
_SESSION_CHILD_TABLES = ("messages", "parts", "events")


class MigrationError(RuntimeError):
    """Base error for a refused or impossible merge."""


class DaemonRunning(MigrationError):
    """A state directory still has a live daemon; apply refuses to race it."""

    def __init__(self, active: Sequence[dict[str, Any]]) -> None:
        self.active = list(active)
        detail = ", ".join(f"{item['path']} ({item['reason']})" for item in self.active)
        super().__init__(f"refusing to merge while a daemon is active: {detail}")


class AlreadyMigrated(MigrationError):
    """``migration.json`` exists and the target already holds sessions."""


class UnsupportedSchema(MigrationError):
    """A source is not a v3/v4/v5 nini database."""


# ---------------------------------------------------------------------------
# sources
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Source:
    """One legacy state directory (or an explicit database in tests)."""

    name: str
    db: Path
    home: Path
    project_path: str | None = None
    project_name: str | None = None
    git_common_dir: str | None = None
    remote: str | None = None

    @property
    def uploads_dir(self) -> Path:
        return self.home / "uploads"

    def to_json(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "db": str(self.db),
            "home": str(self.home),
            "project_path": self.project_path,
        }


def read_registry(home: str | Path) -> dict[str, dict[str, Any]]:
    """``projects.json`` keyed by realpath; a missing/broken file is ``{}``."""
    path = Path(home).expanduser() / "projects.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {
        os.path.realpath(key): value
        for key, value in raw.items()
        if isinstance(value, dict)
    }


def discover_sources(home: str | Path) -> list[Source]:
    """Legacy state directories under ``home``, in import order.

    Order matters only for ties: ``workspaces/*`` first (oldest layout), then
    ``projects/*`` (the per-project daemons). A directory without ``nini.db``
    carries no sessions and is skipped.
    """
    root = Path(home).expanduser()
    registry = read_registry(root)
    by_id = {str(entry.get("id")): entry for entry in registry.values() if entry.get("id")}
    sources: list[Source] = []

    workspaces = root / "workspaces"
    if workspaces.is_dir():
        for directory in sorted(workspaces.iterdir()):
            db = directory / "nini.db"
            if not db.is_file():
                continue
            meta = _read_json(directory / "workspace.json")
            project_path = meta.get("path") if isinstance(meta.get("path"), str) else None
            sources.append(
                Source(
                    name=f"workspaces/{directory.name}",
                    db=db,
                    home=directory,
                    project_path=project_path,
                    project_name=meta.get("name") or directory.name,
                )
            )

    projects = root / "projects"
    if projects.is_dir():
        for directory in sorted(projects.iterdir()):
            db = directory / "nini.db"
            if not db.is_file():
                continue
            entry = by_id.get(directory.name) or _entry_for_state_dir(registry, directory)
            entry = entry or {}
            project_path = entry.get("path")
            sources.append(
                Source(
                    name=f"projects/{directory.name}",
                    db=db,
                    home=directory,
                    project_path=project_path if isinstance(project_path, str) else None,
                    project_name=entry.get("name") or directory.name,
                    git_common_dir=entry.get("git_common_dir"),
                    remote=entry.get("remote"),
                )
            )
    return sources


def _entry_for_state_dir(registry: dict[str, dict[str, Any]], directory: Path) -> dict[str, Any]:
    target = os.path.realpath(directory)
    for entry in registry.values():
        state_dir = entry.get("state_dir")
        if isinstance(state_dir, str) and os.path.realpath(state_dir) == target:
            return entry
    return {}


def _read_json(path: Path) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


# ---------------------------------------------------------------------------
# read-only sqlite helpers
# ---------------------------------------------------------------------------


def _connect_ro(path: Path) -> sqlite3.Connection:
    """Open an existing database for reading only.

    ``mode=ro`` never creates a file and (unlike a plain connect) fails loudly
    if somebody points the migration at a path that is not a database.
    """
    absolute = Path(path).expanduser().resolve()
    conn = sqlite3.connect(f"{absolute.as_uri()}?mode=ro", uri=True)
    conn.text_factory = str
    return conn


def _table_exists(conn: sqlite3.Connection, table: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
    ).fetchone()
    return row is not None


def _columns(conn: sqlite3.Connection, table: str) -> list[str]:
    if not _table_exists(conn, table):
        return []
    return [str(row[1]) for row in conn.execute(f"PRAGMA table_info({table})")]


def _user_version(conn: sqlite3.Connection) -> int:
    row = conn.execute("PRAGMA user_version").fetchone()
    return int(row[0]) if row else 0


def _count(conn: sqlite3.Connection, table: str) -> int:
    if not _table_exists(conn, table):
        return 0
    row = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()
    return int(row[0]) if row else 0


def _file_bytes(path: Path) -> int:
    total = 0
    for suffix in ("", "-wal", "-shm"):
        try:
            total += (Path(str(path) + suffix)).stat().st_size
        except OSError:
            continue
    return total


def db_stats(db: str | Path) -> dict[str, Any]:
    """Version, row counts and on-disk size of one database (read-only)."""
    path = Path(db).expanduser()
    stats: dict[str, Any] = {
        "path": str(path),
        "exists": path.is_file(),
        "schema_version": 0,
        "sessions": 0,
        "messages": 0,
        "parts": 0,
        "events": 0,
        "events_max_seq": 0,
        "permissions": 0,
        "prompt_keys": 0,
        "bytes": 0,
    }
    if not stats["exists"]:
        return stats
    stats["bytes"] = _file_bytes(path)
    conn = _connect_ro(path)
    try:
        stats["schema_version"] = _user_version(conn)
        for table in ("sessions", "messages", "parts", "events", "permissions", "prompt_keys"):
            stats[table] = _count(conn, table)
        if _table_exists(conn, "events"):
            row = conn.execute("SELECT COALESCE(MAX(seq), 0) FROM events").fetchone()
            stats["events_max_seq"] = int(row[0]) if row else 0
    finally:
        conn.close()
    return stats


@dataclass
class UploadIndex:
    """Content-addressed files of one uploads directory, keyed by sha256."""

    files: dict[str, int] = field(default_factory=dict)  # sha -> bytes

    @property
    def count(self) -> int:
        return len(self.files)

    @property
    def total_bytes(self) -> int:
        return sum(self.files.values())


def scan_uploads(directory: str | Path) -> UploadIndex:
    """``{sha256: size}`` for a content-addressed uploads directory.

    The service stores ``<sha256>.<ext>``; the digest is parsed from the name so
    the scan is O(dirents) and never hashes a 10 MiB image again. A file whose
    name is not a digest (a hand-dropped file) is hashed once, which keeps the
    merge honest instead of silently skipping it.
    """
    index = UploadIndex()
    root = Path(directory).expanduser()
    if not root.is_dir():
        return index
    for entry in os.scandir(root):
        if not entry.is_file(follow_symlinks=False):
            continue
        stem = entry.name.split(".", 1)[0]
        try:
            if not _SHA_RE.match(stem):
                stem = hashlib.sha256(Path(entry.path).read_bytes()).hexdigest()
            index.files[stem] = entry.stat().st_size
        except OSError:
            continue
    return index


def _offer_probe(path: Path) -> dict[str, Any]:
    """Existence/size/mtime of an identity or token file — never its content."""
    try:
        info = path.stat()
    except OSError:
        return {"path": str(path), "exists": False, "bytes": 0, "mtime": None}
    return {
        "path": str(path),
        "exists": True,
        "bytes": info.st_size,
        "mtime": datetime.fromtimestamp(info.st_mtime, UTC).isoformat(),
    }


# ---------------------------------------------------------------------------
# daemon detection
# ---------------------------------------------------------------------------


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _lock_held(path: Path) -> bool:
    """True when another process holds ``flock`` on ``path``."""
    if not path.is_file():
        return False
    try:
        import fcntl  # noqa: PLC0415 - POSIX-only, imported where it is used

        handle = os.open(path, os.O_RDWR)
    except OSError:
        return False
    try:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except OSError:
            return False
        fcntl.flock(handle, fcntl.LOCK_UN)
        return False
    finally:
        os.close(handle)


def _http_alive(port: int, timeout: float = 0.25) -> bool:
    url = f"http://127.0.0.1:{int(port)}/health"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as response:  # noqa: S310 - loopback
            return 200 <= int(response.status) < 300
    except (urllib.error.URLError, OSError, ValueError):
        return False


def daemon_activity(home: str | Path, *, registry: dict[str, dict[str, Any]] | None = None,
                    port: int | None = None) -> list[dict[str, Any]]:
    """Reasons why a state directory is (probably) owned by a live daemon.

    Three independent signals, because each one can be stale on its own:
    ``service.pid`` naming a live pid, ``service.lock`` actually locked, or a
    healthy ``/health`` on the port the registry recorded.
    """
    directory = Path(home).expanduser()
    reasons: list[dict[str, Any]] = []
    pid_file = directory / "service.pid"
    try:
        pid = int(pid_file.read_text(encoding="utf-8").strip() or 0)
    except (OSError, ValueError):
        pid = 0
    if pid and _pid_alive(pid):
        reasons.append({"path": str(directory), "reason": f"pid {pid} alive", "signal": "pid"})
    if _lock_held(directory / "service.lock"):
        reasons.append({"path": str(directory), "reason": "service.lock held", "signal": "lock"})
    resolved_port = port or _registered_port(directory, registry or {})
    if resolved_port and _http_alive(resolved_port):
        reasons.append(
            {
                "path": str(directory),
                "reason": f"http://127.0.0.1:{resolved_port}/health answers",
                "signal": "http",
            }
        )
    return reasons


def _registered_port(directory: Path, registry: dict[str, dict[str, Any]]) -> int | None:
    target = os.path.realpath(directory)
    for key, entry in registry.items():
        state_dir = entry.get("state_dir")
        if os.path.realpath(key) == target or (
            isinstance(state_dir, str) and os.path.realpath(state_dir) == target
        ):
            try:
                return int(entry.get("port"))
            except (TypeError, ValueError):
                return None
    return None


# ---------------------------------------------------------------------------
# project inference
# ---------------------------------------------------------------------------


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "surrogateescape")).hexdigest()


def repo_root(cwd: str | None) -> str | None:
    """Nearest ancestor of ``cwd`` that carries ``.git``; ``cwd`` itself if none.

    Walking the filesystem is deliberate: shelling out to ``git`` for ~800
    sessions would dominate the migration, and a worktree's ``.git`` *file*
    (``gitdir: …``) is detected the same way as a normal directory.
    """
    if not cwd:
        return None
    try:
        current = os.path.realpath(cwd)
    except OSError:
        return None
    probe = current
    while True:
        if os.path.exists(os.path.join(probe, ".git")):
            return probe
        parent = os.path.dirname(probe)
        if parent == probe:
            return current
        probe = parent


def _git_metadata(root: str) -> tuple[str | None, str | None]:
    """``(git_common_dir, remote)`` from ``<root>/.git/config`` if present."""
    git_dir = os.path.join(root, ".git")
    if not os.path.exists(git_dir):
        return None, None
    if os.path.isfile(git_dir):  # worktree: "gitdir: /path/to/.git/worktrees/x"
        try:
            pointer = Path(git_dir).read_text(encoding="utf-8").strip()
        except OSError:
            return git_dir, None
        common = pointer.split(":", 1)[1].strip() if ":" in pointer else git_dir
        git_dir = common
    config = Path(git_dir) / "config"
    remote = None
    try:
        text = config.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return git_dir, None
    section = ""
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            section = stripped[1:-1].strip()
            continue
        if section == 'remote "origin"' and stripped.startswith("url"):
            _, _, value = stripped.partition("=")
            remote = value.strip() or None
    return git_dir, remote


@dataclass
class Project:
    id: str
    path: str | None
    name: str
    git_common_dir: str | None = None
    remote: str | None = None
    created_at: str | None = None
    last_used: str | None = None
    origin: str = "session.cwd"

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "path": self.path,
            "name": self.name,
            "git_common_dir": self.git_common_dir,
            "remote": self.remote,
            "created_at": self.created_at,
            "last_used": self.last_used,
            "origin": self.origin,
        }


class ProjectIndex:
    """Dedupes project rows while sessions are assigned to them."""

    def __init__(self, now: str) -> None:
        self.now = now
        self.by_path: dict[str, Project] = {}

    def for_root(self, root: str, *, origin: str = "session.cwd") -> Project:
        normalised = os.path.realpath(root)
        existing = self.by_path.get(normalised)
        if existing is not None:
            return existing
        git_common_dir, remote = _git_metadata(normalised)
        project = Project(
            id=_sha(normalised)[:12],
            path=normalised,
            name=f"{os.path.basename(normalised) or normalised}-{_sha(normalised)[:8]}",
            git_common_dir=git_common_dir,
            remote=remote,
            created_at=self.now,
            origin=origin,
        )
        self.by_path[normalised] = project
        return project

    def for_legacy(self, source_name: str) -> Project:
        key = f"legacy:{source_name}"
        name = f"legacy-{source_name.replace('/', '-')}"
        project = Project(
            id=_sha(key)[:12],
            path=None,
            name=name,
            created_at=self.now,
            origin="legacy",
        )
        # Legacy rows have no path, so they cannot collide in `by_path`.
        return project

    def register(self, path: str | None, name: str | None, *, git_common_dir: str | None = None,
                 remote: str | None = None, last_used: str | None = None) -> Project | None:
        """Seed a project from the registry so its name/remote are preserved."""
        if not path:
            return None
        project = self.for_root(path, origin="registry")
        if name:
            project.name = name
        if git_common_dir:
            project.git_common_dir = git_common_dir
        if remote:
            project.remote = remote
        if last_used:
            project.last_used = last_used
        return project


def _relative_path(cwd: str | None, root: str | None) -> str | None:
    if not cwd or not root:
        return None
    try:
        rel = os.path.relpath(os.path.realpath(cwd), os.path.realpath(root))
    except (OSError, ValueError):
        return None
    return "" if rel == "." else rel.replace(os.sep, "/")


# ---------------------------------------------------------------------------
# merge model (shared by plan and apply)
# ---------------------------------------------------------------------------


def _ts_key(value: Any) -> tuple[int, str]:
    if not isinstance(value, str) or not value:
        return (0, "")
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return (1, value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return (2, parsed.astimezone(UTC).isoformat())


def _load_source_sessions(conn: sqlite3.Connection) -> dict[str, dict[str, Any]]:
    columns = _columns(conn, "sessions")
    if not columns:
        return {}
    wanted = [name for name in _SESSION_COLUMNS if name in columns]
    rows = conn.execute(f"SELECT {', '.join(wanted)} FROM sessions").fetchall()
    return {str(row[0]): dict(zip(wanted, row, strict=True)) for row in rows}


@dataclass
class MergeModel:
    """What an apply would do; produced from read-only connections only."""

    target_db: Path
    target_stats: dict[str, Any]
    sources: list[Source]
    source_stats: list[dict[str, Any]]
    winners: dict[str, dict[str, Any]] = field(default_factory=dict)
    winner_source: dict[str, int | None] = field(default_factory=dict)  # None = target
    sessions_by_source: list[list[str]] = field(default_factory=list)
    projects: dict[str, Project] = field(default_factory=dict)
    project_of_session: dict[str, str] = field(default_factory=dict)
    session_path: dict[str, str | None] = field(default_factory=dict)
    duplicates: list[dict[str, Any]] = field(default_factory=list)
    import_counts: dict[str, int] = field(default_factory=lambda: {
        "sessions": 0, "messages": 0, "parts": 0, "events": 0
    })
    uploads_per_source: list[UploadIndex] = field(default_factory=list)
    target_uploads: UploadIndex = field(default_factory=UploadIndex)
    unscoped_events: dict[int, int] = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)
    now: str = ""


def _build_model(target: str | Path, sources: Sequence[Source], *, now: str) -> MergeModel:
    target_db = Path(target).expanduser()
    target_stats = db_stats(target_db)
    model = MergeModel(
        target_db=target_db,
        target_stats=target_stats,
        sources=list(sources),
        source_stats=[db_stats(source.db) for source in sources],
        now=now,
    )
    projects = ProjectIndex(now)

    target_rows: dict[str, dict[str, Any]] = {}
    if target_stats["exists"]:
        conn = _connect_ro(target_db)
        try:
            target_rows = _load_source_sessions(conn) if _table_exists(conn, "sessions") else {}
        finally:
            conn.close()

    # Seed project rows from the registry/workspace metadata before inference so
    # an existing name/remote survives when a session points at the same root.
    for source in sources:
        if source.project_path:
            projects.register(
                source.project_path,
                source.project_name,
                git_common_dir=source.git_common_dir,
                remote=source.remote,
            )

    # session id -> (rank, source index, row). Rank orders "who wins".
    best: dict[str, tuple[tuple[int, str], int | None, dict[str, Any]]] = {}
    occurrences: dict[str, list[tuple[str, str]]] = {}
    for session_id, row in target_rows.items():
        best[session_id] = (_ts_key(row.get("updated_at")), None, row)
        occurrences[session_id] = [("target", str(row.get("updated_at") or ""))]

    for index, source in enumerate(sources):
        stats = model.source_stats[index]
        if not stats["exists"]:
            model.warnings.append(f"{source.name}: database missing ({source.db}); skipped")
            model.sessions_by_source.append([])
            model.uploads_per_source.append(UploadIndex())
            continue
        if stats["schema_version"] not in SUPPORTED_SOURCE_VERSIONS:
            model.warnings.append(
                f"{source.name}: user_version={stats['schema_version']} is not v3/v4/v5;"
                " read-only, rows not imported"
            )
            model.sessions_by_source.append([])
            model.uploads_per_source.append(UploadIndex())
            continue
        conn = _connect_ro(source.db)
        try:
            rows = _load_source_sessions(conn)
        finally:
            conn.close()
        model.uploads_per_source.append(scan_uploads(source.uploads_dir))
        ids: list[str] = []
        for session_id, row in rows.items():
            key = _ts_key(row.get("updated_at"))
            current = best.get(session_id)
            # Newest `updated_at` wins; ties keep the target, then the earlier
            # source, so a merge is deterministic and never rewrites for free.
            if current is None or key > current[0]:
                best[session_id] = (key, index, row)
            occurrences.setdefault(session_id, [])
            occurrences[session_id].append((source.name, str(row.get("updated_at") or "")))
            ids.append(session_id)
        model.sessions_by_source.append(ids)

    model.winners = {session_id: entry[2] for session_id, entry in best.items()}
    model.winner_source = {
        session_id: entry[1] for session_id, entry in best.items()
    }

    # Duplicate report: every id that existed more than once.
    for session_id, seen in occurrences.items():
        if len(seen) < 2:
            continue
        winner = model.winner_source.get(session_id)
        kept = "target" if winner is None else sources[winner].name
        model.duplicates.append(
            {
                "id": session_id,
                "kept": kept,
                "dropped": [
                    {"source": name, "updated_at": ts}
                    for name, ts in seen
                    if not (name == kept)
                ],
            }
        )
    model.duplicates.sort(key=lambda item: item["id"])

    # Project inference for every incoming session (target rows already carry
    # their own project_id in v5; they win and are skipped on apply).
    for index, source in enumerate(sources):
        for session_id in model.sessions_by_source[index]:
            if model.winner_source.get(session_id) != index:
                continue
            row = model.winners[session_id]
            cwd = row.get("cwd")
            root = repo_root(cwd)
            project: Project
            if root:
                project = projects.for_root(root)
            elif source.project_path:
                project = projects.for_root(source.project_path, origin="registry")
                root = project.path
            else:
                project = projects.for_legacy(source.name)
                root = None
                model.warnings.append(
                    f"{source.name}: session {session_id} has no cwd and no project path;"
                    " filed under its legacy project"
                )
            model.projects[project.id] = project
            model.project_of_session[session_id] = project.id
            model.session_path[session_id] = _relative_path(cwd, root)

    # Counts of the child rows that follow each winning session.
    for index, source in enumerate(sources):
        ids = [
            session_id
            for session_id in model.sessions_by_source[index]
            if model.winner_source.get(session_id) == index
        ]
        if not ids:
            continue
        conn = _connect_ro(source.db)
        try:
            for table in ("messages", "parts"):
                counts = _child_counts(conn, table)
                model.import_counts[table] += sum(counts.get(session_id, 0) for session_id in ids)
            counts = _child_counts(conn, "events")
            model.import_counts["events"] += sum(counts.get(session_id, 0) for session_id in ids)
            model.unscoped_events[index] = max(
                model.source_stats[index]["events"] - sum(counts.values()), 0
            )
        finally:
            conn.close()
        model.import_counts["sessions"] += len(ids)

    model.target_uploads = scan_uploads((target_db.parent) / "uploads")
    return model


def _child_counts(conn: sqlite3.Connection, table: str) -> dict[str, int]:
    if not _table_exists(conn, table):
        return {}
    rows = conn.execute(f"SELECT session, COUNT(*) FROM {table} GROUP BY session").fetchall()
    return {str(row[0]): int(row[1]) for row in rows if row[0] is not None}


def _distinct_server_ids(model: MergeModel) -> dict[str, Any]:
    """Relay identity: more than one server_id means pairing must be redone."""
    found: dict[str, str] = {}
    candidates = [(source.name, source.home / "server_id") for source in model.sources]
    candidates.append(("target", model.target_db.parent / "server_id"))
    for name, path in candidates:
        try:
            value = path.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if value:
            found[name] = value
    distinct = sorted(set(found.values()))
    return {
        "needed": len(distinct) > 1,
        "distinct": len(distinct),
        "sources": {name: value[:8] for name, value in found.items()},
    }


def _uploads_summary(model: MergeModel) -> dict[str, Any]:
    merged: dict[str, int] = dict(model.target_uploads.files)
    per_source: dict[str, dict[str, int]] = {}
    for index, source in enumerate(model.sources):
        index_info = model.uploads_per_source[index]
        per_source[source.name] = {"files": index_info.count, "bytes": index_info.total_bytes}
        for digest, size in index_info.files.items():
            merged.setdefault(digest, size)
    duplicate_files = sum(model.uploads_per_source[i].count for i in range(len(model.sources)))
    duplicate_files += model.target_uploads.count
    duplicate_files -= len(merged)
    return {
        "unique_files": len(merged),
        "unique_bytes": sum(merged.values()),
        "duplicate_files": max(duplicate_files, 0),
        "per_source": per_source,
    }


def _load_ids(db: Path) -> set[str]:
    if not Path(db).is_file():
        return set()
    conn = _connect_ro(db)
    try:
        if not _table_exists(conn, "sessions"):
            return set()
        return {str(row[0]) for row in conn.execute("SELECT id FROM sessions")}
    finally:
        conn.close()


def _model_to_plan(model: MergeModel, *, duplicate_limit: int = 200) -> dict[str, Any]:
    target_ids = _load_ids(model.target_db)
    all_source_ids = {source.name: _load_ids(source.db) for source in model.sources}
    union_sources: set[str] = set().union(*all_source_ids.values()) if all_source_ids else set()

    per_source: dict[str, Any] = {}
    identity_global = _offer_probe(Path.home() / ".nini" / "identity.json")
    token_global = _offer_probe(model.target_db.parent / "token")
    for index, source in enumerate(model.sources):
        stats = model.source_stats[index]
        ids = model.sessions_by_source[index]
        others = set().union(
            *(value for name, value in all_source_ids.items() if name != source.name)
        ) if len(all_source_ids) > 1 else set()
        identity_local = _offer_probe(source.home / "identity.json")
        token_local = _offer_probe(source.home / "token")
        per_source[source.name] = {
            "db": str(source.db),
            "exists": stats["exists"],
            "schema_version": stats["schema_version"],
            "sessions": stats["sessions"],
            "messages": stats["messages"],
            "parts": stats["parts"],
            "events": stats["events"],
            "events_max_seq": stats["events_max_seq"],
            "bytes": stats["bytes"],
            "uploads": {
                "files": model.uploads_per_source[index].count,
                "bytes": model.uploads_per_source[index].total_bytes,
            },
            "duplicate_ids": {
                "vs_target": len(set(ids) & target_ids),
                "vs_other_sources": len(set(ids) & others),
            },
            "identity": {
                "source": "global" if identity_global["exists"] else (
                    "source" if identity_local["exists"] else "none"
                ),
                "global": identity_global,
                "local": identity_local,
            },
            "token": {
                "source": "global" if token_global["exists"] else (
                    "source" if token_local["exists"] else "none"
                ),
                "global": token_global,
                "local": token_local,
            },
            "wins": sum(1 for s in ids if model.winner_source.get(s) == index),
        }

    duplicates_items = model.duplicates
    truncated = len(duplicates_items) > duplicate_limit
    drop_rows = sum(len(item["dropped"]) for item in model.duplicates)
    target_max = model.target_stats["events_max_seq"]
    uploads = _uploads_summary(model)
    relay = _distinct_server_ids(model)
    per_project_sessions: dict[str, int] = {}
    for project_id in model.project_of_session.values():
        per_project_sessions[project_id] = per_project_sessions.get(project_id, 0) + 1
    projects = sorted(
        (project.to_json() for project in model.projects.values()),
        key=lambda item: (-per_project_sessions.get(item["id"], 0), str(item["path"])),
    )
    for project in projects:
        project["sessions"] = per_project_sessions.get(project["id"], 0)
    return {
        "generated_at": model.now,
        "target": dict(model.target_stats),
        "sources": [source.to_json() for source in model.sources],
        "schema_version": SCHEMA_VERSION,
        "unique_sessions": len(model.winners),
        "duplicates": {
            "total": len(model.duplicates),
            "dropped_rows": drop_rows,
            "cross_source": _cross_source_count(all_source_ids),
            "already_in_target": len(union_sources & target_ids),
            "items": duplicates_items[:duplicate_limit],
            "truncated": truncated,
        },
        "per_source": per_source,
        "projects": projects,
        "uploads": uploads,
        "backup_bytes": model.target_stats["bytes"]
        + sum(stats["bytes"] for stats in model.source_stats),
        "relay_rebind_needed": relay["needed"],
        "relay": relay,
        "events": {
            "to_import": model.import_counts["events"],
            "target_max_seq": target_max,
            "final_max_seq": target_max + model.import_counts["events"],
            "unscoped_skipped": sum(model.unscoped_events.values()),
        },
        "import_counts": dict(model.import_counts),
        "warnings": model.warnings,
    }


def _cross_source_count(all_source_ids: dict[str, set[str]]) -> int:
    """Session ids that exist in at least two sources."""
    seen: set[str] = set()
    duplicated: set[str] = set()
    for ids in all_source_ids.values():
        duplicated |= seen & ids
        seen |= ids
    return len(duplicated)


# ---------------------------------------------------------------------------
# public API: plan
# ---------------------------------------------------------------------------


def plan(
    target: str | Path,
    sources: Sequence[Source],
    *,
    now: str | None = None,
    duplicate_limit: int = 200,
) -> dict[str, Any]:
    """Read-only merge preview. Creates no file, opens every db ``mode=ro``."""
    stamp = now or _utc_now()
    model = _build_model(target, sources, now=stamp)
    report = _model_to_plan(model, duplicate_limit=duplicate_limit)
    registry = read_registry(Path(target).expanduser().parent)
    target_activity = daemon_activity(Path(target).expanduser().parent, registry=registry)
    report["target"]["daemon"] = target_activity
    for entry in report["per_source"].values():
        if not entry["exists"]:
            continue
        entry["daemon"] = daemon_activity(
            Path(entry["db"]).parent, registry=registry
        )
    return report


# ---------------------------------------------------------------------------
# public API: apply
# ---------------------------------------------------------------------------


def _utc_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _stamp(now: str) -> str:
    parsed = datetime.fromisoformat(now.replace("Z", "+00:00"))
    return parsed.astimezone(UTC).strftime(_UTC_STAMP)


def _unique(path: Path) -> Path:
    if not path.exists():
        return path
    for index in range(2, 1000):
        candidate = path.with_name(f"{path.name}.{index}")
        if not candidate.exists():
            return candidate
    raise MigrationError(f"cannot find a free backup name for {path}")


def backup_database(
    db: str | Path, backup_dir: str | Path | None, *, stamp: str
) -> dict[str, Any]:
    """Copy one sqlite database with the backup API (WAL-safe, atomic pages).

    A plain ``shutil.copy`` of a WAL database can miss the ``-wal`` file and
    produce a database that rolls back; ``sqlite3.Connection.backup`` reads
    through the WAL and writes a consistent snapshot. ``backup_dir=None`` keeps
    the backup next to its database (``nini.db.pre-merge-<stamp>``).
    """
    source_path = Path(db).expanduser()
    if not source_path.is_file():
        return {"db": str(source_path), "backup": None, "bytes": 0, "skipped": True}
    destination = (
        Path(backup_dir).expanduser() if backup_dir is not None else source_path.parent
    ) / (source_path.name + BACKUP_SUFFIX + stamp)
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination = _unique(destination)
    src = _connect_ro(source_path)
    try:
        dst = sqlite3.connect(str(destination))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    os.chmod(destination, stat.S_IRUSR | stat.S_IWUSR)  # 0600: it holds history
    return {
        "db": str(source_path),
        "backup": str(destination),
        "bytes": destination.stat().st_size,
        "skipped": False,
    }


def ensure_v5(conn: sqlite3.Connection) -> int:
    """Bring an open (writable) database to v5 in place; returns the version.

    Reuses :func:`nini_core.store.statements_for`, so the offline merge and the
    daemon's own ``_migrate`` can never disagree about what v5 adds.
    """
    current = _user_version(conn)
    if current > SCHEMA_VERSION:
        raise UnsupportedSchema(
            f"target user_version={current} is newer than this build ({SCHEMA_VERSION})"
        )
    for version in range(current + 1, SCHEMA_VERSION + 1):
        conn.execute("BEGIN IMMEDIATE")
        try:
            locked = _user_version(conn)
            if locked >= version:
                conn.execute("COMMIT")
                continue
            columns = set(_columns(conn, "sessions"))
            for statement in statements_for(version, columns):
                conn.execute(statement)
            conn.execute(f"PRAGMA user_version={version}")
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    return _user_version(conn)


def _read_columns(conn: sqlite3.Connection, table: str, wanted: Sequence[str]) -> list[str]:
    present = set(_columns(conn, table))
    return [name for name in wanted if name in present]


def _fetch_session_rows(
    conn: sqlite3.Connection, table: str, columns: Sequence[str], session_ids: Iterable[str]
) -> list[tuple[Any, ...]]:
    ids = list(session_ids)
    rows: list[tuple[Any, ...]] = []
    # A session can own thousands of parts; a small chunk bounds peak memory
    # while still using one statement per 100 sessions.
    chunk = 100
    for start in range(0, len(ids), chunk):
        part = ids[start : start + chunk]
        placeholders = ",".join("?" * len(part))
        rows.extend(
            conn.execute(
                f"SELECT {', '.join(columns)} FROM {table}"
                f" WHERE session IN ({placeholders}) ORDER BY rowid",
                part,
            ).fetchall()
        )
    return rows


def _copy_uploads(model: MergeModel, target_home: Path) -> dict[str, Any]:
    """Copy-if-absent every source upload into ``<target>/uploads`` by digest."""
    destination = target_home / "uploads"
    seen = dict(model.target_uploads.files)
    copied = 0
    copied_bytes = 0
    skipped = 0
    for index, source in enumerate(model.sources):
        index_info = model.uploads_per_source[index]
        if not index_info.files:
            continue
        for entry in os.scandir(source.uploads_dir):
            if not entry.is_file(follow_symlinks=False):
                continue
            stem = entry.name.split(".", 1)[0]
            digest = stem if _SHA_RE.match(stem) else hashlib.sha256(
                Path(entry.path).read_bytes()
            ).hexdigest()
            size = entry.stat().st_size
            if digest in seen:
                skipped += 1
                continue
            seen[digest] = size
            copied += 1
            copied_bytes += size
            destination.mkdir(parents=True, exist_ok=True, mode=0o700)
            staged = destination / f".{entry.name}.tmp"
            shutil.copyfile(entry.path, staged)
            os.chmod(staged, stat.S_IRUSR | stat.S_IWUSR)
            os.replace(staged, destination / entry.name)
    return {"copied": copied, "bytes": copied_bytes, "skipped": skipped}


def _insert_projects(conn: sqlite3.Connection, model: MergeModel, now_iso: str) -> None:
    """Insert/refresh one row per inferred project (id and path are stable)."""
    for project in model.projects.values():
        conn.execute(
            "INSERT INTO projects(id, path, name, git_common_dir, remote, created_at,"
            " last_used) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
            (
                project.id,
                project.path,
                project.name,
                project.git_common_dir,
                project.remote,
                project.created_at or now_iso,
                project.last_used,
            ),
        )
        # A registry name/remote may be newer than what the first insert wrote;
        # keep the row's id and path, refresh the metadata.
        conn.execute(
            "UPDATE projects SET name=COALESCE(?, name),"
            " git_common_dir=COALESCE(?, git_common_dir),"
            " remote=COALESCE(?, remote), last_used=COALESCE(?, last_used)"
            " WHERE id=?",
            (
                project.name,
                project.git_common_dir,
                project.remote,
                project.last_used,
                project.id,
            ),
        )


def _session_insert_columns(conn: sqlite3.Connection) -> list[str]:
    return _read_columns(conn, "sessions", (*_SESSION_COLUMNS, "project_id", "path"))


def _apply_session(
    conn: sqlite3.Connection,
    model: MergeModel,
    session_id: str,
    *,
    columns: list[str],
    now: str,
) -> None:
    source_index = model.winner_source.get(session_id)
    if source_index is None:
        return
    row = model.winners[session_id]
    payload = {name: row.get(name) for name in _SESSION_COLUMNS}
    payload["id"] = session_id
    payload["title"] = payload.get("title") or "New session"
    payload["status"] = payload.get("status") or "idle"
    payload["created_at"] = payload.get("created_at") or now
    payload["updated_at"] = payload.get("updated_at") or now
    payload["project_id"] = model.project_of_session.get(session_id)
    payload["path"] = model.session_path.get(session_id)
    conn.execute(
        f"INSERT OR REPLACE INTO sessions({', '.join(columns)})"
        f" VALUES({', '.join('?' * len(columns))})",
        [payload.get(column) for column in columns],
    )


def apply(  # noqa: C901 - the steps are sequential and each one is documented
    target: str | Path,
    sources: Sequence[Source],
    backup_dir: str | Path | None = None,
    *,
    now: str | None = None,
    force_non_empty: bool = False,
) -> dict[str, Any]:
    """Merge ``sources`` into ``target``; refuses while a daemon is running.

    ``force_non_empty`` exists for tests that deliberately merge into a
    populated v5 database; it never bypasses the daemon check.
    """
    stamp = now or _utc_now()
    target_db = Path(target).expanduser()
    target_home = target_db.parent
    target_home.mkdir(parents=True, exist_ok=True, mode=0o700)

    registry = read_registry(target_home)
    active: list[dict[str, Any]] = []
    active.extend(daemon_activity(target_home, registry=registry))
    for source in sources:
        active.extend(daemon_activity(source.home, registry=registry))
    # `_lock_held` returns False when the lock file is unreadable; a stale
    # service.pid naming a dead pid is not activity. Duplicates are dropped.
    unique_active = {(item["path"], item["reason"]) for item in active}
    if unique_active:
        raise DaemonRunning([{"path": p, "reason": r} for p, r in sorted(unique_active)])

    marker = target_home / MIGRATION_MARKER
    existing_sessions = db_stats(target_db)["sessions"] if target_db.is_file() else 0
    if marker.exists() and existing_sessions > 0 and not force_non_empty:
        raise AlreadyMigrated(
            f"{marker} exists and {target_db} already holds {existing_sessions} sessions;"
            " refusing to merge twice"
        )

    # Back up *before* reading anything for the merge: the plan below must see
    # the same bytes the backup captured. Each backup sits next to its database
    # unless the caller asked for one directory.
    chosen_backup_dir = Path(backup_dir).expanduser() if backup_dir else None
    backups = [backup_database(target_db, chosen_backup_dir, stamp=_stamp(stamp))]
    for source in sources:
        backups.append(backup_database(source.db, chosen_backup_dir, stamp=_stamp(stamp)))

    model = _build_model(target_db, sources, now=stamp)
    conn = sqlite3.connect(str(target_db), isolation_level=None)
    conn.text_factory = str
    try:
        conn.execute("PRAGMA busy_timeout=5000")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        ensure_v5(conn)
        columns = _session_insert_columns(conn)
        message_columns = _read_columns(conn, "messages", _MESSAGE_COLUMNS)
        part_columns = _read_columns(conn, "parts", _PART_COLUMNS)
        event_columns = _read_columns(conn, "events", _EVENT_COLUMNS)
        skipped = {
            "permissions": sum(stats["permissions"] for stats in model.source_stats),
            "prompt_keys": sum(stats["prompt_keys"] for stats in model.source_stats),
            "queue": 0,
            "import_state": 0,
            "events_unscoped": sum(model.unscoped_events.values()),
            "duplicate_sessions": sum(len(item["dropped"]) for item in model.duplicates),
        }

        conn.execute("BEGIN IMMEDIATE")
        try:
            now_iso = (
                datetime.fromisoformat(stamp.replace("Z", "+00:00"))
                .astimezone(UTC)
                .isoformat()
            )
            _insert_projects(conn, model, now_iso)

            # Phase 1 — a session the target already has is replaced only when a
            # source won the id. Dropping it here (before any insert) also
            # removes its events, so the sequence base below is the real max of
            # the rows that survive.
            replaced = 0
            for index in range(len(sources)):
                for session_id in model.sessions_by_source[index]:
                    if model.winner_source.get(session_id) != index:
                        continue
                    if conn.execute(
                        "SELECT 1 FROM sessions WHERE id=?", (session_id,)
                    ).fetchone() is None:
                        continue
                    for table in _SESSION_CHILD_TABLES:
                        conn.execute(f"DELETE FROM {table} WHERE session=?", (session_id,))
                    conn.execute("DELETE FROM sessions WHERE id=?", (session_id,))
                    replaced += 1

            next_seq = int(
                conn.execute("SELECT COALESCE(MAX(seq), 0) FROM events").fetchone()[0]
            ) + 1
            first_event_seq: int | None = None
            last_event_seq: int | None = None
            imported: dict[str, int] = {
                "sessions": 0,
                "messages": 0,
                "parts": 0,
                "events": 0,
                "projects": len(model.projects),
            }

            # Phase 2 — sessions, messages and parts, copied per winning session.
            for index, source in enumerate(sources):
                winners = [
                    session_id
                    for session_id in model.sessions_by_source[index]
                    if model.winner_source.get(session_id) == index
                ]
                if not winners:
                    continue
                for session_id in winners:
                    _apply_session(conn, model, session_id, columns=columns, now=now_iso)
                    imported["sessions"] += 1
                source_conn = _connect_ro(source.db)
                try:
                    for table, target_columns, counter in (
                        ("messages", message_columns, "messages"),
                        ("parts", part_columns, "parts"),
                    ):
                        if not target_columns:
                            continue
                        source_columns = _read_columns(source_conn, table, target_columns)
                        rows = _fetch_session_rows(source_conn, table, source_columns, winners)
                        conn.executemany(
                            f"INSERT OR REPLACE INTO {table}({', '.join(source_columns)})"
                            f" VALUES({', '.join('?' * len(source_columns))})",
                            rows,
                        )
                        imported[counter] += len(rows)
                finally:
                    source_conn.close()

            # Phase 3 — events, renumbered into one monotonic sequence. Only the
            # events of winning sessions are imported; the source's own order
            # (by old seq) is preserved so replay of a session stays coherent.
            if event_columns:
                for index, source in enumerate(sources):
                    winners = [
                        session_id
                        for session_id in model.sessions_by_source[index]
                        if model.winner_source.get(session_id) == index
                    ]
                    if not winners:
                        continue
                    source_conn = _connect_ro(source.db)
                    try:
                        source_columns = _read_columns(source_conn, "events", event_columns)
                        if "seq" not in source_columns:
                            continue
                        rows = _fetch_session_rows(
                            source_conn, "events", source_columns, winners
                        )
                        seq_at = source_columns.index("seq")
                        rows.sort(key=lambda row: int(row[seq_at] or 0))
                        prepared = []
                        for row in rows:
                            record = dict(zip(source_columns, row, strict=True))
                            if first_event_seq is None:
                                first_event_seq = next_seq
                            prepared.append(
                                (
                                    next_seq,
                                    record.get("v", 1),
                                    record["type"],
                                    record.get("session"),
                                    record["data"],
                                    record["ts"],
                                )
                            )
                            last_event_seq = next_seq
                            next_seq += 1
                        if prepared:
                            conn.executemany(
                                "INSERT INTO events(seq, v, type, session, data, ts)"
                                " VALUES(?,?,?,?,?,?)",
                                prepared,
                            )
                            imported["events"] += len(prepared)
                    finally:
                        source_conn.close()

            conn.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()

    uploads = _copy_uploads(model, target_home)
    marker_payload = {
        "version": SCHEMA_VERSION,
        "from": [str(source.db) for source in sources],
        "at": stamp,
        "counts": {
            **imported,
            "uploads": uploads["copied"],
            "sessions_total": db_stats(target_db)["sessions"],
            "sessions_replaced": replaced,
            "events_first_seq": first_event_seq,
            "events_last_seq": last_event_seq,
            "projects": len(model.projects),
        },
        "skipped": skipped,
        "backups": [item for item in backups if item.get("backup")],
        "uploads": uploads,
        "relay_rebind_needed": _distinct_server_ids(model)["needed"],
        "warnings": model.warnings,
    }
    _write_marker(target_home / MIGRATION_MARKER, marker_payload)
    return marker_payload


def _write_marker(path: Path, payload: dict[str, Any]) -> None:
    staged = path.with_name(f".{path.name}.tmp")
    staged.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.chmod(staged, stat.S_IRUSR | stat.S_IWUSR)
    os.replace(staged, path)


__all__ = [
    "AlreadyMigrated",
    "DaemonRunning",
    "MIGRATION_MARKER",
    "MigrationError",
    "Project",
    "ProjectIndex",
    "Source",
    "UnsupportedSchema",
    "apply",
    "backup_database",
    "daemon_activity",
    "db_stats",
    "discover_sources",
    "ensure_v5",
    "plan",
    "read_registry",
    "repo_root",
    "scan_uploads",
]
