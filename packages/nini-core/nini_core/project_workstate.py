"""Project-level working-state archive: conclusions outlive one session.

Why this exists
---------------
:mod:`nini_core.workstate` keeps ``facts`` / ``dead_ends`` for **one session**.
The next session in the same project starts with an empty ledger, so the model
re-reads the same files and re-runs a command that already failed — the exact
problem T807 solved inside a session, one level up.

This module archives *only the two conclusion sections* of a session ledger and
lets a new session in the same project inherit them:

* ``facts`` — decided facts (``{text, at, hits}``);
* ``dead_ends`` — ``what`` failed and ``why`` (``{what, why, at, hits}``).

Deliberately **not** archived: the ``files`` / ``commands`` index and the
``next`` steps. Those are session-local observations ("what *this* session
touched") and a command history; inheriting them would present another
session's read list as current and hand the model a transcript it never had.
The user's rule is one line: 只继承 facts + dead_ends.

Layout
------
::

    $NINI_HOME/project-state/<sha256(realpath(project_root))[:16]>/workstate.json

The key is a hash, not the path, so a project directory whose name is not a
valid filename still archives, and two different roots can never share a file
(:func:`project_key`). The directory is created ``0700`` and the file ``0600``;
the write is atomic (temp file in the same directory + :func:`os.replace`), so a
crash mid-write leaves the previous archive intact.

T877: the directory is ``project-state``, not the retired N96 per-project state
directory's ``~/.nini/projects/<id>/``.  A pre-T877 archive still sitting at
``$NINI_HOME/projects/<key>/workstate.json`` is read as a fallback and merged
into the next write; it is never rewritten or deleted (kept for rollback), and
all new writes go to ``project-state``.

Project root
------------
The session's ``cwd`` when it is an existing directory, else the daemon
``workspace`` (:func:`resolve_project_root`). Nothing is guessed: a root that
cannot be resolved or does not exist means **no archive** — a wrong archive is
a silent data bug, a missing one is a visible, self-healing one.

Write-back
----------
The archive is updated only when the *session's own* ``facts`` / ``dead_ends``
change. The write merges (by text) what is already on disk with the session
ledger, so two sessions in one project accumulate instead of overwriting each
other, and an inherited conclusion is never removed by a session that simply
did not re-earn it. Each section is capped at :data:`ARCHIVE_LIMIT`, evicting
the lowest ``(hits, at)`` first (a fact that keeps coming back survives).
Cross-process writers serialize on ``<archive>.lock`` (``flock``, T878), so two
processes sharing one ``NINI_HOME`` merge instead of losing the first result.

Inheritance
-----------
Read-only, once per session (see ``Agent._effective_system``): the archive is
rendered under :data:`PROJECT_HEADER` — **before** the session ledger's
``## 工作台状态`` — with a source date per line and
:data:`PROJECT_DISCLAIMER`. The inherited text is *never* copied into the
session ledger: the session's own writes are its own, and a stale project
conclusion cannot masquerade as something this session concluded. A text the
session already recorded itself is not repeated from the archive
(:func:`render_inherited`).

Failure policy
--------------
A corrupt / foreign-version archive, an unreadable file or a failed write is
logged at ``warning`` and then ignored: this layer is an aid, never a gate — a
broken archive must not cost a turn.
"""

from __future__ import annotations

import contextlib
import fcntl
import hashlib
import json
import logging
import os
from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import Any

from ._compat import iso_now

log = logging.getLogger("nini_core.project_workstate")

#: Bumped when the on-disk semantics change. An unknown version is ignored.
ARCHIVE_VERSION = 1
#: File name inside the per-project directory.
ARCHIVE_FILENAME = "workstate.json"
#: Directory under ``$NINI_HOME`` (T877).  Deliberately NOT ``projects``: that
#: name belongs to the retired N96 per-project state directory (db / uploads /
#: token) and a cleanup sweep keyed on it must never be able to touch a
#: user's cross-session conclusions.
ARCHIVE_DIR = "project-state"
#: Pre-T877 archive directory, read-only fallback; never written again.
LEGACY_ARCHIVE_DIR = "projects"

#: Cap per section (facts / dead_ends). Evicted by lowest ``(hits, at)``.
ARCHIVE_LIMIT = 200
#: How many entries a *new session* inherits (the most recent ones).
FACTS_INHERIT_LIMIT = 20
DEAD_ENDS_INHERIT_LIMIT = 10

#: Heading the inherited block is injected under (before ``## 工作台状态``).
PROJECT_HEADER = "## 项目已有结论"
#: Mandatory disclaimer: inherited conclusions may have gone stale.
PROJECT_DISCLAIMER = "来自之前的会话，可能已过时，与当前事实冲突时以当前为准。"
#: Hard ceiling of the rendered inherited block (characters).
PROJECT_MAX_CHARS = 4_000
ENV_PROJECT_MAX_CHARS = "NINI_PROJECT_WORKSTATE_MAX_CHARS"


# ---------------------------------------------------------------------------
# Paths and keys
# ---------------------------------------------------------------------------


def nini_home(environ: Mapping[str, str] | None = None) -> Path:
    """State directory (``NINI_HOME`` or ``~/.nini``), same rule as the daemon."""
    env = os.environ if environ is None else environ
    return Path(env.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def project_key(root: str | Path) -> str:
    """``sha256(realpath(root))[:16]`` — the archive's directory name.

    ``realpath`` first, so ``/a/../a``, a symlinked project and a trailing slash
    land on the same archive (the same normalisation ``projects.path`` uses).
    """
    resolved = os.path.realpath(os.path.expanduser(str(root)))
    return hashlib.sha256(resolved.encode("utf-8")).hexdigest()[:16]


def archive_path(root: str | Path, *, environ: Mapping[str, str] | None = None) -> Path:
    """``$NINI_HOME/project-state/<key>/workstate.json`` for ``root``."""
    return Path(nini_home(environ)) / ARCHIVE_DIR / project_key(root) / ARCHIVE_FILENAME


def legacy_archive_path(root: str | Path, *, environ: Mapping[str, str] | None = None) -> Path:
    """Pre-T877 location (``$NINI_HOME/projects/<key>/workstate.json``), read-only."""
    return Path(nini_home(environ)) / LEGACY_ARCHIVE_DIR / project_key(root) / ARCHIVE_FILENAME


def resolve_project_root(
    cwd: Any,
    *,
    workspace: str | Path | None = None,
) -> Path | None:
    """The tree a session belongs to, or ``None`` when it cannot be decided.

    ``cwd`` wins when it is an existing directory; otherwise the daemon
    ``workspace`` (also only when it exists). Never raises: this runs on the
    turn-start path, and a broken root must cost the archive, not the turn.
    """
    if isinstance(cwd, str) and cwd.strip():
        try:
            candidate = Path(cwd).expanduser().resolve()
        except OSError:  # pragma: no cover - resolve(strict=False) rarely raises
            candidate = None
        if candidate is not None and candidate.is_dir():
            return candidate
    if workspace is not None:
        try:
            fallback = Path(workspace).expanduser().resolve()
        except OSError:  # pragma: no cover
            return None
        if fallback.is_dir():
            return fallback
    return None


# ---------------------------------------------------------------------------
# Reading
# ---------------------------------------------------------------------------


def _normalize_entries(raw: Any, key: str) -> list[dict[str, Any]]:
    """Keep the dict entries that carry a non-empty ``key`` text, clipped."""
    if not isinstance(raw, list):
        return []
    entries: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        text = str(item.get(key) or "").strip()
        if not text:
            continue
        entry: dict[str, Any] = {key: text[:500], "at": str(item.get("at") or "")}
        hits = item.get("hits")
        if isinstance(hits, int) and hits > 0:
            entry["hits"] = hits
        if key == "what":
            why = str(item.get("why") or "").strip()
            if why:
                entry["why"] = why[:500]
        entries.append(entry)
    return entries


def normalize_archive(raw: Any) -> dict[str, Any] | None:
    """Coerce a decoded archive into shape, or ``None`` when it is not one.

    A foreign version and a payload without the expected sections are refused
    (``None``), so a hand-edited or future file can never be half-inherited.
    """
    if not isinstance(raw, dict):
        return None
    version = raw.get("version")
    if version is not None and version != ARCHIVE_VERSION:
        log.warning(
            "ignoring project workstate archive with unsupported version %r (expected %d)",
            version,
            ARCHIVE_VERSION,
        )
        return None
    facts = _normalize_entries(raw.get("facts"), "text")
    dead_ends = _normalize_entries(raw.get("dead_ends"), "what")
    if not facts and not dead_ends and "facts" not in raw and "dead_ends" not in raw:
        log.warning("ignoring project workstate archive without facts/dead_ends sections")
        return None
    return {
        "version": ARCHIVE_VERSION,
        "project_root": str(raw.get("project_root") or ""),
        "updated_at": str(raw.get("updated_at") or ""),
        "facts": facts,
        "dead_ends": dead_ends,
    }


def read_archive(
    root: str | Path,
    *,
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any] | None:
    """Load the project archive; ``None`` when missing, unreadable or foreign.

    Reads the new ``project-state`` path first; when that file does not exist,
    falls back to the pre-T877 ``projects`` path (read-only; the legacy file is
    never moved or rewritten).  Never raises: a corrupt file is a warning and
    behaves exactly like "no archive yet" (the next write replaces the new path).
    """
    for path in (
        archive_path(root, environ=environ),
        legacy_archive_path(root, environ=environ),
    ):
        try:
            raw = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            continue
        except OSError as exc:
            log.warning("could not read project workstate archive %s: %s", path, exc)
            return None
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError) as exc:
            log.warning("ignoring corrupt project workstate archive %s: %s", path, exc)
            return None
        return normalize_archive(payload)
    return None


# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------


def _rank(entry: Mapping[str, Any]) -> tuple[int, str]:
    try:
        hits = int(entry.get("hits") or 1)
    except (TypeError, ValueError):
        hits = 1
    return (hits, str(entry.get("at") or ""))


def _merge(
    existing: list[dict[str, Any]], fresh: list[dict[str, Any]], key: str
) -> list[dict[str, Any]]:
    """Union by text: a repeated text keeps the newer ``at`` and the max hits.

    Order is chronological so a reader (and the renderer) sees oldest → newest.
    ``hits`` is the archive's "how often this conclusion was re-earned" signal;
    it is part of the eviction rank, so keeping the max is what makes a
    recurring fact survive the cap.
    """
    merged: dict[str, dict[str, Any]] = {}
    for entry in [*existing, *fresh]:
        text = str(entry.get(key) or "").strip()
        if not text:
            continue
        current = merged.get(text)
        if current is None:
            merged[text] = dict(entry)
            continue
        if str(entry.get("at") or "") >= str(current.get("at") or ""):
            current["at"] = str(entry.get("at") or "")
        current["hits"] = max(_rank(current)[0], _rank(entry)[0])
        why = str(entry.get("why") or "").strip()
        if why and not str(current.get("why") or "").strip():
            current["why"] = why
    entries = list(merged.values())
    entries.sort(key=lambda item: str(item.get("at") or ""))
    if len(entries) > ARCHIVE_LIMIT:
        entries.sort(key=_rank, reverse=True)
        entries = entries[:ARCHIVE_LIMIT]
        entries.sort(key=lambda item: str(item.get("at") or ""))
    return entries


def build_payload(
    root: str | Path,
    state: Mapping[str, Any] | None,
    *,
    at: str,
    previous: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """The archive JSON for ``root`` after this session's conclusions.

    ``state`` is the session ledger (only ``facts`` / ``dead_ends`` are read);
    ``previous`` is what is already on disk, if anything.
    """
    state = state or {}
    old = normalize_archive(previous) or {"facts": [], "dead_ends": []}
    return {
        "version": ARCHIVE_VERSION,
        "project_root": os.path.realpath(os.path.expanduser(str(root))),
        "updated_at": at,
        "facts": _merge(old.get("facts") or [], state.get("facts") or [], "text"),
        "dead_ends": _merge(old.get("dead_ends") or [], state.get("dead_ends") or [], "what"),
    }


@contextlib.contextmanager
def _locked_archive(path: Path) -> Iterator[None]:
    """Hold an exclusive ``flock`` on ``<archive>.lock`` across the RMW cycle.

    T878: the write-back is read-merge-atomic-replace, which is atomic against
    readers and against a crash, but *not* against a second writer sharing the
    same ``NINI_HOME`` (two daemons, or a CLI helper alongside the daemon):
    both read the old archive and the later ``os.replace`` drops the earlier
    conclusion. The lock is an advisory sibling file (``0600``) held for the
    whole read + merge + replace, so the second writer reads the merged state.
    """
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        path.parent.chmod(0o700)
    except OSError:  # pragma: no cover - a pre-existing dir may be owned elsewhere
        pass
    lock_path = path.with_name(path.name + ".lock")
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def _write_atomic(path: Path, payload: Mapping[str, Any]) -> None:
    """``0600`` file, written beside the target then ``os.replace``d into place."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        path.parent.chmod(0o700)
    except OSError:  # pragma: no cover - a pre-existing dir may be owned elsewhere
        pass
    tmp = path.parent / f".{path.name}.{os.getpid()}.tmp"
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def state_signature(state: Mapping[str, Any] | None) -> str:
    """Cheap fingerprint of the two inherited sections (for write-back dedupe)."""
    state = state or {}
    parts = []
    for key in ("facts", "dead_ends"):
        for entry in state.get(key) or []:
            if not isinstance(entry, dict):
                continue
            parts.append(
                "|".join(
                    (
                        key,
                        str(entry.get("text") or entry.get("what") or ""),
                        str(entry.get("at") or ""),
                        str(entry.get("hits") or 1),
                    )
                )
            )
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def write_archive(
    root: str | Path,
    state: Mapping[str, Any] | None,
    *,
    at: str | None = None,
    environ: Mapping[str, str] | None = None,
) -> bool:
    """Merge this session's conclusions into the archive; ``True`` if written.

    Nothing is written for a session that has neither a fact nor a dead end:
    an empty archive would only shadow the next session's real one. Failures are
    logged and swallowed — the ledger in the store is already saved.
    """
    state = state or {}
    if not state.get("facts") and not state.get("dead_ends"):
        return False
    path = archive_path(root, environ=environ)
    try:
        with _locked_archive(path):
            previous = read_archive(root, environ=environ)
            payload = build_payload(root, state, at=at or iso_now(), previous=previous)
            _write_atomic(path, payload)
    except OSError as exc:
        log.warning("could not write project workstate archive %s: %s", path, exc)
        return False
    return True


# ---------------------------------------------------------------------------
# Rendering the inherited block
# ---------------------------------------------------------------------------


def _date(value: Any) -> str:
    text = str(value or "").strip()
    return text[:10] if len(text) >= 10 and text[4] == "-" else "未知"


def _own_texts(own: Mapping[str, Any] | None) -> tuple[set[str], set[str]]:
    """Texts this session already recorded itself (never re-inherited)."""
    own = own or {}
    facts = {
        str(entry.get("text") or "").strip()
        for entry in own.get("facts") or []
        if isinstance(entry, dict)
    }
    dead = {
        str(entry.get("what") or "").strip()
        for entry in own.get("dead_ends") or []
        if isinstance(entry, dict)
    }
    return facts, dead


def _render_lines(facts: list[dict[str, Any]], dead_ends: list[dict[str, Any]]) -> str:
    lines = [PROJECT_HEADER, "", PROJECT_DISCLAIMER, ""]
    if facts:
        lines.append("已确认事实：")
        lines.extend(f"- [{_date(entry.get('at'))}] {entry.get('text')}" for entry in facts)
    if dead_ends:
        lines.append("死路（已试过，别再重试）：")
        for entry in dead_ends:
            line = f"- [{_date(entry.get('at'))}] {entry.get('what')}"
            why = str(entry.get("why") or "").strip()
            if why:
                line += f"（{why}）"
            lines.append(line)
    return "\n".join(lines)


def render_inherited(
    archive: Mapping[str, Any] | None,
    *,
    own: Mapping[str, Any] | None = None,
    max_chars: int | None = None,
) -> str:
    """Render the inherited block, or ``""`` when there is nothing to inherit.

    The newest :data:`FACTS_INHERIT_LIMIT` / :data:`DEAD_ENDS_INHERIT_LIMIT`
    entries are shown oldest → newest, each prefixed with the source date. A
    text ``own`` (the session ledger) already carries is skipped — the session's
    own conclusion is authoritative and must not appear twice.
    """
    payload = normalize_archive(archive)
    if payload is None:
        return ""
    own_facts, own_dead = _own_texts(own)
    facts = [entry for entry in payload["facts"] if entry["text"] not in own_facts]
    dead_ends = [entry for entry in payload["dead_ends"] if entry["what"] not in own_dead]
    facts = facts[-FACTS_INHERIT_LIMIT:]
    dead_ends = dead_ends[-DEAD_ENDS_INHERIT_LIMIT:]
    if not facts and not dead_ends:
        return ""

    limit = max_chars if max_chars is not None else resolve_max_chars()
    text = _render_lines(facts, dead_ends)
    # Over budget: the oldest fact goes first, then the oldest dead end. The
    # block is optional context, so losing a line is better than truncating a
    # disclaimer or a heading.
    while len(text) > limit and facts:
        facts.pop(0)
        text = _render_lines(facts, dead_ends)
    while len(text) > limit and dead_ends:
        dead_ends.pop(0)
        text = _render_lines(facts, dead_ends)
    if len(text) > limit:
        text = text[: max(limit, 0)]
    return text


def resolve_max_chars(env: Mapping[str, str] | None = None) -> int:
    """``NINI_PROJECT_WORKSTATE_MAX_CHARS`` if it is a positive int, else default."""
    source = os.environ if env is None else env
    raw = str(source.get(ENV_PROJECT_MAX_CHARS) or "").strip()
    if not raw:
        return PROJECT_MAX_CHARS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        log.warning(
            "invalid %s value %r; falling back to %d",
            ENV_PROJECT_MAX_CHARS,
            raw,
            PROJECT_MAX_CHARS,
        )
        return PROJECT_MAX_CHARS
    if value <= 0:
        log.warning(
            "%s must be > 0, got %r; falling back to %d",
            ENV_PROJECT_MAX_CHARS,
            raw,
            PROJECT_MAX_CHARS,
        )
        return PROJECT_MAX_CHARS
    return value


__all__ = [
    "ARCHIVE_DIR",
    "ARCHIVE_FILENAME",
    "ARCHIVE_LIMIT",
    "ARCHIVE_VERSION",
    "DEAD_ENDS_INHERIT_LIMIT",
    "ENV_PROJECT_MAX_CHARS",
    "FACTS_INHERIT_LIMIT",
    "PROJECT_DISCLAIMER",
    "PROJECT_HEADER",
    "PROJECT_MAX_CHARS",
    "archive_path",
    "build_payload",
    "nini_home",
    "normalize_archive",
    "project_key",
    "read_archive",
    "render_inherited",
    "resolve_max_chars",
    "resolve_project_root",
    "state_signature",
    "write_archive",
]
