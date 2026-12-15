#!/usr/bin/env python3
"""Three-end interop E2E: real nini-service + real nini-relay, three relay clients.

This is the proof that "remote control" actually works end to end. Nothing here
is faked except the *model*: a tiny OpenAI-compatible SSE server (started in a
background thread on this machine) gives the real `nini_core` runtime a
deterministic turn, so the write tool, its permission handshake and the abort are
all executed by production code paths.

Topology (all loopback, random ports in the 47xxx range, temp dirs only)::

    CLI client  ─┐
    Web client  ─┼─ ws /v1/client?h=<code_hash> ─► nini-relay ─► nini-service
    APP client  ─┘                               (opaque frames)   (nini_core
                                                                   runtime,
                                                                   sqlite)
                                                                        │
                                                          fake OpenAI SSE model

Steps (each prints its own PASS line + elapsed time):

  1. spawn relay + real service (NINI_RELAY_URL points at the relay), wait /health
  2. pair with the real `nini pair` CLI (10-char code), check `/api/relay/status`
  3. open 3 independent relay clients on the same code hash (contract v1.3 §16:
     the service owns the code, the relay only ever sees `sha256(code)`)
  4. the guest capability gate (contract §43): `sessions.create` is refused
     (403 `guest_forbidden/deny`, and the refusal lands in the host audit), the
     host grants it over the real `PUT /api/policy/guest`, and the *same* call
     then answers 201; an ask nobody can attribute is refused (403
     `host_only_approval`, T1109's fail-closed branch) and `sessions.abort` is
     proven denied then granted the same way; `agents.tools` (T1141) is denied
     then granted the same way, because every turn below prompts through a
     guest on the tool-capable `nini` engine; all three `seq` streams agree
  5. A prompts (RPC) -> B and C receive the *same* `part.delta` stream
  6. a *guest* prompts a `write` tool -> the host hands that guest
     `permissions.approve` (the grant T1028 was about) -> the guest still cannot
     settle the ask its own sentence caused: `403 host_only_approval`, the ask
     left **pending** (§43.5, T1028/T1109) -> the **host** settles the same ask
     -> all three ends see `permission.resolved` and the file really lands on
     disk; then the reverse case: the host prompts its own turn, and the same
     guest *may* settle that ask — the rule is "who asked", not "which tool"
  7. C aborts a slow turn -> all three see `message.completed{aborted}`, no
     delta follows it
  8. B disconnects, events are produced while it is away, B reconnects with
     `resume{since}` -> 0 missing, 0 duplicate frames; final `seq` runs 1..N
     with no gaps and is identical on all three ends

Exit code 0 only when every check passed. Subprocesses are always killed.

    uv run python scripts/e2e_three_ends.py
    uv run python scripts/e2e_three_ends.py --verbose
"""

from __future__ import annotations

import argparse
import ast
import asyncio
import base64
import contextlib
import hashlib
import hmac
import inspect
import json
import os
import random
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import TracebackType
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey

ROOT = Path(__file__).resolve().parent.parent

try:
    from websockets.asyncio.client import connect as ws_connect
    from websockets.exceptions import ConnectionClosed
except ImportError:  # pragma: no cover - only when the venv is missing deps
    print("FATAL: websockets missing; run via `uv run python scripts/e2e_three_ends.py`")
    raise SystemExit(2) from None

# Contract §2 event types plus the §29 turn lifecycle pair. Kept in sync with the
# protocol enum rather than hand-copied: a new event type used to be silently
# dropped here, which showed up as `settle()` waiting forever on a seq the ends
# were never allowed to record. Fall back to the literal list if the package is
# not importable (the script is also run against a bare venv).
try:
    from nini_protocol.models import KNOWN_EVENT_TYPES as EVENT_TYPES
except ImportError:  # pragma: no cover - only without the workspace installed
    EVENT_TYPES = frozenset(
        {
            "server.hello",
            "server.heartbeat",
            "session.created",
            "session.updated",
            "session.deleted",
            "session.subagents",
            "message.created",
            "message.updated",
            "message.completed",
            "part.updated",
            "part.delta",
            "tool.call",
            "tool.result",
            "permission.requested",
            "permission.resolved",
            "pty.data",
            "pty.exit",
            "file.changed",
            "turn.started",
            "turn.finished",
            "error",
            "resync.required",
        }
    )

# `server.heartbeat` is deliberately excluded from sequence checks: it is
# ephemeral and reuses the current seq (contract §4), so counting it would
# produce false duplicates. `server.hello` is the connect frame, also unsequenced.
SEQUENCED_TYPES = EVENT_TYPES - {"server.hello", "server.heartbeat", "ack"}

WRITE_PATH = "e2e-written.txt"
WRITE_BODY = "written by the real nini write tool\n"
SLOW_CHUNKS = 60
SLOW_DELAY = 0.03

#: Which end plays the **guest that clicks approve**, and what its wire `by`
#: says. All three relay clients in this fixture are guests of one pairing code
#: (§16: three independent connections, one code); the host is the daemon's
#: owner, reached with `(home / "token")` and never over the relay.
#:
#: `by` (§23) is a *client type* — `cli` / `web` / `mobile` — not a role, so the
#: two are named apart on purpose: `by=web` means "the web client clicked", never
#: "the web end approved". The pre-T1028 script read it as the latter, which is
#: how an e2e asserting "a guest may approve the write its own prompt caused"
#: stayed in the tree after T1028 closed that hole.
GUEST_END = "web"
GUEST_BY = "web"
#: The host's own client type (§23 default, the daemon's local token has no end).
HOST_BY = "cli"


# ---------------------------------------------------------------------------
# fake model: OpenAI-compatible SSE, deterministic turns
# ---------------------------------------------------------------------------


def _chunk(delta: dict[str, Any], finish: str | None = None) -> dict[str, Any]:
    return {
        "id": "chatcmpl-nini-e2e",
        "object": "chat.completion.chunk",
        "created": 0,
        "model": "nini-e2e",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }


def _text_deltas(text: str, size: int = 4) -> list[dict[str, Any]]:
    pieces = [text[i : i + size] for i in range(0, len(text), size)] or [""]
    return [_chunk({"content": piece}) for piece in pieces]


def _last_user(messages: list[dict[str, Any]]) -> str:
    for message in reversed(messages):
        if message.get("role") == "user":
            return str(message.get("content") or "")
    return ""


class FakeModel:
    """Threaded SSE endpoint. `tool` turns drive the real write tool + approval."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def base_url(self) -> str:
        assert self._server is not None
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}/v1"

    def start(self) -> FakeModel:
        handler = _make_handler(self)
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(
            target=self._server.serve_forever, name="nini-fake-model", daemon=True
        )
        self._thread.start()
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
                                    "id": "call_e2e_write",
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
        return _text_deltas(f"nini e2e: {content}"), 0.0


def _make_handler(model: FakeModel) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args: Any) -> None:  # keep the run output clean
            return

        def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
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
                return  # the agent aborted the turn and closed the stream
            finally:
                self.close_connection = True

    return Handler


# ---------------------------------------------------------------------------
# small helpers
# ---------------------------------------------------------------------------


def free_port(low: int, high: int) -> int:
    for _ in range(300):
        port = random.randint(low, high)
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
        return port
    raise RuntimeError(f"no free port in {low}-{high}")


def _opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_json(
    url: str, payload: Any = None, token: str | None = None, method: str | None = None
) -> tuple[int, Any]:
    data = json.dumps(payload).encode() if payload is not None else None
    headers = {"content-type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    # T948: the host policy API is a PUT (`PUT /api/policy/guest/{code_id}`), so
    # the verb has to be choosable; the default keeps every existing caller.
    method = method or ("POST" if data is not None else "GET")
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with _opener().open(request, timeout=5) as response:
            return response.status, json.loads(response.read() or b"null")
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            return exc.code, json.loads(body or b"null")
        except ValueError:
            return exc.code, body.decode(errors="replace")


async def wait_http(url: str, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            status, _ = await asyncio.to_thread(http_json, url)
            if status == 200:
                return
        except (urllib.error.URLError, OSError):
            pass
        await asyncio.sleep(0.1)
    raise RuntimeError(f"{url} never became healthy")


def is_guest_denial(result: dict[str, Any], capability: str) -> bool:
    """True for the gate's refusal shape (`403` + code/capability/reason=deny).

    The literal triple is the contract a phone branches on (contract §43), so the
    assertion checks all four fields rather than "not 201".
    """
    body = result.get("body")
    return (
        result.get("status") == 403
        and isinstance(body, dict)
        and body.get("code") == "guest_forbidden"
        and body.get("capability") == capability
        and body.get("reason") == "deny"
    )


def permission_row(api: str, token: str, request_id: str, timeout: float = 5.0) -> dict[str, Any]:
    """One approval's state, read through the host API (T1129 / T1260).

    T1260 replaced the sqlite read with ``GET /api/permissions/{id}``: the daemon
    owns the storage shape, and a sqlite read would silently turn a renamed
    column into an "empty product bug". The route answers the same host-only /
    runtime ledger rows with ``status`` / ``decision`` / ``author`` (never the
    tool payload), and is host-only — this helper is only called with the
    daemon's owner token.

    ``author`` is the ``{"kind": …}`` view on purpose: *who opened the turn* is
    the one fact the §43.5 gate is decided on, so the step asserts it rather
    than assuming it. Polls briefly because the row is written asynchronously
    right after the event reaches the ends.
    """
    deadline = time.monotonic() + timeout
    last: tuple[int, Any] = (0, None)
    while time.monotonic() < deadline:
        status, body = http_json(f"{api}/api/permissions/{request_id}", None, token)
        if status == 200 and isinstance(body, dict):
            return body
        last = (status, body)
        if status not in (404,):
            raise AssertionError(f"GET /api/permissions/{request_id} failed: {status} {body}")
        time.sleep(0.05)
    raise AssertionError(f"GET /api/permissions/{request_id} never answered: {last}")


async def host_grant(api: str, token: str, bits: dict[str, str]) -> tuple[int, Any]:
    """Widen what a paired guest may do, through the **real** host endpoint.

    `PUT /api/policy/guest` (contract §43, `guest_policy_api.py`) takes
    `{"default": {capability: state}}` and is host-only. Writing the sqlite row
    directly would pass even if the endpoint or the gate were broken, so this
    script never does that.

    Why the default tier and not `PUT /api/policy/guest/{code_id}`: this
    fixture connects the three ends over the real §17 sealed handshake, so each
    channel *does* carry a pairing digest — but the host grant here is meant to
    be one edit that covers all three ends of the one code; the default tier is
    that lever and keeps the setup readable. This limits the grant to *this
    temp daemon* (one machine, one code); the shipped default in `guest_policy.py`
    is not touched.
    """
    return await asyncio.to_thread(
        http_json, f"{api}/api/policy/guest", {"default": bits}, token, "PUT"
    )


def spawn(module: str, args: list[str], env: dict[str, str]) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-m", module, *args],
        cwd=ROOT,
        env={**os.environ, **env},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )


def drain(process: subprocess.Popen, lines: int = 30) -> str:
    """Terminate and return the tail of stderr (best effort, never raises)."""
    with contextlib.suppress(Exception):
        process.terminate()
    try:
        _, err = process.communicate(timeout=10)
    except subprocess.TimeoutExpired:  # pragma: no cover - defensive
        process.kill()
        _, err = process.communicate()
    text = (err or b"").decode(errors="replace").strip().splitlines()
    return "\n".join(text[-lines:])


class Step:
    """One numbered step: PASS/FAIL line with elapsed time, checks counted."""

    def __init__(self, index: int, total: int, label: str, verbose: bool) -> None:
        self.index = index
        self.total = total
        self.label = label
        self.verbose = verbose
        self.checks = 0
        self.started = 0.0

    def __enter__(self) -> Step:
        self.started = time.perf_counter()
        print(f"[{self.index}/{self.total}] {self.label} ", end="", flush=True)
        return self

    def check(self, name: str, ok: bool, detail: Any = None) -> None:
        self.checks += 1
        if ok:
            if self.verbose:
                print(f"\n    ok  {name}")
            return
        print(f"\n    FAIL  {name}" + (f"  — {detail}" if detail is not None else ""))
        raise AssertionError(f"{self.label}: {name}" + (f" ({detail})" if detail else ""))

    def note(self, message: str) -> None:
        if self.verbose:
            print(f"\n    ..  {message}")

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        elapsed = time.perf_counter() - self.started
        if exc_type is None:
            print(f"PASS  ({elapsed:.2f}s, {self.checks} checks)")
        else:
            print(f"FAIL  ({elapsed:.2f}s)")


# ---------------------------------------------------------------------------
# relay client (one per simulated end: CLI / Web / APP)
# ---------------------------------------------------------------------------


def pairing_code_hash(code: str) -> str:
    """Mirror of the canonical form: uppercase, dash stripped, then sha256."""
    canonical = "".join(ch for ch in code if ch not in "- ").upper()
    digest = hashlib.sha256(canonical.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


class End:
    """A relay-attached client that records the event stream it observes.

    T1255/T1143: the three ends complete the real §17 sealed handshake
    (`NINI_E2E=required`) instead of speaking plaintext frames. A plaintext
    relay channel has no `pairing_digest`, so its guest actor has no `code_id`
    and no stable pairing identity — the service then (correctly, fail closed)
    withholds a host-only `permission.requested` from **every** guest and step 6
    can no longer exercise the §43.5 rule. The sealed handshake is also the
    production path (and what gives the guest its identity / `code_id`).
    """

    def __init__(self, name: str, url: str, code: str) -> None:
        self.name = name
        self.url = url
        self.code = code
        self.ws: Any = None
        self.ch: str | None = None
        self.key: bytes | None = None
        self.hello: dict[str, Any] | None = None
        self.events: list[dict[str, Any]] = []
        self.raw_seq: list[int] = []
        self.rpc_errors: list[dict[str, Any]] = []
        self._reader: asyncio.Task[None] | None = None
        self._cond = asyncio.Condition()
        self._pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._counter = 0

    # -- lifecycle ---------------------------------------------------------
    async def _next_outer(self, timeout: float = 10.0) -> dict[str, Any]:
        assert self.ws is not None
        raw = await asyncio.wait_for(self.ws.recv(), timeout)
        message = json.loads(raw)
        if message.get("t") == "ping":
            await self.ws.send(json.dumps({"t": "pong"}))
            return await self._next_outer(timeout)
        return message

    async def _next_payload(self, timeout: float = 10.0) -> bytes:
        while True:
            message = await self._next_outer(timeout)
            if message.get("t") == "error":
                raise AssertionError(f"{self.name}: relay error {message}")
            if message.get("t") == "frame" and message.get("ch") == self.ch:
                return base64.b64decode(str(message.get("payload") or ""))

    async def _send_raw_payload(self, payload: bytes) -> None:
        assert self.ws is not None and self.ch is not None
        blob = base64.b64encode(payload).decode()
        await self.ws.send(json.dumps({"t": "frame", "ch": self.ch, "payload": blob}))

    async def _handshake(self) -> None:
        """§17 client half: X25519 + HKDF(shared || sha256(code)) + HMAC proof."""
        raw = await self._next_payload(10)
        hello = json.loads(raw.decode("utf-8"))
        if hello.get("t") != "e2e.hello" or hello.get("v") != 1:
            raise AssertionError(f"{self.name}: first payload is not e2e.hello: {hello}")
        salt = e2e_mod.b64d(hello.get("salt"))
        peer = X25519PublicKey.from_public_bytes(e2e_mod.b64d(hello.get("pk")))
        private = X25519PrivateKey.generate()
        shared = private.exchange(peer)
        self.key = e2e_mod.derive_key(shared, e2e_mod.code_digest(self.code), salt)
        own_pub = private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        await self._send_raw_payload(
            json.dumps({"t": "e2e.init", "pk": e2e_mod.b64e(own_pub)}).encode("utf-8")
        )
        await self._send_raw_payload(
            json.dumps(
                {"t": "e2e.ready", "proof": e2e_mod.b64e(e2e_mod.proof(self.key, b"client-ready"))}
            ).encode("utf-8")
        )
        ok = json.loads((await self._next_payload(10)).decode("utf-8"))
        if ok.get("t") != "e2e.ok" or not hmac.compare_digest(
            e2e_mod.proof(self.key, b"server-ok"), e2e_mod.b64d(ok.get("proof"))
        ):
            raise AssertionError(f"{self.name}: e2e handshake failed: {ok}")

    async def connect(self, since: int | None = None) -> None:
        self.ws = await ws_connect(
            f"{self.url}/v1/client?h={pairing_code_hash(self.code)}",
            proxy=None,
            max_size=None,
        )
        route = await self._next_outer(10)
        if route.get("t") != "route":
            raise AssertionError(f"{self.name}: unexpected first frame {route}")
        self.ch = str(route["ch"])
        await self._handshake()
        if since is not None:
            await self._send({"type": "resume", "since": since})
        self._reader = asyncio.create_task(self._read(), name=f"end-{self.name}")

    async def close(self) -> None:
        if self.ws is not None:
            with contextlib.suppress(Exception):
                await self.ws.close()
            self.ws = None
        if self._reader is not None:
            self._reader.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._reader
            self._reader = None

    # -- inbound -----------------------------------------------------------
    async def _read(self) -> None:
        assert self.ws is not None
        try:
            async for raw in self.ws:
                if isinstance(raw, bytes | bytearray | memoryview):
                    continue
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                kind = message.get("t")
                if kind == "frame":
                    if message.get("ch") != self.ch:
                        continue
                    blob = base64.b64decode(str(message.get("payload") or ""))
                    assert self.key is not None and self.ch is not None
                    with contextlib.suppress(ValueError):
                        plaintext = e2e_mod.open_sealed(self.key, self.ch.encode("utf-8"), blob)
                        await self._dispatch(json.loads(plaintext))
                elif kind == "error":
                    self.rpc_errors.append(message)
                    await self._wake()
                elif kind == "close":
                    await self._wake()
        except (ConnectionClosed, asyncio.CancelledError):
            return

    async def _dispatch(self, payload: dict[str, Any]) -> None:
        kind = payload.get("type")
        if kind == "rpc.result":
            future = self._pending.pop(str(payload.get("id")), None)
            if future is not None and not future.done():
                future.set_result(payload)
            await self._wake()
            return
        if kind == "pong" or kind == "ack":
            await self._wake()
            return
        if kind not in EVENT_TYPES:
            return
        if kind == "server.hello" and self.hello is None:
            self.hello = payload.get("data") or {}
        self.events.append(payload)
        seq = payload.get("seq")
        if isinstance(seq, int):
            self.raw_seq.append(seq)
        await self._wake()

    async def _wake(self) -> None:
        async with self._cond:
            self._cond.notify_all()

    async def wait(self, predicate: Any, timeout: float = 25.0) -> bool:
        deadline = time.monotonic() + timeout
        async with self._cond:
            while True:
                if predicate():
                    return True
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return predicate()
                try:
                    await asyncio.wait_for(self._cond.wait(), remaining)
                except TimeoutError:
                    return predicate()

    async def wait_event(
        self, kind: str, after: int = 0, where: Any = None, timeout: float = 25.0
    ) -> dict[str, Any] | None:
        """Wait for the first event of `kind` with `seq > after` (and `where`)."""

        def find() -> dict[str, Any] | None:
            for event in self.events:
                if event.get("type") != kind or int(event.get("seq") or 0) <= after:
                    continue
                if where is None or where(event):
                    return event
            return None

        if not await self.wait(lambda: find() is not None, timeout):
            return None
        return find()

    # -- outbound ----------------------------------------------------------
    async def _send(self, payload: dict[str, Any]) -> None:
        assert self.ws is not None and self.ch is not None and self.key is not None
        blob = e2e_mod.seal(self.key, self.ch.encode("utf-8"), json.dumps(payload).encode("utf-8"))
        await self._send_raw_payload(blob)

    async def rpc(
        self, method: str, path: str, body: Any = None, timeout: float = 30.0
    ) -> dict[str, Any]:
        self._counter += 1
        request_id = f"rpc-{self.name}-{self._counter}"
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        frame: dict[str, Any] = {
            "type": "rpc",
            "id": request_id,
            "method": method,
            "path": path,
        }
        if body is not None:
            frame["body"] = body
        await self._send(frame)
        try:
            return await asyncio.wait_for(future, timeout)
        finally:
            self._pending.pop(request_id, None)

    # -- views -------------------------------------------------------------
    def seqs(self) -> list[int]:
        return [
            int(event["seq"])
            for event in self.events
            if event.get("type") in SEQUENCED_TYPES and isinstance(event.get("seq"), int)
        ]

    def deltas(self, message_id: str) -> str:
        return "".join(
            str(event["data"].get("delta") or "")
            for event in self.events
            if event.get("type") == "part.delta"
            and (event.get("data") or {}).get("message_id") == message_id
        )

    def assistant_message_after(self, index: int) -> str | None:
        for event in self.events[index:]:
            if event.get("type") != "message.created":
                continue
            message = (event.get("data") or {}).get("message") or {}
            if message.get("role") == "assistant":
                return str(message.get("id"))
        return None

    def find(self, kind: str, predicate: Any = None) -> list[dict[str, Any]]:
        return [
            event
            for event in self.events
            if event.get("type") == kind and (predicate is None or predicate(event))
        ]


# The guest-side event filter is the **service's** rule, so it is imported from
# its one implementation instead of copied here. T948 hand-listed the host-only
# families (`{"file.changed", "favorites.changed"}`) so that the gap check could
# name them; that copy had a silent failure mode of its own: the shortest way to
# a green run was to add a type to the local list, and a change to `scope.py`
# (a new family allowed, or one dropped) left this script asserting yesterday's
# boundary — loosening either copy makes the e2e green while guests lose events.
#
# Importing `SessionScope.delivers` makes drift *impossible* rather than merely
# detectable: the check asks the production filter what it would do, so the day
# `scope.py` changes, the expectation changes with it. That direction is safe
# only because the pin below (`MUST_STAY_HOST_ONLY`) holds the *other* end: a
# policy loosened to make some other run green turns this script red instead of
# quietly agreeing with it.
#
# Why this script may depend on the service package at all: it already imports
# `nini_protocol` and spawns `nini-service` as a subprocess, from the same venv
# (`uv run`), so `nini_service` is present by construction. The `websockets`
# import above falls back because a missing lib can still run nothing; here a
# copied fallback would reintroduce exactly the drift this check exists to
# catch, so a missing package is fatal.
try:
    from nini_service import e2e as e2e_mod
    from nini_service import scope as scope_module
    from nini_service.scope import SessionScope
except ImportError:  # pragma: no cover - only without the workspace installed
    print("FATAL: nini-service missing; run via `uv run python scripts/e2e_three_ends.py`")
    raise SystemExit(2) from None


async def _always_visible(_session_id: str) -> bool:
    return True


#: A guest scope with the **session** half of the rule pinned to "in scope".
#: A hole can only be blamed on the event *family* here: the three ends share one
#: session they are all allowed to see, and session scope is proven separately.
_GUEST_PROBE = SessionScope(None, {"kind": "guest", "code_id": "e2e-guest-probe"})
_GUEST_PROBE.may_see = _always_visible  # type: ignore[method-assign]

#: The probe's session id. `delivers` answers `error` and the session families
#: only for a frame that *names* a session (`error` without one is dropped — fail
#: closed), so a frame that lost its `session` field must not be excused by that
#: omission: the question asked is "would this family reach the guest", not "did
#: this particular frame happen to be malformed".
_PROBE_SESSION = "e2e-guest-probe-session"

#: Families that must stay host-only **on purpose**, whatever `scope.py` allows
#: today. The hole check below follows the policy so it can never drift; this pin
#: is the opposite direction — it goes red when the policy is *loosened*, which is
#: the shortcut that used to exist here ("add the type to the list, run is green").
#:
#: T969: the pin used to be two hand-picked types (`file.changed` /
#: `favorites.changed`), so every other host-only family (`agent.*`, `media.*`,
#: `shell.*`, `loop.*`, `skill.*`, `prompt.*`, `provider.*`) had no pin at all
#: and a new event family never enlarged it. It is now the **complete** set the
#: source policy withholds, derived from `scope.SessionScope.delivers` below and
#: checked for equality against the catalogue — one extra or one missing key is
#: red. (`projects.*` / `agents.*` in the card's wording have no publisher in
#: this tree: the admin events are `agent.added` / `agent.removed`, and `projects`
#: never publishes an event. If such a family is added, the catalogue scan grows
#: the expected set and this equality fails until the pin carries it too.)
MUST_STAY_HOST_ONLY: frozenset[str] = frozenset(
    {
        "agent.added",
        "agent.removed",
        "favorites.changed",
        "file.changed",
        "loop.auto_approved",
        "loop.finished",
        "loop.paused",
        "loop.resumed",
        "loop.round",
        "loop.round_failed",
        "loop.started",
        "media.job.finished",
        "media.job.started",
        "media.token.issued",
        "media.token.rejected",
        "prompt.dequeued",
        "prompt.queued",
        "provider.retried",
        "shell.exited",
        "shell.output",
        "shell.started",
        "skill.body.loaded",
        "skill.denied",
        "skill.index.loaded",
    }
)

#: Publisher directories scanned for event-type literals (the protocol enum
#: carries the contract types; these three carry the service/admin families —
#: `favorites.changed`, `agent.added`, `shell.*`, `media.*`, `loop.*` — that are
#: deliberately outside `EventType`).
_PUBLISHER_DIRS: tuple[str, ...] = (
    "apps/nini-service/nini_service",
    "packages/nini-core/nini_core",
    "packages/nini-adapter/nini_adapter",
)


def _published_event_catalogue() -> frozenset[str]:
    """Every event type this tree can publish: protocol enum + publisher literals.

    The AST scan is what makes the pin grow on its own: a new `publish("x.y")`
    (or a new `EventType` member) lands in this catalogue, so the host-only
    expectation recomputed from `scope` changes and the equality assertion below
    turns red until the pin (`MUST_STAY_HOST_ONLY`) carries the new type too.
    """
    found: set[str] = set(EVENT_TYPES)
    found.update(scope_module.GUEST_CONTROL_EVENTS)
    found.update(scope_module.GUEST_DENIAL_EVENTS)
    # Calls whose event type is not the first argument.
    arg_position = {"_record": 1, "_publish_media_event": 1}
    publish_calls = {"publish", "publish_many", "_publish", "_record", "_publish_media_event"}
    for rel in _PUBLISHER_DIRS:
        for path in (ROOT / rel).rglob("*.py"):
            if "test" in path.name:
                continue
            try:
                tree = ast.parse(path.read_text(encoding="utf-8"))
            except (SyntaxError, OSError):
                continue
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    func = node.func
                    name = (
                        func.attr
                        if isinstance(func, ast.Attribute)
                        else (func.id if isinstance(func, ast.Name) else "")
                    )
                    index = arg_position.get(name, 0)
                    if name in publish_calls and len(node.args) > index:
                        arg = node.args[index]
                        if (
                            isinstance(arg, ast.Constant)
                            and isinstance(arg.value, str)
                            and "." in arg.value
                        ):
                            found.add(arg.value)
                elif isinstance(node, ast.Assign):
                    # `event = "guest.ask" if ... else "guest.denied"` style
                    # assignments feed the publish call indirectly.
                    value = node.value
                    if (
                        isinstance(value, ast.Constant)
                        and isinstance(value.value, str)
                        and "." in value.value
                    ):
                        for target in node.targets:
                            if isinstance(target, ast.Name) and target.id in {
                                "event",
                                "event_type",
                            }:
                                found.add(value.value)
    return frozenset(found)


def _scope_allow_rules() -> tuple[frozenset[str], frozenset[str]]:
    """`(allowed prefixes, allowed exact types)` read from the live scope module.

    Two of the allow branches are inline literals in `delivers()` (the
    initiator-filtered `permission.*` and the per-connection `pty.*`); the rest
    are the module constants. Reading `delivers()`'s own source for its
    `startswith("…")` / `type_ == "…"` literals keeps this derived from the one
    implementation instead of a second hand-maintained allow list.
    """
    source = inspect.getsource(SessionScope.delivers)
    prefixes = set(scope_module.GUEST_SESSION_EVENT_PREFIXES)
    prefixes.update(re.findall(r'startswith\("([^"]+)"\)', source))
    exact = set(scope_module.GUEST_CONTROL_EVENTS)
    exact.update(scope_module.GUEST_DENIAL_EVENTS)
    exact.update(re.findall(r'type_\s*(?:==|!=)\s*"([^"]+)"', source))
    return frozenset(prefixes), frozenset(exact)


def _source_host_only_types() -> frozenset[str]:
    """What the policy withholds (the fail-closed complement of the allow rules)."""
    prefixes, exact = _scope_allow_rules()
    return frozenset(
        kind
        for kind in _published_event_catalogue()
        if kind not in exact and not any(kind.startswith(prefix) for prefix in prefixes)
    )


async def guest_could_receive(event: dict[str, Any]) -> bool:
    """Could any guest receive `event`, were its session in scope?

    The answer comes from `SessionScope.delivers` itself — this function adds no
    rule of its own. `False` means the family (or its data) is withheld from
    guests by policy, which is an explanation for a hole; `True` means the frame
    was lost.
    """
    probe = event if event.get("session") else {**event, "session": _PROBE_SESSION}
    return await _GUEST_PROBE.delivers(probe)


class HostFeed:
    """The host's own `GET /ws` feed: the same events, **unfiltered** (contract §4).

    The three ends are guests, and T803 filters their stream by session scope and
    by event family, so a guest's seq numbers legitimately have holes. Without a
    host-side view the only honest check left would be "no duplicates", which
    would stop noticing an event that vanished for everybody. This feed supplies
    the missing half: the seq -> frame map, so a hole can be *explained* (the
    guest filter withholds it) or reported.
    """

    def __init__(self) -> None:
        self.by_seq: dict[int, str] = {}
        self.events: dict[int, dict[str, Any]] = {}
        self._ws: Any = None
        self._reader: asyncio.Task[None] | None = None
        # T1018 observation: everything needed to tell "the server never sent
        # this seq" apart from "the client dropped it while reading".
        self.arrivals: list[tuple[int, str]] = []
        self.resyncs: list[dict[str, Any]] = []
        self.duplicates: list[int] = []
        self.out_of_order: list[tuple[int, int]] = []
        self.max_seq = -1
        self.heartbeats = 0

    async def connect(self, url: str) -> None:
        self._ws = await ws_connect(url, proxy=None, max_size=None)
        self._reader = asyncio.create_task(self._read(), name="host-feed")

    async def _read(self) -> None:
        assert self._ws is not None
        try:
            async for raw in self._ws:
                if isinstance(raw, bytes | bytearray | memoryview):
                    continue
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                seq = message.get("seq")
                kind = message.get("type")
                if not (isinstance(seq, int) and isinstance(kind, str)):
                    continue
                if kind == "server.heartbeat":
                    # Ephemeral and reuses the live seq — never a published frame.
                    self.heartbeats += 1
                    continue
                if kind == "resync.required":
                    # The bus/subscription told this connection to rebuild: the
                    # frames it skipped will never arrive on this socket.
                    self.resyncs.append(message)
                    self.arrivals.append((seq, kind))
                    continue
                if seq in self.by_seq:
                    self.duplicates.append(seq)
                if seq < self.max_seq:
                    self.out_of_order.append((self.max_seq, seq))
                self.max_seq = max(self.max_seq, seq)
                self.arrivals.append((seq, kind))
                self.by_seq[seq] = kind
                self.events[seq] = message
        except (ConnectionClosed, asyncio.CancelledError):
            return

    async def seen(self, seq: int, timeout: float = 25.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if seq in self.by_seq:
                return True
            await asyncio.sleep(0.05)
        return seq in self.by_seq

    def event_of(self, seq: int) -> dict[str, Any] | None:
        return self.events.get(seq)

    def diagnostics(self) -> dict[str, Any]:
        return {
            "received": len(self.by_seq),
            "max_seq": self.max_seq,
            "resyncs": [
                {
                    "seq": item.get("seq"),
                    "since": (item.get("data") or {}).get("since"),
                    "latest": (item.get("data") or {}).get("latest"),
                }
                for item in self.resyncs
            ],
            "duplicates": self.duplicates[:5],
            "out_of_order": self.out_of_order[:5],
            "heartbeats": self.heartbeats,
        }

    async def close(self) -> None:
        if self._ws is not None:
            with contextlib.suppress(Exception):
                await self._ws.close()
            self._ws = None
        if self._reader is not None:
            self._reader.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._reader
            self._reader = None


def read_bus_trace(path: Path | None) -> dict[int, dict[str, Any]]:
    """T1018: fold the service's read-only bus trace into per-seq stages.

    `nini_core.bus` writes one JSON line per `announce` and per subscriber
    `offer`/`offer_overflow` when `NINI_E2E_BUS_TRACE` is set. The fold below
    answers, for one missing seq, whether the row was announced (write + counter
    advanced), how many subscribers were offered it, and whether any offer hit a
    full queue (which substitutes a `resync.required` frame).
    """
    folded: dict[int, dict[str, Any]] = {}
    if path is None:
        return folded
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return folded
    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        seq = record.get("seq")
        if not isinstance(seq, int):
            continue
        slot = folded.setdefault(
            seq, {"announce": False, "type": None, "offers": 0, "overflows": 0}
        )
        stage = record.get("stage")
        if stage == "announce":
            slot["announce"] = True
            slot["type"] = record.get("type")
        elif stage == "offer":
            slot["offers"] += 1
        elif stage == "offer_overflow":
            slot["overflows"] += 1
    return folded


def diagnose_lost_seq(seq: int, host: HostFeed, trace: dict[int, dict[str, Any]]) -> dict[str, Any]:
    """Which stage lost `seq`, from the observation points of step 8 (T1018)."""
    entry = trace.get(seq)
    if entry is None:
        stage = "write_or_counter (no bus announce line for this seq)"
    elif not entry["announce"]:
        stage = "write_or_counter (seq in trace without an announce)"
    elif entry["overflows"]:
        stage = "queue_overflow (offer dropped a full subscriber queue -> resync)"
    elif entry["offers"] == 0:
        stage = "no_subscriber_offer (announced but offered to nobody)"
    elif host.resyncs:
        stage = "socket_or_client_after_resync (announced+offered, host got resync.required)"
    else:
        stage = "socket_or_client (announced+offered, host feed never read the frame)"
    return {
        "stage": stage,
        "bus_trace": entry,
        "host_feed": host.diagnostics(),
    }


# ---------------------------------------------------------------------------
# the run
# ---------------------------------------------------------------------------


class Harness:
    def __init__(self, verbose: bool) -> None:
        self.verbose = verbose
        self.relay: subprocess.Popen | None = None
        self.service: subprocess.Popen | None = None
        self.model = FakeModel()
        self.host = HostFeed()
        self.latest_seq = 0
        self.trace_path: Path | None = None

    # -- queries -----------------------------------------------------------
    async def snapshot_seq(self, api: str, token: str, session_id: str) -> int:
        status, body = await asyncio.to_thread(
            http_json, f"{api}/api/sessions/{session_id}/snapshot", None, token
        )
        if status != 200 or not isinstance(body, dict):
            raise AssertionError(f"snapshot failed: {status} {body}")
        return int(body.get("last_seq") or 0)

    async def free(self, api: str, token: str, session_id: str, timeout: float = 10.0) -> bool:
        """Wait until this session would accept the prompt we are about to send.

        **Why a request and not an event.** A prompt typed after a turn ends is
        refused with ``409 session_busy`` until the turn's *task* is reaped, and
        none of the three "looks finished" signals a client can watch is that
        moment:

        * ``message.completed`` is the **message's** end. §29 makes
          ``turn.finished`` the turn's last event, so the final
          ``message.completed`` necessarily arrives first — measured on this box
          (2026-12-14, the step-6 host turn): ``message.completed`` →
          ``turn.finished`` ``1.13 ms`` → session free ``1.28 ms``, and wider on
          a loaded CI runner;
        * ``session.updated``/``status: idle`` is written by ``_run`` *before*
          ``turn.finished``, so the row is already idle while ``is_running`` is
          still true;
        * ``turn.finished`` is published *by* the turn task, so that task is
          still alive (and still refuses) for the few instructions after it.

        CI run `49169638543` is exactly that gap: step 6 saw the final
        ``message.completed``, step 7 prompted, and the service answered
        ``409 {'code': 'session_busy', 'running_ms': 48}`` — a real turn, not a
        stale row. Reproduced locally in the same session shape: of 1800 prompts
        sent the instant a turn's final ``message.completed`` landed, 6 were
        refused ``409 session_busy`` with ``running_ms`` 19…53; asking first
        refused 0 of 1800.

        So the wait asks the service the question ``POST /prompt`` asks:
        ``POST /sessions/{id}/force-idle`` answers ``409 session_busy`` while a
        live turn runs (it never kills one) and a no-op ``200`` once it is gone.
        ``False`` means the session never freed — a real hang, which the caller
        reports instead of turning into a mystery 409 two steps later.

        ``200`` with ``reset: true`` is *also* an error: that means the row said
        ``running`` while nothing ran, i.e. a turn died without resetting it.
        Every gate here runs after the turn's own ``turn.finished``, where the
        row must already be ``idle`` — so a reset here would be the product bug
        this gate must report, never paper over.

        T1158: this is still a *write* endpoint used as a read probe. The
        preferred fix (option A, a read-only ``GET /sessions/{id}/turn``) lives
        in ``apps/nini-service`` product code and is out of this card's boundary
        (recorded as a gap in the T1250 report). The cheap guard (option B) is
        here: a ``200`` answer may not claim it killed a turn (``killed: true``)
        nor that a turn is still running (``running: true``). If the route ever
        grows the side effect of killing a live turn, this raises instead of
        silently letting the gate "successfully" kill the turn and carry on.
        """
        deadline = time.monotonic() + timeout
        while True:
            status, body = await asyncio.to_thread(
                http_json, f"{api}/api/sessions/{session_id}/force-idle", {}, token
            )
            if status == 200:
                if (body or {}).get("reset"):
                    raise AssertionError(
                        "the service had to reset a stale 'running' row: a turn ended "
                        f"without setting the session idle ({body})"
                    )
                # T1158 (B): force-idle is a write endpoint used as a read probe.
                # These two answers would mean the route's semantics changed from
                # "never touch a live turn" to something with side effects.
                if (body or {}).get("killed"):
                    raise AssertionError(
                        "force-idle answered 200 with killed=true: the probe just "
                        f"killed a live turn — this gate cannot use a write route as a "
                        f"read probe any more (T1158) ({body})"
                    )
                if (body or {}).get("running"):
                    raise AssertionError(
                        "force-idle answered 200 while still reporting running=true: "
                        f"the session is not idle, retrying would be a lie ({body})"
                    )
                return True
            if status != 409:  # 404/501: not a busy answer — never swallow it
                raise AssertionError(f"force-idle probe failed: {status} {body}")
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.05)

    async def settle(self, ends: list[End], api: str, token: str, session_id: str) -> int:
        """Wait until the service log stops growing and every end has seen it."""
        last = -1
        stable = 0
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            latest = await self.snapshot_seq(api, token, session_id)
            got = [end.seqs()[-1] if end.seqs() else 0 for end in ends]
            if latest == last and all(value >= latest for value in got):
                stable += 1
                if stable >= 2:
                    self.latest_seq = latest
                    return latest
            else:
                stable = 0
            last = latest
            await asyncio.sleep(0.12)
        # Name the laggard: "ends=3" alone cannot tell an end that is behind
        # from an end that stopped streaming altogether.
        detail = ", ".join(f"{end.name}={end.seqs()[-1] if end.seqs() else 0}" for end in ends)
        raise AssertionError(f"events never settled (latest={last}, {detail})")

    # -- cleanup -----------------------------------------------------------
    def stop(self) -> None:
        for process in (self.service, self.relay):
            if process is None:
                continue
            with contextlib.suppress(Exception):
                process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:  # pragma: no cover - defensive
                process.kill()
        self.model.stop()


async def run(harness: Harness, steps_total: int, stress: bool = False) -> None:
    verbose = harness.verbose

    # 1 -------------------------------------------------------------------
    relay_port = free_port(47100, 47499)
    service_port = free_port(47500, 47999)
    home = Path(tempfile.mkdtemp(prefix="nini-e2e3-home-"))
    workspace = Path(tempfile.mkdtemp(prefix="nini-e2e3-ws-"))
    (workspace / "hello.txt").write_text("hello from the three-end e2e\n", encoding="utf-8")
    machine_id = f"e2e-three-{random.randint(100000, 999999)}"
    model = harness.model.start()
    # T1018: the service writes a read-only bus trace (announce / offer /
    # overflow per seq) so a missing host frame names its stage instead of
    # leaving only the `no host frame` symptom.
    harness.trace_path = home / "bus-trace.jsonl"

    relay_url = f"ws://127.0.0.1:{relay_port}"
    with Step(1, steps_total, "spawn relay + real nini-service", verbose) as step:
        harness.relay = spawn(
            "nini_relay",
            ["--host", "127.0.0.1", "--port", str(relay_port), "--text-logs"],
            {"NINI_RELAY_LOG_LEVEL": "warning", "NINI_RELAY_RATE_LIMIT_PER_MIN": "600"},
        )
        harness.service = spawn(
            "nini_service",
            [
                "--host",
                "127.0.0.1",
                "--port",
                str(service_port),
                "--home",
                str(home),
                "--workspace",
                str(workspace),
                "--no-watch",
                "--log-level",
                "warning",
            ],
            {
                "NINI_RELAY_URL": relay_url,
                "NINI_MACHINE_ID": machine_id,
                "NINI_MACHINE_KEY": "e2e-three-machine-key",
                "NINI_RUNTIME": "core",
                # §17 sealed handshake (contract v1.3): the guest actor gets its
                # pairing digest/identity from the real handshake, which is what
                # lets §43.5 deliver a host-only permission event to its author
                # (and what production runs).
                "NINI_E2E": "required",
                # This scenario *is* the approval handshake: a write must ask, so
                # the in-project auto-allow (default on) is switched off here.
                "NINI_PROJECT_WRITES": "ask",
                "NINI_BASE_URL": model.base_url,
                "NINI_MODEL": "nini-e2e",
                "NINI_API_KEY": "e2e",
                "NO_PROXY": "127.0.0.1,localhost",
                "NINI_E2E_BUS_TRACE": str(harness.trace_path),
            },
        )
        await wait_http(f"http://127.0.0.1:{relay_port}/health")
        await wait_http(f"http://127.0.0.1:{service_port}/health")
        token = (home / "token").read_text(encoding="utf-8").strip()
        api = f"http://127.0.0.1:{service_port}"
        status, info = await asyncio.to_thread(http_json, f"{api}/api/info", None, token)
        step.check("service /api/info 200", status == 200, f"{status} {info}")
        # The host's own unfiltered stream (contract §4). It is not one of the
        # three ends; it is the reference that lets step 8 tell "a guest may not
        # see this" apart from "this event was lost for everybody".
        await harness.host.connect(f"ws://127.0.0.1:{service_port}/ws?token={token}&since=0")
        step.check("host opened its own /ws feed", await harness.host.seen(0))
        step.check(
            "runtime 是真实 nini_core（不是 stub）",
            isinstance(info, dict) and info.get("runtime") == "nini_core",
            info.get("runtime") if isinstance(info, dict) else info,
        )
        step.note(f"relay :{relay_port}  service :{service_port}  workspace {workspace}")
        step.note(f"fake model on {model.base_url}")

    # 2 -------------------------------------------------------------------
    with Step(2, steps_total, "pair through the real `nini pair` CLI", verbose) as step:
        code = ""
        for _ in range(150):
            status, body = await asyncio.to_thread(
                http_json, f"{api}/api/relay/status", None, token
            )
            if status == 200 and isinstance(body, dict) and body.get("connected"):
                break
            await asyncio.sleep(0.1)
        else:
            raise AssertionError("service never connected to the relay")

        env = {
            "NINI_HOME": str(home),
            "NINI_TOKEN": token,
            "NINI_SERVICE_URL": api,
            "NO_COLOR": "1",
            # Pin the CLI language: the code line is parsed below, and a Chinese
            # or English host both have to yield the same, matchable output.
            "NINI_LANG": "en",
            "PATH": os.environ.get("PATH", ""),
        }
        proc = await asyncio.to_thread(
            subprocess.run,
            [sys.executable, "-m", "nini_cli", "pair"],
            cwd=str(ROOT),
            env={**os.environ, **env},
            capture_output=True,
            text=True,
            timeout=30,
        )
        output = (proc.stdout or "") + (proc.stderr or "")
        match = re.search(r"pairing code:\s*([0-9A-Z]{5}-[0-9A-Z]{5})", output) or re.search(
            # ...and stay locale-proof: the code is Crockford base32 and is the
            # only XXXXX-XXXXX token the command prints, whatever the label says.
            r"\b([0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5})\b",
            output,
        )
        step.check("nini pair exit 0", proc.returncode == 0, output.strip()[-400:])
        step.check(
            "nini pair printed a 10-char Crockford code",
            match is not None,
            output.strip()[-400:],
        )
        code = match.group(1) if match else ""
        status, body = await asyncio.to_thread(http_json, f"{api}/api/relay/status", None, token)
        step.check(
            "relay status: connected + machine id",
            status == 200
            and body.get("connected") is True
            and body.get("machine_id") == machine_id,
            body,
        )
        step.note(f"pairing code {code}")

    ends = {
        "cli": End("cli", relay_url, code),
        "web": End("web", relay_url, code),
        "app": End("app", relay_url, code),
    }

    # 3 -------------------------------------------------------------------
    with Step(3, steps_total, "open 3 independent relay clients (same code)", verbose) as step:
        for end in ends.values():
            await end.connect()
        for end in ends.values():
            ok = await end.wait(lambda end=end: end.hello is not None)
            step.check(f"{end.name} client received server.hello", ok)
            step.check(f"{end.name} relay routed to our machine", bool(end.ch))
            step.check(
                f"{end.name} server.hello.protocol == 1",
                (end.hello or {}).get("protocol") == 1,
                end.hello,
            )
        hellos = [json.dumps(end.hello, sort_keys=True) for end in ends.values()]
        step.check("three server.hello payloads are identical", len(set(hellos)) == 1, hellos)
        status, body = await asyncio.to_thread(http_json, f"{api}/api/relay/status", None, token)
        step.check(
            "service reports 3 paired clients",
            status == 200 and body.get("paired_clients") == 3,
            body,
        )
        step.note(f"channels: {[end.ch for end in ends.values()]}")

    # 4 -------------------------------------------------------------------
    with Step(
        4, steps_total, "guest gate: deny -> host grant -> allow, then the seq stream", verbose
    ) as step:
        # T948: a paired guest is **denied** `sessions.create` by default (T803,
        # owner decision: opening a conversation is a right the host grants, not
        # something pairing implies). Asserting the refusal first is a product
        # statement in its own right — a broken gate that let anyone create a
        # session would fail here.
        created = await ends["cli"].rpc("POST", "/api/sessions", {"title": "three ends"})
        step.check(
            "guest is denied sessions.create by default (403 guest_forbidden/deny)",
            is_guest_denial(created, "sessions.create"),
            created,
        )
        step.note(f"denied: status={created.get('status')} body={created.get('body')}")
        # The owner can see that refusal: `GET /api/policy/guest/denied` is the
        # host-only audit ring (`GuestAudit`). A gate that refuses silently is
        # undebuggable from the owner's side, so the evidence is checked here.
        status, audit = await asyncio.to_thread(
            http_json, f"{api}/api/policy/guest/denied", None, token
        )
        refusal = next(
            (
                item
                for item in ((audit or {}).get("items") or [])
                if item.get("capability") == "sessions.create"
                and item.get("path") == "/api/sessions"
            ),
            None,
        )
        step.check(
            "the refusal is visible in the host's guest audit",
            status == 200 and refusal is not None,
            audit,
        )
        step.note(f"audit entry: {refusal}")
        # 1) grant the one bit this scenario needs to open a conversation.
        status, granted = await host_grant(api, token, {"sessions.create": "allow"})
        step.check(
            "host grants sessions.create over PUT /api/policy/guest",
            status == 200
            and ((granted or {}).get("default") or {}).get("sessions.create") == "allow",
            granted,
        )
        step.note(
            "granted: "
            + str(((granted or {}).get("default") or {}).get("sessions.create"))
            + " via PUT /api/policy/guest"
        )
        # 2) the *same* call now succeeds: the grant really reached the gate.
        # No reconnect happened, so this also proves the policy is read per
        # request rather than cached in the connection.
        created = await ends["cli"].rpc("POST", "/api/sessions", {"title": "three ends"})
        step.check(
            "A creates a session over RPC (201 after the grant)",
            created.get("status") == 201,
            created,
        )
        step.note(f"allowed: status={created.get('status')} body={created.get('body')}")
        body = created.get("body") or {}
        session_id = str(body.get("id") or "") if isinstance(body, dict) else ""
        step.check("session id came back from the service", bool(session_id), created)

        # T1141: a guest prompt on a tool-capable session (the built-in `nini`
        # engine every turn below runs on) needs `agents.tools`, which ships as
        # deny. Prove the refusal here, then widen *this temp daemon's* guest
        # policy over the real host endpoint; the shipped default stays deny
        # (pinned by `apps/nini-service/tests/test_guest_agent_tools.py`).
        denied_prompt = await ends["cli"].rpc(
            "POST", f"/api/sessions/{session_id}/prompt", {"text": "should be denied"}
        )
        step.check(
            "guest is denied agents.tools by default (403 agent_tools_denied)",
            denied_prompt.get("status") == 403
            and (denied_prompt.get("body") or {}).get("code") == "agent_tools_denied"
            and (denied_prompt.get("body") or {}).get("capability") == "agents.tools"
            and (denied_prompt.get("body") or {}).get("reason") == "deny",
            denied_prompt,
        )
        status, granted = await host_grant(api, token, {"agents.tools": "allow"})
        step.check(
            "host grants agents.tools over PUT /api/policy/guest",
            status == 200 and ((granted or {}).get("default") or {}).get("agents.tools") == "allow",
            granted,
        )

        # T803 also left `sessions.abort` and `permissions.approve` at `deny`, and
        # steps 6/7 exercise both: the next two stale assumptions. `abort` is
        # proven gated and granted right here; `permissions.approve` is granted in
        # step 6, where a real ask exists that the bit alone decides.
        denied_abort = await ends["app"].rpc("POST", f"/api/sessions/{session_id}/abort", {})
        step.check(
            "guest is denied sessions.abort by default",
            is_guest_denial(denied_abort, "sessions.abort"),
            denied_abort,
        )
        # An approval id nobody can attribute is the **host's** to settle — T1109
        # made that branch fail closed, so the gate answers before the route
        # looks the id up ("no row anywhere" means nobody can say who asked).
        # `session_id` is reused as a syntactically valid, certainly-unknown id:
        # the answer is about attribution, not about the id existing. (This probe
        # used to expect `guest_forbidden/deny permissions.approve`, the pre-T1109
        # answer; the bit's own default is pinned by the capability table in
        # `apps/nini-service/tests/test_guest_policy.py`, and step 6 grants it
        # deliberately so its absence cannot explain that step's refusal.)
        unattributable = await ends[GUEST_END].rpc(
            "POST", f"/api/permissions/{session_id}", {"decision": "allow", "by": GUEST_BY}
        )
        # T1123: the code is `host_only_approval`; the `reason` names *why* —
        # `host_only_unattributed` for an ask nobody can attribute (pre-T1123
        # both this and a guest's own turn said the bare `host_only`).
        step.check(
            "an ask nobody can attribute is refused to a guest (403 host_only_approval)",
            unattributable.get("status") == 403
            and (unattributable.get("body") or {}).get("code") == "host_only_approval"
            and (unattributable.get("body") or {}).get("reason") == "host_only_unattributed",
            unattributable,
        )
        # `permissions.approve` is *not* granted here: step 6 hands the guest that
        # exact bit **before** its first attempt, so the refusal there cannot be
        # explained by "the visitor lacked the capability" (T1028's own setup).
        status, granted = await host_grant(api, token, {"sessions.abort": "allow"})
        step.check(
            "host grants sessions.abort for step 7",
            status == 200
            and ((granted or {}).get("default") or {}).get("sessions.abort") == "allow",
            granted,
        )

        for end in ends.values():
            ok = await end.wait(
                lambda end=end: any(
                    event.get("type") == "session.created"
                    and (event.get("data") or {}).get("session", {}).get("id") == session_id
                    for event in end.events
                )
            )
            step.check(f"{end.name} saw session.created", ok)
        latest = await harness.settle(list(ends.values()), api, token, session_id)
        step.check("service log has events (last_seq > 0)", latest > 0, latest)
        streams = {name: end.seqs() for name, end in ends.items()}
        step.check(
            "all three seq streams are identical",
            streams["cli"] == streams["web"] == streams["app"],
            {name: value[-8:] for name, value in streams.items()},
        )
        expected = list(range(1, len(streams["cli"]) + 1))
        step.check(
            "seq starts at 1 and has no gaps", streams["cli"] == expected, streams["cli"][:20]
        )

    # 5 -------------------------------------------------------------------
    with Step(5, steps_total, "A prompts, B and C see the same deltas", verbose) as step:
        index = {name: len(end.events) for name, end in ends.items()}
        reply = await ends["cli"].rpc(
            "POST", f"/api/sessions/{session_id}/prompt", {"text": "say hello to all ends"}
        )
        step.check("prompt RPC -> 200", reply.get("status") == 200, reply)
        message_id = ""
        for name, end in ends.items():
            ok = await end.wait(
                lambda end=end, idx=index[name]: end.assistant_message_after(idx) is not None
            )
            step.check(f"{name} saw the assistant message", ok)
            assistant_id = end.assistant_message_after(index[name]) or ""
            # T1153: anchor on *this* message, not "some message.completed ever
            # seen" — the latter passes on the previous turn's frame and hides a
            # stream that stopped right here.
            ok = (
                await end.wait_event(
                    "message.completed",
                    where=lambda event, mid=assistant_id: (
                        (event.get("data") or {}).get("message_id") == mid
                    ),
                )
                is not None
            )
            step.check(f"{name} saw message.completed for this turn's message", ok)
            message_id = end.assistant_message_after(index[name]) or message_id
        texts = {name: end.deltas(message_id) for name, end in ends.items()}
        step.check("assistant message id agrees on all ends", message_id != "", message_id)
        step.check(
            "B/C receive exactly the same part.delta stream as A",
            texts["cli"] == texts["web"] == texts["app"] and texts["cli"] != "",
            texts,
        )
        step.check(
            "streamed text matches the model reply",
            texts["cli"] == "nini e2e: say hello to all ends",
            texts["cli"],
        )
        await harness.settle(list(ends.values()), api, token, session_id)

    # 6 -------------------------------------------------------------------
    with Step(
        6, steps_total, "a guest's write ask is the host's to settle (403 -> host allow)", verbose
    ) as step:
        # Who is who — because the pre-T1028 script wrote `by="web"` and read it
        # as "the web end approved it", which hid the question this step is
        # about. All three ends are **guests** of one pairing code; the host is
        # the daemon's owner (local token, no relay, no `End`).
        index = {name: len(end.events) for name, end in ends.items()}
        marks = {name: (end.seqs()[-1] if end.seqs() else 0) for name, end in ends.items()}
        # T1153: the previous step's turn may still be finishing (`message.completed`
        # is not "the session is free" — see `Harness.free`), and a prompt sent
        # into that gap is refused `409 session_busy`. Ask before prompting.
        step.check(
            "the session is free before the guest prompts (no turn is closing)",
            await harness.free(api, token, session_id),
        )
        reply = await ends["cli"].rpc(
            "POST", f"/api/sessions/{session_id}/prompt", {"text": "please write the e2e file"}
        )
        step.check("write prompt RPC -> 200", reply.get("status") == 200, reply)
        request_ids: dict[str, str] = {}
        for name, end in ends.items():
            ok = await end.wait(
                lambda end=end, mark=marks[name]: any(
                    event.get("type") == "permission.requested"
                    and event.get("seq", 0) > mark
                    and (event.get("data") or {}).get("request", {}).get("tool") == "write"
                    for event in end.events
                ),
                timeout=25,
            )
            step.check(f"{name} received permission.requested(write)", ok)
            for event in end.events:
                request = (event.get("data") or {}).get("request") or {}
                if event.get("type") == "permission.requested" and request.get("tool") == "write":
                    request_ids[name] = str(request.get("id"))
        step.check(
            "all ends agree on the permission request id",
            len(set(request_ids.values())) == 1 and bool(request_ids),
            request_ids,
        )
        request_id = next(iter(request_ids.values()))
        author = (permission_row(api, token, request_id)).get("author") or {}
        step.check(
            "the ask names its initiator: the guest that prompted (author.kind=guest)",
            author.get("kind") == "guest",
            author,
        )

        # (0) hand the guest **the very grant T1028 was about**. Without it the
        # refusal below could be read as "this visitor may not approve anything",
        # which is a weaker, different statement; with it, the only thing left
        # that can refuse the click is *who opened the turn* — and that is what
        # the next assertion has to prove. (T1028's unit test sets up the same
        # grant for the same reason.)
        status, granted = await host_grant(api, token, {"permissions.approve": "allow"})
        step.check(
            "host grants the guest permissions.approve (the grant T1028 was about)",
            status == 200
            and ((granted or {}).get("default") or {}).get("permissions.approve") == "allow",
            granted,
        )

        # (1) the guest tries to settle the ask its **own sentence** caused.
        # 403 is the contract's answer (§43.5), not a regression: T1028 closed
        # this hole — a guest holding `permissions.approve` could sign off the
        # `write` its own prompt triggered, and core executed it on the host's
        # disk. The gate refuses **before** that bit is read, so the grant above
        # cannot reach it.
        refused = await ends[GUEST_END].rpc(
            "POST", f"/api/permissions/{request_id}", {"decision": "allow", "by": GUEST_BY}
        )
        refusal = refused.get("body") if isinstance(refused.get("body"), dict) else {}
        step.check(
            "guest approves its own prompt's ask -> 403 host_only_approval",
            refused.get("status") == 403
            and refusal.get("code") == "host_only_approval"
            and refusal.get("capability") == "write"
            and refusal.get("reason") == "host_only_guest",
            refused,
        )
        step.check(
            "the refusal names the request back (a UI can render 'waiting for the host')",
            refusal.get("approval_id") == request_id,
            refused,
        )
        # (2) …and the row is untouched: a curious click cannot close the queue.
        # T1028's assertion — the same table `runtime.pending_permissions` reads.
        # Both faces of "pending" are checked (the ledger row *and* the absence of
        # a `permission.resolved` frame), so a settlement that never wrote the row
        # cannot pass by being silent on one side only.
        pending = permission_row(api, token, request_id)
        step.check(
            "after the guest's 403 the ask is still pending",
            pending.get("status") == "pending" and not pending.get("decision"),
            pending,
        )
        await harness.settle(list(ends.values()), api, token, session_id)
        early = {
            name: end.find(
                "permission.resolved",
                lambda event, rid=request_id: (event.get("data") or {}).get("request_id") == rid,
            )
            for name, end in ends.items()
        }
        step.check(
            "the 403 announced nothing (no permission.resolved yet)", not any(early.values()), early
        )
        step.note(
            f"guest(by={GUEST_BY}) -> 403 host_only_approval; "
            f"row status={pending.get('status')}; no resolved frame on any end"
        )

        # (3) the host settles the very same ask, through the host API.
        status, settled = await asyncio.to_thread(
            http_json, f"{api}/api/permissions/{request_id}", {"decision": "allow"}, token
        )
        step.check(
            "host approves the same ask -> 200 allow",
            status == 200
            and isinstance(settled, dict)
            and settled.get("decision") == "allow"
            and settled.get("request_id") == request_id,
            settled,
        )
        decision = settled.get("decision") if isinstance(settled, dict) else settled
        step.note(f"host(by={HOST_BY}) -> {status} decision={decision}")

        for name in ("cli", "web", "app"):
            ok = await ends[name].wait(
                lambda end=ends[name]: any(
                    event.get("type") == "permission.resolved"
                    and (event.get("data") or {}).get("request_id") == request_id
                    for event in end.events
                )
            )
            step.check(f"{name} saw permission.resolved", ok)
            resolved = [
                event
                for event in ends[name].events
                if event.get("type") == "permission.resolved"
                and (event.get("data") or {}).get("request_id") == request_id
            ][0]
            data = resolved.get("data") or {}
            step.check(
                f"{name} resolved decision=allow by={HOST_BY} (the host's client)",
                data.get("decision") == "allow" and data.get("by") == HOST_BY,
                data,
            )
        tool_results: dict[str, dict[str, Any]] = {}
        for name in ("cli", "web", "app"):
            result = await ends[name].wait_event(
                "tool.result",
                after=marks[name],
                where=lambda event: (event.get("data") or {}).get("status") == "completed",
            )
            step.check(f"{name} saw tool.result completed", result is not None)
            tool_results[name] = result or {}
        for name in ("cli", "web", "app"):
            boundary = int(tool_results[name].get("seq") or 0)
            finished = await ends[name].wait_event("message.completed", after=boundary)
            step.check(f"{name} saw the turn finish after the tool result", finished is not None)

        # T812: a guest has no `projects.select`, so its session is filed in the
        # **echo bucket** and its cwd is `$NINI_HOME/echo`, not the host's
        # `--workspace` (the pre-T812 script assumed the latter and would now
        # "fail" on a file that was written correctly, one directory away). Read
        # the cwd the service actually stored and check there — that is also the
        # path the guest's own files API sees.
        status, detail = await asyncio.to_thread(
            http_json, f"{api}/api/sessions/{session_id}", None, token
        )
        session_cwd = detail.get("cwd") if isinstance(detail, dict) else None
        step.check(
            "host can read the guest session's cwd",
            status == 200 and isinstance(session_cwd, str) and bool(session_cwd),
            detail,
        )
        written = Path(str(session_cwd)) / WRITE_PATH
        step.check("the write tool really wrote the file", written.exists(), str(written))
        step.check(
            "file content matches the approved tool call",
            written.exists() and written.read_text(encoding="utf-8") == WRITE_BODY,
            written.read_text(encoding="utf-8") if written.exists() else "(missing)",
        )
        # T803: `file.changed` carries a **host path** and no session id, so it is
        # deliberately never delivered to a guest (`scope.GUEST_SESSION_EVENT_PREFIXES`
        # has no `file.` family; anything unlisted is dropped, fail closed). The
        # pre-T803 script expected C to see it — the product answer is the
        # opposite, and a host path leaking to a visitor is the disclosure bug it
        # guards against. Assert the **absence** once the stream has settled.
        await harness.settle(list(ends.values()), api, token, session_id)
        leaked = {name: end.find("file.changed") for name, end in ends.items()}
        step.check(
            "no guest received file.changed (it carries host paths)",
            not any(leaked.values()),
            leaked,
        )

        # ---- the rule is "who asked", not "which tool" (T1028 ③) ----------
        # A host-initiated ask is **not** host-only: a guest the host granted
        # `permissions.approve` may settle it. Without this arm the rule could be
        # read as "a visitor may never approve a write", which would lock every
        # granted admin visitor out of dialogs that are not theirs — the
        # judgement is by initiator identity, so both directions belong in the
        # e2e and not only in the unit test.
        #
        # The three ends are guests and cannot open a turn, so the host prompts
        # its **own** turn over the host API on the same session; the model asks
        # for the same `write`, which is exactly the shape T1028 ③ pins.
        reverse_marks = {name: (end.seqs()[-1] if end.seqs() else 0) for name, end in ends.items()}
        # The guest's own turn just ended; its tail is not "free" either.
        step.check(
            "the session is free before the host prompts its own turn",
            await harness.free(api, token, session_id),
        )
        status, receipt = await asyncio.to_thread(
            http_json,
            f"{api}/api/sessions/{session_id}/prompt",
            {"text": "please write the e2e file"},
            token,
        )
        step.check("host prompts its own turn on that session -> 200", status == 200, receipt)
        host_request_ids: dict[str, str] = {}
        for name, end in ends.items():
            ok = await end.wait(
                lambda end=end, mark=reverse_marks[name]: any(
                    event.get("type") == "permission.requested"
                    and event.get("seq", 0) > mark
                    and (event.get("data") or {}).get("request", {}).get("tool") == "write"
                    for event in end.events
                ),
                timeout=25,
            )
            step.check(f"{name} received the host's permission.requested(write)", ok)
            for event in end.events:
                request = (event.get("data") or {}).get("request") or {}
                if (
                    event.get("type") == "permission.requested"
                    and event.get("seq", 0) > reverse_marks[name]
                    and request.get("tool") == "write"
                ):
                    host_request_ids[name] = str(request.get("id"))
        step.check(
            "all ends agree on the host's request id",
            len(set(host_request_ids.values())) == 1 and bool(host_request_ids),
            host_request_ids,
        )
        host_request_id = next(iter(host_request_ids.values()), "")
        step.check(
            "the host's ask is a second, distinct request",
            host_request_id not in ("", request_id),
            host_request_id,
        )
        host_author = (permission_row(api, token, host_request_id)).get("author") or {}
        step.check(
            "the host's ask names the host as initiator (author.kind=host)",
            host_author.get("kind") == "host",
            host_author,
        )

        # …and the same grant now *does* work on a dialog that is not the
        # guest's: that is what keeps this judgement "by initiator" instead of
        # "a visitor may never approve a write".
        guest_settled = await ends[GUEST_END].rpc(
            "POST", f"/api/permissions/{host_request_id}", {"decision": "allow", "by": GUEST_BY}
        )
        step.check(
            "the same guest settles the host's ask -> 200 allow",
            guest_settled.get("status") == 200
            and (guest_settled.get("body") or {}).get("decision") == "allow",
            guest_settled,
        )
        for name, end in ends.items():
            ok = await end.wait(
                lambda end=end, rid=host_request_id: any(
                    event.get("type") == "permission.resolved"
                    and (event.get("data") or {}).get("request_id") == rid
                    for event in end.events
                )
            )
            step.check(f"{name} saw the host's ask resolved", ok)
        # Let this turn finish: step 7 prompts the same session and must start a
        # *new* turn, not steer a running one (that would measure something else).
        #
        # T1153: "finished" means the **turn**, and §29 says a turn's last event
        # is `turn.finished` — the `message.completed` below is its final
        # *message*, which arrives ~1.1 ms earlier. Both are asserted: the first
        # pins that the assistant message closed (and that §29's order holds),
        # the second pins that the *turn* is over for the turn that opened on the
        # host's own prompt (`turn.finished.message_id` is that user message).
        bound = int(reverse_marks["cli"] or 0)
        ran = await ends["cli"].wait_event(
            "tool.result",
            after=bound,
            where=lambda event: (event.get("data") or {}).get("status") == "completed",
        )
        step.check("the host's write really ran (tool.result completed)", ran is not None)
        at = int((ran or {}).get("seq") or bound)
        finished = await ends["cli"].wait_event("message.completed", after=at)
        step.check("the host's turn's final message.completed arrived", finished is not None)
        opened_by = str(receipt.get("message_id") or "") if isinstance(receipt, dict) else ""
        ended = await ends["cli"].wait_event(
            "turn.finished",
            after=int((finished or {}).get("seq") or at),
            where=lambda event, who=opened_by: (
                not who or (event.get("data") or {}).get("message_id") == who
            ),
        )
        step.check(
            "the host's turn ended (turn.finished for the turn its own prompt opened)",
            ended is not None and str((ended.get("data") or {}).get("reason") or "") == "completed",
            (ended or {}).get("data"),
        )
        # …and the session is really free: `turn.finished` is published *by* the
        # turn task, so the task (and `POST /prompt`'s 409) outlives it by a hair.
        step.check(
            "the session accepts the next prompt (message.completed is not that signal)",
            await harness.free(api, token, session_id),
        )
        step.note(
            f"host-initiated ask: guest(by={GUEST_BY}) -> "
            f"{guest_settled.get('status')} "
            f"{(guest_settled.get('body') or {}).get('decision')}"
        )

    # 7 -------------------------------------------------------------------
    with Step(7, steps_total, "C aborts a slow turn; all ends see it end", verbose) as step:
        index = {name: len(end.events) for name, end in ends.items()}
        marks = {name: (end.seqs()[-1] if end.seqs() else 0) for name, end in ends.items()}
        # The one line CI run 49169638543 died on: step 6 had just seen the final
        # `message.completed` and this prompt went out 4 ms into the *turn's* tail,
        # so the service answered `409 session_busy (running_ms: 48)`. A turn that
        # is closing is a wait, not a refusal — ask, don't assume.
        step.check(
            "the session is free before the slow prompt (the previous turn is not closing)",
            await harness.free(api, token, session_id),
        )
        # T969: `favorites.changed` was the "empty insurance" in the old
        # hand-copied pin — this flow never produced it. Construct it through
        # the real host API here, **before** the slow turn: the events that
        # follow advance every guest's head past this seq, so the stream stays
        # settle-able while the withheld seq remains visible as a gap the host
        # feed explains. The final check asserts it really traversed.
        fav_id = "fav-e2e-three-ends"
        status, fav = await asyncio.to_thread(
            http_json,
            f"{api}/api/favorites",
            {"id": fav_id, "sessionId": session_id, "text": "three-end e2e favourite"},
            token,
        )
        step.check(
            "host favorite write published favorites.changed",
            status == 200 and isinstance(fav, dict) and fav.get("created") is True,
            fav,
        )
        reply = await ends["cli"].rpc(
            "POST", f"/api/sessions/{session_id}/prompt", {"text": "slow turn for the abort test"}
        )
        step.check("slow prompt RPC -> 200", reply.get("status") == 200, reply)
        # Wait for the stream to be visibly running before aborting.
        ok = await ends["cli"].wait(
            lambda: (
                len(
                    [
                        event
                        for event in ends["cli"].events[index["cli"] :]
                        if event.get("type") == "part.delta"
                    ]
                )
                >= 3
            ),
            timeout=20,
        )
        step.check("assistant started streaming (>=3 deltas)", ok)
        aborted = await ends["app"].rpc("POST", f"/api/sessions/{session_id}/abort", {})
        step.check("C aborts via RPC -> 200", aborted.get("status") == 200, aborted)
        completed: dict[str, dict[str, Any]] = {}
        for name, end in ends.items():
            ok = await end.wait(
                lambda end=end, mark=marks[name]: any(
                    event.get("type") == "message.completed"
                    and event.get("seq", 0) > mark
                    and (event.get("data") or {}).get("aborted") is True
                    for event in end.events
                ),
                timeout=25,
            )
            step.check(f"{name} saw message.completed(aborted=true)", ok)
            completed[name] = [
                event
                for event in end.events
                if event.get("type") == "message.completed"
                and event.get("seq", 0) > marks[name]
                and (event.get("data") or {}).get("aborted") is True
            ][0]
        await asyncio.sleep(0.8)  # anything still in flight would land now
        for name, end in ends.items():
            boundary = int(completed[name]["seq"])
            late = [
                event
                for event in end.events
                if event.get("type") == "part.delta" and event.get("seq", 0) > boundary
            ]
            step.check(f"{name} got no part.delta after the aborted completion", not late, late[:2])
        await harness.settle(list(ends.values()), api, token, session_id)

    # 8 -------------------------------------------------------------------
    with Step(8, steps_total, "B reconnects with `since`: 0 missing, 0 duplicate", verbose) as step:
        last_before = ends["web"].seqs()[-1]
        web_before = ends["web"].seqs()
        await ends["web"].close()
        # Let the relay/service tear the virtual session down, then produce events
        # while B is away.
        await asyncio.sleep(0.6)
        index = len(ends["cli"].events)
        mark = ends["cli"].seqs()[-1]
        # T1153: same gate as the other prompt-after-a-turn sites — the 0.6 s above
        # hides the turn's tail on this box, not on a slow runner.
        step.check(
            "the session is free before the prompt B is away for",
            await harness.free(api, token, session_id),
        )
        reply = await ends["cli"].rpc(
            "POST", f"/api/sessions/{session_id}/prompt", {"text": "events while B is away"}
        )
        step.check("prompt while B offline -> 200", reply.get("status") == 200, reply)
        for name in ("cli", "app"):
            ok = await ends[name].wait(
                lambda end=ends[name]: any(
                    event.get("type") == "message.completed" and event.get("seq", 0) > mark
                    for event in end.events
                ),
                timeout=25,
            )
            step.check(f"{name} finished the turn while B was away", ok)
        await harness.settle([ends["cli"], ends["app"]], api, token, session_id)
        target = ends["cli"].seqs()[-1]
        step.check(
            "events were produced while B was offline",
            target > last_before,
            f"{last_before}->{target}",
        )

        ends["web"] = End("web", relay_url, code)
        await ends["web"].connect(since=last_before)
        web = ends["web"]
        ok = await web.wait(lambda: web.seqs() and web.seqs()[-1] >= target, timeout=25)
        step.check(
            "B resumed and caught up to the live head",
            ok,
            web.seqs()[-5:] if web.seqs() else [],
        )
        resumed = web.seqs()
        expected = list(range(last_before + 1, target + 1))
        step.check("B is missing no frame (since -> head)", resumed == expected, resumed[:10])
        step.check(
            "B received no duplicate frame",
            len(resumed) == len(set(resumed)),
            [seq for seq in set(resumed) if resumed.count(seq) > 1][:5],
        )

        # Turn identity across the reconnect: the delta stream of the offline turn
        # must be identical on B and on A/C.
        index_cli = index
        message_id = ends["cli"].assistant_message_after(index_cli) or ""
        step.check("offline-turn assistant message id found", message_id != "", message_id)
        if message_id:
            step.check(
                "B replayed the same delta text as A",
                web.deltas(message_id) == ends["cli"].deltas(message_id) != "",
                {"B": web.deltas(message_id)[:60], "A": ends["cli"].deltas(message_id)[:60]},
            )

        await harness.settle(list(ends.values()), api, token, session_id)
        # B's two connections concatenate into one stream: 1..last_before (before
        # the drop) + last_before+1..N (resumed). Dedupe is the client's job, and
        # here there is nothing to dedupe because `since` worked.
        streams = {
            "cli": ends["cli"].seqs(),
            "web": web_before + ends["web"].seqs(),
            "app": ends["app"].seqs(),
        }
        step.check(
            "final seq streams identical on all three ends",
            streams["cli"] == streams["web"] == streams["app"],
            {name: (len(value), value[-3:]) for name, value in streams.items()},
        )
        step.check(
            "final guest stream is strictly increasing (no reordering)",
            all(low < high for low, high in zip(streams["cli"], streams["cli"][1:], strict=False)),
            streams["cli"][-10:],
        )
        # T803 filter, checked instead of assumed: a guest's seq numbers have
        # holes where a host-only event was published, so "1..N with no gap" is
        # false by design (the write in step 6 publishes `file.changed`, which
        # carries a host path). The host feed supplies every hole's full frame,
        # so a missing seq is either *explained* by the guest filter or a real
        # loss — and which one is decided by `scope.SessionScope.delivers`, not
        # by a list kept here.
        await harness.host.seen(target)
        gaps = sorted(set(range(1, target + 1)) - set(streams["cli"]))
        hidden = {seq: harness.host.event_of(seq) for seq in gaps}
        types = {seq: (event or {}).get("type") for seq, event in hidden.items()}
        unexplained: dict[Any, Any] = {}
        trace = read_bus_trace(harness.trace_path)
        for seq, event in hidden.items():
            if event is None:
                # A seq in range the host feed never published: lost somewhere
                # between publish and this reader. T1018 observation points say
                # where (write/counter, queue overflow, or socket/client).
                unexplained[seq] = (
                    f"no host frame for this seq: {diagnose_lost_seq(seq, harness.host, trace)}"
                )
            elif await guest_could_receive(event):
                unexplained[seq] = str(event.get("type"))
        step.check(
            "every seq a guest did not see is one the guest filter withholds",
            not unexplained,
            unexplained or types,
        )
        expected_pin = _source_host_only_types()
        fav_leaked = {name: end.find("favorites.changed") for name, end in ends.items()}
        step.check(
            "no guest received favorites.changed (it carries another turn's snapshot)",
            not any(fav_leaked.values()),
            fav_leaked,
        )
        step.check(
            "the host-only pin equals what scope.py withholds (one extra/missing = red)",
            MUST_STAY_HOST_ONLY == expected_pin,
            {
                "extra": sorted(MUST_STAY_HOST_ONLY - expected_pin),
                "missing": sorted(expected_pin - MUST_STAY_HOST_ONLY),
            },
        )
        pinned = {
            kind: await guest_could_receive({"type": kind}) for kind in sorted(MUST_STAY_HOST_ONLY)
        }
        step.check(
            "the guest filter still withholds every family that must stay host-only",
            not any(pinned.values()),
            pinned,
        )
        step.check(
            "file.changed and favorites.changed were published and withheld",
            {"file.changed", "favorites.changed"} <= set(types.values()),
            types,
        )
        step.check(
            "no seq above the head was delivered",
            max(streams["cli"]) == target,
            (max(streams["cli"]), target),
        )
        step.note(f"final last_seq {harness.latest_seq}; withheld seqs {types}")

    # T1018 stress (opt-in `--stress`): flood host-only events while extra slow
    # subscribers are attached, then assert the host feed still holds every
    # published seq. The per-seq bus trace (announce / offer / overflow) and the
    # host feed's own resync log say where any hole came from. Host-only events
    # are used so the flood never travels the relay/guest legs.
    if stress:
        print("— stress: slow subscribers + host-only event flood —")
        ws_url = f"ws://127.0.0.1:{service_port}/ws?token={token}"
        pre_seq = await harness.snapshot_seq(api, token, session_id)
        slow_sockets: list[Any] = []
        for _ in range(2):
            # Connected and never read: a slow consumer whose websocket
            # backpressure the server's writer must absorb.
            slow_sockets.append(
                await ws_connect(f"{ws_url}&since={pre_seq}", proxy=None, max_size=None)
            )
        total = int(os.environ.get("NINI_E2E_STRESS_EVENTS") or 1200)
        semaphore = asyncio.Semaphore(32)

        async def stress_favorite(index: int) -> int:
            async with semaphore:
                status_code, body = await asyncio.to_thread(
                    http_json,
                    f"{api}/api/favorites",
                    {
                        "id": f"fav-stress-{index}",
                        "sessionId": session_id,
                        "text": f"stress {index}",
                    },
                    token,
                )
            return 1 if status_code == 200 and isinstance(body, dict) and body.get("created") else 0

        created = sum(await asyncio.gather(*(stress_favorite(i) for i in range(total))))
        target = pre_seq + created
        ok = await harness.host.seen(target, timeout=120.0)
        trace = read_bus_trace(harness.trace_path)
        missing = [seq for seq in range(pre_seq + 1, target + 1) if seq not in harness.host.by_seq]
        overflowed = sorted(seq for seq, entry in trace.items() if entry.get("overflows"))
        resynced = harness.host.diagnostics()["resyncs"]
        detail = {
            "created": created,
            "range": [pre_seq + 1, target],
            "host_received": len(harness.host.by_seq),
            "missing": missing[:10],
            "overflow_seqs": overflowed[:10],
            "resyncs": resynced[:5],
            "diagnosis": {
                str(seq): diagnose_lost_seq(seq, harness.host, trace) for seq in missing[:3]
            },
        }
        if not ok or missing or resynced or overflowed:
            raise AssertionError(f"stress host feed lost frames: {detail}")
        if verbose:
            print(f"  stress ok: {total} creates, {created} events, all seqs in host feed")
        for socket in slow_sockets:
            with contextlib.suppress(Exception):
                await socket.close()

    for end in ends.values():
        await end.close()
    await harness.host.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Nini three-end (CLI/web/APP) relay E2E")
    parser.add_argument("--verbose", action="store_true", help="print every check, not just steps")
    parser.add_argument(
        "--stress",
        action="store_true",
        help="T1018 pressure leg: slow subscribers + host-only event flood",
    )
    args = parser.parse_args()

    harness = Harness(verbose=args.verbose)
    started = time.perf_counter()
    print("nini three-end E2E — real service + real relay, 3 bridged clients")
    try:
        asyncio.run(run(harness, steps_total=8, stress=args.stress))
    except Exception as exc:  # noqa: BLE001 - the point is a non-zero exit
        print(f"\nFAIL after {time.perf_counter() - started:.1f}s: {exc!r}", file=sys.stderr)
        if harness.relay is not None:
            print("--- relay stderr ---\n" + drain(harness.relay), file=sys.stderr)
        if harness.service is not None:
            print("--- service stderr ---\n" + drain(harness.service), file=sys.stderr)
        harness.stop()
        return 1
    finally:
        with contextlib.suppress(Exception):
            harness.stop()
    print(f"\nOK: 8/8 steps passed in {time.perf_counter() - started:.1f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
