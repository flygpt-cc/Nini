"""Headless-friendly entrypoint for the full-screen TUI.

The main controller wires ``nini`` (no subcommand) to :func:`run_tui`; keeping
the import in its own module means registering the command never drags Textual
into ``nini ls`` / ``nini doctor``.

``screenshot=`` runs the same app through Textual's ``run_test`` harness and
writes an SVG (used for the E2E evidence): it is a real app instance against a
real service, not a mock drawing.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any


def run_tui(
    *,
    client: Any | None = None,
    config: Any | None = None,
    service_url: str | None = None,
    screenshot: str | Path | None = None,
    prompt: str | None = None,
    palette: bool = False,
    hold: float = 0.0,
    size: tuple[int, int] = (110, 34),
    project: str = "",
    workspace_root: str = "",
) -> int:
    """Run the TUI; returns a process exit code.

    ``client`` / ``config`` are injection points for tests and the screenshot
    harness. A screenshot run drives one prompt (when given), waits for the
    turn to finish, optionally opens the command palette, then writes an SVG
    next to ``screenshot`` — a real app instance against a real service, not a
    mock drawing.
    """

    from nini_cli.tui.app import NiniTUIApp

    if config is None:
        # `[appearance].theme` lives in the config file; load it here so the TUI
        # honours it.  A broken file must not stop the app from starting: the
        # previous behaviour was "start, then fail to reach the service".
        try:
            from nini_cli.config import load_config

            config = load_config()
        except Exception:  # noqa: BLE001 — a bad config is reported on bootstrap
            config = None

    from nini_cli.startup import apply_config_language

    # `[appearance] language` decides what `t()` renders for the whole session.
    # Applied here (not in `t`) so a redraw never reads the config file, and here
    # (not only in the CLI callback) so a direct `run_tui(config=...)` matches.
    apply_config_language(config)

    if screenshot is None:
        NiniTUIApp(
            client=client,
            config=config,
            service_url=service_url,
            project=project,
            workspace_root=workspace_root,
        ).run()
        return 0

    async def _capture() -> int:
        app = NiniTUIApp(
            client=client,
            config=config,
            service_url=service_url,
            project=project,
            workspace_root=workspace_root,
            # Evidence must be deterministic: no entry overlay in the still.
            splash=False,
        )
        async with app.run_test(size=size) as pilot:
            try:
                await app.wait_bootstrap(15.0)
            except TimeoutError:
                pass
            if prompt:
                app.submit_text(prompt)
                if hold > 0:
                    # Let the streamed reply land, but take the shot before a
                    # resync would replace it with the (stub) snapshot.
                    await asyncio.sleep(hold)
                else:
                    try:
                        await app.wait_turn(15.0)
                    except TimeoutError:
                        pass
            if palette:
                app.action_command_palette()
                await pilot.pause()
                await pilot.pause()
            await pilot.pause()
            target = Path(screenshot).expanduser()
            target.parent.mkdir(parents=True, exist_ok=True)
            path = app.save_screenshot(target.name, path=str(target.parent))
            print(f"screenshot: {path}")
        return 0

    return asyncio.run(_capture())


__all__ = ["run_tui"]
