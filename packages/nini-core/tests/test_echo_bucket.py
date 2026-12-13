"""T812: the virtual echo bucket and the nini model picker (core semantics).

Echo is a *storage-only* fallback: a session whose `agent` is the reserved
`"echo"` id stores user messages and settles each turn with
`turn.finished{reason:"echo"}` — it never constructs a provider, never writes an
assistant row and never records usage. `engine` is the wire field that tells it
apart from the built-in nini engine (both surface `agent: null`).

Project and agent are independent (T812): `engine="nini"` may be filed in the
echo bucket (guest may chat but may not pick a project), and that session must
still run on the model it selected.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from core_helpers import wait_for_event, wait_until
from nini_core import MemoryRuntime
from nini_core.provider.echo import EchoProvider


def _runtime(tmp_path: Path, provider: EchoProvider | None = None) -> MemoryRuntime:
    return MemoryRuntime(
        workspace=tmp_path / "ws",
        identity_home=tmp_path / "home",
        provider=provider or EchoProvider(),
        model="echo",
    )


def test_echo_session_stores_and_settles_without_a_provider_call(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)

    async def scenario() -> None:
        session = await runtime.create_session(title="note", agent="echo")
        assert session.agent is None  # masked on the wire
        assert session.model is None
        assert session.engine == "echo"
        assert session.project_id is None  # echo project masked on the wire
        # ...but the data layer really is the echo bucket.
        row = await runtime.store.get_session(session.id)
        assert row["project_id"] == "echo"
        assert row["agent"] == "echo"

        message_id = await runtime.prompt(session.id, "remember this")
        assert message_id.startswith("msg_")
        assert runtime.provider.calls == []  # no model call, ever
        messages = await runtime.list_messages(session.id)
        assert [message.role for message in messages] == ["user"]
        # No assistant row was written at all.
        assert not any(message.role == "assistant" for message in messages)
        finished = [e for e in await runtime.replay(0) if e["type"] == "turn.finished"]
        assert finished and finished[-1]["data"]["reason"] == "echo", finished

    asyncio.run(scenario())


def test_echo_session_refuses_a_loop(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)

    async def scenario() -> None:
        session = await runtime.create_session(title="note", agent="echo")
        try:
            await runtime.start_loop(session.id, "goal", acknowledged=True)
        except Exception as exc:  # noqa: BLE001 - asserting on the typed code
            assert getattr(exc, "code", None) == "echo_session", exc
        else:  # pragma: no cover - the loop must never start
            raise AssertionError("a loop started on an echo session")
        assert runtime.provider.calls == []

    asyncio.run(scenario())


def test_nini_in_the_echo_project_still_runs_on_a_model(tmp_path: Path) -> None:
    """The two axes are independent: no project right, full agent right."""
    runtime = _runtime(tmp_path)

    async def scenario() -> None:
        session = await runtime.create_session(title="chat", project_marker="echo")
        assert session.engine == "nini"
        assert session.agent is None
        assert session.project_id is None
        row = await runtime.store.get_session(session.id)
        assert row["project_id"] == "echo"
        assert row["cwd"] == str(tmp_path / "home" / "echo")

        await runtime.prompt(session.id, "hello")
        await wait_for_event(runtime, "turn.finished")
        await wait_until(lambda: len(runtime.provider.calls) == 1)
        messages = await runtime.list_messages(session.id)
        assert any(message.role == "assistant" for message in messages)

    asyncio.run(scenario())


def test_binding_an_echo_session_to_nini_makes_it_runnable(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)

    async def scenario() -> None:
        session = await runtime.create_session(title="note", agent="echo")
        await runtime.prompt(session.id, "stored")
        assert runtime.provider.calls == []

        rebound = await runtime.bind_session_agent(session.id, None)
        assert rebound.engine == "nini"
        assert rebound.agent is None
        # T854: the session object is the wire shape, so the reserved demo model
        # is masked here; the stored binding is untouched and the next prompt
        # still runs on it.
        assert rebound.model is None
        assert (await runtime.store.get_session(session.id))["model"] == "echo"

        await runtime.prompt(session.id, "now run")
        await wait_until(lambda: len(runtime.provider.calls) == 1)
        messages = await runtime.list_messages(session.id)
        assert [message.role for message in messages] == ["user", "user", "assistant"]

    asyncio.run(scenario())
