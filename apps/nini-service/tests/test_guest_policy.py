"""Guest identity + capability policy (contract §43).

The bug this closes: `ws.serve_stream` used to accept `pty.*` frames from any
socket, and the relay reuses it, so a *paired guest* could open an interactive
shell on the host. Identity now comes from the pairing digest `server_handshake`
already matched (never from a peer address), and every write path consults
`guest-policy.json` before doing anything.

The relay transport tests in `test_relay.py` / `test_e2e.py` opt into an
allow-all policy because they measure the transport, not the policy; these
tests run against the **shipped default** (conversation allowed, machine
mutation denied) and assert the refusals.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import (
    ALLOW,
    CAPABILITIES,
    DEFAULT_ALLOW,
    DENY,
    GuestAudit,
    GuestPolicy,
    PolicyError,
    actor_from_socket,
    code_id_of,
    policy_path,
    required_capabilities,
)
from nini_service.relay import RelayClient
from nini_service.rpc import handle_rpc
from nini_service.runtime_stub import MemoryRuntime

CH = "ch_policy"


# ------------------------------------------------------------------ harness
class PlainBridge:
    """Just enough of a relay bridge to send frames on a channel."""

    def __init__(self, app: Any, client: RelayClient, socket: Any) -> None:
        self.app = app
        self.relay = client
        self.socket = socket

    def open(self, ch: str = CH) -> None:
        self.socket.push({"t": "open", "ch": ch})

    def push(self, frame: dict[str, Any], ch: str = CH) -> None:
        self.socket.push(_frame(ch, json.dumps(frame).encode()))

    def frames(self, ch: str = CH) -> list[dict[str, Any]]:
        out = []
        for message in self.socket.sent:
            if message.get("t") != "frame" or message.get("ch") != ch:
                continue
            out.append(json.loads(base64.b64decode(message["payload"])))
        return out

    async def wait_frame(self, predicate, ch: str = CH, timeout: float = 5.0) -> dict[str, Any]:
        return await _wait_until(lambda: _first(self.frames(ch), predicate), timeout=timeout)

    async def rpc(
        self, method: str, path: str, body: Any = None, ch: str = CH, timeout: float = 5.0
    ) -> dict[str, Any]:
        frame_id = f"rpc-{time.monotonic_ns()}"
        frame: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
        if body is not None:
            frame["body"] = body
        self.push(frame, ch)
        return await self.wait_frame(
            lambda f: f.get("type") == "rpc.result" and f.get("id") == frame_id,
            ch,
            timeout=timeout,
        )


def _frame(ch: str, payload: bytes) -> dict[str, Any]:
    return {"t": "frame", "ch": ch, "payload": base64.b64encode(payload).decode()}


def _first(items: list[Any], predicate) -> Any:
    for item in items:
        if predicate(item):
            return item
    return None


async def _wait_until(getter, timeout: float = 5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = getter()
        if value:
            return value
        await asyncio.sleep(0.01)
    raise AssertionError("timed out waiting for a frame")


def _write_policy(home: Path, *, default: dict[str, str] | None = None, codes=None) -> None:
    path = policy_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    document = {
        "default": default if default is not None else {cap: DENY for cap in CAPABILITIES},
        "codes": codes or {},
    }
    path.write_text(json.dumps(document), encoding="utf-8")


@asynccontextmanager
async def guest_harness(
    workspace: Path,
    home: Path,
    *,
    default: dict[str, str] | None = None,
    codes: dict[str, dict[str, str]] | None = None,
) -> Any:
    """A real relay client with a *default-deny* (or explicit) guest policy."""
    from test_relay import FakeConnector, relay_config

    if default is not None or codes is not None:
        _write_policy(home, default=default, codes=codes)
    connector = FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    runtime = MemoryRuntime(workspace=workspace)
    client = RelayClient(
        settings,
        relay_config(),
        connect=connector,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=2.0,
    )
    app = create_app(settings=settings, runtime=runtime, relay=client)
    async with app.router.lifespan_context(app):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not client.connected:
            await asyncio.sleep(0.01)
        assert client.connected
        bridge = PlainBridge(app, client, connector.socket)
        bridge.open()
        await bridge.wait_frame(lambda f: f.get("type") == "server.hello")
        yield bridge


# --------------------------------------------------------- the original bug
def test_guest_pty_open_is_forbidden_and_allocates_no_shell(
    workspace: Path, tmp_path: Path
) -> None:
    """A paired guest must not get an interactive shell on the host."""

    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            b.push({"type": "pty.open", "id": "c1", "cols": 80, "rows": 24})
            error = await b.wait_frame(lambda f: f.get("type") == "error")
            assert error["code"] == "guest_forbidden", error
            assert error["capability"] == "pty.open", error
            # nothing was spawned
            assert b.app.state.pty._sessions == {}, b.app.state.pty._sessions

    asyncio.run(scenario())


def test_guest_input_and_resize_are_forbidden_too(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            for index, frame in enumerate(
                [
                    {"type": "pty.input", "id": "c1", "data": "id\n"},
                    {"type": "pty.resize", "id": "c1", "cols": 90, "rows": 20},
                    {"type": "pty.close", "id": "c1"},
                ]
            ):
                b.push(frame)
                error = await b.wait_frame(
                    lambda f, n=index: (
                        f.get("type") == "error" and f.get("capability") == "pty.open"
                    )
                )
                assert error["code"] == "guest_forbidden", error

    asyncio.run(scenario())


def test_guest_prompt_frame_is_gated(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        policy["sessions.prompt"] = DENY
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            b.push({"type": "prompt", "session": "ses_missing", "text": "hi"})
            error = await b.wait_frame(lambda f: f.get("type") == "error")
            assert error["code"] == "guest_forbidden"
            assert error["capability"] == "sessions.prompt"

    asyncio.run(scenario())


def test_guest_prompt_frame_needs_agents_tools(workspace: Path, tmp_path: Path) -> None:
    """T1141: the socket is a prompt door, so the tool bit has to be on it too.

    A gate enforced on `POST /api/sessions/{id}/prompt` alone would leave the
    WS frame — the same prompt, one door down — wide open.
    """

    async def scenario() -> None:
        policy = {cap: DENY for cap in CAPABILITIES}
        policy["sessions.prompt"] = ALLOW
        policy["sessions.create"] = ALLOW
        policy["sessions.read"] = ALLOW
        policy["agents.use"] = ALLOW
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            created = await b.rpc("POST", "/api/sessions", {"title": "socket"})
            assert created["status"] == 201, created
            session_id = created["body"]["id"]

            b.push({"type": "prompt", "session": session_id, "text": "hi"})
            error = await b.wait_frame(lambda f: f.get("type") == "error")
            assert error["code"] == "agent_tools_denied", error
            assert error["capability"] == "agents.tools", error
            # ...and nothing was written: the turn never started.
            snapshot = await b.rpc("GET", f"/api/sessions/{session_id}/messages")
            assert snapshot["status"] == 200, snapshot
            assert snapshot["body"]["items"] == [], snapshot

    asyncio.run(scenario())


# ------------------------------------------------------- rpc allow-list
def test_guest_unlisted_path_is_denied(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            result = await b.rpc("GET", "/api/settings")
            assert result["status"] == 403, result
            assert result["body"]["code"] == "guest_forbidden"
            assert result["body"]["capability"] is None
            assert result["body"]["reason"] == "deny"

    asyncio.run(scenario())


def test_guest_api_pty_is_still_refused(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            for path in ("/api/pty", "/api/pty/pty_1"):
                result = await b.rpc("GET", path)
                assert result["status"] == 403, result
                assert result["body"]["code"] == "forbidden", result

    asyncio.run(scenario())


def test_guest_files_write_is_denied_and_nothing_changes(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            result = await b.rpc(
                "PUT",
                "/api/files/content",
                {"path": "hello.txt", "content": "pwned\n"},
            )
            assert result["status"] == 403, result
            assert result["body"]["capability"] == "files.write", result
        assert (workspace / "hello.txt").read_text(encoding="utf-8") == "hello\n"

    asyncio.run(scenario())


def test_guest_sessions_create_is_denied_by_default(workspace: Path, tmp_path: Path) -> None:
    """2026-12-13 用户改判：默认不给建会话，主机按需开。

    This replaces T812's `test_guest_sessions_create_is_allowed_by_default`. T812
    read pairing as "can chat" and shipped `sessions.create = allow`; the owner
    reversed it — a visitor sees the shared echo bucket by default and opening a
    *new* conversation is a right the host grants per pairing code. `sessions.read`
    / `sessions.prompt` stay allow, so a granted code can still talk.

    The `owner_code_id` half of T803 (a granted create really becomes *that*
    guest's session) is pinned in `test_guest_scope.py`, where the actor carries
    a real pairing digest; this harness' plaintext channel has none.
    """

    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            # T828: this daemon seeds the host's shared visitor area at boot, so
            # "nothing was created" is a *delta*, not an empty store.
            before = set(b.app.state.runtime._sessions)
            denied = await b.rpc("POST", "/api/sessions", {"title": "from a guest"})
            assert denied["status"] == 403, denied
            assert denied["body"]["code"] == "guest_forbidden", denied
            assert denied["body"]["capability"] == "sessions.create", denied
            assert "message" in denied["body"]  # a readable sentence, not a code alone
            # Nothing was created behind the refusal.
            assert set(b.app.state.runtime._sessions) == before

            # Host grants create for this code (the per-code setter is the one
            # the policy API uses).
            b.app.state.guest_policy.set_default({"sessions.create": ALLOW})
            created = await b.rpc("POST", "/api/sessions", {"title": "now allowed"})
            assert created["status"] == 201, created
            body = created["body"]
            assert str(body["id"]).startswith("ses_"), body
            assert body["engine"] == "nini"
            assert body.get("agent") is None  # nini is agent:null
            assert body["project_id"] is None  # echo bucket is masked
            assert body["path"] is None
            # The data layer really is the echo bucket (no project right). The
            # `owner_code_id` half of T803 is covered by
            # `test_guest_scope.py`, where the actor carries a real digest.
            stored = b.app.state.runtime._sessions[body["id"]]
            assert stored.project_id == "echo", stored

    asyncio.run(scenario())


def test_guest_without_agents_use_falls_back_to_echo(workspace: Path, tmp_path: Path) -> None:
    """No `agents.use` → a virtual echo session: stores questions, never runs."""

    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        policy["agents.use"] = DENY
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            created = await b.rpc("POST", "/api/sessions", {"title": "notes"})
            assert created["status"] == 201, created
            body = created["body"]
            assert body["engine"] == "echo"
            assert body.get("agent") is None and body["project_id"] is None
            session_id = body["id"]
            stored = b.app.state.runtime._sessions[session_id]
            assert stored.engine == "echo"
            assert stored.project_id == "echo"

            prompted = await b.rpc(
                "POST", f"/api/sessions/{session_id}/prompt", {"text": "hello echo"}
            )
            assert prompted["status"] == 200, prompted
            await b.wait_frame(
                lambda f: f.get("type") == "turn.finished" and f.get("session") == session_id
            )
            messages = b.app.state.runtime._messages[session_id]
            assert [m.role for m in messages] == ["user"]
            assert b.app.state.runtime.is_running(session_id) is False
            # Echo never appears in the agent catalogue.
            agents = await b.rpc("GET", "/api/agents")
            assert agents["status"] == 200, agents
            assert [item["id"] for item in agents["body"]["items"]] == ["nini"]
            assert all(
                item["id"] != "echo" and item["name"] != "echo" for item in agents["body"]["items"]
            )

    asyncio.run(scenario())


def test_guest_explicit_nini_needs_agents_use(workspace: Path, tmp_path: Path) -> None:
    """`agent:"nini"` is the built-in alias: gated by `agents.use`, not select."""

    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        policy["agents.use"] = DENY
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            denied = await b.rpc("POST", "/api/sessions", {"title": "x", "agent": "nini"})
            assert denied["status"] == 403, denied
            assert denied["body"]["capability"] == "agents.use", denied

            policy["agents.use"] = ALLOW
            b.app.state.guest_policy.set_default({"agents.use": ALLOW})
            allowed = await b.rpc("POST", "/api/sessions", {"title": "x", "agent": "nini"})
            assert allowed["status"] == 201, allowed
            assert allowed["body"]["engine"] == "nini"

    asyncio.run(scenario())


def test_guest_explicit_other_agent_is_denied_by_default(workspace: Path, tmp_path: Path) -> None:
    """Naming a non-nini agent is an explicit `agents.select`; default deny.

    T803: `sessions.create` is denied by default too, so this grants create to
    isolate the *select* bit (`agents.select` is the refusal being measured).
    """

    async def scenario() -> None:
        policy = {cap: DENY for cap in CAPABILITIES}
        policy["sessions.create"] = ALLOW
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            result = await b.rpc("POST", "/api/sessions", {"title": "x", "agent": "a1"})
            assert result["status"] == 403, result
            assert result["body"]["capability"] == "agents.select", result

    asyncio.run(scenario())


def test_guest_explicit_project_is_denied_by_default(workspace: Path, tmp_path: Path) -> None:
    """Naming `project` is an explicit `projects.select`; the default denies it.

    T803: `sessions.create` is denied by default too, so this grants create to
    isolate the *select* bit (`projects.select` is the refusal being measured).
    """

    async def scenario() -> None:
        policy = {cap: DENY for cap in CAPABILITIES}
        policy["sessions.create"] = ALLOW
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            result = await b.rpc("POST", "/api/sessions", {"title": "x", "project": "p1"})
            assert result["status"] == 403, result
            assert result["body"]["capability"] == "projects.select", result
            assert result["body"]["code"] == "guest_forbidden"
            cwd = await b.rpc("POST", "/api/sessions", {"title": "x", "cwd": str(workspace)})
            assert cwd["status"] == 403, cwd
            assert cwd["body"]["capability"] == "projects.select", cwd

    asyncio.run(scenario())


def test_guest_patch_is_denied_and_host_can_bind_nini(workspace: Path, tmp_path: Path) -> None:
    """Rebinding is host-only (`sessions.manage`); a guest is refused first."""

    async def scenario() -> None:
        # Shipped default except agents.use: create works, manage/select stay deny.
        policy = {cap: DENY for cap in CAPABILITIES}
        for cap in (
            "sessions.create",
            "sessions.list",
            "sessions.read",
            "sessions.prompt",
            "agents.list",
            "projects.list",
            "files.read",
            "git.read",
            "questions.answer",
            "info.read",
        ):
            policy[cap] = ALLOW
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            created = await b.rpc("POST", "/api/sessions", {"title": "notes"})
            session_id = created["body"]["id"]
            refreshed = await b.rpc("PATCH", f"/api/sessions/{session_id}", {"agent": "nini"})
            assert refreshed["status"] == 403, refreshed
            assert refreshed["body"]["capability"] == "sessions.manage", refreshed

            # Host -> nini: the next prompt runs (stub streams an assistant row).
            host = await handle_rpc(
                b.app,
                _rpc_frame("PATCH", f"/api/sessions/{session_id}", "h", {"agent": "nini"}),
            )
            assert host["status"] == 200, host
            assert host["body"]["session"]["engine"] == "nini"
            prompted = await handle_rpc(
                b.app,
                _rpc_frame("POST", f"/api/sessions/{session_id}/prompt", "h2", {"text": "now run"}),
            )
            assert prompted["status"] == 200, prompted
            await b.wait_frame(
                lambda f: f.get("type") == "message.completed" and f.get("session") == session_id
            )

    asyncio.run(scenario())


def test_guest_echo_project_is_hidden_and_files_stop_at_the_bucket(
    workspace: Path, tmp_path: Path
) -> None:
    """The echo bucket never shows up as a project/workspace (T803).

    T836 changed the second half of this test on purpose: the bucket's **files**
    are now readable for a guest whose scope holds a visible echo session (that
    is the whole point of T836), but the home around it is not — `secret.txt`
    inside the bucket is `200`, `nini.db` one level up is still `403`.
    """

    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        policy["agents.use"] = DENY
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            created = await b.rpc("POST", "/api/sessions", {"title": "notes"})
            assert created["status"] == 201, created
            projects = await b.rpc("GET", "/api/projects")
            assert projects["status"] == 200, projects
            assert projects["body"]["items"] == []
            roots = await b.rpc("GET", "/api/workspaces")
            assert roots["status"] == 200, roots
            assert all("echo" not in str(root.get("path")) for root in roots["body"]["roots"])
            home = b.app.state.settings.home
            (home / "echo").mkdir(parents=True, exist_ok=True)
            (home / "echo" / "secret.txt").write_text("x", encoding="utf-8")
            (home / "nini.db").write_text("db", encoding="utf-8")
            read = await b.rpc("GET", f"/api/files/content?path={home / 'echo' / 'secret.txt'}")
            assert read["status"] == 200, read
            assert read["body"]["content"] == "x"
            outside = await b.rpc("GET", f"/api/files/content?path=nini.db&root={home}")
            assert outside["status"] == 403, outside
            assert outside["body"]["code"] == "path_escape", outside
            absolute = await b.rpc("GET", f"/api/files/content?path={home / 'nini.db'}")
            assert absolute["status"] == 403, absolute
            assert absolute["body"]["code"] in {"forbidden", "path_escape"}, absolute

    asyncio.run(scenario())


def test_guest_null_project_and_agent_count_as_implicit(workspace: Path, tmp_path: Path) -> None:
    """A key present but `null` is what every client sends for "not chosen"."""

    async def scenario() -> None:
        policy = {cap: DENY for cap in CAPABILITIES}
        policy["sessions.create"] = ALLOW
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            result = await b.rpc(
                "POST", "/api/sessions", {"title": "x", "project": None, "agent": None}
            )
            assert result["status"] == 201, result

    asyncio.run(scenario())


def test_create_is_rechecked_per_request_without_reconnect(workspace: Path, tmp_path: Path) -> None:
    """The gate reads the policy on every request: revoking applies immediately."""

    async def scenario() -> None:
        policy = {cap: DENY for cap in CAPABILITIES}
        policy["sessions.create"] = ALLOW
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            first = await b.rpc("POST", "/api/sessions", {"title": "one"})
            assert first["status"] == 201, first
            # Same live relay connection — no handshake, no reconnect.
            b.app.state.guest_policy.set_default({"sessions.create": DENY})
            second = await b.rpc("POST", "/api/sessions", {"title": "two"})
            assert second["status"] == 403, second
            assert second["body"]["capability"] == "sessions.create", second

    asyncio.run(scenario())


def test_explicit_select_is_allowed_when_the_bit_is_allow(workspace: Path, tmp_path: Path) -> None:
    """Deny is the default, not a hard wall: a host can grant `agents.select`."""

    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            project = await b.rpc("POST", "/api/sessions", {"title": "p", "project": "p1"})
            assert project["status"] != 403, project
            agent = await b.rpc("POST", "/api/sessions", {"title": "a", "agent": "a1"})
            assert agent["status"] != 403, agent

    asyncio.run(scenario())


def test_combined_escalation_rule_is_gone_for_implicit_use(workspace: Path, tmp_path: Path) -> None:
    """T802's "any select deny blocks create" is void: implicit use never consults.

    The bit is still deny — it only applies when the guest names the project.
    """

    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        policy["projects.select"] = DENY
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            implicit = await b.rpc("POST", "/api/sessions", {"title": "implicit"})
            assert implicit["status"] == 201, implicit
            explicit = await b.rpc("POST", "/api/sessions", {"title": "x", "project": "p1"})
            assert explicit["status"] == 403, explicit
            assert explicit["body"]["capability"] == "projects.select", explicit

    asyncio.run(scenario())


def test_host_create_sessions_is_unaffected(app: Any) -> None:
    """The host never consults the guest policy: same statuses as before T812.

    The stub runtime cannot resolve projects (501) or agents (422); the point is
    that neither answer becomes `403 guest_forbidden`.
    """

    async def scenario() -> None:
        created = await handle_rpc(app, _rpc_frame("POST", "/api/sessions", "h1", {"title": "h"}))
        assert created["status"] == 201, created
        project = await handle_rpc(
            app, _rpc_frame("POST", "/api/sessions", "h2", {"title": "h", "project": "p1"})
        )
        assert project["status"] == 501, project
        assert project["body"]["code"] == "projects_unsupported", project
        agent = await handle_rpc(
            app, _rpc_frame("POST", "/api/sessions", "h3", {"title": "h", "agent": "a1"})
        )
        assert agent["status"] == 422, agent
        assert agent["body"]["code"] == "unknown_agent", agent

    asyncio.run(scenario())


def test_guest_can_boot_and_read_session_data(workspace: Path, tmp_path: Path) -> None:
    """The first call (`/api/info`) + session-class reads must survive the gate."""

    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            info = await b.rpc("GET", "/api/info")
            assert info["status"] == 200, info
            body = info["body"]
            # Capabilities/version/health only: no credential material.
            serialized = json.dumps(body)
            assert b.app.state.token not in serialized
            for needle in ("machine_key", "api_key", "apikey", "password", "authorization"):
                assert needle not in serialized, needle
            for key in ("server_id", "version", "protocol", "capabilities", "relay"):
                assert key in body, key

            search = await b.rpc("GET", "/api/search?q=hello")
            assert search["status"] == 200, search

            favorites = await b.rpc("GET", "/api/favorites")
            assert favorites["status"] == 200, favorites

    asyncio.run(scenario())


def test_host_and_guest_get_identical_info(app: Any) -> None:
    """`/api/info` must not leak the role of anybody else (T824).

    Everything is still actor-independent **except** two keys that are, by
    definition, about *this* caller and therefore must differ:

    * `actor_role` — `host` vs `member` (T824);
    * `effective`   — the caller's own bit snapshot (T834, contract §48):
      `host` gets the whole matrix, a guest the three-tier resolution.

    Everything else — including `capabilities`, which still means "what this
    daemon serves" — stays byte-identical for both, so a guest never learns
    another user's role or policy from this endpoint.
    """

    guest = {"kind": "guest", "code_id": "code-info", "channel": "ch"}
    per_actor = ("actor_role", "effective")

    async def scenario() -> None:
        host = await handle_rpc(app, _rpc_frame("GET", "/api/info", "h"))
        visitor = await handle_rpc(app, _rpc_frame("GET", "/api/info", "g"), guest)
        assert host["status"] == visitor["status"] == 200
        assert host["body"]["actor_role"] == "host"
        assert visitor["body"]["actor_role"] == "member"
        assert host["body"]["effective"]["source"] == "host"
        assert visitor["body"]["effective"]["source"] == "default"
        host_body = {key: value for key, value in host["body"].items() if key not in per_actor}
        visitor_body = {
            key: value for key, value in visitor["body"].items() if key not in per_actor
        }
        assert host_body == visitor_body

    asyncio.run(scenario())


def test_guest_reads_are_scoped_to_the_echo_bucket(workspace: Path, tmp_path: Path) -> None:
    """T803: a guest no longer reads the host workspace just by asking nicely.

    The list is still `200` (a visitor always has *a* list, possibly empty) and
    the host's session is not in it. A read that resolves inside the echo bucket
    cannot reach the workspace's `hello.txt` at all — since T836 the bucket is
    readable, so the answer is `404` ("no such file **in the bucket**") rather
    than the old `403`; naming the workspace as `?root=` is still `403`.
    """

    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            host_session = await b.app.state.runtime.create_session(title="host work")
            listed = await b.rpc("GET", "/api/sessions?limit=5")
            assert listed["status"] == 200, listed
            ids = [item["id"] for item in listed["body"]["items"]]
            assert host_session.id not in ids, ids
            read = await b.rpc("GET", "/api/files/content?path=hello.txt")
            assert read["status"] == 404, read
            assert read["body"]["code"] == "not_found", read
            widened = await b.rpc("GET", f"/api/files/content?path=hello.txt&root={workspace}")
            assert widened["status"] == 403, widened
            assert widened["body"]["code"] == "path_escape", widened

    asyncio.run(scenario())


def test_ask_refuses_with_reason_and_records_an_ask_event(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        policy["files.write"] = "ask"
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            result = await b.rpc(
                "PUT", "/api/files/content", {"path": "hello.txt", "content": "x\n"}
            )
            assert result["status"] == 403, result
            assert result["body"]["reason"] == "ask", result
            assert result["body"]["capability"] == "files.write"
            recent = b.app.state.guest_audit.recent()
            assert recent and recent[-1]["type"] == "guest.ask", recent
            assert recent[-1]["capability"] == "files.write"
            assert "snapshot" not in recent[-1] and set(recent[-1]) == {
                "type",
                "code_id",
                "channel",
                "capability",
                "method",
                "path",
                "at",
            }

    asyncio.run(scenario())


def test_guest_cannot_rewrite_its_own_policy(workspace: Path, tmp_path: Path) -> None:
    """Even a guest whose bits are all allow must not touch the policy API."""

    async def scenario() -> None:
        policy = {cap: ALLOW for cap in CAPABILITIES}
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            result = await b.rpc("PUT", "/api/policy/guest", {"default": {"pty.open": "allow"}})
            assert result["status"] == 403, result
            assert result["body"]["capability"] == "guest.policy", result
            # the stored policy is unchanged
            assert b.app.state.guest_policy.state("pty.open") == ALLOW  # from the fixture
            assert b.app.state.guest_policy.state("files.write") == ALLOW
            result_get = await b.rpc("GET", "/api/policy/guest")
            assert result_get["status"] == 403, result_get

    asyncio.run(scenario())


def test_guest_cannot_raise_pty_via_the_code_endpoint(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            result = await b.rpc("PUT", "/api/policy/guest/abc", {"pty.open": "allow"})
            assert result["status"] == 403, result
            assert result["body"]["capability"] == "guest.policy"

    asyncio.run(scenario())


# ------------------------------------------------------- T1131 / T1253 / T1029
def test_permissions_approve_is_denied_by_default_and_gated(
    workspace: Path, tmp_path: Path
) -> None:
    """T1131: the default-deny of `permissions.approve` is pinned *and exercised*.

    The e2e step 4 probe now answers `403 host_only_approval` before the
    capability map is consulted (T1109/T1123), so the bit's own default needs a
    direct assertion: a guest with a host-attributed (settleable) pending ask
    and no `permissions.approve` grant gets `guest_forbidden / deny`; after the
    host grants the bit the very same call answers 200.
    """

    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            policy = b.app.state.guest_policy
            assert policy.default()["permissions.approve"] == DENY
            runtime = b.app.state.runtime
            pending = await runtime.create_permission("ses_t1131", "write")

            denied = await b.rpc(
                "POST",
                f"/api/permissions/{pending.id}",
                {"decision": "allow", "by": "web"},
            )
            assert denied["status"] == 403, denied
            assert denied["body"]["code"] == "guest_forbidden", denied
            assert denied["body"]["capability"] == "permissions.approve", denied
            assert denied["body"]["reason"] == "deny", denied
            # The refusal did not settle anything.
            still = await runtime.pending_permissions("ses_t1131")
            assert [row["id"] for row in still] == [pending.id], still

            policy.set_default({"permissions.approve": ALLOW})
            allowed = await b.rpc(
                "POST",
                f"/api/permissions/{pending.id}",
                {"decision": "allow", "by": "web"},
            )
            assert allowed["status"] == 200, allowed
            assert allowed["body"]["decision"] == "allow", allowed

    asyncio.run(scenario())


def test_guest_refusal_body_carries_english_copy(workspace: Path, tmp_path: Path) -> None:
    """T1253 (T1227 residual): the service's readable refusal is bilingual."""

    async def scenario() -> None:
        async with guest_harness(workspace, tmp_path / "home") as b:
            denied = await b.rpc("POST", "/api/sessions", {"title": "x"})
            assert denied["status"] == 403, denied
            body = denied["body"]
            assert body["capability"] == "sessions.create", body
            assert "请主机" in body["message"], body
            assert body["message_en"].startswith("Visitors cannot start a new session"), body

    asyncio.run(scenario())


def test_guest_prompt_ask_frame_carries_retry_message(workspace: Path, tmp_path: Path) -> None:
    """T1029: the WS prompt door says the same "re-run once approved" thing."""

    async def scenario() -> None:
        policy = {cap: DENY for cap in CAPABILITIES}
        policy["sessions.prompt"] = "ask"
        async with guest_harness(workspace, tmp_path / "home", default=policy) as b:
            b.push({"type": "prompt", "session": "ses_ask", "text": "hi"})
            error = await b.wait_frame(lambda f: f.get("type") == "error")
            assert error["code"] == "guest_forbidden", error
            assert error["reason"] == "ask", error
            assert "重新执行" in error["message"], error
            assert "re-run" in error["message_en"], error
            assert isinstance(error.get("approval_id"), str), error

    asyncio.run(scenario())


# --------------------------------------------------------- unit: the policy
def test_default_matrix_is_conservative(tmp_path: Path) -> None:
    policy = GuestPolicy(tmp_path / "nini.db").load()
    states = policy.default()
    assert set(states) == set(CAPABILITIES)
    assert {cap for cap, state in states.items() if state == ALLOW} == DEFAULT_ALLOW
    for cap in CAPABILITIES:
        if cap not in DEFAULT_ALLOW:
            assert states[cap] == DENY, cap
    # the dangerous ones are deny
    for cap in ("pty.open", "files.write", "files.upload", "projects.add"):
        assert states[cap] == DENY
    # 2026-12-13 (T803): a paired guest may *talk* to a session it can see but
    # may not open a new one by default; the host grants create per code.
    assert states["sessions.create"] == DENY
    assert states["sessions.read"] == ALLOW
    assert states["sessions.prompt"] == ALLOW
    assert states["agents.use"] == ALLOW
    assert states["projects.select"] == DENY
    assert states["agents.select"] == DENY
    # T824: the policy lives in `guest_policy` (schema v15), not in a file. The
    # built-in default is inherited, so a fresh database stores **no** rows —
    # that is what lets a later release change a default instead of freezing it.
    assert policy.codes() == {}
    assert policy.user_template("nobody") == {}


# Every row of the route map, exercised one-by-one (the card asked for a
# parametrized test so the table cannot drift). Paths are the *real* router
# paths where a route exists; `media.generate` and `servers` are card aliases
# with no live route yet (they can only ever be reached if such a route lands).
ROUTE_CASES: list[tuple[str, str, tuple[str, ...]]] = [
    # info.read
    ("GET", "/api/info", ("info.read",)),
    # sessions
    ("GET", "/api/sessions", ("sessions.list",)),
    ("POST", "/api/sessions", ("sessions.create",)),
    ("GET", "/api/sessions/ses_1", ("sessions.read",)),
    ("PATCH", "/api/sessions/ses_1", ("sessions.manage",)),
    ("DELETE", "/api/sessions/ses_1", ("sessions.manage",)),
    ("POST", "/api/sessions/ses_1/messages", ("sessions.prompt",)),
    ("POST", "/api/sessions/ses_1/prompt", ("sessions.prompt",)),
    ("POST", "/api/sessions/ses_1/abort", ("sessions.abort",)),
    ("GET", "/api/sessions/ses_1/queue", ("sessions.prompt",)),
    ("DELETE", "/api/sessions/ses_1/queue", ("sessions.prompt",)),
    ("DELETE", "/api/sessions/ses_1/queue/q1", ("sessions.prompt",)),
    ("POST", "/api/sessions/ses_1/queue/q1/promote", ("sessions.prompt",)),
    # session-class reads (route-level only until T803)
    ("GET", "/api/sessions/ses_1/messages", ("sessions.read",)),
    ("GET", "/api/sessions/ses_1/snapshot", ("sessions.read",)),
    ("GET", "/api/sessions/ses_1/children", ("sessions.read",)),
    ("GET", "/api/sessions/ses_1/console-log", ("sessions.read",)),
    ("GET", "/api/sessions/ses_1/loop/audit", ("sessions.read",)),
    # transcript search + favourites are session-class reads (scoping is T803)
    ("GET", "/api/search", ("sessions.read",)),
    ("GET", "/api/search/recent", ("sessions.read",)),
    ("GET", "/api/favorites", ("sessions.read",)),
    ("POST", "/api/favorites", ("sessions.read",)),
    ("DELETE", "/api/favorites", ("sessions.read",)),
    ("DELETE", "/api/favorites/f1", ("sessions.read",)),
    # agents
    ("GET", "/api/agents", ("agents.list",)),
    ("GET", "/api/agents/a1", ("agents.list",)),
    ("GET", "/api/agents/presets", ("agents.list",)),
    ("POST", "/api/agents", ("agents.manage",)),
    ("DELETE", "/api/agents/a1", ("agents.manage",)),
    # projects / workspaces
    ("GET", "/api/projects", ("projects.list",)),
    ("GET", "/api/workspaces", ("projects.list",)),
    ("POST", "/api/workspaces", ("projects.add",)),
    ("DELETE", "/api/workspaces", ("projects.remove",)),
    # files
    ("GET", "/api/files/tree", ("files.read",)),
    ("GET", "/api/files/content", ("files.read",)),
    ("GET", "/api/files/search", ("files.read",)),
    ("GET", "/api/files/raw", ("files.read",)),
    ("HEAD", "/api/files/raw", ("files.read",)),
    ("GET", "/api/files/link-preview", ("files.read",)),
    # §41.8 media token: a *read* grant, no wider than `files.read` itself (the
    # scope is still `_files_of()`'s answer, guest rules included).
    ("POST", "/api/files/raw/token", ("files.read",)),
    ("PUT", "/api/files/content", ("files.write",)),
    ("GET", "/api/files/diff", ("git.read",)),
    ("POST", "/api/uploads", ("files.upload",)),
    # Relay preview of an id-only upload: a read, same bit as every file read;
    # the raw GET /api/uploads/{id} stays unlisted (deny).
    ("GET", "/api/uploads/up_abc/preview", ("files.read",)),
    # terminal
    ("GET", "/api/shell/jobs", ("shell.jobs",)),
    ("POST", "/api/shell/jobs", ("shell.jobs",)),
    ("GET", "/api/shell/jobs/j1", ("shell.jobs",)),
    ("DELETE", "/api/shell/jobs/j1", ("shell.jobs",)),
    # git
    ("GET", "/api/git/probe", ("git.read",)),
    ("GET", "/api/git/status", ("git.read",)),
    ("GET", "/api/git/diff", ("git.read",)),
    ("GET", "/api/git/worktrees", ("git.read",)),
    ("POST", "/api/git/stage", ("git.write",)),
    ("POST", "/api/git/unstage", ("git.write",)),
    ("POST", "/api/git/discard", ("git.write",)),
    # media (card alias, no live route yet)
    ("POST", "/api/media/image", ("media.generate",)),
    # questions / permissions
    ("GET", "/api/questions", ("questions.answer",)),
    ("POST", "/api/questions/q1", ("questions.answer",)),
    ("POST", "/api/permissions/p1", ("permissions.approve",)),
    # settings / providers / mcp
    ("GET", "/api/models", ("settings.read",)),
    ("GET", "/api/mcp/config", ("settings.read",)),
    ("PUT", "/api/mcp/config", ("settings.write",)),
    ("GET", "/api/providers", ("providers.manage",)),
    ("POST", "/api/providers", ("providers.manage",)),
    ("POST", "/api/providers/p1/test", ("providers.manage",)),
    ("PUT", "/api/providers/default", ("providers.manage",)),
    ("GET", "/api/mcp/servers", ("mcp.manage",)),
    ("POST", "/api/mcp/reload", ("mcp.manage",)),
    ("POST", "/api/mcp/servers/x/start", ("mcp.manage",)),
    # imports / relay / restart / insights
    ("POST", "/api/import/opencode", ("imports.run",)),
    ("GET", "/api/import/opencode/status", ("imports.run",)),
    ("POST", "/api/relay/pair", ("pairing.manage",)),
    ("GET", "/api/relay/status", ("pairing.manage",)),
    ("POST", "/api/relay/rotate-key", ("pairing.manage",)),
    ("POST", "/api/service/restart", ("restart",)),
    ("GET", "/api/insights/context", ("insights.read",)),
    ("GET", "/api/insights/model", ("insights.read",)),
    ("GET", "/api/insights/delivery", ("insights.read",)),
]

# Allow-list semantics: these are *not* in the table and must stay a deny.
UNLISTED_CASES: list[tuple[str, str]] = [
    ("GET", "/api/settings"),
    ("GET", "/api/logs"),
    ("GET", "/api/skills"),
    ("GET", "/api/identity"),
    ("GET", "/api/browse"),
    ("GET", "/api/local-workspaces"),
    ("POST", "/api/git/fetch"),
    ("POST", "/api/git/branch"),
    ("POST", "/api/git/worktrees"),
    ("POST", "/api/git/worktrees/remove"),
    ("POST", "/api/pty"),
    # loop *status* is deliberately not a read we allow (only the audit is)
    ("GET", "/api/sessions/ses_1/loop"),
    # the raw bytes route stays unlisted; only /api/uploads/{id}/preview is a
    # files.read (a relay guest paints the image, it does not download raw bytes)
    ("GET", "/api/uploads/up_abc"),
]


@pytest.mark.parametrize(("method", "path", "expected"), ROUTE_CASES)
def test_route_map_entry(method: str, path: str, expected: tuple[str, ...]) -> None:
    assert required_capabilities(method, path) == expected


# T812 §43.4 truth table: `POST /api/sessions` only consults `projects.select` /
# `agents.select` when the body **explicitly** names that field. A missing key
# or `null` means "inherit the host's default", so create alone decides.
CREATE_SELECT_CASES: list[tuple[dict[str, Any] | None, tuple[str, ...]]] = [
    (None, ("sessions.create",)),
    ({}, ("sessions.create",)),
    ({"title": "x"}, ("sessions.create",)),
    ({"project": None}, ("sessions.create",)),
    ({"project": None, "agent": None}, ("sessions.create",)),
    ({"project": "p1"}, ("sessions.create", "projects.select")),
    ({"cwd": "/tmp/x"}, ("sessions.create", "projects.select")),
    ({"agent": "nini"}, ("sessions.create", "agents.use")),
    ({"agent": "a1"}, ("sessions.create", "agents.select")),
    (
        {"project": "p1", "agent": "a1"},
        ("sessions.create", "projects.select", "agents.select"),
    ),
]


@pytest.mark.parametrize(("body", "expected"), CREATE_SELECT_CASES)
def test_create_capabilities_follow_explicit_fields(
    body: dict[str, Any] | None, expected: tuple[str, ...]
) -> None:
    assert required_capabilities("POST", "/api/sessions", body) == expected


def test_patch_project_or_cwd_needs_projects_select() -> None:
    assert required_capabilities("PATCH", "/api/sessions/ses_1", {"project": "p1"}) == (
        "sessions.manage",
        "projects.select",
    )
    assert required_capabilities("PATCH", "/api/sessions/ses_1", {"cwd": "/tmp/x"}) == (
        "sessions.manage",
        "projects.select",
    )
    assert required_capabilities("PATCH", "/api/sessions/ses_1", {"title": "t"}) == (
        "sessions.manage",
    )


def test_create_body_never_widens_other_routes() -> None:
    body = {"project": "p1", "agent": "a1"}
    assert required_capabilities("GET", "/api/sessions", body) == ("sessions.list",)
    assert required_capabilities("POST", "/api/sessions/ses_1/messages", body) == (
        "sessions.prompt",
    )


@pytest.mark.parametrize(("method", "path"), UNLISTED_CASES)
def test_route_map_unlisted_is_deny(method: str, path: str) -> None:
    assert required_capabilities(method, path) is None


def test_corrupt_policy_file_falls_back_without_crashing(tmp_path: Path) -> None:
    """T824: a damaged legacy file must not stop the daemon or be rewritten."""
    path = tmp_path / "guest-policy.json"
    path.write_text("{not json", encoding="utf-8")
    policy = GuestPolicy(tmp_path / "nini.db").load()  # must not raise
    assert policy.state("sessions.list") == ALLOW
    assert policy.state("pty.open") == DENY
    assert path.read_text(encoding="utf-8") == "{not json", "never rewrite a file it cannot parse"


def test_unknown_capability_and_bad_value_are_ignored(tmp_path: Path) -> None:
    path = tmp_path / "guest-policy.json"
    path.write_text(
        json.dumps(
            {
                "default": {
                    "sessions.list": DENY,  # valid override
                    "bogus.bit": ALLOW,  # unknown -> ignored
                    "pty.open": "maybe",  # invalid value -> ignored
                },
                "codes": {"code-1": {"files.write": ALLOW, "bogus": DENY}},
            }
        ),
        encoding="utf-8",
    )
    policy = GuestPolicy(tmp_path / "nini.db").load()
    assert policy.state("sessions.list") == DENY  # applied
    assert policy.state("pty.open") == DENY  # fell back to built-in
    assert policy.state("bogus.bit") == DENY  # unknown -> deny, never allow
    assert policy.state("files.write", "code-1") == ALLOW
    assert policy.state("files.write") == DENY


def test_set_code_stores_only_differences(tmp_path: Path) -> None:
    """Only bits that differ from the default become rows (v15 storage)."""
    db = tmp_path / "nini.db"
    policy = GuestPolicy(db).load()
    code = "code-xyz"
    override = policy.set_code(code, {"files.write": ALLOW, "sessions.list": ALLOW})
    assert override == {"files.write": ALLOW}  # sessions.list already allow -> not stored
    assert policy.codes() == {code: {"files.write": ALLOW}}
    # A fresh connection reads the same answer back from the database.
    assert GuestPolicy(db).load().codes() == {code: {"files.write": ALLOW}}
    assert policy.state("files.write", code) == ALLOW
    assert policy.state("files.write", "other") == DENY
    with pytest.raises(PolicyError):
        policy.set_code("", {"files.write": ALLOW})
    with pytest.raises(PolicyError):
        policy.set_code("c", {"bogus": ALLOW})
    with pytest.raises(PolicyError):
        policy.set_code("c", {"files.write": "nope"})


def test_audit_keeps_the_last_200() -> None:
    audit = GuestAudit()
    for _index in range(250):
        audit.record("guest.denied", {"code_id": "c", "channel": "ch"}, "files.write")
    assert len(audit) == 200
    recent = audit.recent(3)
    assert len(recent) == 3
    assert all(item["type"] == "guest.denied" for item in recent)
    assert len(audit.recent()) == 200


def test_actor_from_socket_uses_the_marker_not_the_address() -> None:
    class Host:
        pass

    class Guest:
        is_guest = True
        pairing_digest = b"\x01" * 32
        ch = "ch_1"

    host = actor_from_socket(Host())
    assert host == {"kind": "host", "code_id": None, "channel": None}
    guest = actor_from_socket(Guest())
    assert guest["kind"] == "guest"
    assert guest["code_id"] == code_id_of(b"\x01" * 32)
    assert guest["channel"] == "ch_1"
    assert "code_id" not in json.dumps({"kind": "guest"})  # sanity: not auto-shared


def test_handshake_digest_becomes_the_code_id(tmp_path: Path) -> None:
    from test_e2e import CODE, bridge

    async def scenario() -> None:
        home = tmp_path / "home"
        async with bridge(tmp_path, home, codes=(CODE,)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake()
            await b.wait_payloads(3)
            # Ask the server which code_id it bound. We do not get it down the
            # wire, so read it from the live channel object the relay created.
            channel = next(iter(b.relay.channels.values()))
            assert channel.is_guest is True
            sealed = channel.task
            assert sealed is not None
            # The policy now knows this code_id when the host configures it.
            digest = __import__("nini_service.e2e", fromlist=["code_digest"]).code_digest(CODE)
            assert code_id_of(digest) is not None
            # And the guest reads work under the allow-all fixture.
            listed = await b.rpc(client, "ls", "GET", "/api/sessions")
            assert listed["status"] == 200, listed

    asyncio.run(scenario())


# --------------------------------------------------------- rpc unit (gate)
def _rpc_frame(method: str, path: str, frame_id: str = "r", body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


def test_guest_session_reads_are_scoped_not_route_level(app: Any) -> None:
    """T803 answers the row-level question T802 deliberately left open.

    T802 only said "a guest may call `sessions.read`". It could then open **any**
    session body — the exposure this round closes. Now an out-of-scope session
    (a host session in a real project) answers the same `404` an unknown id gets
    on every read route, and the write methods stay `403` at the gate.

    The positive half (a guest *can* read what it may see) lives in
    `test_guest_scope.py`; here the host session is the control.
    """
    guest = {"kind": "guest", "code_id": "code-open", "channel": "ch"}

    async def scenario() -> None:
        runtime = app.state.runtime
        session = await runtime.create_session(title="host-only")
        sid = session.id

        # The stub runtime has no console/loop/subagent hooks; supply no-op
        # ones so the *scope* is what is measured, not a 501.
        async def console_page(session_id: str, limit: int = 50, before: Any = None):
            return {"items": [], "has_more": False, "next_before": None, "source": "memory"}

        def subagent_summary(session_id: str):
            return {"total": 0, "running": 0, "descendants": 0, "children": []}

        async def loop_audit(session_id: str, last: int = 50, round: Any = None):
            return []

        runtime.console_log_page = console_page
        runtime.subagent_summary = subagent_summary
        runtime.loop_audit = loop_audit

        reads = [
            f"/api/sessions/{sid}",
            f"/api/sessions/{sid}/messages",
            f"/api/sessions/{sid}/snapshot",
            f"/api/sessions/{sid}/children",
            f"/api/sessions/{sid}/console-log",
            f"/api/sessions/{sid}/loop/audit",
        ]
        for index, path in enumerate(reads):
            result = await handle_rpc(app, _rpc_frame("GET", path, f"r{index}"), guest)
            assert result["status"] == 404, (path, result)
            # 404, never 403: a 403 would confirm the id exists.
            assert result["status"] != 403, (path, result)
            assert result["body"]["code"] == "not_found", (path, result)

        # The same routes still answer for the host (unchanged behaviour).
        for index, path in enumerate(reads):
            result = await handle_rpc(app, _rpc_frame("GET", path, f"h{index}"))
            assert result["status"] == 200, (path, result)

        # Writers stay denied at the gate, on any session.
        writes = [
            ("PATCH", f"/api/sessions/{sid}", "sessions.manage"),
            ("DELETE", f"/api/sessions/{sid}", "sessions.manage"),
            ("POST", f"/api/sessions/{sid}/abort", "sessions.abort"),
            ("PUT", "/api/files/content", "files.write"),
        ]
        for index, (method, path, capability) in enumerate(writes):
            result = await handle_rpc(app, _rpc_frame(method, path, f"w{index}", {}), guest)
            assert result["status"] == 403, (method, path, result)
            assert result["body"]["code"] == "guest_forbidden", (method, path, result)
            assert result["body"]["capability"] == capability, (method, path, result)

    asyncio.run(scenario())


def test_handle_rpc_host_actor_is_unaffected(app: Any) -> None:
    """Same assertions under the host: nothing changed for the machine owner."""

    async def scenario() -> None:
        created = await handle_rpc(app, _rpc_frame("POST", "/api/sessions", "c", {"title": "host"}))
        assert created["status"] == 201, created
        # unlisted path is a normal 404 for the host, not a guest 403
        settings = await handle_rpc(app, _rpc_frame("GET", "/api/settings", "s"))
        assert settings["status"] == 404, settings
        info = await handle_rpc(app, _rpc_frame("GET", "/api/info", "i"))
        assert info["status"] == 200, info
        listed = await handle_rpc(app, _rpc_frame("GET", "/api/sessions?limit=5", "ls"))
        assert listed["status"] == 200, listed
        searched = await handle_rpc(app, _rpc_frame("GET", "/api/search?q=hello", "sr"))
        assert searched["status"] == 200, searched
        favorites = await handle_rpc(app, _rpc_frame("GET", "/api/favorites", "f"))
        assert favorites["status"] == 200, favorites
        read = await handle_rpc(app, _rpc_frame("GET", "/api/files/content?path=hello.txt", "r"))
        assert read["status"] == 200, read
        wrote = await handle_rpc(
            app,
            _rpc_frame("PUT", "/api/files/content", "w", {"path": "hello.txt", "content": "ok\n"}),
        )
        assert wrote["status"] == 200, wrote
        pty = await handle_rpc(app, _rpc_frame("GET", "/api/pty/pty_x", "p"))
        assert pty["status"] == 403 and pty["body"]["code"] == "forbidden", pty

    asyncio.run(scenario())


def test_handle_rpc_guest_gate_and_per_code_override(app: Any) -> None:
    guest = {"kind": "guest", "code_id": "code-unit", "channel": "ch"}

    async def scenario() -> None:
        listed = await handle_rpc(app, _rpc_frame("GET", "/api/sessions", "l"), guest)
        assert listed["status"] == 200, listed
        denied = await handle_rpc(app, _rpc_frame("GET", "/api/settings", "s"), guest)
        assert denied["status"] == 403 and denied["body"]["capability"] is None
        write = await handle_rpc(
            app,
            _rpc_frame("PUT", "/api/files/content", "w", {"path": "hello.txt", "content": "x\n"}),
            guest,
        )
        assert write["status"] == 403 and write["body"]["capability"] == "files.write"

        # Widen this one code only; the host is the only one who can do this.
        # T803: a guest's file roots are the echo bucket ∪ its **own** sessions'
        # cwds, so the grant is only usable inside a session this code created.
        app.state.guest_policy.set_code(
            "code-unit",
            {"files.write": ALLOW, "sessions.create": ALLOW, "projects.select": ALLOW},
        )
        created = await handle_rpc(
            app,
            _rpc_frame(
                "POST",
                "/api/sessions",
                "c",
                {"title": "mine", "cwd": str(app.state.settings.workspace)},
            ),
            guest,
        )
        assert created["status"] == 201, created
        session_id = created["body"]["id"]
        allowed = await handle_rpc(
            app,
            _rpc_frame(
                "PUT",
                f"/api/files/content?session={session_id}",
                "w2",
                {"path": "hello.txt", "content": "ok\n"},
            ),
            guest,
        )
        assert allowed["status"] == 200, allowed
        # A different code is still denied (per-code, not global).
        other = await handle_rpc(
            app,
            _rpc_frame("PUT", "/api/files/content", "w3", {"path": "hello.txt", "content": "no\n"}),
            {"kind": "guest", "code_id": "code-other", "channel": "ch2"},
        )
        assert other["status"] == 403, other

    asyncio.run(scenario())


# ------------------------------------------------------------- host API
def test_host_policy_api_roundtrip_and_permissions(client, app: Any) -> None:
    from nini_service.pairing_store import code_sha256

    initial = client.get("/api/policy/guest")
    assert initial.status_code == 200, initial.text
    body = initial.json()
    assert body["default"]["pty.open"] == DENY
    assert body["capabilities"] == list(CAPABILITIES)

    updated = client.put("/api/policy/guest", json={"default": {"pty.open": "allow"}})
    assert updated.status_code == 200, updated.text
    assert updated.json()["default"]["pty.open"] == ALLOW
    # T824: the policy is durable in the v15 table, so a restart re-reads it.
    reopened = GuestPolicy(app.state.settings.db_path).load()
    assert reopened.state("pty.open") == ALLOW

    # T918: a code is addressed by its stable entry_id (uuid), never its digest.
    entry = app.state.relay.pairing.add("AAAAA-BBBBB")
    code = client.put(f"/api/policy/guest/{entry.id}", json={"files.write": "allow"})
    assert code.status_code == 200, code.text
    assert code.json()["override"] == {"files.write": ALLOW}
    assert code.json()["entry_id"] == entry.id
    assert client.get(f"/api/policy/guest/{entry.id}").json()["effective"]["files.write"] == ALLOW
    main = client.get("/api/policy/guest").json()
    assert main["codes"] == {entry.id: {"files.write": ALLOW}}, main["codes"]
    assert main["effective"][entry.id]["files.write"] == ALLOW
    assert code_sha256("AAAAA-BBBBB") not in json.dumps(main)
    assert code_sha256("AAAAA-BBBBB") not in code.text

    bad = client.put("/api/policy/guest", json={"default": {"not.a.bit": "allow"}})
    assert bad.status_code == 422, bad.text
    assert bad.json()["code"] == "invalid_policy"


def test_denied_audit_endpoint_and_capability_bit(client, app: Any) -> None:
    info = client.get("/api/info").json()
    assert "guest.policy" in info["capabilities"]
    audit = client.get("/api/policy/guest/denied?limit=5")
    assert audit.status_code == 200
    assert set(audit.json()) == {"items", "total"}


def test_t965_e2e_off_reports_that_code_overrides_do_not_apply(client, app: Any) -> None:
    """T965: `e2e=off` has no digest, so per-code rows are stored but inert — say so."""
    entry = app.state.relay.pairing.add("AAAAA-BBBBB")
    put = client.put(f"/api/policy/guest/{entry.id}", json={"files.write": ALLOW})
    assert put.status_code == 200, put.text
    body = put.json()
    assert body["override"] == {"files.write": ALLOW}
    assert body["applies"] is False
    assert body["reason"] == "e2e_off"

    got = client.get(f"/api/policy/guest/{entry.id}").json()
    assert (got["applies"], got["reason"]) == (False, "e2e_off")

    main = client.get("/api/policy/guest").json()
    assert main["policy_applies"] == {"code_overrides": False, "reason": "e2e_off"}


def test_t965_e2e_required_says_code_overrides_apply(workspace, tmp_path) -> None:
    from fastapi.testclient import TestClient
    from nini_service.app import create_app
    from nini_service.config import Settings

    app = create_app(
        settings=Settings(
            home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="required"
        ),
        runtime=MemoryRuntime(workspace=workspace),
    )
    with TestClient(app) as live:
        live.headers["Authorization"] = f"Bearer {app.state.token}"
        entry = app.state.relay.pairing.add("AAAAA-BBBBB")
        put = live.put(f"/api/policy/guest/{entry.id}", json={"files.write": ALLOW})
        assert put.status_code == 200, put.text
        assert (put.json()["applies"], put.json()["reason"]) == (True, None)
        assert live.get("/api/policy/guest").json()["policy_applies"] == {
            "code_overrides": True,
            "reason": None,
        }
