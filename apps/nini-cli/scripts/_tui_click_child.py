"""Child half of ``tui_click_latency.py`` — run the real TUI on a real pty.

It connects to a live service, waits for the first frame + bootstrap, then
simulates the click on a session row (``SessionSelected``) and timestamps:

* **highlight** — until ``store.active_session`` points at the clicked row
  (the sidebar repaint is synchronous with that assignment);
* **content** — until that session's snapshot is in memory and the transcript
  has measured its first frame.

The result is written as JSON to ``$NINI_CLICK_OUT``; nothing is printed to the
terminal (its stdout is the pty, i.e. the app's screen).
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path

from nini_cli.cli_util import service_token
from nini_cli.tui import app as app_module
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.client import make_client
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.widgets import SessionSelected

# This child lives in `scripts/`, so Textual's relative CSS_PATH would resolve
# there instead of next to the package. Point it at the real stylesheet.
NiniTUIApp.CSS_PATH = str(Path(app_module.__file__).parent / "app.tcss")

URL = os.environ["NINI_SERVICE_URL"]
TARGET = os.environ["NINI_CLICK_TARGET"]
OUT = os.environ["NINI_CLICK_OUT"]


class ClickLatencyApp(NiniTUIApp):
    def on_mount(self) -> None:
        super().on_mount()
        self.set_timer(1.5, self._start_measure)

    def _start_measure(self) -> None:
        self.run_worker(self._measure(), name="click-latency")

    async def _measure(self) -> None:
        try:
            await self._measure_now()
        except Exception:  # noqa: BLE001 — report instead of dying silently
            import traceback

            with open(OUT, "w", encoding="utf-8") as handle:
                json.dump({"error": traceback.format_exc()}, handle)
            self.exit()

    async def _measure_now(self) -> None:
        await self.wait_bootstrap()
        await self.wait_layout()
        started = time.perf_counter()
        self.post_message(SessionSelected(TARGET))

        deadline = started + 15.0
        while self.store.active_session != TARGET and time.perf_counter() < deadline:
            await asyncio.sleep(0.001)
        highlight_ms = (time.perf_counter() - started) * 1000.0

        while (
            not (self.store.has_transcript(TARGET) and self.transcript.layout_complete)
            and time.perf_counter() < deadline
        ):
            await asyncio.sleep(0.002)
        content_ms = (time.perf_counter() - started) * 1000.0

        payload = {
            "target": TARGET,
            "highlight_ms": round(highlight_ms, 2),
            "content_ms": round(content_ms, 2),
            "loaded": self.store.loaded_count(TARGET),
            "painted": self.transcript.lines_painted,
        }
        with open(OUT, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        self.exit()


def main() -> None:
    client = make_client(URL, token=service_token())
    app = ClickLatencyApp(client=client, keymap=Keymap.default())
    app.run()


if __name__ == "__main__":
    main()
