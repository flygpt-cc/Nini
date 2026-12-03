#!/usr/bin/env python3
"""PTY through a real relay + real service, sealed end to end (contract §18).

Topology (all loopback, random ports, temp dirs)::

    bare websockets client  ──  nini-relay  ──  nini-service
    (this script, manual         (opaque)        (real, E2E required,
     X25519/HKDF/GCM)                             real PTY, real shell)

What it proves, in order:
  1. a relayed client can `pty.open` on the *same* sealed WS as the event stream;
  2. `pty.input` reaches a real shell and `pty.data` comes back decrypted
     (`printf 'nini-%s\\n' pty` -> `nini-pty`);
  3. `pty.resize` changes the tty size (`stty size` -> `40 120`);
  4. `pty.close` ends the shell and the lifecycle lands as `pty.exit`;
  5. a sixth PTY on one socket is refused with `pty_limit_reached`, not dropped.

Only the §17 handshake frames are plaintext; everything after `e2e.ok` is
nonce||AES-256-GCM.  Exit code 0 only if every assertion holds; the relay and
service subprocesses are always killed.

    uv run python scripts/e2e_pty_relay.py
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import random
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


def b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def b64d(text: str) -> bytes:
    value = text.replace("-", "+").replace("_", "/")
    value += "=" * (-len(value) % 4)
    return base64.b64decode(value)


def derive_key(shared: bytes, code: str, salt: bytes) -> bytes:
    ikm = shared + hashlib.sha256(canonical_code(code).encode("utf-8")).digest()
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=INFO).derive(ikm)


def proof(key: bytes, message: bytes) -> bytes:
    return hmac.new(key, message, hashlib.sha256).digest()


def seal(key: bytes, aad: bytes, plaintext: bytes) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, plaintext, aad)


def unseal(key: bytes, aad: bytes, blob: bytes) -> bytes:
    return AESGCM(key).decrypt(blob[:12], blob[12:], aad)


# ------------------------------------------------------------------- pty client
class PtyClient:
    """A hand-written §17 client that only knows: handshake, sealed frames, pty.*."""

    def __init__(self, url: str, code: str) -> None:
        self.url = url
        self.code = code
        self.ws: Any = None
        self.ch = ""
        self.key: bytes | None = None
        self.output: dict[str, str] = {}
        self.events: list[dict[str, Any]] = []

    async def connect(self) -> None:
        self.ws = await websockets.connect(self.url, proxy=None, max_size=None)
        route = await self._next_outer()
        if route.get("t") != "route":
            raise AssertionError(f"expected route, got {route}")
        self.ch = str(route["ch"])

        hello = await self._next_payload()
        frame = json.loads(hello.decode("utf-8"))
        if frame.get("t") != "e2e.hello":
            raise AssertionError(f"first payload is not e2e.hello: {frame}")
        salt = b64d(frame["salt"])
        peer = X25519PublicKey.from_public_bytes(b64d(frame["pk"]))
        private = X25519PrivateKey.generate()
        self.key = derive_key(private.exchange(peer), self.code, salt)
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

    async def recv_event(self) -> dict[str, Any]:
        assert self.key is not None
        event = json.loads(unseal(self.key, self.ch.encode(), await self._next_payload()))
        self.events.append(event)
        if event.get("type") == "pty.data":
            data = event.get("data") or {}
            pty_id = str(data.get("pty_id") or "")
            chunk = base64.b64decode(str(data.get("data") or "")).decode("utf-8", "replace")
            self.output[pty_id] = self.output.get(pty_id, "") + chunk
        return event

    async def wait_event(self, predicate, timeout: float = TIMEOUT) -> dict[str, Any]:
        async with asyncio.timeout(timeout):
            while True:
                event = await self.recv_event()
                if predicate(event):
                    return event

    async def wait_output(self, pty_id: str, needle: str, timeout: float = TIMEOUT) -> str:
        async with asyncio.timeout(timeout):
            while True:
                if needle in self.output.get(pty_id, ""):
                    return self.output[pty_id]
                await self.recv_event()
                if needle in self.output.get(pty_id, ""):
                    return self.output[pty_id]

    async def open_pty(self, handle_id: str, **extra: Any) -> str:
        await self.send_sealed({"type": "pty.open", "id": handle_id, **extra})
        opened = await self.wait_event(
            lambda event: (
                event.get("type") in {"pty.opened", "error"} and event.get("id") == handle_id
            )
        )
        if opened.get("type") == "error":
            raise AssertionError(f"pty.open refused: {opened}")
        return str(opened["pty_id"])

    async def close(self) -> None:
        if self.ws is not None:
            await self.ws.close()


# ------------------------------------------------------------------------ main
async def run(check: list[str]) -> None:
    relay_port = free_port(47000, 47999)
    service_port = free_port(49000, 49999)
    workspace = Path(tempfile.mkdtemp(prefix="nini-e2e-pty-ws-"))
    home = Path(tempfile.mkdtemp(prefix="nini-e2e-pty-home-"))
    (workspace / "hello.txt").write_text("hello from the pty e2e\n", encoding="utf-8")
    machine_id = f"e2e-pty-{random.randint(100000, 999999)}"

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
    client: PtyClient | None = None
    try:
        await wait_http(f"http://127.0.0.1:{relay_port}/health")
        check.append(f"relay up on :{relay_port}")
        await wait_http(f"http://127.0.0.1:{service_port}/health")
        check.append(f"service up on :{service_port}")

        token = (home / "token").read_text().strip()
        api = f"http://127.0.0.1:{service_port}"

        code = None
        for _ in range(150):
            status, body = await asyncio.to_thread(http_json, f"{api}/api/relay/pair", {}, token)
            if status == 200:
                code = body["code"]
                break
            if status != 503:
                raise AssertionError(f"pair failed: {status} {body}")
            await asyncio.sleep(0.1)
        assert code, "service never produced a pairing code"
        check.append(f"pair -> code {code} (machine {machine_id})")

        code_hash = (
            base64.urlsafe_b64encode(hashlib.sha256(canonical_code(code).encode()).digest())
            .decode()
            .rstrip("=")
        )
        client = PtyClient(f"{relay_url}/v1/client?h={code_hash}", code)
        await client.connect()
        check.append(f"§17 handshake done on ch {client.ch} (sealed)")

        hello = await client.wait_event(lambda event: event.get("type") == "server.hello")
        assert hello["data"]["protocol"] == 1, hello

        # 1) open a real shell through the relay
        pty_id = await client.open_pty("c1", cwd=".", cols=100, rows=30)
        assert pty_id.startswith("pty_"), pty_id
        check.append(f"pty.open -> {pty_id} over the sealed bridge")

        # 2) run a command; the echo shows 'printf', only the output is 'nini-pty'
        await client.send_sealed(
            {"type": "pty.input", "id": "c1", "data": "printf 'nini-%s\\n' pty\n"}
        )
        output = await client.wait_output(pty_id, "nini-pty\r\n")
        assert "nini-pty" in output, output[-400:]
        check.append(f"pty.input -> shell printed nini-pty ({len(output)} chars of pty.data)")

        # 3) resize is a real ioctl, not a client-side guess
        await client.send_sealed({"type": "pty.resize", "id": "c1", "cols": 120, "rows": 40})
        await asyncio.sleep(0.1)
        await client.send_sealed({"type": "pty.input", "id": "c1", "data": "stty size\n"})
        sized = await client.wait_output(pty_id, "40 120")
        assert "40 120" in sized, sized[-400:]
        check.append("pty.resize -> stty size reports 40 120")

        # 4) a 6th PTY is refused without killing the socket (§18 limit is 4)
        extra: list[str] = []
        for index in range(3):
            extra.append(await client.open_pty(f"c{index + 2}", cols=80, rows=24))
        await client.send_sealed({"type": "pty.open", "id": "c6", "cols": 80, "rows": 24})
        refusal = await client.wait_event(
            lambda event: event.get("type") == "error" and event.get("id") == "c6"
        )
        assert refusal.get("code") == "pty_limit_reached", refusal
        check.append(f"5th pty on one socket -> {refusal['code']} (socket stays usable)")

        # the socket really is still alive: close one and open another
        await client.send_sealed({"type": "pty.close", "id": "c2"})
        freed = await client.open_pty("c7", cols=80, rows=24)
        assert freed.startswith("pty_")
        check.append("pty.close frees a slot; pty.open succeeds again")

        # 5) closing the first shell lands as pty.exit (§18 lifecycle)
        for handle in ("c2", "c3", "c4", "c7"):
            await client.send_sealed({"type": "pty.close", "id": handle})
        await client.send_sealed({"type": "pty.close", "id": "c1"})
        exit_event = await client.wait_event(
            lambda event: event.get("type") == "pty.exit" and event["data"]["pty_id"] == pty_id
        )
        assert exit_event["data"]["code"] is not None, exit_event
        check.append(f"pty.close -> pty.exit code={exit_event['data']['code']}")

        # 6) dropping the bridge must not leave the shells behind
        await client.close()
        client = None
        await asyncio.sleep(0.3)
        status, body = await asyncio.to_thread(http_json, f"{api}/api/relay/status", None, token)
        assert status == 200 and body["paired_clients"] == 0, body
        check.append("client left -> relay reports 0 paired clients")
    except BaseException:
        print("--- relay stderr ---\n" + tail(relay), file=sys.stderr)
        print("--- service stderr ---\n" + tail(service), file=sys.stderr)
        raise
    finally:
        if client is not None:
            await client.close()
        for process in (service, relay):
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:  # pragma: no cover
                process.kill()


def main() -> int:
    checks: list[str] = []
    started = time.monotonic()
    try:
        asyncio.run(run(checks))
    except Exception as exc:  # noqa: BLE001 - the point is a non-zero exit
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
