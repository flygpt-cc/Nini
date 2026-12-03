"""Real end-to-end run: live nini-service + real NiniClient + TUI queue.

Not part of the test suite (it boots uvicorn and a Textual app), but it is the
"真跑" evidence for contract §28:

1. one slow turn is started through the real HTTP API (echo provider with a
   per-chunk delay);
2. the TUI sends a second prompt while that turn runs → ``queue:true`` → the
   service answers 202 and ``GET /queue`` shows the item;
3. the first turn finishes, the service emits ``prompt.dequeued`` and starts the
   queued prompt — the TUI row disappears and the message streams in;
4. a second slow turn is queued, then Ctrl+C aborts: the cleared draft comes
   back into the prompt and the server queue is empty.

    uv run python apps/nini-cli/scripts/tui_queue_real.py
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "apps" / "nini-service" / "tests"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

os.environ["NINI_LANG"] = "zh"
os.environ.setdefault("NINI_THEME", "dark")
for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
    os.environ.pop(key, None)

from live_server import LiveServer  # noqa: E402
from nini_cli.tui.app import NiniTUIApp  # noqa: E402
from nini_cli.tui.client import NiniClientAdapter  # noqa: E402
from nini_cli.tui.keymap import Keymap  # noqa: E402
from nini_client import NiniClient  # noqa: E402
from nini_core.api import SqliteRuntime  # noqa: E402
from nini_service.app import create_app  # noqa: E402
from nini_service.config import Settings  # noqa: E402
from tui_svg import fix_widths  # noqa: E402

OUT = REPO / "apps" / "nini-cli" / "screenshots"


def save_png(app: NiniTUIApp, name: str) -> Path:
    try:
        app.prompt._cursor_visible = True
        app.prompt.refresh()
    except Exception:  # noqa: BLE001
        pass
    svg = OUT / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    png = OUT / f"{name}.png"
    subprocess.run(
        ["qlmanage", "-t", "-s", "1600", "-o", str(png.parent), str(svg)],
        check=True,
        capture_output=True,
    )
    produced = png.parent / f"{svg.name}.png"
    if produced.exists() and produced != png:
        produced.replace(png)
    return png


async def wait_until(predicate, timeout: float = 15.0, step: float = 0.05) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        await asyncio.sleep(step)
    return predicate()


async def main() -> None:
    import httpx

    tmp = Path(tempfile.mkdtemp(prefix="nini-queue-real-"))
    workspace = tmp / "workspace"
    workspace.mkdir()
    os.environ["NINI_HOME"] = str(tmp / "home")

    runtime = SqliteRuntime(db_path=tmp / "core.db", workspace=workspace)
    service = create_app(
        settings=Settings(home=tmp / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(service).start()
    # Slow, streamed echo turns: chunk=1 × delay makes a turn last ~2–3 s.
    provider = server.app.state.runtime.provider
    provider.delay = 0.05
    provider.chunk_size = 1

    adapter = NiniClientAdapter(NiniClient(server.http, token=server.token))
    app = NiniTUIApp(
        client=adapter,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    ok = True
    try:
        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            session = (await api.post("/api/sessions", json={"title": "queue-real"})).json()
            sid = session["id"]
            first_text = "real slow first turn: " + "read the workspace and summarize. " * 2
            started = await api.post(f"/api/sessions/{sid}/prompt", json={"text": first_text})
            assert started.status_code == 200, started.text

            async with app.run_test(size=(110, 34)) as pilot:
                await app.wait_bootstrap()
                await app.open_session(sid)
                await pilot.pause()
                busy = await wait_until(lambda: app.store.turn_running, timeout=5)
                print(f"[1] turn_running after open: {busy}")
                ok = ok and busy

                second_text = "真跑：第二条消息在回合运行中排队"
                app.submit_text(second_text)
                queued = await wait_until(
                    lambda: app.store.queue_count(sid) >= 1, timeout=5
                )
                print(f"[2] TUI shows a queue row: {queued} ({app.queue_panel.plain_text!r})")
                ok = ok and queued and "已排队 #1" in app.queue_panel.plain_text

                payload = (await api.get(f"/api/sessions/{sid}/queue")).json()
                server_ok = [item["text"] for item in payload["items"]] == [second_text]
                print(f"[3] server GET /queue: {server_ok} ({payload['items']})")
                ok = ok and server_ok

                shot = save_png(app, "queue-real")
                print(f"[4] screenshot: {shot}")

                drained = await wait_until(
                    lambda: app.store.queue_count(sid) == 0
                    and second_text in app.transcript.visible_text(400),
                    timeout=20,
                )
                print(f"[5] dequeued + second turn streamed: {drained}")
                ok = ok and drained

                # -- abort hands the cleared draft back --------------------
                await wait_until(lambda: not app.store.turn_running, timeout=15)
                abort_turn = "real abort turn: " + "write docs and run tests. " * 2
                app.submit_text(abort_turn)
                running = await wait_until(lambda: app.store.turn_running, timeout=5)
                # The optimistic flag is set before the POST lands; wait until
                # the *server* reports running, otherwise the next prompt may
                # arrive while it is still idle and run (instead of queueing).
                for _ in range(100):
                    detail = (await api.get(f"/api/sessions/{sid}")).json()
                    if detail.get("status") == "running":
                        break
                    await asyncio.sleep(0.05)
                draft = "abort me: 这条排队消息应该回到输入框"
                app.submit_text(draft)
                queued2 = await wait_until(
                    lambda: app.store.queue_count(sid) >= 1, timeout=5
                )
                print(f"[6] queued before abort: {running and queued2}")
                ok = ok and running and queued2

                await pilot.press("ctrl+c")
                restored = await wait_until(
                    lambda: app.prompt.text == draft and not app.store.turn_running,
                    timeout=10,
                )
                empty = (await api.get(f"/api/sessions/{sid}/queue")).json()["items"] == []
                print(f"[7] abort restored draft: {restored}; server queue empty: {empty}")
                ok = ok and restored and empty
    finally:
        server.stop()

    print("REAL E2E:", "PASS" if ok else "FAIL")
    raise SystemExit(0 if ok else 1)


asyncio.run(main())
