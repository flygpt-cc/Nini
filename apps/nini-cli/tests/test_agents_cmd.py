"""``nini agents``: AGENTS.md scaffold (init) and validation (validate)."""

from __future__ import annotations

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


def test_init_creates_agents_template(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    result = runner.invoke(app, ["agents", "init", "--root", str(project)], env=env_for(tmp_path))
    assert result.exit_code == 0, output(result)
    path = project / "AGENTS.md"
    assert path.is_file()
    text = path.read_text(encoding="utf-8")
    assert text.lstrip().startswith("#")
    assert "AGENTS.md" in text
    validated = runner.invoke(app, ["agents", "validate", str(path)], env=env_for(tmp_path))
    assert validated.exit_code == 0, output(validated)


def test_init_refuses_to_overwrite_without_force(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    path = project / "AGENTS.md"
    path.write_text("# My rules\n", encoding="utf-8")
    result = runner.invoke(app, ["agents", "init", "--root", str(project)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "agents_exists" in output(result)
    assert path.read_text(encoding="utf-8") == "# My rules\n"

    forced = runner.invoke(
        app, ["agents", "init", "--root", str(project), "--force"], env=env_for(tmp_path)
    )
    assert forced.exit_code == 0, output(forced)
    assert path.read_text(encoding="utf-8") != "# My rules\n"


def test_init_rejects_symlink_target(tmp_path: Path) -> None:
    project = tmp_path / "project"
    project.mkdir()
    outside = tmp_path / "outside.md"
    outside.write_text("# outside\n", encoding="utf-8")
    try:
        (project / "AGENTS.md").symlink_to(outside)
    except OSError:
        pytest.skip("symlink not supported on this filesystem")
    result = runner.invoke(
        app,
        ["agents", "init", "--root", str(project), "--force"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 2
    assert "path_unsafe" in output(result)
    assert outside.read_text(encoding="utf-8") == "# outside\n"


def test_validate_reports_missing_and_directory(tmp_path: Path) -> None:
    missing = runner.invoke(
        app,
        ["agents", "validate", str(tmp_path / "missing.md")],
        env=env_for(tmp_path),
    )
    assert missing.exit_code != 0
    assert "agents_missing" in output(missing)

    directory = runner.invoke(
        app,
        ["agents", "validate", str(tmp_path)],
        env=env_for(tmp_path),
    )
    assert directory.exit_code != 0
    assert "not_a_file" in output(directory)


def test_validate_rejects_oversized_file(tmp_path: Path) -> None:
    from nini_core.instructions import MAX_FILE_BYTES

    path = tmp_path / "AGENTS.md"
    path.write_text("x" * (MAX_FILE_BYTES + 1), encoding="utf-8")
    result = runner.invoke(app, ["agents", "validate", str(path)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "agents_too_large" in output(result)


def test_validate_rejects_binary_file(tmp_path: Path) -> None:
    path = tmp_path / "AGENTS.md"
    path.write_bytes(b"\xff\xfe not utf8 \x00")
    result = runner.invoke(app, ["agents", "validate", str(path)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "not_utf8" in output(result)


def test_validate_rejects_empty_file(tmp_path: Path) -> None:
    path = tmp_path / "AGENTS.md"
    path.write_text("   \n\n", encoding="utf-8")
    result = runner.invoke(app, ["agents", "validate", str(path)], env=env_for(tmp_path))
    assert result.exit_code != 0
    assert "agents_empty" in output(result)
