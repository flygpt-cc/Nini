"""T1125 residual / T1292 — approval attribution in the **router + adapter** topology.

`test_t1255_router_core_approval.py` covers router -> core; `test_adapter_approval_author.py`
covers an adapter directly. The combination — a visitor's prompt routed through
`AgentRouter` to a real stdio adapter process — had no end-to-end test, so a
regression in `AgentRouter.permission_row`'s forward to the owning adapter
(`RemoteRuntime.permission_row`, announced author echoed back) would have let a
guest settle the ask its own prompt caused.

Topology matrix row added here:

    router -> adapter    THIS FILE (guest 403 host_only_unattributed -> host deny;
                         second ask host allow -> agent writes on host disk)
"""

from __future__ import annotations

import asyncio
import shlex
import sys
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from test_adapter_approval_author import (
    AGENT,
    CH,
    CODE,
    EXPECTED_WRITE,
    _assert_refused,
    _written,
    host_rpc,
    open_guest_session,
    wait_for_ask,
    wait_for_turn_end,
)


@asynccontextmanager
async def router_adapter_area(
    workspace: Path,
    home: Path,
    tmp_path: Path,
    monkeypatch: Any,
) -> Any:
    """One real adapter process behind `AgentRouter`, one sealed guest."""

    from nini_adapter.config import resolve_agents
    from nini_adapter.registry import AgentRegistry
    from nini_adapter.remote import RemoteRuntime, probe
    from nini_adapter.router import AgentRouter, SessionBindings
    from nini_service.app import create_app
    from nini_service.config import Settings
    from nini_service.guest_policy import default_states
    from nini_service.relay import RelayClient
    from test_e2e import Bridge
    from test_relay import FakeConnector, relay_config

    target = tmp_path / "t1292-router-adapter-written.txt"
    script = tmp_path / "write_agent.py"
    script.write_text(AGENT, encoding="utf-8")
    monkeypatch.setenv("T1109_TARGET", str(target))
    monkeypatch.setenv("T1109_ORDER_FILE", str(tmp_path / "t1292-order.json"))
    monkeypatch.setenv("T1109_REPORT_AUTHOR", "none")
    monkeypatch.setenv(
        "NINI_ADAPTER_CMD",
        " ".join(shlex.quote(part) for part in (sys.executable, str(script))),
    )
    monkeypatch.delenv("NINI_RUNTIME", raising=False)

    home.mkdir(parents=True, exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="required")
    (home / "config.toml").write_text('[runtime]\nkind = "adapter"\n', encoding="utf-8")
    specs = resolve_agents(home=home)
    assert len(specs) == 1, specs
    info = await probe(specs[0], workspace=str(workspace)) or {}
    assert info.get("capabilities", {}).get("prompt.author") is True, info

    def factory(spec: Any) -> Any:
        return RemoteRuntime(
            spec,
            workspace=str(workspace),
            capabilities=info.get("capabilities") or {},
        )

    registry = AgentRegistry(specs, workspace=str(workspace), factory=factory)
    router = AgentRouter(
        registry,
        bindings=SessionBindings(home / "agents.json"),
        workspace=str(workspace),
    )
    connector = FakeConnector()
    client = RelayClient(
        settings,
        relay_config(),
        connect=connector,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=2.0,
    )
    client.remember_code(CODE)
    app = create_app(settings=settings, runtime=router, relay=client)
    async with app.router.lifespan_context(app):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not client.connected:
            await asyncio.sleep(0.01)
        assert client.connected
        app.state.guest_policy.set_default(
            {
                **default_states(),
                "sessions.create": "allow",
                # T1292: on a pure-adapter router a guest without this lands in
                # the echo bucket, which forces a core profile (501) — this test
                # is about the adapter path, so the guest picks its workspace.
                "projects.select": "allow",
                "agents.tools": "allow",
                "permissions.approve": "allow",
            }
        )
        bridge = Bridge(app, client, connector.socket)
        bridge.open(CH)
        guest, _ = await bridge.handshake(CODE, CH)
        yield bridge, router, guest, app, target


def test_router_plus_adapter_approval_is_host_only_end_to_end(
    workspace: Path, tmp_path: Path, monkeypatch: Any
) -> None:
    async def scenario() -> None:
        async with router_adapter_area(workspace, tmp_path / "home", tmp_path, monkeypatch) as (
            bridge,
            router,
            guest,
            app,
            target,
        ):
            session_id = await open_guest_session(bridge, guest)
            prompted = await bridge.rpc(
                guest,
                "s-prompt",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "写个文件"},
            )
            assert prompted["status"] == 200, prompted

            ask = await wait_for_ask(router, session_id)
            assert ask["tool"] == "write", ask
            assert "author" not in ask, ask

            refused = await bridge.rpc(
                guest,
                "s-approve",
                "POST",
                f"/api/permissions/{ask['id']}",
                {"decision": "allow", "by": "web"},
            )
            _assert_refused(refused, ask["id"], "write", reason="host_only_unattributed")

            ended = await host_rpc(
                app, "POST", f"/api/permissions/{ask['id']}", {"decision": "deny", "by": "web"}
            )
            assert ended["status"] == 200, ended
            await wait_for_turn_end(router, session_id, ask["message_id"])
            assert not target.exists(), "the agent wrote the file on a guest's signature"

            second_session = await open_guest_session(bridge, guest, "s-create-2")
            prompted_again = await bridge.rpc(
                guest,
                "s-prompt-2",
                "POST",
                f"/api/sessions/{second_session}/prompt",
                {"text": "再写个文件"},
            )
            assert prompted_again["status"] == 200, prompted_again
            second = await wait_for_ask(router, second_session)
            allowed = await host_rpc(
                app, "POST", f"/api/permissions/{second['id']}", {"decision": "allow", "by": "web"}
            )
            assert allowed["status"] == 200, allowed
            assert allowed["body"]["decision"] == "allow", allowed["body"]
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and not _written(target):
                await asyncio.sleep(0.02)
            assert _written(target), "the host's approval did not reach the adapter"
            assert target.read_text(encoding="utf-8") == EXPECTED_WRITE

    asyncio.run(scenario())
