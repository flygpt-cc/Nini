"""PermissionBroker: y/N/a, "always", timeouts, non-interactive and Ctrl-C.

These are the parts of the approval flow that are not observable from the CLI
surface: which source produced a decision, that ``a`` is scoped to one tool, and
that a hung or interrupted prompt can never block the turn.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from nini_cli.i18n import t
from nini_cli.permissions import (
    ALL_TOOLS,
    PARAM_PREVIEW_CHARS,
    Decision,
    PermissionBroker,
    choices,
    parameter_preview,
    permission_host_only,
    request_label,
    tool_label,
    tool_name,
    waits_for_host,
)

pytestmark = pytest.mark.asyncio

WRITE: dict[str, Any] = {
    "id": "perm_1",
    "session": "ses_1",
    "message_id": "msg_a",
    "tool": "write",
    "title": "write: a.txt",
    "payload": {"path": "a.txt", "content": "hi"},
}
BASH: dict[str, Any] = {**WRITE, "id": "perm_2", "tool": "bash", "title": "bash: ls"}


def answers(*values: str):
    remaining = list(values)
    calls: list[str] = []

    async def reader(prompt: str, timeout: float) -> str | None:
        calls.append(prompt)
        if not remaining:
            raise AssertionError(f"unexpected prompt {prompt!r}")
        return remaining.pop(0)

    reader.calls = calls  # type: ignore[attr-defined]
    return reader


@pytest.fixture
def notices() -> list[str]:
    return []


async def test_a_allows_only_the_same_tool(notices) -> None:
    reader = answers("a", "y", "n")
    broker = PermissionBroker(interactive=True, reader=reader, notice=notices.append)

    first = await broker.decide(WRITE)  # "a"
    again = await broker.decide({**WRITE, "id": "perm_9"})  # remembered, no prompt
    other = await broker.decide(BASH)  # "y"
    denied = await broker.decide({**BASH, "id": "perm_10"})  # "n"

    assert (first.decision, first.source) == ("allow", "always")
    assert (again.decision, again.source) == ("allow", "always")
    assert (other.decision, other.source) == ("allow", "you")
    assert (denied.decision, denied.source) == ("deny", "you")
    assert broker.always == {"write"}
    assert len(reader.calls) == 3  # the remembered tool never prompted again


async def test_prompt_shows_tool_and_truncated_parameters(notices) -> None:
    reader = answers("n")
    broker = PermissionBroker(interactive=True, reader=reader, notice=notices.append)
    huge = {**WRITE, "payload": {"path": "a.txt", "content": "x" * 900}}

    await broker.decide(huge)

    assert notices[0].startswith(t("cli.permission.requested", label="write"))
    preview = notices[1].strip()
    assert len(preview) <= PARAM_PREVIEW_CHARS
    assert preview.endswith("...")


async def test_non_interactive_denies_without_reading(notices) -> None:
    reader = answers()  # any read would raise
    broker = PermissionBroker(interactive=False, reader=reader, notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("deny", "auto")
    assert decision.auto and not decision.refused


async def test_allow_all_skips_the_prompt(notices) -> None:
    reader = answers()
    broker = PermissionBroker(
        interactive=True, allow_all=True, reader=reader, notice=notices.append
    )

    assert (await broker.decide(WRITE)).source == "yes"
    assert (await broker.decide(BASH)).source == "yes"


async def test_silence_times_out_to_deny(notices) -> None:
    async def silent(prompt: str, timeout: float) -> str | None:
        await asyncio.sleep(5)  # the prompt is up, nobody types
        return "y"

    broker = PermissionBroker(interactive=True, timeout=0.05, reader=silent, notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("deny", "timeout")
    assert decision.refused is False  # a timeout is not you saying no
    assert any(
        t("cli.permission.timeout", seconds="0.05", tool="write") == line for line in notices
    )


async def test_reader_timeout_is_reported_as_timeout(notices) -> None:
    """``read_line`` returns None when its own select() expires — not an empty answer."""

    async def gave_up(prompt: str, timeout: float) -> str | None:
        return None

    broker = PermissionBroker(interactive=True, timeout=5, reader=gave_up, notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("deny", "timeout")
    assert any("5s" in line for line in notices)


async def test_invalid_answer_denies(notices) -> None:
    broker = PermissionBroker(interactive=True, reader=answers("maybe"), notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("deny", "you")
    assert any(t("cli.permission.unrecognised", choice=repr("maybe")) == line for line in notices)


async def test_empty_answer_denies(notices) -> None:
    broker = PermissionBroker(interactive=True, reader=answers(""), notice=notices.append)
    assert (await broker.decide(WRITE)).decision == "deny"


async def test_ctrl_c_while_prompting_denies_and_survives(notices) -> None:
    async def blocked(prompt: str, timeout: float) -> str | None:
        await asyncio.Event().wait()  # never returns
        return "y"  # pragma: no cover

    broker = PermissionBroker(interactive=True, timeout=0, reader=blocked, notice=notices.append)
    task = asyncio.create_task(broker.decide(WRITE))
    await asyncio.sleep(0.05)
    task.cancel()

    decision = await task

    assert (decision.decision, decision.source) == ("deny", "interrupt")
    assert decision.refused is True
    assert any(t("cli.permission.interrupted", tool="write") == line for line in notices)
    assert asyncio.current_task().cancelling() == 0  # cancellation was consumed


async def test_parameter_preview_is_capped() -> None:
    preview = parameter_preview({"payload": {"content": "y" * 5000}})
    assert len(preview) == PARAM_PREVIEW_CHARS
    assert parameter_preview({"payload": {"path": "a.txt"}}) == '{"path": "a.txt"}'
    assert parameter_preview({}) == ""


async def test_decision_is_frozen() -> None:
    import dataclasses

    decision = Decision("allow", "you")
    with pytest.raises(dataclasses.FrozenInstanceError):
        decision.decision = "deny"  # type: ignore[misc]


def test_external_path_is_labelled_but_still_sent_as_its_wire_name() -> None:
    """Contract §21.1: `external_path` is a pseudo-tool, not a tool.

    The prompt must read 「工作区外路径」 — 「对 external_path 授权」 explains
    nothing — but the *wire* value has to survive untouched: it keys the `always`
    set and travels back inside `scope` grants, so a translated grant would ask
    the service to auto-approve a tool that does not exist.
    """
    request = {"tool": "external_path", "title": "use path outside workspace: /etc/x"}

    assert tool_name(request) == "external_path"
    assert tool_label(request) == "工作区外路径"
    assert request_label(request).startswith("工作区外路径")

    # Real tools are already readable and pass through both paths unchanged.
    assert tool_name({"tool": "bash"}) == "bash"
    assert tool_label({"tool": "bash"}) == "bash"
    # A missing tool never renders as an empty label.
    assert tool_label({}) == "tool"


# ---------------------------------------------------------------------------
# Contract §23: one answer may cover a whole turn / session
# ---------------------------------------------------------------------------


async def test_t_allows_this_tool_for_the_rest_of_the_turn(notices) -> None:
    broker = PermissionBroker(interactive=True, reader=answers("t"), notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("allow", "you")
    assert (decision.scope, decision.tool) == ("turn", "write")
    # `t` is a *turn* grant, not a remembered tool: the next turn asks again.
    assert broker.always == set()


async def test_uppercase_A_allows_every_tool_for_the_turn(notices) -> None:
    reader = answers("A")
    broker = PermissionBroker(interactive=True, reader=reader, notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.scope) == ("allow", "turn")
    assert decision.tool == ALL_TOOLS
    # "everything this turn" is server state, not a local per-tool memory.
    assert broker.always == set()
    assert len(reader.calls) == 1  # type: ignore[attr-defined]


async def test_the_scope_letters_are_case_sensitive(notices) -> None:
    """`a` ≠ `A` and `t` ≠ `T`: a typo must never widen a grant silently."""
    reader = answers("T", "B", "A")
    broker = PermissionBroker(interactive=True, reader=reader, notice=notices.append)

    upper_t = await broker.decide({**WRITE, "id": "perm_t"})
    upper_b = await broker.decide({**WRITE, "id": "perm_b"})
    upper_a = await broker.decide({**WRITE, "id": "perm_a"})

    assert (upper_t.decision, upper_t.source) == ("deny", "you")
    assert (upper_b.decision, upper_b.source) == ("deny", "you")
    assert (upper_a.decision, upper_a.scope, upper_a.tool) == ("allow", "turn", ALL_TOOLS)
    assert t("cli.permission.unrecognised", choice=repr("T")) in notices
    assert t("cli.permission.unrecognised", choice=repr("B")) in notices


async def test_uppercase_N_denies_without_a_grant(notices) -> None:
    broker = PermissionBroker(interactive=True, reader=answers("N"), notice=notices.append)

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("deny", "you")
    assert decision.scope == "once"  # a refusal grants nothing
    assert decision.tool is None


async def test_yes_keeps_the_once_scope(notices) -> None:
    broker = PermissionBroker(
        interactive=True, allow_all=True, reader=answers(), notice=notices.append
    )

    decision = await broker.decide(WRITE)

    assert (decision.decision, decision.source) == ("allow", "yes")
    assert decision.scope == "once" and decision.tool is None


async def test_a_remembers_the_tool_and_sends_a_session_grant(notices) -> None:
    reader = answers("a")
    broker = PermissionBroker(interactive=True, reader=reader, notice=notices.append)

    first = await broker.decide(WRITE)
    again = await broker.decide({**WRITE, "id": "perm_9"})

    assert (first.scope, first.tool) == ("session", "write")
    assert broker.always == {"write"}
    # A service that predates §23 ignores `scope`; the local memory still holds.
    assert (again.decision, again.source, again.scope) == ("allow", "always", "session")
    assert len(reader.calls) == 1  # type: ignore[attr-defined]


async def test_prompt_offers_every_scope() -> None:
    rendered = choices()
    for letter in ("[y]", "[a]", "[t]", "[A]", "[N]"):
        assert letter in rendered, rendered
    assert t("cli.permission.prompt", tool="write", choices=rendered).count(rendered) == 1


async def test_host_only_never_prompts_a_guest_role(notices) -> None:
    """T1110: a paired visitor must not get an approve prompt that can only 403."""
    reader = answers()  # any prompt would raise
    broker = PermissionBroker(
        interactive=True, reader=reader, notice=notices.append, actor_role="member"
    )

    decision = await broker.decide(WRITE, host_only=True)

    assert (decision.decision, decision.source) == ("deny", "host_only")
    assert not reader.calls
    assert notices == [t("cli.permission.hostOnly.waiting", label=request_label(WRITE))]


async def test_host_only_is_still_actionable_for_the_host_role(notices) -> None:
    reader = answers("y")
    broker = PermissionBroker(
        interactive=True, reader=reader, notice=notices.append, actor_role="host"
    )

    decision = await broker.decide(WRITE, host_only=True)

    assert (decision.decision, decision.source) == ("allow", "you")
    assert len(reader.calls) == 1


async def test_permission_host_only_reads_top_level_or_request() -> None:
    assert permission_host_only({}, {"host_only": True}) is True
    assert permission_host_only({"host_only": True}) is True
    assert permission_host_only({}, {"host_only": False}) is False
    assert permission_host_only({}, None) is False
    assert waits_for_host(True, "member") is True
    assert waits_for_host(True, "admin") is True
    assert waits_for_host(True, "host") is False
    assert waits_for_host(True, None) is False
    assert waits_for_host(False, "member") is False
