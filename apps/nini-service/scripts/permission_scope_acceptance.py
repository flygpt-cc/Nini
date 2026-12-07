"""Acceptance run for contract §23/§24 (approval scopes + the 32-round budget).

Not part of CI: it boots a **real uvicorn service** with a scripted provider,
then drives it the way a user does:

1. HTTP: one turn with three ``write`` calls, the first answered
   ``{"scope":"turn"}`` → prints the event sequence and proves the 2nd/3rd call
   never emit ``permission.requested``;
2. CLI: ``nini run`` against that same live service, answering ``A`` (every tool
   this turn) → one prompt for three tools, then a **second** ``nini run`` where
   the grant is gone and the dialog comes back;
3. budget: ten tool rounds in one turn (the old default of 8 cut this off).

Usage::

    uv run python apps/nini-service/scripts/permission_scope_acceptance.py

Exit code 0 means every check passed; the transcript is printed so the evidence
can be pasted into a report.
"""

from __future__ import annotations

import asyncio
import os
import pty
import re
import select
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import httpx
import uvicorn
from nini_core import EchoProvider, call, text_turn, tool_turn
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings

REPO = Path(__file__).resolve().parents[3]
PROMPT_MARK = "[A]"  # the CLI prompt always lists the scope letters


class Service:
    def __init__(self, workspace: Path, home: Path) -> None:
        self.workspace = workspace
        self.home = home
        self.provider = EchoProvider([])
        self.runtime = SqliteRuntime(
            db_path=home / "nini.db",
            workspace=workspace,
            provider=self.provider,
        )
        settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
        self.app = create_app(settings=settings, runtime=self.runtime)
        self.server = uvicorn.Server(
            uvicorn.Config(self.app, host="127.0.0.1", port=0, log_level="error")
        )

    async def start(self) -> None:
        # The app's lifespan starts (and stops) the injected runtime.
        task = asyncio.create_task(self.server.serve())
        for _ in range(750):
            if self.server.started:
                break
            await asyncio.sleep(0.02)
        else:  # pragma: no cover
            raise RuntimeError("service did not start")
        self._serve_task = task
        port = self.server.servers[0].sockets[0].getsockname()[1]
        self.base = f"http://127.0.0.1:{port}"
        self.token = self.app.state.token
        self.headers = {"Authorization": f"Bearer {self.token}"}

    async def stop(self) -> None:
        self.server.should_exit = True
        await asyncio.wait_for(self._serve_task, timeout=15)


def writes(*names: str) -> list:
    return [tool_turn(call("write", {"path": name, "content": "x"})) for name in names]


async def wait_pending(runtime, session_id: str, seen: set[str]) -> list[str]:
    for _ in range(750):
        rows = await runtime.pending_permissions(session_id)
        ids = [row["id"] for row in rows if row["id"] not in seen]
        if ids:
            return ids
        await asyncio.sleep(0.02)
    raise AssertionError("permission request never appeared")


async def wait_idle(api: httpx.AsyncClient, session_id: str) -> None:
    for _ in range(1500):
        data = (await api.get(f"/api/sessions/{session_id}")).json()
        if data.get("status") == "idle":
            return
        await asyncio.sleep(0.02)
    raise AssertionError("session never went idle")


def print_sequence(events: list[dict], session: str) -> None:
    print(f"  event sequence ({session}):")
    for event in events:
        kind = event["type"]
        data = event.get("data") or {}
        detail = ""
        if kind == "permission.requested":
            detail = f" tool={data['request']['tool']}"
        elif kind == "permission.resolved":
            detail = (
                f" decision={data.get('decision')} by={data.get('by')}"
                f" scope={data.get('scope')} tool={data.get('tool')}"
            )
        elif kind == "tool.call":
            detail = f" tool={data.get('tool')} input={data.get('input')}"
        elif kind == "tool.result":
            detail = f" status={data.get('status')}"
        elif kind == "message.completed":
            detail = f" error={data.get('error')} iterations={data.get('iterations')}"
        elif kind == "turn.finished":
            detail = f" reason={data.get('reason')}"
        print(f"    seq={event['seq']:>3} {kind}{detail}")


# --------------------------------------------------------------------- part 1
async def part_http_scopes(service: Service) -> str:
    print("\n[1] HTTP: three writes, the first one answered with scope=turn")
    service.provider.queue(*writes("http-a.txt", "http-b.txt", "http-c.txt"), text_turn("done"))
    async with httpx.AsyncClient(base_url=service.base, headers=service.headers, timeout=30) as api:
        session = (await api.post("/api/sessions", json={"title": "scope"})).json()["id"]
        await api.post(f"/api/sessions/{session}/prompt", json={"text": "write three"})
        seen: set[str] = set()
        request_id = (await wait_pending(service.runtime, session, seen))[0]
        seen.add(request_id)
        answer = await api.post(
            f"/api/permissions/{request_id}", json={"decision": "allow", "scope": "turn"}
        )
        print(f"  POST /api/permissions/{request_id} -> {answer.json()}")
        await wait_idle(api, session)
        events = await service.runtime.replay(0)

    requested = [e for e in events if e["type"] == "permission.requested"]
    resolved = [e for e in events if e["type"] == "permission.resolved"]
    policy = [e for e in resolved if e["data"].get("by") == "policy"]
    print_sequence(events, session)
    assert len(requested) == 1, f"expected 1 dialog, saw {len(requested)}"
    assert len(policy) == 2, f"expected 2 policy approvals, saw {len(policy)}"
    assert all(e["data"]["scope"] == "turn" and e["data"]["tool"] == "write" for e in policy)
    for name in ("http-a.txt", "http-b.txt", "http-c.txt"):
        assert (service.workspace / name).exists(), f"{name} missing"
    print("  ✓ one dialog for three writes; the 2nd/3rd were served by policy")
    return session


# --------------------------------------------------------------------- part 2
def run_cli(service: Service, prompt: str, answer: str, session: str) -> tuple[int, str]:
    """Run the real ``nini run`` in a pty and answer the first dialog."""
    env = {
        **os.environ,
        "NINI_HOME": str(service.home),
        "NINI_SERVICE_URL": service.base,
        "NINI_TOKEN": service.token,
        "NO_COLOR": "1",
        "NINI_LOCALE": "zh",
    }
    command = [
        str(REPO / ".venv" / "bin" / "nini"),
        "run",
        prompt,
        "--session",
        session,
        "--permission-timeout",
        "20",
    ]
    master, slave = pty.openpty()
    process = subprocess.Popen(
        command,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        cwd=str(service.workspace),
        close_fds=True,
    )
    os.close(slave)
    chunks: list[str] = []
    answered = False
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.2)
        if ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            chunks.append(data.decode("utf-8", "replace"))
        if not answered and PROMPT_MARK in "".join(chunks):
            os.write(master, (answer + "\n").encode())
            answered = True
        if process.poll() is not None:
            # Drain whatever is still buffered.
            while True:
                ready, _, _ = select.select([master], [], [], 0.1)
                if not ready:
                    break
                try:
                    data = os.read(master, 65536)
                except OSError:
                    break
                if not data:
                    break
                chunks.append(data.decode("utf-8", "replace"))
            break
    process.wait(timeout=30)
    os.close(master)
    output = "".join(chunks)
    assert answered, f"the CLI never asked for approval:\n{output}"
    return process.returncode, output


def dialog_count(output: str) -> int:
    """How many approval prompts the CLI rendered (one per `permission.requested`)."""
    return len(re.findall(r"请求审批|permission requested", output))


def part_cli(service: Service, session: str) -> None:
    print("\n[2] CLI: `nini run` answers A (every tool this turn)")
    service.provider.queue(*writes("cli-a.txt", "cli-b.txt", "cli-c.txt"), text_turn("done"))
    code, output = run_cli(service, "cli three writes", "A", session)
    dialogs = dialog_count(output)
    print(f"  exit={code} dialogs={dialogs}")
    for line in output.splitlines():
        if "审批" in line or "允许" in line or "rounds" in line or "轮次" in line:
            print(f"    | {line.strip()}")
    assert code == 0, output
    assert dialogs == 1, f"expected one prompt, saw {dialogs}:\n{output}"
    for name in ("cli-a.txt", "cli-b.txt", "cli-c.txt"):
        assert (service.workspace / name).exists(), f"{name} missing"
    print("  ✓ one `A` answer covered all three tools of the turn")

    print("\n[3] CLI: the next prompt is a new turn — the grant is gone")
    service.provider.queue(*writes("cli-d.txt"), text_turn("stopped"))
    code, output = run_cli(service, "one more", "N", session)
    print(f"  exit={code} dialogs={dialog_count(output)}")
    assert dialog_count(output) == 1, f"the dialog must come back:\n{output}"
    assert not (service.workspace / "cli-d.txt").exists()
    print("  ✓ turn scope expired with the turn (asked again, denied, file not written)")


# --------------------------------------------------------------------- part 4
async def part_budget(service: Service) -> None:
    print("\n[4] budget: ten tool rounds in one turn (old default 8)")
    names = [f"round-{index:02d}.txt" for index in range(10)]
    service.provider.queue(*writes(*names), text_turn("done"))
    async with httpx.AsyncClient(base_url=service.base, headers=service.headers, timeout=30) as api:
        session = (await api.post("/api/sessions", json={"title": "budget"})).json()["id"]
        await api.post(f"/api/sessions/{session}/prompt", json={"text": "ten rounds"})
        seen: set[str] = set()
        request_id = (await wait_pending(service.runtime, session, seen))[0]
        await api.post(
            f"/api/permissions/{request_id}", json={"decision": "allow", "scope": "turn"}
        )
        await wait_idle(api, session)
        events = await service.runtime.replay(0)
    missing = [name for name in names if not (service.workspace / name).exists()]
    finished = [e["data"] for e in events if e["type"] == "turn.finished"]
    print(f"  files written: {len(names) - len(missing)}/10, turn.finished={finished[-1]}")
    assert not missing, f"cut short at {10 - len(missing)} rounds: {missing}"
    assert finished[-1]["reason"] == "completed", finished[-1]
    print("  ✓ 10 rounds completed (default max_iterations=32)")


async def main() -> int:
    workspace = Path(tempfile.mkdtemp(prefix="nini-scope-ws-"))
    home = Path(tempfile.mkdtemp(prefix="nini-scope-home-"))
    print(f"workspace={workspace}\nhome={home}")
    service = Service(workspace, home)
    await service.start()
    print(f"service={service.base}")
    try:
        session = await part_http_scopes(service)
        # `nini run --session` needs the session to belong to the same daemon: it does.
        await asyncio.to_thread(part_cli, service, session)
        await part_budget(service)
    finally:
        await service.stop()
    print("\nALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
