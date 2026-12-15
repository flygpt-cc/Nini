"""T1156 — the real ACP bridge + real daemon author proof, pinned in CI.

T1145 proved three facts with a throwaway script (`prove_author.py`) that lived
only in a report:

① a guest opens the turn → the ask says ``guest`` → that guest's
   ``POST /api/permissions/{id}`` is **403 host_only_approval**, the host's 200;
② the host opens the turn → the ask says ``host`` → the guest granted
   ``permissions.approve`` settles it (**200**);
③ an old daemon (does not know ``prompt.author``) → the bridge is handed no
   identity and does not invent one → both asks stay host-only (**403**).

Here they run through the real stack: ``python -m nini_acp_bridge`` as the
adapter process, the fake ACP agent in ``permission`` mode as its child, the
real ``nini_service`` app and a real §17 sealed guest channel. Any future change
that silently drops ``prompt.author`` (the T1145 bug) fails ②.
"""

from __future__ import annotations

import asyncio
import shlex
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest

pytestmark = pytest.mark.asyncio

CODE = "ABCDE-FGHJK"
CH = "ch_e2e"
FAKE_AGENT = Path(__file__).with_name("fake_agent.py")


@asynccontextmanager
async def acp_adapter_area(
    workspace: Path,
    home: Path,
    tmp_path: Path,
    monkeypatch: Any,
    *,
    old_daemon: bool = False,
) -> Any:
    from nini_adapter.config import resolve_agents
    from nini_adapter.remote import RemoteRuntime, probe
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.guest_policy import default_states
    from nini_service.relay import RelayClient
    from test_e2e import Bridge
    from test_relay import FakeConnector, relay_config

    workspace.mkdir(parents=True, exist_ok=True)
    home.mkdir(parents=True, exist_ok=True)
    agent_log = tmp_path / "fake-acp.jsonl"
    acp_child = [sys.executable, str(FAKE_AGENT), "--mode", "permission", "--log", str(agent_log)]
    bridge_cmd = [
        sys.executable,
        "-m",
        "nini_acp_bridge",
        "--acp-command",
        shlex.join(acp_child),
        "--state-dir",
        str(tmp_path / "bridge-state"),
        "--cwd",
        str(workspace),
    ]
    monkeypatch.setenv("NINI_ADAPTER_CMD", shlex.join(bridge_cmd))
    monkeypatch.delenv("NINI_RUNTIME", raising=False)
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(tmp_path / "identity.json"))
    monkeypatch.setenv("NINI_RELAY_ENABLED", "0")
    (home / "config.toml").write_text('[runtime]\nkind = "adapter"\n', encoding="utf-8")

    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="required")
    specs = resolve_agents(home=home)
    assert len(specs) == 1, specs
    info = await probe(specs[0], workspace=str(workspace)) or {}
    capabilities = dict(info.get("capabilities") or {})
    assert capabilities.get("prompt.author") is True, capabilities

    runtime = RemoteRuntime(specs[0], workspace=str(workspace), capabilities=capabilities)
    connector = FakeConnector()
    client = RelayClient(
        settings,
        relay_config(),
        connect=connector,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=5.0,
    )
    client.remember_code(CODE)
    app = create_app(settings=settings, runtime=runtime, relay=client)
    async with app.router.lifespan_context(app):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not client.connected:
            await asyncio.sleep(0.01)
        assert client.connected
        assert app.state.runtime_source == "adapter", app.state.runtime_source
        if old_daemon:
            # What a pre-T1145 daemon's handshake bookkeeping looked like: the
            # bridge's new ability bit is stripped from the live runtime, so
            # RemoteRuntime.prompt drops the identity before it reaches the wire.
            runtime.capabilities.pop("prompt.author", None)
        app.state.guest_policy.set_default(
            {
                **default_states(),
                "sessions.create": "allow",
                "agents.tools": "allow",
                "permissions.approve": "allow",
            }
        )
        bridge = Bridge(app, client, connector.socket)
        bridge.open(CH)
        guest, _hello = await bridge.handshake(CODE, CH)
        yield bridge, runtime, guest, app


async def host_rpc(app: Any, method: str, path: str, body: Any = None) -> dict[str, Any]:
    from nini_service.rpc import handle_rpc

    frame: dict[str, Any] = {"type": "rpc", "id": f"h-{time.monotonic_ns()}", "method": method}
    frame["path"] = path
    if body is not None:
        frame["body"] = body
    return await handle_rpc(app, frame)


async def wait_for_ask(runtime: Any, session_id: str, timeout: float = 20.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in await runtime.replay(0):
            if event["type"] != "permission.requested" or event.get("session") != session_id:
                continue
            request = event["data"].get("request")
            if isinstance(request, dict) and request.get("id"):
                return dict(request)
        await asyncio.sleep(0.02)
    raise AssertionError(f"no ask reached the daemon for {session_id}")


async def wait_for_turn_finished(runtime: Any, session_id: str, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in await runtime.replay(0):
            if event["type"] == "turn.finished" and event.get("session") == session_id:
                return
        await asyncio.sleep(0.02)
    raise AssertionError(f"turn did not finish for {session_id}")


def _assert_host_only_refused(refused: dict[str, Any], request_id: str, reason: str) -> None:
    """Contract §43.5.3: the refusal names why — guest turn vs unattributed."""
    assert refused["status"] == 403, refused
    body = refused["body"]
    assert body["code"] == "host_only_approval", body
    assert body["reason"] == reason, body
    assert body["approval_id"] == request_id, body


async def _guest_opens_the_turn(
    bridge: Any, runtime: Any, guest: Any, app: Any, *, attributed: bool
) -> None:
    created = await bridge.rpc(guest, "s-create", "POST", "/api/sessions", {"title": "访客"})
    assert created["status"] == 201, created
    session_id = str(created["body"]["id"])
    prompted = await bridge.rpc(
        guest, "s-prompt", "POST", f"/api/sessions/{session_id}/prompt", {"text": "run ls"}
    )
    assert prompted["status"] == 200, prompted
    ask = await wait_for_ask(runtime, session_id)
    if attributed:
        assert ask["author"]["kind"] == "guest", ask
        assert ask["author"].get("id"), ask
    else:
        assert "author" not in ask, ask

    refused = await bridge.rpc(
        guest,
        "s-refuse",
        "POST",
        f"/api/permissions/{ask['id']}",
        {"decision": "allow", "by": "web"},
    )
    # T1123 / contract §43.5.3: a guest's own turn (attributed) answers
    # `host_only_guest`; an old daemon that sent no author answers
    # `host_only_unattributed`. The old generic `host_only` was the pre-T1123
    # reason; the code stays the same.
    _assert_host_only_refused(
        refused, ask["id"], "host_only_guest" if attributed else "host_only_unattributed"
    )
    allowed = await host_rpc(
        app, "POST", f"/api/permissions/{ask['id']}", {"decision": "allow", "by": "web"}
    )
    assert allowed["status"] == 200, allowed
    assert allowed["body"]["decision"] == "allow", allowed["body"]
    await wait_for_turn_finished(runtime, session_id)


async def _host_opens_the_turn(
    bridge: Any, runtime: Any, guest: Any, app: Any, *, attributed: bool
) -> None:
    created = await host_rpc(app, "POST", "/api/sessions", {"title": "主人"})
    assert created["status"] == 201, created
    session_id = str(created["body"]["id"])
    prompted = await host_rpc(app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "run ls"})
    assert prompted["status"] == 200, prompted
    ask = await wait_for_ask(runtime, session_id)
    if attributed:
        assert ask["author"] == {"kind": "host"}, ask
    else:
        assert "author" not in ask, ask

    settled = await bridge.rpc(
        guest,
        "g-approve",
        "POST",
        f"/api/permissions/{ask['id']}",
        {"decision": "allow", "by": "web"},
    )
    if attributed:
        assert settled["status"] == 200, settled
        assert settled["body"]["decision"] == "allow", settled["body"]
    else:
        # No author: T1109's fail-closed branch makes the ask host-only even for
        # a guest holding `permissions.approve`; the host still settles it.
        _assert_host_only_refused(settled, ask["id"], "host_only_unattributed")
        allowed = await host_rpc(
            app, "POST", f"/api/permissions/{ask['id']}", {"decision": "allow", "by": "web"}
        )
        assert allowed["status"] == 200, allowed
    await wait_for_turn_finished(runtime, session_id)


async def test_a_real_bridge_attributes_both_a_guests_and_the_hosts_ask(
    tmp_path: Path, monkeypatch: Any
) -> None:
    workspace = tmp_path / "ws"
    async with acp_adapter_area(workspace, tmp_path / "home", tmp_path, monkeypatch) as (
        bridge,
        runtime,
        guest,
        app,
    ):
        await _guest_opens_the_turn(bridge, runtime, guest, app, attributed=True)
        await _host_opens_the_turn(bridge, runtime, guest, app, attributed=True)


async def test_an_old_daemon_leaves_both_asks_host_only(tmp_path: Path, monkeypatch: Any) -> None:
    workspace = tmp_path / "ws"
    async with acp_adapter_area(
        workspace, tmp_path / "home", tmp_path, monkeypatch, old_daemon=True
    ) as (bridge, runtime, guest, app):
        await _guest_opens_the_turn(bridge, runtime, guest, app, attributed=False)
        await _host_opens_the_turn(bridge, runtime, guest, app, attributed=False)
