"""T1372 — OpenCode live turn noise: map `session.tool.*` into Nini tool parts.

用户原话（2026-12-22，OpenCode agent 会话）：「这是opencode agent 模式下，请进行会话降噪」。

Root cause pinned here: `opencode_http.on_event` translated only
`session.text.delta` / `session.reasoning.delta` and silently dropped every
`session.tool.*` frame. A live OpenCode turn therefore reached the web store as
a pile of assistant messages that each carried *only* a reasoning part (no tool
part). `group()` folds them into one run, but `summarizeRun` sees `calls === 0`,
so `ToolRunRow` takes the `.tool-run.is-quiet` branch and paints the whole body
unfolded — a wall of `思考` lines instead of one `⚙ N 次工具调用` row. Reloading
the session from `/api/messages` (which includes the persisted tools) snaps it
back to the folded row, so live and reload disagreed.

The fix belongs in the adapter (the layer that dropped the events), not in the
transcript renderer: tool parts emitted here use the same deterministic id
(`<message_id>:tool:<call_id>`) and `{name, call_id}` tool ref that
`message_of()` produces for history, so live + snapshot merge into one row.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import OpenCodeHttpAdapter, message_of


class _Stub:
    def __init__(self) -> None:
        self.adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
        self.events: list[tuple[str, str | None, Any]] = []

    async def emit(self, type_: str, session: str | None = None, data: Any = None) -> int:
        self.events.append((type_, session, data))
        return len(self.events)


def _stub() -> _Stub:
    stub = _Stub()
    stub.adapter.emit = stub.emit  # type: ignore[method-assign]
    return stub


def _live(kind: str, **data: Any) -> dict[str, Any]:
    return {"type": kind, "data": {"sessionID": "ses_1", **data}}


def _kinds(stub: _Stub) -> list[str]:
    return [kind for kind, _session, _data in stub.events]


def _of(stub: _Stub, kind: str) -> list[dict[str, Any]]:
    return [data for k, _session, data in stub.events if k == kind]


def _tool_parts(stub: _Stub, part_id: str | None = None) -> list[dict[str, Any]]:
    parts = [
        data["part"]
        for data in _of(stub, "part.updated")
        if data.get("part", {}).get("type") == "tool"
        and (part_id is None or data["part"]["id"] == part_id)
    ]
    return parts


def _feed(stub: _Stub, *events: dict[str, Any]) -> None:
    for event in events:
        asyncio.run(stub.adapter.on_event(event))


# ------------------------------------------------------- 1. live tool lifecycle
def test_live_tool_frames_become_one_tool_part_with_call_and_result() -> None:
    stub = _stub()
    _feed(
        stub,
        _live(
            "session.reasoning.delta",
            assistantMessageID="msg_1",
            ordinal=0,
            delta="先看一眼目录",
        ),
        _live(
            "session.tool.input.started",
            assistantMessageID="msg_1",
            id="call_1",
            name="shell",
        ),
        _live(
            "session.tool.input.delta",
            assistantMessageID="msg_1",
            id="call_1",
            delta='{"command":',
        ),
        _live(
            "session.tool.input.ended",
            assistantMessageID="msg_1",
            id="call_1",
            text=json.dumps({"command": "ls"}),
        ),
        _live(
            "session.tool.called",
            assistantMessageID="msg_1",
            id="call_1",
            input={"command": "ls"},
            executed=False,
        ),
        _live(
            "session.tool.progress",
            assistantMessageID="msg_1",
            id="call_1",
            metadata={"status": "running"},
        ),
        _live(
            "session.tool.success",
            assistantMessageID="msg_1",
            id="call_1",
            content=[{"type": "text", "text": "README.md\nsrc"}],
            executed=True,
        ),
    )

    # One message row for the step (reasoning delta + tool share `msg_1`).
    created = [
        data["message"]
        for data in _of(stub, "message.created")
        if data["message"]["role"] == "assistant"
    ]
    assert [m["id"] for m in created] == ["msg_1"]

    parts = _tool_parts(stub)
    assert parts, f"no live tool part emitted; kinds={_kinds(stub)}"
    assert {part["id"] for part in parts} == {"msg_1:tool:call_1"}
    assert parts[0]["type"] == "tool"
    assert parts[0]["tool"] == {"name": "shell", "call_id": "call_1"}
    assert parts[-1]["state"]["input"] == {"command": "ls"}

    # `called` drives the live card + the tool phase (same pair ACP emits).
    calls = _of(stub, "tool.call")
    assert len(calls) == 1
    assert calls[0]["message_id"] == "msg_1"
    assert calls[0]["part_id"] == "msg_1:tool:call_1"
    assert calls[0]["tool"] == "shell"
    assert calls[0]["input"] == {"command": "ls"}
    assert calls[0]["call_id"] == "call_1"

    results = _of(stub, "tool.result")
    assert len(results) == 1
    assert results[0]["message_id"] == "msg_1"
    assert results[0]["part_id"] == "msg_1:tool:call_1"
    assert results[0]["status"] == "completed"
    assert results[0]["output"] == [{"type": "text", "text": "README.md\nsrc"}]

    # Streaming input deltas / progress metadata are not separate rows.
    assert "session.tool.input.delta" not in _kinds(stub)
    assert len([p for p in parts if p["state"]["status"] in {"pending", "running"}]) >= 1


def test_failed_tool_emits_an_error_result_with_the_error_message() -> None:
    stub = _stub()
    _feed(
        stub,
        _live(
            "session.tool.input.started",
            assistantMessageID="msg_2",
            id="call_2",
            name="read",
        ),
        _live(
            "session.tool.called",
            assistantMessageID="msg_2",
            id="call_2",
            input={"path": "missing.txt"},
        ),
        _live(
            "session.tool.failed",
            assistantMessageID="msg_2",
            id="call_2",
            error={"type": "tool.execution", "message": "no such file"},
            content=[],
        ),
    )
    results = _of(stub, "tool.result")
    assert len(results) == 1
    assert results[0]["status"] == "failed"
    assert results[0]["error"] == "no such file"


def test_a_tool_frame_without_prior_delta_still_opens_the_assistant_message() -> None:
    stub = _stub()
    _feed(
        stub,
        _live(
            "session.tool.called",
            assistantMessageID="msg_3",
            id="call_3",
            input={"command": "pwd"},
        ),
    )
    created = [
        data["message"]
        for data in _of(stub, "message.created")
        if data["message"]["role"] == "assistant"
    ]
    assert [m["id"] for m in created] == ["msg_3"]
    parts = _tool_parts(stub)
    assert parts and parts[0]["id"] == "msg_3:tool:call_3"
    calls = _of(stub, "tool.call")
    assert calls and calls[0]["tool"] == "tool"  # name unknown until input.started


# ------------------------------------------- 2. live id matches history part id
def test_live_tool_part_id_matches_the_history_snapshot_id() -> None:
    """Live + reload must fold into the same part (no duplicate tool card)."""
    history = message_of(
        {
            "id": "msg_1",
            "time": {"created": 1_796_000_000_000},
            "type": "assistant",
            "content": [
                {"type": "reasoning", "text": "先看一眼目录"},
                {
                    "type": "tool",
                    "id": "call_1",
                    "name": "shell",
                    "state": {
                        "status": "completed",
                        "input": {"command": "ls"},
                        "content": [{"type": "text", "text": "README.md"}],
                    },
                },
            ],
        },
        "ses_1",
    )
    assert history is not None
    history_tool = next(part for part in history.parts or [] if part.type.value == "tool")

    stub = _stub()
    _feed(
        stub,
        _live(
            "session.tool.input.started",
            assistantMessageID="msg_1",
            id="call_1",
            name="shell",
        ),
        _live(
            "session.tool.called",
            assistantMessageID="msg_1",
            id="call_1",
            input={"command": "ls"},
        ),
    )
    live = _tool_parts(stub)[-1]
    assert live["id"] == history_tool.id == "msg_1:tool:call_1"
    assert live["tool"] == history_tool.tool == {"name": "shell", "call_id": "call_1"}


# ------------------------------------------ 3. realistic multi-step live turn
def test_multi_step_live_turn_emits_one_tool_part_per_call_not_reasoning_only() -> None:
    """A 3-step turn: each step is reasoning + 1 tool -> 3 tool parts, 1 message each."""
    stub = _stub()
    for index in range(3):
        msg = f"msg_step{index}"
        call = f"call_{index}"
        _feed(
            stub,
            _live(
                "session.reasoning.delta",
                assistantMessageID=msg,
                ordinal=0,
                delta=f"step {index} thinking",
            ),
            _live(
                "session.tool.input.started",
                assistantMessageID=msg,
                id=call,
                name="shell",
            ),
            _live(
                "session.tool.called",
                assistantMessageID=msg,
                id=call,
                input={"command": f"echo {index}"},
            ),
            _live(
                "session.tool.success",
                assistantMessageID=msg,
                id=call,
                content=[{"type": "text", "text": f"out {index}"}],
            ),
        )
    tool_ids = sorted({part["id"] for part in _tool_parts(stub)})
    assert tool_ids == ["msg_step0:tool:call_0", "msg_step1:tool:call_1", "msg_step2:tool:call_2"]
    assert len(_of(stub, "tool.call")) == 3
    assert len(_of(stub, "tool.result")) == 3
    assert len(_of(stub, "message.created")) == 3
