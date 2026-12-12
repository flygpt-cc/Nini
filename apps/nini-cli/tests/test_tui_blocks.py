"""Transcript contract — the **cross-surface** truth (TUI half).

    .venv/bin/python -m pytest apps/nini-cli/tests/test_tui_blocks.py -q

The seven fixtures under ``packages/nini-protocol/fixtures/transcript/`` are read
by Web (`apps/web/scripts/transcript-contract.test.mjs`), mobile and this file.
What each surface has to prove (design v1.2 §6.1 / §8-1):

1. ``group(messages, *, events, subagents, jobs, show_system, has_older)``
   yields the **projection** of ``expect.blocks`` (``deepEqual`` on the fields
   below — copy and pixels are not compared);
2. ``run.summary`` is derived from ``block.part_ids`` joined against the
   fixture's parts and then ``summarize_run`` → ``summary_segments`` — never
   computed from ``messages`` directly, so a dropped/duplicated ``part_id``
   cannot pass;
3. every token in ``expect.states`` (an allOf subset) is mechanically derivable
   from the projection + the fixture's parts.

Projection fields (§6.1): ``kind, id|ids, role, part_ids, summary, durationMs,
code|total|running|descendants, collapsed, inline?, notice?``. ``key`` is not
compared here: it has its own stability cases (§8-7).

Purity: everything below is fixture data plus the pure module — no store, no
Textual app, no clock.
"""

from __future__ import annotations

import ast
import json
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

import pytest
from nini_cli.tui import blocks as tblocks

FIXTURES = (
    Path(__file__).resolve().parents[3] / "packages" / "nini-protocol" / "fixtures" / "transcript"
)


def load_fixtures() -> list[tuple[str, dict[str, Any]]]:
    files = sorted(FIXTURES.glob("*.json"))
    return [(path.name, json.loads(path.read_text(encoding="utf8"))) for path in files]


FIXTURE_LIST = load_fixtures()


def fixture_by_name(name: str) -> dict[str, Any]:
    return next(fixture for file, fixture in FIXTURE_LIST if file == name)


def parts_by_id(fixture: Mapping[str, Any]) -> dict[str, Any]:
    """Every part in the fixture keyed by id (``messages[].parts`` flattened)."""

    table: dict[str, Any] = {}
    for message in fixture.get("messages") or ():
        for part in message.get("parts") or ():
            table[part["id"]] = part
    for part in fixture.get("parts") or ():
        table[part["id"]] = part
    return table


def group_fixture(fixture: Mapping[str, Any], **overrides: Any) -> list[tblocks.Block]:
    """Run the grouping exactly the way a caller would (§2.4)."""

    session = fixture.get("session") or {}
    capabilities = session.get("capabilities") or ()
    if "shell.background" in capabilities:
        jobs: Iterable[Any] = fixture.get("jobs") or ()
    else:
        jobs = ()
    options: dict[str, Any] = {
        "events": fixture.get("events") or (),
        "subagents": session.get("subagent_summary"),
        "jobs": jobs,
        "show_system": bool((fixture.get("options") or {}).get("showSystem")),
        "has_older": bool((fixture.get("options") or {}).get("hasOlder")),
    }
    options.update(overrides)
    messages = [tblocks.entry_from_wire(item) for item in fixture.get("messages") or ()]
    return tblocks.group(messages, **options)


def project_block(block: tblocks.Block, fixture: Mapping[str, Any]) -> dict[str, Any]:
    """One block → the §6.1 projection dict (no key, no copy, no pixels)."""

    table = parts_by_id(fixture)
    if isinstance(block, tblocks.MessageBlock):
        out: dict[str, Any] = {
            "kind": "message",
            "id": block.id,
            "role": block.role,
            "collapsed": False,
        }
        # A prose turn that failed keeps its body; the code rides on the row so
        # the failure is still visible (fixture E).
        if block.code:
            out["code"] = block.code
        if block.notice:
            out["notice"] = block.notice
        message = next(
            (item for item in fixture.get("messages") or () if item.get("id") == block.id),
            None,
        )
        tools = [part for part in (message or {}).get("parts") or () if part.get("type") == "tool"]
        if tools:
            out["inline"] = {
                "calls": len(tools),
                "failed": sum(
                    1 for part in tools if (part.get("state") or {}).get("status") == "error"
                ),
            }
        return out
    if isinstance(block, tblocks.RunBlock):
        parts = [table.get(pid) for pid in block.part_ids]
        summary = tblocks.summary_segments(tblocks.summarize_run(parts))
        return {
            "kind": "run",
            "ids": list(block.ids),
            "partIds": list(block.part_ids),
            "role": "assistant",
            "summary": [{"key": seg.key, "n": seg.n} for seg in summary],
            "durationMs": block.duration_ms,
            # §3.2 / §6.2-D: calls == 0 (reasoning only) has no foldable header.
            "collapsed": any(seg.key == "chat.tools.summary" for seg in summary),
        }
    if isinstance(block, tblocks.ErrorBlock):
        return {"kind": "error", "id": block.id, "role": block.role, "code": block.code}
    if isinstance(block, tblocks.SystemBlock):
        return {"kind": "system", "id": block.id, "role": "system"}
    if isinstance(block, tblocks.SubagentBlock):
        return {
            "kind": "subagent",
            "role": "system",
            "total": block.total,
            "running": block.running,
            "descendants": block.descendants,
        }
    if isinstance(block, tblocks.BackgroundBlock):
        return {
            "kind": "background",
            "role": "system",
            "total": block.total,
            "running": block.running,
        }
    raise AssertionError(f"unknown block kind: {block!r}")


def project(blocks: Iterable[tblocks.Block], fixture: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [project_block(block, fixture) for block in blocks]


def derive_states(projected: list[dict[str, Any]], fixture: Mapping[str, Any]) -> set[str]:
    """§6.1 ``states`` derivation — mechanical, from the projection + parts."""

    states: set[str] = set()
    summary_keys: set[str] = set()
    for block in projected:
        kind = block["kind"]
        if kind == "error":
            states.add("failed")
        elif kind == "subagent" and block.get("running", 0) > 0:
            states.add("subagent_running")
        elif kind == "background" and block.get("running", 0) > 0:
            states.add("background_running")
        elif kind == "run":
            summary_keys.update(segment["key"] for segment in block["summary"])
        elif kind == "message":
            if block.get("code"):
                states.add("failed")
            if block.get("notice") == "empty":
                states.add("empty_response")
            if (block.get("inline") or {}).get("failed", 0) > 0:
                states.add("failed")
    if "chat.tools.failed" in summary_keys:
        states.add("failed")
    if "chat.tools.denied" in summary_keys:
        states.add("denied")
    if "chat.tools.active" in summary_keys:
        states.add("running")
    # §6.1: `approved` is live-only and never asserted from a fixture.
    for message in fixture.get("messages") or ():
        if message.get("status") == "streaming":
            states.add("running")
        for part in message.get("parts") or ():
            if part.get("type") != "tool":
                continue
            status = (part.get("state") or {}).get("status")
            if status in {"error", "failed", "failure"}:
                states.add("failed")
            elif status == "denied":
                states.add("denied")
            elif status in {"pending", "running"}:
                states.add("waiting")
            elif status in {"done", "completed", "success"}:
                states.add("done")
    return states


def test_the_seven_fixtures_are_present() -> None:
    names = {name for name, _fixture in FIXTURE_LIST}
    assert {
        "normal-tools.json",
        "failed-turn.json",
        "subagent-background.json",
        "reasoning-only.json",
        "prose-and-error.json",
        "steer-breaks-run.json",
        "approved-tool.json",
    } <= names
    assert len(FIXTURE_LIST) == 7, "A–G 七个 fixture 都要在"


@pytest.mark.parametrize("name,fixture", FIXTURE_LIST, ids=[name for name, _ in FIXTURE_LIST])
def test_projection_matches_expect_blocks(name: str, fixture: Mapping[str, Any]) -> None:
    """The projected block sequence equals ``expect.blocks`` (deep, ordered)."""

    blocks = group_fixture(fixture)
    projected = project(blocks, fixture)
    assert projected == fixture["expect"]["blocks"], f"{name}: 投影不一致"
    assert len(blocks) == len(fixture["expect"]["blocks"]), f"{name}: 块数不一致"


@pytest.mark.parametrize("name,fixture", FIXTURE_LIST, ids=[name for name, _ in FIXTURE_LIST])
def test_states_are_derivable(name: str, fixture: Mapping[str, Any]) -> None:
    """``expect.states`` (allOf) — every token must be derivable, not exhaustive."""

    projected = project(group_fixture(fixture), fixture)
    derived = derive_states(projected, fixture)
    missing = [token for token in fixture["expect"]["states"] if token not in derived]
    assert not missing, f"{name}: 缺少状态 token {missing}（推导集：{sorted(derived)}）"


def test_summary_comes_from_part_ids_only() -> None:
    """A run's summary is derived from its ``part_ids``, not from the messages."""

    fixture = fixture_by_name("failed-turn.json")
    run = next(block for block in group_fixture(fixture) if isinstance(block, tblocks.RunBlock))
    assert run.part_ids == ["p2", "p3"]
    table = parts_by_id(fixture)
    summary = tblocks.summarize_run([table[pid] for pid in run.part_ids])
    assert (summary.calls, summary.failed, summary.denied, summary.active) == (2, 1, 0, 0)
    # …and the run is a *fold*: one block for two messages.
    assert run.ids == ["m2", "m3"]
    assert run.duration_ms == 30_000


def test_prose_and_error_keeps_the_body() -> None:
    """有正文 + error：正文留在 message 块，code 挂在同一行（fixture E）。"""

    fixture = fixture_by_name("prose-and-error.json")
    blocks = group_fixture(fixture)
    assert [block.kind for block in blocks] == ["message", "message"], "不许用 error 块顶掉正文"
    failed = next(block for block in blocks if block.id == "m2")
    assert isinstance(failed, tblocks.MessageBlock), "失败的那一轮仍是一个 message 块"
    assert failed.code == "http_error", "失败信息跟着这一行走（render_message 画出失败行）"
    assert any(part.get("type") == "text" for part in fixture["messages"][1]["parts"]), (
        "正文 part 没有被删掉"
    )


def test_steer_owns_no_row_but_breaks_the_run() -> None:
    """steer 不占行、但断开 run：前后两段工具是 run×2，不是一个（fixture F）。"""

    fixture = fixture_by_name("steer-breaks-run.json")
    blocks = group_fixture(fixture)
    assert [block.kind for block in blocks] == ["message", "run", "run", "message"], (
        "steer 行自己不产出块，但把工具段切成两段"
    )
    assert all(getattr(block, "id", None) != "m3" for block in blocks), (
        "steer 行（m3）绝不能变成 message 块"
    )
    runs = [block for block in blocks if isinstance(block, tblocks.RunBlock)]
    assert [run.ids for run in runs] == [["m2"], ["m4"]], (
        "两个 run，前后各一条工具，不是合并成一个 run"
    )
    assert [run.key for run in runs] == ["run:after:m1", "run:after:m3"], (
        "steer 行是下一段 run 的锚点（§8-7）"
    )


def test_approved_is_not_a_summary_segment() -> None:
    """approved 不进 summary；live 计数仍然可读（render_run 画在摘要行末，fixture G）。"""

    fixture = fixture_by_name("approved-tool.json")
    blocks = group_fixture(fixture)
    run = next(block for block in blocks if isinstance(block, tblocks.RunBlock))
    parts = [parts_by_id(fixture)[pid] for pid in run.part_ids]
    summary = tblocks.summarize_run(parts)
    assert [(seg.key, seg.n) for seg in tblocks.summary_segments(summary)] == [
        ("chat.tools.summary", 1)
    ], "approved 不许出现在 summary 段里"
    assert summary.approved == 1, "live 覆盖层仍能读出批准数（单条工具行的 ✓）"
    assert parts[0]["state"]["approved"] == "once", "批准标记仍挂在 tool part 上"


def test_reasoning_only_run_has_no_header() -> None:
    """Fixture D: ``calls == 0`` → ``summary == []``, ``collapsed == False``."""

    fixture = next(item for name, item in FIXTURE_LIST if name == "reasoning-only.json")
    run = next(block for block in group_fixture(fixture) if isinstance(block, tblocks.RunBlock))
    summary = tblocks.summarize_run([parts_by_id(fixture)[pid] for pid in run.part_ids])
    assert tblocks.summary_segments(summary) == []
    assert run.part_ids == ["p2"]
    assert run.duration_ms is None


def test_denied_is_not_a_failure() -> None:
    """§9-1: a refused tool counts as ``denied`` and never as ``failed``."""

    denied = {
        "id": "p9",
        "type": "tool",
        "state": {"status": "denied", "approved": False},
    }
    summary = tblocks.summarize_run([denied])
    assert (summary.calls, summary.failed, summary.denied) == (1, 0, 1)
    keys = [segment.key for segment in tblocks.summary_segments(summary)]
    assert keys == ["chat.tools.summary", "chat.tools.denied"]


@pytest.mark.parametrize(
    "has_older,expected",
    [(False, "run:first"), (True, "run:before-window")],
)
def test_the_window_edge_run_key_follows_has_older(has_older: bool, expected: str) -> None:
    """§8-7(a)(b): a top-of-window run says whether the page above exists."""

    fixture = fixture_by_name("normal-tools.json")
    messages = [entry for entry in fixture["messages"] if entry["id"] == "m2"]
    run = next(
        block
        for block in tblocks.group(
            [tblocks.entry_from_wire(message) for message in messages],
            has_older=has_older,
        )
        if isinstance(block, tblocks.RunBlock)
    )
    assert run.key == expected


def test_appending_another_tool_message_keeps_the_key() -> None:
    """§8-7(a): a run that grows downward keeps its key (no list remount)."""

    fixture = fixture_by_name("normal-tools.json")
    entries = [
        tblocks.entry_from_wire(message) for message in fixture["messages"] if message["id"] != "m4"
    ]
    before = tblocks.group(entries)
    grown = tblocks.group(
        [
            *entries,
            tblocks.Entry(
                id="m5",
                role="assistant",
                parts=({"id": "p5", "type": "tool", "state": {"status": "done"}},),
                created_at="2026-12-07T02:00:30.000Z",
            ),
        ]
    )
    runs_before = [block for block in before if isinstance(block, tblocks.RunBlock)]
    runs_after = [block for block in grown if isinstance(block, tblocks.RunBlock)]
    assert [block.key for block in runs_before] == [block.key for block in runs_after]
    assert runs_after[0].ids == ["m2", "m3", "m5"]


def test_a_run_after_a_message_is_anchored_to_it() -> None:
    """§8-7: ``run:after:<last non-run id>`` — the anchor is the previous row."""

    fixture = fixture_by_name("reasoning-only.json")
    runs = [block for block in group_fixture(fixture) if isinstance(block, tblocks.RunBlock)]
    assert [block.key for block in runs] == ["run:after:m1"]


def test_no_tail_block_without_its_input() -> None:
    """Backward compatibility: no ``subagent_summary`` / jobs ⇒ no tail rows."""

    fixture = next(item for name, item in FIXTURE_LIST if name == "normal-tools.json")
    kinds = [block.kind for block in group_fixture(fixture)]
    assert "subagent" not in kinds
    assert "background" not in kinds


def test_the_module_imports_no_ui_library() -> None:
    """§6.3: the pure module must be importable without Rich/Textual.

    The *package* ``nini_cli.tui`` imports the app (which imports Textual), so
    the check is on this file's own imports — the constraint is about the
    grouping code, not about how Python loads its parent package.
    """

    tree = ast.parse(Path(tblocks.__file__).read_text(encoding="utf8"))
    roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            roots.add(node.module.split(".")[0])
    assert not roots & {"rich", "textual", "nini_cli"}


def test_token_vocabulary_is_closed() -> None:
    """§4 / §8-6: 18 tokens, one icon and one ink each; no sixth steer word."""

    assert len(tblocks.STATUS_TOKENS) == 18
    assert set(tblocks.TOKEN_ICONS) == set(tblocks.STATUS_TOKENS)
    assert set(tblocks.TOKEN_INKS) == set(tblocks.STATUS_TOKENS)
    icons = list(tblocks.TOKEN_ICONS.values())
    # The only same-shape pair is approved/done (§4), distinguished by slot+ink.
    duplicates = {icon for icon in icons if icons.count(icon) > 1}
    assert duplicates == {"✓"}
    assert tblocks.steer_token("inflight") == "inflight"
    assert tblocks.steer_token("withdrawn") is None
