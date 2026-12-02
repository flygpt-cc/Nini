"""Real ``nini run`` against a minimal stub service: one policy line per turn.

    uv run python apps/nini-cli/scripts/policy_smoke.py [--json]

The stub speaks the real REST + WS contract for one session and resolves three
``bash`` calls from a session scope (``permission.resolved{by:"policy"}``). The
CLI is the real entrypoint (``python -m nini_cli run``), so this exercises the
same code path as a terminal; only the agent is replaced by a scripted reply.

Exit code 0 only when the human output has exactly one folded line containing
``×3`` (and the JSON mode emits exactly one ``nini.policy`` record).
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import sys
import tempfile
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect

SESSION = {
    "id": "ses_smoke",
    "title": "policy smoke",
    "model": "stub",
    "status": "idle",
    "cwd": "/tmp/nini-smoke",
    "created_at": "2026-12-03T00:00:00.000Z",
    "updated_at": "2026-12-03T00:00:00.000Z",
}
TOKEN = "policy-smoke-token"


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class StubService:
    def __init__(self) -> None:
        self.seq = 0
        self.sockets: list[WebSocket] = []
        self.sent: list[dict[str, Any]] = []
        self.app = self._build()

    def _build(self) -> FastAPI:
        app = FastAPI()

        @app.get("/health")
        async def health() -> dict[str, bool]:
            return {"ok": True}

        @app.get("/api/info")
        async def info() -> dict[str, Any]:
            return {
                "server_id": "srv_smoke",
                "name": "policy-smoke",
                "version": "0.0.1",
                "protocol": 1,
                "workspace": "/tmp/nini-smoke",
                "capabilities": ["files"],
                "model": "stub",
                "model_source": "file",
            }

        @app.get("/api/sessions")
        async def sessions() -> dict[str, Any]:
            return {"items": [SESSION]}

        @app.post("/api/sessions")
        async def create_session() -> dict[str, Any]:
            return SESSION

        @app.get("/api/sessions/ses_smoke/snapshot")
        async def snapshot() -> dict[str, Any]:
            return {
                "session": SESSION,
                "messages": [],
                "parts": [],
                "last_seq": self.seq,
            }

        @app.get("/api/sessions/ses_smoke/messages")
        async def messages() -> dict[str, Any]:
            return {"items": []}

        @app.post("/api/sessions/ses_smoke/prompt")
        async def prompt() -> dict[str, Any]:
            asyncio.create_task(self.drive())
            return {"session": "ses_smoke", "message_id": "msg_u1"}

        @app.websocket("/ws")
        async def ws(websocket: WebSocket) -> None:
            await websocket.accept()
            self.sockets.append(websocket)
            await self.send("server.hello", {"server_id": "srv_smoke", "version": "0.0.1"}, 0)
            try:
                while True:
                    await websocket.receive_text()
            except WebSocketDisconnect:
                pass
            finally:
                self.sockets.remove(websocket)

        return app

    def emit(self, kind: str, data: dict[str, Any]) -> None:
        self.seq += 1
        self.sent.append({"seq": self.seq, "type": kind, "data": data})
        asyncio.create_task(self.send(kind, data, self.seq))

    async def send(self, kind: str, data: dict[str, Any], seq: int) -> None:
        event = {
            "v": 1,
            "seq": seq,
            "ts": "2026-12-03T00:00:00.000Z",
            "type": kind,
            "session": "ses_smoke",
            "data": data,
        }
        for websocket in list(self.sockets):
            await websocket.send_json(event)

    async def drive(self) -> None:
        await asyncio.sleep(0.05)
        self.emit("session.updated", {"session": {**SESSION, "status": "running"}})
        self.emit(
            "message.created",
            {
                "message": {
                    "id": "msg_u1",
                    "session": "ses_smoke",
                    "role": "user",
                    "created_at": "2026-12-03T00:00:00.000Z",
                }
            },
        )
        self.emit(
            "message.created",
            {
                "message": {
                    "id": "msg_a1",
                    "session": "ses_smoke",
                    "role": "assistant",
                    "created_at": "2026-12-03T00:00:01.000Z",
                    "status": "streaming",
                }
            },
        )
        for step in range(1, 4):
            part = f"prt_{step}"
            self.emit(
                "tool.call",
                {
                    "message_id": "msg_a1",
                    "part_id": part,
                    "tool": "bash",
                    "input": {"command": "true"},
                },
            )
            self.emit(
                "permission.resolved",
                {
                    "request_id": f"perm_{step}",
                    "decision": "allow",
                    "by": "policy",
                    "scope": "session",
                    "tool": "bash",
                },
            )
            self.emit(
                "tool.result",
                {"message_id": "msg_a1", "part_id": part, "status": "done", "output": "ok"},
            )
            await asyncio.sleep(0.02)
        self.emit(
            "part.delta",
            {"message_id": "msg_a1", "part_id": "prt_text", "delta": "三段都跑完了。"},
        )
        self.emit(
            "message.completed",
            {"message_id": "msg_a1", "usage": {"input_tokens": 10, "output_tokens": 5}},
        )
        self.emit("session.updated", {"session": {**SESSION, "status": "idle"}})


async def run_once(json_mode: bool) -> tuple[int, str, str]:
    service = StubService()
    port = free_port()
    config = uvicorn.Config(service.app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    server_task = asyncio.create_task(server.serve())
    for _ in range(100):
        if server.started:
            break
        await asyncio.sleep(0.05)

    home = Path(tempfile.mkdtemp(prefix="nini-policy-smoke-"))
    env = {
        **os.environ,
        "NINI_SERVICE_URL": f"http://127.0.0.1:{port}",
        "NINI_TOKEN": TOKEN,
        "NINI_HOME": str(home),
        "NINI_LANG": "zh",
        "TERM": "dumb",
        "NO_COLOR": "1",
    }
    args = [sys.executable, "-m", "nini_cli", "run", "跑三段 bash", "--no-auto-start"]
    if json_mode:
        args.append("--json")
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout=30)
    finally:
        server.should_exit = True
        await server_task
    await asyncio.sleep(0.1)
    return proc.returncode, out.decode(), err.decode()


def check_human(out: str) -> int:
    lines = [line for line in out.splitlines() if line.strip()]
    folded = [line for line in lines if "已按" in line]
    print(out, end="")
    if len(folded) != 1:
        print(f"FAIL: expected exactly 1 folded policy line, got {len(folded)}: {folded}")
        return 1
    if "×3" not in folded[0] or "bash" not in folded[0]:
        print(f"FAIL: folded line does not say bash ×3: {folded[0]}")
        return 1
    print(f"PASS: one line, counted 3 → {folded[0].strip()}")
    return 0


def check_json(out: str) -> int:
    records = []
    for line in out.splitlines():
        if not line.strip():
            continue
        try:
            records.append(json.loads(line))
        except json.JSONDecodeError:
            print(f"FAIL: non-JSON stdout line: {line!r}")
            return 1
    policy = [item for item in records if item.get("type") == "nini.policy"]
    if len(policy) != 1:
        print(f"FAIL: expected one nini.policy record, got {len(policy)}")
        return 1
    data = policy[0]["data"]
    if data != {"tool": "bash", "scope": "session", "count": 3}:
        print(f"FAIL: unexpected policy record {data}")
        return 1
    print(f"PASS: json mode → {json.dumps(policy[0], ensure_ascii=False)}")
    return 0


def main() -> int:
    json_mode = "--json" in sys.argv[1:]
    code, out, err = asyncio.run(run_once(json_mode))
    if err.strip():
        print(err, file=sys.stderr, end="")
    if code != 0:
        print(f"FAIL: nini run exited {code}")
        return 1
    return check_json(out) if json_mode else check_human(out)


if __name__ == "__main__":
    raise SystemExit(main())
