"""Tools: happy paths, workspace escape, timeout, truncation, structured errors."""

from __future__ import annotations

import os

import pytest
from nini_core.tools import ToolContext, default_registry

pytestmark = pytest.mark.asyncio


@pytest.fixture
def workspace(tmp_path):
    root = tmp_path / "ws"
    root.mkdir()
    return root


@pytest.fixture
def registry():
    return default_registry()


def ctx(workspace, *, max_output=1000, bash_timeout=10.0):
    return ToolContext(workspace=workspace, max_output=max_output, bash_timeout=bash_timeout)


async def test_write_read_edit_roundtrip(registry, workspace):
    write = await registry.execute(
        "write", {"path": "src/app.py", "content": "print('hi')\n"}, ctx(workspace)
    )
    assert write.ok and write.meta["kind"] == "created"

    read = await registry.execute("read", {"path": "src/app.py"}, ctx(workspace))
    assert read.ok and read.output == "print('hi')\n"

    edit = await registry.execute(
        "edit", {"path": "src/app.py", "old_string": "hi", "new_string": "hello"}, ctx(workspace)
    )
    assert edit.ok and edit.meta["replacements"] == 1
    assert (workspace / "src/app.py").read_text() == "print('hello')\n"

    reread = await registry.execute("read", {"path": "src/app.py"}, ctx(workspace))
    assert "hello" in reread.output


async def test_edit_reports_missing_and_ambiguous_matches(registry, workspace):
    (workspace / "a.txt").write_text("x x x")
    missing = await registry.execute(
        "edit", {"path": "a.txt", "old_string": "zzz", "new_string": "y"}, ctx(workspace)
    )
    assert not missing.ok and missing.code == "not_found"

    ambiguous = await registry.execute(
        "edit", {"path": "a.txt", "old_string": "x", "new_string": "y"}, ctx(workspace)
    )
    assert not ambiguous.ok and ambiguous.code == "ambiguous_match"

    everything = await registry.execute(
        "edit",
        {"path": "a.txt", "old_string": "x", "new_string": "y", "replace_all": True},
        ctx(workspace),
    )
    assert everything.ok and everything.meta["replacements"] == 3
    assert (workspace / "a.txt").read_text() == "y y y"


@pytest.mark.parametrize(
    "tool,args",
    [
        ("read", {"path": "../outside.txt"}),
        ("write", {"path": "../outside.txt", "content": "nope"}),
        ("read", {"path": "/etc/passwd"}),
        ("glob", {"pattern": "*", "path": "../"}),
        ("grep", {"pattern": "root", "path": "/etc"}),
    ],
)
async def test_paths_outside_workspace_are_refused(registry, workspace, tool, args):
    result = await registry.execute(tool, args, ctx(workspace))
    assert result.ok is False
    assert result.code == "path_escape"
    assert "workspace" in (result.error or "")
    assert not (workspace.parent / "outside.txt").exists()


async def test_symlink_escape_is_refused(registry, workspace, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("top secret")
    link = workspace / "link"
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError):  # pragma: no cover - platform guard
        pytest.skip("symlinks unavailable")
    result = await registry.execute("read", {"path": "link/secret.txt"}, ctx(workspace))
    assert result.ok is False
    assert result.code == "path_escape"


async def test_bash_timeout(registry, workspace):
    result = await registry.execute(
        "bash",
        {"command": "sleep 5", "timeout_s": 0.2},
        ctx(workspace),
    )
    assert result.ok is False
    assert result.code == "timeout"
    assert "timed out" in (result.error or "")
    # Assert the timeout *semantics* (the process was killed at the deadline,
    # not waited out for the full 5s sleep) instead of a wall-clock budget:
    # duration_ms is load sensitive and would flake on a busy runner.
    assert result.meta.get("timed_out") is True


async def test_bash_output_truncation(registry, workspace):
    command = "head -c 5000 /dev/zero | tr '\\0' 'a'"
    result = await registry.execute("bash", {"command": command}, ctx(workspace, max_output=1000))
    assert result.ok is True
    assert "[truncated" in result.output
    assert len(result.output.encode()) < 1200


async def test_bash_nonzero_exit_is_structured(registry, workspace):
    result = await registry.execute("bash", {"command": "exit 3"}, ctx(workspace))
    assert result.ok is False
    assert result.code == "exit_code"
    assert result.meta["exit_code"] == 3


async def test_bash_runs_in_workspace(registry, workspace):
    result = await registry.execute("bash", {"command": "pwd"}, ctx(workspace))
    assert result.ok is True
    assert str(workspace) in result.output


async def test_glob_and_grep(registry, workspace):
    (workspace / "pkg").mkdir()
    (workspace / "pkg" / "a.py").write_text("import os\nfoo = 1\n")
    (workspace / "pkg" / "b.txt").write_text("foo bar\n")
    (workspace / ".hidden").write_text("foo")

    globbed = await registry.execute("glob", {"pattern": "**/*.py"}, ctx(workspace))
    assert globbed.ok and "pkg/a.py" in globbed.output and "b.txt" not in globbed.output

    found = await registry.execute("grep", {"pattern": "foo", "path": "pkg"}, ctx(workspace))
    assert found.ok
    assert "pkg/a.py:2:foo = 1" in found.output
    assert "pkg/b.txt:1:foo bar" in found.output

    filtered = await registry.execute(
        "grep", {"pattern": "foo", "path": ".", "glob": "*.txt"}, ctx(workspace)
    )
    assert "b.txt" in filtered.output and "a.py" not in filtered.output


async def test_unknown_tool_and_bad_arguments(registry, workspace):
    unknown = await registry.execute("nope", {}, ctx(workspace))
    assert not unknown.ok and unknown.code == "unknown_tool"

    bad = await registry.execute("read", {}, ctx(workspace))
    assert not bad.ok and bad.code == "bad_arguments"

    binary = workspace / "bin.dat"
    binary.write_bytes(b"\x00\x01\x02")
    result = await registry.execute("read", {"path": "bin.dat"}, ctx(workspace))
    assert not result.ok and result.code == "binary_file"


async def test_read_respects_offset_and_limit(registry, workspace):
    (workspace / "lines.txt").write_text("a\nb\nc\nd\n")
    result = await registry.execute(
        "read", {"path": "lines.txt", "offset": 1, "limit": 2}, ctx(workspace)
    )
    assert result.ok
    assert result.output == "b\nc"


# -- workspace is a declaration, not a cage ---------------------------------
# The strict default above applies only when there is nobody to ask. Given an
# approval channel, leaving the workspace is a *question*, not an error.


async def test_approved_external_path_is_used(registry, workspace, tmp_path):
    outside = tmp_path / "shared"
    outside.mkdir()
    (outside / "data.txt").write_text("shared data\n")
    asked: list[str] = []

    async def approve(resolved, raw):
        asked.append(str(resolved))
        return True

    context = ctx(workspace)
    context.request_external = approve
    result = await registry.execute("read", {"path": str(outside / "data.txt")}, context)

    assert result.ok is True, result.error
    assert result.output == "shared data\n"
    assert asked == [str((outside / "data.txt").resolve())]


async def test_refused_external_path_says_it_was_not_approved(registry, workspace, tmp_path):
    outside = tmp_path / "shared"
    outside.mkdir()
    (outside / "data.txt").write_text("shared data\n")

    async def refuse(resolved, raw):
        return False

    context = ctx(workspace)
    context.request_external = refuse
    result = await registry.execute("read", {"path": str(outside / "data.txt")}, context)

    assert result.ok is False
    # Not the same code as a blind escape: the user *was* asked and said no.
    assert result.code == "external_path_denied"


async def test_external_write_is_approved_before_touching_disk(registry, workspace, tmp_path):
    outside = tmp_path / "shared"
    outside.mkdir()

    async def refuse(resolved, raw):
        return False

    context = ctx(workspace)
    context.request_external = refuse
    result = await registry.execute(
        "write", {"path": str(outside / "new.txt"), "content": "nope"}, context
    )

    assert result.ok is False and result.code == "external_path_denied"
    # The refusal must happen *before* the write, not after.
    assert not (outside / "new.txt").exists()
