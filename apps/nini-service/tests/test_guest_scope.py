"""T803 — guest data scope: the row-level visibility rule and the event filter.

T802 answered *"may this actor call this route"*; it deliberately left *"which
sessions may it see"* open, so a paired guest could read every session on the
machine and `/ws` replayed every project's events to it. This round closes that
with one rule, `nini_service.scope.SessionScope`:

    guest sees = project_id == "echo"          # the shared visitor area
               | owner_code_id == actor.code_id  # the visitor's own session
    host sees  = everything

Every test below drives the real ASGI/rpc stack (the same `handle_rpc` the relay
uses) and the real `serve_stream`, so a route that forgot the scope, or an event
path that filters only the replay (or only the live tail), fails here.

The `app` fixture is the in-memory stub runtime; `make_app`'s echo filing gives
us both kinds of session without a real project table:

* ``create_session(title=…)``                 → `project_id = None` (host work)
* ``create_session(project_marker="echo")``   → `project_id = "echo"` (shared)
* ``create_session(project_marker="echo", owner_code_id=…)`` → a guest's own
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from nini_service.rpc import handle_rpc
from nini_service.ws import serve_stream

pytestmark = pytest.mark.asyncio

GUEST_A = {"kind": "guest", "code_id": "code-A", "channel": "ch-a"}
GUEST_B = {"kind": "guest", "code_id": "code-B", "channel": "ch-b"}
HOST: dict[str, Any] | None = None


# --------------------------------------------------------------------- helpers
def _frame(method: str, path: str, fid: str = "r", body: Any = None) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": fid, "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return frame


async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = HOST,
    fid: str = "r",
) -> dict[str, Any]:
    return await handle_rpc(app, _frame(method, path, fid, body), actor)


def _ids(listed: dict[str, Any]) -> list[str]:
    return [item["id"] for item in listed["body"]["items"]]


def _pinned_ids(listed: dict[str, Any]) -> list[str]:
    return [item["id"] for item in listed["body"].get("pinned") or []]


class FakeSocket:
    """The four `SocketLike` methods `serve_stream` needs, plus a feed."""

    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []
        self._incoming: asyncio.Queue[str | None] = asyncio.Queue()

    async def send_json(self, data: Any) -> None:
        self.frames.append(data)

    async def send_text(self, text: str) -> None:
        return None

    async def receive_text(self) -> str:
        item = await self._incoming.get()
        if item is None:
            raise RuntimeError("socket closed")
        return item

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self._incoming.put_nowait(None)

    def feed(self, payload: dict[str, Any]) -> None:
        self._incoming.put_nowait(json.dumps(payload))

    # -- assertions -----------------------------------------------------
    def types(self) -> list[str]:
        return [str(frame.get("type")) for frame in self.frames]

    def sessions(self) -> set[str]:
        return {str(f["session"]) for f in self.frames if f.get("session")}

    def of(self, type_: str) -> list[dict[str, Any]]:
        return [frame for frame in self.frames if frame.get("type") == type_]


async def _until(predicate, timeout: float = 3.0) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out")


@contextlib.asynccontextmanager
async def guest_stream(
    app: Any, actor: dict[str, Any] | None, since: int = 0
) -> AsyncIterator[FakeSocket]:
    """Open a guest stream and wait on a real product event (`server.hello`).

    T1207: this helper used to call `_settle()` (3 x 20 ms = a fixed 60 ms
    window named like "wait for stability"). Every wait here now checks a
    condition with `_until` (a deadline-bounded wait whose timeout raises, never
    an observation window), and tests that assert "nothing arrived" publish a
    later allowed sentinel and wait for *that* (stream order proves the earlier
    forbidden frame would already have been delivered).
    """
    socket = FakeSocket()
    task = asyncio.create_task(serve_stream(socket, app, since, actor))
    try:
        await _until(lambda: any(f.get("type") == "server.hello" for f in socket.frames))
        yield socket
    finally:
        await socket.close()
        task.cancel()
        with contextlib.suppress(BaseException):
            await task


@pytest_asyncio.fixture
async def live_app(app: Any) -> AsyncIterator[Any]:
    """The app with its lifespan running (the event bus is only open inside it)."""
    async with app.router.lifespan_context(app):
        yield app


async def _echo_session(app: Any, *, owner: str | None = None, title: str = "echo") -> Any:
    return await app.state.runtime.create_session(
        title=title, project_marker="echo", owner_code_id=owner
    )


async def _host_session(app: Any, title: str = "host work") -> Any:
    return await app.state.runtime.create_session(title=title)


# ------------------------------------------------------- 1. list / visibility
async def test_a_guest_sees_echo_and_its_own_but_not_host_work(app: Any) -> None:
    runtime = app.state.runtime
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="shared note")
    mine = await _echo_session(app, owner="code-A", title="A's own")

    # Host: the unfiltered page, exactly as before T803 (nothing dropped).
    host_list = await _call(app, "GET", "/api/sessions")
    assert host_list["status"] == 200
    assert set(_ids(host_list)) == {host_work.id, shared.id, mine.id}

    # Guest A: echo bucket (shared + own echo row), never the host's work.
    a_list = await _call(app, "GET", "/api/sessions", actor=GUEST_A)
    assert a_list["status"] == 200
    assert set(_ids(a_list)) == {shared.id, mine.id}
    assert host_work.id not in _ids(a_list)

    # Guest B: the same echo area — this is a shared bucket, not "only my own".
    b_list = await _call(app, "GET", "/api/sessions", actor=GUEST_B)
    assert set(_ids(b_list)) == {shared.id, mine.id}
    # ... and B really can open A's echo session (the card's "所有访客都能看到
    # 其中同一个会话").
    for sid in (shared.id, mine.id):
        read = await _call(app, "GET", f"/api/sessions/{sid}", actor=GUEST_B)
        assert read["status"] == 200, read

    # Subagent rows never enter the guest's page, even with `include=all`.
    child = await runtime.create_session(
        title="child", project_marker="echo", parent_id=shared.id, label="explorer"
    )
    a_all = await _call(app, "GET", "/api/sessions?include=all", actor=GUEST_A)
    assert child.id not in _ids(a_all)
    host_all = await _call(app, "GET", "/api/sessions?include=all")
    assert child.id in _ids(host_all)


async def test_owner_code_id_decides_a_non_echo_session(app: Any) -> None:
    """The second half of the OR: a session outside echo is its owner's only."""
    runtime = app.state.runtime
    a_own = await runtime.create_session(
        title="A in a project", cwd=str(app.state.settings.workspace), owner_code_id="code-A"
    )
    assert a_own.project_id is None  # a real directory, not the echo bucket

    a_read = await _call(app, "GET", f"/api/sessions/{a_own.id}", actor=GUEST_A)
    assert a_read["status"] == 200, a_read
    # T918: the digest stays stored; the wire names no code_id / owner_code_id.
    assert "owner_code_id" not in a_read["body"], a_read

    b_read = await _call(app, "GET", f"/api/sessions/{a_own.id}", actor=GUEST_B)
    assert b_read["status"] == 404, b_read
    assert b_read["body"]["code"] != "guest_forbidden"

    host_read = await _call(app, "GET", f"/api/sessions/{a_own.id}")
    assert host_read["status"] == 200
    assert "owner_code_id" not in host_read["body"]


async def test_pinned_block_uses_the_same_filter(app: Any) -> None:
    runtime = app.state.runtime
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="pinned echo")
    await runtime.pin_session(host_work.id)
    await runtime.pin_session(shared.id)

    host_list = await _call(app, "GET", "/api/sessions")
    assert set(_pinned_ids(host_list)) == {host_work.id, shared.id}
    guest_list = await _call(app, "GET", "/api/sessions", actor=GUEST_A)
    assert _pinned_ids(guest_list) == [shared.id]


async def test_snapshot_and_messages_are_scoped(app: Any) -> None:
    host_work = await _host_session(app)
    for path in (
        f"/api/sessions/{host_work.id}/snapshot",
        f"/api/sessions/{host_work.id}/messages",
        f"/api/sessions/{host_work.id}/children",
    ):
        guest = await _call(app, "GET", path, actor=GUEST_A)
        assert guest["status"] == 404, (path, guest)
        host = await _call(app, "GET", path)
        assert host["status"] in (200, 501), (path, host)  # 501 = no hook on stub


# ------------------------------------------------- 2. create: default + owner
async def test_guest_create_is_denied_until_the_host_grants_it(app: Any) -> None:
    denied = await _call(app, "POST", "/api/sessions", {"title": "nope"}, actor=GUEST_A)
    assert denied["status"] == 403, denied
    assert denied["body"]["capability"] == "sessions.create"
    assert app.state.runtime._sessions == {}

    app.state.guest_policy.set_code("code-A", {"sessions.create": "allow"})
    created = await _call(app, "POST", "/api/sessions", {"title": "mine"}, actor=GUEST_A)
    assert created["status"] == 201, created
    sid = created["body"]["id"]
    # Stored, not just echoed back: `owner_code_id` is the guest's digest.
    stored = app.state.runtime._sessions[sid]
    assert stored.owner_code_id == "code-A"
    assert "owner_code_id" not in created["body"]
    # Visible to its owner; and (echo bucket) to the other visitor as well.
    assert (await _call(app, "GET", f"/api/sessions/{sid}", actor=GUEST_A))["status"] == 200
    assert (await _call(app, "GET", f"/api/sessions/{sid}", actor=GUEST_B))["status"] == 200
    # A host-created session carries no owner and keeps the pre-T803 wire shape.
    host_created = await _call(app, "POST", "/api/sessions", {"title": "host"})
    assert host_created["status"] == 201
    assert "owner_code_id" not in host_created["body"]
    assert app.state.runtime._sessions[host_created["body"]["id"]].owner_code_id is None


# ------------------------------------------------------ 3. 404, never a 403
async def test_out_of_scope_session_is_indistinguishable_from_an_unknown_id(app: Any) -> None:
    host_work = await _host_session(app)
    hidden = await _call(app, "GET", f"/api/sessions/{host_work.id}", actor=GUEST_A)
    unknown = await _call(app, "GET", "/api/sessions/ses_doesnotexist", actor=GUEST_A)
    assert hidden["status"] == 404, hidden
    assert hidden["status"] != 403  # a 403 would confirm the id exists
    # Same code (and same body shape) as the unknown id: the only difference is
    # the id the caller itself supplied.
    assert hidden["body"]["code"] == unknown["body"]["code"] == "not_found"
    assert set(hidden["body"]) == set(unknown["body"])

    # The prompt route answers the same 404 (an invisible session is not a
    # prompt target).
    prompted = await _call(
        app, "POST", f"/api/sessions/{host_work.id}/prompt", {"text": "hi"}, actor=GUEST_A
    )
    assert prompted["status"] == 404, prompted


# ------------------------------------------------------ 4. search / favourites
async def test_search_hits_are_scoped(app: Any) -> None:
    runtime = app.state.runtime
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="searchable")
    await runtime.prompt(host_work.id, "needle-in-host-work")
    await runtime.prompt(shared.id, "needle-in-echo")

    host = await _call(app, "GET", "/api/search?q=needle")
    assert host["status"] == 200, host
    assert {item["sessionId"] for item in host["body"]["items"]} == {host_work.id, shared.id}

    guest = await _call(app, "GET", "/api/search?q=needle", actor=GUEST_A)
    assert guest["status"] == 200, guest
    assert {item["sessionId"] for item in guest["body"]["items"]} == {shared.id}


async def test_favourites_are_scoped(app: Any) -> None:
    runtime = app.state.runtime
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="fav echo")
    host_message = await runtime.prompt(host_work.id, "host turn")
    echo_message = await runtime.prompt(shared.id, "echo turn")

    saved_host = await _call(
        app,
        "POST",
        "/api/favorites",
        {"id": str(host_message), "sessionId": host_work.id, "text": "host text"},
    )
    assert saved_host["status"] == 200, saved_host
    saved_echo = await _call(
        app,
        "POST",
        "/api/favorites",
        {"id": str(echo_message), "sessionId": shared.id, "text": "echo text"},
        actor=GUEST_A,
    )
    assert saved_echo["status"] == 200, saved_echo

    host_list = await _call(app, "GET", "/api/favorites")
    assert {item["id"] for item in host_list["body"]["items"]} == {host_message, echo_message}

    guest_list = await _call(app, "GET", "/api/favorites", actor=GUEST_A)
    assert [item["id"] for item in guest_list["body"]["items"]] == [echo_message]

    # A guest cannot favourite, delete or clear a row belonging to a session it
    # cannot see (the delete answers the idempotent `removed: false`).
    refused = await _call(
        app,
        "POST",
        "/api/favorites",
        {"id": "msg_x", "sessionId": host_work.id, "text": "copy"},
        actor=GUEST_A,
    )
    assert refused["status"] == 404, refused
    kept = await _call(app, "DELETE", f"/api/favorites/{host_message}", actor=GUEST_A)
    assert kept["body"]["removed"] is False, kept
    cleared = await _call(app, "DELETE", "/api/favorites", actor=GUEST_A)
    assert cleared["status"] == 200
    host_list = await _call(app, "GET", "/api/favorites")
    assert {item["id"] for item in host_list["body"]["items"]} == {host_message}


# ------------------------------------------------------------- 5. event stream
async def test_ws_replay_and_live_both_filter_by_scope(live_app: Any) -> None:
    app = live_app
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="watched")

    async with guest_stream(app, GUEST_A) as socket:
        # Replay: the echo session.created is there, the host's is not.
        await _until(lambda: shared.id in socket.sessions())
        replayed = socket.frames
        assert shared.id in socket.sessions()
        assert host_work.id not in socket.sessions(), replayed
        # Every replayed envelope keeps the contract §1 shape.
        for event in replayed:
            assert {"v", "seq", "ts", "type", "session", "data"} <= set(event)

        # Live: one event on each session; only the visible one arrives.
        await app.state.stream.publish("message.created", host_work.id, {"x": 1})
        await app.state.stream.publish("message.created", shared.id, {"x": 2})
        await _until(lambda: socket.of("message.created"))
        # Frame order is the product's seq order: the allowed `shared` frame
        # (seq N+1) arrives only after the filtered `host_work` frame (seq N)
        # would have been sent, so no observation window is needed here.
        assert [f["session"] for f in socket.of("message.created")] == [shared.id]

        # Host-only families never reach a guest at all. Wait for a later
        # allowed sentinel frame instead of sleeping: if `file.changed` /
        # `favorites.changed` leaked (even late), it precedes the sentinel in
        # seq order and is already in `socket.frames` when the sentinel lands.
        await app.state.stream.publish("file.changed", None, {"path": "/etc/passwd"})
        await app.state.stream.publish("favorites.changed", None, {"id": "msg_hidden"})
        await app.state.stream.publish("message.created", shared.id, {"sentinel": True})
        await _until(
            lambda: any(f.get("data", {}).get("sentinel") for f in socket.of("message.created"))
        )
        assert not socket.of("file.changed")
        assert not socket.of("favorites.changed")


async def test_the_filter_survives_a_resync(live_app: Any) -> None:
    """A rebuild must not hand the connection an unfiltered replay."""
    app = live_app
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="after resync")
    for index in range(3):
        await app.state.stream.publish("message.created", host_work.id, {"n": index})

    # Shrink the replay window so `since=0` MUST answer `resync.required`.
    previous = app.state.stream.replay_limit
    app.state.stream.replay_limit = 1
    try:
        async with guest_stream(app, GUEST_A, since=0) as socket:
            await _until(lambda: socket.of("resync.required"))
            resync = socket.of("resync.required")[0]
            assert resync["session"] is None  # control frame, not a session event
            # The resync path must not leak the hidden backlog it refused to replay.
            assert host_work.id not in socket.sessions(), socket.frames
            assert not socket.of("message.created")

            # And the live tail after the resync is filtered by the same rule.
            await app.state.stream.publish("message.created", host_work.id, {"after": 1})
            await app.state.stream.publish("message.created", shared.id, {"after": 2})
            # Seq order: the filtered host frame was published before `shared`;
            # once the allowed frame lands, a leak would already be visible.
            await _until(lambda: socket.of("message.created"))
            assert [f["session"] for f in socket.of("message.created")] == [shared.id]
    finally:
        app.state.stream.replay_limit = previous


async def test_guest_denied_never_crosses_to_another_guest(live_app: Any) -> None:
    app = live_app
    async with guest_stream(app, GUEST_A) as a, guest_stream(app, GUEST_B) as b:
        await app.state.stream.publish("guest.denied", None, {"code_id": "code-B", "x": 1})
        await app.state.stream.publish("guest.denied", None, {"code_id": "code-A", "x": 2})
        # Wait until BOTH allowed deliveries happened (each has its own event);
        # a leak of the other guest's frame would precede the allowed one in
        # seq order and be present in the same list.
        await _until(lambda: a.of("guest.denied") and b.of("guest.denied"))
        assert [f["data"]["code_id"] for f in a.of("guest.denied")] == ["code-A"]
        assert [f["data"]["code_id"] for f in b.of("guest.denied")] == ["code-B"]

    # The host sees both (audit is a host right).
    async with guest_stream(app, None) as host:
        await app.state.stream.publish("guest.denied", None, {"code_id": "code-A", "x": 3})
        await _until(lambda: host.of("guest.denied"))


async def test_ws_prompt_shortcut_is_scoped(live_app: Any) -> None:
    app = live_app
    host_work = await _host_session(app)
    async with guest_stream(app, GUEST_A) as socket:
        socket.feed({"type": "prompt", "session": host_work.id, "text": "hi"})
        await _until(lambda: socket.of("error"))
        error = socket.of("error")[0]
        assert error["data"]["code"] == "not_found", error


# ------------------------------------------------------------------ 6. files
async def test_guest_file_access_is_limited_to_its_own_session_cwd(app: Any) -> None:
    workspace = Path(app.state.settings.workspace)
    host_work = await _host_session(app)

    # The host workspace is not a guest root any more: omitting `?root=` no
    # longer means "the workspace", and asking for it explicitly is refused.
    implicit = await _call(app, "GET", "/api/files/content?path=hello.txt", actor=GUEST_A)
    assert implicit["status"] == 403, implicit
    assert implicit["body"]["code"] == "path_escape", implicit
    explicit = await _call(
        app, "GET", f"/api/files/content?path=hello.txt&root={workspace}", actor=GUEST_A
    )
    assert explicit["status"] == 403, explicit
    assert explicit["body"]["code"] == "path_escape", explicit
    # ... nor does a *host* session id widen it (only an owned session does).
    # T836: an id outside the guest's scope answers the §43 answer — 404, the
    # same as an id that does not exist (a 403 would confirm it exists).
    widened = await _call(
        app,
        "GET",
        f"/api/files/content?path=hello.txt&session={host_work.id}",
        actor=GUEST_A,
    )
    assert widened["status"] == 404, widened
    assert widened["body"]["code"] == "not_found", widened

    # A session the guest created (granted project right) carries its cwd, and
    # that cwd is readable; the write bit stays deny, so only reads work.
    app.state.guest_policy.set_code(
        "code-A", {"sessions.create": "allow", "projects.select": "allow"}
    )
    mine = await _call(
        app,
        "POST",
        "/api/sessions",
        {"title": "my workdir", "cwd": str(workspace)},
        actor=GUEST_A,
    )
    assert mine["status"] == 201, mine
    sid = mine["body"]["id"]
    read = await _call(
        app, "GET", f"/api/files/content?path=hello.txt&session={sid}", actor=GUEST_A
    )
    assert read["status"] == 200, read
    assert read["body"]["content"] == "hello\n"
    tree = await _call(app, "GET", f"/api/files/tree?path=.&session={sid}", actor=GUEST_A)
    assert tree["status"] == 200, tree
    write = await _call(
        app,
        "PUT",
        f"/api/files/content?session={sid}",
        {"path": "hello.txt", "content": "pwned\n"},
        actor=GUEST_A,
    )
    assert write["status"] == 403, write
    assert write["body"]["code"] == "guest_forbidden"
    assert write["body"]["capability"] == "files.write"
    assert "message" in write["body"]  # readable: "访客只读：…"
    assert (workspace / "hello.txt").read_text(encoding="utf-8") == "hello\n"


# ------------------------------------------------ 7. questions are session data
async def test_question_list_and_answer_are_scoped(app: Any) -> None:
    runtime = app.state.runtime
    host_work = await _host_session(app)
    shared = await _echo_session(app, title="asks")

    async def ask(session: Any, qid: str) -> None:
        await runtime.create_question(
            session.id,
            [
                {
                    "header": "H",
                    "question": f"question {qid}",
                    "options": [{"label": "a", "description": "option a"}],
                }
            ],
            tool_call_id=f"tool_{qid}",
        )

    ask_host = getattr(runtime, "create_question", None)
    assert callable(ask_host)
    await ask(host_work, "host")
    await ask(shared, "echo")

    host = await _call(app, "GET", "/api/questions")
    assert host["status"] == 200, host
    assert len(host["body"]["questions"]) == 2
    guest = await _call(app, "GET", "/api/questions", actor=GUEST_A)
    assert guest["status"] == 200, guest
    assert {row["session"] for row in guest["body"]["questions"]} == {shared.id}

    # Answering the invisible card is the same 404 an unknown one gets.
    hidden = next(row for row in host["body"]["questions"] if row["session"] == host_work.id)
    refused = await _call(
        app, "POST", f"/api/questions/{hidden['id']}", {"answers": [["a"]]}, actor=GUEST_A
    )
    assert refused["status"] == 404, refused
    # T1124: **seeing** the shared card is not permission to answer it. These
    # two cards were asked unattributed (`create_question` without an `author`),
    # so they belong to the machine owner — a visitor's answer is refused and the
    # card stays pending. Who *may* answer (the asker itself) is pinned in
    # `test_question_author.py`, which drives a real pairing identity; the old
    # assertion here (`200` for any visible card) was exactly the defect.
    allowed_row = next(row for row in guest["body"]["questions"])
    answered = await _call(
        app, "POST", f"/api/questions/{allowed_row['id']}", {"answers": [["a"]]}, actor=GUEST_A
    )
    assert answered["status"] == 403, answered
    assert answered["body"]["code"] == "question_not_yours", answered
    still_pending = await _call(app, "GET", "/api/questions", actor=GUEST_A)
    assert [row["id"] for row in still_pending["body"]["questions"]] == [allowed_row["id"]]

    # The machine owner answers both, in either session (§40.4 unchanged).
    for row in host["body"]["questions"]:
        settled = await _call(app, "POST", f"/api/questions/{row['id']}", {"answers": [["a"]]})
        assert settled["status"] == 200, settled
