"""Prompt engineering: layered prompt, model variants, tool contracts and hints.

Covers docs/PROMPT.md end to end:

* the sectioned base prompt and its token budget;
* model-family profile detection + per-profile variants (unknown -> default);
* dynamic tool guidance (only registered tools appear, no placeholders);
* the cache-safe environment block (cwd changes next turn, frozen inside a turn);
* explicit ``system_prompt`` keeping full control;
* per-session model routing selecting the profile;
* ``prompt_version``/metadata in ``runtime.info()`` without leaking prompt text;
* every built-in tool description ≤400 chars with output/failure contract;
* structured failure hints (ToolResult, tool part state, transcript, event);
* the compaction prompt (nine sections + six preservation rules) + ``COMPACTION_PROMPT_VERSION``.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.agent import DEFAULT_SYSTEM_PROMPT
from nini_core.autocompact import COMPACTION_PROMPT_VERSION, SUMMARY_SYSTEM
from nini_core.prompts import (
    BASE_PROMPT,
    PROFILES,
    PROMPT_VERSION,
    build_base_prompt,
    render_environment,
    render_tool_guidance,
    resolve_profile,
)
from nini_core.tokens import tokens_est_hi
from nini_core.tools import ToolContext, default_registry, default_tools
from nini_core.tools.base import ERROR_HINTS, error_hint

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "note"}


def _ws(tmp_path: Path) -> Path:
    workspace = tmp_path / "ws"
    workspace.mkdir(exist_ok=True)
    return workspace


async def _runtime(
    tmp_path: Path,
    *,
    provider: EchoProvider | None = None,
    name: str = "nini.db",
    workspace: Path | None = None,
    **kwargs: object,
) -> tuple[SqliteRuntime, EchoProvider]:
    provider = provider or EchoProvider()
    ws = workspace or _ws(tmp_path)
    ws.mkdir(parents=True, exist_ok=True)
    runtime = SqliteRuntime(
        tmp_path / name,
        workspace=ws,
        provider=provider,
        auto_allow=AUTO_ALL,
        **kwargs,
    )
    await runtime.start()
    return runtime, provider


async def _prompt(runtime: SqliteRuntime, session_id: str, text: str = "hi") -> None:
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10.0)


def _system(messages: list[dict]) -> str:
    assert messages[0]["role"] == "system"
    return str(messages[0]["content"])


# -- base prompt ----------------------------------------------------------
def test_base_prompt_is_sectioned_and_within_budget() -> None:
    assert DEFAULT_SYSTEM_PROMPT == BASE_PROMPT
    for heading in (
        "# Role and workspace",
        "# Harness and tools",
        "# Communication",
        "# Working in codebases",
        "# Safety and autonomy",
        "# Delegation",
    ):
        assert heading in BASE_PROMPT, heading
    # Required guidance is present, and there are no unreplaced placeholders.
    for phrase in (
        "You are Nini",
        "workspace directory",
        "Prefer dedicated tools over shell",
        "Batch independent tool calls",
        "Lead with the outcome",
        "workspace-relative paths",
        "Match nearby style",
        "Investigate before changing",
        "Never reset, discard or overwrite edits you did not make",
        "Do not spawn subagents unless the user, AGENTS.md or a skill asks",
    ):
        assert phrase in BASE_PROMPT, phrase
    assert "${" not in BASE_PROMPT
    for profile in PROFILES:
        prompt = build_base_prompt(profile)
        assert "${" not in prompt
        assert tokens_est_hi(prompt) <= 600, (profile, tokens_est_hi(prompt))


# -- model profiles / variants -------------------------------------------
@pytest.mark.parametrize(
    ("model", "expected"),
    [
        ("anthropic/claude-sonnet-4", "anthropic"),
        ("CLAUDE-3-OPUS#thinking", "anthropic"),
        ("openrouter/openai/gpt-5", "gpt"),
        ("gpt-4o-mini", "gpt"),
        ("o3-mini", "gpt"),
        ("openrouter/google/gemini-2.5-pro", "gemini"),
        ("deepseek-mainland/deepseek-flash", "deepseek"),
        ("siliconflow/Qwen/Qwen3-235B-A22B", "qwen"),
        ("moonshot/kimi-k2", "kimi"),
        ("unknown-vendor/mystery-model", "default"),
        ("", "default"),
        (None, "default"),
    ],
)
def test_resolve_profile_is_robust_and_falls_back_to_default(
    model: str | None, expected: str
) -> None:
    assert resolve_profile(model) == expected


def test_profile_variants_differ_and_unknown_falls_back() -> None:
    default = build_base_prompt("default")
    anthropic = build_base_prompt("anthropic")
    gpt = build_base_prompt("gpt")
    assert default == BASE_PROMPT
    assert anthropic != default and "Anthropic" in anthropic
    assert gpt != default and "GPT" in gpt
    assert anthropic != gpt
    assert build_base_prompt("not-a-profile") == default
    assert build_base_prompt(None) == default


# -- tool guidance --------------------------------------------------------
def test_tool_guidance_updates_when_a_tool_is_missing() -> None:
    guidance = render_tool_guidance(["read", "glob"])
    assert "- `read`:" in guidance
    assert "- `glob`:" in guidance
    assert "`bash`" not in guidance
    assert "`question`" not in guidance
    assert "${" not in guidance
    assert render_tool_guidance([]) == ""
    # Every built-in tool has guidance, so the default registry renders all.
    names = [tool.name for tool in default_tools()]
    full = render_tool_guidance(names)
    for name in names:
        assert f"- `{name}`:" in full, name


@pytest.mark.asyncio
async def test_runtime_tool_guidance_reflects_the_registered_tools(tmp_path: Path) -> None:
    runtime, provider = await _runtime(tmp_path)
    try:
        session = await runtime.create_session("guides")
        await _prompt(runtime, session.id)
        system = _system(provider.calls[-1])
        assert "# Tool guidance" in system
        assert "- `question`:" in system
        assert "# Environment" in system

        # Remove a tool before the next turn: its guidance line disappears.
        removed = runtime.tools.unregister("question")
        assert removed is not None
        await _prompt(runtime, session.id, "again")
        second = _system(provider.calls[-1])
        assert "- `question`:" not in second
        assert "- `read`:" in second
        assert "- `glob`:" in second
    finally:
        await runtime.stop()


# -- environment block ----------------------------------------------------
def test_environment_block_is_byte_stable_and_has_no_clock() -> None:
    first = render_environment(workspace="/a/ws", cwd="/a/ws/sub", platform="linux")
    second = render_environment(workspace="/a/ws", cwd="/a/ws/sub", platform="linux")
    assert first == second
    assert "- workspace: /a/ws" in first
    assert "- cwd: /a/ws/sub" in first
    assert "- platform: linux" in first
    assert "2026-" not in first


@pytest.mark.asyncio
async def test_environment_cwd_changes_next_turn_and_is_frozen_inside_a_turn(
    tmp_path: Path,
) -> None:
    workspace = _ws(tmp_path)
    project = tmp_path / "project"
    project.mkdir()
    sub = project / "sub"
    sub.mkdir()
    provider = EchoProvider(
        [
            tool_turn(call("glob", {"pattern": "*"})),
            text_turn("done"),
        ]
    )
    runtime, provider = await _runtime(tmp_path, provider=provider, workspace=workspace)
    try:
        await runtime.register_workspace(project)
        session = await runtime.create_session("env", cwd=str(project))
        await _prompt(runtime, session.id, "list")

        assert len(provider.calls) == 2
        first = _system(provider.calls[0])
        second = _system(provider.calls[1])
        assert first == second, "system prompt must be byte-stable inside a turn"
        assert f"- workspace: {workspace.resolve()}" in first
        assert f"- cwd: {project.resolve()}" in first
        assert f"- platform: {sys.platform}" in first

        # Moving the session cwd takes effect on the next turn only.
        await runtime.update_session(session.id, cwd=str(sub))
        await _prompt(runtime, session.id, "moved")
        moved = _system(provider.calls[-1])
        assert f"- cwd: {sub.resolve()}" in moved
        assert f"- cwd: {project.resolve()}\n" not in moved
        assert f"- workspace: {workspace.resolve()}" in moved
    finally:
        await runtime.stop()


# -- explicit system_prompt keeps full control ---------------------------
@pytest.mark.asyncio
async def test_explicit_system_prompt_gets_no_auto_layers(tmp_path: Path) -> None:
    runtime, provider = await _runtime(tmp_path, system_prompt="CUSTOM-ONLY")
    try:
        assert runtime.agent.system_prompt == "CUSTOM-ONLY"
        session = await runtime.create_session("custom")
        await _prompt(runtime, session.id)
        system = _system(provider.calls[-1])
        assert system == "CUSTOM-ONLY"
        assert "# Tool guidance" not in system
        assert "# Environment" not in system
        assert "You are Nini" not in system
        info = runtime.info()["prompt"]
        assert info["prompt_version"] == PROMPT_VERSION
        assert info["auto"] is False
        assert "CUSTOM-ONLY" not in json.dumps(info)
    finally:
        await runtime.stop()


# -- per-session model/profile -------------------------------------------
@pytest.mark.asyncio
async def test_per_session_and_switched_model_selects_the_profile(tmp_path: Path) -> None:
    default = EchoProvider(model="unknown-default")
    anthropic_provider = EchoProvider(model="claude-sonnet-4")
    gpt_provider = EchoProvider(model="gpt-5")
    providers = {
        "anthropic/claude-sonnet-4": anthropic_provider,
        "openai/gpt-5": gpt_provider,
    }
    ws = _ws(tmp_path)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=ws,
        provider=default,
        auto_allow=AUTO_ALL,
    )
    runtime.agent.provider_router = lambda ref: providers.get(str(ref))
    await runtime.start()
    try:
        session_a = await runtime.create_session("a", model="anthropic/claude-sonnet-4")
        session_b = await runtime.create_session("b", model="openai/gpt-5")

        await _prompt(runtime, session_a.id)
        assert "# Model notes (Anthropic)" in _system(anthropic_provider.calls[-1])
        assert "# Model notes (GPT)" not in _system(anthropic_provider.calls[-1])
        assert runtime.info()["prompt"]["profile"] == "anthropic"
        assert default.calls == []

        await _prompt(runtime, session_b.id)
        assert "# Model notes (GPT)" in _system(gpt_provider.calls[-1])
        assert "# Model notes (Anthropic)" not in _system(gpt_provider.calls[-1])
        assert runtime.info()["prompt"]["profile"] == "gpt"
        assert default.calls == []

        # Switching the session's stored model selects the other profile on
        # the next turn.
        await runtime.store.update_session(session_a.id, model="openai/gpt-5")
        await _prompt(runtime, session_a.id, "switched")
        switched = _system(gpt_provider.calls[-1])
        assert "# Model notes (GPT)" in switched
        assert "# Model notes (Anthropic)" not in switched
        assert runtime.info()["prompt"]["profile"] == "gpt"
    finally:
        await runtime.stop()


# -- prompt metadata / version -------------------------------------------
@pytest.mark.asyncio
async def test_runtime_info_exposes_prompt_metadata_without_prompt_text(tmp_path: Path) -> None:
    runtime, _provider = await _runtime(tmp_path)
    try:
        info = runtime.info()["prompt"]
        assert info["prompt_version"] == PROMPT_VERSION
        assert isinstance(info["prompt_version"], int)
        assert info["profile"] == "default"
        assert info["base_chars"] == len(build_base_prompt("default"))
        assert info["tool_guidance_chars"] > 0
        assert info["environment_chars"] > 0
        assert info["compaction_prompt_version"] == COMPACTION_PROMPT_VERSION
        assert info["auto"] is True
        serialized = json.dumps(info, ensure_ascii=False)
        assert "You are Nini" not in serialized
        assert "# Tool guidance" not in serialized
    finally:
        await runtime.stop()


# -- tool descriptions ----------------------------------------------------
def test_builtin_tool_descriptions_are_bounded_and_state_output_contract() -> None:
    registry = default_registry()
    names = registry.names
    assert len(names) == len(default_tools())
    for spec in registry.specs():
        function = spec["function"]
        description = str(function["description"])
        assert len(description) <= 400, (function["name"], len(description))
        assert "Output:" in description, function["name"]
        assert "Fails" in description, function["name"]
    for tool in default_tools():
        assert len(tool.description) <= 400, (tool.name, len(tool.description))
        assert "Output:" in tool.description, tool.name


# -- error hints ----------------------------------------------------------
def test_error_hint_covers_the_common_codes() -> None:
    for code in (
        "path_escape",
        "not_found",
        "bad_arguments",
        "binary_file",
        "timeout",
        "ambiguous_match",
        "is_directory",
        "bad_pattern",
        "exit_code",
    ):
        assert code in ERROR_HINTS
        hint = error_hint(code)
        assert hint and len(hint) > 10, code
    assert error_hint("no-such-code") is None


@pytest.mark.asyncio
async def test_tool_failures_carry_actionable_hints(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    (workspace / "a.txt").write_text("x x x", encoding="utf-8")
    (workspace / "bin.dat").write_bytes(b"\x00\x01")
    (workspace / "dir").mkdir()
    registry = default_registry()

    def ctx() -> ToolContext:
        return ToolContext(workspace=workspace, bash_timeout=5.0)

    cases = [
        ("read", {"path": "../outside.txt"}),
        ("read", {}),
        ("read", {"path": "bin.dat"}),
        ("read", {"path": "dir"}),
        ("edit", {"path": "a.txt", "old_string": "zzz", "new_string": "y"}),
        ("edit", {"path": "a.txt", "old_string": "x", "new_string": "y"}),
        ("grep", {"pattern": "["}),
        ("bash", {"command": "exit 3"}),
        ("bash", {"command": "sleep 2", "timeout_s": 0.05}),
    ]
    for name, args in cases:
        result = await registry.execute(name, args, ctx())
        assert result.ok is False, (name, args)
        assert result.hint, (name, args, result.code)
        assert "hint" in result.to_dict()

    unknown = await registry.execute("nope", {}, ctx())
    assert unknown.hint and unknown.code == "unknown_tool"


@pytest.mark.asyncio
async def test_tool_hint_reaches_part_state_event_and_transcript(tmp_path: Path) -> None:
    provider = EchoProvider(
        [
            tool_turn(call("read", {"path": "missing.txt"})),
            text_turn("done"),
        ]
    )
    runtime, provider = await _runtime(tmp_path, provider=provider)
    try:
        session = await runtime.create_session("hint")
        await _prompt(runtime, session.id, "read missing")
        assert len(provider.calls) == 2

        # The model sees the hint right after the error in the tool message.
        tool_messages = [
            message
            for message in provider.calls[1]
            if message.get("role") == "tool" and message.get("tool_call_id")
        ]
        assert tool_messages
        content = str(tool_messages[-1].get("content") or "")
        assert "path does not exist" in content
        assert "\nHint: " in content
        assert "glob" in content

        events = await runtime.replay(0)
        results = [event_data(item) for item in events if event_type(item) == "tool.result"]
        assert results and results[-1]["status"] == "error"
        assert results[-1].get("hint")

        stored = await runtime.list_messages(session.id)
        assistant = next(message for message in stored if str(message.role) == "assistant")
        parts = await runtime.list_parts(assistant.id)
        tool_parts = [part for part in parts if getattr(part, "type", None) == "tool"]
        assert tool_parts
        state = tool_parts[-1].state or {}
        assert state.get("error")
        assert state.get("hint")
    finally:
        await runtime.stop()


# -- failed-call output ---------------------------------------------------
@pytest.mark.asyncio
async def test_failed_tool_output_reaches_the_model(tmp_path: Path) -> None:
    """A failing call keeps what it printed: `exit code 1` alone gave the model
    nothing to act on (the hint said "read the output", the output was dropped).
    Wire shape: `error\nOutput:\n<output>\nHint: <hint>`.
    """
    provider = EchoProvider(
        [
            tool_turn(call("bash", {"command": "echo boom >&2; exit 1"})),
            text_turn("done"),
        ]
    )
    runtime, provider = await _runtime(tmp_path, provider=provider)
    try:
        session = await runtime.create_session("failed-output")
        await _prompt(runtime, session.id, "run it")
        assert len(provider.calls) == 2
        tool_messages = [
            message
            for message in provider.calls[1]
            if message.get("role") == "tool" and message.get("tool_call_id")
        ]
        assert tool_messages
        content = str(tool_messages[-1].get("content") or "")
        lines = content.splitlines()
        assert lines[0].startswith("exit code 1"), content
        assert lines[1] == "Output:", content
        assert "boom" in content
        assert content.count("\nOutput:\n") == 1
        assert content.index("\nOutput:\n") < content.index("\nHint: ")
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_timed_out_command_keeps_partial_output(tmp_path: Path) -> None:
    provider = EchoProvider(
        [
            tool_turn(call("bash", {"command": "echo partial; sleep 5", "timeout_s": 0.3})),
            text_turn("done"),
        ]
    )
    runtime, provider = await _runtime(tmp_path, provider=provider)
    try:
        session = await runtime.create_session("timeout-output")
        await _prompt(runtime, session.id, "run it")
        tool_messages = [
            message
            for message in provider.calls[1]
            if message.get("role") == "tool" and message.get("tool_call_id")
        ]
        content = str(tool_messages[-1].get("content") or "")
        assert content.startswith("command timed out after 0.3s"), content
        assert "\nOutput:\npartial" in content, content
        assert "sleep" in content.split("\nHint: ", 1)[1]
    finally:
        await runtime.stop()


# -- compaction prompt ----------------------------------------------------
def test_summary_system_has_nine_sections_and_r6_rules() -> None:
    for heading in (
        "## 目标",
        "## 需求",
        "## 已完成",
        "## 关键事实",
        "## 决策",
        "## 死路",
        "## 相关文件",
        "## 未决",
        "## 下一步",
    ):
        assert heading in SUMMARY_SYSTEM
    for phrase in (
        "verbatim",
        "未决",
        "uncommitted",
        "committed",
        "pushed",
        "in review",
        "merged",
        "OMITTED",
        "推测:",
        "supersedes",
        "Exclusions",
    ):
        assert phrase in SUMMARY_SYSTEM, phrase
    assert COMPACTION_PROMPT_VERSION == 3


@pytest.mark.asyncio
async def test_runtime_info_reports_compaction_prompt_version(tmp_path: Path) -> None:
    runtime, _provider = await _runtime(tmp_path)
    try:
        info = runtime.info()["prompt"]
        assert info["compaction_prompt_version"] == COMPACTION_PROMPT_VERSION
    finally:
        await runtime.stop()
