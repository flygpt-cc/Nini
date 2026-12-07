"""Health, token file and public-bind warning."""

from __future__ import annotations

import stat
from pathlib import Path

from fastapi.testclient import TestClient
from nini_service import __version__
from nini_service.__main__ import public_banner
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def test_health_is_public(client: TestClient) -> None:
    response = client.get("/health", headers={"Authorization": ""})
    assert response.status_code == 200
    assert response.json() == {"ok": True, "name": "nini-service", "version": __version__}


def test_health_works_without_any_token(app) -> None:
    with TestClient(app) as bare:
        assert bare.get("/health").json()["ok"] is True


def test_protocol_version_is_exposed(app) -> None:
    with TestClient(app) as test_client:
        assert test_client.app.state.protocol_version == 1
        info = test_client.get(
            "/api/info", headers={"Authorization": f"Bearer {app.state.token}"}
        ).json()
        assert info["protocol"] == 1


def test_token_file_is_private_and_urlsafe(app_factory, tmp_path: Path) -> None:
    app = app_factory()
    token_path = app.state.settings.token_path
    assert token_path == tmp_path / "home" / "token"
    mode = stat.S_IMODE(token_path.stat().st_mode)
    assert mode == 0o600, oct(mode)
    token = token_path.read_text(encoding="utf-8").strip()
    assert len(token) == 43  # 32 bytes, urlsafe base64 without padding
    assert all(ch.isalnum() or ch in "-_" for ch in token)


def test_token_is_reused_across_restarts(app_factory, tmp_path: Path, workspace: Path) -> None:
    first = app_factory()
    second = Settings(home=tmp_path / "home", workspace=workspace)
    from nini_service.config import TokenStore

    assert TokenStore(second.token_path).read() == first.state.token


def test_config_dir_is_private(app_factory) -> None:
    app = app_factory()
    mode = stat.S_IMODE(app.state.settings.home.stat().st_mode)
    assert mode == 0o700, oct(mode)


def test_public_bind_prints_warning_with_token(tmp_path: Path) -> None:
    settings = Settings(home=tmp_path / "home", workspace=tmp_path, host="0.0.0.0", port=4096)
    lines = public_banner(settings, "tok_123")
    blob = "\n".join(lines)
    assert settings.is_public is True
    assert "non-loopback" in blob
    assert "token=tok_123" in blob
    assert "chmod 600" in blob


def test_runtime_stub_is_used_until_core_lands(app_factory) -> None:
    app = app_factory()
    assert app.state.runtime_source in {"stub", "nini_core"}
    runtime = app.state.runtime
    assert isinstance(runtime, MemoryRuntime) or runtime.__class__.__module__.startswith(
        "nini_core"
    )


def test_info_capabilities_have_no_duplicates(client: TestClient) -> None:
    """`/api/info.capabilities` is a set in list form: every bit appears once.

    Background shell jobs used to be appended twice (the base list already
    carried `shell.background` and the `shelljobs` guard appended it again), so a
    client that counted bits saw a duplicate. Order is preserved (first position
    wins); this asserts the uniqueness the contract implies.
    """
    capabilities = client.get("/api/info").json()["capabilities"]
    assert len(capabilities) == len(set(capabilities))
    assert "shell.background" in capabilities
