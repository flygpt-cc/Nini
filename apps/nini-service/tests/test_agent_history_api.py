"""Agent history over REST: browse an external agent's own sessions, import one.

Two real adapter subprocesses run behind one daemon: ``alpha`` (the default)
overrides ``sessions.remote`` / ``sessions.adopt``, ``beta`` is a stock adapter
that never does. The daemon must route each call to the agent named in the path
(no session binding exists yet), answer ``501 agent_history_unsupported`` for an
agent that cannot browse, and ``404 unknown_agent`` for an id it does not have.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

AGENT_HEAD = r"""
import asyncio, os, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL, WORKSPACE = sys.argv[1], sys.argv[2]

# The agent's own history: it existed before Nini, and Nini never created it.
# (title, cwd suffix — None means another project — updated_at, message count)
OWN = {
    "ses_own_2": ("second chat", "apps/web", "2026-12-02T00:00:00.000Z", 2),
    "ses_own_1": ("first chat", "packages/nini-sdk-ts", "2026-12-01T00:00:00.000Z", 1),
    "ses_foreign_1": ("another project", None, "2026-12-03T00:00:00.000Z", 3),
}


class Agent(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}
        self.messages = {}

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
        return self.messages.get(session_id, [])

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "msg_1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}
"""

AGENT_HISTORY = r"""
    async def remote_sessions(self, limit=50, *, before=None, cwd=None):
        # Same rule the bridge follows: once an id is adopted it is a Nini
        # session and must not be offered again (``sessions.json`` dedupe).
        rows = [
            {"id": session_id, "title": title,
             "cwd": f"{WORKSPACE}/{sub}" if sub else "/tmp/other",
             "updated_at": updated_at, "messages": messages}
            for session_id, (title, sub, updated_at, messages) in OWN.items()
            if session_id not in self.rows
        ]
        if cwd:
            root = os.path.realpath(cwd)
            rows = [
                row for row in rows
                if os.path.realpath(row["cwd"]) == root
                or os.path.realpath(row["cwd"]).startswith(root + os.sep)
            ]
        rows.sort(key=lambda row: row["updated_at"], reverse=True)
        if before:
            rows = [row for row in rows if row["updated_at"] < before]
        page = rows[:limit]
        has_more = len(rows) > limit
        return {
            "items": page,
            "has_more": has_more,
            "next_before": page[-1]["updated_at"] if has_more and page else None,
        }

    async def adopt_session(self, session_id, *, title=None, cwd=None):
        if session_id not in OWN and session_id not in self.rows:
            raise KeyError(session_id)
        if session_id in self.rows:
            return self.rows[session_id], True
        row = Session(id=session_id, title=title or OWN[session_id][0], cwd=cwd)
        self.rows[row.id] = row
        self.messages[row.id] = [
            Message(
                id=f"m_{session_id}",
                session=session_id,
                role="user",
                parts=[
                    Part(
                        id=f"p_{session_id}",
                        message_id=f"m_{session_id}",
                        type="text",
                        text="hello from the agent",
                    )
                ],
            )
        ]
        return row, False
"""

AGENT_TAIL = r"""

asyncio.run(Agent().run_stdio())
"""


def _command(label: str, *, history: bool, workspace: Path) -> list[str]:
    source = AGENT_HEAD + (AGENT_HISTORY if history else "") + AGENT_TAIL
    return [sys.executable, "-c", source, label, str(workspace)]


def _multi_config(workspace: Path) -> str:
    return (
        '[runtime]\nkind = "adapter"\ndefault = "alpha"\n\n'
        "[[runtime.agents]]\n"
        'id = "alpha"\n'
        f"command = {json.dumps(_command('alpha', history=True, workspace=workspace))}\n\n"
        "[[runtime.agents]]\n"
        'id = "beta"\n'
        f"command = {json.dumps(_command('beta', history=False, workspace=workspace))}\n"
    )


def _app(tmp_path: Path, config: str | None = None):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(config or _multi_config(workspace), encoding="utf-8")
    return create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    )


def _client(app) -> TestClient:
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_info_declares_agents_history_and_lists_the_agents_page(tmp_path: Path) -> None:
    with _client(_app(tmp_path)) as client:
        info = client.get("/api/info").json()
        assert "agents.history" in info["capabilities"]

        page = client.get("/api/agents/alpha/sessions", params={"limit": 1}).json()
        assert [item["id"] for item in page["items"]] == ["ses_own_2"]
        assert page["items"][0]["title"] == "second chat"
        assert page["items"][0]["cwd"] == str(tmp_path / "workspace" / "apps/web")
        assert page["items"][0]["messages"] == 2
        assert page["has_more"] is True
        assert isinstance(page["next_before"], str) and page["next_before"]

        rest = client.get(
            "/api/agents/alpha/sessions",
            params={"limit": 2, "before": page["next_before"]},
        ).json()
        assert [item["id"] for item in rest["items"]] == ["ses_own_1"]
        assert rest["has_more"] is False
        assert rest["next_before"] is None


def test_remote_sessions_scopes_to_the_workspace_by_default(tmp_path: Path) -> None:
    """A machine-wide agent history must not leak the user's other projects."""
    with _client(_app(tmp_path)) as client:
        scoped = client.get("/api/agents/alpha/sessions").json()
        assert [item["id"] for item in scoped["items"]] == ["ses_own_2", "ses_own_1"]
        assert all(item["cwd"].startswith(str(tmp_path / "workspace")) for item in scoped["items"])

        # `scope=all` is the explicit, visible opt-in to the whole history.
        everywhere = client.get("/api/agents/alpha/sessions", params={"scope": "all"}).json()
        assert [item["id"] for item in everywhere["items"]] == [
            "ses_foreign_1",
            "ses_own_2",
            "ses_own_1",
        ]
        assert everywhere["items"][0]["cwd"] == "/tmp/other"

        bad = client.get("/api/agents/alpha/sessions", params={"scope": "everything"})
        assert bad.status_code == 400
        assert bad.json()["code"] == "invalid_scope"


def test_import_adopts_the_session_and_is_idempotent(tmp_path: Path) -> None:
    with _client(_app(tmp_path)) as client:
        created = client.post(
            "/api/agents/alpha/sessions/import",
            json={"id": "ses_own_1", "title": "imported"},
        )
        assert created.status_code == 200
        payload = created.json()
        # The agent's own list is the only index now: there is no local "first
        # import" state, so the id is already addressable and `already` is true.
        assert payload["already"] is True
        assert payload["session"]["id"] == "ses_own_1"
        assert payload["session"]["title"] == "imported"
        assert payload["session"]["agent"] == "alpha"

        # Retrying creates nothing and keeps the imported title.
        again = client.post("/api/agents/alpha/sessions/import", json={"id": "ses_own_1"})
        assert again.status_code == 200
        assert again.json()["already"] is True
        assert again.json()["session"]["title"] == "imported"

        # It is a Nini session now: listed under alpha, and its history opens.
        listed = {
            item["id"]: item.get("agent") for item in client.get("/api/sessions").json()["items"]
        }
        assert listed == {"ses_own_1": "alpha"}
        messages = client.get("/api/sessions/ses_own_1/messages").json()["items"]
        assert [part["text"] for message in messages for part in message["parts"]] == [
            "hello from the agent"
        ]
        # Adopted sessions are no longer offered by the remote page.
        remote = client.get("/api/agents/alpha/sessions").json()
        assert [item["id"] for item in remote["items"]] == ["ses_own_2"]


def test_unsupported_and_unknown_agents_are_told_apart(tmp_path: Path) -> None:
    with _client(_app(tmp_path)) as client:
        unsupported = client.get("/api/agents/beta/sessions")
        assert unsupported.status_code == 501
        assert unsupported.json()["code"] == "agent_history_unsupported"
        refused = client.post("/api/agents/beta/sessions/import", json={"id": "ses_own_1"})
        assert refused.status_code == 501
        assert refused.json()["code"] == "agent_history_unsupported"

        unknown = client.get("/api/agents/gamma/sessions")
        assert unknown.status_code == 404
        assert unknown.json()["code"] == "unknown_agent"
        missing = client.post("/api/agents/gamma/sessions/import", json={"id": "ses_own_1"})
        assert missing.status_code == 404
        assert missing.json()["code"] == "unknown_agent"


def test_importing_an_unknown_session_is_404(tmp_path: Path) -> None:
    with _client(_app(tmp_path)) as client:
        missing = client.post("/api/agents/alpha/sessions/import", json={"id": "ses_missing"})
        assert missing.status_code == 404
        assert missing.json()["code"] == "not_found"


def test_adopt_is_the_canonical_path_and_import_is_its_alias(tmp_path: Path) -> None:
    """Both paths run the same code: the second call is the same session, byte for byte.

    `/adopt` is the name that matches what happens (continue the agent's thread);
    `/import` stays as a deprecated alias so old clients keep working. The
    response body is unchanged — `{session, already}` with the agent's own id.
    """
    with _client(_app(tmp_path)) as client:
        created = client.post(
            "/api/agents/alpha/sessions/adopt",
            json={"id": "ses_own_2", "title": "接入的会话"},
        )
        assert created.status_code == 200
        first = created.json()
        assert first["already"] is True
        assert first["session"]["id"] == "ses_own_2"
        assert first["session"]["title"] == "接入的会话"
        assert first["session"]["agent"] == "alpha"

        # The deprecated alias answers the very same row, and says so.
        again = client.post("/api/agents/alpha/sessions/import", json={"id": "ses_own_2"})
        assert again.status_code == 200
        second = again.json()
        assert second["already"] is True
        assert second["session"] == first["session"]

        # And the other way round: adopt after an import is also `already:true`.
        other = client.post("/api/agents/alpha/sessions/adopt", json={"id": "ses_own_2"})
        assert other.status_code == 200
        assert other.json()["already"] is True
        assert other.json()["session"] == first["session"]

        # Nothing was copied: exactly one Nini session exists, still alpha's.
        listed = {
            item["id"]: item.get("agent") for item in client.get("/api/sessions").json()["items"]
        }
        assert listed == {"ses_own_2": "alpha"}


def test_adopt_and_import_share_one_implementation() -> None:
    """Source-grep gate: a single `adopt_session(` call site, two thin routes.

    If someone ever re-implements the body for `/import`, this fails before the
    two paths can drift (different dedupe, different error mapping, …).
    """
    source = (Path(__file__).parents[1] / "nini_service" / "routes.py").read_text(encoding="utf-8")
    assert source.count("adopt_session(") == 1
    assert source.count("_adopt_agent_session(") == 3  # definition + two routes
    assert '@router.post("/agents/{agent_id}/sessions/adopt")' in source
    assert '@router.post("/agents/{agent_id}/sessions/import")' in source


def test_adopt_an_unknown_session_is_404(tmp_path: Path) -> None:
    with _client(_app(tmp_path)) as client:
        missing = client.post("/api/agents/alpha/sessions/adopt", json={"id": "ses_missing"})
        assert missing.status_code == 404
        assert missing.json()["code"] == "not_found"


def test_adopt_without_the_capability_is_501(tmp_path: Path) -> None:
    """A stock agent never advertises `sessions.adopt`, so adopting is a 501."""
    with _client(_app(tmp_path)) as client:
        refused = client.post("/api/agents/beta/sessions/adopt", json={"id": "ses_own_1"})
        assert refused.status_code == 501
        assert refused.json()["code"] == "agent_history_unsupported"


def test_info_omits_the_bit_when_no_agent_can_browse(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    config = (
        '[runtime]\nkind = "adapter"\ndefault = "solo"\n\n'
        "[[runtime.agents]]\n"
        'id = "solo"\n'
        f"command = {json.dumps(_command('solo', history=False, workspace=workspace))}\n\n"
        "[[runtime.agents]]\n"
        'id = "plain"\n'
        f"command = {json.dumps(_command('plain', history=False, workspace=workspace))}\n"
    )
    with _client(_app(tmp_path, config)) as client:
        info = client.get("/api/info").json()
        assert "agents.history" not in info["capabilities"]
        assert "agents.multi" in info["capabilities"]
        assert client.get("/api/agents/solo/sessions").status_code == 501
        # The id check comes first: a typo is a 404 even when nobody can browse.
        assert client.get("/api/agents/nope/sessions").status_code == 404


def test_a_single_adapter_daemon_routes_by_its_own_id(tmp_path: Path) -> None:
    """No registry: the one profile is ``default`` and every other id is a 404."""
    workspace = tmp_path / "workspace"
    config = (
        f'[runtime]\nkind = "adapter"\ncommand = '
        f"{json.dumps(_command('solo', history=True, workspace=workspace))}\n"
    )
    with _client(_app(tmp_path, config)) as client:
        info = client.get("/api/info").json()
        assert "agents.history" in info["capabilities"]
        assert "agents.multi" not in info["capabilities"]

        page = client.get("/api/agents/default/sessions").json()
        assert [item["id"] for item in page["items"]] == ["ses_own_2", "ses_own_1"]
        everything = client.get("/api/agents/default/sessions", params={"scope": "all"}).json()
        assert len(everything["items"]) == 3
        assert client.get("/api/agents/other/sessions").status_code == 404

        imported = client.post("/api/agents/default/sessions/import", json={"id": "ses_own_2"})
        assert imported.status_code == 200
        assert imported.json()["session"]["id"] == "ses_own_2"


pytestmark = pytest.mark.filterwarnings("ignore::pytest.PytestUnhandledThreadExceptionWarning")


# -------------------------------------------------- subagent rows / scopes
#: A runtime that answers the two switches the ACP bridge mints: ``scope``
#: (``workspace`` / ``all``) and ``include_subagents``. The daemon's job is only
#: to *forward* them, so these tests inject it instead of spawning an agent.
_WORKSPACE_ROWS = [
    {"id": "ses_top_1", "title": "mine", "cwd": "/tmp/ws", "updated_at": "2026-12-08"},
    {"id": "ses_child_1", "title": "task 1", "cwd": "/tmp/ws", "updated_at": "2026-12-09"},
]
_FOREIGN_ROW = {
    "id": "ses_foreign_1",
    "title": "another project",
    "cwd": "/tmp/other",
    "updated_at": "2026-12-10",
}


class _HistoryRuntime(MemoryRuntime):
    """A one-agent runtime that honours ``scope`` and ``include_subagents``."""

    agent_id = "opencode"
    capabilities = {"sessions.remote": True}

    def __init__(self, workspace: str | Path, *, accepts_switch: bool = True) -> None:
        super().__init__(workspace, echo=False)
        self.accepts_switch = accepts_switch
        self.calls: list[bool] = []
        self.scope_calls: list[str] = []
        self.cwd_calls: list[str | None] = []

    async def remote_sessions(
        self,
        limit=50,
        before=None,
        cwd=None,
        scope="workspace",
        include_subagents=False,
    ):
        self.calls.append(include_subagents)
        self.scope_calls.append(scope)
        self.cwd_calls.append(cwd)
        rows = [*_WORKSPACE_ROWS, _FOREIGN_ROW] if scope == "all" else list(_WORKSPACE_ROWS)
        if not include_subagents:
            rows = [row for row in rows if row["id"] != "ses_child_1"]
        return {"items": rows[:limit], "has_more": False, "next_before": None}


class _PreSwitchRuntime(_HistoryRuntime):
    """An agent whose ``sessions.remote`` predates ``scope``/``include_subagents``."""

    async def remote_sessions(self, limit=50, before=None, cwd=None):
        self.calls.append(False)
        self.scope_calls.append("workspace")
        self.cwd_calls.append(cwd)
        return {"items": [_WORKSPACE_ROWS[0]], "has_more": False, "next_before": None}


def _app_with_runtime(tmp_path: Path, runtime: _HistoryRuntime):
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    workspace = tmp_path / "workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime.workspace = str(workspace)
    return runtime, create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )


def test_subagent_rows_are_hidden_by_default_and_opt_in_by_query(tmp_path: Path) -> None:
    """``?include_subagents`` is off unless asked for, and then really forwarded."""
    runtime, app = _app_with_runtime(tmp_path, _HistoryRuntime(tmp_path / "workspace"))
    with _client(app) as client:
        page = client.get("/api/agents/opencode/sessions").json()
        assert [item["id"] for item in page["items"]] == ["ses_top_1"]
        assert runtime.calls == [False]

        shown = client.get(
            "/api/agents/opencode/sessions", params={"include_subagents": "true"}
        ).json()
        assert [item["id"] for item in shown["items"]] == ["ses_top_1", "ses_child_1"]
        assert runtime.calls == [False, True]

        # An explicit `false` is the documented default, not a third state.
        again = client.get(
            "/api/agents/opencode/sessions", params={"include_subagents": "false"}
        ).json()
        assert [item["id"] for item in again["items"]] == ["ses_top_1"]
        assert runtime.calls == [False, True, False]


def test_an_agent_without_the_switch_still_answers_its_default_page(tmp_path: Path) -> None:
    """A debug flag must never turn a browse into a 500 on an older agent."""
    runtime, app = _app_with_runtime(tmp_path, _PreSwitchRuntime(tmp_path / "workspace"))
    with _client(app) as client:
        page = client.get("/api/agents/opencode/sessions", params={"include_subagents": "true"})
        assert page.status_code == 200
        assert [item["id"] for item in page.json()["items"]] == ["ses_top_1"]
        assert runtime.calls == [False]


def test_scope_all_is_forwarded_instead_of_being_only_a_missing_cwd(tmp_path: Path) -> None:
    """``?scope=all`` must reach the agent as ``scope``, not as ``cwd=None``.

    ``cwd=None`` used to be the whole signal, and the bridge read it as "not
    given" (workspace). The scope travels separately now, and the agent is the
    one that drops the directory filter.
    """
    runtime, app = _app_with_runtime(tmp_path, _HistoryRuntime(tmp_path / "workspace"))
    with _client(app) as client:
        scoped = client.get("/api/agents/opencode/sessions").json()
        assert [item["id"] for item in scoped["items"]] == ["ses_top_1"]
        assert runtime.scope_calls == ["workspace"]
        assert runtime.cwd_calls == [str(tmp_path / "workspace")]

        everywhere = client.get("/api/agents/opencode/sessions", params={"scope": "all"}).json()
        # The other project's session is back: the filter really was dropped.
        assert [item["id"] for item in everywhere["items"]] == ["ses_top_1", "ses_foreign_1"]
        assert runtime.scope_calls == ["workspace", "all"]
        assert runtime.cwd_calls == [str(tmp_path / "workspace"), None]

        # A typo stays a documented 400 (regression: the old guard is untouched).
        bogus = client.get("/api/agents/opencode/sessions", params={"scope": "bogus"})
        assert bogus.status_code == 400
        assert bogus.json()["code"] == "invalid_scope"
        assert runtime.scope_calls == ["workspace", "all"]


def test_an_agent_that_predates_scope_still_answers_its_default_page(tmp_path: Path) -> None:
    """No ``scope`` parameter on the hook: degrade to the old call, never 500."""
    runtime, app = _app_with_runtime(tmp_path, _PreSwitchRuntime(tmp_path / "workspace"))
    with _client(app) as client:
        page = client.get(
            "/api/agents/opencode/sessions",
            params={"scope": "all", "include_subagents": "true"},
        )
        assert page.status_code == 200
        # Its own default page, and neither switch was smuggled in as a kwarg.
        assert [item["id"] for item in page.json()["items"]] == ["ses_top_1"]
        assert runtime.scope_calls == ["workspace"]
