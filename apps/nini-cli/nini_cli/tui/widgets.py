"""Textual widgets for the Nini TUI.

The transcript is a :class:`~textual.scroll_view.ScrollView`: it owns the line
cache and only materialises the lines the compositor asks for, so a 1000-message
session costs the same as a 10-message one.
"""

from __future__ import annotations

import asyncio
import os
import time
from bisect import bisect_right
from collections.abc import Awaitable, Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from rich.cells import cell_len
from rich.console import Console
from rich.segment import Segment
from rich.style import Style
from rich.text import Text
from textual.app import ComposeResult
from textual.binding import Binding
from textual.containers import Horizontal, Vertical, VerticalScroll
from textual.geometry import Size
from textual.message import Message
from textual.screen import ModalScreen, Screen
from textual.scroll_view import ScrollView
from textual.strip import Strip
from textual.widgets import Input, OptionList, Static, TextArea
from textual.widgets.option_list import Option
from textual.widgets.text_area import TextAreaTheme

from nini_cli.config import SCROLLBAR_MODES
from nini_cli.i18n import t
from nini_cli.tui import blocks as tblocks
from nini_cli.tui import motion, splash
from nini_cli.tui import palette as pal
from nini_cli.tui.keymap import ACTIONS, Keymap
from nini_cli.tui.models import (
    CHROME_ROLES,
    MessageData,
    PermissionEntry,
    SessionData,
    SubagentChild,
)
from nini_cli.tui.render import (
    arg_summary,
    compact,
    emphasize_card,
    empty_transcript,
    relative_time,
    render_background_block,
    render_checkpoint_marker,
    render_earlier,
    render_error_block,
    render_loading,
    render_message,
    render_opening,
    render_policy_summary,
    render_run,
    render_steer_chips,
    render_subagent_block,
    render_welcome,
    strip_background,
    time_label,
    truncate_cells,
)
from nini_cli.tui.session_timeline import (
    INLINE_CHILD_LIMIT,
    SessionTimeline,
    build_sidebar_sections,
    child_meta,
    filter_sessions,
    local_clock,
)
from nini_cli.tui.status_line import compose_status_line
from nini_cli.tui.store import TuiStore


def fuzzy_score(query: str, text: str) -> int | None:
    """Subsequence match; lower is better. ``None`` means "no match"."""

    query = query.strip().lower()
    if not query:
        return 0
    haystack = text.lower()
    position = 0
    score = 0
    for char in query:
        found = haystack.find(char, position)
        if found < 0:
            return None
        score += found - position
        position = found + 1
    return score


def command_token(text: str) -> tuple[int, str] | None:
    """The live `/command` token, as ``(start, query)``, or ``None``.

    Only the *first* line of the draft counts and only while the line starts
    with `/` and has no space yet: `/mo` is live, `/model ` is not (the command
    was completed), and a `/` inside prose never opens the panel.
    """

    line = text.split("\n", 1)[0]
    if not line.startswith("/"):
        return None
    if " " in line or "\t" in line:
        return None
    return (0, line[1:])


def at_token(text: str) -> tuple[int, str] | None:
    """The live `@word` token ending at the cursor, as ``(start, query)``.

    Mirrors the web console's rule: `@` only counts at the start of the prompt or
    right after whitespace, and a space ends the token (so `@src/ma` is live but
    `@src/ma ` is not). Returns ``None`` when the cursor is not inside one.
    """

    index = len(text) - 1
    while index >= 0:
        char = text[index]
        if char.isspace():
            return None
        if char == "@":
            before = text[index - 1] if index else None
            if before is None or before.isspace():
                return (index, text[index + 1 :])
            return None
        index -= 1
    return None


# --------------------------------------------------------------------- status
class StatusBar(Static):
    """Top bar: brand + workspace on the left, model/health/cursor on the right.

    The mint dot is the **only** chromatic element in the chrome; everything
    else is cold grey so the eye lands on the transcript.
    """

    DEFAULT_CSS = """
    StatusBar {
        height: 1;
        background: $nini-ink;
        color: $nini-dim;
        padding: 0 1;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="status")
        self._plain = ""
        self._left = Text()
        self._right = Text()
        self._state: dict[str, Any] = {}
        self._hover_hint = ""

    def update_view(
        self,
        *,
        workspace: str,
        project: str = "",
        project_filter: str = "",
        model: str,
        connection: str,
        seq: int,
        detail: str = "",
        focus: str = "",
        queue: int = 0,
    ) -> None:
        colours = {
            "connected": pal.OK,
            "connecting": pal.WARN,
            "reconnecting": pal.ERR,
            "disconnected": pal.FAINT,
        }
        marks = {"connected": "●", "connecting": "◌", "reconnecting": "◐", "disconnected": "○"}
        labels = {
            state: t(f"status.connection.{state}")
            for state in ("connected", "connecting", "reconnecting", "disconnected", "error")
        }
        left = Text()
        left.append("Nini", style=f"bold {pal.TEXT}")
        left.append("   ")
        if project:
            # The mapping the shell resolved: `project · /abs/root`. Displaying
            # the daemon's `--workspace` alone is what made every directory look
            # like the same tree (docs/PROJECTS.md §UI contract).
            left.append(compact(project, 32), style=pal.TEXT)
            left.append(" · ")
        # Cap the workspace so the focus marker and the `队列 N` counter that
        # follow it are never pushed off the right edge by a long temp path.
        left.append(compact(workspace or "(no workspace)", 40), style=pal.DIM)
        # The `/project` filter is state the user must see without opening
        # anything: it decides which sessions the sidebar (and the next page)
        # shows.  `项目：全部` is the unfiltered default; a real filter is BRAND
        # so it reads as "you are inside a project view now".
        left.append("   ")
        left.append(
            t("tui.project.filter", name=project_filter or t("tui.project.all")),
            style=pal.BRAND if project_filter else pal.FAINT,
        )
        if focus:
            # A focus marker that survives even when the hairline under the
            # prompt is invisible on a dim terminal: brand triangle + where the
            # next keystroke goes.
            left.append("   ")
            left.append("▸", style=pal.BRAND)
            left.append(" " + focus, style=pal.DIM)
        if queue > 0:
            # The queue is state the user must see without opening anything:
            # N prompts are waiting behind the running turn.
            left.append("   ")
            left.append(t("tui.queue.status", n=queue), style=pal.WARN)

        right = Text()
        right.append(model or "—", style=pal.DIM)
        right.append("  ·  ", style=pal.FAINT)
        colour = colours.get(connection, pal.FAINT)
        right.append(marks.get(connection, "◌"), style=colour)
        right.append(" " + labels.get(connection, connection), style=pal.DIM)
        note = detail or (t("tui.status.disconnected") if connection == "disconnected" else "")
        if note and connection != "connected":
            right.append(f" ({compact(note, 40)})", style=pal.FAINT)
        right.append("  ·  ", style=pal.FAINT)
        right.append(f"seq {seq}", style=pal.FAINT)

        self._state = {"left": left, "right": right}
        self._plain = f"{left.plain}  {right.plain}"
        self._paint()

    def set_hover_hint(self, hint: str) -> None:
        """Status-bar affordance while the pointer is over a clickable thing."""

        if hint == self._hover_hint:
            return
        self._hover_hint = hint
        self._paint()

    def _paint(self) -> None:
        left = self._state.get("left")
        right = self._state.get("right")
        if left is None or right is None:
            return
        if self._hover_hint:
            left = left.copy()
            left.append("   " + self._hover_hint, style=pal.BRAND)
        width = self.size.width or 0
        text = Text()
        text.append_text(left)
        gap = width - left.cell_len - right.cell_len - 2
        if width <= 0:
            text.append("  ·  ", style=pal.FAINT)
        elif gap >= 1:
            text.append(" " * gap)
        else:
            text.append("  ·  ", style=pal.FAINT)
        text.append_text(right)
        self.update(text)

    def on_resize(self) -> None:
        self._paint()

    @property
    def plain_text(self) -> str:
        return self._plain


class LoopChipClicked(Message):
    """The `/loop` prefix chip was clicked: open `/loop status` (design §5)."""


class TurnStatus(Static):
    """One animated row of turn state above the hint (contract §1.6 / §1.6.1).

    It is **not** the transcript.  While a turn runs the app ticks at 10 fps and
    rebuilds only this row: §N98's two coarse states — ``⠋ 回合进行中`` (a single
    cell rotating every 125 ms) and ``⠃ 模型输出中`` (two braille dots alternating
    every 300 ms) — plus the bar (determinate or sweeping) on the right.  Tool
    cards are repainted at 1 Hz by the same tick, so a long ``bash`` run never
    re-lays out the transcript.

    Finished turns freeze on one line (``✓ 完成 · 18.4s · 5 步``), hold it in
    ``OK`` for two seconds and then fade to ``FAINT`` — a single one-shot timer,
    never a recurring one.  Idle keeps **no** timer at all (the N72 CPU budget).
    """

    DEFAULT_CSS = """
    TurnStatus {
        height: 1;
        background: $nini-ink;
        color: $nini-dim;
        padding: 0 1;
        text-wrap: nowrap;
    }
    """

    #: Final reasons that carry their own copy (contract N95).
    FINAL_REASONS = (
        "completed",
        "aborted",
        "error",
        "empty",
        "max_iterations",
        "checkpoint_exhausted",
    )

    #: Used before the compositor knows the width (first paint, headless tests).
    FALLBACK_WIDTH = 108

    def __init__(self) -> None:
        super().__init__("", id="turn-status")
        self._plain = ""
        self._params: dict[str, Any] = {}
        self._key: tuple[Any, ...] | None = None
        self._loop_active = False
        """True when the row carries a `/loop` chip, so a click can open status."""
        self.renders = 0
        """How many times the row was actually rebuilt (tests: 0 while idle)."""

    # -- data ------------------------------------------------------------
    def clear(self) -> None:
        self._plain = ""
        self._params = {}
        self._key = None
        self.update("")

    def update_state(
        self,
        *,
        state: str,
        tool: str = "",
        elapsed_ms: int | None = None,
        steps: int = 0,
        error: str = "",
        faded: bool = False,
        frame: int = 0,
        model: str = "",
        provider: str = "",
        queue_len: int = 0,
        max_iterations: int | None = None,
        keys: Any = None,
        continuations: int = 0,
        continue_key: str = "enter",
        budget_hit: str = "",
        phase: str = "",
        animate: bool | None = None,
        loop_chip: str = "",
    ) -> None:
        if state == "idle":
            self.clear()
            return
        self._params = {
            "state": state,
            "tool": tool,
            "elapsed_ms": max(0, int(elapsed_ms or 0)),
            "steps": max(0, int(steps or 0)),
            "error": error,
            "faded": bool(faded),
            "frame": max(0, int(frame or 0)),
            "model": model,
            "provider": provider,
            "queue_len": max(0, int(queue_len or 0)),
            "max_iterations": max_iterations,
            "keys": keys,
            "continuations": max(0, int(continuations or 0)),
            "continue_key": continue_key or "enter",
            # Contract §34: "tokens" / "seconds" / "" — which budget ended it.
            "budget_hit": budget_hit if budget_hit in {"tokens", "seconds"} else "",
            # §N98: "streaming" / "running" — the coarse state of a live turn;
            # ``animate`` is left ``None`` so the pure line asks the terminal.
            "phase": phase if phase in {"streaming", "running"} else "",
            "animate": animate,
            # 设计 §5：`/loop` 运行态前缀 chip（`⏳ 托管 3/30 · 0→1`），与
            # spinner/步数同一行；窄屏由调用方折叠成 `⏳ 3/30`。
            "loop_chip": loop_chip or "",
        }
        self._loop_active = bool((loop_chip or "").strip())
        self._repaint()

    # -- painting --------------------------------------------------------
    @property
    def content_width(self) -> int:
        """Cells actually available for the row (padding already removed).

        ``content_size`` is the compositor's own answer; ``size`` can still be
        the *region* width during a layout pass, which would let the row borrow
        two padding cells and clip the last glyph.
        """

        try:
            width = self.content_size.width
        except Exception:  # noqa: BLE001 — not laid out yet
            width = 0
        if width <= 0:
            width = self.size.width
        return max(1, width) if width > 0 else self.FALLBACK_WIDTH

    def _repaint(self) -> None:
        if not self._params:
            return
        try:
            text = compose_status_line(width=self.content_width, **self._params)
        except Exception:  # noqa: BLE001 — a status row must never break the app
            return
        key = (text.plain, self._params.get("state"), self._params.get("faded"))
        if key == self._key:
            # Same frame (the tick can fire twice inside one 100 ms bucket):
            # nothing to repaint, so the compositor stays idle.
            return
        self._key = key
        self.renders += 1
        self._plain = text.plain
        self.update(text)

    def on_click(self) -> None:
        # 设计 §5：点击 chip 打开 `/loop status` 面板。没有 chip 时点击无意义。
        if self._loop_active:
            self.post_message(LoopChipClicked())

    def on_resize(self) -> None:
        # A different width needs a different layout (the tail drops segments in
        # a fixed order), so re-render the row we already have.
        self._key = None
        self._repaint()

    @property
    def plain_text(self) -> str:
        return self._plain


# -------------------------------------------------------------------- sidebar
class SessionSelected(Message):
    def __init__(self, session_id: str) -> None:
        super().__init__()
        self.session_id = session_id


ROW_HEADER = "header"
ROW_SESSION = "session"
ROW_ACTION = "action"
"""Sidebar row kinds. Headers and actions are one line tall, sessions two."""

CURRENT_PROJECT_LIMIT = 3
"""Current-project rows shown before ``＋ 还有 N 个`` folds the rest."""


@dataclass
class _Row:
    """One sidebar row: a section/day header, a session, or an action.

    Heights differ (header 1–2 lines, session 2, action 1), so ``SessionList``
    keeps a precomputed offset table instead of the old ``divmod(y, 2)``.
    """

    kind: str = ROW_SESSION
    id: str = ""
    title: str = ""
    meta: str = ""
    status: str = "idle"
    active: bool = False
    #: Header second line — the current project's root path.
    detail: str = ""
    #: Action row id: ``expand:current`` / ``collapse:current`` / ``new-here``
    #: / ``pin:toggle`` / ``search:older``.
    action: str = ""
    height: int = 2
    #: ``current`` / ``pinned`` / ``timeline`` / ``day`` / ``search`` / ``pin``.
    section: str = ""
    #: Contract §32 pin. Kept on the row so the ``★`` mark survives even when
    #: the current-project block claimed the session (mutual exclusion keeps the
    #: *row* in one block, not the pin state out of sight).
    pinned: bool = False


class SidebarAction(Message):
    """A click / Enter on a non-session row (``＋ 还有 N 个``, ``＋ 新建``…)."""

    def __init__(self, action: str) -> None:
        super().__init__()
        self.action = action


class SessionRowAction(Message):
    """``d`` / ``p`` on the highlighted session row of the sidebar.

    The keys live on :class:`SessionList` (printable characters must never be
    app-scope bindings), so the widget only reports *what* was asked; the app
    owns the confirm dialog, the optimistic pin and the rollback.
    """

    def __init__(self, action: str, session_id: str) -> None:
        super().__init__()
        self.action = action
        self.session_id = session_id


class SessionList(ScrollView):
    """Three-section ledger (当前项目 / 置顶 / 时间线) with variable line heights.

    A row is a header (1–2 lines), a session (2 lines: title over ``meta``) or
    an action (1 line).  Painting and hit-testing both go through ``_starts``, a
    precomputed prefix table, so nothing assumes a fixed row height any more.
    """

    can_focus = True
    FOCUS_ON_CLICK = True
    """Clicking a row opens the session *and* focuses the list (arrow keys),
    while any printable key is routed back to the prompt with the character
    intact (see ``NiniTUIApp._on_key``)."""

    BINDINGS = [
        Binding("up", "cursor_up", "up", show=False),
        Binding("down", "cursor_down", "down", show=False),
        Binding("home", "cursor_first", "first", show=False),
        Binding("end", "cursor_last", "last", show=False),
        Binding("enter", "open_cursor", "open", show=False),
        # Row keys (T436 / T450). Chords, not letters: the rest of the TUI
        # already uses ``ctrl+d`` for "delete the highlighted session" in the
        # picker, and a chord can never steal the first letter of typed prose.
        # No ``priority``: the chords are *also* app-global bindings (app.exit /
        # the command palette), so ``check_consume_key`` below claims them for
        # the ledger while it has the keyboard; after that the ordinary binding
        # pass finds these, which keeps the global meaning intact everywhere
        # else (composer, transcript, dialogs).
        Binding("ctrl+p", "pin_cursor", "pin", show=False),
        Binding("ctrl+d", "delete_cursor", "delete", show=False),
    ]

    DEFAULT_CSS = """
    SessionList {
        height: 1fr;
        background: $nini-sidebar;
        padding: 0;
        scrollbar-size-vertical: 1;
        scrollbar-size-horizontal: 0;
        scrollbar-gutter: stable;
        scrollbar-color: $nini-scroll;
        scrollbar-color-hover: $nini-scroll-hover;
        scrollbar-color-active: $nini-scroll-active;
        scrollbar-background: $nini-sidebar;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="session-list")
        self._rows: list[_Row] = []
        self._starts: list[int] = []
        self._total_height = 0
        self._cursor: int | None = None
        self._row_console = Console(width=40, color_system="truecolor", force_terminal=False)
        self._hover_index: int | None = None
        self.hover_repaints = 0

    # -- data ------------------------------------------------------------
    def set_rows(self, rows: list[_Row]) -> None:
        self._rows = rows
        self._reflow()
        if (
            self._cursor is None
            or self._cursor >= len(rows)
            or rows[self._cursor].kind != ROW_SESSION
        ):
            self._cursor = self.default_cursor()
        if self._hover_index is not None and self._hover_index >= len(rows):
            self._hover_index = None
        self.refresh()

    def _reflow(self) -> None:
        self._starts = []
        top = 0
        for row in self._rows:
            self._starts.append(top)
            top += max(1, row.height)
        self._total_height = top
        self._sync_size()

    def _sync_size(self) -> None:
        self.virtual_size = Size(max(1, self.size.width), max(1, self._total_height))

    def on_resize(self) -> None:
        self._sync_size()

    def set_scrollbar_mode(self, mode: str) -> None:
        """``auto`` / ``thin`` / ``hidden`` — see ``[appearance].scrollbar``."""

        mode = mode.strip().lower() if isinstance(mode, str) else "auto"
        if mode not in SCROLLBAR_MODES:
            mode = "auto"
        self.set_class(mode == "hidden", "scrollbar-hidden")

    # -- rows / cursor ---------------------------------------------------
    @property
    def rows(self) -> list[_Row]:
        return list(self._rows)

    @property
    def cursor(self) -> int | None:
        return self._cursor

    def row_index(self, session_id: str) -> int | None:
        """Row index of a session (tests / deep links); ``None`` when absent."""

        for index, row in enumerate(self._rows):
            if row.kind == ROW_SESSION and row.id == session_id:
                return index
        return None

    def line_offset(self, index: int) -> int:
        """First content line of row ``index`` (the offset table in public)."""

        return self._starts[index] if 0 <= index < len(self._starts) else 0

    def default_cursor(self) -> int | None:
        for index, row in enumerate(self._rows):
            if row.kind == ROW_SESSION and row.active:
                return index
        return self.first_session_index()

    def first_session_index(self) -> int | None:
        return next(
            (index for index, row in enumerate(self._rows) if row.kind == ROW_SESSION),
            None,
        )

    def last_session_index(self) -> int | None:
        return next(
            (
                index
                for index in range(len(self._rows) - 1, -1, -1)
                if self._rows[index].kind == ROW_SESSION
            ),
            None,
        )

    def _next_session(self, start: int, step: int) -> int | None:
        probe = start + step
        while 0 <= probe < len(self._rows):
            if self._rows[probe].kind == ROW_SESSION:
                return probe
            probe += step
        return None

    def move_cursor(self, step: int) -> None:
        """Move between session rows, skipping headers and action rows."""

        current = self._cursor
        if current is None or current >= len(self._rows):
            target = self.default_cursor() if step > 0 else self.last_session_index()
        else:
            target = self._next_session(current, step)
        if target is None:
            return
        self._cursor = target
        self._scroll_to_row(target)
        self.refresh()

    def set_cursor(self, index: int | None) -> None:
        if index is None or not (0 <= index < len(self._rows)):
            return
        if self._rows[index].kind != ROW_SESSION:
            return
        self._cursor = index
        self._scroll_to_row(index)
        self.refresh()

    def _scroll_to_row(self, index: int) -> None:
        if not self._starts:
            return
        top = self._starts[index]
        height = max(1, self._rows[index].height)
        viewport = self.size.height
        start = int(self.scroll_offset.y)
        if top < start:
            self.scroll_to(y=top, animate=False)
        elif viewport > 0 and top + height > start + viewport:
            self.scroll_to(y=top + height - viewport, animate=False)

    # -- keyboard --------------------------------------------------------
    def action_cursor_up(self) -> None:
        self.move_cursor(-1)

    def action_cursor_down(self) -> None:
        self.move_cursor(1)

    def action_cursor_first(self) -> None:
        self.set_cursor(self.first_session_index())

    def action_cursor_last(self) -> None:
        self.set_cursor(self.last_session_index())

    def action_open_cursor(self) -> None:
        if self._cursor is None or self._cursor >= len(self._rows):
            return
        row = self._rows[self._cursor]
        if row.kind == ROW_SESSION:
            self.post_message(SessionSelected(row.id))

    def highlighted_id(self) -> str | None:
        """Session id under the keyboard cursor (``None`` on headers/actions)."""

        if self._cursor is None or self._cursor >= len(self._rows):
            return None
        row = self._rows[self._cursor]
        return row.id if row.kind == ROW_SESSION and row.id else None

    def _post_row_action(self, action: str) -> None:
        session_id = self.highlighted_id()
        if session_id:
            self.post_message(SessionRowAction(action, session_id))

    def action_pin_cursor(self) -> None:
        self._post_row_action("pin")

    def action_delete_cursor(self) -> None:
        self._post_row_action("delete")

    def check_consume_key(self, key: str, character: str | None) -> bool:
        """Tell Textual the ledger owns ``ctrl+d`` / ``ctrl+p`` while focused.

        Both chords are *also* app-global priority bindings (``app.exit`` and
        the command palette). Textual resolves app bindings before the focused
        widget's, so without this claim the global meaning would win and the row
        keys would never fire. Declaring the keys as consumed strips them from
        every ancestor's map for as long as this widget has the keyboard.
        """

        if key in {"ctrl+d", "ctrl+p"}:
            return True
        return super().check_consume_key(key, character)

    # -- painting --------------------------------------------------------
    @staticmethod
    def _tint(style: str, background: str | None) -> str:
        return f"{style} on {background}" if background else style

    def _dot(self, row: _Row) -> tuple[str, str]:
        if row.section == "pinned":
            return "★", pal.BRAND
        if row.status in {"error", "failed"}:
            return "●", pal.ERR
        if row.status in {"running", "pending"}:
            return "●", pal.BRAND
        return "·", pal.FAINT

    def _row_line(self, row: _Row, index: int, sub: int, width: int) -> Strip:
        cursor = index == self._cursor
        hovered = not row.active and self._hover_index == index
        background = pal.SELECT if row.active else (pal.HOVER if (hovered or cursor) else None)

        def paint(chunk: str, fg: str | None = None, bg: str | None = background) -> None:
            style = " ".join(part for part in (fg or "", f"on {bg}" if bg else "") if part)
            text.append(chunk, style=style)

        text = Text()
        # One-column rail: indigo block for the open session, a brand tick for
        # the keyboard cursor / hovered row.  It starts at column 0, so nothing
        # is clipped.
        if row.active:
            paint(" ", bg=pal.BRAND)
        elif cursor or hovered:
            paint("▏", fg=pal.BRAND)
        else:
            paint(" ")
        if sub == 0:
            mark, colour = self._dot(row)
            paint(" " + mark + " ", fg=colour)
            limit = max(4, width - 5)
            # T450: a pinned row claimed by 当前项目 still has to *say* it is
            # pinned — a glyph, not just the brand colour (colour alone is not a
            # label). The pin block's own dot is already ``★``.
            prefix = "★ " if row.pinned and row.section != "pinned" else ""
            title = truncate_cells(prefix + row.title, limit)
            paint(title, fg=f"bold {pal.TEXT}" if row.active or cursor else pal.DIM)
        else:
            paint("   ")
            paint(truncate_cells(row.meta, max(4, width - 5)), fg=pal.FAINT)
        if background and text.cell_len < width:
            paint(" " * (width - text.cell_len))
        strip = Strip(list(text.render(self._row_console))).adjust_cell_length(width)
        return strip_background(strip, pal.SIDEBAR)

    def _header_line(self, row: _Row, sub: int, width: int) -> Strip:
        text = Text()
        if row.section == "day":
            text.append("  " + truncate_cells(row.title, max(4, width - 2)), style=pal.FAINT)
        elif row.section == "empty":
            text.append(truncate_cells(row.title, width), style=pal.FAINT)
        else:
            mark = {"current": "▍ ", "pinned": "★ ", "timeline": ""}.get(row.section, "")
            text.append(truncate_cells(mark + row.title, width), style=f"bold {pal.DIM}")
        if sub > 0:
            text = Text()
            text.append("  " + truncate_cells(row.detail, max(4, width - 2)), style=pal.FAINT)
        text.pad_right(max(0, width - text.cell_len))
        strip = Strip(list(text.render(self._row_console))).adjust_cell_length(width)
        return strip_background(strip, pal.SIDEBAR)

    def _action_line(self, row: _Row, index: int, width: int) -> Strip:
        hovered = self._hover_index == index
        text = Text()
        text.append(" ", style=f"on {pal.HOVER}" if hovered else "")
        text.append(
            truncate_cells(row.title, max(4, width - 1)),
            style=f"{pal.FAINT} on {pal.HOVER}" if hovered else pal.FAINT,
        )
        if hovered and text.cell_len < width:
            text.append(" " * (width - text.cell_len), style=f"on {pal.HOVER}")
        strip = Strip(list(text.render(self._row_console))).adjust_cell_length(width)
        return strip_background(strip, pal.SIDEBAR)

    def _row_index_at(self, content_y: int) -> int | None:
        if not self._rows or content_y < 0 or content_y >= self._total_height:
            return None
        index = bisect_right(self._starts, content_y) - 1
        if 0 <= index < len(self._rows):
            return index
        return None

    def render_line(self, y: int) -> Strip:
        width = self.size.width
        if width <= 0:
            return strip_background(Strip.blank(1), pal.SIDEBAR)
        # ``y`` is viewport-relative: add the scroll offset to reach the row.
        content_y = y + int(self.scroll_offset.y)
        index = self._row_index_at(content_y)
        if index is None:
            return strip_background(Strip.blank(width), pal.SIDEBAR)
        row = self._rows[index]
        sub = content_y - self._starts[index]
        if row.kind == ROW_HEADER:
            return self._header_line(row, sub, width)
        if row.kind == ROW_ACTION:
            return self._action_line(row, index, width)
        return self._row_line(row, index, sub, width)

    async def _on_key(self, event: Any) -> None:
        """Any printable key is prose: hand it back to the prompt, char intact."""

        if event.is_printable:
            self.app.type_through(event.character or "")
            event.stop()
            event.prevent_default()

    def _row_at(self, event: Any) -> int | None:
        y = int(event.y) - int(self.styles.padding.top) + int(self.scroll_offset.y)
        return self._row_index_at(y)

    def row_at_screen(self, screen_x: float, screen_y: float) -> int | None:
        """Clickable row (session / action) under a *screen* coordinate.

        Headers answer ``None``: the pointer stays an arrow and a click there
        does nothing, exactly like the section titles.
        """

        region = self.region
        if not (region.x <= int(screen_x) < region.right):
            return None
        local = (
            int(screen_y) - self.region.y - int(self.styles.padding.top) + int(self.scroll_offset.y)
        )
        if local < 0:
            return None
        index = self._row_index_at(local)
        if index is None or self._rows[index].kind == ROW_HEADER:
            return None
        return index

    def on_mouse_move(self, event: Any) -> None:
        """Row tint under the pointer; OSC 22 is written by the app's classifier."""

        index = self._row_at(event)
        if index is not None and self._rows[index].kind == ROW_HEADER:
            index = None
        if index == self._hover_index:
            return  # moving inside the same row: zero repaint, zero OSC writes
        self._hover_index = index
        self.hover_repaints += 1
        self.refresh()

    def on_leave(self, event: Any = None) -> None:
        if self._hover_index is None:
            return
        self._hover_index = None
        self.refresh()

    def on_click(self, event: Any) -> None:
        # Selecting text in the ledger must not also switch sessions.
        if self.text_selection is not None:
            return
        index = self.row_at_screen(event.screen_x, event.screen_y)
        if index is None:
            return
        row = self._rows[index]
        event.stop()
        self.focus()
        if row.kind == ROW_ACTION:
            self.post_message(SidebarAction(row.action))
            return
        self._cursor = index
        self.post_message(SessionSelected(row.id))


class SessionPanel(Vertical):
    """Session ledger with three blocks: 当前项目 / 置顶 / 时间线.

    Grouping is a rendering concern: the data layer keeps contract §32's order
    (pinned first, then newest ``updated_at``) untouched, and
    :func:`~nini_cli.tui.session_timeline.build_sidebar_sections` splits the
    loaded rows here.
    """

    DEFAULT_CSS = """
    SessionPanel {
        width: 34;
        padding: 0 1;
        background: $nini-sidebar;
    }
    .panel-title { height: 1; color: $nini-faint; margin-bottom: 1; }
    #session-search {
        height: 1;
        display: none;
        background: $nini-sidebar;
        border: none;
        padding: 0 1;
    }
    #session-search.visible { display: block; }
    #session-list { height: 1fr; background: $nini-sidebar; border: none; padding: 0; }
    #session-footer { height: 1; color: $nini-faint; }
    """

    def __init__(self) -> None:
        super().__init__(id="sidebar")
        self._titles: list[str] = []
        self._clients_text = ""
        self._store: TuiStore | None = None
        self._clients = 1
        self._workspace_root = ""
        self._can_pin = False
        self._search_text = ""
        self._expanded_current = False
        self._footer = ""

    def compose(self) -> ComposeResult:
        yield Static(t("tui.sidebar.title"), classes="panel-title")
        yield Input(placeholder=t("tui.sidebar.search"), id="session-search")
        yield SessionList()
        yield Static("", id="session-footer")

    # -- data ------------------------------------------------------------
    def update_view(
        self,
        store: TuiStore,
        clients: int,
        *,
        workspace_root: str = "",
        can_pin: bool = False,
    ) -> None:
        self._store = store
        self._clients = clients
        self._workspace_root = workspace_root
        self._can_pin = can_pin
        self.rebuild()

    def rebuild(self) -> None:
        store = self._store
        if store is None:
            return
        rows = self._build_rows(store)
        self.query_one(SessionList).set_rows(rows)
        self._footer = self._footer_text(store)
        self.query_one("#session-footer", Static).update(Text(self._footer, style=pal.FAINT))

    def _footer_text(self, store: TuiStore) -> str:
        query = self._search_text.strip()
        if query:
            count = len(filter_sessions(self._session_rows(store), query))
            return t("tui.sidebar.searchStatus", query=query, count=count)
        remote = max(0, self._clients - 1)
        label = t("tui.clients", clients=self._clients)
        if remote:
            label += t("tui.clients.remote", remote=remote)
        self._clients_text = label
        return label

    @staticmethod
    def _session_rows(store: TuiStore) -> list[SessionData]:
        return [store.sessions[sid] for sid in store.session_order if sid in store.sessions]

    @staticmethod
    def _pretty_root(path: str) -> str:
        """``/Users/me`` → ``~`` for the header line (the mock's ``~/nini``)."""

        home = os.path.expanduser("~")
        if home and home != "~" and (path == home or path.startswith(home + os.sep)):
            return "~" + path[len(home) :]
        return path

    def _build_rows(self, store: TuiStore) -> list[_Row]:
        rows: list[_Row] = []
        self._titles = []
        groups = build_sidebar_sections(
            self._session_rows(store),
            self._workspace_root,
            query=self._search_text,
        )
        seen_sections: set[str] = set()
        for group in groups:
            if group.section not in seen_sections:
                seen_sections.add(group.section)
                label = t("tui.sidebar.timeline") if group.section == "timeline" else group.label
                header = _Row(
                    kind=ROW_HEADER,
                    id=f"header:{group.section}",
                    title=label,
                    section=group.section,
                    detail=self._pretty_root(group.detail) if group.detail else "",
                    height=2 if group.detail else 1,
                )
                rows.append(header)
            if group.section == "timeline":
                rows.append(
                    _Row(
                        kind=ROW_HEADER,
                        id=f"day:{group.key}",
                        title=group.label,
                        section="day",
                        height=1,
                    )
                )
            items = list(group.items)
            total = len(items)
            if group.section == "current" and not self._expanded_current:
                items = items[:CURRENT_PROJECT_LIMIT]
            for session in items:
                rows.append(self._session_row(store, session, group.section))
                self._titles.append(truncate_cells(session.title or t("tui.newSession"), 26))
            if group.section == "current":
                folded = total - len(items)
                if total > CURRENT_PROJECT_LIMIT:
                    expanded = self._expanded_current
                    rows.append(
                        _Row(
                            kind=ROW_ACTION,
                            id="action:current-fold",
                            title=(
                                t("tui.sidebar.less")
                                if expanded
                                else t("tui.sidebar.more", n=folded)
                            ),
                            action="collapse:current" if expanded else "expand:current",
                            height=1,
                            section="current",
                        )
                    )
                rows.append(
                    _Row(
                        kind=ROW_ACTION,
                        id="action:new-here",
                        title=t("tui.sidebar.newHere"),
                        action="new-here",
                        height=1,
                        section="current",
                    )
                )
        if not groups and self._search_text.strip():
            rows.append(
                _Row(
                    kind=ROW_HEADER,
                    id="header:empty",
                    title=t("tui.sessions.noMatch"),
                    section="empty",
                    height=1,
                )
            )
        if self._can_pin and store.active is not None:
            pinned = store.active.pinned
            rows.append(
                _Row(
                    kind=ROW_ACTION,
                    id="action:pin",
                    title=t("tui.sidebar.unpin") if pinned else t("tui.sidebar.pin"),
                    action="pin:toggle",
                    height=1,
                    section="pin",
                )
            )
        if self._search_text.strip() and store.sessions_has_more:
            rows.append(
                _Row(
                    kind=ROW_ACTION,
                    id="action:search-older",
                    title=t("tui.sidebar.searchOlder"),
                    action="search:older",
                    height=1,
                    section="search",
                )
            )
        return rows

    def _session_row(self, store: TuiStore, session: SessionData, section: str) -> _Row:
        # The count is "how many messages are in memory for this session", not
        # "how many it has" — with lazy loading the latter is unknown until the
        # session is opened (the footer shows the same number).
        count = store.loaded_count(session.id) if store.has_transcript(session.id) else 0
        meta = " · ".join(
            part
            for part in (
                relative_time(session.updated_at),
                t("tui.session.count", count=count) if count else "",
            )
            if part
        )
        return _Row(
            id=session.id,
            title=session.title or t("tui.newSession"),
            meta=meta,
            status=session.status or "idle",
            active=session.id == store.active_session,
            section=section,
            height=2,
            pinned=session.pinned,
        )

    # -- search / fold state --------------------------------------------
    @property
    def search_visible(self) -> bool:
        try:
            return self.query_one("#session-search", Input).display
        except Exception:  # noqa: BLE001 — before compose
            return False

    @property
    def search_text(self) -> str:
        return self._search_text

    @property
    def can_pin(self) -> bool:
        return self._can_pin

    def show_search(self) -> None:
        field = self.query_one("#session-search", Input)
        field.add_class("visible")
        field.display = True
        field.focus()
        field.cursor_position = len(field.value)

    def close_search(self) -> None:
        field = self.query_one("#session-search", Input)
        field.value = ""
        self._search_text = ""
        field.remove_class("visible")
        field.display = False
        self.rebuild()
        self.query_one(SessionList).focus()

    def set_query(self, query: str) -> None:
        self._search_text = query
        self.rebuild()

    def toggle_current(self, expanded: bool | None = None) -> None:
        self._expanded_current = not self._expanded_current if expanded is None else bool(expanded)
        self.rebuild()

    def on_input_changed(self, event: Input.Changed) -> None:
        if event.input.id != "session-search":
            return
        self.set_query(event.value)

    def on_input_submitted(self, event: Input.Submitted) -> None:
        if event.input.id != "session-search":
            return
        event.stop()
        self.query_one(SessionList).action_open_cursor()

    @property
    def titles(self) -> list[str]:
        return list(self._titles)

    def set_scrollbar_mode(self, mode: str) -> None:
        self.query_one(SessionList).set_scrollbar_mode(mode)

    @property
    def clients_text(self) -> str:
        return self._clients_text

    @property
    def footer_text(self) -> str:
        return self._footer


# ----------------------------------------------------------------- transcript
@dataclass
class _Block:
    message_id: str
    height: int | None = None
    lines: list[Strip] | None = None
    cards: list[tuple[str, int, int]] = field(default_factory=list)
    #: "message" | "run" | "error" | "system" | "subagent" | "background" |
    #: "policy" | "empty" — the transcript block model's `kind` for the first
    #: six (design 2026-12-07 §2.2); a policy block is one folded summary row
    #: for the turn that owns it, updated in place when the count grows.
    kind: str = "message"
    turn: str = ""
    #: The messages folded into this block (``run`` only). A touched message id
    #: is mapped back to the block through this, so one card does not repaint
    #: the whole run and a run does not miss a member's update.
    member_ids: tuple[str, ...] = ()
    #: The local line that toggles the block (a folded run's header, a tail
    #: row). ``None`` = nothing to open here.
    toggle_line: int | None = None


EMPTY_BLOCK_ID = "__empty__"
"""Pseudo message id for the "no messages yet" block (never sent to the service)."""
WELCOME_BLOCK_ID = "__welcome__"
"""Pseudo block: a session list is loaded but no transcript is open yet."""
EARLIER_BLOCK_ID = "__earlier__"
WAITING_BLOCK_ID = "__waiting__"
"""Pseudo block at the top: the "load earlier" row for a paged transcript."""
POLICY_BLOCK_PREFIX = "policy:"
"""Pseudo message id prefix for a turn's folded policy summary."""
STEERS_BLOCK_ID = "__steers__"
"""ADR-0007: one block holding the session's delivery chips (steer / break)."""
TOGGLE_ROW_ID = "__toggle__"
"""Card id a foldable *header* row answers to (expand/collapse, never a part)."""
FOLDABLE_KINDS = frozenset({"run", "subagent", "background"})


def _member_ids(block: tblocks.Block | None) -> tuple[str, ...]:
    """The messages a block owns: a run folds several, everything else one."""

    if block is None:
        return ()
    if isinstance(block, tblocks.RunBlock):
        return tuple(block.ids)
    ident = getattr(block, "id", "")
    return (ident,) if isinstance(ident, str) and ident else ()


def _text_or_none(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


#: The reader is "near the top" of the loaded window at this many lines or less,
#: which is when the next older page is fetched (one page per trigger).
LOAD_EARLIER_THRESHOLD = 3


class LoadEarlier(Message):
    """Posted by the transcript when the viewport reaches the top of the window."""

    def __init__(self, retry: bool = False) -> None:
        super().__init__()
        self.retry = retry


class TranscriptView(ScrollView):
    """Virtualised message flow (only the lines in view are built).

    Three invariants keep a 1000-turn session as light as a 10-turn one:

    1. **Lazy heights.**  Opening a session measures only the tail that fits on
       screen (the part the user is looking at, since the view starts pinned to
       the bottom); the rest of the transcript is measured by a background
       worker that yields to the event loop between batches.  Startup therefore
       does not depend on how much history the session has.
    2. **Incremental reflow.**  A streamed delta invalidates one block and fixes
       up the line offsets from that block onwards — never a full walk.
    3. **Follow is a position, not a mode.**  ``_follow`` mirrors the actual
       scroll offset (``watch_scroll_y``), so a wheel tick that leaves the
       bottom stays where the user put it, even while a reply streams in.

    Clicks never take focus away from the prompt (``FOCUS_ON_CLICK``), and the
    only hover feedback is on the tool/thinking cards that a click can toggle.
    """

    can_focus = True
    FOCUS_ON_CLICK = True
    """Clicking a card focuses the transcript (PgUp/PgDn).  Any printable key
    still goes to the prompt with its character (type-through in the app)."""

    ALLOW_SELECT = True
    """Dragging over prose / tool output selects real text (see ``get_selection``)."""

    BINDINGS = [
        Binding("enter", "toggle_selected", "Toggle card", show=False),
        Binding("space", "toggle_selected", "Toggle card", show=False),
    ]

    DEFAULT_CSS = """
    TranscriptView {
        height: 1fr;
        background: $nini-ink;
        color: $nini-text;
        padding: 1 1 0 1;
        scrollbar-size-vertical: 1;
        scrollbar-size-horizontal: 0;
        scrollbar-color: $nini-scroll;
        scrollbar-color-hover: $nini-scroll-hover;
        scrollbar-color-active: $nini-scroll-active;
        scrollbar-background: $nini-ink;
        scrollbar-corner-color: $nini-ink;
    }
    """

    #: Below this many blocks a cold layout measures everything at once: the
    #: bookkeeping for a deferred measure costs more than it saves.
    COLD_LAYOUT_THRESHOLD = 48
    #: Blocks measured per worker slice before yielding to the event loop.
    MEASURE_BATCH = 24

    def __init__(self) -> None:
        super().__init__(id="transcript")
        self.store: TuiStore | None = None
        self._blocks: list[_Block] = []
        self._by_id: dict[str, _Block] = {}
        self._starts: list[int] = []
        self._total = 0
        self._rich_console = Console(width=80, color_system="truecolor", force_terminal=False)
        self._rich_width = 0
        self._wrap_width = 0
        """Content width the cached wraps/heights were measured at (T894).

        A viewport height change keeps this width, so it must not invalidate the
        wraps; only a different width does."""
        self._follow = True
        self._partial = False
        """True while the blocks *above* the measured tail still lack heights."""
        self._tail_from = 0
        """Index of the first block whose height is known (0 = whole layout)."""
        self._hover: tuple[str, str] | None = None
        """``(block key, part id)`` of the card under the pointer, if any."""
        self._pointed: str | None = None
        """Block key under the pointer — the target of one-key copy.

        Tracked on every mouse move (unlike ``_hover``, which only repaints when
        a *card* changes): the cursor block must be current the instant the copy
        key is pressed, and moving from prose to prose costs no repaint.
        """
        self.hover_repaints = 0
        """Repaints requested by pointer changes (tests assert plain text = 0)."""
        self._measure_worker: Any = None
        self._anchor_abs = 0
        """Absolute line the reader was on when a cold layout started."""
        self._from_bottom = 0
        """Lines between the reader and the end, refreshed whenever they move:
        the fallback when a line number no longer means the same text."""
        self._anchor_width = 0
        """Render width at capture time: a different width means a re-wrap."""
        self._anchor_abs_valid = True
        """False once the reader scrolled: the captured line is stale then."""
        self._layout_shift = False
        """True while *we* resize ``virtual_size``: Textual clamps the offset to
        the temporary size, which says nothing about where the reader wants to
        be — the scroll watcher must ignore those events."""
        self._live_render_key: str | None = None
        """Block key last painted as live (a reasoning body following its tail);
        when it stops being live the block is re-rendered once to show the
        beginning of the thought (see ``_settle_live_label``)."""
        #: ``idle`` / ``loading`` / ``error`` / ``capped`` — the row above the
        #: oldest loaded message (see ``render_earlier``).
        self.earlier_state = "idle"
        #: Motion clock for the loading rows (opening / earlier / waiting); the
        #: app advances it only while one of them is actually on screen.
        self.motion_ms = 0.0
        self._motion_repaints = 0
        self._earlier_armed = True
        """False until the viewport leaves the top, so one page per approach."""
        self._anchor_block: tuple[str, int] | None = None
        """``(block key, local line)`` at the top of the viewport when a page was
        prepended — restored afterwards so the reading position never jumps."""
        self._pending_scrolls = 0
        """Deferred ``scroll_end`` requests whose completion has not run yet.

        Textual defers ``scroll_end`` to ``call_after_refresh`` so it can read
        the post-layout ``max_scroll_y``.  ``Pilot.pause()`` drains messages
        but not that refresh callback, so a test that asserted the offset after
        one pause measured the *previous* position on a loaded box (T1221).
        This counter is the product's observable completion signal.
        """
        self._scroll_epoch = 0
        """Generation of the newest scrolling intent.

        Every explicit scroll (``go_top`` / ``page_up`` / wheel / a newer
        ``scroll_end``) bumps this.  A deferred ``scroll_end`` remembers the
        epoch it was scheduled under and skips its scroll when the epoch has
        moved on, so a follow pin from a cold open or reflow cannot drag a
        reader who already jumped elsewhere back to the bottom (T1283).
        """
        # -- the block model (design 2026-12-07 §7) --------------------------
        self._model: dict[str, tblocks.Block] = {}
        """Block key → the pure model's block (rebuild by every ``_layout``)."""
        self._member_to_key: dict[str, str] = {}
        """Message id → block key (a folded run owns several messages)."""
        self._approvals_by_part: dict[str, str] = {}
        """Part id → live permission id (§4 ``approved``; never persisted)."""
        self._expanded_runs: set[str] = set()
        """Run keys the reader opened. Stable keys ⇒ the state survives paging."""
        self._expanded_tails: set[str] = set()
        """``subagents`` / ``bgjobs`` tail rows the reader opened."""
        # -- counters (tests / benchmark read these) ----------------------
        self.lines_painted = 0
        self.reflows = 0
        self.blocks_measured = 0
        self.first_frame_blocks = 0
        """Blocks measured for the very first frame (0 until the first layout)."""
        self.earlier_requests = 0
        """How many ``LoadEarlier`` messages this view posted (test observability)."""
        # -- scrollbar -------------------------------------------------------
        self._scrollbar_mode = "auto"
        """``auto`` / ``thin`` / ``hidden`` from ``[appearance].scrollbar``."""
        self._scrollbar_cols = 0
        """Columns the bar takes from the wrap width right now (0 or 1)."""
        self._scrollbar_settling = False
        """Guard: a gutter flip re-measures once, never in a loop."""

    # -- data ------------------------------------------------------------
    def attach_store(self, store: TuiStore) -> None:
        self.store = store

    def set_scrollbar_mode(self, mode: str) -> None:
        """Apply ``auto`` / ``thin`` / ``hidden`` and re-measure if the width moved.

        ``auto`` spends the column only while the content overflows; ``thin``
        reserves it for good (a steady 1-column gutter, no shift); ``hidden``
        paints no thumb but keeps wheel / ``PgUp`` scrolling.
        """

        mode = mode.strip().lower() if isinstance(mode, str) else "auto"
        if mode not in SCROLLBAR_MODES:
            mode = "auto"
        self._scrollbar_mode = mode
        self.set_class(mode == "thin", "scrollbar-thin")
        self.set_class(mode == "hidden", "scrollbar-hidden")
        if mode == "thin":
            self._scrollbar_cols = 1
        elif mode == "hidden":
            self._scrollbar_cols = 0
        self.set_class(bool(self._scrollbar_cols), "has-overflow")
        self._invalidate_all()
        self._reflow(cold=len(self._blocks) > self.COLD_LAYOUT_THRESHOLD)
        self.refresh()

    def _wants_scrollbar(self) -> bool:
        if self._scrollbar_mode == "hidden":
            return False
        if self._scrollbar_mode == "thin":
            return True
        return self._total > max(1, self.size.height)

    def _sync_scrollbar(self) -> bool:
        """Flip the 1-column gutter if overflow crossed the edge. Returns changed."""

        wanted = 1 if self._wants_scrollbar() else 0
        if wanted == self._scrollbar_cols:
            return False
        self._scrollbar_cols = wanted
        # ``stable`` keeps the reserved column while the bar is showing, so a
        # streaming answer growing by one line never nudges the wrap.
        self.set_class(bool(wanted), "has-overflow")
        return True

    def set_earlier_state(self, state: str) -> None:
        """Mark the top row as idle / loading / error / capped and repaint."""

        if state != self.earlier_state:
            self.earlier_state = state
            block = self._by_id.get(EARLIER_BLOCK_ID)
            if block is not None:
                block.lines = None
                block.height = None
                self._reflow()
            self.refresh()

    def refresh_content(
        self,
        touched: Iterable[str] | None = None,
        *,
        structural: bool = False,
        force: bool = False,
        policy: bool = False,
        steers: bool = False,
        preserve_anchor: bool = False,
    ) -> None:
        """Re-render what changed.  Called once per event batch, never per token.

        ``preserve_anchor`` is used after an older page was prepended: the block
        the reader was at (plus its line inside that block) is captured before
        the layout is rebuilt and scrolled back to afterwards, so loading history
        never moves the text under the cursor.
        """

        if self.store is None:
            return
        # A block that stopped being live must be re-rendered once: no event
        # touches it again, so its "still streaming" label would stay stale.
        self._settle_live_label()
        cold = force
        if preserve_anchor:
            self._anchor_block = self._top_block_anchor()
            self._from_bottom = int(max(0, self.max_scroll_y - self.scroll_offset.y))
        if force or structural or policy:
            # Only a structural change can move blocks around, so the O(n)
            # layout walk is skipped for the (much more common) plain delta.
            messages = self.store.active_messages()
            layout = self._layout(messages)
            ids = [self._key_of(kind, ident, turn) for kind, ident, turn in layout]
            if ids != [block.message_id for block in self._blocks]:
                self._rebuild(layout)
                # A cold tail measure is for a long transcript whose history has
                # not been measured yet. A warm append (one system notice) only
                # adds a single unmeasured block; treating that as a cold layout
                # collapsed the virtual size to the tail and rebuilt every block
                # on the next frame (T894).
                unmeasured = sum(1 for block in self._blocks if block.height is None)
                cold = cold or self._partial or unmeasured > self.COLD_LAYOUT_THRESHOLD
            if policy:
                self._invalidate_policy()
        # A chip state change (consumed / queued / …) is not structural: the
        # block already exists and only its lines must be rebuilt.
        if steers:
            self._invalidate_steers()
        if force:
            self._invalidate_all()
        else:
            self._invalidate(touched)
        if preserve_anchor:
            # Old pages arrive *above* what was already measured: measure the new
            # blocks, keep every cached height, then restore the reading position.
            self._settle_prepend()
        else:
            self._reflow(cold=cold)
        self.refresh()

    def _live_message_id(self) -> str | None:
        """The assistant message still being written (``None`` once idle).

        Only this message may grow, so only its parts are painted as live: an
        open reasoning body follows the *tail* while it streams and switches to
        the beginning once the step settles.
        """

        store = self.store
        if store is None or store.active_session is None or not store.turn_is_running():
            return None
        for mid in reversed(store.messages.get(store.active_session, [])):
            message = store.message_by_id.get(mid)
            if message is None or message.role in CHROME_ROLES:
                continue  # chrome rows never own a step
            if message.role == "user":
                return None  # the prompt is in flight: no assistant step yet
            return message.id
        return None

    def _live_block_key(self) -> str | None:
        """Block key painted with live labels right now."""

        mid = self._live_message_id()
        if mid is None:
            return None
        return self._member_to_key.get(mid, mid)

    def _settle_live_label(self) -> None:
        """Re-render the block that just stopped streaming.

        While a step streams its open reasoning body paints the tail; a settled
        step should show the beginning.  ``turn.finished`` touches no message,
        so without this one invalidation the body would keep the live window.
        """

        current = self._live_block_key()
        previous = self._live_render_key
        self._live_render_key = current
        if previous is None or previous == current:
            return
        block = self._by_id.get(previous)
        if block is not None:
            block.lines = None
            block.height = None

    @staticmethod
    def _key_of(kind: str, ident: str, turn: str) -> str:
        """Block key for a layout row (policy rows are keyed by their turn)."""

        if kind == "policy":
            return POLICY_BLOCK_PREFIX + turn
        if kind == "welcome":
            return WELCOME_BLOCK_ID
        if kind == "earlier":
            return EARLIER_BLOCK_ID
        if kind == "waiting":
            return WAITING_BLOCK_ID
        if kind == "steers":
            return STEERS_BLOCK_ID
        return ident

    def _layout(self, messages: Sequence[MessageData]) -> list[tuple[str, str, str]]:
        """Order blocks from the shared block model (design 2026-12-07 §7).

        ``(kind, key, turn)``; the six content kinds come straight from
        ``tui.blocks.group()`` — a ``run`` folds a stretch of tool-only
        assistant messages into one row, ``error`` owns a failed turn, and the
        ``subagent`` / ``background`` tails close the sequence. A policy block
        still sits after the turn's *last assistant* message (falling back to
        the turn's last message), never between the user prompt and the answer:
        the anchor is resolved through the message's own block, so a folded run
        carries the summary row after it.

        When the service says older messages exist, an ``earlier`` row leads the
        transcript — that row is both the "scroll up to load" affordance and the
        retry target when a page fails.
        """

        assert self.store is not None
        store = self.store
        session = store.active_session or ""
        if store.active_session is None:
            return [("welcome", WELCOME_BLOCK_ID, "")]
        # ADR-0007: a steer's wire user row is drawn as a chip (steers block) and
        # never opens a turn key. It must still reach ``group()`` though, which
        # ends the tool run at that boundary: the tools before a steer belong to
        # the turn before it, the tools after it to the continuation. So the
        # turn map is built from the non-steer rows while the fold sees them all.
        turns = [message for message in messages if not store.is_steer_message(message)]
        groups = {turn: store.policy_groups(session, turn) for turn in store.policy_turns(session)}
        groups = {turn: rows for turn, rows in groups.items() if rows}
        window = store.window(session)
        lead: list[tuple[str, str, str]] = []
        paging = self.earlier_state != "idle" or (window is not None and window.has_more)
        if paging or (window is not None and window.capped):
            lead = [("earlier", EARLIER_BLOCK_ID, "")]
        if not turns:
            return lead + [("empty", EMPTY_BLOCK_ID, "")]

        # Which message belongs to which turn, so a policy row can be anchored.
        turn_messages: dict[str, list[str]] = {}
        last_assistant: dict[str, str] = {}
        last_message: dict[str, str] = {}
        current = ""
        for message in turns:
            if message.role == "user":
                current = message.id
            if not current:
                continue
            turn_messages.setdefault(current, []).append(message.id)
            last_message[current] = message.id
            if message.role == "assistant":
                last_assistant[current] = message.id

        model = self._group_blocks(messages)
        self._model = {block.key: block for block in model}
        self._member_to_key = {}
        self._approvals_by_part = self._map_approvals(model)

        layout: list[tuple[str, str, str]] = list(lead)
        positions: dict[str, int] = {}
        for block in model:
            layout.append((block.kind, block.key, ""))
            index = len(layout) - 1
            for member in _member_ids(block):
                self._member_to_key[member] = block.key
                positions[member] = index

        insert_after: dict[int, list[str]] = {}
        unplaced: list[str] = []
        for turn in groups:
            anchor = last_assistant.get(turn) or last_message.get(turn)
            index = positions.get(anchor or "")
            if index is None:
                # The anchor produced no block (an empty Done tail): walk back to
                # the newest message of the turn that did.
                for candidate in reversed(turn_messages.get(turn, [])):
                    if candidate in positions:
                        index = positions[candidate]
                        break
            if index is None:
                unplaced.append(turn)
            else:
                insert_after.setdefault(index, []).append(turn)

        final: list[tuple[str, str, str]] = []
        for index, row in enumerate(layout):
            final.append(row)
            for turn in insert_after.get(index, ()):
                final.append(("policy", turn, turn))
        # A policy bucket without a matching message (turn key missing from the
        # loaded page, or only empty messages) still shows, at the end, instead
        # of being dropped.
        for turn in unplaced:
            final.append(("policy", turn, turn))
        if store.steer_chips(session):
            final.append(("steers", STEERS_BLOCK_ID, ""))
        app = self._app_or_none()
        waiting = getattr(app, "waiting_for_first_token", None)
        if callable(waiting) and waiting():
            final.append(("waiting", WAITING_BLOCK_ID, ""))
        return final

    def _group_blocks(self, messages: Sequence[MessageData]) -> list[tblocks.Block]:
        """Flatten the store into the pure grouping (no store access down there).

        ``show_system`` is always on here: the TUI has no "system events" switch
        because its ``role=system`` rows are CLI feedback (`!cmd` output, errors,
        command results) — hiding them would drop the only place a failed
        command is reported. The Web switch exists for injected prompt context,
        which the TUI never renders.
        """

        assert self.store is not None
        store = self.store
        entries = []
        for message in messages:
            data = message.data or {}
            entries.append(
                tblocks.Entry(
                    id=message.id,
                    role=message.role,
                    parts=tuple(store.parts_of(message)),
                    created_at=message.created_at or None,
                    status=message.status,
                    error=_text_or_none(data.get("error")),
                    notice=_text_or_none(data.get("notice")),
                    # ADR-0007: a steer / break row owns no row of its own, but
                    # it ends the tool run (see ``blocks.group``).
                    steer=store.is_steer_message(message),
                )
            )
        window = store.window()
        session = store.active
        subagents = session.subagent_summary if session is not None else None
        if subagents is not None:
            # ADR-0006: no `sessions.subagents` for this agent ⇒ no tail block
            # (opencode never has children). Unknown agent keeps today's row.
            app = self._app_or_none()
            supported = getattr(app, "subagents_supported", None)
            if callable(supported) and not supported(session):
                subagents = None
        jobs = tuple(store.shell_jobs.values()) if self._shell_background() else ()
        return tblocks.group(
            entries,
            subagents=subagents,
            jobs=jobs,
            show_system=True,
            # The page boundary is the caller's knowledge (§2.4): a top-of-window
            # run is keyed `run:before-window` instead of `run:first`.
            has_older=bool(window is not None and window.has_more),
        )

    def _shell_background(self) -> bool:
        """``shell.background`` capability (contract §32) — the tail's gate."""

        if self.store is None:
            return False
        if self.store.shell_jobs:
            # We only start one when the daemon advertises the capability; a
            # job that is already streaming proves it.
            return True
        app = self._app_or_none()
        capabilities = set(getattr(app, "capabilities", ()) or ())
        advertised = (self.store.server or {}).get("capabilities")
        if isinstance(advertised, (list, tuple)):
            capabilities.update(str(item) for item in advertised)
        return "shell.background" in capabilities

    def _map_approvals(self, model: Sequence[tblocks.Block]) -> dict[str, str]:
        """Live approvals (§4) → tool part ids, consumed in wire order.

        A `permission.resolved` carries the tool **name**, not a part id (§2.5),
        so the marker is best-effort: an allowed `bash` marks the oldest
        unmarked `bash` row in the session. It is a live-only trace (reload
        drops it) and must never be written back as a persisted fact.
        """

        assert self.store is not None
        store = self.store
        entries = [
            entry
            for entry in store.permissions
            if entry.decision == "allow" and entry.by in {"cli", "web", "mobile"}
        ]
        if not entries:
            return {}
        used: set[str] = set()
        mapped: dict[str, str] = {}
        session = store.active_session or ""
        for block in model:
            if not isinstance(block, tblocks.RunBlock):
                continue
            for pid in block.part_ids:
                part = store.parts.get(pid)
                if part is None or part.type != "tool":
                    continue
                for entry in entries:
                    if entry.id in used:
                        continue
                    if entry.session and session and entry.session != session:
                        continue
                    if entry.tool and part.tool_name and entry.tool != part.tool_name:
                        continue
                    used.add(entry.id)
                    mapped[pid] = entry.id
                    break
        return mapped

    def _rebuild(self, layout: Sequence[tuple[str, str, str]]) -> None:
        """Keep every block object that survives, with its measured height."""

        blocks: list[_Block] = []
        by_id: dict[str, _Block] = {}
        for kind, ident, turn in layout:
            key = self._key_of(kind, ident, turn)
            block = self._by_id.get(key) or _Block(key, kind=kind, turn=turn)
            block.kind = kind
            block.turn = turn
            model = self._model.get(key)
            block.member_ids = _member_ids(model) if model is not None else ()
            blocks.append(block)
            by_id[key] = block
        self._blocks = blocks
        self._by_id = by_id

    def _invalidate(self, ids: Iterable[str] | None) -> None:
        for ident in ids or ():
            block = self._by_id.get(ident)
            if block is None:
                # A message folded into a run: the touched id is a member, not a
                # block key. Without this a streamed tool result would never
                # repaint the row that owns it.
                key = self._member_to_key.get(ident)
                block = self._by_id.get(key) if key else None
            if block is not None:
                block.lines = None
                block.height = None

    def _invalidate_all(self) -> None:
        for block in self._blocks:
            block.lines = None
            block.height = None
        self._partial = False
        self._tail_from = 0

    def _invalidate_policy(self) -> None:
        for block in self._blocks:
            if block.kind == "policy":
                block.lines = None
                block.height = None

    def _invalidate_steers(self) -> None:
        block = self._by_id.get(STEERS_BLOCK_ID)
        if block is not None:
            block.lines = None
            block.height = None

    def refresh_steers(self) -> None:
        """Repaint the delivery chips (1 Hz tick: the pending seconds advance)."""

        block = self._by_id.get(STEERS_BLOCK_ID)
        if block is None:
            return
        block.lines = None
        block.height = None
        self._reflow()
        self.refresh()

    def refresh_approvals(self) -> None:
        """Repaint the folded runs after a live approval (§4 ``approved``).

        Approval is a live-only overlay: it never becomes a block, so only the
        rows that carry the marker (the run header and its expanded cards) are
        invalidated — a permission decision must not remeasure the whole page.
        """

        if self.store is None:
            return
        self._approvals_by_part = self._map_approvals(list(self._model.values()))
        changed = False
        for block in self._blocks:
            if block.kind == "run":
                block.lines = None
                block.height = None
                changed = True
        if changed:
            self._reflow()
            self.refresh()

    # -- motion ----------------------------------------------------------
    def _app_or_none(self) -> Any | None:
        """The owning app, or ``None`` for a headless view (unit tests)."""

        try:
            return self.app
        except Exception:  # noqa: BLE001 — no active app context
            return None

    def _theme_name(self) -> str:
        return str(getattr(self._app_or_none(), "palette_name", pal.active().name))

    def _truecolor(self) -> bool:
        return splash.truecolor_console(getattr(self._app_or_none(), "console", None))

    def tick_motion(self, elapsed_ms: float) -> None:
        """Advance the loading-row animation: repaint only those blocks.

        Called by the app's motion timer (10 fps) while something is loading.
        The block heights never change on a frame, so no reflow is needed and a
        long transcript is not re-measured.
        """

        self.motion_ms = max(0.0, float(elapsed_ms))
        changed = False
        for block in self._blocks:
            if block.kind in {"empty", "earlier", "waiting"}:
                block.lines = None
                changed = True
        if changed:
            self._motion_repaints += 1
            self.refresh()
        # A live marker row (a background job outliving its turn, say) keeps
        # ticking on the same timer; there is usually nothing to repaint here.
        self.tick_running()

    # -- the running marker (10 fps while anything is live) --------------
    def _block_live(self, block: _Block) -> bool:
        """True when this block paints a ``running`` marker right now."""

        if self.store is None:
            return False
        model = self._model.get(block.message_id)
        if block.kind == "steers":
            return self.store.has_pending_steer()
        if block.kind == "run" and isinstance(model, tblocks.RunBlock):
            parts = (self.store.parts.get(pid) for pid in model.part_ids)
            return any(part is not None and part.running for part in parts)
        if block.kind in {"subagent", "background"}:
            return int(getattr(model, "running", 0) or 0) > 0
        return False

    def has_live_markers(self) -> bool:
        """True while any row would animate (the app arms its motion timer)."""

        return any(self._block_live(block) for block in self._blocks)

    def tick_running(self) -> None:
        """Advance the running markers on a 10 fps tick (height-neutral).

        Only **collapsed** rows repaint: an expanded run would rebuild every
        card, so there the marker keeps the existing 1 Hz cadence (the N72 CPU
        budget — see ``_tick_turn``).  The marker is one cell wide, so a frame
        never changes a block's height: no re-wrap, only the touched blocks are
        measured, and the reading position is preserved.
        """

        if self.store is None:
            return
        changed = False
        for block in self._blocks:
            if block.message_id in self._expanded_runs:
                continue
            if block.message_id in self._expanded_tails:
                continue
            if not self._block_live(block):
                continue
            block.lines = None
            block.height = None
            changed = True
        if not changed:
            return
        self._motion_repaints += 1
        self._reflow()
        self.refresh()

    @property
    def motion_repaints(self) -> int:
        """How many frames the loading rows were actually repainted (tests)."""

        return self._motion_repaints

    # -- geometry --------------------------------------------------------
    def _width(self) -> int:
        # ``_scrollbar_cols`` is the width the bar takes *right now*: 1 while the
        # content overflows (``auto`` / ``thin``) or is hidden, else 0.  Deriving
        # it from our own overflow bookkeeping (instead of Textual's, which lags
        # one layout pass behind ``virtual_size``) keeps the cached wrap and the
        # painted bar on the same column.
        return max(10, self.size.width - self._scrollbar_cols)

    def forget_render_theme(self) -> None:
        """Drop the cached Rich console so the next paint uses the active palette.

        The console carries the markdown ``Theme`` snapshot; a ``/theme`` switch
        invalidates it while keeping every block / scroll offset intact (the
        lines themselves are re-rendered by the next ``refresh_content``).
        """

        self._rich_width = -1

    def _ensure_console(self, width: int) -> Console:
        if width != self._rich_width:
            self._rich_console = Console(
                width=width,
                color_system="truecolor",
                force_terminal=False,
                legacy_windows=False,
                theme=pal.nini_theme(),
            )
            self._rich_width = width
        return self._rich_console

    def _render(self, block: _Block) -> list[Strip]:
        if self.store is None:
            return []
        if block.kind == "welcome":
            block.cards = []
            width = self._width()
            label = getattr(self.app, "primary_key", None)
            hint = t(
                "tui.empty.welcome",
                newKey=label("session.new") if callable(label) else "ctrl+n",
            )
            return render_welcome(
                width=width,
                console=self._ensure_console(width),
                hint=hint,
                notices=tuple(self.store.pending_notices),
            )
        if block.kind == "empty":
            block.cards = []
            width = self._width()
            opening = getattr(self.app, "opening_session", None)
            if opening:
                title = getattr(self.app, "opening_title", "") or ""
                return render_opening(
                    width=width,
                    console=self._ensure_console(width),
                    title=title,
                    elapsed_ms=self.motion_ms,
                    theme=self._theme_name(),
                    truecolor=self._truecolor(),
                )
            return empty_transcript(width=width, console=self._ensure_console(width))
        if block.kind == "earlier":
            block.cards = []
            width = self._width()
            window = self.store.window()
            state = "capped" if window is not None and window.capped else self.earlier_state
            if state == "idle" and window is not None and not window.has_more:
                state = "capped"
            return render_earlier(
                state,
                width=width,
                console=self._ensure_console(width),
                limit=self.store.message_limit,
                elapsed_ms=self.motion_ms,
                theme=self._theme_name(),
                truecolor=self._truecolor(),
            )
        if block.kind == "waiting":
            block.cards = []
            width = self._width()
            elapsed = 0.0
            elapsed_fn = getattr(self.app, "waiting_elapsed_ms", None)
            if callable(elapsed_fn):
                elapsed = float(elapsed_fn() or 0.0)
            return render_loading(
                "waiting",
                width=width,
                console=self._ensure_console(width),
                elapsed_ms=elapsed,
                theme=self._theme_name(),
                truecolor=self._truecolor(),
            )
        if block.kind == "policy":
            block.cards = []
            width = self._width()
            session = self.store.active_session or ""
            return render_policy_summary(
                self.store.policy_groups(session, block.turn),
                self._ensure_console(width),
                width,
            )
        if block.kind == "steers":
            block.cards = []
            width = self._width()
            return render_steer_chips(
                self.store.steer_chips(),
                self._ensure_console(width),
                width,
                now=time.monotonic(),
                phase=self.store.turn_state,
                marker=motion.marker_at(),
            )
        block.cards = []
        model = self._model.get(block.message_id)
        width = self._width()
        console = self._ensure_console(width)
        # -- the block model's own kinds (design 2026-12-07 §3–§5) -----------
        if block.kind == "run" and isinstance(model, tblocks.RunBlock):
            parts = [self.store.parts[pid] for pid in model.part_ids if pid in self.store.parts]
            folded = tblocks.summarize_run(parts).calls > 0
            lines, cards = render_run(
                model,
                parts,
                width,
                console,
                expanded=block.message_id in self._expanded_runs,
                now=time.monotonic(),
                duration_ms=self._run_span(model, parts),
                approved=[pid for pid in model.part_ids if pid in self._approvals_by_part],
                times=self._part_times(model),
                marker=motion.marker_at(),
                streaming=self._live_message_id() in model.ids,
            )
            block.cards = cards
            # §3.2: only a run with calls has a foldable header; a reasoning-only
            # run renders its parts alone (`calls == 0`), so there is nothing to
            # toggle on its first line.
            block.toggle_line = 0 if folded else None
            return self._with_checkpoints(lines, console, width, model.ids)
        if block.kind == "error" and isinstance(model, tblocks.ErrorBlock):
            block.toggle_line = None
            return render_error_block(model.code, console, width)
        if block.kind == "subagent" and isinstance(model, tblocks.SubagentBlock):
            block.toggle_line = 0 if model.children else None
            return render_subagent_block(
                model,
                width,
                console,
                expanded=block.message_id in self._expanded_tails,
                marker=motion.marker_at(),
            )
        if block.kind == "background" and isinstance(model, tblocks.BackgroundBlock):
            block.toggle_line = 0 if model.jobs else None
            return render_background_block(
                model,
                width,
                console,
                expanded=block.message_id in self._expanded_tails,
                marker=motion.marker_at(),
            )
        message = self.store.message_by_id.get(block.message_id)
        if message is None:
            block.toggle_line = None
            return []
        block.toggle_line = None
        notice = (
            model.notice
            if isinstance(model, tblocks.MessageBlock)
            else _text_or_none((message.data or {}).get("notice"))
        )
        lines, cards = render_message(
            message,
            self.store.parts_of(message),
            width,
            console,
            now=time.monotonic(),
            notice=notice,
            # 「答到一半失败」：块上带着 code，正文照画，失败补一行（§2.3）。
            error=(
                model.code
                if isinstance(model, tblocks.MessageBlock)
                else _text_or_none((message.data or {}).get("error"))
            ),
            streaming=message.id == self._live_message_id(),
        )
        # Contract §34: the marker belongs to the message, above the block's
        # trailing blank line — same indent as the body, muted, one row.
        lines = self._with_checkpoints(lines, console, width, (message.id,))
        block.cards = cards
        return lines

    def _with_checkpoints(
        self,
        lines: list[Strip],
        console: Console,
        width: int,
        message_ids: Sequence[str],
    ) -> list[Strip]:
        """§34 marker under the block that owns the checkpointed message(s).

        A run folds several messages: its marker is one row under the run, for
        the highest attempt among its members (a per-message row would be a
        line per folded message, i.e. the noise the fold exists to remove).
        """

        count = max((self.store.checkpoint_count(mid) for mid in message_ids), default=0)
        if count <= 0:
            return lines
        marker = render_checkpoint_marker(count, console, width)
        at = len(lines) - 1 if lines and not lines[-1].text.strip() else len(lines)
        lines[at:at] = marker
        return lines

    def _part_times(self, block: tblocks.RunBlock) -> dict[str, str]:
        """``part id → HH:MM`` of the owning message (§3.3, expanded single rows)."""

        times: dict[str, str] = {}
        assert self.store is not None
        for pid in block.part_ids:
            part = self.store.parts.get(pid)
            if part is None:
                continue
            message = self.store.message_by_id.get(part.message_id)
            if message is None or not message.created_at:
                continue
            times[pid] = time_label(message.created_at)
        return times

    def _run_span(self, block: tblocks.RunBlock, parts: Sequence[Any]) -> int | None:
        """Raw ms span; a running run walks its clock locally from the first stamp."""

        if block.duration_ms is not None:
            return block.duration_ms
        if not any(getattr(part, "running", False) for part in parts):
            return None
        assert self.store is not None
        first = self.store.message_by_id.get(block.ids[0]) if block.ids else None
        if first is None or not first.created_at:
            return None
        started = tblocks.parse_stamp(first.created_at)
        if started is None:
            return None
        return max(0, int(time.time() * 1000) - started)

    def _block_lines(self, block: _Block) -> list[Strip]:
        if block.lines is None:
            block.lines = self._render(block)
            block.height = len(block.lines)
        return block.lines

    def _measure(self, block: _Block, *, keep: bool = False) -> int:
        """Exact wrap height of one block.

        ``keep`` retains the strips: the block an event touched is the one on
        screen, so dropping them would render it a second time on the next
        ``render_line`` — i.e. twice per streamed delta.
        """

        if block.height is None or block.lines is None:
            block.lines = self._render(block)
            block.height = len(block.lines)
            self.blocks_measured += 1
            if not keep:
                block.lines = None
        return block.height

    # -- reflow ----------------------------------------------------------
    def _reflow(self, *, cold: bool = False) -> None:
        """Fix up heights, line offsets and ``virtual_size``; cheap when nothing moved."""

        if self.size.width <= 0:
            # Not laid out yet: measuring now would wrap at the 10-column
            # fallback and throw the work away on the first real resize.
            self._starts = [0] * (len(self._blocks) + 1)
            self._total = 0
            self._partial = False
            self._wrap_width = 0
            if self.virtual_size != Size(0, 0):
                self.virtual_size = Size(0, 0)
            return

        self.reflows += 1
        if (
            cold
            and self._scrollbar_mode == "auto"
            and not self._scrollbar_cols
            and len(self._blocks) > max(1, self.size.height)
        ):
            # Predict the overflow *before* the cold measure: a session with more
            # blocks than viewport rows cannot fit, so reserve the column now.
            # Measuring at 72 and flipping to 71 afterwards would re-measure the
            # tail twice and leave the first frame one cell off.
            self._scrollbar_cols = 1
            self.set_class(True, "has-overflow")
        if cold and len(self._blocks) > self.COLD_LAYOUT_THRESHOLD:
            if not self._partial:
                # Remember where the reader was *before* the tail-only measure:
                # shrinking ``virtual_size`` makes Textual clamp the offset, so
                # both the line number and the distance from the bottom have to
                # be captured now.
                self._anchor_abs = int(self.scroll_offset.y)
                self._anchor_width = self._width()
                self._anchor_abs_valid = True
                self._from_bottom = int(max(0, self.max_scroll_y - self.scroll_offset.y))
            self._measure_tail()
            if self.first_frame_blocks == 0:
                self.first_frame_blocks = self.blocks_measured
            if self._partial:
                self._schedule_measure()
        elif self._partial:
            for index, block in enumerate(self._blocks):
                if index >= self._tail_from and block.height is None:
                    self._measure(block)
            self._reindex_tail()
        else:
            dirty = [index for index, block in enumerate(self._blocks) if block.height is None]
            if not dirty:
                return  # nothing changed: no virtual-size churn, no scroll jump
            for index in dirty:
                self._measure(self._blocks[index], keep=len(dirty) <= 4)
            self._reindex_from(min(dirty))

        width = self._width()
        height = max(0, self._total)
        self._set_virtual_size(width, height)
        if self._sync_scrollbar() and not self._scrollbar_settling:
            # The 1-column gutter appeared / disappeared: every cached wrap is
            # now one cell off.  Re-measure once; the condition is monotonic in
            # width, so this cannot ping-pong.
            self._scrollbar_settling = True
            try:
                self._invalidate_all()
                self._reflow(cold=cold)
            finally:
                self._scrollbar_settling = False
            return
        self._wrap_width = width
        if self._follow and self._total > 0:
            self.scroll_end(animate=False)

    def _set_virtual_size(self, width: int, height: int) -> None:
        """Assign ``virtual_size`` as *our* change, not a reader scroll.

        A shrink (the tail-only measure) makes Textual clamp ``scroll_y``; the
        watcher would otherwise read that clamp as "the reader is at the
        bottom" and re-pin the next streamed delta.
        """

        size = Size(width, height)
        if self.virtual_size == size:
            return
        self._layout_shift = True
        try:
            self.virtual_size = size
        finally:
            self._layout_shift = False

    def _measure_tail(self) -> None:
        """Measure the bottom of the transcript — the part the view starts on."""

        height = max(1, self.size.height)
        covered = 0
        index = len(self._blocks) - 1
        while index >= 0 and covered < height + 2:
            covered += self._measure(self._blocks[index])
            index -= 1
        self._tail_from = max(0, index + 1)
        self._partial = self._tail_from > 0
        if len(self._starts) != len(self._blocks) + 1:
            self._starts = [0] * (len(self._blocks) + 1)
        if self._partial:
            for position in range(self._tail_from):
                self._starts[position] = 0
        self._reindex_tail()

    def _reindex_tail(self) -> None:
        """Offsets relative to the measured tail (the unseen prefix occupies 0 lines)."""

        if len(self._starts) != len(self._blocks) + 1:
            self._starts = [0] * (len(self._blocks) + 1)
        starts = self._starts
        starts[self._tail_from] = 0
        offset = 0
        for position in range(self._tail_from, len(self._blocks)):
            offset += self._blocks[position].height or 0
            starts[position + 1] = offset
        self._total = offset

    def _reindex_from(self, index: int) -> None:
        """Recompute line offsets from ``index`` onwards (O(rest), not O(all))."""

        if len(self._starts) != len(self._blocks) + 1:
            self._starts = [0] * (len(self._blocks) + 1)
            index = 0
        starts = self._starts
        offset = starts[index]
        for position in range(index, len(self._blocks)):
            offset += self._blocks[position].height or 0
            starts[position + 1] = offset
        self._total = starts[len(self._blocks)] if self._blocks else 0

    def _schedule_measure(self) -> None:
        # One measurement worker at a time: cancelling a worker that was created
        # but never started drops its coroutine unawaited (a noisy warning), and
        # the running worker already drains every unmeasured block.
        worker = self._measure_worker
        if worker is not None and not worker.is_finished:
            return
        self._measure_worker = self.run_worker(
            self._measure_prefix(),
            name="transcript-measure",
            group="transcript-measure",
            exclusive=True,
        )

    # -- lazy history (older pages) ---------------------------------------
    def _top_block_anchor(self) -> tuple[str, int] | None:
        """The block (and line inside it) at the top of the viewport."""

        found = self._block_at(int(self.scroll_offset.y))
        if found is None:
            return None
        block, local = found
        return (block.message_id, local)

    def _settle_prepend(self) -> None:
        """Layout after an older page landed above the transcript.

        The page's blocks are measured now (the reader is at that end, so this is
        the screen they are looking at), every cached height is kept, and the
        viewport is put back on the block it was on — the anchor, not the old
        line number, which just shifted down by the height of the new page.
        """

        if self.size.width <= 0:
            self._anchor_block = None
            self._reflow()
            return
        for block in self._blocks:
            if block.height is None:
                self._measure(block)
        self._partial = False
        self._tail_from = 0
        self._reindex_from(0)
        width = self._width()
        total = max(0, self._total)
        self._set_virtual_size(width, total)
        anchor = self._anchor_block
        self._anchor_block = None
        if anchor is not None:
            block = self._by_id.get(anchor[0])
            if block is not None and block in self._blocks:
                index = self._blocks.index(block)
                target = self._starts[index] + anchor[1]
                self.scroll_to(y=max(0, min(target, self.max_scroll_y)), animate=False)
                return
        if self._follow:
            self.scroll_end(animate=False)
        else:
            # The anchor did not resolve to a block: keep the distance from the
            # newest line instead of the raw offset, which the prepend moved.
            self.scroll_to(y=max(0, self.max_scroll_y - self._from_bottom), animate=False)

    def _maybe_request_earlier(self) -> None:
        """At the top of the loaded window: ask the app for one older page."""

        if not self._earlier_armed:
            return
        if self._partial:
            # ``virtual_size`` still covers only the measured tail, so the offset
            # is a layout clamp (``scroll_end`` reading a temporary max), not the
            # reader reaching the top.  Paging on that clamp is what made a
            # 1000-message session open with two pages whenever the first frame
            # missed its window; ``_earlier_armed`` stays True for the next real
            # scroll.
            return
        store = self.store
        if store is None or not store.has_more_older():
            return
        if self.earlier_state == "loading":
            return
        self._earlier_armed = False
        self.earlier_requests += 1
        self.post_message(LoadEarlier())

    def request_earlier_now(self) -> None:
        """Click / explicit retry: ask again even without a fresh scroll."""

        store = self.store
        if store is None or not store.has_more_older() or self.earlier_state == "loading":
            return
        self._earlier_armed = False
        self.earlier_requests += 1
        self.post_message(LoadEarlier(retry=True))

    async def _measure_prefix(self) -> None:
        """Measure the older blocks a batch at a time; the UI stays interactive."""

        while self._partial:
            pending = [
                index
                for index, block in enumerate(self._blocks)
                if index < self._tail_from and block.height is None
            ]
            if not pending:
                break
            for index in pending[: self.MEASURE_BATCH]:
                self._measure(self._blocks[index])
            await asyncio.sleep(0)
        if not self._partial:
            return
        if any(block.height is None for block in self._blocks):
            return
        self._finish_measure()

    def _finish_measure(self) -> None:
        """Full layout known: widen ``virtual_size`` and keep the view anchored."""

        # ``_anchor_abs`` is only trustworthy while the reader has not moved
        # since the cold layout started and the wrap is unchanged; a scroll
        # during the background walk invalidates it, and the distance from the
        # newest line (refreshed by every real scroll) is what is left.
        use_line = self._anchor_abs_valid and self._width() == self._anchor_width
        self._partial = False
        self._tail_from = 0
        self._reindex_from(0)
        width = self._width()
        total = max(0, self._total)
        self._set_virtual_size(width, total)
        if self._follow:
            self.scroll_end(animate=False)
        elif use_line:
            # Same wrap, no scroll: the line number still holds the same text
            # (only the unmeasured prefix grew above it in the meanwhile).
            self.scroll_to(y=min(self._anchor_abs, self.max_scroll_y), animate=False)
        else:
            self.scroll_to(y=max(0, self.max_scroll_y - self._from_bottom), animate=False)
        self.refresh()

    # -- rendering -------------------------------------------------------
    def _block_at(self, line: int) -> tuple[_Block, int] | None:
        if not self._blocks or self._total <= 0 or line < 0 or line >= self._total:
            return None
        index = bisect_right(self._starts, line) - 1
        if index < 0 or index >= len(self._blocks):
            return None
        block = self._blocks[index]
        if block.height is None:  # unmeasured prefix (a cold layout in flight)
            return None
        return block, line - self._starts[index]

    def _card_at(self, block: _Block, local: int) -> str | None:
        for part_id, start, end in block.cards:
            # ``end`` is the card's **last** row (``add_card`` is inclusive): a
            # one-row card — the collapsed ``▸ thinking`` marker — must answer
            # a click on its only line.
            if start <= local <= end:
                return part_id
        if block.toggle_line is not None and local == block.toggle_line:
            # The header row of a folded run / tail row is itself the target:
            # clicking it opens the block. It is *not* in ``block.cards`` — a
            # card must stay one rendered part (tests and selection rely on it).
            return TOGGLE_ROW_ID
        return None

    def toggle_block(self, key: str) -> bool:
        """Flip one foldable block (``run`` / ``subagent`` / ``background``)."""

        block = self._by_id.get(key)
        if block is None or block.kind not in FOLDABLE_KINDS:
            return False
        target = self._expanded_runs if block.kind == "run" else self._expanded_tails
        if key in target:
            target.discard(key)
        else:
            target.add(key)
        block.lines = None
        block.height = None
        self._hover = None
        self._reflow()
        self.refresh()
        return True

    def expand_all_runs(self) -> None:
        """Open every folded run (``ctrl+t`` on a folded row, and tests)."""

        keys = {block.message_id for block in self._blocks if block.kind == "run"}
        if keys <= self._expanded_runs:
            return
        self._expanded_runs |= keys
        for block in self._blocks:
            if block.kind == "run":
                block.lines = None
                block.height = None
        self._reflow()
        self.refresh()

    def render_line(self, y: int) -> Strip:
        """Paint one viewport row.

        ``y`` is *viewport*-relative (Textual already subtracted the padding):
        the transcript line the user is looking at is ``y + scroll_offset``.
        Treating ``y`` as an absolute line — which the first implementation did —
        makes the scrollbar move while the content stays pinned to line 0, i.e.
        the wheel and PageUp/PageDown appear to do nothing at all.

        The strip carries content-line offsets (``apply_offsets``) so Textual can
        map a mouse position to a character: that is what makes drag-selection
        pick *the text under the pointer* instead of the whole widget.
        """

        self.lines_painted += 1
        line = y + int(self.scroll_offset.y)
        return self._strip_at(line).apply_offsets(0, line)

    def _strip_at(self, line: int) -> Strip:
        width = self.size.width
        found = self._block_at(line)
        if found is None:
            return strip_background(Strip.blank(width))
        block, local = found
        lines = self._block_lines(block)
        if not 0 <= local < len(lines):
            return strip_background(Strip.blank(width))
        strip = lines[local]
        if self._hover is not None and self._hover[0] == block.message_id:
            if self._card_at(block, local) == self._hover[1]:
                strip = emphasize_card(strip, pal.HOVER, pal.BRAND)
        strip = self._paint_selection(strip, line)
        return strip_background(strip.adjust_cell_length(width))

    def _paint_selection(self, strip: Strip, line: int) -> Strip:
        """Tint the selected span of one content line with the theme's plate."""

        selection = self.text_selection
        if selection is None:
            return strip
        span = selection.get_span(line)
        if span is None:
            return strip
        start, end = span
        if end == -1:
            end = strip.cell_length
        start = max(0, start)
        end = max(start, min(end, strip.cell_length))
        if start >= end:
            return strip
        try:
            style = self.screen.get_component_rich_style("screen--selection")
        except Exception:  # noqa: BLE001 — not laid out yet
            return strip
        head, body, tail = strip.crop(0, start), strip.crop(start, end), strip.crop(end)
        # Only the plate is replaced: syntax colours / bold inside the selection
        # stay readable (`Style.__add__` lets the later style win, so add ours
        # last; applying the base style first would leave the INK background).
        plate = Style(bgcolor=style.bgcolor) if style.bgcolor is not None else style
        tinted = Strip(
            [Segment(segment.text, (segment.style or Style()) + plate) for segment in body]
        )
        return Strip.join([head, tinted, tail])

    # -- text selection ---------------------------------------------------
    def get_selection(self, selection: Any) -> tuple[str, str] | None:
        """The text under a drag selection (Textual calls this on copy).

        The joined text is the *rendered* transcript, one content line per
        element — the same coordinates ``render_line`` hands back through
        ``apply_offsets``, so the offsets line up with what is on screen.
        """

        return selection.extract("\n".join(self.plain_lines())), "\n"

    def plain_lines(self) -> list[str]:
        """Every content line as text (forces the lazy heights; copy-time only).

        Trailing background padding is dropped: selecting a paragraph should not
        paste a wall of spaces, and a selection that ends in the padding still
        slices to the end of the line.
        """

        lines: list[str] = []
        for block in self._blocks:
            try:
                lines.extend(strip.text.rstrip() for strip in self._block_lines(block))
            except Exception:  # noqa: BLE001 — a block that fails to render adds nothing
                continue
        return lines

    def selected_text(self) -> str:
        """What a copy would take right now ("" while nothing is selected)."""

        selection = self.text_selection
        if selection is None:
            return ""
        try:
            text = self.screen.get_selected_text() or ""
        except Exception:  # noqa: BLE001 — before mount / no screen
            return ""
        return text if text.strip() else ""

    # -- one-key copy (the block under the cursor) ------------------------
    def block_raw_text(self, block: _Block) -> str:
        """Raw markdown source of one block — prose parts only.

        The copy must be paste-able *content*, so the block's ``text`` parts are
        joined verbatim (a blank line between them) and every other part is
        dropped: a tool card contributes neither its command, its output nor its
        duration, and timestamps / status stamps / delivery chips are rendering,
        never content.  A folded ``run`` block holds tool-only messages by
        construction, so its raw text is empty and the caller falls back.
        """

        store = self.store
        if store is None:
            return ""
        ids = block.member_ids or (block.message_id,)
        chunks: list[str] = []
        for message_id in ids:
            message = store.message_by_id.get(message_id)
            if message is None:
                continue
            for part in store.parts_of(message):
                if part.type != "text":
                    continue
                text = part.text.strip()
                if text:
                    chunks.append(text)
        return "\n\n".join(chunks)

    def pointed_block_text(self) -> str:
        """Raw text of the block under the pointer ("" when there is none)."""

        if self._pointed is None:
            return ""
        block = self._by_id.get(self._pointed)
        if block is None:
            return ""
        return self.block_raw_text(block)

    def selection_updated(self, selection: Any) -> None:
        super().selection_updated(selection)
        self.refresh()

    def on_resize(self) -> None:
        # Only a width change makes cached wraps/heights stale. A height-only
        # resize (the question card bar opening/closing above the composer, or a
        # terminal row resize) keeps every block's measured height: sync the
        # gutter and keep the reader's pin instead of rebuilding the whole
        # transcript (T894).
        width = self._width()
        if width == self._wrap_width:
            if self._sync_scrollbar():
                # The gutter appeared/disappeared → width changed after all.
                self._invalidate_all()
                self._reflow(cold=True)
            elif self._follow and self._total > 0:
                self.scroll_end(animate=False)
            self.refresh()
            return
        self._invalidate_all()
        self._reflow(cold=True)
        self.refresh()

    def watch_scroll_y(self, old_value: float, new_value: float) -> None:
        super().watch_scroll_y(old_value, new_value)
        if self._layout_shift:
            # Our own ``virtual_size`` write: Textual clamped the offset to the
            # temporary height.  Reading that clamp as a reader move is what
            # used to re-pin the view to the end after a cold measure.
            return
        if new_value == self.max_scroll_y and new_value < old_value:
            # The same clamp, applied on a later layout pass (the compositor
            # reads ``virtual_size`` after ``_reflow`` returns).  The offset
            # shrank because our tail-only height is smaller — not because the
            # reader scrolled — so it says nothing about intent or position.
            return
        # The only source of truth for "stick to the bottom": the offset itself.
        # (Textual does not emit a ``Scroll`` message, so a handler could never
        # have noticed a wheel tick — the view snapped back on the next delta.)
        # A real offset change is a newer scroll intent: any deferred pin still
        # queued from before must not override it (T1283).
        self._scroll_epoch += 1
        if new_value >= LOAD_EARLIER_THRESHOLD:
            self._earlier_armed = True
        if self._partial:
            # ``virtual_size`` only covers the measured tail right now, so the
            # offset is clamped: it can tell us the reader went *up*, never that
            # they are at the bottom.
            if new_value < self.max_scroll_y:
                self._follow = False
        elif self.max_scroll_y > 0:
            # A transient zero scroll range (virtual size not laid out yet) must
            # not read as "the reader is at the bottom": that would make the
            # next reflow snap an explicit `go_top()` back to the end.
            self._follow = new_value >= self.max_scroll_y
        if not self._follow:
            self._remember_position()
        if new_value < LOAD_EARLIER_THRESHOLD:
            self._maybe_request_earlier()

    def _remember_position(self) -> None:
        """Capture the reader's distance from the newest line.

        A later measure may grow the prefix above them, or a resize may re-wrap;
        the absolute line number is only usable while neither happened *and* the
        reader did not move, so this distance is the fallback.
        """

        self._from_bottom = int(max(0, self.max_scroll_y - self.scroll_offset.y))
        self._anchor_abs_valid = False

    def scroll_to(self, *args: Any, **kwargs: Any) -> None:
        """Record an explicit jump as a newer intent before performing it.

        ``go_top`` / ``page_up`` / ``scroll_to`` (and Textual's own scroll
        helpers, which route through here) must invalidate a deferred
        ``scroll_end`` scheduled earlier — otherwise the queued pin runs after
        the jump and pulls the viewport back to the bottom (T1283).
        """

        self._scroll_epoch += 1
        super().scroll_to(*args, **kwargs)

    def scroll_end(self, *args: Any, on_complete: Any = None, **kwargs: Any) -> None:
        """Textual's deferred scroll, with a completion signal tests can await.

        ``scroll_end`` posts its scroll through ``call_after_refresh``.  A
        ``pilot.pause()`` drains messages but does not wait for that refresh
        callback, so the offset may still be the old one when a test looks
        (T1221: ``go_bottom`` after open, and ``go_top`` racing a pending open
        scroll).  ``scroll_settled`` exposes the product's own "no deferred
        scroll in flight" state instead of a guess at how many pauses suffice.

        The request also captures the scroll epoch at call time.  When the
        deferred callback runs after a newer explicit scroll, the stale pin is
        skipped — but its completion still runs, so ``scroll_settled`` always
        converges (T1283).
        """

        self._scroll_epoch += 1
        epoch = self._scroll_epoch
        self._pending_scrolls += 1
        immediate = bool(kwargs.pop("immediate", False))
        settled = False

        def _settle() -> None:
            nonlocal settled
            if settled:
                return
            settled = True
            self._pending_scrolls -= 1
            if on_complete is not None:
                on_complete()

        parent = super()

        def _run() -> None:
            if epoch != self._scroll_epoch:
                # A newer explicit scroll owns the viewport now; finish this
                # request without moving it.
                _settle()
                return
            parent.scroll_end(*args, on_complete=_settle, immediate=True, **kwargs)

        if immediate:
            _run()
        else:
            self.call_after_refresh(_run)

    @property
    def scroll_settled(self) -> bool:
        """True once every deferred ``scroll_end`` has actually run."""

        return self._pending_scrolls == 0

    def _line_offset(self, event: Any) -> int:
        """Mouse event → transcript line (widget y includes padding, + scroll)."""

        padding = self.styles.padding
        return int(event.y) - int(padding.top) + int(self.scroll_offset.y)

    def _screen_line(self, screen_x: float, screen_y: float) -> int | None:
        """Screen point → transcript line, or ``None`` outside the content."""

        region = self.region
        # The scrollbar column is not content: the shape belongs to the text.
        if not (region.x <= int(screen_x) < region.right - self._scrollbar_cols):
            return None
        local = int(screen_y) - region.y - int(self.styles.padding.top) + int(self.scroll_offset.y)
        return local if local >= 0 else None

    def card_at_screen(self, screen_x: float, screen_y: float) -> str | None:
        """Part id of the tool/thinking card under a *screen* coordinate.

        A click uses this to toggle; :meth:`pointer_shape_at_screen` uses the
        same hit test, so the hand is exactly where a click would act.
        """

        if not self._blocks or self.store is None:
            return None
        local = self._screen_line(screen_x, screen_y)
        if local is None:
            return None
        found = self._block_at(local)
        if found is None:
            return None
        block, block_line = found
        if block.kind not in FOLDABLE_KINDS and block.kind != "message":
            return None
        self._block_lines(block)
        return self._card_at(block, block_line)

    def block_kind_at_screen(self, screen_x: float, screen_y: float) -> str | None:
        """Block kind under a *screen* point (``None`` outside the content)."""

        if not self._blocks or self.store is None:
            return None
        local = self._screen_line(screen_x, screen_y)
        if local is None:
            return None
        found = self._block_at(local)
        return found[0].kind if found is not None else None

    def pointer_shape_at_screen(self, screen_x: float, screen_y: float) -> str | None:
        """``"pointer"`` / ``"text"`` / ``None`` for the transcript at a point.

        One answer for one question, so the pointer table stays a table: a card
        (or the "load earlier" row, or a steer/break chip) is a hand; any other
        rendered line is selectable prose (I-beam); the empty tail below the
        last block — and the scrollbar column — is the bare canvas (``None``,
        i.e. the arrow).
        """

        if not self._blocks or self.store is None:
            return None
        local = self._screen_line(screen_x, screen_y)
        if local is None:
            return None
        found = self._block_at(local)
        if found is None:
            return None
        block, block_line = found
        # ADR-0007 chips (steer / break) and the paging row are clickable as a
        # whole: neither owns a per-part click target.
        if block.kind in {"steers", "earlier"}:
            return "pointer"
        # The empty / welcome / waiting placeholders are decoration, not text to
        # select: Web shows the default cursor there.
        if block.kind in {"welcome", "empty", "waiting"}:
            return None
        if block.kind not in FOLDABLE_KINDS and block.kind != "message":
            return "text"
        self._block_lines(block)
        if self._card_at(block, block_line) is not None:
            return "pointer"
        return "text"

    def on_click(self, event: Any) -> None:
        # A drag that just selected text also produces a Click (the pointer went
        # down and up inside this widget).  Toggling a card under the selection
        # would eat the text the user was trying to copy — never do that.
        if self.text_selection is not None:
            return
        if not self._blocks:
            return
        found = self._block_at(self._line_offset(event))
        if found is None or self.store is None:
            return
        block, local = found
        if block.kind == "earlier":
            event.stop()
            self.request_earlier_now()
            return
        if block.kind == "steers":
            # A chip is a hand because it acts: take the newest pending steer
            # back into the composer (the same gesture as `↑` on an empty prompt).
            event.stop()
            retract = getattr(self.app, "retract_latest_steer", None)
            if callable(retract):
                retract()
            return
        if block.kind not in FOLDABLE_KINDS and block.kind != "message":
            return
        part_id = self._card_at(block, local)
        if part_id is None:
            return
        event.stop()
        if part_id == TOGGLE_ROW_ID:
            # A folded header opens its block: the run / tails keep their own
            # expand state (stable keys ⇒ paging does not close them again).
            self.toggle_block(block.message_id)
            return
        change = self.store.toggle_part(part_id)
        self._hover = None
        if change.touched_messages:
            self.refresh_content(change.touched_messages)

    async def _on_key(self, event: Any) -> None:
        """Type-through: a printable key belongs to the prompt, not to a card."""

        if event.is_printable:
            self.app.type_through(event.character or "")
            event.stop()
            event.prevent_default()

    def on_mouse_move(self, event: Any) -> None:
        """Card tint under the pointer (the pointer *shape* is the app's job).

        Repainting happens when the hovered *card* changes, never per mouse
        move: sweeping across a card costs nothing, and a mouse move over prose
        is a pure no-op (zero repaints).  OSC 22 is written by the app's single
        classifier, so a move from prose into a card cannot leave a stale hand.
        """

        hovered = None
        pointed = None
        if self._blocks and self.store is not None:
            found = self._block_at(self._line_offset(event))
            if found is not None:
                block, local = found
                if block.kind in FOLDABLE_KINDS or block.kind == "message":
                    self._block_lines(block)
                    pointed = block.message_id
                    part_id = self._card_at(block, local)
                    if part_id is not None:
                        hovered = (block.message_id, part_id)
        # One-key copy follows the cursor, so the pointed block is recorded on
        # *every* move — prose included — and before the repaint early-return.
        self._pointed = pointed
        if hovered == self._hover:
            return
        self._hover = hovered
        self.hover_repaints += 1
        self.refresh()

    def on_leave(self, event: Any = None) -> None:
        # Visual only: the app restores the default pointer on the next move
        # (or when a modal opens / the app loses focus).  Resetting OSC 22 here
        # raced with the *next* widget's mouse-move and left a hand behind.
        if self._pointed is not None:
            self._pointed = None
        if self._hover is None:
            return
        self._hover = None
        self.refresh()

    def action_toggle_selected(self) -> None:
        if self.store is None:
            return
        change = self.store.toggle_last_card()
        for message_id in change.touched_messages:
            # `ctrl+t` on the newest card: if the run that owns it is folded,
            # opening the run is what makes the toggle visible.
            key = self._member_to_key.get(message_id)
            if key in self._by_id and self._by_id[key].kind == "run":
                self._expanded_runs.add(key)
        self.refresh_content(change.touched_messages)

    # -- scrolling (bound from the keymap's ``messages`` scope) -----------
    def on_mount(self) -> None:
        keymap = getattr(self.app, "keymap", None)
        if keymap is not None:
            for key, action in keymap.messages_bindings().items():
                self._bindings.bind(key, f"app.dispatch({action!r})", priority=True)
        super().on_mount()

    def page_up(self) -> None:
        self.scroll_page_up(animate=False)
        self._follow = False
        self._remember_position()

    def page_down(self) -> None:
        self.scroll_page_down(animate=False)

    def half_page_up(self) -> None:
        self.scroll_relative(y=-(max(1, self.size.height) // 2), animate=False)
        self._follow = False
        self._remember_position()

    def half_page_down(self) -> None:
        self.scroll_relative(y=max(1, self.size.height) // 2, animate=False)

    def go_top(self) -> None:
        self.scroll_home(animate=False)
        self._follow = False
        self._remember_position()
        # An explicit "jump to the top" is a request even when the offset was
        # already 0 (a reflow may have snapped us there): don't rely on
        # ``watch_scroll_y`` firing, it only fires on an actual change.
        if self.scroll_offset.y <= LOAD_EARLIER_THRESHOLD:
            self._maybe_request_earlier()

    def go_bottom(self) -> None:
        self.scroll_end(animate=False)
        self._follow = True

    # -- test / inspection helpers --------------------------------------
    @property
    def layout_complete(self) -> bool:
        """True once every block has an exact height (a cold layout finished)."""

        return not self._partial and all(block.height is not None for block in self._blocks)

    def visible_text(self, lines: int = 24) -> str:
        """The text a user would read on screen (viewport rows, not absolute)."""

        height = max(1, min(lines, self.size.height or lines))
        out = []
        base = int(self.scroll_offset.y)
        for offset in range(height):
            strip = self._strip_at(base + offset)
            if strip.text:
                out.append(strip.text)
        return "\n".join(out)

    @property
    def total_lines(self) -> int:
        return self._total

    @property
    def shows_welcome(self) -> bool:
        """True while no session is open (the startup pane)."""

        return WELCOME_BLOCK_ID in self._by_id

    @property
    def shows_earlier_row(self) -> bool:
        """True when the "load earlier" row leads the transcript."""

        return EARLIER_BLOCK_ID in self._by_id

    @property
    def rendered_lines(self) -> int:
        """Lines whose Strips are cached (only blocks that were shown)."""

        return sum(len(block.lines or []) for block in self._blocks)


# -------------------------------------------------------------------- approval
class ApprovalBar(Static):
    """Inline permission prompt: the CLI counterpart of the web modal."""

    can_focus = True
    BINDINGS = [
        Binding("y", "allow", t("approval.scope.once.label")),
        Binding("n", "deny", t("approval.deny.label")),
        Binding("a", "allow_all", t("approval.scope.session.label")),
        Binding("t", "allow_turn", t("approval.scope.turn.label")),
    ]

    DEFAULT_CSS = """
    ApprovalBar {
        height: auto;
        background: $nini-ink;
        color: $nini-text;
        border: none;
        border-left: solid $nini-warn;
        padding: 0 1;
        display: none;
    }
    ApprovalBar.hovered {
        background: $nini-hover;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="approval")
        self.entry: PermissionEntry | None = None
        self.waiting_host = False
        self._plain = ""

    def show(self, entry: PermissionEntry, *, waiting_host: bool = False) -> None:
        self.entry = entry
        self.waiting_host = waiting_host
        title = entry.title or ""
        text = Text()
        text.append(t("tui.approval.title"), style=f"bold {pal.WARN}")
        text.append(entry.tool, style=f"bold {pal.TEXT}")
        summary = arg_summary(entry.payload) or compact(entry.payload, 80)
        if summary:
            text.append(f"  {summary}", style=pal.DIM)
        if title and title != entry.tool:
            text.append(f"  · {compact(title, 60)}", style=pal.DIM)
        if waiting_host:
            # T1110: a non-host caller gets a waiting state, never dead buttons.
            text.append("\n  " + t("tui.approval.hostOnly.waiting"), style=pal.FAINT)
        else:
            text.append("\n  " + t("tui.approval.hint"), style=pal.FAINT)
        self._plain = text.plain
        self.update(text)
        self.display = True

    def hide(self) -> None:
        self.entry = None
        self.waiting_host = False
        self.display = False
        self.remove_class("hovered")
        self.app.hover_leave()

    def relocalize(self) -> None:
        """Repaint the same request in the active language (``/lang`` switch)."""

        if self.entry is not None:
            self.show(self.entry, waiting_host=self.waiting_host)

    def on_mouse_move(self, event: Any) -> None:
        if not self.has_class("hovered"):
            self.add_class("hovered")

    def on_leave(self, event: Any = None) -> None:
        if self.has_class("hovered"):
            self.remove_class("hovered")

    @property
    def plain_text(self) -> str:
        return self._plain

    def action_allow(self) -> None:
        if self.waiting_host:
            return
        self.app.approve_permission("allow", remember=False)

    def action_deny(self) -> None:
        if self.waiting_host:
            return
        self.app.approve_permission("deny", remember=False)

    def action_allow_all(self) -> None:
        if self.waiting_host:
            return
        self.app.approve_permission("allow", remember=True, scope="session")

    def action_allow_turn(self) -> None:
        if self.waiting_host:
            return
        self.app.approve_permission("allow", scope="turn")


# ---------------------------------------------------------------- prompt area
class PromptArea(TextArea):
    """Multi-line prompt; every key decision comes from :class:`Keymap`.

    Chrome is the **floating card** from docs/brand/COMPOSER.md (2026-12-08):
    page shows on all four sides (2 columns, 1 row), the plate is
    ``$nini-overlay`` (lifted above the page), and the one ``round`` border *is*
    the state signal — ``edge`` at rest, ``brand`` on focus / while a turn runs,
    ``faint`` when the socket is down.  A terminal has no transition, so the
    card is simply one of those colours.

    The right margin of the first row carries the ``↵`` **send badge** (COMPOSER
    States): faint on an empty draft, filled ``$nini-brand`` with an ink glyph
    the moment there is something to send, ``■`` in ``$nini-warn`` while a turn
    runs, faint again when offline.  It is the only chrome this widget adds.
    """

    GLYPH_WIDTH = 2
    """Two cells for ``› `` — the TextArea gutter, so the caret lines up."""

    BADGE_WIDTH = 2
    """Cells the send badge paints (one keycap: a space + the glyph)."""

    BADGE_GAP = 1
    """One plate cell between the draft and the badge."""

    BADGE_MIN_WIDTH = 24
    """Below this content width the badge would eat the draft: drop it instead.

    The slot costs three cells; on a narrow split (a 48-column terminal leaves
    the prompt ~7 cells) reserving it would wrap one character per row, so the
    badge degrades away and the draft keeps the width.
    """

    BADGE_GLYPHS = {"idle": "↵", "ready": "↵", "running": "■", "offline": "↵"}
    """What the badge shows per :attr:`send_badge_state`."""

    DEFAULT_CSS = """
    PromptArea {
        height: 3;
        max-height: 8;
        border: round $nini-edge;
        background: $nini-overlay;
        color: $nini-text;
        padding: 0 1;
        /* A floating card: two columns of page each side + one row above and
           below (docs/brand/COMPOSER.md, docs/TUI.md). */
        margin: 1 2 1 2;
    }
    PromptArea:focus {
        border: round $nini-brand;
    }
    /* A live turn keeps the card lit even while the caret is elsewhere. */
    PromptArea.running {
        border: round $nini-brand;
    }
    /* Offline: a dimmed edge, never an accent — it wins over :focus below. */
    PromptArea.offline {
        border: round $nini-faint;
    }
    PromptArea.offline:focus {
        border: round $nini-faint;
    }
    """

    def __init__(self) -> None:
        super().__init__(
            "",
            placeholder=t("tui.prompt.placeholder"),
            id="prompt",
            show_line_numbers=False,
            soft_wrap=True,
        )
        # The built-in TextArea themes paint their own plate and a grey cursor
        # block.  Register a theme made of the active palette instead: page
        # background, ledger text, an indigo caret.
        self.register_theme(
            TextAreaTheme(
                name="nini-quiet",
                base_style=Style(color=pal.TEXT, bgcolor=pal.OVERLAY),
                cursor_style=Style(color=pal.INK, bgcolor=pal.BRAND),
                # No "current line" plate: the caret is the only marker.
                cursor_line_style=Style(),
                selection_style=Style(bgcolor=pal.SELECT),
            )
        )
        self.theme = "nini-quiet"
        # State the CSS cannot know: a live turn (which must stay lit while the
        # caret is elsewhere) and a dropped socket.  The badge reads the same
        # two flags, so they are kept on the widget, not only as classes.
        self._running = False
        self._offline = False
        # Archive look: a **steady** caret, not a blinking one.  A solid indigo
        # block on paper is calm, and a still frame always shows where typing
        # lands (a blinking caret is invisible half the time in a screenshot).
        # TextArea draws it as `cursor_style` over the cell under the caret; the
        # gutter prepended in `render_line` never covers it.
        self.cursor_blink = False
        # IME composition flag. Terminals deliver composed text as ordinary
        # keys, so a host that *can* see composition (desktop/embedded) sets
        # this; while it is true the inline panel never opens or filters.
        self.composing = False

    def on_mount(self) -> None:
        # The app pins `textual-dark` / `textual-light` after compose; that would
        # otherwise swap our palette theme back for a built-in TextArea plate.
        self.theme = "nini-quiet"

    def _app_theme_changed(self) -> None:
        self.theme = "nini-quiet"

    def set_chrome(self, *, running: bool, offline: bool) -> None:
        """Paint the card's border from live state (the TUI's only motion).

        ``:focus`` already paints brand; these two classes cover what CSS cannot
        see — a running turn while the caret is elsewhere, and a dropped socket
        (which must outrank focus).  A terminal has no transition, so the card
        simply *is* one of three colours (docs/brand/COMPOSER.md).  The send
        badge reads the same flags, so the widget remembers them and repaints
        itself when they flip.
        """

        running = bool(running) and not offline
        offline = bool(offline)
        changed = (running, offline) != (self._running, self._offline)
        self._running = running
        self._offline = offline
        self.set_class(running, "running")
        self.set_class(offline, "offline")
        if changed:
            # The badge is drawn by ``render_line`` from the same two flags; a
            # class swap alone does not redraw the row, so repaint — but only on
            # a real flip, never on every status poll.
            self.refresh()

    # -- send badge ------------------------------------------------------
    @property
    def send_badge_state(self) -> str:
        """``idle`` (nothing to send) | ``ready`` | ``running`` | ``offline``.

        ``ready`` mirrors :meth:`NiniTUIApp.action_submit`: a draft of pure
        whitespace is *not* sendable, so it keeps the badge faint.
        """

        if self._offline:
            return "offline"
        if self._running:
            return "running"
        return "ready" if self.text.strip() else "idle"

    @property
    def badge_glyph(self) -> str:
        """``↵`` while a send is possible, ``■`` while a turn runs."""

        return self.BADGE_GLYPHS[self.send_badge_state]

    def badge_style(self) -> Style:
        """The badge's colours, straight from the active palette.

        Weak (idle / offline) = faint glyph on the plate; live = ink glyph on
        ``$nini-brand``, which is the one accent the empty→draft step may spend.
        """

        state = self.send_badge_state
        if state == "running":
            return Style(color=pal.INK, bgcolor=pal.WARN)
        if state == "ready":
            return Style(color=pal.INK, bgcolor=pal.BRAND)
        return Style(color=pal.FAINT, bgcolor=pal.OVERLAY)

    # -- chrome ----------------------------------------------------------
    @property
    def gutter_width(self) -> int:
        """Reserve the two cells of ``› `` so wrap and the caret agree."""

        return self.GLYPH_WIDTH

    @property
    def badge_visible(self) -> bool:
        """True when the plate is wide enough to spend three cells on the badge."""

        return self.size.width >= self.BADGE_MIN_WIDTH

    @property
    def wrap_width(self) -> int:
        """Wrap three cells early: the badge margin is never text.

        Without this the last cells of a wrapped row would sit under the badge
        and typing would hide characters behind the keycap.
        """

        if not self.badge_visible:
            return super().wrap_width
        reserved = self.BADGE_WIDTH + self.BADGE_GAP
        return max(1, super().wrap_width - reserved)

    def _badge_segments(self) -> list[Segment]:
        """One plate cell of gap, then the two-cell keycap."""

        return [
            Segment(" ", Style(bgcolor=pal.OVERLAY)),
            Segment(f" {self.badge_glyph}", self.badge_style()),
        ]

    def render_line(self, y: int) -> Strip:
        """Draw ``› `` in the reserved gutter and the badge at the right.

        Every cell gets an explicit background: the prompt is a lifted plate,
        and a ``style=None`` padding cell would fall through to the widget layer
        (a grey hole under the placeholder, and a white one on a light terminal).
        """

        strip = super().render_line(y)
        first = int(self.scroll_offset.y) + y == 0
        ink = Style(bgcolor=pal.OVERLAY)
        style = Style.parse(pal.BRAND if self.has_focus else pal.FAINT) + ink
        glyph = "› " if first else "  "
        inner_width = max(0, self.size.width - self.GLYPH_WIDTH)
        if y == 0 and self.badge_visible:
            # The top row ends in the send badge, so the draft is cropped one
            # badge-slot short of the plate's right edge.
            text_width = max(0, inner_width - self.BADGE_WIDTH - self.BADGE_GAP)
            inner = strip.crop(0, text_width).extend_cell_length(text_width, ink)
            return Strip([Segment(glyph, style), *inner, *self._badge_segments()])
        inner = strip.crop(0, inner_width).extend_cell_length(inner_width, ink)
        return Strip([Segment(glyph, style), *inner])

    async def _on_key(self, event: Any) -> None:
        # The `@` panel is docked above the prompt and the prompt keeps focus, so
        # its navigation keys have to be claimed here, before the keymap.
        completion = getattr(self.app, "completion_key", None)
        if completion is not None and getattr(self.app, "completion_visible", lambda: False)():
            wanted = {
                "up": "up",
                "down": "down",
                "tab": "tab",
                "enter": "enter",
                "escape": "escape",
            }.get(event.key)
            if wanted is not None and completion(wanted):
                event.stop()
                event.prevent_default()
                return
        keymap = getattr(self.app, "keymap", None)
        if keymap is None:
            await super()._on_key(event)
            return
        empty = not self.text
        action = keymap.lookup(event.key, scope="prompt")
        if action is None and event.character:
            # Textual reports "?" as "question_mark": retry with the character.
            action = keymap.lookup(event.character, scope="prompt")
        if action is None and empty:
            action = keymap.lookup(event.key, scope="messages")
        if action is not None and self._wants(action):
            event.stop()
            event.prevent_default()
            self.app.dispatch(action)
            return
        await super()._on_key(event)

    def _wants(self, action: str) -> bool:
        """History only walks when the draft is empty (opencode behaviour)."""

        if action in {"prompt.history.previous", "prompt.history.next"}:
            return (not self.text) or bool(getattr(self.app, "history_navigating", False))
        if action == "prompt.history.search":
            # `ctrl+r` is shared with "rename session". It means "search my
            # prompts" once there is history to search; before that it falls
            # through to the app-level rename binding.
            return bool(getattr(self.app, "history", None))
        if action == "help.show":
            return not self.text
        return True

    async def _insert_newline(self) -> None:
        self.insert("\n")

    def action_insert_newline(self) -> None:
        self.insert("\n")

    def set_composing(self, composing: bool) -> None:
        """IME composition start/end. Composition never opens the panel."""

        self.composing = bool(composing)
        if self.composing:
            self.app.hide_completion()
        else:
            self.app.update_completion(self.text)

    def on_blur(self, event: Any) -> None:
        """Clicking elsewhere dismisses the docked list (it is not modal).

        The app notes *why* it closed (a blur) so the click that caused it can
        put the caret back; otherwise a click on the transcript would silently
        move focus out of the composer.
        """

        if self.app.file_complete.visible:
            self.app.completion_blurred = True
        self.app.hide_completion()

    def on_mouse_move(self, event: Any) -> None:
        """An input is an I-beam, never a hand: the app classifies the pointer.

        Nothing to write here — ``NiniTUIApp.on_mouse_move`` walks the widget
        under the pointer and asks for ``ESC ]22;text`` once per flip.
        """

        return None

    def on_leave(self, event: Any = None) -> None:
        return None

    def _composing(self) -> bool:
        composing = getattr(self, "composing", False)
        if callable(composing):  # pragma: no cover - host integrations may expose it
            composing = composing()
        if not composing:
            composing = bool(getattr(self.app, "ime_composing", False))
        return bool(composing)

    def on_text_area_changed(self, event: TextArea.Changed) -> None:
        if not self.has_focus:
            return
        if self._composing():
            return
        # Clear the stale "unknown command" line as soon as the draft changes.
        self.app.clear_prompt_notice()
        # Every change re-evaluates the token: `/mo` narrows the command list,
        # `@src/co` narrows the file list (debounced in the app), and deleting
        # back past the trigger closes the panel.
        self.app.update_completion(self.text)


# ------------------------------------------------------------------ dialogs
class KeymapDialog(ModalScreen):
    """Base for modal dialogs: movement/accept keys come from ``[keybinds]``.

    Subclasses render an :class:`OptionList` (or an :class:`Input`) and
    implement :meth:`select`, which receives the option id the user accepted.
    """

    allow_delete = False

    def __init__(self) -> None:
        super().__init__()
        self._answered = False

    # -- binding installation -------------------------------------------
    def on_mount(self) -> None:
        self.install_dialog_bindings()
        self.on_dialog_mount()

    def on_dialog_mount(self) -> None:  # pragma: no cover - overridden
        return None

    def install_dialog_bindings(self) -> None:
        keymap: Keymap = getattr(self.app, "keymap", None) or Keymap.default()
        actions = {
            "dialog.previous": "dialog_previous",
            "dialog.next": "dialog_next",
            "dialog.accept": "dialog_accept",
            "dialog.close": "dialog_close",
            "session.delete": "dialog_delete",
        }
        for key, action in keymap.dialog_bindings().items():
            if action == "session.delete" and not self.allow_delete:
                continue
            method = actions.get(action)
            if method:
                self._bindings.bind(key, method, priority=True)
        # The first key of app.exit (ctrl+c by default) closes the dialog too:
        # a modal swallows global bindings, but users still reflexively ctrl+c.
        exit_keys = keymap.keys_for("app.exit")
        if exit_keys and not exit_keys[0].startswith("<leader>"):
            self._bindings.bind(exit_keys[0], "dialog_close", priority=True)

    # -- shared helpers --------------------------------------------------
    def primary_list(self) -> OptionList | None:
        found = self.query(OptionList)
        return found.first() if found else None

    def action_dialog_previous(self) -> None:
        options = self.primary_list()
        if options is not None:
            options.action_cursor_up()

    def action_dialog_next(self) -> None:
        options = self.primary_list()
        if options is not None:
            options.action_cursor_down()

    def action_dialog_accept(self) -> None:
        options = self.primary_list()
        if options is None or options.highlighted is None:
            self.select(None)
            return
        option = options.get_option_at_index(options.highlighted)
        self.select(str(option.id) if option.id is not None else None)

    def action_dialog_delete(self) -> None:
        return None

    def action_dialog_close(self) -> None:
        self.finish(None)

    def select(self, option_id: str | None) -> None:
        self.finish(None)

    def finish(self, result: Any) -> None:
        if self._answered:
            return
        self._answered = True
        self.app.hover_leave()
        self.dismiss(result)
        # Closing a modal must hand the keyboard back: Esc, an overlay click and
        # a picked row all land here.  ``call_after_refresh`` runs once the
        # screen is gone, and the guard keeps a chained modal (delete confirm)
        # from losing focus to the prompt behind it.
        self.app.call_after_refresh(self._restore_prompt_focus)

    def _restore_prompt_focus(self) -> None:
        try:
            if not self.app._modal_open():
                self.app.prompt.focus()
        except Exception:  # noqa: BLE001 — teardown races are cosmetic
            return

    def on_click(self, event: Any) -> None:
        """Click the scrim (outside the box) to close; clicks inside do nothing.

        ``event.widget is self`` means the click landed on the modal screen's own
        background, not on the dialog box or one of its rows — so it is the
        "click away" gesture.  A confirm dialog dismisses with ``None``, which
        its callback reads as *not confirmed* (never delete by accident).
        """

        if event.widget is self:
            event.stop()
            self.finish(None)

    # Pointer shape (input = I-beam, rows = hand) is decided once in
    # ``NiniTUIApp.on_mouse_move``; a per-row handler here would double-write.

    # -- mouse / enter on the option list --------------------------------
    def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
        event.stop()
        self.select(str(event.option.id) if event.option.id is not None else None)


# ------------------------------------------------------------------ palette
@dataclass(frozen=True)
class PaletteCommand:
    name: str
    description_key: str

    @property
    def description(self) -> str:
        """Localized one-liner, resolved per read so ``/lang`` applies at once."""

        return t(self.description_key)


COMMANDS: tuple[PaletteCommand, ...] = (
    PaletteCommand("new", "tui.cmd.new"),
    PaletteCommand("sessions", "tui.cmd.sessions"),
    PaletteCommand("project", "tui.cmd.project"),
    PaletteCommand("model", "tui.cmd.model"),
    PaletteCommand("pin", "tui.cmd.pin"),
    PaletteCommand("queue", "tui.cmd.queue"),
    PaletteCommand("files", "tui.cmd.files"),
    PaletteCommand("terminal", "tui.cmd.terminal"),
    PaletteCommand("mcp", "tui.cmd.mcp"),
    PaletteCommand("import", "tui.cmd.import"),
    PaletteCommand("stop", "tui.cmd.stop"),
    PaletteCommand("compact", "tui.cmd.compact"),
    PaletteCommand("loop", "tui.cmd.loop"),
    PaletteCommand("copy", "tui.cmd.copy"),
    PaletteCommand("clear", "tui.cmd.clear"),
    PaletteCommand("theme", "tui.cmd.theme"),
    PaletteCommand("lang", "tui.cmd.lang"),
    PaletteCommand("help", "tui.cmd.help"),
    PaletteCommand("quit", "tui.cmd.quit"),
)


@dataclass(frozen=True)
class PaletteItem:
    """One row: either a keymap action or a legacy ``/command``."""

    kind: str  # "action" | "command"
    id: str
    label: str
    description: str
    keys: str = ""

    @property
    def name(self) -> str:
        return self.id


class CommandPaletteScreen(KeymapDialog):
    """Fuzzy palette listing **every** action (bound or not) plus /commands."""

    DEFAULT_CSS = """
    CommandPaletteScreen {
        align: center middle;
        background: $nini-scrim;
    }
    #palette {
        width: 82;
        height: auto;
        max-height: 22;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #palette-query { height: 1; margin-bottom: 1; }
    #palette-options { height: auto; max-height: 14; background: $nini-overlay; }
    """

    def __init__(self, keymap: Keymap | None = None) -> None:
        super().__init__()
        self._keymap = keymap or Keymap.default()
        self._shown: list[PaletteItem] = []
        self._items: list[PaletteItem] = []

    def compose(self) -> ComposeResult:
        with Vertical(id="palette"):
            yield Input(placeholder="输入动作或命令…（session.new / /new）", id="palette-query")
            yield OptionList(id="palette-options")

    def on_dialog_mount(self) -> None:
        items: list[PaletteItem] = []
        for action in ACTIONS:
            if action.scope == "dialog":
                continue
            items.append(
                PaletteItem(
                    "action",
                    action.id,
                    action.id,
                    action.description,
                    self._keymap.display(action.id),
                )
            )
        for command in COMMANDS:
            items.append(
                PaletteItem("command", command.name, f"/{command.name}", command.description)
            )
        self._items = items
        self._refresh("")
        self.query_one("#palette-query", Input).focus()

    def _refresh(self, query: str) -> None:
        ranked: list[tuple[int, int, PaletteItem]] = []
        for index, item in enumerate(self._items):
            haystack = f"{item.label} {item.description} {item.keys}"
            score = fuzzy_score(query, haystack)
            if score is None:
                continue
            ranked.append((score, index, item))
        ranked.sort(key=lambda row: (row[0], row[1]))
        self._shown = [row[2] for row in ranked]
        options = self.query_one("#palette-options", OptionList)
        options.clear_options()
        for item in self._shown:
            label = Text()
            keys = item.keys or t("tui.key.unbound")
            label.append(f"{keys:<18}", style=f"bold {pal.SUCCESS if item.keys else pal.MUTED}")
            label.append(item.label, style=f"bold {pal.BRAND}")
            label.append(f"  {item.description}", style=pal.MUTED)
            options.add_option(Option(label, id=f"{item.kind}:{item.id}"))
        if self._shown:
            options.highlighted = 0

    def on_input_changed(self, event: Input.Changed) -> None:
        self._refresh(event.value)

    def on_input_submitted(self, event: Input.Submitted) -> None:
        options = self.query_one("#palette-options", OptionList)
        if options.highlighted is None:
            self.finish(self._result(self._shown[0]) if self._shown else None)
            return
        option = options.get_option_at_index(options.highlighted)
        self.finish(self._result_for_id(str(option.id)))

    def _result(self, item: PaletteItem) -> tuple[str, str]:
        return item.kind, item.id

    def _result_for_id(self, option_id: str) -> tuple[str, str]:
        kind, _, identifier = option_id.partition(":")
        return kind, identifier

    def select(self, option_id: str | None) -> None:
        self.finish(self._result_for_id(option_id) if option_id else None)


class QueueScreen(KeymapDialog):
    """``Ctrl+X q`` / ``/queue`` — reorder and trim the waiting prompts.

    Compact modal in the same quiet style as the other dialogs (one hairline
    border, no nested frames).  Rows are in execution order:

    * ``j`` / ``k`` or ↑/↓ select;
    * ``p`` promotes the selection to the head (``POST .../promote``);
    * ``d`` removes it (``DELETE .../queue/{id}``; a 404 is "already gone");
    * ``Esc`` closes.

    The list is a snapshot of ``TuiStore.queues``; ``set_items`` is called by the
    app on every ``queue_changed`` (202, ``prompt.dequeued``, ``queue.cleared``,
    ``queue.reordered``), so the panel follows both local and remote changes.
    """

    DEFAULT_CSS = """
    QueueScreen { align: center middle; background: $nini-scrim; }
    #queue-box {
        width: 78;
        height: auto;
        max-height: 26;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #queue-list { height: auto; max-height: 18; background: $nini-overlay; }
    """

    def __init__(self, items: Sequence[Any]) -> None:
        super().__init__()
        self._items = list(items)

    def compose(self) -> ComposeResult:
        with Vertical(id="queue-box"):
            yield Static(Text(t("tui.queue.title"), style=f"bold {pal.BRAND}"))
            yield OptionList(id="queue-list")
            yield Static(Text(t("tui.queue.hint"), style=pal.MUTED))

    def on_dialog_mount(self) -> None:
        # j/k are vim aliases for the configured dialog movement keys.
        for key, action in (("j", "dialog_next"), ("k", "dialog_previous")):
            try:
                self._bindings.bind(key, action, priority=True)
            except Exception:  # noqa: BLE001 — a clashing binding is not fatal
                pass
        for key, action in (("p", "queue_promote"), ("d", "queue_remove")):
            try:
                self._bindings.bind(key, action, priority=True)
            except Exception:  # noqa: BLE001
                pass
        self._populate()
        self.query_one("#queue-list", OptionList).focus()

    # -- data ------------------------------------------------------------
    def set_items(self, items: Sequence[Any]) -> None:
        self._items = list(items)
        if self.is_mounted:
            self._populate()

    def _populate(self) -> None:
        options = self.query_one("#queue-list", OptionList)
        selected = self.selected_queue_id()
        options.clear_options()
        if not self._items:
            options.add_option(Option(Text(t("tui.queue.empty"), style=pal.FAINT), disabled=True))
            options.highlighted = None
            return
        highlight = 0
        for index, item in enumerate(self._items):
            label = Text()
            label.append(f"#{item.position or index + 1}", style=f"bold {pal.BRAND}")
            label.append("  ")
            label.append(truncate_cells(item.snippet, 60), style=pal.TEXT)
            options.add_option(Option(label, id=item.queue_id))
            if item.queue_id == selected:
                highlight = index
        options.highlighted = highlight

    def selected_queue_id(self) -> str | None:
        try:
            options = self.query_one("#queue-list", OptionList)
        except Exception:  # noqa: BLE001 — before compose
            return None
        if options.highlighted is None:
            return None
        try:
            option = options.get_option_at_index(options.highlighted)
        except Exception:  # noqa: BLE001 — empty / stale index
            return None
        identifier = getattr(option, "id", None)
        return str(identifier) if identifier else None

    # -- actions ---------------------------------------------------------
    def action_queue_promote(self) -> None:
        queue_id = self.selected_queue_id()
        if queue_id:
            self.app.promote_queue_item(queue_id)

    def action_queue_remove(self) -> None:
        queue_id = self.selected_queue_id()
        if queue_id:
            self.app.remove_queue_item(queue_id)

    def select(self, option_id: str | None) -> None:
        # Enter has no "open" meaning here; movement + p/d are the verbs.
        return None


class PromptNotice(Static):
    """One line of red text directly above the input, never a modal.

    Used for "unknown command /wild" and other prompt-level mistakes: the draft
    stays in the prompt, the message names the problem and suggests a fix, and
    the next keystroke clears it.
    """

    DEFAULT_CSS = """
    PromptNotice {
        height: auto;
        display: none;
        background: $nini-ink;
        color: $nini-err;
        /* Same two-column indent as the composer it annotates. */
        padding: 0 2;
        margin: 0 2;
    }
    PromptNotice.visible { display: block; }
    """

    def __init__(self) -> None:
        super().__init__("", id="prompt-notice")

    def show(self, text: str) -> None:
        self.update(Text(text, style=pal.ERR))
        self.add_class("visible")

    def clear(self) -> None:
        self.update("")
        self.remove_class("visible")

    @property
    def visible(self) -> bool:
        return self.has_class("visible")


class QueuePanel(Static):
    """Prompts waiting behind the running turn (contract §28).

    One row per queued prompt — ``⏳ 已排队 #N · <前 40 字>`` — docked between
    the approval bar and the prompt.  It is deliberately **not** part of the
    transcript: the service has not persisted a user message yet, so drawing one
    would look like the prompt already ran.  The row disappears on
    ``prompt.dequeued``; the real message then arrives through
    ``message.created`` like any other turn.
    """

    DEFAULT_CSS = """
    QueuePanel {
        height: auto;
        display: none;
        background: $nini-ink;
        color: $nini-warn;
        /* Same indent as the composer: the row starts where the input text does
           and is never wider than the input frame (docs/brand/COMPOSER.md). */
        padding: 0 2;
        margin: 0 2;
    }
    QueuePanel.visible { display: block; }
    """

    def __init__(self) -> None:
        super().__init__("", id="queue")
        self._plain = ""

    def update_items(self, items: Sequence[Any]) -> None:
        if not items:
            self._plain = ""
            self.update("")
            self.remove_class("visible")
            return
        text = Text()
        for index, item in enumerate(items):
            if index:
                text.append("\n")
            position = getattr(item, "position", 0) or index + 1
            snippet = getattr(item, "snippet", "") or ""
            text.append(
                t("tui.queue.row", position=position, snippet=snippet),
                style=pal.WARN,
            )
        self._plain = text.plain
        self.update(text)
        self.add_class("visible")

    @property
    def visible(self) -> bool:
        return self.has_class("visible")

    @property
    def plain_text(self) -> str:
        return self._plain

    def row_at_screen(self, screen_x: float, screen_y: float) -> int | None:
        """Queued-prompt row under a *screen* coordinate (``None``: padding)."""

        if not self.visible or not self._plain:
            return None
        region = self.region
        if not (region.x <= int(screen_x) < region.right):
            return None
        local = int(screen_y) - region.y - int(self.styles.padding.top)
        if 0 <= local < self._plain.count("\n") + 1:
            return local
        return None

    def on_click(self, event: Any) -> None:
        """A row is a hand because it acts: one click opens the queue dialog."""

        if self.row_at_screen(event.screen_x, event.screen_y) is None:
            return
        open_queue = getattr(self.app, "_act_queue_open", None)
        if callable(open_queue):
            event.stop()
            open_queue()


class CompletionPanel(Vertical):
    """Inline completion docked just above the prompt — **not** modal.

    Three feeds share one list:

    * ``/mo``   → commands (name + one-line description), Tab completes the
      name, Enter runs it;
    * ``@src``  → workspace paths, Enter inserts ``@path`` (a directory inserts
      ``@dir/`` and keeps the panel open for the next segment);
    * ``@sk``   → skills, Enter inserts ``@skill:<name>``.

    When a query matches both paths and skills the list is grouped under
    「文件」/「Skills」; ``@sk`` (a query no path matches) shows Skills alone.
    The prompt keeps focus, so refining the query types straight into it.

    Skills are paged in the app layer (ten rows a page, the next page appended
    when the cursor walks past the last row). The list itself is a scrolling
    ``OptionList``; a disabled footer line carries 「还有 N 个 · 继续滚动」.
    """

    MAX_ROWS = 60

    DEFAULT_CSS = """
    CompletionPanel {
        height: auto;
        max-height: 16;
        display: none;
        background: $nini-overlay;
        border: solid $nini-rule;
        padding: 0 1;
    }
    CompletionPanel.visible { display: block; }
    CompletionPanel #file-complete-list {
        height: auto;
        max-height: 14;
        background: $nini-overlay;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="file-complete")
        self._items: list[dict[str, Any]] = []
        self._title = ""
        self._mode = "file"

    # The pointer shape is the app's call (rows → hand, prompt → I-beam).

    def compose(self) -> ComposeResult:
        yield Static(Text(""), id="file-complete-title")
        yield OptionList(id="file-complete-list")

    # -- state -----------------------------------------------------------
    @property
    def visible(self) -> bool:
        return self.has_class("visible")

    @property
    def items(self) -> list[dict[str, Any]]:
        return list(self._items)

    @property
    def mode(self) -> str:
        return self._mode

    def show(
        self,
        items: Sequence[dict[str, Any]],
        query: str,
        *,
        mode: str = "file",
        title: str | None = None,
        footer: str | None = None,
    ) -> None:
        self._mode = mode
        usable = [item for item in items if item.get("path") or item.get("name")]
        self._items = usable
        if title is None:
            title = (
                t("tui.commandComplete.title", query=query)
                if mode == "command"
                else t("tui.fileComplete.title", query=query)
            )
        self._title = title
        self.query_one("#file-complete-title", Static).update(
            Text(title, style=f"bold {pal.BRAND}")
        )
        options = self.query_one("#file-complete-list", OptionList)
        options.clear_options()

        grouped = mode != "command" and any(item.get("kind") == "skill" for item in usable)
        rows: list[tuple[Text | None, int]] = []
        if grouped:
            file_rows = [i for i, item in enumerate(usable) if item.get("kind") != "skill"]
            skill_rows = [i for i, item in enumerate(usable) if item.get("kind") == "skill"]
            groups = [
                (t("tui.complete.files"), file_rows),
                (t("tui.complete.skills"), skill_rows),
            ]
        else:
            groups = [(None, list(range(len(usable))))]

        budget = self.MAX_ROWS
        for label, indexes in groups:
            if not indexes or (budget <= 1 and label is not None):
                continue
            if label is not None:
                if budget < 2:
                    break
                rows.append((Text(f"— {label} —", style=f"bold {pal.SUCCESS}"), -1))
                budget -= 1
            for index in indexes:
                if budget <= 0:
                    break
                rows.append((None, index))
                budget -= 1

        for label, index in rows:
            if index < 0:
                options.add_option(Option(label or Text(""), disabled=True))
                continue
            options.add_option(Option(self._label(usable[index]), id=str(index)))
        selectable = [i for i, option in enumerate(options.options) if not option.disabled]
        options.highlighted = selectable[0] if selectable else None
        options.can_focus = False
        # Paging hint sits under the rows: a disabled option, so ↑↓ / Enter skip
        # it exactly like a group header.
        if footer:
            options.add_option(Option(Text(footer, style=pal.FAINT), disabled=True))
        self.add_class("visible")

    def _label(self, item: dict[str, Any]) -> Text:
        kind = str(item.get("kind") or "file")
        label = Text()
        if kind == "command":
            label.append("/", style=pal.SUCCESS)
            label.append(str(item.get("name") or ""), style=f"bold {pal.TEXT}")
            label.append(f"  {item.get('description') or ''}", style=pal.MUTED)
        elif kind == "skill":
            label.append("◆ ", style=pal.SUCCESS)
            label.append(str(item.get("name") or ""), style=f"bold {pal.TEXT}")
            description = str(item.get("description") or "")
            label.append(f"  {truncate_cells(description, 60)}", style=pal.MUTED)
        elif kind == "dir":
            label.append("▤ ", style=pal.BRAND)
            label.append(str(item.get("path") or "") + "/", style=f"bold {pal.TEXT}")
            label.append(f"  {t('tui.fileComplete.dirTag')}", style=pal.FAINT)
        else:
            label.append("· ", style=pal.MUTED)
            label.append(str(item.get("path") or ""), style=pal.TEXT)
        return label

    def hide(self) -> None:
        self._items = []
        self.remove_class("visible")

    def highlighted(self) -> dict[str, Any] | None:
        if not self._items:
            return None
        options = self.query_one("#file-complete-list", OptionList)
        index = options.highlighted
        if index is None or not (0 <= index < len(options.options)):
            return None
        option = options.options[index]
        if option.disabled or option.id is None:
            return None
        try:
            return self._items[int(str(option.id))]
        except (TypeError, ValueError, IndexError):
            return None

    def move(self, delta: int) -> None:
        if not self._items:
            return
        options = self.query_one("#file-complete-list", OptionList)
        selectable = [i for i, option in enumerate(options.options) if not option.disabled]
        if not selectable:
            return
        current = options.highlighted
        position = selectable.index(current) if current in selectable else 0
        options.highlighted = selectable[(position + delta) % len(selectable)]

    def at_last_selectable(self) -> bool:
        """``true`` when the highlight sits on the last selectable row.

        The app uses this as the "scrolled to the bottom" trigger: pressing ↓
        there appends the next skills page instead of wrapping to the top.
        """
        if not self._items:
            return False
        options = self.query_one("#file-complete-list", OptionList)
        selectable = [i for i, option in enumerate(options.options) if not option.disabled]
        return bool(selectable) and options.highlighted == selectable[-1]

    def highlight_skill(self, ordinal: int = 0) -> None:
        """Move the highlight onto the ``ordinal``-th visible skill row."""
        options = self.query_one("#file-complete-list", OptionList)
        targets = [
            index
            for index, option in enumerate(options.options)
            if not option.disabled
            and option.id is not None
            and 0 <= int(str(option.id)) < len(self._items)
            and self._items[int(str(option.id))].get("kind") == "skill"
        ]
        if targets:
            options.highlighted = targets[min(max(0, ordinal), len(targets) - 1)]


# Kept as an alias: `apps/nini-cli/tests` and `scripts/tui_at_screenshot.py` import
# the old name, and the widget is still the same docked `@` panel underneath.
FileCompletePanel = CompletionPanel


class HistorySearchScreen(KeymapDialog):
    """``ctrl+r`` — fuzzy search over prompts this TUI session already sent."""

    DEFAULT_CSS = """
    HistorySearchScreen { align: center middle; background: $nini-scrim; }
    #history-box {
        width: 78;
        height: auto;
        max-height: 22;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #history-query { height: 1; margin-bottom: 1; }
    #history-list { height: auto; max-height: 14; }
    """

    def __init__(self, history: Sequence[str]) -> None:
        super().__init__()
        self._history = list(reversed(list(history)))
        self._shown: list[str] = []

    def compose(self) -> ComposeResult:
        with Vertical(id="history-box"):
            yield Static(Text(t("tui.history.title"), style=f"bold {pal.BRAND}"))
            yield Input(placeholder=t("tui.history.placeholder"), id="history-query")
            yield OptionList(id="history-list")

    def on_dialog_mount(self) -> None:
        self._refresh("")
        self.query_one("#history-query", Input).focus()

    def _refresh(self, query: str) -> None:
        ranked: list[tuple[int, int, str]] = []
        for index, entry in enumerate(self._history):
            score = fuzzy_score(query, entry)
            if score is None:
                continue
            ranked.append((score, index, entry))
        ranked.sort(key=lambda row: (row[0], row[1]))
        self._shown = [row[2] for row in ranked][:50]
        options = self.query_one("#history-list", OptionList)
        options.clear_options()
        for index, entry in enumerate(self._shown):
            line = entry.splitlines()[0]
            options.add_option(Option(Text(truncate_cells(line, 90)), id=str(index)))
        options.highlighted = 0 if self._shown else None

    def on_input_changed(self, event: Input.Changed) -> None:
        self._refresh(event.value)

    def on_input_submitted(self, event: Input.Submitted) -> None:
        options = self.query_one("#history-list", OptionList)
        if options.highlighted is not None:
            self.select(str(options.highlighted))
        elif self._shown:
            self.select("0")

    def select(self, option_id: str | None) -> None:
        if option_id is None:
            self.finish(None)
            return
        try:
            self.finish(self._shown[int(option_id)])
        except (ValueError, IndexError):
            self.finish(None)


class TimelineOptionList(OptionList):
    """An :class:`OptionList` that reports scroll-bottom and sentinel landings.

    The session timeline pages backwards on demand. Two gestures mean "load
    more": the wheel reaching the last row, and the highlight landing on the
    ``加载更早…`` / ``搜索更早…`` row. Both are reported as messages so the screen
    never has to guess whether a highlight change was the user or a repaint.
    """

    class NearBottom(Message):
        """The last row is in view — the screen may fetch the next page."""

    class SentinelReached(Message):
        """The highlight moved onto a paging row the user can act on."""

        def __init__(self, option_id: str) -> None:
            super().__init__()
            self.option_id = option_id

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        #: Ids the screen considers "load more" rows (set after compose).
        self.sentinel_ids: set[str] = set()
        #: Set while the screen restores its own highlight/scroll position: a
        #: repaint that scrolls must not look like the reader reaching the end.
        self.suppress_near_bottom = False

    def watch_scroll_y(self, old_scroll_y: float, new_scroll_y: float) -> None:
        super().watch_scroll_y(old_scroll_y, new_scroll_y)
        try:
            if self.suppress_near_bottom:
                return
            if self.max_scroll_y > 0 and self.scroll_target_y >= self.max_scroll_y:
                self.post_message(self.NearBottom())
        except Exception:  # noqa: BLE001 — a scroll hook must never break scrolling
            return

    def action_cursor_down(self) -> None:
        super().action_cursor_down()
        self._report_sentinel()

    def action_cursor_up(self) -> None:
        super().action_cursor_up()
        self._report_sentinel()

    def _report_sentinel(self) -> None:
        index = self.highlighted
        if index is None:
            return
        try:
            option = self.get_option_at_index(index)
        except Exception:  # noqa: BLE001 — stale index during a repaint
            return
        identifier = getattr(option, "id", None)
        if identifier and str(identifier) in self.sentinel_ids:
            self.post_message(self.SentinelReached(str(identifier)))


class SessionsScreen(KeymapDialog):
    """``<leader>l`` — the session timeline: pinned, day groups, paged, searchable.

    The panel is not "the 30 rows startup fetched": it continues the service's
    keyset pagination (``?before=<cursor>``) as the reader scrolls, groups rows
    by local calendar day exactly like Web/mobile, and filters on title, project
    name and id. Deleting happens in place (confirm dialog on top) so the list
    keeps its scroll position.

    **Scope (T444).** Opening the switcher always spans *every* project, even
    when ``/project X`` filters the sidebar. That is a different scope from the
    sidebar's list, so it has its own cursor: the app passes a ``loader`` that
    always asks for the unfiltered page (see ``NiniTUIApp._load_picker_page``)
    and, when the store's page was loaded inside a filter, ``initial_fetch=True``
    instead of seeding rows/cursor from that page. A cursor issued inside one
    scope must never be replayed in the other — the ``scope``/``scope_note``
    strings only label what the panel is showing.
    """

    allow_delete = True

    MAX_SEARCH_PAGES = 10
    """How many extra pages "search older" may walk before giving up."""

    LOAD_MORE_ID = "__sessions_load_more__"
    SEARCH_MORE_ID = "__sessions_search_more__"
    RETRY_ID = "__sessions_retry__"
    EMPTY_ID = "__sessions_empty__"
    LOADING_ID = "__sessions_loading__"
    CAP_ID = "__sessions_search_capped__"

    CHILD_MORE_PREFIX = "__children_more__:"
    CHILD_RETRY_PREFIX = "__children_retry__:"
    CHILD_LOADING_ID = "__children_loading__"
    """Per-parent rows append ``<parent_id>`` after the ``:`` separator."""

    ROW_BUDGET = 66
    """Cells available for one row's content (box 76 − border/padding)."""

    DEFAULT_CSS = """
    SessionsScreen { align: center middle; background: $nini-scrim; }
    #sessions-box {
        width: 76;
        height: auto;
        max-height: 29;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #sessions-head { height: 1; }
    #sessions-title { height: 1; width: 1fr; }
    #sessions-scope { height: 1; width: auto; text-align: right; }
    #sessions-query { height: 1; margin-bottom: 1; border: none; background: $nini-overlay; }
    #sessions-list { height: auto; max-height: 20; background: $nini-overlay; }
    #sessions-status { height: auto; }
    #sessions-hint { height: auto; }
    """

    BINDINGS = [
        Binding("slash", "focus_search", "search", show=False),
        Binding("down", "list_next", "next", show=False),
        Binding("j", "list_next", "next", show=False),
        Binding("k", "list_previous", "previous", show=False),
        Binding("tab", "expand_or_collapse", "subagents", show=False),
        Binding("right", "expand", "expand", show=False),
        Binding("left", "collapse", "collapse", show=False),
    ]

    def __init__(
        self,
        sessions: Sequence[SessionData],
        active: str | None,
        *,
        loader: Any = None,
        deleter: Any = None,
        child_loader: Any = None,
        has_more: bool = False,
        cursor: str | None = None,
        now: Any = None,
        scope: str | None = None,
        scope_note: str = "",
        initial_fetch: bool = False,
    ) -> None:
        super().__init__()
        self._active = active
        self._loader = loader
        self._deleter = deleter
        self._child_loader = child_loader
        self._now = now
        #: Project name when the panel is scoped to one project, ``None`` for
        #: "every project" (the T444 default — see the class docstring).
        self._scope = scope
        #: A second, fainter clause after the scope (e.g. "sidebar still
        #: filtered by X"), so the two scopes never look like a contradiction.
        self._scope_note = scope_note
        #: The picker's own first page has not been fetched yet: the seeded rows
        #: came from another scope (or there were none), so the timeline starts
        #: empty and asks the loader for page one on mount.
        self._initial_fetch = bool(initial_fetch) and loader is not None
        self.timeline = SessionTimeline(sessions, has_more=has_more, cursor=cursor)
        self._loading = False
        self._load_pending = False
        self._search_pages = 0
        self._status = ""
        # -- subagent folding -------------------------------------------
        #: Parents whose inline child list is open (folds only; pinned children
        #: in the pin block are never folded away).
        self._expanded: set[str] = set()
        #: Fully loaded children per parent (from ``/children``) when the sample
        #: in ``subagent_summary`` was not enough.
        self._children: dict[str, list[SubagentChild]] = {}
        self._child_loading: set[str] = set()
        self._child_error: dict[str, str] = {}
        #: Child option id → (parent id, child) — rebuilt on every repaint.
        self._child_options: dict[str, tuple[str, SubagentChild]] = {}

    # -- layout ----------------------------------------------------------
    def compose(self) -> ComposeResult:
        with Vertical(id="sessions-box"):
            with Horizontal(id="sessions-head"):
                yield Static(
                    Text(t("tui.sessions.title"), style=f"bold {pal.BRAND}"), id="sessions-title"
                )
                yield Static(self._scope_label(), id="sessions-scope")
            yield Input(placeholder=t("tui.sessions.search"), id="sessions-query")
            yield TimelineOptionList(id="sessions-list")
            yield Static(Text(""), id="sessions-status")
            yield Static(Text(t("tui.sessions.hint"), style=pal.MUTED), id="sessions-hint")

    def _scope_label(self) -> Text:
        """What the panel is showing (``全部项目`` / ``项目 X``) — never inferred.

        The label is painted from the caller's ``scope`` (not from the rows), so
        a page that happens to hold only one project's rows can never make the
        panel claim a narrower scope than the cursor it is walking.
        """

        text = Text(
            t("tui.sessions.scope.project", name=self._scope)
            if self._scope
            else t("tui.sessions.scope.all"),
            style=pal.MUTED,
        )
        if self._scope_note:
            text.append(f" · {self._scope_note}", style=pal.FAINT)
        return text

    def on_dialog_mount(self) -> None:
        options = self.query_one("#sessions-list", TimelineOptionList)
        options.sentinel_ids = {
            self.LOAD_MORE_ID,
            self.SEARCH_MORE_ID,
            self.RETRY_ID,
            self.CAP_ID,
            self.EMPTY_ID,
            self.LOADING_ID,
        }
        self._refresh_list()
        options.focus()
        if self._initial_fetch:
            # Page one of the picker's own scope. It is started directly (not
            # through ``_start_load``) because the timeline is still empty: the
            # ``has_more`` flag below means "there is a page to ask for", and
            # the response replaces it with the service's own answer.
            self._initial_fetch = False
            self._load_pending = True
            self.run_worker(
                self._load_more(for_search=False), name="sessions-page", group="sessions"
            )

    def relocalize(self) -> None:
        """A ``/lang`` switch while the panel is open: recompute every label."""

        try:
            self.query_one("#sessions-query", Input).placeholder = t("tui.sessions.search")
            self.query_one("#sessions-scope", Static).update(self._scope_label())
            self.query_one("#sessions-hint", Static).update(
                Text(t("tui.sessions.hint"), style=pal.MUTED)
            )
        except Exception:  # noqa: BLE001 — not mounted / teardown race
            return
        self._refresh_list()

    # -- helpers ---------------------------------------------------------
    def _now_value(self):
        return self._now() if callable(self._now) else None

    def _highlighted_id(self) -> str | None:
        try:
            options = self.query_one("#sessions-list", TimelineOptionList)
        except Exception:  # noqa: BLE001 — before compose
            return None
        index = options.highlighted
        if index is None:
            return None
        try:
            option = options.get_option_at_index(index)
        except Exception:  # noqa: BLE001 — stale index
            return None
        identifier = getattr(option, "id", None)
        return str(identifier) if identifier else None

    def _row_label(self, row: SessionData) -> Text:
        active = row.id == self._active
        if row.status in {"error", "failed"}:
            dot, dot_style = "●", pal.ERR
        elif row.status in {"running", "pending"}:
            dot, dot_style = "●", pal.BRAND
        elif active:
            dot, dot_style = "●", pal.SUCCESS
        else:
            dot, dot_style = "·", pal.FAINT
        text = Text()
        text.append(f"{dot} ", style=dot_style)
        text.append(f"{local_clock(row.updated_at) or '--:--'}  ", style=pal.MUTED)
        # A pinned child lives in the pin block (folds never reach it): mark it
        # so the reader knows the row is a subagent, not a root.
        marker = "↳ " if row.is_subagent else ""
        if marker:
            text.append(marker, style=pal.WARN)
        title = truncate_cells(row.title or t("tui.newSession"), 34 - cell_len(marker))
        text.append(title, style=f"bold {pal.TEXT}" if active else pal.TEXT)
        badge = row.child_badge
        badge_part = f"  {badge}" if badge else ""
        if badge:
            running = row.subagent_summary is not None and row.subagent_summary.running > 0
            text.append(badge_part, style=pal.BRAND if running else pal.FAINT)
        # Width rule: keep the title and the badge, then fit what is left of the
        # project name.  The badge is never the thing that gets cut, and the
        # title is only shortened as a last resort.
        used = 2 + 7 + cell_len(marker) + cell_len(title) + cell_len(badge_part)
        remaining = self.ROW_BUDGET - used
        project = row.project
        if project and remaining >= 4:
            text.append("  ")
            text.append(truncate_cells(project, remaining - 2), style=pal.FAINT)
        return text

    def _group_label(self, label: str) -> Text:
        text = Text()
        text.append(f" {label} ", style=f"bold {pal.DIM}")
        pad = max(4, 58 - cell_len(label))
        text.append("─" * pad, style=pal.FAINT)
        return text

    def _child_label(self, child: SubagentChild) -> Text:
        """One inline child row: two-cell indent, dot, ``label · status · …``."""

        if child.status in {"error", "failed"}:
            dot, dot_style = "●", pal.ERR
        elif child.status in {"running", "pending"}:
            dot, dot_style = "●", pal.BRAND
        elif child.status in {"done", "completed"}:
            dot, dot_style = "●", pal.SUCCESS
        else:
            dot, dot_style = "·", pal.FAINT
        text = Text()
        text.append("  ")
        text.append(f"{dot} ", style=dot_style)
        text.append(
            truncate_cells(child_meta(child, self._now_value()), self.ROW_BUDGET - 4),
            style=pal.DIM,
        )
        return text

    def _child_source(self, row: SessionData) -> tuple[list[SubagentChild], int]:
        """Children available for a parent right now, and the parent's total."""

        summary = row.subagent_summary
        if summary is None:
            return [], 0
        loaded = self._children.get(row.id)
        if loaded is not None:
            return loaded, max(summary.total, len(loaded))
        return list(summary.children), summary.total

    def _sentinel(self, text: str, *, ident: str, style: str, disabled: bool = False) -> None:
        options = self.query_one("#sessions-list", TimelineOptionList)
        options.add_option(Option(Text(text, style=style), id=ident, disabled=disabled))

    def _paint_children(self, row: SessionData) -> None:
        """Add one parent's open child rows (and loading/retry/``…`` sentinels)."""

        options = self.query_one("#sessions-list", TimelineOptionList)
        source, total = self._child_source(row)
        limit = INLINE_CHILD_LIMIT if self._child_loader is not None else len(source)
        visible = source[:limit]
        for child in visible:
            self._child_options[child.id] = (row.id, child)
            options.add_option(Option(self._child_label(child), id=child.id))
        parent = row.id
        if parent in self._child_loading:
            options.add_option(
                Option(
                    Text("  " + t("tui.subagent.loading"), style=pal.MUTED),
                    id=f"{self.CHILD_LOADING_ID}:{parent}",
                    disabled=True,
                )
            )
        elif parent in self._child_error:
            options.add_option(
                Option(
                    Text(
                        "  " + t("tui.subagent.failed", detail=self._child_error[parent]),
                        style=pal.ERR,
                    ),
                    id=f"{self.CHILD_RETRY_PREFIX}{parent}",
                )
            )
        elif len(visible) < total:
            options.add_option(
                Option(
                    Text("  " + t("tui.subagent.more", total=total), style=pal.BRAND),
                    id=f"{self.CHILD_MORE_PREFIX}{parent}",
                )
            )

    # -- painting --------------------------------------------------------
    def _refresh_list(self) -> None:
        """Repaint the option list, keeping the highlighted row and scroll offset.

        Only the loaded rows are ever added (30 at open, +30 per page): the
        panel's first frame does not depend on how large the archive is.
        """

        options = self.query_one("#sessions-list", TimelineOptionList)
        keep_id = self._highlighted_id()
        keep_scroll = options.scroll_target_y
        options.clear_options()
        self._child_options = {}

        groups = self.timeline.groups(self._now_value())
        rows = 0
        for group in groups:
            options.add_option(Option(self._group_label(group.label), disabled=True))
            for row in group.items:
                options.add_option(Option(self._row_label(row), id=row.id))
                rows += 1
                if row.id in self._expanded:
                    self._paint_children(row)

        searchable = bool(self.timeline.query.strip())
        if self.timeline.error:
            self._sentinel(
                t("tui.sessions.loadFailed", detail=self.timeline.error),
                ident=self.RETRY_ID,
                style=pal.ERR,
            )
        elif self._loading or self._initial_fetch:
            if searchable:
                label = t("tui.sessions.searchingOlder")
            elif self.timeline.loaded_count():
                label = t("tui.sessions.loadingMore")
            else:
                label = t("tui.sessions.loadingFirst")
            self._sentinel(label, ident=self.LOADING_ID, style=pal.MUTED, disabled=True)
        elif self.timeline.has_more and self._loader is not None:
            if searchable:
                if self._search_pages >= self.MAX_SEARCH_PAGES:
                    self._sentinel(
                        t("tui.sessions.searchCapped", pages=self.MAX_SEARCH_PAGES),
                        ident=self.CAP_ID,
                        style=pal.FAINT,
                        disabled=True,
                    )
                else:
                    self._sentinel(
                        t("tui.sessions.searchOlder"), ident=self.SEARCH_MORE_ID, style=pal.BRAND
                    )
            else:
                self._sentinel(
                    t("tui.sessions.loadOlder"), ident=self.LOAD_MORE_ID, style=pal.BRAND
                )

        if (
            rows == 0
            and not self._loading
            and not self._initial_fetch
            and not self.timeline.error
            and not self.timeline.has_more
        ):
            label = t("tui.sessions.noMatch") if searchable else t("tui.emptySessions")
            self._sentinel(label, ident=self.EMPTY_ID, style=pal.MUTED, disabled=True)

        self._update_status(rows)
        self._restore(options, keep_id, keep_scroll)

    def _update_status(self, rows: int) -> None:
        try:
            status = self.query_one("#sessions-status", Static)
        except Exception:  # noqa: BLE001
            return
        if self._status:
            status.update(Text(self._status, style=pal.ERR))
            return
        if self.timeline.query.strip() and rows == 0:
            status.update(Text(t("tui.sessions.noMatch"), style=pal.MUTED))
            return
        loaded = self.timeline.loaded_count()
        if not loaded and (self._loading or self._initial_fetch):
            # Nothing loaded yet and page one is on its way: the loading row
            # already says so; "0 个会话" would read like an empty archive.
            status.update(Text(""))
            return
        status.update(Text(t("tui.sessions.count", loaded=loaded), style=pal.FAINT))

    def _restore(
        self,
        options: TimelineOptionList,
        keep_id: str | None,
        keep_scroll: float,
    ) -> None:
        index = None
        if keep_id:
            for position in range(options.option_count):
                if str(getattr(options.get_option_at_index(position), "id", "") or "") == keep_id:
                    index = position
                    break
        if index is not None and keep_id in {self.LOAD_MORE_ID, self.SEARCH_MORE_ID}:
            # After a page lands, sitting on the sentinel would re-request the
            # next page as soon as the list repaints: step back onto the row the
            # reader just reached (the last row of the newly loaded page).
            index = self._row_before(options, index)
        if index is None:
            index = self._first_option_index(options)
        # Setting ``highlighted`` scrolls to the row and would otherwise read as
        # "the reader hit the bottom" (another page request per repaint).
        options.suppress_near_bottom = True
        try:
            if index is not None:
                try:
                    options.highlighted = index
                except Exception:  # noqa: BLE001 — empty list
                    options.highlighted = None
            else:
                options.highlighted = None
            if keep_scroll:
                options.scroll_to(y=keep_scroll, animate=False)
        finally:
            options.suppress_near_bottom = False

    @staticmethod
    def _row_before(options: TimelineOptionList, index: int) -> int | None:
        """Nearest selectable session row at or above ``index`` (never a sentinel)."""

        for position in range(index, -1, -1):
            option = options.get_option_at_index(position)
            identifier = getattr(option, "id", None)
            if identifier and not str(identifier).startswith("__sessions_"):
                return position
        return None

    @staticmethod
    def _first_option_index(options: TimelineOptionList) -> int | None:
        """First row the reader can act on (a session, or a retry/load row)."""

        for position in range(options.option_count):
            option = options.get_option_at_index(position)
            if not getattr(option, "disabled", False):
                return position
        return 0 if options.option_count else None

    # -- loading ---------------------------------------------------------
    def _start_load(self, *, for_search: bool) -> None:
        if self._loading or self._load_pending:
            return
        if self._loader is None or not self.timeline.has_more:
            return
        if for_search and self._search_pages >= self.MAX_SEARCH_PAGES:
            return
        # Claim the slot synchronously: a second trigger in the same message
        # batch (a Down that both lands on "load older" *and* reaches the bottom)
        # must not start a second page.
        self._load_pending = True
        self.run_worker(
            self._load_more(for_search=for_search), name="sessions-page", group="sessions"
        )

    async def _load_more(self, *, for_search: bool = False) -> None:
        """Fetch one page (or walk pages until "search older" hits something).

        The search walk is bounded by :attr:`MAX_SEARCH_PAGES` **per query**: a
        700-session archive is never pulled down just to answer one filter.
        """

        self._load_pending = False
        if self._loading:
            return
        if not self.timeline.has_more:
            return
        self._loading = True
        self.timeline.error = ""
        self._status = ""
        before = self.timeline.match_count() if for_search else 0
        self._refresh_list()
        try:
            while True:
                page = await self._loader(self.timeline.cursor)
                added = self.timeline.add_page(page)
                if for_search:
                    self._search_pages += 1
                if not self.timeline.has_more or not for_search:
                    break
                if self.timeline.match_count() > before:
                    break
                if added == 0:
                    break
                if self._search_pages >= self.MAX_SEARCH_PAGES:
                    break
        except Exception as exc:  # noqa: BLE001 — surfaced as a retry row
            self.timeline.error = str(exc) or type(exc).__name__
        finally:
            self._loading = False
            if self.is_mounted:
                self._refresh_list()

    # -- subagent folding ------------------------------------------------
    def _parent_of(self, option_id: str | None) -> str | None:
        """The parent a highlighted row folds — itself, or the child's parent."""

        if not option_id:
            return None
        known = self._child_options.get(option_id)
        if known is not None:
            return known[0]
        row = self.timeline.get(option_id)
        if row is not None and row.subagent_summary is not None:
            return option_id if row.subagent_summary.has_children else None
        return None

    def _start_children_load(self, parent_id: str, *, force: bool = False) -> None:
        if self._child_loader is None or parent_id in self._child_loading:
            return
        if not force and parent_id in self._children:
            return
        self.run_worker(self._load_children(parent_id), name="sessions-children", group="sessions")

    async def _load_children(self, parent_id: str) -> None:
        """``GET /api/sessions/{id}/children`` — the full list behind ``…``.

        A failure leaves one retry row under the parent; the sample in
        ``subagent_summary`` is still painted, so the fold never goes blank.
        """

        self._child_loading.add(parent_id)
        self._child_error.pop(parent_id, None)
        self._refresh_list()
        try:
            children = await self._child_loader(parent_id)
        except Exception as exc:  # noqa: BLE001 — surfaced as a retry row
            self._child_loading.discard(parent_id)
            self._child_error[parent_id] = str(exc) or type(exc).__name__
            if self.is_mounted:
                self._refresh_list()
            return
        self._child_loading.discard(parent_id)
        self._child_error.pop(parent_id, None)
        self._children[parent_id] = list(children or [])
        if self.is_mounted:
            self._refresh_list()

    def _expand(self, parent_id: str) -> None:
        row = self.timeline.get(parent_id)
        if row is None or row.subagent_summary is None:
            return
        self._expanded.add(parent_id)
        summary = row.subagent_summary
        if parent_id not in self._children and (
            summary.total > INLINE_CHILD_LIMIT or summary.needs_fetch
        ):
            self._start_children_load(parent_id)
        self._refresh_list()

    def _collapse(self, parent_id: str) -> None:
        self._expanded.discard(parent_id)
        self._refresh_list()
        self._highlight_option(parent_id)

    def _highlight_option(self, option_id: str) -> None:
        options = self.query_one("#sessions-list", TimelineOptionList)
        for position in range(options.option_count):
            if str(getattr(options.get_option_at_index(position), "id", "") or "") == option_id:
                options.highlighted = position
                return

    def action_expand(self) -> None:
        parent = self._parent_of(self._highlighted_id())
        if parent is not None and parent not in self._expanded:
            self._expand(parent)

    def action_collapse(self) -> None:
        parent = self._parent_of(self._highlighted_id())
        if parent is not None and parent in self._expanded:
            self._collapse(parent)

    def action_expand_or_collapse(self) -> None:
        """``tab``: expand a parent, collapse it (or its open child row) again."""

        option_id = self._highlighted_id()
        parent = self._parent_of(option_id)
        if parent is None:
            return
        if parent in self._expanded:
            self._collapse(parent)
        else:
            self._expand(parent)

    # -- actions ---------------------------------------------------------
    def action_focus_search(self) -> None:
        self.query_one("#sessions-query", Input).focus()

    def _move_into_list(self) -> bool:
        """Arrow keys typed in the search box belong to the list below it."""

        if not self.query_one("#sessions-query", Input).has_focus:
            return False
        self.query_one("#sessions-list", TimelineOptionList).focus()
        return True

    def action_list_next(self) -> None:
        if self._move_into_list():
            # Landing on a sentinel row is the keyboard's "load more" trigger
            # (the list reports it from ``action_cursor_down``).
            self.query_one("#sessions-list", TimelineOptionList).action_cursor_down()

    def action_list_previous(self) -> None:
        if self._move_into_list():
            self.query_one("#sessions-list", TimelineOptionList).action_cursor_up()

    def on_input_changed(self, event: Input.Changed) -> None:
        if event.input.id != "sessions-query":
            return
        self.timeline.query = event.value
        self._search_pages = 0
        self._status = ""
        self._refresh_list()

    def on_input_submitted(self, event: Input.Submitted) -> None:
        if event.input.id != "sessions-query":
            return
        event.stop()
        options = self.query_one("#sessions-list", TimelineOptionList)
        options.focus()
        if options.highlighted is None:
            options.highlighted = self._first_option_index(options)

    def on_timeline_option_list_sentinel_reached(
        self, event: TimelineOptionList.SentinelReached
    ) -> None:
        event.stop()
        if event.option_id == self.LOAD_MORE_ID:
            self._start_load(for_search=False)
        elif event.option_id == self.SEARCH_MORE_ID:
            self._start_load(for_search=True)

    def on_timeline_option_list_near_bottom(self, event: TimelineOptionList.NearBottom) -> None:
        event.stop()
        # The message may be delivered after a page landed (the list got taller),
        # so re-check: a reader who is no longer at the bottom must not keep
        # pulling pages just because the position was the bottom a frame ago.
        try:
            options = self.query_one("#sessions-list", TimelineOptionList)
            if options.scroll_target_y < options.max_scroll_y:
                return
        except Exception:  # noqa: BLE001 — unmounted
            return
        if self.timeline.query.strip():
            if self.timeline.has_more and self._search_pages < self.MAX_SEARCH_PAGES:
                self._start_load(for_search=True)
        else:
            self._start_load(for_search=False)

    def on_option_list_option_selected(self, event: TimelineOptionList.OptionSelected) -> None:
        event.stop()
        self.select(str(event.option.id) if event.option.id is not None else None)

    def select(self, option_id: str | None) -> None:
        if not option_id:
            return
        # A child row opens **read-only**: the picker never starts, stops or
        # replies to a subagent (contract N140), it only shows its transcript.
        child = self._child_options.get(option_id)
        if child is not None:
            parent_id, info = child
            parent = self.timeline.get(parent_id)
            title = (parent.title if parent is not None else "") or t("tui.newSession")
            self.finish(
                SessionChoice(
                    "switch",
                    info.id,
                    readonly=True,
                    parent_id=parent_id,
                    parent_title=title,
                    label=info.label,
                    cwd=(parent.cwd or "") if parent is not None else "",
                )
            )
            return
        if option_id.startswith(self.CHILD_MORE_PREFIX):
            self._start_children_load(option_id[len(self.CHILD_MORE_PREFIX) :], force=True)
            return
        if option_id.startswith(self.CHILD_RETRY_PREFIX):
            self._start_children_load(option_id[len(self.CHILD_RETRY_PREFIX) :], force=True)
            return
        if option_id == self.LOAD_MORE_ID:
            self._start_load(for_search=False)
            return
        if option_id == self.SEARCH_MORE_ID:
            self._start_load(for_search=True)
            return
        if option_id == self.RETRY_ID:
            self._start_load(for_search=bool(self.timeline.query.strip()))
            return
        if option_id.startswith("__sessions_"):
            return
        # A pinned subagent is rendered at top level (the pin block never folds),
        # but it still opens read-only, exactly like a child row under its parent.
        row = self.timeline.get(option_id)
        if row is not None and row.is_subagent:
            parent = self.timeline.get(row.parent_id) if row.parent_id else None
            self.finish(
                SessionChoice(
                    "switch",
                    row.id,
                    readonly=True,
                    parent_id=row.parent_id,
                    parent_title=(parent.title if parent is not None else "") or "",
                    label=row.label or row.title or "subagent",
                    cwd=row.cwd or "",
                )
            )
            return
        self.finish(SessionChoice("switch", option_id, cwd=(row.cwd or "") if row else ""))

    def action_dialog_delete(self) -> None:
        # `ctrl+d` while the search box has focus is Input's "delete right";
        # the dialog binding is priority, so refuse instead of deleting a row the
        # reader is not looking at (Enter moves focus to the list first).
        try:
            if not self.query_one("#sessions-list", TimelineOptionList).has_focus:
                return
        except Exception:  # noqa: BLE001 — not mounted
            return
        session_id = self._highlighted_id()
        if not session_id or session_id.startswith("__sessions_"):
            return
        # A child row is a session the service owns through its parent: the fold
        # never offers to delete it (no such key in the subagent UI).
        if session_id in self._child_options:
            return
        row = self.timeline.get(session_id)
        if row is not None and row.is_subagent:
            return
        if self._deleter is None:
            self._status = t("tui.deleteUnsupported")
            self._refresh_list()
            return
        label = row.short_title if row is not None else session_id
        self.app.push_screen(
            ConfirmScreen(t("tui.confirmDelete", title=label)),
            lambda confirmed: self._delete_confirmed(session_id, bool(confirmed)),
        )

    def _delete_confirmed(self, session_id: str, confirmed: bool) -> None:
        if not confirmed:
            return
        self.run_worker(self._delete_row(session_id), name="sessions-delete", group="sessions")

    async def _delete_row(self, session_id: str) -> None:
        try:
            await self._deleter(session_id)
        except Exception as exc:  # noqa: BLE001 — keep the row, say why
            self._status = t("tui.deleteFailed", detail=exc)
            self._refresh_list()
            return
        self._status = ""
        # Remove just this row: the cursor and the scroll position stay where
        # they are (the list must not jump back to the top).
        self.timeline.delete(session_id)
        if self.is_mounted:
            self._refresh_list()


@dataclass(frozen=True)
class SessionChoice:
    """What the session dialog asked the app to do."""

    action: str  # "switch" (deletion is handled inside the panel)
    session_id: str
    #: A subagent opens read-only (no typing, no sending); ``parent_id`` is what
    #: ``esc`` returns to, and ``parent_title › label`` is the breadcrumb.
    readonly: bool = False
    parent_id: str | None = None
    parent_title: str = ""
    label: str = ""
    #: The picked row's ``cwd``. The panel spans every project (T444), so the app
    #: needs it to align ``/project`` with the session the reader actually chose
    #: — resolved from here, never re-fetched or guessed from the title.
    cwd: str = ""


class ConfirmScreen(KeymapDialog):
    """A tiny yes/no dialog used by ``session.delete``.

    The question names the session and says the action is irreversible. When the
    app already holds the transcript it also passes a ``detail`` line with the
    number of loaded messages (T436: "消息数（拿得到就给）") — never a made-up
    count for a session that was never opened.
    """

    DEFAULT_CSS = """
    ConfirmScreen { align: center middle; background: $nini-scrim; }
    #confirm-box {
        width: 60;
        height: auto;
        background: $nini-overlay;
        border: solid $nini-confirm;
        padding: 1 2;
    }
    #confirm-list { height: auto; max-height: 6; }
    """

    def __init__(
        self,
        question: str,
        *,
        detail: str = "",
        confirm_label: str | None = None,
    ) -> None:
        super().__init__()
        self._question = question
        self._detail = detail
        self._confirm_label = confirm_label or t("tui.confirmDelete.yes")

    def compose(self) -> ComposeResult:
        with Vertical(id="confirm-box"):
            yield Static(Text(self._question, style=f"bold {pal.WARN}"))
            if self._detail:
                yield Static(Text(self._detail, style=pal.DIM))
            yield Static(Text(t("tui.confirmDelete.keys"), style=pal.FAINT))
            yield OptionList(id="confirm-list")

    def on_dialog_mount(self) -> None:
        options = self.query_one("#confirm-list", OptionList)
        options.add_option(Option(self._confirm_label, id="yes"))
        options.add_option(Option(t("tui.confirmDelete.no"), id="no"))
        options.highlighted = 1  # default is the safe answer
        options.focus()

    def select(self, option_id: str | None) -> None:
        self.finish(option_id == "yes")


class RenameScreen(KeymapDialog):
    """``ctrl+r`` — rename the active session (local display today)."""

    DEFAULT_CSS = """
    RenameScreen { align: center middle; background: $nini-scrim; }
    #rename-box {
        width: 64;
        height: auto;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    """

    def __init__(self, title: str) -> None:
        super().__init__()
        self._title = title

    def compose(self) -> ComposeResult:
        with Vertical(id="rename-box"):
            yield Static(Text("重命名会话 / Rename", style=f"bold {pal.BRAND}"))
            yield Input(value=self._title, id="rename-input")

    def on_dialog_mount(self) -> None:
        self.query_one("#rename-input", Input).focus()

    def action_dialog_accept(self) -> None:
        value = self.query_one("#rename-input", Input).value.strip()
        self.finish(value or None)

    def on_input_submitted(self, event: Input.Submitted) -> None:
        self.action_dialog_accept()


class ModelsScreen(KeymapDialog):
    """``<leader>m`` — models seen in this workspace."""

    DEFAULT_CSS = """
    ModelsScreen { align: center middle; background: $nini-scrim; }
    #models-box {
        width: 66;
        height: auto;
        max-height: 20;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #models-list { height: auto; max-height: 12; }
    """

    def __init__(self, models: Sequence[str], current: str) -> None:
        super().__init__()
        self._models = list(models)
        self._current = current

    def compose(self) -> ComposeResult:
        with Vertical(id="models-box"):
            yield Static(Text("模型 / Models", style=f"bold {pal.BRAND}"))
            yield OptionList(id="models-list")
            yield Static(
                Text("选择后用于新建会话（服务端无“切换现有会话模型”接口）", style=pal.MUTED)
            )

    def on_dialog_mount(self) -> None:
        options = self.query_one("#models-list", OptionList)
        for index, model in enumerate(self._models or ["(none)"]):
            label = Text()
            mark = "●" if model == self._current else "○"
            label.append(f"{mark} ", style=pal.SUCCESS if model == self._current else pal.MUTED)
            label.append(model, style="bold" if model == self._current else "")
            options.add_option(Option(label, id=model))
            if model == self._current:
                options.highlighted = index
        options.focus()

    def select(self, option_id: str | None) -> None:
        self.finish(option_id if option_id and option_id != "(none)" else None)


class AgentsScreen(KeymapDialog):
    """``<leader>a`` — nini ships one agent today; the dialog says so."""

    DEFAULT_CSS = """
    AgentsScreen { align: center middle; background: $nini-scrim; }
    #agents-box {
        width: 60;
        height: auto;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    """

    def __init__(self, agents: Sequence[str], current: str) -> None:
        super().__init__()
        self._agents = list(agents)
        self._current = current

    def compose(self) -> ComposeResult:
        with Vertical(id="agents-box"):
            yield Static(Text("Agent / Agents", style=f"bold {pal.BRAND}"))
            yield OptionList(id="agents-list")
            yield Static(Text("nini 目前只有一个 agent（default）", style=pal.MUTED))

    def on_dialog_mount(self) -> None:
        options = self.query_one("#agents-list", OptionList)
        for agent in self._agents:
            mark = "●" if agent == self._current else "○"
            options.add_option(Option(f"{mark} {agent}", id=agent))
        options.highlighted = 0
        options.focus()

    def select(self, option_id: str | None) -> None:
        self.finish(option_id)


class ProjectsScreen(KeymapDialog):
    """``/project`` — pick which project filters the session list.

    Rows are exactly what ``GET /api/projects`` returned, in the service's own
    order (``last_used DESC``, unused last) — the picker never invents a sort of
    its own, so TUI / Web / mobile agree on what "most recent" means.  The first
    row is ``全部项目`` (the unfiltered list); option ids are project ids so the
    app resolves the row *it* fetched, not whatever is highlighted.

    The **last** row is 「＋ 新建项目…」 (``NEW_ID``) whenever the daemon
    advertises ``workspaces``: it opens :class:`ProjectAddScreen` instead of
    selecting anything, so adding a project lives where switching projects does.

    When there is nothing to select — no project at all, or every project still
    has zero sessions — the panel does **not** sit there with a lone
    ``全部项目`` row: ``#projects-empty`` names the projects the loaded sessions
    came from (``recent=``) so a first-run user still has a way in.  Those names
    are read off the sessions already in ``store`` (``SessionData.project``, the
    same basename Web/mobile badge a row with), never a second counting scheme.
    """

    ALL_ID = "__project_all__"
    NEW_ID = "__project_new__"

    DEFAULT_CSS = """
    ProjectsScreen { align: center middle; background: $nini-scrim; }
    #projects-box {
        width: 64;
        height: auto;
        max-height: 24;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #projects-list { height: auto; max-height: 18; background: $nini-overlay; }
    #projects-empty { height: auto; margin-top: 1; color: $nini-dim; }
    """

    def __init__(
        self,
        projects: Sequence[dict[str, Any]],
        current_id: str | None,
        *,
        can_add: bool = False,
        recent: Sequence[str] = (),
    ) -> None:
        super().__init__()
        self._projects = [dict(item) for item in projects]
        self._current = current_id or ""
        self._can_add = can_add
        self._recent = [str(name) for name in recent if str(name).strip()]

    def compose(self) -> ComposeResult:
        with Vertical(id="projects-box"):
            yield Static(Text(t("tui.project.title"), style=f"bold {pal.BRAND}"))
            yield OptionList(id="projects-list")
            yield Static("", id="projects-empty")
            yield Static(Text(t("tui.project.hint"), style=pal.MUTED))

    def on_dialog_mount(self) -> None:
        options = self.query_one("#projects-list", OptionList)
        all_mark = "●" if not self._current else "○"
        options.add_option(Option(f"{all_mark} {t('tui.project.allProjects')}", id=self.ALL_ID))
        for index, project in enumerate(self._projects, start=1):
            name = str(project.get("name") or project.get("id") or "")
            count = project.get("sessions")
            # The count is the service's own ``sessions`` field (root sessions,
            # contract §27) — always shown so two projects are comparable; a
            # missing field renders as 0 rather than silently dropping the count.
            label = f"{name} ({count if isinstance(count, int) else 0})"
            mark = "●" if str(project.get("id") or "") == self._current else "○"
            options.add_option(Option(f"{mark} {label}", id=str(project.get("id") or "")))
            if mark == "●":
                options.highlighted = index
        if self._can_add:
            # Last row, never highlighted by default: adding is not the action a
            # user opened the picker for.
            options.add_option(Option(t("tui.project.add"), id=self.NEW_ID))
        line = self._empty_line()
        empty = self.query_one("#projects-empty", Static)
        empty.update(Text(line, style=pal.MUTED) if line else "")
        empty.display = bool(line)
        options.focus()

    def _empty_line(self) -> str:
        """Guidance shown when the list has no project with sessions."""

        if not self._projects:
            if self._recent:
                return t("tui.project.emptyHint", names=" · ".join(self._recent))
            return t("tui.project.emptyNone")
        has_sessions = any(
            isinstance(project.get("sessions"), int) and project["sessions"] > 0
            for project in self._projects
        )
        if not has_sessions:
            if self._recent:
                return t("tui.project.emptySessions", names=" · ".join(self._recent))
            return t("tui.project.emptyNone")
        return ""

    def select(self, option_id: str | None) -> None:
        if option_id is None:
            self.finish(None)
            return
        if option_id == self.NEW_ID:
            self.finish(self.NEW_ID)
            return
        self.finish("" if option_id == self.ALL_ID else option_id)


class ProjectAddScreen(KeymapDialog):
    """``/project`` → 「＋ 新建项目…」 — register a directory on the daemon.

    One input, one ``POST /api/workspaces``. The handler is injected by the app
    (``async (path) -> (row, error)``) so this dialog owns only the form:

    * a blank path is refused locally, no request;
    * a failure is written **inside the panel** (``#project-add-error``) and the
      panel stays open — the directory is usually one typo away;
    * success closes with the project row the service answered.
    """

    DEFAULT_CSS = """
    ProjectAddScreen { align: center middle; background: $nini-scrim; }
    #project-add-box {
        width: 68;
        height: auto;
        max-height: 14;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #project-add-error { height: auto; color: $nini-warn; }
    """

    def __init__(
        self,
        submit: Callable[[str], Awaitable[tuple[dict[str, Any] | None, str | None]]] | None = None,
    ) -> None:
        super().__init__()
        self._submit = submit

    def compose(self) -> ComposeResult:
        with Vertical(id="project-add-box"):
            yield Static(Text(t("tui.project.addTitle"), style=f"bold {pal.BRAND}"))
            yield Input(placeholder=t("tui.project.addPlaceholder"), id="project-add-input")
            yield Static(Text(""), id="project-add-error")
            yield Static(Text(t("tui.project.addHint"), style=pal.MUTED))

    def on_dialog_mount(self) -> None:
        self.query_one("#project-add-input", Input).focus()

    def show_error(self, message: str) -> None:
        self.query_one("#project-add-error", Static).update(Text(message, style=pal.WARN))

    def action_dialog_accept(self) -> None:
        value = self.query_one("#project-add-input", Input).value.strip()
        if not value:
            self.show_error(t("tui.project.addRequired"))
            return
        if not callable(self._submit):
            self.show_error(t("tui.project.addUnsupported"))
            return
        self.show_error("")
        self.run_worker(self._register(value), name="project-add", exclusive=True)

    def on_input_submitted(self, event: Input.Submitted) -> None:
        self.action_dialog_accept()

    async def _register(self, path: str) -> None:
        try:
            row, error = await self._submit(path)
        except Exception as exc:  # noqa: BLE001 — a dead route is a line, not a crash
            self.show_error(t("tui.project.addFailed", detail=exc))
            return
        if error:
            self.show_error(error)
            return
        self.finish(row)


def help_keys() -> tuple[tuple[str, str], ...]:
    """``(default_chord, description)`` rows, localized on every call."""

    return tuple((action.default, action.description) for action in ACTIONS)


class HelpScreen(KeymapDialog):
    """``?`` — every action with its *resolved* chord."""

    DEFAULT_CSS = """
    HelpScreen { align: center middle; background: $nini-scrim; }
    #help-box {
        width: 78;
        height: auto;
        max-height: 30;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    """

    def __init__(self, keymap: Keymap | None = None) -> None:
        super().__init__()
        self._keymap = keymap or Keymap.default()

    def compose(self) -> ComposeResult:
        with VerticalScroll(id="help-box"):
            yield Static(
                Text(
                    t("tui.help.heading", title=t("tui.help.title")),
                    style=f"bold {pal.BRAND}",
                )
            )
            group = ""
            for action in ACTIONS:
                if action.scope == "dialog":
                    continue
                if action.group != group:
                    group = action.group
                    yield Static(Text(f"— {group} —", style=f"bold {pal.SUCCESS}"))
                row = Text()
                row.append(f"{self._keymap.display(action.id):<24}", style=pal.SUCCESS)
                row.append(action.description, style=pal.MUTED)
                yield Static(row)
            # Row keys of the sidebar list. They are chords, not plain letters:
            # `ctrl+d` / `ctrl+p` are what the rest of the TUI already uses for
            # delete / pin, and they never eat typed prose.
            yield Static(Text(f"— {t('tui.help.sidebar')} —", style=f"bold {pal.SUCCESS}"))
            for keys, description in (
                ("↑ ↓", t("tui.help.row.cursor")),
                ("enter", t("tui.help.row.open")),
                ("ctrl+p", t("tui.help.row.pin")),
                ("ctrl+d", t("tui.help.row.delete")),
            ):
                row = Text()
                row.append(f"{keys:<24}", style=pal.SUCCESS)
                row.append(description, style=pal.MUTED)
                yield Static(row)
            # Confirm / cancel keys of every modal (delete confirm included):
            # the resolved chords come from `[keybinds]`, not a hard-coded pair.
            # `session.delete` is skipped here on purpose: it is the *same*
            # chord and the *same* act as the row key above, only also offered
            # inside the picker, so two rows would read as two different things.
            yield Static(Text(f"— {t('tui.group.dialog')} —", style=f"bold {pal.SUCCESS}"))
            for action in ACTIONS:
                if action.scope != "dialog" or action.id == "session.delete":
                    continue
                row = Text()
                row.append(f"{self._keymap.display(action.id):<24}", style=pal.SUCCESS)
                row.append(action.description, style=pal.MUTED)
                yield Static(row)

    def action_dialog_accept(self) -> None:
        self.finish(None)


class FilesScreen(KeymapDialog):
    """``/files`` — a read-only tree so the command is useful, not just a notice."""

    DEFAULT_CSS = """
    FilesScreen { align: center middle; background: $nini-scrim; }
    #files-box {
        width: 74;
        height: auto;
        max-height: 24;
        background: $nini-overlay;
        border: solid $nini-brand;
        padding: 1 2;
    }
    #files-body { height: auto; max-height: 18; }
    """

    def __init__(self, lines: Sequence[str], path: str) -> None:
        super().__init__()
        self._lines = list(lines)
        self._path = path

    def compose(self) -> ComposeResult:
        with VerticalScroll(id="files-box"):
            yield Static(Text(f"文件 / Files · {self._path}", style=f"bold {pal.BRAND}"))
            for line in self._lines or ["(空)"]:
                yield Static(Text(line, style=pal.MUTED))

    def action_dialog_accept(self) -> None:
        self.finish(None)


__all__ = [
    "COMMANDS",
    "help_keys",
    "AgentsScreen",
    "ApprovalBar",
    "CommandPaletteScreen",
    "CompletionPanel",
    "ConfirmScreen",
    "FileCompletePanel",
    "FilesScreen",
    "HelpScreen",
    "HistorySearchScreen",
    "KeymapDialog",
    "ModelsScreen",
    "PaletteCommand",
    "PaletteItem",
    "PromptArea",
    "PromptNotice",
    "ProjectsScreen",
    "RenameScreen",
    "SessionChoice",
    "SessionPanel",
    "SessionSelected",
    "SessionsScreen",
    "SplashScreen",
    "StatusBar",
    "TimelineOptionList",
    "TranscriptView",
    "at_token",
    "command_token",
    "fuzzy_score",
]


# --------------------------------------------------------------------- splash
class SplashScreen(Screen):
    """The cold-start entry overlay (``docs/brand/MOTION.md``).

    It paints the brand mark + wordmark + one indigo scan line for at most
    ``total_ms`` (1400 ms by default, ``[appearance] splash_ms`` /
    ``NINI_SPLASH_MS``, 0–5000) **while** bootstrap runs underneath.  It owns
    no focus: the app's key handler skips it on the first key and inserts that
    key into the prompt, and a click anywhere skips it too.  ``NINI_SPLASH=0``
    / ``splash_ms = 0`` / screenshot mode / the test harness never push it.
    """

    DEFAULT_CSS = """
    SplashScreen {
        background: $nini-ink;
        align: center middle;
    }
    #splash-frame {
        width: auto;
        height: auto;
        text-align: center;
    }
    """

    def __init__(
        self,
        *,
        reduced: bool = False,
        truecolor: bool = True,
        theme: str = "dark",
        clock: Any | None = None,
        auto: bool = True,
        total_ms: int | None = None,
    ) -> None:
        super().__init__()
        self.reduced = reduced
        self.truecolor = truecolor
        self.theme = theme
        #: Configured entry length (``None`` → :data:`splash.DEFAULT_SPLASH_MS`).
        self.total_ms = total_ms
        self._clock = clock or time.monotonic
        self._auto = auto
        self._started = 0.0
        self._elapsed_ms = 0.0
        self._rendered: list[Text] = []
        self._timer: Any | None = None
        self._deadline: Any | None = None
        self.frames = 0
        """How many frames this overlay painted (tests assert it is bounded)."""

    def compose(self) -> ComposeResult:
        yield Static(Text(""), id="splash-frame")

    def on_mount(self) -> None:
        self._started = self._clock()
        self._paint(0.0)
        if self._auto:
            interval = splash.FRAME_MS / 1000
            self._timer = self.set_interval(interval, self._tick)
            # One-shot deadline: the interval may skip frames on a busy loop,
            # but the overlay never outlives its configured budget — and it
            # never extends the start either (the UI is live underneath).
            self._deadline = self.set_timer(
                splash.splash_total_ms(reduced=self.reduced, total_ms=self.total_ms) / 1000,
                self._finish,
            )

    @property
    def elapsed_ms(self) -> float:
        """Milliseconds since the overlay mounted (or the driven fake clock)."""

        return max(0.0, (self._clock() - self._started) * 1000.0)

    @property
    def frame_lines(self) -> list[Text]:
        """The frame currently painted (tests inspect the mark / wordmark rows)."""

        return self._rendered

    def _paint(self, elapsed: float) -> None:
        frame = splash.render_splash(
            elapsed,
            theme=self.theme,
            truecolor=self.truecolor,
            reduced=self.reduced,
            total_ms=self.total_ms,
        )
        self._rendered = frame
        self._elapsed_ms = max(0.0, float(elapsed))
        text = Text()
        for index, line in enumerate(frame):
            if index:
                text.append("\n")
            text.append(line)
        self.frames += 1
        self.query_one("#splash-frame", Static).update(text)

    def _apply(self, elapsed_ms: float) -> bool:
        """Paint ``elapsed_ms``; at the boundary stop and hand back to the app.

        Public-ish so tests can drive the exact entry boundary with ``advance``
        instead of sleeping: the production interval and the test both go
        through this one function.
        """

        if not splash.splash_visible(elapsed_ms, reduced=self.reduced, total_ms=self.total_ms):
            self._finish()
            return False
        self._paint(elapsed_ms)
        return True

    def advance(self, elapsed_ms: float) -> bool:
        """Test hook: apply one frame at ``elapsed_ms`` (no wall clock involved)."""

        return self._apply(elapsed_ms)

    def _tick(self) -> None:
        self._apply(self.elapsed_ms)

    def _stop(self) -> None:
        timer, self._timer = self._timer, None
        deadline, self._deadline = self._deadline, None
        for handle in (timer, deadline):
            if handle is not None:
                try:
                    handle.stop()
                except Exception:  # noqa: BLE001 — already stopped
                    pass

    def _finish(self) -> None:
        self._stop()
        finish = getattr(self.app, "finish_splash", None)
        if callable(finish):
            finish()

    def on_unmount(self) -> None:
        self._stop()

    def on_click(self, event: Any = None) -> None:
        self.skip()

    def skip(self) -> None:
        self._stop()
        finish = getattr(self.app, "finish_splash", None)
        if callable(finish):
            finish()
