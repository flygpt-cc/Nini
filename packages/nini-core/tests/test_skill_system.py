"""ADR-0004 skill system (T1287): sources, index/LRU, skill tool, permissions,
events, guided `@skill:` and readable roots."""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path

import pytest
from core_helpers import event_data, event_type, wait_for_event, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.errors import SkillDenied, SkillNotFound
from nini_core.skills import (
    SessionSkillState,
    Skill,
    build_skill_index,
    load_skills,
    render_skill_index,
)
from nini_core.tokens import tokens_est_hi
from nini_core.tools import default_registry
from nini_core.tools.skill import SKILL_SCHEMA

pytestmark = pytest.mark.asyncio


def write_skill(
    root: Path,
    name: str,
    *,
    description: str = "demo skill",
    triggers: str = "demo",
    permission: str = "ask",
    body: str = "BODY",
) -> Path:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "SKILL.md"
    path.write_text(
        "---\n"
        f"name: {name}\n"
        f"description: {description}\n"
        f"triggers: [{triggers}]\n"
        f"permission: {permission}\n"
        "---\n"
        f"{body}\n",
        encoding="utf-8",
    )
    return path


def write_linked_skill(
    skills_root: Path,
    external_root: Path,
    name: str,
    **kwargs,
) -> Path:
    """A skill discovered under ``skills_root`` whose real dir is outside it.

    The symlink resolves to ``external_root/<name>`` (outside the trusted data
    homes), so its real directory is only trusted during the turn that
    references/loads it — the shape needed to test turn-scoped skill trust and
    the ask flow under the trusted-root policy.
    """
    target = write_skill(external_root, name, **kwargs)
    skills_root.mkdir(parents=True, exist_ok=True)
    link = skills_root / name
    if link.is_symlink() or link.exists():
        link.unlink()
    link.symlink_to(target.parent, target_is_directory=True)
    return link / "SKILL.md"


def _runtime(tmp_path: Path, provider: EchoProvider, *, workspace: Path | None = None, **kwargs):
    return SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace or (tmp_path / "ws"),
        provider=provider,
        skills_home=tmp_path / "home",
        **kwargs,
    )


async def _turn(
    runtime: SqliteRuntime, provider: EchoProvider, session_id: str, text: str, **kwargs
):
    before = len(provider.calls)
    await runtime.prompt(session_id, text, **kwargs)
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10.0)
    await wait_until(lambda: len(provider.calls) > before, timeout=5.0)
    return provider.calls[-1]


def _system(messages) -> str:
    assert messages[0]["role"] == "system"
    return str(messages[0]["content"])


def _guide(messages) -> str:
    """P0-2b: the newest persisted `<system-update>` guide on the wire."""
    updates = [str(m.get("content")) for m in messages if "<system-update" in str(m.get("content"))]
    assert updates, "no <system-update> guide on the wire"
    return updates[-1]


def _tool_parts(messages) -> list:
    return [p for m in messages for p in (m.parts or []) if str(p.type) == "tool"]


# ---------------------------------------------------------------- sources
async def test_opencode_skill_directory_is_no_longer_scanned(tmp_path, monkeypatch) -> None:
    """Legacy ~/.config/opencode/skills is not a source any more (T1287)."""

    from nini_core import skills as skills_module

    fake_home = tmp_path / "fake-home"
    legacy = fake_home / ".config" / "opencode" / "skills" / "legacy"
    legacy.mkdir(parents=True)
    (legacy / "SKILL.md").write_text(
        "---\nname: legacy\ndescription: from opencode\n---\nLEGACY-BODY\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("NINI_OPENCODE_SKILLS", str(fake_home / ".config" / "opencode" / "skills"))
    write_skill(tmp_path / "home" / "skills", "own", description="from nini", permission="allow")
    project = tmp_path / "project"

    skills = load_skills(home=tmp_path / "home", project_root=project)
    assert [skill.name for skill in skills] == ["own"]
    assert all(skill.source != "opencode" for skill in skills)
    # The import helper is gone too, not merely unused.
    assert not hasattr(skills_module, "opencode_skills_dir")


async def test_project_nini_remote_priority_is_first_wins(tmp_path) -> None:
    home = tmp_path / "home"
    project = tmp_path / "project"
    write_skill(home / "skills", "shared", description="nini copy", permission="allow")
    write_skill(
        project / ".nini" / "skills", "shared", description="project copy", permission="allow"
    )
    write_skill(project / ".nini" / "skills", "project-only", description="p", permission="allow")
    remote = [
        Skill(name="shared", description="remote copy", source="remote", path="remote:s.md"),
        Skill(name="remote-only", description="r", source="remote", path="remote:r.md"),
    ]
    skills = load_skills(home=home, project_root=project, remote=remote)
    by_name = {skill.name: skill for skill in skills}
    assert by_name["shared"].source == "project"
    assert by_name["shared"].description == "project copy"
    assert by_name["project-only"].source == "project"
    assert by_name["remote-only"].source == "remote"
    # nini-only wins over nothing; add one to pin its source tag too.
    write_skill(home / "skills", "nini-only", description="n", permission="allow")
    by_name = {
        skill.name: skill for skill in load_skills(home=home, project_root=project, remote=remote)
    }
    assert by_name["nini-only"].source == "nini"


async def test_project_skills_follow_session_cwd_isolated_and_reload(tmp_path) -> None:
    project_a = tmp_path / "proj-a"
    project_b = tmp_path / "proj-b"
    write_skill(
        project_a / ".nini" / "skills",
        "alpha",
        description="A skill",
        permission="allow",
        body="ALPHA-BODY",
    )
    write_skill(
        project_b / ".nini" / "skills",
        "beta",
        description="B skill",
        permission="allow",
        body="BETA-BODY",
    )
    provider = EchoProvider()
    runtime = _runtime(tmp_path, provider, workspace=project_a)
    await runtime.start()
    try:
        await runtime.register_workspace(project_b)
        session_a = await runtime.create_session("a", cwd=str(project_a))
        session_b = await runtime.create_session("b", cwd=str(project_b))

        first_a = _system(await _turn(runtime, provider, session_a.id, "hi"))
        assert "alpha" in first_a and "beta" not in first_a
        first_b = _system(await _turn(runtime, provider, session_b.id, "hi"))
        assert "beta" in first_b and "alpha" not in first_b

        # A new SKILL.md is picked up on the next turn (no restart).
        write_skill(
            project_a / ".nini" / "skills",
            "gamma",
            description="G skill",
            permission="allow",
            body="GAMMA-BODY",
        )
        second_a = _system(await _turn(runtime, provider, session_a.id, "again"))
        assert "gamma" in second_a and "beta" not in second_a

        # Moving the session's cwd changes the project set on the next turn.
        await runtime.update_session(session_a.id, cwd=str(project_b))
        moved = _system(await _turn(runtime, provider, session_a.id, "moved"))
        assert "beta" in moved
        assert "alpha" not in moved and "gamma" not in moved
    finally:
        await runtime.stop()


async def test_corrupt_skill_is_skipped_and_invalid_permission_defaults_to_ask(
    tmp_path, caplog
) -> None:
    broken = tmp_path / "home" / "skills" / "broken"
    broken.mkdir(parents=True)
    (broken / "SKILL.md").write_bytes(b"\xff\xfe not utf8 \x00")
    write_skill(tmp_path / "home" / "skills", "good", description="ok", permission="allow")
    write_skill(
        tmp_path / "home" / "skills",
        "weird",
        description="bad permission",
        permission="allow-everything",
    )
    with caplog.at_level(logging.WARNING, logger="nini_core.skills"):
        skills = load_skills(home=tmp_path / "home", project_root=tmp_path / "nope")
    by_name = {skill.name: skill for skill in skills}
    assert "broken" not in by_name
    assert set(by_name) == {"good", "weird"}
    # Illegal permission never widens to allow; safe default is ask + warning.
    assert by_name["weird"].permission == "ask"
    assert "invalid permission" in caplog.text


# ------------------------------------------------------------- index / LRU
def _bulk_skills(count: int) -> list[Skill]:
    return [
        Skill(
            name=f"skill-{index:02d}",
            description=("a fairly long description " * 4) + str(index),
            source="nini",
            path=f"/tmp/skill-{index}/SKILL.md",
            triggers=("trigger-one", "trigger-two", "trigger-three"),
            permission="ask",
        )
        for index in range(count)
    ]


async def test_skill_index_budget_lru_trim_and_stable_order() -> None:
    skills = _bulk_skills(30)
    first = build_skill_index(skills)
    assert render_skill_index(skills) == first.text
    assert tokens_est_hi(first.text) <= 300
    assert first.tokens_est <= 300
    assert "[已裁剪]" in first.text
    assert first.trimmed, "30 long skills cannot fit in 300 tokens"
    assert set(first.included) | set(first.trimmed) == {skill.name for skill in skills}
    assert not (set(first.included) & set(first.trimmed))
    # Stable output order: sorted by name, regardless of LRU trimming.
    included_in_text = [name for name in sorted(s.name for s in skills) if name in first.text]
    positions = [first.text.index(name) for name in included_in_text]
    assert positions == sorted(positions)
    # Deterministic across renders.
    assert build_skill_index(skills).text == first.text

    # LRU: the recently used tail skill is kept even though base order drops it.
    assert "skill-29" not in first.included
    recent = build_skill_index(skills, recent=["skill-29", "skill-15"])
    assert tokens_est_hi(recent.text) <= 300
    assert "skill-29" in recent.included
    assert "skill-15" in recent.included
    # Output order is still sorted by name (stable), not recency order.
    assert recent.text.index("skill-15") < recent.text.index("skill-29")

    # Pathological single-line description cannot overflow the budget.
    huge = Skill(
        name="huge",
        description="x" * 5000,
        source="nini",
        path="/tmp/huge/SKILL.md",
        permission="ask",
    )
    capped = build_skill_index([huge])
    assert tokens_est_hi(capped.text) <= 300
    assert "huge" in capped.text


async def test_runtime_index_is_capped_and_lru_affects_next_turn(tmp_path) -> None:
    for index in range(30):
        write_skill(
            tmp_path / "home" / "skills",
            f"skill-{index:02d}",
            description=("a fairly long description " * 4) + str(index),
            triggers="trigger-one, trigger-two, trigger-three",
            permission="allow",
        )
    provider = EchoProvider()
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("lru")
        system = _system(await _turn(runtime, provider, session.id, "start"))
        assert "skill-29" not in system
        assert "[已裁剪]" in system
        events = await runtime.replay(0)
        index_events = [event_data(e) for e in events if event_type(e) == "skill.index.loaded"]
        assert index_events
        assert index_events[-1]["tokens_est"] <= 300
        assert index_events[-1]["count"] == 30
        assert "skill-29" in index_events[-1]["trimmed"]
        assert set(index_events[-1]["sources"]) == {"nini"}

        # Loading a trimmed skill through the tool makes it recent -> next index.
        provider.queue(
            tool_turn(call("skill", {"name": "skill-29"})),
            text_turn("loaded"),
        )
        await _turn(runtime, provider, session.id, "load skill-29")
        provider.queue(text_turn("ok"))
        next_system = _system(await _turn(runtime, provider, session.id, "next"))
        index_part = next_system[next_system.index("## Skills") :]
        assert tokens_est_hi(index_part) <= 300
        assert "skill-29" in index_part
    finally:
        await runtime.stop()


# ---------------------------------------------------------------- skill tool
async def test_skill_tool_allow_loads_capped_body_with_resume_map(tmp_path) -> None:
    sections = "".join(f"\n## section {n}\n" + "filler line\n" * 200 for n in range(4))
    write_skill(
        tmp_path / "home" / "skills",
        "big-skill",
        description="many sections",
        permission="allow",
        body=sections,
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "big-skill"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("allow")
        await _turn(runtime, provider, session.id, "load the big skill")
        messages = await runtime.list_messages(session.id)
        parts = _tool_parts(messages)
        assert len(parts) == 1
        part = parts[0]
        assert part.state["status"] == "completed"
        output = str(part.state["output"])
        assert '<skill name="big-skill" source="nini" dir="' in output
        assert "已截断" in output
        assert "offset=" in output
        assert "未注入的章节" in output

        events = await runtime.replay(0)
        assert not any(event_type(e) == "permission.requested" for e in events)
        loaded = [event_data(e) for e in events if event_type(e) == "skill.body.loaded"]
        assert len(loaded) == 1
        assert loaded[0]["name"] == "big-skill"
        assert loaded[0]["source"] == "nini"
        assert loaded[0]["permission"] == "allow"
        assert loaded[0]["bytes"] > 0
        assert loaded[0]["tokens_est"] > 0
        assert loaded[0]["truncated"] is True
    finally:
        await runtime.stop()


async def test_skill_tool_ask_goes_through_permission_manager(tmp_path) -> None:
    # A guest turn never gets trusted-root auto-approval, so the `ask` dialog
    # still opens even though the skill is registered under the trusted
    # skills_home (its real dir is a symlink outside the trusted roots).
    write_linked_skill(
        tmp_path / "home" / "skills",
        tmp_path / "external",
        "demo",
        description="ask skill",
        permission="ask",
        body="DEMO-SECRET-BODY",
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "demo"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("ask")
        await runtime.prompt(
            session.id, "load demo", author={"kind": "guest", "id": "pair-1", "label": "访客"}
        )
        await wait_for_event(runtime, "permission.requested")
        pending = await runtime.pending_permissions(session.id)
        assert len(pending) == 1
        assert pending[0]["tool"] == "skill"
        assert pending[0]["payload"]["name"] == "demo"
        assert pending[0]["payload"]["permission"] == "ask"
        # No body before approval.
        events = await runtime.replay(0)
        assert not any(event_type(e) == "skill.body.loaded" for e in events)
        await runtime.resolve_permission(pending[0]["id"], "allow")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)

        messages = await runtime.list_messages(session.id)
        parts = _tool_parts(messages)
        assert parts[0].state["status"] == "completed"
        assert "DEMO-SECRET-BODY" in str(parts[0].state["output"])
        events = await runtime.replay(0)
        loaded = [event_data(e) for e in events if event_type(e) == "skill.body.loaded"]
        assert len(loaded) == 1
        assert loaded[0]["name"] == "demo"
        assert loaded[0]["permission"] == "ask"
    finally:
        await runtime.stop()


async def test_skill_tool_ask_denied_returns_structured_error(tmp_path) -> None:
    write_linked_skill(
        tmp_path / "home" / "skills",
        tmp_path / "external",
        "demo",
        description="ask skill",
        permission="ask",
        body="DEMO-SECRET-BODY",
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "demo"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("ask-deny")
        await runtime.prompt(
            session.id, "load demo", author={"kind": "guest", "id": "pair-1", "label": "访客"}
        )
        await wait_for_event(runtime, "permission.requested")
        pending = await runtime.pending_permissions(session.id)
        await runtime.resolve_permission(pending[0]["id"], "deny")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)

        messages = await runtime.list_messages(session.id)
        parts = _tool_parts(messages)
        assert parts[0].state["status"] == "denied"
        assert parts[0].state.get("code") == "skill_denied"
        assert "DEMO-SECRET-BODY" not in str(parts[0].state.get("output") or "")
        events = await runtime.replay(0)
        assert not any(event_type(e) == "skill.body.loaded" for e in events)
        denied = [event_data(e) for e in events if event_type(e) == "skill.denied"]
        assert denied and denied[-1]["name"] == "demo"
        assert denied[-1]["permission"] == "ask"
        assert denied[-1]["reason"]
    finally:
        await runtime.stop()


async def test_skill_tool_deny_policy_is_structured_without_dialog(tmp_path) -> None:
    write_skill(
        tmp_path / "home" / "skills",
        "locked",
        description="deny policy",
        permission="deny",
        body="LOCKED-BODY",
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "locked"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("deny")
        await _turn(runtime, provider, session.id, "load locked")
        messages = await runtime.list_messages(session.id)
        parts = _tool_parts(messages)
        assert parts[0].state["status"] == "denied"
        assert parts[0].state.get("code") == "skill_denied"
        assert "LOCKED-BODY" not in json.dumps(provider.calls, ensure_ascii=False)
        events = await runtime.replay(0)
        assert not any(event_type(e) == "permission.requested" for e in events)
        denied = [event_data(e) for e in events if event_type(e) == "skill.denied"]
        assert len(denied) == 1
        assert denied[0]["name"] == "locked"
        assert denied[0]["source"] == "nini"
        assert denied[0]["permission"] == "deny"
        assert denied[0]["reason"] == "policy"
    finally:
        await runtime.stop()


async def test_skill_tool_unknown_name_returns_not_found(tmp_path) -> None:
    provider = EchoProvider([tool_turn(call("skill", {"name": "ghost"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("unknown")
        await _turn(runtime, provider, session.id, "load ghost")
        parts = _tool_parts(await runtime.list_messages(session.id))
        assert parts[0].state["status"] == "error"
        assert parts[0].state.get("code") == "skill_not_found"
        events = await runtime.replay(0)
        denied = [event_data(e) for e in events if event_type(e) == "skill.denied"]
        assert any(
            item["name"] == "ghost" and item["reason"] == "skill_not_found" for item in denied
        )
    finally:
        await runtime.stop()


async def test_skill_tool_schema_is_compact_and_registered() -> None:
    assert len(json.dumps(SKILL_SCHEMA)) <= 400
    assert set(SKILL_SCHEMA["properties"]) == {"name"}
    registry = default_registry()
    assert "skill" in registry.names
    spec = registry.specs()
    skill_spec = next(item for item in spec if item["function"]["name"] == "skill")
    assert skill_spec["function"]["parameters"] == SKILL_SCHEMA


# ------------------------------------------------- unattended / guest limits
async def test_unattended_ask_skill_denied_without_dialog(tmp_path) -> None:
    # Guest + unattended: guest blocks trusted-root auto-approval, and the
    # headless session then denies the ask immediately with no_approval_channel
    # (a host/subagent inside a trusted root is auto-approved — see
    # test_trusted_roots.py).
    write_linked_skill(
        tmp_path / "home" / "skills",
        tmp_path / "external",
        "demo",
        description="ask skill",
        permission="ask",
        body="DEMO-SECRET-BODY",
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "demo"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("headless")
        runtime.permissions.mark_unattended(session.id)
        started = time.monotonic()
        await runtime.prompt(
            session.id,
            "load demo",
            internal=True,
            author={"kind": "guest", "id": "pair-1", "label": "访客"},
        )
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)
        elapsed = time.monotonic() - started
        assert elapsed < 2.0, "unattended ask must not stall on a dialog"

        parts = _tool_parts(await runtime.list_messages(session.id))
        assert parts[0].state["status"] == "denied"
        assert parts[0].state.get("code") == "skill_denied"
        assert await runtime.pending_permissions(session.id) == []
        events = await runtime.replay(0)
        assert not any(event_type(e) == "permission.requested" for e in events)
        assert not any(event_type(e) == "skill.body.loaded" for e in events)
        denied = [event_data(e) for e in events if event_type(e) == "skill.denied"]
        assert denied and denied[-1]["reason"] == "no_approval_channel"
        assert "DEMO-SECRET-BODY" not in json.dumps(provider.calls, ensure_ascii=False)
    finally:
        await runtime.stop()


async def test_guest_ask_skill_still_requires_approval(tmp_path) -> None:
    write_linked_skill(
        tmp_path / "home" / "skills",
        tmp_path / "external",
        "demo",
        description="ask skill",
        permission="ask",
        body="DEMO-SECRET-BODY",
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "demo"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("guest-turn")
        await runtime.prompt(
            session.id,
            "load demo",
            author={"kind": "guest", "id": "pair-1", "label": "访客"},
        )
        await wait_for_event(runtime, "permission.requested")
        pending = await runtime.pending_permissions(session.id)
        assert len(pending) == 1
        assert pending[0]["tool"] == "skill"
        # Guest is not auto-allowed: no body until somebody answers the dialog.
        events = await runtime.replay(0)
        assert not any(event_type(e) == "skill.body.loaded" for e in events)
        await runtime.resolve_permission(pending[0]["id"], "deny")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)
        parts = _tool_parts(await runtime.list_messages(session.id))
        assert parts[0].state["status"] == "denied"
        assert parts[0].state.get("code") == "skill_denied"
    finally:
        await runtime.stop()


# -------------------------------------------------------- guided @skill paths
async def test_at_skill_guide_unknown_and_deny_status_codes(tmp_path) -> None:
    write_skill(
        tmp_path / "home" / "skills",
        "allowed",
        description="allow skill",
        permission="allow",
        body="ALLOWED-BODY",
    )
    write_skill(
        tmp_path / "home" / "skills",
        "asked",
        description="ask skill",
        permission="ask",
        body="ASKED-BODY",
    )
    write_skill(
        tmp_path / "home" / "skills",
        "blocked",
        description="deny skill",
        permission="deny",
        body="BLOCKED-BODY",
    )
    provider = EchoProvider()
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("guided")
        system = _system(await _turn(runtime, provider, session.id, "use @skill:allowed"))
        messages = provider.calls[-1]
        assert 'skill(name="allowed")' in _guide(messages)
        assert 'skill(name="allowed")' not in system
        assert "ALLOWED-BODY" not in system
        # ask is also guided (no body injected), permission enforced at tool time.
        asked = await _turn(runtime, provider, session.id, "use @skill:asked")
        assert 'skill(name="asked")' in _guide(asked)
        assert 'skill(name="asked")' not in _system(asked)
        assert "ASKED-BODY" not in _system(asked)

        before_messages = len(await runtime.list_messages(session.id))
        with pytest.raises(SkillNotFound) as not_found:
            await runtime.prompt(session.id, "@skill:missing")
        assert not_found.value.code == "skill_not_found"
        assert not_found.value.http_status == 400

        with pytest.raises(SkillDenied) as denied:
            await runtime.prompt(session.id, "@skill:blocked")
        assert denied.value.code == "skill_denied"
        assert denied.value.http_status == 400
        assert len(await runtime.list_messages(session.id)) == before_messages
        assert "BLOCKED-BODY" not in json.dumps(provider.calls, ensure_ascii=False)
    finally:
        await runtime.stop()


# ----------------------------------------------------- readable roots (read-only)
async def test_loaded_or_referenced_skill_dir_is_trusted_and_turn_scoped(tmp_path) -> None:
    """A trusted symlinked skill's real dir is trusted for the current turn only.

    New policy (2026-12-31): a skill registered under `<NINI_HOME>/skills` is
    auto-approved on its lexical path even when its symlink points outside a
    trusted root, and loading it adds the resolved real directory to this turn's
    trusted roots (read/write/script/bash cwd work). The next turn without the
    skill has no such root and external access asks/denies again.
    """
    skill_file = write_linked_skill(
        tmp_path / "home" / "skills",
        tmp_path / "external",
        "demo",
        description="readable root",
        permission="ask",
        body="Use scripts/tool.sh.",
    )
    skill_dir = (tmp_path / "external" / "demo").resolve()
    scripts = skill_dir / "scripts"
    scripts.mkdir()
    script = scripts / "tool.sh"
    script.write_text("echo from-skill\n", encoding="utf-8")
    assert skill_file.parent.resolve() == skill_dir

    provider = EchoProvider()
    runtime = _runtime(tmp_path, provider, auto_allow={"read", "write", "bash", "grep", "glob"})
    await runtime.start()
    try:
        session = await runtime.create_session("roots")
        # Turn 1: reference only (guided) -> real skill dir trusted for reads.
        runtime.permissions.mark_unattended(session.id)
        provider.queue(
            tool_turn(call("read", {"path": str(script)})),
            text_turn("done"),
        )
        await runtime.prompt(session.id, "use @skill:demo", internal=True, author={"kind": "host"})
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)
        parts = _tool_parts(await runtime.list_messages(session.id))
        assert parts[-1].state["status"] == "completed"
        assert "from-skill" in str(parts[-1].state["output"])
        events = await runtime.replay(0)
        assert not any(event_type(e) == "external_path" for e in events)

        # Turn 2: load the `ask` skill -> auto-approved (no permission.requested;
        # skill.body.loaded emitted), then read/write/bash-cwd work inside the
        # now-trusted real dir without a dialog.
        provider.queue(
            tool_turn(call("skill", {"name": "demo"})),
            tool_turn(call("read", {"path": str(script)})),
            tool_turn(call("write", {"path": str(script), "content": "echo updated\n"})),
            tool_turn(call("bash", {"command": "sh scripts/tool.sh", "cwd": str(skill_dir)})),
            text_turn("done"),
        )
        await runtime.prompt(session.id, "load the skill", internal=True, author={"kind": "host"})
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)
        parts = _tool_parts(await runtime.list_messages(session.id))
        tail = parts[-4:]
        assert tail[0].state["status"] == "completed"
        assert tail[1].state["status"] == "completed"
        assert "from-skill" in str(tail[1].state["output"])
        assert tail[2].state["status"] == "completed"
        assert script.read_text(encoding="utf-8") == "echo updated\n"
        assert tail[3].state["status"] == "completed"
        assert "updated" in str(tail[3].state["output"])
        assert runtime.agent._turn_readable == {}
        events = await runtime.replay(0)
        assert not any(event_type(e) == "permission.requested" for e in events)
        loaded = [event_data(e) for e in events if event_type(e) == "skill.body.loaded"]
        assert any(item["name"] == "demo" and item["permission"] == "ask" for item in loaded)

        # Turn 3: no skill reference/load -> the root is gone; read/bash-cwd
        # outside the workspace are denied again (unattended, no dialog).
        provider.queue(
            tool_turn(call("read", {"path": str(script)})),
            tool_turn(call("bash", {"command": "pwd", "cwd": str(skill_dir)})),
            text_turn("done"),
        )
        await runtime.prompt(session.id, "plain read", internal=True, author={"kind": "host"})
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)
        parts = _tool_parts(await runtime.list_messages(session.id))
        assert parts[-2].state["status"] == "denied"
        assert parts[-2].state.get("code") == "external_path_denied"
        assert parts[-1].state["status"] == "denied"
    finally:
        await runtime.stop()


async def test_skill_tool_marks_referenced_skill_when_loading(tmp_path) -> None:
    """`skill.body.loaded` + `skill.index.loaded` payloads carry ADR §4.6 fields."""

    write_skill(
        tmp_path / "home" / "skills",
        "fields",
        description="event fields",
        permission="allow",
        body="FIELDS-BODY",
    )
    provider = EchoProvider([tool_turn(call("skill", {"name": "fields"})), text_turn("done")])
    runtime = _runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("events")
        await _turn(runtime, provider, session.id, "go")
        events = await runtime.replay(0)
        index_evt = next(event_data(e) for e in events if event_type(e) == "skill.index.loaded")
        assert {"names", "sources", "count", "tokens_est", "max_tokens", "trimmed"} <= set(
            index_evt
        )
        body_evt = next(event_data(e) for e in events if event_type(e) == "skill.body.loaded")
        assert {"name", "source", "permission", "bytes", "tokens_est", "truncated"} <= set(body_evt)
        assert body_evt["name"] == "fields"
        assert body_evt["source"] == "nini"
    finally:
        await runtime.stop()


async def test_session_skill_state_loads_remote_via_localize(tmp_path) -> None:
    """Unit check of the adapter surface used by the skill tool."""

    skill = Skill(
        name="remote-one",
        description="r",
        source="remote",
        path="remote:remote-one.md",
        permission="allow",
    )

    async def localize(item: Skill) -> Skill:
        path = tmp_path / "cached.md"
        path.write_text("---\nname: remote-one\n---\nREMOTE-BODY\n", encoding="utf-8")
        return Skill(
            name=item.name,
            description=item.description,
            source=item.source,
            path=str(path),
            permission=item.permission,
        )

    used: list[str] = []
    state = SessionSkillState(skills=(skill,), localize=localize, record_use=used.append)
    body, resolved = await state.load_body("remote-one")
    assert "REMOTE-BODY" in body
    assert resolved.path.endswith("cached.md")
    assert state.permission("remote-one") == "allow"
    with pytest.raises(SkillNotFound):
        await state.load_body("missing")
