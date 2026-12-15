"""T1125 — approval attribution in the **router + core profile** topology.

The host-only rule ("a guest may not settle the ask its own prompt caused") was
proven for `core` direct (`test_permission_author_host_only.py`) and for an
`adapter` profile (`test_adapter_approval_author.py`). The multi-agent
`AgentRouter` in front of a `transport = "core"` profile was the shape nobody
drove end to end: `router.permission_row` forwards to the owning core profile
(T812/T1109), but nothing would go red if that forwarding disappeared.

Topology × approval-host-only coverage matrix (T1125):

    topology             covered by
    core (direct)        test_permission_author_host_only.py
    adapter (single)     test_adapter_approval_author.py
    router -> core       THIS FILE
    router -> adapter    not covered end to end (no such test exists yet; the
                         adapter path itself is covered above and the router
                         forwarding is covered here). Explicitly recorded as a
                         remaining gap in the T1255 report, not silently skipped.
"""

from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_core import EchoProvider
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.core_agent import CoreAgentRuntime
from nini_service.rpc import handle_rpc

CODE = "ABCDE-FGHJK"
CH = "ch_e2e"


def _script(target: Path) -> list[Any]:
    from nini_core.provider.echo import call, text_turn, tool_turn

    return [
        tool_turn(call("write", {"path": str(target), "content": "router-core"})),
        text_turn("done"),
    ]


@asynccontextmanager
async def router_core_area(workspace: Path, home: Path) -> Any:
    from nini_service.guest_policy import default_states
    from nini_service.relay import RelayClient
    from test_e2e import Bridge
    from test_relay import FakeConnector, relay_config

    connector = FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="required")
    core = SqliteRuntime(
        db_path=home.parent / "router-core.db",
        workspace=workspace,
        provider=EchoProvider(_script(workspace.parent / "t1125-written.txt")),
    )
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    wrapper = CoreAgentRuntime(core, spec)
    registry = AgentRegistry([spec], workspace=str(workspace), factory=lambda _spec: wrapper)
    router = AgentRouter(
        registry, bindings=SessionBindings(home / "agents.json"), workspace=str(workspace)
    )
    router.core_runtime = core  # same hook the service's _multi_adapter sets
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
                "agents.tools": "allow",
                "permissions.approve": "allow",
            }
        )
        bridge = Bridge(app, client, connector.socket)
        bridge.open(CH)
        guest, _ = await bridge.handshake(CODE, CH)
        yield bridge, router, core, guest, app


async def host_rpc(app: Any, method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {
        "type": "rpc",
        "id": f"h-{time.monotonic_ns()}",
        "method": method,
        "path": path,
    }
    if body is not None:
        frame["body"] = body
    return await handle_rpc(app, frame)


def _written_router_core(target: Path) -> bool:
    """True only once the full written content is on disk (T1183)."""
    try:
        return target.read_text(encoding="utf-8") == "router-core"
    except FileNotFoundError:
        return False


async def wait_for_pending(core: Any, session_id: str, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rows = await core.pending_permissions(session_id)
        if rows:
            return dict(rows[0])
        await asyncio.sleep(0.01)
    raise AssertionError("the core profile's ask never reached its ledger")


def test_router_plus_core_approval_is_host_only_end_to_end(workspace: Path, tmp_path: Path) -> None:
    """Guest prompt -> core write ask -> guest 403 -> host 200 -> file lands."""

    async def scenario() -> None:
        async with router_core_area(workspace, tmp_path / "home") as (
            bridge,
            router,
            core,
            guest,
            app,
        ):
            assert isinstance(router, AgentRouter)
            created = await bridge.rpc(
                guest, "s-create", "POST", "/api/sessions", {"title": "访客的会话"}
            )
            assert created["status"] == 201, created
            session_id = str(created["body"]["id"])
            assert created["body"].get("agent") == "nini", created

            prompted = await bridge.rpc(
                guest,
                "g-prompt",
                "POST",
                f"/api/sessions/{session_id}/prompt",
                {"text": "写一个文件"},
            )
            assert prompted["status"] in (200, 202), prompted

            pending = await wait_for_pending(core, session_id)
            assert pending["author"]["kind"] == "guest", pending
            request_id = str(pending["id"])

            refused = await bridge.rpc(
                guest,
                "g-approve",
                "POST",
                f"/api/permissions/{request_id}",
                {"decision": "allow", "by": "web"},
            )
            assert refused["status"] == 403, refused
            body = refused["body"]
            assert body["code"] == "host_only_approval", body
            assert body["capability"] == "write", body
            assert body["reason"] == "host_only_guest", body
            still = await core.pending_permissions(session_id)
            assert [row["id"] for row in still] == [request_id], still

            target = tmp_path / "t1125-written.txt"
            # Approving the `write` ask lets the tool run, which then asks the
            # second (workspace-external) `external_path` approval; approve every
            # pending host-only row until the file lands.
            # T1183: wait for the *content*, not exists(): open() creates the
            # inode before close() fills it (probe: 28/200 empty reads @ 5 ms).
            deadline = time.monotonic() + 10
            approved: list[str] = []
            while time.monotonic() < deadline and not _written_router_core(target):
                rows = await core.pending_permissions(session_id)
                if not rows:
                    await asyncio.sleep(0.02)
                    continue
                pending_id = str(rows[0]["id"])
                if pending_id in approved:
                    await asyncio.sleep(0.02)
                    continue
                allowed = await host_rpc(
                    app,
                    "POST",
                    f"/api/permissions/{pending_id}",
                    {"decision": "allow", "by": "web"},
                )
                assert allowed["status"] == 200, allowed
                assert allowed["body"]["decision"] == "allow", allowed
                approved.append(pending_id)
                await asyncio.sleep(0.05)
            assert request_id in approved, approved
            assert _written_router_core(target), "the approved write never landed"
            assert target.read_text(encoding="utf-8") == "router-core"

    asyncio.run(scenario())
