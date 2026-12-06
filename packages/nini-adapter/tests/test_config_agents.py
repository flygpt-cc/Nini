"""`[runtime]` → one agent, `[[runtime.agents]]` → several (§25 multi-agent)."""

from __future__ import annotations

from pathlib import Path

import pytest
from nini_adapter.config import default_agent, resolve_agents, resolve_spec
from nini_adapter.errors import AdapterConfigError


def write_config(tmp_path: Path, body: str) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(body, encoding="utf-8")
    return home


SINGLE = """
[runtime]
kind = "adapter"
command = ["my-agent", "--nini-adapter"]
cwd = "/tmp/project"
"""

TWO_AGENTS = """
[runtime]
kind = "adapter"
default = "opencode"

[[runtime.agents]]
id = "opencode"
name = "OpenCode"
command = ["opencode", "acp"]

[[runtime.agents]]
id = "doubao"
name = "Doubao"
command = ["nini-agent-doubao"]
env = { ARK_REGION = "cn-beijing" }
"""


def test_single_runtime_is_one_implicit_profile(tmp_path: Path) -> None:
    """A pre-multi-agent config still resolves, under the id `default`."""
    home = write_config(tmp_path, SINGLE)
    specs = resolve_agents(home=home, environ={})

    assert [spec.id for spec in specs] == ["default"]
    assert specs[0].default is True
    assert specs[0].command == ["my-agent", "--nini-adapter"]
    assert specs[0].cwd == "/tmp/project"
    # `resolve_spec` keeps its old meaning: the default profile.
    assert resolve_spec(home=home, environ={}) == specs[0]


def test_profiles_resolve_in_file_order_and_honour_default(tmp_path: Path) -> None:
    home = write_config(tmp_path, TWO_AGENTS)
    specs = resolve_agents(home=home, environ={})

    assert [spec.id for spec in specs] == ["opencode", "doubao"]
    assert [spec.default for spec in specs] == [True, False]
    assert specs[0].label == "OpenCode"
    assert specs[1].command == ["nini-agent-doubao"]
    assert specs[1].env == {"ARK_REGION": "cn-beijing"}
    assert default_agent(home=home, environ={}) is not None
    assert default_agent(home=home, environ={}).id == "opencode"
    assert resolve_spec(home=home, environ={}).id == "opencode"


def test_default_marker_on_a_profile_is_used_when_section_has_none(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "opencode"
command = ["opencode", "acp"]

[[runtime.agents]]
id = "doubao"
default = true
command = ["nini-agent-doubao"]
""",
    )
    specs = resolve_agents(home=home, environ={})

    assert [(spec.id, spec.default) for spec in specs] == [
        ("opencode", False),
        ("doubao", True),
    ]


def test_first_profile_wins_when_nothing_names_a_default(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "opencode"
command = ["opencode", "acp"]
""",
    )
    assert [spec.default for spec in resolve_agents(home=home, environ={})] == [True]


def test_not_adapter_mode_returns_nothing(tmp_path: Path) -> None:
    home = write_config(tmp_path, '[runtime]\nkind = "stub"\n')
    assert resolve_agents(home=home, environ={}) == []
    assert default_agent(home=home, environ={}) is None
    assert resolve_spec(home=home, environ={}) is None


def test_env_names_override_the_file_for_the_default_profile(tmp_path: Path) -> None:
    home = write_config(tmp_path, SINGLE)
    spec = default_agent(home=home, environ={"NINI_ADAPTER_CMD": "other --flag"})
    assert spec.command == ["other", "--flag"]


def test_duplicate_id_is_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "opencode"
command = ["opencode", "acp"]

[[runtime.agents]]
id = "opencode"
command = ["opencode", "acp"]
""",
    )
    with pytest.raises(AdapterConfigError, match="duplicate agent id 'opencode'"):
        resolve_agents(home=home, environ={})


def test_default_naming_an_unknown_agent_is_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"
default = "cursor"

[[runtime.agents]]
id = "opencode"
command = ["opencode", "acp"]
""",
    )
    with pytest.raises(AdapterConfigError, match="names no configured agent"):
        resolve_agents(home=home, environ={})


def test_profile_without_id_is_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
command = ["opencode", "acp"]
""",
    )
    with pytest.raises(AdapterConfigError, match="has no `id`"):
        resolve_agents(home=home, environ={})


def test_two_defaults_are_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "a"
default = true
command = ["a"]

[[runtime.agents]]
id = "b"
default = true
command = ["b"]
""",
    )
    with pytest.raises(AdapterConfigError, match="more than one profile as default"):
        resolve_agents(home=home, environ={})


def test_profile_still_needs_a_command_or_url(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "opencode"
""",
    )
    with pytest.raises(AdapterConfigError, match="needs either"):
        resolve_agents(home=home, environ={})


CORE_PLUS_EXTERNAL = """
[runtime]
kind = "adapter"
default = "nini"

[[runtime.agents]]
id = "nini"
name = "Nini"
transport = "core"

[[runtime.agents]]
id = "opencode"
name = "OpenCode"
command = ["opencode", "acp"]
"""


def test_core_profile_needs_no_command_and_is_the_default(tmp_path: Path) -> None:
    """`transport = "core"` is the built-in runtime: no process, no socket."""
    home = write_config(tmp_path, CORE_PLUS_EXTERNAL)
    specs = resolve_agents(home=home, environ={})

    assert [spec.id for spec in specs] == ["nini", "opencode"]
    assert [spec.transport for spec in specs] == ["core", "stdio"]
    assert specs[0].command is None and specs[0].url is None
    assert specs[0].label == "Nini"
    assert [spec.default for spec in specs] == [True, False]
    assert default_agent(home=home, environ={}).id == "nini"


def test_core_profile_ignores_the_adapter_env_overrides(tmp_path: Path) -> None:
    """`NINI_ADAPTER_CMD` points at an external build; it must not break core."""
    home = write_config(tmp_path, CORE_PLUS_EXTERNAL)
    specs = resolve_agents(home=home, environ={"NINI_ADAPTER_CMD": "other --flag"})

    core = specs[0]
    assert core.transport == "core"
    assert core.command is None
    # The external profile still sees the shell override.
    assert specs[1].command == ["other", "--flag"]


def test_two_core_profiles_are_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "nini"
name = "Nini"
transport = "core"

[[runtime.agents]]
id = "nini2"
name = "Nini again"
transport = "core"
""",
    )
    with pytest.raises(AdapterConfigError, match='at most one profile may use transport = "core"'):
        resolve_agents(home=home, environ={})


def test_core_with_a_command_is_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "nini"
name = "Nini"
transport = "core"
command = ["nini", "--adapter"]
""",
    )
    with pytest.raises(AdapterConfigError, match="in-process runtime"):
        resolve_agents(home=home, environ={})


def test_core_profile_without_a_name_is_rejected(tmp_path: Path) -> None:
    home = write_config(
        tmp_path,
        """
[runtime]
kind = "adapter"

[[runtime.agents]]
id = "nini"
transport = "core"
""",
    )
    with pytest.raises(AdapterConfigError, match='transport = "core" needs a `name`'):
        resolve_agents(home=home, environ={})
