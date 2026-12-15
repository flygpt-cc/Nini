"""End-to-end encryption of relay channels (contract v1.3 §17).

Every test here drives the *real* `RelayClient` on a fake relay socket, so the
handshake, the sealing of business frames and the refusal path all run in
production code. The client half is written with the same primitives from
`nini_service.e2e`, which is exactly what a browser/phone does with noble.
"""

from __future__ import annotations

import asyncio
import base64
import json
import sqlite3
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from nini_service import e2e as e2e_mod
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.e2e import (
    CLIENT_PROOF,
    SERVER_PROOF,
    b64d,
    b64e,
    code_digest,
    derive_key,
    open_sealed,
    proof,
    seal,
)
from nini_service.guest_policy import CAPABILITIES, policy_path
from nini_service.pairing import generate_pairing_code
from nini_service.pairing_store import (
    PairingStore,
    code_sha256,
    iso_utc,
    pairing_path,
)
from nini_service.relay import RelayClient
from nini_service.runtime_stub import MemoryRuntime

CH = "ch_e2e"
CODE = "ABCDE-FGHJK"  # canonical: ABCDEFGHJK


# --------------------------------------------------------------------- client
class E2EClient:
    """The client half of §17 (mirrors what the SDK does with noble)."""

    def __init__(self, code: str = CODE) -> None:
        self.code = code
        self.private = X25519PrivateKey.generate()
        self.key: bytes | None = None
        self.digest = code_digest(code)

    def public_key(self) -> str:
        raw = self.private.public_key().public_bytes_raw()
        return b64e(raw)

    def init(self, hello: dict[str, Any]) -> dict[str, Any]:
        salt = b64d(hello["salt"])
        peer = X25519PublicKey.from_public_bytes(b64d(hello["pk"]))
        shared = self.private.exchange(peer)
        self.key = derive_key(shared, self.digest, salt)
        return {"t": "e2e.init", "pk": self.public_key()}

    def ready(self, *, key: bytes | None = None) -> dict[str, Any]:
        return {"t": "e2e.ready", "proof": b64e(proof(key or self.key, CLIENT_PROOF))}

    def verify_ok(self, ok: dict[str, Any], *, key: bytes | None = None) -> bool:
        import hmac

        return hmac.compare_digest(proof(key or self.key, SERVER_PROOF), b64d(ok["proof"]))

    def seal_json(self, payload: dict[str, Any], *, aad: str = CH) -> bytes:
        blob = json.dumps(payload).encode()
        return seal(self.key, aad.encode(), blob)

    def open_json(self, blob: bytes, *, aad: str = CH) -> dict[str, Any]:
        return json.loads(open_sealed(self.key, aad.encode(), blob))


# -------------------------------------------------------------------- harness
class Bridge:
    """A machine-side relay socket plus the helpers tests need."""

    def __init__(self, app: Any, client: RelayClient, socket: Any) -> None:
        self.app = app
        self.relay = client
        self.socket = socket

    def open(self, ch: str = CH) -> None:
        self.socket.push({"t": "open", "ch": ch})

    def close_channel(self, ch: str = CH) -> None:
        self.socket.push({"t": "close", "ch": ch, "reason": "test"})

    def payloads(self, ch: str = CH) -> list[bytes]:
        out = []
        for message in self.socket.sent:
            if message.get("t") != "frame" or message.get("ch") != ch:
                continue
            out.append(base64.b64decode(message["payload"]))
        return out

    def push(self, frame: dict[str, Any], ch: str = CH) -> None:
        self.socket.push(_frame(ch, json.dumps(frame).encode()))

    def push_bytes(self, payload: bytes, ch: str = CH) -> None:
        self.socket.push(_frame(ch, payload))

    async def _wait_sent(
        self,
        ready: Any,
        *,
        timeout: float,
        failure: Any,
    ) -> Any:
        """T1184: wait until the socket *sends* a frame the predicate accepts.

        The old `while time.monotonic() < deadline: ...; sleep(0.01)` was a fixed
        3 s window: a loaded runner where the daemon answers in 3.5 s turned it
        red for a reason that had nothing to do with the RPC (the result always
        arrives). `FakeRelayWS.send` now sets `received`; we wake on the product's
        own frame and re-check. `timeout` is only the safety ceiling for a
        genuine never-arrives bug, not a race budget.
        """
        socket = self.socket
        deadline = time.monotonic() + timeout
        while True:
            value = ready()
            if value:
                return value
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(failure())
            event = getattr(socket, "received", None)
            if event is None:  # a socket double without the event: still bounded
                await asyncio.sleep(0.01)
                continue
            event.clear()
            if ready():
                continue
            try:
                await asyncio.wait_for(event.wait(), timeout=remaining)
            except TimeoutError:
                raise AssertionError(failure()) from None

    async def wait_payloads(self, count: int, ch: str = CH, timeout: float = 30.0) -> list[bytes]:
        # `_wait_sent` expects a sync predicate; the payload list is sync.
        return await self._wait_sent(
            lambda: got if len(got := self.payloads(ch)) >= count else None,
            timeout=timeout,
            failure=lambda: f"expected {count} payloads on {ch}, got {len(self.payloads(ch))}",
        )

    async def handshake(self, code: str = CODE, ch: str = CH) -> tuple[E2EClient, dict]:
        hello = json.loads((await self.wait_payloads(1, ch))[0])
        assert hello["t"] == "e2e.hello", hello
        client = E2EClient(code)
        self.push(client.init(hello), ch)
        self.push(client.ready(), ch)
        ok = json.loads((await self.wait_payloads(2, ch))[1])
        assert ok["t"] == "e2e.ok", ok
        assert client.verify_ok(ok), "server proof must verify"
        return client, hello

    def _find_result(self, client: E2EClient, frame_id: str, ch: str) -> dict[str, Any] | None:
        for payload in self.payloads(ch):
            try:
                event = client.open_json(payload, aad=ch)
            except (e2e_mod.E2EFailed, ValueError, TypeError):
                # Handshake/other frames are not ours.
                continue
            if event.get("type") == "rpc.result" and event.get("id") == frame_id:
                return event
        return None

    async def rpc(
        self,
        client: E2EClient,
        frame_id: str,
        method: str,
        path: str,
        body: Any = None,
        *,
        ch: str = CH,
        timeout: float = 30.0,
    ) -> dict[str, Any]:
        request: dict[str, Any] = {"type": "rpc", "id": frame_id, "method": method, "path": path}
        if body is not None:
            request["body"] = body
        self.push_bytes(client.seal_json(request, aad=ch), ch)
        return await self._wait_sent(
            lambda: self._find_result(client, frame_id, ch),
            timeout=timeout,
            failure=lambda: f"no rpc.result for {frame_id}",
        )

    async def wait_closed(self, timeout: float = 3.0) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not self.relay.channels:
                return
            await asyncio.sleep(0.01)
        raise AssertionError(f"channel not closed: {list(self.relay.channels)}")


def _frame(ch: str, payload: bytes) -> dict[str, Any]:
    return {"t": "frame", "ch": ch, "payload": base64.b64encode(payload).decode()}


@asynccontextmanager
async def bridge(
    workspace: Path, home: Path, *, e2e: str = "required", codes: tuple[str, ...] = ()
) -> Any:
    from test_relay import FakeConnector, relay_config

    connector = FakeConnector()
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e=e2e)
    # §43: these tests prove §17 sealing, not the guest policy. A sealed guest
    # starts at the conservative default; allow it here so the transport path is
    # what is measured. `test_guest_policy.py` owns the enforcement assertions.
    allow_path = policy_path(home)
    allow_path.parent.mkdir(parents=True, exist_ok=True)
    allow_path.write_text(
        json.dumps({"default": {cap: "allow" for cap in CAPABILITIES}, "codes": {}}),
        encoding="utf-8",
    )
    runtime = MemoryRuntime(workspace=workspace)
    client = RelayClient(
        settings,
        relay_config(),
        connect=connector,
        backoff=(0.01, 0.02),
        resume_grace=0.05,
        timeout=2.0,
    )
    for code in codes:
        client.remember_code(code)
    app = create_app(settings=settings, runtime=runtime, relay=client)
    async with app.router.lifespan_context(app):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not client.connected:
            await asyncio.sleep(0.01)
        assert client.connected
        yield Bridge(app, client, connector.socket), runtime


def _is_ciphertext(payload: bytes) -> bool:
    """True when the bytes cannot be a plaintext JSON frame (i.e. they are sealed)."""
    if len(payload) < 12 + 16:
        return False
    try:
        text = payload.decode("utf-8")
    except UnicodeDecodeError:
        return True
    return not (text.lstrip().startswith("{") and json.loads(text))


# ----------------------------------------------------------------------- tests
def test_hello_is_the_first_frame_and_is_well_formed(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            hello = json.loads((await b.wait_payloads(1))[0])
            assert set(hello) == {"t", "v", "pk", "salt"}, hello
            assert hello["t"] == "e2e.hello" and hello["v"] == 1
            assert len(b64d(hello["pk"])) == 32
            assert len(b64d(hello["salt"])) == 16
            # Nothing else is served before the handshake: no server.hello, no replay.
            assert len(b.payloads()) == 1, b.payloads()

    asyncio.run(scenario())


def test_handshake_completes_and_the_event_stream_is_ciphertext(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake()
            payloads = await b.wait_payloads(3)
            hello_event = client.open_json(payloads[2])
            assert hello_event["type"] == "server.hello", hello_event
            assert hello_event["data"]["protocol"] == 1
            raw = payloads[2]
            assert _is_ciphertext(raw), "server.hello must not appear in plaintext"
            assert b"server.hello" not in raw
            # The relay only ever saw `e2e.*` control frames in the clear.
            assert [json.loads(payloads[0])["t"], json.loads(payloads[1])["t"]] == [
                "e2e.hello",
                "e2e.ok",
            ]

    asyncio.run(scenario())


def test_rpc_over_the_sealed_channel_creates_a_real_session(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, runtime):
            b.open()
            client, _hello = await b.handshake()
            await b.wait_payloads(3)  # server.hello
            created = await b.rpc(client, "r1", "POST", "/api/sessions", {"title": "sealed"})
            assert created["status"] == 201, created
            session_id = created["body"]["id"]
            assert (await runtime.get_session(session_id)).id == session_id
            # Every frame after `e2e.ok` is sealed, including the rpc.result.
            for payload in b.payloads()[2:]:
                assert _is_ciphertext(payload), payload[:40]
                assert b"rpc.result" not in payload

    asyncio.run(scenario())


def test_a_wrong_client_proof_is_refused(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            hello = json.loads((await b.wait_payloads(1))[0])
            client = E2EClient()
            b.push(client.init(hello))
            wrong = proof(b"\x00" * 32, CLIENT_PROOF)
            b.push({"t": "e2e.ready", "proof": b64e(wrong)})
            error = json.loads((await b.wait_payloads(2))[1])
            assert error["t"] == "error" and error["code"] == "e2e_failed", error
            await b.wait_closed()

    asyncio.run(scenario())


def test_an_unknown_pairing_code_cannot_derive_the_key(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            hello = json.loads((await b.wait_payloads(1))[0])
            stranger = E2EClient(generate_pairing_code())
            b.push(stranger.init(hello))
            b.push(stranger.ready())
            error = json.loads((await b.wait_payloads(2))[1])
            assert error["code"] == "e2e_failed", error
            await b.wait_closed()

    asyncio.run(scenario())


def test_handshake_timeout_closes_the_channel(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(e2e_mod, "HANDSHAKE_TIMEOUT", 0.2)

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            started = time.monotonic()
            b.open()
            error = json.loads((await b.wait_payloads(2))[1])
            assert error == {
                "t": "error",
                "code": "e2e_failed",
                "message": "handshake timed out",
            }, error
            # Backstop only: the monkeypatched 0.2s handshake timeout is already
            # proven by the error frame above. A tight 2s bound flakes when a
            # loaded runner stalls the loop; 10s still catches a hang.
            assert time.monotonic() - started < 10.0
            await b.wait_closed()

    asyncio.run(scenario())


def test_a_plaintext_frame_after_the_handshake_is_refused(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            await b.handshake()
            await b.wait_payloads(3)
            b.push({"type": "rpc", "id": "sneaky", "method": "GET", "path": "/api/sessions"})
            error = json.loads((await b.wait_payloads(4))[3])
            assert error["code"] == "e2e_failed", error
            await b.wait_closed()

    asyncio.run(scenario())


def test_tampered_ciphertext_is_refused(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake()
            await b.wait_payloads(3)
            good = client.seal_json({"type": "ping"})
            tampered = bytearray(good)
            tampered[13] ^= 0x01
            b.push_bytes(bytes(tampered))
            error = json.loads((await b.wait_payloads(4))[3])
            assert error["code"] == "e2e_failed", error
            await b.wait_closed()

    asyncio.run(scenario())


def test_a_payload_sealed_for_another_channel_is_refused(workspace: Path, tmp_path: Path) -> None:
    """aad is the channel id, so a frame lifted from another channel is useless."""

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake()
            await b.wait_payloads(3)
            b.push_bytes(client.seal_json({"type": "ping"}, aad="ch_other"))
            error = json.loads((await b.wait_payloads(4))[3])
            assert error["code"] == "e2e_failed", error
            await b.wait_closed()

    asyncio.run(scenario())


def test_a_payload_shorter_than_nonce_and_tag_is_refused(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE,)) as (b, _runtime):
            b.open()
            await b.handshake()
            await b.wait_payloads(3)
            b.push_bytes(b"short")
            error = json.loads((await b.wait_payloads(4))[3])
            assert error["code"] == "e2e_failed", error
            assert "shorter" in error["message"], error

    asyncio.run(scenario())


def test_e2e_off_serves_plaintext_without_a_hello(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", e2e="off") as (b, _runtime):
            b.open()
            frames = [json.loads(p) for p in await b.wait_payloads(1)]
            assert frames[0]["type"] == "server.hello", frames
            assert all("t" not in frame for frame in frames), frames

    asyncio.run(scenario())


def test_any_registered_code_can_open_the_channel(workspace: Path, tmp_path: Path) -> None:
    """The client never says which code it used; the proof picks the right key."""

    async def scenario() -> None:
        other = generate_pairing_code()
        async with bridge(workspace, tmp_path / "home", codes=(CODE, other)) as (b, _runtime):
            b.open()
            client, _hello = await b.handshake(code=other)
            payloads = await b.wait_payloads(3)
            assert client.open_json(payloads[2])["type"] == "server.hello"

    asyncio.run(scenario())


def test_remembered_codes_are_digests_only(workspace: Path, tmp_path: Path) -> None:
    """The v15 row holds one digest per code, **never the code itself** (T824).

    Storage moved from `~/.nini/pairing.json` into `guest_users.codes`; what must
    not change is that the plaintext code is nowhere on disk and the digest is
    what the KDF gets.
    """

    async def scenario() -> None:
        home = tmp_path / "home"
        async with bridge(workspace, home) as (b, _runtime):
            relay = b.relay
            relay.remember_code(CODE)
            assert code_digest(CODE) in relay.code_digests()
            assert CODE not in repr(relay.pairing.entries())
            for digest in relay.code_digests():
                assert len(digest) == 32

            assert not pairing_path(home).exists(), "the pre-T824 file is not written any more"
            rows = relay.pairing.raw_rows()
            assert len(rows) == 1
            stored = json.loads(rows[0]["codes"])
            assert [item["code_id"] for item in stored] == [code_sha256(CODE)]
            assert stored[0]["machine_id"] == relay.config.machine_id
            assert stored[0]["client_token_hash"] is None
            assert stored[0]["expires_at"] is None
            assert rows[0]["name"] == "未命名"
            assert CODE not in json.dumps([dict(row) for row in rows])

    asyncio.run(scenario())


def test_a_restarted_service_completes_the_handshake_from_the_file(
    workspace: Path, tmp_path: Path
) -> None:
    """§22: a `?ct=` reconnect after a restart still has the KDF digest."""
    home = tmp_path / "home"

    async def first_run() -> None:
        async with bridge(workspace, home) as (b, _runtime):
            b.relay.remember_code(CODE)  # what `nini pair` does

    async def second_run() -> None:
        # A brand-new RelayClient (new process) on the same home, no remember_code.
        async with bridge(workspace, home) as (b, _runtime):
            assert code_digest(CODE) in b.relay.code_digests(), "digest not loaded from disk"
            b.open()
            client, _hello = await b.handshake()
            payloads = await b.wait_payloads(3)
            assert client.open_json(payloads[2])["type"] == "server.hello"

    asyncio.run(first_run())
    asyncio.run(second_run())


def test_an_expired_digest_is_refused_and_kept_as_history(workspace: Path, tmp_path: Path) -> None:
    """An expired code cannot handshake; its row is history, not garbage (T824)."""
    home = tmp_path / "home"
    path = pairing_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                code_sha256(CODE): {
                    "machine_id": "mac-test",  # relay_config() in the harness
                    "client_token_hash": None,
                    "expires_at": iso_utc(1.0),  # 1970 — long expired
                }
            }
        ),
        encoding="utf-8",
    )

    async def scenario() -> None:
        async with bridge(workspace, home) as (b, _runtime):
            assert b.relay.code_digests() == [], "expired digests must not be loaded"
            b.open()
            hello = json.loads((await b.wait_payloads(1))[0])
            client = E2EClient(CODE)
            b.push(client.init(hello))
            b.push(client.ready())
            error = json.loads((await b.wait_payloads(2))[1])
            assert error["code"] == "e2e_failed", error
            await b.wait_closed()

    asyncio.run(scenario())
    # The migration renamed the file aside (evidence, never rewritten) and the
    # expired code stays as a row — `digests()` is what refuses it.
    archived = list(home.glob("pairing.json.migrated.*"))
    assert len(archived) == 1, archived
    store = PairingStore(home / "nini.db", "mac-test", clock=lambda: 1_700_000_000.0 + 10_000)
    try:
        assert store.digests() == []
        assert [entry.code_sha256 for entry in store.codes()] == [code_sha256(CODE)]
    finally:
        store.close()


def test_e2e_off_never_writes_the_pairing_file(workspace: Path, tmp_path: Path) -> None:
    """`NINI_E2E=off` writes nothing and migrates nothing (T824, card item 11)."""
    home = tmp_path / "home"

    async def scenario() -> None:
        async with bridge(workspace, home, e2e="off") as (b, _runtime):
            b.relay.remember_code(CODE)
            assert code_digest(CODE) in b.relay.code_digests(), "kept in memory only"
            assert not pairing_path(home).exists()

    asyncio.run(scenario())
    # The guest *policy* always persists (the host may configure it before the
    # relay is switched on), but a disabled pairing feature writes no code: the
    # roster must be empty and the in-memory digest is gone with the process.
    with sqlite3.connect(home / "nini.db") as conn:
        assert conn.execute("SELECT COUNT(*) FROM guest_users").fetchone()[0] == 0


def test_pairing_store_loads_only_live_entries_of_this_machine(tmp_path: Path) -> None:
    """T824: the legacy file migrates, but only *live + this machine* may pair.

    Four records in, four rows kept as history, **one** live digest: the expired
    one and the one minted for a replaced `machine.json` cannot open a channel,
    and the malformed record is dropped from the import. The file is renamed
    aside, not rewritten — the archive is the migration's evidence.
    """
    now = 1_700_000_000.0
    home = tmp_path / "home"
    path = pairing_path(home)
    path.parent.mkdir(parents=True, exist_ok=True)
    live = code_sha256(CODE)
    expired = code_sha256("ZZZZZ-ZZZZZ")
    foreign = code_sha256("YYYYY-YYYYY")
    path.write_text(
        json.dumps(
            {
                live: {
                    "machine_id": "mac-test",
                    "client_token_hash": None,
                    "expires_at": iso_utc(now + 60),
                },
                expired: {
                    "machine_id": "mac-test",
                    "client_token_hash": None,
                    "expires_at": iso_utc(now - 1),
                },
                foreign: {
                    "machine_id": "some-older-machine",
                    "client_token_hash": "abc",
                    "expires_at": iso_utc(now + 60),
                },
                "not-a-digest": {"machine_id": "mac-test", "expires_at": "nope"},
            }
        ),
        encoding="utf-8",
    )
    original = path.read_text(encoding="utf-8")
    store = PairingStore(home / "nini.db", "mac-test", clock=lambda: now)
    try:
        assert store.load() == 1
        assert store.migrated == {"codes": 3, "users": 3}
        assert [entry.code_sha256 for entry in store.entries()] == [live]
        assert {entry.code_sha256 for entry in store.codes()} == {live, expired, foreign}
        archived = list(home.glob("pairing.json.migrated.*"))
        assert len(archived) == 1, archived
        assert archived[0].read_text(encoding="utf-8") == original, "content is never rewritten"
        assert not path.exists()

        # A code that expires later simply stops being live; its row stays.
        assert PairingStore(home / "nini.db", "mac-test", clock=lambda: now + 120).load() == 0
    finally:
        store.close()


def test_e2e_defaults_to_required_and_env_can_disable_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NINI_E2E", raising=False)
    settings = Settings(home=tmp_path, workspace=tmp_path)
    assert settings.e2e == "required" and settings.e2e_required is True

    monkeypatch.setenv("NINI_E2E", "off")
    off = Settings.from_env(home=tmp_path, workspace=tmp_path)
    assert off.e2e == "off" and off.e2e_required is False

    monkeypatch.setenv("NINI_E2E", "REQUIRED")
    assert Settings.from_env(home=tmp_path, workspace=tmp_path).e2e_required is True

    with pytest.raises(ValueError, match="NINI_E2E"):
        Settings(home=tmp_path, workspace=tmp_path, e2e="maybe")
