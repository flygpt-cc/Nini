"""P0-1: tool results bring images to the model, not just a placeholder.

An MCP ``screenshot`` answers with an ``image/png`` content block. Before this
channel existed ``tool_result_from_call`` flattened it to ``[image: image/png]``
and the model had to click blind. These tests pin the new path:

* the MCP bridge keeps the image bytes on ``ToolResult.images``;
* the agent stores them under ``uploads_dir`` and the tool message on the wire
  carries an ``image_url`` part with the same bytes;
* only the newest turn's tool images are re-sent (same billing rule as user
  attachments).
"""

from __future__ import annotations

import base64

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.mcp.tools import tool_result_from_call
from nini_core.tools.base import Tool, ToolContext, ToolResult

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


class _ScreenTool(Tool):
    name = "screen"
    description = "returns an image"

    async def _run(self, args, ctx):  # noqa: ANN001 - test double
        return ToolResult(
            ok=True,
            output='{"path":"/tmp/x.png"}',
            images=[{"mime": "image/png", "data": b64(PNG)}],
            meta={"structured": {"path": "/tmp/x.png"}},
        )


def tool_messages(messages: list[dict]) -> list[dict]:
    return [message for message in messages if message.get("role") == "tool"]


def image_parts(message: dict) -> list[dict]:
    content = message.get("content")
    if not isinstance(content, list):
        return []
    return [
        part
        for part in content
        if isinstance(part, dict) and part.get("type") == "image_url"
    ]


def test_mcp_image_block_becomes_tool_result_images() -> None:
    raw = {
        "content": [
            {"type": "image", "mimeType": "image/png", "data": b64(PNG)},
            {"type": "text", "text": '{"path":"/tmp/x.png","width":320}'},
        ],
        "structuredContent": {"path": "/tmp/x.png"},
        "isError": False,
    }
    ctx = ToolContext(workspace=__import__("pathlib").Path("/tmp"))
    result = tool_result_from_call(raw, ctx, server="computer-use", tool="screenshot")
    assert result.ok
    assert result.images == [{"mime": "image/png", "data": b64(PNG)}]
    # The text placeholder still marks where the image was for text-only readers.
    assert "[image: image/png]" in result.output


def test_mcp_text_only_result_has_no_images() -> None:
    raw = {"content": [{"type": "text", "text": "hi"}], "isError": False}
    ctx = ToolContext(workspace=__import__("pathlib").Path("/tmp"))
    assert tool_result_from_call(raw, ctx, server="s", tool="t").images == []


async def make_runtime(tmp_path, script=None):
    provider = EchoProvider(script)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        uploads_dir=tmp_path / "uploads",
        auto_allow={"screen"},
    )
    await runtime.start()
    runtime.tools.register(_ScreenTool())
    return runtime, provider


async def wait_idle(runtime, session_id: str, timeout: float = 10.0) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


@pytest.mark.asyncio
async def test_tool_image_reaches_the_model_on_the_tool_message(tmp_path):
    runtime, provider = await make_runtime(
        tmp_path, [tool_turn(call("screen")), text_turn("looked at it")]
    )
    session = await runtime.create_session("cu")
    await runtime.prompt(session.id, "what is on screen?")
    await wait_idle(runtime, session.id)

    sent = tool_messages(provider.calls[-1])
    assert len(sent) == 1
    parts = image_parts(sent[0])
    assert len(parts) == 1
    url = parts[0]["image_url"]["url"]
    assert url.startswith("data:image/png;base64,")
    assert base64.b64decode(url.split(",", 1)[1]) == PNG
    # The JSON payload is still the text part of the same message.
    assert sent[0]["content"][0]["type"] == "text"
    assert "path" in sent[0]["content"][0]["text"]
    await runtime.stop()


@pytest.mark.asyncio
async def test_older_turn_tool_images_are_not_resent(tmp_path):
    runtime, provider = await make_runtime(
        tmp_path,
        [tool_turn(call("screen")), text_turn("one"), text_turn("two")],
    )
    session = await runtime.create_session("cu")
    await runtime.prompt(session.id, "first")
    await wait_idle(runtime, session.id)
    await runtime.prompt(session.id, "second question")
    await wait_idle(runtime, session.id)

    assert image_parts(tool_messages(provider.calls[1])[0])
    stale = tool_messages(provider.calls[-1])
    assert stale, "history still carries the tool message"
    assert all(isinstance(message["content"], str) for message in stale)
    await runtime.stop()
