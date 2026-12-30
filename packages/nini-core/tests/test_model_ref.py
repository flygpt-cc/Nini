"""Model references: what actually reaches the gateway, and failed-turn cleanup.

Two regressions live here:

* an imported session stores ``provider/model``; sending that whole string to an
  OpenAI-compatible gateway answers ``503 model_not_found``. The prefix may name
  *this* provider (``deepseek-mainland/…``) or a *different* one the user has in
  ``providers.json`` (``deepseek-oversea/…`` while the default is mainland);
* a turn that fails must leave the session ``idle`` with nothing behind that
  makes the next prompt answer ``409 session_busy``.
"""

from __future__ import annotations

import json

import httpx
import pytest
from core_helpers import event_data, event_type, wait_for_event, wait_until
from nini_core import MemoryRuntime, SqliteRuntime
from nini_core.agent import Agent
from nini_core.provider.base import ErrorEvent
from nini_core.provider.echo import EchoProvider, call, text_turn, tool_turn
from nini_core.provider.openai import OpenAICompatProvider
from nini_core.providers import normalize_model_ref

KNOWN = frozenset({"deepseek-mainland", "deepseek-oversea"})


# --------------------------------------------------------------------------- #
# normalize_model_ref — the pure rule
# --------------------------------------------------------------------------- #
def test_prefix_of_the_current_provider_is_stripped() -> None:
    assert (
        normalize_model_ref("deepseek-mainland/deepseek-flash", "deepseek-mainland", KNOWN)
        == "deepseek-flash"
    )


def test_prefix_of_another_known_provider_is_stripped() -> None:
    """The imported session names a provider that is *not* the default one."""

    assert (
        normalize_model_ref("deepseek-oversea/deepseek-flash", "deepseek-mainland", KNOWN)
        == "deepseek-flash"
    )


def test_unknown_prefix_is_kept_openrouter_style() -> None:
    """``anthropic/claude-…`` is a model id, not a provider reference."""

    assert (
        normalize_model_ref("anthropic/claude-sonnet-4", "deepseek-mainland", KNOWN)
        == "anthropic/claude-sonnet-4"
    )
    assert normalize_model_ref("openai/gpt-5", "openrouter", KNOWN) == "openai/gpt-5"


def test_plain_model_id_and_empty_inputs_are_returned_unchanged() -> None:
    assert normalize_model_ref("deepseek-flash", "deepseek-mainland", KNOWN) == "deepseek-flash"
    assert normalize_model_ref(None, "deepseek-mainland", KNOWN) is None
    assert normalize_model_ref("", "deepseek-mainland", KNOWN) == ""
    # A malformed ref must not lose characters.
    assert normalize_model_ref("/deepseek-flash", "deepseek-mainland", KNOWN) == ("/deepseek-flash")
    assert normalize_model_ref("deepseek-mainland/", "deepseek-mainland", KNOWN) == (
        "deepseek-mainland/"
    )


def test_aggregator_model_listed_by_the_current_provider_is_kept() -> None:
    """OpenRouter lists ``deepseek/deepseek-chat:free`` — that *is* the model id."""

    own = frozenset({"deepseek/deepseek-chat:free", "openai/gpt-5"})
    known = frozenset({"openrouter", "deepseek"})
    assert (
        normalize_model_ref("deepseek/deepseek-chat:free", "openrouter", known, own_models=own)
        == "deepseek/deepseek-chat:free"
    )
    # The provider's own prefix is still authoritative and strips one level.
    assert (
        normalize_model_ref(
            "openrouter/deepseek/deepseek-chat:free", "openrouter", known, own_models=own
        )
        == "deepseek/deepseek-chat:free"
    )


# --------------------------------------------------------------------------- #
# Agent: the rule is wired into the request that leaves the process
# --------------------------------------------------------------------------- #
def _write_providers(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    (home / "providers.json").write_text(
        json.dumps(
            {
                "default": "deepseek-mainland/deepseek-flash",
                "providers": {
                    "deepseek-mainland": {
                        "base_url": "http://gw.test/v1",
                        "api_key": "k",
                        "models": [{"id": "deepseek-flash"}],
                    },
                    "deepseek-oversea": {
                        "base_url": "http://oversea.test/v1",
                        "models": [{"id": "deepseek-flash"}],
                    },
                    "openrouter": {
                        "base_url": "http://or.test/v1",
                        "models": [
                            {"id": "deepseek/deepseek-chat:free"},
                            {"id": "openai/gpt-5"},
                        ],
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    return home


class RecordingGateway:
    """MockTransport that records every request body and answers one text turn."""

    def __init__(self) -> None:
        self.payloads: list[dict] = []
        self.urls: list[str] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.urls.append(str(request.url))
        self.payloads.append(json.loads(request.content.decode()))
        body = (
            'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(
            200, content=body.encode(), headers={"content-type": "text/event-stream"}
        )


async def _run_one_turn(tmp_path, monkeypatch, *, provider_id: str, session_model: str):
    monkeypatch.setenv("NINI_HOME", str(_write_providers(tmp_path)))
    gateway = RecordingGateway()
    provider = OpenAICompatProvider(
        base_url="http://gw.test/v1",
        api_key="k",
        model="deepseek-flash",
        client=httpx.AsyncClient(transport=httpx.MockTransport(gateway.handler)),
    )
    provider.provider_id = provider_id
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=provider, model="deepseek-flash")

    def factory(entry, model_id):
        """Every routed provider goes through the same mock transport."""

        routed = OpenAICompatProvider(
            base_url=entry.base_url,
            api_key=entry.api_key or "",
            model=model_id,
            client=httpx.AsyncClient(transport=httpx.MockTransport(gateway.handler)),
        )
        routed.provider_id = entry.id
        return routed

    runtime._provider_factory = factory  # noqa: SLF001 - test seam for routing
    await runtime.start()
    session = await runtime.create_session(model=session_model)
    await runtime.prompt(session.id, "hi")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
    await runtime.stop()
    return gateway, session


@pytest.mark.asyncio
async def test_request_carries_the_bare_model_id_for_a_foreign_prefix(tmp_path, monkeypatch):
    """The reported bug: session model names another provider's prefix.

    The turn is now routed to *that* provider's gateway (the old code sent the
    bare model to the default one and got ``503 model_not_found``), and the wire
    still carries only the bare model id.
    """

    gateway, _ = await _run_one_turn(
        tmp_path,
        monkeypatch,
        provider_id="deepseek-mainland",
        session_model="deepseek-oversea/deepseek-flash",
    )
    assert gateway.payloads, "the gateway was never called"
    assert gateway.payloads[0]["model"] == "deepseek-flash"
    assert "oversea.test" in gateway.urls[0]


@pytest.mark.asyncio
async def test_request_carries_the_bare_model_id_for_the_same_provider(tmp_path, monkeypatch):
    gateway, _ = await _run_one_turn(
        tmp_path,
        monkeypatch,
        provider_id="deepseek-mainland",
        session_model="deepseek-mainland/deepseek-flash",
    )
    assert gateway.payloads[0]["model"] == "deepseek-flash"
    assert "gw.test" in gateway.urls[0]


@pytest.mark.asyncio
async def test_openrouter_namespaced_model_survives_untouched(tmp_path, monkeypatch):
    gateway, _ = await _run_one_turn(
        tmp_path,
        monkeypatch,
        provider_id="openrouter",
        session_model="deepseek/deepseek-chat:free",
    )
    assert gateway.payloads[0]["model"] == "deepseek/deepseek-chat:free"


# --------------------------------------------------------------------------- #
# A failed turn leaves nothing behind
# --------------------------------------------------------------------------- #
async def _make_runtime(tmp_path, script, provider=None, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider or EchoProvider(script),
        **kwargs,
    )
    await runtime.start()
    return runtime


class _FailingProvider:
    name = "failing"
    provider_id = "deepseek-mainland"
    model = "deepseek-oversea/deepseek-flash"

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001, ANN201
        yield ErrorEvent(code="http_503", message="503 model_not_found")


@pytest.mark.asyncio
async def test_failed_turn_is_idle_and_promptable_again(tmp_path, monkeypatch):
    # The diagnostic line names the model as it went on the wire, which needs the
    # catalogue: without `providers.json` the foreign prefix is (correctly) left
    # alone.  Pin the catalogue instead of inheriting the machine's ~/.nini.
    monkeypatch.setenv("NINI_HOME", str(_write_providers(tmp_path)))
    runtime = await _make_runtime(tmp_path, [], provider=_FailingProvider())
    # This test pins failed-turn cleanup/diagnosis of an explicitly injected
    # provider; routing a foreign ref would build a live provider and dial the
    # network. Behaviour without a router is still a supported path (bare Agent).
    runtime.agent.provider_router = None  # noqa: SLF001 - see comment above
    session = await runtime.create_session(model="deepseek-oversea/deepseek-flash")
    await runtime.prompt(session.id, "hello")

    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
    assert str((await runtime.get_session(session.id)).status) == "idle"

    events = [item for item in await runtime.replay(0)]
    errors = [event_data(item) for item in events if event_type(item) == "error"]
    assert errors, "a failed turn must publish an error event"
    assert errors[-1]["code"] == "http_503"
    # Diagnosis: the event says which provider/model was being used.
    assert errors[-1]["provider_id"] == "deepseek-mainland"
    assert errors[-1]["model"] == "deepseek-flash"

    completed = [event_data(item) for item in events if event_type(item) == "message.completed"]
    assert completed and completed[-1].get("error") == "http_503"
    assert completed[-1].get("aborted") is None

    # The next prompt must not be answered with 409 session_busy.
    runtime.provider = EchoProvider([text_turn("recovered")])
    runtime.agent.provider = runtime.provider
    await runtime.prompt(session.id, "again")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
    messages = await runtime.list_messages(session.id)
    assert any(m.role == "user" for m in messages)
    await runtime.stop()


@pytest.mark.asyncio
async def test_abort_settles_a_pending_permission_and_allows_the_next_turn(tmp_path):
    # `bash` needs approval; nobody answers it, abort must clean the row up.
    runtime = await _make_runtime(
        tmp_path, [tool_turn(call("bash", {"command": "sleep 5"})), text_turn("never")]
    )
    runtime.agent.project_writes_auto = False  # pin the dialog path (trusted roots off)
    session = await runtime.create_session()
    await runtime.prompt(session.id, "run it")
    await wait_for_event(runtime, "permission.requested", timeout=10)

    pending = await runtime.pending_permissions(session.id)
    assert len(pending) == 1
    await runtime.abort(session.id)

    assert await runtime.pending_permissions(session.id) == []
    assert str((await runtime.get_session(session.id)).status) == "idle"
    events = await runtime.replay(0)
    resolved = [event_data(item) for item in events if event_type(item) == "permission.resolved"]
    assert resolved[-1]["decision"] == "deny"
    assert resolved[-1]["by"] == "system"

    runtime.provider = EchoProvider([text_turn("second")])
    runtime.agent.provider = runtime.provider
    await runtime.prompt(session.id, "second")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10)
    await runtime.stop()


@pytest.mark.asyncio
async def test_force_idle_resets_a_stuck_row_but_refuses_a_live_turn(tmp_path):
    runtime = await _make_runtime(tmp_path, [text_turn("slow", chunk_size=1)])
    runtime.provider.delay = 0.02  # type: ignore[attr-defined]
    session = await runtime.create_session()
    await runtime.prompt(session.id, "talk")

    with pytest.raises(Exception) as busy:
        await runtime.force_idle(session.id)
    assert getattr(busy.value, "code", None) == "session_busy"
    assert runtime.agent.is_running(session.id)

    await runtime.abort(session.id)
    await runtime.store.update_session(session.id, status="running", updated_at="2026-01-01")
    result = await runtime.force_idle(session.id)
    assert result["reset"] is True
    assert str((await runtime.get_session(session.id)).status) == "idle"
    await runtime.stop()


def test_agent_wire_model_keeps_openrouter_refs(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_HOME", str(_write_providers(tmp_path)))
    provider = OpenAICompatProvider(base_url="http://or.test/v1", api_key="k")
    provider.provider_id = "openrouter"
    agent = Agent(
        workspace=tmp_path / "ws",
        provider=provider,
        bus=None,
        store=None,
        permissions=None,
        tools=None,
    )
    assert agent.wire_model("deepseek/deepseek-chat:free") == "deepseek/deepseek-chat:free"
    assert agent.wire_model("openrouter/openai/gpt-5") == "openai/gpt-5"
    assert agent.wire_model("deepseek-flash") == "deepseek-flash"


def test_stub_echo_model_falls_back_to_the_configured_default(tmp_path, monkeypatch):
    """A session that stored `echo` (no provider yet) must not send `echo` on the wire."""
    monkeypatch.setenv("NINI_HOME", str(_write_providers(tmp_path)))
    provider = OpenAICompatProvider(base_url="http://or.test/v1", api_key="k")
    provider.provider_id = "openrouter"
    agent = Agent(
        workspace=tmp_path / "ws",
        provider=provider,
        bus=None,
        store=None,
        permissions=None,
        tools=None,
    )
    agent.model = "deepseek-v4-pro"
    assert agent.wire_model_for("echo") == "deepseek-v4-pro"
    assert agent.wire_model_for("default") == "deepseek-v4-pro"
    assert agent.wire_model_for("") == "deepseek-v4-pro"
    assert agent.wire_model_for(None) == "deepseek-v4-pro"
    # An explicit model still wins.
    assert agent.wire_model_for("deepseek-flash") == "deepseek-flash"
