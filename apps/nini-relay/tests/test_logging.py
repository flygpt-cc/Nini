from __future__ import annotations

import json
import logging

from relay_helpers import bridged, close_channel, recv_frame, recv_type, send_frame, settle

SECRET = "SUPER-SECRET-PAYLOAD-7f3a"


class Collector(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.records: list[logging.LogRecord] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(record)

    @property
    def events(self) -> list[str | None]:
        return [getattr(record, "relay_event", None) for record in self.records]

    def blob(self) -> str:
        return json.dumps([record.__dict__ for record in self.records], default=str)


def _collect() -> tuple[Collector, logging.Logger]:
    collector = Collector()
    logger = logging.getLogger("nini.relay")
    logger.addHandler(collector)
    return collector, logger


def test_lifecycle_events_are_structured_and_never_contain_payloads(client) -> None:
    collector, logger = _collect()
    try:
        with bridged(client) as (agent_ws, client_ws, ch):
            send_frame(client_ws, ch, SECRET.encode())
            assert recv_frame(agent_ws)[1] == SECRET.encode()
            close_channel(client_ws)
            assert recv_type(agent_ws, "close")["ch"] == ch
        settle()
    finally:
        logger.removeHandler(collector)

    for event in ("machine.connected", "channel.opened", "channel.closed", "machine.closed"):
        assert event in collector.events, collector.events

    closed = [r for r in collector.records if getattr(r, "relay_event", None) == "channel.closed"]
    assert closed[0].relay_fields["frames_c2m"] == 1
    assert closed[0].relay_fields["frames_m2c"] == 0

    blob = collector.blob()
    assert SECRET not in blob
    assert "payload" not in blob


def test_pairing_events_hash_the_code_instead_of_logging_it(client) -> None:
    from relay_helpers import agent, issue_code

    collector, logger = _collect()
    try:
        with agent(client):
            code = issue_code(client)
        settle()
    finally:
        logger.removeHandler(collector)

    issued = [r for r in collector.records if getattr(r, "relay_event", None) == "pairing.issued"]
    assert len(issued) == 1
    fields = issued[0].relay_fields
    assert "code" not in fields
    assert len(fields["code_hash"]) == 8
    assert code not in json.dumps(fields)
