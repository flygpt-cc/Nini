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
