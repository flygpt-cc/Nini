"""T441 — the composer keeps the brand card, and gains its send badge.

The contract pinned here is **docs/brand/COMPOSER.md** (frozen 2026-12-08) plus
its *States* table, not the 2026-12-03 draft:

* the prompt is one **floating card**: page on all four sides, the lifted
  ``$nini-overlay`` plate, and a single ``round`` border that **is** the state
  signal — ``edge`` at rest, ``brand`` on focus / while a turn runs, ``faint``
  when the socket is down.  No left rail, no separate top rule (removed
  2026-12-08);
* the ``↵`` **send badge** in the right margin of the first row is faint while
  the draft is empty (or whitespace only), filled ``$nini-brand`` with an ink
  glyph the moment there is something to send, ``■`` in ``$nini-warn`` while a
  turn runs, and faint again when offline — offline outranks running;
* running / offline are read from the **store and the app**, never by poking a
  widget field: the app's own ``_refresh_status`` must land on the same answer,
  otherwise the next status poll would repaint the badge away.

Colour assertions compare against ``palette`` (``conftest.py`` pins
``NINI_THEME``); strip assertions read the real segments, not "it rendered".
"""

from __future__ import annotations

from typing import Any

import nini_cli.tui.widgets as widgets
import pytest
from nini_cli.tui import palette as pal
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from rich.color import Color
from support import (
    fake_client,
    tui,
)

pytestmark = pytest.mark.asyncio

SIDES = ("border_top", "border_left", "border_right", "border_bottom")


def _make_running(app: Any) -> None:
    """Put the store in a live-turn state (the app reads ``turn_is_running``)."""

    app.store.turn_state = "generating"
    app._refresh_status()


# ------------------------------------------------------------- send badge
async def test_send_badge_is_faint_until_there_is_a_draft() -> None:
    """Empty → text → cleared walks idle → ready → idle, colours included."""

    async with tui(fake_client(), size=(100, 30)) as (app, pilot):
        prompt = app.prompt
        prompt.focus()

        # Empty: faint glyph on the plate — the badge never advertises a send.
        assert prompt.send_badge_state == "idle"
        assert prompt.badge_glyph == "↵"
        weak = prompt.badge_style()
        assert weak.bgcolor == Color.parse(pal.DARK.OVERLAY)
        assert weak.color == Color.parse(pal.DARK.FAINT)
        assert "↵" in prompt.render_line(0).text

        # One character: the badge is filled brand with the ink glyph.
        prompt.load_text("h")
        await pilot.pause()
        assert prompt.send_badge_state == "ready"
        assert prompt.badge_glyph == "↵"
        live = prompt.badge_style()
        assert live.bgcolor == Color.parse(pal.DARK.BRAND)
        assert live.color == Color.parse(pal.DARK.INK)
        strip = prompt.render_line(0)
        assert strip.text.rstrip().endswith("↵"), repr(strip.text)
        badge = list(strip)[-1]
        assert badge.style is not None
        assert badge.style.bgcolor == Color.parse(pal.DARK.BRAND)

        # Cleared again: back to the weak badge (the plate is not re-painted).
        prompt.load_text("")
        await pilot.pause()
        assert prompt.send_badge_state == "idle"
        assert prompt.badge_style().bgcolor == Color.parse(pal.DARK.OVERLAY)

        # Whitespace is not sendable either (`action_submit` strips first).
        prompt.load_text("   \n\t")
        await pilot.pause()
        assert prompt.send_badge_state == "idle"


async def test_send_badge_turns_into_a_stop_mark_while_running() -> None:
    """Running comes from the store, and survives the app's own status sync."""

    async with tui(fake_client(), size=(100, 30)) as (app, pilot):
        prompt = app.prompt
        prompt.focus()
        prompt.load_text("排队中的一句话")
        await pilot.pause()
        assert prompt.send_badge_state == "ready"

        _make_running(app)
        await pilot.pause()

        assert app.store.turn_is_running()
        assert prompt.send_badge_state == "running"
        assert prompt.badge_glyph == "■"
        running = prompt.badge_style()
        assert running.bgcolor == Color.parse(pal.DARK.WARN)
        assert running.color == Color.parse(pal.DARK.INK)
        assert prompt.has_class("running")
        # The same poll that used to reset a widget-only flag: still running.
        app._refresh_status()
        await pilot.pause()
        assert prompt.send_badge_state == "running"
        assert prompt.styles.border_top[1].hex6 == pal.DARK.BRAND


async def test_badge_is_disabled_when_offline_even_mid_turn() -> None:
    """Offline outranks running: a disabled badge, never a stop button."""

    async with tui(fake_client(), size=(100, 30)) as (app, pilot):
        prompt = app.prompt
        prompt.focus()
        prompt.load_text("还没发出去")
        _make_running(app)
        await pilot.pause()
        assert prompt.send_badge_state == "running"

        app._set_connection("disconnected")
        await pilot.pause()
        assert prompt.send_badge_state == "offline"
        assert prompt.badge_glyph == "↵"
        offline = prompt.badge_style()
        assert offline.bgcolor == Color.parse(pal.DARK.OVERLAY)
        assert offline.color == Color.parse(pal.DARK.FAINT)
        for side in SIDES:
            assert getattr(prompt.styles, side)[1].hex6 == pal.DARK.FAINT, side


async def test_badge_slot_never_eats_the_draft_on_a_narrow_prompt() -> None:
    """The three-cell slot is dropped rather than wrapping one glyph per row."""

    async with tui(fake_client(), size=(48, 12)) as (app, pilot):
        prompt = app.prompt
        prompt.focus()
        prompt.load_text("hi")
        await pilot.pause()
        assert not prompt.badge_visible
        # Two drafting cells survive; the badge would have left one.
        assert prompt.wrap_width >= 2
        assert "↵" not in prompt.render_line(0).text
        # Typing still works — the draft is the thing that matters.
        prompt.insert("!")
        await pilot.pause()
        assert sorted(prompt.text) == ["!", "h", "i"]


# ------------------------------------------------------------ brand card
async def test_card_border_is_the_state_signal() -> None:
    """One round box: edge at rest, brand on focus / running, faint offline."""

    async with tui(fake_client(), size=(100, 30)) as (app, pilot):
        prompt = app.prompt
        prompt.focus()
        await pilot.pause()
        assert prompt.has_focus
        for side in SIDES:
            assert getattr(prompt.styles, side)[0] == "round", side
            assert getattr(prompt.styles, side)[1].hex6 == pal.DARK.BRAND, side

        app.transcript.focus()
        await pilot.pause()
        assert not prompt.has_focus
        for side in SIDES:
            assert getattr(prompt.styles, side)[1].hex6 == pal.DARK.EDGE, side

        # Running lights the card even with the caret elsewhere (store-driven).
        _make_running(app)
        await pilot.pause()
        assert prompt.has_class("running")
        for side in SIDES:
            assert getattr(prompt.styles, side)[1].hex6 == pal.DARK.BRAND, side

        # Offline dims it — and outranks the live turn.
        app._set_connection("disconnected")
        await pilot.pause()
        assert prompt.has_class("offline")
        for side in SIDES:
            assert getattr(prompt.styles, side)[1].hex6 == pal.DARK.FAINT, side
        assert prompt.send_badge_state == "offline"


async def test_the_card_is_a_floating_plate_with_a_gutter() -> None:
    async with tui(fake_client(), size=(100, 30)) as (app, pilot):
        prompt = app.prompt
        prompt.focus()
        await pilot.pause()
        # Lifted plate, page on both sides, one text row + two border rows.
        assert prompt.styles.background.hex == pal.DARK.OVERLAY
        chat = app.query_one("#chat")
        assert prompt.region.x - chat.region.x == 2
        assert chat.region.right - prompt.region.right == 2
        assert prompt.region.height == 3
        assert prompt.size.height == 1
        # The round frame is really painted by the compositor.
        svg = app.export_screenshot()
        assert "╭" in svg and "╯" in svg


async def test_both_themes_render_the_card_and_badge(monkeypatch: Any) -> None:
    """Both palettes render, and the border/badge colours follow the palette."""

    seen: dict[str, dict[str, str]] = {}
    for theme in ("dark", "light"):
        monkeypatch.setenv("NINI_THEME", theme)
        pal.activate(theme)
        app = NiniTUIApp(
            client=fake_client(),
            keymap=Keymap.default(),
            reconnect_initial=0.05,
            flush_interval=0.02,
        )
        async with app.run_test(size=(100, 30)) as pilot:
            await app.wait_bootstrap()
            await pilot.pause()
            prompt = app.prompt
            prompt.focus()
            prompt.load_text(f"{theme} 主题下的输入")
            await pilot.pause()
            wanted = getattr(pal, theme.upper())
            for side in SIDES:
                assert getattr(prompt.styles, side)[0] == "round", side
                assert getattr(prompt.styles, side)[1].hex6 == wanted.BRAND, side
            assert prompt.styles.background.hex == wanted.OVERLAY
            assert prompt.badge_style().bgcolor == Color.parse(wanted.BRAND)
            assert "╭" in app.export_screenshot()
            seen[theme] = {
                "border": prompt.styles.border_top[1].hex6,
                "plate": prompt.styles.background.hex,
            }
    assert seen["dark"] != seen["light"]


async def test_no_hard_coded_hex_in_the_prompt_sources() -> None:
    """Every colour is a palette token; the CSS may only name ``$nini-*``."""

    css = widgets.PromptArea.DEFAULT_CSS
    assert "#" not in css
    for token in (
        "$nini-brand",
        "$nini-edge",
        "$nini-faint",
        "$nini-overlay",
        "$nini-text",
    ):
        assert token in css, token
