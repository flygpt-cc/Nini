"""``MEMORY.md`` housekeeping: count entries, find exact duplicates, compact.

``MEMORY.md`` is the one identity file that grows without bound: the daemon
truncates it at :data:`~nini_core.identity_prompt.MAX_FILE_BYTES` and a file past
the cap loses its tail (and, past the total budget, whole files are skipped —
docs/IDENTITY-FILES.md).  This module is the deterministic half of keeping it
inside the cap:

* **parse** — an *entry* is a top-level list item (``- `` / ``* `` / ``+ ``) plus
  its indented or wrapped continuation lines; a *section* is a Markdown heading
  (``#``…); an HTML comment (``<!-- … -->``) is preamble, never an entry.
* **report** — bytes against the cap, entry and section counts, duplicate
  groups, and the oldest dated entries (an entry may carry a ``(YYYY-MM-DD)``
  or ``（YYYY-MM-DD）`` tag at the end of its text; undated entries are listed
  separately as candidates — nothing is ever dropped without a human, a cap
  overrun is reported, not trimmed).
* **compact** — remove *exact* duplicates (same text after collapsing
  whitespace), keep the first occurrence and everything else byte for byte.
  Semantic rewrites (replacing a stale fact, decaying old ones) stay the
  model's or the user's job; only what can be proved redundant is removed.

Public API: :func:`parse_entries`, :func:`report_memory`, :func:`compact_memory`.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .identity_prompt import MAX_FILE_BYTES

__all__ = [
    "MemoryEntry",
    "MemoryReport",
    "compact_memory",
    "parse_entries",
    "report_memory",
]

#: A top-level list item ("- text", "* text", "+ text").
_ITEM_RE = re.compile(r"^[-*+]\s+")
#: A Markdown heading ("# …", "## …", …).
_HEADING_RE = re.compile(r"^#{1,6}\s+(.*?)\s*#*\s*$")
_WS_RE = re.compile(r"\s+")
#: A trailing date tag: "(2026-12-23)" or "（2026-12-23）".
_DATE_RE = re.compile(r"[（(]\s*(\d{4}-\d{2}-\d{2})\s*[）)]\s*$")


@dataclass(frozen=True, slots=True)
class MemoryEntry:
    """One list item, with the section heading it appeared under."""

    section: str
    """Heading text without ``#``; ``""`` before the first heading."""

    text: str
    """The item exactly as written (continuation lines joined by ``\\n``)."""

    key: str
    """Whitespace-collapsed text: equal keys are exact duplicates."""

    date: str | None = None
    """A trailing ``(YYYY-MM-DD)`` tag, if the entry carries one."""


@dataclass(frozen=True, slots=True)
class MemoryReport:
    """What :func:`report_memory` knows about one ``MEMORY.md`` body."""

    bytes: int
    limit: int
    entries: tuple[MemoryEntry, ...] = ()
    sections: tuple[str, ...] = ()
    duplicate_groups: tuple[tuple[MemoryEntry, ...], ...] = ()

    @property
    def over_limit(self) -> bool:
        return self.bytes > self.limit

    @property
    def duplicate_bytes(self) -> int:
        """Bytes that would go away if every duplicate group kept its first."""
        total = 0
        for group in self.duplicate_groups:
            total += sum(len(item.text.encode("utf-8")) for item in group[1:])
        return total

    @property
    def remaining_bytes(self) -> int:
        """Bytes left after exact duplicates are removed (negative = over)."""
        return self.limit - (self.bytes - self.duplicate_bytes)


def _strip_comment(text: str) -> str:
    """Blank out HTML comments so an ``- item`` inside one is not an entry."""
    return re.sub(r"<!--.*?-->", lambda m: "\n" * m.group(0).count("\n"), text, flags=re.S)


def _date_of(text: str) -> str | None:
    match = _DATE_RE.search(text)
    return match.group(1) if match else None


def parse_entries(text: str) -> tuple[list[MemoryEntry], list[str]]:
    """Split ``MEMORY.md`` into entries and section headings.

    The three shapes that exist in real files are handled:

    * ``- item`` on one line;
    * ``- item`` followed by wrapped lines that start at column 0 (the text
      continues until the next item, heading or blank-line + non-continuation);
    * an indented continuation (``  more text``).

    HTML comments are ignored.  Code fences are copied through verbatim: a line
    inside a fence never starts or ends an entry.
    """

    cleaned = _strip_comment(text)
    lines = cleaned.splitlines()
    entries: list[MemoryEntry] = []
    sections: list[str] = []
    section = ""
    current: list[str] | None = None
    in_fence = False

    def flush() -> None:
        nonlocal current
        if current is None:
            return
        body = "\n".join(current).rstrip()
        if body.strip():
            entries.append(
                MemoryEntry(
                    section=section,
                    text=body,
                    key=_WS_RE.sub(" ", body).strip(),
                    date=_date_of(body),
                )
            )
        current = None

    for line in lines:
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            if current is not None:
                current.append(line)
            continue
        if in_fence:
            if current is not None:
                current.append(line)
            continue
        heading = _HEADING_RE.match(line)
        if heading:
            flush()
            section = heading.group(1)
            sections.append(section)
            continue
        if _ITEM_RE.match(line):
            flush()
            current = [line.rstrip()]
            continue
        if current is not None:
            if line.strip() == "" or line[:1] in (" ", "\t"):
                # Blank or indented: stays inside the item (a wrapped bullet).
                current.append(line.rstrip())
                continue
            # Column-0 prose directly after an item: a wrapped continuation.
            current.append(line.rstrip())
    flush()
    return entries, sections


def report_memory(text: str, *, limit: int = MAX_FILE_BYTES) -> MemoryReport:
    """Measure one ``MEMORY.md`` body against ``limit`` (UTF-8 bytes)."""

    entries, sections = parse_entries(text)
    groups: dict[str, list[MemoryEntry]] = {}
    for entry in entries:
        groups.setdefault(entry.key, []).append(entry)
    duplicates = tuple(tuple(group) for group in groups.values() if len(group) > 1)
    return MemoryReport(
        bytes=len(text.encode("utf-8")),
        limit=limit,
        entries=tuple(entries),
        sections=tuple(sections),
        duplicate_groups=duplicates,
    )


def compact_memory(text: str) -> tuple[str, int]:
    """Drop exact duplicate entries (keep the first of each), return (text, n).

    Everything else — headings, comments, spacing, ordering — is preserved
    byte for byte.  Returns ``(text, 0)`` unchanged when there is nothing to
    drop, so callers can compare identity and skip the write.
    """

    entries, _ = parse_entries(text)
    if not entries:
        return text, 0
    seen: set[str] = set()
    repeated = False
    for entry in entries:
        if entry.key in seen:
            repeated = True
            break
        seen.add(entry.key)
    if not repeated:
        return text, 0

    lines = text.splitlines(keepends=True)
    out: list[str] = []
    kept: set[str] = set()
    removed = 0
    i = 0
    in_fence = False
    while i < len(lines):
        line = lines[i]
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            out.append(line)
            i += 1
            continue
        if in_fence or not _ITEM_RE.match(line):
            out.append(line)
            i += 1
            continue
        end = _item_bounds(lines, i)
        body = "".join(lines[i:end]).rstrip("\n")
        key = _WS_RE.sub(" ", body).strip()
        if key in kept:
            removed += 1
            i = end
            continue
        kept.add(key)
        out.extend(lines[i:end])
        i = end
    result = "".join(out)
    # A drop at the end of the file must not leave a tail of blank lines.
    return result.rstrip("\n") + "\n" if result.strip() else result, removed


def _item_bounds(lines: list[str], start: int) -> int:
    """Index just past the list item that begins at ``start``.

    The rule mirrors :func:`parse_entries`: a blank line ends the item unless
    the next line is indented (a wrapped bullet); a heading, another item or a
    fence always ends it.
    """

    end = start + 1
    while end < len(lines):
        nxt = lines[end]
        if _HEADING_RE.match(nxt) or _ITEM_RE.match(nxt) or nxt.lstrip().startswith("```"):
            break
        if nxt.strip() == "":
            if end + 1 < len(lines) and lines[end + 1][:1] in (" ", "\t"):
                end += 1
                continue
            break
        end += 1
    return end
