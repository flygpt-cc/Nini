"""Nini entry + loading motion (``docs/brand/MOTION.md``).

Two layers, same split as the running-turn animation:

* :mod:`nini_cli.tui.splash` is pure — a frame is ``(elapsed_ms, palette,
  colour depth)``, so the timeline, the scan, the pulse and the 16-colour
  fallback are asserted exactly with a fake clock;
* :class:`~nini_cli.tui.app.NiniTUIApp` owns the overlay and the loading timer:
  the splash is pushed *while* bootstrap runs, the first key skips it and lands
  in the prompt, and idle keeps no timer at all.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import time
from pathlib import Path
from typing import Any

import pytest
from nini_cli.tui import mark_art, splash
from nini_cli.tui import palette as pal
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from rich.cells import cell_len
from support import (
    FakeClient,
    UngatedFakeClient,
    fake_client,
    five_sessions,
    paged_history,
    text_part,
)
from textual.css.query import NoMatches

REPO = Path(__file__).resolve().parents[3]


# ---------------------------------------------------------------- pure timeline
def test_the_entry_defaults_to_1400ms_with_a_named_phase_per_window() -> None:
    assert splash.SPLASH_TOTAL_MS == 1400
    total = splash.splash_total_ms()
    assert total == 1400
    moments = (0, 299, 300, 649, 650, 1049, 1050, 1249, 1250, 1399)
    assert [splash.splash_phase(ms) for ms in moments] == [
        "mark",
        "mark",
        "wordmark",
        "wordmark",
        "scan",
        "scan",
        "hold",
        "hold",
        "dissolve",
        "dissolve",
    ]
    # The total *is* the end of the dissolve: nothing lingers past it.
    assert splash.splash_phase(total) == "done"
    assert splash.splash_visible(total - 1) is True
    assert splash.splash_visible(total) is False
    assert splash.splash_visible(-1) is False
    # The mark is fully opaque 300 → 1250 ms: 950 ms of readable logo.
    assert splash.mark_alpha(300) == pytest.approx(1.0)
    assert splash.mark_alpha(1249) == pytest.approx(1.0)
    assert 1249 - 300 >= 700


def test_a_configured_length_scales_every_phase_and_keeps_the_order() -> None:
    # 800 ms keeps the same rhythm, just quicker; the boundaries stay monotonic.
    assert splash.splash_total_ms(total_ms=800) == 800
    bounds = splash.phase_bounds(800)
    mark_end, word_start, word_end, scan_end, dissolve = bounds
    # The wordmark starts 50 ms (scaled) before the mark finishes its fade, so
    # the only ordering that must hold is the phase sequence itself.
    assert 0 <= word_start < mark_end < word_end < scan_end < dissolve < 800
    assert splash.splash_phase(799, total_ms=800) == "dissolve"
    assert splash.splash_phase(800, total_ms=800) == "done"
    assert splash.render_splash(799, total_ms=800) != []
    assert splash.render_splash(800, total_ms=800) == []
    # No configured length can grow the entry past the 5 s cap.
    assert splash.splash_total_ms(total_ms=splash.SPLASH_MAX_MS) == 5000


def test_the_entry_length_resolution_is_env_then_config_then_default() -> None:
    assert splash.resolve_splash_ms(None) == (1400, [])
    assert splash.resolve_splash_ms(800) == (800, [])
    assert splash.resolve_splash_ms(None, env={"NINI_SPLASH_MS": "0"}) == (0, [])
    # The env always wins over the file value.
    assert splash.resolve_splash_ms(800, env={"NINI_SPLASH_MS": "1200"}) == (1200, [])
    # A junk / out-of-range value falls back (or clamps) with one warning.
    ms, warnings = splash.resolve_splash_ms(None, env={"NINI_SPLASH_MS": "abc"})
    assert ms == 1400 and len(warnings) == 1
    ms, warnings = splash.resolve_splash_ms(None, env={"NINI_SPLASH_MS": "-5"})
    assert ms == 0 and len(warnings) == 1
    ms, warnings = splash.resolve_splash_ms(9999)
    assert ms == 5000 and len(warnings) == 1
    ms, warnings = splash.resolve_splash_ms("slow")
    assert ms == 1400 and len(warnings) == 1


def test_reduced_motion_is_one_short_fade_with_no_sweep() -> None:
    assert splash.reduced_motion({}) is False
    assert splash.reduced_motion({"NINI_REDUCED_MOTION": "0"}) is False
    assert splash.reduced_motion({"NINI_REDUCED_MOTION": "1"}) is True
    assert splash.splash_total_ms(reduced=True) == 200
    assert splash.splash_phase(200, reduced=True) == "done"
    assert splash.splash_phase(100, reduced=True) == "hold"
    assert splash.scan_progress(300, reduced=True) is None
    assert splash.pulse_alpha(300, reduced=True) == pytest.approx(0.70)
    # One 200 ms fade in and out, no sweep and no loop.
    assert splash.mark_alpha(0, reduced=True) == pytest.approx(0.0)
    assert splash.mark_alpha(100, reduced=True) == pytest.approx(1.0)
    assert splash.mark_alpha(199, reduced=True) < 0.1


def test_mark_and_wordmark_fade_in_in_order() -> None:
    assert splash.mark_alpha(0) == pytest.approx(0.0)
    assert splash.mark_alpha(300) == pytest.approx(1.0)
    assert splash.mark_alpha(150) > 0.2  # smoothstep, not a pop
    assert splash.wordmark_alpha(249) == pytest.approx(0.0)
    assert splash.wordmark_alpha(650) == pytest.approx(1.0)
    assert splash.wordmark_alpha(450) > 0.2
    # The dissolve is monotonic over the last 150 ms.
    tail = [splash.mark_alpha(ms) for ms in (1250, 1300, 1350, 1399)]
    assert tail == sorted(tail, reverse=True)
    assert tail[0] > tail[-1]


def test_the_scan_crosses_the_wordmark_once() -> None:
    columns = [splash.scan_column(ms, splash.WORDMARK_CELLS) for ms in (650, 750, 850, 950, 1049)]
    assert splash.scan_progress(649) is None
    assert splash.scan_progress(1050) is None
    assert columns == sorted(columns)
    assert columns[0] == 0
    assert columns[-1] == splash.WORDMARK_CELLS - 1
    # The wordmark is terminal text: bold lowercase with one space of tracking.
    assert splash.WORDMARK == "nini"
    assert splash.WORDMARK_TRACKED == "n i n i"


def test_the_loading_pulse_breathes_and_the_sweep_wraps() -> None:
    values = [splash.pulse_alpha(ms) for ms in (0, 300, 600, 900, 1200)]
    assert values[0] == pytest.approx(splash.PULSE_MIN)
    assert values[2] == pytest.approx(1.0)
    assert values[4] == pytest.approx(splash.PULSE_MIN)
    assert max(values) <= 1.0 and min(values) >= splash.PULSE_MIN
    positions = [splash.sweep_index(ms, 12) for ms in (0, 350, 700, 1050, 1400)]
    assert positions[0] == positions[-1]  # one full pass per 1.4 s
    assert len(set(positions)) == 4


# ------------------------------------------------------------------- rendering
def test_truecolor_splash_draws_the_mark_then_the_text_wordmark() -> None:
    first = splash.render_splash(60, theme="dark", truecolor=True)
    assert len(first) == mark_art.SPLASH_HEIGHT + 3 == 17
    assert all(len(line.plain) == mark_art.SPLASH_WIDTH for line in first[:14])
    assert all("▀" in line.plain for line in first[:14])
    assert first[-2].plain == "n i n i"
    assert first[-1].plain == ""  # rail row reserved, blank before the scan
    scan = splash.render_splash(800, theme="dark", truecolor=True)
    assert len(scan) == len(first)  # same height: no centring jump
    assert scan[-2].plain == "n i n i"
    styles = _styles([scan[-2]])
    assert any(pal.DARK.TEXT[1:].lower() in style for style in styles)  # the wordmark
    rail = _styles([scan[-1]])
    assert any(pal.DARK.BRAND[1:].lower() in style for style in rail)  # the blue scan line
    assert scan[-1].plain.strip() == "▏"
    hold = splash.render_splash(1100, theme="dark", truecolor=True)
    assert len(hold) == len(first)
    # Outside the scan window the rail row is blank.
    assert hold[-1].plain == ""


def test_the_mark_keeps_the_source_square_and_the_wordmark_is_text() -> None:
    mark_w, mark_h = mark_art.SPLASH_SOURCE_SIZE
    word_w, word_h = mark_art.WORDMARK_SOURCE_SIZE
    # Mark: 368×368 source crop → 28 cells × 28 pixels (14 half rows) = 1:1.
    assert abs(mark_w / mark_h - 1.0) <= 0.02
    mark_render = mark_art.SPLASH_WIDTH / (mark_art.SPLASH_HEIGHT * 2)
    assert abs(mark_render - mark_w / mark_h) / (mark_w / mark_h) <= 0.10
    # Wordmark: measured source crop is ~2.07:1; it is terminal text now, so
    # there is no raster scaling that could stretch it.
    assert word_w / word_h > 1.9
    assert splash.WORDMARK_TRACKED == "n i n i"
    assert all(len(line.plain) <= splash.WORDMARK_CELLS for line in splash.render_splash(800)[-1:])


def test_the_splash_fits_80x24_110x34_and_140x40() -> None:
    for width, height in ((80, 24), (110, 34), (140, 40)):
        for ms in (0, 60, 150, 300, 400, 700, 900, 1100, 1300, 1399):
            frame = splash.render_splash(ms, theme="dark", truecolor=True)
            assert len(frame) <= height
            assert all(cell_len(line.plain) <= width for line in frame)
        assert mark_art.SPLASH_WIDTH >= 24
    # The 80×24 budget: mark 14 + gap 1 + wordmark 1 + rail 1 = 17.
    assert mark_art.SPLASH_HEIGHT + 3 == 17


def test_light_theme_uses_the_light_asset_and_ends_on_a_clean_frame() -> None:
    dark = splash.render_splash(800, theme="dark", truecolor=True)
    light = splash.render_splash(800, theme="light", truecolor=True)
    dark_word = _styles([dark[-2]])
    light_word = _styles([light[-2]])
    assert dark_word and light_word
    assert set(dark_word) != set(light_word)
    assert splash.render_splash(splash.SPLASH_TOTAL_MS) == []


def test_16_colour_fallback_is_five_unicode_lines_with_no_truecolor_cells() -> None:
    rows = splash.mark_rows(theme="dark", truecolor=False, splash=True)
    assert len(rows) == 5 == len(splash.FALLBACK_SPLASH)
    frame = splash.render_splash(800, theme="dark", truecolor=False)
    assert len(frame) == 8  # 5 mark + blank + wordmark + rail
    assert frame[-2].plain == "n i n i"
    assert frame[-1].plain.strip() == "▏"
    body = "\n".join(row.plain for row in rows)
    assert "•" in body  # the mint dot survives as a glyph
    assert not any(" on " in str(span.style) for row in rows for span in row.spans)
    text = "\n".join(row.plain for row in rows)
    assert text.encode("utf-8").decode("utf-8") == text  # no mojibake
    assert all(ord(char) < 0x10000 for char in text)
    small = splash.mark_rows(theme="dark", truecolor=False, splash=False)
    assert len(small) == len(splash.FALLBACK_LOADING) == 3


def test_loading_rows_carry_the_label_and_fit_every_width() -> None:
    opening = splash.loading_lines("opening", 0, title="alpha", theme="dark")
    assert "正在打开 alpha…" in "\n".join(line.plain for line in opening)
    earlier = splash.loading_lines("earlier", 500, theme="dark")
    assert "加载更早…" in "\n".join(line.plain for line in earlier)
    waiting = splash.loading_lines("waiting", 1000, theme="dark")
    assert "等待模型…" in "\n".join(line.plain for line in waiting)
    assert "仍在等待" not in "\n".join(line.plain for line in waiting)
    still = splash.loading_lines("waiting", 8000, theme="dark")
    assert "仍在等待…" in "\n".join(line.plain for line in still)
    for width in (16, 24, 40, 80):
        for kind in ("opening", "earlier", "waiting"):
            for line in splash.loading_lines(
                kind, 900, title="a very long session title that must be cut", width=width
            ):
                assert cell_len(line.plain) <= width


def test_the_mark_art_is_generated_from_the_current_brand_assets() -> None:
    assert set(mark_art.SOURCES) == {"DARK", "LIGHT"}
    for rel, digest, lockup, lockup_digest in mark_art.SOURCES.values():
        for path, expected in ((rel, digest), (lockup, lockup_digest)):
            source = REPO / path
            assert source.exists(), path
            assert hashlib.sha256(source.read_bytes()).hexdigest() == expected, (
                f"{path} changed — re-run apps/nini-cli/scripts/gen_mark.py"
            )
    assert len(mark_art.SPLASH_MARK_DARK) == 14
    assert all(len(row) == 28 for row in mark_art.SPLASH_MARK_DARK)
    assert len(mark_art.LOADING_MARK_LIGHT) == 4
    assert all(len(row) == 12 for row in mark_art.LOADING_MARK_LIGHT)


def test_blend_is_the_terminal_alpha_we_actually_paint() -> None:
    assert splash.blend("#5B5BF5", "#000000", 1.0) == "#5B5BF5"
    assert splash.blend("#5B5BF5", "#000000", 0.0) == "#000000"
    assert splash.blend("#ffffff", "#000000", 0.5) == "#808080"


# ------------------------------------------------------------------- switches
def test_splash_switches_env_pytest_and_explicit_override() -> None:
    assert splash.splash_enabled(True) is True
    assert splash.splash_enabled(False) is False
    assert splash.splash_enabled(None) is False  # tests run without the overlay
    for value in ("0", "false", "off", "no"):
        assert splash.splash_disabled_by_env({"NINI_SPLASH": value}) is True
        assert splash.splash_enabled(True, {"NINI_SPLASH": value}) is False
    assert splash.splash_disabled_by_env({"NINI_SPLASH": "1"}) is False


def test_colour_depth_decides_the_mark_shape() -> None:
    class FakeConsole:
        color_system = "truecolor"

    class Sixteen:
        color_system = "standard"

    assert splash.truecolor_console(FakeConsole()) is True
    assert splash.truecolor_console(Sixteen()) is False
    assert splash.truecolor_console(None) is True
    previous = os.environ.get("NO_COLOR")
    os.environ["NO_COLOR"] = "1"
    try:
        assert splash.truecolor_console(FakeConsole()) is False
    finally:
        if previous is None:
            os.environ.pop("NO_COLOR", None)
        else:
            os.environ["NO_COLOR"] = previous


# ------------------------------------------------------------------------ app
def _app(
    client: FakeClient,
    *,
    splash_on: bool,
    manual: bool = False,
    config: Any | None = None,
) -> NiniTUIApp:
    return NiniTUIApp(
        client=client,
        config=config,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
        splash=splash_on,
        splash_manual=manual,
    )


async def _wait_until(predicate: Any, pilot: Any, *, timeout: float = 5.0) -> None:
    """Yield until ``predicate`` holds; the timeout is a guard, not a sleep."""

    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not reached"
        await asyncio.sleep(0)
        await pilot.pause()


def _brand_spans(lines: list[Any]) -> int:
    total = 0
    brand = pal.DARK.BRAND[1:].lower()
    for line in lines:
        if brand in str(getattr(line, "style", "")).lower():
            total += 1
        total += sum(1 for span in line.spans if brand in str(span.style).lower())
    return total


def _styles(lines: list[Any]) -> set[str]:
    styles = {str(getattr(line, "style", "")).lower() for line in lines}
    styles |= {str(span.style).lower() for line in lines for span in line.spans}
    styles.discard("")
    return styles


def test_the_entry_overlay_runs_mark_wordmark_scan_and_stops_at_1400ms() -> None:
    """Drive the overlay frame by frame: no wall-clock sleep anywhere.

    The production interval calls the same :meth:`SplashScreen.advance` path,
    so this asserts the real boundary (1399 still up, 1400 gone)
    deterministically even on a heavily loaded machine.
    """

    async def run() -> None:
        app = _app(fake_client(), splash_on=True, manual=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_active is True
            screen = app.screen
            assert type(screen).__name__ == "SplashScreen"
            frames = screen.frames

            # 1) mark only: wordmark rows are still ink, no indigo scan bar.
            assert screen.advance(60) is True
            assert app.splash_active is True
            assert len(screen.frame_lines) == 17
            assert screen.frame_lines[-2].plain == "n i n i"
            assert _brand_spans(screen.frame_lines[-1:]) == 0
            assert "▀" in screen.frame_lines[0].plain

            # 2) wordmark + scan: lockup lettering and the indigo column exist.
            assert screen.advance(800) is True
            word = screen.frame_lines[-2:]
            assert any(pal.DARK.TEXT[1:].lower() in style for style in _styles(word))
            assert _brand_spans(word[-1:]) >= 1
            assert word[-1].plain.strip() == "▏"
            assert screen.frames >= frames + 2

            # 3) 1399 ms: still the overlay; 1400 ms: gone, UI underneath, no timer.
            total = splash.SPLASH_TOTAL_MS
            assert screen.advance(total - 1) is True
            assert app.splash_active is True
            assert screen.advance(total) is False
            await pilot.pause()
            assert app.splash_active is False
            assert type(app.screen).__name__ == "Screen"
            assert app.prompt.has_focus
            assert app.motion_timer_active is False  # idle: no timer
            assert app.turn_timer_active is False

    asyncio.run(run())


def test_the_first_key_skips_the_splash_and_is_typed_through() -> None:
    async def run() -> None:
        # Manual frames: the key, not a wall-clock timer, must remove the overlay.
        app = _app(fake_client(), splash_on=True, manual=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_active is True
            await pilot.press("h")
            await pilot.pause()
            assert app.splash_active is False
            assert app.prompt.text == "h"  # the skipping key is not lost
            assert app.prompt.has_focus
            await pilot.press("i")
            await pilot.pause()
            assert app.prompt.text == "hi"

    asyncio.run(run())


def test_a_click_skips_the_splash() -> None:
    async def run() -> None:
        app = _app(fake_client(), splash_on=True, manual=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_active is True
            app.screen.on_click()
            await pilot.pause()
            assert app.splash_active is False
            assert app.prompt.has_focus

    asyncio.run(run())


def test_nini_splash_zero_disables_even_an_explicit_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def run() -> None:
        app = _app(fake_client(), splash_on=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            # The env var was set before the app resolved its switch, so no
            # overlay may ever have been pushed and the first frame is the UI.
            assert app.splash_active is False
            assert type(app.screen).__name__ == "Screen"
            assert "▀▀▀▀" not in app.export_screenshot()

    monkeypatch.setenv("NINI_SPLASH", "0")
    asyncio.run(run())


def test_splash_ms_zero_disables_the_overlay_like_nini_splash_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``splash_ms = 0`` means "off", exactly like ``NINI_SPLASH=0``."""

    async def run() -> None:
        app = _app(fake_client(), splash_on=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_ms == 0
            assert app.splash_active is False
            assert type(app.screen).__name__ == "Screen"
            assert "▀▀▀▀" not in app.export_screenshot()

    monkeypatch.setenv("NINI_SPLASH_MS", "0")
    asyncio.run(run())


def test_a_configured_splash_ms_sets_the_overlay_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``splash_ms = 800`` really is 800 ms, not the 1400 default."""

    async def run() -> None:
        app = _app(fake_client(), splash_on=True, manual=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_ms == 800
            assert app.splash_active is True
            screen = app.screen
            assert screen.advance(799) is True
            assert screen.advance(800) is False
            await pilot.pause()
            assert app.splash_active is False
            assert app.prompt.has_focus

    monkeypatch.setenv("NINI_SPLASH_MS", "800")
    asyncio.run(run())


def test_config_file_splash_ms_reaches_the_overlay(tmp_path: Path) -> None:
    """``[appearance] splash_ms`` is read tolerantly and drives the overlay."""

    from nini_cli.config import Config, load_config

    path = tmp_path / "config.toml"
    path.write_text("[appearance]\nsplash_ms = 800\n", encoding="utf-8")
    config = load_config(path)
    assert config.appearance_splash_ms == 800
    assert config.warnings == []

    path.write_text("[appearance]\nsplash_ms = 9000\n", encoding="utf-8")
    config = load_config(path)
    assert config.appearance_splash_ms == 5000  # clamped, not rejected
    assert any("splash_ms" in warning for warning in config.warnings)

    path.write_text('[appearance]\nsplash_ms = "slow"\n', encoding="utf-8")
    config = load_config(path)
    assert config.appearance_splash_ms is None  # falls back to 1400
    assert any("splash_ms" in warning for warning in config.warnings)

    async def run() -> None:
        app = _app(
            fake_client(),
            splash_on=True,
            manual=True,
            config=Config(appearance_splash_ms=800),
        )
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_ms == 800
            assert app.screen.advance(799) is True
            assert app.screen.advance(800) is False

    asyncio.run(run())


def test_the_entry_never_delays_bootstrap_or_input() -> None:
    """The overlay is parallel to bootstrap: the UI is ready *under* it.

    "Ready" never waits for the animation, and the animation never waits for a
    second key: one key skips it and is typed through.
    """

    async def run() -> None:
        # `manual=True`: the overlay has no auto-dismiss timer at all, so the only
        # way `wait_bootstrap` can return is by not waiting for the entry. If
        # bootstrap awaited the animation it would hit the 5.0 s guard and fail.
        # T1130: no wall-clock bound here — under 8x CPU contention the old
        # `elapsed < 0.2` was a stopwatch on the scheduler, not on this contract.
        app = _app(fake_client(), splash_on=True, manual=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_active is True
            assert type(app.screen).__name__ == "SplashScreen"
            await app.wait_bootstrap(5.0)
            # Bootstrap finished while the entry is still on screen and has not
            # been advanced by any key: the two run in parallel, not in sequence.
            assert app.bootstrap_done.is_set()
            assert app.splash_active is True
            assert type(app.screen).__name__ == "SplashScreen"
            assert app.prompt.has_focus
            await pilot.press("x")  # input during the entry is live
            await pilot.pause()
            assert app.splash_active is False
            assert app.prompt.text == "x"

    asyncio.run(run())


def test_a_key_skips_the_entry_without_waiting_for_the_animation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One key dismisses the entry immediately, at the maximum length too.

    T1130: the old `elapsed < 1.0` was a wall-clock proxy for "the key skipped it
    instead of letting the 5000 ms animation run". The structural statement is
    narrower and load-proof: the key pops the overlay through the skip path
    (`finish_splash`) and the animation's completion path (`_finish`) never runs;
    the same key still lands in the prompt.
    """

    async def run() -> None:
        app = _app(fake_client(), splash_on=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            assert app.splash_ms == 5000
            assert app.splash_active is True
            screen = app.screen
            completed: list[bool] = []
            monkeypatch.setattr(
                type(screen), "_finish", lambda self: completed.append(True), raising=True
            )
            await pilot.press("h")
            await pilot.pause()
            assert app.splash_active is False
            assert type(app.screen).__name__ != "SplashScreen"
            assert completed == [], "the key must skip the entry, not wait out its animation"
            assert app.prompt.text == "h"

    monkeypatch.setenv("NINI_SPLASH_MS", "5000")
    asyncio.run(run())


def test_screenshot_mode_never_shows_the_overlay(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import nini_cli.tui.app as app_module
    from nini_cli.tui_main import run_tui

    seen: dict[str, Any] = {}
    original = app_module.NiniTUIApp

    def factory(**kwargs: Any) -> Any:
        seen.update(kwargs)
        return original(**kwargs)

    monkeypatch.setattr(app_module, "NiniTUIApp", factory)
    target = tmp_path / "still.svg"
    code = run_tui(client=fake_client(), screenshot=target, size=(100, 30))
    assert code == 0
    assert target.exists()
    assert seen.get("splash") is False
    assert "n i n i" not in target.read_text(encoding="utf-8")


def test_a_cold_session_open_shows_the_small_mark_until_the_page_lands() -> None:
    class SlowOpenClient(UngatedFakeClient):
        def __init__(self) -> None:
            super().__init__()
            self.started = asyncio.Event()
            self.release = asyncio.Event()

        async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
            self.started.set()
            await self.release.wait()
            return await super().snapshot_page(session_id, limit=limit)

    async def run() -> None:
        client = SlowOpenClient()
        app = _app(client, splash_on=False)
        async with app.run_test(size=(110, 34)) as pilot:
            await app.wait_bootstrap()
            await pilot.pause()
            task = asyncio.create_task(app.open_session("ses_1"))
            await client.started.wait()  # the request is in flight, not a sleep
            await pilot.pause()
            text = app.transcript.visible_text(40)
            assert "正在打开" in text
            assert "▀" in text  # the small mark, not just a dim sentence
            assert app.motion_timer_active is True
            frames = app.transcript.motion_repaints

            # Drive one frame instead of waiting 250 ms for the interval.
            app._tick_motion()
            await pilot.pause()
            assert app.transcript.motion_repaints > frames  # it pulses while waiting

            client.release.set()
            await task
            await app.wait_layout()
            await pilot.pause()
            assert "ready when you are" in app.transcript.visible_text(20)
            assert "正在打开" not in app.transcript.visible_text(40)
            assert app.motion_timer_active is False

    asyncio.run(run())


def test_loading_earlier_animates_a_sweep_and_stops_when_done() -> None:
    async def run() -> None:
        client = fake_client(five_sessions(), {"s1": paged_history("s1", 300)})
        app = _app(client, splash_on=False)  # type: ignore[arg-type]
        async with app.run_test(size=(110, 34)) as pilot:
            await app.wait_bootstrap()
            await app.open_session("s1")
            await app.wait_layout()
            await pilot.pause()
            assert app.transcript.shows_earlier_row is True
            app.transcript._earlier_armed = False
            app.transcript.go_top()
            await pilot.pause()
            app.transcript.set_earlier_state("loading")
            app._sync_motion()
            assert app.motion_timer_active is True
            assert "加载更早" in app.transcript.visible_text(40)
            frames = app.transcript.motion_repaints
            app._tick_motion()  # one deterministic frame, no wall-clock wait
            await pilot.pause()
            assert app.transcript.motion_repaints > frames
            app.transcript.set_earlier_state("idle")
            app._sync_motion()
            await pilot.pause()
            assert app.motion_timer_active is False

    asyncio.run(run())


def test_go_top_wins_over_a_deferred_reflow_pin() -> None:
    """An explicit jump to the top beats a ``scroll_end`` already in flight.

    Cold-open and reflow pin the view to the newest line via a deferred
    ``scroll_end`` (``call_after_refresh``).  When the reader calls ``go_top``
    while that pin is still queued, the jump must land immediately and the
    stale pin must not drag the viewport back to the bottom; its completion
    still has to settle ``scroll_settled`` (T1283).
    """

    async def run() -> None:
        client = fake_client(five_sessions(), {"s1": paged_history("s1", 300)})
        app = _app(client, splash_on=False)  # type: ignore[arg-type]
        async with app.run_test(size=(110, 34)) as pilot:
            await app.wait_bootstrap()
            await app.open_session("s1")
            await app.wait_layout()
            await app.wait_scroll()
            transcript = app.transcript
            transcript._earlier_armed = False
            assert transcript.max_scroll_y > 0
            assert transcript.scroll_offset.y == transcript.max_scroll_y

            # A follow pin is queued but has not run yet.
            transcript.scroll_end(animate=False)
            assert transcript.scroll_settled is False

            transcript.go_top()
            # The explicit jump lands now instead of queueing behind the pin.
            assert transcript.scroll_offset.y == 0

            # Drain the deferred pin: it is stale, so it must not move the
            # view, and it must still report completion.
            await pilot.pause()
            await app.wait_scroll()
            assert transcript.scroll_offset.y == 0
            assert transcript._follow is False
            assert transcript.scroll_settled is True

            transcript.set_earlier_state("loading")
            app._sync_motion()
            assert "加载更早" in transcript.visible_text(40)
            transcript.set_earlier_state("idle")
            app._sync_motion()
            await pilot.pause()

    asyncio.run(run())


def test_explicit_scrolls_cancel_a_deferred_pin_and_follow_still_pins() -> None:
    """Page up / half page up / one-line scroll all cancel a queued pin.

    ``go_bottom`` still pins to the newest line and restores ``_follow`` so
    later reflows keep sticking to the bottom (T1283).
    """

    async def run() -> None:
        client = fake_client(five_sessions(), {"s1": paged_history("s1", 300)})
        app = _app(client, splash_on=False)  # type: ignore[arg-type]
        async with app.run_test(size=(110, 34)) as pilot:
            await app.wait_bootstrap()
            await app.open_session("s1")
            await app.wait_layout()
            await app.wait_scroll()
            transcript = app.transcript
            transcript._earlier_armed = False
            bottom = transcript.max_scroll_y
            assert bottom > 10

            for move in (
                lambda: transcript.page_up(),
                lambda: transcript.half_page_up(),
                lambda: transcript.scroll_up(animate=False),
            ):
                transcript.go_bottom()
                await app.wait_scroll()
                assert transcript.scroll_offset.y == transcript.max_scroll_y

                transcript.scroll_end(animate=False)  # queued follow pin
                assert transcript.scroll_settled is False
                move()
                await pilot.pause()
                await app.wait_scroll()

                assert transcript.scroll_settled is True
                assert transcript.scroll_offset.y < bottom
                assert transcript._follow is False

            transcript.go_bottom()
            await app.wait_scroll()
            assert transcript.scroll_offset.y == transcript.max_scroll_y
            assert transcript._follow is True
            assert transcript.scroll_settled is True

    asyncio.run(run())


def test_waiting_for_the_first_token_explains_itself_after_8s() -> None:
    async def run() -> None:
        client = fake_client(auto_reply=False)
        app = _app(client, splash_on=False)
        async with app.run_test(size=(110, 34)) as pilot:
            await app.wait_bootstrap()
            await app.open_session("ses_1")
            await app.wait_layout()
            await pilot.pause()
            app.submit_text("hi")
            client.push(
                client.make(
                    "message.created",
                    {"message": {"id": "m_u", "session": "ses_1", "role": "user"}},
                ),
                client.make(
                    "part.updated",
                    {"message_id": "m_u", "part": text_part("p_u", "m_u", "hi")},
                ),
            )
            await _wait_until(lambda: "等待模型…" in app.transcript.visible_text(40), pilot)
            text = app.transcript.visible_text(40)
            assert "仍在等待" not in text
            assert app.motion_timer_active is True

            # Fake clock: nine seconds in, the row says so instead of stalling.
            app.store.turn_started_at = time.monotonic() - 9
            app._tick_motion()
            await _wait_until(lambda: "仍在等待…" in app.transcript.visible_text(40), pilot)

            client.push(*client.assistant_stream(["答", "案"], complete=True))
            await _wait_until(lambda: "答案" in app.transcript.visible_text(40), pilot)
            text = app.transcript.visible_text(40)
            assert "等待模型" not in text
            assert app.motion_timer_active is False

    asyncio.run(run())


def test_a_motion_tick_after_the_transcript_is_gone_is_a_quiet_no_op(monkeypatch) -> None:
    """The loading timer can outlive the widget it animates.

    Textual unmounts children before ``on_unmount`` runs, so a tick armed by
    `_sync_motion` may fire once with no `TranscriptView` left: `query_one`
    raises `NoMatches`.  That must read as "idle" (and stop the timer), never
    as a crash that fails the run.
    """

    async def run() -> None:
        app = _app(fake_client(), splash_on=False)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()

            def gone(self: NiniTUIApp) -> Any:
                raise NoMatches("TranscriptView")

            monkeypatch.setattr(NiniTUIApp, "transcript", property(gone))
            assert app._motion_kind() is None
            app._tick_motion()  # no exception, no timer left behind
            assert app.motion_timer_active is False

    asyncio.run(run())


def test_reduced_motion_still_shows_the_mark_without_a_sweep() -> None:
    async def run() -> None:
        app = _app(fake_client(), splash_on=True, manual=True)
        async with app.run_test(size=(110, 34)) as pilot:
            await pilot.pause()
            frame = splash.render_splash(60, reduced=True)
            assert frame  # mark + wordmark, no rail
            assert all("▁" not in line.plain for line in frame)
            await pilot.press("x")  # never blocks input either way
            await pilot.pause()
            assert app.prompt.text == "x"

    previous = os.environ.get("NINI_REDUCED_MOTION")
    os.environ["NINI_REDUCED_MOTION"] = "1"
    try:
        asyncio.run(run())
    finally:
        if previous is None:
            os.environ.pop("NINI_REDUCED_MOTION", None)
        else:
            os.environ["NINI_REDUCED_MOTION"] = previous
