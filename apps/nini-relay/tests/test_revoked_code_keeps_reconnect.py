"""T870 — a revoked pairing code keeps a `?ct=` reconnect alive on a REAL relay.

T799 proved the §47.2 / §49.3 sentence on a *fake* relay socket: revoking a code
does not kick an already connected client, and a `?ct=<client_token>` reconnect
must not look at or consume the pairing code. Its own honest boundary: that fake
socket never ran `apps/nini-relay`. This file closes the gap with a **real
`nini_relay` process** (`python -m nini_relay` on a loopback port), a real
websocket client, and the **file** registry so the pairing-code store can be
probed from outside the process (the §47.4 `RELAY HAS <code>` check).

The relay has no `DELETE /v1/pairing/<hash>`, so "revoked" is pinned two ways,
each a real removal from the store `resolve_code` reads:

1. ``POST /v1/pairing/register`` for the same machine — contract §47.1: one live
   code per machine, a new code revokes the old one (``resolve_code -> None``).
2. Deleting the row straight from the SQLite store — the `?ct=` path must not
   depend on the code table at all, however the row disappears.

For the four acceptance points:

* ``?ct=`` reconnect **before** revoke: routes (control);
* ``?ct=`` reconnect **after** revoke: still routes (the core sentence);
* a new handshake with the **old code** after revoke: refused — at the relay
  layer that is ``invalid_code``; the ``e2e_failed`` frame belongs to the service
  that runs the §17 handshake (see apps/nini-service/tests/test_pairing_admin.py);
* ``resolve_code(old_hash) is None`` after revoke, read through a second
  `FileRegistry` on the same file (the relay's own store).
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import sqlite3
import subprocess
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any

import httpx
import pytest
from nini_relay.pairing import client_token_hash, generate_pairing_code, pairing_code_hash
from nini_relay.registry import FileRegistry
from websockets.asyncio.client import connect as ws_connect
from websockets.exceptions import ConnectionClosed

MACHINE = "mac-t870"
KEY = "t870-key"


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def _env_for(registry_path: Path) -> dict[str, str]:
    """A clean relay environment: file registry, heartbeat off, no prod creds."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("NINI_RELAY_")}
    env.update(
        {
            "NINI_RELAY_BACKEND": "file",
            "NINI_RELAY_REGISTRY_PATH": str(registry_path),
            "NINI_RELAY_PING_INTERVAL": "3600",
            "NINI_RELAY_PONG_TIMEOUT": "7200",
            "NINI_RELAY_LOG_LEVEL": "WARNING",
            "NINI_RELAY_RATE_LIMIT_PER_MIN": "600",
            # No inherited admin surface / token: the test never touches it.
            "NINI_RELAY_ADMIN_TOKEN": "",
        }
    )
    return env


class RealRelay:
    """A real `python -m nini_relay` child process on a loopback port.

    The file registry lives under ``tmp_path``; a second `FileRegistry` in the
    test process reads the same SQLite file to answer `resolve_code`.
    """

    def __init__(self, tmp_path: Path) -> None:
        self.port = _free_port()
        self.registry_path = tmp_path / "registry.db"
        self.log_path = tmp_path / "relay.log"
        self.proc: subprocess.Popen[bytes] | None = None
        self._log = None

    @property
    def ws(self) -> str:
        return f"ws://127.0.0.1:{self.port}"

    @property
    def http(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _tail(self, lines: int = 20) -> str:
        with suppress(OSError):
            text = self.log_path.read_text(encoding="utf-8", errors="replace")
            return "\n".join(text.splitlines()[-lines:])
        return "<no relay log>"

    async def __aenter__(self) -> RealRelay:
        self._log = self.log_path.open("wb")
        self.proc = subprocess.Popen(  # noqa: S603 - fixed argv, test-only binary
            [
                sys.executable,
                "-m",
                "nini_relay",
                "--host",
                "127.0.0.1",
                "--port",
                str(self.port),
                "--text-logs",
            ],
            env=_env_for(self.registry_path),
            stdout=self._log,
            stderr=subprocess.STDOUT,
        )
        async with httpx.AsyncClient(timeout=1.0) as http:
            for _ in range(500):
                if self.proc.poll() is not None:
                    raise RuntimeError(
                        f"relay exited early (rc={self.proc.returncode}):\n{self._tail()}"
                    )
                try:
                    health = (await http.get(f"{self.http}/health")).json()
                except (httpx.HTTPError, ValueError):
                    await asyncio.sleep(0.02)
                    continue
                if health.get("ok"):
                    assert "FileRegistry" in health["backend"], health
                    return self
        raise RuntimeError(f"real relay did not start in time:\n{self._tail()}")

    async def __aexit__(self, *exc: object) -> None:
        assert self.proc is not None
        self.proc.terminate()
        try:
            await asyncio.wait_for(asyncio.to_thread(self.proc.wait), timeout=5)
        except TimeoutError:  # pragma: no cover - uvicorn normally exits fast
            self.proc.kill()
            await asyncio.to_thread(self.proc.wait)
        if self._log is not None:
            self._log.close()

    async def register(
        self,
        *,
        code_hash: str,
        single_use: bool,
        machine: str = MACHINE,
        key: str = KEY,
    ) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=5.0) as http:
            response = await http.post(
                f"{self.http}/v1/pairing/register",
                json={
                    "machine": machine,
                    "key": key,
                    "code_hash": code_hash,
                    "single_use": single_use,
                },
            )
        assert response.status_code == 200, response.text
        return response.json()


async def _recv(ws: Any) -> dict[str, Any]:
    return json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))


async def _recv_type(ws: Any, expected: str, limit: int = 50) -> dict[str, Any]:
    """Drain frames until `expected` shows up (open/close interleave on a machine)."""
    for _ in range(limit):
        frame = await _recv(ws)
        if frame.get("t") == expected:
            return frame
    raise AssertionError(f"no {expected!r} frame on the machine socket")


async def _pair(relay: RealRelay, machine_ws: Any, digest: str) -> str:
    """First handshake over the code; returns the relay-minted client token."""
    async with ws_connect(
        f"{relay.ws}/v1/client?h={digest}", proxy=None, max_size=None
    ) as client_ws:
        route = await _recv(client_ws)
        assert route["t"] == "route", route
        assert route["machine"] == MACHINE
        token = route["client_token"]
        assert isinstance(token, str) and len(token) >= 32
        opened = await _recv_type(machine_ws, "open")
        assert opened["ch"] == route["ch"]
    return token


async def _ct_reconnect(relay: RealRelay, machine_ws: Any, token: str) -> dict[str, Any]:
    """One `?ct=` reconnect; returns the route frame after seeing the open."""
    async with ws_connect(
        f"{relay.ws}/v1/client?ct={token}", proxy=None, max_size=None
    ) as client_ws:
        route = await _recv(client_ws)
        assert route["t"] == "route", route
        assert route["machine"] == MACHINE
        assert "client_token" not in route, "the credential is never echoed back"
        opened = await _recv_type(machine_ws, "open")
        assert opened["ch"] == route["ch"]
        return route


async def _old_code_refused(relay: RealRelay, digest: str) -> dict[str, Any]:
    """A fresh handshake with the revoked code must be refused by the relay."""
    async with ws_connect(
        f"{relay.ws}/v1/client?h={digest}", proxy=None, max_size=None
    ) as client_ws:
        frame = await _recv(client_ws)
        with suppress(ConnectionClosed):
            await client_ws.recv()
        return frame


async def _probe(digest: str, registry_path: Path) -> Any:
    probe = FileRegistry(registry_path)
    try:
        return await probe.resolve_code(digest)
    finally:
        await probe.aclose()


# --------------------------------------------------------------- 1. supersede
@pytest.mark.asyncio
async def test_reissuing_a_code_revokes_it_but_a_ct_reconnect_still_routes(
    tmp_path: Path,
) -> None:
    """The §47.1 revoke path (new code for the same machine) on a real relay."""
    digest_old = pairing_code_hash(generate_pairing_code())
    digest_new = pairing_code_hash(generate_pairing_code())

    async with RealRelay(tmp_path) as relay:
        async with ws_connect(
            f"{relay.ws}/v1/agent?machine={MACHINE}&key={KEY}", proxy=None, max_size=None
        ) as machine_ws:
            ready = await _recv(machine_ws)
            assert ready["t"] == "ready" and ready["machine"] == MACHINE

            # A multi-use code survives the first route, so we can watch its row
            # leave the store when it is revoked (a single-use code would already
            # be gone and prove nothing about the reconnect path).
            await relay.register(code_hash=digest_old, single_use=False)
            assert await _probe(digest_old, relay.registry_path) is not None

            token = await _pair(relay, machine_ws, digest_old)
            # CONTROL: a `?ct=` reconnect before revoke routes and leaves the
            # code untouched (the reconnect never consumes it).
            before = await _ct_reconnect(relay, machine_ws, token)
            assert before["t"] == "route"
            assert await _probe(digest_old, relay.registry_path) is not None

            # REVOKE: the machine asks for a new code; the old one is now dead.
            await relay.register(code_hash=digest_new, single_use=False)
            assert await _probe(digest_old, relay.registry_path) is None, "old code must be gone"

            # CORE: with the old code gone, `?ct=` still routes to the machine.
            after = await _ct_reconnect(relay, machine_ws, token)
            assert after["t"] == "route"
            # ...and the reconnect did not resurrect or consume any code.
            assert await _probe(digest_old, relay.registry_path) is None
            assert await _probe(digest_new, relay.registry_path) is not None

            # A fresh handshake with the revoked code is refused at the relay.
            refused = await _old_code_refused(relay, digest_old)
            assert refused["t"] == "error", refused
            assert refused["code"] == "invalid_code", refused


# --------------------------------------------------------- 2. row disappears
@pytest.mark.asyncio
async def test_a_ct_reconnect_survives_the_code_row_being_deleted(
    tmp_path: Path,
) -> None:
    """Even a direct store delete (no relay endpoint involved) cannot break `?ct=`."""
    digest = pairing_code_hash(generate_pairing_code())

    async with RealRelay(tmp_path) as relay:
        async with ws_connect(
            f"{relay.ws}/v1/agent?machine={MACHINE}&key={KEY}", proxy=None, max_size=None
        ) as machine_ws:
            assert (await _recv(machine_ws))["t"] == "ready"

            await relay.register(code_hash=digest, single_use=False)
            token = await _pair(relay, machine_ws, digest)
            before = await _ct_reconnect(relay, machine_ws, token)
            assert before["t"] == "route"

            # Revoke by deleting the pairing-code row straight from SQLite: an
            # operator / a future DELETE endpoint would look like this to the
            # `?ct=` path, which must never read the table.
            with sqlite3.connect(relay.registry_path) as db:
                deleted = db.execute("DELETE FROM codes WHERE code_hash=?", (digest,)).rowcount
                db.commit()
            assert deleted == 1, "the code row must actually be gone"
            assert await _probe(digest, relay.registry_path) is None

            after = await _ct_reconnect(relay, machine_ws, token)
            assert after["t"] == "route"
            assert await _probe(digest, relay.registry_path) is None

            refused = await _old_code_refused(relay, digest)
            assert refused["t"] == "error" and refused["code"] == "invalid_code", refused


# ----------------------------------------------------- token is the only key
@pytest.mark.asyncio
async def test_the_reconnect_only_reads_the_token_table_not_the_code_table(
    tmp_path: Path,
) -> None:
    """Wipe *every* code row; the token still routes. Proves the two are disjoint."""
    digest = pairing_code_hash(generate_pairing_code())

    async with RealRelay(tmp_path) as relay:
        async with ws_connect(
            f"{relay.ws}/v1/agent?machine={MACHINE}&key={KEY}", proxy=None, max_size=None
        ) as machine_ws:
            assert (await _recv(machine_ws))["t"] == "ready"
            await relay.register(code_hash=digest, single_use=False)
            token = await _pair(relay, machine_ws, digest)

            with sqlite3.connect(relay.registry_path) as db:
                db.execute("DELETE FROM codes")
                db.commit()

            # The token row is intact and names the machine; only the code is gone.
            probe = FileRegistry(relay.registry_path)
            try:
                machines = await probe.resolve_client_token(client_token_hash(token))
                assert machines == MACHINE
            finally:
                await probe.aclose()

            route = await _ct_reconnect(relay, machine_ws, token)
            assert route["t"] == "route"
