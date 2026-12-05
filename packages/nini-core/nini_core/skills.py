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
    """The body, capped. The truncation note says how to read the rest."""

    try:
        text = Path(skill.path).read_text(encoding="utf-8", errors="replace")
    except OSError as exc:  # pragma: no cover - the file was readable when listed
        raise SkillNotFound(f"skill {skill.name!r} disappeared: {exc}") from None
    meta, body = parse_frontmatter(text)
    if not body.strip() and meta:
        body = text
    # Line numbers in the note must be *file* lines, because they are handed to
    # `read` as `offset` and that tool counts from the top of the file. Dropping
    # the frontmatter (and its blank tail) shifts every body line up, so the
    # shift is measured here rather than assumed to be zero.
    line_shift = _body_start_line(text, body)
    body = body.strip()
    encoded = body.encode("utf-8")
    if len(encoded) <= max_bytes:
        return body
    clipped = encoded[:max_bytes]
    # Never split a multi-byte character in half.
    while clipped and (clipped[-1] & 0xC0) == 0x80:
        clipped = clipped[:-1]
    text_out = clipped.decode("utf-8", "ignore")
    # The path is part of the note on purpose: a capped body is only usable if
    # the model can go read the rest, and skill files live under
    # `<NINI_HOME>/skills` (or the opencode import dir), not in the workspace —
    # so a bare skill name is not an addressable path for the `read` tool.
    #
    # The 0-based line where the cut landed makes that `read` call exact, and
    # the remaining `##` headings tell the model whether it needs the tail at
    # all. Long skills are the norm, not the exception — one here is 81KB, i.e.
    # 5% injected — and "go read 76KB more" without a map is not an instruction
    # a model can follow.
    resume_line = line_shift + text_out.count("\n")
    note = (
        f"[已截断：仅注入前 {max_bytes} 字节，原始 {len(encoded)} 字节；"
        f"全文：{skill.path}（第 {resume_line} 行起为未注入部分，"
        f"可用 read 的 offset={resume_line} 续读）"
    )
    remaining = _remaining_headings(text_out, body, line_shift=line_shift)
    if remaining:
        note += "\n未注入的章节：" + "；".join(remaining)
    return f"{text_out}\n\n{note}]"


MAX_LISTED_HEADINGS = 8


def _body_start_line(text: str, body: str) -> int:
    """How many lines of *text* precede the first non-blank line of *body*."""

    normalized = text.replace("\r\n", "\n")
    body_lines = body.replace("\r\n", "\n").split("\n")
    front = len(normalized.split("\n")) - len(body_lines)
    for index, line in enumerate(body_lines):
        if line.strip():
            return front + index
    return front


def _remaining_headings(injected: str, body: str, *, line_shift: int = 0) -> list[str]:
    """``## heading @line`` for sections that fell past the cut (capped).

    Line numbers are 0-based file lines so they match both ``skill_body``'s
    ``offset=`` hint and the `read` tool's own 0-based ``offset``.
    """

    seen_lines = injected.count("\n")
    found = [
        f"{line[3:].strip()} @{line_shift + index}"
        for index, line in enumerate(body.split("\n"))
        if index > seen_lines and line.startswith("## ")
    ]
    if len(found) <= MAX_LISTED_HEADINGS:
        return found
    # A bare "…" hides not just the names but *how many* — a model reading it
    # concludes the map is complete and stops, which is the dead end this note
    # exists to prevent. Say the size of what is not shown.
    return [*found[:MAX_LISTED_HEADINGS], f"…另有 {len(found) - MAX_LISTED_HEADINGS} 个"]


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
        # ``dir`` is the skill's base directory, and it is not decoration: a
        # SKILL.md addresses its own bundled files relative to that directory
        # (``scripts/…``, ``bin/…``, ``$SKILL/…``) and the text of most skills
        # says the base directory is told to the model on load. Without it the
        # model has a procedure it cannot execute — the script names resolve
        # nowhere from the workspace cwd.
        #
        # Only a real ``SKILL.md`` layout has a base directory to name. A remote
        # skill is localized to ``<cache>/bodies/<name>.md``: its siblings are
        # other bodies, not that skill's files, so naming the cache dir would
        # point the model at the wrong place.
        path = Path(skill.path)
        if path.name == SKILL_FILE:
            attrs = f' name="{skill.name}" source="{skill.source}" dir="{path.parent}"'
        else:
            attrs = f' name="{skill.name}" source="{skill.source}"'
        blocks.append(f"<skill{attrs}>\n{skill_body(skill, max_bytes=max_bytes)}\n</skill>")
    header = (
        "本轮引用的 Skills（@skill:<name>）作为临时上下文，只作用于这一个回合。\n"
        "带 dir 属性的 <skill>：dir 是它的基础目录，正文里的 scripts/、bin/ 等相对路径"
        "以及 $SKILL 都指向该目录（在 bash 里先 SKILL=<dir> 再用）。"
        "不带 dir 的 skill（远端导入）只是一段正文，没有自带文件。"
    )
    return header + "\n\n" + "\n\n".join(blocks)


def skill_base_dirs(names: Sequence[str], skills: Sequence[Skill]) -> tuple[Path, ...]:
    """Base directories of the local skills among *names* (deduplicated, ordered).

    Exactly the directories ``expand_skills`` names in its ``dir="…"`` attribute,
    collected separately so the turn can declare them readable without parsing
    its own prompt text back out. A remote skill contributes nothing: it was
    localized to ``<cache>/bodies/<name>.md``, whose siblings are other bodies
    rather than that skill's files. Returned paths are resolved so the tool layer
    can compare them against the paths it already resolves.
    """

    dirs: list[Path] = []
    for name in names:
        skill = find_skill(skills, name)
        if skill is None:
            continue
        path = Path(skill.path)
        if path.name != SKILL_FILE:
            continue
        base = path.parent.resolve()
        if base not in dirs:
            dirs.append(base)
    return tuple(dirs)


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
    "skill_base_dirs",
    "skill_body",
]
