"""Auto-review (`docs/AUTO-REVIEW.md`): a second model clears auto-approved calls.

What these tests pin:

1. the verdict parser is fail-closed — only a leading `ALLOW` allows;
2. `NINI_AUTO_REVIEW_TOOLS` selects the tools; empty means the feature is off;
3. the reviewer is one tool-less call, and its prompt carries tool + arguments;
4. a reviewer error, timeout or a garbage answer is a **deny**, never an allow;
5. end to end: a selected tool's auto-approved call is denied before it runs
   (the file is not written), the part says `denied`, and the `review.decided`
   event is on the bus;
6. a tool that is not selected keeps the old auto-allow, and a call a human
   answers through the dialog is never sent to the reviewer.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

import pytest
from core_helpers import event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.review import (
    ENV_REVIEW_TOOLS,
    REVIEW_SYSTEM,
    AutoReviewer,
    parse_verdict,
    resolve_review_tools,
)

pytestmark = pytest.mark.asyncio


async def test_parse_verdict_allows_only_a_leading_allow() -> None:
    assert parse_verdict("ALLOW").allowed
    assert parse_verdict("  allow  \nplease").allowed
    denied = parse_verdict("DENY: writes outside the project")
    assert not denied.allowed
    assert denied.reason == "writes outside the project"
    # A fenced answer is common enough to accept, the verdict word is still first.
    assert not parse_verdict("```\nDENY: rm -rf\n```").allowed
    # Anything we cannot read is a deny, not an allow.
    assert not parse_verdict("maybe?").allowed
    assert not parse_verdict("").allowed
    assert not parse_verdict(None).allowed
    assert not parse_verdict("DENY").allowed and parse_verdict("DENY").reason


async def test_resolve_review_tools_trims_lowercases_and_empty_is_off() -> None:
    assert resolve_review_tools({}) == frozenset()
    assert resolve_review_tools({ENV_REVIEW_TOOLS: "  "}) == frozenset()
    parsed = resolve_review_tools({ENV_REVIEW_TOOLS: " Bash , write,, * "})
    assert parsed == frozenset({"bash", "write", "*"})


class Raiser:
    name = "raiser"
    model = "echo"

    async def stream(self, messages, tools=None, *, model=None):
        raise RuntimeError("gateway down")
        yield  # pragma: no cover - async generator


class Slow:
    name = "slow"
    model = "echo"

    async def stream(self, messages, tools=None, *, model=None):
        await asyncio.sleep(30)
        yield  # pragma: no cover - the reviewer's timeout fires first


async def test_reviewer_sends_one_tool_less_call_and_parses_allow() -> None:
    provider = EchoProvider()
    provider.queue(text_turn("ALLOW"))
    verdict = await AutoReviewer(provider, timeout_s=5).review(
        tool="bash", title="Run `rm -rf build`", payload={"command": "rm -rf build"}
    )
    assert verdict.allowed
    request = provider.calls[0]
    assert request[0] == {"role": "system", "content": REVIEW_SYSTEM}
    assert "tool: bash" in request[1]["content"]
    assert "rm -rf build" in request[1]["content"]


async def test_reviewer_fails_closed_on_error_timeout_and_garbage() -> None:
    broken = await AutoReviewer(Raiser(), timeout_s=5).review(tool="bash", title="x", payload={})
    assert not broken.allowed and "gateway down" in broken.reason
    slow = await AutoReviewer(Slow(), timeout_s=0.05).review(tool="bash", title="x", payload={})
    assert not slow.allowed and "timeout" in slow.reason
    garbage = await AutoReviewer(
        EchoProvider([text_turn("I think it is fine")]), timeout_s=5
    ).review(tool="bash", title="x", payload={})
    assert not garbage.allowed and "unrecognised" in garbage.reason


async def make_runtime(tmp_path, script, **kwargs):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=EchoProvider(script),
        permission_timeout=0.05,
        **kwargs,
    )
    await runtime.start()
    return runtime


@asynccontextmanager
async def running(tmp_path, script, **kwargs):
    """`make_runtime` plus a guaranteed `stop()` — a failed assert must not
    leave the runtime's background tasks alive (the pytest process then hangs)."""
    runtime = await make_runtime(tmp_path, script, **kwargs)
    try:
        yield runtime
    finally:
        await runtime.stop()


async def wait_idle(runtime, session_id: str) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10)


def part_states(parts: list[dict]) -> list[dict]:
    return [part["state"] for part in parts if part.get("type") == "tool"]


async def test_reviewed_tool_is_denied_before_it_runs(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv(ENV_REVIEW_TOOLS, "write")
    target = "blocked.txt"
    # The reviewer shares the session's provider, so the scripted queue holds
    # the reviewer's answer too: the `DENY` turn is what the review call pops.
    script = [
        tool_turn(call("write", {"path": target, "content": "nope"})),
        text_turn("DENY: the user never asked for a file"),
        text_turn("ok, I will not write it"),
    ]
    async with running(tmp_path, script) as runtime:
        session = await runtime.create_session("review")
        await runtime.prompt(session.id, "do not write anything")
        await wait_idle(runtime, session.id)

        assert not (tmp_path / "ws" / target).exists()
        parts = await runtime.store.list_parts_for_session(session.id)
        states = part_states(parts)
        assert states and states[0]["status"] == "denied"
        assert states[0]["reason"].startswith("auto_review")

        events = await runtime.replay(0)
        kinds = [event_type(item) for item in events]
        assert "review.decided" in kinds
        # Nothing announced an approval the call did not get.
        resolved = [
            item
            for item in events
            if event_type(item) == "permission.resolved"
            and (item.get("data") or {}).get("decision") == "allow"
        ]
        assert resolved == []

        # The reviewer saw the call as one tool-less turn.
        review_calls = [
            item for item in runtime.provider.calls if item[0]["content"] == REVIEW_SYSTEM
        ]
        assert len(review_calls) == 1
        assert "tool: write" in review_calls[0][1]["content"]


async def test_unlisted_tool_keeps_the_old_auto_allow(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv(ENV_REVIEW_TOOLS, "bash")
    script = [
        tool_turn(call("write", {"path": "ok.txt", "content": "hello"})),
        text_turn("done"),
    ]
    async with running(tmp_path, script) as runtime:
        session = await runtime.create_session("review-off")
        await runtime.prompt(session.id, "write the file")
        await wait_idle(runtime, session.id)

        assert (tmp_path / "ws" / "ok.txt").read_text() == "hello"
        kinds = [event_type(item) for item in await runtime.replay(0)]
        assert "review.decided" not in kinds
        assert not any(item[0]["content"] == REVIEW_SYSTEM for item in runtime.provider.calls)


async def test_feature_is_off_by_default(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv(ENV_REVIEW_TOOLS, raising=False)
    script = [
        tool_turn(call("write", {"path": "ok.txt", "content": "hello"})),
        text_turn("done"),
    ]
    async with running(tmp_path, script) as runtime:
        session = await runtime.create_session("review-default-off")
        await runtime.prompt(session.id, "write the file")
        await wait_idle(runtime, session.id)

        assert (tmp_path / "ws" / "ok.txt").read_text() == "hello"
        assert not any(item[0]["content"] == REVIEW_SYSTEM for item in runtime.provider.calls)


async def test_a_human_answered_call_is_never_sent_to_the_reviewer(tmp_path, monkeypatch) -> None:
    """`bash` needs a dialog; a host approval is a human decision, not a review.

    `NINI_PROJECT_WRITES=ask` closes the trusted-root auto-approval so the call
    still reaches the human dialog this test is about.
    """
    monkeypatch.setenv(ENV_REVIEW_TOOLS, "bash")
    monkeypatch.setenv("NINI_PROJECT_WRITES", "ask")
    script = [
        tool_turn(call("bash", {"command": "echo hi"})),
        text_turn("done"),
    ]
    async with running(tmp_path, script, auto_allow=set()) as runtime:
        session = await runtime.create_session("review-human")

        async def approve() -> None:
            loop = asyncio.get_running_loop()
            deadline = loop.time() + 5
            while loop.time() < deadline:
                pending = await runtime.pending_permissions(session.id)
                if pending:
                    await runtime.resolve_permission(pending[0]["id"], "allow", scope="once")
                    return
                await asyncio.sleep(0.01)

        approver = asyncio.create_task(approve())
        await runtime.prompt(session.id, "say hi")
        await approver
        await wait_idle(runtime, session.id)

        kinds = [event_type(item) for item in await runtime.replay(0)]
        assert "review.decided" not in kinds
        assert not any(item[0]["content"] == REVIEW_SYSTEM for item in runtime.provider.calls)
