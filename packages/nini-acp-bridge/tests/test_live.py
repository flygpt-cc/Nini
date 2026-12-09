"""opencode live mirror: discovery, SSE decoding and the event envelope.

Pins the wire format the bridge depends on, so an opencode upgrade that renames
`/api/event`, the registration file or the `data:` framing fails here instead of
silently going dark.
"""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path

from nini_acp_bridge.bridge import _live_session_id
from nini_acp_bridge.live import _events, basic_auth, discover


class _FakeResponse:
    status_code = 200

    def __init__(self, lines: list[str]) -> None:
        self._lines = lines

    async def aiter_lines(self):
        for line in self._lines:
            yield line

    async def aread(self) -> bytes:
        return b""


def _collect(lines: list[str]) -> list[dict]:
    async def run() -> list[dict]:
        return [event async for event in _events(_FakeResponse(lines))]

    return asyncio.run(run())


def test_discovery_reads_the_state_registration(tmp_path: Path) -> None:
    state = tmp_path / "opencode"
    state.mkdir()
    (state / "service.json").write_text(
        json.dumps({"url": "http://127.0.0.1:49374/", "pid": 9105, "password": "secret"}),
        encoding="utf-8",
    )
    service = discover({}, state)
    assert service is not None
    assert service.url == "http://127.0.0.1:49374"  # trailing slash trimmed
    assert service.password == "secret"
    assert service.pid == 9105


def test_discovery_rejects_junk_and_missing_files(tmp_path: Path) -> None:
    state = tmp_path / "opencode"
    state.mkdir()
    assert discover({}, state) is None
    (state / "service.json").write_text("{not json", encoding="utf-8")
    assert discover({}, state) is None
    (state / "service.json").write_text(json.dumps({"url": "ftp://x", "password": "p"}), "utf-8")
    assert discover({}, state) is None
    (state / "service.json").write_text(json.dumps({"url": "http://x"}), "utf-8")
    assert discover({}, state) is None


def test_sse_frames_are_decoded_and_comments_ignored() -> None:
    lines = [
        ": heartbeat",
        'data: {"id":"e1","type":"server.connected","data":{"stream":"s"}}',
        "",
        'data: {"id":"e2","type":"session.text.delta",',
        'data: "data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":0,"delta":"hi"}}',
        "",
        "data: not-json",
        "",
    ]
    events = _collect(lines)
    assert [event["type"] for event in events] == ["server.connected", "session.text.delta"]
    assert events[1]["data"]["delta"] == "hi"


def test_auth_is_the_basic_scheme_opencode_uses() -> None:
    token = basic_auth("secret").removeprefix("Basic ")
    assert base64.b64decode(token).decode() == "opencode:secret"


def test_session_id_comes_from_the_frame_or_the_durable_aggregate() -> None:
    assert _live_session_id({"sessionID": "ses_1"}) == "ses_1"
    assert _live_session_id({"session_id": "ses_2"}) == "ses_2"
    assert _live_session_id({"durable": {"aggregateID": "ses_3"}}) == "ses_3"
    assert _live_session_id({}) is None
