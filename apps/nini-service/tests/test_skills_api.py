"""`GET /api/skills` + `/api/info` skills/instructions observability.

Contract (T1288): sources are ``project > nini > remote``; the legacy
``~/.config/opencode/skills`` directory is **not** scanned. ``@skill:<name>`` is
guided (no body injection), unknown names are ``400 skill_not_found`` and
``permission: deny`` is ``400 skill_denied``.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_core import EchoProvider, SqliteRuntime
from nini_core.skills import SKILL_INDEX_TOKEN_BUDGET, Skill
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime import create_runtime
from nini_service.runtime_stub import MemoryRuntime

SKILL = """---
name: {name}
description: {description}
triggers: [{trigger}]
permission: {permission}
---
# {name}

{body}
"""


def write_skill(
    root: Any,
    name: str,
    *,
    description: str = "desc",
    trigger: str = "t",
    permission: str = "ask",
    body: str | None = None,
) -> Any:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "SKILL.md"
    path.write_text(
        SKILL.format(
            name=name,
            description=description,
            trigger=trigger,
            permission=permission,
            body=f"Body for {name}." if body is None else body,
        ),
        encoding="utf-8",
    )
    return path


@pytest.fixture
def client_factory(tmp_path: Any, workspace: Any, monkeypatch: pytest.MonkeyPatch):
    def build(*, home: Any, opencode: Any) -> Any:
        # The legacy env var is ignored now; point it at a temp dir anyway so a
        # regression that starts scanning it again cannot reach the real home.
        monkeypatch.setenv("NINI_OPENCODE_SKILLS", str(opencode))
        home.mkdir(parents=True, exist_ok=True)
        app = create_app(
            settings=Settings(home=home, workspace=workspace, e2e="off"),
            runtime=MemoryRuntime(workspace=workspace),
        )
        return app

    return build


def open_client(app: Any) -> TestClient:
    client = TestClient(app)
    client.__enter__()
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


def test_empty_home_lists_nothing(
    app: Any, client: TestClient, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_OPENCODE_SKILLS", str(tmp_path / "no-opencode-skills"))
    response = client.get("/api/skills")
    assert response.status_code == 200
    payload = response.json()
    assert payload["items"] == []
    assert payload["count"] == 0
    assert payload["stale"] is False
    assert payload.get("unavailable_sources", []) == []
    assert payload["index"] == {
        "tokens_est": 0.0,
        "max_tokens": SKILL_INDEX_TOKEN_BUDGET,
        "included": [],
        "trimmed": [],
    }


def test_project_and_nini_sources_are_tagged_and_opencode_is_ignored(
    client_factory: Any, tmp_path: Any, workspace: Any
) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(home / "skills", "mine", description="from nini", trigger="m", permission="allow")
    write_skill(
        workspace / ".nini" / "skills",
        "project-one",
        description="from project",
        trigger="p",
        permission="deny",
    )
    write_skill(opencode, "imported", description="from opencode", trigger="i")
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        payload = client.get("/api/skills").json()
        by_name = {item["name"]: item for item in payload["items"]}
        assert payload["count"] == 2
        assert set(by_name) == {"mine", "project-one"}
        assert "imported" not in by_name, "~/.config/opencode/skills is no longer a source"
        assert by_name["mine"]["source"] == "nini"
        assert by_name["mine"]["description"] == "from nini"
        assert by_name["mine"]["triggers"] == ["m"]
        assert by_name["mine"]["permission"] == "allow"
        assert by_name["mine"]["stale"] is False
        assert by_name["mine"]["path"].endswith("SKILL.md")
        assert by_name["project-one"]["source"] == "project"
        assert by_name["project-one"]["permission"] == "deny"
        # Envelope observability: source status + index/token budget state.
        assert payload["stale"] is False
        assert payload["index"]["max_tokens"] == SKILL_INDEX_TOKEN_BUDGET
        assert payload["index"]["tokens_est"] <= SKILL_INDEX_TOKEN_BUDGET
        assert payload["index"]["included"] == ["mine", "project-one"]
        assert payload["index"]["trimmed"] == []
        sources = {row["source"]: row for row in payload["sources"]}
        assert sources["project"]["kind"] == "local"
        assert sources["project"]["count"] == 1
        assert sources["project"]["available"] is True
        assert sources["nini"]["count"] == 1
    finally:
        client.__exit__(None, None, None)


def test_same_name_prefers_project_over_nini_and_opencode(
    client_factory: Any, tmp_path: Any, workspace: Any
) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(home / "skills", "shared", description="nini loses")
    write_skill(workspace / ".nini" / "skills", "shared", description="project wins")
    write_skill(opencode, "shared", description="opencode ignored")
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        items = client.get("/api/skills").json()["items"]
        assert len(items) == 1
        assert items[0]["source"] == "project"
        assert items[0]["description"] == "project wins"
    finally:
        client.__exit__(None, None, None)


def test_query_filters_name_description_and_triggers(
    client_factory: Any, tmp_path: Any, workspace: Any
) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(home / "skills", "release-notes", description="changelog helper")
    write_skill(home / "skills", "deploy", description="ship it", trigger="k8s")
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        assert [i["name"] for i in client.get("/api/skills?q=release").json()["items"]] == [
            "release-notes"
        ]
        assert [i["name"] for i in client.get("/api/skills?q=k8s").json()["items"]] == ["deploy"]
        filtered = client.get("/api/skills?q=nope").json()
        assert filtered["items"] == []
        assert filtered["count"] == 0
        # The index describes the always-on skill catalogue, not the filtered view.
        assert filtered["index"]["included"] == ["deploy", "release-notes"]
    finally:
        client.__exit__(None, None, None)


def test_skills_route_requires_a_token(app: Any) -> None:
    with TestClient(app) as anonymous:
        response = anonymous.get("/api/skills")
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


def test_broken_skill_file_is_skipped_not_500(
    client_factory: Any, tmp_path: Any, workspace: Any
) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(home / "skills", "good")
    broken = home / "skills" / "broken"
    broken.mkdir(parents=True)
    (broken / "SKILL.md").write_bytes(b"\xff\xfe not utf8 \x00")
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        response = client.get("/api/skills")
        assert response.status_code == 200
        names = [item["name"] for item in response.json()["items"]]
        assert "good" in names
    finally:
        client.__exit__(None, None, None)


def test_skill_index_trim_is_reported_in_the_envelope(
    client_factory: Any, tmp_path: Any, workspace: Any
) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    names = [f"skill-{index:02d}" for index in range(14)]
    for name in names:
        write_skill(home / "skills", name, description="x" * 120)
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        payload = client.get("/api/skills").json()
        index = payload["index"]
        assert index["max_tokens"] == SKILL_INDEX_TOKEN_BUDGET
        assert index["tokens_est"] <= SKILL_INDEX_TOKEN_BUDGET
        assert index["trimmed"], "14 long skills must trim the <=300 token index"
        assert set(index["included"]) | set(index["trimmed"]) == set(names)
        assert set(index["included"]).isdisjoint(index["trimmed"])
        assert index["included"] == sorted(index["included"])
        # Every skill is still listed by /api/skills even when trimmed from the prompt.
        assert payload["count"] == len(names)
    finally:
        client.__exit__(None, None, None)


# ------------------------------------------------------------- prompt injection
def core_client(tmp_path: Any, workspace: Any, skills: list[Any]) -> tuple[TestClient, Any]:
    provider = EchoProvider()
    runtime = SqliteRuntime(
        tmp_path / "core.db",
        workspace=workspace,
        provider=provider,
        skills=skills,
    )
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=runtime,
    )
    client = TestClient(app)
    client.__enter__()
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client, provider


def wait_idle(runtime: Any, session_id: str, timeout: float = 10.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not runtime.agent.is_running(session_id):
            return
        time.sleep(0.02)
    raise AssertionError("turn did not finish")


def test_prompt_guides_at_skill_without_injecting_the_body_for_one_turn(
    tmp_path: Any, workspace: Any
) -> None:
    body = tmp_path / "body.md"
    body.write_text("---\nname: demo\ndescription: d\n---\nSECRET-SKILL-BODY\n", "utf-8")
    skill = Skill(name="demo", description="d", source="nini", path=str(body))
    client, provider = core_client(tmp_path, workspace, [skill])
    try:
        session = client.post("/api/sessions", json={"title": "skills"}).json()
        response = client.post(
            f"/api/sessions/{session['id']}/prompt",
            json={"text": "please use @skill:demo"},
        )
        assert response.status_code == 200, response.text
        wait_idle(client.app.state.runtime, session["id"])
        first = provider.calls[0]
        assert first[0]["role"] == "system"
        system = first[0]["content"]
        guide = next(
            str(m.get("content"))
            for m in first[1:]
            if "<system-update" in str(m.get("content"))
        )
        assert 'skill(name="demo")' in guide
        assert 'skill(name="demo")' not in system
        assert "SECRET-SKILL-BODY" not in system, "guided @skill: must not inject the body"
        # The body is not stored in the transcript either; only the user's text is.
        snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
        assert "SECRET-SKILL-BODY" not in json.dumps(snapshot)
    finally:
        client.__exit__(None, None, None)


def test_prompt_with_unknown_skill_is_400_skill_not_found(tmp_path: Any, workspace: Any) -> None:
    client, provider = core_client(tmp_path, workspace, [])
    try:
        session = client.post("/api/sessions", json={"title": "skills"}).json()
        response = client.post(
            f"/api/sessions/{session['id']}/prompt", json={"text": "@skill:ghost hi"}
        )
        assert response.status_code == 400
        assert response.json()["code"] == "skill_not_found"
        assert provider.calls == []
    finally:
        client.__exit__(None, None, None)


def test_prompt_with_denied_skill_is_400_skill_denied(tmp_path: Any, workspace: Any) -> None:
    body = tmp_path / "body.md"
    body.write_text("---\nname: demo\ndescription: d\n---\nDENIED-BODY\n", "utf-8")
    skill = Skill(
        name="demo",
        description="d",
        source="nini",
        path=str(body),
        permission="deny",
    )
    client, provider = core_client(tmp_path, workspace, [skill])
    try:
        session = client.post("/api/sessions", json={"title": "skills"}).json()
        response = client.post(
            f"/api/sessions/{session['id']}/prompt", json={"text": "@skill:demo hi"}
        )
        assert response.status_code == 400, response.text
        assert response.json()["code"] == "skill_denied"
        assert provider.calls == []
        snapshot = client.get(f"/api/sessions/{session['id']}/snapshot").json()
        assert snapshot["messages"] == [], "denied @skill: must fail before persisting"
    finally:
        client.__exit__(None, None, None)


# ------------------------------------------------------------- /api/info wiring
def test_info_exposes_instructions_and_skills_without_bodies(
    workspace: Any, tmp_path: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NINI_RUNTIME", raising=False)
    monkeypatch.delenv("NINI_HOME", raising=False)
    home = tmp_path / "home"
    home.mkdir()
    (home / "AGENTS.md").write_text("GLOBAL-INSTRUCTION-SECRET\n", encoding="utf-8")
    (workspace / "AGENTS.md").write_text("PROJECT-INSTRUCTION-SECRET\n", encoding="utf-8")
    write_skill(
        workspace / ".nini" / "skills",
        "demo",
        description="project demo",
        permission="allow",
        body="PROJECT-SKILL-BODY-SECRET",
    )
    write_skill(
        home / "skills",
        "global-skill",
        description="global demo",
        permission="ask",
        body="GLOBAL-SKILL-BODY-SECRET",
    )

    settings = Settings(home=home, workspace=workspace, e2e="off")
    runtime, source = create_runtime(settings)
    assert source == "nini_core", "the core runtime wires instructions_home and skills_home"
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        response = client.get("/api/info")
        assert response.status_code == 200, response.text
        info = response.json()
        skills_payload = client.get("/api/skills").json()

    assert "instructions.agents" in info["capabilities"]
    assert "skills.project" in info["capabilities"]

    instructions = info["instructions"]
    assert instructions["chars"] > 0
    by_source = {
        item["source"]: item for item in instructions["files"] if item["status"] == "loaded"
    }
    assert set(by_source) == {"global", "project"}
    assert by_source["project"]["name"] == "AGENTS.md"

    skills_info = info["skills"]
    assert skills_info["count"] == 2
    assert skills_info["stale"] is False
    assert skills_info["unavailable_sources"] == []
    assert skills_info["index"]["max_tokens"] == SKILL_INDEX_TOKEN_BUDGET
    assert skills_info["index"]["tokens_est"] <= SKILL_INDEX_TOKEN_BUDGET
    assert skills_info["index"]["included"] == ["demo", "global-skill"]
    assert skills_info["index"]["trimmed"] == []
    assert skills_info["recent"] == []
    info_sources = {row["source"]: row for row in skills_info["sources"]}
    assert info_sources["project"]["count"] == 1
    assert info_sources["nini"]["count"] == 1

    assert [item["name"] for item in skills_payload["items"]] == ["demo", "global-skill"]
    assert [item["source"] for item in skills_payload["items"]] == ["project", "nini"]

    dumped = json.dumps(info)
    for secret in (
        "GLOBAL-INSTRUCTION-SECRET",
        "PROJECT-INSTRUCTION-SECRET",
        "PROJECT-SKILL-BODY-SECRET",
        "GLOBAL-SKILL-BODY-SECRET",
    ):
        assert secret not in dumped, f"{secret} leaked through /api/info"
    assert "PROJECT-SKILL-BODY-SECRET" not in json.dumps(skills_payload)
    assert "GLOBAL-SKILL-BODY-SECRET" not in json.dumps(skills_payload)


def test_info_keeps_instructions_and_skills_objects_for_the_stub(client: TestClient) -> None:
    info = client.get("/api/info").json()
    assert info["instructions"] == {"files": [], "chars": 0}
    assert info["skills"]["count"] == 0
    assert info["skills"]["index"] == {
        "tokens_est": 0.0,
        "max_tokens": SKILL_INDEX_TOKEN_BUDGET,
        "included": [],
        "trimmed": [],
    }
    assert "instructions.agents" not in info["capabilities"]


def test_remote_sources_report_stale_and_unavailable(workspace: Any, tmp_path: Any) -> None:
    import httpx
    from nini_core.skill_remote import HttpSkillSource

    mode = {"dead": False}

    def manifest(request: httpx.Request) -> httpx.Response:
        if mode["dead"]:
            raise httpx.ConnectError("offline", request=request)
        return httpx.Response(
            200,
            json=[
                {
                    "name": "remote-one",
                    "description": "from remote",
                    "triggers": ["r"],
                    "path": "remote-one/SKILL.md",
                    "permission": "allow",
                }
            ],
        )

    def dead(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    home = tmp_path / "home"
    home.mkdir()
    good = HttpSkillSource(
        "https://skills.example.test",
        source_id="good",
        cache_dir=tmp_path / "cache",
        ttl=0.0,
        retry_after=0.0,
        transport=httpx.MockTransport(manifest),
    )
    bad = HttpSkillSource(
        "https://dead.example.test",
        source_id="dead",
        cache_dir=tmp_path / "cache",
        ttl=0.0,
        retry_after=0.0,
        transport=httpx.MockTransport(dead),
    )
    runtime = SqliteRuntime(
        tmp_path / "core.db",
        workspace=workspace,
        provider=EchoProvider(),
        skills_home=home,
        skill_sources=[good, bad],
    )

    async def warm() -> None:
        await runtime.refresh_skills()
        mode["dead"] = True
        await runtime.refresh_skills()

    asyncio.run(warm())

    settings = Settings(home=home, workspace=workspace, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        payload = client.get("/api/skills").json()
        info = client.get("/api/info").json()

    by_name = {item["name"]: item for item in payload["items"]}
    assert by_name["remote-one"]["source"] == "good"
    assert by_name["remote-one"]["permission"] == "allow"
    assert by_name["remote-one"]["stale"] is True
    assert payload["stale"] is True
    assert payload["unavailable_sources"] == ["dead"]
    sources = {row["source"]: row for row in payload["sources"]}
    assert sources["good"]["kind"] == "remote"
    assert sources["good"]["count"] == 1
    assert sources["good"]["stale"] is True
    assert sources["good"]["available"] is True
    assert sources["dead"]["kind"] == "remote"
    assert sources["dead"]["count"] == 0
    assert sources["dead"]["available"] is False
    assert payload["index"]["included"] == ["remote-one"]
    # `/api/info` reports the same catalogue state.
    assert info["skills"]["stale"] is True
    assert info["skills"]["unavailable_sources"] == ["dead"]
    assert info["skills"]["count"] == 1
