"""`/api/git/probe` + `/api/git/status`: read-only git facts, lazily asked.

用户要求（2026-12-09）：「为各端增加一个 git 浮窗，检测到当前目录是 git 初始化的
项目根目录…采用懒加载模式」「如果不是 git 项目根目录可以不展示浮窗」。

所以这里钉住四件事：

1. 不是仓库 → `is_git: false`、`is_root: false`，**不是错误**（UI 据此不渲染浮窗）；
2. 仓库的子目录 → `is_git: true, is_root: false`，同样不渲染浮窗；
3. 仓库根 → 当前分支、本地分支列表、改动列表、ahead/behind 与两边的提交；
4. 越界路径被 writable root set 拒绝，daemon 不会替客户端看别人的树。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(  # noqa: S603 - tests only
        ["git", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        check=True,
    ).stdout


@pytest.fixture()
def workspace(tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    ws.mkdir()
    return ws


@pytest.fixture()
def client(tmp_path: Path, workspace: Path) -> TestClient:
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, e2e="off"),
        runtime=MemoryRuntime(workspace=workspace),
    )
    client = TestClient(app, client=("127.0.0.1", 51000))
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


@pytest.fixture()
def repo(workspace: Path) -> Path:
    """A repo with one commit, one modified file, one untracked file, one branch."""
    root = workspace / "repo"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.email", "t@example.com")
    _git(root, "config", "user.name", "T")
    (root / "a.txt").write_text("one\n")
    _git(root, "add", "a.txt")
    _git(root, "commit", "-q", "-m", "first")
    _git(root, "branch", "feature/x")
    (root / "a.txt").write_text("two\n")
    (root / "new.txt").write_text("hello\n")
    return root


def test_probe_is_false_for_a_plain_directory(client: TestClient, workspace: Path) -> None:
    plain = workspace / "plain"
    plain.mkdir()
    body = client.get("/api/git/probe", params={"root": str(plain)}).json()
    assert body["is_git"] is False
    assert body["is_root"] is False


def test_probe_is_false_inside_a_subdirectory(client: TestClient, repo: Path) -> None:
    root = client.get("/api/git/probe", params={"root": str(repo)}).json()
    assert root["is_git"] is True
    assert root["is_root"] is True
    assert root["branch"] == "main"

    sub = repo / "sub"
    sub.mkdir()
    nested = client.get("/api/git/probe", params={"root": str(sub)}).json()
    assert nested["is_git"] is True
    assert nested["is_root"] is False
    assert nested["root"] == str(repo.resolve())


def test_probe_refuses_a_path_outside_the_writable_set(client: TestClient, tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    response = client.get("/api/git/probe", params={"root": str(outside)})
    assert response.status_code == 422
    assert response.json()["code"] == "root_not_allowed"


def test_status_lists_changes_branches_and_ahead_behind(client: TestClient, repo: Path) -> None:
    body = client.get("/api/git/status", params={"root": str(repo)}).json()
    assert body["is_git"] is True and body["is_root"] is True
    assert body["branch"] == "main"
    assert body["detached"] is False
    paths = {change["path"]: change for change in body["changes"]}
    assert paths["a.txt"]["status"] == "modified"
    assert paths["new.txt"]["untracked"] is True
    names = [branch["name"] for branch in body["branches"]]
    assert "main" in names and "feature/x" in names
    assert [branch["current"] for branch in body["branches"] if branch["name"] == "main"] == [True]
    # No remote here: ahead/behind stay 0 and there is no upstream.
    assert body["upstream"] == ""
    assert body["ahead"] == 0 and body["behind"] == 0
    assert body["ahead_commits"] == [] and body["behind_commits"] == []


def test_status_reports_the_ahead_and_behind_commits(client: TestClient, workspace: Path) -> None:
    """A real second clone: one local commit ahead, one upstream commit behind."""
    upstream = workspace / "upstream"
    upstream.mkdir()
    _git(upstream, "init", "-q", "--bare")

    work = workspace / "work"
    subprocess.run(  # noqa: S603 - tests only
        ["git", "clone", "-q", str(upstream), str(work)], check=True, capture_output=True
    )
    _git(work, "config", "user.email", "t@example.com")
    _git(work, "config", "user.name", "T")
    (work / "a.txt").write_text("one\n")
    _git(work, "add", "a.txt")
    _git(work, "commit", "-q", "-m", "base")
    _git(work, "push", "-q", "-u", "origin", "HEAD")

    (work / "a.txt").write_text("two\n")
    _git(work, "commit", "-q", "-am", "local ahead")

    # A second clone pushes a commit our clone has not seen.
    other = workspace / "other"
    subprocess.run(  # noqa: S603 - tests only
        ["git", "clone", "-q", str(upstream), str(other)], check=True, capture_output=True
    )
    _git(other, "config", "user.email", "t@example.com")
    _git(other, "config", "user.name", "T")
    (other / "b.txt").write_text("x\n")
    _git(other, "add", "b.txt")
    _git(other, "commit", "-q", "-m", "upstream behind")
    _git(other, "push", "-q", "origin", "HEAD")
    _git(work, "fetch", "-q", "origin")

    body = client.get("/api/git/status", params={"root": str(work)}).json()
    assert body["ahead"] == 1 and body["behind"] == 1
    assert [commit["subject"] for commit in body["ahead_commits"]] == ["local ahead"]
    assert [commit["subject"] for commit in body["behind_commits"]] == ["upstream behind"]


def test_a_session_cwd_is_trusted_even_when_the_root_was_unregistered(
    repo: Path,
) -> None:
    """The panel follows the session, not today's writable-root registry.

    用户场景：会话是在项目还是可写根时创建的，后来那个根被移除（或换台机器重新
    拉起 daemon）——此时按路径探测会被 `root_not_allowed` 拒绝，浮窗就消失了。
    会话行的 `cwd` 在创建/移动时已经校验过，所以按 `?session=` 解析才是对的。
    """

    import asyncio
    from types import SimpleNamespace

    from nini_service.git_api import _root

    class Runtime:
        async def get_session(self, session_id: str) -> SimpleNamespace:
            assert session_id == "ses_1"
            return SimpleNamespace(cwd=str(repo))

    request = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(
                runtime=Runtime(), settings=SimpleNamespace(workspace=repo.parent)
            )
        )
    )
    assert asyncio.run(_root(request, None, "ses_1")) == repo.resolve()


def test_stage_unstage_discard_and_diff_round_trip(client: TestClient, repo: Path) -> None:
    """The panel's write ops: stage → diff --cached → unstage → discard."""
    staged = client.post("/api/git/stage", params={"root": str(repo)}, json={"paths": ["a.txt"]})
    assert staged.status_code == 200 and staged.json()["ok"] is True
    cached = client.get(
        "/api/git/diff", params={"root": str(repo), "path": "a.txt", "staged": True}
    ).json()
    assert "+two" in cached["diff"]

    out = client.post("/api/git/unstage", params={"root": str(repo)}, json={"paths": ["a.txt"]})
    assert out.status_code == 200
    work = client.get("/api/git/diff", params={"root": str(repo), "path": "a.txt"}).json()
    assert "+two" in work["diff"]

    # An untracked file has no `git diff`; the preview still shows its content.
    new = client.get(
        "/api/git/diff",
        params={"root": str(repo), "path": "new.txt", "untracked": True},
    ).json()
    assert "hello" in new["diff"]

    discard = client.post(
        "/api/git/discard",
        params={"root": str(repo)},
        json={"paths": ["a.txt"], "untracked": False},
    )
    assert discard.status_code == 200
    assert (repo / "a.txt").read_text() == "one\n"

    clean = client.post(
        "/api/git/discard",
        params={"root": str(repo)},
        json={"paths": ["new.txt"], "untracked": True},
    )
    assert clean.status_code == 200
    assert not (repo / "new.txt").exists()


def test_branch_create_and_checkout(client: TestClient, repo: Path) -> None:
    created = client.post(
        "/api/git/branch", params={"root": str(repo)}, json={"name": "feat/panel", "checkout": True}
    )
    assert created.status_code == 200, created.text
    probe = client.get("/api/git/probe", params={"root": str(repo)}).json()
    assert probe["branch"] == "feat/panel"

    switched = client.post("/api/git/checkout", params={"root": str(repo)}, json={"branch": "main"})
    assert switched.status_code == 200, switched.text
    assert client.get("/api/git/probe", params={"root": str(repo)}).json()["branch"] == "main"


def test_write_ops_refuse_paths_outside_the_repository(client: TestClient, repo: Path) -> None:
    escape = client.post(
        "/api/git/stage", params={"root": str(repo)}, json={"paths": ["../outside.txt"]}
    )
    assert escape.status_code == 422
    assert escape.json()["code"] in {"unprocessable", "validation_error"}


def _history_repo(workspace: Path) -> Path:
    """Three commits: CJK/space names, a rename, a binary file, two authors."""
    root = workspace / "history"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _git(root, "config", "user.email", "alice@example.com")
    _git(root, "config", "user.name", "Alice Zhang")
    (root / "hello world.txt").write_text("one\ntwo\n")
    _git(root, "add", "hello world.txt")
    _git(root, "commit", "-q", "-m", "first: 初始版本")

    (root / "中文 文件.txt").write_text("你好\n")
    (root / "hello world.txt").write_text("one\ntwo\nthree\nfour\n")
    _git(root, "add", "-A")
    subprocess.run(  # noqa: S603 - tests only
        ["git", "commit", "-q", "-m", "second: add 中文 file"],
        cwd=str(root),
        check=True,
        env={
            "GIT_AUTHOR_NAME": "李雷",
            "GIT_AUTHOR_EMAIL": "lilei@example.com",
            "GIT_COMMITTER_NAME": "李雷",
            "GIT_COMMITTER_EMAIL": "lilei@example.com",
            "PATH": os.environ.get("PATH", ""),
            "HOME": os.environ.get("HOME", ""),
        },
    )

    _git(root, "mv", "hello world.txt", "renamed file.txt")
    (root / "renamed file.txt").write_text("one\ntwo\nthree\nfour\nfive\n")
    (root / "data.bin").write_bytes(b"\x00\x01\x02\x03")
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "third: rename and binary")
    return root


def test_log_lists_time_author_subject_and_changed_files(
    client: TestClient, workspace: Path
) -> None:
    from datetime import datetime

    root = _history_repo(workspace)
    response = client.get("/api/git/log", params={"root": str(root)})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["is_git"] is True
    assert body["root"] == str(root.resolve())
    assert body["branch"] == "main"
    entries = body["entries"]
    assert [entry["subject"] for entry in entries] == [
        "third: rename and binary",
        "second: add 中文 file",
        "first: 初始版本",
    ]

    newest = entries[0]
    assert len(newest["sha"]) == 40
    assert newest["short_sha"] == newest["sha"][:8]
    assert newest["author"] == "Alice Zhang"
    assert newest["author_email"] == "alice@example.com"
    # author date is strict ISO 8601 (%aI), parseable on the client
    datetime.fromisoformat(newest["date"])
    assert newest["file_count"] == len(newest["files"]) == 2
    files = {item["path"]: item for item in newest["files"]}
    assert files["renamed file.txt"]["status"] == "renamed"
    assert files["renamed file.txt"]["old_path"] == "hello world.txt"
    assert files["renamed file.txt"]["additions"] == 1
    assert files["data.bin"]["additions"] is None
    assert files["data.bin"]["deletions"] is None
    assert newest["additions"] == 1
    assert newest["deletions"] == 0

    middle = entries[1]
    assert middle["author"] == "李雷"
    assert middle["author_email"] == "lilei@example.com"
    middle_files = {item["path"]: item for item in middle["files"]}
    assert middle_files["中文 文件.txt"]["status"] == "added"
    assert middle_files["中文 文件.txt"]["additions"] == 1
    assert middle_files["hello world.txt"]["status"] == "modified"
    assert middle_files["hello world.txt"]["additions"] == 2
    assert middle["additions"] == 3

    root_commit = entries[2]
    assert root_commit["author"] == "Alice Zhang"
    assert root_commit["file_count"] == 1
    assert root_commit["files"][0]["path"] == "hello world.txt"
    assert root_commit["files"][0]["status"] == "added"
    assert root_commit["files"][0]["additions"] == 2

    limited = client.get("/api/git/log", params={"root": str(root), "limit": 1}).json()
    assert len(limited["entries"]) == 1
    zero = client.get("/api/git/log", params={"root": str(root), "limit": 0}).json()
    assert len(zero["entries"]) == 1, "limit is clamped to 1, never 0 or an error"
    bad = client.get("/api/git/log", params={"root": str(root), "limit": "abc"})
    assert bad.status_code == 422


def test_log_on_an_empty_repo_and_a_plain_directory(client: TestClient, workspace: Path) -> None:
    empty = workspace / "empty"
    empty.mkdir()
    _git(empty, "init", "-q", "-b", "main")
    body = client.get("/api/git/log", params={"root": str(empty)}).json()
    assert body["is_git"] is True
    assert body["entries"] == [], "a repository with no commits has no history, not an error"
    assert body["branch"] == "main"

    plain = workspace / "plain-log"
    plain.mkdir()
    plain_body = client.get("/api/git/log", params={"root": str(plain)}).json()
    assert plain_body["is_git"] is False
    assert plain_body["entries"] == []


def test_log_and_commit_refuse_paths_outside_the_writable_set(
    client: TestClient, tmp_path: Path
) -> None:
    outside = tmp_path / "outside-history"
    outside.mkdir()
    log = client.get("/api/git/log", params={"root": str(outside)})
    assert log.status_code == 422
    assert log.json()["code"] == "root_not_allowed"
    commit = client.get("/api/git/commit", params={"root": str(outside), "sha": "abcdef12"})
    assert commit.status_code == 422
    assert commit.json()["code"] == "root_not_allowed"


def test_commit_detail_returns_patch_files_and_errors(client: TestClient, workspace: Path) -> None:
    from nini_service.git_api import MAX_COMMIT_DIFF

    root = _history_repo(workspace)
    log = client.get("/api/git/log", params={"root": str(root)}).json()
    newest = log["entries"][0]
    detail = client.get("/api/git/commit", params={"root": str(root), "sha": newest["sha"][:7]})
    assert detail.status_code == 200, detail.text
    payload = detail.json()
    assert payload["is_git"] is True
    commit = payload["commit"]
    assert commit["sha"] == newest["sha"]
    assert commit["short_sha"] == newest["short_sha"]
    assert commit["author"] == "Alice Zhang"
    assert commit["subject"] == "third: rename and binary"
    assert commit["truncated"] is False
    assert "+five" in commit["diff"]
    assert "rename from hello world.txt" in commit["diff"]
    assert commit["file_count"] == 2

    # The root commit has no parent: `git show` still prints it as all-added.
    root_commit = log["entries"][-1]
    first = client.get(
        "/api/git/commit", params={"root": str(root), "sha": root_commit["sha"]}
    ).json()["commit"]
    assert "+one" in first["diff"]
    assert first["files"][0]["status"] == "added"

    for bad in ("zzzz", "abc", "--all", "a" * 41, "deadbeef!"):
        response = client.get("/api/git/commit", params={"root": str(root), "sha": bad})
        assert response.status_code == 422, bad
        assert response.json()["code"] == "invalid_sha"

    missing = client.get("/api/git/commit", params={"root": str(root), "sha": "0" * 40})
    assert missing.status_code == 404
    assert missing.json()["code"] == "commit_not_found"

    # A large patch is cut at MAX_COMMIT_DIFF and says so.
    (root / "big.txt").write_text("x\n" * (MAX_COMMIT_DIFF // 2 + 1000))
    _git(root, "add", "big.txt")
    _git(root, "commit", "-q", "-m", "big file")
    big_sha = _git(root, "rev-parse", "HEAD").strip()
    big = client.get("/api/git/commit", params={"root": str(root), "sha": big_sha}).json()
    assert big["commit"]["truncated"] is True
    assert len(big["commit"]["diff"]) <= MAX_COMMIT_DIFF
    assert "+x" in big["commit"]["diff"]
    latest = client.get("/api/git/log", params={"root": str(root), "limit": 1}).json()
    assert latest["entries"][0]["subject"] == "big file"
    assert latest["entries"][0]["file_count"] == 1


def test_fetch_updates_the_remote_tracking_branch(client: TestClient, workspace: Path) -> None:
    """`git status` never contacts the remote; the fetch route is what refreshes it."""
    upstream = workspace / "upstream2"
    upstream.mkdir()
    _git(upstream, "init", "-q", "--bare")

    work = workspace / "work2"
    subprocess.run(  # noqa: S603 - tests only
        ["git", "clone", "-q", str(upstream), str(work)], check=True, capture_output=True
    )
    _git(work, "config", "user.email", "t@example.com")
    _git(work, "config", "user.name", "T")
    (work / "a.txt").write_text("one\n")
    _git(work, "add", "a.txt")
    _git(work, "commit", "-q", "-m", "base")
    _git(work, "push", "-q", "-u", "origin", "HEAD")

    other = workspace / "other2"
    subprocess.run(  # noqa: S603 - tests only
        ["git", "clone", "-q", str(upstream), str(other)], check=True, capture_output=True
    )
    _git(other, "config", "user.email", "t@example.com")
    _git(other, "config", "user.name", "T")
    (other / "b.txt").write_text("x\n")
    _git(other, "add", "b.txt")
    _git(other, "commit", "-q", "-m", "remote ahead")
    _git(other, "push", "-q", "origin", "HEAD")

    # Without a fetch the local view still says "in sync"...
    before = client.get("/api/git/status", params={"root": str(work)}).json()
    assert before["behind"] == 0

    # ...and the fetch route is what makes it true.
    fetched = client.post("/api/git/fetch", params={"root": str(work)})
    assert fetched.status_code == 200, fetched.text
    after = client.get("/api/git/status", params={"root": str(work)}).json()
    assert after["behind"] == 1
    assert [commit["subject"] for commit in after["behind_commits"]] == ["remote ahead"]


# ------------------------------------------------------------------ worktrees
#
# Worktree management follows git's own truth (`git worktree list --porcelain`)
# with a small sidecar ledger on top (Cursor's `worktree.metadata` idea): nini's
# worktrees live under `<home>/worktrees/<repo>/<id>`, are recorded in
# `<home>/worktrees.json`, and only those are `managed`.


def test_worktrees_lists_the_main_tree_and_creates_a_managed_one(
    client: TestClient, repo: Path, tmp_path: Path
) -> None:
    import json

    listed = client.get("/api/git/worktrees", params={"root": str(repo)}).json()
    assert listed["is_git"] is True
    assert listed["is_worktree"] is False
    assert [row["is_main"] for row in listed["items"]] == [True]
    assert listed["items"][0]["managed"] is False
    assert listed["main_root"] == str(repo)

    created = client.post(
        "/api/git/worktrees", params={"root": str(repo)}, json={"branch": "feat/wt"}
    )
    assert created.status_code == 200, created.text
    body = created.json()
    expected = tmp_path / "home" / "worktrees" / "repo" / "feat-wt"
    assert body["created"] == str(expected), body
    assert expected.is_dir()
    assert (expected / "a.txt").read_text() == "one\n"

    rows = {row["path"]: row for row in body["items"]}
    assert rows[str(repo)]["is_main"] is True
    row = rows[str(expected)]
    assert row["branch"] == "feat/wt"
    assert row["managed"] is True
    assert row["retention"] == "taskScoped"
    assert row["is_current"] is False

    ledger = json.loads((tmp_path / "home" / "worktrees.json").read_text(encoding="utf-8"))
    assert str(expected) in ledger["items"]

    # The new worktree is registered as a project root, so a session can open
    # there straight away (and the panel's `root=` query is accepted).
    probe = client.get("/api/git/probe", params={"root": str(expected)}).json()
    assert probe["is_git"] is True
    assert probe["is_root"] is True
    assert probe["is_worktree"] is True
    assert probe["main_root"] == str(repo)


def test_worktrees_create_reuses_an_existing_branch_and_refuses_bad_names(
    client: TestClient, repo: Path, tmp_path: Path
) -> None:
    created = client.post(
        "/api/git/worktrees", params={"root": str(repo)}, json={"branch": "feature/x"}
    )
    assert created.status_code == 200, created.text
    row = next(r for r in created.json()["items"] if r["managed"])
    assert row["branch"] == "feature/x"

    bad = client.post("/api/git/worktrees", params={"root": str(repo)}, json={"branch": "-x"})
    assert bad.status_code == 422
    invalid = client.post(
        "/api/git/worktrees", params={"root": str(repo)}, json={"branch": "bad..name"}
    )
    assert invalid.status_code == 422
    empty = client.post("/api/git/worktrees", params={"root": str(repo)}, json={"branch": ""})
    assert empty.status_code == 422


def test_worktrees_remove_refuses_main_current_and_unknown(
    client: TestClient, repo: Path, tmp_path: Path
) -> None:
    listed = client.get("/api/git/worktrees", params={"root": str(repo)}).json()
    created = client.post(
        "/api/git/worktrees", params={"root": str(repo)}, json={"branch": "feat/gone"}
    ).json()
    target = created["created"]
    assert target != str(repo)

    main = client.post(
        "/api/git/worktrees/remove", params={"root": str(repo)}, json={"path": listed["main_root"]}
    )
    assert main.status_code == 422
    assert main.json()["code"] == "worktree_is_main"

    current = client.post(
        "/api/git/worktrees/remove", params={"root": str(target)}, json={"path": target}
    )
    assert current.status_code == 422
    assert current.json()["code"] == "worktree_is_current"

    unknown = client.post(
        "/api/git/worktrees/remove", params={"root": str(repo)}, json={"path": str(tmp_path)}
    )
    assert unknown.status_code == 404

    removed = client.post(
        "/api/git/worktrees/remove", params={"root": str(repo)}, json={"path": target}
    )
    assert removed.status_code == 200, removed.text
    assert removed.json()["removed"] == target
    assert not Path(target).exists()
    remaining = {row["path"] for row in removed.json()["items"]}
    assert target not in remaining
    ledger = (tmp_path / "home" / "worktrees.json").read_text(encoding="utf-8")
    assert target not in ledger


def test_worktrees_remove_a_dirty_one_needs_force(client: TestClient, repo: Path) -> None:
    created = client.post(
        "/api/git/worktrees", params={"root": str(repo)}, json={"branch": "feat/dirty"}
    ).json()
    target = Path(created["created"])
    (target / "a.txt").write_text("changed\n")

    refused = client.post(
        "/api/git/worktrees/remove", params={"root": str(repo)}, json={"path": str(target)}
    )
    assert refused.status_code == 409, refused.text
    assert refused.json()["code"] == "worktree_dirty"
    assert target.exists()

    forced = client.post(
        "/api/git/worktrees/remove",
        params={"root": str(repo)},
        json={"path": str(target), "force": True},
    )
    assert forced.status_code == 200, forced.text
    assert not target.exists()


def test_worktrees_on_a_plain_directory_answer_is_git_false(
    client: TestClient, workspace: Path
) -> None:
    plain = workspace / "plain-wt"
    plain.mkdir()
    body = client.get("/api/git/worktrees", params={"root": str(plain)}).json()
    assert body["is_git"] is False
    assert body["items"] == []


def test_probe_and_status_explain_a_bare_repository(client: TestClient, workspace: Path) -> None:
    """`~/nini` with core.bare=true: no work tree, but not "not a repository"."""
    repo_dir = workspace / "bare-wt"
    repo_dir.mkdir()
    _git(repo_dir, "init", "-q", "-b", "main")
    _git(repo_dir, "config", "user.email", "t@example.com")
    _git(repo_dir, "config", "user.name", "T")
    (repo_dir / "a.txt").write_text("one\n")
    _git(repo_dir, "add", "a.txt")
    _git(repo_dir, "commit", "-q", "-m", "first")
    _git(repo_dir, "config", "core.bare", "true")

    probe = client.get("/api/git/probe", params={"root": str(repo_dir)}).json()
    assert probe["is_git"] is False
    assert probe["is_root"] is False
    assert probe["error"] == "bare_repository"

    status = client.get("/api/git/status", params={"root": str(repo_dir)}).json()
    assert status["error"] == "bare_repository"
