from nini_cli.app import app
from typer.testing import CliRunner

runner = CliRunner()


def test_version() -> None:
    result = runner.invoke(app, ["--version"])
    assert result.exit_code == 0
    assert result.stdout.strip() == "0.1.0"


def test_status_stub() -> None:
    result = runner.invoke(app, ["status"])
    assert result.exit_code == 0
    assert "service not implemented yet" in result.stdout


def test_module_entrypoint_version() -> None:
    import subprocess
    import sys

    result = subprocess.run(
        [sys.executable, "-m", "nini_cli", "--version"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert result.stdout.strip() == "0.1.0"
