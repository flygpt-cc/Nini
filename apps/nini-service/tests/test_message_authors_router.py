"""T847 — the speaker's identity survives every hop of the router path.

T816 stamped `author` on a message and T817 renders it as "who said this", but
only the **single-runtime** path carried the value: `routes.call_prompt`
feature-detects `runtime.prompt` and the multi-agent `AgentRouter.prompt` did not
name the kwarg, so **every** hop of the router installation dropped it silently
and every message read back ``{"kind": "unknown"}``.

Three hops, three assertions — a drop in any one of them is the same
user-visible bug, so each hop is pinned separately (T845 was fixed at one hop and
kept dropping at the other two):

* **routes → router**: `call_prompt` forwards `author` to a runtime that names
  it, and *says so* when a runtime cannot take it (no more silent discard);
* **router → core**: `AgentRouter.prompt(author=…)` reaches the core profile;
* **core**: `CoreAgentRuntime.prompt(author=…)` reaches the store — the row
  that makes `GET /messages` and `message.created` carry a real author.

The regression half is the other direction: an agent that predates the kwarg
must still answer its prompt (200) and keep reading `unknown` — no `TypeError`,
no invented `host`, and a warning naming the agent that could not take it.
"""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from fastapi.testclient import TestClient
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter, SessionBindings
from nini_core import EchoProvider
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.core_agent import CoreAgentRuntime
from nini_service.pairing_store import code_sha256
from nini_service.routes import call_prompt
from nini_service.rpc import handle_rpc

GUEST = {"kind": "guest", "id": "pair-1", "label": "甲"}

HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Session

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
        message_id = f"m_{LABEL}_{len(self.seen)}"
        await self.emit(
            "message.created",
            session_id,
            {"message": {"id": message_id, "session": session_id, "role": "assistant"}},
        )
        return {"message_id": message_id}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


asyncio.run(Echo().run_stdio())
"""


def _multi_config() -> str:
    """nini (``transport = "core"``) + one external agent — the router install."""
    return (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "ext"\n'
        'name = "Ext"\n'
        f"command = {json.dumps([sys.executable, '-c', HANDLER, 'echo'])}\n"
    )


def _app(tmp_path: Path):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(_multi_config(), encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    return create_app(settings=settings)


def _client(app) -> TestClient:
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


@pytest.fixture
def offline_provider(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the core runtime on the echo provider, never the developer's real one."""
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))


# --------------------------------------------------------------- recording doubles
class _NamesAuthor:
    """What a *fixed* router looks like to `call_prompt`: it can take `author`."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
        delivery: str | None = None,
        queue: bool = False,
        priority: bool = False,
        author: dict[str, Any] | None = None,
    ) -> str:
        self.calls.append(
            {"session": session_id, "text": text, "author": author, "cid": client_request_id}
        )
        return "m_1"


class _NamesNothing:
    """A pre-T816 runtime: `prompt` without `author` (an old stub or proxy)."""

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict] | None = None,
        *,
        client_request_id: str | None = None,
    ) -> str:
        return "m_1"


# ------------------------------------------------------------------- routes → router
@pytest.mark.asyncio
async def test_call_prompt_forwards_author_when_the_runtime_names_it() -> None:
    runtime = _NamesAuthor()
    await call_prompt(runtime, "ses_1", "hi", None, None, author=GUEST)
    assert runtime.calls == [{"session": "ses_1", "text": "hi", "author": GUEST, "cid": None}]


@pytest.mark.asyncio
async def test_call_prompt_says_out_loud_when_author_is_dropped(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """The old behaviour was a silent discard — a runtime that cannot attribute
    produced `unknown` for every message with nothing in the log to explain it."""
    with caplog.at_level(logging.WARNING, logger="nini_service.routes"):
        await call_prompt(_NamesNothing(), "ses_1", "hi", None, None, author=GUEST)
    assert "author" in caplog.text
    assert "unknown" in caplog.text


# ------------------------------------------------------------------- router → core
@pytest_asyncio.fixture
async def core_router(tmp_path: Path, offline_provider: None) -> AsyncIterator[tuple[Any, Any]]:
    """A real `AgentRouter` over one in-process core profile, plus its store."""
    core = SqliteRuntime(tmp_path / "core.db", workspace=tmp_path, provider=EchoProvider())
    spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    wrapper = CoreAgentRuntime(core, spec)
    registry = AgentRegistry([spec], workspace=str(tmp_path), factory=lambda _spec: wrapper)
    router = AgentRouter(registry, bindings=SessionBindings())
    await router.start()
    try:
        yield router, core
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_router_forwards_author_to_the_core_profile(
    core_router: tuple[Any, Any],
) -> None:
    router, core = core_router
    session = await router.create_session(title="t")
    await router.prompt(session.id, "hi", author=GUEST)
    rows = await core.store.message_authors(session.id)
    assert list(rows.values()) == [GUEST]


# ------------------------------------------------------------------------ core hop
@pytest.mark.asyncio
async def test_core_wrapper_passes_author_to_the_engine(
    tmp_path: Path, offline_provider: None
) -> None:
    core = SqliteRuntime(tmp_path / "core.db", workspace=tmp_path, provider=EchoProvider())
    wrapper = CoreAgentRuntime(core, AgentSpec(id="nini", name="Nini", transport="core"))
    await wrapper.start()
    try:
        session = await wrapper.create_session(title="t")
        await wrapper.prompt(session.id, "hi", author=GUEST)
        rows = await core.store.message_authors(session.id)
        assert list(rows.values()) == [GUEST]
    finally:
        await wrapper.shutdown()


# ------------------------------------------------------------------ end to end (red→green)
def test_routes_hand_author_to_the_real_router(tmp_path: Path, offline_provider: None) -> None:
    """Hop 1 on the real stack: `call_prompt`'s probe must see the router's kwarg."""
    app = _app(tmp_path)
    with _client(app) as client:
        handed: list[Any] = []
        real = app.state.runtime.prompt

        # T1026: `author` is a commitment (`will_handle`), so the spy names it —
        # a bare `**kwargs` sink no longer receives the speaker identity.
        async def spy(session_id, text, attachments=None, *, author=None, **kwargs):
            handed.append(author)
            return await real(session_id, text, attachments, author=author, **kwargs)

        app.state.runtime.prompt = spy
        session = client.post("/api/sessions", json={"title": "core"}).json()
        assert (
            client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hi"}).status_code
            == 200
        )
        assert handed == [{"kind": "host"}]


def test_rest_prompt_stamps_the_speaker_in_router_mode(
    tmp_path: Path, offline_provider: None
) -> None:
    """T817 renders `author`; in router mode every message said "unknown"."""
    app = _app(tmp_path)
    with _client(app) as client:
        session = client.post("/api/sessions", json={"title": "core"}).json()
        assert session["agent"] == "nini"
        sent = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hi"})
        assert sent.status_code == 200, sent.text
        items = client.get(f"/api/sessions/{session['id']}/messages").json()["items"]
        mine = [item for item in items if item["role"] == "user"]
        assert mine and mine[-1]["author"] == {"kind": "host"}


def test_an_agent_without_author_still_answers_and_stays_unknown(
    tmp_path: Path, offline_provider: None, caplog: pytest.LogCaptureFixture
) -> None:
    """Regression: adding the kwarg must not break a pre-T816 agent, and the
    drop must be visible instead of silent."""
    app = _app(tmp_path)
    with _client(app) as client:
        session = client.post("/api/sessions", json={"agent": "ext"}).json()
        with caplog.at_level(logging.WARNING):
            sent = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hi"})
        assert sent.status_code == 200, sent.text
        assert "ext" in caplog.text and "author" in caplog.text
        items = client.get(f"/api/sessions/{session['id']}/messages").json()["items"]
        assert all(item["author"] == {"kind": "unknown"} for item in items)


# --------------------------------------------------- the T817 scenario: a guest speaks
@pytest.mark.asyncio
async def test_a_guest_prompt_is_attributed_in_router_mode(
    tmp_path: Path, offline_provider: None
) -> None:
    """The card's real complaint: a paired visitor's bubble said 「未知」."""
    app = _app(tmp_path)
    async with app.router.lifespan_context(app):
        entry = app.state.relay.pairing.add("AB12C-DE34F", label="访客 甲")
        actor = {"kind": "guest", "code_id": code_sha256("AB12C-DE34F"), "channel": "ch"}
        # A guest may address the session it created (T803) — the sharing path a
        # visitor actually uses in a router install.
        # The shared echo bucket is the one session every guest may address (T803):
        # `engine="echo"` keeps it guest-visible through a router route, which only
        # reports the engine (the wire masks the bucket's project id).
        session = await app.state.runtime.create_session(
            title="shared", project_marker="echo", agent="echo"
        )
        session_id = session.id

        sent = await handle_rpc(
            app,
            {
                "type": "rpc",
                "id": "r1",
                "method": "POST",
                "path": f"/api/sessions/{session_id}/prompt",
                "body": {"text": "from the phone"},
            },
            actor,
        )
        assert sent["status"] in (200, 202), sent
        message_id = sent["body"]["message_id"]

        page = await handle_rpc(
            app,
            {
                "type": "rpc",
                "id": "r2",
                "method": "GET",
                "path": f"/api/sessions/{session_id}/messages",
            },
            actor,
        )
        assert page["status"] == 200, page
        authored = {item["id"]: item["author"] for item in page["body"]["items"]}
        assert authored[message_id] == {
            "kind": "guest",
            "id": entry.id,
            "label": "访客 甲",
        }
