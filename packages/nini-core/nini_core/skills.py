"""Skills registry: read-only scan of on-disk ``SKILL.md`` files + `@skill:` expansion.

Two sources, in priority order (first wins on a name clash):

1. ``<NINI_HOME>/skills/<name>/SKILL.md`` — Nini's own skills;
2. ``~/.config/opencode/skills/<name>/SKILL.md`` — imported from opencode.

A skill is a directory with a ``SKILL.md`` whose frontmatter carries at least a
``name`` and a ``description``::

    ---
    name: release-notes
    description: Turn a git log into release notes
    triggers: [release, changelog]
    ---

    # Release notes …

The frontmatter is parsed with a deliberately small parser (no YAML dependency):
``key: value`` pairs, ``key: [a, b]`` inline lists and ``key:`` + ``- item``
block lists. Everything after the closing ``---`` is the skill body.

Expansion is what makes `@skill:<name>` work in a prompt: the body becomes a
**turn-scoped system append** (never persisted, never replayed on the next
turn), capped at :data:`MAX_SKILL_BYTES` bytes with an explicit truncation note.
An unknown name raises :class:`~nini_core.errors.SkillNotFound`, which the HTTP
layer maps to ``400 skill_not_found``.
"""

from __future__ import annotations

import os
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from .errors import SkillNotFound

SKILL_FILE = "SKILL.md"
MAX_SKILL_BYTES = 4096
"""Per-skill cap for the injected body (the contract in docs/TUI.md)."""

SKILL_REF_RE = re.compile(r"@skill:([A-Za-z0-9][A-Za-z0-9_.-]*)")
"""`@skill:name` — matched anywhere in the prompt, not only after whitespace."""

FRONTMATTER_DELIM = "---"


@dataclass(frozen=True)
class Skill:
    """One discovered skill (metadata only; the body is read on expansion)."""

    name: str
    description: str
    source: str
    path: str
    triggers: tuple[str, ...] = field(default_factory=tuple)
    stale: bool = False
    """True when the entry came from cache because its remote source was unreachable.

    A local skill is never stale — it was read from disk a moment ago. The flag
    exists so the API can say "this list is 3 hours old" instead of presenting a
    frozen remote catalogue as current (ADR-0004 §4.4).
    """

    def as_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "description": self.description,
            "source": self.source,
            "path": self.path,
            "triggers": list(self.triggers),
            "stale": self.stale,
        }


def nini_home(environ: Mapping[str, str] | None = None) -> Path:
    env = os.environ if environ is None else environ
    return Path(env.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def opencode_skills_dir(environ: Mapping[str, str] | None = None) -> Path:
    """Import source. Tests override it with ``NINI_OPENCODE_SKILLS``."""

    env = os.environ if environ is None else environ
    override = env.get("NINI_OPENCODE_SKILLS")
    if override:
        return Path(override).expanduser()
    return Path.home() / ".config" / "opencode" / "skills"


# ------------------------------------------------------------------ parsing
def parse_frontmatter(text: str) -> tuple[dict[str, object], str]:
    """Split ``---`` frontmatter from the body; tolerant, never raises.

    Returns ``(metadata, body)``. A file without a leading ``---`` has empty
    metadata and its whole text as the body — half-written skills must not make
    the picker or a turn fail.
    """

    normalized = text.replace("\r\n", "\n")
    lines = normalized.split("\n")
    if not lines or lines[0].strip() != FRONTMATTER_DELIM:
        return {}, normalized
    end = None
    for index in range(1, len(lines)):
        if lines[index].strip() == FRONTMATTER_DELIM:
            end = index
            break
    if end is None:
        return {}, normalized
    meta: dict[str, object] = {}
    list_key: str | None = None
    for raw in lines[1:end]:
        line = raw.rstrip()
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        stripped = line.strip()
        if stripped.startswith("- "):
            if list_key is not None:
                current = meta.setdefault(list_key, [])
                if isinstance(current, list):
                    current.append(_unquote(stripped[2:].strip()))
            continue
        if ":" not in stripped:
            continue
        key, _, value = stripped.partition(":")
        key = key.strip()
        value = value.strip()
        if not value:
            # `key:` — a block list may follow.
            list_key = key
            meta.setdefault(key, [])
            continue
        list_key = None
        if value.startswith("[") and value.endswith("]"):
            inner = value[1:-1].strip()
            items = [_unquote(part.strip()) for part in inner.split(",") if part.strip()]
            meta[key] = items
        else:
            meta[key] = _unquote(value)
    return meta, "\n".join(lines[end + 1 :])


def _unquote(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {"'", '"'}:
        return value[1:-1]
    return value


def _first_body_line(body: str) -> str:
    """First non-empty line of the body (heading markers stripped for display)."""

    for line in body.split("\n"):
        stripped = line.strip()
        if not stripped:
            continue
        return stripped.lstrip("#").strip() or stripped
    return ""


def load_skill(path: Path, *, source: str) -> Skill | None:
    """Parse one ``SKILL.md``; ``None`` when it has no usable name."""

    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    meta, body = parse_frontmatter(text)
    directory_name = path.parent.name
    name = str(meta.get("name") or directory_name).strip()
    if not name:
        return None
    description = str(meta.get("description") or "").strip()
    if not description:
        description = _first_body_line(body)
    triggers_raw = meta.get("triggers")
    triggers: tuple[str, ...] = ()
    if isinstance(triggers_raw, list):
        triggers = tuple(str(item).strip() for item in triggers_raw if str(item).strip())
    elif isinstance(triggers_raw, str) and triggers_raw.strip():
        triggers = tuple(part.strip() for part in triggers_raw.split(",") if part.strip())
    return Skill(
        name=name,
        description=description,
        source=source,
        path=str(path),
        triggers=triggers,
    )


def scan_dir(root: Path, *, source: str) -> list[Skill]:
    """Every ``<root>/<name>/SKILL.md``, sorted by name."""

    skills: list[Skill] = []
    try:
        entries = sorted(root.iterdir(), key=lambda item: item.name)
    except OSError:
        return skills
    for entry in entries:
        if not entry.is_dir():
            continue
        skill_file = entry / SKILL_FILE
        if not skill_file.is_file():
            continue
        skill = load_skill(skill_file, source=source)
        if skill is not None:
            skills.append(skill)
    return skills


def load_skills(
    *,
    home: Path | str | None = None,
    opencode_dir: Path | str | None = None,
    environ: Mapping[str, str] | None = None,
    remote: Sequence[Skill] = (),
) -> list[Skill]:
    """Every source merged, first wins on a name clash.

    Priority (ADR-0004 §4.3/S4): ``.nini`` > remote > opencode. A local skill
    beats a remote one because whoever edits ``<home>/skills`` is the operator of
    this machine; opencode comes last because it is an import, not a decision.
    """

    home_path = Path(home).expanduser() if home is not None else nini_home(environ)
    opencode_path = (
        Path(opencode_dir).expanduser()
        if opencode_dir is not None
        else opencode_skills_dir(environ)
    )
    merged: dict[str, Skill] = {}
    for skill in scan_dir(opencode_path, source="opencode"):
        merged.setdefault(skill.name, skill)
    for skill in remote:
        merged[skill.name] = skill  # a remote catalogue outranks the import
    for skill in scan_dir(home_path / "skills", source="nini"):
        merged[skill.name] = skill  # .nini always wins
    return sorted(merged.values(), key=lambda skill: skill.name)


def find_skill(skills: Iterable[Skill], name: str) -> Skill | None:
    for skill in skills:
        if skill.name == name:
            return skill
    return None


def referenced_skills(text: str) -> list[str]:
    """`@skill:a` + `@skill:b` → ``["a", "b"]`` (order kept, de-duplicated)."""

    seen: list[str] = []
    for match in SKILL_REF_RE.finditer(text or ""):
        name = match.group(1)
        if name not in seen:
            seen.append(name)
    return seen


def skill_body(skill: Skill, *, max_bytes: int = MAX_SKILL_BYTES) -> str:
    """The body, capped. The truncation note names the original size."""

    try:
        text = Path(skill.path).read_text(encoding="utf-8", errors="replace")
    except OSError as exc:  # pragma: no cover - the file was readable when listed
        raise SkillNotFound(f"skill {skill.name!r} disappeared: {exc}") from None
    meta, body = parse_frontmatter(text)
    if not body.strip() and meta:
        body = text
    body = body.strip()
    encoded = body.encode("utf-8")
    if len(encoded) <= max_bytes:
        return body
    clipped = encoded[:max_bytes]
    # Never split a multi-byte character in half.
    while clipped and (clipped[-1] & 0xC0) == 0x80:
        clipped = clipped[:-1]
    text_out = clipped.decode("utf-8", "ignore")
    note = f"[已截断：仅注入前 {max_bytes} 字节，原始 {len(encoded)} 字节]"
    return f"{text_out}\n\n{note}"


def expand_skills(
    text: str,
    skills: Sequence[Skill],
    *,
    max_bytes: int = MAX_SKILL_BYTES,
) -> str | None:
    """Build the turn-scoped system append for every `@skill:` in *text*.

    Returns ``None`` when the prompt references no skill. Raises
    :class:`SkillNotFound` for the first unknown name.
    """

    names = referenced_skills(text)
    if not names:
        return None
    blocks: list[str] = []
    for name in names:
        skill = find_skill(skills, name)
        if skill is None:
            raise SkillNotFound(name)
        blocks.append(
            f'<skill name="{skill.name}" source="{skill.source}">\n'
            f"{skill_body(skill, max_bytes=max_bytes)}\n</skill>"
        )
    header = "本轮引用的 Skills（@skill:<name>）作为临时上下文，只作用于这一个回合："
    return header + "\n\n" + "\n\n".join(blocks)


def render_skill_block(text: str, skills: Sequence[Skill]) -> str | None:
    """Alias kept for callers that read better as "render" than "expand"."""

    return expand_skills(text, skills)


__all__ = [
    "MAX_SKILL_BYTES",
    "SKILL_FILE",
    "SKILL_REF_RE",
    "Skill",
    "expand_skills",
    "find_skill",
    "load_skill",
    "load_skills",
    "nini_home",
    "opencode_skills_dir",
    "parse_frontmatter",
    "referenced_skills",
    "render_skill_block",
    "scan_dir",
    "skill_body",
]
