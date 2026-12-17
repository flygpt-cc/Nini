"""Runtime ``AGENTS.md`` project instructions (docs/AGENTS.md).

The daemon's home (``NINI_HOME``) may hold a global ``AGENTS.md`` and every
project tree can carry its own ``AGENTS.md`` files, from the project root down
to the session's working directory. They are read once at the start of a turn
and appended to the system prompt as plain text, so:

* a file edit takes effect on the **next** turn (no restart, no watcher);
* a turn already in flight keeps the exact prompt it started with (provider
  prefix caches keep hitting);
* the text is **never** stored in the transcript / message history and never
  replayed as a message;
* an explicit ``system_prompt`` keeps full control (same rule as workspace
  identity files, docs/IDENTITY-FILES.md).

Discovery is deliberately bounded (docs/AGENTS.md "Scope and boundaries"):

* global: ``<identity_home>/AGENTS.md`` (deduplicated against a project file
  when they are the same path);
* project: walk up from the session ``cwd`` to the most specific writable root
  (workspace or registered project root), outermost → innermost;
* never read a path outside that boundary; a symlink that resolves outside is
  recorded as ``skipped_outside`` and not read;
* only regular files are read; missing / unreadable / non-file entries are
  recorded and never block startup or a turn.
"""

from __future__ import annotations

import hashlib
import logging
import os
import stat
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from .roots import RootNotAllowed, RootSet, real_path

__all__ = [
    "AGENTS_FILENAME",
    "INSTRUCTIONS_SECTION_HEADER",
    "MAX_FILE_BYTES",
    "MAX_TOTAL_BYTES",
    "CLAUDE_FILENAME",
    "COMPACTION_STATE_KEY",
    "INSTRUCTIONS_UPDATE_KEY",
    "SECTION_STATE_KEY",
    "InstructionFileStatus",
    "InstructionSource",
    "InstructionsPrompt",
    "load_instructions",
    "render_update",
    "source_key",
    "SOURCE_KEY_PREFIX",
    "text_sha256",
]

log = logging.getLogger("nini_core.instructions")

#: The one filename discovered in the global home and every project directory.
AGENTS_FILENAME = "AGENTS.md"
#: Fallback filename (docs/AGENTS.md "CLAUDE.md fallback"): consulted only in a
#: directory that has no ``AGENTS.md`` of its own.
CLAUDE_FILENAME = "CLAUDE.md"

#: Key prefix of a file source (``agents:<absolute path>``); the key is stable
#: for the life of the file and is what the instruction-state table stores.
SOURCE_KEY_PREFIX = "agents:"
#: ``<system-update>`` key of a rendered instruction delta.
INSTRUCTIONS_UPDATE_KEY = "instructions"
#: Instruction-state key of the frozen AGENTS.md section (system layer 5): its
#: value is the hash of the text kept in ``instruction_blob``.
SECTION_STATE_KEY = "section"
#: Instruction-state key of the compaction summary the section was last
#: re-frozen against (a new summary re-initialises the section to disk).
COMPACTION_STATE_KEY = "compaction"

#: Hard cap on one file's contribution to the system prompt (bytes, UTF-8).
MAX_FILE_BYTES = 8192
#: Hard cap on all AGENTS.md files of one session together (3 × MAX_FILE_BYTES).
MAX_TOTAL_BYTES = 24576

# File status values (also the `/api/info.instructions.files[].status` values).
STATUS_LOADED = "loaded"
STATUS_TRUNCATED = "truncated"
STATUS_MISSING = "skipped_missing"
STATUS_EMPTY = "skipped_empty"
STATUS_NOT_FILE = "skipped_not_file"
STATUS_UNREADABLE = "skipped_unreadable"
STATUS_BUDGET = "skipped_budget"
STATUS_OUTSIDE = "skipped_outside"

#: Fixed lead-in of the instructions section (order is specific-later).
INSTRUCTIONS_SECTION_HEADER = (
    "# Project instructions (AGENTS.md)\n\n"
    "The following files describe how to work in this project. "
    "They are ordered from general to specific; follow the later (more specific) "
    "files where they conflict."
)


@dataclass(frozen=True, slots=True)
class InstructionFileStatus:
    """Per-file outcome, as shown by ``GET /api/info.instructions.files``.

    ``bytes`` is how many bytes of *this* file were included in the prompt (0
    when skipped, exactly ``MAX_FILE_BYTES`` when truncated). ``path`` is the
    full discovered path; the file body is never exposed.
    """

    name: str
    path: str
    source: str
    status: str
    bytes: int = 0

    def as_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "path": self.path,
            "source": self.source,
            "status": self.status,
            "bytes": self.bytes,
        }


def text_sha256(text: str) -> str:
    """The hash of one instruction source's text (what the state table keeps)."""

    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def source_key(path: Path | str) -> str:
    """Stable instruction-state key of a file: ``agents:<absolute path>``."""

    return f"{SOURCE_KEY_PREFIX}{path}"


@dataclass(frozen=True, slots=True)
class InstructionSource:
    """One loaded instruction file as a hashable, diffable unit (P1).

    ``text`` is the exact text that goes into the system prompt (stripped, with
    the truncation marker when it was cut at ``MAX_FILE_BYTES``), so
    ``sha256(text)`` identifies the version the model was told about.
    """

    key: str
    label: str
    sha256: str
    text: str
    status: str = STATUS_LOADED


def render_update(
    previous: Mapping[str, str],
    current: Mapping[str, InstructionSource],
) -> str:
    """Render the ``<system-update>`` block for instruction files that changed.

    ``previous`` maps a source key to the hash the model was last told about
    (the persisted instruction state); ``current`` is this turn's discovery.
    Only keys whose hash differs are rendered, plus the keys that disappeared
    (``removed``). Sources are ordered by key, so the same inputs always produce
    the same bytes (no clock, no file order dependency).
    """

    changed: list[InstructionSource] = []
    for key in sorted(current):
        source = current[key]
        if previous.get(key) != source.sha256:
            changed.append(source)
    removed = sorted(key for key in previous if key not in current)
    if not changed and not removed:
        return ""
    parts = [
        f'<system-update key="{INSTRUCTIONS_UPDATE_KEY}">',
        "Project instructions changed — the text below supersedes the earlier content:",
    ]
    for source in changed:
        parts.append(f"\n## {source.label}\n{source.text}")
    for key in removed:
        label = key[len(SOURCE_KEY_PREFIX) :] if key.startswith(SOURCE_KEY_PREFIX) else key
        parts.append(f"\n## {label}\nremoved")
    parts.append("</system-update>")
    return "".join(parts)


@dataclass(frozen=True, slots=True)
class InstructionsPrompt:
    """One session's discovered instruction files: statuses plus rendered text."""

    cwd: Path | None
    files: tuple[InstructionFileStatus, ...] = ()
    blocks: tuple[tuple[str, str], ...] = ()
    #: Full paths skipped because the total budget was already spent (ordered).
    not_loaded: tuple[str, ...] = ()
    #: P1: the loaded files as diffable sources (key → hash → text).
    sources: tuple[InstructionSource, ...] = ()

    def as_files(self) -> list[dict[str, object]]:
        return [item.as_dict() for item in self.files]

    def section(self) -> str:
        """The rendered section (empty when nothing loaded or was noted)."""

        if not self.blocks and not self.not_loaded:
            return ""
        parts = [INSTRUCTIONS_SECTION_HEADER]
        for label, text in self.blocks:
            parts.append(f"\n\n## {label}\n{text}")
        if self.not_loaded:
            names = ", ".join(self.not_loaded)
            parts.append(
                f"\n\n…[instructions budget of {MAX_TOTAL_BYTES} bytes exhausted; "
                f"not loaded: {names}]"
            )
        return "".join(parts)

    @property
    def chars(self) -> int:
        """Characters appended to a base prompt (``0`` when nothing loaded)."""

        section = self.section()
        # The agent joins system parts with "\n\n", the same separator render uses.
        return len(section) + 2 if section else 0

    def render(self, default_prompt: str) -> str:
        """Return ``default_prompt`` plus the instructions section (if any)."""

        section = self.section()
        if not section:
            return default_prompt
        return f"{default_prompt}\n\n{section}"


def _inside(boundary: Path, target: Path) -> bool:
    return target == boundary or boundary in target.parents


def _truncation_marker(path: Path, original_len: int) -> str:
    return f"\n…[truncated at {MAX_FILE_BYTES} bytes of {original_len}; full text: {path}]"


def _candidate_paths(base: Path, boundary: Path) -> list[Path]:
    """Instruction-file candidates from the outermost directory to ``base``.

    One candidate per directory: ``AGENTS.md`` when it exists, else the
    ``CLAUDE.md`` fallback; when neither exists the ``AGENTS.md`` path is
    returned so the status list still reports it as ``skipped_missing``.
    """

    directories: list[Path] = []
    current = base
    while True:
        directories.append(current)
        if current == boundary or current.parent == current:
            break
        if not _inside(boundary, current):
            break
        current = current.parent
    directories.reverse()
    candidates: list[Path] = []
    for directory in directories:
        primary = directory / AGENTS_FILENAME
        fallback = directory / CLAUDE_FILENAME
        try:
            has_primary = os.path.lexists(primary)
            has_fallback = os.path.lexists(fallback)
        except OSError:  # pragma: no cover - defensive: lexists rarely raises
            has_primary, has_fallback = False, False
        if has_primary or not has_fallback:
            candidates.append(primary)
        else:
            candidates.append(fallback)
    return candidates


def _outside_candidate(boundary: Path) -> Path | None:
    """Nearest ``AGENTS.md`` just outside ``boundary`` (never read)."""

    current = boundary
    while True:
        parent = current.parent
        if parent == current:
            return None
        candidate = parent / AGENTS_FILENAME
        try:
            exists = os.path.lexists(candidate)
        except OSError:  # pragma: no cover - defensive: lexists rarely raises
            exists = False
        if exists:
            return candidate
        current = parent


def _inspect_candidate(path: Path, boundary: Path | None) -> tuple[str, int, str | None]:
    """Classify one candidate without ever raising on I/O."""

    try:
        os.lstat(path)
    except FileNotFoundError:
        return STATUS_MISSING, 0, None
    except OSError as exc:
        log.warning("instructions file %s cannot be inspected: %s", path, exc)
        return STATUS_UNREADABLE, 0, None
    resolved = real_path(path)
    if boundary is not None and not _inside(boundary, resolved):
        return STATUS_OUTSIDE, 0, None
    try:
        info = os.stat(path)
    except FileNotFoundError:
        # A dangling symlink: it exists as a link, not as a readable file.
        return STATUS_UNREADABLE, 0, None
    except OSError as exc:
        log.warning("instructions file %s cannot be inspected: %s", path, exc)
        return STATUS_UNREADABLE, 0, None
    if not stat.S_ISREG(info.st_mode):
        return STATUS_NOT_FILE, 0, None
    try:
        with path.open("rb") as handle:
            data = handle.read(MAX_FILE_BYTES + 1)
    except OSError as exc:
        log.warning("instructions file %s cannot be read: %s", path, exc)
        return STATUS_UNREADABLE, 0, None
    original_len = max(int(info.st_size), len(data))
    truncated = len(data) > MAX_FILE_BYTES or info.st_size > MAX_FILE_BYTES
    if truncated:
        data = data[:MAX_FILE_BYTES]
    text = data.decode("utf-8", errors="replace")
    if not text.strip():
        return STATUS_EMPTY, 0, None
    if truncated:
        text = text.rstrip() + _truncation_marker(path, original_len)
    status = STATUS_TRUNCATED if truncated else STATUS_LOADED
    return status, len(data), text


def load_instructions(
    cwd: Path | str | None,
    *,
    root_set: RootSet,
    identity_home: Path | str | None = None,
) -> InstructionsPrompt:
    """Discover and load the AGENTS.md files that apply to ``cwd``.

    Never raises on I/O: every problem becomes a per-file status. The merge
    order is global → outermost project directory → innermost (the session cwd),
    with duplicate paths (by real path) loaded once.
    """

    entries: list[tuple[Path, str, Path | None, str | None]] = []
    global_boundary: Path | None = None
    if identity_home is not None and str(identity_home).strip():
        global_boundary = real_path(identity_home)
        entries.append((global_boundary / AGENTS_FILENAME, "global", global_boundary, None))

    base: Path | None
    try:
        base = root_set.resolve(None if cwd is None else str(cwd))
    except RootNotAllowed:
        base = None
        candidate = real_path(cwd) / AGENTS_FILENAME if cwd else None
        if candidate is not None:
            entries.append((candidate, "project", None, STATUS_OUTSIDE))
    if base is not None:
        boundary = root_set.root_for(base)
        for path in _candidate_paths(base, boundary):
            entries.append((path, "project", boundary, None))
        outside = _outside_candidate(boundary)
        if outside is not None:
            entries.append((outside, "project", None, STATUS_OUTSIDE))

    statuses: list[InstructionFileStatus] = []
    blocks: list[tuple[str, str]] = []
    sources: list[InstructionSource] = []
    not_loaded: list[str] = []
    seen: set[str] = set()
    used = 0
    exhausted = False

    for path, source, boundary, forced_status in entries:
        key = str(real_path(path))
        if key in seen:
            continue
        seen.add(key)
        if forced_status is not None:
            statuses.append(InstructionFileStatus(path.name, str(path), source, forced_status))
            continue
        status, included, text = _inspect_candidate(path, boundary)
        if status in (STATUS_LOADED, STATUS_TRUNCATED):
            if exhausted or used + included > MAX_TOTAL_BYTES:
                exhausted = True
                not_loaded.append(str(path))
                statuses.append(InstructionFileStatus(path.name, str(path), source, STATUS_BUDGET))
                continue
            used += included
            body = str(text).strip()
            blocks.append((str(path), body))
            sources.append(
                InstructionSource(
                    key=source_key(real_path(path)),
                    label=str(path),
                    sha256=text_sha256(body),
                    text=body,
                    status=status,
                )
            )
        statuses.append(InstructionFileStatus(path.name, str(path), source, status, included))

    return InstructionsPrompt(
        cwd=base,
        files=tuple(statuses),
        blocks=tuple(blocks),
        not_loaded=tuple(not_loaded),
        sources=tuple(sources),
    )
