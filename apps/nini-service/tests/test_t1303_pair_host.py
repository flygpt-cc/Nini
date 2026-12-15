"""T1303 — `nini pair --host` mints a host-level pairing code.

Semantics pinned here:

* a host-role guest (`guest_users.role == "host"`, minted only through
  `POST /api/relay/pair {"host": true}` by a real host) is **host equivalent**
  for every runtime ability: full host effective matrix (`source: "host"`),
  every session visible/addressable, every event delivered, approvals visible
  and resolvable, quota exempt, create binds no `owner_code_id`;
* the two host-only management APIs stay local-host-only:
  `/api/policy/**` and `/api/guest/**` answer `403 host_only`;
* `/api/info.actor_role` reports `"admin"` for a host-role guest so clients do
  not render the local-only policy/roster UI;
* an admin guest cannot mint a host code (`403`), a member still hits
  `admin_required`, collisions never promote an existing user, and
  `PATCH /api/guest/users/{id}/role` rejects `host` with `422 invalid_guest`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service import guest_policy as gp
from nini_service import pairing_store
from nini_service.app import create_app
from nini_service.approvals import may_answer_question
from nini_service.config import Settings
from nini_service.pairing_store import (
    ROLE_ADMIN,
    ROLE_MEMBER,
    GuestStoreError,
    code_sha256,
)
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime
from nini_service.ws import serve_stream

ROLE_HOST = gp.ROLE_HOST
CODE_HOST = "HOST1-AAAAA"
CODE_MEMBER = "MEM01-AAAAA"
CODE_ADMIN = "ADM01-AAAAA"


# ------------------------------------------------------------------- helpers
def _fake_post(calls: list[tuple[str, dict[str, Any]]] | None = None):
    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        if calls is not None:
            calls.append((url, payload))
        return 200, {"expires_at": "2026-12-16T05:00:00Z", "single_use": payload["single_use"]}

    return fake_post


def _app(workspace: Path, tmp_path: Path) -> Any:
    settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off", watch_files=False)
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def _frame(method: str, path: str, fid: str = "r", body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": fid, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return json.loads(
        json.dumps(await handle_rpc(app, _frame(method, path, body=body), actor), default=str)
    )


def _guest_actor(code: str) -> dict[str, Any]:
    return {"kind": "guest", "code_id": code_sha256(code), "channel": "ch"}


def _add_user(app: Any, code: str, role: str | None = None) -> str:
    store = app.state.relay.pairing
    store.add(code, **({"role": role} if role is not None else {}))
    return code_sha256(code)


class _FakeSocket:
    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []
        self._incoming: asyncio.Queue[str | None] = asyncio.Queue()

    async def send_json(self, data: Any) -> None:
        self.frames.append(data)

    async def send_text(self, text: str) -> None:
        return None

    async def receive_text(self) -> str:
        item = await self._incoming.get()
        if item is None:
            raise RuntimeError("socket closed")
        return item

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self._incoming.put_nowait(None)

    def sessions(self) -> set[str]:
        return {str(f["session"]) for f in self.frames if f.get("session")}


async def _until(predicate, timeout: float = 3.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out")


@contextlib.asynccontextmanager
async def _stream(app: Any, actor: dict[str, Any]) -> AsyncIterator[_FakeSocket]:
    socket = _FakeSocket()
    task = asyncio.create_task(serve_stream(socket, app, 0, actor))
    try:
        await _until(lambda: any(f.get("type") == "server.hello" for f in socket.frames))
        yield socket
    finally:
        await socket.close()
        task.cancel()
        with contextlib.suppress(BaseException):
            await task


# --------------------------------------------------------------- mint / roles
@pytest.mark.asyncio
async def test_pair_in_rejects_admin_and_host_together(workspace: Path, tmp_path: Path) -> None:
    from test_relay import relay_harness, wait_until

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=_fake_post(), policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            response = await api.post("/api/relay/pair", json={"admin": True, "host": True})
        assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_host_pair_request_mints_a_host_role_guest(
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
            response = await api.post("/api/relay/pair", json={"host": True})

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["role"] == ROLE_HOST, body

        digest = code_sha256(body["code"])
        store = h.relay.pairing
        assert store.role_for_code(digest) == ROLE_HOST
        assert pairing_store.ROLES == (ROLE_MEMBER, ROLE_ADMIN, ROLE_HOST)

        actor = {"kind": "guest", "code_id": digest, "channel": "ch"}
        resolved = gp.resolve_actor(h.app.state, actor)
        assert resolved["role"] == ROLE_HOST, resolved
        assert gp.is_host_access(resolved) is True
        assert gp.is_super_admin(resolved) is True
        # The client must not render local-only /api/policy + /api/guest UI.
        assert gp.actor_role(resolved) == ROLE_ADMIN

        # The plaintext code never reaches the relay wire or logs.
        canonical = body["code"].replace("-", "")
        assert canonical not in caplog.text
        assert canonical not in json.dumps(calls)


@pytest.mark.asyncio
async def test_host_can_still_mint_an_admin_code(workspace: Path, tmp_path: Path) -> None:
    from test_relay import relay_harness, wait_until

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=_fake_post(), policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            response = await api.post("/api/relay/pair", json={"admin": True})
        assert response.status_code == 200, response.text
        assert response.json()["role"] == ROLE_ADMIN


@pytest.mark.asyncio
async def test_admin_guest_cannot_mint_a_host_code(workspace: Path, tmp_path: Path) -> None:
    from test_relay import relay_harness, wait_until

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=_fake_post(), policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        store = h.relay.pairing
        store.add(CODE_ADMIN, role=ROLE_ADMIN)
        store.add(CODE_MEMBER)
        admin = _guest_actor(CODE_ADMIN)
        member = _guest_actor(CODE_MEMBER)

        # Admin guest keeps its admin ability...
        minted = await _call(h.app, "POST", "/api/relay/pair", {"admin": True}, actor=admin)
        assert minted["status"] == 200, minted
        assert minted["body"]["role"] == ROLE_ADMIN

        # ...but asking for a host-level code is refused, not downgraded.
        refused = await _call(h.app, "POST", "/api/relay/pair", {"host": True}, actor=admin)
        assert refused["status"] == 403, refused
        assert refused["body"]["code"] == "guest_forbidden", refused
        assert refused["body"]["reason"] == "host_only", refused
        assert [u.role for u in store.users() if u.role == ROLE_HOST] == []

        # Member is still stopped by the admin gate, for both body flags.
        for body in ({"host": True}, {"admin": True}):
            denied = await _call(h.app, "POST", "/api/relay/pair", body, actor=member)
            assert denied["status"] == 403, denied
            assert denied["body"]["code"] == "admin_required", denied


def test_pairing_store_host_role_never_promotes_an_existing_code(
    workspace: Path, tmp_path: Path
) -> None:
    app = _app(workspace, tmp_path)
    store = app.state.relay.pairing
    store.add(CODE_MEMBER)
    assert store.role_for_code(code_sha256(CODE_MEMBER)) == ROLE_MEMBER

    store.add(CODE_MEMBER, role=ROLE_HOST)
    assert store.role_for_code(code_sha256(CODE_MEMBER)) == ROLE_MEMBER

    store.add(CODE_HOST, role=ROLE_HOST)
    assert store.role_for_code(code_sha256(CODE_HOST)) == ROLE_HOST

    with pytest.raises(GuestStoreError):
        store.add(CODE_ADMIN, role="root")


@pytest.mark.asyncio
async def test_host_pair_refuses_when_the_code_collides_with_an_existing_entry(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import nini_service.relay as relay_mod
    from test_relay import relay_harness, wait_until

    cases = [
        (CODE_MEMBER, None, "host"),
        ("ADM02-AAAAA", ROLE_ADMIN, "host"),
        ("HST02-AAAAA", ROLE_HOST, "admin"),
    ]
    for code, existing_role, requested in cases:
        async with relay_harness(
            workspace,
            tmp_path / f"home-{code}",
            pairing_post=_fake_post(),
            policy=None,
            allow_all_guest=False,
        ) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            store = h.relay.pairing
            store.add(code, **({"role": existing_role} if existing_role is not None else {}))
            monkeypatch.setattr(
                relay_mod, "generate_pairing_code", lambda c=code: c.replace("-", "")
            )
            body = {"host": True} if requested == "host" else {"admin": True}

            async with await h.api() as api:
                response = await api.post("/api/relay/pair", json=body)

            assert response.status_code == 502, (code, requested, response.text)
            assert response.json()["code"] == "relay_error"
            assert store.role_for_code(code_sha256(code)) == (existing_role or ROLE_MEMBER)


@pytest.mark.asyncio
async def test_legacy_pairing_fallback_carries_the_host_role(
    workspace: Path, tmp_path: Path
) -> None:
    from test_relay import relay_harness, wait_until

    def legacy_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        if url.endswith("/v1/pairing/register"):
            return 404, {"message": "not found"}
        return 200, {"code": "LEG01-AAAAA", "expires_at": "2026-12-16T05:00:00Z"}

    async with relay_harness(
        workspace, tmp_path / "home", pairing_post=legacy_post, policy=None, allow_all_guest=False
    ) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            response = await api.post("/api/relay/pair", json={"host": True})
        assert response.status_code == 200, response.text
        assert response.json()["role"] == ROLE_HOST
        assert h.relay.pairing.role_for_code(code_sha256("LEG01-AAAAA")) == ROLE_HOST


def test_patch_guest_role_still_rejects_host(workspace: Path, tmp_path: Path) -> None:
    app = _app(workspace, tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        user = client.post("/api/guest/users", json={"name": "甲"}).json()["user"]
        response = client.patch(f"/api/guest/users/{user['id']}/role", json={"role": "host"})
        assert response.status_code == 422, response.text
        assert response.json()["code"] == "invalid_guest"
        assert app.state.relay.pairing.user(user["id"]).role == ROLE_MEMBER


# ------------------------------------------------------------ host semantics
@pytest.mark.asyncio
async def test_host_role_guest_info_reports_host_matrix_and_admin_actor_role(
    workspace: Path, tmp_path: Path
) -> None:
    app = _app(workspace, tmp_path)
    store = app.state.relay.pairing
    store.add(CODE_HOST, role=ROLE_HOST)

    host = await _call(app, "GET", "/api/info")
    access = await _call(app, "GET", "/api/info", actor=_guest_actor(CODE_HOST))
    assert host["status"] == access["status"] == 200
    assert access["body"]["actor_role"] == ROLE_ADMIN
    assert access["body"]["effective"] == host["body"]["effective"]
    assert access["body"]["effective"]["source"] == "host"
    assert access["body"]["capabilities"] == host["body"]["capabilities"]


@pytest.mark.asyncio
async def test_host_role_guest_sees_every_session_and_creates_without_owner(
    workspace: Path, tmp_path: Path
) -> None:
    app = _app(workspace, tmp_path)
    app.state.relay.pairing.add(CODE_HOST, role=ROLE_HOST)
    runtime = app.state.runtime
    host_work = await runtime.create_session(title="host work")
    shared = await runtime.create_session(title="echo", project_marker="echo")
    other_guest = await runtime.create_session(
        title="A own", cwd=str(workspace), owner_code_id="code-A"
    )
    actor = _guest_actor(CODE_HOST)

    listed = await _call(app, "GET", "/api/sessions?include=all", actor=actor)
    assert listed["status"] == 200, listed
    ids = {item["id"] for item in listed["body"]["items"]}
    assert {host_work.id, shared.id, other_guest.id} <= ids, ids

    for suffix in ("", "/snapshot", "/messages", "/children"):
        path = f"/api/sessions/{host_work.id}{suffix}"
        host_result = await _call(app, "GET", path)
        access_result = await _call(app, "GET", path, actor=actor)
        assert access_result["status"] == host_result["status"], (path, access_result)
        assert access_result["status"] in (200, 501), (path, access_result)

    created = await _call(
        app,
        "POST",
        "/api/sessions",
        {"title": "by host-access", "cwd": str(workspace), "agent": "nini"},
        actor=actor,
    )
    assert created["status"] == 201, created
    stored = runtime._sessions[created["body"]["id"]]
    assert stored.owner_code_id is None


@pytest.mark.asyncio
async def test_host_role_guest_receives_all_session_events(workspace: Path, tmp_path: Path) -> None:
    app = _app(workspace, tmp_path)
    app.state.relay.pairing.add(CODE_HOST, role=ROLE_HOST)
    runtime = app.state.runtime
    async with app.router.lifespan_context(app):
        host_work = await runtime.create_session(title="host work")
        shared = await runtime.create_session(title="echo", project_marker="echo")
        async with _stream(app, _guest_actor(CODE_HOST)) as socket:
            await app.state.stream.publish("message.created", host_work.id, {"x": 1})
            await app.state.stream.publish("message.created", shared.id, {"x": 2})
            await _until(lambda: {host_work.id, shared.id} <= socket.sessions())
            await app.state.stream.publish("file.changed", None, {"path": "/tmp/x"})
            await app.state.stream.publish("message.created", host_work.id, {"sentinel": True})
            await _until(
                lambda: any(
                    f.get("type") == "message.created"
                    and f.get("session") == host_work.id
                    and (f.get("data") or {}).get("sentinel")
                    for f in socket.frames
                )
            )


@pytest.mark.asyncio
async def test_host_role_guest_keeps_policy_and_guest_apis_host_only(
    workspace: Path, tmp_path: Path
) -> None:
    app = _app(workspace, tmp_path)
    app.state.relay.pairing.add(CODE_HOST, role=ROLE_HOST)
    actor = _guest_actor(CODE_HOST)
    for method, path in (
        ("GET", "/api/policy/guest"),
        ("PUT", "/api/policy/guest"),
        ("GET", "/api/guest/users"),
        ("POST", "/api/guest/users"),
    ):
        result = await _call(app, method, path, {} if method != "GET" else None, actor=actor)
        assert result["status"] == 403, (method, path, result)
        assert result["body"]["code"] == "guest_forbidden", (method, path, result)
        assert result["body"]["reason"] == "host_only", (method, path, result)


@pytest.mark.asyncio
async def test_host_role_guest_sees_and_settles_host_only_approvals(
    workspace: Path, tmp_path: Path
) -> None:
    app = _app(workspace, tmp_path)
    store = app.state.relay.pairing
    store.add(CODE_HOST, role=ROLE_HOST)
    store.add(CODE_MEMBER)
    async with app.router.lifespan_context(app):
        echo = await app.state.runtime.create_session(title="echo", project_marker="echo")
        approval = await app.state.approvals.create(
            app.state, _guest_actor(CODE_MEMBER), "files.write", session=echo.id
        )
        assert approval is not None

        actor = _guest_actor(CODE_HOST)
        listed = await _call(app, "GET", f"/api/permissions?session={echo.id}", actor=actor)
        assert listed["status"] == 200, listed
        assert approval.id in {item["id"] for item in listed["body"]["items"]}, listed

        read = await _call(app, "GET", f"/api/permissions/{approval.id}", actor=actor)
        assert read["status"] == 200, read
        assert read["body"]["host_only"] is True

        resolved = await _call(
            app,
            "POST",
            f"/api/permissions/{approval.id}",
            {"decision": "allow"},
            actor=actor,
        )
        assert resolved["status"] == 200, resolved
        assert resolved["body"]["ok"] is True
        assert app.state.approvals.lookup(approval.id).status == "resolved"


def test_host_role_guest_may_answer_any_question_card() -> None:
    actor = {"kind": "guest", "role": ROLE_HOST, "code_id": "digest"}
    for row in (
        {"author": {"kind": "host"}},
        {"author": {"kind": "guest", "id": "other"}},
        None,
    ):
        assert may_answer_question(row, actor, identity="someone-else") is True


# ----------------------------------------------------- admin/member regression
@pytest.mark.asyncio
async def test_admin_and_member_guests_keep_their_scope_and_guest_matrix(
    workspace: Path, tmp_path: Path
) -> None:
    app = _app(workspace, tmp_path)
    store = app.state.relay.pairing
    store.add(CODE_ADMIN, role=ROLE_ADMIN)
    store.add(CODE_MEMBER)
    runtime = app.state.runtime
    host_work = await runtime.create_session(title="host work")
    shared = await runtime.create_session(title="echo", project_marker="echo")
    host_effective = (await _call(app, "GET", "/api/info"))["body"]["effective"]

    for code, expected_role in ((CODE_ADMIN, ROLE_ADMIN), (CODE_MEMBER, ROLE_MEMBER)):
        actor = _guest_actor(code)
        info = await _call(app, "GET", "/api/info", actor=actor)
        assert info["status"] == 200, info
        assert info["body"]["actor_role"] == expected_role
        assert info["body"]["effective"]["source"] == "default"
        assert info["body"]["effective"] != host_effective
        assert "sessions.create" not in info["body"]["effective"]["capabilities"]

        listed = await _call(app, "GET", "/api/sessions", actor=actor)
        assert listed["status"] == 200, listed
        ids = {item["id"] for item in listed["body"]["items"]}
        assert shared.id in ids and host_work.id not in ids, ids
