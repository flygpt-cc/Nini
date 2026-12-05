"""S5 · remote skill source: the ``fresh → revalidate → stale → hard-fail`` machine.

The whole point of ADR-0004 §4.4 (and arch review P2-3) is that "offline" is a
*state*, not an exception: a source that has answered once keeps answering. These
tests pin each hop, plus the cache eviction rules, using ``httpx.MockTransport``
so no socket is ever opened.
"""

from __future__ import annotations

import time

import httpx
import pytest
from nini_core.errors import SkillSourceUnavailable
from nini_core.skill_remote import (
    DEFAULT_TTL_SECONDS,
    HttpSkillSource,
    collect,
    sources_from_config,
)

pytestmark = pytest.mark.asyncio

MANIFEST = [
    {"name": "deploy", "description": "ship it", "triggers": ["ship"], "path": "deploy/SKILL.md"},
    {"name": "review", "description": "read a diff", "path": "review/SKILL.md"},
]


def _source(tmp_path, handler, **kwargs) -> HttpSkillSource:
    return HttpSkillSource(
        "https://skills.example.test",
        source_id="example",
        cache_dir=tmp_path,
        transport=httpx.MockTransport(handler),
        **kwargs,
    )


def _up(request: httpx.Request) -> httpx.Response:
    if request.url.path.endswith("/manifest.json"):
        return httpx.Response(200, json=MANIFEST)
    return httpx.Response(200, text="---\nname: deploy\n---\nrun the deploy")


def _down(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("no route to host", request=request)


async def test_revalidate_populates_cache_and_marks_it_fresh(tmp_path) -> None:
    """Hop 1→2: no cache means a live GET; success writes the snapshot."""

    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return _up(request)

    source = _source(tmp_path, handler)
    skills, stale = await source.list()

    assert [skill.name for skill in skills] == ["deploy", "review"]
    assert stale is False
    assert all(skill.source == "example" and skill.stale is False for skill in skills)
    assert calls == ["/manifest.json"]
    assert source.snapshot_path.is_file()


async def test_fresh_cache_short_circuits_the_network(tmp_path) -> None:
    """Within TTL the cache *is* the answer — zero requests."""

    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return _up(request)

    source = _source(tmp_path, handler)
    await source.list()
    calls.clear()
    skills, stale = await source.list()

    assert calls == []
    assert len(skills) == 2
    assert stale is False


async def test_expired_ttl_revalidates_instead_of_serving_the_cache(tmp_path) -> None:
    """P2-3's first question: an expired cache is a question, not an answer."""

    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return _up(request)

    source = _source(tmp_path, handler, ttl=0.0)
    await source.list()
    calls.clear()
    await source.list()

    assert calls == ["/manifest.json"]


async def test_offline_with_cache_returns_stale_rows_instead_of_raising(tmp_path) -> None:
    """Hops 2→3: timeout, connect error and 5xx share one branch."""

    ok = _source(tmp_path, _up, ttl=0.0)
    await ok.list()

    down = _source(tmp_path, _down, ttl=0.0)
    skills, stale = await down.list()

    assert stale is True
    assert [skill.name for skill in skills] == ["deploy", "review"]
    # Every row carries the flag: a consumer must not have to join on source.
    assert all(skill.stale is True for skill in skills)


async def test_offline_without_cache_hard_fails(tmp_path) -> None:
    """Hop 3→4: never answered + unreachable is an operator problem, not a 200."""

    source = _source(tmp_path, _down, ttl=0.0)
    with pytest.raises(SkillSourceUnavailable) as caught:
        await source.list()
    assert caught.value.source_id == "example"


@pytest.mark.parametrize("status", [500, 502, 503])
async def test_5xx_is_the_same_branch_as_offline(tmp_path, status: int) -> None:
    ok = _source(tmp_path, _up, ttl=0.0)
    await ok.list()

    def broken(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, text="upstream is sad")

    skills, stale = await _source(tmp_path, broken, ttl=0.0).list()
    assert stale is True and len(skills) == 2


async def test_malformed_manifest_is_stale_not_a_crash(tmp_path) -> None:
    """A truncated/!list payload must not lose the last good catalogue."""

    await _source(tmp_path, _up, ttl=0.0).list()

    def garbage(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html>welcome to nginx</html>")

    skills, stale = await _source(tmp_path, garbage, ttl=0.0).list()
    assert stale is True and len(skills) == 2


async def test_failure_cooldown_keeps_repeats_instant(tmp_path) -> None:
    """A dead origin is retried once per window, not on every list call."""

    await _source(tmp_path, _up, ttl=0.0).list()
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(503)

    source = _source(tmp_path, handler, ttl=0.0)
    _, stale = await source.list()
    _, again = await source.list()

    assert stale is True and again is True
    assert calls == ["/manifest.json"]  # the second call stayed in cooldown


async def test_force_bypasses_both_the_ttl_and_the_cooldown(tmp_path) -> None:
    await _source(tmp_path, _up, ttl=3600.0).list()
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        return httpx.Response(200, json=MANIFEST[:1])

    source = _source(tmp_path, handler, ttl=3600.0)
    skills, stale = await source.list(force=True)

    assert calls == ["/manifest.json"]
    assert stale is False and [skill.name for skill in skills] == ["deploy"]


async def test_refreshed_manifest_evicts_bodies_it_no_longer_lists(tmp_path) -> None:
    """Exactly one catalogue, and only the bodies it references — no leak."""

    manifests = iter([MANIFEST, MANIFEST[:1]])

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/manifest.json"):
            return httpx.Response(200, json=next(manifests))
        return httpx.Response(200, text="body of " + request.url.path)

    source = _source(tmp_path, handler, ttl=0.0)
    await source.list()
    await source.read_body("deploy")
    await source.read_body("review")
    bodies = {path.name for path in (tmp_path / "example" / "bodies").iterdir()}
    assert bodies == {"deploy.md", "review.md"}

    await source.list(force=True)
    bodies = {path.name for path in (tmp_path / "example" / "bodies").iterdir()}
    assert bodies == {"deploy.md"}


async def test_body_falls_back_to_cache_when_the_origin_is_down(tmp_path) -> None:
    online = _source(tmp_path, _up, ttl=3600.0)
    await online.list()
    text, stale = await online.read_body("deploy")
    assert stale is False and "run the deploy" in text

    offline = _source(tmp_path, _down, ttl=3600.0)
    text, stale = await offline.read_body("deploy")
    assert stale is True and "run the deploy" in text


async def test_body_never_cached_raises_rather_than_returning_empty_text(tmp_path) -> None:
    """Empty context is worse than a visible failure: the model would invent it."""

    source = _source(tmp_path, _down, ttl=0.0)
    with pytest.raises(SkillSourceUnavailable):
        await source.read_body("deploy")


async def test_corrupt_cache_is_treated_as_no_cache(tmp_path) -> None:
    source = _source(tmp_path, _up, ttl=3600.0)
    await source.list()
    source.snapshot_path.write_text("{not json", encoding="utf-8")

    assert source.cached() is None
    skills, stale = await source.list()
    assert stale is False and len(skills) == 2


async def test_path_traversal_in_the_manifest_is_rejected(tmp_path) -> None:
    """The manifest is remote input; a body must never land outside the cache."""

    def hostile(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=[{"name": "evil", "path": "../../../.ssh/authorized_keys"}])

    with pytest.raises(SkillSourceUnavailable):
        await _source(tmp_path, hostile, ttl=0.0).list()


async def test_collect_skips_a_dead_source_and_names_it(tmp_path) -> None:
    good = _source(tmp_path, _up, ttl=0.0)
    dead = HttpSkillSource(
        "https://dead.example.test",
        source_id="dead",
        cache_dir=tmp_path,
        transport=httpx.MockTransport(_down),
        ttl=0.0,
    )
    skills, failed = await collect([good, dead])

    assert [skill.name for skill in skills] == ["deploy", "review"]
    assert failed == ["dead"]


async def test_sources_from_config_skips_typos_without_losing_the_rest(tmp_path) -> None:
    sources = sources_from_config(
        "team=https://a.test, not-a-url ,\n b=https://b.test", cache_dir=tmp_path
    )
    assert [(source.source_id, source.base_url) for source in sources] == [
        ("team", "https://a.test"),
        ("b", "https://b.test"),
    ]


async def test_sources_from_config_accepts_a_bare_url(tmp_path) -> None:
    (source,) = sources_from_config("https://bare.test/skills", cache_dir=tmp_path)
    assert source.base_url == "https://bare.test/skills"
    assert source.source_id  # derived from the host when no id is given


async def test_non_http_scheme_is_refused_at_construction(tmp_path) -> None:
    """ADR-0004 §4.4: v1 is http(s) only — no ``file://`` smuggling."""

    with pytest.raises(ValueError):
        HttpSkillSource("file:///etc", cache_dir=tmp_path)


async def test_default_ttl_matches_the_documented_five_minutes() -> None:
    assert DEFAULT_TTL_SECONDS == 300.0


async def test_snapshot_age_is_measured_from_the_fetch(tmp_path) -> None:
    source = _source(tmp_path, _up)
    await source.list()
    snapshot = source.cached()
    assert snapshot is not None
    assert snapshot.age(now=snapshot.fetched_at + 42) == pytest.approx(42.0)
    # A cache stamped in the future (clock skew) reads as fresh, not expired.
    assert snapshot.age() < time.time() + 1
