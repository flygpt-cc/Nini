"""PTY over the event-stream WS (contract §18): open/input/output/resize/close.

The point of these tests is the *relay* shape: `/ws` is the only socket, PTY
control frames go one way and `pty.data` / `pty.exit` come back on the same
connection's event stream (replayed by `seq` on reconnect). Direct mode keeps
`POST /api/pty` + `WS /api/pty/{id}` — that is covered by `test_pty.py`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import threading
import time
from typing import Any

import pytest
import websockets
from nini_service.pty import PtyManager
from nini_service.ws import PtyBridge

# Wall-clock budget for "the shells are gone after the socket died". Not a
# sleep: the wait itself is the exit event, so a real leak fails at any budget.
PTY_EXIT_BUDGET = 60.0

# --------------------------------------------------------------------- helpers


async def recv_json(ws, timeout: float = 8.0) -> dict:
    raw = await asyncio.wait_for(ws.recv(), timeout)
    if isinstance(raw, bytes):
        raw = raw.decode()
    payload = json.loads(raw)
    assert isinstance(payload, dict), payload
    return payload


async def recv_until(ws, predicate, timeout: float = 8.0, label: str = "frame") -> dict:
    deadline = time.monotonic() + timeout
    seen: list[str] = []
    while time.monotonic() < deadline:
        remaining = deadline - time.monotonic()
        try:
            frame = await recv_json(ws, timeout=max(0.05, remaining))
        except TimeoutError:
            break
        # Keep the error code/message too: "saw ['error']" alone cannot tell a
        # real regression from a transient pty_failed on a loaded runner.
        data = frame.get("data") or {}
        code = frame.get("code") or data.get("code")
        if code:
            seen.append(f"{frame.get('type')}:{code}:{data.get('message')}")
        else:
            seen.append(str(frame.get("type")))
        if predicate(frame):
            return frame
    raise AssertionError(f"timed out waiting for {label}; saw {seen[-6:]}")


def pty_text(frame: dict) -> str:
    """Decode a `pty.data` envelope into text (empty for other frames)."""
    if frame.get("type") != "pty.data":
        return ""
    return base64.b64decode(frame["data"]["data"]).decode("utf-8", "replace")


def open_frame(handle_id: str, **extra: Any) -> dict:
    return {"type": "pty.open", "id": handle_id, "cols": 100, "rows": 30, **extra}


class _PublishRecorder:
    """Minimal `Publisher`: the PTY manager only ever calls `publish`."""

    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []

    async def publish(
        self, type_: str, session: str | None = None, data: dict | None = None, *, agent=None
    ) -> dict:
        self.events.append((type_, dict(data or {})))
        return {"type": type_, "data": data}


async def open_ws(live):
    return await websockets.connect(f"{live.ws}/ws?since=0&token={live.token}")


async def open_pty_on(ws, handle_id: str, **extra: Any) -> str:
    await ws.send(json.dumps(open_frame(handle_id, **extra)))
    frame = await recv_until(
        ws,
        lambda f: f.get("type") in {"pty.opened", "error"} and f.get("id") == handle_id,
        label=f"pty.opened {handle_id}",
    )
    assert frame["type"] == "pty.opened", frame
    return frame["pty_id"]


async def wait_prompt(ws, timeout: float = 20.0) -> None:
    """The shell prints something once it is up; sending input earlier is legal,
    but waiting first keeps the assertions free of startup races."""
    await recv_until(
        ws,
        lambda f: f.get("type") == "pty.data" and bool(pty_text(f)),
        timeout=timeout,
        label="shell prompt",
    )


async def wait_output(ws, needle: str, timeout: float = 8.0) -> str:
    collected = ""

    def matched(frame: dict) -> bool:
        nonlocal collected
        collected += pty_text(frame)
        return needle in collected

    await recv_until(ws, matched, timeout=timeout, label=f"pty.data containing {needle!r}")
    return collected


# ----------------------------------------------------------------------- tests


def test_pty_open_returns_a_pty_id_on_the_event_socket(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            assert (await recv_json(ws))["type"] == "server.hello"
            pty_id = await open_pty_on(ws, "c1")
            assert pty_id.startswith("pty_")
            assert live.app.state.pty.get(pty_id) is not None

    asyncio.run(scenario())


def test_pty_input_round_trips_through_the_event_stream(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            pty_id = await open_pty_on(ws, "c1")
            await wait_prompt(ws)
            await ws.send(
                json.dumps({"type": "pty.input", "id": "c1", "data": "printf 'nini-ws-%s\\n' ok\n"})
            )
            collected = await wait_output(ws, "nini-ws-ok")
            assert "nini-ws-ok" in collected, collected[-300:]
            assert pty_id.startswith("pty_")

    asyncio.run(scenario())


def test_pty_resize_is_applied_to_the_shell(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            await open_pty_on(ws, "c1", cols=100, rows=30)
            await wait_prompt(ws)
            await ws.send(json.dumps({"type": "pty.resize", "id": "c1", "cols": 132, "rows": 43}))
            await asyncio.sleep(0.1)
            await ws.send(json.dumps({"type": "pty.input", "id": "c1", "data": "stty size\n"}))
            collected = await wait_output(ws, "43 132")
            assert "43 132" in collected, collected[-300:]

    asyncio.run(scenario())


def test_pty_close_kills_the_shell_and_emits_exit(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            pty_id = await open_pty_on(ws, "c1")
            handle = live.app.state.pty.get(pty_id)
            assert handle is not None
            await ws.send(json.dumps({"type": "pty.close", "id": "c1"}))
            exit_frame = await recv_until(
                ws,
                lambda f: f.get("type") == "pty.exit" and f["data"]["pty_id"] == pty_id,
                timeout=PTY_EXIT_BUDGET,
                label="pty.exit",
            )
            assert exit_frame["data"]["code"] is not None
            assert live.app.state.pty.get(pty_id) is None
            assert handle.exit_event.is_set()

    asyncio.run(scenario())


def test_a_fifth_pty_on_one_socket_is_refused(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            for index in range(4):
                await open_pty_on(ws, f"c{index}")
            await ws.send(json.dumps(open_frame("c5")))
            error = await recv_until(
                ws,
                lambda f: f.get("type") == "error" and f.get("id") == "c5",
                label="pty_limit_reached",
            )
            assert error["code"] == "pty_limit_reached", error
            assert len(live.app.state.pty._sessions) == 4
            # the socket stays usable after a refusal
            await ws.send(json.dumps({"type": "ping"}))
            await recv_until(ws, lambda f: f.get("type") == "pong", label="pong")

    asyncio.run(scenario())


def test_pty_handle_ids_are_per_connection_and_reused_ids_are_refused(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as first, await open_ws(live) as second:
            await recv_json(first)
            await recv_json(second)
            # same client handle on two sockets is fine (they are independent)
            await open_pty_on(first, "c1")
            await open_pty_on(second, "c1")
            # same handle twice on one socket is not
            await first.send(json.dumps(open_frame("c1")))
            error = await recv_until(
                first,
                lambda f: f.get("type") == "error" and f.get("id") == "c1",
                label="pty_exists",
            )
            assert error["code"] == "pty_exists", error

    asyncio.run(scenario())


def test_pty_input_is_capped_at_32_kib_and_keeps_the_socket(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            await open_pty_on(ws, "c1")
            await wait_prompt(ws)

            # exactly 32 KiB is legal (the trailing newline keeps the shell moving)
            chunk = "a" * (32 * 1024 - 1) + "\n"
            assert len(chunk.encode()) == 32 * 1024
            await ws.send(json.dumps({"type": "pty.input", "id": "c1", "data": chunk}))
            await asyncio.sleep(0.3)

            # one byte over is refused without killing the connection
            over = "b" * (32 * 1024 + 1)
            await ws.send(json.dumps({"type": "pty.input", "id": "c1", "data": over}))
            error = await recv_until(
                ws, lambda f: f.get("type") == "error", timeout=8.0, label="pty_frame_too_large"
            )
            assert error["code"] == "pty_frame_too_large", error

            await ws.send(json.dumps({"type": "ping"}))
            await recv_until(ws, lambda f: f.get("type") == "pong", label="pong")
            await ws.send(
                json.dumps({"type": "pty.input", "id": "c1", "data": "echo still-alive\n"})
            )
            collected = await wait_output(ws, "still-alive", timeout=15.0)
            assert "still-alive" in collected

    asyncio.run(scenario())


def test_unknown_pty_handles_report_not_found(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            await ws.send(json.dumps({"type": "pty.input", "id": "nope", "data": "x"}))
            input_error = await recv_until(
                ws, lambda f: f.get("type") == "error", label="input pty_not_found"
            )
            assert input_error["code"] == "pty_not_found", input_error

            await ws.send(json.dumps({"type": "pty.resize", "id": "nope", "cols": 80, "rows": 24}))
            resize_error = await recv_until(
                ws,
                lambda f: f.get("type") == "error" and f.get("code") == "pty_not_found",
                label="resize pty_not_found",
            )
            assert resize_error["code"] == "pty_not_found"

            await ws.send(json.dumps({"type": "pty.close", "id": "nope"}))
            close_error = await recv_until(
                ws,
                lambda f: f.get("type") == "error" and f.get("code") == "pty_not_found",
                label="close pty_not_found",
            )
            assert close_error["code"] == "pty_not_found"

    asyncio.run(scenario())


def test_socket_disconnect_kills_every_pty_it_opened(live) -> None:
    async def scenario() -> None:
        ws = await open_ws(live)
        await recv_json(ws)
        first = await open_pty_on(ws, "c1")
        second = await open_pty_on(ws, "c2")
        handles = [live.app.state.pty.get(first), live.app.state.pty.get(second)]
        assert all(handle is not None for handle in handles)
        live_handles = [handle for handle in handles if handle is not None]

        await ws.close()
        assert all(handle is not None for handle in handles)
        # `close()` unregisters first and signals last: wait for the signal.
        # Two notes on the shape of this wait, both learned the hard way:
        #  * the handle (and its `asyncio.Event`) belongs to the uvicorn loop in
        #    another thread, and `asyncio.Event` is not thread-safe — a bare
        #    `await handle.exit_event.wait()` here is never woken by `set()` on
        #    that loop, so the wait has to sample the flag from this loop;
        #  * the budget is wall clock, not a sleep: every teardown step (shell
        #    spawn on a loaded box, two sequential reaps, two durable `pty.exit`
        #    commits) has been measured in seconds on a full-suite run next to
        #    an emulator. A *real* regression never sets the event at all, so
        #    any finite budget still catches it — 10 s just was not enough.
        deadline = time.monotonic() + PTY_EXIT_BUDGET
        while time.monotonic() < deadline:
            if all(handle.exit_event.is_set() for handle in live_handles):
                break
            await asyncio.sleep(0.05)
        for handle in handles:
            assert handle is not None and handle.exit_event.is_set()
        assert live.app.state.pty.get(first) is None
        assert live.app.state.pty.get(second) is None
        assert live.app.state.pty._sessions == {}

    asyncio.run(scenario())


def _gone(pid: int) -> bool:
    """True once the child is really gone (a zombie still answers `kill -0`)."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except PermissionError:  # pragma: no cover - not our child any more
        return True
    return False


def _slow_reap(handle: Any, entered: threading.Event, seconds: float = 0.6) -> None:
    """Keep `await asyncio.wait_for(to_thread(proc.wait))` genuinely pending.

    The real `Popen.wait` returns in microseconds once SIGKILL landed, which
    leaves no window to cancel in — the bug this guards only exists while
    `_terminate` is parked on that await. `entered` is what makes the test
    deterministic: it is set by the reaping thread, so the cancel cannot land
    before `_terminate` reached the await nor after the await finished.
    """
    real_wait = handle.proc.wait

    def slow_wait(timeout: float | None = None) -> int | None:
        entered.set()
        time.sleep(seconds)
        return real_wait(timeout)

    handle.proc.wait = slow_wait


def test_a_cancelled_close_all_still_reaps_every_shell(tmp_path) -> None:
    """§18 must hold when the *handler task itself* is cancelled mid-teardown.

    `ptys.close_all()` runs in `serve_stream`'s `finally`, and a cancelled
    handler is a real path: `relay._close_channel_local` / `_close_channels`
    cancel the channel task and uvicorn cancels the handler on shutdown.
    `CancelledError` is not an `Exception`, so cancelling inside
    `PtyManager._terminate`'s awaits used to skip `exit_event.set()` and
    `os.close(master_fd)` for the shell being reaped *and* abort the loop for
    every later shell — one ghost handle plus one leaked descriptor per
    dropped connection. The cancel here is injected deterministically (the
    first shell announces that it is parked on its reap await), not raced
    against a sleep.
    """

    async def scenario() -> None:
        stream = _PublishRecorder()
        manager = PtyManager(tmp_path, stream)
        first = await manager.create()
        second = await manager.create()
        fds = [first.master_fd, second.master_fd]
        pids = [first.pid, second.pid]
        entered = threading.Event()
        _slow_reap(first, entered)
        _slow_reap(second, threading.Event())

        class _State:
            pty = manager

        bridge = PtyBridge(_State(), sender=None)
        bridge.sessions = {"c1": first.id, "c2": second.id}

        task = asyncio.create_task(bridge.close_all())
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not entered.is_set():
            await asyncio.sleep(0.005)
        assert entered.is_set(), "the first shell never reached its reap await"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        for handle, fd in zip((first, second), fds, strict=True):
            assert handle.exit_event.is_set(), handle
            # The descriptor is really released (not just forgotten).
            with pytest.raises(OSError):
                os.fstat(fd)
            assert handle.master_fd == -1, handle
        # The reap lands asynchronously (the cancelled `to_thread` still owns
        # the waitpid), so give it a moment; the kill is already on the wire.
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not all(_gone(pid) for pid in pids):
            await asyncio.sleep(0.02)
        assert all(_gone(pid) for pid in pids), pids
        assert manager._sessions == {}
        assert bridge.sessions == {}
        # One `pty.exit` per shell, cancellation or not.
        exits = [data["pty_id"] for kind, data in stream.events if kind == "pty.exit"]
        assert sorted(exits) == sorted([first.id, second.id])

    asyncio.run(scenario())


def test_pty_open_with_an_escaping_cwd_is_refused(live) -> None:
    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            await ws.send(json.dumps(open_frame("c1", cwd="../outside")))
            error = await recv_until(
                ws, lambda f: f.get("type") == "error" and f.get("id") == "c1", label="refused"
            )
            # R4.2: the refusal carries the fix, not just "forbidden".
            assert error["code"] == "root_not_allowed", error
            assert error["hint"].startswith("nini workspace add "), error
            assert error["path"].endswith("outside"), error
            assert live.app.state.pty._sessions == {}

    asyncio.run(scenario())


def test_pty_events_replay_to_a_late_event_listener(live) -> None:
    """A client that only replays `/ws` still sees the terminal lifecycle (§1)."""

    async def scenario() -> None:
        async with await open_ws(live) as ws:
            await recv_json(ws)
            pty_id = await open_pty_on(ws, "c1")
            await wait_prompt(ws)
            await ws.send(json.dumps({"type": "pty.input", "id": "c1", "data": "echo replay-me\n"}))
            await wait_output(ws, "replay-me")

        # A second socket (relay reconnect, another tab) replays from 0.
        async with await open_ws(live) as replayed:
            await recv_json(replayed)
            data = await recv_until(
                replayed,
                lambda f: f.get("type") == "pty.data" and f["data"]["pty_id"] == pty_id,
                label="replayed pty.data",
            )
            assert data["seq"] >= 1
            assert pty_id

    asyncio.run(scenario())
