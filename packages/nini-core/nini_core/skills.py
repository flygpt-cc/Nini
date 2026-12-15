"""Skills registry: progressive disclosure over ``SKILL.md`` files.

Sources, in priority order (first wins on a name clash, ADR-0004):

1. ``project`` — ``<project root>/.nini/skills/<name>/SKILL.md`` (per session
   cwd, git-trackable; the project root is the most specific writable root
   holding the session cwd);
2. ``nini`` — ``<NINI_HOME>/skills/<name>/SKILL.md``;
3. ``remote`` — an http(s) catalogue (see :mod:`nini_core.skill_remote`).

The legacy ``~/.config/opencode/skills`` import source is **not** scanned any
more (T1287). Operators migrate those directories to ``NINI_HOME/skills`` or
``<project>/.nini/skills``.

A skill is a directory with a ``SKILL.md`` whose frontmatter carries at least a
``name`` and a ``description``::

    ---
    name: release-notes
    description: Turn a git log into release notes
    triggers: [release, changelog]
    permission: ask
    ---

    # Release notes …

The frontmatter is parsed with a deliberately small parser (no YAML dependency):
``key: value`` pairs, ``key: [a, b]`` inline lists and ``key:`` + ``- item``
block lists. Everything after the closing ``---`` is the skill body.

The mechanism is **progressive disclosure**:

* :func:`render_skill_index` renders a compact index (name / description /
  triggers / source / permission) capped at :data:`SKILL_INDEX_TOKEN_BUDGET`
  tokens (``tokens_est_hi``), trimming least-recently-used entries first;
* the body is loaded on demand by the ``skill`` tool (:mod:`nini_core.tools.skill`)
  via :func:`skill_body`, capped at :data:`MAX_SKILL_BYTES` with a truncation
  note carrying a ``read`` offset and the unread ``##`` headings;
* ``@skill:<name>`` is **guided**: :func:`expand_skills` injects only a short
  instruction to call the ``skill`` tool — never the body. Unknown names raise
  :class:`~nini_core.errors.SkillNotFound` (400 ``skill_not_found``) and
  ``permission: deny`` raises :class:`~nini_core.errors.SkillDenied`
  (400 ``skill_denied``).
"""

from __future__ import annotations

import logging
import os
import re
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from .errors import SkillDenied, SkillNotFound
from .tokens import tokens_est_hi

log = logging.getLogger("nini_core.skills")

SKILL_FILE = "SKILL.md"
MAX_SKILL_BYTES = 4096
"""Per-skill cap for the injected body (the contract in docs/TUI.md)."""

PROJECT_SKILLS_DIR = Path(".nini") / "skills"
"""Project-level skill directory, relative to the project root."""

SKILL_INDEX_TOKEN_BUDGET = 300
"""Hard cap on the always-on skill index (measured with ``tokens_est_hi``)."""

SKILL_INDEX_MAX_DESCRIPTION_CHARS = 120
"""A single-line index entry never spends more than this on its description."""

DEFAULT_SKILL_PERMISSION = "ask"
VALID_SKILL_PERMISSIONS = frozenset({"allow", "ask", "deny"})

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
    permission: str = DEFAULT_SKILL_PERMISSION
    """Skill-level permission: ``allow`` / ``ask`` / ``deny`` (default ``ask``)."""

    def as_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "description": self.description,
            "source": self.source,
            "path": self.path,
            "triggers": list(self.triggers),
            "stale": self.stale,
            "permission": self.permission,
        }


def nini_home(environ: Mapping[str, str] | None = None) -> Path:
    env = os.environ if environ is None else environ
    return Path(env.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()


def normalize_skill_permission(raw: object, *, name: str = "") -> str:
    """Validate ``permission``; anything illegal falls back to the safe ``ask``.

    The fallback is logged with the skill name: a typo in a SKILL.md must not
    silently widen a skill to ``allow`` (or confuse the index). ``ask`` is the
    documented default and always goes through the approval path.
    """

    if raw is None:
        return DEFAULT_SKILL_PERMISSION
    value = str(raw).strip().lower()
    if not value:
        return DEFAULT_SKILL_PERMISSION
    if value in VALID_SKILL_PERMISSIONS:
        return value
    log.warning(
        "skill %s has invalid permission %r; using safe default %r",
        name or "<unknown>",
        raw,
        DEFAULT_SKILL_PERMISSION,
    )
    return DEFAULT_SKILL_PERMISSION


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
    """Parse one ``SKILL.md``; ``None`` when it is unreadable/corrupt or unnamed."""

    try:
        data = path.read_bytes()
    except OSError:
        return None
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        # A corrupt/binary SKILL.md is skipped, never a 500 for the picker.
        log.warning("skipping skill file %s: not valid UTF-8", path)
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
    permission = normalize_skill_permission(meta.get("permission"), name=name)
    return Skill(
        name=name,
        description=description,
        source=source,
        path=str(path),
        triggers=triggers,
        permission=permission,
    )


def scan_dir(root: Path, *, source: str) -> list[Skill]:
    """Every ``<root>/<name>/SKILL.md``, sorted by name."""

    skills: list[Skill] = []
    try:
        entries = sorted(root.iterdir(), key=lambda item: item.name)
    except OSError:
        return skills
    for entry in entries:
        try:
            if not entry.is_dir():
                continue
        except OSError:  # pragma: no cover - defensive
            continue
        skill_file = entry / SKILL_FILE
        try:
            if not skill_file.is_file():
                continue
        except OSError:  # pragma: no cover - defensive
            continue
        skill = load_skill(skill_file, source=source)
        if skill is not None:
            skills.append(skill)
    return skills


def load_skills(
    *,
    home: Path | str | None = None,
    project_root: Path | str | None = None,
    environ: Mapping[str, str] | None = None,
    remote: Sequence[Skill] = (),
) -> list[Skill]:
    """Every source merged, first wins on a name clash.

    Priority (ADR-0004, amended by T1287): ``project > nini > remote``. The
    legacy opencode import directory is deliberately not read; a skill living
    only there is invisible until the operator moves it to ``<NINI_HOME>/skills``
    or ``<project>/.nini/skills``.
    """

    home_path = Path(home).expanduser() if home is not None else nini_home(environ)
    merged: dict[str, Skill] = {}
    for skill in scan_dir(home_path / "skills", source="nini"):
        merged.setdefault(skill.name, skill)
    if project_root is not None:
        project_path = Path(project_root).expanduser() / PROJECT_SKILLS_DIR
        for skill in scan_dir(project_path, source="project"):
            merged[skill.name] = skill  # project always wins
    # Remote is the lowest priority and loses to both local sources.
    for skill in remote:
        merged.setdefault(skill.name, skill)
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


# -------------------------------------------------------------- skill index
SKILL_INDEX_HEADER = "## Skills (call the skill tool with `name` to load a skill body)"
SKILL_INDEX_TRIM_LIMIT = 8


@dataclass(frozen=True)
class SkillIndex:
    """The always-on index plus accounting used by events and tests."""

    text: str
    included: tuple[str, ...]
    trimmed: tuple[str, ...]
    tokens_est: float


def _index_line(skill: Skill) -> str:
    description = " ".join(skill.description.split())
    if len(description) > SKILL_INDEX_MAX_DESCRIPTION_CHARS:
        description = description[: SKILL_INDEX_MAX_DESCRIPTION_CHARS - 1] + "…"
    triggers = ", ".join(skill.triggers[:6])
    line = f"- {skill.name} [{skill.source}/{skill.permission}]"
    if description:
        line += f": {description}"
    if triggers:
        line += f" (triggers: {triggers})"
    return line


def _trim_note(trimmed: Sequence[str], listed: int) -> str:
    total = len(trimmed)
    listed = max(0, min(listed, total))
    if listed == 0:
        return f"[已裁剪] {total} 个（用 skill 工具或 /api/skills 查看）"
    names = ", ".join(trimmed[:listed])
    if listed < total:
        names += f"…另 {total - listed} 个"
    return f"[已裁剪] {total} 个：{names}"


def build_skill_index(
    skills: Sequence[Skill],
    *,
    max_tokens: float = SKILL_INDEX_TOKEN_BUDGET,
    recent: Sequence[str] = (),
) -> SkillIndex:
    """Render the compact skill index, capped at *max_tokens*.

    Output order is stable (sorted by name). When the full list does not fit,
    the least-recently-used skills are dropped first: ``recent`` lists names
    most-recently-used first (the registry's LRU ledger), and skills never used
    are ordered by the base registration order (sorted by name) so cold starts
    are deterministic. A trailing ``[已裁剪]`` note names what was dropped.
    """

    ordered = sorted(skills, key=lambda skill: skill.name)
    if not ordered:
        return SkillIndex(text="", included=(), trimmed=(), tokens_est=0.0)
    by_name = {skill.name: skill for skill in ordered}
    priority: list[Skill] = []
    seen: set[str] = set()
    for name in recent:
        skill = by_name.get(name)
        if skill is not None and name not in seen:
            priority.append(skill)
            seen.add(name)
    for skill in ordered:
        if skill.name not in seen:
            priority.append(skill)
            seen.add(skill.name)

    lines = {skill.name: _index_line(skill) for skill in ordered}
    all_names = [skill.name for skill in ordered]
    included: list[str] = list(all_names)

    def build(kept: list[str], listed_limit: int) -> str:
        keep = set(kept)
        parts = [SKILL_INDEX_HEADER]
        parts.extend(lines[name] for name in all_names if name in keep)
        trimmed = [name for name in all_names if name not in keep]
        if trimmed:
            parts.append(_trim_note(trimmed, listed_limit))
        return "\n".join(parts)

    listed_limit = SKILL_INDEX_TRIM_LIMIT
    while True:
        text = build(included, listed_limit)
        if tokens_est_hi(text) <= max_tokens:
            break
        keep = set(included)
        drop = next((skill.name for skill in reversed(priority) if skill.name in keep), None)
        if drop is not None:
            included = [name for name in included if name != drop]
            continue
        # Nothing left to drop: shrink the trimmed-name list until the note fits.
        if listed_limit > 0:
            listed_limit -= 1
            continue
        # Pathological budget: return the smallest truthful placeholder.
        text = f"{SKILL_INDEX_HEADER}\n[已裁剪] {len(all_names)} 个"
        break
    final_keep = set(included)
    trimmed_list = tuple(skill.name for skill in ordered if skill.name not in final_keep)
    included_list = tuple(skill.name for skill in ordered if skill.name in final_keep)
    return SkillIndex(
        text=text,
        included=included_list,
        trimmed=trimmed_list,
        tokens_est=round(tokens_est_hi(text), 3),
    )


def render_skill_index(
    skills: Sequence[Skill],
    *,
    max_tokens: float = SKILL_INDEX_TOKEN_BUDGET,
    recent: Sequence[str] = (),
) -> str:
    """The rendered index text (what goes into the system prompt, ≤ budget)."""

    return build_skill_index(skills, max_tokens=max_tokens, recent=recent).text


# ------------------------------------------------------------------ body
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


# ----------------------------------------------------------- guided @skill:
def expand_skills(
    text: str,
    skills: Sequence[Skill],
    *,
    max_bytes: int = MAX_SKILL_BYTES,
) -> str | None:
    """Build the turn-scoped **guide** for every `@skill:` in *text*.

    Guided disclosure (ADR-0004 §4.3): the body is **not** injected here. The
    guide only tells the model which skill was referenced and to call
    ``skill(name="…")``; that tool path enforces allow/ask/deny. Unknown names
    raise :class:`SkillNotFound` and ``permission: deny`` raises
    :class:`SkillDenied` before the turn persists anything.

    ``max_bytes`` is kept in the signature for backward compatibility with
    callers; body capping happens in :func:`skill_body` (via the ``skill`` tool).
    """

    del max_bytes  # bodies are loaded by the skill tool, capped there
    names = referenced_skills(text)
    if not names:
        return None
    guides: list[str] = []
    for name in names:
        skill = find_skill(skills, name)
        if skill is None:
            raise SkillNotFound(name)
        if skill.permission == "deny":
            raise SkillDenied(name, reason="permission=deny")
        guides.append(
            f"- 可用技能 {skill.name}（来源 {skill.source}，权限 {skill.permission}）："
            f'如需加载其正文，请调用 skill(name="{skill.name}")。'
        )
    header = (
        "本轮引用了 @skill:<name>（仅引导，不注入正文）。"
        "正文请调用 skill 工具按需加载；权限仍由 skill 工具校验。"
    )
    return header + "\n" + "\n".join(guides)


def skill_base_dirs(names: Sequence[str], skills: Sequence[Skill]) -> tuple[Path, ...]:
    """Base directories of the local skills among *names* (deduplicated, ordered).

    Exactly the directories a local ``SKILL.md`` lives in, collected separately
    so the turn can declare them readable without parsing its own prompt text
    back out. A remote skill contributes nothing: it was localized to
    ``<cache>/bodies/<name>.md``, whose siblings are other bodies rather than
    that skill's files. Returned paths are resolved so the tool layer can
    compare them against the paths it already resolves.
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


def skill_readable_root(skill: Skill) -> Path | None:
    """The directory a loaded skill's own files live in, for readable_roots.

    A local skill's directory is its base directory. A remote skill is only
    supplied after :meth:`SessionSkillState.load_body` localized its body to a
    real file, so the cache directory holding that body is its readable root.
    """

    if skill.path.startswith("remote:"):
        return None
    try:
        return Path(skill.path).resolve().parent
    except OSError:  # pragma: no cover - defensive
        return None


def render_skill_block(text: str, skills: Sequence[Skill]) -> str | None:
    """Alias kept for callers that read better as "render" than "expand"."""

    return expand_skills(text, skills)


# ------------------------------------------------------------ session state
@dataclass
class SessionSkillState:
    """One turn's resolved skill catalogue + on-demand body loader.

    The ``skills`` tool receives this object through ``ToolContext.skills`` and
    uses only the small duck-typed surface below (``find`` / ``load_body`` /
    ``record_use``). Remote localization is injected as an async callback so
    this module stays free of runtime imports.
    """

    skills: tuple[Skill, ...]
    index_text: str = ""
    index_tokens: float = 0.0
    localize: Callable[[Skill], Awaitable[Skill]] | None = None
    record_use: Callable[[str], None] | None = None

    def find(self, name: str) -> Skill | None:
        return find_skill(self.skills, name)

    def permission(self, name: str) -> str | None:
        skill = self.find(name)
        return skill.permission if skill is not None else None

    async def load_body(self, name: str, *, max_bytes: int = MAX_SKILL_BYTES) -> tuple[str, Skill]:
        skill = self.find(name)
        if skill is None:
            raise SkillNotFound(name)
        resolved = skill
        if skill.path.startswith("remote:") and self.localize is not None:
            resolved = await self.localize(skill)
        return skill_body(resolved, max_bytes=max_bytes), resolved


__all__ = [
    "DEFAULT_SKILL_PERMISSION",
    "MAX_LISTED_HEADINGS",
    "MAX_SKILL_BYTES",
    "PROJECT_SKILLS_DIR",
    "SKILL_FILE",
    "SKILL_INDEX_TOKEN_BUDGET",
    "SKILL_REF_RE",
    "VALID_SKILL_PERMISSIONS",
    "SessionSkillState",
    "Skill",
    "SkillIndex",
    "build_skill_index",
    "expand_skills",
    "find_skill",
    "load_skill",
    "load_skills",
    "nini_home",
    "normalize_skill_permission",
    "parse_frontmatter",
    "referenced_skills",
    "render_skill_block",
    "render_skill_index",
    "scan_dir",
    "skill_base_dirs",
    "skill_body",
    "skill_readable_root",
]
