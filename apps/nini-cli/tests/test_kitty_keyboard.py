"""iTerm2 IME + kitty keyboard protocol: disabled before Textual imports.

iTerm2 sends a kitty CSI-u sequence with associated text when an IME candidate
is committed (``ESC[13;;100:102:115:102u``).  Textual 8.2.8 enables the protocol
on startup but does not parse that form, so the raw bytes are inserted into the
prompt.  The CLI must set ``TEXTUAL_DISABLE_KITTY_KEY=1`` before *any*
``import textual`` (Textual reads the flag once, in ``textual.constants``).

The pty test drives the **real** ``run_tui()`` child: the startup byte stream
must contain no kitty-enable sequence (``ESC[>…u``), and an ``ESC\\r``
alt-enter must be recognised as the priority send (it reaches the no-session
path and reports the failed session creation, instead of inserting a newline).
"""

from __future__ import annotations

import json
import os
import pty
import select
import signal
import struct
import subprocess  # noqa: S404 — fixed argv children, real pty
import sys
import termios
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
CLI = REPO / "apps" / "nini-cli"


def _clean_env(**extra: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k != "TEXTUAL_DISABLE_KITTY_KEY"}
    env.update(extra)
    env["PYTHONPATH"] = str(CLI)
    return env


def _run_python(source: str, *, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - fixed argv
        [sys.executable, "-c", source],
        cwd=CLI,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def test_disable_flag_is_set_before_textual_is_imported() -> None:
    source = (
        "import json, os\n"
        "import nini_cli  # noqa: F401 — must run before textual\n"
        "import textual.constants as constants\n"
        "print(json.dumps({\n"
        "    'env': os.environ.get('TEXTUAL_DISABLE_KITTY_KEY'),\n"
        "    'constant': bool(constants.DISABLE_KITTY_KEY),\n"
        "}))\n"
    )
    completed = _run_python(source, env=_clean_env())
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout)
    assert result["env"] == "1"
    assert result["constant"] is True


def test_explicit_user_value_is_not_overwritten() -> None:
    source = (
        "import json, os\n"
        "import nini_cli  # noqa: F401\n"
        "import textual.constants as constants\n"
        "print(json.dumps({\n"
        "    'env': os.environ.get('TEXTUAL_DISABLE_KITTY_KEY'),\n"
        "    'constant': bool(constants.DISABLE_KITTY_KEY),\n"
        "}))\n"
    )
    completed = _run_python(
        source, env=_clean_env(TEXTUAL_DISABLE_KITTY_KEY="0")
    )
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout)
    assert result["env"] == "0"  # setdefault did not clobber the user's choice
    assert result["constant"] is False


class _Pty:
    """A real TUI child on a pty with a non-blocking byte reader."""

    def __init__(self, env: dict[str, str]) -> None:
        self.master, slave = pty.openpty()
        # Real window size, otherwise Textual sees a 0×0 terminal.
        import fcntl

        fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", 34, 110, 0, 0))
        self.proc = subprocess.Popen(  # noqa: S603 - fixed argv
            [sys.executable, "-c", "from nini_cli.tui_main import run_tui; run_tui()"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            cwd=CLI,
            env=env,
            preexec_fn=os.setsid,
        )
        os.close(slave)
        os.set_blocking(self.master, False)
        self.raw = b""

    def drain(self, seconds: float = 0.2) -> None:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            ready, _, _ = select.select([self.master], [], [], 0.05)
            if not ready:
                continue
            try:
                chunk = os.read(self.master, 65536)
            except OSError:
                return
            if not chunk:
                return
            self.raw += chunk

    def text(self) -> str:
        cleaned = self.raw
        # Strip CSI / OSC sequences so needles match the visible screen.
        import re

        cleaned = re.sub(
            rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07", b"", cleaned
        )
        return cleaned.decode("utf-8", "replace").replace("\r", "")

    def wait_for(self, needle: str, timeout: float = 20.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if needle in self.text():
                return True
            self.drain(0.2)
        return False

    def send(self, data: str, *, pause: float = 0.35) -> None:
        os.write(self.master, data.encode("utf-8"))
        self.drain(pause)

    def close(self) -> None:
        try:
            os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def test_real_tui_has_no_kitty_enable_and_alt_enter_is_recognised(tmp_path: Path) -> None:
    env = _clean_env(
        TERM="xterm-256color",
        COLUMNS="110",
        LINES="34",
        NINI_HOME=str(tmp_path),
        # A dead service keeps bootstrap fast; the TUI still paints and accepts
        # keys.  No auto-start so nothing is spawned behind our back.
        NINI_SERVICE_URL="http://127.0.0.1:1",
        NINI_NO_AUTO_START="1",
        NINI_LANG="zh",
        NINI_THEME="dark",
    )
    term = _Pty(env)
    try:
        assert term.wait_for("Nini", timeout=25), term.text()[-2000:]
        # The kitty progressive-enhancement enable sequence must be absent.
        assert b"\x1b[>" not in term.raw, "kitty keyboard protocol was enabled"

        # Typing reaches the prompt; no turn is running yet.
        term.send("abc", pause=0.5)
        assert "abc" in term.text()
        assert "思考中" not in term.text()

        # Alt+Enter = ESC CR.  With no session it runs the priority send path,
        # which starts a turn and then fails with "no session" — proof the key
        # was parsed as alt+enter, not inserted as a newline (which would leave
        # the status line idle).
        term.send("\x1b\r", pause=1.0)
        assert term.wait_for("失败:", timeout=10), term.text()[-2000:]
        # Still no kitty enable anywhere in the stream (some drivers re-send it
        # after a resize); with the flag it must never appear.
        assert b"\x1b[>" not in term.raw
    finally:
        term.close()
