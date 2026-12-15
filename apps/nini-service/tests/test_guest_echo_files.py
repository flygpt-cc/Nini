"""T836 — a guest may read **the echo bucket's files**, and nothing else on disk.

T803 gave a guest a much smaller file root set (the echo bucket plus the cwds of
sessions it created), but `FileService.is_private` refused `$NINI_HOME` and
everything below it — and the echo bucket lives at `$NINI_HOME/echo`. The result
was a visitor who could *chat* in the echo area but could not open a single file
in it: the one directory T803 had decided a guest may address was unreachable.

This round carves exactly one subtree out of that refusal, and only when the
actor's :class:`~nini_service.scope.SessionScope` holds a visible echo session
(one rule, `SessionScope.may_see_row`, not a second copy of it):

    guest  →  $NINI_HOME/echo/**      (iff a stored echo session is in scope)
    guest  →  $NINI_HOME/**           still `403 path_escape`
    host   →  $NINI_HOME/**           still `403 path_escape`  (contract §41.6)
    symlink / `..` out of the bucket  still `403 path_escape`
    another code's session id         `404 not_found`  (§43: never `403`)

The tests drive the real rpc/ASGI stack (a guest only exists inside it), once on
the in-memory runtime and once on the **real core store** — because the bucket
probe reads stored rows (`project_id == "echo"`), and the two runtimes enumerate
them differently (`list_sessions_page` vs `list_sessions`).
"""

from __future__ import annotations

import base64
from pathlib import Path
from typing import Any

import pytest
from nini_service.rpc import handle_rpc

pytestmark = pytest.mark.asyncio

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
GUEST_B = {"kind": "guest", "code_id": "code-B", "channel": "ch-b"}
HOST: dict[str, Any] | None = None

PNG = b"\x89PNG\r\n\x1a\n" + bytes(range(64))


# --------------------------------------------------------------------- helpers
def _frame(method: str, path: str, body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = HOST,
) -> dict[str, Any]:
    return await handle_rpc(app, _frame(method, path, body), actor)


def _home(app: Any) -> Path:
    return Path(app.state.settings.home)


def _seed_bucket(app: Any) -> Path:
    """`$NINI_HOME/echo` with one text file and one binary file (0700 like prod).

    Also plants `$NINI_HOME/nini.db` so "the file next door" is a real byte
    source a leak would hand over.
    """
    home = _home(app)
    home.mkdir(parents=True, exist_ok=True)
    (home / "nini.db").write_text("secret", encoding="utf-8")
    bucket = home / "echo"
    bucket.mkdir(exist_ok=True)
    (bucket / "notes.txt").write_text("echo hello\n", encoding="utf-8")
    (bucket / "shot.png").write_bytes(PNG)
    (bucket / "sub").mkdir(exist_ok=True)
    (bucket / "sub" / "deep.txt").write_text("deep\n", encoding="utf-8")
    return bucket


async def _echo_session(app: Any) -> Any:
    """One stored echo row — what makes the bucket visible (T803's rule)."""
    return await app.state.runtime.create_session(title="echo", project_marker="echo")


async def _host_session(app: Any) -> Any:
    return await app.state.runtime.create_session(title="host work")


# ------------------------------------------------------- 1. the bucket is open
async def test_guest_reads_the_echo_bucket(app: Any) -> None:
    bucket = _seed_bucket(app)
    await _echo_session(app)

    read = await _call(app, "GET", "/api/files/content?path=notes.txt", actor=GUEST_A)
    assert read["status"] == 200, read
    assert read["body"]["content"] == "echo hello\n"
    assert read["body"]["path"] == "notes.txt"

    # Nested paths resolve inside the bucket, not against the daemon workspace.
    deep = await _call(app, "GET", "/api/files/content?path=sub/deep.txt", actor=GUEST_A)
    assert deep["status"] == 200, deep
    assert deep["body"]["content"] == "deep\n"

    # Listing the bucket is the same judgement (tree goes through `_files_of`).
    tree = await _call(app, "GET", "/api/files/tree?path=.&depth=1", actor=GUEST_A)
    assert tree["status"] == 200, tree
    names = {row["name"] for row in tree["body"]["children"]}
    assert {"notes.txt", "shot.png", "sub"} <= names

    # The binary pipe (§41) really carries the bytes — base64 over rpc, because
    # a PNG is not UTF-8 text.
    raw = await _call(app, "GET", "/api/files/raw?path=shot.png", actor=GUEST_A)
    assert raw["status"] == 200, raw
    assert raw["body"]["content_type"] == "image/png"
    assert base64.b64decode(raw["body"]["base64"]) == bucket.joinpath("shot.png").read_bytes()


async def test_echo_bucket_stays_closed_without_a_visible_echo_session(app: Any) -> None:
    """The carve-out is *not* a path rule: it needs a visible echo session.

    The directory exists and holds bytes, but no echo row is in scope — so the
    pre-T836 refusal must stand (same shape a T803 client already handles).
    """
    bucket = _seed_bucket(app)
    assert bucket.joinpath("notes.txt").exists()

    refused = await _call(app, "GET", "/api/files/content?path=notes.txt", actor=GUEST_A)
    assert refused["status"] == 403, refused
    assert refused["body"]["code"] == "path_escape", refused
    raw = await _call(app, "GET", "/api/files/raw?path=shot.png", actor=GUEST_A)
    assert raw["status"] == 403, raw
    assert raw["body"]["code"] == "path_escape", raw


async def test_a_pinned_echo_session_still_opens_the_bucket(app: Any) -> None:
    """Pinning lifts a row out of the ordinary page (§32) — it must not close the door.

    The visitor area is exactly the kind of row a host pins. Both stores exclude
    pinned rows from the normal page, so the probe reads the pinned list too.
    """
    _seed_bucket(app)
    row = await _echo_session(app)
    await app.state.runtime.pin_session(row.id, True)
    got = await _call(app, "GET", "/api/files/content?path=notes.txt", actor=GUEST_A)
    assert got["status"] == 200, got
    assert got["body"]["content"] == "echo hello\n"


# ------------------------------------------- 2. everything around it stays shut
async def test_guest_cannot_leave_the_echo_bucket(app: Any) -> None:
    _seed_bucket(app)
    await _echo_session(app)
    home = _home(app)

    # `..` inside `path` … (the text routes keep their historical `forbidden`
    # code for a containment escape — only the *status* is the contract here)
    climb = await _call(app, "GET", "/api/files/content?path=../nini.db", actor=GUEST_A)
    assert climb["status"] == 403, climb
    assert climb["body"]["code"] in {"forbidden", "path_escape"}, climb

    # … the parent directory named as `?root=` …
    explicit = await _call(
        app, "GET", f"/api/files/content?path=nini.db&root={home}", actor=GUEST_A
    )
    assert explicit["status"] == 403, explicit
    assert explicit["body"]["code"] == "path_escape", explicit

    # … and a `?root=` that only *starts* under the bucket.
    dotdot = await _call(
        app, "GET", f"/api/files/tree?path=.&root={home / 'echo' / '..'}", actor=GUEST_A
    )
    assert dotdot["status"] == 403, dotdot
    assert dotdot["body"]["code"] == "path_escape", dotdot


async def test_symlink_out_of_the_echo_bucket_is_a_path_escape(app: Any) -> None:
    """A link is not a second door: `realpath` first, containment second.

    Two shapes: into the home (the token/db directory), and above the home
    (the temp root that holds it) — `..`-by-link of the very boundary T836
    opens.
    """
    bucket = _seed_bucket(app)
    await _echo_session(app)
    home = _home(app)
    (bucket / "to-home").symlink_to(home)
    (bucket / "above").symlink_to(home.parent)

    for path in ("to-home/nini.db", "above/home/nini.db"):
        got = await _call(app, "GET", f"/api/files/content?path={path}", actor=GUEST_A)
        assert got["status"] == 403, (path, got)
        assert got["body"]["code"] in {"forbidden", "path_escape"}, (path, got)
        raw = await _call(app, "GET", f"/api/files/raw?path={path}", actor=GUEST_A)
        assert raw["status"] == 403, (path, raw)
        assert raw["body"]["code"] == "path_escape", (path, raw)
    # A link that resolves back *inside* the bucket is the same file, not a
    # second door — `realpath` decides, and the answer must stay 200.
    loop = await _call(app, "GET", "/api/files/content?path=to-home/echo/notes.txt", actor=GUEST_A)
    assert loop["status"] == 200, loop
    assert loop["body"]["content"] == "echo hello\n"
    # … while a *file* beside the links is still readable: the refusal is the
    # link target, not "this directory is now poisoned".
    ok = await _call(app, "GET", "/api/files/content?path=notes.txt", actor=GUEST_A)
    assert ok["status"] == 200, ok


# -------------------------------------------------------- 3. the host is as before
async def test_host_still_cannot_read_the_private_home(app: Any) -> None:
    """Contract §41.6 — regression of the T812 assertion, unchanged by T836.

    The host actor is `None` over rpc and owns no scope narrowing: it is the
    pre-T803 rule byte for byte, and the carve-out must not leak into it (the
    `token` file and `nini.db` live one level above the bucket). The text routes
    keep their historical `forbidden` code for a containment escape; the private
    home and the binary route answer `path_escape`.
    """
    _seed_bucket(app)
    await _echo_session(app)
    home = _home(app)
    cases = (
        (f"/api/files/content?path=notes.txt&root={home / 'echo'}", "path_escape"),
        (f"/api/files/content?path={home / 'echo' / 'notes.txt'}", "forbidden"),
        (f"/api/files/tree?path=.&root={home / 'echo'}", "path_escape"),
        (f"/api/files/tree?path={home}", "forbidden"),
        (f"/api/files/raw?path=shot.png&root={home / 'echo'}", "path_escape"),
        (f"/api/files/raw?path={home / 'echo' / 'shot.png'}", "path_escape"),
        (f"/api/files/raw?path={home / 'nini.db'}", "path_escape"),
    )
    for path, code in cases:
        got = await _call(app, "GET", path, actor=HOST)
        assert got["status"] == 403, (path, got)
        assert got["body"]["code"] == code, (path, got)


# ------------------------------------------------ 4. another code's session → 404
async def test_another_codes_session_is_404_not_403(app: Any) -> None:
    """§43: an id outside the actor's scope answers "unknown", never "denied".

    A 403 would confirm the id exists. Guest B asks for guest A's own (non-echo)
    session — that directory is A's, and B must not learn it is there.
    """
    _seed_bucket(app)
    await _echo_session(app)
    workspace = Path(app.state.settings.workspace)
    app.state.guest_policy.set_code(
        "code-A", {"sessions.create": "allow", "projects.select": "allow"}
    )
    mine = await _call(
        app,
        "POST",
        "/api/sessions",
        {"title": "A workdir", "cwd": str(workspace)},
        actor=GUEST_A,
    )
    assert mine["status"] == 201, mine
    own_id = mine["body"]["id"]
    host_work = await _host_session(app)

    for sid in (own_id, host_work.id, "ses_does_not_exist"):
        got = await _call(
            app, "GET", f"/api/files/content?path=hello.txt&session={sid}", actor=GUEST_B
        )
        assert got["status"] == 404, (sid, got)
        assert got["body"]["code"] == "not_found", (sid, got)

    # … and the owner still reads its own directory (no regression of T803).
    ok = await _call(
        app, "GET", f"/api/files/content?path=hello.txt&session={own_id}", actor=GUEST_A
    )
    assert ok["status"] == 200, ok
    assert ok["body"]["content"] == "hello\n"

    # Deliberate distinction (§45.3): an **echo** session is shared, so guest B
    # may name the one A sees — the answer is the bucket, not "unknown". The 404
    # above is about ids B may not see at all; it is not "any id but my own".
    shared = await _echo_session(app)
    shared_read = await _call(
        app, "GET", f"/api/files/content?path=notes.txt&session={shared.id}", actor=GUEST_B
    )
    assert shared_read["status"] == 200, shared_read


async def test_a_guest_reads_a_file_under_another_guests_echo_session(app: Any) -> None:
    """T1002 permanent assertion: the echo bucket is **shared** (2026-12-13 拍板 A).

    `sees_echo_bucket()` opens the whole `$NINI_HOME/echo` root (`_guest_files_of`
    uses `echo_root`, not a per-session subdirectory), so guest B reading a path
    while naming guest A's echo session gets the same 200 as no `?session=`.
    Flipping the product choice to per-session isolation would require making
    this assertion 404 on purpose — it is deliberately named so a reviewer sees
    which choice is in force.
    """
    _seed_bucket(app)
    bucket = _home(app) / "echo"
    (bucket / "a-echo.txt").write_text("A's shared creation\n", encoding="utf-8")
    app.state.guest_policy.set_code("code-A", {"sessions.create": "allow"})
    made = await _call(app, "POST", "/api/sessions", {"title": "A echo"}, actor=GUEST_A)
    assert made["status"] == 201, made
    a_session = made["body"]["id"]

    read = await _call(
        app,
        "GET",
        f"/api/files/content?path=a-echo.txt&session={a_session}",
        actor=GUEST_B,
    )
    assert read["status"] == 200, read
    assert read["body"]["content"] == "A's shared creation\n"


async def test_guest_can_read_the_bucket_through_its_own_echo_session(app: Any) -> None:
    """A guest's own echo session names the shared bucket — same answer as no id."""
    _seed_bucket(app)
    app.state.guest_policy.set_code("code-A", {"sessions.create": "allow"})
    made = await _call(app, "POST", "/api/sessions", {"title": "my echo"}, actor=GUEST_A)
    assert made["status"] == 201, made
    sid = made["body"]["id"]
    got = await _call(app, "GET", f"/api/files/content?path=notes.txt&session={sid}", actor=GUEST_A)
    assert got["status"] == 200, got
    assert got["body"]["content"] == "echo hello\n"


# --------------------------------------------- 5. the real store, not just the stub
async def test_the_same_answers_on_the_core_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Production shape: `SqliteRuntime` (the echo row's cwd is `$NINI_HOME/echo`).

    The stub keeps an echo session's cwd as `None`, so "the guest's own echo
    session names the bucket" is only exercised here — and the bucket probe takes
    the `store.list_sessions_page(project_id=…)` branch instead of
    `runtime.list_sessions()`.
    """
    core_api = pytest.importorskip("nini_core.api")
    from nini_service.app import create_app
    from nini_service.config import Settings

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "hello.txt").write_text("hello\n", encoding="utf-8")
    home = tmp_path / "home"
    monkeypatch.setenv("NINI_HOME", str(home))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    runtime = core_api.SqliteRuntime(
        db_path=tmp_path / "core.db", workspace=workspace, identity_home=home
    )
    app = create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )
    # The store is opened by the lifespan (`SqliteStore.open()`), exactly as a
    # real daemon does; without it `create_session` raises.
    async with app.router.lifespan_context(app):
        bucket = _seed_bucket(app)
        row = await runtime.create_session(title="echo", project_marker="echo")
        assert Path(row.cwd) == bucket, row.cwd  # the data layer's own bucket path

        read = await _call(app, "GET", "/api/files/content?path=notes.txt", actor=GUEST_A)
        assert read["status"] == 200, read
        assert read["body"]["content"] == "echo hello\n"
        raw = await _call(app, "GET", "/api/files/raw?path=shot.png", actor=GUEST_A)
        assert raw["status"] == 200, raw
        assert base64.b64decode(raw["body"]["base64"]) == (bucket / "shot.png").read_bytes()

        # A guest's own echo session (whose cwd *is* the bucket) reads the same
        # bytes, and the home itself stays refused for that same guest.
        sibling = await runtime.create_session(
            title="A echo", project_marker="echo", owner_code_id="code-A"
        )
        via_session = await _call(
            app,
            "GET",
            f"/api/files/content?path=notes.txt&session={sibling.id}",
            actor=GUEST_A,
        )
        assert via_session["status"] == 200, via_session
        refused = await _call(
            app, "GET", f"/api/files/content?path=nini.db&root={home}", actor=GUEST_A
        )
        assert refused["status"] == 403, refused
        assert refused["body"]["code"] == "path_escape", refused
