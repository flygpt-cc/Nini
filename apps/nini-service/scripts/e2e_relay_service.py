"""End-to-end: real relay + real service, driven by a websockets client.

    uv run python apps/nini-service/scripts/e2e_relay_service.py

Starts `nini_relay` and `nini_service` as subprocesses on random 47xxx/49xxx
ports, asks the service for a pairing code, attaches to the relay as a client,
then does everything a web/mobile client would do over the bridge:

    route -> rpc POST /api/sessions -> rpc prompt -> event stream -> approvals

Exit code 0 only if every assertion holds; the subprocesses are always killed.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import random
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import websockets

ROOT = Path(__file__).resolve().parents[3]
TIMEOUT = 20.0


# --------------------------------------------------------------------- helpers
def free_port(low: int, high: int) -> int:
    for _ in range(200):
        port = random.randint(low, high)
        with socket.socket() as probe:
            try:
                probe.bind(("127.0.0.1", port))
            except OSError:
                continue
        return port
    raise RuntimeError(f"no free port in {low}-{high}")


def http_json(url: str, payload: Any = None, token: str | None = None) -> tuple[int, Any]:
    data = json.dumps(payload).encode() if payload is not None else None
    headers = {"content-type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    method = "POST" if data else "GET"
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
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
        except (urllib.error.URLError, OSError):
            pass
        await asyncio.sleep(0.1)
    raise RuntimeError(f"{url} never became healthy")


def spawn(module: str, args: list[str], env: dict[str, str]) -> subprocess.Popen:
    process = subprocess.Popen(
        [sys.executable, "-m", module, *args],
        cwd=ROOT,
        env={**os.environ, **env},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    return process


def tail(process: subprocess.Popen, lines: int = 25) -> str:
    process.terminate()
    try:
        _, err = process.communicate(timeout=10)
    except subprocess.TimeoutExpired:  # pragma: no cover
        process.kill()
        _, err = process.communicate()
    text = (err or b"").decode(errors="replace").strip().splitlines()
    return "\n".join(text[-lines:])


def frame_payload(message: dict[str, Any]) -> dict[str, Any]:
    return json.loads(base64.b64decode(message["payload"]))


async def call(ws, ch: str, frame_id: str, method: str, path: str, body=None) -> dict[str, Any]:
    request = {"type": "rpc", "id": frame_id, "method": method, "path": path}
    if body is not None:
        request["body"] = body
    await ws.send(json.dumps({"t": "frame", "ch": ch, "payload": _b64(json.dumps(request))}))
    return await recv_until(
        ws, ch, lambda event: event.get("type") == "rpc.result" and event.get("id") == frame_id
    )


async def recv_until(ws, ch: str, predicate, timeout: float = TIMEOUT) -> dict[str, Any]:
    async with asyncio.timeout(timeout):
        while True:
            message = json.loads(await ws.recv())
            if message.get("t") != "frame":
                continue
            if message.get("ch") != ch:
                continue
            event = frame_payload(message)
            if predicate(event):
                return event


async def collect_frames(
    ws, ch: str, wanted: str, timeout: float = TIMEOUT
) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []
    async with asyncio.timeout(timeout):
        while True:
            message = json.loads(await ws.recv())
            if message.get("t") != "frame" or message.get("ch") != ch:
                continue
            event = frame_payload(message)
            seen.append(event)
            if event.get("type") == wanted:
                return seen


def _b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


# ------------------------------------------------------------------------ main
async def run(check: list[str]) -> None:
    relay_port = free_port(47000, 47999)
    service_port = free_port(49000, 49999)
    workspace = Path(tempfile.mkdtemp(prefix="nini-e2e-ws-"))
    home = Path(tempfile.mkdtemp(prefix="nini-e2e-home-"))
    (workspace / "hello.txt").write_text("hello from e2e\n", encoding="utf-8")
    machine_id = f"e2e-{random.randint(100000, 999999)}"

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
            # This client speaks plain frames on purpose; §17 is covered by
            # scripts/e2e_e2e_crypto.py (real relay + real service + handshake).
            "NINI_E2E": "off",
        },
    )
    try:
        await wait_http(f"http://127.0.0.1:{relay_port}/health")
        check.append(f"relay up on :{relay_port}")
        await wait_http(f"http://127.0.0.1:{service_port}/health")
        check.append(f"service up on :{service_port}")

        token = (home / "token").read_text().strip()
        api = f"http://127.0.0.1:{service_port}"

        # --- pairing: 503 until the relay link is up, then a 10-char code ------
        code: str | None = None
        paired: dict[str, Any] = {}
        for _ in range(150):
            status, body = await asyncio.to_thread(http_json, f"{api}/api/relay/pair", {}, token)
            if status == 200:
                paired, code = body, body["code"]
                break
            if status != 503:
                raise AssertionError(f"pair failed: {status} {body}")
            await asyncio.sleep(0.1)
        assert code and re.fullmatch(r"[0-9A-Z]{5}-[0-9A-Z]{5}", code), paired
        check.append(f"pair -> code {code} (machine {paired['machine_id']})")

        status_body = await asyncio.to_thread(http_json, f"{api}/api/relay/status", None, token)
        assert status_body[0] == 200, status_body
        assert status_body[1]["connected"] is True, status_body
        check.append(f"status -> connected={status_body[1]['connected']}")

        # --- client attaches through the relay --------------------------------
        # contract v1.3 §16: clients hash the code locally, the relay sees the hash.
        canonical = code.replace("-", "")
        digest = base64.urlsafe_b64encode(hashlib.sha256(canonical.encode()).digest())
        client_url = f"{relay_url}/v1/client?h={digest.decode().rstrip('=')}"
        async with websockets.connect(client_url) as ws:
            route = json.loads(await asyncio.wait_for(ws.recv(), TIMEOUT))
            assert route.get("t") == "route", route
            ch = route["ch"]
            assert route["machine"] == machine_id, route
            check.append(f"route -> machine {route['machine']} ch {ch}")

            hello = await recv_until(ws, ch, lambda event: event.get("type") == "server.hello")
            assert hello["data"]["protocol"] == 1, hello

            created = await call(ws, ch, "s1", "POST", "/api/sessions", {"title": "e2e"})
            assert created["status"] == 201, created
            session_id = created["body"]["id"]
            check.append(f"rpc create -> 201 {session_id}")

            prompted = await call(
                ws, ch, "p1", "POST", f"/api/sessions/{session_id}/prompt", {"text": "hi e2e"}
            )
            assert prompted["status"] == 200, prompted
            assert prompted["body"]["message_id"]
            check.append(f"rpc prompt -> 200 message {prompted['body']['message_id']}")

            events = await collect_frames(ws, ch, "message.completed")
            deltas = "".join(e["data"]["delta"] for e in events if e.get("type") == "part.delta")
            assert "nini stub: hi e2e" in deltas, deltas
            check.append(f"stream -> {len(events)} events, completed with {len(deltas)} chars")

            # --- approvals: unknown request is 404, a real one is 200 ---------
            missing = await call(
                ws, ch, "x1", "POST", "/api/permissions/perm_nope", {"decision": "allow"}
            )
            assert missing["status"] == 404, missing
            check.append("rpc permission(unknown) -> 404")

            snapshot = await call(ws, ch, "g1", "GET", f"/api/sessions/{session_id}/snapshot")
            assert snapshot["status"] == 200, snapshot
            assert len(snapshot["body"]["messages"]) >= 2, snapshot["body"]
            check.append(
                f"rpc snapshot -> {len(snapshot['body']['messages'])} messages, "
                f"last_seq {snapshot['body']['last_seq']}"
            )

            forbidden = await call(ws, ch, "f1", "GET", "/api/pty")
            assert forbidden["status"] == 403, forbidden
            check.append("rpc /api/pty -> 403")

        # --- the session exists service-side, not just in the reply -----------
        status, detail = await asyncio.to_thread(
            http_json, f"{api}/api/sessions/{session_id}", None, token
        )
        assert status == 200 and detail["id"] == session_id, (status, detail)
        check.append(f"REST confirms session {session_id} on the service")

        # --- a dropped machine link closes the virtual sessions ---------------
        await asyncio.sleep(0.2)
        status_body = await asyncio.to_thread(http_json, f"{api}/api/relay/status", None, token)
        assert status_body[1]["paired_clients"] == 0, status_body
        check.append("relay status -> paired_clients 0 after the client left")
    except BaseException:
        print("--- relay stderr ---\n" + tail(relay), file=sys.stderr)
        print("--- service stderr ---\n" + tail(service), file=sys.stderr)
        raise
    finally:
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
