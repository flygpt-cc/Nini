"""Skills registry + `@skill:` expansion (pure functions and one real turn)."""

from __future__ import annotations

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.errors import SkillNotFound
from nini_core.skills import (
    MAX_SKILL_BYTES,
    Skill,
    expand_skills,
    load_skills,
    parse_frontmatter,
    referenced_skills,
    skill_body,
)

pytestmark = pytest.mark.asyncio

SKILL_MD = """---
name: release-notes
description: Turn a git log into release notes
triggers: [release, changelog]
---
# Release notes

Group commits by area and keep it short.
"""


def write_skill(root, name: str, body: str = SKILL_MD) -> None:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "SKILL.md").write_text(body, encoding="utf-8")


# ------------------------------------------------------------------- parsing
async def test_parse_frontmatter_reads_scalars_inline_and_block_lists() -> None:
    meta, body = parse_frontmatter(SKILL_MD)
    assert meta["name"] == "release-notes"
    assert meta["description"] == "Turn a git log into release notes"
    assert meta["triggers"] == ["release", "changelog"]
    assert "Group commits" in body

    block = """---
name: deploy
description: "Deploy things"
triggers:
  - deploy
  - ship
---
Body
"""
    meta, _ = parse_frontmatter(block)
    assert meta["description"] == "Deploy things"
    assert meta["triggers"] == ["deploy", "ship"]


async def test_no_frontmatter_still_yields_body_and_first_line_description(tmp_path) -> None:
    write_skill(
        tmp_path / "skills", "plain", "# Plain\n\nThe first real line is the description.\n"
    )
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    assert [skill.name for skill in skills] == ["plain"]
    assert skills[0].description == "Plain"
    assert skills[0].triggers == ()


async def test_two_sources_merge_and_nini_wins_on_name_clash(tmp_path) -> None:
    home = tmp_path / "home"
    opencode = tmp_path / "opencode"
    write_skill(
        opencode,
        "shared",
        "---\nname: shared\ndescription: from opencode\ntriggers: [o]\n---\nopencode body\n",
    )
    write_skill(
        home / "skills",
        "shared",
        "---\nname: shared\ndescription: from nini\ntriggers: [n]\n---\nnini body\n",
    )
    write_skill(opencode, "only-opencode", "---\nname: only-opencode\ndescription: o\n---\nx\n")
    skills = load_skills(home=home, opencode_dir=opencode)
    by_name = {skill.name: skill for skill in skills}
    assert by_name["shared"].source == "nini"
    assert by_name["shared"].description == "from nini"
    assert by_name["only-opencode"].source == "opencode"


async def test_skill_metadata_shape_matches_the_api_contract(tmp_path) -> None:
    write_skill(tmp_path / "skills", "release-notes")
    skill = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")[0]
    payload = skill.as_dict()
    assert set(payload) == {"name", "description", "source", "path", "triggers", "stale"}
    assert payload["path"].endswith("SKILL.md")
    assert payload["triggers"] == ["release", "changelog"]
    # A skill read from disk a moment ago is never stale (ADR-0004 §4.4).
    assert payload["stale"] is False


# ---------------------------------------------------------------- references
async def test_skill_ref_is_recognised_in_the_middle_of_prompt_text() -> None:
    assert referenced_skills("please use @skill:release-notes now") == ["release-notes"]
    assert referenced_skills("@skill:a and @skill:b and @skill:a") == ["a", "b"]
    assert referenced_skills("no refs here") == []


async def test_expansion_returns_a_system_block_with_the_body(tmp_path) -> None:
    write_skill(tmp_path / "skills", "release-notes")
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    block = expand_skills("use @skill:release-notes", skills)
    assert block is not None
    assert '<skill name="release-notes" source="nini">' in block
    assert "Group commits by area" in block
    assert expand_skills("nothing to see", skills) is None


async def test_unknown_skill_raises_skill_not_found(tmp_path) -> None:
    write_skill(tmp_path / "skills", "release-notes")
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    with pytest.raises(SkillNotFound) as raised:
        expand_skills("@skill:does-not-exist", skills)
    assert raised.value.code == "skill_not_found"
    assert raised.value.http_status == 400


async def test_body_is_capped_at_four_kilobytes_with_a_note(tmp_path) -> None:
    huge = "---\nname: huge\ndescription: big\n---\n" + ("x" * (MAX_SKILL_BYTES + 500))
    write_skill(tmp_path / "skills", "huge", huge)
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    skill = skills[0]
    body = skill_body(skill)
    assert "已截断" in body
    assert len(body.encode("utf-8")) < MAX_SKILL_BYTES + 200


# ------------------------------------------------------------- runtime wiring
async def test_prompt_expands_skills_into_a_turn_scoped_system_append(tmp_path) -> None:
    write_skill(tmp_path / "skills", "release-notes")
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    provider = EchoProvider()
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow={"bash"},
        skills=skills,
    )
    await runtime.start()
    session = await runtime.create_session("skills")
    try:
        await runtime.prompt(session.id, "summarise @skill:release-notes")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        # Give the turn's tail a moment to be appended/persisted.
        await wait_until(lambda: len(provider.calls) >= 1)
        first = provider.calls[0]
        assert first[0]["role"] == "system"
        assert "Group commits by area" in first[0]["content"]

        await runtime.prompt(session.id, "plain follow-up")
        await wait_until(lambda: len(provider.calls) >= 2)
        second = provider.calls[1]
        assert "Group commits by area" not in second[0]["content"]
        assert runtime.agent._turn_system == {}
    finally:
        await runtime.stop()


async def test_prompt_with_unknown_skill_fails_before_persisting(tmp_path) -> None:
    provider = EchoProvider()
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        skills=[],
    )
    await runtime.start()
    session = await runtime.create_session("skills")
    try:
        with pytest.raises(SkillNotFound):
            await runtime.prompt(session.id, "@skill:ghost")
        messages = await runtime.list_messages(session.id)
        assert messages == []
        assert provider.calls == []
    finally:
        await runtime.stop()


async def test_runtime_scans_the_configured_home_not_the_environment(tmp_path, monkeypatch) -> None:
    write_skill(
        tmp_path / "home" / "skills",
        "from-home",
        "---\nname: from-home\ndescription: home\n---\nbody\n",
    )
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "elsewhere"))
    monkeypatch.setenv("NINI_OPENCODE_SKILLS", str(tmp_path / "no-opencode"))
    runtime = SqliteRuntime(
        tmp_path / "home.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(),
        skills_home=tmp_path / "home",
    )
    try:
        assert [skill.name for skill in runtime.skills] == ["from-home"]
    finally:
        await runtime.stop()


async def test_explicit_skill_list_is_not_re_scanned(tmp_path) -> None:
    skill = Skill(
        name="pinned",
        description="pinned",
        source="nini",
        path="/nonexistent/SKILL.md",
    )
    runtime = SqliteRuntime(
        tmp_path / "x.db", workspace=tmp_path, provider=EchoProvider(), skills=[skill]
    )
    assert runtime.skills == [skill]
    await runtime.stop()
