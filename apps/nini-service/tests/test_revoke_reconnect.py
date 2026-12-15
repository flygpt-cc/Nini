"""T875 — what a revoked code does to an open channel and to a `?ct=` reconnect.

Contract §49.3 used to promise one thing ("`?ct=` 重连不查码") that mixes two
layers. T870 proved the relay half with a real `nini_relay` process: after
`register B` the code is gone from `resolve_code`, and a `?ct=` reconnect is
still **routed**. T875 pins the service half, which ends differently: every new
channel — a `?ct=` reconnect included — runs `§17 server_handshake` against
`PairingStore.digests()`, and a revoked code is not in that list
(`pairing_store.py:800-803`). So the reconnect is refused.

Three layers, one test each (the mapping §49.3 now spells out):

1. **already-open channel** → untouched, keeps answering. The daemon holds no
   close handle for it and never asks the relay to drop it
   (`routes.py:3893-3901`).
2. **reconnect after the channel dropped** → `e2e_failed`, then the bridge is
   dropped. The client must pair again.
3. **"drop it now"** → `POST /api/relay/rotate-key` (§19): the link is torn
   down locally (`rotate_key` → `reconnect()` → `stop()` → `_close_channels`),
   which is why it is the only action that ends everyone.

Why the service cannot special-case a reconnect: the relay's `t:open` frame is
`{"t":"open","ch":…}` and nothing else (`nini_relay/app.py:626`) — no code, no
token, no "this one is a reconnect" flag. The service therefore has exactly one
rule for every channel, which is the whole point of layer 2.

The key material makes the refusal unavoidable rather than accidental: the
client's session key is HKDF over `shared || sha256(canonical_code)`
(`e2e.py:92-95`), and `client_token` is not part of it (TS SDK mirrors this,
`packages/nini-sdk-ts/src/e2e.ts:88-96`). Re-deriving it on a new channel
replays the same digest — the one that just left the allow-list.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx

CODE_A = "AB12C-DE34F"
CODE_B = "ZZ999-11111"


# ------------------------------------------------------------------- helpers
def _digest(code: str) -> str:
    from nini_service.pairing_store import code_sha256

    return code_sha256(code)


async def _api(app: Any) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://nini.test",
        headers={"Authorization": f"Bearer {app.state.token}"},
    )


async def _revoke(b: Any, code: str) -> None:
    async with await _api(b.app) as api:
        entry = b.relay.pairing.entry_for(_digest(code))
        response = await api.delete(f"/api/relay/pairings/{entry.id}")
    assert response.status_code == 200, response.text
    assert response.json()["revoked"] is True, response.text


async def _open_and_fail(b: Any, code: str, ch: str) -> list[dict[str, Any]]:
    """Open `ch` the way the relay does, handshake with `code`, collect plaintext frames."""
    b.open(ch)
    hello = json.loads((await b.wait_payloads(1, ch))[0])
    assert hello["t"] == "e2e.hello", hello
    from test_e2e import E2EClient

    client = E2EClient(code)
    b.push(client.init(hello), ch)
    b.push(client.ready(), ch)
    frames = await b.wait_payloads(2, ch)
    return [json.loads(payload) for payload in frames]


async def _still_serving(b: Any, ch: str) -> bool:
    """A dropped channel answers no further frame: the session task is gone."""
    before = len(b.payloads(ch))
    b.push_bytes(b"{}", ch)
    await asyncio.sleep(0.15)
    return len(b.payloads(ch)) > before


# -------------------------------------------------- 1. the open channel stays
def test_layer1_an_open_channel_keeps_answering_after_its_code_is_revoked(
    workspace: Path, tmp_path: Path
) -> None:
    """Revoking is not kicking: the sealed session already has its key.

    Nothing in the revoke path looks at `relay.channels` — `revoke_code` only
    writes `revoked_at` (`pairing_store.py:797-817`). The channel answers a real
    RPC after the revoke, and no `t:close` is ever sent to the relay for it.
    """
    from test_e2e import bridge

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            b.open("ch_first")
            client, _hello = await b.handshake(CODE_A, "ch_first")
            assert "ch_first" in b.relay.channels

            await _revoke(b, CODE_A)
            assert b.relay.pairing.digests() == [], "the digest left the allow-list"

            answered = await b.rpc(client, "still-here", "GET", "/api/info", ch="ch_first")
            assert answered["status"] == 200, answered
            assert "ch_first" in b.relay.channels, "an open channel is not dropped by a revoke"
            closes = [m for m in b.socket.sent if m.get("t") == "close"]
            assert closes == [], f"the daemon tried to close something: {closes}"

    asyncio.run(scenario())


# ------------------------------------- 2. the reconnect is refused, honestly
def test_layer2_a_ct_reconnect_after_the_revoke_is_refused_with_e2e_failed(
    workspace: Path, tmp_path: Path
) -> None:
    """The reconnect the relay *does* route dies at the service handshake.

    This is the case T870 saw end to end (`?ct=` → `route` → new channel) and
    that the old §49.3 text missed: routing is the relay's decision, and the
    service makes its own. What the client sees, in order:

    * `e2e.hello` (the service starts a handshake, it does not know this is a
      reconnect),
    * `{"t":"error","code":"e2e_failed","message":"client proof does not match
      any live pairing code"}`,
    * then a `t:close` to the relay, which closes the client socket with 1000
      (`nini_relay/app.py:731-745`, `_drop_channel(..., client_close=CLOSE_NORMAL)`).

    Nothing is served: no `server.hello`, no replay, no RPC result. The SDK
    reports this as fatal with 「请重新配对」 (`relay-transport.ts:894-900`).
    """
    from test_e2e import bridge

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            b.open("ch_before")
            await b.handshake(CODE_A, "ch_before")
            await _revoke(b, CODE_A)

            frames = await _open_and_fail(b, CODE_A, "ch_ct")
            refused = frames[1]
            assert refused["t"] == "error", refused
            assert refused["code"] == "e2e_failed", refused
            assert refused["message"] == "client proof does not match any live pairing code"

            # The service asked the relay to drop the bridge; nothing else was served.
            assert {"t": "close", "ch": "ch_ct"} in b.socket.sent, b.socket.sent
            served = [f for f in frames if f.get("t") in {"server.hello", "rpc.result"}]
            assert served == [], f"a refused reconnect was served anyway: {served}"
            assert "ch_ct" not in b.relay.channels, "the refused channel is gone"

    asyncio.run(scenario())


def test_layer2_the_service_applies_one_rule_to_reconnects_and_fresh_connects(
    workspace: Path, tmp_path: Path
) -> None:
    """No `?ct=` branch exists to begin with: `t:open` carries only `{"t","ch"}`.

    The relay tells a reconnect apart from a first contact by resolving the
    client token (`nini_relay/app.py:533-546`); it never forwards that decision
    (`app.py:626`). Hence a revoked + reconnecting channel and a revoked + brand
    new channel fail identically — which is what makes the contract's three
    layers enough, and what turns "the relay does not check the code" into "the
    service does, for every channel".
    """
    from test_e2e import bridge

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            b.open("ch_before")
            await b.handshake(CODE_A, "ch_before")
            await _revoke(b, CODE_A)

            reconnect = (await _open_and_fail(b, CODE_A, "ch_ct"))[1]
            first_contact = (await _open_and_fail(b, CODE_A, "ch_fresh"))[1]
            assert reconnect["t"] == first_contact["t"] == "error"
            assert reconnect["code"] == first_contact["code"] == "e2e_failed"

    asyncio.run(scenario())


def test_layer2_another_live_code_does_not_rescue_a_revoked_one(
    workspace: Path, tmp_path: Path
) -> None:
    """The allow-list is matched **per digest**, not "any live code will do".

    Two clients, two codes; revoke A's. `digests()` still holds B, so the naive
    reading of `e2e.py:255-266` (derive a candidate key per live digest) could
    be mistaken for "A gets in on B's key". It cannot: A's proof is computed
    with A's digest, and B's candidate key produces a different HMAC. A fresh
    channel with B still works, so the refusal is about A and not the daemon.
    """
    from test_e2e import bridge

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE_A, CODE_B)) as (b, _runtime):
            b.open("ch_a")
            await b.handshake(CODE_A, "ch_a")
            await _revoke(b, CODE_A)
            assert len(b.relay.pairing.digests()) == 1, "B is still live"

            refused = (await _open_and_fail(b, CODE_A, "ch_a_again"))[1]
            assert refused["code"] == "e2e_failed", refused

            b.open("ch_b")
            _client_b, _hello = await b.handshake(CODE_B, "ch_b")
            assert "ch_b" in b.relay.channels

    asyncio.run(scenario())


# ----------------------------------------------- 3. the one way to kick anyone
def test_layer3_rotate_key_is_what_drops_every_channel(workspace: Path, tmp_path: Path) -> None:
    """`rotate-key` redials, and redialling closes the channels locally (§19).

    `rotate_key()` → `reconnect()` → `stop()` → `_close_channels("shutdown")`
    (`relay.py:863-894`, `relay.py:575-585`). That is the layer the contract
    must point a client at when it wants a device gone **now**: there is no
    per-channel close endpoint (`grep -n "api/relay" routes.py` lists none).
    """
    from test_e2e import bridge

    def fake_control(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"rotated": True}

    async def scenario() -> None:
        async with bridge(workspace, tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
            b.relay._control_post = fake_control
            b.open("ch_open")
            await b.handshake(CODE_A, "ch_open")
            assert "ch_open" in b.relay.channels

            async with await _api(b.app) as api:
                rotated = await api.post("/api/relay/rotate-key")
            assert rotated.status_code == 200, rotated.text
            assert set(rotated.json()) == {"rotated_at"}
            assert "machine_key" not in rotated.text

            assert b.relay.channels == {}, "rotating redials, and redialling drops channels"
            assert await _still_serving(b, "ch_open") is False

    asyncio.run(scenario())
