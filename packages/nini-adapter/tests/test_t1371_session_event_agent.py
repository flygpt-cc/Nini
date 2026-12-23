"""T1371 — a published session row names the agent that owns it.

A `session.created` / `session.updated` frame carries the routed session in
`data.session`. The in-process core store has no agent column, and an adapter's
own row never includes the router's binding either, so the wire row used to
arrive with no `agent` while the envelope had one and `/api/sessions` rows had
one. A client whose list scope filters by `?agent=` then read the event row as
out of scope (its pin / order / running state vanished until the next page).

The router is the authority for the binding, so the same `agent` it tags on the
envelope must be on `data.session` — for the core profile and external adapters
alike. A colliding emitter never steals the first binding's tag.
"""

from __future__ import annotations

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings


class _StubRuntime:
    """Duck-typed runtime: the publish seam needs no I/O from it."""

    connected = True
    pid = None
    capabilities: dict = {}
    runtime_error = None

    def __init__(self, agent_id: str) -> None:
        self.agent_id = agent_id

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None


def _router() -> AgentRouter:
    specs = [
        AgentSpec(id="nini", name="Nini", transport="core", default=True),
        AgentSpec(id="alpha", command=["true"], restart=False),
        AgentSpec(id="beta", command=["true"], restart=False),
    ]
    registry = AgentRegistry(specs, factory=lambda spec: _StubRuntime(spec.id))
    return AgentRouter(registry, bindings=SessionBindings())


def _core_row(session_id: str, *, status: str, updated_at: str) -> dict:
    # The exact shape the core bus publishes (real `service-events.db` row):
    # `engine` is present, `agent` is not.
    return {
        "id": session_id,
        "title": "Auto-app",
        "cwd": "/Users/jerry/XK/auto-app",
        "model": "deepseek-flash",
        "status": status,
        "pinned_at": "2026-12-22T07:48:04.722Z",
        "created_at": "2026-12-22T07:47:49.884Z",
        "updated_at": updated_at,
        "engine": "nini",
        "project_id": "007e9be1d08e",
        "path": "auto-app",
    }


def _adapter_row(session_id: str, *, status: str) -> dict:
    return {
        "id": session_id,
        "title": "ext",
        "cwd": "/tmp",
        "status": status,
        "created_at": "2026-12-22T07:47:49.884Z",
        "updated_at": "2026-12-23T03:08:13.581Z",
    }


@pytest.mark.asyncio
async def test_published_session_events_stamp_the_owning_agent_on_data_session() -> None:
    router = _router()
    try:
        created = router._publish(  # noqa: SLF001 - the publish seam under test
            "nini",
            {
                "type": "session.created",
                "session": "ses_core",
                "data": {
                    "session": _core_row(
                        "ses_core", status="idle", updated_at="2026-12-22T07:47:49.884Z"
                    )
                },
            },
        )
        updated = router._publish(  # noqa: SLF001
            "nini",
            {
                "type": "session.updated",
                "session": "ses_core",
                "data": {
                    "session": _core_row(
                        "ses_core", status="running", updated_at="2026-12-23T03:08:13.581Z"
                    )
                },
            },
        )

        for payload in (created, updated):
            assert payload["agent"] == "nini"
            row = payload["data"]["session"]
            assert row["agent"] == "nini", "data.session must carry the routed agent"
            assert row["engine"] == "nini"
            assert row["pinned_at"] == "2026-12-22T07:48:04.722Z"
        assert updated["data"]["session"]["status"] == "running"
        assert router.bindings.get("ses_core") == "nini"

        # External adapters go through the same seam and get the same shape.
        ext_created = router._publish(  # noqa: SLF001
            "alpha",
            {
                "type": "session.created",
                "session": "ses_ext",
                "data": {"session": _adapter_row("ses_ext", status="idle")},
            },
        )
        ext_updated = router._publish(  # noqa: SLF001
            "alpha",
            {
                "type": "session.updated",
                "session": "ses_ext",
                "data": {"session": _adapter_row("ses_ext", status="running")},
            },
        )
        for payload in (ext_created, ext_updated):
            assert payload["agent"] == "alpha"
            assert payload["data"]["session"]["agent"] == "alpha"
        assert ext_updated["data"]["session"]["status"] == "running"
        assert router.bindings.get("ses_ext") == "alpha"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_colliding_emitter_keeps_the_first_binding_on_the_row() -> None:
    router = _router()
    try:
        first = router._publish(  # noqa: SLF001
            "alpha",
            {
                "type": "session.created",
                "session": "ses_shared",
                "data": {"session": _adapter_row("ses_shared", status="idle")},
            },
        )
        assert first["data"]["session"]["agent"] == "alpha"

        collided = router._publish(  # noqa: SLF001
            "beta",
            {
                "type": "session.updated",
                "session": "ses_shared",
                "data": {"session": _adapter_row("ses_shared", status="running")},
            },
        )
        assert collided["agent"] == "beta"
        assert collided["data"]["session"]["agent"] == "alpha"
        assert router.bindings.get("ses_shared") == "alpha"
    finally:
        await router.stop()
