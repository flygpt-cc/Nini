"""Model-provider catalogue API (`/api/providers`, `/api/models`, default PUT).

Everything here runs against a throw-away ``NINI_HOME`` so the developer's real
``~/.nini/providers.json`` is never read or written.
"""

from __future__ import annotations

import asyncio
import json
import os
import stat
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

CATALOG = {
    "default": "deepseek-mainland/deepseek-flash",
    "providers": {
        "deepseek-mainland": {
            "name": "DeepSeek (mainland)",
            "base_url": "https://example.invalid/deepseek/v1",
            "api_key": "sk-super-secret-key-123456",
            "models": [
                {
                    "id": "deepseek-flash",
                    "name": "DeepSeek Flash",
                    "context": 1000000,
                    "output": 384000,
                    "reasoning": True,
                },
                {"id": "deepseek-pro", "context": 128000, "output": 8192},
            ],
        },
        "glm-mainland": {
            "name": "GLM (mainland)",
            "base_url": "https://example.invalid/glm/v1",
            "api_key_env": "NINI_TEST_GLM_KEY",
            "source": "opencode",
            "models": [{"id": "glm-5.3", "context": 200000, "output": 64000}],
        },
    },
}


def _write_catalog(home: Path, payload: dict = CATALOG) -> Path:
    home.mkdir(parents=True, exist_ok=True)
    path = home / "providers.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    os.chmod(path, 0o600)
    return path


@pytest.fixture
def catalog_client(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    _write_catalog(home)
    # Keep an env-backed provider honest across test ordering.
    monkeypatch.delenv("NINI_TEST_GLM_KEY", raising=False)
    settings = Settings(home=home, workspace=workspace, e2e="off")
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client, home


def test_providers_empty_catalog_is_echo_not_an_error(workspace: Path, tmp_path: Path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    settings = Settings(home=home, workspace=workspace, e2e="off")
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        body = client.get("/api/providers").json()
        assert body == {"default": None, "providers": []}
        assert client.get("/api/models").json() == []
        info = client.get("/api/info").json()
        # T844: the demo engine's name is server-side only — `model` /
        # `model_source` are masked to `null` (clients keep labelling 演示模型
        # from their own `source ?? 'echo'` fallback).
        assert info["model"] is None
        assert info["model_source"] is None
        assert info["provider_id"] is None


def test_providers_never_leak_credentials(catalog_client) -> None:
    client, _ = catalog_client
    response = client.get("/api/providers")
    assert response.status_code == 200
    text = response.text
    # Neither the key nor its first characters may appear anywhere in the body.
    assert "sk-super-secret" not in text
    assert "sk-s" not in text
    assert "api_key" not in text
    body = response.json()
    assert body["default"] == "deepseek-mainland/deepseek-flash"
    deepseek, glm = body["providers"]
    assert deepseek["id"] == "deepseek-mainland"
    assert deepseek["has_key"] is True
    assert glm["has_key"] is False  # no key in the file and no env var set
    assert glm["source"] == "opencode"


def test_providers_reports_limits_and_env_backed_key(
    catalog_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _ = catalog_client
    monkeypatch.setenv("NINI_TEST_GLM_KEY", "glm-secret")
    body = client.get("/api/providers").json()
    deepseek = body["providers"][0]
    flash = deepseek["models"][0]
    assert flash == {
        "id": "deepseek-flash",
        "name": "DeepSeek Flash",
        "context": 1000000,
        "output": 384000,
        "reasoning": True,
    }
    assert body["providers"][1]["has_key"] is True
    assert "glm-secret" not in json.dumps(body)


def test_providers_report_the_mid_system_message_flag_only_when_recorded(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ADR-0010: a measured gateway shows its flag; an untouched one is byte-identical."""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    payload = json.loads(json.dumps(CATALOG))
    payload["providers"]["deepseek-mainland"]["supports"] = {"mid_system_message": True}
    payload["providers"]["deepseek-mainland"]["models"][1]["supports"] = {
        "mid_system_message": False
    }
    _write_catalog(home, payload)
    settings = Settings(home=home, workspace=workspace, e2e="off")
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        body = client.get("/api/providers").json()
    deepseek, glm = body["providers"]
    assert deepseek["supports"] == {"mid_system_message": True}
    assert "supports" not in deepseek["models"][0], "unrecorded model -> no key"
    assert deepseek["models"][1]["supports"] == {"mid_system_message": False}
    assert "supports" not in glm, "never recorded -> the payload is unchanged"


def test_put_default_hot_swaps_runtime_and_writes_file_0600(catalog_client) -> None:
    client, home = catalog_client
    before = client.get("/api/info").json()
    # T844: no provider yet — the demo engine is masked, not named.
    assert before["model"] is None

    response = client.put("/api/providers/default", json={"model": "glm-mainland/glm-5.3"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body == {
        "ok": True,
        "default": "glm-mainland/glm-5.3",
        "model": "glm-5.3",
        "model_source": "file",
        "provider_id": "glm-mainland",
    }

    # /api/info follows immediately (no daemon restart).
    info = client.get("/api/info").json()
    assert info["model"] == "glm-5.3"
    assert info["provider_id"] == "glm-mainland"
    assert info["model_source"] == "file"

    # The file is the source of truth for the next process, mode 0600.
    path = home / "providers.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["default"] == "glm-mainland/glm-5.3"

    # And the flat list now marks that ref as current.
    models = client.get("/api/models").json()
    assert [item["ref"] for item in models] == [
        "deepseek-mainland/deepseek-flash",
        "deepseek-mainland/deepseek-pro",
        "glm-mainland/glm-5.3",
    ]
    assert [item["current"] for item in models] == [False, False, True]


def test_put_unknown_provider_is_422(catalog_client) -> None:
    client, _ = catalog_client
    response = client.put("/api/providers/default", json={"model": "nope/flash"})
    assert response.status_code == 422
    assert response.json()["code"] == "provider_not_found"


def test_put_unknown_model_is_422(catalog_client) -> None:
    client, _ = catalog_client
    response = client.put("/api/providers/default", json={"model": "deepseek-mainland/nope"})
    assert response.status_code == 422
    assert response.json()["code"] == "model_not_found"


def test_put_malformed_ref_is_422(catalog_client) -> None:
    client, _ = catalog_client
    response = client.put("/api/providers/default", json={"model": "not-a-ref"})
    assert response.status_code == 422
    assert response.json()["code"] == "invalid_model_ref"


def test_put_rejects_an_empty_body(catalog_client) -> None:
    client, _ = catalog_client
    response = client.put("/api/providers/default", json={})
    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


def test_core_runtime_hot_swap_leaves_existing_sessions_alone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    _write_catalog(home)
    for name in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(name, raising=False)

    from nini_core.api import SqliteRuntime

    runtime = SqliteRuntime(db_path=tmp_path / "nini.db", workspace=tmp_path)
    assert runtime.info()["provider_id"] == "deepseek-mainland"
    assert runtime.default_model == "deepseek-flash"

    async def scenario() -> None:
        await runtime.start()
        try:
            old = await runtime.create_session(title="before")
            assert old.model == "deepseek-flash"
            info = runtime.set_default_model("glm-mainland/glm-5.3")
            assert info["provider_id"] == "glm-mainland"
            assert info["model"] == "glm-5.3"
            assert runtime.default_model == "glm-mainland/glm-5.3"
            assert runtime.agent.model == "glm-mainland/glm-5.3"
            # Existing rows are untouched …
            assert (await runtime.get_session(old.id)).model == "deepseek-flash"
            # … while a new session picks up the new ref.
            fresh = await runtime.create_session(title="after")
            assert fresh.model == "glm-mainland/glm-5.3"
        finally:
            await runtime.stop()

    asyncio.run(scenario())

    with pytest.raises(Exception) as caught:
        runtime.set_default_model("missing/flash")
    assert getattr(caught.value, "code", "") == "provider_not_found"
