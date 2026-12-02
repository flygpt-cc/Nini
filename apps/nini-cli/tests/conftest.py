"""Fixtures: a fake WS event server and helpers for an isolated ``NINI_HOME``."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import pytest
from websockets.asyncio.server import serve


class FakeWsServer:
    """Serves ``/ws`` on a random localhost port and replays preloaded events.

    The CLI runs synchronously (``asyncio.run`` inside a command), so the server
    lives on its own thread + loop: it sends everything on connect and then waits
    until the client hangs up.
    """

    def __init__(self, events: Iterable[dict[str, Any]]) -> None:
        self.events = list(events)
        self.port = 0
        self._ready = threading.Event()
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._server: Any = None

    def start(self) -> FakeWsServer:
        self._thread.start()
        if not self._ready.wait(5):
            raise RuntimeError("fake ws server did not start")
        return self

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._boot())
            self._loop.run_forever()
        finally:
            self._loop.close()

    async def _boot(self) -> None:
        self._server = await serve(self._handler, "127.0.0.1", 0)
        self.port = self._server.sockets[0].getsockname()[1]
        self._ready.set()

    async def _handler(self, websocket: Any) -> None:
        try:
            for event in self.events:
                await websocket.send(json.dumps(event))
            await websocket.wait_closed()
        except Exception:  # noqa: BLE001 - the test server must never crash the loop
            pass

    def close(self) -> None:
        async def _stop() -> None:
            if self._server is not None:
                self._server.close()
                await self._server.wait_closed()

        try:
            asyncio.run_coroutine_threadsafe(_stop(), self._loop).result(timeout=5)
        except Exception:  # noqa: BLE001 - teardown is best effort
            pass
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)


@pytest.fixture
def ws_server():
    servers: list[FakeWsServer] = []

    def make(events: Iterable[dict[str, Any]] = ()) -> FakeWsServer:
        server = FakeWsServer(events).start()
        servers.append(server)
        return server

    yield make
    for server in servers:
        server.close()


@pytest.fixture
def base_env(tmp_path: Path) -> dict[str, str]:
    """Environment that keeps the CLI away from the real ``~/.nini``."""
    return {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
    }
