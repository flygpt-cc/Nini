"""Contract §26: provider create / update / delete / probe / presets.

Every test runs against a throw-away ``NINI_HOME``. The "remote" endpoint is a
local ``http.server`` stub, so a connectivity test never touches the network and
a timeout test can block deterministically. Keys used here are fake; the suite
asserts they never appear in a response or a log-shaped error string.
"""

from __future__ import annotations

import json
import stat
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from nini_service import providers_api
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

SECRET = "sk-test-admin-secret-123456789"


class _StubHandler(BaseHTTPRequestHandler):
    """``/ok`` answers a model list, ``/unauth`` 401s, ``/slow`` blocks."""

    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:  # keep pytest output clean
        pass

    def _json(self, status: int, payload: object) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802 - stdlib naming
        self.server.seen_auth.append(self.headers.get("Authorization"))  # type: ignore[attr-defined]
        if not self.path.endswith("/models"):
            self._json(404, {"error": "not found"})
            return
        if self.path.startswith("/unauth/"):
            self._json(401, {"error": {"message": "invalid api key"}})
            return
        if self.path.startswith("/slow/"):
            time.sleep(1.2)
        self._json(
            200,
            {
                "object": "list",
                "data": [
                    {"id": "stub-alpha", "owned_by": "stub"},
                    {"id": "stub-beta", "owned_by": "stub"},
                ],
            },
        )


@pytest.fixture
def stub_openai():
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _StubHandler)
    httpd.seen_auth = []  # type: ignore[attr-defined]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield SimpleNamespace(
            http=f"http://127.0.0.1:{httpd.server_address[1]}",
            server=httpd,
        )
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.fixture
def admin_client(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    settings = Settings(home=home, workspace=workspace, e2e="off")
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client, home, app


def _create(client: TestClient, **body: object) -> object:
    return client.post("/api/providers", json=body)


def _read(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


# --------------------------------------------------------------------------- #
# POST /api/providers
# --------------------------------------------------------------------------- #


def test_create_derives_id_from_name_and_returns_public_payload(admin_client) -> None:
    client, home, _ = admin_client
    response = _create(
        client,
        name="My Gateway",
        base_url="https://gateway.test/v1",
        api_key=SECRET,
        models=[{"id": "m1", "name": "M1", "context": 8000}],
    )
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["id"] == "my-gateway"
    assert body["has_key"] is True
    assert body["enabled"] is True
    assert body["models"] == [
        {"id": "m1", "name": "M1", "context": 8000, "output": None, "reasoning": False}
    ]
    saved = _read(home / "providers.json")
    assert saved["providers"]["my-gateway"]["api_key"] == SECRET


def test_create_blank_name_is_422(admin_client) -> None:
    client, _, _ = admin_client
    response = _create(client, name="   ", base_url="https://blank.test/v1")
    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


def test_create_conflict_is_409_provider_exists(admin_client) -> None:
    client, _, _ = admin_client
    body = {"name": "dup", "base_url": "https://dup.test/v1", "api_key": "sk-test-dup-key"}
    assert _create(client, **body).status_code == 201
    response = _create(client, **body)
    assert response.status_code == 409
    assert response.json()["code"] == "provider_exists"
    # Explicit ids conflict too.
    response = _create(client, id="dup", name="Other", base_url="https://other.test/v1")
    assert response.status_code == 409
    assert response.json()["code"] == "provider_exists"


def test_create_normalises_base_url_and_rejects_bad_scheme(admin_client) -> None:
    client, home, _ = admin_client
    created = _create(
        client, id="slashy", name="Slashy", base_url="https://slashy.test/v1/", api_key=SECRET
    )
    assert created.status_code == 201
    assert created.json()["base_url"] == "https://slashy.test/v1"
    assert _read(home / "providers.json")["providers"]["slashy"]["base_url"] == (
        "https://slashy.test/v1"
    )
    for bad in ("ftp://slashy.test", "not-a-url", "https://slashy.test/v1?q=1"):
        response = _create(client, name="Bad", base_url=bad, api_key=SECRET)
        assert response.status_code == 422, bad
        assert response.json()["code"] == "invalid_base_url"


def test_create_hosted_preset_without_key_is_key_required(admin_client) -> None:
    client, _, _ = admin_client
    response = _create(client, name="OpenAI", base_url="https://api.openai.com/v1")
    assert response.status_code == 422
    assert response.json()["code"] == "key_required"
    # Ollama is local: no key needed.
    ollama = _create(client, name="Ollama", base_url="http://127.0.0.1:11434/v1")
    assert ollama.status_code == 201, ollama.text
    assert ollama.json()["has_key"] is False


def test_create_with_both_key_fields_is_422(admin_client) -> None:
    client, _, _ = admin_client
    response = _create(
        client,
        name="Both",
        base_url="https://both.test/v1",
        api_key="sk-test-both",
        api_key_env="NINI_BOTH_KEY",
    )
    assert response.status_code == 422
    assert response.json()["code"] == "key_conflict"


def test_create_with_api_key_env_tracks_environment(admin_client, monkeypatch) -> None:
    client, home, _ = admin_client
    monkeypatch.delenv("NINI_ADMIN_TEST_KEY", raising=False)
    created = _create(
        client,
        name="Env keyed",
        base_url="https://env.test/v1",
        api_key_env="NINI_ADMIN_TEST_KEY",
    )
    assert created.status_code == 201
    assert created.json()["has_key"] is False
    saved = _read(home / "providers.json")["providers"]["env-keyed"]
    assert saved["api_key_env"] == "NINI_ADMIN_TEST_KEY"
    assert "api_key" not in saved
    monkeypatch.setenv("NINI_ADMIN_TEST_KEY", "sk-from-env")
    listed = client.get("/api/providers").json()["providers"][0]
    assert listed["has_key"] is True


def test_create_refresh_models_pulls_the_live_list(admin_client, stub_openai) -> None:
    client, _, _ = admin_client
    response = _create(
        client,
        id="refreshed",
        name="Refreshed",
        base_url=f"{stub_openai.http}/ok/v1",
        api_key=SECRET,
        models=[{"id": "stub-alpha", "name": "Alpha (kept)"}],
        refresh_models=True,
    )
    assert response.status_code == 201, response.text
    models = response.json()["models"]
    assert [m["id"] for m in models] == ["stub-alpha", "stub-beta"]
    assert models[0]["name"] == "Alpha (kept)"  # hand-written metadata is preserved
    assert stub_openai.server.seen_auth == [f"Bearer {SECRET}"]


def test_create_refresh_failure_only_warns_and_still_saves(admin_client, stub_openai) -> None:
    client, home, _ = admin_client
    response = _create(
        client,
        id="failing-refresh",
        name="Failing refresh",
        base_url=f"{stub_openai.http}/unauth/v1",
        api_key=SECRET,
        refresh_models=True,
    )
    assert response.status_code == 201, response.text
    assert response.json()["models"] == []
    assert "failing-refresh" in _read(home / "providers.json")["providers"]


def test_create_writes_0600_and_never_returns_the_key(admin_client) -> None:
    client, home, _ = admin_client
    response = _create(client, name="Secretive", base_url="https://s.test/v1", api_key=SECRET)
    assert response.status_code == 201
    text = response.text
    assert SECRET not in text
    assert "sk-t" not in text
    assert response.json()["has_key"] is True
    path = home / "providers.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert SECRET in path.read_text(encoding="utf-8")  # the file is where it lives


# --------------------------------------------------------------------------- #
# PATCH /api/providers/{id}
# --------------------------------------------------------------------------- #


def test_patch_renames_without_losing_the_key(admin_client) -> None:
    client, home, _ = admin_client
    _create(client, id="rename-me", name="Before", base_url="https://r.test/v1", api_key=SECRET)
    response = client.patch("/api/providers/rename-me", json={"name": "After"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["name"] == "After"
    assert body["has_key"] is True
    assert body["base_url"] == "https://r.test/v1"
    saved = _read(home / "providers.json")["providers"]["rename-me"]
    assert saved["api_key"] == SECRET
    assert saved["name"] == "After"


def test_patch_replaces_models_and_toggles_enabled(admin_client) -> None:
    client, home, _ = admin_client
    _create(client, id="p", name="P", base_url="https://p.test/v1", api_key=SECRET)
    response = client.patch(
        "/api/providers/p",
        json={"models": [{"id": "only"}], "enabled": False},
    )
    assert response.status_code == 200
    assert [m["id"] for m in response.json()["models"]] == ["only"]
    assert response.json()["enabled"] is False
    saved = _read(home / "providers.json")["providers"]["p"]
    assert saved["enabled"] is False
    listed = client.get("/api/providers").json()["providers"][0]
    assert listed["enabled"] is False


def test_patch_can_clear_a_stored_key(admin_client) -> None:
    client, _, _ = admin_client
    _create(client, id="clear", name="Clear", base_url="https://c.test/v1", api_key=SECRET)
    response = client.patch("/api/providers/clear", json={"api_key": ""})
    assert response.status_code == 200
    assert response.json()["has_key"] is False


def test_patch_unknown_is_404_and_empty_body_is_422(admin_client) -> None:
    client, _, _ = admin_client
    missing = client.patch("/api/providers/nope", json={"name": "x"})
    assert missing.status_code == 404
    assert missing.json()["code"] == "provider_not_found"
    _create(client, id="known", name="Known", base_url="https://k.test/v1", api_key=SECRET)
    empty = client.patch("/api/providers/known", json={})
    assert empty.status_code == 422
    assert empty.json()["code"] == "validation_error"
    bad = client.patch("/api/providers/known", json={"base_url": "ftp://k.test"})
    assert bad.status_code == 422
    assert bad.json()["code"] == "invalid_base_url"


def test_patch_default_provider_hot_swaps_the_runtime(
    admin_client, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, _, app = admin_client
    _create(
        client,
        id="live",
        name="Live",
        base_url="https://live.test/v1",
        api_key=SECRET,
        models=[{"id": "m1"}],
    )
    assert client.put("/api/providers/default", json={"model": "live/m1"}).status_code == 200

    calls: list[str] = []
    runtime = app.state.runtime
    original = runtime.set_default_model

    def spy(ref: str) -> dict:
        calls.append(ref)
        return original(ref)

    monkeypatch.setattr(runtime, "set_default_model", spy)
    response = client.patch("/api/providers/live", json={"base_url": "https://live2.test/v1"})
    assert response.status_code == 200, response.text
    assert response.json()["base_url"] == "https://live2.test/v1"
    assert calls == ["live/m1"]  # runtime rebuilt with the edited row
    info = client.get("/api/info").json()
    assert info["model"] == "m1"
    assert info["provider_id"] == "live"


# --------------------------------------------------------------------------- #
# DELETE /api/providers/{id}
# --------------------------------------------------------------------------- #


def test_delete_unknown_is_404(admin_client) -> None:
    client, _, _ = admin_client
    response = client.delete("/api/providers/ghost")
    assert response.status_code == 404
    assert response.json()["code"] == "provider_not_found"


def test_delete_default_clears_it_and_falls_back_to_echo(admin_client) -> None:
    client, home, _ = admin_client
    _create(
        client,
        id="doomed",
        name="Doomed",
        base_url="https://d.test/v1",
        api_key=SECRET,
        models=[{"id": "m1"}],
    )
    assert client.put("/api/providers/default", json={"model": "doomed/m1"}).status_code == 200
    assert client.get("/api/info").json()["model"] == "m1"

    response = client.delete("/api/providers/doomed")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["deleted"] == "doomed"
    assert body["default"] is None
    # T855: deleting the default falls back to the reserved demo engine; the
    # response masks the pair through the same helper `/api/info` uses.
    assert body["model"] is None
    assert body["model_source"] is None
    assert "echo" not in response.text
    assert _read(home / "providers.json") == {"default": None, "providers": {}}

    info = client.get("/api/info").json()
    # T844: deleting the default drops back to the (masked) demo engine.
    assert info["model"] is None
    assert info["model_source"] is None
    assert client.get("/api/providers").json() == {"default": None, "providers": []}


def test_delete_non_default_keeps_the_current_default(admin_client) -> None:
    client, home, _ = admin_client
    _create(
        client,
        id="keep",
        name="Keep",
        base_url="https://keep.test/v1",
        api_key=SECRET,
        models=[{"id": "m1"}],
    )
    _create(client, id="drop", name="Drop", base_url="https://drop.test/v1", api_key=SECRET)
    assert client.put("/api/providers/default", json={"model": "keep/m1"}).status_code == 200

    response = client.delete("/api/providers/drop")
    assert response.status_code == 200
    assert response.json()["default"] == "keep/m1"
    saved = _read(home / "providers.json")
    assert list(saved["providers"]) == ["keep"]
    assert saved["default"] == "keep/m1"
    assert client.get("/api/info").json()["model"] == "m1"


# --------------------------------------------------------------------------- #
# POST /api/providers/{id}/test
# --------------------------------------------------------------------------- #


def test_probe_success_returns_models_and_latency(admin_client, stub_openai) -> None:
    client, _, _ = admin_client
    _create(client, id="probe", name="Probe", base_url=f"{stub_openai.http}/ok/v1", api_key=SECRET)
    response = client.post("/api/providers/probe/test")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["status"] == 200
    assert body["latency_ms"] >= 0
    assert body["models"] == [{"id": "stub-alpha"}, {"id": "stub-beta"}]
    assert "error" not in body
    assert SECRET not in response.text
    assert "sk-t" not in response.text


def test_probe_401_is_reported_without_leaking_the_key(admin_client, stub_openai) -> None:
    client, _, _ = admin_client
    _create(
        client, id="denied", name="Denied", base_url=f"{stub_openai.http}/unauth/v1", api_key=SECRET
    )
    response = client.post("/api/providers/denied/test")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is False
    assert body["status"] == 401
    assert body["error"] == "http_401"
    assert body["models"] == []
    assert SECRET not in response.text
    assert "sk-t" not in response.text


def test_probe_timeout_is_reported(admin_client, stub_openai, monkeypatch) -> None:
    client, _, _ = admin_client
    monkeypatch.setattr(providers_api, "TEST_TIMEOUT_SECONDS", 0.2)
    _create(
        client, id="slowpoke", name="Slow", base_url=f"{stub_openai.http}/slow/v1", api_key=SECRET
    )
    response = client.post("/api/providers/slowpoke/test")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is False
    assert body["status"] is None
    assert body["error"] == "timeout"
    assert body["latency_ms"] >= 100
    assert SECRET not in response.text


def test_probe_unknown_provider_is_404(admin_client) -> None:
    client, _, _ = admin_client
    response = client.post("/api/providers/ghost/test")
    assert response.status_code == 404
    assert response.json()["code"] == "provider_not_found"


# --------------------------------------------------------------------------- #
# GET /api/providers/presets
# --------------------------------------------------------------------------- #


def test_presets_cover_the_built_in_vendors_without_keys(admin_client) -> None:
    client, _, _ = admin_client
    response = client.get("/api/providers/presets")
    assert response.status_code == 200
    text = response.text
    assert '"api_key"' not in text
    assert "sk-" not in text
    presets = response.json()["presets"]
    assert [preset["id"] for preset in presets] == [
        "openai",
        "deepseek",
        "zhipu",
        "siliconflow",
        "openrouter",
        "jojo",
        "ollama",
    ]
    by_id = {preset["id"]: preset for preset in presets}
    assert by_id["zhipu"]["name"] == "智谱 GLM"
    assert by_id["jojo"]["base_url"] == "https://jojo.flygpt.cc/model/v1"
    assert by_id["jojo"]["api_key_required"] is True
    assert by_id["ollama"]["api_key_required"] is False
    assert by_id["ollama"]["base_url"] == "http://127.0.0.1:11434/v1"
    for preset in presets:
        assert preset["base_url"].startswith(("http://", "https://"))
        assert not preset["base_url"].endswith("/")
        assert preset["models"]
