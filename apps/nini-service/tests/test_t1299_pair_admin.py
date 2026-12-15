"""T1299 — `POST /api/relay/pair {"admin": true}` mints a super-admin code.

A pairing code normally lands on a `ROLE_MEMBER` guest.  With the explicit
`admin` flag (and only from an already-authenticated super admin — the route
gate in `_pairing_admin_gate` still decides who may call it), the new code's
owner row is created with `role == "admin"`, so after handshake
`resolve_actor` / `is_super_admin` answer true and admin-only routes such as
`GET /api/relay/pairings` admit it.

The default (no `admin` field) stays `member`, and a member guest is still
refused with `403 admin_required`.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import pytest
from nini_service import guest_policy as gp
from nini_service.pairing_store import ROLE_ADMIN, ROLE_MEMBER, code_sha256
from nini_service.rpc import handle_rpc


def _fake_post(calls: list[tuple[str, dict[str, Any]]] | None = None):
    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        if calls is not None:
            calls.append((url, payload))
        return 200, {"expires_at": "2026-12-16T05:00:00Z", "single_use": payload["single_use"]}

    return fake_post


async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    import json

    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return json.loads(json.dumps(await handle_rpc(app, frame, actor), default=str))


@pytest.mark.asyncio
async def test_admin_pair_code_resolves_to_a_super_admin_guest(
    workspace: Path, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    from test_relay import relay_harness, wait_until

    calls: list[tuple[str, dict[str, Any]]] = []
    async with relay_harness(
        workspace,
        tmp_path / "home",
        pairing_post=_fake_post(calls),
        policy=None,
        allow_all_guest=False,
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            with caplog.at_level(logging.DEBUG):
                response = await api.post("/api/relay/pair", json={"admin": True})

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["role"] == ROLE_ADMIN, body

        digest = code_sha256(body["code"])
        store = h.relay.pairing
        assert store.role_for_code(digest) == ROLE_ADMIN

        actor = {"kind": "guest", "code_id": digest, "channel": "ch"}
        resolved = gp.resolve_actor(h.app.state, actor)
        assert resolved["role"] == ROLE_ADMIN, resolved
        assert gp.is_super_admin(resolved) is True

        roster = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert roster["status"] == 200, roster

        # The plaintext code still never reaches logs or the relay wire.
        canonical = body["code"].replace("-", "")
        assert canonical not in caplog.text
        assert canonical not in str(calls)
        assert body["code"] not in caplog.text


@pytest.mark.asyncio
async def test_default_pair_code_stays_a_member_guest(workspace: Path, tmp_path: Path) -> None:
    from test_relay import relay_harness, wait_until

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=_fake_post(), policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            response = await api.post("/api/relay/pair")

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["role"] == ROLE_MEMBER, body

        digest = code_sha256(body["code"])
        store = h.relay.pairing
        assert store.role_for_code(digest) == ROLE_MEMBER

        actor = {"kind": "guest", "code_id": digest, "channel": "ch"}
        resolved = gp.resolve_actor(h.app.state, actor)
        assert resolved["role"] == ROLE_MEMBER, resolved
        assert gp.is_super_admin(resolved) is False

        refused = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert refused["status"] == 403, refused
        assert refused["body"]["code"] == "admin_required", refused


@pytest.mark.asyncio
async def test_a_member_cannot_ask_for_an_admin_code(workspace: Path, tmp_path: Path) -> None:
    """The route gate is unchanged: `admin: true` in the body is not a key."""
    from nini_service.pairing_store import ROLE_ADMIN as ADMIN
    from test_relay import relay_harness, wait_until

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=_fake_post(), policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        store = h.relay.pairing
        user = store.create_user(name="访客")
        store.add_code(user.id, "AB12C-DE34F")
        actor = {"kind": "guest", "code_id": code_sha256("AB12C-DE34F"), "channel": "ch"}

        refused = await _call(h.app, "POST", "/api/relay/pair", {"admin": True}, actor=actor)
        assert refused["status"] == 403, refused
        assert refused["body"]["code"] == "admin_required", refused
        # No admin code slipped through on the side.
        assert [u.role for u in store.users() if u.role == ADMIN] == []


def test_add_with_admin_role_only_applies_to_a_new_user(workspace: Path, tmp_path: Path) -> None:
    """Re-adding an existing member code with admin=True must not promote it."""
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.relay import RelayClient
    from nini_service.runtime_stub import MemoryRuntime
    from test_relay import relay_config

    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False)
    disabled = RelayClient(settings, relay_config(enabled=False))
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace), relay=disabled)
    store = app.state.relay.pairing

    store.add("AB12C-DE34F")
    assert store.role_for_code(code_sha256("AB12C-DE34F")) == ROLE_MEMBER

    # Existing code + admin requested: the existing user keeps its role.
    store.add("AB12C-DE34F", role=ROLE_ADMIN)
    assert store.role_for_code(code_sha256("AB12C-DE34F")) == ROLE_MEMBER

    # A brand-new code asked for as admin does land on an admin user.
    store.add("ZZ999-11111", role=ROLE_ADMIN)
    assert store.role_for_code(code_sha256("ZZ999-11111")) == ROLE_ADMIN

    # Default add of a brand-new code stays a member.
    store.add("Q1W2E-3R4T5")
    assert store.role_for_code(code_sha256("Q1W2E-3R4T5")) == ROLE_MEMBER


@pytest.mark.asyncio
async def test_admin_pair_refuses_when_the_code_collides_with_a_member_entry(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Refuse rather than silently hand back a member code labelled admin."""
    import nini_service.relay as relay_mod
    from test_relay import relay_harness, wait_until

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=_fake_post(), policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        store = h.relay.pairing
        store.add("AB12C-DE34F")  # existing member holding the code we will "generate"
        monkeypatch.setattr(relay_mod, "generate_pairing_code", lambda: "AB12CDE34F")

        async with await h.api() as api:
            response = await api.post("/api/relay/pair", json={"admin": True})

        assert response.status_code == 502, response.text
        assert response.json()["code"] == "relay_error"
        assert store.role_for_code(code_sha256("AB12C-DE34F")) == ROLE_MEMBER
