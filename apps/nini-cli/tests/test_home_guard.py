"""Nested legacy home: ``nini serve`` refuses, ``nini status`` says it out loud.

Incident 2026-12-29: the desktop shell started the daemon with
``NINI_HOME=~/.nini/workspaces/default`` while the real database lived in
``~/.nini/workspaces/default/workspaces/default/nini.db``. The start silently
created an empty database (new ``server_id``), so every session and the desktop
cache looked like it had vanished.

The guard is narrow on purpose, and these tests pin both sides of it:

* refuse only when the outer database is missing/empty **and** a nested
  ``workspaces/<name>/nini.db`` still has sessions;
* never refuse a first install, a normal database with sessions, or a *sibling*
  database (``home.parent/nini.db`` — a plain multi-workspace layout);
* ``--allow-nested-home`` / ``NINI_ALLOW_NESTED_HOME=1`` release it.

Everything runs against a temporary ``HOME`` + ``NINI_HOME``; the real
``~/.nini`` is never read.
"""

from __future__ import annotations

import asyncio
import sqlite3
from pathlib import Path
from typing import Any

import pytest
import typer
from nini_cli import projects
from nini_cli.commands import serve as serve_cmd
from nini_cli.commands import status as status_cmd
from nini_cli.config import Config
from nini_protocol import PROTOCOL_VERSION

# ------------------------------------------------------------------ fixtures


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """``HOME`` and ``NINI_HOME`` redirected, so no real home is ever touched."""
    user = tmp_path / "user"
    user.mkdir()
    home = tmp_path / "host"
    home.mkdir()
    monkeypatch.setenv("HOME", str(user))
    monkeypatch.setenv("NINI_HOME", str(home))
    for name in (
        "NINI_SERVICE_URL",
        "NINI_PROJECTS",
        "NINI_TOKEN",
        "NINI_ALLOW_NESTED_HOME",
        "NINI_AUTO_START",
        "NINI_NO_AUTO_START",
    ):
        monkeypatch.delenv(name, raising=False)
    return home


@pytest.fixture
def no_spawn(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """Capture (never run) the daemon argv, and keep host/port probes local."""
    calls: list[list[str]] = []

    class Done:
        returncode = 0

    def fake_run(argv: list[str], **kwargs: Any) -> Done:
        calls.append(argv)
        return Done()

    monkeypatch.setattr(serve_cmd.subprocess, "run", fake_run)
    monkeypatch.setattr(serve_cmd, "_port_in_use", lambda host, port, **kw: False)
    monkeypatch.setattr(serve_cmd, "_wait_healthy", lambda host, port: True)
    return calls


def _db(path: Path, sessions: int) -> Path:
    """A minimal database with ``sessions`` rows (what ``db_sessions`` counts)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(path)
    try:
        connection.execute("create table if not exists sessions (id text primary key)")
        connection.execute("delete from sessions")
        connection.executemany(
            "insert into sessions (id) values (?)", [(f"ses_{index}",) for index in range(sessions)]
        )
        connection.commit()
    finally:
        connection.close()
    return path


def _nested_layout(home: Path, *, sessions: int = 3) -> Path:
    """The incident shape: ``home`` empty, ``home/workspaces/default`` holding data."""
    return _db(home / "workspaces" / "default" / "nini.db", sessions)


# ------------------------------------------------------------- the pure rule


def test_conflict_requires_a_nested_database_with_sessions(_isolated_home: Path) -> None:
    home = _isolated_home
    assert projects.nested_home_conflict(home) is None  # empty outer home, no nesting

    nested = _nested_layout(home, sessions=0)
    assert projects.nested_home_conflict(home) is None  # nested db that is empty too

    _db(nested, 3)
    conflict = projects.nested_home_conflict(home)
    assert conflict is not None
    assert conflict.home == home
    assert conflict.sessions is None
    assert conflict.nested == ((nested, 3),)
    assert conflict.start_home == nested.parent


def test_a_sibling_database_is_never_a_conflict(_isolated_home: Path) -> None:
    """``home.parent/nini.db`` is a normal workspace next door, not nesting."""
    _db(_isolated_home.parent / "nini.db", 11)
    assert projects.nested_home_conflict(_isolated_home) is None


# ------------------------------------------------------------------- serve


def test_serve_refuses_a_nested_legacy_home(
    _isolated_home: Path,
    no_spawn: list[list[str]],
    capsys: pytest.CaptureFixture[str],
) -> None:
    nested = _nested_layout(_isolated_home, sessions=3)

    with pytest.raises(typer.Exit) as info:
        serve_cmd.serve()

    assert info.value.exit_code == 1
    assert no_spawn == []  # nothing was spawned: no empty database was created
    stderr = capsys.readouterr().err
    assert str(nested) in stderr  # the nested database is named …
    assert "NINI_HOME=" in stderr  # … with the directory that serves it
    assert "--allow-nested-home" in stderr  # … and the explicit release

    conflict = projects.nested_home_conflict(_isolated_home)
    assert conflict is not None and conflict.start_home == nested.parent
    assert str(conflict.start_home) in stderr


def test_serve_refuses_a_zero_session_outer_database_too(
    _isolated_home: Path, no_spawn: list[list[str]]
) -> None:
    _db(_isolated_home / "nini.db", 0)
    _nested_layout(_isolated_home, sessions=2)

    with pytest.raises(typer.Exit) as info:
        serve_cmd.serve()

    assert info.value.exit_code == 1
    assert no_spawn == []


def test_allow_nested_home_flag_releases_the_guard(
    _isolated_home: Path, no_spawn: list[list[str]]
) -> None:
    _nested_layout(_isolated_home)

    with pytest.raises(typer.Exit) as info:
        serve_cmd.serve(allow_nested_home=True)

    assert info.value.exit_code == 0
    assert no_spawn and any("nini_service" in part for part in no_spawn[0])


def test_allow_nested_home_env_releases_the_guard(
    _isolated_home: Path, no_spawn: list[list[str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    _nested_layout(_isolated_home)
    monkeypatch.setenv("NINI_ALLOW_NESTED_HOME", "1")

    with pytest.raises(typer.Exit) as info:
        serve_cmd.serve()

    assert info.value.exit_code == 0
    assert no_spawn


def test_first_install_without_any_database_starts(
    _isolated_home: Path, no_spawn: list[list[str]]
) -> None:
    with pytest.raises(typer.Exit) as info:
        serve_cmd.serve()

    assert info.value.exit_code == 0
    assert no_spawn


def test_a_database_with_sessions_starts_normally(
    _isolated_home: Path, no_spawn: list[list[str]]
) -> None:
    _db(_isolated_home / "nini.db", 5)
    _nested_layout(_isolated_home, sessions=3)  # even with a nested copy around

    with pytest.raises(typer.Exit) as info:
        serve_cmd.serve()

    assert info.value.exit_code == 0
    assert no_spawn


# ------------------------------------------------------------------ status


class _FakeClient:
    """The two calls ``status`` makes, without a daemon."""

    async def __aenter__(self) -> _FakeClient:
        return self

    async def __aexit__(self, *exc: object) -> bool:
        return False

    async def health(self) -> dict[str, Any]:
        return {"name": "nini-service", "version": "9.9.9"}

    async def info(self) -> dict[str, Any]:
        return {"protocol": PROTOCOL_VERSION, "server_id": "srv-1", "workspace": "/w"}

    async def list_sessions(self, limit: int = 1) -> list[Any]:
        return []


def _run_status(monkeypatch: pytest.MonkeyPatch) -> int:
    async def fake_status(_cfg: Config) -> dict[str, Any] | None:
        return None

    monkeypatch.setattr(status_cmd, "client_for", lambda cfg, timeout=30.0: _FakeClient())
    monkeypatch.setattr(status_cmd.relay_api, "get_status", fake_status)
    return asyncio.run(status_cmd._status(Config()))


def _row(lines: list[str], key: str) -> str | None:
    for line in lines:
        if line.startswith(f"{key} "):
            return line
    return None


def test_status_shows_home_and_the_session_count(
    _isolated_home: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _db(_isolated_home / "nini.db", 7)

    assert _run_status(monkeypatch) == 0
    lines = capsys.readouterr().out.splitlines()

    home_row = _row(lines, "home")
    assert home_row is not None and str(_isolated_home) in home_row
    db_row = _row(lines, "db")
    assert db_row is not None and str(_isolated_home / "nini.db") in db_row
    assert "7" in db_row and ("个会话" in db_row or "sessions" in db_row)
    assert _row(lines, "warning") is None


def test_status_warns_about_the_nested_legacy_home(
    _isolated_home: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    nested = _nested_layout(_isolated_home, sessions=4)

    assert _run_status(monkeypatch) == 0
    lines = capsys.readouterr().out.splitlines()

    warning = _row(lines, "warning")
    assert warning is not None
    assert str(nested) in warning and "4" in warning
    db_row = _row(lines, "db")
    assert db_row is not None and "missing" in db_row
