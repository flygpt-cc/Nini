"""T844 — the reserved demo engine name never reaches a client payload.

`echo` is two things at once: a *server-only* engine id (§43) and the name of the
built-in `EchoProvider`, i.e. the model an **unconfigured** daemon reports. T812's
`_builtin_agent_row` therefore published `"model": "echo"` on `/api/agents`, and
`/api/info` has always reported it as `model` / `model_source` — both reach a
picker (web `ModelPicker` / mobile `ModelSheet`) as a *model name*. The rule is
that the reserved word appears in no list and no copy.

The tests below run a **real** `nini_core` runtime (the T819 live-daemon shape),
because the leak comes from the runtime's own default provider, not from a stub.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings

#: Every payload a picker reads a model name from (T819 + `/api/info`).
MODEL_BEARING_PATHS = ("/api/agents", "/api/projects", "/api/workspaces", "/api/info")

#: The one place `/api/info` may spell `echo`: the capability bit `agent.echo`
#: (T812). It is a protocol token clients compare against, not a name — renaming
#: it would break every client, so the sweep exempts the *bit list* only and
#: nothing else. Any other `echo` in these payloads is a leak.
CAPABILITY_BIT = "agent.echo"


def _without_capability_bits(body: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in body.items() if key != "capabilities"}


def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """No `~/.nini`, no ambient provider: the runtime must fall back to echo."""
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(tmp_path / "identity.json"))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)


def _app(workspace: Path, tmp_path: Path) -> Any:
    core_api = pytest.importorskip("nini_core.api")
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    return create_app(settings=settings, runtime=runtime)


@pytest.fixture
def unconfigured(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A daemon with no provider: its default model *is* the reserved word."""
    core_api = pytest.importorskip("nini_core.api")
    _isolate(tmp_path, monkeypatch)
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    assert runtime.info()["model"] == "echo", "precondition: no provider configured"
    app = _app(workspace, tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


@pytest.fixture
def configured(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A daemon with a real provider: the model name must pass through intact."""
    _isolate(tmp_path, monkeypatch)
    monkeypatch.setenv("NINI_BASE_URL", "http://127.0.0.1:9/v1")
    monkeypatch.setenv("NINI_API_KEY", "sk-not-used")
    monkeypatch.setenv("NINI_MODEL", "deepseek-chat")
    app = _app(workspace, tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


def test_builtin_agent_row_reports_no_model_without_a_provider(unconfigured) -> None:
    """`/api/agents.items[0].model` is `null`, never the reserved demo name."""
    body = unconfigured.get("/api/agents").json()
    row = body["items"][0]
    assert row["id"] == "nini" and row["builtin"] is True
    assert row["model"] is None
    assert "echo" not in json.dumps(body)


def test_info_reports_no_model_without_a_provider(unconfigured) -> None:
    """`/api/info` is the picker's default model; it must not name the demo engine.

    Clients derive 「演示模型」 from their own `source ?? 'echo'` fallback, so a
    missing pair keeps the demo label without ever publishing the word.
    """
    body = unconfigured.get("/api/info").json()
    assert body["model"] is None
    assert body["model_source"] is None
    # Everything but the protocol's own `agent.echo` capability bit is echo-free.
    assert CAPABILITY_BIT in body["capabilities"]
    assert "echo" not in json.dumps(_without_capability_bits(body))


def test_a_configured_provider_still_reports_its_model(configured) -> None:
    """Regression: masking must not touch a real selection."""
    row = configured.get("/api/agents").json()["items"][0]
    assert row["model"] == "deepseek-chat"
    info = configured.get("/api/info").json()
    assert info["model"] == "deepseek-chat"
    # `provider_from_env` reports `env`; a synthesized catalogue entry says `file`.
    assert info["model_source"] in {"env", "file"}


def test_no_reserved_word_in_any_model_bearing_payload(unconfigured) -> None:
    """防复发: the whole JSON of every model-bearing endpoint is `echo`-free.

    T818's clients filter the reserved word out of *agent ids* only, so a leak in
    any other field (`model`, `model_source`, a project name…) reaches the UI.
    """
    payloads: dict[str, Any] = {}
    for path in MODEL_BEARING_PATHS:
        response = unconfigured.get(path)
        assert response.status_code == 200, (path, response.text)
        payloads[path] = response.json()
        body = payloads[path]
        if path == "/api/info":
            # `agent.echo` is the daemon's capability bit (T812), not a name.
            assert CAPABILITY_BIT in body["capabilities"]
            body = _without_capability_bits(body)
        blob = json.dumps(body)
        assert "echo" not in blob, (path, blob)
