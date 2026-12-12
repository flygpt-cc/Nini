"""Blocking file tools must not own the event loop.

``grep``/``glob``/``read`` are ordinary synchronous file work wrapped in an
``async`` signature, so before this change one 1000-file grep froze the loop for
its whole wall time — measured as a 51.8 ms hole in a 2 ms ``part.delta`` stream
(``scripts/bench_event_latency.py``, scenario ``grep``). The fix hands the
blocking half to ``asyncio.to_thread``; these tests hold it in place:

* a heartbeat task proves the loop keeps ticking *during* a big grep;
* the worker-thread check proves the scan really left the loop's thread (a
  future refactor could keep the output identical and still block);
* a golden output/meta test proves the offload changed nothing a caller sees.
"""

from __future__ import annotations

import asyncio
import threading
import time
from pathlib import Path

import pytest
from nini_core.tools import Tool, ToolContext, default_registry
from nini_core.tools import grep as grep_module
from nini_core.tools import read as read_module

pytestmark = pytest.mark.asyncio

# Big enough that the *old*, inline implementation blocks for ~230 ms on this
# host (measured: 1000 x 64 KB = 226.6 ms), i.e. it fails the 100 ms bound with
# room to spare on anything slower than a 2x-faster machine.
CORPUS_FILES = 1000
CORPUS_FILE_BYTES = 64 * 1024
HEARTBEAT_S = 0.010
MAX_GAP_S = 0.100


def ctx(workspace: Path, *, max_output: int = 100_000) -> ToolContext:
    return ToolContext(workspace=workspace, max_output=max_output)


def write_corpus(root: Path, *, files: int, size: int) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    chunk = (
        "def handler(request, context):  # row payload, never matches the pattern\n"
        "    value = request.value * 3 + 7\n"
        "    return value\n"
    )
    body = (chunk * (size // len(chunk) + 1))[:size]
    for i in range(files):
        (root / f"mod_{i:04d}.py").write_text(body, encoding="utf-8")
    return root


@pytest.fixture(scope="module")
def big_workspace(tmp_path_factory: pytest.TempPathFactory) -> Path:
    workspace = tmp_path_factory.mktemp("offload") / "ws"
    workspace.mkdir()
    write_corpus(workspace / "corpus", files=CORPUS_FILES, size=CORPUS_FILE_BYTES)
    return workspace


@pytest.fixture
def small_workspace(tmp_path: Path) -> Path:
    root = tmp_path / "ws"
    (root / "pkg").mkdir(parents=True)
    (root / "pkg" / "a.py").write_text("import os\nfoo = 1\n", encoding="utf-8")
    (root / "pkg" / "b.txt").write_text("foo bar\n", encoding="utf-8")
    (root / "lines.txt").write_text("a\nb\nc\nd\n", encoding="utf-8")
    return root


async def _heartbeat_through(coro_factory, *, interval: float = HEARTBEAT_S):
    """Run ``coro_factory()`` while a heartbeat sleeps on the same loop.

    Returns ``(result, gaps_s, wall_s)``. Gaps are consecutive wake-up deltas,
    so a synchronous block shows up as one large gap — exactly the metric the
    benchmark reads off the delta stream.
    """

    gaps: list[float] = []
    stop = asyncio.Event()

    async def beat() -> None:
        last = time.perf_counter()
        while not stop.is_set():
            await asyncio.sleep(interval)
            now = time.perf_counter()
            gaps.append(now - last)
            last = now

    task = asyncio.create_task(beat())
    # Let the heartbeat get its cadence before the load lands, so a stall shows
    # up as a gap in an existing series rather than as "no samples at all".
    await asyncio.sleep(interval * 3)
    started = time.perf_counter()
    try:
        result = await coro_factory()
    finally:
        stop.set()
        await task
    return result, gaps, time.perf_counter() - started


async def test_grep_does_not_block_the_event_loop(big_workspace: Path) -> None:
    registry = default_registry()

    async def run_grep():
        return await registry.execute(
            "grep",
            {"pattern": r"ZQX_NO_MATCH_[0-9]{6}", "path": "corpus", "max_results": 50},
            ctx(big_workspace),
        )

    result, gaps, wall = await _heartbeat_through(run_grep)

    assert result.ok is True, result.error
    assert result.meta["files"] == 0
    assert gaps, "heartbeat never ran"
    # On a host fast enough to scan the corpus in well under the bound, the test
    # would pass even without the fix — skip instead of claiming a proof.
    if wall < MAX_GAP_S:
        pytest.skip(f"corpus scans in {wall * 1000:.0f} ms here; cannot prove a 100 ms stall")
    worst = max(gaps)
    assert worst < MAX_GAP_S, (
        f"event loop stalled for {worst * 1000:.0f} ms during a "
        f"{wall * 1000:.0f} ms grep over {CORPUS_FILES} files"
    )


async def test_grep_scan_runs_on_a_worker_thread(big_workspace: Path, monkeypatch) -> None:
    loop_thread = threading.get_ident()
    seen: list[int] = []
    real = grep_module.search

    def recording_search(*args, **kwargs):
        seen.append(threading.get_ident())
        return real(*args, **kwargs)

    monkeypatch.setattr(grep_module, "search", recording_search)
    result = await grep_module.GrepTool().run(
        {"pattern": "def handler", "path": "corpus", "max_results": 1},
        ctx(big_workspace),
    )

    assert result.ok is True, result.error
    assert seen, "grep never reached its scan function"
    assert all(ident != loop_thread for ident in seen), "grep scanned on the loop thread"


async def test_read_runs_on_a_worker_thread(small_workspace: Path, monkeypatch) -> None:
    loop_thread = threading.get_ident()
    seen: list[int] = []
    real = read_module.read_file

    def recording_read(*args, **kwargs):
        seen.append(threading.get_ident())
        return real(*args, **kwargs)

    monkeypatch.setattr(read_module, "read_file", recording_read)
    result = await read_module.ReadTool().run({"path": "pkg/a.py"}, ctx(small_workspace))

    assert result.ok is True, result.error
    assert seen and all(ident != loop_thread for ident in seen)


async def test_glob_runs_on_a_worker_thread(small_workspace: Path, monkeypatch) -> None:
    from nini_core.tools import glob as glob_module

    loop_thread = threading.get_ident()
    seen: list[int] = []
    real = glob_module.match_paths

    def recording_match(*args, **kwargs):
        seen.append(threading.get_ident())
        return real(*args, **kwargs)

    monkeypatch.setattr(glob_module, "match_paths", recording_match)
    result = await glob_module.GlobTool().run({"pattern": "**/*.py"}, ctx(small_workspace))

    assert result.ok is True, result.error
    assert seen and all(ident != loop_thread for ident in seen)


# -- nothing a caller sees changed ------------------------------------------
# Off the loop must mean byte-for-byte on the wire: same output, same meta, same
# error codes and the same truncation markers.


async def test_read_output_and_meta_are_unchanged(small_workspace: Path) -> None:
    registry = default_registry()

    full = await registry.execute("read", {"path": "pkg/a.py"}, ctx(small_workspace))
    assert full.ok is True
    assert full.output == "import os\nfoo = 1\n"  # byte-for-byte, final newline kept
    assert full.meta == {
        "path": "pkg/a.py",
        "bytes": 18,
        "lines": 2,
        "returned_lines": 2,
        "sha256_16": "6f1f685d31e4a63a",
    }

    windowed = await registry.execute(
        "read", {"path": "lines.txt", "offset": 1, "limit": 2}, ctx(small_workspace)
    )
    assert windowed.ok is True
    assert windowed.output == "b\nc"
    assert windowed.meta == {
        "path": "lines.txt",
        "bytes": 8,
        "lines": 4,
        "returned_lines": 2,
        "sha256_16": "cf2c7f63055d2e84",
    }

    truncated = await registry.execute(
        "read", {"path": "lines.txt"}, ctx(small_workspace, max_output=4)
    )
    assert truncated.ok is True
    assert truncated.output.startswith("a\nb\n")
    assert "... [truncated " in truncated.output

    # Edge: a truthy-but-zero `limit` ("0") has always produced an empty window,
    # while a falsy one (0 / absent) returns the rest of the file. Keep both.
    zero_string = await registry.execute(
        "read", {"path": "lines.txt", "limit": "0"}, ctx(small_workspace)
    )
    assert zero_string.ok is True
    assert zero_string.output == ""
    assert zero_string.meta["returned_lines"] == 0

    zero_int = await registry.execute(
        "read", {"path": "lines.txt", "limit": 0}, ctx(small_workspace)
    )
    assert zero_int.ok is True
    assert zero_int.output == "a\nb\nc\nd\n"
    assert zero_int.meta["returned_lines"] == 4

    binary = small_workspace / "bin.dat"
    binary.write_bytes(b"\x00\x01\x02")
    rejected = await registry.execute("read", {"path": "bin.dat"}, ctx(small_workspace))
    assert rejected.ok is False and rejected.code == "binary_file"

    missing = await registry.execute("read", {"path": "nope.txt"}, ctx(small_workspace))
    assert missing.ok is False and missing.code == "not_found"


async def test_grep_output_and_meta_are_unchanged(small_workspace: Path) -> None:
    registry = default_registry()

    found = await registry.execute("grep", {"pattern": "foo", "path": "pkg"}, ctx(small_workspace))
    assert found.ok is True
    assert found.output == "pkg/a.py:2:foo = 1\npkg/b.txt:1:foo bar"
    assert found.meta == {"matches": 2, "files": 2, "pattern": "foo"}

    filtered = await registry.execute(
        "grep", {"pattern": "foo", "path": ".", "glob": "*.txt"}, ctx(small_workspace)
    )
    assert filtered.ok is True
    assert filtered.output == "pkg/b.txt:1:foo bar"

    capped = await registry.execute(
        "grep", {"pattern": "foo", "path": "pkg", "max_results": 1}, ctx(small_workspace)
    )
    assert capped.ok is True
    assert capped.output == "pkg/a.py:2:foo = 1\n... [stopped at 1 matches]"
    assert capped.meta == {"matches": 1, "files": 1, "pattern": "foo"}

    fixed = await registry.execute(
        "grep", {"pattern": "foo.", "path": "pkg", "fixed": True}, ctx(small_workspace)
    )
    assert fixed.ok is True and fixed.meta["matches"] == 0

    insensitive = await registry.execute(
        "grep", {"pattern": "FOO", "path": "pkg", "ignore_case": True}, ctx(small_workspace)
    )
    assert insensitive.ok is True and insensitive.meta["matches"] == 2

    bad = await registry.execute("grep", {"pattern": "(", "path": "pkg"}, ctx(small_workspace))
    assert bad.ok is False and bad.code == "bad_pattern"


async def test_glob_output_and_meta_are_unchanged(small_workspace: Path) -> None:
    registry = default_registry()
    globbed = await registry.execute("glob", {"pattern": "**/*.py"}, ctx(small_workspace))
    assert globbed.ok is True
    assert globbed.output == "pkg/a.py"
    assert globbed.meta == {"count": 1, "pattern": "**/*.py"}

    escaped = await registry.execute("glob", {"pattern": "../*"}, ctx(small_workspace))
    assert escaped.ok is False and escaped.code == "bad_arguments"

    not_a_dir = await registry.execute(
        "glob", {"pattern": "*", "path": "pkg/a.py"}, ctx(small_workspace)
    )
    assert not_a_dir.ok is False and not_a_dir.code == "not_a_directory"


# -- deadline: a wedged tool answers `timeout` instead of holding the turn ----


class _SlowTool(Tool):
    name = "slow"
    deadline_s = 0.05

    async def _run(self, args, ctx):  # noqa: ANN001 - test double
        await asyncio.sleep(1.0)
        raise AssertionError("the deadline should have fired")


class _FastTool(Tool):
    name = "fast"
    deadline_s = 0.05

    async def _run(self, args, ctx):  # noqa: ANN001 - test double
        from nini_core.tools.base import ToolResult

        return ToolResult(ok=True, output="done")


class _OwnTimeoutTool(Tool):
    name = "own-timeout"
    deadline_s = 5.0

    async def _run(self, args, ctx):  # noqa: ANN001 - test double
        raise TimeoutError("mine, not the guard's")


class _UnboundedTool(Tool):
    name = "unbounded"
    deadline_s = None

    async def _run(self, args, ctx):  # noqa: ANN001 - test double
        from nini_core.tools.base import ToolResult

        await asyncio.sleep(0.08)
        return ToolResult(ok=True, output="slow but allowed")


async def test_a_tool_past_its_deadline_answers_timeout(small_workspace: Path) -> None:
    result = await _SlowTool().run({}, ctx(small_workspace))
    assert result.ok is False
    assert result.code == "timeout"
    assert "timed out" in (result.error or "")
    assert result.meta == {"timed_out": True, "deadline_s": 0.05}


async def test_a_tool_inside_its_deadline_is_untouched(small_workspace: Path) -> None:
    result = await _FastTool().run({}, ctx(small_workspace))
    assert result.ok is True and result.output == "done" and result.code is None


async def test_a_tools_own_timeout_error_is_not_relabelled(small_workspace: Path) -> None:
    """``bash`` raises ``TimeoutError`` itself; the guard must not claim it."""

    result = await _OwnTimeoutTool().run({}, ctx(small_workspace))
    assert result.code == "internal_error"
    assert "mine, not the guard's" in (result.error or "")


async def test_a_tool_may_opt_out_of_the_deadline(small_workspace: Path) -> None:
    result = await _UnboundedTool().run({}, ctx(small_workspace))
    assert result.ok is True and result.output == "slow but allowed"


async def test_long_running_tools_own_their_deadline() -> None:
    from nini_core.tools import BashTool, GlobTool, GrepTool, ReadTool, TaskTool

    assert BashTool.deadline_s is None  # `timeout_s` is the caller's knob
    assert TaskTool.deadline_s is None  # a child turn is legitimately minutes
    for tool in (GlobTool, GrepTool, ReadTool):
        assert tool.deadline_s == 300.0
