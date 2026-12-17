"""Context-engineering invariants (docs/PROMPT.md, R6 prefix stability).

The 2026-12-17 alignment with opencode (skill-workstation
``docs/arch-design/design/20261217-nini-context-engineering-opencode-align.md``
§4.8) names seven cross-cutting invariants: the system prompt must stay frozen
across turns, a changed source becomes a persisted ``<system-update>`` delta on
the tail, an unchanged source sends nothing and is never re-sent, a frozen
section survives a restart, a long session inside the window never trims its
history, and a compaction re-freezes the section to disk.

``test_turn_prefix_cache.py`` pins *inside* a turn; these tests pin *across*
turns, watching what ``provider.stream`` actually receives.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.skills import load_skills

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}

SKILL_MD = """---
name: release-notes
description: Turn a git log into release notes
---
# Release notes

Group commits by area and keep it short.
"""


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _runtime(tmp_path: Path, workspace: Path, provider: EchoProvider, db: str = "nini.db"):
    return SqliteRuntime(
        tmp_path / db,
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
        skills=load_skills(home=tmp_path, project_root=workspace),
    )


async def _turn(runtime: SqliteRuntime, provider: EchoProvider, session_id: str, text: str):
    """Run one turn and return the provider calls it made, in order."""

    start = len(provider.calls)
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10.0)
    assert len(provider.calls) > start, "the turn made no provider call"
    return provider.calls[start:]


def _wire(messages: list[dict[str, Any]]) -> str:
    return json.dumps(messages, sort_keys=True, ensure_ascii=False)


def _updates(messages: list[dict[str, Any]]) -> list[str]:
    """The persisted ``<system-update>`` rows on the wire (never the system prompt)."""

    return [
        str(message.get("content") or "")
        for message in messages
        if message.get("role") == "user" and "<system-update" in str(message.get("content") or "")
    ]


async def test_system_bytes_frozen_across_turns(tmp_path: Path) -> None:
    """I1: consecutive turns — one of them ``@skill`` — send the same system bytes."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    _write(tmp_path / "skills" / "release-notes" / "SKILL.md", SKILL_MD)
    _write(workspace / "AGENTS.md", "FROZEN-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("frozen")
        turns = []
        for text in ("plain one", "summarise @skill:release-notes", "plain three"):
            turns.append(await _turn(runtime, provider, session.id, text))
        systems = [_wire(calls[0][0]) for calls in turns]
        assert systems[0] == systems[1] == systems[2]
        assert "FROZEN-RULE" in systems[0]
        # The @skill guide went to the tail, not into the system prompt (only
        # the always-on skill index in layer 6 may name the skill).
        system = json.loads(systems[1])["content"]
        assert 'skill(name="release-notes")' not in system
        guide = _updates(turns[1][0])
        assert guide and 'skill(name="release-notes")' in guide[0]
        # ... and the plain turns around it never repeat the guide.
        assert _updates(turns[0][0]) == [] and _updates(turns[2][-1]) == guide
    finally:
        await runtime.stop()


async def test_instruction_edit_becomes_tail_update(tmp_path: Path) -> None:
    """I1/I2: editing AGENTS.md leaves ``messages[0]`` alone and appends a delta."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    path = _write(workspace / "AGENTS.md", "OLD-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("edit")
        first = (await _turn(runtime, provider, session.id, "one"))[-1]
        assert "OLD-RULE" in first[0]["content"]
        assert _updates(first) == []

        path.write_text("NEW-RULE\n", encoding="utf-8")
        second = (await _turn(runtime, provider, session.id, "two"))[-1]
        assert _wire(second[0]) == _wire(first[0])
        updates = _updates(second)
        assert len(updates) == 1
        assert "NEW-RULE" in updates[0] and "OLD-RULE" not in updates[0]
    finally:
        await runtime.stop()


async def test_unchanged_source_sends_nothing(tmp_path: Path) -> None:
    """I3: with the disk untouched, turns only append ordinary dialogue."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    _write(workspace / "AGENTS.md", "STEADY-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("steady")
        await _turn(runtime, provider, session.id, "one")
        for index in range(3):
            latest = (await _turn(runtime, provider, session.id, f"again {index}"))[-1]
            assert _updates(latest) == [], f"turn {index + 2} invented an update"
    finally:
        await runtime.stop()


async def test_update_is_not_resent(tmp_path: Path) -> None:
    """The source hash advances: one edit → exactly one delta, never repeated."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    path = _write(workspace / "AGENTS.md", "V1-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("once")
        await _turn(runtime, provider, session.id, "one")
        path.write_text("V2-RULE\n", encoding="utf-8")
        await _turn(runtime, provider, session.id, "two")
        for index in range(2):
            latest = (await _turn(runtime, provider, session.id, f"later {index}"))[-1]
            assert len(_updates(latest)) == 1, "the V2 delta was sent more than once"
            assert "V2-RULE" in _updates(latest)[0]
    finally:
        await runtime.stop()


async def test_initial_snapshot_survives_restart(tmp_path: Path) -> None:
    """I2/I4: a restarted daemon serves the same frozen system and transcript."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    _write(workspace / "AGENTS.md", "KEEP-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    session = await runtime.create_session("restart")
    await _turn(runtime, provider, session.id, "one")
    before = provider.calls[-1]
    await runtime.stop()

    provider2 = EchoProvider()
    runtime2 = _runtime(tmp_path, workspace, provider2)
    await runtime2.start()
    try:
        # A prompt that adds no tool calls: the wire bytes after the opener are
        # replayed from the store, so they must match the first run exactly.
        after = (await _turn(runtime2, provider2, session.id, "one"))[-1]
        # Same system bytes, and the first turn's transcript is replayed
        # verbatim (only the new opener is appended after it).
        assert _wire(after[0]) == _wire(before[0])
        assert _wire(after[: len(before)]) == _wire(before)
        assert _updates(after) == []
    finally:
        await runtime2.stop()


async def test_no_history_trim_within_window(tmp_path: Path) -> None:
    """P0-1: 20 short turns stay inside the window — never ``history_trimmed``."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("window")
        for turn in range(20):
            await _turn(runtime, provider, session.id, f"turn {turn}")
        reasons = [
            record["prefix"]["reason"]
            for record in runtime.console_log(session.id, limit=100)
            if record.get("prefix")
        ]
        assert "history_trimmed" not in reasons, reasons
        # The first message the session ever sent is still on the wire.
        assert provider.calls[-1][1]["content"].startswith("turn 0")
    finally:
        await runtime.stop()


async def test_compaction_rebases_initial(tmp_path: Path) -> None:
    """After a compaction the section is the current disk snapshot, no delta."""

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    path = _write(workspace / "AGENTS.md", "BEFORE-RULE\n")
    provider = EchoProvider()
    runtime = _runtime(tmp_path, workspace, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("compact")
        first = (await _turn(runtime, provider, session.id, "one"))[-1]
        rows = await runtime.store.list_messages(session.id)
        path.write_text("AFTER-RULE\n", encoding="utf-8")
        await runtime.store.update_session(
            session.id,
            metadata={"compaction": {"summary": "SUMMARY-1", "floor": rows[-1]["id"], "count": 1}},
        )
        second = (await _turn(runtime, provider, session.id, "two"))[-1]
        assert "AFTER-RULE" in second[0]["content"]
        assert "BEFORE-RULE" not in second[0]["content"]
        assert "SUMMARY-1" in second[0]["content"]
        assert _updates(second) == []
        # The rebase is permanent: later turns keep the compacted system.
        third = (await _turn(runtime, provider, session.id, "three"))[-1]
        assert _wire(third[0]) == _wire(second[0])
        assert _updates(third) == []
        assert _wire(first[0]) != _wire(third[0])
    finally:
        await runtime.stop()
