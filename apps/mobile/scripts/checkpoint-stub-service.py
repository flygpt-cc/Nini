#!/usr/bin/env python3
"""A tiny protocol stub that plays a §34 checkpoint turn for App screenshots.

    uv run python apps/mobile/scripts/checkpoint-stub-service.py --port 8731 --mode marker

Why a stub: the real service side of contract §34 (core/service) is developed in
parallel, so the phone has nothing to talk to yet. This process speaks the same
wire the SDK already uses — `GET /health`, `/api/info`, `/api/sessions`,
`/api/sessions/{id}/snapshot`, `/api/sessions/{id}/queue` and `WS /ws?since=` —
and, once the snapshot for the demo session is requested (i.e. the chat screen is
open), pushes one scripted turn:

    user message → assistant text → two tool cards → turn.checkpoint ×2 (marker)
    → turn.finished{checkpoint_exhausted, checkpoints:3}      (--mode exhausted)

Everything the App renders (`↳ 已自动继续 ×2`, the 「继续」 bar) therefore goes
through the real reducer, not a mock screen.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from typing import Any
from urllib.parse import parse_qs, urlparse

from websockets.asyncio.server import serve

SESSION_ID = "ses_checkpoint_demo"
SESSION: dict[str, Any] = {
    "id": SESSION_ID,
    "title": "给 upload() 加重试",
    "cwd": "~/demo-project",
    "model": "nini-echo",
    "status": "running",
    "created_at": "2026-12-04T09:00:00.000Z",
    "updated_at": "2026-12-04T10:00:00.000Z",
}

OLD_MESSAGES: list[dict[str, Any]] = [
    {
        "id": "msg_old_user_0",
        "session": SESSION_ID,
        "role": "user",
        "created_at": "2026-12-04T09:02:00.000Z",
        "parts": [
            {
                "id": "part_old_user_0",
                "message_id": "msg_old_user_0",
                "type": "text",
                "text": "读一下 src/upload.ts，看看失败之后会怎么处理。",
            }
        ],
    },
    {
        "id": "msg_old_assistant_0",
        "session": SESSION_ID,
        "role": "assistant",
        "created_at": "2026-12-04T09:02:06.000Z",
        "parts": [
            {
                "id": "part_old_text_0",
                "message_id": "msg_old_assistant_0",
                "type": "text",
                "text": "现在失败就直接抛错：没有重试，也没有读 `Retry-After`。",
            }
        ],
    },
    {
        "id": "msg_old_user",
        "session": SESSION_ID,
        "role": "user",
        "created_at": "2026-12-04T09:10:00.000Z",
        "parts": [
            {
                "id": "part_old_user",
                "message_id": "msg_old_user",
                "type": "text",
                "text": "给 upload() 加一个带退避的重试。",
            }
        ],
    },
    {
        "id": "msg_old_assistant",
        "session": SESSION_ID,
        "role": "assistant",
        "created_at": "2026-12-04T09:10:05.000Z",
        "parts": [
            {
                "id": "part_old_text",
                "message_id": "msg_old_assistant",
                "type": "text",
                "text": "先看现有实现，再把循环包上去。",
            }
        ],
    },
]


class Stub:
    def __init__(self, *, mode: str) -> None:
        self.mode = mode
        self.seq = 0
        self.clients: set[Any] = set()
        self.scripted = False

    def envelope(self, type_: str, data: dict, session: str | None = SESSION_ID) -> dict:
        self.seq += 1
        return {
            "v": 1,
            "seq": self.seq,
            "ts": "2026-12-04T10:00:00.000Z",
            "type": type_,
            "session": session,
            "data": data,
        }

    async def broadcast(self, *events: dict) -> None:
        payloads = [json.dumps(event) for event in events]
        for client in list(self.clients):
            for payload in payloads:
                await client.send(payload)

    async def play_turn(self) -> None:
        """One user turn that runs into the continuation cap."""

        await asyncio.sleep(0.8)
        user_id, answer_id = "msg_user_cp", "msg_answer_cp"
        await self.broadcast(
            self.envelope(
                "message.created",
                {
                    "message": {
                        "id": user_id,
                        "session": SESSION_ID,
                        "role": "user",
                        "created_at": "2026-12-04T10:00:01.000Z",
                    }
                },
            ),
            self.envelope(
                "part.updated",
                {
                    "message_id": user_id,
                    "part": {
                        "id": "part_user_cp",
                        "message_id": user_id,
                        "type": "text",
                        "text": "跑完 lint 和测试，然后总结一下。",
                    },
                },
            ),
            self.envelope(
                "turn.started", {"message_id": user_id, "started_at": "2026-12-04T10:00:01.000Z"}
            ),
        )
        await asyncio.sleep(0.2)
        await self.broadcast(
            self.envelope(
                "message.created",
                {
                    "message": {
                        "id": answer_id,
                        "session": SESSION_ID,
                        "role": "assistant",
                        "created_at": "2026-12-04T10:00:02.000Z",
                    }
                },
            ),
            self.envelope(
                "part.updated",
                {
                    "message_id": answer_id,
                    "part": {
                        "id": "part_answer_text",
                        "message_id": answer_id,
                        "type": "text",
                        "text": (
                            "按检查点继续执行：前 32 步已经把 `src/upload.ts` 的重试逻辑改完，"
                            "接下来跑 lint 与测试。"
                        ),
                    },
                },
            ),
        )
        await asyncio.sleep(0.15)
        for index, (command, duration) in enumerate(
            (("pnpm -C apps/web lint", 900), ("uv run pytest -q", 2100)), start=1
        ):
            part_id = f"part_tool_{index}"
            await self.broadcast(
                self.envelope(
                    "tool.call",
                    {
                        "message_id": answer_id,
                        "part_id": part_id,
                        "tool": "bash",
                        "input": {"command": command},
                    },
                )
            )
            await asyncio.sleep(0.12)
            await self.broadcast(
                self.envelope(
                    "tool.result",
                    {
                        "message_id": answer_id,
                        "part_id": part_id,
                        "status": "completed",
                        "output": "ok" if index == 1 else "5 passed",
                        "duration_ms": duration,
                    },
                )
            )

        attempts = 3 if self.mode == "exhausted" else 2
        for attempt in range(1, attempts + 1):
            await asyncio.sleep(0.12)
            await self.broadcast(
                self.envelope(
                    "turn.checkpoint",
                    {
                        "message_id": answer_id,
                        "step": 32 * attempt,
                        "attempt": attempt,
                        "max_auto_continues": 3,
                        "auto": True,
                        "tokens_used": 82000 * attempt,
                        "elapsed_ms": 540000,
                    },
                )
            )

        if self.mode == "exhausted":
            await asyncio.sleep(0.2)
            await self.broadcast(
                self.envelope(
                    "turn.finished",
                    {
                        "message_id": answer_id,
                        "reason": "checkpoint_exhausted",
                        "duration_ms": 1620000,
                        "steps": 96,
                        "checkpoints": attempts,
                    },
                ),
                self.envelope(
                    "session.updated",
                    {"session": {**SESSION, "status": "idle"}},
                ),
            )


STUB = Stub(mode="marker")


def route(method: str, target: str) -> tuple[int, Any]:
    """One REST answer; the App only needs the paths it calls during a capture."""

    parsed = urlparse(target)
    path = parsed.path
    if path == "/health":
        return 200, {"ok": True, "name": "nini", "version": "0.2.0-stub"}
    if path == "/api/info":
        return 200, {
            "server_id": "srv_checkpoint_stub",
            "name": "checkpoint stub",
            "version": "0.2.0-stub",
            "protocol": 1,
            "workspace": "~/demo-project",
            "model": "nini-echo",
            "model_source": "file",
            "capabilities": [],
        }
    if path == "/api/sessions":
        return 200, {"items": [SESSION], "pinned": [], "has_more": False, "next_before": None}
    if path == f"/api/sessions/{SESSION_ID}/snapshot":
        if not STUB.scripted:
            STUB.scripted = True
            asyncio.get_running_loop().create_task(STUB.play_turn())
        return 200, {
            "session": SESSION,
            "messages": OLD_MESSAGES,
            "last_seq": 0,
            "has_more": False,
            "oldest_seq": None,
        }
    if path == f"/api/sessions/{SESSION_ID}/queue":
        return 200, {"items": []}
    if path == f"/api/sessions/{SESSION_ID}/messages":
        return 200, {"items": [], "has_more": False, "oldest_seq": None}
    if path == f"/api/sessions/{SESSION_ID}/prompt":
        # The §34 bar's 「继续」 button lands here; printing it is how a capture
        # run proves the button really went through `sendPrompt`.
        print("PROMPT received on /prompt", flush=True)
        return 200, {"message_id": "msg_user_continue"}
    if path.startswith("/api/providers"):
        return 200, {"default": "nini-echo", "providers": []}
    return 404, {"code": "not_found", "message": path}


def process_request(connection: Any, request: Any) -> Any:
    """Serve REST on the same port as the WS upgrade (the SDK derives both from
    one `baseUrl`), and let `/ws` through to the handshake."""

    path = urlparse(request.path).path
    if path == "/ws":
        return None
    status, body = route(request.method, request.path)
    return connection.respond(status, json.dumps(body))


async def handle_ws(websocket: Any) -> None:
    query = parse_qs(urlparse(websocket.request.path).query)
    since = int((query.get("since") or ["0"])[0] or 0)
    del since  # the stub always replays from scratch
    STUB.clients.add(websocket)
    try:
        await websocket.send(
            json.dumps(
                STUB.envelope(
                    "server.hello",
                    {
                        "server_id": "srv_checkpoint_stub",
                        "name": "checkpoint stub",
                        "version": "0.2.0-stub",
                        "protocol": 1,
                        "workspace": "~/demo-project",
                    },
                    session=None,
                )
            )
        )
        async for _ in websocket:
            pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        STUB.clients.discard(websocket)


async def main(port: int) -> None:
    async with serve(handle_ws, "127.0.0.1", port, process_request=process_request):
        print(f"checkpoint stub on http://127.0.0.1:{port} (mode={STUB.mode})", flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8731)
    parser.add_argument("--mode", choices=("marker", "exhausted"), default="marker")
    args = parser.parse_args()
    STUB.mode = args.mode
    try:
        asyncio.run(main(args.port))
    except KeyboardInterrupt:
        sys.exit(0)
