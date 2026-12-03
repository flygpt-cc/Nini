"""Real-terminal (pty) benchmark for the Nini TUI.

The TUI is measured the way a user feels it: a child process runs the *real*
``NiniTUIApp`` on a real pseudo-terminal, and this script times what happens on
the wire — bytes out of the pty, keystrokes in, repaint latency after a wheel
tick, and CPU seconds burned while nothing is happening.

Numbers reported (median of ``--runs``):

* ``startup``  — process spawn → first byte painted, and → transcript content
  visible and the prompt accepting input;
* ``echo``     — one byte written into the prompt → that glyph back on screen;
* ``scroll``   — wheel tick → repainted frame (1000-message transcript), plus the
  whole wheel/PgUp/PgDn round trip asserted against the app's own
  ``scroll_offset``;
* ``idle``     — CPU% over a 2 s window with no input and no events;
* ``stream``   — CPU% and repaint bytes/s while 50 ``part.delta``/s arrive.

The child reports its state over an inherited pipe (``NINI_BENCH_PROBE``) as JSON
lines — ``scroll``, ``lines``, ``prompt`` — so "did it actually scroll" is
asserted against real app state, not against the escape sequences we sent.

Usage::

    uv run python apps/nini-cli/scripts/tui_bench.py            # 3 runs, table
    uv run python apps/nini-cli/scripts/tui_bench.py --runs 5 --json
    uv run python apps/nini-cli/scripts/tui_bench.py --stream-rate 0
"""

from __future__ import annotations

import argparse
import asyncio
import fcntl
import json
import os
import pty
import select
import signal
import statistics
import struct
import subprocess
import sys
import termios
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
"""``apps/nini-cli`` — the child imports ``nini_cli`` from here."""

ROWS, COLS = 34, 110
"""Terminal geometry: the default the TUI is designed against."""

TYPE_GLYPHS = "ZQX"
"""Characters typed for the echo test (absent from the fake transcript)."""

PROBE_ENV = "NINI_BENCH_PROBE"
"""Environment variable carrying the inherited probe-pipe fd to the child."""


# --------------------------------------------------------------------------- data
def bench_messages(count: int) -> list[dict[str, Any]]:
    """A 1000-turn session: prose, markdown and tool cards (realistic mix)."""

    body = (
        "The transcript is virtualised: only the lines on screen are painted, "
        "so a session with a thousand turns costs the same as one with ten."
    )
    messages: list[dict[str, Any]] = []
    for index in range(count):
        role = "user" if index % 2 == 0 else "assistant"
        mid = f"m{index:04d}"
        if role == "user":
            parts = [
                {
                    "id": f"p{index:04d}",
                    "message_id": mid,
                    "type": "text",
                    "text": f"turn {index}: please look at src/module_{index}.py",
                }
            ]
        elif index % 6 == 1:
            parts = [
                {
                    "id": f"p{index:04d}a",
                    "message_id": mid,
                    "type": "text",
                    "text": f"## Finding {index}\n\n{body}",
                },
                {
                    "id": f"p{index:04d}b",
                    "message_id": mid,
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": f"sed -n '1,40p' src/module_{index}.py"},
                        "output": "def handler(request):\n    return request.args\n",
                        "duration_ms": 12,
                    },
                },
            ]
        else:
            parts = [
                {
                    "id": f"p{index:04d}",
                    "message_id": mid,
                    "type": "text",
                    "text": f"{body} (turn {index})\n\n- point one\n- point two",
                }
            ]
        messages.append(
            {
                "id": mid,
                "session": "ses_bench",
                "role": role,
                "created_at": "2026-12-02T10:00:00Z",
                "parts": parts,
            }
        )
    return messages


class BenchClient:
    """Minimal protocol double: no network, deterministic, ``count`` turns.

    ``stream_rate`` deltas/s are *not* sent until :meth:`enable_stream` is called:
    the idle-CPU window has to measure an idle app.
    """

    def __init__(self, messages: list[dict[str, Any]], *, stream_rate: float = 0.0) -> None:
        self.messages = messages
        self._rate = stream_rate
        self.stream_rate = 0.0
        self.sequence = 0
        #: Parked until the parent asks for the load phase: a fake event source
        #: that wakes up on its own would show up in the idle-CPU number.
        self._stream_on = asyncio.Event()

    def enable_stream(self) -> None:
        self.stream_rate = self._rate
        self._stream_on.set()

    async def info(self) -> dict[str, Any]:
        return {"workspace": "/tmp/nini-bench", "protocol": 1, "version": "bench"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [
            {
                "id": "ses_bench",
                "title": "bench session",
                "status": "idle",
                "model": "bench-model",
                "cwd": "/tmp/nini-bench",
                "updated_at": "2026-12-02T10:00:00Z",
            }
        ]

    async def create_session(self, title: str | None = None, **_: Any) -> dict[str, Any]:
        return {"id": "ses_bench", "title": title or "bench", "model": "bench-model"}

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        return {
            "session": (await self.list_sessions())[0],
            "messages": self.messages,
            "last_seq": 0,
        }

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        """The newest page — the TUI opens a session with this, not the whole log."""

        page = self.messages[-limit:]
        start = len(self.messages) - len(page)
        return {
            "session": (await self.list_sessions())[0],
            "messages": page,
            "last_seq": 0,
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
            "total": len(self.messages),
        }

    async def messages_page(
        self, session_id: str, limit: int = 50, before: Any = None
    ) -> dict[str, Any]:
        end = len(self.messages) if before is None else max(0, int(before) - 1)
        start = max(0, end - limit)
        page = self.messages[start:end]
        return {
            "items": page,
            "has_more": start > 0,
            "oldest_seq": (start + 1) if page else None,
            "total": len(self.messages),
        }

    async def prompt(self, session_id: str, text: str) -> str:
        return "m_bench"

    async def abort(self, session_id: str) -> None:
        return None

    async def resolve_permission(self, request_id: str, decision: str, **_: Any) -> None:
        return None

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def files_tree(self, path: str = ".", depth: int = 1) -> Any:
        return {"children": []}

    async def files_search(self, query: str, limit: int = 10) -> list[dict[str, Any]]:
        return []

    async def aclose(self) -> None:
        return None

    async def events(self, since: int = 0, **_):
        yield self._hello()
        await self._stream_on.wait()  # zero wakeups while the app is idle
        while True:
            await asyncio.sleep(1.0 / self.stream_rate)
            for event in self._delta():
                yield event

    def _hello(self) -> dict[str, Any]:
        return {
            "v": 1,
            "seq": 0,
            "ts": "",
            "type": "server.hello",
            "session": None,
            "data": {"workspace": "/tmp/nini-bench", "protocol": 1},
        }

    def _event(self, kind: str, data: dict[str, Any]) -> dict[str, Any]:
        self.sequence += 1
        return {
            "v": 1,
            "seq": self.sequence,
            "ts": "",
            "type": kind,
            "session": "ses_bench",
            "data": data,
        }

    def _delta(self) -> list[dict[str, Any]]:
        """One streaming turn: created on first use, then grown delta by delta."""

        mid, pid = "m_stream", "p_stream"
        if not self.messages or self.messages[-1]["id"] != mid:
            self.messages.append(
                {
                    "id": mid,
                    "session": "ses_bench",
                    "role": "assistant",
                    "created_at": "2026-12-02T10:00:00Z",
                    "parts": [{"id": pid, "message_id": mid, "type": "text", "text": ""}],
                }
            )
            return [
                self._event(
                    "message.created",
                    {"message": {"id": mid, "session": "ses_bench", "role": "assistant"}},
                ),
                self._event(
                    "part.updated",
                    {
                        "message_id": mid,
                        "part": {"id": pid, "message_id": mid, "type": "text", "text": ""},
                    },
                ),
            ]
        return [
            self._event(
                "part.delta",
                {"message_id": mid, "part_id": pid, "delta": "streaming delta word "},
            )
        ]


# ---------------------------------------------------------------------------- child
def run_child(*, messages: int, stream_rate: float) -> int:
    """Run the real app on this pty; report state on the probe pipe.

    CPU is measured **inside** the child: a probe that samples from outside also
    counts the probe itself.  The window is measured on the polling thread, whose
    own ``thread_time`` is subtracted from the process time, so the number is the
    app's CPU — not the benchmark's.
    """

    import signal
    import threading

    probe = os.fdopen(int(os.environ[PROBE_ENV]), "w", buffering=1, encoding="utf-8")
    started = time.monotonic()

    def report(**state: Any) -> None:
        try:
            probe.write(json.dumps(state) + "\n")
            probe.flush()
        except (BrokenPipeError, ValueError, OSError):
            pass

    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap

    client = BenchClient(bench_messages(messages), stream_rate=stream_rate)
    # The bench measures the steady-state UI: the 600 ms entry overlay has its
    # own pty evidence (``tui_splash_pty.py``) and would otherwise be timed as
    # startup latency even though it never blocks the composer.
    app = NiniTUIApp(client=client, keymap=Keymap.default(), reconnect_initial=0.05, splash=False)

    stop = threading.Event()
    request: dict[str, Any] = {"label": "", "seconds": 0.0}
    requested = threading.Event()

    def ask(label: str, seconds: float, *, stream: bool = False) -> None:
        request.update(label=label, seconds=seconds, stream=stream)
        requested.set()

    # The parent drives the two load windows with signals.
    signal.signal(signal.SIGUSR1, lambda *_: ask("idle", 2.0))
    signal.signal(signal.SIGUSR2, lambda *_: ask("stream", 3.0, stream=True))

    last = ""

    def poll() -> None:
        nonlocal last
        while not stop.is_set():
            state: dict[str, Any] = {"t": round(time.monotonic() - started, 3)}
            try:
                transcript = app.transcript
                state.update(
                    scroll=int(transcript.scroll_offset.y),
                    lines=transcript.total_lines,
                    height=transcript.size.height,
                    virtual=int(transcript.virtual_size.height),
                    max_scroll=int(transcript.max_scroll_y),
                )
            except Exception:  # noqa: BLE001 — nothing exists before mount
                state.update(scroll=-1, lines=0, height=0)
            try:
                state["prompt"] = app.prompt.text
            except Exception:  # noqa: BLE001
                state["prompt"] = ""
            # One line per *change* (plus a 2 Hz heartbeat): a probe that wrote
            # 50 lines/s would show up in the idle-CPU number it is measuring.
            signature = (state.get("scroll"), state.get("lines"), state.get("prompt"))
            if signature != last or state["t"] % 0.5 < 0.03:
                last = signature
                report(**state)

            if requested.is_set():
                requested.clear()
                label = str(request["label"])
                seconds = float(request["seconds"])
                if request.get("stream"):
                    client.enable_stream()
                probe0, cpu0, clock0 = (
                    time.thread_time(),
                    time.process_time(),
                    time.monotonic(),
                )
                painted0 = getattr(app.transcript, "lines_painted", 0)
                deadline = clock0 + seconds
                while not stop.is_set() and time.monotonic() < deadline:
                    stop.wait(0.02)
                elapsed = max(0.001, time.monotonic() - clock0)
                app_cpu = max(
                    0.0,
                    (time.process_time() - cpu0) - (time.thread_time() - probe0),
                )
                painted = getattr(app.transcript, "lines_painted", 0) - painted0
                frame_lines = max(1, app.transcript.size.height)
                report(
                    window=label,
                    cpu_pct=round(100.0 * app_cpu / elapsed, 2),
                    fps=round(painted / frame_lines / elapsed, 1),
                )
                continue
            stop.wait(0.02)

    thread = threading.Thread(target=poll, daemon=True)
    thread.start()
    try:
        app.run()
    finally:
        stop.set()
        report(done=True)
    return 0


# --------------------------------------------------------------------------- parent
@dataclass
class Reading:
    first_paint_ms: float = 0.0
    ready_ms: float = 0.0
    echo_ms: list[float] = field(default_factory=list)
    scroll_ms: list[float] = field(default_factory=list)
    scroll_before: int = 0
    scroll_after_wheel: int = 0
    scroll_after_pgup: int = 0
    scroll_after_pgdn: int = 0
    scroll_bottom: int = 0
    idle_cpu_pct: float = 0.0
    stream_cpu_pct: float = 0.0
    stream_fps: float = 0.0
    stream_bytes_per_s: float = 0.0
    ok: bool = True
    notes: list[str] = field(default_factory=list)


class Session:
    """One pty child, with a non-blocking reader and the probe pipe."""

    def __init__(self, *, messages: int, stream_rate: float) -> None:
        self.master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        probe_r, probe_w = os.pipe()
        env = dict(os.environ)
        env.update(
            {
                "TERM": "xterm-256color",
                "COLORTERM": "truecolor",
                "NINI_THEME": "dark",
                "NINI_LANG": "zh",
                "NINI_HOME": "/tmp/nini-bench-home",
                "PYTHONPATH": str(ROOT),
                "PYTHONUNBUFFERED": "1",
                PROBE_ENV: str(probe_w),
            }
        )
        self.probe: dict[str, Any] = {}
        self.output = bytearray()
        self.bytes_written = 0
        self.notes: list[str] = []
        self.started = time.monotonic()
        self.proc = subprocess.Popen(
            [
                sys.executable,
                str(Path(__file__).resolve()),
                "--child",
                "--messages",
                str(messages),
                "--stream-rate",
                str(stream_rate),
            ],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env=env,
            pass_fds=(probe_w,),
        )
        os.close(slave)
        os.close(probe_w)
        self.probe_fd = probe_r
        os.set_blocking(self.master, False)
        os.set_blocking(self.probe_fd, False)
        self._probe_buf = b""

    # -- io --------------------------------------------------------------
    def pump(self, timeout: float = 0.02) -> int:
        """Read whatever is ready; return how many bytes arrived."""

        total = 0
        ready, _, _ = select.select([self.master, self.probe_fd], [], [], timeout)
        for fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                continue
            if not data:
                continue
            total += len(data)
            if fd == self.master:
                self.output.extend(data)
                self.bytes_written += len(data)
            else:
                self._probe_buf += data
                while b"\n" in self._probe_buf:
                    line, _, self._probe_buf = self._probe_buf.partition(b"\n")
                    try:
                        self.probe.update(json.loads(line))
                    except ValueError:
                        pass
        return total

    def wait_for(self, predicate, timeout: float, *, label: str) -> float | None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump(0.01)
            if predicate():
                return (time.monotonic() - self.started) * 1000
        self.notes.append(f"timeout waiting for {label}")
        return None

    def drain(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.pump(0.01)

    def send(self, data: bytes) -> None:
        os.write(self.master, data)

    def send_signal(self, signum: int) -> None:
        try:
            self.proc.send_signal(signum)
        except ProcessLookupError:
            pass

    def window(self, signum: int, label: str, *, timeout: float) -> float:
        """Ask the child to measure a CPU window and return its CPU %."""

        self.probe.pop("window", None)
        self.send_signal(signum)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump(0.02)
            if self.probe.get("window") == label:
                return float(self.probe.get("cpu_pct") or 0.0)
        self.notes.append(f"no CPU window from child: {label}")
        return 0.0

    def close(self) -> None:
        try:
            self.proc.send_signal(signal.SIGTERM)
            self.proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            self.proc.kill()
        for fd in (self.master, self.probe_fd):
            try:
                os.close(fd)
            except OSError:
                pass


def one_run(*, messages: int, stream_rate: float, verbose: bool) -> Reading:
    reading = Reading()
    session = Session(messages=messages, stream_rate=stream_rate)
    try:
        reading.first_paint_ms = (
            session.wait_for(lambda: bool(session.output), 15.0, label="first paint") or 0.0
        )

        # Startup lists sessions but opens none (lazy loading), so the bench asks
        # for a transcript the way a user does: Enter on the empty prompt. The
        # keystroke is repeated because the very first frame can land before the
        # prompt has focus (a real user would just press again).
        def overflows_screen() -> bool:
            return session.probe.get("lines", 0) > session.probe.get("height", 0) > 0

        def open_with_enter() -> bool:
            if overflows_screen():
                return True
            session.send(b"\r")
            session.pump(0.2)
            return overflows_screen()

        reading.ready_ms = session.wait_for(open_with_enter, 20.0, label="transcript ready") or 0.0
        if not reading.first_paint_ms or not reading.ready_ms:
            reading.ok = False
            reading.notes.extend(session.notes)
            return reading
        # Let the compositor settle (one full frame) before timing anything.
        session.drain(0.3)

        # -- key echo ----------------------------------------------------
        expected = ""
        for glyph in TYPE_GLYPHS:
            before = len(session.output)
            expected += glyph
            t0 = time.monotonic()
            session.send(glyph.encode())
            seen = session.wait_for(
                lambda glyph=glyph, before=before, expected=expected: (
                    glyph.encode() in session.output[before:]
                    and session.probe.get("prompt", "").endswith(expected)
                ),
                2.0,
                label=f"echo {glyph}",
            )
            if seen is None:
                reading.ok = False
                break
            reading.echo_ms.append((time.monotonic() - t0) * 1000)
        if session.probe.get("prompt") != expected:
            reading.notes.append(
                f"prompt mismatch: {session.probe.get('prompt')!r} != {expected!r}"
            )
            reading.ok = False
        session.send(b"\x03")  # ctrl+c clears the draft
        session.drain(0.3)

        # -- idle CPU (measured by the child, probe overhead subtracted) ---
        reading.idle_cpu_pct = session.window(signal.SIGUSR1, "idle", timeout=8.0)

        # -- scrolling ---------------------------------------------------
        reading.scroll_before = int(session.probe.get("scroll", -1))
        wheel_up = b"\x1b[<64;60;10M"  # SGR mouse: wheel up, inside the transcript
        wheel_down = b"\x1b[<65;60;10M"
        for _ in range(6):
            before = len(session.output)
            t0 = time.monotonic()
            session.send(wheel_up)
            session.wait_for(
                lambda before=before: len(session.output) > before, 2.0, label="wheel repaint"
            )
            reading.scroll_ms.append((time.monotonic() - t0) * 1000)
            session.drain(0.05)
        reading.scroll_after_wheel = int(session.probe.get("scroll", -1))

        session.send(b"\x1b[5~")  # PageUp
        session.drain(0.4)
        reading.scroll_after_pgup = int(session.probe.get("scroll", -1))

        session.send(b"\x1b[6~")  # PageDown
        session.drain(0.4)
        reading.scroll_after_pgdn = int(session.probe.get("scroll", -1))

        for _ in range(80):
            session.send(wheel_down)
            session.pump(0.005)
        session.drain(0.4)
        reading.scroll_bottom = int(session.probe.get("scroll", -1))

        if not (
            reading.scroll_after_wheel < reading.scroll_before
            and reading.scroll_after_pgup <= reading.scroll_after_wheel
            and reading.scroll_after_pgdn > reading.scroll_after_pgup
        ):
            reading.notes.append(
                "scroll assertions failed: "
                f"wheel {reading.scroll_before}->{reading.scroll_after_wheel}, "
                f"pgup->{reading.scroll_after_pgup}, pgdn->{reading.scroll_after_pgdn}"
            )
            reading.ok = False

        # -- streaming load ----------------------------------------------
        if stream_rate > 0:
            bytes0 = session.bytes_written
            wall0 = time.monotonic()
            reading.stream_cpu_pct = session.window(signal.SIGUSR2, "stream", timeout=12.0)
            reading.stream_fps = float(session.probe.get("fps") or 0.0)
            wall1 = time.monotonic()
            reading.stream_bytes_per_s = (session.bytes_written - bytes0) / max(
                0.001, wall1 - wall0
            )

        if verbose:
            print(
                f"  scroll {reading.scroll_before} → {reading.scroll_after_wheel} (wheel) "
                f"→ {reading.scroll_after_pgup} (pgup) → {reading.scroll_after_pgdn} (pgdn) "
                f"→ {reading.scroll_bottom} (bottom)",
                file=sys.stderr,
            )
        reading.notes.extend(session.notes)
    finally:
        session.close()
    return reading


# ---------------------------------------------------------------------------- main
def summarise(readings: list[Reading]) -> dict[str, Any]:
    def med(values: list[float]) -> float:
        return round(statistics.median(values), 2) if values else 0.0

    return {
        "runs": len(readings),
        "startup_first_paint_ms": med([item.first_paint_ms for item in readings]),
        "startup_ready_ms": med([item.ready_ms for item in readings]),
        "echo_ms": med([value for item in readings for value in item.echo_ms]),
        "scroll_frame_ms": med([value for item in readings for value in item.scroll_ms]),
        "idle_cpu_pct": med([item.idle_cpu_pct for item in readings]),
        "stream_cpu_pct": med([item.stream_cpu_pct for item in readings]),
        "stream_fps": med([item.stream_fps for item in readings]),
        "stream_bytes_per_s": med([item.stream_bytes_per_s for item in readings]),
        "ok": all(item.ok for item in readings),
        "notes": [note for item in readings for note in item.notes],
        "scroll": {
            "before": readings[-1].scroll_before,
            "after_wheel": readings[-1].scroll_after_wheel,
            "after_pgup": readings[-1].scroll_after_pgup,
            "after_pgdn": readings[-1].scroll_after_pgdn,
            "bottom": readings[-1].scroll_bottom,
        },
    }


REPORT_PATH = Path(__file__).resolve().parents[1] / "screenshots" / "tui-bench.json"

TARGETS = {
    "startup_ready_ms": (300.0, "启动到可输入"),
    "echo_ms": (30.0, "按键回显"),
    "scroll_frame_ms": (16.0, "滚动每帧"),
    "idle_cpu_pct": (1.0, "空闲 CPU"),
}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--messages", type=int, default=1000)
    parser.add_argument(
        "--stream-rate",
        type=float,
        default=50.0,
        help="part.delta events per second (0 disables the load phase)",
    )
    parser.add_argument("--json", action="store_true", help="print the summary as JSON")
    parser.add_argument("--no-write", dest="write", action="store_false")
    parser.add_argument("--verbose", action="store_true")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)

    if args.child:
        return run_child(messages=args.messages, stream_rate=args.stream_rate)

    readings = [
        one_run(messages=args.messages, stream_rate=args.stream_rate, verbose=args.verbose)
        for _ in range(max(1, args.runs))
    ]
    summary = summarise(readings)
    if args.write:
        REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
        REPORT_PATH.write_text(
            json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    if args.json:
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return 0 if summary["ok"] else 1

    print(
        f"nini TUI bench — {summary['runs']} run(s), {args.messages} messages, "
        f"{int(args.stream_rate)} deltas/s"
    )
    rows = [
        ("startup: first paint", summary["startup_first_paint_ms"], "ms", None),
        ("startup: ready to type", summary["startup_ready_ms"], "ms", "startup_ready_ms"),
        ("key echo", summary["echo_ms"], "ms", "echo_ms"),
        ("scroll: wheel → frame", summary["scroll_frame_ms"], "ms", "scroll_frame_ms"),
        ("idle CPU", summary["idle_cpu_pct"], "%", "idle_cpu_pct"),
        ("stream CPU (50 δ/s)", summary["stream_cpu_pct"], "%", None),
        ("stream frames (50 δ/s)", summary["stream_fps"], "fps", None),
        ("stream repaint", summary["stream_bytes_per_s"], "B/s", None),
    ]
    for label, value, unit, key in rows:
        target = ""
        if key in TARGETS:
            limit, note = TARGETS[key]
            target = f"   {note} target ≤{limit:g}{unit}: {'PASS' if value <= limit else 'FAIL'}"
        print(f"  {label:<24} {value:>10.2f} {unit}{target}")
    scroll = summary["scroll"]
    print(
        f"  scroll offsets           {scroll['before']} → {scroll['after_wheel']} (wheel) "
        f"→ {scroll['after_pgup']} (pgup) → {scroll['after_pgdn']} (pgdn) "
        f"→ {scroll['bottom']} (bottom)"
    )
    for note in summary["notes"]:
        print(f"  ! {note}")
    print(f"  verdict: {'OK' if summary['ok'] else 'FAIL'}")
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
