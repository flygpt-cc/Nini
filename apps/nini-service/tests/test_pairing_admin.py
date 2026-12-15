"""T799 — pairing administration and the `admin_required` gate (contract §49).

Four things are pinned here, and each one is a sentence in the contract:

1. **The plaintext code appears exactly once** — in the `POST /api/relay/pair`
   body. Not in the database file, not in a log line, not in the relay request
   (only its digest is), not in any later response.
2. **The roster is honest** (§49.2): order, both timestamps, the user behind a
   code, and the one thing it refuses to invent — a device name. Revocation is
   a timestamp, so a revoked row keeps appearing and `revoked_at` comes back.
3. **Revoking is not kicking** (§49.3): a *new* handshake with the revoked code
   fails, an *already open* channel keeps answering. Only `rotate-key` (the one
   relay identity) can end every session at once. Proven on the real §17
   handshake, not by reading the code.
4. **Admission is `is_super_admin(actor)`** (§49.4) and nothing else: a `member`
   gets `403 admin_required` from all six endpoints, an `admin` guest passes,
   and a demotion is visible on the **next call** of a session that is already
   connected (`resolve_actor` re-reads the role per call). The older `host_only`
   refusal still means what it always meant — see the last test.

`admin_required` is new in T799. It is deliberately **not** `host_only`:
`host_only` = the machine owner and nobody else; `admin_required` = the owner
**or** a visitor whose user row carries `role == "admin"`. A client that reads
one cannot assume the other.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
from nini_service.rpc import handle_rpc

CODE_A = "AB12C-DE34F"
CODE_B = "ZZ999-11111"
CODE_C = "Q1W2E-3R4T5"
HOST: dict[str, Any] | None = None


# ------------------------------------------------------------------- helpers
async def _call(
    app: Any,
    method: str,
    path: str,
    body: Any = None,
    actor: dict[str, Any] | None = HOST,
) -> dict[str, Any]:
    """One rpc frame through the **real** stack (`handle_rpc` → ASGI → route)."""
    frame: dict[str, Any] = {"type": "rpc", "id": "r", "method": method, "path": path}
    if body is not None:
        frame["body"] = body
    return json.loads(json.dumps(await handle_rpc(app, frame, actor), default=str))


def _guest_actor(code: str) -> dict[str, Any]:
    return {"kind": "guest", "code_id": _digest(code), "channel": "ch"}


def _digest(code: str) -> str:
    from nini_service.pairing_store import code_sha256

    return code_sha256(code)


def _digest_bytes(digest: str) -> bytes:
    from nini_service.pairing_store import digest_bytes

    return digest_bytes(digest)


def _parse(stamp: str) -> float:
    from nini_service.pairing_store import parse_iso

    return parse_iso(stamp)


def _add_admin(app: Any, code: str, *, name: str = "管理员") -> str:
    """A user with `role=admin` holding `code`; returns the user id."""
    store = app.state.relay.pairing
    user = store.create_user(name=name)
    store.set_role(user.id, "admin")
    store.add_code(user.id, code)
    return user.id


def _add_member(app: Any, code: str, *, name: str = "访客") -> str:
    store = app.state.relay.pairing
    user = store.create_user(name=name)
    store.add_code(user.id, code)
    return user.id


def _http_api(app: Any) -> httpx.AsyncClient:
    """A host HTTP client bound to a **live** app (no second lifespan)."""
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://nini.test",
        headers={"Authorization": f"Bearer {app.state.token}"},
    )


async def _harness(workspace: Path, home: Path, **kwargs: Any) -> Any:
    """`test_relay.relay_harness` — the real `RelayClient` on a fake socket."""
    from test_relay import relay_harness

    return relay_harness(workspace, home, **kwargs)


# ------------------------------------------------------- 1. generating a code
@pytest.mark.asyncio
async def test_pair_answers_id_and_created_at_and_stores_only_a_digest(
    workspace: Path, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """`POST /api/relay/pair` is the only place a plaintext code ever exists."""
    from nini_service.pairing import pairing_code_hash
    from test_relay import wait_until

    calls: list[tuple[str, dict[str, Any]]] = []

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        calls.append((url, payload))
        return 200, {"expires_at": "2026-12-13T05:00:00Z", "single_use": payload["single_use"]}

    async with await _harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            with caplog.at_level(logging.DEBUG):
                response = await api.post("/api/relay/pair")

        assert response.status_code == 200, response.text
        body = response.json()
        canonical = body["code"].replace("-", "")

        # -- the answer: the old fields plus `id` + `created_at` ---------------
        assert set(body) == {
            "code",
            "pairing_id",
            "id",
            "created_at",
            "expires_at",
            "relay_url",
            "machine_id",
            "single_use",
            # T1299: the effective role of the minted code (`member` here).
            "role",
        }, body
        # `id` **is** `base64url(sha256(canonical_code))`: the digest of a code
        # whose plaintext is right next to it, so nothing is leaked here (T866
        # removed it from the roster for exactly that reason; §44.3 has the one
        # documented exemption, T943/T872). `pairing_id` is the stable uuid the
        # roster addresses the same code by (T872).
        assert body["id"] == pairing_code_hash(canonical)
        stored_entry = h.relay.pairing.entry_for(body["id"])
        assert stored_entry is not None and body["pairing_id"] == stored_entry.id
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", body["created_at"])

        # -- the store: a digest, and a `created_at` that matches the answer ---
        stored = h.relay.pairing.codes()
        assert [entry.code_sha256 for entry in stored] == [body["id"]]
        assert stored[0].created_at is not None

        # -- nowhere else -----------------------------------------------------
        # The database file is the daemon's own storage; the code must not be in
        # it, in either spelling (canonical or dashed).
        raw = h.app.state.settings.db_path.read_bytes()
        assert canonical.encode() not in raw, "the plaintext code reached the database"
        assert body["code"].encode() not in raw

        # ... and no log record carries it, at the most verbose level that runs.
        assert canonical not in caplog.text
        assert body["code"] not in caplog.text

        # ... and the relay was told the digest only.
        assert calls, "the relay was never asked to register the code"
        assert canonical not in json.dumps(calls)


@pytest.mark.asyncio
async def test_the_plaintext_never_appears_in_a_later_response(
    workspace: Path, tmp_path: Path
) -> None:
    """Roster, status and info are readable long after pairing — all clean."""
    from test_relay import wait_until

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"expires_at": None, "single_use": payload["single_use"]}

    async with await _harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            paired = (await api.post("/api/relay/pair", json={"ttl": 600})).json()
            canonical = paired["code"].replace("-", "")
            roster = (await api.get("/api/relay/pairings")).text
            status = (await api.get("/api/relay/status")).text
            info = (await api.get("/api/info")).text

        for where, text in (("roster", roster), ("status", status), ("info", info)):
            assert canonical not in text, where
            assert paired["code"] not in text, where
        # T866: the roster names the code by its stable uuid and never by the
        # digest that `POST /api/relay/pair` answered with.
        rows = json.loads(roster)["pairings"]
        entry = h.relay.pairing.entry_for(paired["id"])
        assert [row["pairing_id"] for row in rows] == [entry.id]
        assert paired["id"] not in roster, "the digest must not reach the roster"


@pytest.mark.asyncio
async def test_pair_pairing_id_reconciles_with_the_roster_and_is_the_only_digest_exemption(
    workspace: Path, tmp_path: Path
) -> None:
    """T872/T943: `pairing_id` addresses the minted row; `id` is the §44.3 exemption.

    The pair answer is the **only** endpoint allowed to carry `code_id`
    (`id` == base64url(sha256(canonical_code))) because the plaintext `code` is
    right next to it — no information is added. Every other response stays
    digest-free (T866); the roster row this code becomes is addressed by the
    same uuid `pairing_id` the pair answer returned.
    """
    from test_relay import wait_until

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"expires_at": None, "single_use": payload["single_use"]}

    async with await _harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            paired = (await api.post("/api/relay/pair")).json()
            roster = (await api.get("/api/relay/pairings")).json()
            info = (await api.get("/api/info")).json()
    canonical = paired["code"].replace("-", "")
    assert paired["id"] == _digest(paired["code"])
    assert paired["id"] == __import__(
        "nini_service.pairing", fromlist=["pairing_code_hash"]
    ).pairing_code_hash(canonical)
    rows = roster["pairings"]
    assert [row["pairing_id"] for row in rows] == [paired["pairing_id"]]
    assert paired["id"] not in json.dumps(roster)
    assert paired["id"] not in json.dumps(info)
    assert "id" not in rows[0], "the roster stays addressed by pairing_id only (T866)"


# ------------------------------------------------------------- 2. the roster
def test_the_roster_orders_expiry_and_keeps_revoked_rows_last(app: Any, client: Any) -> None:
    """未撤销按到期升序（永不过期最后），已撤销排其后 (§49.2)."""
    store = app.state.relay.pairing
    user = store.create_user(name="甲")
    soon = store.add_code(user.id, CODE_A, expires_at=time.time() + 60)
    later = store.add_code(user.id, CODE_B, expires_at=time.time() + 3600)
    forever = store.add_code(user.id, CODE_C)
    store.revoke_code(user.id, soon.id)

    response = client.get("/api/relay/pairings")
    assert response.status_code == 200, response.text
    body = response.json()

    # The envelope: relay reachability is a field, never an error status.
    assert set(body) == {
        "enabled",
        "connected",
        "relay_url",
        "machine_id",
        "paired_clients",
        "pairings",
        "capability",
    }, body
    assert body["enabled"] is False, "the shared fixture switches the relay off"
    assert body["connected"] is False
    assert body["machine_id"] == app.state.relay.config.machine_id
    # T799: this daemon never learns the device behind a code, so it says so
    # instead of inventing a name — the flag is how a client knows not to look.
    assert body["capability"] == {"device_names": False}

    rows = body["pairings"]
    assert [row["pairing_id"] for row in rows] == [
        later.id,  # expires in 1 h
        forever.id,  # never expires → last among the live ones
        soon.id,  # revoked → after every live code
    ]
    by_id = {row["pairing_id"]: row for row in rows}
    assert set(by_id[later.id]) == {
        "pairing_id",
        "label",
        "created_at",
        "expires_at",
        "revoked_at",
        "user_id",
        "user_name",
        # T908: non-sensitive corroboration for the revoke confirmation.
        "connected",
        "connections",
        "last_active_at",
    }
    assert by_id[forever.id]["expires_at"] is None
    assert by_id[forever.id]["revoked_at"] is None
    assert by_id[soon.id]["revoked_at"] is not None, "revocation is a timestamp"
    assert by_id[soon.id]["user_id"] == user.id
    assert by_id[soon.id]["user_name"] == "甲"
    assert by_id[later.id]["created_at"].endswith("Z")

    # T866's core judgement. A pairing code carries 50 bits (`pairing.py`), and
    # sha256 is fast enough that a GPU rig walks the whole space in hours, so a
    # digest of a code this daemon issued *is* that code to an attacker. Not one
    # of them may appear anywhere in the answer, under any key name.
    wire = json.dumps(body)
    for code in (CODE_A, CODE_B, CODE_C):
        assert _digest(code) not in wire, f"the roster leaked the digest of {code!r}"
    assert "sha256" not in wire.lower()


@pytest.mark.asyncio
async def test_the_roster_is_200_when_the_relay_is_configured_but_offline(
    workspace: Path, tmp_path: Path
) -> None:
    """`connected=false` is a field too: a client renders "not reachable"."""
    from test_relay import FakeConnector

    connector = FakeConnector(fail_times=1000)
    async with await _harness(
        workspace, tmp_path / "home", connector=connector, allow_all_guest=False
    ) as h:
        await asyncio.sleep(0.05)
        entry = h.relay.pairing.add(CODE_A)
        async with await h.api() as api:
            response = await api.get("/api/relay/pairings")
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["enabled"] is True
        assert body["connected"] is False
        assert [row["pairing_id"] for row in body["pairings"]] == [entry.id]


# --------------------------------------------------------- 3. revoke / rotate
def test_delete_is_idempotent_and_an_unknown_id_is_not_an_error(app: Any, client: Any) -> None:
    store = app.state.relay.pairing
    user = store.create_user(name="甲")
    entry = store.add_code(user.id, CODE_A)
    pairing_id = entry.id

    first = client.delete(f"/api/relay/pairings/{pairing_id}")
    assert first.status_code == 200, first.text
    assert first.json()["revoked"] is True
    revoked_at = first.json()["pairing"]["revoked_at"]
    assert revoked_at is not None
    assert first.json()["pairing"]["pairing_id"] == pairing_id

    second = client.delete(f"/api/relay/pairings/{pairing_id}")
    assert second.status_code == 200
    assert second.json()["revoked"] is True
    assert second.json()["pairing"]["revoked_at"] == revoked_at, "idempotent: same moment"

    absent = "0" * 32  # a well-formed uuid that names nothing
    missing = client.delete(f"/api/relay/pairings/{absent}")
    assert missing.status_code == 200, "an unknown pairing_id is not an error (§49.2)"
    assert missing.json() == {"revoked": False, "pairing_id": absent}

    # A revoked code is out of the handshake allow-list immediately.
    assert store.digests() == []


def test_the_digest_is_not_a_route_key_and_the_old_path_is_a_404(app: Any, client: Any) -> None:
    """T866: the sha256 spelling is gone — no compatibility route, no alias.

    The old path existed for one release and no UI ever shipped against it
    (T800/T801 are still todo), so leaving it would only keep the leak surface.
    A digest is not a uuid, so it can never resolve to a row.
    """
    store = app.state.relay.pairing
    user = store.create_user(name="甲")
    store.add_code(user.id, CODE_A)
    digest = _digest(CODE_A)

    revoked = client.delete(f"/api/relay/pairings/{digest}")
    assert revoked.status_code == 404, revoked.text
    renamed = client.patch(f"/api/relay/pairings/{digest}", json={"label": "乙"})
    assert renamed.status_code == 404, renamed.text

    # ... and the failed calls changed nothing: the code still opens channels.
    assert store.digests() == [_digest_bytes(digest)]
    assert store.entry_for(digest).revoked_at is None


def test_revoke_all_revokes_every_code_and_keeps_the_first_timestamp(app: Any, client: Any) -> None:
    store = app.state.relay.pairing
    user_a = store.create_user(name="甲")
    user_b = store.create_user(name="乙")
    store.add_code(user_a.id, CODE_A)
    store.add_code(user_a.id, CODE_B)
    store.add_code(user_b.id, CODE_C)

    response = client.post("/api/relay/pairings/revoke-all")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["revoked"] == 3
    assert all(row["revoked_at"] for row in body["pairings"])
    assert store.digests() == []

    stamps = {row["pairing_id"]: row["revoked_at"] for row in body["pairings"]}
    # A repeat kills nothing and rewrites no timestamp: revocation is a moment.
    again = client.post("/api/relay/pairings/revoke-all").json()
    assert again == {"revoked": 0, "pairings": []}, again
    assert {entry.id: entry.revoked_at for entry in store.codes()} == {
        pairing_id: _parse(stamp) for pairing_id, stamp in stamps.items()
    }


def test_rotate_key_is_still_the_only_way_to_drop_every_client(
    workspace: Path, tmp_path: Path
) -> None:
    """Rotating is unchanged (T824 relay behaviour); it just gained a gate."""
    from test_relay import wait_until

    def fake_control(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"rotated": True}

    async def scenario() -> None:
        async with await _harness(workspace, tmp_path / "home", control_post=fake_control) as h:
            await wait_until(lambda: h.relay.connected, label="relay ready")
            async with await h.api() as api:
                response = await api.post("/api/relay/rotate-key")
            assert response.status_code == 200, response.text
            assert set(response.json()) == {"rotated_at"}
            assert "machine_key" not in response.text

    asyncio.run(scenario())


# ------------------------------------------- 4. revoking is not kicking (§49.3)
@pytest.mark.asyncio
async def test_a_revoked_code_cannot_open_a_new_channel_but_does_not_kill_an_open_one(
    workspace: Path, tmp_path: Path
) -> None:
    """The real §17 handshake: revocation subtracts from the allow-list.

    An open channel is sealed with a key derived at handshake time and carries a
    relay-minted token; this daemon has no handle to close it, and it does not
    try. That is why the contract's "撤销后不会被踢" is a statement about the
    design, not a promise the code could break by accident.
    """
    from test_e2e import E2EClient, bridge

    async with bridge(workspace, tmp_path / "home", codes=(CODE_A,)) as (b, _runtime):
        b.open()
        client, _hello = await b.handshake(CODE_A)
        assert b.relay.channels, "the channel is open"

        async with _http_api(b.app) as api:
            entry = b.relay.pairing.entry_for(_digest(CODE_A))
            revoked = await api.delete(f"/api/relay/pairings/{entry.id}")
        assert revoked.status_code == 200, revoked.text
        assert revoked.json()["revoked"] is True
        assert b.relay.pairing.digests() == [], "the digest left the allow-list"

        # (a) the already-open channel still answers.
        still = await b.rpc(client, "still-here", "GET", "/api/info")
        assert still["status"] == 200, still
        assert b.relay.channels, "an open channel is not dropped by a revoke"

        # (b) a new channel with the revoked code is refused by the handshake.
        b.open("ch_again")
        hello = json.loads((await b.wait_payloads(1, "ch_again"))[0])
        assert hello["t"] == "e2e.hello"
        late = E2EClient(CODE_A)
        b.push(late.init(hello), "ch_again")
        b.push(late.ready(), "ch_again")
        frames = await b.wait_payloads(2, "ch_again")
        refused = json.loads(frames[1])
        assert refused["t"] == "error" and refused["code"] == "e2e_failed", refused


# ------------------------------------------------- 5. the super-admin gate
@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("POST", "/api/relay/pair", None),
        ("GET", "/api/relay/pairings", None),
        ("DELETE", "/api/relay/pairings/" + "0" * 32, None),
        # T867: renaming is administration too — a member must be refused here
        # *before* the path is looked up, so an unknown id still answers 403.
        ("PATCH", "/api/relay/pairings/" + "0" * 32, {"label": "x"}),
        ("POST", "/api/relay/pairings/revoke-all", None),
        ("POST", "/api/relay/rotate-key", None),
    ],
)
@pytest.mark.asyncio
async def test_a_member_guest_is_refused_with_admin_required(
    workspace: Path, tmp_path: Path, method: str, path: str, body: Any
) -> None:
    """`member` → `403 admin_required` on **every** pairing endpoint (§49.4).

    The shipped policy default denies `pairing.manage`, so this also pins the
    order: the role gate answers first, or the client would get `guest_forbidden`
    and never learn that "an admin could do this".
    """

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        raise AssertionError("a refused request must not reach the relay")

    async with await _harness(
        workspace,
        tmp_path / "home",
        pairing_post=fake_post,
        policy=None,
        allow_all_guest=False,
    ) as h:
        _add_member(h.app, CODE_A)
        answer = await _call(h.app, method, path, body, actor=_guest_actor(CODE_A))

    assert answer["status"] == 403, answer
    assert answer["body"]["code"] == "admin_required", answer
    assert answer["body"]["reason"] == "admin_required", answer


@pytest.mark.asyncio
async def test_a_member_that_may_pair_cannot_rename_someone_elses_code(
    workspace: Path, tmp_path: Path
) -> None:
    """T867: `pairing.manage` admits the *capability*, not the *identity*.

    A member can be handed `pairing.manage` (the bit `/api/relay/*` maps to), and
    that is enough to reach the route. But `label` is the only human-readable name
    for *who* a code is (`device_names: false`, §49.3.4), so relabelling somebody
    else's code is identity tampering, not a rename: it makes guest A's code read
    as guest B, and every later audit or revocation looks at the wrong person.
    The super-admin gate is the only thing between the two — and a refused call
    must leave the row byte-for-byte as it was.
    """
    from nini_service.guest_policy import ALLOW, CAPABILITIES, DENY

    policy = {
        "default": {cap: DENY for cap in CAPABILITIES},
        "codes": {_digest(CODE_A): {"pairing.manage": ALLOW}},
    }
    async with await _harness(
        workspace, tmp_path / "home", policy=policy, allow_all_guest=False
    ) as h:
        store = h.app.state.relay.pairing
        _add_member(h.app, CODE_A)
        other = store.create_user(name="乙")
        target = store.add_code(other.id, CODE_B)
        store.set_label(target.id, "访客 B")
        assert store.by_id(target.id).label == "访客 B"

        answer = await _call(
            h.app,
            "PATCH",
            f"/api/relay/pairings/{target.id}",
            {"label": "访客 A"},
            actor=_guest_actor(CODE_A),
        )

        assert answer["status"] == 403, answer
        assert answer["body"]["code"] == "admin_required", answer
        assert answer["body"]["reason"] == "admin_required", answer
        # A refused rename changed nothing: the row still names guest 乙.
        assert store.by_id(target.id).label == "访客 B"


@pytest.mark.asyncio
async def test_an_admin_renaming_an_unknown_pairing_is_a_404(
    workspace: Path, tmp_path: Path
) -> None:
    """The gate admits the caller; an unknown `pairing_id` is still `404` (§49.2)."""
    async with await _harness(
        workspace, tmp_path / "home", policy=None, allow_all_guest=False
    ) as h:
        _add_admin(h.app, CODE_A)
        absent = "0" * 32
        answer = await _call(
            h.app,
            "PATCH",
            f"/api/relay/pairings/{absent}",
            {"label": "谁"},
            actor=_guest_actor(CODE_A),
        )
    assert answer["status"] == 404, answer


def test_every_relay_route_is_in_the_admin_gate_or_explicitly_not() -> None:
    """T867's real judgement: no `/api/relay/*` method may be missed.

    This is a **table check against the router itself**, not a hand-written
    list: every route the app actually serves is enumerated, and each one must
    say where it lives. `GET /api/relay/status` is the one deliberate omission
    (reachability + a count, no code material — it stays a `pairing.manage`
    capability read); everything else admits on role alone. If somebody adds a
    `/api/relay/*` route later and forgets the table, this fails instead of a
    member slipping through.
    """
    from nini_service.guest_policy import is_admin_only, required_capabilities
    from nini_service.routes import router

    concrete = {
        "pairing_id": "0" * 32,
        "ch": "ch_000001",
    }
    seen: set[tuple[str, str]] = set()
    for route in router.routes:
        path = getattr(route, "path", "")
        if not path.startswith("/api/relay"):
            continue
        for verb in sorted(getattr(route, "methods", set())):
            sample = path
            for name, value in concrete.items():
                sample = sample.replace("{" + name + "}", value)
            seen.add((verb, sample))
            if (verb, path) == ("GET", "/api/relay/status"):
                assert not is_admin_only(verb, sample), "status stays a capability read"
                assert required_capabilities(verb, sample) == ("pairing.manage",)
            else:
                assert is_admin_only(verb, sample), f"{verb} {path} escaped the gate"

    # The pairing + channel endpoints the contract names must all be present,
    # so the router cannot silently lose one and make this test vacuously pass.
    assert seen == {
        ("POST", "/api/relay/pair"),
        ("POST", "/api/relay/rotate-key"),
        ("GET", "/api/relay/status"),
        ("GET", "/api/relay/pairings"),
        ("PATCH", "/api/relay/pairings/" + "0" * 32),
        ("DELETE", "/api/relay/pairings/" + "0" * 32),
        ("POST", "/api/relay/pairings/revoke-all"),
        # T1247 appendix-1: presence list + single-channel close.
        ("GET", "/api/relay/channels"),
        ("POST", "/api/relay/channels/ch_000001/close"),
    }, seen

    # Reverse direction: every rule in the gate table must name a route that is
    # actually served. A stale or mistyped regex would otherwise sit in the
    # table forever, looking like protection while matching nothing. T1301 added
    # non-relay super-admin rules, so the served set is the relay rows plus the
    # live service / import / identity routes.
    from nini_service.guest_policy import ADMIN_ONLY_RULES

    all_seen = set(seen) | {
        ("POST", "/api/service/restart"),
        ("POST", "/api/import/opencode"),
        ("GET", "/api/import/opencode/status"),
        ("GET", "/api/identity"),
        ("PUT", "/api/identity"),
        ("DELETE", "/api/identity"),
    }
    for methods, pattern in ADMIN_ONLY_RULES:
        assert any(verb in methods and pattern.fullmatch(sample) for verb, sample in all_seen), (
            f"stale admin rule: {sorted(methods)} {pattern.pattern}"
        )


@pytest.mark.asyncio
async def test_an_admin_guest_passes_every_pairing_endpoint(
    workspace: Path, tmp_path: Path
) -> None:
    """`role=admin` is the whole admission rule — no extra capability bit."""

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"expires_at": None, "single_use": payload["single_use"]}

    def fake_control(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"rotated": True}

    async with await _harness(
        workspace,
        tmp_path / "home",
        pairing_post=fake_post,
        control_post=fake_control,
        policy=None,
        allow_all_guest=False,
    ) as h:
        from test_relay import wait_until

        await wait_until(lambda: h.relay.connected, label="relay ready")
        _add_admin(h.app, CODE_A)
        actor = _guest_actor(CODE_A)

        paired = await _call(h.app, "POST", "/api/relay/pair", actor=actor)
        assert paired["status"] == 200, paired
        minted = h.app.state.relay.pairing.entry_for(paired["body"]["id"])
        assert minted is not None
        admitted = h.app.state.relay.pairing.entry_for(_digest(CODE_A))
        assert admitted is not None

        roster = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert roster["status"] == 200, roster
        assert {row["pairing_id"] for row in roster["body"]["pairings"]} == {
            minted.id,
            admitted.id,  # the code the admin is holding
        }
        # T866: the digest of a freshly minted code is in no row.
        assert paired["body"]["id"] not in json.dumps(roster["body"])

        # T867: an admin renames as well — the gate decides *who*, not *what*.
        renamed = await _call(
            h.app,
            "PATCH",
            f"/api/relay/pairings/{minted.id}",
            {"label": "工作站"},
            actor=actor,
        )
        assert renamed["status"] == 200, renamed
        assert renamed["body"]["pairing"]["label"] == "工作站", renamed

        revoked = await _call(h.app, "DELETE", f"/api/relay/pairings/{minted.id}", actor=actor)
        assert revoked["status"] == 200 and revoked["body"]["revoked"] is True, revoked

        again = await _call(h.app, "POST", "/api/relay/pair", actor=actor)
        assert again["status"] == 200, again

        rotated = await _call(h.app, "POST", "/api/relay/rotate-key", actor=actor)
        assert rotated["status"] == 200, rotated

        # Revoke-all is last on purpose: it kills the admin's own code too, so
        # every later call would be `admin_required` for a legitimate reason.
        all_gone = await _call(h.app, "POST", "/api/relay/pairings/revoke-all", actor=actor)
        assert all_gone["status"] == 200, all_gone
        # The admin's own code and the freshly minted one; the revoked one is not
        # killed twice (it kept its timestamp).
        assert all_gone["body"]["revoked"] == 2, all_gone
        assert h.app.state.relay.pairing.digests() == []


@pytest.mark.asyncio
async def test_a_demoted_admin_loses_pairing_admin_on_the_next_call(
    workspace: Path, tmp_path: Path
) -> None:
    """降级立刻生效: same actor dict, same channel, no reconnect (§49.4).

    `handle_rpc` calls `resolve_actor` on **every** frame, and the route resolves
    again for the REST door, so a cached role cannot survive a demotion.
    """
    async with await _harness(
        workspace, tmp_path / "home", policy=None, allow_all_guest=False
    ) as h:
        admin_id = _add_admin(h.app, CODE_A)
        _add_admin(h.app, CODE_B, name="另一个管理员")  # the last admin cannot be demoted
        actor = _guest_actor(CODE_A)

        before = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert before["status"] == 200, before

        h.app.state.relay.pairing.set_role(admin_id, "member")

        after = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert after["status"] == 403, after
        assert after["body"]["code"] == "admin_required", after

        # ... and a promotion is just as immediate, so the rule is symmetric.
        h.app.state.relay.pairing.set_role(admin_id, "admin")
        promoted = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert promoted["status"] == 200, promoted


@pytest.mark.asyncio
async def test_admin_required_is_not_host_only(workspace: Path, tmp_path: Path) -> None:
    """The two codes stay distinct: an admin passes §49 but not the policy API.

    `/api/policy/**` is `host_only` by path (§43.9.5): no role widens it, because
    a guest who could edit its own bits would escalate in one request. §49 is
    `admin_required`: the user row's role decides. If these ever collapse into
    one code, a client cannot tell "ask your host for admin" from "this endpoint
    is never available to you" — and the pairing UI would render wrong.
    """
    async with await _harness(
        workspace, tmp_path / "home", policy=None, allow_all_guest=False
    ) as h:
        _add_admin(h.app, CODE_A)
        actor = _guest_actor(CODE_A)

        pairing = await _call(h.app, "GET", "/api/relay/pairings", actor=actor)
        assert pairing["status"] == 200, pairing

        policy = await _call(h.app, "GET", "/api/policy/guest", actor=actor)
        assert policy["status"] == 403, policy
        assert policy["body"]["code"] == "guest_forbidden", policy
        assert policy["body"]["reason"] == "host_only", policy


# ------------------------------------------------------------ 6. the wire bits
@pytest.mark.asyncio
async def test_info_advertises_relay_pairings_and_the_guest_sees_it_too(
    workspace: Path, tmp_path: Path
) -> None:
    """`relay.pairings` is a *daemon* bit: without it a client renders nothing."""
    async with await _harness(
        workspace, tmp_path / "home", policy=None, allow_all_guest=False
    ) as h:
        _add_admin(h.app, CODE_A)
        host = await _call(h.app, "GET", "/api/info")
        guest = await _call(h.app, "GET", "/api/info", actor=_guest_actor(CODE_A))

    for answer in (host, guest):
        assert answer["status"] == 200, answer
        assert "relay.pairings" in answer["body"]["capabilities"], answer["body"]["capabilities"]
    assert host["body"]["actor_role"] == "host"
    assert guest["body"]["actor_role"] == "admin"


@pytest.mark.asyncio
async def test_status_counts_live_codes_not_history(workspace: Path, tmp_path: Path) -> None:
    """`status.pairings` is "how many codes work now", revoked ones excluded."""
    from test_relay import wait_until

    def fake_post(url: str, payload: dict[str, Any], timeout: float) -> tuple[int, Any]:
        return 200, {"expires_at": None, "single_use": payload["single_use"]}

    async with await _harness(workspace, tmp_path / "home", pairing_post=fake_post) as h:
        await wait_until(lambda: h.relay.connected, label="relay ready")
        async with await h.api() as api:
            assert (await api.get("/api/relay/status")).json()["pairings"] == 0
            first = (await api.post("/api/relay/pair")).json()
            assert (await api.get("/api/relay/status")).json()["pairings"] == 1
            minted = h.relay.pairing.entry_for(first["id"])
            await api.delete(f"/api/relay/pairings/{minted.id}")
            assert (await api.get("/api/relay/status")).json()["pairings"] == 0, (
                "a revoked code is history, not a pairing"
            )
