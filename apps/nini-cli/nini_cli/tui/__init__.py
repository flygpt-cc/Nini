"""Full-screen TUI for ``nini`` (Textual), modelled on the opencode front screen.

The package is split so the wire semantics can be tested without a terminal:

* :mod:`nini_cli.tui.models` — dataclasses for sessions / messages / parts.
* :mod:`nini_cli.tui.store` — the reducer: ``seq`` dedupe, per-part text
  accumulation, permissions, snapshots (pure, no Textual import).
* :mod:`nini_cli.tui.blocks` — the transcript block model: which messages fold
  into one tool run, which own a row, and the tail rows (pure, no Textual).
* :mod:`nini_cli.tui.stream` — the event pump: coalesced 40 ms UI writes,
  reconnect status and ``resync.required`` handling.
* :mod:`nini_cli.tui.render` — Rich line builders for one message block.
* :mod:`nini_cli.tui.widgets` — Textual widgets (status bar, sidebar,
  virtualised transcript, prompt, approval bar, command palette).
* :mod:`nini_cli.tui.app` — :class:`NiniTUIApp`, the three-zone layout.
"""

from __future__ import annotations

from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.store import TuiStore

__all__ = ["NiniTUIApp", "TuiStore"]
