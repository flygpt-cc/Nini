"""T809 — project-level inheritance of the ledger's *conclusions*.

T807 put ``facts`` / ``dead_ends`` in one session's ledger. This layer archives
exactly those two sections under
``$NINI_HOME/project-state/<sha256(root)[:16]>/workstate.json`` (legacy
``$NINI_HOME/projects/<key>/workstate.json`` is still read once, never
written) and renders them into the **first** system prompt of a new session in
the same project, under
``## 项目已有结论`` (before ``## 工作台状态``), each line dated, with a mandatory
"may be stale" disclaimer.

Pinned here: only facts/dead ends are archived (never files/commands/next), the
archive is 0600 and atomic, a sibling session in the *same* cwd inherits, a
session in a *different* cwd never sees it, the caps + eviction order, the date
prefix + disclaimer, corrupt/foreign archives are ignored with a warning, the
``NINI_AUTOCONTEXT=0`` switch only disables inheritance, and a text the session
already wrote is not repeated from the archive.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.project_workstate import (
    ARCHIVE_LIMIT,
    DEAD_ENDS_INHERIT_LIMIT,
    FACTS_INHERIT_LIMIT,
    PROJECT_DISCLAIMER,
    PROJECT_HEADER,
    archive_path,
    nini_home,
    project_key,
    read_archive,
    render_inherited,
    resolve_project_root,
    write_archive,
)
from nini_core.workstate import empty_workstate

AUTO_ALL = {"read", "write", "edit", "bash", "grep", "glob", "note"}


def autocontext_env(**overrides: str) -> dict[str, str]:
    env = {"NINI_AUTOCONTEXT": "1"}
    env.update(overrides)
    return env


async def make_runtime(tmp_path, provider=None, *, env=None, name="nini.db"):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    provider = provider or EchoProvider([])
    runtime = SqliteRuntime(
        tmp_path / name,
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
        env=autocontext_env() if env is None else env,
    )
    await runtime.start()
    return runtime, provider


async def prompt_and_wait(runtime, session_id, text):
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))


def system_of(call_messages):
    assert call_messages and call_messages[0]["role"] == "system"
    return str(call_messages[0]["content"])


def state_with(*, facts=(), dead_ends=()):
    state = empty_workstate()
    state["facts"] = [dict(entry) for entry in facts]
    state["dead_ends"] = [dict(entry) for entry in dead_ends]
    return state


# --------------------------------------------------------------- ① archiving
@pytest.mark.asyncio
async def test_note_writes_archive_under_nini_home(tmp_path):
    """A note archives facts + dead ends only, 0600, keyed by the project root."""
    provider = EchoProvider([])
    provider.queue(tool_turn(call("note", {"kind": "facts", "text": "pytest 基线 971"})))
    provider.queue(tool_turn(call("note", {"kind": "dead_ends", "text": "uv sync 在 /tmp 下失败"})))
    provider.queue(text_turn("ok"))
    runtime, _ = await make_runtime(tmp_path, provider)
    root = (tmp_path / "ws").resolve()
    session = await runtime.create_session("writer", cwd=str(root))
    try:
        await prompt_and_wait(runtime, session.id, "record it")

        path = archive_path(root)
        assert path.exists(), "the archive must be written after the ledger changes"
        assert path.parent.name == project_key(root)
        assert str(path).startswith(str(tmp_path / "nini-home" / "project-state"))
        assert stat.S_IMODE(path.stat().st_mode) == 0o600

        payload = json.loads(path.read_text(encoding="utf-8"))
        assert set(payload) == {"version", "project_root", "updated_at", "facts", "dead_ends"}
        assert payload["project_root"] == str(root)
        assert [entry["text"] for entry in payload["facts"]] == ["pytest 基线 971"]
        assert [entry["what"] for entry in payload["dead_ends"]] == ["uv sync 在 /tmp 下失败"]
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_observations_alone_never_create_an_archive(tmp_path):
    """A read/bash changes the ledger but adds no conclusion: no archive file."""
    provider = EchoProvider([])
    provider.queue(tool_turn(call("read", {"path": "nope.py"})))
    provider.queue(tool_turn(call("bash", {"command": "true"})))
    provider.queue(text_turn("done"))
    runtime, _ = await make_runtime(tmp_path, provider)
    root = (tmp_path / "ws").resolve()
    session = await runtime.create_session("observer", cwd=str(root))
    try:
        await prompt_and_wait(runtime, session.id, "look around")
        assert not archive_path(root).exists()
        assert read_archive(root) is None
    finally:
        await runtime.stop()


# -------------------------------------------------------------- ② inheritance
@pytest.mark.asyncio
async def test_new_session_same_cwd_inherits_with_date_and_disclaimer(tmp_path):
    seed = state_with(
        facts=[{"text": "auth 用 HS256", "at": "2026-12-10T09:00:00+00:00", "hits": 1}],
        dead_ends=[
            {
                "what": "pip install -e . 失败",
                "why": "缺 build backend",
                "at": "2026-12-11T08:00:00+00:00",
            }
        ],
    )
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    write_archive(root, seed, at="2026-12-11T09:00:00+00:00")

    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("inheritor", cwd=str(root))
    try:
        await prompt_and_wait(runtime, session.id, "continue the work")
        system = system_of(provider.calls[-1])

        assert PROJECT_HEADER in system
        assert PROJECT_DISCLAIMER in system
        assert "[2026-12-10] auth 用 HS256" in system
        assert "[2026-12-11] pip install -e . 失败（缺 build backend）" in system
        assert system.index(PROJECT_HEADER) > 0
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_sibling_session_in_different_cwd_does_not_inherit(tmp_path):
    """Two cwds under one workspace are two projects: archives never cross."""
    root_a = (tmp_path / "ws" / "project-a").resolve()
    root_b = (tmp_path / "ws" / "project-b").resolve()
    root_a.mkdir(parents=True)
    root_b.mkdir(parents=True)
    write_archive(
        root_a,
        state_with(facts=[{"text": "A-ONLY-FACT", "at": "2026-12-01T00:00:00+00:00"}]),
        at="2026-12-01T00:00:01+00:00",
    )

    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session_b = await runtime.create_session("elsewhere", cwd=str(root_b))
        await prompt_and_wait(runtime, session_b.id, "start fresh")
        system_b = system_of(provider.calls[-1])
        assert "A-ONLY-FACT" not in system_b
        assert PROJECT_HEADER not in system_b

        session_a = await runtime.create_session("here", cwd=str(root_a))
        await prompt_and_wait(runtime, session_a.id, "pick up")
        assert "A-ONLY-FACT" in system_of(provider.calls[-1])
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_text_the_session_already_wrote_is_not_repeated(tmp_path):
    """④: the session's own fact wins; the archive does not duplicate it."""
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    write_archive(
        root,
        state_with(
            facts=[
                {"text": "SHARED-FACT", "at": "2026-12-01T00:00:00+00:00"},
                {"text": "OTHER-FACT", "at": "2026-12-02T00:00:00+00:00"},
            ]
        ),
        at="2026-12-02T00:00:01+00:00",
    )

    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("relearner", cwd=str(root))
    try:
        # First turn sees the archive (nothing written yet in this session).
        await prompt_and_wait(runtime, session.id, "hello")
        assert system_of(provider.calls[-1]).count("SHARED-FACT") == 1

        # The session re-earns the fact itself, then asks again.
        provider.queue(tool_turn(call("note", {"kind": "facts", "text": "SHARED-FACT"})))
        provider.queue(text_turn("noted"))
        await prompt_and_wait(runtime, session.id, "record what we know")
        provider.queue(text_turn("again"))
        await prompt_and_wait(runtime, session.id, "what do we know?")
        system = system_of(provider.calls[-1])

        assert system.count("SHARED-FACT") == 1, "own fact must not be repeated from the archive"
        assert "OTHER-FACT" in system, "the rest of the archive is still inherited"
        assert system.index(PROJECT_HEADER) < system.index("## 工作台状态")
        # Write-back merges: the archive still holds the conclusion.
        archived = read_archive(root)
        assert "SHARED-FACT" in [entry["text"] for entry in archived["facts"]]
    finally:
        await runtime.stop()


# ------------------------------------------------------------------- ③ caps
def test_archive_caps_each_section_and_evicts_low_rank(tmp_path):
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    facts = [
        {
            "text": f"fact-{index:03d}",
            "at": f"2026-01-01T00:{index // 60:02d}:{index % 60:02d}+00:00",
        }
        for index in range(ARCHIVE_LIMIT + 25)
    ]
    # A recurring old fact outranks the oldest low-value ones.
    facts[0] = {"text": "recurring", "at": "2025-01-01T00:00:00+00:00", "hits": 99}
    write_archive(root, state_with(facts=facts), at="2026-01-02T00:00:00+00:00")

    archived = read_archive(root)
    texts = [entry["text"] for entry in archived["facts"]]
    assert len(archived["facts"]) == ARCHIVE_LIMIT
    assert "recurring" in texts, "highest hits survives although it is the oldest"
    assert "fact-001" not in texts, "the oldest low-rank fact is evicted"
    assert f"fact-{ARCHIVE_LIMIT + 24:03d}" in texts, "the newest fact survives"


def test_render_inherits_latest_twenty_facts_and_ten_dead_ends(tmp_path):
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    facts = [
        {"text": f"fact-{index:02d}", "at": f"2026-02-{index:02d}T00:00:00+00:00"}
        for index in range(1, 26)
    ]
    dead_ends = [
        {"text": f"dead-{index:02d}", "at": f"2026-03-{index:02d}T00:00:00+00:00"}
        for index in range(1, 13)
    ]
    archive = {
        "version": 1,
        "project_root": str(root),
        "updated_at": "2026-03-12T00:00:00+00:00",
        "facts": facts,
        "dead_ends": [{"what": entry["text"], "at": entry["at"]} for entry in dead_ends],
    }
    text = render_inherited(archive)

    assert PROJECT_HEADER in text and PROJECT_DISCLAIMER in text
    fact_lines = [line for line in text.splitlines() if "fact-" in line]
    dead_lines = [line for line in text.splitlines() if "dead-" in line]
    assert len(fact_lines) == FACTS_INHERIT_LIMIT
    assert len(dead_lines) == DEAD_ENDS_INHERIT_LIMIT
    assert "fact-01" not in text and "fact-25" in text
    assert "dead-01" not in text and "dead-12" in text
    for line in [*fact_lines, *dead_lines]:
        assert line.startswith("- [2026-"), f"missing [YYYY-MM-DD] source prefix: {line!r}"


def test_max_chars_keeps_header_and_disclaimer(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_PROJECT_WORKSTATE_MAX_CHARS", "260")
    archive = {
        "version": 1,
        "facts": [
            {"text": "F" * 200 + f"-{index}", "at": "2026-05-01T00:00:00+00:00"}
            for index in range(20)
        ],
        "dead_ends": [],
    }
    text = render_inherited(archive)
    assert len(text) <= 260
    assert PROJECT_HEADER in text and PROJECT_DISCLAIMER in text


# ------------------------------------------------------- ③ corrupt / disable
@pytest.mark.asyncio
async def test_corrupt_archive_is_ignored_with_warning(tmp_path, caplog):
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    path = archive_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json at all", encoding="utf-8")

    caplog.set_level("WARNING", logger="nini_core.project_workstate")
    assert read_archive(root) is None
    assert any("corrupt" in record.message for record in caplog.records)

    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("robust", cwd=str(root))
    try:
        await prompt_and_wait(runtime, session.id, "still works?")
        assert PROJECT_HEADER not in system_of(provider.calls[-1])
    finally:
        await runtime.stop()


def test_unknown_archive_version_is_ignored(tmp_path, caplog):
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    path = archive_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"version": 99, "facts": [{"text": "future", "at": "2026-01-01"}]}),
        encoding="utf-8",
    )
    caplog.set_level("WARNING", logger="nini_core.project_workstate")
    assert read_archive(root) is None
    assert any("unsupported version" in record.message for record in caplog.records)


@pytest.mark.asyncio
async def test_autocontext_off_disables_inheritance_but_still_archives(tmp_path):
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    write_archive(
        root,
        state_with(facts=[{"text": "PRE-EXISTING", "at": "2026-12-01T00:00:00+00:00"}]),
        at="2026-12-01T00:00:01+00:00",
    )

    provider = EchoProvider([])
    provider.queue(tool_turn(call("note", {"kind": "facts", "text": "NEW-FROM-THIS-SESSION"})))
    provider.queue(text_turn("ok"))
    runtime, _ = await make_runtime(tmp_path, provider, env=autocontext_env(NINI_AUTOCONTEXT="0"))
    session = await runtime.create_session("no-inherit", cwd=str(root))
    try:
        await prompt_and_wait(runtime, session.id, "go")
        assert PROJECT_HEADER not in system_of(provider.calls[-1])
        assert "PRE-EXISTING" not in system_of(provider.calls[-1])
        texts = [entry["text"] for entry in read_archive(root)["facts"]]
        assert "NEW-FROM-THIS-SESSION" in texts, "the switch only gates inheritance"
        assert "PRE-EXISTING" in texts, "write-back merges, it never drops the archive"
    finally:
        await runtime.stop()


# ------------------------------------------------------------------ ③ roots
def test_project_key_separates_roots_and_ignores_symlink_spelling(tmp_path):
    first = tmp_path / "one"
    second = tmp_path / "two"
    first.mkdir()
    second.mkdir()
    (tmp_path / "link").symlink_to(first)

    assert project_key(first) != project_key(second)
    assert project_key(first) == project_key(tmp_path / "one" / ".." / "one")
    assert project_key(first) == project_key(tmp_path / "link")


def test_unresolvable_root_means_no_archive(tmp_path):
    missing = tmp_path / "gone"
    assert resolve_project_root(str(missing), workspace=None) is None
    assert resolve_project_root(None, workspace=missing) is None
    assert resolve_project_root("", workspace=None) is None
    assert resolve_project_root(str(missing), workspace=tmp_path) == tmp_path.resolve()


@pytest.mark.asyncio
async def test_session_without_cwd_falls_back_to_the_workspace_archive(tmp_path):
    seed_root = (tmp_path / "ws").resolve()
    seed_root.mkdir(parents=True, exist_ok=True)
    write_archive(
        seed_root,
        state_with(facts=[{"text": "WORKSPACE-FACT", "at": "2026-12-01T00:00:00+00:00"}]),
        at="2026-12-01T00:00:01+00:00",
    )
    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    session = await runtime.create_session("no-cwd")
    try:
        await prompt_and_wait(runtime, session.id, "hello")
        assert "WORKSPACE-FACT" in system_of(provider.calls[-1])
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_write_back_survives_restart(tmp_path):
    """A conclusion archived by one process is inherited by the next one."""
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    write_archive(
        root,
        state_with(facts=[{"text": "FROM-BEFORE-RESTART", "at": "2026-12-01T00:00:00+00:00"}]),
        at="2026-12-01T00:00:01+00:00",
    )
    runtime, provider = await make_runtime(tmp_path)
    session = await runtime.create_session("restart-reader", cwd=str(root))
    try:
        await prompt_and_wait(runtime, session.id, "hello")
        assert "FROM-BEFORE-RESTART" in system_of(provider.calls[-1])
    finally:
        await runtime.stop()


def test_archive_file_lives_under_nini_home_only(tmp_path, monkeypatch):
    """Nothing is written outside ``$NINI_HOME/project-state/<key>/`` (T877)."""
    home = nini_home().resolve()
    root = (tmp_path / "tree").resolve()
    root.mkdir(parents=True, exist_ok=True)
    write_archive(root, state_with(facts=[{"text": "X", "at": "2026-01-01T00:00:00+00:00"}]))
    path = archive_path(root)
    assert path.exists()
    assert str(path).startswith(str(home))
    assert "project-state" in path.parts and "projects" not in path.parts
    assert not list(root.rglob("workstate.json")), "the project tree stays clean"


def test_archive_path_does_not_reuse_the_retired_projects_directory(tmp_path):
    """T877: the archive namespace is ``project-state``, not N96's old ``projects``."""
    env = {"NINI_HOME": str(tmp_path / "home")}
    root = tmp_path / "proj"
    root.mkdir()
    path = archive_path(root, environ=env)
    assert path == (tmp_path / "home" / "project-state" / project_key(root) / "workstate.json"), (
        path
    )
    assert "projects" not in path.relative_to(tmp_path / "home").parts


def test_legacy_projects_archive_is_read_but_never_rewritten(tmp_path):
    """An existing ``projects/<key>/workstate.json`` stays readable (and intact).

    The new write goes to ``project-state``; the legacy file is preserved for
    rollback/inspection rather than moved or deleted.
    """
    env = {"NINI_HOME": str(tmp_path / "home")}
    root = tmp_path / "proj"
    root.mkdir()
    key = project_key(root)
    legacy = tmp_path / "home" / "projects" / key / "workstate.json"
    legacy.parent.mkdir(parents=True, exist_ok=True)
    legacy_payload = {
        "version": 1,
        "project_root": str(root.resolve()),
        "updated_at": "2026-12-10T00:00:00+00:00",
        "facts": [{"text": "old fact", "at": "2026-12-10T00:00:00+00:00"}],
        "dead_ends": [],
    }
    legacy_text = json.dumps(legacy_payload, ensure_ascii=False, indent=2)
    legacy.write_text(legacy_text, encoding="utf-8")

    loaded = read_archive(root, environ=env)
    assert loaded is not None and loaded["facts"][0]["text"] == "old fact"

    wrote = write_archive(
        root,
        state_with(facts=[{"text": "new fact", "at": "2026-12-11T00:00:00+00:00"}]),
        environ=env,
    )
    assert wrote is True
    new_path = archive_path(root, environ=env)
    assert new_path.exists()
    assert "project-state" in new_path.parts
    merged = json.loads(new_path.read_text(encoding="utf-8"))
    assert [item["text"] for item in merged["facts"]] == ["old fact", "new fact"]
    # preserved, byte for byte, and still on the old path only
    assert legacy.read_text(encoding="utf-8") == legacy_text


# ------------------------------------------------------- cross-process merge
_ARCHIVE_WRITER = r"""
import sys
import time
from pathlib import Path

import nini_core.project_workstate as pw

root = Path(sys.argv[1])
fact = sys.argv[2]
delay = float(sys.argv[3])
real_read = pw.read_archive


def slow_read(root_, **kwargs):
    value = real_read(root_, **kwargs)
    time.sleep(delay)
    return value


pw.read_archive = slow_read
pw.write_archive(
    root,
    {
        "facts": [{"text": fact, "at": "2026-12-15T00:00:00+00:00", "hits": 1}],
        "dead_ends": [],
    },
    at="2026-12-15T00:00:01+00:00",
)
"""


def test_concurrent_processes_merging_one_archive_lose_no_conclusion(tmp_path, monkeypatch):
    """T878: two processes sharing ``NINI_HOME`` must serialize read-merge-write.

    Without a cross-process lock both children read the same (empty) archive,
    pause on the injected slow-read seam, then each writes its own payload —
    the later write replaces the earlier one and one conclusion is lost. The
    file lock wraps read + merge + atomic replace, so the second child reads
    the first child's result and merges instead.
    """
    home = tmp_path / "shared-home"
    monkeypatch.setenv("NINI_HOME", str(home))
    root = tmp_path / "proj"
    root.mkdir(parents=True, exist_ok=True)
    procs = [
        subprocess.Popen(
            [sys.executable, "-c", _ARCHIVE_WRITER, str(root), fact, "0.8"],
            env={**os.environ, "NINI_HOME": str(home)},
        )
        for fact in ("fact-A", "fact-B")
    ]
    for proc in procs:
        assert proc.wait(timeout=30) == 0

    archived = read_archive(root)
    assert archived is not None
    texts = {entry["text"] for entry in archived["facts"]}
    assert texts == {"fact-A", "fact-B"}, f"lost a concurrent conclusion: {texts}"


@pytest.mark.asyncio
async def test_autocompact_and_inheritance_switches_are_wired_separately(tmp_path):
    """T879 (A): turning compaction off must not lose inheritance, and vice versa."""
    root = (tmp_path / "ws").resolve()
    root.mkdir(parents=True, exist_ok=True)
    write_archive(
        root,
        state_with(facts=[{"text": "INHERITED-FACT", "at": "2026-12-01T00:00:00+00:00"}]),
        at="2026-12-01T00:00:01+00:00",
    )

    # compaction off, inheritance on
    provider = EchoProvider([text_turn("ok")])
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        env={"NINI_AUTOCOMPACT": "0", "NINI_AUTOCONTEXT": "1"},
        name="one.db",
    )
    session = await runtime.create_session("inherit-only", cwd=str(root))
    try:
        assert (runtime.agent.autocompact, runtime.agent.autocontext) == (False, True)
        await prompt_and_wait(runtime, session.id, "go")
        assert "INHERITED-FACT" in system_of(provider.calls[-1])
    finally:
        await runtime.stop()

    # compaction on, inheritance off
    provider2 = EchoProvider([text_turn("ok")])
    runtime2, _ = await make_runtime(
        tmp_path,
        provider2,
        env={"NINI_AUTOCOMPACT": "1", "NINI_AUTOCONTEXT": "0"},
        name="two.db",
    )
    session2 = await runtime2.create_session("compact-only", cwd=str(root))
    try:
        assert (runtime2.agent.autocompact, runtime2.agent.autocontext) == (True, False)
        await prompt_and_wait(runtime2, session2.id, "go")
        assert "INHERITED-FACT" not in system_of(provider2.calls[-1])
    finally:
        await runtime2.stop()
