"""``nini upgrade`` — install a newer ``nini-cli`` and restart the daemon.

Three install layouts exist in the wild, and the upgrade must respect the one
that is actually running:

1. ``--source PATH`` — a checkout; run its ``scripts/install-cli.sh``;
2. ``NINI_SOURCE`` — same, from the environment;
3. the documented source layout (``~/.nini/cli`` venv + ``~/.nini/src/Nini``
   checkout) — reinstall from that checkout;
4. a packaged wheel — ``<this interpreter> -m pip install --upgrade nini-cli``.

**The interpreter matters**: ``sys.executable`` is the venv that runs ``nini``;
running ``python3.9 -m pip`` would install the package somewhere this ``nini``
never looks. Every command below therefore uses ``sys.executable``.

``--check`` is explicitly side-effect free: it fetches the index metadata and
prints local vs latest. Any network problem is a loud non-zero exit *before*
anything is installed or restarted.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

import httpx
import typer

from nini_cli import __version__, ui
from nini_cli.i18n import t

PACKAGE = "nini-cli"
#: Canonical JSON metadata; `pip index versions` is experimental and needs pip
#: inside the target venv, which a `uv`-managed venv does not always have.
INDEX_URL = f"https://pypi.org/pypi/{PACKAGE}/json"

#: Seams for tests: replace with recorders.
_runner: Callable[..., Any] = subprocess.run
_fetch: Callable[..., Any] = httpx.get


class UpgradeError(RuntimeError):
    """A check or install that could not complete; never swallowed."""

    exit_code = 1

    def __init__(self, message: str, *, detail: str = "", code: str = "upgrade_failed") -> None:
        super().__init__(message)
        self.detail = detail
        self.code = code


@dataclass(frozen=True, slots=True)
class Installer:
    """What upgrades this install, and where."""

    kind: str  # "pip" | "source"
    argv: list[str]
    cwd: Path | None = None


@dataclass(slots=True)
class UpgradeResult:
    previous: str
    installed: str | None
    installer: str
    restarted: bool

    def as_dict(self) -> dict[str, object]:
        return {
            "ok": True,
            "previous": self.previous,
            "installed": self.installed,
            "installer": self.installer,
            "restarted": self.restarted,
        }


# -------------------------------------------------------- detecting the layout


def _cli_venv() -> Path:
    return Path.home() / ".nini" / "cli"


def in_source_venv(executable: str | None = None) -> bool:
    """Is this interpreter the ``~/.nini/cli`` venv the installer creates?"""
    try:
        current = Path(executable or sys.executable).resolve()
        return current.is_relative_to(_cli_venv().resolve())
    except (OSError, ValueError):
        return False


def detect_installer(
    source: str | None = None,
    *,
    executable: str | None = None,
    environ: dict[str, str] | None = None,
) -> Installer:
    """Pick the upgrade path; ``--source`` > ``NINI_SOURCE`` > source layout > pip."""
    env = os.environ if environ is None else environ
    python = executable or sys.executable
    chosen = source or env.get("NINI_SOURCE", "")
    if chosen:
        return _source_installer(Path(chosen).expanduser())
    if in_source_venv(python):
        # The installer keeps the checkout at `~/.nini/src/Nini` (NINI_SRC);
        # upgrading from there rebuilds with the same script that installed it.
        checkout = Path(env.get("NINI_SRC") or (Path.home() / ".nini" / "src" / "Nini"))
        script = checkout / "scripts" / "install-cli.sh"
        if script.is_file():
            return _source_installer(checkout)
    return Installer("pip", [python, "-m", "pip", "install", "--upgrade", PACKAGE])


def _source_installer(root: Path) -> Installer:
    script = root / "scripts" / "install-cli.sh"
    if not script.is_file():
        raise UpgradeError(t("cli.upgrade.sourceMissing", path=str(root)), code="source_missing")
    return Installer("source", ["bash", str(script)], root)


# ---------------------------------------------------------------- version facts


def version_key(text: str) -> tuple[int, ...]:
    """``0.4.11`` → ``(0, 4, 11)``; unparseable segments count as 0."""
    parts = re.split(r"[.+-]", text.strip())
    numbers: list[int] = []
    for part in parts:
        match = re.match(r"\d+", part)
        numbers.append(int(match.group()) if match else 0)
    return tuple(numbers)


def is_newer(latest: str, local: str) -> bool:
    return version_key(latest) > version_key(local)


def fetch_latest_version(*, timeout: float = 8.0, index_url: str = INDEX_URL) -> str:
    """Newest published version; every failure becomes an :class:`UpgradeError`."""
    try:
        response = _fetch(
            index_url,
            timeout=timeout,
            follow_redirects=True,
            headers={"Accept": "application/json"},
        )
    except httpx.HTTPError as exc:
        raise UpgradeError(
            t("cli.upgrade.network", detail=str(exc)), detail=str(exc), code="network"
        ) from exc
    except OSError as exc:  # DNS/socket layer that escaped httpx
        raise UpgradeError(
            t("cli.upgrade.network", detail=str(exc)), detail=str(exc), code="network"
        ) from exc
    if getattr(response, "status_code", 0) != 200:
        raise UpgradeError(
            t("cli.upgrade.index", status=response.status_code, url=index_url),
            code="index",
        )
    try:
        latest = response.json()["info"]["version"]
    except (ValueError, KeyError, TypeError) as exc:
        raise UpgradeError(t("cli.upgrade.indexShape", detail=str(exc)), code="index") from exc
    if not isinstance(latest, str) or not latest.strip():
        raise UpgradeError(t("cli.upgrade.indexShape", detail="empty version"), code="index")
    return latest.strip()


# ------------------------------------------------------------------- installing


def run_installer(
    installer: Installer,
    *,
    runner: Callable[..., Any] | None = None,
    environ: dict[str, str] | None = None,
) -> subprocess.CompletedProcess:
    run = runner or _runner
    env = dict(os.environ if environ is None else environ)
    env.setdefault("NINI_CLI_VENV", str(_cli_venv()))
    return run(
        installer.argv,
        cwd=str(installer.cwd) if installer.cwd is not None else None,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def installed_version(runner: Callable[..., Any] | None = None) -> str | None:
    """Ask a *fresh* interpreter what ``nini_cli.__version__`` is now."""
    run = runner or _runner
    try:
        completed = run(
            [
                sys.executable,
                "-c",
                "import nini_cli; print(nini_cli.__version__)",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if int(getattr(completed, "returncode", 1) or 0) != 0:
        return None
    lines = [line.strip() for line in (completed.stdout or "").splitlines() if line.strip()]
    return lines[-1] if lines else None


# ---------------------------------------------------------------- the subcommand


def upgrade(
    check: Annotated[
        bool,
        typer.Option("--check", help="Only compare local and index versions."),
    ] = False,
    source: Annotated[
        str | None,
        typer.Option(
            "--source",
            help="Upgrade from a checkout by running its scripts/install-cli.sh.",
            metavar="PATH",
        ),
    ] = None,
    no_restart: Annotated[
        bool,
        typer.Option("--no-restart", help="Do not restart nini-service afterwards."),
    ] = False,
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Print one JSON object instead of prose."),
    ] = False,
) -> None:
    """Upgrade nini-cli, then restart the daemon (``--check``: look only)."""
    try:
        if check:
            _report_check(json_output=json_output)
            return
        result = _upgrade_now(source=source, no_restart=no_restart, json_output=json_output)
    except UpgradeError as exc:
        if json_output:
            typer.echo(
                json.dumps(
                    {"ok": False, "error": exc.code, "message": str(exc)}, ensure_ascii=False
                )
            )
        else:
            ui.error(str(exc))
            for line in (exc.detail or "").splitlines()[-8:]:
                ui.line(f"  {line}", style="dim")
        raise typer.Exit(exc.exit_code) from exc

    if json_output:
        typer.echo(json.dumps(result.as_dict(), ensure_ascii=False))


def _report_check(*, json_output: bool) -> None:
    latest = fetch_latest_version()
    local = __version__
    available = is_newer(latest, local)
    if json_output:
        typer.echo(
            json.dumps(
                {
                    "ok": True,
                    "local": local,
                    "latest": latest,
                    "update_available": available,
                },
                ensure_ascii=False,
            )
        )
        return
    if available:
        ui.line(t("cli.upgrade.available", local=local, latest=latest))
    else:
        ui.ok(t("cli.upgrade.latest", version=local))


def _upgrade_now(*, source: str | None, no_restart: bool, json_output: bool) -> UpgradeResult:
    from nini_cli.commands import restart as restart_cmd

    installer = detect_installer(source)
    if not json_output:
        ui.line(t("cli.upgrade.installing", kind=installer.kind, package=PACKAGE), style="dim")
    completed = run_installer(installer)
    code = int(getattr(completed, "returncode", 1) or 0)
    if code != 0:
        output = "".join(part for part in (completed.stdout or "", completed.stderr or "") if part)
        raise UpgradeError(t("cli.upgrade.failed", code=code, detail=""), detail=output)

    new_version = installed_version()
    if not json_output:
        if new_version:
            ui.ok(t("cli.upgrade.done", old=__version__, new=new_version))
        else:
            ui.ok(t("cli.upgrade.doneUnknown", old=__version__))

    restarted = False
    if no_restart:
        if not json_output:
            ui.note(t("cli.upgrade.restartSkipped"))
    else:
        try:
            outcome = restart_cmd.restart_service(start_if_down=False, timeout=10.0)
        except restart_cmd.RestartError as exc:
            raise UpgradeError(
                t("cli.upgrade.restartFailed", detail=str(exc)),
                detail=exc.detail,
                code="restart_failed",
            ) from exc
        if outcome is None:
            if not json_output:
                ui.note(t("cli.upgrade.serviceDown"))
        else:
            restarted = True
            if not json_output:
                ui.ok(
                    t(
                        "cli.restart.ok",
                        pid=outcome.pid if outcome.pid is not None else "?",
                        url=outcome.url,
                        old=outcome.old_version or t("cli.restart.versionUnknown"),
                        new=outcome.new_version or t("cli.restart.versionUnknown"),
                    )
                )
    return UpgradeResult(
        previous=__version__,
        installed=new_version,
        installer=installer.kind,
        restarted=restarted,
    )


__all__ = [
    "Installer",
    "UpgradeError",
    "detect_installer",
    "fetch_latest_version",
    "in_source_venv",
    "installed_version",
    "is_newer",
    "run_installer",
    "upgrade",
    "version_key",
]
