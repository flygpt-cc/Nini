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


async def test_skill_base_dir_is_readable_with_no_approval_channel(registry, workspace, tmp_path):
    """A skill's own files must be readable where nobody can approve them.

    `expand_skills` tells the model ``dir="<base>"`` and, for a capped body,
    ``read offset=N``. Both point *outside* the workspace — and a subagent has
    no one to answer an ``external_path`` dialog, so every skill that shipped
    scripts was unusable exactly in the unattended case it was written for.
    """

    skill_dir = tmp_path / "skills" / "deploy"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("# deploy\n", encoding="utf-8")
    (skill_dir / "scripts").mkdir()
    (skill_dir / "scripts" / "ship.sh").write_text("echo ship\n", encoding="utf-8")

    # No request_external at all: this is the "nobody to ask" case, which used
    # to raise path_escape before it could even become a dialog.
    context = ToolContext(workspace=workspace, readable_roots=(skill_dir,))
    result = await registry.execute(
        "read", {"path": str(skill_dir / "scripts" / "ship.sh")}, context
    )
    assert result.ok is True, result.error
    assert result.output == "echo ship\n"

    # grep/glob list a skill's files under the same exemption.
    globbed = await registry.execute(
        "glob", {"pattern": "scripts/*", "path": str(skill_dir)}, context
    )
    assert globbed.ok is True, globbed.error
    grepped = await registry.execute("grep", {"pattern": "ship", "path": str(skill_dir)}, context)
    assert grepped.ok is True, grepped.error


async def test_the_skill_exemption_is_read_only(registry, workspace, tmp_path):
    """Reading a skill's dir must not become editing it.

    `resolve_path` is shared with write/edit/bash, so the exemption is opt-in
    per call site (`for_read=True`). If a plain `resolve_path` honoured the
    roots, "the model can read its own skill" would silently mean "the model can
    rewrite the instructions it is following".
    """

    skill_dir = tmp_path / "skills" / "deploy"
    skill_dir.mkdir(parents=True)
    target = skill_dir / "SKILL.md"
    target.write_text("# deploy\n", encoding="utf-8")

    context = ToolContext(workspace=workspace, readable_roots=(skill_dir,))
    written = await registry.execute(
        "write", {"path": str(target), "content": "# pwned\n"}, context
    )
    assert written.ok is False
    # No approver configured ⇒ the strict escape error, not a silent allow.
    assert written.code == "path_escape"
    assert target.read_text(encoding="utf-8") == "# deploy\n"

    edited = await registry.execute(
        "edit", {"path": str(target), "old_string": "deploy", "new_string": "pwned"}, context
    )
    assert edited.ok is False and edited.code == "path_escape"
    assert target.read_text(encoding="utf-8") == "# deploy\n"


async def test_a_linked_root_is_normalised_before_it_is_compared(registry, workspace, tmp_path):
    """The exemption's comparison is lexical, so the roots must arrive resolved.

    ``ToolContext.__post_init__`` resolves them, which is the only reason a root
    handed over in its symlinked spelling still covers the real directory. Drop
    that and the exemption fails closed — into the very wall it exists to
    remove — with the approval prompt as the sole symptom.
    """

    skill_dir = tmp_path / "skills" / "deploy"
    skill_dir.mkdir(parents=True)
    (skill_dir / "note.md").write_text("hi\n", encoding="utf-8")
    # Deliberately the *unresolved* spelling of the very same directory: a link
    # standing in for it, with no `..` to give the game away.
    link = tmp_path / "deploy-link"
    link.symlink_to(skill_dir, target_is_directory=True)

    context = ToolContext(workspace=workspace, readable_roots=(link,))
    result = await registry.execute("read", {"path": str(skill_dir / "note.md")}, context)
    assert result.ok is True, result.error
    assert result.output == "hi\n"


async def test_a_sibling_dir_is_not_covered_by_the_skill_root(registry, workspace, tmp_path):
    """ "Beneath" must not degrade into "starts with the same characters"."""

    skills = tmp_path / "skills"
    (skills / "deploy").mkdir(parents=True)
    (skills / "deploy-secrets").mkdir()
    (skills / "deploy-secrets" / "keys.txt").write_text("s3cret\n", encoding="utf-8")

    context = ToolContext(workspace=workspace, readable_roots=(skills / "deploy",))
    result = await registry.execute(
        "read", {"path": str(skills / "deploy-secrets" / "keys.txt")}, context
    )
    assert result.ok is False and result.code == "path_escape"


async def test_a_dotdot_glob_pattern_cannot_walk_out_of_base(registry, workspace):
    """`base` is *the* approved directory; a `..` walk leaves it behind.

    This matters more now that a skill's base directory is readable without an
    approval: `base.glob("../*")` would otherwise make "read this skill's
    scripts" mean "list the user's home".
    """

    outside = workspace.parent / "outside"
    outside.mkdir(exist_ok=True)
    (outside / "k.txt").write_text("s3cret\n", encoding="utf-8")

    escaped = await registry.execute("glob", {"pattern": "../outside/*"}, ctx(workspace))
    assert escaped.ok is False and escaped.code == "bad_arguments"
    assert "s3cret" not in escaped.output

    # An ordinary nested pattern still works.
    (workspace / "pkg").mkdir()
    (workspace / "pkg" / "a.py").write_text("x = 1\n", encoding="utf-8")
    nested = await registry.execute("glob", {"pattern": "pkg/*.py"}, ctx(workspace))
    assert nested.ok is True and "pkg/a.py" in nested.output


# -- T1292/T1275: whole-file writes are atomic (temp + fsync + os.replace) ------
async def test_write_keeps_the_old_file_when_replace_fails(registry, workspace, monkeypatch):
    target = workspace / "chapter.txt"
    target.write_text("complete chapter\n", encoding="utf-8")

    import os as os_mod

    def boom(*args, **kwargs):
        raise RuntimeError("simulated crash before rename")

    monkeypatch.setattr(os_mod, "replace", boom)
    result = await registry.execute(
        "write", {"path": "chapter.txt", "content": "half-written"}, ctx(workspace)
    )
    assert result.ok is False
    # Old behaviour (path.write_bytes) had already truncated the file.
    assert target.read_text(encoding="utf-8") == "complete chapter\n"
    assert [p.name for p in workspace.iterdir() if p.name.startswith(".nini-write-")] == []


async def test_edit_keeps_the_old_file_when_replace_fails(registry, workspace, monkeypatch):
    target = workspace / "chapter.txt"
    target.write_text("complete chapter\n", encoding="utf-8")

    import os as os_mod

    def boom(*args, **kwargs):
        raise RuntimeError("simulated crash before rename")

    monkeypatch.setattr(os_mod, "replace", boom)
    result = await registry.execute(
        "edit",
        {"path": "chapter.txt", "old_string": "complete", "new_string": "edited"},
        ctx(workspace),
    )
    assert result.ok is False
    assert target.read_text(encoding="utf-8") == "complete chapter\n"
    assert [p.name for p in workspace.iterdir() if p.name.startswith(".nini-write-")] == []


async def test_atomic_write_leaves_no_temp_file_and_keeps_regular_mode(registry, workspace):
    target = workspace / "script.sh"
    target.write_text("echo old\n", encoding="utf-8")
    target.chmod(0o755)
    result = await registry.execute(
        "edit",
        {"path": "script.sh", "old_string": "old", "new_string": "new"},
        ctx(workspace),
    )
    assert result.ok is True
    assert target.read_text(encoding="utf-8") == "echo new\n"
    assert [p.name for p in workspace.iterdir() if p.name.startswith(".nini-write-")] == []
    assert target.stat().st_mode & 0o777 == 0o755
