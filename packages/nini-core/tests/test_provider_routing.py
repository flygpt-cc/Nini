"""Per-turn provider binding.

The runtime used to own exactly one ``Provider``; opening a session whose model
belonged to a different provider sent the request to the *default* gateway
(``503 model_not_found``). These tests pin the router that fixes it:

* two concurrent sessions on two providers never share a provider, and never
  fall through to the default instance;
* switching sessions sequentially hits the right provider each time and leaves
  the default instance untouched;
* a bare model id resolves to the provider that lists it (``default`` wins a
  tie); an unknown ref falls back to the default without raising;
* an ``Agent`` built without a router behaves exactly as before.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from core_helpers import wait_until
from nini_core import MemoryRuntime
from nini_core.agent import Agent
from nini_core.provider.echo import EchoProvider

pytestmark = pytest.mark.asyncio


class RecordingProvider(EchoProvider):
    """An echo provider that can block before streaming and tags its provider id."""

    name = "recording"

    def __init__(
        self,
        provider_id: str,
        *,
        started: asyncio.Event | None = None,
        release: asyncio.Event | None = None,
    ) -> None:
        super().__init__()
        self.provider_id = provider_id
        self._started = started
        self._release = release
        # `aclose` bookkeeping: a runtime must never close an instance a live
        # turn is streaming on, and must close each retired one exactly once.
        self.closed = False
        self.closes = 0

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001, ANN201
        if self._started is not None:
            self._started.set()
        if self._release is not None:
            await self._release.wait()
        async for event in super().stream(messages, tools, model=model):
            yield event

    async def aclose(self) -> None:
        self.closes += 1
        self.closed = True


def _transcripts(provider: EchoProvider) -> list[str]:
    """Flatten this provider's recorded calls into one searchable string."""

    return [json.dumps(call, ensure_ascii=False) for call in provider.calls]


def _saw(provider: EchoProvider, text: str) -> bool:
    return any(text in transcript for transcript in _transcripts(provider))


async def test_concurrent_sessions_are_isolated_on_their_providers(tmp_path):
    """A and B run at once; each provider sees only its own session's transcript."""

    default = EchoProvider()
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=default)
    await runtime.start()

    a_started, b_started, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    provider_a = RecordingProvider("pa", started=a_started, release=release)
    provider_b = RecordingProvider("pb", started=b_started, release=release)
    by_ref = {"pa/alpha": provider_a, "pb/beta": provider_b}
    runtime.agent.provider_router = lambda ref: by_ref.get(ref)  # noqa: SLF001

    session_a = await runtime.create_session("a", model="pa/alpha")
    session_b = await runtime.create_session("b", model="pb/beta")

    await runtime.prompt(session_a.id, "hello-a")
    await runtime.prompt(session_b.id, "hello-b")
    # Both turns must be parked inside their own provider before either finishes,
    # so a shared-instance race would be observable.
    await asyncio.wait_for(asyncio.gather(a_started.wait(), b_started.wait()), timeout=5)
    release.set()
    await wait_until(
        lambda: (
            not runtime.agent.is_running(session_a.id)
            and not runtime.agent.is_running(session_b.id)
        ),
        timeout=10,
    )

    assert _saw(provider_a, "hello-a")
    assert not _saw(provider_a, "hello-b")
    assert _saw(provider_b, "hello-b")
    assert not _saw(provider_b, "hello-a")
    # The default instance must never be used for a routed session.
    assert default.calls == []
    assert str((await runtime.get_session(session_a.id)).status) == "idle"
    assert str((await runtime.get_session(session_b.id)).status) == "idle"
    await runtime.stop()


async def test_sequential_sessions_switch_provider_without_touching_the_default(tmp_path):
    default = EchoProvider()
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=default)
    await runtime.start()

    provider_a = RecordingProvider("pa")
    provider_b = RecordingProvider("pb")
    by_ref = {"pa/alpha": provider_a, "pb/beta": provider_b}
    runtime.agent.provider_router = lambda ref: by_ref.get(ref)  # noqa: SLF001

    session_a = await runtime.create_session("a", model="pa/alpha")
    await runtime.prompt(session_a.id, "hello-a")
    await wait_until(lambda: not runtime.agent.is_running(session_a.id), timeout=10)

    session_b = await runtime.create_session("b", model="pb/beta")
    await runtime.prompt(session_b.id, "hello-b")
    await wait_until(lambda: not runtime.agent.is_running(session_b.id), timeout=10)

    assert _saw(provider_a, "hello-a")
    assert _saw(provider_b, "hello-b")
    assert default.calls == []
    # The default provider was not swapped for a turn.
    assert runtime.provider is default
    # Requirement: `info()["model"]` still reports the default after a session
    # that ran on a non-default provider.
    assert runtime.info()["model"] == "echo"
    assert str((await runtime.get_session(session_a.id)).status) == "idle"
    assert str((await runtime.get_session(session_b.id)).status) == "idle"
    await runtime.stop()


async def test_set_default_model_does_not_retarget_a_running_turn(tmp_path, monkeypatch):
    """A post-`_begin_turn` default switch must not move an already-bound turn.

    The turn binds its provider in ``_begin_turn`` (before ``set_default_model``
    can run). Switching the default while it is parked inside that provider must
    leave the running turn on the original instance — the replacement is only
    for *new* sessions.
    """

    # `set_default_model` reads the catalogue, so this test needs a real file.
    monkeypatch.setenv("NINI_HOME", str(_write_catalog(tmp_path)))
    default = EchoProvider()
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=default)
    await runtime.start()

    started, release = asyncio.Event(), asyncio.Event()
    provider_a = RecordingProvider("pa", started=started, release=release)
    runtime.agent.provider_router = lambda ref: provider_a if ref == "pa/alpha" else None  # noqa: SLF001

    session = await runtime.create_session("running", model="pa/alpha")
    await runtime.prompt(session.id, "hello-a")
    # Park the turn inside provider_a: `turn["provider"]` is now bound to it.
    await asyncio.wait_for(started.wait(), timeout=5)

    info = runtime.set_default_model("alpha/only-alpha")
    assert info["model"] == "only-alpha"
    replacement = runtime.provider
    assert replacement is not default

    release.set()
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

    # The turn streamed to the instance bound before the switch, not the new one.
    assert _saw(provider_a, "hello-a")
    assert default.calls == []
    assert getattr(replacement, "calls", []) == []
    assert str((await runtime.get_session(session.id)).status) == "idle"
    # The switch did stick for the runtime itself (new sessions see it).
    assert runtime.info()["provider_id"] == "alpha"
    await runtime.stop()


async def test_switching_the_default_does_not_close_a_running_turns_provider(tmp_path, monkeypatch):
    """The instance a live turn bound is retired, never closed, by a switch.

    A turn scheduled on the *default* provider binds ``self.provider`` in
    ``_begin_turn``; ``set_default_model`` replaces that instance. Closing the
    old one eagerly killed the in-flight stream (and every later round of the
    same turn), so the old client must stay open until the daemon shuts down.
    """

    monkeypatch.setenv("NINI_HOME", str(_write_catalog(tmp_path)))
    started, release = asyncio.Event(), asyncio.Event()
    default = RecordingProvider("pa", started=started, release=release)
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=default)
    await runtime.start()

    session = await runtime.create_session("running")  # model "echo" -> default
    await runtime.prompt(session.id, "hello-default")
    # Park the turn inside default.stream: `turn["provider"]` is `default` now.
    await asyncio.wait_for(started.wait(), timeout=5)

    runtime.set_default_model("alpha/only-alpha")

    assert runtime.provider is not default
    assert default.closed is False
    assert default in runtime._retired_providers  # noqa: SLF001 - the retirement list

    release.set()
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

    # The turn completed on the instance it bound before the switch.
    assert default.closed is False
    assert _saw(default, "hello-default")
    assert getattr(runtime.provider, "calls", []) == []
    assert str((await runtime.get_session(session.id)).status) == "idle"
    await runtime.stop()
    # Teardown is the one place that closes it.
    assert default.closes == 1


async def test_close_closes_retired_providers_once(tmp_path, monkeypatch):
    """A switch and a cache invalidation both retire; ``close`` closes each once."""

    home = _write_catalog(tmp_path)
    monkeypatch.setenv("NINI_HOME", str(home))
    original = RecordingProvider("orig")
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=original)
    await runtime.start()

    built: list[RecordingProvider] = []

    def factory(entry, model_id):  # noqa: ANN001, ANN202 - the routing seam
        provider = RecordingProvider(entry.id)
        built.append(provider)
        return provider

    runtime._provider_factory = factory  # noqa: SLF001 - the seam the router reads

    # 1) A cached foreign instance, retired by switching the default.
    cached = runtime.provider_router("only-alpha")
    assert cached is not None and cached is built[-1]
    runtime.set_default_model("alpha/only-alpha")

    # 2) Another cached instance, retired by a catalogue invalidation.
    second = runtime.provider_router("shared-model")
    assert second is not None and second is not cached and second is built[-1]
    (home / "providers.json").write_text(
        json.dumps(json.loads((home / "providers.json").read_text()), indent=2),
        encoding="utf-8",
    )
    runtime.provider_router("shared-model")  # changed stamp -> old cache retired

    assert all(provider.closes == 0 for provider in [original, *built])

    await runtime.close()

    # Each retired / cached instance is closed exactly once, even though it can
    # only be reached through one of the three slots at a time.
    assert all(provider.closes == 1 for provider in [original, *built])
    # Idempotent: `stop()` calls `close()` again after an explicit close.
    await runtime.close()
    assert all(provider.closes == 1 for provider in [original, *built])
    await runtime.stop()
    assert all(provider.closes == 1 for provider in [original, *built])


async def test_the_mid_system_message_capability_follows_the_catalogue(tmp_path, monkeypatch):
    """ADR-0010: routing and a default switch must carry the gateway's flag.

    The capability never comes from an assumption: it is read off the
    ``providers.json`` entry (``supports.mid_system_message``) every time a
    provider instance is built, so an unverified gateway stays on the old path.
    """
    monkeypatch.setenv("NINI_HOME", str(_write_catalog(tmp_path)))
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=EchoProvider())
    await runtime.start()

    verified = runtime.agent.provider_router("alpha/only-alpha")
    unverified = runtime.agent.provider_router("beta/shared-model")
    assert verified is not None and verified.mid_system_message is True
    assert unverified is not None and unverified.mid_system_message is False

    runtime.set_default_model("alpha/only-alpha")
    assert runtime.provider.mid_system_message is True, "the switch keeps the capability"
    await runtime.stop()


def _write_catalog(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    (home / "providers.json").write_text(
        json.dumps(
            {
                "default": "beta/shared-model",
                "providers": {
                    "alpha": {
                        "base_url": "http://alpha.test/v1",
                        "api_key": "k",
                        # ADR-0010: `alpha` is the "verified gateway" in this
                        # catalogue, so the factory/routing tests can assert the
                        # capability travels with the entry.
                        "supports": {"mid_system_message": True},
                        "models": [{"id": "shared-model"}, {"id": "only-alpha"}],
                    },
                    "beta": {
                        "base_url": "http://beta.test/v1",
                        "api_key": "k",
                        "models": [{"id": "shared-model"}],
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    return home


async def test_bare_model_id_picks_the_provider_that_lists_it(tmp_path, monkeypatch):
    """A bare name → a provider listing it; a tie goes to the default's provider."""

    monkeypatch.setenv("NINI_HOME", str(_write_catalog(tmp_path)))
    runtime = MemoryRuntime(workspace=tmp_path / "ws")

    shared = runtime.provider_router("shared-model")
    assert shared is not None and shared.provider_id == "beta"  # default wins the tie

    only = runtime.provider_router("only-alpha")
    assert only is not None and only.provider_id == "alpha"  # sole lister

    explicit = runtime.provider_router("alpha/other-model")
    assert explicit is not None and explicit.provider_id == "alpha"


async def test_unknown_model_falls_back_to_the_default_provider(tmp_path, monkeypatch):
    """An unresolvable ref returns None and the turn still runs on the default."""

    home = tmp_path / "home"
    home.mkdir()  # no providers.json at all
    monkeypatch.setenv("NINI_HOME", str(home))

    default = EchoProvider()
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=default)
    await runtime.start()

    assert runtime.provider_router("ghost-model") is None
    assert runtime.provider_router(None) is None
    assert runtime.provider_router("") is None

    session = await runtime.create_session("fallback", model="ghost-model")
    await runtime.prompt(session.id, "hello-default")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

    assert _saw(default, "hello-default")
    assert str((await runtime.get_session(session.id)).status) == "idle"
    await runtime.stop()


async def test_agent_without_a_router_uses_only_its_own_provider(tmp_path):
    """No router injected → exactly the pre-router behaviour (plain Agent usage)."""

    fake = EchoProvider()
    agent = Agent(
        workspace=tmp_path / "ws",
        provider=fake,
        bus=None,
        store=None,
        permissions=None,
        tools=None,
    )
    assert agent.provider_router is None

    # End-to-end: a runtime whose router is disabled must only ever call `fake`.
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=fake)
    await runtime.start()
    runtime.agent.provider_router = None  # noqa: SLF001 - the no-router path
    session = await runtime.create_session("plain", model="anything/at-all")
    await runtime.prompt(session.id, "hello-fake")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)

    assert _saw(fake, "hello-fake")
    await runtime.stop()
