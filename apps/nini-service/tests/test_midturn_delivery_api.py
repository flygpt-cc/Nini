"""HTTP surface for contract §36 / ADR-0007 (mid-turn delivery, phase 2).

What phase 2 owns is **classification**: `delivery` in the body, one status per
returned shape, and the `prompt.steer` capability bit. The semantics of *how* a
steer lands or how break retires a turn belong to the runtime (phase 1a/1c), so
the cases here assert the seam instead of re-testing core:

* old clients — a body without `delivery` must behave exactly as before;
* `steer` on a live turn → 200 `delivered:steer` (+ `accepted`), on idle → 200
  `delivered:turn` and **no** `steer_of` (design §10 "idle 上的 steer 不悬空");
* `queue` → 202 with the §28 receipt;
* `break` exit A (retired) → 200, exit B (still running) → 202 head-of-queue —
  exit B needs core's `BREAK_ABORT_WAIT_S = 10 s`, so it is driven by a double
  that returns the exact dict `nini_core.runtime._break_turn` returns;
* the bit is advertised only when the runtime really serves `delivery`, and
  `NINI_STEER=off` removes it again.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
import websockets
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def _text_of(message: dict[str, Any]) -> str:
    """Message rows carry their text in `parts` (no flat `text` field)."""
    return "".join(
        part.get("text") or "" for part in message.get("parts") or [] if part.get("type") == "text"
    )


def _event_data(events: list, kind: str) -> list[dict]:
    result = []
    for event in events:
        data = getattr(event, "data", None)
        if data is None and isinstance(event, dict):
            data = event.get("data")
        type_ = getattr(event, "type", None) or (
            event.get("type") if isinstance(event, dict) else None
        )
        if type_ == kind:
            result.append(data or {})
    return result


@pytest.fixture
def steer_live(workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Real core runtime (so the seam is exercised) with steer explicitly on."""
    core_api = pytest.importorskip("nini_core.api")
    monkeypatch.delenv("NINI_STEER", raising=False)
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


def _slow_turn(server: LiveServer, *, delay: float = 0.05) -> str:
    """Pin the echo provider so a turn stays live for the whole scenario."""
    provider = server.app.state.runtime.provider
    provider.delay = delay
    provider.chunk_size = 1
    return f"hold the turn open {server.token} " * 20


class ScriptedDeliveryRuntime(MemoryRuntime):
    """`MemoryRuntime` whose `prompt` replays core's §36 receipt shapes.

    Only the *shape* is faked: exit B of `_break_turn` waits 10 s for the old
    turn, which a unit test must not spend. Every payload below is copied from
    `nini_core.runtime` (`_steer_prompt`, `_break_turn`, `_enqueue_prompt`), so
    the route is asked exactly what a real engine would answer.
    """

    kind = "stub"
    steer_enabled = True

    def __init__(self, workspace: str | Path, **kwargs: Any) -> None:
        super().__init__(workspace, **kwargs)
        self.calls: list[dict[str, Any]] = []
        self.script: dict[str, Any] = {}

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
        *,
        client_request_id: str | None = None,
        queue: bool = False,
        priority: bool = False,
        delivery: str | None = None,
    ) -> Any:
        await self.get_session(session_id)  # LookupError → 404, like core
        mode = delivery if delivery is not None else ("queue" if queue else "turn")
        self.calls.append(
            {
                "session": session_id,
                "text": text,
                "queue": queue,
                "priority": priority,
                "delivery": delivery,
                "client_request_id": client_request_id,
            }
        )
        return self.script[mode]


def _client_for(workspace: Path, home: Path, runtime: Any) -> TestClient:
    app = create_app(settings=Settings(home=home, workspace=workspace, e2e="off"), runtime=runtime)
    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    return client


# ------------------------------------------------------------------ 1) old clients
def test_old_client_busy_behaviour_is_byte_identical(steer_live) -> None:
    """No `delivery` ⇒ today's contract: 409 without `queue`, 202 with it."""
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "legacy"})).json()["id"]
            first = await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})
            assert first.status_code == 200, first.text

            busy = await api.post(f"/api/sessions/{sid}/prompt", json={"text": "again"})
            assert busy.status_code == 409, busy.text
            assert busy.json()["code"] == "session_busy"

            queued = await api.post(
                f"/api/sessions/{sid}/prompt", json={"text": "again", "queue": True}
            )
            assert queued.status_code == 202, queued.text
            receipt = queued.json()
            assert receipt["queued"] is True
            assert receipt["message_id"] is None
            assert receipt["position"] == 1
            assert receipt["queue_id"].startswith("q_")
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


# ------------------------------------------------------------------ 2) steer, live turn
def test_steer_on_live_turn_answers_200_accepted(steer_live) -> None:
    """`delivered:"steer"` + `delivery_state:"accepted"`; the row carries `steer_of`."""
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "steer"})).json()["id"]
            opener = (await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})).json()

            steer = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "actually, change the plan", "delivery": "steer"},
            )
            assert steer.status_code == 200, steer.text
            body = steer.json()
            assert body["delivered"] == "steer"
            assert body["delivery_state"] == "accepted"
            # §36.5: `turn_id` is the opening user message of the live turn
            # (`msg_…`), not a `turn_…` id and not the steer's own message.
            assert body["turn_id"].startswith("msg_")
            assert body["turn_id"] == opener["message_id"]
            assert body["turn_id"] != body["message_id"]
            assert body["message_id"].startswith("msg_")
            # `delivered:"steer"` never pretends "already injected": no `step`,
            # no `consumed` in the receipt (§5).
            assert "step" not in body

            # `Agent.steer_states()` is the documented read model for tests, and
            # `steer_of` must point at the *live* turn (never None, §6.4 rule 7).
            states = server.app.state.runtime.agent.steer_states(sid)
            assert states[body["message_id"]] in {"pending", "inflight", "consumed", "queued"}
            messages = (await api.get(f"/api/sessions/{sid}/messages?limit=50")).json()["items"]
            assert any(m["id"] == body["message_id"] for m in messages)
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


# ------------------------------------------------------------------ 3) steer, idle
def test_steer_on_idle_session_runs_an_ordinary_turn(steer_live) -> None:
    """Design §10 "idle 上的 steer 不悬空": 200 `delivered:"turn"`, no steer box entry."""
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            sid = (await api.post("/api/sessions", json={"title": "idle"})).json()["id"]
            response = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "nothing is running", "delivery": "steer"},
            )
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["delivered"] == "turn"
            assert body["turn_id"] == body["message_id"]
            assert "delivery_state" not in body
            # No dangling steer: the message is an ordinary turn, so nothing was
            # registered in the steer box (`steer_of=None` is unrepresentable).
            assert server.app.state.runtime.agent.steer_states(sid) == {}

    asyncio.run(scenario())

    asyncio.run(scenario())


# ------------------------------------------------------------------ 4) queue
def test_delivery_queue_answers_202_receipt(steer_live) -> None:
    """`delivery:"queue"` is §28 with a new spelling: 202 + `queue_id`/`position`."""
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "queue"})).json()["id"]
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})

            response = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "afterwards", "delivery": "queue"},
            )
            assert response.status_code == 202, response.text
            body = response.json()
            assert body["queued"] is True
            assert body["message_id"] is None
            assert body["position"] == 1
            assert body["queue_id"].startswith("q_")
            assert "delivered" not in body
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


# ------------------------------------------------------------------ 5) break, exit A
def test_break_retired_turn_answers_200(steer_live) -> None:
    """Exit A: the old turn retires inside the abort wait → 200, it *is* the next turn."""
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=60
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "break"})).json()["id"]
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})

            response = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "stop, do this instead", "delivery": "break"},
            )
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["aborted"] is True
            assert body["queued_next"] is False
            assert body["kept_partial"] is True
            assert body["message_id"].startswith("msg_")
            assert body["cleared_queue"] == 0

            broken = _event_data(await server.app.state.runtime.replay(0), "turn.broken")
            assert broken and broken[-1]["message_id"] == body["message_id"]
            assert broken[-1]["queued_next"] is False
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


# ------------------------------------------------------------------ 6) break, exit B
def test_break_unretired_turn_answers_202_head_of_queue(workspace: Path, tmp_path: Path) -> None:
    """Exit B: the old turn did not retire → 202, the message sits at position 1."""
    runtime = ScriptedDeliveryRuntime(workspace=workspace)
    runtime.script["break"] = {
        "aborted": True,
        "queued_next": True,
        "message_id": "msg_break",
        "turn_id": None,
        "cleared_queue": 0,
        "kept_partial": True,
        # core 1c reports the head position through `turn.broken`; the pair below
        # is the §5 202 shape, included here so the test proves the route passes
        # unknown keys through instead of whitelisting a field set.
        "queue_id": "q_head",
        "position": 1,
    }
    with _client_for(workspace, tmp_path / "home", runtime) as client:
        sid = client.post("/api/sessions", json={"title": "break-b"}).json()["id"]
        response = client.post(
            f"/api/sessions/{sid}/prompt",
            json={"text": "take over", "delivery": "break"},
        )
        assert response.status_code == 202, response.text
        body = response.json()
        assert body == runtime.script["break"]  # verbatim: nothing added, nothing dropped
        assert body["queued_next"] is True
        assert body["turn_id"] is None
        assert body["kept_partial"] is True
        assert body["position"] == 1
        assert body["queue_id"] == "q_head"
        assert runtime.calls[0]["delivery"] == "break"

        # The shape core 1c actually returns: no `queue_id`/`position` in the body
        # (they travel in `turn.broken`), so the same status must come out of the
        # body the engine really produces — the route adds nothing of its own.
        runtime.script["break"] = {
            "aborted": True,
            "queued_next": True,
            "message_id": "msg_core",
            "turn_id": None,
            "cleared_queue": 0,
            "kept_partial": True,
        }
        other = client.post("/api/sessions", json={"title": "break-b-core"}).json()["id"]
        exact = client.post(
            f"/api/sessions/{other}/prompt", json={"text": "take over", "delivery": "break"}
        )
        assert exact.status_code == 202, exact.text
        assert exact.json() == runtime.script["break"]


# ------------------------------------------------------------------ 7) capability bit
def test_info_advertises_prompt_steer_only_when_supported(
    steer_live, client: TestClient, workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`prompt.steer` on core, gone with `NINI_STEER=off`, never on a runtime without it."""
    # a) real core with the switch on
    with httpx.Client(base_url=steer_live.http, headers=steer_live.headers, timeout=30) as api:
        caps = api.get("/api/info").json()["capabilities"]
    assert "prompt.steer" in caps

    # b) the in-repo stub (demo mode) cannot steer: no bit
    assert "prompt.steer" not in client.get("/api/info").json()["capabilities"]

    # c) real core with `NINI_STEER=off`: the field is still accepted, the bit is not
    core_api = pytest.importorskip("nini_core.api")
    monkeypatch.setenv("NINI_STEER", "off")
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home-off"))
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "off.db", workspace=workspace)
    assert runtime.steer_enabled is False
    with _client_for(workspace, tmp_path / "home-off", runtime) as off_client:
        assert "prompt.steer" not in off_client.get("/api/info").json()["capabilities"]


def test_info_hides_the_bit_for_a_runtime_without_delivery(workspace: Path, tmp_path: Path) -> None:
    """An adapter-style proxy (no `delivery` kwarg) must not promise steer."""

    class NoDeliveryRuntime(ScriptedDeliveryRuntime):
        async def prompt(  # type: ignore[override]
            self,
            session_id: str,
            text: str,
            attachments: list[dict[str, Any]] | None = None,
            *,
            client_request_id: str | None = None,
            queue: bool = False,
        ) -> Any:
            return await super().prompt(
                session_id,
                text,
                attachments,
                client_request_id=client_request_id,
                queue=queue,
            )

    runtime = NoDeliveryRuntime(workspace=workspace)
    with _client_for(workspace, tmp_path / "home", runtime) as proxy:
        assert "prompt.steer" not in proxy.get("/api/info").json()["capabilities"]
        sid = proxy.post("/api/sessions", json={"title": "proxy"}).json()["id"]
        # …and a steer request degrades to §28 `queue` instead of a 409 or a lie.
        runtime.script["queue"] = {
            "queued": True,
            "queue_id": "q_1",
            "position": 1,
            "message_id": None,
        }
        response = proxy.post(
            f"/api/sessions/{sid}/prompt", json={"text": "hi", "delivery": "steer"}
        )
        assert response.status_code == 202, response.text
        assert runtime.calls[0]["delivery"] is None and runtime.calls[0]["queue"] is True


# ------------------------------------------------------------------ 8) bad value
def test_unknown_delivery_is_422_before_any_side_effect(client: TestClient) -> None:
    """Pydantic rejects the enum value: no message row, no turn, no queue item."""
    sid = client.post("/api/sessions", json={"title": "bad"}).json()["id"]
    response = client.post(f"/api/sessions/{sid}/prompt", json={"text": "hi", "delivery": "later"})
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "validation_error"
    assert client.get(f"/api/sessions/{sid}/messages").json()["items"] == []
    detail = client.get(f"/api/sessions/{sid}").json()
    assert detail["queue_len"] == 0
    assert detail["status"] == "idle"


# ------------------------------------------------------------------ 9) idempotency
def test_steer_replay_with_same_client_request_id_is_idempotent(steer_live) -> None:
    """Design §6.1: `delivery` must not bypass the prompt key — same key, same row.

    The runtime claims `client_request_id` *before* `Agent.submit_steer` writes,
    so a replay of a steer answers with the first `message_id`, adds no second
    user row, registers no second steer box entry, and publishes nothing.
    """
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "steer-idem"})).json()["id"]
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})
            payload = {
                "text": "one steer only",
                "delivery": "steer",
                "client_request_id": "steer-key-1",
            }
            first = await api.post(f"/api/sessions/{sid}/prompt", json=payload)
            second = await api.post(f"/api/sessions/{sid}/prompt", json=payload)
            assert first.status_code == 200 and second.status_code == 200
            # A replay is the *same* steer: §5 vocabulary, first id, no new row.
            assert second.json()["message_id"] == first.json()["message_id"]
            assert second.json()["delivered"] == "steer"
            assert second.json()["delivery_state"] == "accepted"
            messages = (await api.get(f"/api/sessions/{sid}/messages?limit=200")).json()["items"]
            rows = [m for m in messages if _text_of(m) == "one steer only"]
            assert len(rows) == 1
            states = server.app.state.runtime.agent.steer_states(sid)
            assert list(states) == [first.json()["message_id"]]
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


def test_break_replay_with_same_client_request_id_is_idempotent(steer_live) -> None:
    """The dedupe *is* wired for break (`claim_prompt_key` runs before `_break_turn`)."""
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=60
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "break-idem"})).json()["id"]
            await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})
            payload = {
                "text": "break once",
                "delivery": "break",
                "client_request_id": "break-key-1",
            }
            first = await api.post(f"/api/sessions/{sid}/prompt", json=payload)
            assert first.status_code == 200, first.text
            replay = await api.post(f"/api/sessions/{sid}/prompt", json=payload)
            # A replayed break is answered with the *stored* id, i.e. the legacy
            # 200 shape: the second request neither aborts nor persists anything.
            assert replay.status_code == 200, replay.text
            assert replay.json()["message_id"] == first.json()["message_id"]
            messages = (await api.get(f"/api/sessions/{sid}/messages?limit=200")).json()["items"]
            assert len([m for m in messages if _text_of(m) == "break once"]) == 1
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


# ------------------------------------------------------------------ relay / RPC
async def _recv_until(ws: Any, predicate: Any, timeout: float = 30.0) -> dict:
    async with asyncio.timeout(timeout):
        while True:
            frame = json.loads(await ws.recv())
            if predicate(frame):
                return frame


async def _call_rpc(ws: Any, frame_id: str, path: str, body: Any = None) -> dict:
    await ws.send(
        json.dumps({"type": "rpc", "id": frame_id, "method": "POST", "path": path, "body": body})
    )
    return await _recv_until(
        ws, lambda frame: frame.get("type") == "rpc.result" and frame.get("id") == frame_id
    )


def test_relayed_client_delivers_delivery_verbatim(steer_live) -> None:
    """A relayed client writes through `rpc` frames — `delivery` must survive intact.

    `relay.py` only shuttles opaque frames and `rpc.py` re-dispatches the raw
    JSON body into this very ASGI stack, so there is no per-field whitelist to
    extend: the test proves that end to end instead of trusting the reading.
    """
    server = steer_live

    async def scenario() -> None:
        async with websockets.connect(f"{server.ws}/ws?since=0&token={server.token}") as ws:
            await _recv_until(ws, lambda frame: frame["type"] == "server.hello")
            text = _slow_turn(server)
            created = await _call_rpc(ws, "s", "/api/sessions", {"title": "relayed"})
            sid = created["body"]["id"]
            await _call_rpc(ws, "p", f"/api/sessions/{sid}/prompt", {"text": text})

            steer = await _call_rpc(
                ws,
                "steer",
                f"/api/sessions/{sid}/prompt",
                {"text": "relayed steer", "delivery": "steer"},
            )
            assert steer["status"] == 200, steer
            assert steer["body"]["delivered"] == "steer"
            assert steer["body"]["delivery_state"] == "accepted"

            bad = await _call_rpc(
                ws,
                "bad",
                f"/api/sessions/{sid}/prompt",
                {"text": "relayed", "delivery": "later"},
            )
            assert bad["status"] == 422, bad  # the same pydantic model, no bypass
            await _call_rpc(ws, "abort", f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())


# ------------------------------------------------------------------ 9) §36.5 steer_of is the opener
def test_steer_row_and_receipt_name_the_opening_message(steer_live) -> None:
    """The chip only attaches when every surface names the turn **opener** msg id.

    §36.5: `data.steer_of` (and the §36.2 receipt `turn_id`) are the opening
    user *message* id (`msg_…`), never the runtime's `turn_…` id. `apps/web`
    groups rows into chips on that id (`ChatView.tsx` `steerIds`), so a
    `turn_…` here renders no chip at all — the defect this test pins.

    `turn.steered` is not awaited here: the echo provider answers a turn in a
    single model call, so no step boundary exists and the steer settles as
    `queued{no_boundary}`. The event's `turn_id` is asserted in
    `packages/nini-core/tests/test_midturn_steer.py`
    (`test_steer_injected_at_next_step_boundary_and_confirmed`), which drives
    a two-step tool turn.
    """
    server = steer_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=60
        ) as api:
            text = _slow_turn(server)
            sid = (await api.post("/api/sessions", json={"title": "chip"})).json()["id"]
            opener = (await api.post(f"/api/sessions/{sid}/prompt", json={"text": text})).json()

            steer = await api.post(
                f"/api/sessions/{sid}/prompt",
                json={"text": "on second thought", "delivery": "steer"},
            )
            assert steer.status_code == 200, steer.text
            accepted = steer.json()
            assert accepted["delivered"] == "steer"
            assert accepted["turn_id"] == opener["message_id"]

            messages = (await api.get(f"/api/sessions/{sid}/messages?limit=50")).json()["items"]
            row = next(m for m in messages if m["id"] == accepted["message_id"])
            assert row["data"]["steer_of"] == opener["message_id"]
            assert row["data"]["steer_of"] == accepted["turn_id"]
            await api.post(f"/api/sessions/{sid}/abort")

    asyncio.run(scenario())
