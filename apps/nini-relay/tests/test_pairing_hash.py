"""Contract v1.3 §16/§19/§20: hash-only pairing, one-time codes, key rotation, Redis.

Every store-behaviour test runs twice — once on `InMemoryRegistry`, once on
`RedisRegistry` backed by `fakeredis` — so the two backends cannot drift.
"""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from typing import Any

import fakeredis.aioredis
import pytest
from fastapi.testclient import TestClient
from nini_relay.app import create_app
from nini_relay.pairing import (
    CODE_CHARS,
    generate_pairing_code,
    pairing_code_hash,
)
from nini_relay.registry import InMemoryRegistry, RedisRegistry
from nini_relay.settings import Settings
from relay_helpers import (
    AGENT_URL,
    CLIENT_URL,
    HASH_CLIENT_URL,
    agent,
    expect_close,
    expect_error,
    issue_code,
    recv,
    register_code,
    settle,
)

BASE_SETTINGS: dict[str, Any] = {"ping_interval": 3600.0, "pong_timeout": 7200.0}
CT_CLIENT_URL = "/v1/client?ct={token}"


@pytest.fixture(params=["memory", "redis"])
def make_backend_client(request: pytest.FixtureRequest) -> Iterator[Any]:
    """Factory for isolated relays over each backend."""

    def _make(**overrides: Any):
        settings = Settings(**{**BASE_SETTINGS, **overrides})
        if request.param == "redis":
            fake = fakeredis.aioredis.FakeRedis(decode_responses=True)
            registry = RedisRegistry(client=fake, prefix="nini:test:")
        else:
            registry = InMemoryRegistry()
        app = create_app(settings, registry=registry)
        client = TestClient(app)
        client.__enter__()
        return app, client, registry

    clients: list[TestClient] = []
    made: list[Any] = []

    def factory(**overrides: Any):
        bundle = _make(**overrides)
        clients.append(bundle[1])
        made.append(bundle)
        return bundle

    yield factory

    for client in clients:
        client.__exit__(None, None, None)


@pytest.fixture
def backend(make_backend_client) -> Any:
    return make_backend_client()


# --------------------------------------------------------------------- helpers
def _strings_in(obj: Any, seen: set[int] | None = None) -> list[str]:
    """Every string reachable from a registry's state (for the no-plaintext proof)."""
    seen = seen or set()
    if id(obj) in seen:
        return []
    seen.add(id(obj))
    if isinstance(obj, str):
        return [obj]
    if isinstance(obj, dict):
        out: list[str] = []
        for key, value in obj.items():
            out += _strings_in(key, seen) + _strings_in(value, seen)
        return out
    if isinstance(obj, list | tuple | set | frozenset):
        out = []
        for item in obj:
            out += _strings_in(item, seen)
        return out
    if hasattr(obj, "__dict__"):
        out = []
        for value in vars(obj).values():
            out += _strings_in(value, seen)
        return out
    if hasattr(obj, "__dataclass_fields__"):
        out = []
        for name in obj.__dataclass_fields__:
            out += _strings_in(getattr(obj, name), seen)
        return out
    return []


async def _redis_strings(registry: RedisRegistry) -> list[str]:
    keys = await registry.client.keys("*")
    out = list(keys)
    for key in keys:
        kind = await registry.client.type(key)
        if kind == "string":
            out.append(await registry.client.get(key) or "")
        elif kind == "set":
            out += list(await registry.client.smembers(key))
    return out


# --------------------------------------------------------------- registration
def test_register_stores_hash_and_routes_by_hash(backend) -> None:
    _app, client, registry = backend
    code = generate_pairing_code()
    with agent(client):
        digest = register_code(client, code=code)
        assert digest == pairing_code_hash(code)
        assert digest != code and code not in digest

        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
            route = recv(ws)
            assert route["t"] == "route"
            assert route["machine"] == "mac-1"


def test_register_response_has_expiry_and_no_plaintext(backend) -> None:
    """Contract §16: `{expires_at}` only — and the relay applied single_use=true."""
    _app, client, _registry = backend
    code = generate_pairing_code()
    with agent(client):
        response = client.post(
            "/v1/pairing/register",
            json={
                "machine": "mac-1",
                "key": "key-1",
                "code_hash": pairing_code_hash(code),
            },
        )
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"expires_at"}, body
    assert code not in json.dumps(body)


def test_register_defaults_to_single_use(backend) -> None:
    """Omit `single_use` entirely: contract §16 says the relay must assume true."""
    _app, client, _registry = backend
    digest = pairing_code_hash(generate_pairing_code())
    with agent(client):
        response = client.post(
            "/v1/pairing/register",
            json={"machine": "mac-1", "key": "key-1", "code_hash": digest},
        )
        assert response.status_code == 200, response.text
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as first:
            assert recv(first)["t"] == "route"
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as second:
            expect_error(second, "invalid_code")


def test_register_rejects_plaintext_and_malformed_hashes(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        for bad in (generate_pairing_code(), "123456", "!" * 43, "x" * 42, ""):
            response = client.post(
                "/v1/pairing/register",
                json={"machine": "mac-1", "key": "key-1", "code_hash": bad},
            )
            assert response.status_code == 400, (bad, response.text)


def test_register_requires_a_known_machine_and_key(backend) -> None:
    _app, client, _registry = backend
    body = {
        "machine": "ghost",
        "key": "k",
        "code_hash": pairing_code_hash(generate_pairing_code()),
    }
    missing = client.post("/v1/pairing/register", json=body)
    assert missing.status_code == 401
    assert missing.json()["code"] == "machine_not_registered"

    with agent(client, "mac-1", "real"):
        body["machine"] = "mac-1"
        body["key"] = "wrong"
        denied = client.post("/v1/pairing/register", json=body)
    assert denied.status_code == 401
    assert denied.json()["code"] == "invalid_key"


# -------------------------------------------------------------------- single use
def test_single_use_code_is_consumed_by_the_first_client(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        digest = register_code(client)  # default single_use=True
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as first:
            assert recv(first)["t"] == "route"
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as second:
            assert expect_error(second, "invalid_code")["code"] == "invalid_code"
            expect_close(second, 4404)


def test_multi_use_code_routes_every_client_inside_the_ttl(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        digest = register_code(client, single_use=False)
        for _ in range(3):
            with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
                assert recv(ws)["t"] == "route"


def test_expired_code_is_rejected(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        digest = register_code(client, ttl=0.2)
        time.sleep(0.35)
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
            expect_error(ws, "invalid_code")
        assert client.get("/health").json()["machines"] == 1


def test_offline_machine_does_not_consume_the_code(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        digest = register_code(client)
    settle()

    with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
        assert expect_error(ws, "machine_offline")["code"] == "machine_offline"

    with agent(client):
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
            assert recv(ws)["t"] == "route"  # single-use, but never consumed offline


def test_reissuing_replaces_the_previous_code(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        first = register_code(client, single_use=False)
        second = register_code(client, single_use=False)
        assert first != second
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=first)) as ws:
            expect_error(ws, "invalid_code")
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=second)) as ws:
            assert recv(ws)["t"] == "route"


def test_same_hash_for_two_machines_is_a_conflict(backend) -> None:
    _app, client, _registry = backend
    code = generate_pairing_code()
    with agent(client, "mac-1", "k1"), agent(client, "mac-2", "k2"):
        register_code(client, "mac-1", "k1", code=code, single_use=False)
        response = client.post(
            "/v1/pairing/register",
            json={
                "machine": "mac-2",
                "key": "k2",
                "code_hash": pairing_code_hash(code),
            },
        )
    assert response.status_code == 409
    assert response.json()["code"] == "code_taken"


# ----------------------------------------------------------------------- legacy
def test_legacy_code_path_still_works_and_is_single_use(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        code = issue_code(client)  # POST /v1/pairing mints a 6-digit code
        assert len(code) == 6
        with client.websocket_connect(CLIENT_URL.format(code=code)) as ws:
            assert recv(ws)["t"] == "route"
        with client.websocket_connect(CLIENT_URL.format(code=code)) as ws:
            expect_error(ws, "invalid_code")


def test_legacy_code_can_also_be_presented_as_a_hash(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        code = issue_code(client)
        with client.websocket_connect(
            HASH_CLIENT_URL.format(code_hash=pairing_code_hash(code))
        ) as ws:
            assert recv(ws)["t"] == "route"


def test_client_without_code_or_hash_is_rejected(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        with client.websocket_connect("/v1/client") as ws:
            expect_error(ws, "invalid_code")
        with client.websocket_connect("/v1/client?h=not-a-hash") as ws:
            expect_error(ws, "invalid_code")


# --------------------------------------------------------- no plaintext stored
def test_relay_never_stores_a_plaintext_code(backend, caplog: Any) -> None:
    import logging

    caplog.set_level(logging.DEBUG)
    _app, client, registry = backend
    code = generate_pairing_code()
    assert len(code) == CODE_CHARS
    with agent(client):
        register_code(client, code=code, single_use=False)

    if isinstance(registry, RedisRegistry):
        # Use the TestClient's own loop: a fakeredis client is loop-bound.
        stored = client.portal.call(_redis_strings, registry)
    else:
        stored = _strings_in(vars(registry)) + _strings_in(registry._codes)

    assert stored, "the test must actually inspect stored state"
    assert not any(code in value or code.lower() in value.lower() for value in stored), (
        "plaintext pairing code leaked into the registry"
    )
    assert pairing_code_hash(code) in stored  # the hash *is* there
    assert code not in caplog.text, "plaintext pairing code leaked into the logs"
    assert code[:5] not in caplog.text


def test_health_reports_the_backend(backend) -> None:
    _app, client, registry = backend
    body = client.get("/health").json()
    assert body["backend"] == registry.describe()
    assert "capabilities" in body


# --------------------------------------------------------------------- rotation
def test_rotation_invalidates_the_old_key_and_kicks_its_connection(backend) -> None:
    _app, client, _registry = backend
    session = client.websocket_connect(AGENT_URL.format(machine="mac-1", key="k1"))
    old = session.__enter__()
    assert recv(old)["t"] == "ready"
    try:
        response = client.post(
            "/v1/machine/rotate",
            json={"machine": "mac-1", "old_key": "k1", "new_key": "k2"},
        )
        assert response.status_code == 200, response.text
        assert response.json()["rotated"] is True
        expect_close(old, 4409)  # contract §19: old connection is replaced
    finally:
        session.__exit__(None, None, None)

    # the old key is gone immediately: no grace period
    from relay_helpers import expect_denial

    denial = expect_denial(client, AGENT_URL.format(machine="mac-1", key="k1"), status=401)
    assert denial.json()["code"] == "invalid_key"

    with agent(client, "mac-1", "k2"):
        assert client.get("/health").json()["machines"] == 1


def test_rotation_requires_the_old_key(backend) -> None:
    _app, client, _registry = backend
    with agent(client, "mac-1", "k1"):
        denied = client.post(
            "/v1/machine/rotate",
            json={"machine": "mac-1", "old_key": "wrong", "new_key": "k2"},
        )
        assert denied.status_code == 401
        assert denied.json()["code"] == "invalid_key"

        unknown = client.post(
            "/v1/machine/rotate",
            json={"machine": "ghost", "old_key": "k1", "new_key": "k2"},
        )
        assert unknown.status_code == 401
        assert unknown.json()["code"] == "machine_not_registered"


def test_rotation_offline_machine_only_swaps_the_stored_key(backend) -> None:
    _app, client, _registry = backend
    with agent(client, "mac-1", "k1"):
        pass
    settle()
    response = client.post(
        "/v1/machine/rotate",
        json={"machine": "mac-1", "old_key": "k1", "new_key": "k2"},
    )
    assert response.status_code == 200
    with agent(client, "mac-1", "k2"):
        pass


# ------------------------------------------------------- reconnect client_token
def _pair_once(client, *, single_use: bool = True, ttl: float | None = None) -> tuple[str, str]:
    """Connect with a fresh code; returns (code_hash, client_token from `route`)."""
    with agent(client):
        digest = register_code(client, single_use=single_use, ttl=ttl)
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
            route = recv(ws)
            assert route["t"] == "route"
            token = route.get("client_token")
            assert isinstance(token, str) and len(token) >= 32
    settle()
    return digest, token


def test_route_hands_out_a_client_token_and_ct_reconnects(backend) -> None:
    _app, client, _registry = backend
    digest, token = _pair_once(client)

    with agent(client):
        # The single-use code is already consumed...
        with client.websocket_connect(HASH_CLIENT_URL.format(code_hash=digest)) as ws:
            expect_error(ws, "invalid_code")
        # ...but the token still routes, without touching the code.
        with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
            route = recv(ws)
            assert route["t"] == "route"
            assert route["machine"] == "mac-1"
            assert "client_token" not in route, "never echo the credential back"


def test_ct_survives_pairing_code_expiry(backend) -> None:
    _app, client, _registry = backend
    # ttl comfortably longer than the round trip (a loaded machine must not race
    # the code's expiry before the first route mints the token).
    _digest, token = _pair_once(client, ttl=0.5)
    time.sleep(0.6)  # the pairing code is long gone

    with agent(client):
        with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
            assert recv(ws)["t"] == "route"


def test_one_client_token_can_open_several_channels(backend) -> None:
    _app, client, _registry = backend
    _digest, token = _pair_once(client, single_use=False)

    with agent(client):
        channels = set()
        for _ in range(3):
            with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
                route = recv(ws)
                assert route["t"] == "route"
                channels.add(route["ch"])
        assert len(channels) == 3, channels


async def _redis_pttl_ms(registry: RedisRegistry, token_hash: str) -> int:
    return int(await registry.client.pttl(registry._k(f"ct:{token_hash}")))


def test_default_client_token_ttl_is_a_finite_seven_days(make_backend_client, monkeypatch) -> None:
    """T917: the default must cap the token at 7 days (contract §22), not "never"."""
    monkeypatch.delenv("NINI_RELAY_CLIENT_TOKEN_TTL", raising=False)
    expected = 7 * 24 * 3600.0
    assert Settings().client_token_ttl == expected
    assert Settings.from_env().client_token_ttl == expected
    # The explicit opt-out (`<= 0`) still exists for operators who want it.
    assert Settings(client_token_ttl=0).client_token_ttl == 0

    _app, client, registry = make_backend_client()  # no client_token_ttl override
    _digest, token = _pair_once(client)

    from nini_relay.pairing import client_token_hash

    token_hash = client_token_hash(token)
    if isinstance(registry, RedisRegistry):
        ttl_ms = client.portal.call(_redis_pttl_ms, registry, token_hash)
        assert 0.99 * expected * 1000 < ttl_ms <= expected * 1000 + 5000, ttl_ms
    else:
        stored = registry._tokens[token_hash]
        remaining = stored.deadline - time.monotonic()
        assert 0.99 * expected < remaining <= expected, remaining
        assert stored.expires_at is not None


def test_expired_client_token_is_rejected(make_backend_client) -> None:
    _app, client, _registry = make_backend_client(client_token_ttl=0.2)
    _digest, token = _pair_once(client)
    time.sleep(0.35)

    with agent(client):
        with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
            assert expect_error(ws, "invalid_token")["code"] == "invalid_token"
            expect_close(ws, 4405)


def test_rotation_revokes_every_client_token(backend) -> None:
    _app, client, _registry = backend
    _digest, token = _pair_once(client, single_use=False)

    with agent(client, "mac-1", "key-1"):
        rotated = client.post(
            "/v1/machine/rotate",
            json={"machine": "mac-1", "old_key": "key-1", "new_key": "k2"},
        )
        assert rotated.status_code == 200
        with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
            expect_error(ws, "invalid_token")

    with agent(client, "mac-1", "k2"):
        with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
            expect_error(ws, "invalid_token")


def test_token_is_machine_scoped(backend) -> None:
    _app, client, _registry = backend
    _digest, token = _pair_once(client)

    with agent(client, "mac-2", "k2"):
        # mac-1 is offline: the token is valid but its machine is not reachable.
        with client.websocket_connect(CT_CLIENT_URL.format(token=token)) as ws:
            assert expect_error(ws, "machine_offline")["code"] == "machine_offline"


def test_malformed_or_unknown_client_token_is_rejected(backend) -> None:
    _app, client, _registry = backend
    with agent(client):
        for bad in ("!!!", "short", "A" * 43):
            url = "/v1/client?ct=" + bad
            with client.websocket_connect(url) as ws:
                assert expect_error(ws, "invalid_token")["code"] == "invalid_token"


def test_relay_stores_only_the_client_token_hash(backend) -> None:
    _app, client, registry = backend
    _digest, token = _pair_once(client, single_use=False)

    if isinstance(registry, RedisRegistry):
        stored = client.portal.call(_redis_strings, registry)
        assert stored
    else:
        stored = _strings_in(vars(registry))

    from nini_relay.pairing import client_token_hash

    assert client_token_hash(token) in stored
    assert token not in stored, "plaintext client token leaked into the registry"


def test_consume_code_is_atomic_at_the_registry_level(backend) -> None:
    """The store primitive itself must hand the code to exactly one caller."""
    _app, client, registry = backend
    digest = pairing_code_hash(generate_pairing_code())

    async def claim_twice() -> tuple[str | None, str | None, Any]:
        await registry.register_code("mac-1", digest, ttl=30.0, single_use=True)
        first = await registry.consume_code(digest)
        second = await registry.consume_code(digest)
        return first, second, await registry.resolve_code(digest)

    first, second, after = client.portal.call(claim_twice)
    assert first == "mac-1"
    assert second is None, "a single-use code must not be claimable twice"
    assert after is None, "a consumed code is gone, not just marked"
