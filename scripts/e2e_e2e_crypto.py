#!/usr/bin/env python3
"""Proof that the relay only ever sees ciphertext (contract v1.3 §17).

Topology (all loopback, random ports, temp dirs)::

    bare websockets client ── inspecting proxy ── nini-relay ── nini-service
    (this script, manual        (records every          (real,        (real,
     X25519/HKDF/GCM)           frame both ways)        opaque)       E2E on)

The proxy is a transparent relay client: it is exactly what the relay hands to
a client. So the payloads it records are the payloads *the relay sees*. The
script then asserts that none of them contains the prompt marker, any event
name, or any JSON — i.e. the bridge is sealed end to end.

What it proves, in order:
  1. `e2e.hello` is the first payload and the only plaintext besides the
     client's `e2e.init` / `e2e.ready` and the service's `e2e.ok`;
  2. a bare client can complete the handshake and use the channel;
  3. the marker the user typed round-trips through real service events *decrypted
     client-side*, while the relay-side bytes contain it nowhere;
  4. a tampered frame kills the channel (no plaintext fallback).

    uv run python scripts/e2e_e2e_crypto.py
    uv run python scripts/e2e_e2e_crypto.py --verbose

Exit code 0 only if every assertion holds; subprocesses are always killed.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import hmac
import json
import os
import random
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import websockets
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

ROOT = Path(__file__).resolve().parent.parent
TIMEOUT = 25.0
INFO = b"nini-e2e-v1"


# --------------------------------------------------------------------- helpers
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


def http_json(url: str, payload: Any = None, token: str | None = None) -> tuple[int, Any]:
    import urllib.error
    import urllib.request

    data = json.dumps(payload).encode() if payload is not None else None
    headers = {"content-type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(
        url, data=data, headers=headers, method="POST" if data else "GET"
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(request, timeout=5) as response:
            return response.status, json.loads(response.read() or b"null")
    except urllib.error.HTTPError as exc:
        body = exc.read()
        try:
            return exc.code, json.loads(body or b"null")
        except ValueError:
            return exc.code, body.decode(errors="replace")


async def wait_http(url: str, timeout: float = TIMEOUT) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            status, _ = await asyncio.to_thread(http_json, url)
            if status == 200:
                return
        except OSError:
            pass
        await asyncio.sleep(0.1)
    raise RuntimeError(f"{url} never became healthy")


def spawn(module: str, args: list[str], env: dict[str, str]) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-m", module, *args],
        cwd=ROOT,
        env={**os.environ, **env},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )


def tail(process: subprocess.Popen, lines: int = 30) -> str:
    process.terminate()
    try:
        _, err = process.communicate(timeout=10)
    except subprocess.TimeoutExpired:  # pragma: no cover
        process.kill()
        _, err = process.communicate()
    text = (err or b"").decode(errors="replace").strip().splitlines()
    return "\n".join(text[-lines:])


def canonical_code(code: str) -> str:
    return code.replace("-", "").replace(" ", "").upper()


def sha256_code(code: str) -> bytes:
    return hashlib.sha256(canonical_code(code).encode("utf-8")).digest()


def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: str) -> bytes:
    value = text.replace("-", "+").replace("_", "/")
    value += "=" * (-len(value) % 4)
    return base64.b64decode(value)


def derive_key(shared: bytes, code: str, salt: bytes) -> bytes:
    ikm = shared + sha256_code(code)
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=INFO).derive(ikm)


def proof(key: bytes, message: bytes) -> bytes:
    return hmac.new(key, message, hashlib.sha256).digest()


def seal(key: bytes, aad: bytes, plaintext: bytes) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, plaintext, aad)


def unseal(key: bytes, aad: bytes, blob: bytes) -> bytes:
    return AESGCM(key).decrypt(blob[:12], blob[12:], aad)


class Recorder:
    """Everything the relay handed to / received from the client, byte for byte."""

    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []
        self.other: list[dict[str, Any]] = []

    def add(self, direction: str, raw: str) -> None:
        try:
            message = json.loads(raw)
        except ValueError:
            self.other.append({"direction": direction, "raw": raw[:80]})
            return
        kind = message.get("t")
        if kind != "frame":
            self.other.append({"direction": direction, "t": kind})
            return
        self.frames.append(
            {
                "direction": direction,
                "ch": message.get("ch"),
                "payload": base64.b64decode(str(message.get("payload") or "")),
            }
        )

    def payloads(self, direction: str | None = None) -> list[bytes]:
        return [
            item["payload"]
            for item in self.frames
            if direction is None or item["direction"] == direction
        ]


# -------------------------------------------------------------------- proxy
class InspectingProxy:
    """Forwards one client connection to the real relay, recording every frame."""

    def __init__(self, upstream: str, code_hash: str, recorder: Recorder) -> None:
        self.upstream = upstream
        self.code_hash = code_hash
        self.recorder = recorder
        self.server: Any = None
        self.port = 0
        self.connections = 0

    async def start(self) -> InspectingProxy:
        async def handler(client: Any) -> None:
            self.connections += 1
            url = f"{self.upstream}/v1/client?h={self.code_hash}"
            async with websockets.connect(url, proxy=None, max_size=None) as upstream:

                async def to_upstream() -> None:
                    async for message in client:
                        self.recorder.add("client->relay", str(message))
                        await upstream.send(message)

                async def to_client() -> None:
                    async for message in upstream:
                        self.recorder.add("relay->client", str(message))
                        await client.send(message)

                tasks = {asyncio.create_task(to_upstream()), asyncio.create_task(to_client())}
                done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in pending:
                    task.cancel()
                for task in done:
                    exception = task.exception()
                    if exception is not None and not isinstance(exception, Exception):
                        raise exception

        self.server = await websockets.serve(handler, "127.0.0.1", 0, max_size=None)
        self.port = self.server.sockets[0].getsockname()[1]
        return self

    async def stop(self) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()


# ------------------------------------------------------------------- client
class BareClient:
    """A minimal, hand-written §17 client — no SDK, no service code."""

    def __init__(self, url: str, code: str, verbose: bool = False) -> None:
        self.url = url
        self.code = code
        self.verbose = verbose
        self.ws: Any = None
        self.ch = ""
        self.key: bytes | None = None
        self.hello: dict[str, Any] = {}
        self.handshake_ms = 0.0

    async def connect(self) -> None:
        self.ws = await websockets.connect(self.url, proxy=None, max_size=None)
        route = await self._next_outer()
        if route.get("t") != "route":
            raise AssertionError(f"expected route, got {route}")
        self.ch = str(route["ch"])
        if self.verbose:
            print(f"    .. route machine={route.get('machine')} ch={self.ch}")

        started = time.perf_counter()
        hello = await self._next_payload()
        try:
            frame = json.loads(hello.decode("utf-8"))
        except (UnicodeDecodeError, ValueError) as exc:  # pragma: no cover
            raise AssertionError("first payload must be the plaintext e2e.hello") from exc
        if frame.get("t") != "e2e.hello":
            raise AssertionError(f"first payload is not e2e.hello: {frame}")
        if frame.get("v") != 1:
            raise AssertionError(f"unexpected e2e version {frame.get('v')}")
        self.hello = frame
        salt = b64d(frame["salt"])
        peer = X25519PublicKey.from_public_bytes(b64d(frame["pk"]))
        private = X25519PrivateKey.generate()
        shared = private.exchange(peer)
        self.key = derive_key(shared, self.code, salt)
        own_pub = private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        await self.send_payload(json.dumps({"t": "e2e.init", "pk": b64e(own_pub)}).encode())
        await self.send_payload(
            json.dumps({"t": "e2e.ready", "proof": b64e(proof(self.key, b"client-ready"))}).encode()
        )
        ok = json.loads((await self._next_payload()).decode("utf-8"))
        if ok.get("t") != "e2e.ok":
            raise AssertionError(f"expected e2e.ok, got {ok}")
        if not hmac.compare_digest(proof(self.key, b"server-ok"), b64d(ok["proof"])):
            raise AssertionError("server proof mismatch")
        self.handshake_ms = (time.perf_counter() - started) * 1000

    async def _next_outer(self) -> dict[str, Any]:
        while True:
            raw = await asyncio.wait_for(self.ws.recv(), TIMEOUT)
            message = json.loads(raw)
            if message.get("t") == "ping":
                await self.ws.send(json.dumps({"t": "pong"}))
                continue
            if message.get("t") == "error":
                raise AssertionError(f"relay error: {message}")
            return message

    async def _next_payload(self) -> bytes:
        while True:
            message = await self._next_outer()
            if message.get("t") != "frame" or message.get("ch") != self.ch:
                continue
            return base64.b64decode(str(message.get("payload") or ""))

    async def send_payload(self, payload: bytes) -> None:
        await self.ws.send(json.dumps({"t": "frame", "ch": self.ch, "payload": b64e(payload)}))

    async def send_sealed(self, value: dict[str, Any]) -> None:
        assert self.key is not None
        await self.send_payload(seal(self.key, self.ch.encode(), json.dumps(value).encode()))

    async def recv_sealed(self) -> dict[str, Any]:
        assert self.key is not None
        blob = await self._next_payload()
        return json.loads(unseal(self.key, self.ch.encode(), blob))

    async def call(self, frame_id: str, method: str, path: str, body: Any = None) -> dict:
        request: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
        if body is not None:
            request["body"] = body
        await self.send_sealed(request)
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            event = await self.recv_sealed()
            if event.get("type") == "rpc.result" and event.get("id") == frame_id:
                return event
        raise AssertionError(f"no rpc.result for {frame_id}")

    async def collect(self, predicate: Any) -> list[dict[str, Any]]:
        seen: list[dict[str, Any]] = []
        deadline = time.monotonic() + TIMEOUT
        while time.monotonic() < deadline:
            event = await self.recv_sealed()
            seen.append(event)
            if predicate(event, seen):
                return seen
        raise AssertionError("event stream never satisfied the predicate")

    async def close(self) -> None:
        if self.ws is not None:
            await self.ws.close()


# ---------------------------------------------------------------------- checks
def bench() -> dict[str, float]:
    """Cost of the two hot operations (pure local, no I/O)."""
    key = os.urandom(32)
    aad = b"ch_bench"
    payload = json.dumps({"v": 1, "seq": 1, "type": "part.delta", "data": {"delta": "x" * 400}})
    blob_bytes = payload.encode()
    rounds = 2000
    started = time.perf_counter()
    blobs = [seal(key, aad, blob_bytes) for _ in range(rounds)]
    seal_ms = (time.perf_counter() - started) * 1000 / rounds
    started = time.perf_counter()
    for blob in blobs:
        unseal(key, aad, blob)
    open_ms = (time.perf_counter() - started) * 1000 / rounds
    private = X25519PrivateKey.generate()
    peer = X25519PrivateKey.generate().public_key()
    started = time.perf_counter()
    shared = private.exchange(peer)
    derive_key(shared, "ABCDEFGHJK", os.urandom(16))
    kdf_ms = (time.perf_counter() - started) * 1000
    return {"seal_ms": seal_ms, "open_ms": open_ms, "kdf_ms": kdf_ms, "bytes": len(payload)}


async def run(check: list[str], verbose: bool) -> None:
    relay_port = free_port(47000, 47999)
    service_port = free_port(49000, 49999)
    workspace = Path(tempfile.mkdtemp(prefix="nini-e2e-crypto-ws-"))
    home = Path(tempfile.mkdtemp(prefix="nini-e2e-crypto-home-"))
    (workspace / "hello.txt").write_text("hello from the crypto e2e\n", encoding="utf-8")
    machine_id = f"e2e-crypto-{random.randint(100000, 999999)}"
    marker = f"nini-secret-{secrets.token_hex(8)}"

    relay = spawn(
        "nini_relay",
        ["--host", "127.0.0.1", "--port", str(relay_port), "--text-logs"],
        {"NINI_RELAY_LOG_LEVEL": "warning"},
    )
    relay_url = f"ws://127.0.0.1:{relay_port}"
    service = spawn(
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
            "NINI_RUNTIME": "stub",
            # NINI_E2E intentionally unset: the production default (`required`).
        },
    )
    proxy: InspectingProxy | None = None
    client: BareClient | None = None
    try:
        await wait_http(f"http://127.0.0.1:{relay_port}/health")
        await wait_http(f"http://127.0.0.1:{service_port}/health")
        token = (home / "token").read_text().strip()
        api = f"http://127.0.0.1:{service_port}"
        check.append(f"real relay :{relay_port} + real service :{service_port}, E2E=required")

        code = ""
        for _ in range(150):
            status, body = await asyncio.to_thread(http_json, f"{api}/api/relay/pair", {}, token)
            if status == 200:
                code = str(body["code"])
                break
            if status != 503:
                raise AssertionError(f"pair failed: {status} {body}")
            await asyncio.sleep(0.1)
        assert code and len(canonical_code(code)) == 10, code
        check.append(f"pairing code {code} (10 Crockford chars)")

        recorder = Recorder()
        code_hash = base64.urlsafe_b64encode(sha256_code(code)).decode().rstrip("=")
        proxy = await InspectingProxy(relay_url, code_hash, recorder).start()
        check.append(f"inspecting proxy :{proxy.port} records every relay frame")

        client = BareClient(f"ws://127.0.0.1:{proxy.port}", code, verbose=verbose)
        await client.connect()
        check.append(
            f"handshake done in {client.handshake_ms:.1f}ms "
            f"(salt {len(b64d(client.hello['salt']))}B, pk {len(b64d(client.hello['pk']))}B)"
        )

        hello_event = await client.recv_sealed()
        assert hello_event["type"] == "server.hello", hello_event
        assert hello_event["data"]["protocol"] == 1
        check.append("server.hello arrived sealed and decrypted client-side")

        created = await client.call("c1", "POST", "/api/sessions", {"title": "crypto e2e"})
        assert created["status"] == 201, created
        session_id = created["body"]["id"]
        check.append(f"sealed RPC create -> 201 {session_id}")

        prompted = await client.call(
            "p1", "POST", f"/api/sessions/{session_id}/prompt", {"text": marker}
        )
        assert prompted["status"] == 200, prompted
        events = await client.collect(lambda event, _seen: event.get("type") == "message.completed")
        deltas = "".join(
            str(event.get("data", {}).get("delta") or "")
            for event in events
            if event.get("type") == "part.delta"
        )
        assert marker in deltas, deltas
        check.append(f"sealed stream round-trip: {len(events)} events, marker echoed back")

        # ---- relay-side evidence ----------------------------------------
        frames = recorder.frames
        payloads = [item["payload"] for item in frames]
        marker_bytes = marker.encode()
        assert not any(marker_bytes in payload for payload in payloads), "marker leaked!"
        for needle in (b'"type"', b"server.hello", b"part.delta", b'"delta"', b"/api/sessions"):
            leaked = [payload[:60] for payload in payloads if needle in payload]
            assert not leaked, f"{needle!r} appears in relay payloads: {leaked}"
        assert code.encode() not in b"".join(payloads), "pairing code leaked to the relay"
        check.append(
            f"relay saw {len(payloads)} payloads, 0 of which contain the marker / "
            f"event names / the code"
        )

        def as_control(payload: bytes) -> str | None:
            """Only handshake frames decode as JSON with a `t: e2e.*` shape."""
            if payload[:1] != b"{":
                return None
            try:
                frame = json.loads(payload.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                return None  # ciphertext that happens to start with 0x7b
            if isinstance(frame, dict) and str(frame.get("t") or "").startswith("e2e."):
                return str(frame["t"])
            return None

        kinds = [kind for kind in (as_control(payload) for payload in payloads) if kind]
        sealed = [payload for payload in payloads if as_control(payload) is None]
        assert kinds == ["e2e.hello", "e2e.init", "e2e.ready", "e2e.ok"], kinds
        assert all(len(payload) >= 28 for payload in sealed), "sealed payloads too short"
        check.append(
            f"only handshake control frames are plaintext ({kinds}); "
            f"{len(sealed)} business payloads are nonce||GCM (>= 28B)"
        )

        # The proxy also forwards client→relay payloads; both directions are sealed.
        upstream = recorder.payloads("client->relay")
        clear = [kind for kind in (as_control(payload) for payload in upstream) if kind]
        assert clear == ["e2e.init", "e2e.ready"], clear
        check.append(
            f"client->relay direction: {len(upstream)} payloads, "
            f"{len(clear)} handshake frames in clear, rest sealed"
        )

        # ---- tamper: the channel must die, never downgrade ---------------
        assert client.key is not None
        tampered = bytearray(seal(client.key, client.ch.encode(), b'{"type":"ping"}'))
        tampered[14] ^= 0x01
        await client.send_payload(bytes(tampered))
        deadline = time.monotonic() + 10
        failure = None
        while time.monotonic() < deadline:
            message = json.loads(await asyncio.wait_for(client.ws.recv(), 5))
            if message.get("t") == "frame":
                payload = base64.b64decode(message["payload"])
                if payload[:1] == b"{":
                    frame = json.loads(payload.decode())
                    if frame.get("code") == "e2e_failed":
                        failure = frame
                        break
            if message.get("t") == "close":
                break
        assert failure is not None, "tampered frame did not produce e2e_failed"
        check.append("tampered ciphertext -> e2e_failed (no plaintext fallback)")
        check.append(f"marker used: {marker}")

        stats = bench()
        check.append(
            f"per-frame AES-256-GCM {stats['bytes']}B: seal {stats['seal_ms']:.3f}ms, "
            f"open {stats['open_ms']:.3f}ms; X25519+HKDF {stats['kdf_ms']:.3f}ms"
        )
    except BaseException:
        print("--- relay stderr ---\n" + tail(relay), file=sys.stderr)
        print("--- service stderr ---\n" + tail(service), file=sys.stderr)
        raise
    finally:
        if client is not None:
            await client.close()
        if proxy is not None:
            await proxy.stop()
        for process in (service, relay):
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:  # pragma: no cover
                process.kill()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    checks: list[str] = []
    started = time.monotonic()
    try:
        asyncio.run(run(checks, args.verbose))
    except Exception as exc:  # noqa: BLE001 - a failure must be a non-zero exit
        print(f"FAIL after {time.monotonic() - started:.1f}s: {exc!r}", file=sys.stderr)
        for line in checks:
            print(f"  ok  {line}")
        return 1
    for line in checks:
        print(f"  ok  {line}")
    print(f"PASS: {len(checks)} checks in {time.monotonic() - started:.1f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
