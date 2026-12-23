"""Host-side capability plumbing: ``RemoteRuntime`` must never answer 500.

The regression this file guards: the router called ``runtime.rename_session``
unconditionally, but the proxy only binds that name when the agent declared
``sessions.rename`` — so `PATCH /api/sessions/{id}` died with ``AttributeError``
→ HTTP 500. Every optional capability now has (a) a real public entry point and
(b) a typed ``*_unsupported`` refusal (501) when the agent does not declare it.
"""

from __future__ import annotations

import sys
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import OPTIONAL_CAPABILITIES, RemoteRuntime, _CapabilityHook
from nini_adapter.router import AgentRouter, SessionBindings

pytestmark = pytest.mark.asyncio

OLD_ADAPTER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session


class Old(AdapterServer):
    # A pre-§32/§35 proxy: nine methods, no optional hooks.

    def __init__(self):
        super().__init__(name="old", version="1.0.0")
        self.rows = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id="ses_old", title=title or "old")
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return "msg_1"

    async def abort(self, session_id):
        return False

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {}


asyncio.run(Old().run_stdio())
"""


def _preset(capabilities: dict[str, Any]) -> tuple[RemoteRuntime, list[tuple[str, dict]]]:
    """A proxy with canned handshake bits and a recording ``_rpc`` (no process)."""
    spec = AgentSpec(command=[sys.executable, "-c", "pass"], id="fake", restart=False)
    runtime = RemoteRuntime(spec, capabilities=capabilities)
    calls: list[tuple[str, dict]] = []
    moved: dict[str, str] = {}

    async def fake_rpc(method: str, params: dict | None = None) -> Any:
        calls.append((method, dict(params or {})))
        session_id = (params or {}).get("id")
        if method == "sessions.rename":
            row: dict[str, Any] = {
                "id": session_id,
                "title": (params or {})["title"],
                "created_at": "2026-12-07T00:00:00Z",
                "updated_at": "2026-12-07T00:00:00Z",
            }
            if session_id in moved:
                row["cwd"] = moved[session_id]
            return {"session": row}
        if method == "sessions.cwd":
            moved[str(session_id)] = (params or {})["cwd"]
            return {
                "session": {
                    "id": session_id,
                    "title": "t",
                    "cwd": moved[str(session_id)],
                    "created_at": "2026-12-07T00:00:00Z",
                    "updated_at": "2026-12-07T00:00:00Z",
                }
            }
        if method == "sessions.model":
            return {
                "session": {
                    "id": session_id,
                    "title": "t",
                    "model": (params or {})["model"],
                    "created_at": "2026-12-07T00:00:00Z",
                    "updated_at": "2026-12-07T00:00:00Z",
                }
            }
        if method == "sessions.pin":
            return {
                "ok": True,
                "session": {
                    "id": session_id,
                    "title": "t",
                    "pinned_at": "2026-12-07T00:00:00Z" if (params or {}).get("pinned") else None,
                    "created_at": "2026-12-07T00:00:00Z",
                    "updated_at": "2026-12-07T00:00:00Z",
                },
            }
        if method == "console.log":
            return {
                "items": [],
                "has_more": False,
                "next_before": None,
                "source": "db",
            }
        raise AssertionError(f"unexpected RPC {method}")

    runtime._rpc = fake_rpc  # type: ignore[method-assign]
    return runtime, calls


async def test_rename_session_exists_and_forwards_the_rpc() -> None:
    """§35: the public writer exists once declared and forwards exactly §35's frame."""
    runtime, calls = _preset({"sessions.rename": True})
    assert callable(getattr(runtime, "rename_session", None))

    renamed = await runtime.rename_session("ses_p1", "renamed parent")

    named = [call for call in calls if call[0] == "sessions.rename"]
    assert named[0][1] == {"id": "ses_p1", "title": "renamed parent"}
    assert renamed.title == "renamed parent"
    assert renamed.id == "ses_p1"


async def test_router_rename_is_local_and_needs_no_agent_hook() -> None:
    """An old proxy has no `sessions.rename`; the adapter still renames locally."""
    spec = AgentSpec(
        command=[sys.executable, "-c", OLD_ADAPTER],
        id="old",
        name="Old",
        default=True,
        restart=False,
    )
    router = AgentRouter(AgentRegistry([spec]), bindings=SessionBindings())
    try:
        session = await router.create_session(title="x")
        renamed = await router.rename_session(session.id, "new name")
        assert renamed.title == "new name"
        # The detail read applies the same title override as the list.
        assert (await router.get_session(session.id)).title == "new name"
        # The agent's own store was never told (it has no hook at all).
        assert (await router.list_sessions())[0].title == "new name"
    finally:
        await router.stop()


async def test_update_session_forwards_sessions_cwd_and_returns_new_cwd() -> None:
    """R2: `update_session(cwd=…)` → `sessions.cwd {id, cwd}` → the moved row."""
    runtime, calls = _preset({"sessions.cwd": True})
    assert callable(getattr(runtime, "update_session", None))

    moved = await runtime.update_session("ses_p1", cwd="/w/new")

    assert calls == [("sessions.cwd", {"id": "ses_p1", "cwd": "/w/new"})]
    assert moved.id == "ses_p1"
    assert moved.cwd == "/w/new"


async def test_update_session_keeps_title_only_and_combined_paths_working() -> None:
    """A title-only call still goes through `sessions.rename`; both move then rename."""
    runtime, calls = _preset({"sessions.rename": True, "sessions.cwd": True})

    renamed = await runtime._update_session("ses_p1", title="renamed")
    assert calls == [("sessions.rename", {"id": "ses_p1", "title": "renamed"})]
    assert renamed.title == "renamed"

    calls.clear()
    both = await runtime.update_session("ses_p1", cwd="/w/new", title="renamed")
    assert [method for method, _params in calls] == ["sessions.cwd", "sessions.rename"]
    assert calls[0][1] == {"id": "ses_p1", "cwd": "/w/new"}
    assert both.title == "renamed" and both.cwd == "/w/new"

    with pytest.raises(ValueError):
        await runtime._update_session("ses_p1")


async def test_set_session_model_forwards_sessions_model() -> None:
    """§35.5: `sessions.model {id, model}` → the returned effective session."""
    runtime, calls = _preset({"sessions.model": True})
    assert callable(getattr(runtime, "set_session_model", None))

    switched = await runtime.set_session_model("ses_m1", "deepseek-mainland/deepseek-flash")

    assert calls == [
        ("sessions.model", {"id": "ses_m1", "model": "deepseek-mainland/deepseek-flash"})
    ]
    assert switched.model == "deepseek-mainland/deepseek-flash"


async def test_every_capability_map_entry_has_a_public_method() -> None:
    """Reflection guard: a `self._impl` without a public name is the next 500.

    ``_apply_capabilities`` iterates :data:`OPTIONAL_CAPABILITIES`; if a future
    entry forgets the public counterpart, `getattr(runtime, name)` raises
    ``AttributeError`` and an unconditional caller turns that into HTTP 500.
    Every key must therefore be (1) a real attribute of ``RemoteRuntime``, and
    (2) delegate to the private impl it names.
    """
    for public, (_capability, impl) in OPTIONAL_CAPABILITIES.items():
        assert hasattr(RemoteRuntime, public), f"{public} has no public method"
        assert callable(getattr(RemoteRuntime, impl, None)), f"{impl} is not a method"
        assert impl == f"_{public}", f"{public} does not delegate to {impl}"
    # The writers are guarded descriptors, not unconditional methods.
    for public in (
        "pin_session",
        "rename_session",
        "update_session",
        "set_session_model",
        "console_log_page",
        "list_session_jobs",
        "cancel_session_job",
    ):
        assert isinstance(getattr(RemoteRuntime, public), _CapabilityHook)


@pytest.mark.parametrize(
    ("public", "private", "code", "args", "kwargs"),
    [
        ("pin_session", "_pin_session", "pin_unsupported", ("ses_x",), {}),
        ("rename_session", "_rename_session", "rename_unsupported", ("ses_x", "t"), {}),
        (
            "update_session",
            "_update_session",
            "cwd_unsupported",
            ("ses_x",),
            {"cwd": "/w/new"},
        ),
        (
            "set_session_model",
            "_set_session_model",
            "model_switch_unsupported",
            ("ses_x", "a/b"),
            {},
        ),
        (
            "console_log_page",
            "_console_log_page",
            "console_log_unsupported",
            ("ses_x",),
            {},
        ),
        (
            "list_session_jobs",
            "_list_session_jobs",
            "session_jobs_unsupported",
            ("ses_x",),
            {},
        ),
        (
            "cancel_session_job",
            "_cancel_session_job",
            "session_jobs_unsupported",
            ("job_x",),
            {},
        ),
    ],
)
async def test_unsupported_capabilities_are_typed_501_not_500(
    public: str, private: str, code: str, args: tuple, kwargs: dict
) -> None:
    """Every optional writer: hidden from `getattr`, and a typed 501 if forced."""
    runtime, _calls = _preset({})
    assert getattr(runtime, public, None) is None

    with pytest.raises(Exception) as failure:
        await getattr(runtime, private)(*args, **kwargs)
    assert str(getattr(failure.value, "code", "")) == code
    assert getattr(failure.value, "http_status", None) == 501


async def test_opencode_style_handshake_keeps_the_writers_honest() -> None:
    """A handshake that declares the bits exposes the writers; one that does not hides them."""
    declared, _ = _preset(
        {
            "sessions.pin": True,
            "sessions.rename": True,
            "sessions.cwd": True,
            "sessions.model": True,
        }
    )
    assert callable(declared.pin_session)
    assert callable(declared.rename_session)
    assert callable(declared.update_session)
    assert callable(declared.set_session_model)

    silent, _ = _preset({})
    assert getattr(silent, "pin_session", None) is None
    assert getattr(silent, "rename_session", None) is None
    assert getattr(silent, "update_session", None) is None
    assert getattr(silent, "set_session_model", None) is None
    # `list_pinned_sessions` is always bound: every agent answers the `pinned`
    # block inside `sessions.list`, so an empty block is honest.
    assert callable(silent.list_pinned_sessions)


class _PinAgent:
    """An external agent with one session; the *router* owns its pin.

    This is the opencode-first daemon: §32 in agent mode is adapter-local UI
    metadata, so the agent neither declares nor receives a pin.
    """

    agent_id = "opencode"
    connected = True
    pid = None
    runtime_error = None
    capabilities: dict = {}

    def __init__(self) -> None:
        from nini_protocol import Session

        self.pins: list[tuple[str, bool]] = []
        self.rows = {"ses_oc": Session(id="ses_oc", title="t")}

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def subscribe(self):
        return
        yield  # pragma: no cover - async generator that never emits

    async def list_sessions(self, limit: int = 50):
        return list(self.rows.values())[:limit]

    async def get_session(self, session_id: str):
        return self.rows[session_id]

    async def pin_session(self, session_id: str, pinned: bool = True):
        self.pins.append((session_id, pinned))
        return self.rows[session_id]


async def test_pin_is_adapter_local_even_without_a_core_profile() -> None:
    """§32 needs no agent hook any more: the pin is stored by the adapter."""
    spec = AgentSpec(id="opencode", name="OpenCode", default=True, command=["unused"])
    agent = _PinAgent()
    router = AgentRouter(
        AgentRegistry([spec], factory=lambda _spec: agent), bindings=SessionBindings()
    )
    try:
        await router.start()  # warms the default agent
        router.bindings.set("ses_oc", "opencode")
        assert callable(getattr(router, "pin_session", None))

        pinned = await router.pin_session("ses_oc", pinned=True)
        assert pinned.pinned_at is not None
        assert agent.pins == []  # the agent was never asked to pin
        assert [row.id for row in await router.list_pinned_sessions()] == ["ses_oc"]
    finally:
        await router.stop()
