"""R1: `GET/POST /api/workspaces`, the path guard and the multi-root `cwd` check.

The daemon's writable set is ``workspace ∪ projects.path``. These tests pin what
makes that real (ADR `docs/nini/security/20261212-remote-workspace-registration-adr.md`,
scheme C — "a paired channel is the authorisation"):

* registering a directory is authorised by the **channel** (relay pairing or
  bearer token), never by `request.client`, so a remote address registers fine
  and the RPC path is no longer forbidden;
* ``_too_broad`` refuses `/`, system trees, `$HOME` (any user's home), a home's
  parents and the workspace's ancestors — for the phone exactly as for the CLI;
* symlinks are judged by their realpath target, dangling ones are a 422;
* ``POST /api/sessions {"cwd"}`` accepts a registered root (and its subdirs) and
  refuses everything else with ``403 root_not_allowed``;
* ``POST /api/pty {"cwd"}`` follows the same set, so a terminal can open in a
  project root without the daemon pretending ``/`` is fine.

ADR acceptance ids (T-C1..T-C21) are named per test below.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_core.roots import project_id, project_name
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.e2e import CLIENT_PROOF, b64e, proof
from nini_service.runtime_stub import MemoryRuntime
from test_e2e import CH, CODE, E2EClient, bridge

AUDIT_LOGGER = "nini_service.workspaces_api"


def build_app(workspace: Path, home: Path):
    """The normal test app, built here so each test names its own client address."""
    settings = Settings(home=home, workspace=workspace, e2e="off")
    return create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))


def authenticated(test_client: TestClient, app: Any) -> TestClient:
    test_client.headers["Authorization"] = f"Bearer {app.state.token}"
    return test_client


@pytest.fixture
def local_client(workspace: Path, tmp_path: Path) -> Iterator[TestClient]:
    """A bearer-token client (the address is irrelevant to authorisation now)."""
    app = build_app(workspace, tmp_path / "home")
    with TestClient(app, client=("127.0.0.1", 51000)) as test_client:
        yield authenticated(test_client, app)


@pytest.fixture
def remote_client(workspace: Path, tmp_path: Path) -> Iterator[TestClient]:
    """A paired-but-not-loopback peer: the case scheme C unblocks (T-C1)."""
    app = build_app(workspace, tmp_path / "home")
    with TestClient(app, client=("192.0.2.7", 4444)) as test_client:
        yield authenticated(test_client, app)


@pytest.fixture
def fake_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Replace ``$HOME`` with a temp tree so the home rules (T-C7/T-C12) are real.

    ``Path.home()`` resolves ``~`` through the ``HOME`` environment variable on
    POSIX, so the guard sees this directory instead of the developer's.
    """
    home = tmp_path / "user"
    home.mkdir()
    (home / "proj").mkdir()
    (home / "other").mkdir()
    monkeypatch.setenv("HOME", str(home))
    return home


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "other-repo"
    root.mkdir()
    (root / "src").mkdir()
    (root / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
    return root


def register(client: TestClient, path: Path | str) -> dict[str, Any]:
    response = client.post("/api/workspaces", json={"path": str(path)})
    assert response.status_code == 200, response.text
    return response.json()["root"]


def roots(client: TestClient) -> list[str]:
    return [row["path"] for row in client.get("/api/workspaces").json()["roots"]]


def assert_too_broad(response: Any) -> dict[str, Any]:
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "path_too_broad", body
    return body


# ------------------------------------------------------------------ register
def test_register_and_list(local_client: TestClient, project: Path) -> None:
    root = register(local_client, project)
    assert root["path"] == str(project.resolve())
    assert root["id"] == project_id(project)
    assert root["name"] == project_name(project)
    assert root["last_used"]

    body = local_client.get("/api/workspaces").json()
    assert body["workspace"] == str(local_client.app.state.settings.workspace)
    assert [row["path"] for row in body["roots"]] == [str(project.resolve())]


def test_register_is_idempotent(local_client: TestClient, project: Path) -> None:
    """T-C2: a repeat POST keeps id/created_at, only `last_used` moves."""
    first = register(local_client, project)
    time.sleep(0.01)  # last_used has millisecond precision
    second = register(local_client, project)
    assert second["id"] == first["id"]
    assert second["created_at"] == first["created_at"]
    assert second["last_used"] >= first["last_used"]
    assert len(local_client.get("/api/workspaces").json()["roots"]) == 1


def test_a_remote_address_is_authorised_by_the_channel(
    remote_client: TestClient, fake_home: Path
) -> None:
    """T-C1: the old `403 local_only` is gone — a 192.0.2.7 peer with a token works."""
    target = fake_home / "proj"
    response = remote_client.post("/api/workspaces", json={"path": str(target)})
    assert response.status_code == 200, response.text
    assert response.json()["root"]["path"] == str(target.resolve())
    assert roots(remote_client) == [str(target.resolve())]


def test_a_paired_relay_channel_can_register_and_remove(workspace: Path, tmp_path: Path) -> None:
    """T-C1/T-C19 over a real §17 channel; `/` is refused by the guard, not the peer."""
    project = tmp_path / "remote-proj"
    project.mkdir()

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake()
            await b.wait_payloads(3)  # server.hello

            created = await b.rpc(client, "reg", "POST", "/api/workspaces", {"path": str(project)})
            assert created["status"] == 200, created
            assert created["body"]["root"]["path"] == str(project.resolve())

            wide = await b.rpc(client, "wide", "POST", "/api/workspaces", {"path": "/"})
            assert wide["status"] == 422, wide
            assert wide["body"]["code"] == "path_too_broad"

            gone = await b.rpc(client, "rm", "DELETE", f"/api/workspaces?path={project}")
            assert gone["status"] == 200, gone
            assert gone["body"]["removed"] is True

    asyncio.run(scenario())


def test_register_rejects_non_directory(local_client: TestClient, tmp_path: Path) -> None:
    """T-C14's sibling: an existing *file* is not a root."""
    file = tmp_path / "not-a-dir.txt"
    file.write_text("x", encoding="utf-8")
    response = local_client.post("/api/workspaces", json={"path": str(file)})
    assert response.status_code == 422
    assert response.json()["code"] == "unprocessable"
    assert "not an existing directory" in response.json()["message"]


def test_register_requires_a_path(local_client: TestClient) -> None:
    assert local_client.post("/api/workspaces", json={"path": "  "}).status_code == 422


def test_info_advertises_workspaces(local_client: TestClient) -> None:
    """The capability bit is unchanged: it now means "POST/DELETE works here"."""
    assert "workspaces" in local_client.get("/api/info").json()["capabilities"]


def test_register_rejects_the_filesystem_root(local_client: TestClient, project: Path) -> None:
    """T-C6: registering `/` (or `C:\\`) would make the whole machine writable."""
    root = Path.cwd().anchor
    response = local_client.post("/api/workspaces", json={"path": root})
    body = assert_too_broad(response)
    assert "project" in body["message"]
    assert roots(local_client) == []  # T-C10: nothing was written

    # A concrete directory is still accepted right after the refusal.
    assert register(local_client, project)["path"] == str(project.resolve())


@pytest.mark.parametrize(
    "path",
    ["/System", "/System/Library", "/private/etc", "/usr/local/bin", "/Applications"],
)
def test_system_trees_are_too_broad(local_client: TestClient, project: Path, path: str) -> None:
    """T-C8: the system-tree prefixes (POSIX and the macOS `/private` targets)."""
    body = assert_too_broad(local_client.post("/api/workspaces", json={"path": path}))
    assert "system directory" in body["message"]
    assert roots(local_client) == []  # T-C10


def test_home_and_its_parents_are_too_broad(
    local_client: TestClient, fake_home: Path, tmp_path: Path
) -> None:
    """T-C7: `$HOME` and `dirname($HOME)` are refused; a child of them is not."""
    home_body = assert_too_broad(
        local_client.post("/api/workspaces", json={"path": str(fake_home)})
    )
    assert "home directory" in home_body["message"]
    assert_too_broad(local_client.post("/api/workspaces", json={"path": str(tmp_path)}))
    assert roots(local_client) == []  # T-C10

    # `/Users/other-user` is another user's home: just as wide, so just as refused.
    other = assert_too_broad(
        local_client.post("/api/workspaces", json={"path": "/Users/other-user"})
    )
    assert "user home directory" in other["message"]
    assert roots(local_client) == []


@pytest.mark.parametrize("path", ["/opt", "/Volumes", "/home", "/Users", "/tmp", "/var"])
def test_broad_anchors_themselves_are_refused(local_client: TestClient, path: str) -> None:
    """Anchors whose children may be projects (`/Volumes/SSD/repo`) are still refused."""
    # On macOS `/home` and `/Users` realpath under `/System/Volumes/Data`, so the
    # first rule that fires may be the system-tree one; the code is the contract.
    assert_too_broad(local_client.post("/api/workspaces", json={"path": path}))
    assert roots(local_client) == []  # T-C10


def test_a_child_of_a_broad_anchor_is_judged_on_its_own(local_client: TestClient) -> None:
    """T-C5 surrogate (no write permission under /opt here): the anchor rule only
    refuses the anchor itself — a child falls through to the existence check."""
    response = local_client.post("/api/workspaces", json={"path": "/tmp/nini-t706-does-not-exist"})
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "unprocessable"
    assert roots(local_client) == []


def test_the_workspaces_parent_is_too_broad(local_client: TestClient, workspace: Path) -> None:
    """T-C9: a root above the workspace would swallow it (deepest-root-wins)."""
    body = assert_too_broad(
        local_client.post("/api/workspaces", json={"path": str(workspace.parent)})
    )
    assert str(workspace) in body["message"]
    assert roots(local_client) == []  # T-C10


def test_a_subdirectory_of_the_workspace_is_allowed(
    local_client: TestClient, workspace: Path
) -> None:
    """T-C4: nested roots are the existing design (UNIQUE + idempotent upsert)."""
    nested = workspace / "src"
    root = register(local_client, nested)
    assert root["path"] == str(nested.resolve())
    assert roots(local_client) == [str(nested.resolve())]

    register(local_client, nested)  # a repeat POST does not fork a projects row
    projects = [item["path"] for item in local_client.get("/api/projects").json()["items"]]
    assert projects.count(str(nested.resolve())) == 1

    # A session can work in the nested root: it is in the writable set.
    session = local_client.post("/api/sessions", json={"cwd": str(nested)})
    assert session.status_code == 201, session.text
    assert session.json()["cwd"] == str(nested.resolve())


# ------------------------------------------------------------------ symlinks
def test_a_symlink_to_a_system_tree_is_refused(local_client: TestClient, fake_home: Path) -> None:
    """T-C11: `~/proj/out -> /etc` realpaths to `/private/etc` → refused."""
    link = fake_home / "proj" / "out"
    link.symlink_to("/etc", target_is_directory=True)
    body = assert_too_broad(local_client.post("/api/workspaces", json={"path": str(link)}))
    assert "system directory" in body["message"]
    assert roots(local_client) == []  # T-C10


def test_a_symlink_to_the_home_directory_is_refused(
    local_client: TestClient, fake_home: Path
) -> None:
    """T-C12: `~/link-home -> $HOME` is judged by its target, so it is refused."""
    link = fake_home / "link-home"
    link.symlink_to(fake_home, target_is_directory=True)
    body = assert_too_broad(local_client.post("/api/workspaces", json={"path": str(link)}))
    assert "home directory" in body["message"]
    assert roots(local_client) == []


def test_a_symlink_to_a_legal_target_stores_the_target(
    local_client: TestClient, fake_home: Path
) -> None:
    """T-C13: `~/link-ok -> ~/other` succeeds and `root.path` is the realpath."""
    link = fake_home / "link-ok"
    link.symlink_to(fake_home / "other", target_is_directory=True)
    root = register(local_client, link)
    assert root["path"] == str((fake_home / "other").resolve())
    assert root["path"] != str(link)


def test_a_dangling_symlink_is_unprocessable(local_client: TestClient, fake_home: Path) -> None:
    """T-C14: a broken link is a 422 `unprocessable`, never a 500."""
    link = fake_home / "broken"
    link.symlink_to(fake_home / "does-not-exist")
    response = local_client.post("/api/workspaces", json={"path": str(link)})
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "unprocessable"
    assert "not an existing directory" in body["message"]
    assert roots(local_client) == []


# ---------------------------------------------------------------------- auth
def test_register_without_a_token_is_401(app: Any, project: Path) -> None:
    """T-C15: no bearer token, no registration — whatever the client address is."""
    with TestClient(app, client=("192.0.2.7", 4444)) as anonymous:
        response = anonymous.post("/api/workspaces", json={"path": str(project)})
        removed = anonymous.delete("/api/workspaces", params={"path": str(project)})
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"
    assert removed.status_code == 401
    assert removed.json()["code"] == "unauthorized"


def test_a_relay_channel_with_a_wrong_proof_cannot_register(
    workspace: Path, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """T-C16: the handshake is refused *before* any frame, so no rpc.result exists.

    T1175: this used to be "close, then look again 50 ms later and hope nothing
    arrived". That is a bet on how fast the machine is, and the window only ever
    stops *us* from watching — a leak that lands after it is reported as "no
    leak", which is the one outcome this assertion exists to forbid. Every check
    below is anchored on something the product produces, never on a clock:

    * the *session task* of the refused channel — the only thing that can still
      write to it — has finished before anything is inspected. Note that
      `wait_closed()` alone is not enough: it polls `relay.channels`, and
      `_close_channel_local` pops a channel *before* it awaits that channel's
      task, so "gone from the dict" does not mean "cannot emit" in general;
    * the refusal leaves no background task behind, so there is no later moment
      at which a frame could still be produced — a check that looked once, later,
      would miss work the refusal left running;
    * on the wire, the machine said `{"t":"close"}` for this channel and never
      put another payload on it afterwards, and no `rpc.result` exists at all.
    """
    wide = tmp_path / "wide"
    wide.mkdir()

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            # Tasks that exist before the channel does. Anything new after this
            # point is the server reacting to this connection, so it must be
            # finished by the time the refusal has settled.
            before = set(asyncio.all_tasks())
            b.open()
            hello = json.loads((await b.wait_payloads(1))[0])
            session = b.relay.channels[CH].task
            client = E2EClient()
            b.push(client.init(hello))
            b.push({"t": "e2e.ready", "proof": b64e(proof(b"\x00" * 32, CLIENT_PROOF))})
            error = json.loads((await b.wait_payloads(2))[1])
            assert error["t"] == "error" and error["code"] == "e2e_failed", error

            # The channel is already closed: an rpc frame pushed now is dead data.
            b.push(
                {
                    "type": "rpc",
                    "id": "reg",
                    "method": "POST",
                    "path": "/api/workspaces",
                    "body": {"path": str(wide)},
                }
            )

            # Endpoint: the product's teardown, not a duration. Once this task is
            # done the connection has stopped emitting — by construction, not by
            # our having waited long enough. The 3 s is a hang guard for this
            # await, not an observation window.
            assert session is not None
            await asyncio.wait({session}, timeout=3.0)
            assert session.done(), "the refused channel's session never ended"
            assert CH not in b.relay.channels

            # Nothing may still be running that could write after the refusal.
            strays = [
                task
                for task in asyncio.all_tasks() - before
                if task is not asyncio.current_task() and not task.done()
            ]
            assert not strays, [task.get_name() for task in strays]

            wire = b.socket.sent
            closes = [
                index
                for index, message in enumerate(wire)
                if message.get("t") == "close" and message.get("ch") == CH
            ]
            assert closes, "the machine never told the relay this channel was over"
            after = [
                message
                for message in wire[closes[0] + 1 :]
                if message.get("t") == "frame" and message.get("ch") == CH
            ]
            assert after == [], after
            assert not any(b"rpc.result" in payload for payload in b.payloads())

    with caplog.at_level(logging.INFO, logger=AUDIT_LOGGER):
        asyncio.run(scenario())
    assert not any(
        record.getMessage().startswith("workspace registered path=") for record in caplog.records
    )


# ------------------------------------------------------------------- sessions
def test_session_cwd_in_registered_root(
    local_client: TestClient, project: Path, workspace: Path
) -> None:
    register(local_client, project)
    response = local_client.post("/api/sessions", json={"cwd": str(project)})
    assert response.status_code == 201, response.text
    assert response.json()["cwd"] == str(project.resolve())

    # A subdirectory of a registered root is allowed too.
    nested = local_client.post("/api/sessions", json={"cwd": str(project / "src")})
    assert nested.status_code == 201, nested.text
    assert nested.json()["cwd"] == str((project / "src").resolve())

    # The workspace itself never needs registering.
    inside = local_client.post("/api/sessions", json={"cwd": str(workspace / "src")})
    assert inside.status_code == 201


def test_session_cwd_outside_roots_is_403(local_client: TestClient, project: Path) -> None:
    response = local_client.post("/api/sessions", json={"cwd": str(project)})
    assert response.status_code == 403
    body = response.json()
    assert body["code"] == "root_not_allowed"
    assert str(project.resolve()) in body["message"]
    assert "POST /api/workspaces" in body["message"]


def test_session_cwd_tmp_works_only_after_registration(
    local_client: TestClient, tmp_path: Path
) -> None:
    """The original bug report: `{"cwd": "/tmp"}` used to be a hard 403."""
    scratch = tmp_path / "scratch"  # stand-in for /tmp (never write there)
    scratch.mkdir()
    assert local_client.post("/api/sessions", json={"cwd": str(scratch)}).status_code == 403
    register(local_client, scratch)
    assert local_client.post("/api/sessions", json={"cwd": str(scratch)}).status_code == 201


# ------------------------------------------------------------------------ pty
def test_pty_opens_in_registered_root(local_client: TestClient, project: Path) -> None:
    register(local_client, project)
    response = local_client.post("/api/pty", json={"cwd": str(project / "src"), "rows": 24})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["cwd"] == str((project / "src").resolve())
    # The fixture's TestClient runs the lifespan on exit, which stops every PTY.


def test_pty_outside_roots_is_403(local_client: TestClient, project: Path) -> None:
    response = local_client.post("/api/pty", json={"cwd": str(project)})
    assert response.status_code == 403
    body = response.json()
    # R4.2: the refusal carries the one-line fix, not just a status code.
    assert body["code"] == "root_not_allowed"
    assert body["hint"] == f"nini workspace add {project.resolve()}"
    assert "registered project root" in body["message"]


# -------------------------------------------------------------------- remove
def test_remove_is_idempotent_and_forgets_the_root(local_client: TestClient, project: Path) -> None:
    """T-C19: 200/removed:true, then 200/removed:false on the retry."""
    register(local_client, project)
    first = local_client.delete("/api/workspaces", params={"path": str(project)})
    assert first.status_code == 200, first.text
    assert first.json()["removed"] is True
    assert local_client.get("/api/workspaces").json()["roots"] == []

    again = local_client.delete("/api/workspaces", params={"path": str(project)})
    assert again.status_code == 200
    assert again.json()["removed"] is False

    # The directory is not writable any more: the same 403 as never registering.
    assert local_client.post("/api/sessions", json={"cwd": str(project)}).status_code == 403


def test_remove_refuses_a_root_with_sessions(local_client: TestClient, project: Path) -> None:
    """T-C20 (no force): 409 root_in_use with the first five sessions."""
    register(local_client, project)
    for index in range(6):
        created = local_client.post(
            "/api/sessions", json={"cwd": str(project), "title": f"s{index}"}
        )
        assert created.status_code == 201, created.text

    response = local_client.delete("/api/workspaces", params={"path": str(project)})
    assert response.status_code == 409
    body = response.json()
    assert body["code"] == "root_in_use"
    assert body["details"]["total"] == 6
    assert len(body["details"]["sessions"]) == 5  # the first five, not all six
    assert body["hint"].endswith("--force")
    # Still registered, still writable.
    assert [row["path"] for row in local_client.get("/api/workspaces").json()["roots"]]


def test_remove_force_keeps_the_sessions_byte_for_byte(
    local_client: TestClient, project: Path
) -> None:
    """T-C20 (force): the root is forgotten, the session's cwd is untouched."""
    register(local_client, project)
    session = local_client.post("/api/sessions", json={"cwd": str(project)}).json()
    forced = local_client.delete("/api/workspaces", params={"path": str(project), "force": True})
    assert forced.status_code == 200, forced.text
    assert forced.json()["removed"] is True
    # The session is untouched: the very same cwd bytes, still readable.
    kept = local_client.get(f"/api/sessions/{session['id']}").json()
    assert kept["cwd"].encode() == session["cwd"].encode()
    assert kept["cwd"] == str(project.resolve())


def test_workspace_itself_cannot_be_removed(local_client: TestClient, workspace: Path) -> None:
    """T-C21: the daemon workspace is always a root."""
    response = local_client.delete("/api/workspaces", params={"path": str(workspace)})
    assert response.status_code == 409
    assert response.json()["code"] == "workspace_not_removable"


def test_remove_from_a_remote_address_is_authorised(
    remote_client: TestClient, fake_home: Path
) -> None:
    """T-C19/T-C21 symmetry: DELETE uses the same rule as POST (D4)."""
    target = fake_home / "proj"
    register(remote_client, target)

    forced = remote_client.delete("/api/workspaces", params={"path": str(target), "force": True})
    assert forced.status_code == 200, forced.text
    assert forced.json()["removed"] is True

    workspace = remote_client.app.state.settings.workspace
    kept = remote_client.delete("/api/workspaces", params={"path": str(workspace)})
    assert kept.status_code == 409
    assert kept.json()["code"] == "workspace_not_removable"


def test_remove_requires_a_path(local_client: TestClient) -> None:
    assert local_client.delete("/api/workspaces").status_code == 422


# --------------------------------------------------------------------- audit
def test_registration_and_removal_write_one_audit_line_each(
    local_client: TestClient, project: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """ADR §3.6: one structured line per successful write, no header, no event."""
    with caplog.at_level(logging.INFO, logger=AUDIT_LOGGER):
        register(local_client, project)
        local_client.delete("/api/workspaces", params={"path": str(project)})

    messages = [record.getMessage() for record in caplog.records if record.name == AUDIT_LOGGER]
    resolved = str(project.resolve())
    registered = [m for m in messages if m.startswith("workspace registered path=")]
    removed = [m for m in messages if m.startswith("workspace removed path=")]
    assert len(registered) == 1, messages
    assert len(removed) == 1, messages
    assert resolved in registered[0]
    assert resolved in removed[0]


def test_a_registered_root_is_listed_as_a_project_and_resolves(
    local_client: TestClient, project: Path
) -> None:
    """A newly added directory has no sessions yet, but the switcher must see it."""
    root = register(local_client, project)
    items = local_client.get("/api/projects").json()["items"]
    by_path = {item["path"]: item for item in items}
    assert root["path"] in by_path, "the registered root is a project row"
    assert by_path[root["path"]]["sessions"] == 0
