"""Relay client (contract §14): config, backoff, virtual sessions, pairing, RPC."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import stat
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.pairing import pairing_code_hash
from nini_service.relay import (
    DEFAULT_BACKOFF,
    RelayClient,
    RelayConfig,
    backoff_delay,
    http_base_of,
    machine_path,
    normalize_agent_url,
)
from nini_service.runtime_stub import MemoryRuntime


# --------------------------------------------------------------------- fakes
class FakeRelayWS:
    """A machine-side socket: `sent` records control frames, `push` feeds ones."""

    def __init__(self) -> None:
        self.inbound: asyncio.Queue[str | None] = asyncio.Queue()
        self.sent: list[dict[str, Any]] = []

    async def send(self, text: str) -> None:
        self.sent.append(json.loads(text))

    def __aiter__(self) -> FakeRelayWS:
        return self

    async def __anext__(self) -> str:
        item = await self.inbound.get()
        if item is None:
            raise StopAsyncIteration
        return item

    def push(self, message: dict[str, Any]) -> None:
        self.inbound.put_nowait(json.dumps(message))

    def hangup(self) -> None:
        self.inbound.put_nowait(None)

    def frames(self) -> list[dict[str, Any]]:
        out = []
        for message in self.sent:
            if message.get("t") == "frame":
                out.append(json.loads(base64.b64decode(message["payload"])))
        return out

    def frame_payloads(self) -> list[bytes]:
        return [base64.b64decode(m["payload"]) for m in self.sent if m.get("t") == "frame"]


class FakeConnector:
    """Stands in for `websockets.connect`; `fail_times` simulates a dead relay."""

    def __init__(self, fail_times: int = 0) -> None:
        self.fail_times = fail_times
        self.urls: list[str] = []
        self.sockets: list[FakeRelayWS] = []

    def __call__(self, url: str) -> Any:
        self.urls.append(url)
        return self._session()

    @property
    def socket(self) -> FakeRelayWS:
        return self.sockets[-1]

    @asynccontextmanager
    async def _session(self):
        if self.fail_times > 0:
            self.fail_times -= 1
            raise ConnectionRefusedError("relay is down")
        socket = FakeRelayWS()
        self.sockets.append(socket)
        socket.push({"t": "ready", "machine": "mac-test", "v": 1})
        try:
            yield socket
        finally:
            socket.hangup()


async def wait_until(predicate, timeout: float = 5.0, label: str = "condition") -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"timed out waiting for {label}")


def relay_config(**overrides: Any) -> RelayConfig:
    values: dict[str, Any] = {
        "machine_id": "mac-test",
        "machine_key": "k" * 43,
        "relay_url": "ws://relay.test:47001",
        "enabled": True,
    }
    values.update(overrides)
    return RelayConfig(**values)


class Harness:
    """An app with a relay client wired to a `FakeConnector`."""

    def __init__(
        self,
        app,
        client: RelayClient,
        runtime: MemoryRuntime,
        connector: FakeConnector | None = None,
    ) -> None:
        self.app = app
        self.relay = client
        self.runtime = runtime
        self.connector = connector

    async def api(self) -> httpx.AsyncClient:
        transport = httpx.ASGITransport(app=self.app)
        return httpx.AsyncClient(
            transport=transport,
            base_url="http://nini.test",
            headers={"Authorization": f"Bearer {self.app.state.token}"},
        )


@asynccontextmanager
async def relay_harness(
    workspace: Path,
    home: Path,
    *,
    connector: FakeConnector | None = None,
    config: RelayConfig | None = None,
    pairing_post=None,
    control_post=None,
    e2e: str = "off",
) -> Any:
    connector = connector or FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e=e2e)
    runtime = MemoryRuntime(workspace=workspace)
    client = RelayClient(
        settings,
        config or relay_config(),
        connect=connector,
        pairing_post=pairing_post,
        control_post=control_post,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=2.0,
    )
    app = create_app(settings=settings, runtime=runtime, relay=client)
    # The real lifespan: stream, stub pump, runtime and relay start exactly once.
    async with app.router.lifespan_context(app):
        yield Harness(app, client, runtime, connector)


# --------------------------------------------------------------------- config
def test_config_generates_machine_file(tmp_path: Path) -> None:
    config = RelayConfig.resolve(tmp_path, environ={})
    path = machine_path(tmp_path)
    assert path.exists()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    stored = json.loads(path.read_text(encoding="utf-8"))
    assert stored["machine_id"] == config.machine_id
    assert stored["machine_key"] == config.machine_key
    assert re.fullmatch(r"[a-z0-9-]+-[a-z0-9]{6}", config.machine_id), config.machine_id
    assert len(config.machine_key) == 43, "32 bytes urlsafe"
    assert config.enabled is False and config.relay_url is None
    assert config.source == "generated"

    again = RelayConfig.resolve(tmp_path, environ={})
    assert again.machine_id == config.machine_id, "identity must be stable"
    assert again.machine_key == config.machine_key


def test_config_env_overrides_and_enables(tmp_path: Path) -> None:
    first = RelayConfig.resolve(tmp_path, environ={})
    config = RelayConfig.resolve(
        tmp_path,
        environ={
            "NINI_RELAY_URL": "wss://relay.example/v1/agent",
            "NINI_MACHINE_ID": "mac-env",
            "NINI_MACHINE_KEY": "env-key",
        },
    )
    assert config.machine_id == "mac-env"
    assert config.machine_key == "env-key"
    assert config.enabled is True
    assert config.agent_url == "wss://relay.example/v1/agent"
    assert config.http_base == "https://relay.example"
    # env must not overwrite the stored identity
    assert json.loads(machine_path(tmp_path).read_text())["machine_id"] == first.machine_id


def test_config_file_can_be_disabled_and_env_can_reenable(tmp_path: Path) -> None:
    machine_path(tmp_path).write_text(
        json.dumps(
            {
                "relay_url": "ws://relay.test",
                "machine_id": "mac-file",
                "machine_key": "file-key",
                "enabled": False,
            }
        ),
        encoding="utf-8",
    )
    disabled = RelayConfig.resolve(tmp_path, environ={})
    assert disabled.machine_id == "mac-file"
    assert disabled.enabled is False

    forced = RelayConfig.resolve(tmp_path, environ={"NINI_RELAY_ENABLED": "1"})
    assert forced.enabled is True
    off = RelayConfig.resolve(
        tmp_path, environ={"NINI_RELAY_URL": "ws://other.test", "NINI_RELAY_ENABLED": "0"}
    )
    assert off.enabled is False


def test_url_normalisation() -> None:
    assert normalize_agent_url("ws://host:1") == "ws://host:1/v1/agent"
    assert normalize_agent_url("ws://host:1/") == "ws://host:1/v1/agent"
    assert normalize_agent_url("wss://host/v1/agent") == "wss://host/v1/agent"
    assert normalize_agent_url("wss://host/relay") == "wss://host/relay/v1/agent"
    assert http_base_of("wss://host/relay/v1/agent") == "https://host"
    assert http_base_of("ws://127.0.0.1:47001/v1/agent") == "http://127.0.0.1:47001"


def test_backoff_is_one_two_four_up_to_thirty_forever() -> None:
    assert DEFAULT_BACKOFF == (1.0, 2.0, 4.0, 8.0, 16.0, 30.0)
    delays = [backoff_delay(attempt) for attempt in range(9)]
    assert delays == [1.0, 2.0, 4.0, 8.0, 16.0, 30.0, 30.0, 30.0, 30.0]
    assert backoff_delay(-3) == 1.0


# ------------------------------------------------------------------- lifecycle
def test_status_and_pair_on_a_disabled_daemon(app, client) -> None:
    status = client.get("/api/relay/status").json()
    assert status == {
        "enabled": False,
        "connected": False,
        "relay_url": None,
        "machine_id": app.state.relay.config.machine_id,
        "paired_clients": 0,
    }
    pair = client.post("/api/relay/pair")
    assert pair.status_code == 503
    assert pair.json()["code"] == "relay_offline"


def test_connects_after_a_failed_attempt_and_reports_status(workspace, tmp_path) -> None:
    async def scenario() -> None:
        connector = FakeConnector(fail_times=1)
        async with relay_harness(workspace, tmp_path / "home", connector=connector) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            assert len(connector.urls) == 2, connector.urls
            url = connector.urls[-1]
            assert url.startswith("ws://relay.test:47001/v1/agent?machine=mac-test&key=")
            async with await h.api() as api:
                status = (await api.get("/api/relay/status")).json()
            assert status == {
                "enabled": True,
                "connected": True,
                "relay_url": "ws://relay.test:47001/v1/agent",
                "machine_id": "mac-test",
                "paired_clients": 0,
            }

    asyncio.run(scenario())


def test_relay_ping_is_answered_with_pong(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = h.relay._ws
            socket.push({"t": "ping"})
            await wait_until(lambda: {"t": "pong"} in socket.sent, label="pong")

    asyncio.run(scenario())


def test_open_starts_a_virtual_ws_session(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                session = (await api.post("/api/sessions", json={"title": "before"})).json()
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000001", "peer": "127.0.0.1"})
            await wait_until(lambda: socket.frames(), label="hello")
            frames = socket.frames()
            assert frames[0]["type"] == "server.hello"
            assert frames[0]["seq"] == 0
            await wait_until(
                lambda: any(f["type"] == "session.created" for f in socket.frames()),
                label="replayed session.created",
            )
            created = [f for f in socket.frames() if f["type"] == "session.created"]
            assert created[0]["data"]["session"]["id"] == session["id"]
            assert h.relay.paired_clients == 1
            assert list(h.relay.channels) == ["ch_000001"]

    asyncio.run(scenario())


def test_resume_frame_skips_history(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                for index in range(3):
                    await api.post("/api/sessions", json={"title": f"s{index}"})
            await wait_until(lambda: h.app.state.stream.seq >= 3, label="events recorded")
            latest = h.app.state.stream.seq
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000002"})
            socket.push(_frame("ch_000002", {"type": "resume", "since": latest}))
            await wait_until(lambda: socket.frames(), label="hello")
            await asyncio.sleep(0.15)
            frames = socket.frames()
            assert [f["type"] for f in frames] == ["server.hello"], frames

    asyncio.run(scenario())


def test_frame_round_trip_rpc_builds_a_session(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000003"})
            await wait_until(lambda: socket.frames(), label="hello")
            socket.push(
                _frame(
                    "ch_000003",
                    {
                        "type": "rpc",
                        "id": "r1",
                        "method": "POST",
                        "path": "/api/sessions",
                        "body": {"title": "from relay"},
                    },
                )
            )
            await wait_until(
                lambda: any(f["type"] == "rpc.result" for f in socket.frames()), label="rpc.result"
            )
            result = [f for f in socket.frames() if f["type"] == "rpc.result"][0]
            assert result["id"] == "r1"
            assert result["status"] == 201, result
            session_id = result["body"]["id"]
            # the session really exists in the service, not just in the reply
            assert (await h.runtime.get_session(session_id)).id == session_id
            async with await h.api() as api:
                assert (await api.get(f"/api/sessions/{session_id}")).status_code == 200

            socket.push(
                _frame(
                    "ch_000003",
                    {
                        "type": "rpc",
                        "id": "r2",
                        "method": "POST",
                        "path": f"/api/sessions/{session_id}/prompt",
                        "body": {"text": "hello relay"},
                    },
                )
            )
            await wait_until(
                lambda: len([f for f in socket.frames() if f["type"] == "rpc.result"]) == 2,
                label="prompt rpc.result",
            )
            prompt = [f for f in socket.frames() if f["type"] == "rpc.result"][1]
            assert prompt["status"] == 200, prompt
            assert prompt["body"]["message_id"]

    asyncio.run(scenario())


def test_permission_approval_over_a_relay_session(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            session = await h.runtime.create_session(title="perm")
            request = await h.runtime.create_permission(session.id, "bash", title="run")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000004"})
            await wait_until(lambda: socket.frames(), label="hello")
            socket.push(
                _frame(
                    "ch_000004",
                    {
                        "type": "rpc",
                        "id": "approve",
                        "method": "POST",
                        "path": f"/api/permissions/{request.id}",
                        "body": {"decision": "allow", "by": "mobile"},
                    },
                )
            )
            await wait_until(
                lambda: any(f["type"] == "rpc.result" for f in socket.frames()),
                label="permission rpc.result",
            )
            result = [f for f in socket.frames() if f["type"] == "rpc.result"][0]
            assert result["status"] == 200, result
            assert result["body"]["decision"] == "allow"
            assert h.runtime._decisions  # the engine saw it

    asyncio.run(scenario())


def test_pty_over_a_relay_session_opens_types_and_reports_exit(workspace, tmp_path) -> None:
    """Contract §18: a relayed client gets a terminal on the bridged WS."""

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000009"})
            await wait_until(lambda: socket.frames(), label="hello")
            socket.push(
                _frame(
                    "ch_000009",
                    {"type": "pty.open", "id": "c1", "cwd": ".", "cols": 100, "rows": 30},
                )
            )
            await wait_until(
                lambda: any(f["type"] == "pty.opened" for f in socket.frames()),
                label="pty.opened",
            )
            opened = [f for f in socket.frames() if f["type"] == "pty.opened"][0]
            assert opened["id"] == "c1"
            pty_id = opened["pty_id"]
            assert h.app.state.pty.get(pty_id) is not None

            socket.push(
                _frame(
                    "ch_000009",
                    {"type": "pty.input", "id": "c1", "data": "printf 'nini-relay-ok\\n'\n"},
                )
            )

            def relayed_text() -> str:
                text = ""
                for frame in socket.frames():
                    if frame["type"] == "pty.data" and frame["data"]["pty_id"] == pty_id:
                        text += base64.b64decode(frame["data"]["data"]).decode("utf-8", "replace")
                return text

            await wait_until(
                lambda: "nini-relay-ok" in relayed_text(), timeout=15.0, label="output"
            )

            socket.push(
                _frame("ch_000009", {"type": "pty.resize", "id": "c1", "cols": 90, "rows": 20})
            )
            handle = h.app.state.pty.get(pty_id)
            await wait_until(
                lambda: handle is not None and (handle.cols, handle.rows) == (90, 20),
                label="resize applied",
            )

            socket.push(_frame("ch_000009", {"type": "pty.close", "id": "c1"}))
            await wait_until(
                lambda: any(
                    f["type"] == "pty.exit" and f["data"]["pty_id"] == pty_id
                    for f in socket.frames()
                ),
                label="pty.exit",
            )
            assert h.app.state.pty.get(pty_id) is None

            # dropping the bridge takes the remaining shells with it
            socket.push(
                _frame("ch_000009", {"type": "pty.open", "id": "c2", "cols": 80, "rows": 24})
            )
            await wait_until(
                lambda: len([f for f in socket.frames() if f["type"] == "pty.opened"]) == 2,
                label="second pty",
            )
            second = [f for f in socket.frames() if f["type"] == "pty.opened"][1]["pty_id"]
            socket.push({"t": "close", "ch": "ch_000009", "reason": "disconnect"})
            await wait_until(
                lambda: h.app.state.pty.get(second) is None, label="pty cleaned up on channel close"
            )

    asyncio.run(scenario())


def test_relay_close_tears_the_session_down(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000005"})
            await wait_until(lambda: h.relay.paired_clients == 1, label="channel open")
            socket.push({"t": "close", "ch": "ch_000005", "reason": "disconnect"})
            await wait_until(lambda: h.relay.paired_clients == 0, label="channel closed")
            assert h.relay.channels == {}

    asyncio.run(scenario())


def test_reopening_the_same_channel_replaces_the_old_session(workspace, tmp_path) -> None:
    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000008"})
            await wait_until(lambda: h.relay.paired_clients == 1, label="first session")
            first = h.relay.channels["ch_000008"]
            socket.push({"t": "open", "ch": "ch_000008"})
            await wait_until(
                lambda: (
                    "ch_000008" in h.relay.channels and h.relay.channels["ch_000008"] is not first
                ),
                label="replacement session",
            )
            assert h.relay.paired_clients == 1
            assert first.closed is True

    asyncio.run(scenario())


def test_a_dropped_relay_link_closes_every_virtual_session(workspace, tmp_path) -> None:
    async def scenario() -> None:
        connector = FakeConnector()
        async with relay_harness(workspace, tmp_path / "home", connector=connector) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = connector.socket
            socket.push({"t": "open", "ch": "ch_000006"})
            socket.push({"t": "open", "ch": "ch_000007"})
            await wait_until(lambda: h.relay.paired_clients == 2, label="two channels")
            socket.hangup()
            await wait_until(lambda: not h.relay.connected, label="disconnected")
            await wait_until(lambda: h.relay.paired_clients == 0, label="channels dropped")
            # ...and the client redials instead of giving up
            await wait_until(lambda: h.relay.connected, label="reconnected")
            assert len(connector.urls) >= 2

    asyncio.run(scenario())


def test_pair_registers_a_code_hash_and_surfaces_errors(workspace, tmp_path) -> None:
    """Contract v1.3 §16: the service mints the code, the relay only gets its hash."""
    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        calls.append((url, payload))
        if payload["machine"] == "mac-test":
            return 200, {"expires_at": "2026-12-02T05:00:00Z", "single_use": False}
        return 401, {"code": "invalid_key", "message": "machine key mismatch"}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                paired = await api.post("/api/relay/pair")
                offline = await api.post("/api/relay/pair", json={"ttl": 60})
            assert paired.status_code == 200, paired.text
            body = paired.json()
            assert re.fullmatch(r"[0-9A-Z]{5}-[0-9A-Z]{5}", body["code"]), body["code"]
            assert body["expires_at"] == "2026-12-02T05:00:00Z"
            assert body["relay_url"] == "ws://relay.test:47001/v1/agent"
            assert body["machine_id"] == "mac-test"
            assert body["single_use"] is False, "one code onboards CLI + web + mobile"

            url, payload = calls[0]
            assert url == "http://relay.test:47001/v1/pairing/register"
            assert payload["machine"] == "mac-test"
            assert payload["key"] == "k" * 43
            assert payload["single_use"] is False
            assert payload["code_hash"] == pairing_code_hash(body["code"])
            assert body["code"].replace("-", "") not in json.dumps(payload)
            assert offline.status_code == 200
            assert calls[1][1]["ttl"] == 60

    asyncio.run(scenario())


def test_pair_maps_a_relay_refusal_to_502(workspace, tmp_path) -> None:
    def refusing_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 401, {"code": "machine_not_registered", "message": "connect /v1/agent first"}

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home", pairing_post=refusing_post) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                response = await api.post("/api/relay/pair")
            assert response.status_code == 502
            assert response.json()["code"] == "relay_error"
            assert "connect /v1/agent first" in response.json()["message"]

    asyncio.run(scenario())


def _frame(ch: str, message: dict[str, Any]) -> dict[str, Any]:
    payload = base64.b64encode(json.dumps(message).encode()).decode()
    return {"t": "frame", "ch": ch, "payload": payload}
