"""``nini agents`` — AGENTS.md project-instruction scaffold and validation.

``AGENTS.md`` is Nini's runtime project-instruction layer (``docs/AGENTS.md``):
global ``<NINI_HOME>/AGENTS.md`` + project/nested files up to the session cwd,
each capped at 8192 bytes and 24576 bytes total. These commands are the minimal
local engineering pair:

* ``nini agents init`` — write a starter ``AGENTS.md`` (never overwrite unless
  ``--force``);
* ``nini agents validate`` — check the file is a readable non-empty UTF-8
  regular file within the per-file byte budget.

No daemon, no network, no config writes.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

import typer
from nini_core.instructions import AGENTS_FILENAME, MAX_FILE_BYTES

from nini_cli import ui
from nini_cli.i18n import t

app = typer.Typer(
    help="AGENTS.md project instructions: init / validate.",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

TEMPLATE = """# {filename}

Project instructions for Nini (see docs/AGENTS.md). Keep it short and concrete.

## Commands

- Build: `...`
- Test: `...`
- Lint: `...`

## Conventions

- Prefer small, focused changes.
- Do not rewrite unrelated files.
"""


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


def _safe_under(root: Path, candidate: Path) -> bool:
    try:
        root_real = root.resolve()
        candidate_real = candidate.resolve(strict=False)
    except OSError:
        return False
    return candidate_real == root_real or root_real in candidate_real.parents


@app.command("init")
def init_agents(
    root: Annotated[
        str | None,
        typer.Option("--root", help="Directory that receives AGENTS.md (default: cwd)."),
    ] = None,
    force: Annotated[bool, typer.Option("--force", help="Overwrite an existing file.")] = False,
) -> None:
    """Create an AGENTS.md template in the project root (no overwrite)."""
    directory = Path(root).expanduser().resolve() if root else Path.cwd()
    if directory.exists() and not directory.is_dir():
        raise _fail("not_a_directory", f"{directory} is not a directory", exit_code=2)
    target = directory / AGENTS_FILENAME
    if target.is_symlink():
        raise _fail(
            "path_unsafe",
            f"{target} is a symlink; refusing to write through it",
            exit_code=2,
        )
    if not _safe_under(directory, target):
        raise _fail(
            "path_unsafe",
            f"{target} resolves outside {directory}",
            exit_code=2,
        )
    if target.exists() and not force:
        raise _fail(
            "agents_exists",
            f"{target} already exists (pass --force to overwrite)",
            exit_code=1,
        )
    directory.mkdir(parents=True, exist_ok=True)
    target.write_text(TEMPLATE.format(filename=AGENTS_FILENAME), encoding="utf-8")
    ui.ok(t("cli.agents.created", path=target))


@app.command("validate")
def validate_agents(
    path: Annotated[
        str | None,
        typer.Argument(help="AGENTS.md path (default: ./AGENTS.md)."),
    ] = None,
    as_json: Annotated[bool, typer.Option("--json", help="以 JSON 输出。")] = False,
) -> None:
    """Validate AGENTS.md: regular file, UTF-8, non-empty, ≤8192 bytes."""
    target = Path(path).expanduser() if path else Path.cwd() / AGENTS_FILENAME
    findings: list[Finding] = []
    if not target.exists():
        findings.append(Finding("agents_missing", str(target), "file does not exist"))
    elif not target.is_file():
        findings.append(Finding("not_a_file", str(target), "not a regular file"))
    elif target.is_symlink():
        resolved = target.resolve(strict=False)
        if resolved.parent != target.parent.resolve():
            findings.append(
                Finding(
                    "path_unsafe",
                    str(target),
                    f"symlink resolves outside the directory: {resolved}",
                )
            )
    if not findings:
        try:
            data = target.read_bytes()
        except OSError as exc:
            findings.append(Finding("unreadable", str(target), f"cannot read: {exc}"))
            data = b""
        if not findings:
            try:
                text = data.decode("utf-8")
            except UnicodeDecodeError:
                findings.append(Finding("not_utf8", str(target), "not valid UTF-8"))
                text = ""
            if not findings:
                if not text.strip():
                    findings.append(Finding("agents_empty", str(target), "file is empty"))
                elif len(data) > MAX_FILE_BYTES:
                    findings.append(
                        Finding(
                            "agents_too_large",
                            str(target),
                            f"{len(data)} bytes exceeds {MAX_FILE_BYTES} bytes",
                        )
                    )
    if as_json:
        _emit_json(
            {
                "ok": not findings,
                "path": str(target),
                "max_bytes": MAX_FILE_BYTES,
                "errors": [finding.as_dict() for finding in findings],
            }
        )
    else:
        for finding in findings:
            ui.error(f"{finding.code}: {finding.path}: {finding.message}")
        if not findings:
            ui.ok(t("cli.agents.valid", path=target))
    if findings:
        raise typer.Exit(1)


__all__ = ["app"]
