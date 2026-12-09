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

