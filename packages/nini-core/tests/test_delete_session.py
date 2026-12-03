"""Contract §30: `DELETE /api/sessions/{id}` is a *physical* delete.

Real sqlite + a temporary uploads directory: every row of the session, the
images only it referenced, and its process-local state must be gone; the single
`session.deleted` tombstone (and other sessions' data) must survive.
"""

from __future__ import annotations

import asyncio
import hashlib

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.errors import SessionNotFound

pytestmark = pytest.mark.asyncio

PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)


def upload_file(uploads, data: bytes) -> dict[str, object]:
    """Write the bytes where `POST /api/uploads` would, return its attachment."""

    sha256 = hashlib.sha256(data).hexdigest()
    (uploads / f"{sha256}.png").write_bytes(data)
    return {
        "id": f"up_{sha256[:24]}",
        "name": "shot.png",
        "mime": "image/png",
        "size": len(data),
        "sha256": sha256,
    }


async def make_runtime(tmp_path, provider=None, **kwargs):
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider or EchoProvider([text_turn("ok")]),
        uploads_dir=uploads,
        **kwargs,
    )
    await runtime.start()
    return runtime, uploads


async def count(runtime, sql: str, params: tuple = ()) -> int:
    cursor = await runtime.store.db.execute(sql, params)
    row = await cursor.fetchone()
    return int(row[0]) if row else 0


async def wait_idle(runtime, session_id, timeout=10.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def test_delete_session_removes_every_row_and_keeps_one_event(tmp_path):
    runtime, uploads = await make_runtime(tmp_path)
    (tmp_path / "ws").mkdir(exist_ok=True)
    session = await runtime.create_session("doomed")
    attachment = upload_file(uploads, PNG)
    # A file in the workspace that shares the image's name: never a candidate.
    workspace_copy = tmp_path / "ws" / f"{attachment['sha256']}.png"
    workspace_copy.write_bytes(b"not an upload")
    workspace_file = tmp_path / "ws" / "notes.txt"
    workspace_file.write_text("keep me\n", encoding="utf-8")

    await runtime.prompt(
        session.id,
        "look at this",
        attachments=[attachment],
        client_request_id="req-1",
    )
    await wait_idle(runtime, session.id)
    await runtime.store.insert_permission(
        {
            "id": "perm_1",
            "session": session.id,
            "message_id": "msg_1",
            "tool": "write",
            "title": "write: a.txt",
            "payload": {},
            "status": "pending",
            "created_at": "2026-12-03T00:00:00+00:00",
        }
    )
    assert await count(runtime, "SELECT COUNT(*) FROM prompt_keys WHERE session=?", (session.id,))
    assert await count(runtime, "SELECT COUNT(*) FROM events WHERE session=?", (session.id,))
    assert await count(runtime, "SELECT COUNT(*) FROM parts WHERE session=?", (session.id,))

    await runtime.delete_session(session.id)

    for table, column in (
        ("sessions", "id"),
        ("messages", "session"),
        ("parts", "session"),
        ("permissions", "session"),
        ("prompt_keys", "session"),
    ):
        assert (
            await count(runtime, f"SELECT COUNT(*) FROM {table} WHERE {column}=?", (session.id,))
            == 0
        )

    # Exactly one event survives: the tombstone the client needs.
    assert await count(runtime, "SELECT COUNT(*) FROM events WHERE session=?", (session.id,)) == 1
    cursor = await runtime.store.db.execute(
        "SELECT type, data FROM events WHERE session=?", (session.id,)
    )
    kind, payload = await cursor.fetchone()
    assert kind == "session.deleted"
    assert session.id in payload

    # The upload is gone; the workspace is untouched.
    assert not (uploads / f"{attachment['sha256']}.png").exists()
    assert workspace_copy.read_bytes() == b"not an upload"
    assert workspace_file.read_text(encoding="utf-8") == "keep me\n"

    # Process-local read models are gone too.
    assert runtime.agent.last_turn(session.id) is None
    assert runtime.queue_len(session.id) == 0
    await runtime.stop()


async def test_shared_image_survives_until_the_last_referrer_is_deleted(tmp_path):
    runtime, uploads = await make_runtime(tmp_path)
    first = await runtime.create_session("A")
    second = await runtime.create_session("B")
    shared = upload_file(uploads, PNG)
    path = uploads / f"{shared['sha256']}.png"

    await runtime.prompt(first.id, "A sees it", attachments=[shared])
    await wait_idle(runtime, first.id)
    await runtime.prompt(second.id, "B sees it", attachments=[shared])
    await wait_idle(runtime, second.id)
    assert path.exists()

    await runtime.delete_session(first.id)
    assert path.exists(), "B still references the image"

    await runtime.delete_session(second.id)
    assert not path.exists(), "the last referrer is gone, so the bytes go too"
    await runtime.stop()


async def test_only_the_deleted_sessions_images_are_removed(tmp_path):
    runtime, uploads = await make_runtime(tmp_path)
    first = await runtime.create_session("A")
    second = await runtime.create_session("B")
    mine = upload_file(uploads, PNG)
    theirs = upload_file(uploads, PNG + b"\x00tail")
    await runtime.prompt(first.id, "mine", attachments=[mine])
    await wait_idle(runtime, first.id)
    await runtime.prompt(second.id, "theirs", attachments=[theirs])
    await wait_idle(runtime, second.id)

    await runtime.delete_session(first.id)
    assert not (uploads / f"{mine['sha256']}.png").exists()
    assert (uploads / f"{theirs['sha256']}.png").exists()
    await runtime.stop()


async def test_delete_during_a_running_turn_aborts_and_drains(tmp_path):
    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime, _ = await make_runtime(tmp_path, provider=provider)
    session = await runtime.create_session("busy")
    await runtime.prompt(session.id, "hold the turn open " * 6)
    await runtime.prompt(session.id, "queued one", queue=True)
    await runtime.prompt(session.id, "queued two", queue=True)
    assert runtime.queue_len(session.id) == 2

    await runtime.delete_session(session.id)

    assert not runtime.agent.is_running(session.id)
    assert runtime.queue_len(session.id) == 0
    cursor = await runtime.store.db.execute(
        "SELECT type FROM events WHERE session=?", (session.id,)
    )
    kinds = [row[0] for row in await cursor.fetchall()]
    # No stray `turn.finished` / `queue.cleared` of the aborted turn survives.
    assert kinds == ["session.deleted"]
    await runtime.stop()


async def test_second_delete_raises_session_not_found(tmp_path):
    runtime, _ = await make_runtime(tmp_path)
    session = await runtime.create_session("once")
    await runtime.delete_session(session.id)
    with pytest.raises(SessionNotFound):
        await runtime.delete_session(session.id)
    await runtime.stop()


async def test_a_symlink_in_uploads_is_never_followed(tmp_path):
    """The guard: only a *regular* file directly inside uploads can be removed."""

    runtime, uploads = await make_runtime(tmp_path)
    session = await runtime.create_session("linked")
    attachment = upload_file(uploads, PNG)
    target = tmp_path / "ws" / "precious.bin"
    target.parent.mkdir(exist_ok=True)
    target.write_bytes(b"workspace bytes")
    planted = uploads / f"{attachment['sha256']}.png"
    planted.unlink()
    planted.symlink_to(target)

    await runtime.prompt(session.id, "linked image", attachments=[attachment])
    await wait_idle(runtime, session.id)
    await runtime.delete_session(session.id)

    assert planted.is_symlink(), "a symlink is not an upload file"
    assert target.read_bytes() == b"workspace bytes"
    await runtime.stop()


async def test_a_queued_prompts_image_is_pruned_too(tmp_path):
    """A queued prompt never became a row; its image must still be collected."""

    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime, uploads = await make_runtime(tmp_path, provider=provider)
    session = await runtime.create_session("queued")
    await runtime.prompt(session.id, "hold the turn open " * 6)
    attachment = upload_file(uploads, PNG + b"queued")
    stored = uploads / f"{attachment['sha256']}.png"
    await runtime.prompt(session.id, "queued with an image", attachments=[attachment], queue=True)
    assert stored.exists() and runtime.queue_len(session.id) == 1

    await runtime.delete_session(session.id)
    assert not stored.exists()
    await runtime.stop()


async def test_an_image_queued_by_another_session_is_kept(tmp_path):
    """Another session's waiting prompt still needs the bytes — no data loss."""

    provider = EchoProvider(delay=0.05, chunk_size=1)
    runtime, uploads = await make_runtime(tmp_path, provider=provider)
    first = await runtime.create_session("A")
    second = await runtime.create_session("B")
    await runtime.prompt(first.id, "hold the turn open " * 6)
    await runtime.prompt(second.id, "hold the turn open " * 6)
    attachment = upload_file(uploads, PNG + b"both-queues")
    stored = uploads / f"{attachment['sha256']}.png"
    await runtime.prompt(first.id, "A queued it", attachments=[attachment], queue=True)
    await runtime.prompt(second.id, "B queued it", attachments=[attachment], queue=True)

    await runtime.delete_session(first.id)
    assert stored.exists(), "B's queue still references the image"
    await runtime.delete_session(second.id)
    assert not stored.exists()
    await runtime.stop()


async def test_two_concurrent_deletes_leave_one_tombstone(tmp_path):
    """A double-click / retried DELETE must not publish two `session.deleted`."""

    runtime, _ = await make_runtime(tmp_path)
    session = await runtime.create_session("raced")
    results = await asyncio.gather(
        runtime.delete_session(session.id),
        runtime.delete_session(session.id),
        return_exceptions=True,
    )
    errors = [item for item in results if isinstance(item, Exception)]
    assert [type(item) for item in errors] == [SessionNotFound]
    cursor = await runtime.store.db.execute(
        "SELECT type FROM events WHERE session=?", (session.id,)
    )
    assert [row[0] for row in await cursor.fetchall()] == ["session.deleted"]
    await runtime.stop()
