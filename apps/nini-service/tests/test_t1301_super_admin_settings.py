"""T1301 — restart / identity / import are super-admin only (host or admin guest).

A member guest must be refused at the role gate **before** the capability map,
even when every capability bit is granted; an admin guest passes on role alone
(no extra capability bit), just like pairing administration (§49).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from nini_service import guest_policy as gp
from nini_service import restart_api

CODE_A = "AB12C-DE34F"
CODE_B = "ZZ999-11111"


def _digest(code: str) -> str:
    from nini_service.pairing_store import code_sha256

    return code_sha256(code)


def _guest_actor(code: str) -> dict[str, Any]:
    return {"kind": "guest", "code_id": _digest(code), "channel": "ch"}


async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    from nini_service.rpc import handle_rpc

    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return json.loads(json.dumps(await handle_rpc(app, frame, actor), default=str))


def _add_member(app: Any, code: str) -> str:
    store = app.state.relay.pairing
    user = store.create_user(name="访客")
    store.add_code(user.id, code)
    return user.id


def _add_admin(app: Any, code: str) -> str:
    store = app.state.relay.pairing
    user = store.create_user(name="管理员")
    store.set_role(user.id, "admin")
    store.add_code(user.id, code)
    return user.id


async def _harness(workspace: Path, home: Path, **kwargs: Any) -> Any:
    from test_relay import relay_harness

    return relay_harness(workspace, home, **kwargs)


def _all_allow_policy() -> dict[str, Any]:
    return {"default": {cap: "allow" for cap in gp.CAPABILITIES}, "codes": {}}


# --------------------------------------------------------------- the table
def test_admin_only_rules_cover_service_import_and_identity() -> None:
    cases = [
        ("POST", "/api/service/restart"),
        ("GET", "/api/import/opencode/status"),
        ("POST", "/api/import/opencode"),
        ("GET", "/api/identity"),
        ("PUT", "/api/identity"),
        ("DELETE", "/api/identity"),
    ]
    for method, path in cases:
        assert gp.is_admin_only(method, path), f"{method} {path} escaped ADMIN_ONLY_RULES"
    # Neighbouring paths are not caught by accident.
    assert not gp.is_admin_only("GET", "/api/services")
    assert not gp.is_admin_only("POST", "/api/agents/a1/sessions/import")


def test_every_live_service_import_identity_route_is_admin_only() -> None:
    from nini_service.identity_api import router as identity_router
    from nini_service.restart_api import router as restart_router
    from nini_service.routes import router as api_router

    live = [*api_router.routes, *restart_router.routes, *identity_router.routes]
    protected = ("/api/service", "/api/import", "/api/identity")
    seen: set[tuple[str, str]] = set()
    for route in live:
        path = str(getattr(route, "path", "") or "")
        if not path.startswith(protected):
            continue
        sample = path.replace("{agent_id}", "a1")
        for verb in sorted(str(m).upper() for m in (getattr(route, "methods", None) or ())):
            if verb in {"HEAD", "OPTIONS"}:
                continue
            seen.add((verb, sample))
            assert gp.is_admin_only(verb, sample), f"{verb} {path} escaped ADMIN_ONLY_RULES"
    assert ("POST", "/api/service/restart") in seen
    assert ("POST", "/api/import/opencode") in seen
    assert ("GET", "/api/import/opencode/status") in seen
    assert ("GET", "/api/identity") in seen
    assert ("PUT", "/api/identity") in seen
    assert ("DELETE", "/api/identity") in seen


def test_route_rule_mappings_are_kept_for_backwards_compatibility() -> None:
    assert gp.required_capabilities("POST", "/api/service/restart") == ("restart",)
    assert gp.required_capabilities("POST", "/api/import/opencode") == ("imports.run",)
    assert gp.required_capabilities("GET", "/api/import/opencode/status") == ("imports.run",)
    assert gp.required_capabilities("GET", "/api/identity") is None


# ------------------------------------------------------- member refusal via rpc
@pytest.mark.asyncio
async def test_member_guest_is_refused_admin_required_and_nothing_runs(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A member is refused even when every capability bit is allow."""
    spawned: list[Any] = []
    imported: list[Any] = []
    monkeypatch.setattr(restart_api, "_popen", lambda *a, **k: spawned.append((a, k)))
    monkeypatch.setattr(restart_api, "_stop", lambda: None)
    monkeypatch.setattr(restart_api, "SELF_STOP_DELAY_S", 3600.0)

    async with await _harness(
        workspace,
        tmp_path / "home",
        policy=_all_allow_policy(),
        allow_all_guest=False,
    ) as h:
        _add_member(h.app, CODE_A)
        actor = _guest_actor(CODE_A)

        async def fake_run(options: Any) -> dict[str, Any]:
            imported.append(options)
            return {"ok": True}

        monkeypatch.setattr(h.app.state.importer, "run", fake_run)
        home = h.app.state.settings.home
        home.mkdir(parents=True, exist_ok=True)
        identity_file = home / "SOUL.md"
        identity_file.write_text("before\n", encoding="utf-8")

        cases = [
            ("POST", "/api/service/restart", {"wait": False}),
            ("POST", "/api/import/opencode", {"dry_run": True}),
            ("GET", "/api/import/opencode/status", None),
            ("GET", "/api/identity", None),
            ("PUT", "/api/identity", {"file": "SOUL.md", "content": "after\n"}),
            ("DELETE", "/api/identity", None),
        ]
        for method, path, body in cases:
            answer = await _call(h.app, method, path, body, actor=actor)
            assert answer["status"] == 403, (method, path, answer)
            assert answer["body"]["code"] == "admin_required", (method, path, answer)
            assert answer["body"]["reason"] == "admin_required", (method, path, answer)
            assert answer["body"]["capability"] is None, (method, path, answer)

        assert spawned == [], "a refused restart must not spawn a helper"
        assert imported == [], "a refused import must not run the importer"
        assert identity_file.read_text(encoding="utf-8") == "before\n"
        assert not (home / "service.json").exists()
        assert not (home / "service.restart.lock").exists()

        recent = h.app.state.guest_audit.recent()
        paths = {row["path"] for row in recent if row["type"] == "guest.denied"}
        for _method, path, _body in cases:
            assert path in paths, (path, recent)


# ------------------------------------------------------- admin pass via rpc
@pytest.mark.asyncio
async def test_admin_guest_passes_service_import_and_identity_by_role_alone(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """role=admin is the whole gate — the default policy grants none of these bits."""
    spawned: list[Any] = []
    imported: list[Any] = []
    monkeypatch.setattr(restart_api, "_popen", lambda *a, **k: spawned.append((a, k)))
    monkeypatch.setattr(restart_api, "_stop", lambda: None)
    monkeypatch.setattr(restart_api, "SELF_STOP_DELAY_S", 3600.0)

    async with await _harness(
        workspace,
        tmp_path / "home",
        policy=None,
        allow_all_guest=False,
    ) as h:
        _add_admin(h.app, CODE_A)
        actor = _guest_actor(CODE_A)

        async def fake_run(options: Any) -> dict[str, Any]:
            imported.append(options)
            return {"sessions_imported": 0, "messages_imported": 0}

        monkeypatch.setattr(h.app.state.importer, "run", fake_run)

        restarted = await _call(h.app, "POST", "/api/service/restart", {"wait": False}, actor=actor)
        assert restarted["status"] == 202, restarted
        assert len(spawned) == 1

        scan = await _call(h.app, "POST", "/api/import/opencode", {"dry_run": True}, actor=actor)
        assert scan["status"] == 200, scan
        assert len(imported) == 1
        status = await _call(h.app, "GET", "/api/import/opencode/status", actor=actor)
        assert status["status"] == 200, status

        read = await _call(h.app, "GET", "/api/identity", actor=actor)
        assert read["status"] == 200, read
        wrote = await _call(
            h.app,
            "PUT",
            "/api/identity",
            {"file": "SOUL.md", "content": "admin-edit\n"},
            actor=actor,
        )
        assert wrote["status"] == 200, wrote
        deleted = await _call(h.app, "DELETE", "/api/identity", actor=actor)
        assert deleted["status"] == 200, deleted
        assert deleted["body"]["removed"] >= 1, deleted


# --------------------------------------------- REST router dependencies too
def test_rest_routers_refuse_member_even_without_rpc_guest_gate(
    workspace: Path, tmp_path: Path
) -> None:
    """`call_asgi` bypasses `_guest_gate`; the router dependency must still refuse."""
    from nini_service.rpc import call_asgi

    async def scenario() -> None:
        async with await _harness(
            workspace,
            tmp_path / "home",
            policy=_all_allow_policy(),
            allow_all_guest=False,
        ) as h:
            _add_member(h.app, CODE_A)
            actor = _guest_actor(CODE_A)
            headers = [(b"authorization", f"Bearer {h.app.state.token_store.read()}".encode())]
            for method, path, body in (
                ("POST", "/api/service/restart", b"{}"),
                ("POST", "/api/import/opencode", b"{}"),
                ("GET", "/api/identity", b""),
                ("PUT", "/api/identity", b'{"file":"SOUL.md","content":"x"}'),
                ("DELETE", "/api/identity", b""),
            ):
                status, raw, _ = await call_asgi(
                    h.app,
                    method=method,
                    path=path,
                    body=body,
                    headers=headers,
                    actor=actor,
                )
                assert status == 403, (method, path, status, raw)
                data = json.loads(raw)
                assert data["code"] == "admin_required", (method, path, data)
                assert data["reason"] == "admin_required", (method, path, data)

    asyncio.run(scenario())
