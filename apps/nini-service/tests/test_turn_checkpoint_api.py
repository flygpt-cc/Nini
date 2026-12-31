"""Contract §34 over the daemon: config knobs, `/api/info`, checkpoint events.

Three layers are pinned here:

* the daemon reads ``NINI_MAX_ITERATIONS`` / ``NINI_MAX_AUTO_CONTINUES`` /
  ``NINI_TURN_BUDGET_*``, rejects junk with a warning, and forwards the values to
  the core runtime;
* ``GET /api/info`` advertises ``turn.checkpoint`` (and the numbers behind it)
  only when the live runtime really implements §34;
* the event reaches a websocket client between ``turn.started`` and
  ``turn.finished``, and ``turn.finished.checkpoints`` counts them.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
import websockets
from live_server import LiveServer
from nini_core import EchoProvider, call, text_turn, tool_turn
from nini_protocol import Event, TurnCheckpointData, TurnFinishedData
from nini_service.app import create_app
from nini_service.config import (
    DEFAULT_MAX_ITERATIONS,
    DEFAULT_TURN_BUDGET_SECONDS,
    DEFAULT_TURN_BUDGET_TOKENS,
    Settings,
)


def _settings(tmp_path) -> Settings:
    return Settings.from_env(home=tmp_path / "home", workspace=tmp_path, watch=False)


# ---------------------------------------------------------------------------
# config
# ---------------------------------------------------------------------------


def test_checkpoint_env_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "4")
    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "2")
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "77")
    monkeypatch.setenv("NINI_TURN_BUDGET_SECONDS", "90")
    monkeypatch.setenv("NINI_TURN_BUDGET_TOKENS", "5000")
    monkeypatch.setenv("NINI_AUTO_CONTINUE_ON_BUDGET", "false")
    monkeypatch.setenv("NINI_TURN_TOTAL_SECONDS", "3600")
    monkeypatch.setenv("NINI_TURN_TOTAL_TOKENS", "750000")
    settings = _settings(tmp_path)
    assert settings.max_iterations == 4
    assert settings.max_auto_continues == 2
    assert settings.max_turn_steps == 77
    assert settings.turn_budget_seconds == 90.0
    assert settings.turn_budget_tokens == 5000
    assert settings.auto_continue_on_budget is False
    assert settings.turn_total_seconds == 3600.0
    assert settings.turn_total_tokens == 750_000


def test_zero_auto_continues_is_legal_the_other_knobs_are_not(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "0")
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "0")
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "0")
    monkeypatch.setenv("NINI_TURN_BUDGET_SECONDS", "-1")
    monkeypatch.setenv("NINI_TURN_BUDGET_TOKENS", "lots")
    with caplog.at_level("WARNING"):
        settings = _settings(tmp_path)
    assert settings.max_auto_continues == 0, "§34 rule 6: 0 = old behaviour, not an error"
    assert settings.max_turn_steps == 0, "2026-12-31: 0 disables the step guard"
    assert settings.max_iterations == DEFAULT_MAX_ITERATIONS
    assert settings.turn_budget_seconds == float(DEFAULT_TURN_BUDGET_SECONDS)
    assert settings.turn_budget_tokens == DEFAULT_TURN_BUDGET_TOKENS
    assert "NINI_MAX_ITERATIONS" in caplog.text
    assert "NINI_TURN_BUDGET_TOKENS" in caplog.text


def test_bad_env_does_not_warn_about_a_legal_zero(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "0")
    with caplog.at_level("WARNING"):
        _settings(tmp_path)
    assert "NINI_MAX_AUTO_CONTINUES" not in caplog.text


def test_defaults_match_the_contract(tmp_path, monkeypatch):
    for name in (
        "NINI_MAX_ITERATIONS",
        "NINI_MAX_AUTO_CONTINUES",
        "NINI_MAX_TURN_STEPS",
        "NINI_TURN_BUDGET_SECONDS",
        "NINI_TURN_BUDGET_TOKENS",
        "NINI_AUTO_CONTINUE_ON_BUDGET",
        "NINI_TURN_TOTAL_SECONDS",
        "NINI_TURN_TOTAL_TOKENS",
    ):
        monkeypatch.delenv(name, raising=False)
    settings = _settings(tmp_path)
    assert settings.max_iterations == 32
    assert settings.max_auto_continues == 8
    assert settings.max_turn_steps == 160
    assert settings.turn_budget_seconds == 1800.0
    assert settings.turn_budget_tokens == 400_000
    assert settings.auto_continue_on_budget is True
    assert settings.turn_total_seconds == 3600.0
    assert settings.turn_total_tokens == 1_000_000


def test_core_runtime_receives_the_checkpoint_knobs(tmp_path, monkeypatch):
    core_api = pytest.importorskip("nini_core.api")
    from nini_service.runtime import _instantiate

    monkeypatch.setenv("NINI_MAX_ITERATIONS", "6")
    monkeypatch.setenv("NINI_MAX_AUTO_CONTINUES", "0")
    monkeypatch.setenv("NINI_MAX_TURN_STEPS", "55")
    monkeypatch.setenv("NINI_TURN_BUDGET_SECONDS", "42")
    monkeypatch.setenv("NINI_TURN_BUDGET_TOKENS", "999")
    settings = _settings(tmp_path)
    runtime = _instantiate(core_api.SqliteRuntime, settings)

    assert runtime is not None
    assert runtime.agent.max_iterations == 6
    assert runtime.agent.max_auto_continues == 0
    assert runtime.agent.max_turn_steps == 55
    assert runtime.agent.turn_budget_seconds == 42.0
    assert runtime.agent.turn_budget_tokens == 999


# ---------------------------------------------------------------------------
# /api/info
# ---------------------------------------------------------------------------


def test_stub_runtime_does_not_advertise_turn_checkpoint(client):
    info = client.get("/api/info").json()
    assert "turn.checkpoint" not in info["capabilities"], (
        "the in-process stub never publishes checkpoints"
    )
    # Contract §34: the flat copies are present but null (the stub has no turn).
    assert info["max_auto_continues"] is None
    assert info["max_turn_steps"] is None
    assert info["turn_budget_seconds"] is None
    assert info["turn_budget_tokens"] is None
    assert info["auto_continue_on_budget"] is None
    assert info["turn_total_seconds"] is None
    assert info["turn_total_tokens"] is None
    assert "turn.budget" not in info["capabilities"]
    assert info["turn"] == {
        "steps": None,
        "max_auto_continues": None,
        "max_turn_steps": None,
        "budget_seconds": None,
        "budget_tokens": None,
        "auto_continue_on_budget": None,
        "total_seconds": None,
        "total_tokens": None,
    }


@pytest.fixture
def core_checkpoint_live(workspace, tmp_path, monkeypatch):
    """Real core runtime + scripted provider: four rounds, interval two, one continue."""
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    script = [
        tool_turn(call("bash", {"command": "true"})),
        tool_turn(call("bash", {"command": "echo hi"})),
        tool_turn(call("bash", {"command": "echo there"})),
        tool_turn(call("bash", {"command": "echo done"})),
        text_turn("finished the job"),
    ]
    runtime = core_api.SqliteRuntime(
        db_path=tmp_path / "core.db",
        workspace=workspace,
        provider=EchoProvider(script),
        auto_allow={"bash"},
        max_iterations=2,
        max_auto_continues=2,
    )
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(app).start()
    try:
        yield server, runtime
    finally:
        server.stop()


def test_info_advertises_turn_checkpoint_with_its_numbers(core_checkpoint_live) -> None:
    live, _runtime = core_checkpoint_live

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            info = (await api.get("/api/info")).json()

        assert "turn.checkpoint" in info["capabilities"]
        assert info["max_iterations"] == 2, "the checkpoint interval keeps its old key"
        # Contract §34: the same four numbers flat, so `nini status` can print
        # them without knowing the nested shape.
        assert info["max_auto_continues"] == 2
        assert info["max_turn_steps"] == 160
        assert info["turn_budget_seconds"] == 1800.0
        assert info["turn_budget_tokens"] == 400_000
        assert info["auto_continue_on_budget"] is True
        assert info["turn_total_seconds"] == 3600.0
        assert info["turn_total_tokens"] == 1_000_000
        assert "turn.budget" in info["capabilities"]
        assert info["turn"] == {
            "steps": 2,
            "max_auto_continues": 2,
            "max_turn_steps": 160,
            "budget_seconds": 1800.0,
            "budget_tokens": 400_000,
            "auto_continue_on_budget": True,
            "total_seconds": 3600.0,
            "total_tokens": 1_000_000,
        }

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# the wire
# ---------------------------------------------------------------------------


def test_checkpoint_reaches_the_websocket_and_the_turn_finishes(core_checkpoint_live) -> None:
    live, runtime = core_checkpoint_live

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "checkpoint"})).json()
            response = await api.post(
                f"/api/sessions/{session['id']}/prompt", json={"text": "run four commands"}
            )
            assert response.status_code == 200, response.text
            user_message_id = response.json()["message_id"]
            session_id = session["id"]
            deadline = asyncio.get_running_loop().time() + 20
            while asyncio.get_running_loop().time() < deadline:
                if not runtime.agent.is_running(session_id):
                    break
                await asyncio.sleep(0.02)

        url = f"{live.ws}/ws?since=0&token={live.token}"
        events: list[dict] = []
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert hello["type"] == "server.hello"
            for _ in range(4000):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 1))
                except TimeoutError:
                    break
                events.append(event)
                if event["type"] == "turn.finished":
                    break

        kinds = [event["type"] for event in events]
        checkpoints = [event for event in events if event["type"] == "turn.checkpoint"]
        assert [event["data"]["attempt"] for event in checkpoints] == [1, 2]
        assert (
            kinds.index("turn.started")
            < kinds.index("turn.checkpoint")
            < kinds.index("turn.finished")
        )
        assert kinds.count("turn.finished") == 1

        # The payload is the protocol model, byte for byte.
        payload = Event.model_validate(checkpoints[0]).payload()
        assert isinstance(payload, TurnCheckpointData)
        assert payload.message_id == user_message_id
        assert payload.step == 2, "the first checkpoint fires at the interval"
        assert payload.attempt == 1
        assert payload.max_auto_continues == 2
        assert payload.auto is True

        finished = Event.model_validate(
            [event for event in events if event["type"] == "turn.finished"][0]
        ).payload()
        assert isinstance(finished, TurnFinishedData)
        assert finished.reason == "completed"
        assert finished.checkpoints == 2
        assert finished.steps == 5

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# config.toml [runtime] budgets (env > file > defaults)
# ---------------------------------------------------------------------------


def _write_runtime_config(tmp_path, body: str) -> None:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(body, encoding="utf-8")


def test_runtime_section_configures_the_budget_knobs(tmp_path, monkeypatch):
    for name in (
        "NINI_MAX_ITERATIONS",
        "NINI_MAX_AUTO_CONTINUES",
        "NINI_MAX_TURN_STEPS",
        "NINI_TURN_BUDGET_SECONDS",
        "NINI_TURN_BUDGET_TOKENS",
        "NINI_AUTO_CONTINUE_ON_BUDGET",
        "NINI_TURN_TOTAL_SECONDS",
        "NINI_TURN_TOTAL_TOKENS",
    ):
        monkeypatch.delenv(name, raising=False)
    _write_runtime_config(
        tmp_path,
        """
[runtime]
kind = "core"
max_iterations = 12
max_auto_continues = 0
max_turn_steps = 42
turn_budget_seconds = 900
turn_budget_tokens = 250000
auto_continue_on_budget = false
turn_total_seconds = 3600
turn_total_tokens = 1500000
""",
    )
    settings = _settings(tmp_path)
    assert settings.max_iterations == 12
    assert settings.max_auto_continues == 0
    assert settings.max_turn_steps == 42
    assert settings.turn_budget_seconds == 900.0
    assert settings.turn_budget_tokens == 250_000
    assert settings.auto_continue_on_budget is False
    assert settings.turn_total_seconds == 3600.0
    assert settings.turn_total_tokens == 1_500_000


def test_env_wins_over_config_toml_and_invalid_env_falls_back_to_file(
    tmp_path, monkeypatch, caplog
):
    _write_runtime_config(
        tmp_path,
        """
[runtime]
kind = "core"
max_iterations = 12
max_auto_continues = 2
turn_budget_seconds = 900
turn_budget_tokens = 250000
auto_continue_on_budget = false
turn_total_seconds = 3600
turn_total_tokens = 1500000
""",
    )
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "7")
    monkeypatch.setenv("NINI_TURN_BUDGET_TOKENS", "lots")  # invalid → file value
    monkeypatch.setenv("NINI_AUTO_CONTINUE_ON_BUDGET", "yes")
    monkeypatch.setenv("NINI_TURN_TOTAL_TOKENS", "99")
    with caplog.at_level("WARNING", logger="nini_service.config"):
        settings = _settings(tmp_path)
    assert settings.max_iterations == 7, "env wins"
    assert settings.turn_budget_tokens == 250_000, "invalid env falls back to config.toml"
    assert settings.auto_continue_on_budget is True, "env matches the boolean"
    assert settings.turn_total_seconds == 3600.0, "config.toml value survives"
    assert settings.turn_total_tokens == 99, "env wins for the total cap"
    assert "NINI_TURN_BUDGET_TOKENS" in caplog.text


def test_invalid_config_toml_values_warn_and_fall_back(tmp_path, monkeypatch, caplog):
    for name in (
        "NINI_MAX_ITERATIONS",
        "NINI_MAX_AUTO_CONTINUES",
        "NINI_MAX_TURN_STEPS",
        "NINI_TURN_BUDGET_SECONDS",
        "NINI_TURN_BUDGET_TOKENS",
        "NINI_AUTO_CONTINUE_ON_BUDGET",
        "NINI_TURN_TOTAL_SECONDS",
        "NINI_TURN_TOTAL_TOKENS",
    ):
        monkeypatch.delenv(name, raising=False)
    _write_runtime_config(
        tmp_path,
        """
[runtime]
kind = "core"
max_iterations = 0
max_turn_steps = -1
turn_budget_seconds = -5
turn_budget_tokens = "many"
auto_continue_on_budget = "maybe"
turn_total_seconds = 0
turn_total_tokens = -1
""",
    )
    with caplog.at_level("WARNING", logger="nini_service.config"):
        settings = _settings(tmp_path)
    assert settings.max_iterations == DEFAULT_MAX_ITERATIONS
    assert settings.max_turn_steps == 160
    assert settings.turn_budget_seconds == float(DEFAULT_TURN_BUDGET_SECONDS)
    assert settings.turn_budget_tokens == DEFAULT_TURN_BUDGET_TOKENS
    assert settings.auto_continue_on_budget is True
    assert settings.turn_total_seconds == 3600.0
    assert settings.turn_total_tokens == 1_000_000
    assert "config.toml" in caplog.text


def test_malformed_config_toml_does_not_stop_the_daemon(tmp_path, monkeypatch):
    for name in (
        "NINI_MAX_ITERATIONS",
        "NINI_MAX_AUTO_CONTINUES",
        "NINI_TURN_BUDGET_SECONDS",
        "NINI_TURN_BUDGET_TOKENS",
        "NINI_AUTO_CONTINUE_ON_BUDGET",
        "NINI_TURN_TOTAL_SECONDS",
        "NINI_TURN_TOTAL_TOKENS",
    ):
        monkeypatch.delenv(name, raising=False)
    _write_runtime_config(tmp_path, "[runtime\nbroken = ")
    settings = _settings(tmp_path)
    assert settings.max_iterations == DEFAULT_MAX_ITERATIONS
    assert settings.turn_budget_tokens == DEFAULT_TURN_BUDGET_TOKENS


def test_auto_continue_flag_is_forwarded_to_a_runtime_that_accepts_it(tmp_path, monkeypatch):
    from nini_service.runtime import _instantiate

    class Accepting:
        def __init__(self, workspace=None, **kwargs):
            self.received = kwargs

    settings = Settings(
        home=tmp_path / "home",
        workspace=tmp_path,
        watch_files=False,
        max_turn_steps=99,
        auto_continue_on_budget=False,
        turn_total_seconds=3600.0,
        turn_total_tokens=750_000,
    )
    runtime = _instantiate(Accepting, settings)
    assert runtime is not None
    assert runtime.received["max_turn_steps"] == 99
    assert runtime.received["auto_continue_on_budget"] is False
    assert runtime.received["turn_total_seconds"] == 3600.0
    assert runtime.received["turn_total_tokens"] == 750_000
