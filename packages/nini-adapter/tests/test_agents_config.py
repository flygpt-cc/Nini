"""The shared ``[[runtime.agents]]`` writer (CLI + desktop use the same code)."""

from __future__ import annotations

import tomllib
from dataclasses import replace
from pathlib import Path

import pytest
from nini_adapter.agents_config import (
    AgentConfigError,
    AgentPreset,
    add_agent,
    read_agents,
    remove_agent,
    resolve_config_path,
)

PRESET = AgentPreset(
    id="demo",
    name="Demo",
    command=["/bin/echo", "--acp-command", "demo --acp"],
    cwd="/tmp/demo",
)


def test_add_creates_runtime_and_parses(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    add_agent(path, PRESET)
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    assert data["runtime"]["kind"] == "adapter"
    assert data["runtime"]["default"] == "nini"
    rows = read_agents(path)
    assert [row["id"] for row in rows] == ["nini", "demo"]
    assert rows[0]["core"] is True
    assert rows[1]["handshake_timeout"] == 60.0


def test_a_fresh_config_gets_core_and_a_nini_default(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    add_agent(path, PRESET)
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    assert data["runtime"]["default"] == "nini"
    core = next(row for row in data["runtime"]["agents"] if row["id"] == "nini")
    assert core["transport"] == "core"
    assert core["name"] == "Nini"


def test_adding_an_agent_never_changes_an_existing_default(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    original = (
        "[runtime]\n"
        'kind = "adapter"\n'
        'default = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n'
    )
    path.write_text(original, encoding="utf-8")
    add_agent(path, PRESET)
    text = path.read_text(encoding="utf-8")
    assert text.startswith(original)
    assert 'default = "nini"' in text
    assert text.count('default = "nini"') == 1


def test_default_falls_back_only_when_it_points_at_nothing(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text(
        '[runtime]\nkind = "adapter"\ndefault = "ghost"\n',
        encoding="utf-8",
    )
    add_agent(path, PRESET)
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    assert data["runtime"]["default"] == "demo"


def test_existing_id_requires_force_and_keeps_comments(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text('# keep me\n[runtime]\nkind = "adapter"\n', encoding="utf-8")
    add_agent(path, PRESET)
    before = path.read_bytes()
    with pytest.raises(AgentConfigError) as caught:
        add_agent(path, PRESET)
    assert caught.value.code == "agent_exists"
    assert path.read_bytes() == before

    add_agent(path, replace(PRESET, name="Renamed"), force=True)
    text = path.read_text(encoding="utf-8")
    assert "# keep me" in text
    assert text.count('id = "demo"') == 1
    assert read_agents(path)[0]["name"] == "Renamed"


def test_remove_keeps_the_runtime_table(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    add_agent(path, PRESET)
    assert remove_agent(path, "demo") is True
    assert remove_agent(path, "demo") is False
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    assert data["runtime"]["kind"] == "adapter"
    assert [row["id"] for row in data["runtime"]["agents"]] == ["nini"]


def test_resolve_config_path_prefers_the_active_workspace(tmp_path: Path) -> None:
    home = tmp_path / "home"
    workspace = home / "workspaces" / "work" / "config.toml"
    workspace.parent.mkdir(parents=True)
    workspace.write_text("", encoding="utf-8")
    (home / "active").write_text("work\n", encoding="utf-8")
    assert resolve_config_path(home) == workspace
    assert resolve_config_path(home, str(tmp_path / "x.toml")) == tmp_path / "x.toml"


def _fake_binaries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Fake ``opencode`` + ``nini-opencode-http`` and route ``shutil.which``."""
    import shutil

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name in ("opencode", "nini-opencode-http"):
        script = bin_dir / name
        script.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        script.chmod(0o755)
    real_which = shutil.which
    names = {"opencode", "nini-opencode-http"}
    monkeypatch.setattr(
        shutil, "which", lambda name: str(bin_dir / name) if name in names else real_which(name)
    )
    return bin_dir


def test_opencode_preset_uses_the_http_adapter(tmp_path: Path, monkeypatch) -> None:
    """User decision 2026-12-12: HTTP/SSE is OpenCode's default, ACP is not."""
    from nini_adapter.agents_config import opencode_preset

    bin_dir = _fake_binaries(tmp_path, monkeypatch)
    preset = opencode_preset(cwd=str(tmp_path), model="a/b")
    assert preset.command == [
        str(bin_dir / "nini-opencode-http"),
        "--workspace",
        str(tmp_path),
        "--model",
        "a/b",
    ]
    assert "--acp-command" not in preset.command
    assert preset.cwd == str(tmp_path)


def test_opencode_preset_auto_approve_is_opt_in(tmp_path: Path, monkeypatch) -> None:
    """T1241: `--auto-approve` is an explicit opt-in on the opencode preset.

    The default stays ask-by-default (T1210); the flag is the one
    `nini-opencode-http` defines and lands last on the command list, matching
    the service preset path (`POST /api/agents {preset:"opencode", auto_approve:true}`).
    """
    from nini_adapter.agents_config import opencode_preset

    bin_dir = _fake_binaries(tmp_path, monkeypatch)
    default = opencode_preset(cwd=str(tmp_path))
    assert default.command == [
        str(bin_dir / "nini-opencode-http"),
        "--workspace",
        str(tmp_path),
    ]
    assert "--auto-approve" not in default.command

    opted = opencode_preset(cwd=str(tmp_path), model="a/b", auto_approve=True)
    assert opted.command == [
        str(bin_dir / "nini-opencode-http"),
        "--workspace",
        str(tmp_path),
        "--model",
        "a/b",
        "--auto-approve",
    ]
    assert opted.id == "opencode"
    assert opted.cwd == str(tmp_path)


def test_opencode_preset_needs_the_http_adapter(tmp_path: Path, monkeypatch) -> None:
    import nini_adapter.agents_config as agents_config

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    opencode = bin_dir / "opencode"
    opencode.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    opencode.chmod(0o755)
    monkeypatch.setattr(
        agents_config.shutil,
        "which",
        lambda name: str(opencode) if name == "opencode" else None,
    )
    # No sibling next to a (fake) interpreter either.
    monkeypatch.setattr(agents_config.sys, "executable", str(tmp_path / "python"))
    with pytest.raises(AgentConfigError) as caught:
        agents_config.opencode_preset(cwd=str(tmp_path))
    assert caught.value.code == "missing_binary"
    assert "nini-opencode-http" in caught.value.message
    assert "nini-cli" in caught.value.message


def test_list_presets_describes_opencode_as_http(tmp_path: Path, monkeypatch) -> None:
    from nini_adapter.agents_config import list_presets

    _fake_binaries(tmp_path, monkeypatch)
    card = next(c for c in list_presets(tmp_path) if c["id"] == "opencode")
    assert card["available"] is True
    assert "nini-opencode-http" in card["detail"]
    assert "HTTP/SSE" in card["detail"]
    assert card["how_to_fix"] is None
