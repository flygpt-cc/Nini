"""T844 — the reserved demo engine name never reaches a client payload.

`echo` is two things at once: a *server-only* engine id (§43) and the name of the
built-in `EchoProvider`, i.e. the model an **unconfigured** daemon reports. T812's
`_builtin_agent_row` therefore published `"model": "echo"` on `/api/agents`, and
`/api/info` has always reported it as `model` / `model_source` — both reach a
picker (web `ModelPicker` / mobile `ModelSheet`) as a *model name*. The rule is
that the reserved word appears in no list and no copy.

The tests below run a **real** `nini_core` runtime (the T819 live-daemon shape),
because the leak comes from the runtime's own default provider, not from a stub.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings

#: Every payload a picker reads a model name from (T819 + `/api/info`). T854 adds
#: the session views: web `ContextBar` reads `session.model` *first*
#: (`session?.model ?? agentRow?.model ?? info.model`), so a session row that
#: spells `echo` undoes every mask the picker endpoints apply.
MODEL_BEARING_PATHS = ("/api/agents", "/api/projects", "/api/workspaces", "/api/info")

#: The one place `/api/info` may spell `echo`: the capability bit `agent.echo`
#: (T812). It is a protocol token clients compare against, not a name — renaming
#: it would break every client, so the sweep exempts the *bit list* only and
#: nothing else. Any other `echo` in these payloads is a leak.
CAPABILITY_BIT = "agent.echo"

#: `engine` is the T812 switch (`nini` | `echo`), a protocol token clients read
#: and hide agent/model/project on — it is *not* a name. The sweep drops it and
#: the focused tests assert it is one of these two values, so "engine survives
#: the mask" stays checked without letting the token through as a leak.
ENGINE_VALUES = frozenset({"nini", "echo"})


def _without_capability_bits(body: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in body.items() if key != "capabilities"}


def _without_engine_names(value: Any) -> Any:
    """Drop every `engine` key from a payload tree (see ``ENGINE_VALUES``)."""
    if isinstance(value, dict):
        return {key: _without_engine_names(item) for key, item in value.items() if key != "engine"}
    if isinstance(value, list):
        return [_without_engine_names(item) for item in value]
    return value


def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """No `~/.nini`, no ambient provider: the runtime must fall back to echo."""
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(tmp_path / "identity.json"))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)


def _app(workspace: Path, tmp_path: Path) -> Any:
    core_api = pytest.importorskip("nini_core.api")
    home = tmp_path / "home"
    home.mkdir(exist_ok=True)
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    return create_app(settings=settings, runtime=runtime)


@pytest.fixture
def unconfigured(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A daemon with no provider: its default model *is* the reserved word."""
    core_api = pytest.importorskip("nini_core.api")
    _isolate(tmp_path, monkeypatch)
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    assert runtime.info()["model"] == "echo", "precondition: no provider configured"
    app = _app(workspace, tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


@pytest.fixture
def configured(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A daemon with a real provider: the model name must pass through intact."""
    _isolate(tmp_path, monkeypatch)
    monkeypatch.setenv("NINI_BASE_URL", "http://127.0.0.1:9/v1")
    monkeypatch.setenv("NINI_API_KEY", "sk-not-used")
    monkeypatch.setenv("NINI_MODEL", "deepseek-chat")
    app = _app(workspace, tmp_path)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client


def test_builtin_agent_row_reports_no_model_without_a_provider(unconfigured) -> None:
    """`/api/agents.items[0].model` is `null`, never the reserved demo name."""
    body = unconfigured.get("/api/agents").json()
    row = body["items"][0]
    assert row["id"] == "nini" and row["builtin"] is True
    assert row["model"] is None
    assert "echo" not in json.dumps(body)


def test_info_reports_no_model_without_a_provider(unconfigured) -> None:
    """`/api/info` is the picker's default model; it must not name the demo engine.

    Clients derive 「演示模型」 from their own `source ?? 'echo'` fallback, so a
    missing pair keeps the demo label without ever publishing the word.
    """
    body = unconfigured.get("/api/info").json()
    assert body["model"] is None
    assert body["model_source"] is None
    # Everything but the protocol's own `agent.echo` capability bit is echo-free.
    assert CAPABILITY_BIT in body["capabilities"]
    assert "echo" not in json.dumps(_without_capability_bits(body))


def test_a_configured_provider_still_reports_its_model(configured) -> None:
    """Regression: masking must not touch a real selection."""
    row = configured.get("/api/agents").json()["items"][0]
    assert row["model"] == "deepseek-chat"
    info = configured.get("/api/info").json()
    assert info["model"] == "deepseek-chat"
    # `provider_from_env` reports `env`; a synthesized catalogue entry says `file`.
    assert info["model_source"] in {"env", "file"}


def _create_session(client: Any) -> str:
    """One real session, on the daemon's own default model."""
    response = client.post("/api/sessions", json={"title": "model mask"})
    assert response.status_code in (200, 201), response.text
    return response.json()["id"]


def _session_views(client: Any, session_id: str) -> dict[str, dict[str, Any]]:
    """Every read path that ships a session row to a client (T854 sweep)."""
    paths = {
        "/api/sessions": lambda body: body["items"][0],
        f"/api/sessions/{session_id}": lambda body: body,
        f"/api/sessions/{session_id}/snapshot": lambda body: body["session"],
    }
    views: dict[str, dict[str, Any]] = {}
    for path, extract in paths.items():
        response = client.get(path)
        assert response.status_code == 200, (path, response.text)
        row = extract(response.json())
        assert row["engine"] in ENGINE_VALUES, (path, row)
        views[path] = row
    return views


def test_a_session_stored_on_the_demo_model_never_wires_it(unconfigured) -> None:
    """T854: the session row's own `model` is masked, not just the agent's.

    An unconfigured daemon creates sessions on `EchoProvider`, so the stored
    `model` is literally `echo` while `engine` is `nini` (the session is a real
    nini-engine session, not an echo-bucket one). `ContextBar` reads
    `session.model` first, so leaving it in place hides the picker's `null`.
    """
    session_id = _create_session(unconfigured)
    for path, row in _session_views(unconfigured, session_id).items():
        assert row["id"] == session_id
        assert row["engine"] == "nini", (path, row)  # engine must not be collateral
        assert row["model"] is None, (path, row)


def test_a_real_session_model_is_untouched(configured) -> None:
    """Regression: a configured daemon's session keeps its model name."""
    session_id = _create_session(configured)
    for path, row in _session_views(configured, session_id).items():
        assert row["engine"] == "nini", (path, row)
        assert row["model"] == "deepseek-chat", (path, row)


def test_no_reserved_word_in_any_model_bearing_payload(unconfigured) -> None:
    """防复发: the whole JSON of every model-bearing endpoint is `echo`-free.

    T818's clients filter the reserved word out of *agent ids* only, so a leak in
    any other field (`model`, `model_source`, a project name…) reaches the UI.
    T854 adds the session views: they carry `engine` (a T812 token, dropped here
    and asserted separately above) and must be echo-free in every other field.
    """
    session_id = _create_session(unconfigured)
    favorite = unconfigured.post(
        "/api/favorites",
        json={
            "id": "fav-reserved-sweep",
            "sessionTitle": "t",
            "role": "assistant",
            "text": "hello",
            "model": "echo",
        },
    )
    assert favorite.status_code == 200, favorite.text
    paths = (
        *MODEL_BEARING_PATHS,
        "/api/sessions",
        f"/api/sessions/{session_id}",
        f"/api/sessions/{session_id}/snapshot",
        "/api/favorites",
    )
    for path in paths:
        response = unconfigured.get(path)
        assert response.status_code == 200, (path, response.text)
        body = response.json()
        if path == "/api/info":
            # `agent.echo` is the daemon's capability bit (T812), not a name.
            assert CAPABILITY_BIT in body["capabilities"]
            body = _without_capability_bits(body)
        blob = json.dumps(_without_engine_names(body))
        assert "echo" not in blob, (path, blob)


def test_a_legacy_favorite_with_the_reserved_model_wires_null(unconfigured) -> None:
    """T856: `/api/favorites` is its own read path — it must mask the same word.

    A favourite is a turn snapshot stored in `favorites.db` on its own; the
    web list and 「回到那一条」 read `model` from here, so a pre-T854 row that
    stored the reserved demo engine used to leak it straight back out.
    """
    import sqlite3

    posted = unconfigured.post(
        "/api/favorites",
        json={
            "id": "fav-posted",
            "sessionTitle": "t",
            "role": "assistant",
            "text": "posted turn",
            "model": "echo",
        },
    )
    assert posted.status_code == 200, posted.text
    assert posted.json()["favorite"]["model"] is None
    assert "echo" not in json.dumps(posted.json())

    db_path = unconfigured.app.state.favorites.db_path
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "INSERT INTO favorites (id, session_id, session_title, role, text, model, at, saved_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                "fav-legacy",
                "ses_legacy",
                "旧收藏",
                "assistant",
                "legacy turn",
                "echo",
                "2026-12-01T00:00:00.000Z",
                "2026-12-01T00:00:00.000Z",
            ),
        )
        conn.commit()

    listed = unconfigured.get("/api/favorites")
    assert listed.status_code == 200, listed.text
    body = listed.json()
    by_id = {item["id"]: item for item in body["items"]}
    assert by_id["fav-legacy"]["model"] is None
    assert "echo" not in json.dumps(body)

    # The storage column keeps the historical value (same rule as T854).
    with sqlite3.connect(db_path) as conn:
        stored = conn.execute("SELECT model FROM favorites WHERE id='fav-legacy'").fetchone()[0]
    assert stored == "echo"


def test_a_real_model_name_on_a_favorite_is_untouched(configured) -> None:
    posted = configured.post(
        "/api/favorites",
        json={
            "id": "fav-real",
            "sessionTitle": "t",
            "role": "assistant",
            "text": "real turn",
            "model": "deepseek-chat",
        },
    )
    assert posted.status_code == 200, posted.text
    assert posted.json()["favorite"]["model"] == "deepseek-chat"
    listed = configured.get("/api/favorites").json()
    assert listed["items"][0]["model"] == "deepseek-chat"


def test_delete_provider_response_never_wires_the_reserved_name(unconfigured) -> None:
    """T855: `DELETE /api/providers/{id}` is part of the same all-endpoint sweep.

    With no provider the runtime's model is the reserved demo word; deleting a
    provider used to echo it straight back in `model` / `model_source`.
    """
    created = unconfigured.post(
        "/api/providers",
        json={"id": "tmp-provider", "name": "Tmp", "base_url": "https://tmp.test/v1"},
    )
    assert created.status_code == 201, created.text
    deleted = unconfigured.delete("/api/providers/tmp-provider")
    assert deleted.status_code == 200, deleted.text
    body = deleted.json()
    assert body["default"] is None
    assert body["model"] is None
    assert body["model_source"] is None
    assert "echo" not in json.dumps(body).lower()
