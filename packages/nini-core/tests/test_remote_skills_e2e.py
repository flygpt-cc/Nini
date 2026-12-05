"""S5 end-to-end: remote skills must be *usable*, not merely listable.

The listing state machine is covered in ``test_skill_remote.py``. What matters
here is the seam that is easy to get wrong: ``@skill:`` expansion is a
synchronous file read, while a remote body lives behind HTTP. If the two are not
joined up, `/api/skills` advertises skills that make every prompt fail.
"""

from __future__ import annotations

import httpx
import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.errors import SkillNotFound
from nini_core.skill_remote import HttpSkillSource
from tests.test_skills import write_skill

pytestmark = pytest.mark.asyncio

MANIFEST = [
    {"name": "deploy", "description": "ship it", "triggers": [], "path": "deploy/SKILL.md"},
    {"name": "release-notes", "description": "remote copy", "path": "release-notes/SKILL.md"},
]

BODIES = {
    "/deploy/SKILL.md": "---\nname: deploy\n---\nRemote deploy: tag first, then push.",
    "/release-notes/SKILL.md": "---\nname: release-notes\n---\nREMOTE COPY, must lose.",
}


def _handler(request: httpx.Request) -> httpx.Response:
    if request.url.path.endswith("/manifest.json"):
        return httpx.Response(200, json=MANIFEST)
    body = BODIES.get(request.url.path)
    if body is None:
        return httpx.Response(404)
    return httpx.Response(200, text=body)


def _dead(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("no route to host", request=request)


def _source(tmp_path, handler=_handler, **kwargs) -> HttpSkillSource:
    return HttpSkillSource(
        "https://skills.example.test",
        source_id="example",
        cache_dir=tmp_path / "cache",
        transport=httpx.MockTransport(handler),
        **kwargs,
    )


@pytest.fixture(autouse=True)
def _no_opencode_import(monkeypatch, tmp_path):
    """Pin the import source: without this the machine's own skills leak in.

    ``load_skills`` falls back to ``~/.config/opencode/skills``, so a developer
    box with a populated catalogue would make every assertion here machine
    dependent (``ai-daily-digest`` and friends). ``NINI_OPENCODE_SKILLS`` is the
    documented override.
    """

    monkeypatch.setenv("NINI_OPENCODE_SKILLS", str(tmp_path / "opencode-empty"))


def _runtime(tmp_path, provider, **kwargs) -> SqliteRuntime:
    return SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow={"bash"},
        skills_home=tmp_path / "home",
        **kwargs,
    )


# ------------------------------------------------------------- merging order
async def test_remote_entries_merge_in_but_lose_to_a_local_copy(tmp_path) -> None:
    """`.nini` > remote: a local SKILL.md is the user's explicit override."""

    write_skill(tmp_path / "home" / "skills", "release-notes")
    runtime = _runtime(tmp_path, EchoProvider(), skill_sources=[_source(tmp_path)])
    try:
        skills = await runtime.refresh_skills()
        by_name = {skill.name: skill for skill in skills}
        assert set(by_name) == {"deploy", "release-notes"}
        assert by_name["deploy"].source == "example"
        assert by_name["release-notes"].source == "nini"
        assert "REMOTE COPY" not in by_name["release-notes"].description
    finally:
        await runtime.stop()


async def test_a_dead_remote_does_not_blank_the_local_catalogue(tmp_path) -> None:
    """One broken catalogue must not cost the user their working skills."""

    write_skill(tmp_path / "home" / "skills", "release-notes")
    runtime = _runtime(tmp_path, EchoProvider(), skill_sources=[_source(tmp_path, _dead)])
    try:
        skills = await runtime.refresh_skills()
        assert [skill.name for skill in skills] == ["release-notes"]
        # And the operator can see *which* remote is dark.
        assert runtime.skills_unavailable == ["example"]
        assert runtime.skills_stale is False
    finally:
        await runtime.stop()


async def test_an_offline_remote_keeps_reporting_its_cached_rows_as_stale(tmp_path) -> None:
    """/api/skills must say "3 hours old", not present the cache as live."""

    online = _runtime(tmp_path, EchoProvider(), skill_sources=[_source(tmp_path)])
    try:
        await online.refresh_skills()
        assert online.skills_stale is False
    finally:
        await online.stop()

    offline = _runtime(tmp_path, EchoProvider(), skill_sources=[_source(tmp_path, _dead, ttl=0.0)])
    try:
        skills = await offline.refresh_skills()
        assert {skill.name for skill in skills} == {"deploy", "release-notes"}
        assert offline.skills_stale is True
        assert all(skill.stale for skill in skills)
        assert offline.skills_unavailable == []
    finally:
        await offline.stop()


async def test_reload_skills_does_not_drop_the_remote_catalogue(tmp_path) -> None:
    """`reload_skills` is the "I installed a SKILL.md" path — not a cache flush."""

    runtime = _runtime(tmp_path, EchoProvider(), skill_sources=[_source(tmp_path)])
    try:
        await runtime.refresh_skills()
        # A distinct frontmatter name: `write_skill`'s default body is the
        # `release-notes` fixture, and the skill's name comes from frontmatter,
        # not the directory.
        write_skill(
            tmp_path / "home" / "skills",
            "local-note",
            "---\nname: local-note\ndescription: a local one\n---\nlocal body\n",
        )
        skills = runtime.reload_skills()
        by_name = {skill.name: skill for skill in skills}
        assert set(by_name) == {"deploy", "release-notes", "local-note"}
        assert by_name["deploy"].source == "example"
    finally:
        await runtime.stop()


# ------------------------------------------------------------------ expansion
async def test_prompt_expands_a_remote_skill_body(tmp_path) -> None:
    """The whole point: a remote skill actually reaches the model."""

    provider = EchoProvider()
    runtime = _runtime(tmp_path, provider, skill_sources=[_source(tmp_path)])
    await runtime.start()
    try:
        await runtime.refresh_skills()
        session = await runtime.create_session("remote")
        await runtime.prompt(session.id, "please @skill:deploy now")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        await wait_until(lambda: len(provider.calls) >= 1)
        assert "Remote deploy: tag first, then push." in provider.calls[0][0]["content"]
    finally:
        await runtime.stop()


async def test_a_remote_skill_with_no_reachable_body_fails_loudly(tmp_path) -> None:
    """Better a 400 than a turn that silently runs without the skill it named.

    The manifest still lists ``deploy`` but every body request 404s and nothing
    was ever cached. Listing it as available while ``@skill:`` quietly no-ops
    would be the worst of both worlds, so the prompt fails by name instead.
    """

    def no_bodies(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/manifest.json"):
            return httpx.Response(200, json=MANIFEST)
        return httpx.Response(404)

    runtime = _runtime(
        tmp_path, EchoProvider(), skill_sources=[_source(tmp_path, no_bodies, ttl=0.0)]
    )
    await runtime.start()
    try:
        assert "deploy" in {skill.name for skill in await runtime.refresh_skills()}
        session = await runtime.create_session("broken")
        with pytest.raises(SkillNotFound):
            await runtime.prompt(session.id, "run @skill:deploy")
    finally:
        await runtime.stop()
