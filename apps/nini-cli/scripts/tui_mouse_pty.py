"""Real-pty acceptance for text selection, the OSC 22 pointer and scrim clicks.

A child process runs the *real* ``NiniTUIApp`` on a real pseudo-terminal with a
protocol double; the parent writes actual SGR mouse sequences and keystrokes
into the pty and checks what comes back out:

1. **Pointer state machine** — move 输入 → 正文 → 会话行 → 正文 → 工具卡 →
   正文 → 输入 and assert ``ESC ]22`` is written *only on flips*, ending on
   ``default``.  The child reports the shape it asked for, and the pty output is
   parsed for the actual sequences on the wire.
2. **Drag + copy** — press, drag across prose, release, ``ctrl+c``; the app must
   not exit / clear the draft, and ``pbpaste`` (same machine) must return the
   selected text.
3. **Scrim click** — open the command palette, click the backdrop, assert the
   modal is gone and the prompt owns the keyboard again.

Usage::

    uv run python apps/nini-cli/scripts/tui_mouse_pty.py
"""

from __future__ import annotations

import fcntl
import json
import os
import pty
import re
import select
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]  # apps/nini-cli
ROWS, COLS = 34, 110
PROBE_ENV = "NINI_MOUSE_PROBE"

OSC22_RE = re.compile(rb"\x1b\]22;(pointer|text|default)\x1b\\")
SGR = "\x1b[<{button};{x};{y}{final}"


# --------------------------------------------------------------------------- child
def run_child() -> int:
    """The real app on this pty; state goes out on the probe pipe as JSON lines."""

    from nini_cli.tui import app as app_module
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap
    from tui_bench import BenchClient, bench_messages

    # This child lives in `scripts/`: point Textual's relative CSS_PATH at the
    # package stylesheet instead of `scripts/app.tcss`.
    NiniTUIApp.CSS_PATH = str(Path(app_module.__file__).parent / "app.tcss")

    probe = os.fdopen(int(os.environ[PROBE_ENV]), "w", buffering=1, encoding="utf-8")

    def report(app: Any) -> None:
        try:
            _report(app)
        except Exception:  # noqa: BLE001 — a probe must never kill the app
            pass

    def _report(app: Any) -> None:
        state: dict[str, Any] = {
            "shape": app.pointer.shape,
            "writes": [seq.split(";")[1].split("\x1b")[0] for seq in app.pointer.writes],
            "kind": app._hover_kind,
            "stack": len(app.screen_stack),
            "focus": type(app.focused).__name__ if app.focused else "",
            "sel": "",
            "clip": len(app._clipboard),
            "prompt": app.prompt.text if app.store is not None else "",
            "card": None,
            "prompt_xy": None,
            "prose_xy": None,
        }
        try:
            region = app.prompt.region
            state["prompt_xy"] = [int(region.x) + 6, int(region.y) + 1]
        except Exception:  # noqa: BLE001
            pass
        try:
            transcript = app.transcript
            base = int(transcript.scroll_offset.y)
            pad = int(transcript.styles.padding.top)
            for index, line in enumerate(transcript.plain_lines()):
                if "transcript is virtualised" not in line:
                    continue
                y = index - base + pad
                if 0 <= y < transcript.size.height:
                    state["prose_xy"] = [
                        int(transcript.region.x) + 4,
                        int(transcript.region.y) + y,
                    ]
                break
        except Exception:  # noqa: BLE001
            pass
        try:
            transcript = app.transcript
            selection = transcript.text_selection
            if selection is not None:
                state["sel"] = transcript.selected_text()
            for index, block in enumerate(transcript._blocks):
                if not block.cards:
                    continue
                local = block.cards[0][1]
                y = (
                    transcript._starts[index]
                    + local
                    - int(transcript.scroll_offset.y)
                    + int(transcript.styles.padding.top)
                )
                screen_x = int(transcript.region.x) + 4
                screen_y = int(transcript.region.y) + y
                if 0 <= screen_y < ROWS:
                    state["card"] = [screen_x, screen_y]
                break
        except Exception:  # noqa: BLE001
            pass
        try:
            probe.write(json.dumps(state) + "\n")
            probe.flush()
        except (BrokenPipeError, ValueError, OSError):
            pass

    class MouseApp(NiniTUIApp):
        def on_mount(self) -> None:
            super().on_mount()
            self.set_interval(0.05, lambda: report(self))

    app = MouseApp(
        client=BenchClient(bench_messages(8)),
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        splash=False,
    )
    try:
        app.run()
    finally:
        report(app)
    return 0


# --------------------------------------------------------------------------- parent
class Session:
    def __init__(self) -> None:
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        probe_r, probe_w = os.pipe()
        env = dict(os.environ)
        env.update(
            {
                "TERM": "xterm-256color",
                "COLORTERM": "truecolor",
                "NINI_THEME": "dark",
                "NINI_LANG": "zh",
                "NINI_HOME": "/tmp/nini-mouse-home",
                "PYTHONPATH": str(ROOT),
                "PYTHONUNBUFFERED": "1",
                PROBE_ENV: str(probe_w),
            }
        )
        self.probe: dict[str, Any] = {}
        self.output = bytearray()
        self.proc = subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--child"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            env=env,
            pass_fds=(probe_w,),
        )
        os.close(slave)
        os.close(probe_w)
        self.probe_fd = probe_r
        os.set_blocking(master, False)
        os.set_blocking(probe_r, False)
        self.master = master
        self._buf = b""

    def pump(self, timeout: float = 0.02) -> None:
        ready, _, _ = select.select([self.master, self.probe_fd], [], [], timeout)
        for fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                continue
            if not data:
                continue
            if fd == self.master:
                self.output.extend(data)
            else:
                self._buf += data
                while b"\n" in self._buf:
                    line, _, self._buf = self._buf.partition(b"\n")
                    try:
                        self.probe.update(json.loads(line))
                    except ValueError:
                        pass

    def wait(self, predicate, timeout: float, label: str) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump(0.02)
            if predicate():
                return True
        print(f"  FAIL wait {label}: probe={self.probe}")
        return False

    def drain(self, seconds: float = 0.25) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.pump(0.02)

    def send(self, data: str | bytes) -> None:
        os.write(self.master, data.encode() if isinstance(data, str) else data)

    def move(self, x: int, y: int) -> None:
        """SGR mouse motion (button 35 = no button) at 1-based screen cell."""

        self.send(SGR.format(button=35, x=x + 1, y=y + 1, final="M"))

    def press(self, x: int, y: int) -> None:
        self.send(SGR.format(button=0, x=x + 1, y=y + 1, final="M"))

    def release(self, x: int, y: int) -> None:
        self.send(SGR.format(button=0, x=x + 1, y=y + 1, final="m"))

    def click(self, x: int, y: int) -> None:
        self.press(x, y)
        self.drain(0.08)
        self.release(x, y)

    def osc22(self) -> list[str]:
        return [match.decode() for match in OSC22_RE.findall(bytes(self.output))]

    def close(self) -> None:
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            self.proc.kill()


CHECKS: list[tuple[str, bool]] = []


def check(label: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((label, bool(ok)))
    print(f"  {'PASS' if ok else 'FAIL'}  {label}" + (f"  · {detail}" if detail else ""))


def main() -> int:
    session = Session()
    try:
        if not session.wait(lambda: bool(session.probe), 20, "first probe"):
            print(session.output.decode("utf-8", "replace")[-3000:])
            return 1
        # Open the newest session with Enter (startup lists sessions only).
        session.send("\r")
        if not session.wait(lambda: bool(session.probe.get("prompt_xy")), 20, "transcript"):
            return 1
        session.drain(0.3)
        # The bench transcript is longer than the screen and starts at the
        # bottom; walk up until the tool card is visible.
        for _ in range(6):
            if session.probe.get("card"):
                break
            session.send("\x1b[5~")  # PageUp
            session.drain(0.2)
        card = session.probe.get("card")
        if not card:
            print(f"  FAIL no visible tool card: {session.probe}")
            return 1

        # -- 1. pointer state machine -----------------------------------
        prompt_x, prompt_y = session.probe["prompt_xy"]
        prose = (60, 5)
        row = (10, 3)
        card_x, card_y = card

        session.move(prompt_x, prompt_y)
        session.drain(0.15)
        check("输入 → text", session.probe.get("shape") == "text", session.probe.get("shape", ""))

        session.move(*prose)
        session.drain(0.15)
        check("正文 → default", session.probe.get("shape") == "default")

        session.move(*row)
        session.drain(0.15)
        check("会话行 → pointer", session.probe.get("shape") == "pointer")

        session.move(*prose)
        session.drain(0.15)
        check(
            "回到正文 → default（不再粘住手型）",
            session.probe.get("shape") == "default",
        )

        session.move(card_x, card_y)
        session.drain(0.15)
        check("工具卡 → pointer", session.probe.get("shape") == "pointer", f"@({card_x},{card_y})")

        session.move(card_x + 6, card_y)
        session.drain(0.15)
        check("卡内滑动不重复写", len(session.probe.get("writes", [])) == 5)

        session.move(*prose)
        session.drain(0.15)
        session.move(prompt_x, prompt_y)
        session.drain(0.2)
        writes = session.probe.get("writes", [])
        check(
            "OSC 22 只在翻转时写（text→default→pointer→default→pointer→default→text）",
            writes
            == ["text", "default", "pointer", "default", "pointer", "default", "text"],
            str(writes),
        )
        wire = session.osc22()
        check(
            "pty 线上序列与内部状态一致",
            wire == writes[: len(wire)] and wire[-1] == "text",
            f"{len(wire)} 条",
        )

        # -- 2. drag select + copy --------------------------------------
        prose_x, prose_y = session.probe.get("prose_xy") or (40, 8)
        session.press(prose_x, prose_y)
        session.drain(0.05)
        session.send(SGR.format(button=32, x=prose_x + 20, y=prose_y + 2, final="M"))
        session.drain(0.05)
        session.send(SGR.format(button=32, x=prose_x + 34, y=prose_y + 3, final="M"))
        session.drain(0.05)
        session.release(prose_x + 34, prose_y + 3)
        session.drain(0.25)
        selected = session.probe.get("sel", "")
        check("拖选得到文本", bool(selected.strip()), repr(selected[:60]))

        session.send("\x03")  # ctrl+c
        session.drain(0.4)
        word = selected.strip().splitlines()[0] if selected.strip() else ""
        word = word.strip()[:8] if word else ""
        check("ctrl+c 没有退出/清空", session.probe.get("stack") == 1)
        check("ctrl+c 没有清空选区", bool(session.probe.get("sel")))

        pasted = subprocess.run(["pbpaste"], capture_output=True, text=True, check=False)
        check(
            "pbpaste 与选区一致",
            bool(word) and word in pasted.stdout,
            repr(pasted.stdout[:60]),
        )

        # -- 3. scrim click closes the palette --------------------------
        session.send("\x10")  # ctrl+p
        session.drain(0.4)
        check("命令面板已打开", session.probe.get("stack") == 2)
        check("打开弹窗后指针复位", session.probe.get("shape") == "default")
        session.move(1, 1)
        session.drain(0.1)
        session.click(1, 1)  # backdrop
        session.drain(0.4)
        check("点遮罩关闭", session.probe.get("stack") == 1)
        check("关闭后焦点回到输入", session.probe.get("focus") == "PromptArea")

        session.move(prompt_x, prompt_y)
        session.drain(0.2)
        check("关闭后指针恢复 text", session.probe.get("shape") == "text")
        check(
            "最终恢复到 default/文本且没有残留 pointer",
            session.probe.get("shape") != "pointer",
            session.probe.get("shape", ""),
        )
    finally:
        session.close()

    failed = [label for label, ok in CHECKS if not ok]
    print(f"\n{len(CHECKS) - len(failed)}/{len(CHECKS)} checks passed")
    return 0 if not failed else 1


if __name__ == "__main__":
    if "--child" in sys.argv:
        raise SystemExit(run_child())
    raise SystemExit(main())
