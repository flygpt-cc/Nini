#!/usr/bin/env python3
"""E2E: two real `opencode acp` agents behind one nini daemon (ADR-0006).

This drives the *real* stack — no stub, no fake model, no hand-written adapter
frame. Topology (loopback only, temp home, ports 4097/4098)::

    this script ── HTTP/WS ──► nini-service (temp NINI_HOME, AgentRouter)
                                  │
                                  ├─ alpha: python -m nini_acp_bridge ─┐
                                  └─ beta : python -m nini_acp_bridge ─┤
                                                                        ▼
                                                          opencode acp (v2.2.5)
                                                          deepseek-mainland/deepseek-flash

What it proves, in order:

1. a temperature-controlled ``config.toml`` with ``[[runtime.agents]]`` boots the
   daemon into adapter mode and exposes ``agents.multi`` / ``agents.items``;
2. ``POST /api/sessions {"agent": "beta"}`` binds the session to beta and the
   create response, ``GET /api/sessions/{id}`` and ``snapshot.session`` agree;
3. a prompt really reaches ``opencode acp`` and the event envelope is tagged
   ``agent=beta`` all the way to ``turn.finished{reason: completed}``, with the
   assistant text visible through ``GET /api/sessions/{id}/messages``;
4. a session created without ``agent`` binds the default (``alpha``) and its
   events are tagged ``agent=alpha``.

Isolation is a hard requirement: the script never touches ``~/.nini``. It creates
its own ``NINI_HOME``, points every bridge ``--state-dir`` into that home, and
tears down the service plus every descendant bridge/opencode process afterwards
(including the ones started in a separate session by ``start_new_session``).

    .venv/bin/python scripts/e2e_acp_agent.py
    .venv/bin/python scripts/e2e_acp_agent.py --verbose --keep

Exit code 0 only when every assertion holds. On failure the daemon log tail
(which carries the bridge/ACP stderr, i.e. the original ACP error text) is
printed, and the temp home is kept when ``--keep`` is passed.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import websockets

ROOT = Path(__file__).resolve().parent.parent
VENV_PYTHON = ROOT / ".venv" / "bin" / "python"
VENV_NINI = ROOT / ".venv" / "bin" / "nini"
#: Model opencode is already configured for (see ~/.config/opencode/opencode.json).
MODEL = "deepseek-mainland/deepseek-flash"
#: The production checkout is the workspace the agents run in (task requirement).
WORKSPACE = Path("/Users/jerry/nini")
PROMPT = "Reply with exactly the word ok. No tools."
ALLOWED_PORTS = (4097, 4098)
INFO_TIMEOUT = 150.0
TURN_TIMEOUT = 240.0
CORE_EVENTS = ("turn.started", "part.delta", "message.completed", "turn.finished")


class E2EFailure(RuntimeError):
    """One assertion or setup step failed; the message is the reason."""


def need(condition: object, message: str) -> None:
    if not condition:
        raise E2EFailure(message)


# --------------------------------------------------------------------------
# small process / socket helpers (no third-party dependency)
# --------------------------------------------------------------------------
def _alive(pid: int | None) -> bool:
    if pid is None:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _port_open(port: int, host: str = "127.0.0.1") -> bool:
    with socket.socket() as probe:
        probe.settimeout(0.3)
        try:
            probe.connect((host, port))
        except OSError:
            return False
    return True


def _ps_rows() -> list[tuple[int, int, str]]:
    """``(pid, ppid, command)`` for every process; empty when ps is unavailable."""
    try:
        out = subprocess.run(
            ["ps", "-axo", "pid=,ppid=,command="],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    rows: list[tuple[int, int, str]] = []
    for line in out.splitlines():
        parts = line.strip().split(maxsplit=2)
        if len(parts) < 3:
            continue
        try:
            pid, ppid = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        rows.append((pid, ppid, parts[2]))
    return rows


def _descendants(root: int) -> list[int]:
    children: dict[int, list[int]] = defaultdict(list)
    for pid, ppid, _ in _ps_rows():
        children[ppid].append(pid)
    seen: set[int] = set()
    stack = list(children.get(root, []))
    out: list[int] = []
    while stack:
        pid = stack.pop()
        if pid in seen or pid == root:
            continue
        seen.add(pid)
        out.append(pid)
        stack.extend(children.get(pid, []))
    return out


def _signal(pid: int, sig: int) -> None:
    with contextlib.suppress(ProcessLookupError, PermissionError):
        os.kill(pid, sig)


def _terminate_tree(pid: int | None, grace: float = 8.0) -> list[int]:
    """SIGTERM the tree rooted at *pid*, then SIGKILL whatever survives."""
    if pid is None or not _alive(pid):
        return []
    targets = [*_descendants(pid), pid]
    with contextlib.suppress(ProcessLookupError, PermissionError):
        if os.getpgid(pid) == pid:  # only when we really own a whole group
            os.killpg(pid, signal.SIGTERM)
    for target in targets:
        _signal(target, signal.SIGTERM)
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline and any(_alive(p) for p in targets):
        time.sleep(0.1)
    stubborn = [p for p in targets if _alive(p)]
    for target in stubborn:
        _signal(target, signal.SIGKILL)
    time.sleep(0.2)
    return [p for p in targets if _alive(p)]


def _sweep_marker(marker: str, rounds: int = 20) -> list[int]:
    """Kill every process whose command line carries *marker* (the temp home)."""
    own = os.getpid()
    for _ in range(rounds):
        rows = [r for r in _ps_rows() if marker in r[2] and r[0] != own]
        if not rows:
            return []
        for pid, _, _ in rows:
            _signal(pid, signal.SIGTERM)
        time.sleep(0.1)
    leftover = [pid for pid, _, cmd in _ps_rows() if marker in cmd and pid != own]
    for pid in leftover:
        _signal(pid, signal.SIGKILL)
    time.sleep(0.2)
    return [pid for pid, _, cmd in _ps_rows() if marker in cmd and pid != own]


def _listener_pid(port: int) -> int | None:
    try:
        out = subprocess.run(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not out:
        return None
    with contextlib.suppress(ValueError):
        return int(out.splitlines()[0])
    return None


def _cmdline(pid: int) -> str:
    for row_pid, _, cmd in _ps_rows():
        if row_pid == pid:
            return cmd
    return ""


# --------------------------------------------------------------------------
# service lifecycle
# --------------------------------------------------------------------------
@dataclass
class Service:
    pid: int | None
    mode: str
    log_path: Path
    note: str = ""
    adopted: bool = False


def _health(port: int) -> bool:
    try:
        response = httpx.get(f"http://127.0.0.1:{port}/health", timeout=1.0, trust_env=False)
    except httpx.HTTPError:
        return False
    return response.status_code == 200


def _wait_health(port: int, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if _health(port):
            return True
        time.sleep(0.2)
    return False


def _read_pid(path: Path) -> int | None:
    try:
        return int(path.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _log_tail(path: Path, lines: int = 60) -> str:
    try:
        content = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return "(no log)"
    return "\n".join(content[-lines:]) if content else "(empty log)"


def _adopt_listener(port: int) -> int | None:
    """PID of a nini_service bound to our temp port, when the pid file was lost."""
    pid = _listener_pid(port)
    if pid is None:
        return None
    cmd = _cmdline(pid)
    if "nini_service" in cmd and str(port) in cmd:
        return pid
    return None


def start_service(home: Path, workspace: Path, port: int, verbose: bool) -> Service:
    log_path = home / "logs" / "service.log"
    log_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    env = os.environ.copy()
    env["NINI_HOME"] = str(home)
    env.pop("NINI_SERVICE_URL", None)

    nini_bin = str(VENV_NINI) if VENV_NINI.exists() else shutil.which("nini")
    attempt = ""
    if nini_bin:
        argv = [
            nini_bin,
            "serve",
            "--detach",
            "--port",
            str(port),
            "--workspace",
            str(workspace),
        ]
        if verbose:
            print(f"      $ NINI_HOME={home} {' '.join(argv)}", flush=True)
        detach_rc: int | None = None
        try:
            done = subprocess.run(argv, capture_output=True, text=True, timeout=120, env=env)
            detach_rc = done.returncode
            attempt = (done.stdout + done.stderr).strip()
        except (OSError, subprocess.SubprocessError) as exc:
            attempt = f"{type(exc).__name__}: {exc}"
        # `nini serve --detach` only waits 15s; a cold opencode probe can take
        # longer and leaves the daemon running with its pid file removed.
        if _wait_health(port, 60 if detach_rc == 0 else 30):
            pid = _read_pid(home / "service.pid")
            adopted = False
            if pid is None or not _alive(pid):
                pid = _adopt_listener(port)
                adopted = pid is not None
            if pid is not None:
                return Service(
                    pid=pid,
                    mode="nini serve --detach",
                    log_path=log_path,
                    note=attempt,
                    adopted=adopted,
                )
        # The detached process may still be booting; give it one more window
        # before falling back, then make sure it is not left holding the port.
        if _wait_health(port, 20):
            pid = _adopt_listener(port) or _read_pid(home / "service.pid")
            if pid is not None:
                return Service(
                    pid=pid,
                    mode="nini serve --detach (late)",
                    log_path=log_path,
                    note=attempt,
                )
        detached_pid = _read_pid(home / "service.pid")
        _terminate_tree(detached_pid)
        _sweep_marker(str(home))
        if verbose and attempt:
            print(f"      detach output: {attempt}", flush=True)

    # Fallback: start nini_service ourselves (same 0.4.6 code from this venv).
    python = str(VENV_PYTHON) if VENV_PYTHON.exists() else sys.executable
    argv = [
        python,
        "-m",
        "nini_service",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--workspace",
        str(workspace),
    ]
    if verbose:
        print(f"      fallback: NINI_HOME={home} {' '.join(argv)}", flush=True)
    with log_path.open("ab") as handle:
        process = subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=handle,
            stderr=subprocess.STDOUT,
            env=env,
            start_new_session=True,
        )
    if not _wait_health(port, 120):
        _terminate_tree(process.pid)
        raise E2EFailure(
            f"service never became healthy on port {port}\n"
            f"--- {log_path} ---\n{_log_tail(log_path)}"
        )
    return Service(pid=process.pid, mode="direct nini_service", log_path=log_path)


def write_config(home: Path, workspace: Path) -> str:
    """Render the two-agent config; every bridge state dir stays inside *home*."""
    python = str(VENV_PYTHON) if VENV_PYTHON.exists() else sys.executable
    model = MODEL

    def block(agent_id: str, label: str) -> str:
        command = [
            python,
            "-m",
            "nini_acp_bridge",
            "--acp-command",
            "opencode acp",
            "--model",
            model,
            # The bridge's own ACP default is 30s; a real model turn may be slower
            # and the daemon already allows 180s, so keep the two budgets aligned.
            "--request-timeout",
            "180",
            # Never write seq.json to ~/.nini: one private dir per agent.
            "--state-dir",
            str(home / f"acp-{agent_id}"),
        ]
        return (
            "\n[[runtime.agents]]\n"
            f'id = "{agent_id}"\n'
            f'name = "{label}"\n'
            f"command = {json.dumps(command)}\n"
            f"cwd = {json.dumps(str(workspace))}\n"
            "handshake_timeout = 60\n"
            "request_timeout = 180\n"
        )

    body = (
        "# generated by scripts/e2e_acp_agent.py; never points at ~/.nini\n"
        "[runtime]\n"
        'kind = "adapter"\n'
        'default = "alpha"\n'
        + block("alpha", "OpenCode A")
        + block("beta", "OpenCode B")
    )
    (home / "config.toml").write_text(body, encoding="utf-8")
    os.chmod(home / "config.toml", 0o600)
    return body


def wait_token(home: Path, timeout: float = 30.0) -> str:
    path = home / "token"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            token = path.read_text(encoding="utf-8").strip()
        except OSError:
            token = ""
        if token:
            return token
        time.sleep(0.1)
    raise E2EFailure(f"token file never appeared at {path}")


# --------------------------------------------------------------------------
# websocket event feed
# --------------------------------------------------------------------------
class EventFeed:
    """Reads every frame into a list; `wait_since` polls that list by index."""

    def __init__(self, socket: Any) -> None:
        self.socket = socket
        self.events: list[dict[str, Any]] = []
        self._task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self._pump(), name="e2e-acp-events")

    async def _pump(self) -> None:
        with contextlib.suppress(Exception):
            async for raw in self.socket:
                try:
                    event = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                if isinstance(event, dict):
                    self.events.append(event)

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
            self._task = None

    async def wait_since(
        self,
        base: int,
        predicate: Any,
        timeout: float,
        label: str,
    ) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        index = base
        while True:
            while index < len(self.events):
                event = self.events[index]
                index += 1
                if predicate(event):
                    return event
            if loop.time() >= deadline:
                tail = ", ".join(str(e.get("type")) for e in self.events[-10:]) or "(none)"
                raise E2EFailure(
                    f"timed out after {timeout:.0f}s waiting for {label}; tail: {tail}"
                )
            await asyncio.sleep(0.05)


def compress_sequence(types: list[str]) -> str:
    groups: list[list[Any]] = []
    for name in types:
        if groups and groups[-1][0] == name:
            groups[-1][1] += 1
        else:
            groups.append([name, 1])
    return " -> ".join(name if count == 1 else f"{name} x{count}" for name, count in groups)


# --------------------------------------------------------------------------
# HTTP helpers
# --------------------------------------------------------------------------
async def wait_info(api: httpx.AsyncClient, service: Service, timeout: float) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    last = "no response"
    while loop.time() < deadline:
        if service.pid is not None and not _alive(service.pid):
            raise E2EFailure(
                f"service pid {service.pid} exited before /api/info\n"
                f"--- {service.log_path} ---\n{_log_tail(service.log_path)}"
            )
        try:
            response = await api.get("/api/info")
            if response.status_code == 200:
                return response.json()
            last = f"HTTP {response.status_code}: {response.text[:300]}"
        except httpx.HTTPError as exc:
            last = f"{type(exc).__name__}: {exc}"
        await asyncio.sleep(0.25)
    raise E2EFailure(f"/api/info never became ready: {last}")


async def get_json(api: httpx.AsyncClient, path: str) -> Any:
    response = await api.get(path)
    need(
        response.status_code == 200,
        f"GET {path} -> {response.status_code}: {response.text[:300]}",
    )
    return response.json()


# --------------------------------------------------------------------------
# one scenario: create session → prompt → assert the whole turn
# --------------------------------------------------------------------------
async def run_turn(
    api: httpx.AsyncClient,
    feed: EventFeed,
    session_id: str,
    expected_agent: str,
    step: str,
) -> dict[str, Any]:
    base = len(feed.events)
    response = await api.post(f"/api/sessions/{session_id}/prompt", json={"text": PROMPT})
    need(
        response.status_code == 200,
        f"prompt -> {response.status_code}: {response.text[:300]}",
    )
    posted = response.json()
    need(posted.get("message_id"), f"prompt response has no message_id: {posted}")

    finished = await feed.wait_since(
        base,
        lambda event: (
            event.get("session") == session_id and event.get("type") == "turn.finished"
        ),
        TURN_TIMEOUT,
        f"turn.finished for {session_id}",
    )
    events = [
        event
        for event in list(feed.events)[base:]
        if event.get("session") == session_id
    ]
    types = [str(event.get("type")) for event in events]
    print(f"      {step} event sequence: {compress_sequence(types)}", flush=True)
    print(f"      {step} raw types ({len(types)}): {', '.join(types)}", flush=True)
    agents_seen = sorted(
        {str(event.get("agent")) for event in events if event.get("agent") is not None}
    )
    print(
        f"      {step} agents on events: {agents_seen} "
        f"(turn.finished.agent={finished.get('agent')!r})",
        flush=True,
    )

    missing = [name for name in CORE_EVENTS if name not in types]
    need(not missing, f"{step} turn is missing events {missing}; saw {types}")
    wrong = [
        (str(event.get("type")), event.get("agent"))
        for event in events
        if event.get("type") in CORE_EVENTS and event.get("agent") != expected_agent
    ]
    need(not wrong, f"{step} events carry the wrong agent: {wrong}")
    need(
        finished.get("agent") == expected_agent,
        f"{step} turn.finished agent={finished.get('agent')!r}, expected {expected_agent!r}",
    )

    data = finished.get("data") or {}
    print(
        f"      {step} turn.finished: reason={data.get('reason')!r} "
        f"steps={data.get('steps')!r} duration_ms={data.get('duration_ms')!r} "
        f"error={data.get('error')!r}",
        flush=True,
    )
    need(
        data.get("reason") == "completed",
        f"{step} turn.finished reason={data.get('reason')!r} "
        f"error={data.get('error')!r} (agent={finished.get('agent')!r})",
    )

    messages = (await get_json(api, f"/api/sessions/{session_id}/messages"))["items"]
    assistants = [message for message in messages if message.get("role") == "assistant"]
    need(assistants, f"{step} session has no assistant message")
    last = assistants[-1]
    text = "".join(
        str(part.get("text") or "")
        for part in last.get("parts") or []
        if part.get("type") == "text"
    ).strip()
    print(f"      {step} last assistant text: {text!r}", flush=True)
    need("ok" in text.lower(), f"{step} assistant text {text!r} does not contain 'ok'")
    return {
        "session": session_id,
        "agent": finished.get("agent"),
        "reason": data.get("reason"),
        "text": text,
        "types": types,
    }


async def scenario(
    api: httpx.AsyncClient,
    feed: EventFeed,
    *,
    label: str,
    request_agent: str | None,
    expected_agent: str,
    step: str,
) -> dict[str, Any]:
    body: dict[str, Any] = {"title": f"acp-e2e-{label}", "cwd": str(WORKSPACE)}
    if request_agent is not None:
        body["agent"] = request_agent
    response = await api.post("/api/sessions", json=body)
    need(
        response.status_code == 201,
        f"create session -> {response.status_code}: {response.text[:300]}",
    )
    created = response.json()
    session_id = created.get("id")
    need(session_id, f"create session response has no id: {created}")
    need(
        created.get("agent") == expected_agent,
        f"{step} create response agent={created.get('agent')!r}, "
        f"expected {expected_agent!r}",
    )
    fetched = await get_json(api, f"/api/sessions/{session_id}")
    need(
        fetched.get("agent") == expected_agent,
        f"{step} GET session agent={fetched.get('agent')!r}",
    )
    snapshot = await get_json(api, f"/api/sessions/{session_id}/snapshot")
    need(
        (snapshot.get("session") or {}).get("agent") == expected_agent,
        f"{step} snapshot.session.agent="
        f"{(snapshot.get('session') or {}).get('agent')!r}",
    )
    print(
        f"      {step} session {session_id}: create/get/snapshot all say "
        f"agent={expected_agent} (request agent={request_agent!r})",
        flush=True,
    )
    result = await run_turn(api, feed, session_id, expected_agent, step)
    result.update({"title": body["title"], "request_agent": request_agent})
    return result


# --------------------------------------------------------------------------
# main
# --------------------------------------------------------------------------
async def run(args: argparse.Namespace, home: Path, port: int) -> dict[str, Any]:
    service: Service | None = None
    summary: dict[str, Any] = {}
    try:
        print(f"[1/8] temp NINI_HOME: {home}", flush=True)
        config = write_config(home, WORKSPACE)
        print(
            "      config.toml: runtime.kind=adapter default=alpha "
            "agents=alpha,beta model=" + MODEL,
            flush=True,
        )
        if args.verbose:
            print(config, flush=True)

        print(f"[2/8] starting service on 127.0.0.1:{port} (workspace {WORKSPACE})", flush=True)
        service = start_service(home, WORKSPACE, port, args.verbose)
        adopted = " (adopted listener, pid file was lost)" if service.adopted else ""
        print(
            f"      started via {service.mode}{adopted}: pid={service.pid} "
            f"log={service.log_path}",
            flush=True,
        )

        token = wait_token(home)
        headers = {"Authorization": f"Bearer {token}"}
        timeout = httpx.Timeout(30.0, read=300.0)
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{port}",
            headers=headers,
            timeout=timeout,
            trust_env=False,
        ) as api:
            print("[3/8] asserting /api/info advertises the multi-agent catalogue", flush=True)
            info = await wait_info(api, service, INFO_TIMEOUT)
            capabilities = info.get("capabilities") or []
            agents = info.get("agents") or {}
            items = {str(item.get("id")): item for item in agents.get("items") or []}
            print(
                f"      runtime={info.get('runtime')!r} "
                f"runtime_error={info.get('runtime_error')!r}",
                flush=True,
            )
            print(f"      capabilities={capabilities}", flush=True)
            running = {key: value.get("running") for key, value in items.items()}
            print(
                f"      agents.default={agents.get('default')!r} "
                f"items={sorted(items)} running={running}",
                flush=True,
            )
            need(
                info.get("runtime") == "adapter",
                f"runtime is {info.get('runtime')!r}, not adapter",
            )
            need("agents.multi" in capabilities, "capabilities do not include agents.multi")
            need(agents.get("default") == "alpha", f"agents.default is {agents.get('default')!r}")
            need(set(items) == {"alpha", "beta"}, f"agents.items ids are {sorted(items)}")
            need(bool(items["alpha"].get("default")), "alpha is not marked default")
            need(not items["beta"].get("default"), "beta is wrongly marked default")
            if info.get("runtime_error"):
                raise E2EFailure(
                    f"daemon fell back after an adapter error: {info['runtime_error']}"
                )

            ws_url = f"ws://127.0.0.1:{port}/ws?since=0&token={token}"
            async with websockets.connect(
                ws_url,
                open_timeout=20,
                ping_interval=None,
                max_size=None,
            ) as socket:
                feed = EventFeed(socket)
                await feed.start()
                try:
                    hello = await feed.wait_since(
                        0,
                        lambda event: event.get("type") == "server.hello",
                        15,
                        "server.hello",
                    )
                    print(
                        f"      ws connected: {hello.get('type')} seq={hello.get('seq')!r}",
                        flush=True,
                    )

                    print("[4/8] creating a session bound to beta", flush=True)
                    print("[5/8] prompting beta and waiting for turn.finished", flush=True)
                    beta = await scenario(
                        api,
                        feed,
                        label="beta",
                        request_agent="beta",
                        expected_agent="beta",
                        step="beta",
                    )
                    summary["beta"] = beta

                    print(
                        "[6/8] creating a default session (no agent) and prompting it",
                        flush=True,
                    )
                    print("[7/8] asserting the default binding is alpha", flush=True)
                    alpha = await scenario(
                        api,
                        feed,
                        label="alpha",
                        request_agent=None,
                        expected_agent="alpha",
                        step="alpha",
                    )
                    summary["alpha"] = alpha
                finally:
                    await feed.stop()
        return summary
    finally:
        print("[8/8] cleanup", flush=True)
        stop_service(service, home, port, args.keep)


def stop_service(service: Service | None, home: Path, port: int, keep: bool) -> None:
    before = [pid for pid, _, cmd in _ps_rows() if str(home) in cmd and pid != os.getpid()]
    stubborn: list[int] = []
    if service is not None and service.pid is not None:
        stubborn = _terminate_tree(service.pid)
    _sweep_marker(str(home))
    # A daemon whose pid file was lost can still hold the port. Only adopt/kill a
    # listener that is demonstrably a nini_service on *our* port; never an
    # unrelated process that happened to grab it after us.
    if _port_open(port):
        listener = _listener_pid(port)
        if listener is not None:
            command = _cmdline(listener)
            if "nini_service" in command and str(port) in command:
                stubborn.extend(_terminate_tree(listener))
        time.sleep(0.5)
    time.sleep(0.2)
    residual = [pid for pid, _, cmd in _ps_rows() if str(home) in cmd and pid != os.getpid()]
    residual += [pid for pid in stubborn if _alive(pid)]
    port_free = not _port_open(port)
    print(
        f"      service pid={getattr(service, 'pid', None)} stopped; "
        f"processes matching temp home before={len(before)} after={len(residual)}",
        flush=True,
    )
    print(f"      residual processes (pgrep-equivalent): {residual or 'none'}", flush=True)
    print(f"      port {port} free: {port_free}", flush=True)
    if keep:
        print(
            f"      --keep: temp home kept at {home} "
            f"(throwaway token + logs; delete when done)",
            flush=True,
        )
        return
    shutil.rmtree(home, ignore_errors=True)
    print(f"      temp home deleted: {not home.exists()}", flush=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="e2e_acp_agent",
        description="Drive two real opencode ACP agents through a temp nini daemon",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=ALLOWED_PORTS[0],
        choices=ALLOWED_PORTS,
        help="loopback port for the temp daemon (default 4097)",
    )
    parser.add_argument(
        "--keep",
        action="store_true",
        help="keep the temp NINI_HOME (logs + token) after the run for debugging",
    )
    parser.add_argument(
        "--verbose",
        "-v",
        action="store_true",
        help="print config and subprocess argv",
    )
    return parser


def pick_port(preferred: int) -> int:
    candidates = [preferred, *(port for port in ALLOWED_PORTS if port != preferred)]
    for port in candidates:
        if not _port_open(port):
            return port
    raise E2EFailure(f"both e2e ports {ALLOWED_PORTS} are already in use")


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    home = Path(tempfile.mkdtemp(prefix="nini-acp-e2e-"))
    try:
        port = pick_port(args.port)
    except E2EFailure as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        shutil.rmtree(home, ignore_errors=True)
        return 1
    if not WORKSPACE.is_dir():
        print(f"FAIL: workspace {WORKSPACE} is missing", file=sys.stderr)
        shutil.rmtree(home, ignore_errors=True)
        return 1
    started = time.monotonic()
    try:
        summary = asyncio.run(run(args, home, port))
    except E2EFailure as exc:
        print(f"\nFAIL: {exc}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        print("\ninterrupted", file=sys.stderr, flush=True)
        return 130
    except Exception as exc:  # noqa: BLE001 - surface the original traceback + reason
        print(f"\nFAIL: unexpected {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        traceback.print_exc()
        return 1
    elapsed = time.monotonic() - started
    print("\nPASS — real opencode ACP agents behind one nini daemon", flush=True)
    print(
        f"  beta : session={summary['beta']['session']} agent={summary['beta']['agent']} "
        f"reason={summary['beta']['reason']} text={summary['beta']['text']!r}",
        flush=True,
    )
    print(
        f"  alpha: session={summary['alpha']['session']} agent={summary['alpha']['agent']} "
        f"reason={summary['alpha']['reason']} text={summary['alpha']['text']!r}",
        flush=True,
    )
    print(f"  elapsed: {elapsed:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
