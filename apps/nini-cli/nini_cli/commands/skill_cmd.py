"""``nini skill`` — local engineering toolchain for open skills.

Commands (all local: no daemon, no network, no user config writes):

* ``nini skill list`` — project ``<root>/.nini/skills`` + global
  ``<NINI_HOME>/skills`` with source / permission / path;
* ``nini skill validate [PATH...]`` — strict SKILL.md validation: frontmatter
  (name / description / permission enum), body size ≤4096 bytes, duplicate
  names and path safety (no symlink escaping the scanned root). Non-zero exit
  on any finding;
* ``nini skill new|init <name>`` — scaffold
  ``<root>/.nini/skills/<name>/SKILL.md``; never overwrites an existing file
  unless ``--force`` is passed.

Exit codes: ``0`` ok, ``1`` validation/exists failure, ``2`` usage error.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

import typer
from nini_core.skills import (
    DEFAULT_SKILL_PERMISSION,
    MAX_SKILL_BYTES,
    PROJECT_SKILLS_DIR,
    SKILL_FILE,
    VALID_SKILL_PERMISSIONS,
    load_skill,
    parse_frontmatter,
)

from nini_cli import ui
from nini_cli.config import nini_home
from nini_cli.i18n import t

app = typer.Typer(
    help="Skills engineering: list / validate / new (project + global).",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

SKILL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")


@dataclass(frozen=True)
class Finding:
    code: str
    path: str
    message: str

    def as_dict(self) -> dict[str, str]:
        return {"code": self.code, "path": self.path, "message": self.message}


def _emit_json(payload: dict[str, Any]) -> None:
    ui.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def _fail(code: str, message: str, *, exit_code: int = 1) -> typer.Exit:
    ui.error(f"{code}: {message}")
    return typer.Exit(exit_code)


def _valid_skill_name(name: str) -> bool:
    return bool(SKILL_NAME_RE.fullmatch(name or ""))


def _safe_under(root: Path, candidate: Path) -> bool:
    try:
        root_real = root.resolve()
        candidate_real = candidate.resolve(strict=False)
    except OSError:
        return False
    return candidate_real == root_real or root_real in candidate_real.parents


# --------------------------------------------------------------------- list
def _list_source(root: Path, source: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    try:
        entries = sorted(root.iterdir(), key=lambda item: item.name)
    except OSError:
        return items
    for entry in entries:
        try:
            if not entry.is_dir():
                continue
        except OSError:
            continue
        skill_file = entry / SKILL_FILE
        if not skill_file.is_file():
            continue
        skill = load_skill(skill_file, source=source)
        if skill is None:
            continue
        items.append(
            {
                "name": skill.name,
                "description": skill.description,
                "source": skill.source,
                "permission": skill.permission,
                "path": skill.path,
                "triggers": list(skill.triggers),
            }
        )
    return items


@app.command("list")
def list_skills(
    project: Annotated[
        str | None,
        typer.Option("--project", help="Project root (default: current directory)."),
    ] = None,
    as_json: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """List project and global skills (name / source / permission / path)."""
    project_root = Path(project).expanduser().resolve() if project else Path.cwd()
    home = nini_home()
    items = _list_source(project_root / PROJECT_SKILLS_DIR, "project") + _list_source(
        home / "skills", "nini"
    )
    if as_json:
        _emit_json(
            {
                "items": items,
                "count": len(items),
                "project": str(project_root),
                "home": str(home),
            }
        )
        return
    if not items:
        ui.line("（没有发现 skill）", style="dim")
        ui.hint(f"nini skill new <name>  # {project_root / PROJECT_SKILLS_DIR}")
        return
    rows = [
        [
            item["name"],
            item["source"],
            item["permission"],
            item["description"] or "-",
            item["path"],
        ]
        for item in items
    ]
    ui.table(["name", "source", "permission", "description", "path"], rows)


# ----------------------------------------------------------------- validate
def _validate_file(path: Path, root: Path | None) -> tuple[dict[str, Any] | None, list[Finding]]:
    findings: list[Finding] = []
    if root is not None and not _safe_under(root, path):
        findings.append(
            Finding(
                "path_unsafe",
                str(path),
                f"resolves outside the scanned root {root}: {path.resolve(strict=False)}",
            )
        )
        return None, findings
    try:
        data = path.read_bytes()
    except OSError as exc:
        findings.append(Finding("unreadable", str(path), f"cannot read SKILL.md: {exc}"))
        return None, findings
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        findings.append(Finding("not_utf8", str(path), "SKILL.md is not valid UTF-8"))
        return None, findings
    normalized = text.replace("\r\n", "\n")
    lines = normalized.split("\n")
    has_frontmatter = (
        bool(lines)
        and lines[0].strip() == "---"
        and any(line.strip() == "---" for line in lines[1:])
    )
    meta, body = parse_frontmatter(text)
    name = ""
    permission = DEFAULT_SKILL_PERMISSION
    if not has_frontmatter:
        findings.append(
            Finding(
                "invalid_frontmatter",
                str(path),
                "missing `---` frontmatter block (name/description required)",
            )
        )
    else:
        raw_name = meta.get("name")
        name = str(raw_name).strip() if raw_name is not None else ""
        if not name:
            findings.append(Finding("missing_name", str(path), "frontmatter `name` is required"))
        elif not _valid_skill_name(name):
            findings.append(
                Finding(
                    "invalid_name",
                    str(path),
                    f"frontmatter name {name!r} must match {SKILL_NAME_RE.pattern}",
                )
            )
        raw_description = meta.get("description")
        description = str(raw_description).strip() if raw_description is not None else ""
        if not description:
            findings.append(
                Finding("missing_description", str(path), "frontmatter `description` is required")
            )
        if "permission" in meta:
            raw_permission = meta.get("permission")
            if isinstance(raw_permission, list):
                findings.append(
                    Finding(
                        "invalid_permission",
                        str(path),
                        f"permission must be allow|ask|deny, got {raw_permission!r}",
                    )
                )
            else:
                candidate = str(raw_permission).strip().lower()
                if candidate not in VALID_SKILL_PERMISSIONS:
                    findings.append(
                        Finding(
                            "invalid_permission",
                            str(path),
                            f"permission must be allow|ask|deny, got {candidate!r}",
                        )
                    )
                else:
                    permission = candidate
    body_bytes = len(body.encode("utf-8"))
    if body_bytes > MAX_SKILL_BYTES:
        findings.append(
            Finding(
                "body_too_large",
                str(path),
                f"body is {body_bytes} bytes, exceeds {MAX_SKILL_BYTES} bytes",
            )
        )
    record = {
        "name": name,
        "permission": permission,
        "path": str(path),
        "bytes": len(data),
        "body_bytes": body_bytes,
    }
    return record, findings


def _scan_skill_dir(skill_dir: Path, root: Path) -> tuple[list[dict[str, Any]], list[Finding]]:
    records: list[dict[str, Any]] = []
    findings: list[Finding] = []
    if not _safe_under(root, skill_dir):
        findings.append(
            Finding(
                "path_unsafe",
                str(skill_dir),
                f"skill directory resolves outside the scanned root {root}",
            )
        )
        return records, findings
    skill_file = skill_dir / SKILL_FILE
    if not skill_file.exists():
        return records, findings
    record, file_findings = _validate_file(skill_file, root)
    records.extend([record] if record is not None else [])
    findings.extend(file_findings)
    return records, findings


def _validate_target(
    raw: str,
) -> tuple[list[dict[str, Any]], list[Finding]]:
    path = Path(raw).expanduser()
    if not path.exists():
        return [], [Finding("path_not_found", str(path), "path does not exist")]
    if path.is_file():
        root = path.parent.parent if path.name == SKILL_FILE else path.parent
        record, findings = _validate_file(path, root)
        return ([record] if record is not None else []), findings
    if not path.is_dir():
        return [], [Finding("not_a_skill", str(path), "not a file or directory")]
    root = path.resolve()
    # A single skill directory (`<name>/SKILL.md`) is also accepted.
    if (path / SKILL_FILE).is_file() or (path / SKILL_FILE).is_symlink():
        return _scan_skill_dir(path, root)
    records: list[dict[str, Any]] = []
    findings: list[Finding] = []
    try:
        entries = sorted(path.iterdir(), key=lambda item: item.name)
    except OSError as exc:
        return [], [Finding("unreadable", str(path), f"cannot list directory: {exc}")]
    for entry in entries:
        try:
            is_dir = entry.is_dir()
        except OSError:
            is_dir = False
        if not is_dir:
            continue
        skill_file = entry / SKILL_FILE
        if not (skill_file.exists() or skill_file.is_symlink()):
            continue
        sub_records, sub_findings = _scan_skill_dir(entry, root)
        records.extend(sub_records)
        findings.extend(sub_findings)
    if not records and not findings:
        findings.append(Finding("no_skills_found", str(path), "no SKILL.md found under path"))
    return records, findings


@app.command("validate")
def validate_skills(
    paths: Annotated[
        list[str] | None,
        typer.Argument(help="SKILL.md, a skill directory, or a skills root (default: project)."),
    ] = None,
    as_json: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """Validate SKILL.md frontmatter / permission / size / conflicts / path safety."""
    targets = list(paths or [])
    if not targets:
        project_root = Path.cwd()
        project_dir = project_root / PROJECT_SKILLS_DIR
        home_dir = nini_home() / "skills"
        if project_dir.exists():
            targets = [str(project_dir)]
        elif home_dir.exists():
            targets = [str(home_dir)]
        else:
            targets = [str(project_dir)]

    records: list[dict[str, Any]] = []
    findings: list[Finding] = []
    for target in targets:
        target_records, target_findings = _validate_target(target)
        records.extend(target_records)
        findings.extend(target_findings)

    by_name: dict[str, list[str]] = {}
    for record in records:
        if record["name"]:
            by_name.setdefault(record["name"], []).append(record["path"])
    for name, path_list in sorted(by_name.items()):
        if len(path_list) > 1:
            joined = ", ".join(path_list)
            for path in path_list:
                findings.append(
                    Finding(
                        "duplicate_name",
                        path,
                        f"skill name {name!r} is declared by multiple files: {joined}",
                    )
                )

    if as_json:
        _emit_json(
            {
                "ok": not findings,
                "skills": records,
                "errors": [finding.as_dict() for finding in findings],
            }
        )
    else:
        for record in records:
            ui.line(f"✓ {record['name'] or '(unnamed)'} [{record['permission']}] {record['path']}")
        for finding in findings:
            ui.error(f"{finding.code}: {finding.path}: {finding.message}")
        ui.line(f"{len(records)} skill(s) checked, {len(findings)} error(s)")
    if findings:
        raise typer.Exit(1)


# --------------------------------------------------------------- new / init
def _skill_template(name: str, description: str, permission: str) -> str:
    return (
        "---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        "triggers: []\n"
        f"permission: {permission}\n"
        "---\n"
        "\n"
        f"# {name}\n"
        "\n"
        "Describe when to use this skill and the steps to follow.\n"
    )


def _create_skill(
    name: str,
    *,
    description: str | None,
    permission: str,
    root: str | None,
    force: bool,
) -> Path:
    if not _valid_skill_name(name):
        raise _fail(
            "invalid_name",
            f"skill name {name!r} must match {SKILL_NAME_RE.pattern}",
            exit_code=2,
        )
    normalized_permission = (permission or DEFAULT_SKILL_PERMISSION).strip().lower()
    if normalized_permission not in VALID_SKILL_PERMISSIONS:
        raise _fail(
            "invalid_permission",
            f"permission must be allow|ask|deny, got {permission!r}",
            exit_code=2,
        )
    project_root = Path(root).expanduser().resolve() if root else Path.cwd()
    skills_root = (project_root / PROJECT_SKILLS_DIR).resolve()
    target = (skills_root / name / SKILL_FILE).resolve()
    if not _safe_under(skills_root, target):
        raise _fail(
            "path_unsafe",
            f"{target} resolves outside {skills_root}",
            exit_code=2,
        )
    if target.exists() and not force:
        raise _fail(
            "skill_exists",
            f"{target} already exists (pass --force to overwrite)",
            exit_code=1,
        )
    text_description = " ".join((description or "Describe when to use this skill.").split())
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(
        _skill_template(name, text_description, normalized_permission), encoding="utf-8"
    )
    return target


def _new_command(
    name: str,
    description: str | None,
    permission: str,
    root: str | None,
    force: bool,
) -> None:
    target = _create_skill(
        name, description=description, permission=permission, root=root, force=force
    )
    ui.ok(t("cli.skill.created", path=target))
    ui.hint(t("cli.skill.next", path=target.parent))


@app.command("new")
def new_skill(
    name: Annotated[str, typer.Argument(help="Skill name (frontmatter + directory).")],
    description: Annotated[
        str | None, typer.Option("--description", help="Frontmatter description.")
    ] = None,
    permission: Annotated[
        str, typer.Option("--permission", help="allow | ask | deny (default ask).")
    ] = DEFAULT_SKILL_PERMISSION,
    root: Annotated[
        str | None,
        typer.Option("--root", help="Project root (default: current directory)."),
    ] = None,
    force: Annotated[bool, typer.Option("--force", help="Overwrite an existing SKILL.md.")] = False,
) -> None:
    """Create `.nini/skills/<name>/SKILL.md` from a template (no overwrite)."""
    _new_command(name, description, permission, root, force)


@app.command("init")
def init_skill(
    name: Annotated[str, typer.Argument(help="Skill name (frontmatter + directory).")],
    description: Annotated[
        str | None, typer.Option("--description", help="Frontmatter description.")
    ] = None,
    permission: Annotated[
        str, typer.Option("--permission", help="allow | ask | deny (default ask).")
    ] = DEFAULT_SKILL_PERMISSION,
    root: Annotated[
        str | None,
        typer.Option("--root", help="Project root (default: current directory)."),
    ] = None,
    force: Annotated[bool, typer.Option("--force", help="Overwrite an existing SKILL.md.")] = False,
) -> None:
    """Alias of ``nini skill new``."""
    _new_command(name, description, permission, root, force)


__all__ = ["app"]
