"""``nini agent``: preset blocks, byte-preserving edits, and the doctor gate."""

from __future__ import annotations

import json
import os
import re
import stat
import sys
import tomllib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pytest
from nini_adapter.agents_config import list_presets, opencode_preset
from nini_cli.app import app
from nini_cli.commands import agent_cmd
from typer.testing import CliRunner

runner = CliRunner()


def env_for(tmp_path: Path, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def output(result) -> str:
    """stdout + stderr: Typer writes errors to stderr, assertions need both."""
    return result.output + (result.stderr or "")


def workbuddy_app(tmp_path: Path) -> Path:
    app_dir = tmp_path / "WorkBuddy.app"
    product = app_dir / "Contents/Resources/app.asar.unpacked/cli/product.json"
    product.parent.mkdir(parents=True)
    product.write_text('{"productName": "WorkBuddy", "endpoint": "https://www.workbuddy.cn"}')
    return app_dir


def add_workbuddy(tmp_path: Path, *extra: str):
    return runner.invoke(
        app,
        ["agent", "add", "workbuddy", "--cwd", str(tmp_path), *extra],
        env=env_for(tmp_path),
    )


def load_config(tmp_path: Path) -> dict:
    return tomllib.loads((tmp_path / "config.toml").read_text(encoding="utf-8"))


def agent_block(tmp_path: Path, agent_id: str) -> dict:
    agents = load_config(tmp_path)["runtime"]["agents"]
    return next(row for row in agents if row["id"] == agent_id)


def _fake_script(tmp_path: Path, name: str) -> Path:
    binary = tmp_path / "bin" / name
    binary.parent.mkdir(exist_ok=True)
    binary.write_text("#!/bin/sh\nexit 0\n")
    binary.chmod(0o755)
    return binary


def fake_opencode(tmp_path: Path) -> Path:
    return _fake_script(tmp_path, "opencode")


def fake_opencode_http(tmp_path: Path) -> Path:
    return _fake_script(tmp_path, "nini-opencode-http")


def patch_opencode(monkeypatch, tmp_path: Path) -> tuple[Path, Path]:
    """Fake both binaries the OpenCode preset needs and route ``which`` to them."""
    binary = fake_opencode(tmp_path)
    http = fake_opencode_http(tmp_path)
    found = {"opencode": str(binary), "nini-opencode-http": str(http)}
    real_which = agent_cmd.shutil.which
    monkeypatch.setattr(agent_cmd.shutil, "which", lambda name: found.get(name) or real_which(name))
    return binary, http


def test_add_workbuddy_writes_a_parsable_block(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKBUDDY_APP", str(workbuddy_app(tmp_path)))
    result = add_workbuddy(tmp_path)
    assert result.exit_code == 0, output(result)
    assert "nini restart" in output(result)

    config = load_config(tmp_path)
    assert config["runtime"]["kind"] == "adapter"
    assert config["runtime"]["default"] == "nini"
    core = next(row for row in config["runtime"]["agents"] if row["id"] == "nini")
    assert core["transport"] == "core"
    block = agent_block(tmp_path, "workbuddy")
    assert block["name"] == "WorkBuddy"
    assert block["cwd"] == str(tmp_path)
    assert block["handshake_timeout"] == 60
    assert block["request_timeout"] == 180
    command = block["command"]
    assert Path(command[0]).name == "nini-acp-bridge"
    assert command[1] == "--acp-command"
    assert command[2].endswith(" --acp")
    assert command[3:5] == ["--acp-auth", "internal"]
    assert command[5:7] == ["--acp-auth-timeout", "1800"]


def test_wrapper_is_copied_to_bin_not_cli_bin(tmp_path: Path, monkeypatch) -> None:
    app_dir = workbuddy_app(tmp_path)
    monkeypatch.setenv("WORKBUDDY_APP", str(app_dir))
    assert add_workbuddy(tmp_path).exit_code == 0

    wrapper = tmp_path / "bin" / "workbuddy-cli.sh"
    assert wrapper.is_file()
    assert stat.S_IMODE(wrapper.stat().st_mode) == 0o755
    assert wrapper.read_text(encoding="utf-8").startswith("#!/usr/bin/env bash")
    product = app_dir / "Contents/Resources/app.asar.unpacked/cli/product.json"
    assert f"WORKBUDDY_PRODUCT_JSON:-{product}" in wrapper.read_text(encoding="utf-8")
    # `cli/bin` is rebuilt by install-cli.sh, so nothing may be placed there.
    assert not (tmp_path / "cli" / "bin" / "workbuddy-cli.sh").exists()


def test_missing_workbuddy_app_fails_without_writing(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKBUDDY_APP", str(tmp_path / "Nowhere.app"))
    result = add_workbuddy(tmp_path)
    assert result.exit_code == 1
    assert "workbuddy_not_found" in output(result)
    assert not (tmp_path / "config.toml").exists()
    assert not (tmp_path / "bin" / "workbuddy-cli.sh").exists()


def test_add_opencode_requires_the_binary(tmp_path: Path, monkeypatch) -> None:
    real_which = agent_cmd.shutil.which
    monkeypatch.setattr(
        agent_cmd.shutil,
        "which",
        lambda name: None if name == "opencode" else real_which(name),
    )
    result = runner.invoke(app, ["agent", "add", "opencode"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert "missing_binary" in output(result)
    assert "opencode.ai" in output(result)
    assert not (tmp_path / "config.toml").exists()


def test_add_opencode_passes_the_model(tmp_path: Path, monkeypatch) -> None:
    _, http = patch_opencode(monkeypatch, tmp_path)
    result = runner.invoke(
        app,
        ["agent", "add", "opencode", "--model", "a/b", "--cwd", str(tmp_path)],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)
    command = agent_block(tmp_path, "opencode")["command"]
    # OpenCode's default preset is the HTTP/SSE adapter, not the ACP bridge.
    assert Path(command[0]) == http
    assert command[1:3] == ["--workspace", str(tmp_path.resolve())]
    assert command[3:5] == ["--model", "a/b"]
    assert "--acp-command" not in command


def test_opencode_preset_is_the_http_adapter(tmp_path: Path, monkeypatch) -> None:
    """User decision 2026-12-12: OpenCode defaults to HTTP/SSE, not ACP."""
    _, http = patch_opencode(monkeypatch, tmp_path)
    preset = opencode_preset(cwd=str(tmp_path))
    assert preset.id == "opencode"
    assert preset.command == [str(http), "--workspace", str(tmp_path)]
    assert "--acp-command" not in preset.command


def test_add_opencode_auto_approve_writes_the_flag(tmp_path: Path, monkeypatch) -> None:
    """T1241: `nini agent add opencode --auto-approve` writes the opt-in flag."""
    _, http = patch_opencode(monkeypatch, tmp_path)
    default = runner.invoke(
        app, ["agent", "add", "opencode", "--cwd", str(tmp_path)], env=env_for(tmp_path)
    )
    assert default.exit_code == 0, output(default)
    assert "--auto-approve" not in agent_block(tmp_path, "opencode")["command"]

    opted = runner.invoke(
        app,
        ["agent", "add", "opencode", "--auto-approve", "--force", "--cwd", str(tmp_path)],
        env=env_for(tmp_path),
    )
    assert opted.exit_code == 0, output(opted)
    command = agent_block(tmp_path, "opencode")["command"]
    assert Path(command[0]) == http
    assert command[1:3] == ["--workspace", str(tmp_path.resolve())]
    assert command[-1] == "--auto-approve"
    assert "--acp-command" not in command


def test_auto_approve_is_rejected_for_other_presets_and_custom_commands(
    tmp_path: Path, monkeypatch
) -> None:
    """T1241: only the opencode HTTP adapter defines `--auto-approve`."""
    monkeypatch.setenv("WORKBUDDY_APP", str(workbuddy_app(tmp_path)))
    workbuddy = runner.invoke(
        app,
        ["agent", "add", "workbuddy", "--auto-approve", "--cwd", str(tmp_path)],
        env=env_for(tmp_path),
    )
    assert workbuddy.exit_code == 2, output(workbuddy)
    assert "--auto-approve" in output(workbuddy)
    assert not (tmp_path / "config.toml").exists()

    custom = runner.invoke(
        app,
        [
            "agent",
            "add",
            "--id",
            "custom1",
            "--command",
            "/bin/echo --acp",
            "--auto-approve",
        ],
        env=env_for(tmp_path),
    )
    assert custom.exit_code == 2, output(custom)
    assert "--auto-approve" in output(custom)
    assert not (tmp_path / "config.toml").exists()


def test_duplicate_id_is_rejected_byte_for_byte(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKBUDDY_APP", str(workbuddy_app(tmp_path)))
    assert add_workbuddy(tmp_path).exit_code == 0
    before = (tmp_path / "config.toml").read_bytes()
    result = add_workbuddy(tmp_path)
    assert result.exit_code == 1
    assert "agent_exists" in output(result)
    assert (tmp_path / "config.toml").read_bytes() == before


def test_force_replaces_only_the_target_block(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKBUDDY_APP", str(workbuddy_app(tmp_path)))
    other = (
        "# keep this comment\n"
        "[runtime]\n"
        'kind = "adapter"\n'
        'default = "other"\n\n'
        "[[runtime.agents]]\n"
        'id = "other"\n'
        'name = "Other"\n'
        'command = ["/bin/echo", "--acp"]\n'
    )
    (tmp_path / "config.toml").write_text(other, encoding="utf-8")
    before_other = other[other.index("[[runtime.agents]]") :]
    assert add_workbuddy(tmp_path).exit_code == 0
    assert "# keep this comment" in (tmp_path / "config.toml").read_text(encoding="utf-8")
    assert before_other in (tmp_path / "config.toml").read_text(encoding="utf-8")

    result = add_workbuddy(tmp_path, "--force")
    assert result.exit_code == 0, output(result)
    text = (tmp_path / "config.toml").read_text(encoding="utf-8")
    assert text.count("[[runtime.agents]]") == 2
    assert text.count('id = "workbuddy"') == 1
    assert "# keep this comment" in text
    assert before_other in text
    assert agent_block(tmp_path, "other")["name"] == "Other"


def test_read_only_config_is_not_modified(tmp_path: Path, monkeypatch) -> None:
    if os.geteuid() == 0:
        pytest.skip("root can write a 0444 file")
    patch_opencode(monkeypatch, tmp_path)
    config = tmp_path / "config.toml"
    original = '[runtime]\nkind = "adapter"\n'
    config.write_text(original, encoding="utf-8")
    config.chmod(0o444)
    result = runner.invoke(app, ["agent", "add", "opencode"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert "config_read_only" in output(result)
    assert config.read_text(encoding="utf-8") == original


def test_append_handles_missing_newline_crlf_and_comments(tmp_path: Path, monkeypatch) -> None:
    patch_opencode(monkeypatch, tmp_path)
    config = tmp_path / "config.toml"
    config.write_bytes(b'# top\r\n[runtime]\r\nkind = "adapter"\r\n# tail')
    result = runner.invoke(app, ["agent", "add", "opencode"], env=env_for(tmp_path))
    assert result.exit_code == 0, output(result)
    raw = config.read_bytes()
    assert b"\r\n" in raw
    assert b"# top" in raw and b"# tail" in raw
    assert tomllib.loads(raw.decode("utf-8"))["runtime"]["agents"][0]["id"] == "opencode"


def test_list_prints_and_serialises_agents(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKBUDDY_APP", str(workbuddy_app(tmp_path)))
    assert add_workbuddy(tmp_path).exit_code == 0

    plain = runner.invoke(app, ["agent", "list"], env=env_for(tmp_path))
    assert plain.exit_code == 0, output(plain)
    assert "workbuddy" in plain.output
    assert "WorkBuddy" in plain.output
    assert "nini-acp-bridge" in plain.output

    result = runner.invoke(app, ["agent", "list", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, output(result)
    payload = json.loads(result.output)
    assert payload["config"] == str(tmp_path / "config.toml")
    assert [row["id"] for row in payload["agents"]] == ["nini", "workbuddy"]
    assert payload["agents"][0]["core"] is True
    assert payload["agents"][1]["core"] is False
    assert payload["agents"][1]["name"] == "WorkBuddy"
    assert Path(payload["agents"][1]["command"][0]).name == "nini-acp-bridge"


def test_remove_keeps_runtime_and_other_agents(tmp_path: Path) -> None:
    config = tmp_path / "config.toml"
    config.write_text(
        "# header\n"
        "[runtime]\n"
        'kind = "adapter"\n'
        'default = "b"\n\n'
        "[[runtime.agents]]\n"
        'id = "a"\n'
        'name = "A"\n'
        'command = ["/bin/echo"]\n\n'
        "[[runtime.agents]]\n"
        'id = "b"\n'
        'name = "B"\n'
        'command = ["/bin/echo"]\n',
        encoding="utf-8",
    )
    result = runner.invoke(app, ["agent", "remove", "a"], env=env_for(tmp_path))
    assert result.exit_code == 0, output(result)
    text = config.read_text(encoding="utf-8")
    assert 'id = "a"' not in text
    assert 'id = "b"' in text
    assert "# header" in text
    data = tomllib.loads(text)
    assert data["runtime"]["kind"] == "adapter"
    assert data["runtime"]["default"] == "b"
    assert [row["id"] for row in data["runtime"]["agents"]] == ["b"]

    missing = runner.invoke(app, ["agent", "remove", "a"], env=env_for(tmp_path))
    assert missing.exit_code == 1
    assert "agent_not_found" in output(missing)


def test_doctor_names_the_unexecutable_segment(tmp_path: Path, monkeypatch) -> None:
    config = tmp_path / "config.toml"
    config.write_text(
        "[runtime]\n"
        'kind = "adapter"\n\n'
        "[[runtime.agents]]\n"
        'id = "broken"\n'
        'command = ["/no/such/nini-acp-bridge", "--acp-command", "/no/such/agent --acp"]\n',
        encoding="utf-8",
    )
    monkeypatch.setattr(agent_cmd, "_probe_daemon", lambda: ("down", set()))
    result = runner.invoke(app, ["agent", "doctor"], env=env_for(tmp_path))
    assert result.exit_code == 1
    text = output(result)
    assert "broken" in text
    assert "/no/such/nini-acp-bridge" in text
    assert "/no/such/agent" in text
    assert "不可执行" in text


def test_doctor_accepts_an_agent_the_daemon_lists(tmp_path: Path, monkeypatch) -> None:
    config = tmp_path / "config.toml"
    config.write_text(
        "[runtime]\n"
        'kind = "adapter"\n\n'
        "[[runtime.agents]]\n"
        'id = "workbuddy"\n'
        f'command = ["{sys.executable}", "--acp-command", "/bin/sh -c true"]\n',
        encoding="utf-8",
    )

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server API
            if self.path == "/api/agents":
                body = json.dumps({"items": [{"id": "workbuddy", "name": "WorkBuddy"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_error(404)

        def log_message(self, *args) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        result = runner.invoke(
            app,
            ["agent", "doctor"],
            env=env_for(tmp_path, NINI_SERVICE_URL=f"http://127.0.0.1:{server.server_port}"),
        )
    finally:
        server.shutdown()
        server.server_close()
    assert result.exit_code == 0, output(result)
    assert "daemon: ok" in output(result)


def _http_agent_config(tmp_path: Path, command: list[str]) -> None:
    """A minimal config with one OpenCode HTTP agent (no core, no daemon)."""
    rendered = ", ".join(f'"{part}"' for part in command)
    (tmp_path / "config.toml").write_text(
        '[runtime]\nkind = "adapter"\n\n'
        "[[runtime.agents]]\n"
        'id = "opencode"\n'
        f"command = [{rendered}]\n",
        encoding="utf-8",
    )


def test_doctor_accepts_the_new_opencode_http_default(tmp_path: Path, monkeypatch) -> None:
    """The preset's output is a *passing* config: no `--acp-command` requirement."""
    patch_opencode(monkeypatch, tmp_path)
    added = runner.invoke(
        app, ["agent", "add", "opencode", "--cwd", str(tmp_path)], env=env_for(tmp_path)
    )
    assert added.exit_code == 0, output(added)
    monkeypatch.setattr(agent_cmd, "_probe_daemon", lambda: ("down", set()))
    monkeypatch.setattr(agent_cmd, "_opencode_service", lambda: "available")

    result = runner.invoke(app, ["agent", "doctor"], env=env_for(tmp_path))

    assert result.exit_code == 0, output(result)
    text = output(result)
    assert "缺少 --acp-command" not in text
    assert "opencode" in text


def test_doctor_flags_a_missing_http_adapter(tmp_path: Path, monkeypatch) -> None:
    _http_agent_config(tmp_path, ["nini-opencode-http", "--workspace", str(tmp_path)])
    opencode = fake_opencode(tmp_path)
    monkeypatch.setattr(
        agent_cmd.shutil,
        "which",
        lambda name: str(opencode) if name == "opencode" else None,
    )
    monkeypatch.setattr(agent_cmd, "_probe_daemon", lambda: ("down", set()))
    monkeypatch.setattr(agent_cmd, "_opencode_service", lambda: "available")

    result = runner.invoke(app, ["agent", "doctor"], env=env_for(tmp_path))

    assert result.exit_code == 1
    assert "重装 nini-cli" in output(result)


def test_doctor_flags_a_missing_opencode_binary(tmp_path: Path, monkeypatch) -> None:
    http = fake_opencode_http(tmp_path)
    _http_agent_config(tmp_path, [str(http), "--workspace", str(tmp_path)])
    real_which = agent_cmd.shutil.which
    monkeypatch.setattr(
        agent_cmd.shutil,
        "which",
        lambda name: None if name == "opencode" else real_which(name),
    )
    monkeypatch.setattr(agent_cmd, "_probe_daemon", lambda: ("down", set()))
    monkeypatch.setattr(agent_cmd, "_opencode_service", lambda: "available")

    result = runner.invoke(app, ["agent", "doctor"], env=env_for(tmp_path))

    assert result.exit_code == 1
    assert "opencode.ai" in output(result)


def test_doctor_warns_but_passes_when_the_opencode_service_is_down(
    tmp_path: Path, monkeypatch
) -> None:
    """The adapter discovers the service at startup: a stopped one is a warning."""
    patch_opencode(monkeypatch, tmp_path)
    added = runner.invoke(
        app, ["agent", "add", "opencode", "--cwd", str(tmp_path)], env=env_for(tmp_path)
    )
    assert added.exit_code == 0, output(added)
    monkeypatch.setattr(agent_cmd, "_probe_daemon", lambda: ("down", set()))
    monkeypatch.setattr(agent_cmd, "_opencode_service", lambda: "missing")

    result = runner.invoke(app, ["agent", "doctor"], env=env_for(tmp_path))

    assert result.exit_code == 0, output(result)
    text = output(result)
    assert "⚠" in text
    assert "opencode serve --service" in text


def test_command_shape_branches_acp_http_and_other() -> None:
    assert (
        agent_cmd._command_shape(["/x/nini-acp-bridge", "--acp-command", "opencode acp"]) == "acp"
    )
    assert (
        agent_cmd._command_shape(["/x/nini-opencode-http", "--workspace", "/tmp"])
        == "opencode_http"
    )
    # No `--acp-command` but a workspace flag: the HTTP adapter, by name only.
    assert (
        agent_cmd._command_shape(["/x/renamed-adapter", "--workspace", "/tmp"]) == "opencode_http"
    )
    assert agent_cmd._command_shape(["/bin/echo"]) == "other"
    assert agent_cmd._command_shape([]) == "other"


def test_custom_agent_flags_build_the_bridge_command(tmp_path: Path) -> None:
    result = runner.invoke(
        app,
        [
            "agent",
            "add",
            "--id",
            "custom",
            "--name",
            "Custom",
            "--command",
            "my-agent --acp",
            "--acp-auth",
            "internal",
            "--model",
            "m1",
            "--cwd",
            str(tmp_path),
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)
    block = agent_block(tmp_path, "custom")
    assert block["name"] == "Custom"
    assert block["command"][1:3] == ["--acp-command", "my-agent --acp"]
    assert block["command"][3:7] == ["--acp-auth", "internal", "--model", "m1"]
    assert block["cwd"] == str(tmp_path)


def test_add_without_preset_or_id_is_a_usage_error(tmp_path: Path) -> None:
    result = runner.invoke(app, ["agent", "add"], env=env_for(tmp_path))
    assert result.exit_code == 2
    assert "usage" in output(result)
    assert not (tmp_path / "config.toml").exists()


def test_remove_strips_only_the_block_lines(tmp_path: Path) -> None:
    """A block in the middle of the file leaves the surrounding bytes alone."""
    original = (
        "[runtime]\n"
        'kind = "adapter"\n'
        'default = "middle"\n\n'
        "[[runtime.agents]]\n"
        'id = "middle"\n'
        'command = ["/bin/echo"]\n\n'
        "# after\n"
    )
    path = tmp_path / "config.toml"
    path.write_text(original, encoding="utf-8")
    result = runner.invoke(app, ["agent", "remove", "middle"], env=env_for(tmp_path))
    assert result.exit_code == 0, output(result)
    text = path.read_text(encoding="utf-8")
    assert text == '[runtime]\nkind = "adapter"\ndefault = "middle"\n\n\n# after\n'
    assert re.search(r"id = \"middle\"", text) is None


def test_agents_config_module_is_the_only_writer() -> None:
    """The CLI must not grow a second config writer (desktop shares the first)."""
    source = Path(agent_cmd.__file__).read_text(encoding="utf-8")
    assert "config_path.write_text" not in source
    assert "write_text" not in source
    assert "os.replace" not in source
    assert "add_agent(" in source and "remove_agent(" in source


def test_presets_report_missing_workbuddy_with_a_fix(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKBUDDY_APP", str(tmp_path / "Nowhere.app"))
    cards = list_presets(tmp_path)
    workbuddy = next(card for card in cards if card["id"] == "workbuddy")
    assert workbuddy["available"] is False
    assert workbuddy["how_to_fix"]
    assert "workbuddy.cn" in workbuddy["how_to_fix"]
    assert "Nowhere.app" in workbuddy["detail"]


def test_core_is_listed_first_and_marked(tmp_path: Path) -> None:
    result = runner.invoke(
        app,
        ["agent", "add", "--id", "acp", "--command", "/bin/echo --acp"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, output(result)

    listing = runner.invoke(app, ["agent", "list"], env=env_for(tmp_path))
    assert listing.exit_code == 0, output(listing)
    lines = [line for line in listing.output.splitlines() if line.strip()]
    core_row = next(line for line in lines if line.startswith("nini"))
    acp_row = next(line for line in lines if line.startswith("acp"))
    assert lines.index(core_row) < lines.index(acp_row)
    assert "主引擎" in core_row

    data = runner.invoke(app, ["agent", "list", "--json"], env=env_for(tmp_path))
    payload = json.loads(data.output)
    assert payload["agents"][0]["id"] == "nini"
    assert payload["agents"][0]["core"] is True
    assert payload["agents"][1]["id"] == "acp"
    assert payload["agents"][1]["core"] is False


def test_adding_core_is_refused(tmp_path: Path) -> None:
    result = runner.invoke(
        app,
        ["agent", "add", "--id", "nini", "--command", "x"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 1
    assert "core_agent_reserved" in output(result)
    assert not (tmp_path / "config.toml").exists()
