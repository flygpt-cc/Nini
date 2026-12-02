"""Privacy rails: the relay keeps a client address in memory for rate limiting only.

Product decision behind these tests: a client IP is used as a rate-limit key in
process memory and for nothing else — not persisted, not logged (not even
masked in structured logs), not handed to a machine. `NINI_RELAY_SHARE_PEER=1`
is the explicit opt-in for old machines that expect `peer` on the `open` frame.
"""

from __future__ import annotations

import io
import json
import logging

import pytest
from nini_relay.logging_ import (
    ACCESS_LOGGER_NAME,
    MaskClientAddressFilter,
    configure_access_log,
)
from nini_relay.privacy import mask_client_address
from nini_relay.settings import Settings
from relay_helpers import (
    AGENT_URL,
    CLIENT_URL,
    agent,
    bridged,
    expect_denial,
    recv,
    recv_type,
    settle,
)
from starlette.testclient import WebSocketDenialResponse

FAKE_IP = "203.0.113.77"  # TEST-NET-3, can never be a real client
OTHER_IP = "198.51.100.23"
FAKE_HDR = {"x-forwarded-for": FAKE_IP}
OTHER_HDR = {"x-forwarded-for": OTHER_IP}


class Collector(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)

    def blob(self) -> str:
        return json.dumps([record.__dict__ for record in self.records], default=str)


def _collect() -> tuple[Collector, logging.Logger]:
    collector = Collector()
    logger = logging.getLogger("nini.relay")
    logger.addHandler(collector)
    return collector, logger


# -- the `open` frame --------------------------------------------------------


def test_open_frame_carries_no_peer_by_default(client) -> None:
    from relay_helpers import issue_code

    with agent(client) as agent_ws:
        code = issue_code(client)
        with client.websocket_connect(CLIENT_URL.format(code=code)) as client_ws:
            assert recv(client_ws)["t"] == "route"
            opened = recv_type(agent_ws, "open")
            assert "peer" not in opened, opened
            assert set(opened) == {"t", "ch"}, opened


def test_peer_is_only_shared_when_explicitly_enabled(make_client) -> None:
    _app, client = make_client(share_peer=True, trust_proxy=True)
    from relay_helpers import issue_code

    with agent(client) as agent_ws:
        code = issue_code(client)
        with client.websocket_connect(
            CLIENT_URL.format(code=code), headers=FAKE_HDR
        ) as client_ws:
            assert recv(client_ws)["t"] == "route"
            opened = recv_type(agent_ws, "open")
            assert opened["peer"] == FAKE_IP


def test_share_peer_defaults_off_and_reads_the_env(monkeypatch) -> None:
    monkeypatch.delenv("NINI_RELAY_SHARE_PEER", raising=False)
    assert Settings().share_peer is False
    assert Settings.from_env().share_peer is False

    monkeypatch.setenv("NINI_RELAY_SHARE_PEER", "0")
    assert Settings.from_env().share_peer is False

    monkeypatch.setenv("NINI_RELAY_SHARE_PEER", "1")
    assert Settings.from_env().share_peer is True


# -- the registry holds no address ------------------------------------------


def test_neither_agent_nor_channel_stores_a_client_address(relay) -> None:
    app, client = relay
    with bridged(client) as (_agent_ws, _client_ws, ch):
        conn = app.state.registry.get_agent("mac-1")
        assert conn is not None and not hasattr(conn, "ip")
        channel = app.state.registry.get_channel(ch)
        assert channel is not None and not hasattr(channel, "client_ip")
        settle()


# -- structured logs ---------------------------------------------------------


def test_structured_logs_never_contain_a_client_address(make_client) -> None:
    # trust_proxy + a forged header gives us a unique address to hunt for; the
    # rate limit is large enough for the scripted connections below.
    _app, client = make_client(trust_proxy=True, rate_limit_per_min=5)
    collector, logger = _collect()
    try:
        # pairing.rejected (unknown machine)
        denied = client.post("/v1/pairing", json={"machine": "ghost", "key": "k"}, headers=FAKE_HDR)
        assert denied.status_code == 401

        with client.websocket_connect(
            AGENT_URL.format(machine="mac-1", key="k1"), headers=FAKE_HDR
        ) as agent_ws:
            assert recv(agent_ws)["t"] == "ready"

            # client.rejected (bad code)
            with client.websocket_connect(
                "/v1/client?code=000000", headers=FAKE_HDR
            ) as bad_ws:
                assert recv(bad_ws)["code"] == "invalid_code"

            # a full bridge: channel.opened / channel.closed
            code = client.post(
                "/v1/pairing", json={"machine": "mac-1", "key": "k1"}, headers=FAKE_HDR
            ).json()["code"]
            with client.websocket_connect(
                CLIENT_URL.format(code=code), headers=FAKE_HDR
            ) as client_ws:
                assert recv(client_ws)["t"] == "route"
                recv_type(agent_ws, "open")
            settle()

        # conn.rate_limited (the 6th connection from the same address)
        with pytest.raises(WebSocketDenialResponse) as excinfo:
            with client.websocket_connect(
                AGENT_URL.format(machine="mac-2", key="k2"), headers=FAKE_HDR
            ):
                pass
        assert excinfo.value.status_code == 429
        settle()
    finally:
        logger.removeHandler(collector)

    events = {getattr(record, "relay_event", None) for record in collector.records}
    assert {"pairing.rejected", "client.rejected", "channel.opened", "conn.rate_limited"} <= events

    blob = collector.blob()
    assert FAKE_IP not in blob
    assert "203.0.113" not in blob  # not even a network prefix in structured logs
    # ...and the same holds for the real JSON-lines formatter output.
    from nini_relay.logging_ import JsonFormatter

    formatted = "\n".join(JsonFormatter().format(record) for record in collector.records)
    assert FAKE_IP not in formatted
    for record in collector.records:
        fields = getattr(record, "relay_fields", None) or {}
        assert not {"ip", "client", "client_ip", "peer"} & set(fields), fields


# -- rate limiting stays on an in-memory key ---------------------------------


def test_rate_limit_is_still_per_address_in_memory(make_client) -> None:
    app, client = make_client(rate_limit_per_min=1, trust_proxy=True)

    with client.websocket_connect(AGENT_URL.format(machine="a", key="k"), headers=FAKE_HDR):
        pass

    denial = expect_denial(
        client, AGENT_URL.format(machine="b", key="k"), status=429, headers=FAKE_HDR
    )
    assert denial.json()["code"] == "rate_limited"

    # A different address has its own bucket: the limit is per address, not global.
    with client.websocket_connect(AGENT_URL.format(machine="c", key="k"), headers=OTHER_HDR):
        pass

    limiter = app.state.limiter
    assert len(limiter) == 2
    assert limiter.allow(OTHER_IP)[0] is False  # bucket full, still enforced


# -- access log masking ------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "masked"),
    [
        (FAKE_IP, "203.0.113.0/24"),
        (f"{FAKE_IP}:51234", "203.0.113.0/24"),
        ("2001:db8:1234::1", "2001:db8:1234::/48"),
        ("[2001:db8:1234::1]:443", "2001:db8:1234::/48"),
        ("testclient", "<ip>"),
        ("", "<ip>"),
        (None, "<ip>"),
    ],
)
def test_mask_client_address(raw: str | None, masked: str) -> None:
    assert mask_client_address(raw) == masked


def test_access_log_handler_masks_the_client_address() -> None:
    logger = logging.getLogger(ACCESS_LOGGER_NAME)
    saved = (logger.handlers[:], logger.filters[:], logger.level, logger.propagate)
    buffer = io.StringIO()
    try:
        configure_access_log(stream=buffer)
        logger.info(
            '%s - "%s %s HTTP/%s" %d', f"{FAKE_IP}:51234", "GET", "/health", "1.1", 200
        )
    finally:
        logger.handlers[:], logger.filters[:], logger.level, logger.propagate = saved

    out = buffer.getvalue()
    assert "203.0.113.0/24" in out
    assert FAKE_IP not in out
    assert "51234" not in out


def test_access_log_defaults_off_and_masking_is_idempotent() -> None:
    logger = logging.getLogger(ACCESS_LOGGER_NAME)
    saved = (logger.handlers[:], logger.filters[:], logger.level, logger.propagate)
    try:
        configure_access_log(stream=io.StringIO())
        configure_access_log(stream=io.StringIO())
        masks = [f for f in logger.filters if isinstance(f, MaskClientAddressFilter)]
        assert len(masks) == 1
    finally:
        logger.handlers[:], logger.filters[:], logger.level, logger.propagate = saved

    assert Settings().access_log is False
