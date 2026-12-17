"""Runtime ``AGENTS.md`` project instructions (docs/AGENTS.md).

Covers discovery order, per-session cwd isolation, hot reload, budgets, safety
(no escapes / no blocking), prompt-cache stability inside a turn, transcript
non-pollution, explicit ``system_prompt`` control and ``runtime.info()``.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.agent import DEFAULT_SYSTEM_PROMPT
from nini_core.instructions import (
    INSTRUCTIONS_SECTION_HEADER,
    MAX_FILE_BYTES,
    MAX_TOTAL_BYTES,
    load_instructions,
)
from nini_core.roots import RootSet

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _ws(tmp_path: Path) -> Path:
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    return workspace


def _home(tmp_path: Path) -> Path:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    return home


def _runtime(
    tmp_path: Path,
    workspace: Path,
    *,
    identity_home: Path | None = None,
    provider: Any = None,
    db_name: str = "nini.db",
    **kwargs: Any,
) -> SqliteRuntime:
    return SqliteRuntime(
        tmp_path / db_name,
        workspace=workspace,
        identity_home=identity_home,
        provider=provider or EchoProvider(),
        auto_allow=AUTO_ALL,
        **kwargs,
    )


async def _prompt(runtime: SqliteRuntime, session_id: str, text: str = "hi") -> None:
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10.0)


def _system(messages: list[dict[str, Any]]) -> str:
    assert messages[0]["role"] == "system"
    return str(messages[0]["content"])


def _call_system(provider: EchoProvider, index: int = -1) -> str:
    return _system(provider.calls[index])


def _instruction_updates(messages: list[dict[str, Any]]) -> list[str]:
    """P1: the persisted ``<system-update key="instructions">`` rows on the wire."""

    return [
        str(message.get("content") or "")
        for message in messages
        if message.get("role") == "user"
        and '<system-update key="instructions">' in str(message.get("content") or "")
    ]


async def test_discovery_order_global_outer_inner_with_metadata_only(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    home = _home(tmp_path)
    _write(home / "AGENTS.md", "GLOBAL-RULE {{NINI_HOME}} $HOME stays literal\n")
    _write(workspace / "AGENTS.md", "OUTER-RULE\n")
    _write(workspace / "pkg" / "AGENTS.md", "MID-RULE\n")
    nested = workspace / "pkg" / "deep"
    _write(nested / "AGENTS.md", "INNER-RULE\n")

    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, identity_home=home, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("order", cwd=str(nested))
        await _prompt(runtime, session.id)

        system = _call_system(provider)
        assert INSTRUCTIONS_SECTION_HEADER in system
        positions = [
            system.index(marker)
            for marker in ("GLOBAL-RULE", "OUTER-RULE", "MID-RULE", "INNER-RULE")
        ]
        assert positions == sorted(positions), "global -> outermost -> innermost"
        # Plain text: no variable interpolation.
        assert "{{NINI_HOME}}" in system
        assert "$HOME" in system
        assert "GLOBAL-RULE  " not in system

        info = runtime.info()["instructions"]
        # The prompt now carries tool guidance + environment between the base
        # prompt and the instructions section (docs/PROMPT.md); `chars` still
        # measures exactly the appended instructions section (+ its separator).
        instructions_at = system.index(INSTRUCTIONS_SECTION_HEADER)
        assert info["chars"] == len(system) - instructions_at + 2
        assert info["chars"] > 0
        files = info["files"]
        assert [item["status"] for item in files] == ["loaded"] * 4
        assert [item["source"] for item in files] == [
            "global",
            "project",
            "project",
            "project",
        ]
        assert [item["path"] for item in files] == [
            str(home / "AGENTS.md"),
            str(workspace / "AGENTS.md"),
            str(workspace / "pkg" / "AGENTS.md"),
            str(nested / "AGENTS.md"),
        ]
        assert {key for item in files for key in item} == {
            "name",
            "path",
            "source",
            "status",
            "bytes",
        }
        assert all(item["name"] == "AGENTS.md" for item in files)
        assert all(item["bytes"] == len(Path(item["path"]).read_bytes()) for item in files)
        # Metadata only: the body never leaves the prompt layer.
        serialized = json.dumps(info, ensure_ascii=False)
        for marker in ("GLOBAL-RULE", "OUTER-RULE", "MID-RULE", "INNER-RULE"):
            assert marker not in serialized
    finally:
        await runtime.stop()


async def test_same_global_and_project_file_is_loaded_once(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "AGENTS.md", "ONCE-ONLY\n")

    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, identity_home=workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("dedupe")
        await _prompt(runtime, session.id)

        system = _call_system(provider)
        assert system.count("ONCE-ONLY") == 1
        files = runtime.info()["instructions"]["files"]
        assert len(files) == 1
        assert files[0]["source"] == "global"
        assert files[0]["status"] == "loaded"
    finally:
        await runtime.stop()


async def test_sessions_use_their_own_cwd_and_switch_next_turn(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "AGENTS.md", "WORKSPACE-ONLY\n")
    project = tmp_path / "project"
    _write(project / "AGENTS.md", "PROJECT-ONLY\n")
    src = project / "src"
    _write(src / "AGENTS.md", "PROJECT-SRC-ONLY\n")

    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        await runtime.register_workspace(project)
        workspace_session = await runtime.create_session("ws")
        project_session = await runtime.create_session("proj", cwd=str(src))

        # Parallel turns in two projects must not bleed into each other.
        await asyncio.gather(
            _prompt(runtime, workspace_session.id, "ws question"),
            _prompt(runtime, project_session.id, "proj question"),
        )
        ws_systems = [
            _system(messages)
            for messages in provider.calls
            if any(message.get("content") == "ws question" for message in messages)
        ]
        proj_systems = [
            _system(messages)
            for messages in provider.calls
            if any(message.get("content") == "proj question" for message in messages)
        ]
        assert len(ws_systems) == 1 and len(proj_systems) == 1
        assert "WORKSPACE-ONLY" in ws_systems[0]
        assert "PROJECT-ONLY" not in ws_systems[0]
        assert "PROJECT-ONLY" in proj_systems[0]
        assert "PROJECT-SRC-ONLY" in proj_systems[0]
        assert "WORKSPACE-ONLY" not in proj_systems[0]
        assert proj_systems[0].index("PROJECT-ONLY") < proj_systems[0].index("PROJECT-SRC-ONLY")

        # Moving the session cwd takes effect on the next turn — as a
        # `<system-update>` delta (P1), never by rewriting the system prompt:
        # the frozen section stays this session's first one, so the cached
        # prefix keeps hitting.
        await runtime.update_session(workspace_session.id, cwd=str(project))
        await _prompt(runtime, workspace_session.id, "moved question")
        moved_system = _call_system(provider)
        assert "WORKSPACE-ONLY" in moved_system
        assert "PROJECT-ONLY" not in moved_system
        assert "PROJECT-SRC-ONLY" not in moved_system
        updates = _instruction_updates(provider.calls[-1])
        assert len(updates) == 1
        assert "PROJECT-ONLY" in updates[0]
        assert "PROJECT-SRC-ONLY" not in updates[0]
        assert str(workspace / "AGENTS.md") in updates[0]  # the old source…
        assert "removed" in updates[0]  # …is announced as removed
    finally:
        await runtime.stop()


async def test_edited_file_is_delivered_as_a_system_update_on_the_next_turn(
    tmp_path: Path,
) -> None:
    workspace = _ws(tmp_path)
    path = _write(workspace / "AGENTS.md", "v1-first rule\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("reload")
        await _prompt(runtime, session.id, "one")
        first = _call_system(provider)
        assert "v1-first rule" in first
        assert _instruction_updates(provider.calls[0]) == []

        # Nothing changed: byte-identical system prompt, no delta message.
        await _prompt(runtime, session.id, "two")
        assert _call_system(provider) == first
        assert _instruction_updates(provider.calls[1]) == []

        # Size + mtime change: the system prompt stays frozen, the edit arrives
        # as a persisted <system-update> on the next turn (no restart).
        path.write_text("v2-second rule, noticeably longer\n", encoding="utf-8")
        await _prompt(runtime, session.id, "three")
        assert _call_system(provider) == first
        updates = _instruction_updates(provider.calls[2])
        assert len(updates) == 1
        assert "v2-second rule, noticeably longer" in updates[0]
        assert "v1-first rule" not in updates[0]
        assert runtime.info()["instructions"]["files"][0]["bytes"] == len(path.read_bytes())

        # Same size, only mtime changes: still a new delta next turn, and only
        # the changed text is sent (no repeat of the previous update).
        path.write_text("v3-second rule, noticeably longer\n", encoding="utf-8")
        stat = path.stat()
        os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))
        await _prompt(runtime, session.id, "four")
        assert _call_system(provider) == first
        updates = _instruction_updates(provider.calls[3])
        assert "v3-second rule, noticeably longer" in updates[-1]
        assert "v2-second rule" not in updates[-1]
        # Nothing changes when re-read unchanged: no third delta is appended
        # (the wire still replays the two earlier ones, which is expected).
        await _prompt(runtime, session.id, "five")
        assert _call_system(provider) == first
        assert _instruction_updates(provider.calls[4]) == updates
        stored = await runtime.list_messages(session.id)
        assert sum(1 for row in stored if row.role == "synthetic") == 2
    finally:
        await runtime.stop()


async def test_single_file_is_truncated_with_path_and_original_length(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    path = _write(workspace / "AGENTS.md", "a" * (MAX_FILE_BYTES + 500))
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("truncate")
        await _prompt(runtime, session.id)

        system = _call_system(provider)
        marker = (
            f"[truncated at {MAX_FILE_BYTES} bytes of {MAX_FILE_BYTES + 500}; full text: {path}]"
        )
        assert marker in system
        files = runtime.info()["instructions"]["files"]
        assert files[0]["status"] == "truncated"
        assert files[0]["bytes"] == MAX_FILE_BYTES
    finally:
        await runtime.stop()


async def test_total_budget_names_files_that_were_not_loaded(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "AGENTS.md", "1" * MAX_FILE_BYTES)
    _write(workspace / "a" / "AGENTS.md", "2" * MAX_FILE_BYTES)
    _write(workspace / "a" / "b" / "AGENTS.md", "3" * MAX_FILE_BYTES)
    deepest = _write(workspace / "a" / "b" / "c" / "AGENTS.md", "4" * MAX_FILE_BYTES)

    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("budget", cwd=str(deepest.parent))
        await _prompt(runtime, session.id)

        system = _call_system(provider)
        assert "1" * 64 in system
        assert "2" * 64 in system
        assert "3" * 64 in system
        assert "4" * 64 not in system
        assert f"## {deepest}" not in system
        assert f"instructions budget of {MAX_TOTAL_BYTES} bytes exhausted" in system
        assert f"not loaded: {deepest}" in system
        statuses = [item["status"] for item in runtime.info()["instructions"]["files"]]
        assert statuses == ["loaded", "loaded", "loaded", "skipped_budget"]
    finally:
        await runtime.stop()


async def test_outside_symlink_and_bad_files_are_skipped_without_blocking(
    tmp_path: Path,
) -> None:
    workspace = _ws(tmp_path)
    outside = _write(tmp_path / "outside" / "AGENTS.md", "OUTSIDE-SECRET\n")
    # An ancestor file above the workspace boundary is visible but never read.
    _write(tmp_path / "AGENTS.md", "PARENT-SECRET\n")

    symlink_dir = workspace / "linked"
    symlink_dir.mkdir()
    (symlink_dir / "AGENTS.md").symlink_to(outside)

    (workspace / "dir" / "AGENTS.md").mkdir(parents=True)
    (workspace / "missing").mkdir()
    _write(workspace / "empty" / "AGENTS.md", "  \n\t\n")
    locked = _write(workspace / "locked" / "AGENTS.md", "LOCKED-SECRET\n")
    locked.chmod(0)
    dangling_dir = workspace / "dangling"
    dangling_dir.mkdir()
    (dangling_dir / "AGENTS.md").symlink_to(workspace / "missing-target")

    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        cases = {
            "linked": "skipped_outside",
            "dir": "skipped_not_file",
            "empty": "skipped_empty",
            "locked": "skipped_unreadable",
            "dangling": "skipped_unreadable",
            "missing": "skipped_missing",
        }
        for name, expected in cases.items():
            session = await runtime.create_session(name, cwd=str(workspace / name))
            await _prompt(runtime, session.id, f"ask {name}")
            system = _call_system(provider)
            assert system.startswith(DEFAULT_SYSTEM_PROMPT + "\n\n")
            assert "# Tool guidance" in system
            assert "# Environment" in system
            assert INSTRUCTIONS_SECTION_HEADER not in system
            for secret in ("OUTSIDE-SECRET", "PARENT-SECRET", "LOCKED-SECRET"):
                assert secret not in system
            files = runtime.info()["instructions"]["files"]
            statuses = [item["status"] for item in files]
            assert expected in statuses, f"{name}: {statuses}"
        # The ancestor above the workspace is reported as skipped_outside.
        session = await runtime.create_session("again", cwd=str(workspace))
        await _prompt(runtime, session.id, "plain")
        files = runtime.info()["instructions"]["files"]
        outside_entries = [item for item in files if item["status"] == "skipped_outside"]
        assert any(item["path"] == str(tmp_path / "AGENTS.md") for item in outside_entries)
    finally:
        locked.chmod(0o600)
        await runtime.stop()


async def test_instructions_never_pollute_message_history_or_get_replayed(
    tmp_path: Path,
) -> None:
    workspace = _ws(tmp_path)
    marker = "NEVER-STORE-ME-UNIQUE-1286"
    _write(workspace / "AGENTS.md", marker + "\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("history")
        await _prompt(runtime, session.id, "first question")
        await _prompt(runtime, session.id, "second question")

        stored = await runtime.list_messages(session.id)
        assert [str(message.role) for message in stored] == [
            "user",
            "assistant",
            "user",
            "assistant",
        ]
        assert all(marker not in (message.content or "") for message in stored)
        events = await runtime.replay(0)
        dumped = json.dumps([event.data for event in events], ensure_ascii=False, default=str)
        assert marker not in dumped

        assert len(provider.calls) == 2
        for call_messages in provider.calls:
            assert [message["role"] for message in call_messages][:2] == ["system", "user"]
            assert marker in _system(call_messages)
            assert all(
                marker not in str(message.get("content") or "") for message in call_messages[1:]
            )
    finally:
        await runtime.stop()


async def test_system_prompt_is_byte_stable_inside_a_turn_even_if_file_changes(
    tmp_path: Path,
) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "AGENTS.md", "V1-INSTRUCTION\n")
    provider = EchoProvider(
        [
            tool_turn(call("write", {"path": "AGENTS.md", "content": "V2-MID-TURN\n"})),
            text_turn("done"),
        ]
    )
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("prefix")
        await _prompt(runtime, session.id, "edit the file")

        assert len(provider.calls) == 2
        first, second = provider.calls
        assert _system(first) == _system(second)
        assert "V1-INSTRUCTION" in _system(first)
        assert "V2-MID-TURN" not in _system(first)
        # The prompt prefix stays byte-identical within the turn.
        assert second[: len(first)] == first

        # Next turn delivers the mid-turn edit as a delta; the system prompt
        # (frozen at the session's first turn) is still the V1 text.
        await _prompt(runtime, session.id, "next turn")
        latest = _call_system(provider)
        assert "V1-INSTRUCTION" in latest
        assert "V2-MID-TURN" not in latest
        updates = _instruction_updates(provider.calls[-1])
        assert len(updates) == 1
        assert "V2-MID-TURN" in updates[0]
        assert "V1-INSTRUCTION" not in updates[0]
    finally:
        await runtime.stop()


async def test_explicit_system_prompt_keeps_full_control(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    home = _home(tmp_path)
    _write(workspace / "AGENTS.md", "PROJECT-SHOULD-NOT-SEND\n")
    _write(home / "AGENTS.md", "GLOBAL-SHOULD-NOT-SEND\n")

    provider = EchoProvider()
    runtime = _runtime(
        tmp_path,
        workspace,
        identity_home=home,
        provider=provider,
        system_prompt="CUSTOM-PROMPT",
    )
    await runtime.start()
    try:
        assert runtime.agent.system_prompt == "CUSTOM-PROMPT"
        assert runtime.info()["instructions"] == {"files": [], "chars": 0}
        session = await runtime.create_session("explicit")
        await _prompt(runtime, session.id)
        assert _call_system(provider) == "CUSTOM-PROMPT"
    finally:
        await runtime.stop()


async def test_explicit_disable_and_explicit_enable_switches(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "AGENTS.md", "PROJECT-RULE-1286\n")

    provider = EchoProvider()
    disabled = _runtime(
        tmp_path,
        workspace,
        provider=provider,
        instructions=False,
        db_name="disabled.db",
    )
    await disabled.start()
    try:
        session = await disabled.create_session("off")
        await _prompt(disabled, session.id)
        disabled_system = _call_system(provider)
        assert disabled_system.startswith(DEFAULT_SYSTEM_PROMPT + "\n\n")
        assert INSTRUCTIONS_SECTION_HEADER not in disabled_system
        assert "PROJECT-RULE-1286" not in disabled_system
        assert disabled.info()["instructions"] == {"files": [], "chars": 0}
    finally:
        await disabled.stop()

    opt_in_provider = EchoProvider()
    opted_in = _runtime(
        tmp_path,
        workspace,
        provider=opt_in_provider,
        system_prompt="CUSTOM-PROMPT",
        instructions=True,
        db_name="enabled.db",
    )
    await opted_in.start()
    try:
        session = await opted_in.create_session("on")
        await _prompt(opted_in, session.id)
        system = _call_system(opt_in_provider)
        assert system.startswith("CUSTOM-PROMPT\n\n")
        assert "PROJECT-RULE-1286" in system
        assert opted_in.info()["instructions"]["files"][0]["status"] == "loaded"
    finally:
        await opted_in.stop()


async def test_info_exposes_instructions_before_the_first_turn(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    home = _home(tmp_path)
    _write(workspace / "AGENTS.md", "IDLE-RULE\n")
    runtime = _runtime(tmp_path, workspace, identity_home=home)
    await runtime.start()
    try:
        info = runtime.info()["instructions"]
        assert [item["status"] for item in info["files"]] == ["skipped_missing", "loaded"]
        assert info["files"][1]["source"] == "project"
        assert info["files"][1]["path"] == str(workspace / "AGENTS.md")
        assert info["chars"] > 0
        assert "IDLE-RULE" not in json.dumps(info, ensure_ascii=False)
    finally:
        await runtime.stop()


async def test_load_instructions_unit_reports_missing_and_keeps_order(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "sub" / "AGENTS.md", "INNER\n")
    root_set = RootSet(workspace)
    prompt = load_instructions(str(workspace / "sub"), root_set=root_set)

    assert [item.status for item in prompt.files] == ["skipped_missing", "loaded"]
    assert prompt.render("BASE").startswith("BASE\n\n")
    assert prompt.chars == len(prompt.render("BASE")) - len("BASE")
    # No files at all: the base prompt is returned byte for byte.
    empty = load_instructions(workspace, root_set=root_set)
    assert empty.render("BASE") == "BASE"
    assert empty.chars == 0


# ---------------------------------------------------------------- P1 (2026-12-17)
async def test_claude_md_is_used_only_when_agents_md_is_absent(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    _write(workspace / "CLAUDE.md", "CLAUDE-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("claude")
        await _prompt(runtime, session.id, "one")
        first = _call_system(provider)
        assert "CLAUDE-RULE" in first
        files = runtime.info()["instructions"]["files"]
        assert files[-1]["name"] == "CLAUDE.md"
        assert files[-1]["status"] == "loaded"

        # An AGENTS.md in the same directory wins: it becomes the source of
        # that directory and CLAUDE.md stops applying (a delta, not a rewrite).
        _write(workspace / "AGENTS.md", "AGENTS-RULE\n")
        await _prompt(runtime, session.id, "two")
        assert _call_system(provider) == first
        assert runtime.info()["instructions"]["files"][-1]["name"] == "AGENTS.md"
        updates = _instruction_updates(provider.calls[-1])
        assert len(updates) == 1
        assert "AGENTS-RULE" in updates[0]
        assert "CLAUDE.md" in updates[0] and "removed" in updates[0]
    finally:
        await runtime.stop()


async def test_the_frozen_section_survives_a_restart(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    path = _write(workspace / "AGENTS.md", "R1-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    session = await runtime.create_session("restart")
    await _prompt(runtime, session.id, "one")
    first = _call_system(provider)
    assert "R1-RULE" in first
    await runtime.stop()

    # Edit while the daemon is down: the restarted runtime must serve the
    # frozen section from the store (not re-read the disk into the system
    # prompt) and deliver the edit as one delta.
    path.write_text("R2-RULE\n", encoding="utf-8")
    provider2 = EchoProvider()
    runtime2 = _runtime(tmp_path, workspace, provider=provider2)
    await runtime2.start()
    try:
        await _prompt(runtime2, session.id, "two")
        assert _call_system(provider2) == first
        updates = _instruction_updates(provider2.calls[-1])
        assert len(updates) == 1
        assert "R2-RULE" in updates[0]
        assert "R1-RULE" not in updates[0]
    finally:
        await runtime2.stop()


async def test_a_compaction_re_freezes_the_section_to_disk(tmp_path: Path) -> None:
    workspace = _ws(tmp_path)
    path = _write(workspace / "AGENTS.md", "C1-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider=provider)
    await runtime.start()
    try:
        session = await runtime.create_session("compact")
        await _prompt(runtime, session.id, "one")
        assert "C1-RULE" in _call_system(provider)
        rows = await runtime.store.list_messages(session.id)
        floor = rows[-1]["id"]
        # A compaction happened (summary + floor), and the file changed. The
        # summary replaces the transcript the deltas lived in, so the section
        # is rebuilt from disk and no delta is appended on top.
        path.write_text("C2-RULE-after-compaction\n", encoding="utf-8")
        await runtime.store.update_session(
            session.id,
            metadata={"compaction": {"summary": "SUMMARY-1", "floor": floor, "count": 1}},
        )
        await _prompt(runtime, session.id, "two")
        latest = _call_system(provider)
        assert "C2-RULE-after-compaction" in latest
        assert "C1-RULE" not in latest
        assert "SUMMARY-1" in latest
        assert _instruction_updates(provider.calls[-1]) == []
    finally:
        await runtime.stop()


async def test_render_update_is_sorted_and_skips_unchanged_sources() -> None:
    from nini_core.instructions import InstructionSource, render_update

    def source(key: str, text: str, label: str | None = None) -> InstructionSource:
        from nini_core.instructions import text_sha256

        return InstructionSource(key=key, label=label or key, sha256=text_sha256(text), text=text)

    a = source("agents:/p/a/AGENTS.md", "A1", label="/p/a/AGENTS.md")
    b = source("agents:/p/b/AGENTS.md", "B1", label="/p/b/AGENTS.md")
    # Unchanged: no update at all.
    assert render_update({a.key: a.sha256, b.key: b.sha256}, {a.key: a, b.key: b}) == ""
    # Only the changed key is rendered, and keys come out sorted.
    b2 = source("agents:/p/b/AGENTS.md", "B2", label="/p/b/AGENTS.md")
    update = render_update({a.key: a.sha256, b.key: b.sha256}, {b.key: b2})
    assert update.startswith('<system-update key="instructions">')
    assert update.endswith("</system-update>")
    assert "B2" in update and "A1" not in update
    # A removed source is announced by its path (the label the model saw),
    # never by the internal key prefix.
    assert "/p/a/AGENTS.md" in update and "removed" in update
    assert "agents:" not in update
    # Determinism: identical inputs → identical bytes.
    assert update == render_update({a.key: a.sha256, b.key: b.sha256}, {b.key: b2})
