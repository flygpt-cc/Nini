"""``service.json`` is the authority for the *running* daemon's address.

The bug: ``nini serve --detach --port 4177`` records 4177 in ``service.json``
but ``Config.service_url`` only knew ``config.toml`` / ``NINI_SERVICE_URL`` and
fell back to the 4096 default — so ``status`` probed the wrong port (another
daemon, 401) or hit a closed port on a fresh machine.

These tests pin the precedence (explicit config > service.json > default), the
liveness rule (a dead pid means "not running", not a stale endpoint) and the
shared parser ``nini restart`` now uses.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import httpx
import pytest
from nini_cli import config
from nini_cli.app import app
from nini_cli.commands import restart as restart_mod
from nini_cli.commands import status as status_cmd
from nini_cli.config import (
    DEFAULT_SERVICE_URL,
    load_config,
    service_address_from_record,
    service_url_from_state,
)
from nini_cli.i18n import t
from nini_client import NiniConnectionError
from support import (
    CLI_SESSION as SESSION,
)
from support import (
    mock_relay_status,
    mock_status,
)
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()


def _write_record(home: Path, **fields: object) -> dict[str, object]:
    payload: dict[str, object] = {
        "pid": os.getpid(),  # alive by default
        "host": "127.0.0.1",
        "port": 4517,
        "workspace": "/tmp/ws",
    }
    payload.update(fields)
    (home / "service.json").write_text(json.dumps(payload), encoding="utf-8")
    return payload


def _blank_env(monkeypatch: pytest.MonkeyPatch, home: Path) -> None:
    """An empty install: pinned home, no explicit URL, no project mode."""
    monkeypatch.setenv("NINI_HOME", str(home))
    monkeypatch.delenv("NINI_SERVICE_URL", raising=False)
    monkeypatch.delenv("NINI_URL", raising=False)
    monkeypatch.delenv("NINI_PROJECTS", raising=False)


# --------------------------------------------------------- 1. record as address


def test_config_uses_the_running_daemons_recorded_address(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """No explicit URL + a live ``service.json`` → that address, not 4096."""
    _blank_env(monkeypatch, tmp_path)
    _write_record(tmp_path, host="127.0.0.1", port=4517)

    config = load_config()

    assert config.service_url == "http://127.0.0.1:4517"
    assert config.service_url_explicit is False


def test_wildcard_bind_host_is_dialed_as_loopback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``serve --host 0.0.0.0`` must not be dialed as 0.0.0.0 by a client."""
    _blank_env(monkeypatch, tmp_path)
    _write_record(tmp_path, host="0.0.0.0", port=4520)

    assert load_config().service_url == "http://127.0.0.1:4520"
    assert service_url_from_state(tmp_path) == "http://127.0.0.1:4520"


# --------------------------------------------------- 2. explicit config wins


def test_explicit_service_url_in_the_file_beats_service_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _blank_env(monkeypatch, tmp_path)
    (tmp_path / "config.toml").write_text(
        'service_url = "http://127.0.0.1:5000"\n', encoding="utf-8"
    )
    _write_record(tmp_path, port=4517)

    config = load_config()

    assert config.service_url == "http://127.0.0.1:5000"
    assert config.service_url_explicit is True


# ------------------------------------------------------- 3. env URL wins too


@pytest.mark.parametrize("env_name", ["NINI_SERVICE_URL", "NINI_URL"])
def test_env_service_url_beats_service_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, env_name: str
) -> None:
    _blank_env(monkeypatch, tmp_path)
    monkeypatch.setenv(env_name, "http://remote.example:1234/")
    _write_record(tmp_path, port=4517)

    config = load_config()

    assert config.service_url == "http://remote.example:1234"
    assert config.service_url_explicit is True


# ------------------------------------------------ 4. broken record → default


@pytest.mark.parametrize(
    "payload",
    [
        "this is not json",
        {"host": "127.0.0.1", "port": "4517", "pid": 1},  # string port
        {"host": "127.0.0.1", "port": 0, "pid": 1},  # port out of range
        {"host": None, "port": 4517, "pid": 1},  # bad host
        {"host": "127.0.0.1", "port": True, "pid": 1},  # bool is not a port
    ],
)
def test_broken_service_json_falls_back_without_raising(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, payload: object
) -> None:
    _blank_env(monkeypatch, tmp_path)
    if isinstance(payload, str):
        (tmp_path / "service.json").write_text(payload, encoding="utf-8")
    else:
        (tmp_path / "service.json").write_text(json.dumps(payload), encoding="utf-8")

    config = load_config()

    assert config.service_url == DEFAULT_SERVICE_URL
    assert config.service_url_explicit is False


def test_missing_service_json_falls_back_to_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _blank_env(monkeypatch, tmp_path)

    config = load_config()

    assert config.service_url == DEFAULT_SERVICE_URL
    assert service_url_from_state(tmp_path) is None


# --------------------------------------------------------- 5. dead pid rule


def test_dead_pid_means_not_running_not_a_stale_endpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A record whose pid is gone is "stopped": default address, no dial of it."""
    _blank_env(monkeypatch, tmp_path)
    _write_record(tmp_path, pid=999_999, port=4517)

    assert load_config().service_url == DEFAULT_SERVICE_URL
    assert service_url_from_state(tmp_path) is None

    dialed: list[str] = []

    class _DownClient:  # pragma: no cover - never used on the stopped path
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def health(self):
            raise NiniConnectionError("refused")

    def fake_client_for(cfg, **_kw):
        dialed.append(cfg.service_url)
        return _DownClient()

    async def fake_relay(cfg, **_kw):
        return {"enabled": False}

    monkeypatch.setattr(status_cmd, "client_for", fake_client_for)
    monkeypatch.setattr("nini_cli.relay_api.get_status", fake_relay)
    monkeypatch.setenv("NINI_TOKEN", "tok")
    monkeypatch.setenv("NO_COLOR", "1")

    result = runner.invoke(app, ["status"])
    output = result.stdout + result.stderr

    assert result.exit_code == 1
    # Nothing is dialed — the recorded 4517 is *not* probed, and neither is 4096.
    assert dialed == []
    # The stopped record is named, not silently replaced by the default address.
    assert t("cli.status.stoppedRecord", url="http://127.0.0.1:4517") in output
    assert "后台运行" not in output
    assert "Token 无效或已被轮换" not in output


# ------------------------------------------- 6. blank env → start-daemon hint


def test_status_blank_env_hints_starting_a_daemon_not_a_token_problem(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _blank_env(monkeypatch, tmp_path)  # no service.json, no config.toml

    class _DownClient:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return False

        async def health(self):
            raise NiniConnectionError("refused")

        async def info(self):
            raise NiniConnectionError("refused")

        async def list_sessions(self, **_kw):
            return []

        async def snapshot(self, *_a, **_k):
            return {}

    async def fake_relay(cfg, **_kw):
        return {"enabled": False}

    monkeypatch.setattr(status_cmd, "client_for", lambda cfg, **kw: _DownClient())
    monkeypatch.setattr("nini_cli.relay_api.get_status", fake_relay)
    monkeypatch.setenv("NINI_TOKEN", "tok")
    monkeypatch.setenv("NO_COLOR", "1")

    result = runner.invoke(app, ["status"])
    output = result.stdout + result.stderr

    assert result.exit_code == 1
    assert "nini serve --detach" in output
    assert "nini restart" in output
    # The misleading line must not appear: the token was never rejected.
    assert t("error.unauthorized.body") not in output
    assert "Token 无效或已被轮换" not in output


# ---------------------------------------------------- 7. restart keeps replaying


def test_restart_resolves_the_recorded_address_with_the_shared_parser(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``resolve_state`` still replays a valid record (source == "record")."""
    _blank_env(monkeypatch, tmp_path)
    _write_record(tmp_path, host="127.0.0.1", port=4517, workspace="/tmp/ws")

    state = restart_mod.resolve_state(tmp_path, pid=None)

    assert state.source == "record"
    assert (state.host, state.port) == ("127.0.0.1", 4517)
    assert str(state.workspace) == "/tmp/ws"


def test_restart_falls_back_when_the_record_address_is_broken(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A corrupt address degrades to ps → defaults, exactly as before."""
    _blank_env(monkeypatch, tmp_path)
    _write_record(tmp_path, host="127.0.0.1", port="4517", workspace="/tmp/ws")

    state = restart_mod.resolve_state(tmp_path, pid=None)

    # Address unusable → source is not "record"; the documented fallback holds.
    assert state.source == "default"
    assert state.port == 4096


def test_shared_parser_rejects_broken_records() -> None:
    assert service_address_from_record({"host": "127.0.0.1", "port": 4517}) == (
        "127.0.0.1",
        4517,
    )
    assert service_address_from_record({"host": "127.0.0.1", "port": "4517"}) is None
    assert service_address_from_record(None) is None


# ----------------------------------------- status follows a live recorded daemon


def test_status_follows_the_live_recorded_address(
    respx_mock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The reported bug: a live daemon on 4177 is shown, no token warning."""

    _blank_env(monkeypatch, tmp_path)
    monkeypatch.setenv("NINI_TOKEN", "tok")
    monkeypatch.setenv("NO_COLOR", "1")
    monkeypatch.setenv("NINI_NO_AUTO_START", "1")
    _write_record(tmp_path, host="127.0.0.1", port=4517, pid=os.getpid())

    base = "http://127.0.0.1:4517"
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [SESSION]})
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 3})
    )
    mock_relay_status(respx_mock, base)

    result = runner.invoke(app, ["status"])
    output = result.stdout + result.stderr

    assert result.exit_code == 0, output
    assert "http://127.0.0.1:4517" in output
    assert t("error.unauthorized.body") not in output
    assert "Token 无效或已被轮换" not in output


def test_service_section_pins_the_port_and_host(tmp_path: Path) -> None:
    """`[service] port` is the machine's fixed address, not a per-start guess."""
    cfg = tmp_path / "config.toml"
    cfg.write_text('[service]\nport = 4555\nhost = "0.0.0.0"\n', encoding="utf-8")
    loaded = config.load_config(cfg)
    assert loaded.service_port == 4555
    assert loaded.service_host == "0.0.0.0"
    # A bind-all host is dialed on loopback, and the default URL follows it.
    assert loaded.service_url == "http://127.0.0.1:4555"
    assert loaded.service_url_explicit is False


def test_a_bad_service_port_warns_and_keeps_4096(tmp_path: Path) -> None:
    cfg = tmp_path / "config.toml"
    cfg.write_text('[service]\nport = "nope"\n', encoding="utf-8")
    loaded = config.load_config(cfg)
    assert loaded.service_port == 4096
    assert any("service.port" in warning for warning in loaded.warnings)


def test_an_explicit_service_url_still_beats_the_pinned_port(tmp_path: Path) -> None:
    cfg = tmp_path / "config.toml"
    cfg.write_text(
        'service_url = "http://127.0.0.1:9999"\n[service]\nport = 4555\n',
        encoding="utf-8",
    )
    loaded = config.load_config(cfg)
    assert loaded.service_url == "http://127.0.0.1:9999"
    assert loaded.service_url_explicit is True


def test_restart_falls_back_to_the_configured_port(tmp_path: Path) -> None:
    """No service.json + no ps: the restart uses `[service] port`, not 4096."""
    cfg = tmp_path / "config.toml"
    cfg.write_text("[service]\nport = 4555\n", encoding="utf-8")
    monkey = pytest.MonkeyPatch()
    try:
        monkey.setattr(config, "config_path", lambda: cfg)
        assert restart_mod._config_default_port() == 4555
    finally:
        monkey.undo()
