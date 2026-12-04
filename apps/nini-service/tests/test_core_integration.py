"""End-to-end against the real `nini_core.api.SqliteRuntime` (core-owned bus).

The stub tests cover the service in isolation; this file is the one that proves
the seam: `CoreStream` must expose the same `/ws` and `/snapshot` behaviour while
core owns `seq` and persistence.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import websockets


def test_core_runtime_serves_rest_and_ws(core_live) -> None:
    server = core_live

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = await api.post("/api/sessions", json={})
            assert created.status_code == 201, created.text
            session = created.json()
            assert session["id"].startswith("ses_")
            assert session["title"] == "New session"
            assert session["cwd"] == str(server.app.state.settings.workspace)

            snapshot = (await api.get(f"/api/sessions/{session['id']}/snapshot")).json()
            assert snapshot["messages"] == []
            assert isinstance(snapshot["last_seq"], int)
            assert snapshot["last_seq"] >= 1  # session.created is already on the bus

            prompt = await api.post(
                f"/api/sessions/{session['id']}/prompt", json={"text": "hello core"}
            )
            assert prompt.status_code == 200, prompt.text

        url = f"{server.ws}/ws?since=0&token={server.token}"
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
            assert hello["type"] == "server.hello"
            assert hello["ts"].endswith("Z")
            events: list[dict] = []
            for _ in range(500):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                except TimeoutError:
                    break
                events.append(event)
                if event["type"] == "message.completed":
                    break

        types = [event["type"] for event in events]
        assert "session.created" in types
        assert "message.created" in types
        assert "part.delta" in types
        assert "message.completed" in types
        seqs = [event["seq"] for event in events]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
        assert all(event["ts"].endswith("Z") for event in events)
        assert all(event["v"] == 1 for event in events)

        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session_id = session["id"]
            snap = (await api.get(f"/api/sessions/{session_id}/snapshot")).json()
            assert len(snap["messages"]) >= 2
            assert all(message["parts"] for message in snap["messages"])
            texts = [
                part.get("text") or "" for message in snap["messages"] for part in message["parts"]
            ]
            assert any("hello core" in text for text in texts)
            history = (await api.get(f"/api/sessions/{session_id}/messages")).json()
            assert len(history["items"]) == len(snap["messages"])

            # Reconnect exactly where the snapshot left off: new events only.
            again = await api.post(f"/api/sessions/{session_id}/prompt", json={"text": "second"})
            new_message_id = again.json()["message_id"]

        url = f"{server.ws}/ws?since={snap['last_seq']}&token={server.token}"
        async with websockets.connect(url) as ws:
            assert json.loads(await asyncio.wait_for(ws.recv(), 10))["type"] == "server.hello"
            seen = None
            for _ in range(500):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                except TimeoutError:
                    break
                assert event["seq"] > snap["last_seq"]
                if (
                    event["type"] == "message.created"
                    and event["data"]["message"]["id"] == new_message_id
                ):
                    seen = event
                    break
            assert seen is not None, "resumed stream never delivered the new turn"
            assert "parts" not in seen["data"]["message"]

    asyncio.run(scenario())


def test_ws_attach_mid_turn_never_repeats_a_seq(core_live) -> None:
    """Regression: a `/ws` opened *while* a turn is publishing saw an event twice.

    `serve_stream` used to replay and then subscribe as two separate calls, so an
    event that became durable in between was replayed *and* fanned out to the
    brand-new subscriber — one connection, one `seq`, delivered twice. Attaching
    while a turn is in flight is what made `test_core_runtime_serves_rest_and_ws`
    flaky; `/ws` now opens the stream in one bus critical section.
    """
    server = core_live

    async def attach_mid_turn(url: str) -> list[int]:
        seqs: list[int] = []
        async with websockets.connect(url) as ws:
            try:
                while True:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if event["type"] == "server.hello":
                        continue
                    seqs.append(event["seq"])
                    if event["type"] == "message.completed":
                        break
            except TimeoutError:
                pass
        return seqs

    async def scenario() -> None:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session = (await api.post("/api/sessions", json={})).json()
        url = f"{server.ws}/ws?since=0&token={server.token}"

        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            prompt = asyncio.create_task(
                api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "race me"})
            )
            # Several clients attach while that turn is already publishing: the
            # narrower the attach window, the more often the old race fired.
            streams = await asyncio.gather(*[attach_mid_turn(url) for _ in range(6)])
            await prompt

        assert any(streams), "attach mid-turn produced no events at all"
        for seqs in streams:
            duplicates = sorted({seq for seq in seqs if seqs.count(seq) > 1})
            assert not duplicates, f"seq delivered twice on one connection: {duplicates}"
            assert seqs == sorted(seqs), "events must arrive in seq order"

    asyncio.run(scenario())


# Overall deadline for PTY round-trips. These are deadlock backstops, not
# latency budgets: the shell may take arbitrarily long to spawn on a loaded
# CI box (it sources rc files), so we wait for observable transitions and only
# fail when the whole exchange stalls.
PTY_TIMEOUT = 30.0


async def _recv_pty_text(ws, deadline: float) -> str:
    """Read one frame bounded by ``deadline`` (an overall budget, not per frame)."""
    remaining = deadline - asyncio.get_running_loop().time()
    if remaining <= 0:
        raise TimeoutError
    raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
    return raw if isinstance(raw, str) else raw.decode()


async def _wait_shell_ready(ws, *, deadline: float) -> None:
    """Block until the shell has emitted output (prompt / attach snapshot).

    This replaces a fixed ``sleep(0.3)``. "Shell printed something" is the real
    readiness signal: an interactive shell emits its prompt once it is up, and
    the PTY channel replays the buffered prompt as the first frame. Waiting for
    it makes the subsequent ``printf`` deterministic instead of racing startup.
    """
    while True:
        chunk = await _recv_pty_text(ws, deadline)
        if chunk.strip():
            return


def test_core_runtime_accepts_pty_events(core_live) -> None:
    """PTY/file events are service-owned but must ride core's bus and seq."""
    server = core_live

    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = (await api.post("/api/pty", json={"cols": 100, "rows": 30})).json()
        pty_id = created["pty_id"]
        url = f"{server.ws}/api/pty/{pty_id}?token={server.token}"
        async with websockets.connect(url) as ws:
            # Event-driven readiness, not a wall-clock sleep.
            await _wait_shell_ready(ws, deadline=loop.time() + PTY_TIMEOUT)

            await ws.send("printf 'core-%s-pty\\n' ok\n")
            output = ""
            deadline = loop.time() + PTY_TIMEOUT
            while "core-ok-pty" not in output:
                try:
                    output += await _recv_pty_text(ws, deadline)
                except TimeoutError:
                    break
            assert "core-ok-pty" in output, output[-400:]

            await ws.send("exit\n")
            saw_exit = False
            deadline = loop.time() + PTY_TIMEOUT
            while not saw_exit:
                try:
                    frame = await _recv_pty_text(ws, deadline)
                except TimeoutError:
                    break
                if '"pty.exit"' in frame:
                    saw_exit = True
            assert saw_exit, "no pty.exit frame"

        async with websockets.connect(f"{server.ws}/ws?since=0&token={server.token}") as events:
            hello = json.loads(await asyncio.wait_for(events.recv(), PTY_TIMEOUT))
            assert hello["type"] == "server.hello"
            exit_event = None
            seen: list[str] = []
            deadline = loop.time() + PTY_TIMEOUT
            while exit_event is None:
                try:
                    event = json.loads(await _recv_pty_text(events, deadline))
                except TimeoutError:
                    break
                seen.append(event["type"])
                if event["type"] == "pty.exit" and event["data"]["pty_id"] == pty_id:
                    exit_event = event
            assert exit_event is not None, f"core bus never saw pty.exit; saw {seen[-8:]}"
            assert exit_event["data"]["code"] == 0

    asyncio.run(scenario())
