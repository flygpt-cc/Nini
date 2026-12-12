"""Contract §35.5 — `PATCH /api/sessions/{id}` can switch the model of an
**existing** session, for its *future* turns only.

The bug this pins: every turn routes its provider from `sessions.model`, but the
client's "switch model" used to call `PUT /api/providers/default`, whose whole
contract is "point *new* sessions at this model, never rewrite an existing row".
Inside a conversation the switch was therefore a no-op. The fix is additive: the
same `PATCH` that already renames (`title`) and moves (`cwd`) a session gains an
optional `model`.

What is pinned here:

* the row (and only the row's `model`) changes, with `updated_at` / `pinned_at` /
  `status` byte-identical, so the list order and paging cursors stay valid;
* `model` alone is a legal patch (`{}` is still `422 invalid_patch`);
* a malformed / unroutable ref is `422 invalid_model_ref` / `model_not_found` —
  the same codes `PUT /api/providers/default` uses — and nothing is written;
* the `sessions.model` capability bit follows the runtime, advertised by the real
  core and absent for the stub / an adapter-style double;
* **the next turn really uses the new provider**, while a turn that was already
  running keeps the provider it bound at start.

The HTTP half runs against the real `nini_core.SqliteRuntime` (a `providers.json`
with two providers is written before the runtime boots); the routing half drives
the runtime directly with recording echo providers, so nothing touches a network.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_core import EchoProvider
from nini_service.app import create_app
from nini_service.config import Settings

BASE = datetime(2026, 6, 1, 9, 0, 0, tzinfo=UTC)

#: Two providers so "switch to another catalogue provider" means something, and
#: so `alpha/…` vs `beta/…` can be told apart in the routing assertions.
CATALOGUE: dict[str, Any] = {
    "default": "alpha/alpha-large",
    "providers": {
        "alpha": {
            "base_url": "http://alpha.test/v1",
            "api_key": "k",
            "models": [{"id": "alpha-large"}, {"id": "alpha-small"}],
        },
        "beta": {
            "base_url": "http://beta.test/v1",
            "api_key": "k",
            "models": [{"id": "beta-large"}],
        },
    },
}


def stamp(seconds: float) -> str:
    """Stored-timestamp shape the core writes (microsecond ISO with `+00:00`)."""
    return (BASE + timedelta(seconds=seconds)).isoformat()


def write_catalogue(home: Path) -> Path:
    home.mkdir(parents=True, exist_ok=True)
    (home / "providers.json").write_text(json.dumps(CATALOGUE), encoding="utf-8")
    return home


async def insert_session(runtime: Any, session_id: str, **overrides: Any) -> None:
    """Insert a row with fixed timestamps, bypassing `create_session`'s `now()`."""
    row = {
        "id": session_id,
        "title": f"old {session_id}",
        "cwd": "/tmp/ws",
        "model": "alpha/alpha-large",
        "status": "idle",
        "created_at": stamp(0),
        "updated_at": stamp(0),
        **overrides,
    }
    await runtime.store.insert_session(row)


# --------------------------------------------------------------------- fixtures
@pytest.fixture
def model_core(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[LiveServer]:
    """Real `nini_core.SqliteRuntime` with a two-provider `providers.json`."""
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    # The catalogue is read from $NINI_HOME/providers.json — must exist *before*
    # the runtime starts, or every ref below is unroutable.
    home = write_catalogue(tmp_path / "home")
    monkeypatch.setenv("NINI_HOME", str(home))
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


def run(coroutine: Any) -> None:
    asyncio.run(coroutine)


# ------------------------------------------------------------------ 1. it writes
def test_patch_model_rewrites_the_row_and_returns_it(model_core: LiveServer) -> None:
    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "s"})).json()
            # The catalogue default reaches a new row as the bare model id.
            assert session["model"] == "alpha-large"
            before = (await api.get(f"/api/sessions/{session['id']}")).json()

            response = await api.patch(
                f"/api/sessions/{session['id']}", json={"model": "beta/beta-large"}
            )
            assert response.status_code == 200, response.text
            body = response.json()
            assert set(body) == {"session"}
            assert body["session"]["id"] == session["id"]
            assert body["session"]["model"] == "beta/beta-large"
            # `GET` agrees — same dump, and the change is persisted, not echoed.
            after = (await api.get(f"/api/sessions/{session['id']}")).json()
            assert after["model"] == "beta/beta-large"
            assert after["title"] == before["title"]

        row = await runtime.store.get_session(session["id"])
        assert row is not None
        assert row["model"] == "beta/beta-large"

    run(scenario())


# --------------------------------------------------- 2. it must not touch stamps
def test_patch_model_keeps_updated_at_pinned_at_and_status(model_core: LiveServer) -> None:
    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        await insert_session(
            runtime,
            "ses_frozen",
            status="running",
            pinned_at=stamp(3600),
            created_at=stamp(-60),
            updated_at=stamp(-60),  # deliberately old: a touched stamp reorders items
        )
        before = await runtime.store.get_session("ses_frozen")
        assert before is not None

        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            wired_before = (await api.get("/api/sessions/ses_frozen")).json()
            response = await api.patch(
                "/api/sessions/ses_frozen", json={"model": "alpha/alpha-small"}
            )
            assert response.status_code == 200, response.text
            session = response.json()["session"]

        # Response fields first… (strings from the same dump, so comparable)
        assert session["model"] == "alpha/alpha-small"
        assert session["updated_at"] == wired_before["updated_at"]
        assert session["pinned_at"] == wired_before["pinned_at"]
        assert session["status"] == "running"
        # …then the stored row, field by field.
        after = await runtime.store.get_session("ses_frozen")
        assert after is not None
        for column in ("updated_at", "pinned_at", "created_at", "status", "title", "cwd"):
            assert after[column] == before[column], column
        assert after["model"] == "alpha/alpha-small"

    run(scenario())


# ------------------------------------------------ 3. `model` alone is a legal patch
def test_model_alone_is_a_valid_patch(model_core: LiveServer) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "keep-me"})).json()
            # No title, no cwd — this must not be read as a forgotten body.
            response = await api.patch(
                f"/api/sessions/{session['id']}", json={"model": "beta/beta-large"}
            )
            assert response.status_code == 200, response.text
            assert response.json()["session"]["title"] == "keep-me"
            assert response.json()["session"]["model"] == "beta/beta-large"

    run(scenario())


# --------------------------------------------------- 4. bad refs: 422, and no write
@pytest.mark.parametrize(
    ("ref", "code"),
    [
        ("noslashbutnotinlisting", "invalid_model_ref"),  # not provider/model
        ("/", "invalid_model_ref"),  # both halves empty
        ("ghost/whatever", "model_not_found"),  # provider not in the catalogue
        ("alpha/ghost-model", "model_not_found"),  # provider does not list it
    ],
)
def test_bad_model_ref_is_422_and_the_row_is_untouched(
    model_core: LiveServer, ref: str, code: str
) -> None:
    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        await insert_session(runtime, "ses_bad")
        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            response = await api.patch("/api/sessions/ses_bad", json={"model": ref})
            assert response.status_code == 422, response.text
            assert response.json()["code"] == code
        # A rejected ref never lands: the row keeps its previous model verbatim.
        row = await runtime.store.get_session("ses_bad")
        assert row is not None and row["model"] == "alpha/alpha-large"
        assert row["updated_at"] == stamp(0)

    run(scenario())


# --------------------------------------------- 5. regression: `{}` is still a 422
def test_empty_patch_is_still_invalid_patch(client: TestClient) -> None:
    session_id = client.post("/api/sessions", json={"title": "x"}).json()["id"]
    for kwargs in ({}, {"json": {}}, {"json": {"model": None}}, {"json": {"model": "   "}}):
        response = client.patch(f"/api/sessions/{session_id}", **kwargs)
        assert response.status_code == 422, (kwargs, response.text)
        assert response.json()["code"] == "invalid_patch", kwargs


# ------------------------------------------------------------ 6. capability bit
def test_core_advertises_sessions_model(model_core: LiveServer) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            capabilities = (await api.get("/api/info")).json()["capabilities"]
        assert "sessions.model" in capabilities
        assert "sessions.rename" in capabilities  # the neighbour it is modelled on

    run(scenario())


def test_stub_runtime_does_not_advertise_sessions_model(client: TestClient) -> None:
    """The in-memory double has no model to route, so it stays honest about it."""
    capabilities = client.get("/api/info").json()["capabilities"]
    assert "sessions.model" not in capabilities
    # And calling it anyway answers 501, not a silent no-op.
    session_id = client.post("/api/sessions", json={"title": "x"}).json()["id"]
    response = client.patch(f"/api/sessions/{session_id}", json={"model": "a/b"})
    assert response.status_code == 501
    assert response.json()["code"] == "model_switch_unsupported"


# --------------------------------------------- 7./8. the *next turn* really switches
class RecordingProvider(EchoProvider):
    """An echo provider that records its calls and can park a turn mid-stream."""

    name = "recording"

    def __init__(
        self,
        provider_id: str,
        *,
        started: asyncio.Event | None = None,
        release: asyncio.Event | None = None,
    ) -> None:
        super().__init__()
        self.provider_id = provider_id
        self.started = started
        self.release = release

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001, ANN201
        if self.started is not None:
            self.started.set()
        if self.release is not None:
            await self.release.wait()
        async for event in super().stream(messages, tools, model=model):
            yield event


def saw(provider: EchoProvider, text: str) -> bool:
    """True when this provider was asked to stream a transcript containing *text*."""
    return any(text in json.dumps(call, ensure_ascii=False) for call in provider.calls)


async def wait_idle(runtime: Any, session_id: str, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while runtime.agent.is_running(session_id):
        if time.monotonic() > deadline:  # pragma: no cover - a hung turn
            raise AssertionError(f"turn for {session_id} never finished")
        await asyncio.sleep(0.02)


def make_routing_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, alpha: RecordingProvider
) -> Any:
    """A core runtime whose `alpha` provider is `alpha` and whose factory records."""
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(write_catalogue(tmp_path / "home")))
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "routing.db", workspace=ws, provider=alpha)
    built: list[RecordingProvider] = []

    def factory(entry: Any, model_id: str) -> RecordingProvider:
        provider = RecordingProvider(entry.id)
        built.append(provider)
        return provider

    runtime._provider_factory = factory  # noqa: SLF001 - the seam the router reads
    runtime.built = built  # noqa: SLF001 - test bookkeeping
    return runtime


def test_next_turn_really_runs_on_the_new_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Switch `sessions.model`, then prove the *next* turn is routed to beta."""

    async def scenario() -> None:
        alpha = RecordingProvider("alpha")
        runtime = make_routing_runtime(tmp_path, monkeypatch, alpha)
        await runtime.start()
        try:
            session = await runtime.create_session("routing", model="alpha/alpha-large")
            assert runtime._route_provider(session.model) is alpha  # noqa: SLF001

            await runtime.prompt(session.id, "first-question")
            await wait_idle(runtime, session.id)
            assert saw(alpha, "first-question")
            assert runtime.built == []  # the switch below is what builds beta

            switched = await runtime.set_session_model(session.id, "beta/beta-large")
            assert switched.model == "beta/beta-large"
            stored = await runtime.get_session(session.id)
            assert stored.model == "beta/beta-large"

            # The router — the exact call `_begin_turn` makes — now resolves beta.
            routed = runtime._route_provider(stored.model)  # noqa: SLF001
            assert routed is not None and routed is not alpha
            assert routed.provider_id == "beta"
            assert routed in runtime.built  # built by the routing factory, then cached
            beta = routed
            assert saw(beta, "first-question") is False  # nothing replayed

            await runtime.prompt(session.id, "second-question")
            await wait_idle(runtime, session.id)
            # Second turn went to beta only; alpha saw exactly one turn.
            assert saw(beta, "second-question")
            assert not saw(alpha, "second-question")
            assert len(alpha.calls) == 1
        finally:
            await runtime.stop()

    run(scenario())


def test_running_turn_keeps_the_provider_it_bound(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Switching mid-turn must not rebind the turn that is already streaming."""

    async def scenario() -> None:
        started, release = asyncio.Event(), asyncio.Event()
        alpha = RecordingProvider("alpha", started=started, release=release)
        runtime = make_routing_runtime(tmp_path, monkeypatch, alpha)
        await runtime.start()
        try:
            session = await runtime.create_session("midturn", model="alpha/alpha-large")
            turn = asyncio.create_task(runtime.prompt(session.id, "on-alpha"))
            await asyncio.wait_for(started.wait(), timeout=5)

            switched = await runtime.set_session_model(session.id, "beta/beta-large")
            assert switched.model == "beta/beta-large"
            # The turn is still running on alpha, and its row's status is untouched.
            assert runtime.agent.is_running(session.id)
            assert (await runtime.get_session(session.id)).status == "running"

            release.set()
            await turn
            await wait_idle(runtime, session.id)
            assert saw(alpha, "on-alpha")  # the in-flight turn finished on alpha
            beta = runtime._route_provider("beta/beta-large")  # noqa: SLF001
            assert beta is not None and beta is not alpha
            assert not saw(beta, "on-alpha")

            # And the following turn is the one that moves to beta.
            await runtime.prompt(session.id, "after-switch")
            await wait_idle(runtime, session.id)
            assert saw(beta, "after-switch")
            assert not saw(alpha, "after-switch")
        finally:
            await runtime.stop()

    run(scenario())


# --------------------------------- 6. a read-only subagent cannot switch models
def test_subagent_patch_model_is_409_and_writes_nothing(model_core: LiveServer) -> None:
    """§33: a subagent is read-only in the UI; `model` must not be a back door."""

    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        parent = await runtime.create_session("parent")
        child = await runtime.create_session("child", parent_id=parent.id, label="explore")
        before = await runtime.store.get_session(child.id)
        assert before is not None

        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            response = await api.patch(
                f"/api/sessions/{child.id}", json={"model": "beta/beta-large"}
            )
            assert response.status_code == 409, response.text
            body = response.json()
            assert body["code"] == "subagent_read_only"
            assert body["session"] == child.id

        after = await runtime.store.get_session(child.id)
        assert after is not None
        assert after["model"] == before["model"]

    run(scenario())


def test_parent_patch_model_still_succeeds(model_core: LiveServer) -> None:
    """Regression: only subagents are refused; a root session still switches."""

    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        parent = await runtime.create_session("parent")
        await runtime.create_session("child", parent_id=parent.id, label="explore")

        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            response = await api.patch(
                f"/api/sessions/{parent.id}", json={"model": "beta/beta-large"}
            )
            assert response.status_code == 200, response.text
            assert response.json()["session"]["model"] == "beta/beta-large"

    run(scenario())


def test_subagent_title_and_cwd_still_work(model_core: LiveServer, workspace: Path) -> None:
    """Fact of the pre-§33 contract: only `model` is refused on a subagent."""

    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        parent = await runtime.create_session("parent")
        child = await runtime.create_session("child", parent_id=parent.id, label="explore")

        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            renamed = await api.patch(f"/api/sessions/{child.id}", json={"title": "renamed child"})
            assert renamed.status_code == 200, renamed.text
            assert renamed.json()["session"]["title"] == "renamed child"

            moved = await api.patch(f"/api/sessions/{child.id}", json={"cwd": str(workspace)})
            assert moved.status_code == 200, moved.text

    run(scenario())


# ------------------------------------------------- T812: model per engine
def test_create_nini_session_keeps_the_model_picker(model_core: LiveServer) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            created = await api.post(
                "/api/sessions", json={"title": "picked", "model": "beta/beta-large"}
            )
            assert created.status_code == 201, created.text
            body = created.json()
            assert body["engine"] == "nini"
            assert body.get("agent") is None
            assert body["model"] == "beta/beta-large"

            bad = await api.post("/api/sessions", json={"title": "x", "model": "nope"})
            assert bad.status_code == 422, bad.text
            assert bad.json()["code"] == "invalid_model_ref"

    run(scenario())


def test_legacy_session_without_engine_counts_as_nini(model_core: LiveServer) -> None:
    """Old daemon shape: `agent:null && model != null` → main engine, model editable."""

    async def scenario() -> None:
        runtime = model_core.app.state.runtime
        await insert_session(runtime, "ses_legacy", agent=None, model="alpha/alpha-large")
        async with httpx.AsyncClient(
            base_url=model_core.http, headers=model_core.headers, timeout=10
        ) as api:
            fetched = await api.get("/api/sessions/ses_legacy")
            assert fetched.status_code == 200, fetched.text
            assert fetched.json()["engine"] == "nini"

            switched = await api.patch(
                "/api/sessions/ses_legacy", json={"model": "beta/beta-large"}
            )
            assert switched.status_code == 200, switched.text
            assert switched.json()["session"]["model"] == "beta/beta-large"

    run(scenario())


def test_echo_engine_refuses_a_model_and_run(model_core: LiveServer) -> None:
    from nini_service.rpc import handle_rpc

    guest = {"kind": "guest", "code_id": None, "channel": "ch_model"}
    # T803: create is denied by default; this test is about the echo binding.
    model_core.app.state.guest_policy.set_default(
        {"agents.use": "deny", "sessions.create": "allow"}
    )

    async def scenario() -> None:
        def frame(method: str, path: str, body: Any) -> dict[str, Any]:
            return {"type": "rpc", "id": "r", "method": method, "path": path, "body": body}

        # A guest that may not use nini: its create lands on echo, and asking for
        # a model is an explicit refusal (not a silent ignore).
        refused = await handle_rpc(
            model_core.app,
            frame("POST", "/api/sessions", {"title": "x", "model": "beta/beta-large"}),
            guest,
        )
        assert refused["status"] == 422, refused
        assert refused["body"]["code"] == "model_not_applicable", refused

        created = await handle_rpc(
            model_core.app, frame("POST", "/api/sessions", {"title": "notes"}), guest
        )
        assert created["status"] == 201, created
        sid = created["body"]["id"]
        assert created["body"]["engine"] == "echo"
        assert created["body"]["model"] is None

        # Host tries to give the echo session a model: still refused.
        patched = await handle_rpc(
            model_core.app,
            frame("PATCH", f"/api/sessions/{sid}", {"model": "beta/beta-large"}),
            None,
        )
        assert patched["status"] == 422, patched
        assert patched["body"]["code"] == "model_not_applicable", patched

    run(scenario())
