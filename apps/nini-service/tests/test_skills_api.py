"""`GET /api/skills`: two-source scan, merge priority, auth, filtering."""

from __future__ import annotations

import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

SKILL = """---
name: {name}
description: {description}
triggers: [{trigger}]
---
# {name}

Body for {name}.
"""


def write_skill(root: Path, name: str, *, description: str = "desc", trigger: str = "t") -> Path:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "SKILL.md"
    path.write_text(
        SKILL.format(name=name, description=description, trigger=trigger), encoding="utf-8"
    )
    return path


@pytest.fixture
def client_factory(tmp_path: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch):
    def build(*, home: Path, opencode: Path) -> Iterator[TestClient]:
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
    app: Any, client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_OPENCODE_SKILLS", str(tmp_path / "no-opencode-skills"))
    response = client.get("/api/skills")
    assert response.status_code == 200
    assert response.json()["items"] == []


def test_both_sources_are_scanned_and_tagged(
    client_factory: Any, tmp_path: Path
) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(home / "skills", "mine", description="from nini", trigger="m")
    write_skill(opencode, "imported", description="from opencode", trigger="i")
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        payload = client.get("/api/skills").json()
        by_name = {item["name"]: item for item in payload["items"]}
        assert payload["count"] == 2
        assert by_name["mine"]["source"] == "nini"
        assert by_name["imported"]["source"] == "opencode"
        assert by_name["mine"]["description"] == "from nini"
        assert by_name["mine"]["triggers"] == ["m"]
        assert by_name["mine"]["path"].endswith("SKILL.md")
    finally:
        client.__exit__(None, None, None)


def test_same_name_prefers_the_nini_copy(client_factory: Any, tmp_path: Path) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(home / "skills", "shared", description="nini wins")
    write_skill(opencode, "shared", description="opencode loses")
    client = open_client(client_factory(home=home, opencode=opencode))
    try:
        items = client.get("/api/skills").json()["items"]
        assert len(items) == 1
        assert items[0]["source"] == "nini"
        assert items[0]["description"] == "nini wins"
    finally:
        client.__exit__(None, None, None)


def test_query_filters_name_description_and_triggers(
    client_factory: Any, tmp_path: Path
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
        assert client.get("/api/skills?q=nope").json()["items"] == []
    finally:
        client.__exit__(None, None, None)


def test_skills_route_requires_a_token(app: Any) -> None:
    with TestClient(app) as anonymous:
        response = anonymous.get("/api/skills")
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


def test_broken_skill_file_is_skipped_not_500(client_factory: Any, tmp_path: Path) -> None:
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


# ------------------------------------------------------------- prompt injection
def core_client(tmp_path: Path, workspace: Path, skills: list[Any]) -> tuple[TestClient, Any]:
    from nini_core import EchoProvider, SqliteRuntime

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


def test_prompt_injects_the_skill_as_a_system_append_for_one_turn(
    tmp_path: Path, workspace: Path
) -> None:
    from nini_core.skills import Skill

    skill = Skill(
        name="demo",
        description="demo skill",
        source="nini",
        path="/unused/SKILL.md",
    )
    client, provider = core_client(tmp_path, workspace, [skill])
    # The body is read from disk, so the fixture points at a real file.
    body = tmp_path / "body.md"
    body.write_text("---\nname: demo\ndescription: d\n---\nSECRET-SKILL-BODY\n", "utf-8")
    skill = Skill(name="demo", description="d", source="nini", path=str(body))
    client.app.state.runtime._skills = [skill]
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
        assert "SECRET-SKILL-BODY" in first[0]["content"]
    finally:
        client.__exit__(None, None, None)


def test_prompt_with_unknown_skill_is_400_skill_not_found(
    tmp_path: Path, workspace: Path
) -> None:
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
