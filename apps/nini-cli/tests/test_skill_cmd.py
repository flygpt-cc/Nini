"""``nini skill`` engineering toolchain: list / validate / new / init."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from nini_cli.app import app
from typer.testing import CliRunner

runner = CliRunner()


def env_for(tmp_path: Path, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path / "home"),
        "NO_COLOR": "1",
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def output(result) -> str:
    return result.output + (result.stderr or "")


def write_skill_file(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def skill_text(
    name: str,
    *,
    description: str = "demo skill",
    permission: str = "ask",
    body: str = "Body.",
) -> str:
    return (
        "---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        "triggers: [demo]\n"
        f"permission: {permission}\n"
        "---\n"
        f"{body}\n"
    )


def test_new_creates_a_project_skill_scaffold(tmp_path: Path) -> None:
    project = tmp_path / "project"
    result = runner.invoke(
        app,
        [
            "skill",
            "new",
            "release-notes",
            "--description",
            "Turn git log into notes",
            "--permission",
            "allow",
            "--root",
            str(project),
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)
    path = project / ".nini" / "skills" / "release-notes" / "SKILL.md"
    assert path.is_file()
    text = path.read_text(encoding="utf-8")
    assert "name: release-notes" in text
    assert "description: Turn git log into notes" in text
    assert "permission: allow" in text
    assert "triggers:" in text
    # The scaffold must validate as-is.
    validated = runner.invoke(
        app,
        ["skill", "validate", str(project / ".nini" / "skills")],
        env=env_for(tmp_path),
    )
    assert validated.exit_code == 0, output(validated)


def test_init_is_an_alias_for_new(tmp_path: Path) -> None:
    project = tmp_path / "project"
    result = runner.invoke(
        app,
        ["skill", "init", "demo", "--root", str(project)],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)
    assert (project / ".nini" / "skills" / "demo" / "SKILL.md").is_file()


def test_new_refuses_to_overwrite_without_force(tmp_path: Path) -> None:
    project = tmp_path / "project"
    result = runner.invoke(
        app, ["skill", "new", "demo", "--root", str(project)], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, output(result)
    path = project / ".nini" / "skills" / "demo" / "SKILL.md"
    before = path.read_text(encoding="utf-8")
    again = runner.invoke(
        app,
        ["skill", "new", "demo", "--description", "changed", "--root", str(project)],
        env=env_for(tmp_path),
    )
    assert again.exit_code != 0
    assert "skill_exists" in output(again)
    assert path.read_text(encoding="utf-8") == before

    forced = runner.invoke(
        app,
        ["skill", "new", "demo", "--description", "changed", "--root", str(project), "--force"],
        env=env_for(tmp_path),
    )
    assert forced.exit_code == 0, output(forced)
    assert "description: changed" in path.read_text(encoding="utf-8")


@pytest.mark.parametrize("name", ["../escape", "bad/name", "..", "", "bad name"])
def test_new_rejects_unsafe_names(tmp_path: Path, name: str) -> None:
    project = tmp_path / "project"
    result = runner.invoke(
        app,
        ["skill", "new", name, "--root", str(project)],
        env=env_for(tmp_path),
    )
    assert result.exit_code != 0
    assert "invalid_name" in output(result)
    assert not (tmp_path / "escape").exists()
    assert not (project / "bad").exists()


def test_new_rejects_invalid_permission(tmp_path: Path) -> None:
    project = tmp_path / "project"
    result = runner.invoke(
        app,
        ["skill", "new", "demo", "--permission", "maybe", "--root", str(project)],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 2
    assert "invalid_permission" in output(result)
    assert not (project / ".nini" / "skills" / "demo" / "SKILL.md").exists()


def test_list_shows_project_and_global_sources_with_permission(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    project = tmp_path / "project"
    write_skill_file(
        home / "skills" / "global-one" / "SKILL.md",
        skill_text("global-one", permission="ask"),
    )
    write_skill_file(
        project / ".nini" / "skills" / "local-one" / "SKILL.md",
        skill_text("local-one", permission="allow"),
    )
    result = runner.invoke(
        app,
        ["skill", "list", "--project", str(project), "--json"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)
    payload = json.loads(result.stdout)
    rows = {row["name"]: row for row in payload["items"]}
    assert set(rows) == {"global-one", "local-one"}
    assert rows["local-one"]["source"] == "project"
    assert rows["local-one"]["permission"] == "allow"
    assert rows["local-one"]["path"].endswith("SKILL.md")
    assert rows["global-one"]["source"] == "nini"
    assert rows["global-one"]["permission"] == "ask"

    human = runner.invoke(
        app,
        ["skill", "list", "--project", str(project)],
        env=env_for(tmp_path),
    )
    assert human.exit_code == 0, output(human)
    assert "local-one" in human.stdout and "global-one" in human.stdout
    assert "project" in human.stdout and "nini" in human.stdout


def test_list_tolerates_missing_directories(tmp_path: Path) -> None:
    project = tmp_path / "empty-project"
    project.mkdir()
    result = runner.invoke(
        app,
        ["skill", "list", "--project", str(project), "--json"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)
    assert json.loads(result.stdout)["items"] == []


def test_validate_accepts_a_valid_tree(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    write_skill_file(root / "good" / "SKILL.md", skill_text("good", permission="deny"))
    result = runner.invoke(app, ["skill", "validate", str(root)], env=env_for(tmp_path))
    assert result.exit_code == 0, output(result)
    assert "good" in output(result)
    assert "0 error" in output(result).lower() or "ok" in output(result).lower()


def test_validate_rejects_missing_frontmatter_name_description_and_permission(
    tmp_path: Path,
) -> None:
    root = tmp_path / "skills"
    write_skill_file(
        root / "no-frontmatter" / "SKILL.md",
        "# Just markdown\n",
    )
    write_skill_file(
        root / "no-description" / "SKILL.md",
        "---\nname: no-description\n---\nbody\n",
    )
    write_skill_file(
        root / "bad-permission" / "SKILL.md",
        "---\nname: bad-permission\ndescription: d\npermission: sometimes\n---\nbody\n",
    )
    result = runner.invoke(app, ["skill", "validate", str(root)], env=env_for(tmp_path))
    assert result.exit_code != 0
    text = output(result)
    assert "invalid_frontmatter" in text
    assert "missing_description" in text
    assert "invalid_permission" in text


def test_validate_rejects_oversized_body(tmp_path: Path) -> None:
    from nini_core.skills import MAX_SKILL_BYTES

    root = tmp_path / "skills"
    write_skill_file(
        root / "huge" / "SKILL.md",
        skill_text("huge", body="x" * (MAX_SKILL_BYTES + 1)),
    )
    result = runner.invoke(app, ["skill", "validate", str(root)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "body_too_large" in output(result)


def test_validate_rejects_duplicate_names(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    write_skill_file(root / "first" / "SKILL.md", skill_text("same-name"))
    write_skill_file(root / "second" / "SKILL.md", skill_text("same-name"))
    result = runner.invoke(app, ["skill", "validate", str(root)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "duplicate_name" in output(result)


def test_validate_rejects_symlink_escaping_the_root(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    root.mkdir(parents=True)
    outside = tmp_path / "outside"
    write_skill_file(outside / "SKILL.md", skill_text("escaped"))
    link = root / "escaped"
    try:
        os.symlink(outside, link)
    except OSError:
        pytest.skip("symlink not supported on this filesystem")
    result = runner.invoke(app, ["skill", "validate", str(root)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "path_unsafe" in output(result)


def test_validate_missing_path_fails(tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["skill", "validate", str(tmp_path / "nowhere")], env=env_for(tmp_path)
    )
    assert result.exit_code != 0
    assert "path_not_found" in output(result)
