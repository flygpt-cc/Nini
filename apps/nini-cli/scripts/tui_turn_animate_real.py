"""Real end-to-end run of the animated turn row (§1.6.1).

Not part of the test suite (it boots uvicorn and a Textual app), but it is the
"真跑" evidence that the animation is fed by **real** §29 events:

1. a live ``nini-service`` with a slow streamed echo provider;
2. the TUI opens the session and sends a prompt;
3. while the turn runs the row is sampled: braille spinner, a *different* frame
   25 samples later, `回合进行中` / `模型输出中` (§N98), and the 10 fps timer alive;
4. after ``turn.finished`` the tick stops, `✓ 完成` is spelled out and a single
   hold timer is pending — the still is written from that frame.

    uv run python apps/nini-cli/scripts/tui_turn_animate_real.py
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
os.environ.pop("NINI_MAX_ITERATIONS", None)
for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
    os.environ.pop(key, None)

from live_server import LiveServer  # noqa: E402
from nini_cli.tui import motion  # noqa: E402
from nini_cli.tui.app import NiniTUIApp  # noqa: E402
from nini_cli.tui.client import NiniClientAdapter  # noqa: E402
from nini_cli.tui.keymap import Keymap  # noqa: E402
from nini_cli.tui.status_line import SPINNER_FRAMES, STREAM_FRAMES  # noqa: E402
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


async def wait_until(predicate, timeout: float = 20.0, step: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        await asyncio.sleep(step)
    return predicate()


async def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="nini-turn-real-"))
    workspace = tmp / "workspace"
    workspace.mkdir()
    os.environ["NINI_HOME"] = str(tmp / "home")

    runtime = SqliteRuntime(db_path=tmp / "core.db", workspace=workspace)
    service = create_app(
        settings=Settings(home=tmp / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(service).start()
    provider = server.app.state.runtime.provider
    provider.delay = 0.18  # ~1 chunk / 180 ms → a turn of a few seconds
    provider.chunk_size = 1

    # Headless Textual has no tty; this script renders a still *of* the animated
    # row, so opt the pure line into motion explicitly.
    motion.tty_enabled = lambda: True

    adapter = NiniClientAdapter(NiniClient(server.http, token=server.token))
    app = NiniTUIApp(
        client=adapter,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    checks: list[tuple[str, bool, str]] = []
    try:
        # One session, created through the real API before the TUI boots (so the
        # bootstrap list already has it).
        import httpx

        async with httpx.AsyncClient(
            base_url=server.http, headers=server.headers, timeout=30
        ) as api:
            created = await api.post("/api/sessions", json={"title": "turn-real"})
            sid = created.json()["id"]

        async with app.run_test(size=(150, 36)) as pilot:
            await app.wait_bootstrap()
            await app.open_session(sid)
            await pilot.pause()

            app.submit_text("real turn: 写一段话，让状态行动起来")
            ran = await wait_until(lambda: app.store.turn_is_running(), timeout=10)
            checks.append(("turn runs", ran, f"state={app.store.turn_state}"))

            first = ""
            if ran:
                await wait_until(
                    lambda: any(g in app.turn_status.plain_text for g in SPINNER_FRAMES),
                    timeout=3,
                )
                first = app.turn_status.plain_text
            checks.append(
                (
                    "braille spinner on the row",
                    bool(first) and first[0] in SPINNER_FRAMES,
                    first[:60],
                )
            )
            checks.append(("10 fps timer alive", app.turn_timer_active, str(app.turn_timer_active)))

            # Ten samples, ~30 ms apart: at 10 fps the glyph must change.
            seen = {first[:1]}
            for _ in range(25):
                await asyncio.sleep(0.03)
                text = app.turn_status.plain_text
                if text:
                    seen.add(text[:1])
            checks.append(("spinner advances", len(seen) >= 2, f"frames={''.join(sorted(seen))}"))

            streaming = await wait_until(
                lambda: "模型输出中" in app.turn_status.plain_text, timeout=10
            )
            row = app.turn_status.plain_text
            checks.append(("phase turns to 模型输出中", streaming, row[:60]))
            # §N98: two dots, 300 ms each — two different glyphs inside 0.8 s.
            stream_seen = {row[:1]}
            for _ in range(16):
                await asyncio.sleep(0.05)
                stream_seen.add(app.turn_status.plain_text[:1])
            checks.append(
                (
                    "streaming dots alternate",
                    len(stream_seen & set(STREAM_FRAMES)) >= 2,
                    f"frames={''.join(sorted(stream_seen))}",
                )
            )
            # §24 budget is not advertised by this daemon and the env is unset →
            # the bar must be sweeping, never a fake percentage.
            running_png = save_png(app, "turn-anim-real-running")
            checks.append(("running still written", running_png.exists(), str(running_png)))
            checks.append(
                (
                    "unknown budget → indeterminate bar",
                    ("▰" in row and app.store.max_iterations is None),
                    f"max_iterations={app.store.max_iterations}",
                )
            )

            done = await wait_until(lambda: not app.store.turn_is_running(), timeout=30)
            await pilot.pause()
            final = app.turn_status.plain_text
            checks.append(("turn finished", done, final[:60]))
            checks.append(("✓ 完成 line", final.startswith("✓ 完成"), final[:60]))
            checks.append(
                ("animation stopped", not app.turn_timer_active, str(app.turn_timer_active))
            )
            checks.append(
                (
                    "single hold timer pending",
                    app.fade_timer_pending,
                    str(app.fade_timer_pending),
                )
            )
            png = save_png(app, "turn-anim-real")
            checks.append(("still written", png.exists(), str(png)))
    finally:
        server.stop()

    width = max(len(name) for name, _, _ in checks)
    failed = 0
    for name, ok, detail in checks:
        print(f"{'PASS' if ok else 'FAIL'}  {name:<{width}}  {detail}")
        failed += 0 if ok else 1
    print(f"\n{len(checks) - failed}/{len(checks)} checks passed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
