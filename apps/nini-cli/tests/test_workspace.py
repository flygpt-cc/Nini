"""``nini workspace`` / ``nini identity`` against a real temporary ``NINI_HOME``.

No service is involved: the layout is the one the desktop shell owns, so these
tests assert the on-disk contract (paths, modes, templates, the ``active``
pointer) rather than HTTP.
"""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.cli_util import service_token, token_path
from nini_cli.workspace import (
    IDENTITY_FILES,
    InvalidWorkspaceName,
    WorkspaceError,
    WorkspaceStore,
    ensure_within,
    workspace_root,
)
from typer.testing import CliRunner

runner = CliRunner()


def env_for(tmp_path: Path, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        # Nothing listens on port 1: the "is a service running?" probe is fast
        # and deterministic instead of depending on the developer's machine.
        "NINI_SERVICE_URL": "http://127.0.0.1:1",
        "NO_COLOR": "1",
    }
    env.update(extra)
    return env


def invoke(tmp_path: Path, args: list[str], **extra: str):
    return runner.invoke(app, args, env=env_for(tmp_path, **extra))


def mode_of(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def activate_directly(tmp_path: Path, name: str) -> None:
    """Write the pointer without `workspace use` (that command probes /health)."""
    (tmp_path / "workspaces" / name).mkdir(parents=True, exist_ok=True)
    active = tmp_path / "active"
    active.write_text(f"{name}\n", encoding="utf-8")
    active.chmod(0o600)


# ----------------------------------------------------------------------- new


def test_new_creates_layout_with_private_modes(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["workspace", "new", "demo"])
    assert result.exit_code == 0, result.stdout + result.stderr

    workspaces = tmp_path / "workspaces"
    target = workspaces / "demo"
    assert mode_of(workspaces) == 0o700
    assert mode_of(target) == 0o700

    token = (target / "token").read_text(encoding="utf-8").strip()
    assert len(token) == 64 and all(character in "0123456789abcdef" for character in token)
    assert mode_of(target / "token") == 0o600

    meta = json.loads((target / "workspace.json").read_text(encoding="utf-8"))
    assert meta["name"] == "demo"
    assert meta["created_at"] and meta["last_used"]

    for name in IDENTITY_FILES:
        path = target / name
        assert path.read_text(encoding="utf-8").strip(), f"{name} must not be empty"
        assert mode_of(path) == 0o600
    assert "workspace: demo" in (target / "IDENTITY.md").read_text(encoding="utf-8")

    # `new` never switches: the pointer is written by `use` only.
    assert not (tmp_path / "active").exists()


@pytest.mark.parametrize("name", ["../escape", "Upper", "with space", "a" * 33, "ümlaut"])
def test_new_rejects_invalid_names(tmp_path: Path, name: str) -> None:
    result = invoke(tmp_path, ["workspace", "new", name])
    assert result.exit_code == 2
    output = result.stdout + result.stderr
    assert "cannot" in output or "may only" in output or "at most" in output
    escaped = tmp_path.parent / "escape"
    assert not escaped.exists()
    assert not (tmp_path / "workspaces" / name).exists()


def test_new_twice_is_refused(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "demo"]).exit_code == 0
    result = invoke(tmp_path, ["workspace", "new", "demo"])
    assert result.exit_code == 1
    assert "already exists" in result.stdout + result.stderr


# ------------------------------------------------------------------------ ls


def test_ls_marks_the_active_workspace(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "new", "beta"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "beta"]).exit_code == 0

    result = invoke(tmp_path, ["workspace", "ls"])
    assert result.exit_code == 0, result.stdout
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    alpha = next(line for line in lines if "alpha" in line)
    beta = next(line for line in lines if "beta" in line)
    assert beta.lstrip().startswith("*")
    assert not alpha.lstrip().startswith("*")
    assert "2 workspace(s)" in result.stdout


def test_ls_on_empty_root_points_at_new(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["workspace", "ls"])
    assert result.exit_code == 0
    assert "nini workspace new" in result.stdout


# ----------------------------------------------------------------------- use


def test_use_writes_the_active_pointer(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "new", "beta"]).exit_code == 0
    result = invoke(tmp_path, ["workspace", "use", "beta"])
    assert result.exit_code == 0, result.stdout
    assert (tmp_path / "active").read_text(encoding="utf-8") == "beta\n"
    assert mode_of(tmp_path / "active") == 0o600

    current = invoke(tmp_path, ["workspace", "current"])
    assert current.exit_code == 0
    assert current.stdout.strip() == "beta"


def test_use_unknown_workspace_exits_1(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["workspace", "use", "ghost"])
    assert result.exit_code == 1
    assert "does not exist" in result.stdout + result.stderr
    assert not (tmp_path / "active").exists()


def test_use_warns_when_a_service_is_running(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "new", "beta"]).exit_code == 0
    (tmp_path / "service.pid").write_text(f"{os.getpid()}\n", encoding="utf-8")

    result = invoke(tmp_path, ["workspace", "use", "beta"])
    assert result.exit_code == 0
    assert "restart" in result.stdout
    # The pointer is still switched: the hint is not a veto.
    assert (tmp_path / "active").read_text(encoding="utf-8") == "beta\n"


def test_current_without_workspace_exits_1(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["workspace", "current"])
    assert result.exit_code == 1
    assert "no active workspace" in result.stdout + result.stderr


# ------------------------------------------------------------------------ rm


def test_rm_refuses_the_last_and_the_active_workspace(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    last = invoke(tmp_path, ["workspace", "rm", "alpha", "--yes"])
    assert last.exit_code == 1
    assert "last workspace" in last.stdout + last.stderr

    assert invoke(tmp_path, ["workspace", "new", "beta"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "beta"]).exit_code == 0
    active = invoke(tmp_path, ["workspace", "rm", "beta", "--yes"])
    assert active.exit_code == 1
    assert "active workspace" in active.stdout + active.stderr
    assert (tmp_path / "workspaces" / "beta").is_dir()


def test_rm_requires_confirmation_without_yes(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "new", "beta"]).exit_code == 0
    result = invoke(tmp_path, ["workspace", "rm", "alpha"])
    assert result.exit_code == 1
    assert "--yes" in result.stdout + result.stderr
    assert (tmp_path / "workspaces" / "alpha").is_dir()


def test_rm_yes_deletes_an_inactive_workspace(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "new", "beta"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "beta"]).exit_code == 0
    result = invoke(tmp_path, ["workspace", "rm", "alpha", "--yes"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert not (tmp_path / "workspaces" / "alpha").exists()
    assert [entry.name for entry in (tmp_path / "workspaces").iterdir()] == ["beta"]


# ------------------------------------------------------------------ identity


def test_identity_show_reads_one_or_every_document(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "alpha"]).exit_code == 0

    one = invoke(tmp_path, ["identity", "show", "soul"])
    assert one.exit_code == 0, one.stdout + one.stderr
    assert "SOUL.md" in one.stdout
    assert "语气" in one.stdout
    assert "IDENTITY.md" not in one.stdout

    every = invoke(tmp_path, ["identity", "show"])
    assert every.exit_code == 0
    for name in IDENTITY_FILES:
        assert name in every.stdout


def test_identity_rejects_a_path_outside_the_whitelist(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "alpha"]).exit_code == 0
    result = invoke(tmp_path, ["identity", "show", "../../etc/passwd"])
    assert result.exit_code == 2
    assert "must be one of" in result.stdout + result.stderr


def test_identity_edit_runs_editor_and_keeps_mode_600(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "alpha"]).exit_code == 0

    editor = tmp_path / "editor.sh"
    editor.write_text('#!/bin/sh\nfor f in "$@"; do printf "edited-by-test\\n" >> "$f"; done\n')
    editor.chmod(0o755)
    monkeypatch.setenv("EDITOR", str(editor))
    monkeypatch.delenv("VISUAL", raising=False)

    result = invoke(tmp_path, ["identity", "edit", "MEMORY"])
    assert result.exit_code == 0, result.stdout + result.stderr
    path = tmp_path / "workspaces" / "alpha" / "MEMORY.md"
    body = path.read_text(encoding="utf-8")
    assert body.startswith("<!-- MEMORY.md")
    assert body.rstrip().endswith("edited-by-test")
    assert mode_of(path) == 0o600


def test_identity_compact_reports_then_writes_only_with_flag(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "alpha"]).exit_code == 0
    path = tmp_path / "workspaces" / "alpha" / "MEMORY.md"
    body = "## 结论\n\n- 一条结论 (2026-12-01)\n- 一条结论 (2026-12-01)\n- 另一条\n"
    path.write_text(body, encoding="utf-8")

    dry = invoke(tmp_path, ["identity", "compact"])
    assert dry.exit_code == 0, dry.stdout + dry.stderr
    assert "1 duplicate group(s)" in dry.stdout
    assert "would remove 1 duplicate item(s)" in dry.stdout
    # A dry run never touches the file.
    assert path.read_text(encoding="utf-8") == body

    written = invoke(tmp_path, ["identity", "compact", "--write"])
    assert written.exit_code == 0, written.stdout + written.stderr
    assert "removed 1 duplicate item(s)" in written.stdout
    after = path.read_text(encoding="utf-8")
    assert after.count("一条结论") == 1
    assert "另一条" in after
    assert mode_of(path) == 0o600

    again = invoke(tmp_path, ["identity", "compact"])
    assert "no exact duplicates to remove" in again.stdout


def test_identity_compact_warns_when_over_the_prompt_cap(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "alpha"]).exit_code == 0
    path = tmp_path / "workspaces" / "alpha" / "MEMORY.md"
    path.write_text("- 结论\n" + "x" * 9000 + "\n", encoding="utf-8")

    result = invoke(tmp_path, ["identity", "compact"])
    assert result.exit_code == 0, result.stdout + result.stderr
    out = result.stdout + result.stderr
    assert "over the 8192-byte prompt cap" in out
    assert "truncated" in out


# ------------------------------------------------------- migration / safety


def test_legacy_home_is_migrated_into_workspaces_default(tmp_path: Path) -> None:
    (tmp_path / "token").write_text("legacy-token\n", encoding="utf-8")
    (tmp_path / "token").chmod(0o600)
    (tmp_path / "nini.db").write_bytes(b"sqlite")

    result = invoke(tmp_path, ["workspace", "ls"])
    assert result.exit_code == 0, result.stdout

    default = tmp_path / "workspaces" / "default"
    assert (default / "token").read_text(encoding="utf-8").strip() == "legacy-token"
    assert mode_of(default / "token") == 0o600
    assert (default / "nini.db").exists()
    assert not (tmp_path / "token").exists()
    assert (tmp_path / "active").read_text(encoding="utf-8") == "default\n"
    for name in IDENTITY_FILES:
        assert (default / name).is_file()


def test_migration_is_skipped_while_a_daemon_owns_the_root_home(tmp_path: Path) -> None:
    (tmp_path / "token").write_text("in-use\n", encoding="utf-8")
    (tmp_path / "token").chmod(0o600)
    (tmp_path / "service.pid").write_text(f"{os.getpid()}\n", encoding="utf-8")

    result = invoke(tmp_path, ["workspace", "ls"])
    assert result.exit_code == 0, result.stdout
    # The live daemon keeps its home; nothing was moved out from under it.
    assert (tmp_path / "token").read_text(encoding="utf-8") == "in-use\n"
    assert not (tmp_path / "workspaces" / "default").exists()


def test_paths_cannot_escape_the_workspaces_directory(tmp_path: Path) -> None:
    store = WorkspaceStore(tmp_path)
    for bad in ["../escape", "a/b", ".", "..", ""]:
        with pytest.raises(InvalidWorkspaceName):
            store.dir(bad)
    with pytest.raises(WorkspaceError):
        ensure_within(tmp_path / "workspaces", tmp_path / "outside")


def test_workspace_root_walks_back_from_a_workspace_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "workspaces" / "alpha"
    target.mkdir(parents=True)
    (target / "workspace.json").write_text('{"name": "alpha"}', encoding="utf-8")
    monkeypatch.setenv("NINI_HOME", str(target))
    assert workspace_root() == tmp_path


def test_service_token_falls_back_to_the_active_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    assert invoke(tmp_path, ["workspace", "use", "alpha"]).exit_code == 0
    monkeypatch.delenv("NINI_TOKEN", raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    token = (tmp_path / "workspaces" / "alpha" / "token").read_text(encoding="utf-8").strip()
    assert service_token() == token


# ----------------------------------------------------- token / doctor (N24+)


def test_token_path_and_show_follow_the_active_workspace(tmp_path: Path) -> None:
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    activate_directly(tmp_path, "alpha")
    workspace_token = tmp_path / "workspaces" / "alpha" / "token"
    workspace_token.write_text("aaaaaaaaaaaaaaaaaaaa\n", encoding="utf-8")
    workspace_token.chmod(0o600)
    # A legacy root token must not win while a workspace is active.
    (tmp_path / "token").write_text("root-root-root\n", encoding="utf-8")
    (tmp_path / "token").chmod(0o600)

    path = invoke(tmp_path, ["workspace", "current"])
    assert path.stdout.strip() == "alpha"

    result = invoke(tmp_path, ["token"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert str(workspace_token) in result.stdout
    assert "aaaaaa…aaaa" in result.stdout
    assert "root-root-root" not in result.stdout
    assert str(tmp_path / "token") not in result.stdout


def test_token_falls_back_to_the_root_file_without_an_active_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root_token = tmp_path / "token"
    root_token.write_text("bbbbbbbbbbbbbbbbbbbb\n", encoding="utf-8")
    root_token.chmod(0o600)
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_TOKEN", raising=False)
    assert token_path() == root_token

    result = invoke(tmp_path, ["token"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert str(root_token) in result.stdout
    assert "bbbbbb…" in result.stdout


@pytest.mark.respx(assert_all_called=False)
def test_token_rotate_writes_the_active_workspace_file(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    activate_directly(tmp_path, "alpha")
    workspace_token = tmp_path / "workspaces" / "alpha" / "token"
    workspace_token.write_text("old-workspace-token\n", encoding="utf-8")
    workspace_token.chmod(0o600)
    root_token = tmp_path / "token"
    root_token.write_text("root-legacy\n", encoding="utf-8")
    root_token.chmod(0o600)
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(200, json={"protocol": 1, "capabilities": []})
    )

    result = runner.invoke(app, ["token", "--rotate"], env=env_for(tmp_path, NINI_SERVICE_URL=base))
    assert result.exit_code == 0, result.stdout + result.stderr
    rotated = workspace_token.read_text(encoding="utf-8").strip()
    assert rotated and rotated != "old-workspace-token"
    assert mode_of(workspace_token) == 0o600
    # The legacy root file is untouched: it is no longer the daemon's token.
    assert root_token.read_text(encoding="utf-8") == "root-legacy\n"
    assert str(workspace_token) in result.stdout


@pytest.mark.respx(assert_all_called=False)
def test_doctor_passes_the_token_check_in_workspace_mode(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    assert invoke(tmp_path, ["workspace", "new", "alpha"]).exit_code == 0
    activate_directly(tmp_path, "alpha")
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "0.1.0"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={"protocol": 1, "workspace": str(tmp_path), "capabilities": []},
        )
    )
    respx_mock.get(f"{base}/api/relay/status").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )

    result = runner.invoke(app, ["doctor"], env=env_for(tmp_path, NINI_SERVICE_URL=base))
    assert result.exit_code == 0, result.stdout + result.stderr
    token_row = next(line for line in result.stdout.splitlines() if "token file" in line)
    assert "✓" in token_row
    assert "workspaces/alpha/token" in token_row
    assert "missing" not in result.stdout


def test_help_lists_workspace_and_identity_commands(tmp_path: Path) -> None:
    for group in ("workspace", "identity"):
        result = invoke(tmp_path, [group, "--help"])
        assert result.exit_code == 0, result.stdout
        assert "Usage:" in result.stdout
