"""Startup cost: ``--version``/``--help`` must not import the command tree.

The bug this pins: every invocation used to import ``nini_cli.commands.*``,
which pulled in ``nini_core`` (project registry), ``nini_client`` (HTTP +
websockets) and ``textual``. ``nini --version`` paid ~1s of imports to print a
six-character string, and a cold install (no ``__pycache__``) paid ~6s.

The tests below assert the two things a user can observe — what got imported,
and what the help still says — plus the ``status`` probe budget, which is the
last remaining multi-hundred-millisecond path (see ``docs/CLI.md``).
"""

from __future__ import annotations

import asyncio
import io
import os
import re
import subprocess
import sys
import time
from typing import Any

import nini_cli
import nini_cli.relay_api as relay_api
import pytest
import typer
from nini_cli import progress
from nini_cli.app import _wants_version, app
from nini_cli.cli import EXPECTED_COMMANDS
from nini_cli.cli import app as cli_app
from nini_cli.commands import status as status_cmd
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_protocol import PROTOCOL_VERSION
from typer.testing import CliRunner

runner = CliRunner()

#: Everything the fast path must not touch. ``typer`` is included on purpose:
#: the target is "before the command tree", not merely "before nini_core".
HEAVY = ("nini_client", "nini_core", "nini_protocol", "textual", "typer", "rich", "httpx")


def _python(code: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", code, *args],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "NO_COLOR": "1"},
    )


def _version_probe() -> str:
    """Script that runs the entrypoint and reports every heavy module it loaded."""

    return (
        "import sys\n"
        "import nini_cli.app as entry\n"
        "entry.run()\n"
        f"heavy = [m for m in {sorted(HEAVY)!r} if m in sys.modules]\n"
        'print("HEAVY=" + ",".join(heavy))\n'
    )


# ------------------------------------------------------------------ --version
def test_version_imports_nothing_heavy() -> None:
    """``run()`` answers ``--version`` before Typer, nini_core and nini_client."""

    result = _python(_version_probe(), "--version")

    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines()[0] == nini_cli.__version__
    assert result.stdout.splitlines()[-1] == "HEAVY=", result.stdout


def test_version_importtime_mentions_no_command_stack() -> None:
    """End-to-end proof through the real entrypoint: ``python -m nini_cli``."""

    result = subprocess.run(
        [sys.executable, "-X", "importtime", "-m", "nini_cli", "--version"],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "NO_COLOR": "1"},
    )

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == nini_cli.__version__
    for module in ("nini_core", "nini_client", "nini_cli.commands", "typer", "textual"):
        assert module not in result.stderr, f"--version imported {module}:\n{result.stderr}"


def test_version_is_found_after_the_other_global_options() -> None:
    """``--version`` is still answered when ``--lang``/``--project`` come first."""

    for argv in (["--lang", "zh", "--version"], ["--lang=en", "--version"]):
        result = _python(_version_probe(), *argv)
        assert result.returncode == 0, result.stderr
        assert result.stdout.splitlines()[0] == nini_cli.__version__
        assert result.stdout.splitlines()[-1] == "HEAVY=", result.stdout


def test_version_fast_path_only_looks_at_global_options() -> None:
    assert _wants_version(["--version"]) is True
    assert _wants_version(["--lang", "zh", "--version"]) is True
    assert _wants_version(["--project", "--version"]) is False  # it is the value
    assert _wants_version(["status", "--version"]) is False
    assert _wants_version(["--"]) is False


# --------------------------------------------------------------------- --help
def test_help_lists_every_command() -> None:
    """Nothing may disappear from ``nini --help`` while it stays lazy."""

    result = runner.invoke(app, ["--help"])

    assert result.exit_code == 0, result.stdout
    block = result.stdout.split("Commands:", 1)[1]
    listed = [m.group(1) for m in re.finditer(r"^  (\S+)\s{2,}\S", block, re.M)]
    assert listed == list(EXPECTED_COMMANDS), listed


def test_every_command_help_still_renders() -> None:
    for name in EXPECTED_COMMANDS:
        result = runner.invoke(app, [name, "--help"])
        assert result.exit_code == 0, (name, result.stdout + result.stderr)
        assert "Usage:" in result.stdout


def test_importing_the_tree_does_not_import_commands() -> None:
    """``import nini_cli.cli`` builds placeholders only — no command modules."""

    code = (
        "import sys\n"
        "import nini_cli.cli\n"
        'loaded = sorted(m for m in sys.modules if m.startswith("nini_cli.commands."))\n'
        'print("COMMANDS=" + ",".join(loaded))\n'
        'print("CORE=" + str("nini_core" in sys.modules))\n'
    )
    result = _python(code)

    assert result.returncode == 0, result.stderr
    assert result.stdout.startswith("COMMANDS=\n"), result.stdout
    assert "CORE=False" in result.stdout, result.stdout


def test_calling_one_command_does_not_import_the_others() -> None:
    """Resolving ``status`` imports ``status``, not the TUI or the attach stack."""

    code = (
        "import sys\n"
        "import nini_cli.cli\n"
        "from typer.testing import CliRunner\n"
        'CliRunner().invoke(nini_cli.cli.app, ["status", "--help"])\n'
        'print("COMMANDS=" + ",".join(m for m in sys.modules'
        ' if m.startswith("nini_cli.commands.")))\n'
    )
    result = _python(code)

    assert result.returncode == 0, result.stderr
    loaded = result.stdout.split("COMMANDS=")[1].strip().split(",")
    assert "nini_cli.commands.status" in loaded
    assert "nini_cli.commands.attach" not in loaded
    assert "nini_cli.tui_main" not in loaded


def test_typo_still_gets_suggestions() -> None:
    """Placeholders stay in ``group.commands``, so click's typo help still works."""

    result = runner.invoke(app, ["statu"])

    assert result.exit_code == 2
    assert "Did you mean" in result.stdout + result.stderr


def test_app_stays_a_typer_instance_with_a_click_group() -> None:
    """`typer.testing.CliRunner` and `app()` keep working on the lazy tree."""

    from nini_cli.lazy import LazyCommand

    assert isinstance(cli_app, typer.Typer)
    group = typer.main.get_command(cli_app)
    assert isinstance(group, typer.core.TyperGroup)
    assert list(group.commands) == list(EXPECTED_COMMANDS)
    assert all(isinstance(cmd, LazyCommand) for cmd in group.commands.values())
    assert runner.invoke(app, ["--version"]).stdout.strip() == nini_cli.__version__


# -------------------------------------------------------------------- status
_DELAY = 0.3


class _SlowClient:
    """Fake daemon: every call sleeps ``delay`` so overlap is measurable."""

    def __init__(self, delay: float = _DELAY) -> None:
        self.delay = delay
        self.calls: list[str] = []

    async def __aenter__(self) -> _SlowClient:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        return None

    async def health(self) -> dict[str, Any]:
        self.calls.append("health")
        await asyncio.sleep(self.delay)
        return {"name": "nini-service", "version": "9.9"}

    async def info(self) -> dict[str, Any]:
        self.calls.append("info")
        await asyncio.sleep(self.delay)
        return {
            "protocol": PROTOCOL_VERSION,
            "server_id": "srv_slow",
            "workspace": "/w",
            "db_path": "/tmp/nini-slow.db",
        }

    async def list_sessions(self, limit: int = 1) -> list[dict[str, Any]]:
        self.calls.append("sessions")
        await asyncio.sleep(self.delay)
        return []

    async def snapshot(self, session_id: str) -> dict[str, Any]:  # pragma: no cover
        raise AssertionError("no session, so no snapshot")


class _HangingClient(_SlowClient):
    """Fake daemon that never answers (a blackholed host)."""

    async def health(self) -> dict[str, Any]:
        self.calls.append("health")
        await asyncio.sleep(30)
        return {}

    async def info(self) -> dict[str, Any]:
        self.calls.append("info")
        await asyncio.sleep(30)
        return {}


def test_status_probes_run_in_parallel(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    """health ∥ info(+last_seq) ∥ relay: ≈ the slowest probe, not the sum."""

    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    client = _SlowClient()
    monkeypatch.setattr(status_cmd, "client_for", lambda cfg, **kw: client)

    async def slow_relay(cfg: Config, **kwargs: Any) -> dict[str, Any]:
        client.calls.append("relay")
        await asyncio.sleep(_DELAY)
        return {"enabled": False}

    monkeypatch.setattr(relay_api, "get_status", slow_relay)

    start = time.perf_counter()
    code = asyncio.run(status_cmd._status(Config(service_url="http://svc.test")))
    elapsed = time.perf_counter() - start

    assert code == 0
    # Serial would be health + (info + sessions) + relay = 4 × 0.3 = 1.2 s; the
    # parallel run is bounded by its slowest probe (info + last seq = 0.6 s).
    assert elapsed < 3 * _DELAY, f"probes did not overlap: {elapsed:.2f}s"
    assert elapsed >= 2 * _DELAY * 0.95, f"probes did not all run: {elapsed:.2f}s"
    assert sorted(client.calls) == ["health", "info", "relay", "sessions"]


def test_status_offline_is_bounded(monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> None:
    """A blackholed daemon costs one ``PROBE_TIMEOUT``, never the 30 s default."""

    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NO_COLOR", "1")
    client = _HangingClient()
    monkeypatch.setattr(status_cmd, "client_for", lambda cfg, **kw: client)

    async def hang(cfg: Config, **kwargs: Any) -> dict[str, Any]:
        await asyncio.sleep(30)
        return {}

    monkeypatch.setattr(relay_api, "get_status", hang)

    start = time.perf_counter()
    code = asyncio.run(status_cmd._status(Config(service_url="http://svc.test")))
    elapsed = time.perf_counter() - start

    assert code == 1
    assert elapsed < status_cmd.PROBE_TIMEOUT + 1.0, f"{elapsed:.2f}s > one probe cap"
    assert elapsed < 5.0  # the documented ceiling for an offline `nini status`


def test_status_probe_timeout_is_a_connection_error() -> None:
    """A missed deadline renders through the same "cannot connect" path as a refusal."""

    async def never() -> None:
        await asyncio.sleep(30)

    with pytest.raises(status_cmd.ProbeTimeout) as excinfo:
        asyncio.run(status_cmd._probe(never(), timeout=0.01))

    from nini_client import NiniConnectionError

    assert isinstance(excinfo.value, NiniConnectionError)
    assert "0.01" in str(excinfo.value)


# ------------------------------------------------------------------ progress
class _TtyStream(io.StringIO):
    def isatty(self) -> bool:
        return True


def test_progress_line_goes_to_a_tty_stderr() -> None:
    stream = _TtyStream()
    waiting = progress.Connecting(delay=0.01, stream=stream, enabled=True).start()
    time.sleep(0.1)
    waiting.stop()

    assert waiting.fired is True
    assert stream.getvalue() == t("cli.progress.connecting") + "\n"


def test_progress_line_is_cancelled_when_the_command_is_fast() -> None:
    stream = _TtyStream()
    waiting = progress.Connecting(delay=0.2, stream=stream, enabled=True).start()
    waiting.stop()
    time.sleep(0.25)  # past the deadline: a cancelled timer must stay silent

    assert waiting.fired is False
    assert stream.getvalue() == ""


def test_progress_is_skipped_for_json_and_non_tty(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(progress.ENV_OFF, raising=False)
    assert progress.wanted(_TtyStream(), argv=["status"]) is True
    assert progress.wanted(_TtyStream(), argv=["run", "--json", "hi"]) is False
    assert progress.wanted(io.StringIO(), argv=["status"]) is False
    monkeypatch.setenv(progress.ENV_OFF, "1")
    assert progress.wanted(_TtyStream(), argv=["status"]) is False
