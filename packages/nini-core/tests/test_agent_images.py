"""Vision input: the newest user message carries images to the provider.

The provider is the deterministic :class:`EchoProvider`, which records every
wire transcript in ``provider.calls``. These tests pin the contract in
``docs/UPLOADS.md`` → "Model input":

* only the newest user message becomes a content-part list;
* both transport shapes resolve to a ``data:`` URL (inline base64 and a
  content-addressed file under ``uploads/``);
* bad images are skipped with a warning while the text still goes out;
* text-only messages keep the same string content byte for byte.
"""

from __future__ import annotations

import base64
import hashlib

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.agent import MAX_IMAGES_PER_MESSAGE

pytestmark = pytest.mark.asyncio

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
GIF = b"GIF89a" + b"\x00" * 10


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def data_attachment(data: bytes = PNG, mime: str = "image/png") -> dict:
    return {
        "type": "image",
        "name": "shot.png",
        "mime": mime,
        "size": len(data),
        "data": b64(data),
    }


def file_attachment(data: bytes, mime: str = "image/png") -> dict:
    sha = hashlib.sha256(data).hexdigest()
    return {
        "type": "image",
        "id": f"up_{sha[:24]}",
        "name": "shot.png",
        "mime": mime,
        "size": len(data),
        "sha256": sha,
    }


async def make_runtime(tmp_path, script=None, **kwargs):
    provider = EchoProvider(script)
    workspace = tmp_path / "ws"
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=provider,
        uploads_dir=tmp_path / "uploads",
        **kwargs,
    )
    await runtime.start()
    return runtime, provider


async def wait_idle(runtime, session_id: str, timeout: float = 10.0) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def users(messages: list[dict]) -> list[dict]:
    return [message for message in messages if message.get("role") == "user"]


def image_parts(message: dict) -> list[dict]:
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [part for part in content if isinstance(part, dict) and part.get("type") == "image_url"]


# --------------------------------------------------------------- newest user only
async def test_newest_user_message_carries_two_images(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    session = await runtime.create_session("vision")

    await runtime.prompt(
        session.id,
        "what is wrong with this screen?",
        attachments=[data_attachment(), data_attachment(GIF, "image/gif")],
    )
    await wait_idle(runtime, session.id)

    latest = users(provider.calls[-1])[-1]
    assert isinstance(latest["content"], list)
    parts = latest["content"]
    assert parts[0] == {"type": "text", "text": "what is wrong with this screen?"}
    images = image_parts(latest)
    assert len(images) == 2
    assert images[0]["image_url"]["url"].startswith("data:image/png;base64,")
    assert images[1]["image_url"]["url"].startswith("data:image/gif;base64,")
    # The inline path round-trips the exact bytes.
    encoded = images[0]["image_url"]["url"].split(",", 1)[1]
    assert base64.b64decode(encoded) == PNG
    await runtime.stop()


async def test_older_user_images_are_not_resent(tmp_path):
    runtime, provider = await make_runtime(
        tmp_path, [text_turn("one"), text_turn("two")]
    )
    session = await runtime.create_session("history")

    await runtime.prompt(session.id, "first", attachments=[data_attachment()])
    await wait_idle(runtime, session.id)
    await runtime.prompt(session.id, "second")
    await wait_idle(runtime, session.id)

    # The first request did carry the image…
    assert isinstance(users(provider.calls[0])[-1]["content"], list)
    # …but the second request only sends it as plain history text.
    sent_users = users(provider.calls[-1])
    assert len(sent_users) == 2
    assert sent_users[0]["content"] == "first"
    assert isinstance(sent_users[0]["content"], str)
    assert sent_users[-1]["content"] == "second"
    assert all(isinstance(message["content"], str) for message in sent_users)
    await runtime.stop()


# ------------------------------------------------------------------- transports
async def test_sha256_file_attachment_is_read_from_uploads_dir(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    uploads = tmp_path / "uploads"
    uploads.mkdir(parents=True, exist_ok=True)
    attachment = file_attachment(PNG)
    (uploads / f"{attachment['sha256']}.png").write_bytes(PNG)

    session = await runtime.create_session("direct")
    await runtime.prompt(session.id, "look", attachments=[attachment])
    await wait_idle(runtime, session.id)

    images = image_parts(users(provider.calls[-1])[-1])
    assert len(images) == 1
    url = images[0]["image_url"]["url"]
    assert url.startswith("data:image/png;base64,")
    assert base64.b64decode(url.split(",", 1)[1]) == PNG
    await runtime.stop()


async def test_id_prefix_glob_finds_the_file_when_sha_is_absent(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    uploads = tmp_path / "uploads"
    uploads.mkdir(parents=True, exist_ok=True)
    sha = hashlib.sha256(PNG).hexdigest()
    (uploads / f"{sha}.png").write_bytes(PNG)

    attachment = {"type": "image", "id": f"up_{sha[:24]}", "mime": "image/png"}
    session = await runtime.create_session("glob")
    await runtime.prompt(session.id, "look", attachments=[attachment])
    await wait_idle(runtime, session.id)

    images = image_parts(users(provider.calls[-1])[-1])
    assert len(images) == 1
    assert base64.b64decode(images[0]["image_url"]["url"].split(",", 1)[1]) == PNG
    await runtime.stop()


# ----------------------------------------------------------------- skip / limits
async def test_missing_file_is_skipped_and_text_is_kept(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    attachment = {"type": "image", "id": "up_" + "0" * 24, "sha256": "0" * 64, "mime": "image/png"}

    session = await runtime.create_session("missing")
    await runtime.prompt(session.id, "still here", attachments=[attachment])
    await wait_idle(runtime, session.id)

    latest = users(provider.calls[-1])[-1]
    assert latest["content"] == "still here"
    assert isinstance(latest["content"], str)
    await runtime.stop()


async def test_non_image_mime_is_skipped_and_text_is_kept(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    attachment = data_attachment(b"<svg/>", "image/svg+xml")

    session = await runtime.create_session("svg")
    await runtime.prompt(session.id, "nothing to see", attachments=[attachment])
    await wait_idle(runtime, session.id)

    latest = users(provider.calls[-1])[-1]
    assert latest["content"] == "nothing to see"
    assert isinstance(latest["content"], str)
    await runtime.stop()


async def test_at_most_four_images_per_message(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    attachments = [data_attachment() for _ in range(MAX_IMAGES_PER_MESSAGE + 1)]

    session = await runtime.create_session("cap")
    await runtime.prompt(session.id, "many", attachments=attachments)
    await wait_idle(runtime, session.id)

    latest = users(provider.calls[-1])[-1]
    assert isinstance(latest["content"], list)
    assert len(image_parts(latest)) == MAX_IMAGES_PER_MESSAGE
    assert latest["content"][0] == {"type": "text", "text": "many"}
    await runtime.stop()


# -------------------------------------------------------------------- text path
async def test_plain_text_content_is_byte_identical(tmp_path):
    runtime, provider = await make_runtime(tmp_path, [text_turn("ok")])
    text = "line one\nline two ✓ 中文字符"

    session = await runtime.create_session("plain")
    await runtime.prompt(session.id, text)
    await wait_idle(runtime, session.id)

    latest = users(provider.calls[-1])[-1]
    assert latest == {"role": "user", "content": text}
    assert isinstance(latest["content"], str)
    await runtime.stop()


async def test_tool_loop_keeps_images_in_every_round(tmp_path):
    runtime, provider = await make_runtime(
        tmp_path,
        [
            tool_turn(call("glob", {"pattern": "*.txt"}), text="looking"),
            text_turn("done"),
        ],
    )
    session = await runtime.create_session("tools")
    await runtime.prompt(session.id, "inspect", attachments=[data_attachment()])
    await wait_idle(runtime, session.id)

    assert len(provider.calls) >= 2
    for sent in provider.calls:
        latest = users(sent)[-1]
        assert isinstance(latest["content"], list)
        assert len(image_parts(latest)) == 1
    await runtime.stop()


async def test_default_uploads_dir_lives_under_the_workspace(tmp_path):
    provider = EchoProvider([])
    runtime = SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)
    await runtime.start()
    assert runtime.agent.uploads_dir == (tmp_path / "ws" / ".nini" / "uploads")
    await runtime.stop()
