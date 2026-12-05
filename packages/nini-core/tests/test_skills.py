"""Skills registry + `@skill:` expansion (pure functions and one real turn)."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.errors import SkillNotFound
from nini_core.skills import (
    MAX_LISTED_HEADINGS,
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
    assert '<skill name="release-notes" source="nini"' in block
    assert "Group commits by area" in block


async def test_expansion_names_the_skill_base_dir(tmp_path) -> None:
    """A SKILL.md addresses its own files relative to its directory.

    Without the base directory the model gets a procedure whose `scripts/…`
    paths resolve nowhere: skill dirs live under NINI_HOME, not the workspace.
    """

    write_skill(tmp_path / "skills", "release-notes")
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    block = expand_skills("use @skill:release-notes", skills)
    assert block is not None
    skill_dir = tmp_path / "skills" / "release-notes"
    assert f'dir="{skill_dir}"' in block
    # And the header has to explain the attribute, or the model won't use it.
    assert "$SKILL" in block
    assert expand_skills("nothing to see", skills) is None


async def test_a_remote_skill_body_gets_no_base_dir(tmp_path) -> None:
    """A remote skill is localized to `<cache>/bodies/<name>.md`.

    Its siblings are other bodies, not that skill's own files, so naming the
    cache directory would point the model at the wrong place — worse than
    naming none.
    """

    bodies = tmp_path / "cache" / "bodies"
    bodies.mkdir(parents=True)
    (bodies / "remote-one.md").write_text("# Remote\n\ndo the thing\n", encoding="utf-8")
    remote = Skill(
        name="remote-one",
        description="from a url",
        source="remote",
        path=str(bodies / "remote-one.md"),
    )
    block = expand_skills("@skill:remote-one", [remote])
    assert block is not None
    assert "<skill" in block
    assert 'name="remote-one"' in block
    assert "do the thing" in block
    assert "dir=" not in block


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
    # The note has to name the file, otherwise a capped body is a dead end.
    assert str(skill.path) in body
    # Cap + the note (which now carries a path, so no fixed 200-byte slack).
    assert len(body.encode("utf-8")) < MAX_SKILL_BYTES + len(str(skill.path)) + 200


async def test_the_cap_note_says_where_to_resume_reading(tmp_path) -> None:
    """A 4KB cut of a multi-section skill must not be a dead end.

    Most skills are far over the cap (one here is 81KB, so 5% is injected), and
    "go read the rest" without a map is not an instruction a model can follow.
    The note therefore carries the 0-based *file* line the cut landed on — the
    exact `read` offset — plus the `##` headings still unread.
    """

    sections = "".join(f"\n## section {n}\n" + ("filler line\n" * 200) for n in range(4))
    text = "---\nname: big\ndescription: many sections\n---\n" + sections
    write_skill(tmp_path / "skills", "big", text)
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    skill = skills[0]
    body = skill_body(skill)
    resume = int(re.search(r"offset=(\d+)", body).group(1))
    assert resume > 0

    file_lines = Path(skill.path).read_text(encoding="utf-8").split("\n")
    injected = body.rsplit("\n\n[已截断", 1)[0]

    # The offset is a *file* line, so `read` lands on real content: the line the
    # cut landed on, re-read in full (it may have been injected only partially).
    assert file_lines[resume - 1].startswith(injected.split("\n")[-1][:20])
    # Everything after the injected part is reachable from that line.
    # The cut is mid-character-run, so the first unread snippet is a partial
    # word: reading from the line the cut landed on repeats that one line, which
    # is why the offset is the *cut* line and not the line after it.
    unread = parse_frontmatter(text)[1].strip()[len(injected) :].strip()
    assert unread
    assert unread in "\n".join(file_lines[resume - 1 :])

    # Unread headings are listed with their file lines; injected ones are not.
    listed = body.split("未注入的章节：")[1].rstrip("]")
    assert "section 3" in listed
    assert "section 0 @" not in listed
    for entry in listed.split("；"):
        heading, _, line = entry.partition(" @")
        if line.isdigit():
            assert file_lines[int(line)].strip() == f"## {heading}"


async def test_the_heading_map_says_how_many_it_did_not_list(tmp_path) -> None:
    """A bare "…" reads as "that's all" — the exact dead end the map prevents.

    The map is capped so a 40-section skill cannot flood the prompt, but a cap
    that does not announce itself tells the model the tail has no more sections.
    """

    # Enough sections that several fall past the cap *and* past the 8-name map.
    sections = "".join(f"\n## section {n}\n" + ("filler line\n" * 40) for n in range(20))
    write_skill(tmp_path / "skills", "many", "---\nname: many\ndescription: d\n---\n" + sections)
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    body = skill_body(skills[0])

    listed = body.split("未注入的章节：")[1].rstrip("]")
    entries = [entry.strip() for entry in listed.split("；") if entry.strip()]
    named = [entry for entry in entries if " @" in entry]
    assert len(named) == MAX_LISTED_HEADINGS
    # The overflow entry carries a count, and the count matches what is missing.
    overflow = [entry for entry in entries if "@" not in entry]
    assert len(overflow) == 1
    hidden = int(re.search(r"另有 (\d+) 个", overflow[0]).group(1))

    # Recount from the file: every section heading the map never names.
    injected = body.rsplit("\n\n[已截断", 1)[0]
    file_lines = Path(skills[0].path).read_text(encoding="utf-8").split("\n")
    unread = [
        line[3:].strip()
        for line in file_lines
        if line.startswith("## ") and line not in injected.split("\n")
    ]
    assert hidden == len(unread) - len(named)
    assert hidden > 0  # otherwise this test proves nothing


async def test_crlf_skill_still_yields_correct_offsets(tmp_path) -> None:
    """A CRLF file must not skew the offsets.

    `parse_frontmatter` normalises line endings while the note is handed to a
    tool that counts *file* lines, so the shift has to be measured on normalised
    text — otherwise every CRLF skill (common on Windows, and in hand-edited
    files) points the model one column of the map off.
    """

    sections = "".join(f"\r\n## s{n}\r\n" + "filler line\r\n" * 200 for n in range(6))
    text = "---\r\nname: crlf\r\ndescription: d\r\n---\r\n" + sections
    skill_dir = tmp_path / "skills" / "crlf"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_bytes(text.encode("utf-8"))
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    skill = skills[0]
    body = skill_body(skill)
    assert "\r" not in body, "CR would leak into the injected prompt"
    file_lines = Path(skill.path).read_text(encoding="utf-8").splitlines()
    resume = int(re.search(r"offset=(\d+)", body).group(1))
    assert file_lines[resume - 1] == "filler line"
    # Section headings are file lines too, and only the unread ones are listed.
    listed = body.split("未注入的章节：")[1].rstrip("]")
    assert "s2 @" in listed
    for entry in listed.split("；"):
        heading, _, line = entry.partition(" @")
        assert file_lines[int(line)] == f"## {heading}"


async def test_body_line_numbers_are_file_lines_not_body_lines(tmp_path) -> None:
    """Frontmatter must not silently shift the `offset=` hint.

    `read` counts from the top of the file; the expansion works on a body with
    the frontmatter (and the blank lines after it) stripped. Confusing the two
    hands the model an offset that lands inside the frontmatter.
    """

    text = "---\nname: shifted\ndescription: d\n---\n\n\n" + "## only\n" + ("row\n" * 3000)
    write_skill(tmp_path / "skills", "shifted", text)
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")
    skill = skills[0]
    body = skill_body(skill)
    resume = int(re.search(r"offset=(\d+)", body).group(1))
    file_lines = Path(skill.path).read_text(encoding="utf-8").split("\n")
    # Six lines of frontmatter + blanks precede the content.
    assert resume >= 6
    assert not file_lines[resume - 1].startswith("---")
    assert "row" in file_lines[resume] or file_lines[resume - 1].startswith("row")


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


async def test_a_turn_that_expands_a_skill_can_read_that_skill(tmp_path) -> None:
    """The paths the append names must actually be readable when a turn runs.

    `expand_skills` hands the model `dir="…"` and (for a capped body) a `read
    offset=N` hint. Both live outside the workspace, so without the readable-root
    wiring the agent's own instructions are the one thing its `read` tool cannot
    follow — and in a subagent (no approver) it cannot even ask.
    """

    write_skill(tmp_path / "skills", "release-notes")
    base = tmp_path / "skills" / "release-notes"
    (base / "scripts").mkdir()
    (base / "scripts" / "notes.sh").write_text("echo notes\n", encoding="utf-8")
    skills = load_skills(home=tmp_path, opencode_dir=tmp_path / "missing")

    seen: list[tuple[Path, ...]] = []

    class WatchingProvider(EchoProvider):
        """Samples the turn state at the moment the model is actually called."""

        async def stream(self, messages, tools=None, *, model=None):
            seen.append(runtime.agent._turn_readable.get(session.id, ()))
            async for event in super().stream(messages, tools, model=model):
                yield event

    provider = WatchingProvider()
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
        await runtime.prompt(session.id, "run @skill:release-notes")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        await wait_until(lambda: len(provider.calls) >= 1)

        # The skill's own dir was declared readable while the turn ran...
        assert seen, "the provider was never called"
        assert base.resolve() in seen[0]
        # ...and the declaration died with the turn, like the append it came from.
        assert runtime.agent._turn_readable == {}, "roots must not outlive the turn"
    finally:
        await runtime.stop()
