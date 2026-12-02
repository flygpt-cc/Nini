#!/usr/bin/env python3
"""Deduplication E2E — a **real** `nini-service` on a random port, real sqlite.

Task P0: "there must never be duplicate data". This script drives the production
code paths (`nini_core` runtime, the FastAPI app, the WS stream) over real
sockets and asserts *stored state*, not responses:

  1. 5 concurrent prompts with one `client_request_id`
       -> 1 user message, 1 agent turn, 1 model call, same message_id 5x
  2. 20 × (disconnect -> reconnect with `since`) while events keep coming
       -> every `seq` delivered at most once, no gaps, and messages/parts
          counts equal their unique-id counts
  3. snapshot then `?since=last_seq`
       -> the `last_seq` event itself is never replayed
  4. the same `permission` decision sent three times (concurrently)
       -> applied once, one `permission.resolved`, later calls report the state
  5. 3 × `abort` with nothing running
       -> `aborted=false`, no event appended; a running abort cancels exactly once
  6. service restart (same database) + the same `client_request_id`
       -> same message_id, still one user message

The only fake is the model: a tiny OpenAI-compatible SSE endpoint (same idea as
`scripts/e2e_three_ends.py`) so a "write" prompt really goes through the tool +
approval handshake.

    uv run python scripts/e2e_dedupe.py            # exit 0 == every invariant held
    uv run python scripts/e2e_dedupe.py --verbose  # stream the service's log
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import random
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent

try:
    import httpx
    from websockets.asyncio.client import connect as ws_connect
except ImportError:  # pragma: no cover - only when the venv is incomplete
    print("FATAL: httpx/websockets missing; run via `uv run python scripts/e2e_dedupe.py`")
    raise SystemExit(2) from None

WRITE_PATH = "e2e-dedupe-written.txt"
WRITE_BODY = "written by the real nini write tool\n"
SLOW_CHUNKS = 40
SLOW_DELAY = 0.02
EPHEMERAL = {"server.hello", "server.heartbeat", "ack", "pong"}
BURST_KEY = "e2e-dedupe-burst"


# ---------------------------------------------------------------------------
# fake model: OpenAI-compatible SSE (deterministic turns)
# ---------------------------------------------------------------------------
def _chunk(delta: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
    return {
        "id": "chatcmpl-nini-dedupe",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "nini-dedupe",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }


def _text_deltas(text: str, size: int = 6) -> list[dict[str, Any]]:
    return [_chunk({"content": text[i : i + size]}) for i in range(0, len(text), size)] or [
        _chunk({"content": ""})
    ]


def _last_user(messages: list[dict[str, Any]]) -> str:
    for message in reversed(messages):
        if message.get("role") == "user":
            return str(message.get("content") or "")
    return ""


class FakeModel:
    """Threaded SSE endpoint; records every request so turns can be counted."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self._server: ThreadingHTTPServer | None = None

    @property
    def base_url(self) -> str:
        assert self._server is not None
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}/v1"

    def start(self) -> FakeModel:
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self))
        self._server.daemon_threads = True
        threading.Thread(
            target=self._server.serve_forever, name="dedupe-model", daemon=True
        ).start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None

    def turn(self, payload: dict[str, Any]) -> tuple[list[dict[str, Any]], float]:
        messages = payload.get("messages") or []
        self.requests.append(payload)
        last = messages[-1] if messages else {}
        if last.get("role") == "tool":
            return _text_deltas("wrote the file, done."), 0.0
        content = _last_user(messages)
        if "write" in content:
            return (
                [
                    _chunk(
                        {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "id": "call_dedupe_write",
                                    "type": "function",
                                    "function": {"name": "write", "arguments": ""},
                                }
                            ],
                        }
                    ),
                    _chunk(
                        {
                            "tool_calls": [
                                {
                                    "index": 0,
                                    "function": {
                                        "arguments": json.dumps(
                                            {"path": WRITE_PATH, "content": WRITE_BODY}
                                        )
                                    },
                                }
                            ]
                        }
                    ),
                    _chunk({}, "tool_calls"),
                ],
                0.0,
            )
        if "slow" in content:
            return [_chunk({"content": "tick "}) for _ in range(SLOW_CHUNKS)], SLOW_DELAY
        return _text_deltas(f"nini dedupe: {content}"), 0.0


def _make_handler(model: FakeModel) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args: Any) -> None:
            return

        def do_POST(self) -> None:  # noqa: N802 - stdlib API
            if self.path.rstrip("/") != "/v1/chat/completions":
                self.send_error(404)
                return
            length = int(self.headers.get("content-length") or 0)
            try:
                payload = json.loads(self.rfile.read(length) or b"{}")
            except ValueError:
                self.send_error(400)
                return
            chunks, delay = model.turn(payload)
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("cache-control", "no-cache")
            self.send_header("connection", "close")
            self.end_headers()
            try:
                for chunk in chunks:
                    self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                    self.wfile.flush()
                    if delay:
                        time.sleep(delay)
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                return
            finally:
                self.close_connection = True

    return Handler


# ---------------------------------------------------------------------------
# service process
# ---------------------------------------------------------------------------
def free_port() -> int:
    for _ in range(200):
        port = random.randint(47000, 60000)
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
        return port
    raise RuntimeError("no free port")


class Service:
    def __init__(self, home: Path, workspace: Path, verbose: bool = False) -> None:
        self.home = home
        self.workspace = workspace
        self.verbose = verbose
        self.port = free_port()
        self.process: subprocess.Popen[bytes] | None = None
        self.token = ""

    @property
    def http(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def ws(self) -> str:
        return f"ws://127.0.0.1:{self.port}"

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}

    def start(self) -> Service:
        env = dict(os.environ)
        env.update(
            {
                "NINI_BASE_URL": MODEL.base_url,
                "NINI_API_KEY": "fake-key",
                "NINI_MODEL": "nini-dedupe",
                "NO_PROXY": "127.0.0.1,localhost",
                "no_proxy": "127.0.0.1,localhost",
            }
        )
        env.pop("NINI_RUNTIME", None)  # force the real nini_core runtime
        log: Any = None if self.verbose else subprocess.DEVNULL
        self.process = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "nini_service",
                "--port",
                str(self.port),
                "--workspace",
                str(self.workspace),
                "--home",
                str(self.home),
                "--no-watch",
                "--log-level",
                "warning" if not self.verbose else "info",
            ],
            cwd=str(ROOT),
            env=env,
            stdout=log,
            stderr=log,
        )
        self._wait_ready()
        self.token = (self.home / "token").read_text().strip()
        return self

    def _wait_ready(self, timeout: float = 30.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self.process is not None and self.process.poll() is not None:
                raise RuntimeError(f"nini-service exited with {self.process.returncode}")
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.5):
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("nini-service never opened its port")

    def stop(self) -> None:
        if self.process is None:
            return
        self.process.terminate()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:  # pragma: no cover - defensive
            self.process.kill()
            self.process.wait(timeout=5)
        self.process = None


MODEL: FakeModel


# ---------------------------------------------------------------------------
# assertions + reporting
# ---------------------------------------------------------------------------
class Failure(AssertionError):
    pass


def check(condition: Any, message: str) -> None:
    if not condition:
        raise Failure(message)


class Steps:
    def __init__(self, total: int) -> None:
        self.total = total
        self.index = 0
        self.started = time.monotonic()

    def run(self, title: str) -> _StepTimer:
        self.index += 1
        return _StepTimer(self.index, self.total, title, self.started)


class _StepTimer:
    def __init__(self, index: int, total: int, title: str, base: float) -> None:
        self.index = index
        self.total = total
        self.title = title
        self.base = base
        self.started = time.monotonic()

    def _label(self) -> str:
        return f"[{self.index}/{self.total}] {self.title:<46}"

    def pass_(self, detail: str) -> None:
        elapsed = time.monotonic() - self.started
        print(f"{self._label()} PASS  {detail}  ({elapsed:.2f}s)", flush=True)

    def fail(self, message: str) -> None:
        elapsed = time.monotonic() - self.started
        print(f"{self._label()} FAIL  {message}  ({elapsed:.2f}s)", flush=True)


# ---------------------------------------------------------------------------
# HTTP/WS helpers
# ---------------------------------------------------------------------------
async def wait_idle(
    api: httpx.AsyncClient, session_id: str, at_least: int = 0, timeout: float = 30.0
) -> list:
    """Wait until the session is idle *and* has at least `at_least` messages.

    The count matters: a very fast turn can go idle before the first poll, so
    "idle" alone does not prove the turn finished.
    """
    deadline = time.monotonic() + timeout
    items: list = []
    while time.monotonic() < deadline:
        items = (await api.get(f"/api/sessions/{session_id}/messages?limit=1000")).json()["items"]
        session = (await api.get(f"/api/sessions/{session_id}")).json()
        if len(items) >= at_least and session.get("status") == "idle":
            return items
        await asyncio.sleep(0.05)
    raise Failure(
        f"session {session_id} never went idle (messages={len(items)}, want>={at_least})"
    )


async def read_events(ws, timeout: float = 0.3) -> list[dict[str, Any]]:
    """Drain whatever is buffered, bounded by `timeout`."""
    frames: list[dict[str, Any]] = []
    while True:
        try:
            raw = await asyncio.wait_for(ws.recv(), timeout)
        except TimeoutError:
            return frames
        frames.append(json.loads(raw))


async def collect_until(ws, predicate, timeout: float = 20.0) -> list[dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            raw = await asyncio.wait_for(ws.recv(), max(0.05, deadline - time.monotonic()))
        except TimeoutError:
            break
        frame = json.loads(raw)
        frames.append(frame)
        if predicate(frame):
            return frames
    raise Failure("timed out waiting for the expected event")


def durable(frames: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [frame for frame in frames if frame.get("type") not in EPHEMERAL]


def role_of(frame: dict[str, Any]) -> str | None:
    message = (frame.get("data") or {}).get("message") or {}
    return message.get("role")


def db_counts(service: Service) -> dict[str, int]:
    """Read the sqlite rows *directly*: the requirement is about stored data.

    A read-only connection while the daemon runs (WAL allows readers), so the
    numbers are what a `SELECT` would see, not what an endpoint claims.
    """
    import sqlite3

    path = (service.home / "nini.db").resolve()
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        counts: dict[str, int] = {}
        for table, key in (("messages", "id"), ("parts", "id"), ("events", "seq")):
            total = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            unique = conn.execute(f"SELECT COUNT(DISTINCT {key}) FROM {table}").fetchone()[0]
            counts[f"{table}"] = int(total)
            counts[f"{table}_unique"] = int(unique)

        def scalar(sql: str) -> int:
            return int(conn.execute(sql).fetchone()[0])

        counts["parts_dup_slots"] = scalar(
            "SELECT COUNT(*) FROM (SELECT message_id, idx, COUNT(*) c FROM parts"
            " GROUP BY message_id, idx HAVING c > 1)"
        )
        counts["events_dup_seq"] = scalar(
            "SELECT COUNT(*) FROM (SELECT seq, COUNT(*) c FROM events GROUP BY seq HAVING c > 1)"
        )
        counts["events_min"] = scalar("SELECT COALESCE(MIN(seq), 0) FROM events")
        counts["events_max"] = scalar("SELECT COALESCE(MAX(seq), 0) FROM events")
        counts["messages_orphan_parts"] = scalar(
            "SELECT COUNT(*) FROM parts p LEFT JOIN messages m ON m.id = p.message_id"
            " WHERE m.id IS NULL"
        )
        return counts
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# steps
# ---------------------------------------------------------------------------
async def step_concurrent_prompt(service: Service, steps: Steps) -> None:
    timer = steps.run("5 concurrent prompts, one client_request_id")
    model_calls_before = len(MODEL.requests)
    try:
        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=60
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "burst"})).json()
            sid = session["id"]
            url = f"/api/sessions/{sid}/prompt"
            body = {"text": "same prompt body", "client_request_id": BURST_KEY}
            responses = await asyncio.gather(*[api.post(url, json=body) for _ in range(5)])
            check(all(r.status_code == 200 for r in responses), [r.text for r in responses])
            ids = {r.json()["message_id"] for r in responses}
            check(len(ids) == 1, f"expected one message_id, got {ids}")

            await wait_idle(api, sid, at_least=2)  # 1 user + 1 assistant
            items = (await api.get(f"/api/sessions/{sid}/messages?limit=1000")).json()["items"]
            replay = await _replay_events(service)
            model_calls = len(MODEL.requests) - model_calls_before

        users = [m for m in items if m.get("role") == "user"]
        assistants = [m for m in items if m.get("role") == "assistant"]
        user_events = [
            frame
            for frame in replay
            if frame["type"] == "message.created" and role_of(frame) == "user"
        ]
        check(len(users) == 1, f"expected 1 user message, got {len(users)}")
        check(len(assistants) == 1, f"expected 1 assistant message, got {len(assistants)}")
        check(len(user_events) == 1, f"expected 1 message.created(user), got {len(user_events)}")
        check(model_calls == 1, f"expected 1 model call (1 agent turn), got {model_calls}")
        timer.pass_(
            f"requests=5 unique_ids=1 user_msgs=1 assistant_msgs=1 model_calls={model_calls}"
        )
        BURST_SESSION[0] = sid
        BURST_MESSAGE[0] = users[0]["id"]
    except Failure as exc:
        timer.fail(str(exc))
        raise


async def _replay_events(service: Service) -> list[dict[str, Any]]:
    """Read the durable log from seq 1 (last_seq tells us when to stop)."""
    last_seq = 0
    frames: list[dict[str, Any]] = []
    async with ws_connect(f"{service.ws}/ws?since=0&token={service.token}") as ws:
        hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
        check(hello["type"] == "server.hello", f"first frame was {hello.get('type')}")
        # Read until the replay goes quiet.
        while True:
            batch = await read_events(ws, 0.25)
            if not batch:
                break
            frames.extend(batch)
            for frame in batch:
                last_seq = max(last_seq, int(frame.get("seq") or 0))
    return durable(frames)


BURST_SESSION: list[str] = [""]
BURST_MESSAGE: list[str] = [""]


async def step_reconnect_churn(service: Service, steps: Steps) -> None:
    timer = steps.run("20 reconnect cycles under load (since=<cursor>)")
    window = 18
    try:
        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=60
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "churn"})).json()
            sid = session["id"]
            delivered: list[int] = []
            cursor = 0

            async def produce() -> None:
                for index in range(window):
                    await wait_idle(api, sid, at_least=2 * index)
                    response = await api.post(
                        f"/api/sessions/{sid}/prompt",
                        json={"text": f"churn {index}", "client_request_id": f"churn-{index}"},
                    )
                    check(response.status_code == 200, response.text)
                await wait_idle(api, sid, at_least=2 * window)

            producer = asyncio.create_task(produce())
            try:
                for _ in range(20):
                    async with ws_connect(
                        f"{service.ws}/ws?since={cursor}&token={service.token}"
                    ) as ws:
                        hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        check(hello["type"] == "server.hello", "missing hello")
                        for frame in await read_events(ws, 0.12):
                            seq = int(frame.get("seq") or 0)
                            if frame.get("type") in EPHEMERAL:
                                continue
                            delivered.append(seq)
                            cursor = max(cursor, seq)
                    await asyncio.sleep(0.02)
            finally:
                await producer

            items = await wait_idle(api, sid, at_least=2 * window)
            log = await _replay_events(service)

        # 1) no seq was delivered twice across the whole churn
        check(len(delivered) == len(set(delivered)), f"duplicate seq in {len(delivered)} frames")
        # 2) the stored log has no duplicate and no gap
        seqs = [int(frame["seq"]) for frame in log]
        check(len(seqs) == len(set(seqs)), "the event log itself repeats a seq")
        check(seqs == list(range(1, len(seqs) + 1)), "the event log has a gap")
        # 3) messages/parts counts == their unique-id counts (sqlite, not the API)
        ids = [message["id"] for message in items]
        parts = [part for message in items for part in message["parts"]]
        part_ids = [part["id"] for part in parts]
        check(len(ids) == len(set(ids)), f"duplicate message ids ({len(ids)} rows)")
        check(len(part_ids) == len(set(part_ids)), f"duplicate part ids ({len(part_ids)} rows)")
        users = [m for m in items if m.get("role") == "user"]
        check(len(users) == window, f"expected {window} user messages, got {len(users)}")
        counts = db_counts(service)
        check(
            counts["messages"] == counts["messages_unique"],
            f"messages: {counts['messages']} rows, {counts['messages_unique']} ids",
        )
        check(
            counts["parts"] == counts["parts_unique"],
            f"parts: {counts['parts']} rows, {counts['parts_unique']} ids",
        )
        check(counts["parts_dup_slots"] == 0, "two parts share (message_id, idx)")
        check(counts["events"] == counts["events_unique"], "events: duplicate seq row")
        check(counts["events_dup_seq"] == 0, "events: duplicate seq")
        check(counts["messages_orphan_parts"] == 0, "a part points at a missing message")
        check(
            counts["events_max"] - counts["events_min"] + 1 == counts["events"],
            "the sqlite event log has a gap",
        )
        timer.pass_(
            f"cycles=20 frames={len(delivered)} seqs=1..{len(seqs)} "
            f"messages={counts['messages']} parts={counts['parts']} user_msgs={len(users)}"
        )
    except Failure as exc:
        timer.fail(str(exc))
        raise


async def step_snapshot_boundary(service: Service, steps: Steps) -> None:
    timer = steps.run("snapshot then since=last_seq (no replay of it)")
    try:
        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=60
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "snap"})).json()
            sid = session["id"]
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": "before snapshot"})
            await wait_idle(api, sid, at_least=2)
            snapshot = (await api.get(f"/api/sessions/{sid}/snapshot")).json()
            last_seq = int(snapshot["last_seq"])
            check(last_seq >= 1, f"last_seq={last_seq}")
            # Produce something after the snapshot so the stream has something to
            # say; the boundary itself must still not be repeated.
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": "after snapshot"})
            await wait_idle(api, sid, at_least=4)

        seen: list[int] = []
        durable_seen: list[int] = []
        async with ws_connect(f"{service.ws}/ws?since={last_seq}&token={service.token}") as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
            check(hello["type"] == "server.hello", "missing hello")
            for frame in await collect_until(
                ws, lambda f: f.get("type") == "message.created" and "after" in json.dumps(f)
            ):
                seq = int(frame.get("seq") or 0)
                seen.append(seq)
                if frame.get("type") not in EPHEMERAL:
                    durable_seen.append(seq)

        check(durable_seen, "nothing was replayed after the snapshot")
        check(
            all(seq > last_seq for seq in durable_seen),
            f"replayed seq <= last_seq: {[s for s in durable_seen if s <= last_seq]}",
        )
        check(last_seq not in durable_seen, f"last_seq={last_seq} was re-sent")
        timer.pass_(
            f"last_seq={last_seq} frames={len(seen)} min_durable_seq={min(durable_seen)}"
        )
    except Failure as exc:
        timer.fail(str(exc))
        raise


async def step_permission_idempotency(service: Service, steps: Steps) -> None:
    timer = steps.run("duplicate permission resolve (3x) applies once")
    try:
        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=60
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "perm"})).json()
            sid = session["id"]
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": "please write the file"})

            request_id = ""
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and not request_id:
                replay = await _replay_events(service)
                for frame in replay:
                    if frame["type"] == "permission.requested" and frame.get("session") == sid:
                        request_id = frame["data"]["request"]["id"]
                await asyncio.sleep(0.05)
            check(request_id, "no permission.requested event")

            url = f"/api/permissions/{request_id}"
            responses = await asyncio.gather(
                *[api.post(url, json={"decision": "allow", "by": "web"}) for _ in range(3)]
            )
            check(all(r.status_code == 200 for r in responses), [r.text for r in responses])
            states = [r.json() for r in responses]
            check(
                all(state["decision"] == "allow" for state in states),
                f"a duplicate decision was not reported as allow: {states}",
            )
            check(
                all(state["status"] == "resolved" for state in states),
                f"status was not resolved: {states}",
            )
            # A *conflicting* later decision must not overwrite the first one.
            conflict = await api.post(url, json={"decision": "deny", "by": "cli"})
            check(conflict.json()["decision"] == "allow", conflict.text)
            check(conflict.json()["by"] == "web", conflict.text)

            # A write turn is two assistant rounds (tool call + summary).
            items = await wait_idle(api, sid, at_least=3)
            log = await _replay_events(service)

        resolved = [f for f in log if f["type"] == "permission.resolved"]
        resolved_here = [
            frame for frame in resolved if (frame.get("data") or {}).get("request_id") == request_id
        ]
        check(len(resolved_here) == 1, f"expected 1 permission.resolved, got {len(resolved_here)}")
        # The approval is what let the turn continue: the tool result must live
        # on the assistant message as a part, never as a message of its own.
        check(not [m for m in items if m.get("role") == "tool"], "tool results became messages")
        calls = [
            frame
            for frame in log
            if frame["type"] == "tool.call" and (frame.get("data") or {}).get("tool") == "write"
        ]
        check(len(calls) == 1, f"the write tool ran {len(calls)} times, expected 1")
        written = (service.workspace / WRITE_PATH).read_text(encoding="utf-8")
        check(written == WRITE_BODY, f"the approved write produced {written!r}")
        timer.pass_(
            f"request={request_id} posts=4 resolved_events={len(resolved_here)} "
            f"tool_calls={len(calls)} effective=allow by=web"
        )
    except Failure as exc:
        timer.fail(str(exc))
        raise


async def step_abort_idempotency(service: Service, steps: Steps) -> None:
    timer = steps.run("3x abort (idle) appends nothing; 1x abort cancels")
    try:
        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=60
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "abort"})).json()
            sid = session["id"]
            before = (await api.get(f"/api/sessions/{sid}/snapshot")).json()["last_seq"]
            results = [
                (await api.post(f"/api/sessions/{sid}/abort")).json() for _ in range(3)
            ]
            after = (await api.get(f"/api/sessions/{sid}/snapshot")).json()["last_seq"]
            check([r["aborted"] for r in results] == [False] * 3, results)
            check(after == before, f"an idle abort appended an event ({before} -> {after})")

            # A running turn: the first abort cancels, the next ones are silent.
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": "slow turn please"})
            deadline = time.monotonic() + 30
            running = False
            while time.monotonic() < deadline and not running:
                status = (await api.get(f"/api/sessions/{sid}")).json()["status"]
                running = status == "running"
                await asyncio.sleep(0.05)
            check(running, "the slow turn never started")

            first = (await api.post(f"/api/sessions/{sid}/abort")).json()
            check(first["aborted"] is True, f"the running abort did not cancel: {first}")
            await wait_idle(api, sid, at_least=2)
            quiet = (await api.get(f"/api/sessions/{sid}/snapshot")).json()["last_seq"]
            again = [
                (await api.post(f"/api/sessions/{sid}/abort")).json() for _ in range(2)
            ]
            final = (await api.get(f"/api/sessions/{sid}/snapshot")).json()["last_seq"]
            check([r["aborted"] for r in again] == [False, False], again)
            check(final == quiet, f"a no-op abort appended an event ({quiet} -> {final})")
        timer.pass_("idle_aborts=3 no_new_events, running_abort=cancelled, extra_aborts=2 silent")
    except Failure as exc:
        timer.fail(str(exc))
        raise


async def step_restart(service: Service, steps: Steps) -> None:
    timer = steps.run("restart + retry the same client_request_id")
    try:
        sid = BURST_SESSION[0]
        message_id = BURST_MESSAGE[0]
        check(sid and message_id, "the burst step did not run")
        service.stop()
        service.start()

        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=60
        ) as api:
            info = (await api.get("/api/info")).json()
            check(info.get("runtime") == "nini_core", f"runtime is {info.get('runtime')}")
            response = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "same prompt body", "client_request_id": BURST_KEY},
            )
            check(response.status_code == 200, response.text)
            check(
                response.json()["message_id"] == message_id,
                f"restart minted a new message: {response.text}",
            )
            items = (await api.get(f"/api/sessions/{sid}/messages?limit=1000")).json()["items"]

        users = [m for m in items if m.get("role") == "user"]
        assistants = [m for m in items if m.get("role") == "assistant"]
        check(len(users) == 1, f"after restart there are {len(users)} user messages")
        check(len(assistants) == 1, f"after restart there are {len(assistants)} assistant messages")
        timer.pass_(f"same message_id={message_id} user_msgs=1 assistant_msgs=1")
    except Failure as exc:
        timer.fail(str(exc))
        raise


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------
async def run(verbose: bool) -> int:
    global MODEL
    MODEL = FakeModel().start()
    tmp = Path(tempfile.mkdtemp(prefix="nini-dedupe-"))
    workspace = tmp / "workspace"
    workspace.mkdir()
    (workspace / "hello.txt").write_text("hello\n", encoding="utf-8")
    service = Service(home=tmp / "home", workspace=workspace, verbose=verbose)
    steps = Steps(6)
    started = time.monotonic()
    try:
        service.start()
        async with httpx.AsyncClient(
            base_url=service.http, headers=service.headers, timeout=30
        ) as api:
            info = (await api.get("/api/info")).json()
            check(info.get("runtime") == "nini_core", f"runtime is {info.get('runtime')}")
        print(f"service: {service.http} runtime=nini_core model={MODEL.base_url}", flush=True)

        await step_concurrent_prompt(service, steps)
        await step_reconnect_churn(service, steps)
        await step_snapshot_boundary(service, steps)
        await step_permission_idempotency(service, steps)
        await step_abort_idempotency(service, steps)
        await step_restart(service, steps)

        print(f"\nALL PASS  ({time.monotonic() - started:.2f}s)", flush=True)
        return 0
    except Failure as exc:
        print(f"\nFAILED: {exc}", flush=True)
        return 1
    except Exception as exc:  # noqa: BLE001 - a crashed harness is a failed run
        import traceback

        traceback.print_exc()
        print(f"\nFAILED (harness): {exc}", flush=True)
        return 1
    finally:
        with contextlib.suppress(Exception):
            service.stop()
        MODEL.stop()
        with contextlib.suppress(Exception):
            import shutil

            shutil.rmtree(tmp, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verbose", action="store_true", help="stream the service log")
    args = parser.parse_args()
    return asyncio.run(run(args.verbose))


if __name__ == "__main__":
    raise SystemExit(main())
