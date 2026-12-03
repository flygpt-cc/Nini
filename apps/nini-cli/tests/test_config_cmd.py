"""``nini config``: show the effective relay and set ``relay.url``.

The relay is on by default (`wss://relay.flygpt.cc`); these tests cover the two
documented escapes (self-hosted URL, off) and the reset back to the default.
"""

from __future__ import annotations

import json
import stat
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.i18n import t
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"


def env_for(tmp_path: Path, base: str = BASE, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": base,
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def machine(tmp_path: Path) -> dict:
    return json.loads((tmp_path / "machine.json").read_text(encoding="utf-8"))


def test_show_reports_the_service_relay(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/relay/status").mock(
        return_value=httpx.Response(
            200,
            json={
                "enabled": True,
                "connected": True,
                "relay_url": "wss://relay.flygpt.cc/v1/agent",
                "machine_id": "mac-1",
                "paired_clients": 0,
                "source": "default",
                "default_url": True,
            },
        )
    )
    result = runner.invoke(app, ["config", "show"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "wss://relay.flygpt.cc/v1/agent (default)" in result.stdout
    assert "mac-1" in result.stdout


def test_show_falls_back_to_the_default_when_the_service_is_down(
    respx_mock, tmp_path: Path
) -> None:
    respx_mock.get(f"{BASE}/api/relay/status").mock(
        side_effect=httpx.ConnectError("nobody home")
    )
    result = runner.invoke(app, ["config", "show"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "wss://relay.flygpt.cc (default)" in result.stdout


def test_set_relay_url_writes_machine_json(tmp_path: Path) -> None:
    (tmp_path / "machine.json").write_text(
        json.dumps({"machine_id": "mac-1", "machine_key": "k" * 43}), encoding="utf-8"
    )
    result = runner.invoke(
        app,
        ["config", "set", "relay.url", "wss://my.relay.example"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    stored = machine(tmp_path)
    assert stored["relay_url"] == "wss://my.relay.example"
    assert stored["machine_id"] == "mac-1", "identity must survive"
    assert stored["machine_key"] == "k" * 43
    assert stat.S_IMODE((tmp_path / "machine.json").stat().st_mode) == 0o600


def test_set_relay_url_off_pins_null(tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["config", "set", "relay.url", "off"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert machine(tmp_path)["relay_url"] is None


def test_set_relay_url_default_removes_the_pin(tmp_path: Path) -> None:
    (tmp_path / "machine.json").write_text(
        json.dumps(
            {
                "machine_id": "mac-1",
                "machine_key": "k" * 43,
                "relay_url": "wss://my.relay.example",
            }
        ),
        encoding="utf-8",
    )
    result = runner.invoke(
        app, ["config", "set", "relay.url", "default"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    stored = machine(tmp_path)
    assert "relay_url" not in stored, "the official URL must never be pinned"
    assert stored["machine_id"] == "mac-1"


def test_set_rejects_an_unknown_key(tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["config", "set", "relay.port", "1"], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.config.unknownKey", key="relay.port", allowed="relay.url") in (
        result.stdout + result.stderr
    )


def test_set_rejects_a_non_websocket_url(tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["config", "set", "relay.url", "https://nope"], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert not (tmp_path / "machine.json").exists()
