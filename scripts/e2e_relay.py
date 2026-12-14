"""End-to-end smoke test for nini-relay against a real uvicorn process.

Starts the relay as a subprocess, connects a fake machine and a fake client over
real websockets, then:

  1. runs 20 request/response round trips and reports latency,
  2. runs 3 concurrent clients (10 frames each) to prove channel isolation,
  3. drops the machine and checks the client is notified,
  4. pushes a full-cap payload (default 16 MiB, also ≥ the contract §15 RPC
     body cap) both ways, then checks cap + 1 is refused with close code 1009,
  5. checks an unknown pairing code is refused.

Everything is local (127.0.0.1) and ephemeral: no external services, no writes
outside a temp dir. Exit code 0 means the whole scenario passed.

    uv run python scripts/e2e_relay.py
    uv run python scripts/e2e_relay.py --frames 50 --verbose
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import json
import os
import socket
import statistics
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "apps" / "nini-relay"))

from nini_relay.protocol import MAX_PAYLOAD_BYTES, dumps, encode_payload  # noqa: E402

DEFAULT_PAYLOAD = MAX_PAYLOAD_BYTES  # 16 MiB default cap (fits §15 body + §41 media)

try:  # websockets is part of the workspace dev/runtime deps
    from websockets.asyncio.client import connect as ws_connect
    from websockets.exceptions import ConnectionClosed
except ImportError:  # pragma: no cover - only when deps are missing
    print("FATAL: websockets is not installed; run via `uv run python scripts/e2e_relay.py`")
    raise SystemExit(2) from None


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def start_relay(port: int, max_payload: int) -> subprocess.Popen[str]:
    # Pin the frame cap through the documented env var so the boundary check in
    # `phase_large_frames` always matches what the relay actually enforces.
    env = {
        **os.environ,
        "NINI_RELAY_LOG_LEVEL": "warning",
        "NINI_RELAY_MAX_PAYLOAD": str(max_payload),
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "nini_relay", "--host", "127.0.0.1", "--port", str(port)],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    for _ in range(200):
        if proc.poll() is not None:
            raise RuntimeError(f"relay exited early: {proc.stderr.read() if proc.stderr else ''}")
        try:
            with urlopen(f"http://127.0.0.1:{port}/health", timeout=0.5) as response:
                if response.status == 200:
                    return proc
        except Exception:
            time.sleep(0.05)
    proc.kill()
    raise RuntimeError("relay did not become healthy")


async def get_health(port: int) -> dict:
    def _get() -> dict:
        with urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as response:
            return json.loads(response.read())

    return await asyncio.to_thread(_get)


async def post_pairing(port: int, machine: str, key: str) -> dict:
    import httpx

    async with httpx.AsyncClient() as http:
        response = await http.post(
            f"http://127.0.0.1:{port}/v1/pairing", json={"machine": machine, "key": key}
        )
        response.raise_for_status()
        return response.json()


def decode(msg: dict) -> bytes:
    return base64.b64decode(msg["payload"])


async def phase_roundtrip(port: int, frames: int, verbose: bool) -> None:
    machine, key = "e2e-machine", "e2e-key"
    async with ws_connect(
        f"ws://127.0.0.1:{port}/v1/agent?machine={machine}&key={key}", proxy=None, max_size=None
    ) as agent_ws:
        ready = json.loads(await agent_ws.recv())
        assert ready["t"] == "ready", ready

        pairing = await post_pairing(port, machine, key)
        code = pairing["code"]
        print(f"  pairing code={code} expires_at={pairing['expires_at']}")

        async with ws_connect(
            f"ws://127.0.0.1:{port}/v1/client?code={code}", proxy=None, max_size=None
        ) as client_ws:
            route = json.loads(await client_ws.recv())
            assert route["t"] == "route", route
            ch = route["ch"]
            opened = json.loads(await agent_ws.recv())
            assert opened["t"] == "open" and opened["ch"] == ch, opened
            print(f"  routed: machine={route['machine']} channel={ch}")

            samples: list[float] = []
            for i in range(frames):
                body = f"frame-{i:03d}".encode()
                start = time.perf_counter()
                await client_ws.send(
                    dumps({"t": "frame", "ch": ch, "payload": encode_payload(body)})
                )
                forward = json.loads(await agent_ws.recv())
                assert decode(forward) == body, forward
                await agent_ws.send(
                    dumps({"t": "frame", "ch": ch, "payload": encode_payload(body + b"+ack")})
                )
                back = json.loads(await client_ws.recv())
                assert decode(back) == body + b"+ack", back
                elapsed_ms = (time.perf_counter() - start) * 1000
                samples.append(elapsed_ms)
                if verbose:
                    print(f"    #{i:03d} rtt={elapsed_ms:.2f}ms")

            ordered = sorted(samples)
            p95 = ordered[min(len(ordered) - 1, int(len(ordered) * 0.95))]
            print(
                f"  {frames} round trips: min={min(samples):.2f}ms "
                f"avg={statistics.mean(samples):.2f}ms p95={p95:.2f}ms max={max(samples):.2f}ms"
            )

        health = await get_health(port)
        assert health["clients"] == 0, health
        closed = json.loads(await agent_ws.recv())
        assert closed["t"] == "close" and closed["ch"] == ch, closed
        print("  client dropped -> machine received close frame")


async def phase_concurrent(port: int, machines: int, per_client: int) -> None:
    async def one(index: int) -> int:
        machine, key = f"e2e-conc-{index}", f"key-{index}"
        async with ws_connect(
            f"ws://127.0.0.1:{port}/v1/agent?machine={machine}&key={key}", proxy=None, max_size=None
        ) as agent_ws:
            assert json.loads(await agent_ws.recv())["t"] == "ready"
            code = (await post_pairing(port, machine, key))["code"]
            async with ws_connect(
                f"ws://127.0.0.1:{port}/v1/client?code={code}", proxy=None, max_size=None
            ) as client_ws:
                ch = json.loads(await client_ws.recv())["ch"]
                assert json.loads(await agent_ws.recv())["t"] == "open"
                for n in range(per_client):
                    body = f"c{index}-{n}".encode()
                    await client_ws.send(
                        dumps({"t": "frame", "ch": ch, "payload": encode_payload(body)})
                    )
                    got = json.loads(await agent_ws.recv())
                    # channel isolation: no frame from another client may appear
                    assert decode(got) == body, (index, n, got)
                    await agent_ws.send(
                        dumps({"t": "frame", "ch": ch, "payload": encode_payload(body + b"+ack")})
                    )
                return per_client

    counts = await asyncio.gather(*(one(i) for i in range(machines)))
    total = sum(counts)
    print(f"  {machines} concurrent clients x {per_client} frames = {total} frames, no cross-talk")


async def phase_machine_drop(port: int) -> None:
    machine, key = "e2e-drop", "e2e-key"
    agent_ws = await ws_connect(
        f"ws://127.0.0.1:{port}/v1/agent?machine={machine}&key={key}", proxy=None, max_size=None
    )
    try:
        assert json.loads(await agent_ws.recv())["t"] == "ready"
        code = (await post_pairing(port, machine, key))["code"]
        async with ws_connect(
            f"ws://127.0.0.1:{port}/v1/client?code={code}", proxy=None, max_size=None
        ) as client_ws:
            route = json.loads(await client_ws.recv())
            assert json.loads(await agent_ws.recv())["t"] == "open"

            await agent_ws.close()
            error = json.loads(await asyncio.wait_for(client_ws.recv(), timeout=3))
            assert error["t"] == "error" and error["code"] == "machine_offline", error
            assert error["ch"] == route["ch"]
            print("  machine dropped -> client got machine_offline")
    finally:
        with contextlib.suppress(ConnectionClosed):
            await agent_ws.close()


async def phase_large_frames(port: int, limit: int) -> None:
    machine, key = "e2e-large", "e2e-key"
    agent_ws = await ws_connect(
        f"ws://127.0.0.1:{port}/v1/agent?machine={machine}&key={key}", proxy=None, max_size=None
    )
    try:
        assert json.loads(await agent_ws.recv())["t"] == "ready"
        code = (await post_pairing(port, machine, key))["code"]
        client_ws = await ws_connect(
            f"ws://127.0.0.1:{port}/v1/client?code={code}", proxy=None, max_size=None
        )
        try:
            route = json.loads(await client_ws.recv())
            ch = route["ch"]
            assert json.loads(await agent_ws.recv())["t"] == "open"

            blob = b"Z" * limit
            start = time.perf_counter()
            await client_ws.send(dumps({"t": "frame", "ch": ch, "payload": encode_payload(blob)}))
            assert decode(json.loads(await agent_ws.recv())) == blob
            await agent_ws.send(dumps({"t": "frame", "ch": ch, "payload": encode_payload(blob)}))
            assert decode(json.loads(await client_ws.recv())) == blob
            elapsed_ms = (time.perf_counter() - start) * 1000
            print(f"  {limit} B payload accepted both ways in {elapsed_ms:.0f}ms (cap {limit} B)")

            # cap + 1 must be refused: the machine is dropped with 1009 and the
            # client is told the machine is gone.
            await agent_ws.send(
                dumps({"t": "frame", "ch": ch, "payload": encode_payload(blob + b"!")})
            )
            error = json.loads(await asyncio.wait_for(client_ws.recv(), timeout=5))
            assert error["t"] == "error" and error["code"] == "machine_offline", error
            with contextlib.suppress(ConnectionClosed):
                await agent_ws.recv()
            assert agent_ws.close_code == 1009, agent_ws.close_code
            print(f"  {limit} + 1 B -> machine closed with 1009, client notified")
        finally:
            with contextlib.suppress(ConnectionClosed):
                await client_ws.close()
    finally:
        with contextlib.suppress(ConnectionClosed):
            await agent_ws.close()


async def phase_invalid_code(port: int) -> None:
    async with ws_connect(
        f"ws://127.0.0.1:{port}/v1/client?code=000000", proxy=None, max_size=None
    ) as client_ws:
        error = json.loads(await client_ws.recv())
        assert error["code"] == "invalid_code", error
        print("  unknown code -> invalid_code")


async def run(
    port: int, frames: int, verbose: bool, machines: int, per_client: int, limit: int
) -> None:
    print(f"[1/5] round trips ({frames} frames)")
    await phase_roundtrip(port, frames, verbose)

    print(f"[2/5] concurrency ({machines} clients x {per_client} frames)")
    await phase_concurrent(port, machines, per_client)

    print("[3/5] machine drop")
    await phase_machine_drop(port)

    print(f"[4/5] large frames (payload cap {limit} B)")
    await phase_large_frames(port, limit)

    print("[5/5] invalid pairing code")
    await phase_invalid_code(port)

    health = await get_health(port)
    assert health["machines"] == 0 and health["clients"] == 0, health
    print(f"health after run: {health}")


def main() -> int:
    parser = argparse.ArgumentParser(description="nini-relay end-to-end smoke test")
    parser.add_argument("--frames", type=int, default=20)
    parser.add_argument("--machines", type=int, default=3)
    parser.add_argument("--per-client", type=int, default=10)
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument(
        "--max-payload",
        type=int,
        default=MAX_PAYLOAD_BYTES,
        help="frame cap handed to the relay via NINI_RELAY_MAX_PAYLOAD (default 16 MiB)",
    )
    args = parser.parse_args()

    port = args.port or free_port()
    started = time.perf_counter()
    proc = start_relay(port, args.max_payload)
    print(f"relay up on 127.0.0.1:{port} (pid {proc.pid})")
    try:
        asyncio.run(
            run(port, args.frames, args.verbose, args.machines, args.per_client, args.max_payload)
        )
    except Exception as exc:  # noqa: BLE001 - report and exit non-zero
        print(f"FAILED: {exc!r}")
        return 1
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
    print(f"OK in {time.perf_counter() - started:.2f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
