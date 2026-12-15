"""T1252 service security residuals: T904, T896, T897, T907 reverse assertions."""

from __future__ import annotations

import json
import re
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service import guest_policy as gp
from nini_service.__main__ import e2e_warning
from nini_service.config import Settings


def test_t896_relay_status_response_is_exactly_the_whitelisted_fields(client: Any) -> None:
    """T896: `/api/relay/status` stays admin-free only while its shape is fixed.

    A field whitelist (exact key equality) means adding anything that could
    identify a person (`user_name`, `label`, …) requires updating this test and
    re-justifying why the endpoint is still a `pairing.manage` read, not an
    `admin_required` one.
    """
    response = client.get("/api/relay/status")
    assert response.status_code == 200, response.text
    assert set(response.json()) == {
        "enabled",
        "connected",
        "relay_url",
        "machine_id",
        "paired_clients",
        "pairings",
        "source",
        "default_url",
    }, response.json()


def test_t897_admin_rule_coverage_rejects_an_unregistered_relay_route() -> None:
    """T897: the startup validator fails hard when a relay route escapes the table."""

    class FakeRoute:
        def __init__(self, path: str, methods: set[str]) -> None:
            self.path = path
            self.methods = methods

    with pytest.raises(RuntimeError, match="not covered by ADMIN_ONLY_RULES"):
        gp.check_admin_rule_coverage(
            [
                FakeRoute("/api/relay/status", {"GET"}),
                FakeRoute("/api/relay/sneaky", {"POST"}),
            ]
        )
    # The exempt status route and a covered admin route pass.
    gp.check_admin_rule_coverage(
        [
            FakeRoute("/api/relay/status", {"GET"}),
            FakeRoute("/api/relay/pair", {"POST"}),
            FakeRoute("/api/relay/pairings/{pairing_id}", {"PATCH", "DELETE"}),
        ]
    )


def test_t904_info_exposes_e2e_mode_and_off_prints_a_warning(app: Any, client: Any) -> None:
    """T904 option A: `NINI_E2E=off` is visible in /api/info and on startup."""
    info = client.get("/api/info").json()
    assert info["e2e"] == "off", info.get("e2e")
    lines = e2e_warning(app.state.settings)
    blob = "\n".join(lines)
    assert "NINI_E2E=off" in blob
    assert "already-paired" in blob and "reconnect" in blob
    required = Settings(home=app.state.settings.home, workspace=app.state.settings.workspace)
    assert required.e2e == "required"
    assert e2e_warning(required) == []


def test_t904_e2e_required_is_reported_as_required(app_factory: Any) -> None:
    app = app_factory(e2e="required")
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert client.get("/api/info").json()["e2e"] == "required"


def test_t907_rotate_key_response_has_no_credential_or_secret_shaped_string(
    client: Any, app: Any, monkeypatch: Any
) -> None:
    """T907 reverse assertion: no `machine_key`, no 32+ url-safe secret in the body."""
    import nini_service.relay as relay_mod

    calls: list[dict[str, Any]] = []

    def fake_control(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        calls.append(payload)
        return 200, {"rotated": True}

    async def noop_reconnect() -> None:
        return None

    from dataclasses import replace

    monkeypatch.setattr(
        app.state.relay,
        "config",
        replace(
            app.state.relay.config,
            relay_url="ws://relay.test:47001",
            enabled=True,
            allow=True,
            pinned=True,
            source="file",
        ),
    )
    monkeypatch.setattr(app.state.relay, "_control_post", fake_control)
    monkeypatch.setattr(app.state.relay, "reconnect", noop_reconnect)
    response = client.post("/api/relay/rotate-key")
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"rotated_at"}, body
    text = json.dumps(body)
    assert "machine_key" not in text
    assert calls and calls[0]["new_key"] not in text
    assert calls[0]["old_key"] not in text
    # No 32+ url-safe token-shaped run (the old body was exactly `token_urlsafe(32)`).
    assert re.search(r"[A-Za-z0-9_-]{32,}", text) is None, text
    assert relay_mod.generate_machine_key() not in text


def test_t897_router_dependency_refuses_a_guest_on_admin_route(app: Any) -> None:
    """T897: the REST router dependency reads `ADMIN_ONLY_RULES` itself.

    `call_asgi` goes straight to the router with a guest actor, bypassing
    `rpc._guest_gate` on purpose: no handler calls `_require_pairing_admin` any
    more, so a 403 here can only come from the router-level dependency.
    """
    from nini_service.rpc import call_asgi

    async def scenario() -> None:
        entry = app.state.relay.pairing.add("AAAAA-BBBBB")
        actor = {"kind": "guest", "code_id": entry.code_sha256, "channel": "ch-t897"}
        headers = [(b"authorization", f"Bearer {app.state.token_store.read()}".encode())]
        status, body, _ = await call_asgi(
            app,
            method="POST",
            path="/api/relay/rotate-key",
            headers=headers,
            actor=actor,
        )
        data = json.loads(body)
        assert status == 403, (status, data)
        assert data["code"] == "admin_required", data
        assert data["reason"] == "admin_required", data
        # The one exempt relay route stays a member read.
        ok_status, ok_body, _ = await call_asgi(
            app,
            method="GET",
            path="/api/relay/status",
            headers=headers,
            actor=actor,
        )
        assert ok_status == 200, (ok_status, ok_body)

    import asyncio

    asyncio.run(scenario())
