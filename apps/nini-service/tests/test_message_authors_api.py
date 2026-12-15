"""T816 — message authors over the service surface (REST + WS + events).

The core suite (`nini-core/tests/test_message_authors.py`) pins storage and the
"the model never sees it" boundary. This file pins what a **client** sees, on the
real ASGI/rpc stack with the real core runtime:

* `POST /api/sessions/{id}/prompt` stamps the caller's identity;
* `GET /api/sessions/{id}/messages` and `/snapshot` attach `author` per message,
  with `{"kind":"unknown"}` for history that has no record (never `host`);
* the `message.created` event carries the same `author` (a WS client that never
  re-reads history still knows who spoke);
* the WS `{"type":"prompt"}` shortcut stamps the identical identity — one
  implementation (`routes.message_author`), two doors;
* **no response body and no event frame contains the pairing digest** — grepped
  over the whole serialized payload, not just the new fields;
* `participants` dedupes by pairing id, and a rename changes the roster while
  leaving every past message's label untouched (the snapshot rule).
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
from nini_core import EchoProvider
from nini_core.api import MemoryRuntime, SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.pairing_store import code_sha256
from nini_service.rpc import handle_rpc
from nini_service.ws import serve_stream

pytestmark = pytest.mark.asyncio

CODE_A = "AB12C-DE34F"
CODE_B = "ZZ999-11111"
HOST: dict[str, Any] | None = None


# ------------------------------------------------------------------ fixtures
def _core_app(workspace: Path, home: Path, *, memory: bool = False) -> Any:
    """A real core runtime behind the real service (no stub in the path)."""
    if memory:
        runtime: Any = MemoryRuntime(workspace=workspace)
    else:
        runtime = SqliteRuntime(
            home / "core.db",
            workspace=workspace,
            provider=EchoProvider(),
        )
    return create_app(
        settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
        runtime=runtime,
    )


@pytest_asyncio.fixture
async def core_app(workspace: Path, tmp_path: Path) -> AsyncIterator[Any]:
    app = _core_app(workspace, tmp_path / "home")
    async with app.router.lifespan_context(app):
        yield app


@pytest_asyncio.fixture
async def mem_app(workspace: Path, tmp_path: Path) -> AsyncIterator[Any]:
    app = _core_app(workspace, tmp_path / "home", memory=True)
    async with app.router.lifespan_context(app):
        yield app


# ------------------------------------------------------------------- helpers
async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = HOST,
) -> dict[str, Any]:
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    answer = await handle_rpc(app, frame, actor)
    return json.loads(json.dumps(answer, default=str))


def _pair(app: Any, code: str, *, label: str | None = None) -> dict[str, Any]:
    """Remember `code` (as the relay handshake would) and build its guest actor."""
    entry = app.state.relay.pairing.add(code, label=label)
    code_id = code_sha256(code)
    # T1141: a prompt on a session that can execute tools is refused without
    # `agents.tools`. These tests are about *who* is recorded, not about that
    # gate, so they run the granted case (the gate itself is pinned in
    # `test_guest_agent_tools.py`, and the shipped default is deny).
    app.state.guest_policy.set_code(code_id, {"agents.tools": "allow"})
    return {
        "actor": {"kind": "guest", "code_id": code_id, "channel": "ch"},
        "entry": entry,
    }


async def _settle(app: Any, session_id: str) -> None:
    runtime = app.state.runtime
    for _ in range(400):
        if not runtime.agent.is_running(session_id):
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the turn never finished")


async def _create(app: Any, title: str = "shared") -> str:
    """A session every guest may prompt: the shared `echo` bucket (T803/T828).

    A host-created session with no project is *invisible* to a guest (T803), so a
    "several codes in one session" test has to use the one bucket the card made
    shared — otherwise the 404 would be the scope rule working, not an author bug.
    """
    session = await app.state.runtime.create_session(title=title, project_marker="echo")
    return session.id


def _messages(body: dict[str, Any]) -> list[dict[str, Any]]:
    return list(body["items"])


def _author_of(body: dict[str, Any], message_id: str) -> dict[str, Any]:
    for item in _messages(body):
        if item["id"] == message_id:
            return item["author"]
    raise AssertionError(f"{message_id} not in the page")


def assert_no_digest(payload: Any, *, where: str, forbidden: list[str]) -> None:
    """Nothing credential-shaped anywhere in a response (not just new fields)."""
    text = json.dumps(payload, ensure_ascii=False, default=str)
    assert "sha256" not in text.lower(), f"{where}: 'sha256' appears in the payload"
    for needle in forbidden:
        assert needle not in text, f"{where}: digest {needle!r} leaked"


# ------------------------------------------------------------------ REST path
async def test_a_guest_prompt_is_attributed_to_its_pairing(core_app: Any) -> None:
    guest = _pair(core_app, CODE_A, label="访客 甲")
    session_id = await _create(core_app)

    prompted = await _call(
        core_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "hello from a phone"},
        actor=guest["actor"],
    )
    assert prompted["status"] in (200, 202), prompted
    await _settle(core_app, session_id)

    page = await _call(core_app, "GET", f"/api/sessions/{session_id}/messages")
    assert page["status"] == 200
    author = _author_of(page["body"], prompted["body"]["message_id"])
    assert author == {
        "kind": "guest",
        "id": guest["entry"].id,
        "label": "访客 甲",
    }


async def test_a_host_prompt_is_host_and_a_guest_is_a_guest(core_app: Any) -> None:
    guest = _pair(core_app, CODE_A)
    session_id = await _create(core_app)
    host_prompt = await _call(
        core_app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "from the machine"}
    )
    await _settle(core_app, session_id)
    guest_prompt = await _call(
        core_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "from the phone"},
        actor=guest["actor"],
    )
    await _settle(core_app, session_id)

    page = await _call(core_app, "GET", f"/api/sessions/{session_id}/messages")
    assert _author_of(page["body"], host_prompt["body"]["message_id"]) == {"kind": "host"}
    assert _author_of(page["body"], guest_prompt["body"]["message_id"])["kind"] == "guest"


async def test_history_without_a_record_reads_unknown_not_host(
    core_app: Any, workspace: Path
) -> None:
    """A row written before v14 (imported, hand-seeded) must not claim the host."""
    session_id = await _create(core_app)
    await core_app.state.runtime.store.insert_message(
        {
            "id": "msg_legacy",
            "session": session_id,
            "role": "user",
            "content": "an old row",
            "data": {},
            "created_at": "2026-01-01T00:00:00+00:00",
        }
    )
    page = await _call(core_app, "GET", f"/api/sessions/{session_id}/messages")
    assert _author_of(page["body"], "msg_legacy") == {"kind": "unknown"}


async def test_the_snapshot_carries_the_same_author(core_app: Any) -> None:
    guest = _pair(core_app, CODE_A, label="访客 甲")
    session_id = await _create(core_app)
    prompted = await _call(
        core_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "cold start"},
        actor=guest["actor"],
    )
    await _settle(core_app, session_id)
    snapshot = await _call(core_app, "GET", f"/api/sessions/{session_id}/snapshot")
    assert snapshot["status"] == 200
    found = {
        item["id"]: item["author"]
        for item in snapshot["body"]["messages"]
        if item["id"] == prompted["body"]["message_id"]
    }
    assert found[prompted["body"]["message_id"]]["id"] == guest["entry"].id


# ------------------------------------------------------------------- WS path
class FakeSocket:
    """The minimal `SocketLike` `serve_stream` needs (see test_guest_scope)."""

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


@contextlib.asynccontextmanager
async def guest_stream(app: Any, actor: dict[str, Any] | None) -> AsyncIterator[FakeSocket]:
    socket = FakeSocket()
    task = asyncio.create_task(serve_stream(socket, app, 0, actor))
    try:
        for _ in range(300):
            if any(frame.get("type") == "server.hello" for frame in socket.frames):
                break
            await asyncio.sleep(0.01)
        else:  # pragma: no cover - a handshake that never lands is its own failure
            raise AssertionError("no server.hello")
        yield socket
    finally:
        await socket.close()
        task.cancel()
        with contextlib.suppress(BaseException):
            await task


async def test_the_ws_prompt_frame_stamps_the_same_identity(core_app: Any) -> None:
    guest = _pair(core_app, CODE_A, label="访客 甲")
    session_id = await _create(core_app)
    async with guest_stream(core_app, guest["actor"]) as socket:
        socket.feed({"type": "prompt", "session": session_id, "text": "over the socket"})
        for _ in range(300):
            if any(frame.get("type") == "ack" for frame in socket.frames):
                break
            await asyncio.sleep(0.01)
        acks = [frame for frame in socket.frames if frame.get("type") == "ack"]
        assert acks, socket.frames
        message_id = acks[0]["data"]["message_id"]
        await _settle(core_app, session_id)

        page = await _call(core_app, "GET", f"/api/sessions/{session_id}/messages")
        assert _author_of(page["body"], message_id) == {
            "kind": "guest",
            "id": guest["entry"].id,
            "label": "访客 甲",
        }

        # The live event carries it too: a client that only streams still knows.
        created = [
            frame
            for frame in socket.frames
            if frame.get("type") == "message.created"
            and frame.get("data", {}).get("message", {}).get("id") == message_id
        ]
        assert created, [frame.get("type") for frame in socket.frames]
        assert created[0]["data"]["message"]["author"]["id"] == guest["entry"].id


# ------------------------------------------------------------------ digests
async def test_no_response_or_event_carries_a_pairing_digest(core_app: Any) -> None:
    """Grep whole bodies: `code_sha256` / `machine_id` / `client_token_hash` never ship."""
    guest_a = _pair(core_app, CODE_A, label="访客 甲")
    guest_b = _pair(core_app, CODE_B, label="访客 乙")
    session_id = await _create(core_app)
    for guest, text in ((guest_a, "one"), (guest_b, "two")):
        await _call(
            core_app,
            "POST",
            f"/api/sessions/{session_id}/prompt",
            {"text": text},
            actor=guest["actor"],
        )
        await _settle(core_app, session_id)

    forbidden = [code_sha256(CODE_A), code_sha256(CODE_B), "machine_id", "client_token_hash"]
    bodies = {
        "messages": await _call(core_app, "GET", f"/api/sessions/{session_id}/messages"),
        "snapshot": await _call(core_app, "GET", f"/api/sessions/{session_id}/snapshot"),
        "session": await _call(core_app, "GET", f"/api/sessions/{session_id}"),
    }
    for where, answer in bodies.items():
        assert_no_digest(answer, where=where, forbidden=forbidden)

    # T866: the pairing-admin roster is held to the same rule again — a digest of
    # any issued code (and the §17 client-token hash) must not appear. The only
    # needle it is still exempt from is `machine_id`: that is this machine's own
    # public identity (it is already in `/api/relay/status` and in the pair
    # answer, §16), not a credential, and a host UI needs it to tell machines
    # apart (contract §44.3).
    roster = await _call(core_app, "GET", "/api/relay/pairings")
    assert roster["status"] == 200, roster
    assert_no_digest(
        roster,
        where="pairings",
        forbidden=[code_sha256(CODE_A), code_sha256(CODE_B), "client_token_hash"],
    )
    rows = roster["body"]["pairings"]
    assert len(rows) == 2
    assert {row["pairing_id"] for row in rows} == {guest_a["entry"].id, guest_b["entry"].id}
    for item in rows:
        assert set(item) == {
            "pairing_id",
            "label",
            "created_at",
            "expires_at",
            "revoked_at",
            "user_id",
            "user_name",
            "connected",
            "connections",
            "last_active_at",
        }, item
    for code in (CODE_A, CODE_B):
        assert code.replace("-", "") not in json.dumps(roster)

    # ... and the events of the same session are clean too.
    async with guest_stream(core_app, HOST) as socket:
        await asyncio.sleep(0.05)
        assert socket.frames
        assert_no_digest(socket.frames, where="ws replay", forbidden=forbidden)


async def test_a_guest_cannot_read_the_pairing_roster_of_codes(core_app: Any) -> None:
    """The roster is pairing administration: a member gets `admin_required`.

    T799 renamed this refusal on purpose. `guest_forbidden` said "no guest may",
    which is no longer true — an `admin` guest may. The code a client reads has
    to tell it the difference, otherwise the UI cannot say "ask your host for
    admin" and would hide the entry from the one person who could use it.
    """
    guest = _pair(core_app, CODE_A)
    denied = await _call(core_app, "GET", "/api/relay/pairings", actor=guest["actor"])
    assert denied["status"] == 403, denied
    assert denied["body"]["code"] == "admin_required"


# --------------------------------------------------------------- participants
async def test_participants_dedupe_by_pairing_id(core_app: Any) -> None:
    guest_a = _pair(core_app, CODE_A, label="访客 甲")
    guest_b = _pair(core_app, CODE_B, label="访客 乙")
    session_id = await _create(core_app)
    await _call(core_app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "host"})
    await _settle(core_app, session_id)
    for guest, text in ((guest_a, "a1"), (guest_b, "b1"), (guest_a, "a2")):
        await _call(
            core_app,
            "POST",
            f"/api/sessions/{session_id}/prompt",
            {"text": text},
            actor=guest["actor"],
        )
        await _settle(core_app, session_id)

    detail = await _call(core_app, "GET", f"/api/sessions/{session_id}")
    participants = detail["body"]["participants"]
    assert [entry["id"] for entry in participants] == [guest_a["entry"].id, guest_b["entry"].id]
    assert [entry["label"] for entry in participants] == ["访客 甲", "访客 乙"]
    # The host is the owner, not a participant.
    assert all(entry["id"] != "host" for entry in participants)


async def test_a_host_only_session_carries_no_participants_key(core_app: Any) -> None:
    session_id = await _create(core_app)
    await _call(core_app, "POST", f"/api/sessions/{session_id}/prompt", {"text": "alone"})
    await _settle(core_app, session_id)
    detail = await _call(core_app, "GET", f"/api/sessions/{session_id}")
    assert "participants" not in detail["body"]


async def test_a_rename_changes_the_roster_but_not_the_history(core_app: Any) -> None:
    """The card's snapshot rule, end to end through the rename endpoint."""
    guest = _pair(core_app, CODE_A, label="访客 甲")
    session_id = await _create(core_app)
    old = await _call(
        core_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "before"},
        actor=guest["actor"],
    )
    await _settle(core_app, session_id)

    renamed = await _call(
        core_app,
        "PATCH",
        f"/api/relay/pairings/{guest['entry'].id}",
        {"label": "乙同学"},
    )
    assert renamed["status"] == 200, renamed
    assert renamed["body"]["pairing"]["label"] == "乙同学"
    assert "id" in renamed["body"]["pairing"]

    # A later message carries the new name ...
    new = await _call(
        core_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "after"},
        actor=guest["actor"],
    )
    await _settle(core_app, session_id)
    page = await _call(core_app, "GET", f"/api/sessions/{session_id}/messages")
    assert _author_of(page["body"], old["body"]["message_id"])["label"] == "访客 甲"
    assert _author_of(page["body"], new["body"]["message_id"])["label"] == "乙同学"

    detail = await _call(core_app, "GET", f"/api/sessions/{session_id}")
    assert [entry["label"] for entry in detail["body"]["participants"]] == ["乙同学"]


async def test_an_unknown_pairing_id_is_a_404(core_app: Any) -> None:
    missing = await _call(core_app, "PATCH", "/api/relay/pairings/nope", {"label": "x"})
    assert missing["status"] == 404


async def test_a_guest_prompt_with_an_unremembered_code_is_still_guest(
    core_app: Any,
) -> None:
    """No id is invented for a digest the store does not know — but not `host`."""
    session_id = await _create(core_app)
    stranger = {"kind": "guest", "code_id": code_sha256(CODE_A), "channel": "ch"}
    # T1141: `agents.tools` is deny for a code nobody granted anything to, which
    # is the point of the bit — but *this* test is about the author of a message
    # the prompt does write, so the stranger is granted it explicitly.
    core_app.state.guest_policy.set_code(stranger["code_id"], {"agents.tools": "allow"})
    prompted = await _call(
        core_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "who am i"},
        actor=stranger,
    )
    await _settle(core_app, session_id)
    page = await _call(core_app, "GET", f"/api/sessions/{session_id}/messages")
    assert _author_of(page["body"], prompted["body"]["message_id"]) == {"kind": "guest"}


# --------------------------------------------------------------- memory store
async def test_the_memory_runtime_has_the_same_service_behaviour(mem_app: Any) -> None:
    guest = _pair(mem_app, CODE_A, label="访客 甲")
    session_id = await _create(mem_app)
    prompted = await _call(
        mem_app,
        "POST",
        f"/api/sessions/{session_id}/prompt",
        {"text": "in memory"},
        actor=guest["actor"],
    )
    await _settle(mem_app, session_id)
    page = await _call(mem_app, "GET", f"/api/sessions/{session_id}/messages")
    assert _author_of(page["body"], prompted["body"]["message_id"]) == {
        "kind": "guest",
        "id": guest["entry"].id,
        "label": "访客 甲",
    }
    detail = await _call(mem_app, "GET", f"/api/sessions/{session_id}")
    assert [entry["id"] for entry in detail["body"]["participants"]] == [guest["entry"].id]
    assert_no_digest(
        page, where="memory messages", forbidden=[code_sha256(CODE_A), "client_token_hash"]
    )
