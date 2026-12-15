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
import pytest
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.guest_policy import CAPABILITIES, policy_path
from nini_service.pairing import pairing_code_hash
from nini_service.relay import (
    DEFAULT_BACKOFF,
    DEFAULT_RELAY_URL,
    RelayChannel,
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
        # T1184: waiters on `sent` wait for a product-sent frame instead of
        # polling a fixed wall-clock window. `send` is the endpoint.
        self.received = asyncio.Event()

    async def send(self, text: str) -> None:
        self.sent.append(json.loads(text))
        self.received.set()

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
        "source": "file",
        "pinned": True,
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
    allow_all_guest: bool = True,
    policy: dict[str, Any] | None = None,
) -> Any:
    connector = connector or FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e=e2e)
    if policy is None and allow_all_guest:
        # These tests exercise the relay *transport*, not the §43 policy. A real
        # guest starts at the conservative default (deny write/pty/etc.); the
        # policy-enforcement tests live in `test_guest_policy.py` and build an
        # app without this fixture, so the default stays what production ships.
        policy = {"default": {cap: "allow" for cap in CAPABILITIES}, "codes": {}}
    if policy is not None:
        path = policy_path(home)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(policy), encoding="utf-8")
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
    # T803: a plaintext relay channel carries no §17 digest, so every guest would
    # be an *unnamed* visitor (and thus see only the echo bucket). These tests are
    # about the transport, so an allow-all harness also stamps the digest the
    # sealed handshake would have provided — the identity, not the policy, is what
    # is being faked here.
    original = RelayChannel.pairing_digest
    if allow_all_guest:
        RelayChannel.pairing_digest = b"\x11" * 32
    try:
        # The real lifespan: stream, stub pump, runtime and relay start exactly once.
        async with app.router.lifespan_context(app):
            yield Harness(app, client, runtime, connector)
    finally:
        RelayChannel.pairing_digest = original


# --------------------------------------------------------------------- config
def test_config_generates_machine_file_and_defaults_to_the_official_relay(
    tmp_path: Path,
) -> None:
    config = RelayConfig.resolve(tmp_path, environ={})
    path = machine_path(tmp_path)
    assert path.exists()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    stored = json.loads(path.read_text(encoding="utf-8"))
    assert stored["machine_id"] == config.machine_id
    assert stored["machine_key"] == config.machine_key
    assert re.fullmatch(r"[a-z0-9-]+-[a-z0-9]{6}", config.machine_id), config.machine_id
    assert len(config.machine_key) == 43, "32 bytes urlsafe"
    # No config anywhere ⇒ the official relay is on by default.
    assert config.enabled is True
    assert config.relay_url == DEFAULT_RELAY_URL
    assert config.agent_url == "wss://relay.flygpt.cc/v1/agent"
    assert config.source == "generated", "machine.json was created by this call"
    assert config.source_label == "default"
    assert config.uses_default_url is True
    # The default must not be pinned into the file: a later official-domain move
    # (or a switch to self-hosting) must not leave a stale URL behind.
    assert "relay_url" not in stored
    assert stored["enabled"] is True

    again = RelayConfig.resolve(tmp_path, environ={})
    assert again.machine_id == config.machine_id, "identity must be stable"
    assert again.machine_key == config.machine_key
    assert again.relay_url == DEFAULT_RELAY_URL
    assert again.source == "default", "an existing file without relay_url is `default`"


def test_config_stored_file_without_relay_url_still_uses_the_default(
    tmp_path: Path,
) -> None:
    machine_path(tmp_path).write_text(
        json.dumps({"machine_id": "mac-1", "machine_key": "k" * 43}), encoding="utf-8"
    )
    config = RelayConfig.resolve(tmp_path, environ={})
    assert config.enabled is True
    assert config.relay_url == DEFAULT_RELAY_URL
    assert config.source == "default"


@pytest.mark.parametrize("value", ["off", "none", "disabled", "", "  OFF  "])
def test_config_env_url_off_values_disable_the_relay(tmp_path: Path, value: str) -> None:
    config = RelayConfig.resolve(tmp_path, environ={"NINI_RELAY_URL": value})
    assert config.enabled is False
    assert config.relay_url is None
    assert config.source_label == "off"
    # A one-run opt-out must not be written into machine.json.
    stored = json.loads(machine_path(tmp_path).read_text(encoding="utf-8"))
    assert "relay_url" not in stored
    assert stored["enabled"] is True


def test_config_env_enabled_false_disables_the_default(tmp_path: Path) -> None:
    for value in ("0", "false", "no", "off"):
        config = RelayConfig.resolve(tmp_path, environ={"NINI_RELAY_ENABLED": value})
        assert config.enabled is False, value
        assert config.relay_url == DEFAULT_RELAY_URL, "the URL is still known, just unused"
        assert config.allow is False


def test_config_file_enabled_false_and_null_url_disable_the_relay(tmp_path: Path) -> None:
    machine_path(tmp_path).write_text(
        json.dumps(
            {
                "machine_id": "mac-file",
                "machine_key": "file-key",
                "enabled": False,
            }
        ),
        encoding="utf-8",
    )
    disabled = RelayConfig.resolve(tmp_path, environ={})
    assert disabled.enabled is False
    assert disabled.relay_url == DEFAULT_RELAY_URL
    assert disabled.allow is False

    # `"relay_url": null` is a deliberate opt-out even with `enabled: true`.
    machine_path(tmp_path).write_text(
        json.dumps({"machine_id": "mac-file", "machine_key": "file-key", "relay_url": None}),
        encoding="utf-8",
    )
    off = RelayConfig.resolve(tmp_path, environ={})
    assert off.enabled is False
    assert off.relay_url is None
    assert off.source_label == "off"
    assert off.disabled_by == "file"


def test_config_env_override_wins_over_the_file_and_the_default(
    tmp_path: Path,
) -> None:
    machine_path(tmp_path).write_text(
        json.dumps({"machine_id": "mac-file", "machine_key": "file-key"}),
        encoding="utf-8",
    )
    config = RelayConfig.resolve(tmp_path, environ={"NINI_RELAY_URL": "wss://my.relay.example"})
    assert config.enabled is True
    assert config.agent_url == "wss://my.relay.example/v1/agent"
    assert config.source == "env"
    assert config.source_label == "env"
    assert config.uses_default_url is False


def test_config_a_bare_off_file_keeps_the_pin_after_identity_generation(
    tmp_path: Path,
) -> None:
    """`nini config set relay.url off` may run before the daemon ever started."""
    machine_path(tmp_path).write_text(json.dumps({"relay_url": None}), encoding="utf-8")
    config = RelayConfig.resolve(tmp_path, environ={})
    assert config.enabled is False
    stored = json.loads(machine_path(tmp_path).read_text(encoding="utf-8"))
    assert stored["relay_url"] is None, "identity generation must not re-enable the relay"
    assert isinstance(stored["machine_id"], str) and isinstance(stored["machine_key"], str)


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


def test_config_file_url_is_used_and_survives_a_rewrite(tmp_path: Path) -> None:
    machine_path(tmp_path).write_text(
        json.dumps({"relay_url": "ws://relay.test:47001", "machine_id": "mac-file"}),
        encoding="utf-8",
    )
    config = RelayConfig.resolve(tmp_path, environ={})
    assert config.enabled is True
    assert config.relay_url == "ws://relay.test:47001"
    assert config.source == "file"
    assert config.pinned is True
    # The file was missing the key, so it is rewritten — and must keep the URL.
    stored = json.loads(machine_path(tmp_path).read_text())
    assert stored["relay_url"] == "ws://relay.test:47001"


def test_config_env_can_reenable_a_file_disabled_relay(tmp_path: Path) -> None:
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
    assert forced.agent_url == "ws://relay.test/v1/agent"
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
        # The URL is still reported: `NINI_RELAY_ENABLED=0` switched it off.
        "relay_url": "wss://relay.flygpt.cc/v1/agent",
        "machine_id": app.state.relay.config.machine_id,
        "paired_clients": 0,
        # T799: live codes this machine can hand out (none on a fresh daemon).
        "pairings": 0,
        "source": "default",
        "default_url": True,
    }
    pair = client.post("/api/relay/pair")
    assert pair.status_code == 503
    assert pair.json()["code"] == "relay_offline"


def test_info_and_status_label_the_official_default_relay(workspace, tmp_path) -> None:
    """No config anywhere ⇒ `/api/info` + `status` say `default` + the URL."""

    async def scenario() -> None:
        # Resolve exactly like a stock install: empty environ, fresh home.
        config = RelayConfig.resolve(tmp_path / "home", environ={})
        assert config.enabled is True
        settings = Settings(home=tmp_path / "home", workspace=workspace, e2e="off")
        runtime = MemoryRuntime(workspace=workspace)
        client = RelayClient(
            settings,
            config,
            connect=FakeConnector(),
            backoff=(0.01, 0.02),
            resume_grace=0.05,
            timeout=2.0,
        )
        app = create_app(settings=settings, runtime=runtime, relay=client)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://nini.test",
                headers={"Authorization": f"Bearer {app.state.token}"},
            ) as api:
                status = (await api.get("/api/relay/status")).json()
                info = (await api.get("/api/info")).json()
            assert status["relay_url"] == "wss://relay.flygpt.cc/v1/agent"
            assert status["source"] == "default"
            assert status["default_url"] is True
            assert info["relay"] == status
            assert info["relay"]["enabled"] is True

    asyncio.run(scenario())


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
                "pairings": 0,
                "source": "file",
                "default_url": False,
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
    """Opening a channel greets, replays what this guest may see, and takes rpc.

    T803: the replayed session must be one the **guest** created (a host session
    is out of scope and is deliberately not replayed — see
    `test_open_does_not_replay_the_hosts_sessions`), so the create goes over the
    same channel as the replay it is checked against.
    """

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000001", "peer": "127.0.0.1"})
            await wait_until(lambda: socket.frames(), label="hello")
            frames = socket.frames()
            assert frames[0]["type"] == "server.hello"
            assert frames[0]["seq"] == 0
            socket.push(
                _frame(
                    "ch_000001",
                    {
                        "type": "rpc",
                        "id": "c1",
                        "method": "POST",
                        "path": "/api/sessions",
                        "body": {"title": "before"},
                    },
                )
            )
            await wait_until(
                lambda: any(
                    f.get("type") == "rpc.result" and f.get("id") == "c1" for f in socket.frames()
                ),
                label="rpc.result",
            )
            result = next(f for f in socket.frames() if f.get("id") == "c1")
            assert result["status"] == 201, result
            session_id = result["body"]["id"]
            await wait_until(
                lambda: any(
                    f["type"] == "session.created" and f["data"]["session"]["id"] == session_id
                    for f in socket.frames()
                ),
                label="session.created",
            )
            assert h.relay.paired_clients == 1
            assert list(h.relay.channels) == ["ch_000001"]

    asyncio.run(scenario())


def test_open_does_not_replay_the_hosts_sessions(workspace, tmp_path) -> None:
    """T803: a relayed guest's replay is filtered exactly like its live tail."""

    async def scenario() -> None:
        async with relay_harness(workspace, tmp_path / "home") as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                host_session = (await api.post("/api/sessions", json={"title": "host"})).json()
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000011"})
            await wait_until(lambda: socket.frames(), label="hello")
            await asyncio.sleep(0.15)
            replayed = [f for f in socket.frames() if f["type"] == "session.created"]
            assert all(f["data"]["session"]["id"] != host_session["id"] for f in replayed), replayed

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


def test_a_channel_close_mid_stream_stops_the_rpc_body(workspace, tmp_path, monkeypatch) -> None:
    """T1003: a client that vanishes mid-`files.raw` stops the stream, not ghost-runs it.

    The relay tells the service `{"t":"close",...,"reason":"disconnect"}` when the
    client socket goes away; that cancels the virtual `/ws` session, which must
    propagate through `handle_rpc` -> `call_asgi` into the streaming iterator.
    Before T836's `receive()` fix the stream never sent anyway; the risk is that a
    long-lived in-process body keeps running after the client is gone.
    """
    from nini_service import files as files_mod

    state = {"yielded": 0}

    def slow_stream(self, start: int = 0, length: int | None = None):
        try:
            for index in range(120):
                state["yielded"] = index + 1
                time.sleep(0.02)
                yield b"x" * 8192
        finally:
            state["closed"] = True

    async def scenario() -> None:
        home = tmp_path / "home"
        bucket = home / "echo"
        bucket.mkdir(parents=True)
        (bucket / "slow.bin").write_bytes(b"y" * 4096)
        monkeypatch.setattr(files_mod.RawFile, "stream", slow_stream)
        async with relay_harness(workspace, home) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            await h.runtime.create_session(title="echo", project_marker="echo")
            socket = h.relay._ws
            socket.push({"t": "open", "ch": "ch_000031"})
            await wait_until(lambda: socket.frames(), label="hello")
            channel = h.relay.channels["ch_000031"]
            socket.push(
                _frame(
                    "ch_000031",
                    {
                        "type": "rpc",
                        "id": "raw",
                        "method": "GET",
                        "path": "/api/files/raw?path=slow.bin",
                    },
                )
            )
            await wait_until(lambda: state["yielded"] >= 3, label="stream started", timeout=5)
            socket.push({"t": "close", "ch": "ch_000031", "reason": "disconnect"})
            await wait_until(
                lambda: channel.task is not None and channel.task.done(),
                label="channel task cancelled",
            )
            assert channel.task is not None and channel.task.cancelled()
            stopped_at = state["yielded"]
            await asyncio.sleep(0.25)
            assert state["yielded"] == stopped_at, "backend kept streaming after disconnect"
            assert not any(f.get("id") == "raw" for f in socket.frames())

    asyncio.run(scenario())


def test_python_socks_is_installed_for_system_socks_proxies() -> None:
    """websockets 17 follows system SOCKS proxies and needs python-socks to do it.

    A fresh `uv tool install nini` used to lack it: the relay failed every
    reconnect with `ImportError('connecting through a SOCKS proxy requires
    python-socks')` on a machine with a system proxy. The dependency belongs to
    the wheels that open websockets, not to one local venv.
    """
    import importlib.util

    assert importlib.util.find_spec("python_socks") is not None
