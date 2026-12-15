"""T1034: the agent directory, `?agent=` and the create binding say the same thing.

**「目录里有的，过滤一定认」；用户要哪个就是哪个，要不到就明确报错。**

`GET /api/agents` is the one directory. Two rules follow from it and this file
pins both over **real** runtimes (a real adapter subprocess, a real core store,
a real router — no doubles):

1. **every id the directory lists is queryable** — `GET /api/sessions?agent=<id>`
   answers `200` with *that* agent's true set, and only that set. A listed id
   that owns no store behind this daemon (``nini`` while the daemon proxies one
   external adapter) answers its true — empty — set. It must never be `404`:
   the client's own picker offers the id it just read.
2. **an explicit `POST /api/sessions {"agent": <id>}` binds to that engine or is
   refused** — `422 agent_not_available` for a listed-but-absent id, never a
   `201` whose row quietly belongs to the default agent.

Shapes covered (T840's warning is exactly the cross-shape one: fixing only the
directory or only the filter empties the sidebar):

* A — stock single adapter, bare ``[runtime] command`` (id ``default``);
* B — stock single adapter, one ``[[runtime.agents]]`` block (id ``ext``);
* C — the same single adapter declaring ``agents.multi`` (it answers
  ``agents.list``), so its directory also carries the external row;
* D — built-in only (``nini_core``), where ``nini`` owns the whole list;
* E — a router (core + ACP), the pre-existing multi-agent shape.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings

#: A plain adapter-protocol-v1 agent. ``argv[2] == "multi"`` also answers
#: ``agents.list`` (which is what declares the ``agents.multi`` bit).
HANDLER = r"""
import asyncio, sys

from nini_adapter import AdapterServer
from nini_protocol import Session

LABEL = sys.argv[1]
MULTI = len(sys.argv) > 2 and sys.argv[2] == "multi"


class Echo(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}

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
        return {"message_id": f"m_{LABEL}"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}

    async def agents_list(self):
        return {
            "default": LABEL,
            "items": [{"id": LABEL, "name": LABEL.title(), "transport": "stdio", "default": True}],
        }


if not MULTI:
    # `agents.multi` is declared by *overriding* this hook (server.capabilities_
    # for_wire), so a plain adapter must not define it at all.
    del Echo.agents_list


asyncio.run(Echo().run_stdio())
"""


def _command(label: str, *, multi: bool = False) -> list[str]:
    argv = [sys.executable, "-c", HANDLER, label]
    return [*argv, "multi"] if multi else argv


def _home(tmp_path: Path, config: str) -> Path:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config, encoding="utf-8")
    return home


def _settings(tmp_path: Path, home: Path) -> Settings:
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    return Settings(home=home, workspace=workspace, watch_files=False, e2e="off")


def _client(app) -> Iterator[TestClient]:
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


# --------------------------------------------------------------------- shapes


def _app_bare(tmp_path: Path):
    """A: stock single adapter, no ``[[runtime.agents]]`` — its id is `default`."""
    config = '[runtime]\nkind = "adapter"\ncommand = ' + json.dumps(_command("ext")) + "\n"
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


def _app_named(tmp_path: Path):
    """B: one ``[[runtime.agents]]`` block — the adapter's id is ``ext``."""
    config = (
        '[runtime]\nkind = "adapter"\n'
        "[[runtime.agents]]\n"
        'id = "ext"\n'
        f"command = {json.dumps(_command('ext'))}\n"
    )
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


def _app_multi_declaring(tmp_path: Path):
    """C: the same single adapter, declaring ``agents.multi`` (answers agents.list)."""
    config = (
        '[runtime]\nkind = "adapter"\n'
        "[[runtime.agents]]\n"
        'id = "ext"\n'
        f"command = {json.dumps(_command('ext', multi=True))}\n"
    )
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


def _app_router(tmp_path: Path):
    """E: core (`nini`) + one ACP agent → `AgentRouter` (the pre-T1034 shape)."""
    config = (
        '[runtime]\nkind = "adapter"\ndefault = "nini"\n\n'
        "[[runtime.agents]]\n"
        'id = "nini"\n'
        'name = "Nini"\n'
        'transport = "core"\n\n'
        "[[runtime.agents]]\n"
        'id = "acp"\n'
        'name = "OpenCode"\n'
        f"command = {json.dumps(_command('acp'))}\n"
    )
    return create_app(settings=_settings(tmp_path, _home(tmp_path, config)))


SHAPES = {
    "bare": (_app_bare, "default"),
    "named": (_app_named, "ext"),
    "multi-declaring": (_app_multi_declaring, "ext"),
}


# ------------------------------------------------------------------- helpers


def _directory(client: TestClient) -> list[str]:
    payload = client.get("/api/agents").json()
    return [row["id"] for row in payload["items"]]


def _filtered(client: TestClient, agent_id: str):
    return client.get("/api/sessions", params={"agent": agent_id})


def _filtered_ids(client: TestClient, agent_id: str) -> list[str]:
    response = _filtered(client, agent_id)
    assert response.status_code == 200, response.text
    return [item["id"] for item in response.json()["items"]]


# ------------------------------------------------- 1. every directory id works


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_every_listed_agent_id_is_queryable(tmp_path: Path, shape: str) -> None:
    """T840's coupling: each directory id answers 200 with its *own* rows only.

    Runs over the three single-adapter shapes. One session is created on the
    adapter's own id first, so "returns the agent's real set" is asserted with a
    non-empty answer as well as the empty one.
    """
    build, servo_id = SHAPES[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        listed = _directory(client)
        assert "nini" in listed, listed

        created = client.post("/api/sessions", json={"title": "on the adapter"})
        assert created.status_code == 201, created.text
        row = created.json()
        assert row["agent"] == servo_id
        assert row["engine"] == servo_id

        for agent_id in listed:
            response = _filtered(client, agent_id)
            assert response.status_code == 200, (agent_id, response.text)
            body = response.json()
            # The filter is exact: a row in `items` really belongs to the id.
            for item in body["items"]:
                assert (item.get("agent") or item.get("engine")) == agent_id, (agent_id, item)
            for item in body["pinned"]:
                assert (item.get("agent") or item.get("engine")) == agent_id, (agent_id, item)

        # nini owns no store behind this daemon: its true set is empty, not a 404
        # and not the adapter's row.
        assert _filtered_ids(client, "nini") == []
        # the adapter's own id returns its real row.
        assert _filtered_ids(client, servo_id) == [row["id"]]
        # no filter → the machine-wide list still holds it.
        assert [item["id"] for item in client.get("/api/sessions").json()["items"]] == [row["id"]]


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_create_on_a_listed_but_absent_agent_is_refused(tmp_path: Path, shape: str) -> None:
    """`POST agent=nini` is `422 agent_not_available` — never a silent re-bind.

    This is the T1034 bug itself: it used to answer 201 and create the session on
    the external adapter, so the client asked for Nini and got another engine.
    """
    build, _servo_id = SHAPES[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        before = client.get("/api/sessions").json()["items"]
        assert before == []

        refused = client.post("/api/sessions", json={"agent": "nini"})
        assert refused.status_code == 422, refused.text
        body = refused.json()
        assert body["code"] == "agent_not_available", body
        assert "nini" in body["message"]
        assert "listed" in body["message"]

        # Nothing was written, on any engine: no absorption, no half-created row.
        assert client.get("/api/sessions").json()["items"] == []


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_an_unknown_id_is_404_on_the_list_and_422_on_create(tmp_path: Path, shape: str) -> None:
    """An id that is neither servable nor listed keeps the pre-T1034 answers."""
    build, _servo_id = SHAPES[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        listed = _filtered(client, "does-not-exist")
        assert listed.status_code == 404, listed.text
        assert listed.json()["code"] == "unknown_agent"

        created = client.post("/api/sessions", json={"agent": "does-not-exist"})
        assert created.status_code == 422, created.text
        assert created.json()["code"] == "unknown_agent"


@pytest.mark.parametrize("shape", sorted(SHAPES))
def test_the_servable_id_still_binds(tmp_path: Path, shape: str) -> None:
    """Regression: naming the engine this daemon really runs stays a 201."""
    build, servo_id = SHAPES[shape]
    app = build(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        created = client.post("/api/sessions", json={"agent": servo_id, "title": "x"})
        assert created.status_code == 201, created.text
        assert created.json()["agent"] == servo_id
        assert _filtered_ids(client, servo_id) == [created.json()["id"]]


def test_the_multi_declaring_adapter_lists_its_own_row_and_filters_by_it(tmp_path: Path) -> None:
    """C = T840's ``agents.multi`` single profile: the external row is in the
    directory *and* filterable — the regression the task names as shape 2."""
    app = _app_multi_declaring(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert _directory(client) == ["nini", "ext"]

        created = client.post("/api/sessions", json={"title": "on ext"})
        assert created.status_code == 201, created.text
        # `?agent=ext` (the task's `?agent=opencode`) still answers 200 with it.
        assert _filtered_ids(client, "ext") == [created.json()["id"]]
        assert _filtered_ids(client, "nini") == []


# ------------------------------------------------------- D. built-in only daemon


def test_a_core_daemon_answers_its_rows_for_the_builtin_id(tmp_path: Path) -> None:
    """`?agent=nini` on a core daemon is the *whole* list, not an empty one.

    Those rows are stored with an empty `agent` (they belong to the daemon's own
    store), so "no agent on the row" has to read as "the built-in engine's row"
    — otherwise the one id the directory lists answers nothing (T1034).
    """
    core_api = pytest.importorskip("nini_core.api")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    settings = Settings(home=tmp_path / "home", workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert _directory(client) == ["nini"]

        first = client.post("/api/sessions", json={"title": "a"}).json()
        second = client.post("/api/sessions", json={"title": "b", "agent": "nini"}).json()
        assert second.get("agent") in (None, "nini")

        ids = _filtered_ids(client, "nini")
        assert set(ids) == {first["id"], second["id"]}
        for item in _filtered(client, "nini").json()["items"]:
            assert item["engine"] == "nini"


# ------------------------------------------------------------- E. the router


def test_a_router_filters_by_each_listed_profile(tmp_path: Path) -> None:
    """The pre-existing multi-agent shape: every profile id filters, unknown 404s."""
    app = _app_router(tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert _directory(client) == ["nini", "acp"]

        core = client.post("/api/sessions", json={"title": "core", "agent": "nini"})
        assert core.status_code == 201, core.text
        acp = client.post("/api/sessions", json={"title": "acp", "agent": "acp"})
        assert acp.status_code == 201, acp.text

        assert _filtered_ids(client, "nini") == [core.json()["id"]]
        assert _filtered_ids(client, "acp") == [acp.json()["id"]]
        for agent_id in _directory(client):
            assert _filtered(client, agent_id).status_code == 200


def test_router_create_still_rejects_a_listed_but_absent_agent(tmp_path: Path) -> None:
    """A router without a `transport = "core"` profile lists a `nini` row (T812
    keeps the main engine visible) that it cannot bind — the create must say so
    instead of handing the session to the default profile."""
    config = (
        '[runtime]\nkind = "adapter"\ndefault = "acp"\n\n'
        "[[runtime.agents]]\n"
        'id = "acp"\n'
        f"command = {json.dumps(_command('acp'))}\n\n"
        "[[runtime.agents]]\n"
        'id = "beta"\n'
        f"command = {json.dumps(_command('beta'))}\n"
    )
    app = create_app(settings=_settings(tmp_path, _home(tmp_path, config)))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        assert _directory(client) == ["nini", "acp", "beta"]

        refused = client.post("/api/sessions", json={"agent": "nini"})
        assert refused.status_code == 422, refused.text
        assert refused.json()["code"] == "agent_not_available"
        assert client.get("/api/sessions").json()["items"] == []

        assert _filtered(client, "nini").status_code == 200
        assert _filtered_ids(client, "nini") == []
        assert _filtered_ids(client, "beta") == []


def test_the_echo_bucket_belongs_to_no_agent() -> None:
    """The visitor-area row lives in the core store with an empty `agent`, but it
    belongs to **no** engine: no `?agent=` view may claim it (T1034).

    Pinned as a unit because the row is only seeded when the relay is on (the
    suite pins it off), and getting this wrong would put an archived guest
    question into 「Nini 的会话」.
    """
    from types import SimpleNamespace

    from nini_service.routes import _belongs_to_agent

    builtin = SimpleNamespace()  # no registry, no proxied spec → the core store
    echo = {"id": "ses_echo", "agent": None, "engine": "echo"}
    core = {"id": "ses_core", "agent": None, "engine": "nini"}
    assert _belongs_to_agent(builtin, echo, "nini") is False
    assert _belongs_to_agent(builtin, core, "nini") is True
    assert _belongs_to_agent(builtin, core, "other") is False
    # the router stamps the core profile's id onto the visitor-area row, but the
    # row's engine still says `echo`: the engine wins.
    stamped = {"id": "ses_echo2", "agent": "nini", "engine": "echo"}
    assert _belongs_to_agent(builtin, stamped, "nini") is False

    proxied = SimpleNamespace(spec=object())  # RemoteRuntime: no built-in store
    assert _belongs_to_agent(proxied, core, "nini") is False
    assert _belongs_to_agent(proxied, {"id": "ses_x", "agent": "ext"}, "ext") is True


pytestmark = pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")


# --------------------------------------------------------------- T1106: core id


class _CoreProfileRegistry:
    """A router whose core profile is configured under a non-default id."""

    workspace = "."

    def __init__(self, core_id: str) -> None:
        self._core_id = core_id

    def describe(self) -> dict[str, Any]:
        return {
            "default": self._core_id,
            "items": [
                {
                    "id": self._core_id,
                    "name": "Nini",
                    "transport": "core",
                    "builtin": True,
                    "default": True,
                }
            ],
        }

    def core_spec(self) -> Any:
        from types import SimpleNamespace

        return SimpleNamespace(id=self._core_id, transport="core")

    def default_spec(self) -> Any:
        from types import SimpleNamespace

        return SimpleNamespace(id=self._core_id)

    def running(self) -> list[str]:
        return [self._core_id]

    def runtime(self, agent_id: str) -> Any:
        raise KeyError(agent_id)

    def release(self, agent_id: str) -> None:
        return None


def test_a_core_profile_with_another_id_is_listed_and_bindable(tmp_path: Path) -> None:
    """T1106: the directory must not offer a hard-coded `nini` row.

    `[runtime.agents] id = "core" transport = "core"` is a legal layout; before
    the fix `_ensure_builtin_agent` inserted a `nini` row that no write could
    bind to (`422 agent_not_available`). The built-in row now names
    `core_spec().id`, and every listed id is accepted by `POST`.
    """
    from nini_service.runtime_stub import MemoryRuntime

    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = MemoryRuntime(workspace=workspace)
    runtime.registry = _CoreProfileRegistry("core")  # type: ignore[attr-defined]
    home = _home(tmp_path, "")
    app = create_app(settings=_settings(tmp_path, home), runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        listed = _directory(client)
        assert listed == ["core"], listed
        assert "nini" not in listed
        for agent_id in listed:
            created = client.post("/api/sessions", json={"agent": agent_id, "title": "t1106"})
            assert created.status_code == 201, (agent_id, created.text)
