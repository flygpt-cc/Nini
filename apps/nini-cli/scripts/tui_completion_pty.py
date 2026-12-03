"""Drive the real TUI on a real pty against a real daemon (completion E2E).

This is the acceptance run for the inline completion work: a real
``NiniTUIApp`` in a child process, a real pty for keystrokes, and a real
``nini-service`` behind it (temp ``NINI_HOME`` + temp workspace). Nothing is
mocked — the `/api/skills` scan, the PTY-backed `!cmd`, and ``MEMORY.md`` are
the shipped code paths.

Steps (each one prints PASS/FAIL and a one-line excerpt):

1. ``/mo``            → inline list shows 「命令」 + ``/model``
2. ``Tab`` + ``Enter``→ the model panel opens (modal, by design)
3. ``@sk``            → Skills group only
4. ``Enter``          → ``@skill:…`` inserted
5. ``@src``           → Files group lists the workspace
6. ``!echo hi``       → ``hi`` appears in the main pane
7. ``#测试结论``        → ``<NINI_HOME>/MEMORY.md`` gains a line
8. ``/wild``          → red line, draft preserved

Usage::

    uv run python apps/nini-cli/scripts/tui_completion_pty.py
"""

from __future__ import annotations

import json
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / "apps" / "nini-cli"
ANSI_RE = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Za-z0-9]")
ROWS, COLS = 34, 110


def free_port() -> int:
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class Daemon:
    def __init__(self, home: Path, workspace: Path, port: int) -> None:
        self.home = home
        self.workspace = workspace
        self.port = port
        self.proc: subprocess.Popen[bytes] | None = None

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def start(self) -> None:
        env = {
            **os.environ,
            "NINI_HOME": str(self.home),
            "NINI_LANG": "zh",
            "NINI_E2E": "off",
        }
        self.proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "nini_service",
                "--host",
                "127.0.0.1",
                "--port",
                str(self.port),
                "--workspace",
                str(self.workspace),
                "--home",
                str(self.home),
                "--no-watch",
                "--log-level",
                "warning",
            ],
            cwd=ROOT,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        import urllib.request

        deadline = time.time() + 30
        while time.time() < deadline:
            if self.proc.poll() is not None:
                error = (
                    self.proc.stderr.read().decode("utf-8", "replace")
                    if self.proc.stderr
                    else ""
                )
                raise RuntimeError(f"daemon died:\n{error}")
            try:
                with urllib.request.urlopen(f"{self.url}/health", timeout=0.5) as response:
                    if response.status == 200:
                        return
            except Exception:  # noqa: BLE001 — not up yet
                time.sleep(0.15)
        raise RuntimeError("daemon did not become healthy")

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


class Terminal:
    """A child TUI on a pty, with a non-blocking reader and a screen buffer."""

    def __init__(self, env: dict[str, str]) -> None:
        self.master, slave = pty.openpty()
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

    def drain(self, seconds: float = 0.3) -> None:
        deadline = time.time() + seconds
        while time.time() < deadline:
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

    def wait_for(self, needle: str, timeout: float = 15.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if needle in self.text():
                return True
            self.drain(0.2)
        return False

    def text(self) -> str:
        return ANSI_RE.sub(b"", self.raw).decode("utf-8", "replace").replace("\r", "")

    def send(self, data: str, *, pause: float = 0.45) -> None:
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


def excerpt(text: str, needle: str, width: int = 100) -> str:
    index = text.rfind(needle)
    if index < 0:
        return ""
    start = max(0, index - width // 2)
    return text[start : index + width].replace("\n", " ⏎ ")


def main() -> int:
    home = Path(tempfile.mkdtemp(prefix="nini-pty-home-"))
    workspace = Path(tempfile.mkdtemp(prefix="nini-pty-ws-"))
    (workspace / "src").mkdir()
    (workspace / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
    (workspace / "README.md").write_text("# demo\n", encoding="utf-8")
    skills = home / "skills"
    for name, description in (
        ("skill-runner", "Run a skill end to end"),
        ("deploy-helper", "Ship a build"),
    ):
        directory = skills / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: {description}\ntriggers: [skill]\n---\n# {name}\n",
            encoding="utf-8",
        )

    port = free_port()
    daemon = Daemon(home, workspace, port)
    terminal: Terminal | None = None
    results: list[dict[str, Any]] = []
    try:
        daemon.start()
        env = {
            **os.environ,
            "TERM": "xterm-256color",
            "COLUMNS": str(COLS),
            "LINES": str(ROWS),
            "NINI_HOME": str(home),
            "NINI_SERVICE_URL": daemon.url,
            "NINI_LANG": "zh",
            "NINI_THEME": "dark",
            "PYTHONPATH": str(CLI),
        }
        terminal = Terminal(env)
        if not terminal.wait_for("Nini", 30):
            print("FAIL: TUI never painted")
            print(terminal.text()[-2000:])
            return 1

        # 1 — `/` completion is inline (no modal), lists commands.
        terminal.send("/")
        terminal.send("mo")
        shown = terminal.wait_for("/model", 5)
        results.append(
            {
                "step": "/mo shows inline command list",
                "ok": shown and "命令" in terminal.text(),
                "excerpt": excerpt(terminal.text(), "/model"),
            }
        )

        # 2 — Tab completes, Enter runs `/model` → the model panel opens.
        terminal.send("\t")
        completed = terminal.wait_for("/model", 2) and "/model " in terminal.text()
        terminal.send("\r", pause=0.8)
        modal = terminal.wait_for("模型 / Models", 5)
        results.append(
            {
                "step": "/mo + Tab + Enter opens the model panel",
                "ok": bool(completed and modal),
                "excerpt": excerpt(terminal.text(), "模型 / Models"),
            }
        )
        terminal.send("\x1b", pause=0.4)

        # 3 — `@sk` shows the Skills group only.
        terminal.send("@")
        terminal.send("sk")
        skills_shown = terminal.wait_for("Skills", 5)
        files_header = "— 文件 —" in terminal.text()
        results.append(
            {
                "step": "@sk shows Skills only",
                "ok": skills_shown and "skill-runner" in terminal.text() and not files_header,
                "excerpt": excerpt(terminal.text(), "skill-runner"),
            }
        )

        # 4 — Enter inserts `@skill:name`.
        terminal.send("\r", pause=0.5)
        inserted = terminal.wait_for("@skill:skill-runner", 3)
        results.append(
            {
                "step": "Enter inserts @skill:name",
                "ok": inserted,
                "excerpt": excerpt(terminal.text(), "@skill:skill-runner"),
            }
        )
        terminal.send("\x03", pause=0.3)  # ctrl+c clears the draft

        # 5 — `@src` lists workspace files.
        terminal.send("@")
        terminal.send("src")
        files_shown = terminal.wait_for("src/main.py", 5)
        results.append(
            {
                "step": "@src lists workspace files",
                "ok": files_shown,
                "excerpt": excerpt(terminal.text(), "src/main.py"),
            }
        )
        terminal.send("\x1b", pause=0.3)
        terminal.send("\x03", pause=0.3)

        # 6 — `!echo hi` runs in the session PTY and prints in the main pane.
        for char in "!echo hi":
            terminal.send(char, pause=0.05)
        terminal.send("\r", pause=1.5)
        ran = terminal.wait_for("终端 · $ echo hi", 25) and terminal.text().count("hi") >= 2

        results.append(
            {
                "step": "!echo hi prints in the main pane",
                "ok": ran,
                "excerpt": excerpt(terminal.text(), "echo hi"),
            }
        )

        # 7 — `#note` appends to MEMORY.md.
        for char in "#测试结论":
            terminal.send(char, pause=0.05)
        terminal.send("\r", pause=1.0)
        saved = terminal.wait_for("已记入记忆", 10)
        memory = home / "MEMORY.md"
        content = memory.read_text(encoding="utf-8") if memory.exists() else ""
        results.append(
            {
                "step": "#note appends MEMORY.md",
                "ok": saved and content.strip() == "测试结论",
                "excerpt": f"{memory}: {content.strip()!r}",
            }
        )

        # 8 — unknown command: red line above the input, draft kept.
        for char in "/wild":
            terminal.send(char, pause=0.05)
        terminal.send("\r", pause=0.8)
        unknown = terminal.wait_for("未知命令 /wild", 5)
        results.append(
            {
                "step": "/wild is a red line and keeps the draft",
                "ok": unknown and "/wild" in terminal.text(),
                "excerpt": excerpt(terminal.text(), "未知命令 /wild"),
            }
        )

        for result in results:
            print(f"{'PASS' if result['ok'] else 'FAIL'}  {result['step']}")
            if result["excerpt"]:
                print(f"      …{result['excerpt']}…")
            if not result["ok"]:
                print("      tail: " + terminal.text()[-1800:].replace("\n", " ⏎ "))
        failed = [result for result in results if not result["ok"]]
        print(json.dumps({"steps": len(results), "failed": len(failed)}, ensure_ascii=False))
        return 0 if not failed else 1
    finally:
        if terminal is not None:
            terminal.close()
        daemon.stop()
        shutil.rmtree(home, ignore_errors=True)
        shutil.rmtree(workspace, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
