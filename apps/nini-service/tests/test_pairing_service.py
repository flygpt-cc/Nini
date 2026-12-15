"""Contract v1.3 §16/§19 on the service side: code ownership and key rotation.

The service is the only place a pairing code exists in plaintext; it registers
`base64url(sha256(code))` and prints `XXXXX-XXXXX`. Rotation notifies the relay
with the *old* key, persists the new one to `~/.nini/machine.json` and redials.
"""

from __future__ import annotations

import json
import re
import stat
from pathlib import Path
from typing import Any

import pytest
from nini_service.pairing import (
    CROCKFORD,
    display_pairing_code,
    generate_pairing_code,
    normalize_pairing_code,
    pairing_code_hash,
)


# ------------------------------------------------------------------ primitives
def test_generated_code_is_ten_crockford_chars() -> None:
    seen = set()
    for _ in range(200):
        code = generate_pairing_code()
        assert len(code) == 10, code
        assert set(code) <= set(CROCKFORD), code
        assert "I" not in code and "L" not in code and "O" not in code and "U" not in code
        assert re.fullmatch(r"[0-9A-Z]{10}", code)
        seen.add(code)
    assert len(seen) > 190, "50 bits of randomness must not collide in 200 draws"


def test_display_adds_the_dash_and_normalisation_folds_confusions() -> None:
    code = "AB12CDE34F"
    assert display_pairing_code(code) == "AB12C-DE34F"
    assert display_pairing_code("ab12c-de34f") == "AB12C-DE34F"
    assert normalize_pairing_code("AB12C-DE34F") == code
    # Crockford: I/L read as 1, O as 0, dashes/space are presentation only.
    assert normalize_pairing_code("IOL1") == "1011"
    assert normalize_pairing_code(" AB12C DE34F ") == code


def test_hash_is_unpadded_base64url_sha256_of_the_canonical_code() -> None:
    code = generate_pairing_code()
    digest = pairing_code_hash(display_pairing_code(code))
    assert len(digest) == 43
    assert "=" not in digest and "+" not in digest and "/" not in digest
    assert digest == pairing_code_hash(code)
    assert digest == pairing_code_hash(f" {code[:5].lower()}-{code[5:].lower()} ")


def test_hash_matches_the_relay_implementation_exactly() -> None:
    """Drift between the two copies would silently break every pairing."""
    relay = pytest.importorskip("nini_relay.pairing")
    samples = ["ABCDE-FGHJK", "01234-56789", "zzzzz-11111", "AB12C-DE34F"]
    for sample in samples:
        assert pairing_code_hash(sample) == relay.pairing_code_hash(sample)
        assert display_pairing_code(sample) == relay.display_pairing_code(sample)
        assert normalize_pairing_code(sample) == relay.normalize_pairing_code(sample)


# ------------------------------------------------------------------- pairing API
def test_pair_endpoint_registers_only_a_hash(workspace: Path, tmp_path: Path) -> None:
    from test_relay import relay_harness, wait_until

    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        calls.append((url, payload))
        return 200, {"expires_at": "2026-12-02T05:00:00Z", "single_use": payload["single_use"]}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                default = await api.post("/api/relay/pair")
                single = await api.post("/api/relay/pair", json={"single_use": True, "ttl": 90})

            assert default.status_code == 200, default.text
            body = default.json()
            assert body["single_use"] is False
            assert body["expires_at"] == "2026-12-02T05:00:00Z"
            assert re.fullmatch(r"[0-9A-Z]{5}-[0-9A-Z]{5}", body["code"])

            url, payload = calls[0]
            assert url.endswith("/v1/pairing/register"), url
            assert payload["code_hash"] == pairing_code_hash(body["code"])
            assert body["code"].replace("-", "") not in json.dumps(payload), (
                "no plaintext on the wire"
            )
            assert "ttl" not in payload

            assert single.status_code == 200
            assert calls[1][1]["single_use"] is True
            assert calls[1][1]["ttl"] == 90

    import asyncio

    asyncio.run(scenario())


def test_pair_falls_back_to_a_v12_relay(workspace: Path, tmp_path: Path) -> None:
    """A relay without `/v1/pairing/register` still gets the old 6-digit flow."""
    from test_relay import relay_harness, wait_until

    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        calls.append((url, payload))
        if url.endswith("/v1/pairing/register"):
            return 404, {"detail": "Not Found"}
        return 200, {"code": "123456", "expires_at": "2026-12-02T05:00:00Z"}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                response = await api.post("/api/relay/pair")
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["code"] == "123456"
            # T872: the legacy v1.2 answer carries the same stable addressing key
            # as the register path (and the roster row it becomes).
            assert re.fullmatch(r"[0-9a-f]{32}", body["pairing_id"]), body
            assert body["pairing_id"] == h.relay.pairing.entry_for(body["id"]).id
            assert [call[0].rsplit("/v1/", 1)[-1] for call in calls] == [
                "pairing/register",
                "pairing",
            ]

    import asyncio

    asyncio.run(scenario())


def test_pair_maps_a_relay_refusal_to_502(workspace: Path, tmp_path: Path) -> None:
    from test_relay import relay_harness, wait_until

    def refusing_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 401, {"code": "machine_not_registered", "message": "connect /v1/agent first"}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", pairing_post=refusing_post) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                response = await api.post("/api/relay/pair")
            assert response.status_code == 502
            assert response.json()["code"] == "relay_error"

    import asyncio

    asyncio.run(scenario())


def test_pair_is_503_when_the_relay_is_disabled(workspace: Path, tmp_path: Path) -> None:
    from fastapi.testclient import TestClient
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.relay import RelayClient
    from nini_service.runtime_stub import MemoryRuntime
    from test_relay import relay_config

    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False)
    disabled = RelayClient(settings, relay_config(enabled=False))
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace), relay=disabled)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        response = client.post("/api/relay/pair")
    assert response.status_code == 503
    assert response.json()["code"] == "relay_offline"


# -------------------------------------------------------------------- rotation
def test_rotate_key_swaps_persists_and_redials(workspace: Path, tmp_path: Path) -> None:
    from nini_service.relay import machine_path
    from test_relay import relay_harness, wait_until

    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_control(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        calls.append((url, payload))
        return 200, {"rotated": True, "machine": payload["machine"]}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", control_post=fake_control) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            old_key = h.relay.config.machine_key
            async with await h.api() as api:
                response = await api.post("/api/relay/rotate-key")
            assert response.status_code == 200, response.text
            body = response.json()
            # T907: the response carries no credential; the new key is read back
            # from the relay request the daemon itself sent and from machine.json.
            assert set(body) == {"rotated_at"}, body
            assert "machine_key" not in response.text
            new_key = calls[0][1]["new_key"]
            assert new_key != old_key and len(new_key) == 43
            assert body["rotated_at"].endswith("Z")

            # the relay was asked with the old key (that is the §19 authentication)
            url, payload = calls[0]
            assert url.endswith("/v1/machine/rotate")
            assert payload == {"machine": "mac-test", "old_key": old_key, "new_key": new_key}

            # persisted where a restart will read it
            path = machine_path(h.app.state.settings.home)
            stored = json.loads(path.read_text(encoding="utf-8"))
            assert stored["machine_key"] == new_key
            assert stored["machine_id"] == "mac-test"
            assert stored["enabled"] is True
            assert stat.S_IMODE(path.stat().st_mode) == 0o600

            # and the next dial uses it
            await wait_until(lambda: len(h.connector.urls) >= 2, label="redial")
            assert f"key={new_key}" in h.connector.urls[-1]
            assert old_key not in h.connector.urls[-1]

    import asyncio

    asyncio.run(scenario())


def test_rotate_key_keeps_the_old_key_when_the_relay_refuses(
    workspace: Path, tmp_path: Path
) -> None:
    from nini_service.relay import machine_path
    from test_relay import relay_harness, wait_until

    def refusing_control(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 401, {"code": "invalid_key", "message": "machine key mismatch"}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", control_post=refusing_control) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            old_key = h.relay.config.machine_key
            async with await h.api() as api:
                response = await api.post("/api/relay/rotate-key")
            assert response.status_code == 502
            assert response.json()["code"] == "relay_error"
            assert h.relay.config.machine_key == old_key, "a failed rotation must not lose access"
            path = machine_path(h.app.state.settings.home)
            if path.exists():
                assert json.loads(path.read_text())["machine_key"] == old_key

    import asyncio

    asyncio.run(scenario())


def test_rotate_key_needs_auth_and_a_relay(workspace: Path, tmp_path: Path) -> None:
    from fastapi.testclient import TestClient
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.relay import RelayClient
    from nini_service.runtime_stub import MemoryRuntime
    from test_relay import relay_config

    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False)
    relay = RelayClient(settings, relay_config(enabled=False))
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace), relay=relay)

    with TestClient(app) as client:  # no Authorization header
        unauthorized = client.post("/api/relay/rotate-key")
    assert unauthorized.status_code == 401

    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        offline = client.post("/api/relay/rotate-key")
    assert offline.status_code == 503
    assert offline.json()["code"] == "relay_offline"
