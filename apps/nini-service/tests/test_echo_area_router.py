"""T833 — a multi-agent daemon gets the same visitor area as a single-agent one.

T828 seeded the shared echo bucket at boot, but `AgentRouter.create_session` had
no `project_marker`, so every install with more than one profile skipped the
seed ("this runtime cannot file a row into the echo bucket") — and T812's guest
fallback quietly created a *default agent* session instead. The visitor area
simply did not exist on a nini + ACP install.

This file drives the real multi-agent stack: one `transport = "core"` profile
(`nini`) plus one ACP stub, built from `config.toml` exactly like a user's
machine. It pins, in order:

1. boot seeds **exactly one** echo row, stored as `agent="echo"` /
   `project_id="echo"`, host-owned, and the wire keeps the T812 masking;
2. a paired guest sees it through `SessionScope` (the T803 rule, not a copy) —
   and does **not** see the host's own session;
3. a prompt on the area stores the question and calls the provider **zero**
   times (engine = echo);
4. a guest with no `agents.use` lands in the echo bucket — not on the router's
   default agent (T812's second symptom of the same root cause);
5. a *pure-adapter* router (no core profile) still behaves exactly as before:
   no seed, and the default agent as the fallback.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import sys
import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from nini_adapter.router import AgentRouter
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.echo_area import ECHO_AREA_TITLE, echo_host, marker_path
from nini_service.guest_policy import ALLOW, CAPABILITIES, DENY, policy_path
from nini_service.models import ECHO_ENGINE, ECHO_PROJECT_ID
from nini_service.rpc import handle_rpc
from nini_service.scope import SessionScope

pytestmark = pytest.mark.asyncio

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
HOST: dict[str, Any] | None = None

#: The same tiny ACP agent the router/service suites use. Its `create_session`
#: takes `(title, cwd, model)` only — an agent that never heard of T833's
#: keywords — which is exactly the point: nothing may leak onto that wire.
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL = sys.argv[1]


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}
        self.seen = []

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL)
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return []

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        self.seen.append(text)
        return {"message_id": f"m_{LABEL}_{len(self.seen)}"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


def _command(label: str) -> list[str]:
    return [sys.executable, "-c", HANDLER, label]


def _multi_config() -> str:
    """nini (`transport = "core"`) + one ACP agent — the install T828 could not seed."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        'name = "Alpha"\n'
        f"command = {json.dumps(_command('alpha'))}\n"
    )


def _pure_adapter_config() -> str:
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        f"command = {json.dumps(_command('alpha'))}\n\n"
        "[[runtime.agents]]\n"
        'id = "beta"\n'
        f"command = {json.dumps(_command('beta'))}\n"
    )


class RelayProbe:
    """The relay surface the seeder reads (`enabled`), with no socket at all."""

    def __init__(self, *, enabled: bool = True) -> None:
        self._enabled = enabled

    @property
    def enabled(self) -> bool:
        return self._enabled

    def bind(self, app: Any) -> RelayProbe:
        self.app = app
        return self

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def status(self) -> dict[str, Any]:
        return {"enabled": self.enabled, "connected": False}


def _write_policy(home: Path, *, default: dict[str, str]) -> None:
    path = policy_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"default": default, "codes": {}}), encoding="utf-8")


@contextlib.asynccontextmanager
async def boot(
    tmp_path: Path,
    *,
    config: str | None = None,
    guest_default: dict[str, str] | None = None,
) -> AsyncIterator[Any]:
    """One real daemon lifetime: adapter config, injected relay, no port bound."""
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config or _multi_config(), encoding="utf-8")
    if guest_default is not None:
        _write_policy(home, default=guest_default)
    workspace = tmp_path / "workspace"
    workspace.mkdir(exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, relay=RelayProbe())
    async with app.router.lifespan_context(app):
        yield app


# --------------------------------------------------------------------- helpers
def _frame(method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def rpc(
    app: Any, method: str, path: str, body: Any = None, actor: Any = HOST
) -> dict[str, Any]:
    return await handle_rpc(app, _frame(method, path, body), actor)


def core_of(app: Any) -> Any:
    """The raw `SqliteRuntime` behind the router's core profile (T833 wiring)."""
    core = getattr(app.state.runtime, "core_runtime", None)
    assert core is not None, "this daemon has no core profile"
    return core


async def echo_rows(app: Any) -> list[dict[str, Any]]:
    """Every stored row in the echo bucket (the wire masks it, storage does not)."""
    rows, _ = await core_of(app).store.list_sessions_page(
        50, None, include_all=True, project_id=ECHO_PROJECT_ID
    )
    return [dict(row) for row in rows]


async def settle(app: Any, session_id: str, timeout: float = 10.0) -> None:
    """Wait until the core engine reports the turn finished."""
    agent = core_of(app).agent
    deadline = time.monotonic() + timeout
    while agent.is_running(session_id):
        if time.monotonic() > deadline:  # pragma: no cover - a hung turn
            raise AssertionError(f"turn for {session_id} never finished")
        await asyncio.sleep(0.02)


class ProxyProvider:
    """Records every attribute access/call a turn would make on the provider."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner
        self.calls: list[Any] = []

    def __getattr__(self, name: str) -> Any:
        target = getattr(self.inner, name)
        if not callable(target):
            return target

        def call(*args: Any, **kwargs: Any) -> Any:
            self.calls.append((name, args, kwargs))
            return target(*args, **kwargs)

        return call


@pytest_asyncio.fixture
def guest_default() -> dict[str, str]:
    policy = {cap: ALLOW for cap in CAPABILITIES}
    policy["agents.use"] = DENY
    return policy


@pytest_asyncio.fixture
def plain_visitor() -> dict[str, str]:
    """A visitor that may use nini but may not pick a project (T812/T1016).

    The created session is a *real* engine row (`engine="nini"`) filed into the
    echo bucket, which is the shape the bug is about: an echo row whose `engine`
    says nothing and whose `project_id` is masked.
    """
    policy = {cap: ALLOW for cap in CAPABILITIES}
    policy["projects.select"] = DENY
    return policy


@pytest_asyncio.fixture
def full_visitor() -> dict[str, str]:
    """A visitor with every bit: its own sessions live *outside* the bucket."""
    return {cap: ALLOW for cap in CAPABILITIES}


# ------------------------------------------------------- 1. what boot creates
async def test_a_multi_agent_daemon_seeds_exactly_one_echo_area(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        runtime = app.state.runtime
        assert isinstance(runtime, AgentRouter), "config must build a router"
        assert echo_host(runtime) is True, "a core profile is what makes the bucket possible"

        rows = await echo_rows(app)
        assert len(rows) == 1, rows
        row = rows[0]
        assert row["title"] == ECHO_AREA_TITLE == "访客区"
        assert row["agent"] == ECHO_ENGINE, "stored as the echo engine marker (T812)"
        assert row["project_id"] == ECHO_PROJECT_ID, "filed in the guest-visible bucket"
        assert row["owner_code_id"] is None, "the host owns the visitor area"
        assert row["kind"] == "root"
        assert row["model"] is None, "no engine, so no model: nothing reaches a provider"

        listed = await rpc(app, "GET", "/api/sessions")
        assert listed["status"] == 200, listed
        items = listed["body"]["items"]
        assert [item["id"] for item in items] == [row["id"]], "one row, nothing else"
        assert items[0]["engine"] == ECHO_ENGINE
        assert items[0]["agent"] is None
        assert items[0]["project_id"] is None, "the bucket is masked on the wire"

    assert marker_path(tmp_path / "home").exists(), "the once-per-install flag is written"


async def test_a_second_boot_does_not_seed_again(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        assert len(await echo_rows(app)) == 1
    async with boot(tmp_path) as app:
        assert len(await echo_rows(app)) == 1, "the marker, not the row, is the gate"


# ---------------------------------------------------- 2. a guest can see it
async def test_a_guest_sees_the_area_through_the_scope(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        area = (await echo_rows(app))[0]
        private = await rpc(app, "POST", "/api/sessions", {"title": "host work", "agent": "nini"})
        assert private["status"] == 201, private
        host_id = private["body"]["id"]

        listed = await rpc(app, "GET", "/api/sessions", actor=GUEST_A)
        assert listed["status"] == 200, listed
        ids = [item["id"] for item in listed["body"]["items"]]
        assert ids == [area["id"]], "the visitor area, and only it"

        # The rule itself (not a substring of the route): the shared bucket is
        # visible, the host's own session is not.
        scope = SessionScope(app.state, GUEST_A)
        assert await scope.may_see(area["id"]) is True
        assert await scope.may_see(host_id) is False

        detail = await rpc(app, "GET", f"/api/sessions/{area['id']}", actor=GUEST_A)
        assert detail["status"] == 200, detail
        assert (await rpc(app, "GET", f"/api/sessions/{host_id}", actor=GUEST_A))["status"] == 404


# ------------------------------------------- 3. zero model calls on the area
async def test_a_prompt_on_the_area_never_reaches_a_provider(tmp_path: Path) -> None:
    async with boot(tmp_path) as app:
        area = (await echo_rows(app))[0]
        core = core_of(app)
        recorder = ProxyProvider(core.provider)
        core.provider = recorder

        sent = await rpc(app, "POST", f"/api/sessions/{area['id']}/prompt", {"text": "有人在吗"})
        assert sent["status"] == 200, sent
        await settle(app, area["id"])

        assert recorder.calls == [], "echo stores the question; no model is asked"
        messages = await core.list_messages(area["id"])
        assert [message.role for message in messages] == ["user"]
        assert (
            "".join(
                str(part.text or "")
                for part in messages[0].parts or []
                if str(getattr(part, "type", "")) == "text"
            )
            == "有人在吗"
        )
        finished = [
            event
            for event in await core.replay(0)
            if getattr(event, "type", "") == "turn.finished"
            and (getattr(event, "session", None) or getattr(event, "session_id", None))
            == area["id"]
        ]
        assert finished, "the turn must settle, or the client spins forever"
        assert (getattr(finished[-1], "data", None) or {})["reason"] == ECHO_ENGINE


# ---------------------------------------- 4. the guest fallback is the bucket
async def test_a_guest_without_agents_use_lands_in_the_echo_bucket(
    tmp_path: Path, guest_default: dict[str, str]
) -> None:
    """T812's second symptom: on a router this used to become a default-agent row."""
    async with boot(tmp_path, guest_default=guest_default) as app:
        area = (await echo_rows(app))[0]

        created = await rpc(app, "POST", "/api/sessions", {"title": "留个言"}, actor=GUEST_A)
        assert created["status"] == 201, created
        body = created["body"]
        assert body["engine"] == ECHO_ENGINE, "the echo engine, not the router's default"
        assert body["agent"] is None and body["project_id"] is None, body

        stored = await core_of(app).store.get_session(body["id"])
        assert stored is not None
        assert stored["project_id"] == ECHO_PROJECT_ID, "the shared bucket, not alpha's store"
        assert stored["agent"] == ECHO_ENGINE
        assert stored["owner_code_id"] == "code-A", "the guest owns it (T803)"
        # Routing still finds it: the row lives in the core store, so the binding
        # names the core profile (never the router's default agent).
        assert app.state.runtime.bindings.get(body["id"]) == "nini"

        # The other guest sees it too (the bucket is shared), inside one list.
        theirs = await rpc(
            app,
            "GET",
            "/api/sessions",
            actor={"kind": "guest", "code_id": "code-B", "channel": "c"},
        )
        ids = {item["id"] for item in theirs["body"]["items"]}
        assert {area["id"], body["id"]} <= ids, ids


# ------------------------------------- 5. a pure-adapter router is unchanged
async def test_a_router_without_a_core_profile_still_skips_the_seed(
    tmp_path: Path, guest_default: dict[str, str]
) -> None:
    async with boot(tmp_path, config=_pure_adapter_config(), guest_default=guest_default) as app:
        runtime = app.state.runtime
        assert isinstance(runtime, AgentRouter)
        assert echo_host(runtime) is False, "a pure-adapter router owns no store"
        assert not marker_path(tmp_path / "home").exists(), "nothing seeded, nothing recorded"

        # T812's pre-T833 answer is preserved: the router's default agent.
        created = await rpc(app, "POST", "/api/sessions", {"title": "x"}, actor=GUEST_A)
        assert created["status"] == 201, created
        assert created["body"]["engine"] == "alpha", created["body"]


# ------------------- 6. T1016: an echo row whose engine is *not* the marker
async def test_a_guest_row_filed_in_the_echo_bucket_is_shared(
    tmp_path: Path, plain_visitor: dict[str, str]
) -> None:
    """The `project_id == "echo"` half, on a runtime that keeps no store.

    A visitor without `projects.select` gets a real nini session filed into the
    echo bucket (T812): storage says `project_id="echo"`, `agent=NULL`, while the
    wire masks the project and reports `engine="nini"`. Neither source the scope
    used before could tell this row was in the bucket — `AgentRouter` has no
    store, and the row it returns has no `project_id` — so the *other* visitor
    lost a row the T803 rule calls shared (404 / filtered out of the list).

    The stored row is read through the core profile's store (host-side, in this
    process) and the owner half through the router's own row (T845's overlay);
    both are judged by the same rule.
    """
    async with boot(tmp_path, guest_default=plain_visitor) as app:
        area = (await echo_rows(app))[0]
        created = await rpc(app, "POST", "/api/sessions", {"title": "留个言"}, actor=GUEST_A)
        assert created["status"] == 201, created
        body = created["body"]
        assert body["engine"] == "nini", "a real engine, not the echo marker"
        assert body.get("project_id") is None, "the bucket is masked on the wire"
        stored = await core_of(app).store.get_session(body["id"])
        assert stored is not None and stored["project_id"] == ECHO_PROJECT_ID, stored

        other = {"kind": "guest", "code_id": "code-B", "channel": "c"}
        listed = await rpc(app, "GET", "/api/sessions", actor=other)
        ids = {item["id"] for item in listed["body"]["items"]}
        assert {area["id"], body["id"]} <= ids, ids

        detail = await rpc(app, "GET", f"/api/sessions/{body['id']}", actor=other)
        assert detail["status"] == 200, detail

        scope = SessionScope(app.state, other)
        assert await scope.may_see(body["id"]) is True


async def test_a_non_echo_row_stays_404_for_another_guest(
    tmp_path: Path, full_visitor: dict[str, str]
) -> None:
    """The counter-proof: opening the store half must not widen the owner half.

    Same router topology, same visitor: a row that is **not** in the echo bucket
    (a nini session in a real project directory, and an agent-owned session that
    has no core store row at all) is out of scope for the other visitor — 404,
    exactly like an unknown id — and missing from their list.
    """
    async with boot(tmp_path, guest_default=full_visitor) as app:
        private = await rpc(app, "POST", "/api/sessions", {"title": "A private"}, actor=GUEST_A)
        assert private["status"] == 201, private
        own_id = private["body"]["id"]
        stored = await core_of(app).store.get_session(own_id)
        assert stored is not None and stored["project_id"] != ECHO_PROJECT_ID, stored

        on_agent = await rpc(
            app, "POST", "/api/sessions", {"title": "A on alpha", "agent": "alpha"}, actor=GUEST_A
        )
        assert on_agent["status"] == 201, on_agent
        agent_id = on_agent["body"]["id"]
        assert await core_of(app).store.get_session(agent_id) is None, (
            "alpha's row lives in alpha's store; the core store has no echo fact for it"
        )

        host = await rpc(app, "POST", "/api/sessions", {"title": "host work"})
        host_id = host["body"]["id"]

        assert (await rpc(app, "GET", f"/api/sessions/{own_id}", actor=GUEST_A))["status"] == 200
        assert (await rpc(app, "GET", f"/api/sessions/{agent_id}", actor=GUEST_A))["status"] == 200
        assert (await rpc(app, "GET", f"/api/sessions/{host_id}"))["status"] == 200

        other = {"kind": "guest", "code_id": "code-B", "channel": "c"}
        for sid in (own_id, agent_id, host_id):
            denied = await rpc(app, "GET", f"/api/sessions/{sid}", actor=other)
            assert denied["status"] == 404, (sid, denied)
        assert (await rpc(app, "GET", f"/api/sessions/{host_id}", actor=GUEST_A))["status"] == 404

        listed = await rpc(app, "GET", "/api/sessions", actor=other)
        leaked = {own_id, agent_id, host_id} & {item["id"] for item in listed["body"]["items"]}
        assert not leaked, leaked


async def test_the_owner_half_still_answers_when_the_store_forgot_it(
    tmp_path: Path, full_visitor: dict[str, str]
) -> None:
    """The other half of T1016's two sources: the router's own row.

    A row that predates T845's durable owner (or outlived a lost metadata
    restore) has no `owner_code_id` in storage; the adapter's metadata file is
    the only place that remembers who asked. Reading the store first must not
    make the owner disappear — the router's own row is asked as well.
    """
    async with boot(tmp_path, guest_default=full_visitor) as app:
        created = await rpc(app, "POST", "/api/sessions", {"title": "A's own"}, actor=GUEST_A)
        sid = created["body"]["id"]
        store = core_of(app).store
        assert (await store.get_session(sid))["owner_code_id"] == "code-A"

        await store.db.execute("UPDATE sessions SET owner_code_id=NULL WHERE id=?", (sid,))
        await store.db.commit()
        assert (await store.get_session(sid))["owner_code_id"] is None

        scope_a = SessionScope(app.state, GUEST_A)
        assert await scope_a.may_see(sid) is True, "the router's row still names the owner"
        assert (await rpc(app, "GET", f"/api/sessions/{sid}", actor=GUEST_A))["status"] == 200

        other = {"kind": "guest", "code_id": "code-B", "channel": "c"}
        assert (await rpc(app, "GET", f"/api/sessions/{sid}", actor=other))["status"] == 404, (
            "no owner anywhere → not the other guest's row either"
        )


async def test_the_guest_file_carve_out_reads_the_core_store_on_a_router(
    tmp_path: Path, plain_visitor: dict[str, str]
) -> None:
    """T836's carve-out is the same rule, so it needs the same source (T1016).

    With the seeded echo-engine row deleted, the only echo row left is the
    visitor's nini session — a row whose `project_id` only the store still
    carries. A scope that probed the router's list (masked) would close the
    carve-out on a bucket that is very much in scope.
    """
    async with boot(tmp_path, guest_default=plain_visitor) as app:
        area = (await echo_rows(app))[0]
        created = await rpc(app, "POST", "/api/sessions", {"title": "留个言"}, actor=GUEST_A)
        assert created["status"] == 201, created
        sid = created["body"]["id"]

        removed = await rpc(app, "DELETE", f"/api/sessions/{area['id']}")
        assert removed["status"] in (200, 204), removed
        assert await echo_rows(app) != [], "the visitor's own echo row stays"

        other = {"kind": "guest", "code_id": "code-B", "channel": "c"}
        scope = SessionScope(app.state, other)
        assert await scope.sees_echo_bucket() is True
        assert await scope.may_see(sid) is True
