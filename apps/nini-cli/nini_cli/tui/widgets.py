"""Textual widgets for the Nini TUI.

The transcript is a :class:`~textual.scroll_view.ScrollView`: it owns the line
cache and only materialises the lines the compositor asks for, so a 1000-message
session costs the same as a 10-message one.
"""

from __future__ import annotations

from bisect import bisect_right
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from rich.console import Console
from rich.text import Text
from textual.app import ComposeResult
from textual.binding import Binding
from textual.containers import Vertical, VerticalScroll
from textual.geometry import Size
from textual.message import Message
from textual.screen import ModalScreen
from textual.scroll_view import ScrollView
from textual.strip import Strip
from textual.widgets import Input, OptionList, Static, TextArea
from textual.widgets.option_list import Option

from nini_cli.i18n import t
from nini_cli.tui import palette as pal
from nini_cli.tui.keymap import ACTIONS, Keymap
from nini_cli.tui.models import MessageData, PermissionEntry, SessionData
from nini_cli.tui.render import (
    arg_summary,
    compact,
    empty_transcript,
    relative_time,
    render_message,
    render_policy_summary,
    strip_background,
    truncate_cells,
)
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
        color: $nini-text;
        padding: 0 1;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="status")
        self._plain = ""
        self._left = Text()
        self._right = Text()
        self._state: dict[str, Any] = {}

    def update_view(
        self,
        *,
        workspace: str,
        model: str,
        connection: str,
        seq: int,
        detail: str = "",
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
        left.append(workspace or "(no workspace)", style=pal.DIM)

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

    def _paint(self) -> None:
        left = self._state.get("left")
        right = self._state.get("right")
        if left is None or right is None:
            return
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


# -------------------------------------------------------------------- sidebar
class SessionSelected(Message):
    def __init__(self, session_id: str) -> None:
        super().__init__()
        self.session_id = session_id


@dataclass
class _Row:
    """One two-line sidebar entry."""

    id: str
    title: str
    meta: str
    status: str
    active: bool


class SessionList(ScrollView):
    """Two-line rows: title over ``time · count``, painted straight to Strips."""

    can_focus = True

    DEFAULT_CSS = """
    SessionList {
        height: 1fr;
        background: $nini-ink;
        padding: 0;
        scrollbar-color: $nini-edge;
        scrollbar-color-hover: $nini-edge-hover;
        scrollbar-color-active: $nini-edge-active;
        scrollbar-background: $nini-ink;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="session-list")
        self._rows: list[_Row] = []
        self._row_console = Console(width=40, color_system="truecolor", force_terminal=False)

    # -- data ------------------------------------------------------------
    def set_rows(self, rows: list[_Row]) -> None:
        self._rows = rows
        self._sync_size()
        self.refresh()

    def _sync_size(self) -> None:
        self.virtual_size = Size(max(1, self.size.width), len(self._rows) * 2)

    def on_resize(self) -> None:
        self._sync_size()

    # -- painting --------------------------------------------------------
    @staticmethod
    def _tint(style: str, background: str | None) -> str:
        return f"{style} on {background}" if background else style

    def _dot(self, row: _Row) -> tuple[str, str]:
        if row.status in {"error", "failed"}:
            return "●", pal.ERR
        if row.status in {"running", "pending"}:
            return "●", pal.BRAND
        return "·", pal.FAINT

    def _row_line(self, row: _Row, sub: int, width: int) -> Strip:
        background = pal.SELECT if row.active else None
        text = Text()
        text.append(
            "  ",
            style=self._tint("", pal.BRAND)
            if row.active
            else (background and f"on {background}") or "",
        )
        if sub == 0:
            mark, colour = self._dot(row)
            text.append(f"{mark} ", style=self._tint(colour, background))
            limit = max(4, width - 5)
            title = truncate_cells(row.title, limit)
            style = self._tint(f"bold {pal.TEXT}" if row.active else pal.DIM, background)
            text.append(title, style=style)
        else:
            text.append("  ", style=background and f"on {background}" or "")
            text.append(
                truncate_cells(row.meta, max(4, width - 5)), style=self._tint(pal.FAINT, background)
            )
        if background and text.cell_len < width:
            text.append(" " * (width - text.cell_len), style=f"on {background}")
        strip = Strip(list(text.render(self._row_console))).adjust_cell_length(width)
        return strip_background(strip)

    def render_line(self, y: int) -> Strip:
        width = self.size.width
        if width <= 0:
            return strip_background(Strip.blank(1))
        index, sub = divmod(y, 2)
        if index >= len(self._rows):
            return strip_background(Strip.blank(width))
        return self._row_line(self._rows[index], sub, width)

    def on_click(self, event: Any) -> None:
        y = int(event.y + self.scroll_offset.y)
        index = y // 2
        if 0 <= index < len(self._rows):
            event.stop()
            self.post_message(SessionSelected(self._rows[index].id))


class SessionPanel(Vertical):
    """Session ledger: current item tinted, 2-cell indigo bar, no wrapping."""

    DEFAULT_CSS = """
    SessionPanel {
        width: 34;
        border-right: solid $nini-rule;
        padding: 0 1;
        background: $nini-ink;
    }
    .panel-title { height: 1; color: $nini-faint; margin-bottom: 1; }
    #session-list { height: 1fr; background: $nini-ink; border: none; padding: 0; }
    #session-footer { height: 1; color: $nini-faint; }
    """

    def __init__(self) -> None:
        super().__init__(id="sidebar")
        self._titles: list[str] = []
        self._clients_text = ""

    def compose(self) -> ComposeResult:
        yield Static(t("tui.sidebar.title"), classes="panel-title")
        yield SessionList()
        yield Static("", id="session-footer")

    def update_view(self, store: TuiStore, clients: int) -> None:
        rows: list[_Row] = []
        self._titles = []
        for sid in store.session_order:
            session = store.sessions.get(sid)
            if session is None:
                continue
            count = len(store.messages.get(sid, []))
            meta = " · ".join(
                part
                for part in (
                    relative_time(session.updated_at),
                    t("tui.session.count", count=count) if count else "",
                )
                if part
            )
            rows.append(
                _Row(
                    id=session.id,
                    title=session.title or t("tui.newSession"),
                    meta=meta,
                    status=session.status or "idle",
                    active=session.id == store.active_session,
                )
            )
            self._titles.append(truncate_cells(session.title or t("tui.newSession"), 26))
        self.query_one(SessionList).set_rows(rows)
        footer = self.query_one("#session-footer", Static)
        remote = max(0, clients - 1)
        label = t("tui.clients", clients=clients)
        if remote:
            label += t("tui.clients.remote", remote=remote)
        self._clients_text = label
        footer.update(Text(label, style=pal.FAINT))

    @property
    def titles(self) -> list[str]:
        return list(self._titles)

    @property
    def clients_text(self) -> str:
        return self._clients_text


# ----------------------------------------------------------------- transcript
@dataclass
class _Block:
    message_id: str
    height: int | None = None
    lines: list[Strip] | None = None
    cards: list[tuple[str, int, int]] = field(default_factory=list)
    #: "message" | "policy" | "empty" — a policy block is one folded summary row
    #: for the turn that owns it, updated in place when the count grows.
    kind: str = "message"
    turn: str = ""


EMPTY_BLOCK_ID = "__empty__"
"""Pseudo message id for the "no messages yet" block (never sent to the service)."""
POLICY_BLOCK_PREFIX = "policy:"
"""Pseudo message id prefix for a turn's folded policy summary."""


class TranscriptView(ScrollView):
    """Virtualised message flow (only visible lines are rendered)."""

    can_focus = True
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
        scrollbar-color: $nini-edge;
        scrollbar-color-hover: $nini-edge-hover;
        scrollbar-color-active: $nini-edge-active;
        scrollbar-background: $nini-ink;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="transcript")
        self.store: TuiStore | None = None
        self._blocks: list[_Block] = []
        self._by_id: dict[str, _Block] = {}
        self._starts: list[int] = []
        self._rich_console = Console(width=80, color_system="truecolor", force_terminal=False)
        self._rich_width = 0
        self._total = 0
        self._follow = True

    # -- data ------------------------------------------------------------
    def attach_store(self, store: TuiStore) -> None:
        self.store = store

    def refresh_content(
        self,
        touched: Iterable[str] | None = None,
        *,
        structural: bool = False,
        force: bool = False,
        policy: bool = False,
    ) -> None:
        if self.store is None:
            return
        messages = self.store.active_messages()
        layout = self._layout(messages)
        ids = [
            POLICY_BLOCK_PREFIX + turn if kind == "policy" else ident
            for kind, ident, turn in layout
        ]
        if force or structural or ids != [block.message_id for block in self._blocks]:
            self._rebuild(layout)
        elif policy:
            # Fold-in-place: the summary block re-renders with the new count and
            # no line is appended, so the transcript does not grow per event.
            for block in self._blocks:
                if block.kind == "policy":
                    block.lines = None
                    block.height = None
        else:
            for message_id in touched or ():
                block = self._by_id.get(message_id)
                if block is not None:
                    block.lines = None
                    block.height = None
        self._measure()
        self.refresh()

    def _layout(self, messages: Sequence[MessageData]) -> list[tuple[str, str, str]]:
        """Order blocks: messages, with each turn's policy row after its reply.

        ``(kind, id, turn)``; a policy block sits after the turn's *last
        assistant* message (falling back to the turn's last message), never
        between the user prompt and the answer.
        """

        assert self.store is not None
        session = self.store.active_session or ""
        groups = {
            turn: self.store.policy_groups(session, turn)
            for turn in self.store.policy_turns(session)
        }
        groups = {turn: rows for turn, rows in groups.items() if rows}
        if not messages:
            return [("empty", EMPTY_BLOCK_ID, "")]

        last_assistant: dict[str, int] = {}
        last_index: dict[str, int] = {}
        current = ""
        for index, message in enumerate(messages):
            if message.role == "user":
                current = message.id
            if not current:
                continue
            last_index[current] = index
            if message.role == "assistant":
                last_assistant[current] = index

        insert_after: dict[int, list[str]] = {}
        placed: set[str] = set()
        for turn in groups:
            if turn not in last_index:
                continue
            anchor = last_assistant.get(turn, last_index[turn])
            insert_after.setdefault(anchor, []).append(turn)
            placed.add(turn)

        layout: list[tuple[str, str, str]] = []
        for index, message in enumerate(messages):
            layout.append(("message", message.id, ""))
            for turn in insert_after.get(index, []):
                layout.append(("policy", turn, turn))
        # A policy bucket without a matching message (turn key missing from the
        # loaded page) still shows, at the end, instead of being dropped.
        for turn in groups:
            if turn not in placed:
                layout.append(("policy", turn, turn))
        return layout

    def _rebuild(self, layout: Sequence[tuple[str, str, str]]) -> None:
        blocks: list[_Block] = []
        by_id: dict[str, _Block] = {}
        for kind, ident, turn in layout:
            key = POLICY_BLOCK_PREFIX + turn if kind == "policy" else ident
            block = self._by_id.get(key) or _Block(key, kind=kind, turn=turn)
            block.kind = kind
            block.turn = turn
            block.lines = None
            block.height = None
            blocks.append(block)
            by_id[key] = block
        self._blocks = blocks
        self._by_id = by_id

    def _width(self) -> int:
        # The scrollbar is painted over the widget's right edge; wrapping into
        # it would clip the last two cells of every line (timestamps vanished).
        width = self.size.width
        if self.show_vertical_scrollbar:
            width -= self.scrollbar_size_vertical
        return max(10, width)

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
        if block.kind == "empty":
            block.cards = []
            width = self._width()
            return empty_transcript(width=width, console=self._ensure_console(width))
        if block.kind == "policy":
            block.cards = []
            width = self._width()
            session = self.store.active_session or ""
            return render_policy_summary(
                self.store.policy_groups(session, block.turn),
                self._ensure_console(width),
                width,
            )
        message = self.store.message_by_id.get(block.message_id)
        if message is None:
            block.cards = []
            return []
        width = self._width()
        console = self._ensure_console(width)
        lines, cards = render_message(message, self.store.parts_of(message), width, console)
        block.cards = cards
        return lines

    def _block_lines(self, block: _Block) -> list[Strip]:
        if block.lines is None:
            block.lines = self._render(block)
            block.height = len(block.lines)
        return block.lines

    def _measure(self) -> None:
        """Compute heights only; strips are built when a line is actually shown."""

        if self.size.width <= 0:
            # Not laid out yet. Measuring here would wrap every block at the
            # 10-column fallback and then throw the work away on the first
            # resize; leave heights pending until the real width is known.
            self._starts = [0 for _ in self._blocks]
            self._total = 0
            self.virtual_size = Size(0, 0)
            return

        starts: list[int] = []
        total = 0
        for block in self._blocks:
            starts.append(total)
            if block.height is None:
                # Render once for an exact wrap height, then drop the strips: a
                # 1000-message session keeps 1000 ints, not 3000 Strip objects.
                block.height = len(self._render(block))
                block.lines = None
            total += block.height
        self._starts = starts
        self._total = total
        self.virtual_size = Size(self._width(), max(total, 0))
        if self._follow:
            self.scroll_end(animate=False)

    # -- rendering -------------------------------------------------------
    def _block_at(self, line: int) -> tuple[_Block, int] | None:
        if not self._blocks or self._total <= 0:
            return None
        index = bisect_right(self._starts, line) - 1
        if index < 0 or index >= len(self._blocks):
            return None
        return self._blocks[index], line - self._starts[index]

    def render_line(self, y: int) -> Strip:
        width = self.size.width
        found = self._block_at(y)
        if found is None:
            return strip_background(Strip.blank(width))
        block, local = found
        lines = self._block_lines(block)
        if 0 <= local < len(lines):
            return strip_background(lines[local].adjust_cell_length(width))
        return strip_background(Strip.blank(width))

    def on_resize(self) -> None:
        # Width changed: every cached wrap (and height) is stale.
        for block in self._blocks:
            block.lines = None
            block.height = None
        self._measure()
        self.refresh()

    def on_scroll(self) -> None:
        bottom = max(0, self.virtual_size.height - self.size.height - 1)
        self._follow = self.scroll_offset.y >= bottom

    def on_click(self, event: Any) -> None:
        y = int(event.y + self.scroll_offset.y)
        found = self._block_at(y)
        if found is None or self.store is None:
            return
        block, local = found
        for part_id, start, end in block.cards:
            if start <= local < end:
                change = self.store.toggle_part(part_id)
                if change.touched_messages:
                    self.refresh_content(change.touched_messages)
                return

    def action_toggle_selected(self) -> None:
        if self.store is not None:
            change = self.store.toggle_last_card()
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

    def page_down(self) -> None:
        self.scroll_page_down(animate=False)

    def half_page_up(self) -> None:
        self.scroll_relative(y=-(max(1, self.size.height) // 2), animate=False)
        self._follow = False

    def half_page_down(self) -> None:
        self.scroll_relative(y=max(1, self.size.height) // 2, animate=False)

    def go_top(self) -> None:
        self.scroll_home(animate=False)
        self._follow = False

    def go_bottom(self) -> None:
        self.scroll_end(animate=False)
        self._follow = True

    # -- test / inspection helpers --------------------------------------
    def visible_text(self, lines: int = 24) -> str:
        height = max(1, min(lines, self.size.height or lines))
        out = []
        base = int(self.scroll_offset.y)
        for offset in range(height):
            strip = self.render_line(base + offset)
            if strip.text:
                out.append(strip.text)
        return "\n".join(out)

    @property
    def total_lines(self) -> int:
        return self._total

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
        background: $nini-panel;
        color: $nini-text;
        border-left: solid $nini-warn;
        padding: 0 1;
        display: none;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="approval")
        self.entry: PermissionEntry | None = None
        self._plain = ""

    def show(self, entry: PermissionEntry) -> None:
        self.entry = entry
        title = entry.title or ""
        text = Text()
        text.append(t("tui.approval.title"), style=f"bold {pal.WARN}")
        text.append(entry.tool, style=f"bold {pal.TEXT}")
        summary = arg_summary(entry.payload) or compact(entry.payload, 80)
        if summary:
            text.append(f"  {summary}", style=pal.DIM)
        if title and title != entry.tool:
            text.append(f"  · {compact(title, 60)}", style=pal.DIM)
        text.append("\n  " + t("tui.approval.hint"), style=pal.FAINT)
        self._plain = text.plain
        self.update(text)
        self.display = True

    def hide(self) -> None:
        self.entry = None
        self.display = False

    @property
    def plain_text(self) -> str:
        return self._plain

    def action_allow(self) -> None:
        self.app.approve_permission("allow", remember=False)

    def action_deny(self) -> None:
        self.app.approve_permission("deny", remember=False)

    def action_allow_all(self) -> None:
        self.app.approve_permission("allow", remember=True, scope="session")

    def action_allow_turn(self) -> None:
        self.app.approve_permission("allow", scope="turn")


# ---------------------------------------------------------------- prompt area
class PromptArea(TextArea):
    """Multi-line prompt; every key decision comes from :class:`Keymap`."""

    DEFAULT_CSS = """
    PromptArea {
        height: 3;
        max-height: 8;
        border: solid $nini-rule;
        background: $nini-panel;
        color: $nini-text;
        padding: 0 1;
    }
    PromptArea:focus { border: solid $nini-brand; }
    """

    def __init__(self) -> None:
        super().__init__(
            "",
            placeholder=t("tui.prompt.placeholder"),
            id="prompt",
            show_line_numbers=False,
            soft_wrap=True,
            compact=True,
        )
        self._opening_palette = False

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
        if action == "help.show":
            return not self.text
        return True

    async def _insert_newline(self) -> None:
        self.insert("\n")

    def action_insert_newline(self) -> None:
        self.insert("\n")

    def on_text_area_changed(self, event: TextArea.Changed) -> None:
        if self._opening_palette:
            return
        if self.text == "/":
            self._opening_palette = True
            try:
                self.clear()
            finally:
                self._opening_palette = False
            self.app.action_command_palette()
            return
        if not self.has_focus:
            return
        # Every change re-evaluates the token: typing `@src/co` narrows the panel
        # (debounced in the app) and deleting back past the `@` closes it.
        self.app.update_file_complete(at_token(self.text))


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
        self.dismiss(result)

    # -- mouse / enter on the option list --------------------------------
    def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
        event.stop()
        self.select(str(event.option.id) if event.option.id is not None else None)


# ------------------------------------------------------------------ palette
@dataclass(frozen=True)
class PaletteCommand:
    name: str
    description: str


COMMANDS: tuple[PaletteCommand, ...] = (
    PaletteCommand("new", "新建会话 / New session"),
    PaletteCommand("sessions", "切换会话 / Switch session"),
    PaletteCommand("model", "查看当前模型 / Model"),
    PaletteCommand("files", "查看工作区文件 / Files"),
    PaletteCommand("terminal", "内嵌终端 / Terminal"),
    PaletteCommand("mcp", "MCP 连接器 / Connectors"),
    PaletteCommand("import", "导入 opencode 历史 / Import"),
    PaletteCommand("clear", "清空输入 / Clear"),
    PaletteCommand("help", "帮助 / Help"),
    PaletteCommand("quit", "退出 / Quit"),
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
        border: tall $nini-brand;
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


class FileCompletePanel(Vertical):
    """`@` completion: up to ten workspace paths, docked just above the prompt.

    Deliberately **not** modal. The prompt keeps focus, so the user can keep
    typing `src/co` and the list narrows under the cursor; ↑↓ move the highlight,
    Tab/Enter insert, Esc hides the panel. Accepting a directory inserts `@dir/`
    and refreshes on the new segment, which is how you drill down.

    Docked (not floating) because the prompt owns the keyboard: a modal would
    swallow the very keystrokes that refine the query.
    """

    DEFAULT_CSS = """
    FileCompletePanel {
        height: auto;
        max-height: 12;
        display: none;
        background: $nini-overlay;
        border: solid $nini-edge;
        padding: 0 1;
    }
    FileCompletePanel.visible { display: block; }
    FileCompletePanel #file-complete-list {
        height: auto;
        max-height: 9;
        background: $nini-overlay;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="file-complete")
        self._items: list[dict[str, Any]] = []
        self._title = ""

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

    def show(self, items: Sequence[dict[str, Any]], query: str) -> None:
        self._items = [item for item in items if item.get("path")][:10]
        self._title = t("tui.fileComplete.title", query=query)
        title = self.query_one("#file-complete-title", Static)
        title.update(Text(self._title, style=f"bold {pal.BRAND}"))
        options = self.query_one("#file-complete-list", OptionList)
        options.clear_options()
        for index, item in enumerate(self._items):
            path = str(item.get("path") or "")
            kind = str(item.get("kind") or "file")
            label = Text()
            if kind == "dir":
                label.append("▤ ", style=pal.BRAND)
                label.append(path + "/", style=f"bold {pal.TEXT}")
                label.append(f"  {t('tui.fileComplete.dirTag')}", style=pal.FAINT)
            else:
                label.append("· ", style=pal.MUTED)
                label.append(path, style=pal.TEXT)
            options.add_option(Option(label, id=str(index)))
        options.highlighted = 0 if self._items else None
        options.can_focus = False
        self.add_class("visible")

    def hide(self) -> None:
        self._items = []
        self.remove_class("visible")

    def highlighted(self) -> dict[str, Any] | None:
        if not self._items:
            return None
        options = self.query_one("#file-complete-list", OptionList)
        index = options.highlighted
        if index is None or not (0 <= index < len(self._items)):
            return None
        return self._items[index]

    def move(self, delta: int) -> None:
        if not self._items:
            return
        options = self.query_one("#file-complete-list", OptionList)
        current = options.highlighted or 0
        options.highlighted = (current + delta) % len(self._items)


class SessionsScreen(KeymapDialog):
    """``<leader>l`` — pick another session, ``ctrl+d`` deletes (with confirm)."""

    allow_delete = True

    DEFAULT_CSS = """
    SessionsScreen { align: center middle; background: $nini-scrim; }
    #sessions-box {
        width: 74;
        height: auto;
        max-height: 22;
        background: $nini-overlay;
        border: tall $nini-brand;
        padding: 1 2;
    }
    #sessions-list { height: auto; max-height: 16; background: $nini-overlay; }
    """

    def __init__(self, sessions: Sequence[SessionData], active: str | None) -> None:
        super().__init__()
        self._sessions = list(sessions)
        self._active = active

    def compose(self) -> ComposeResult:
        with Vertical(id="sessions-box"):
            yield Static(Text("切换会话 / Sessions", style=f"bold {pal.BRAND}"))
            yield OptionList(id="sessions-list")
            hint = Text()
            hint.append("enter 打开   ", style=pal.MUTED)
            hint.append("ctrl+d 删除   ", style=pal.MUTED)
            hint.append("esc 关闭", style=pal.MUTED)
            yield Static(hint)

    def on_dialog_mount(self) -> None:
        options = self.query_one("#sessions-list", OptionList)
        for index, session in enumerate(self._sessions):
            label = Text()
            mark = "●" if session.id == self._active else "○"
            label.append(f"{mark} ", style=pal.SUCCESS if session.id == self._active else pal.MUTED)
            label.append(session.short_title, style="bold" if session.id == self._active else "")
            label.append(f"  {session.id[:10]} · {session.status}", style=pal.MUTED)
            options.add_option(Option(label, id=session.id))
            if session.id == self._active:
                options.highlighted = index
        options.focus()

    def select(self, option_id: str | None) -> None:
        if option_id:
            self.finish(SessionChoice("switch", option_id))
        else:
            self.finish(None)

    def action_dialog_delete(self) -> None:
        options = self.primary_list()
        if options is None or options.highlighted is None:
            return
        option = options.get_option_at_index(options.highlighted)
        if option.id is not None:
            self.finish(SessionChoice("delete", str(option.id)))


@dataclass(frozen=True)
class SessionChoice:
    """What the session dialog asked the app to do."""

    action: str  # "switch" | "delete"
    session_id: str


class ConfirmScreen(KeymapDialog):
    """A tiny yes/no dialog used by ``session.delete``."""

    DEFAULT_CSS = """
    ConfirmScreen { align: center middle; background: $nini-scrim; }
    #confirm-box {
        width: 60;
        height: auto;
        background: $nini-overlay;
        border: tall $nini-confirm;
        padding: 1 2;
    }
    #confirm-list { height: auto; max-height: 6; }
    """

    def __init__(self, question: str, *, confirm_label: str = "删除") -> None:
        super().__init__()
        self._question = question
        self._confirm_label = confirm_label

    def compose(self) -> ComposeResult:
        with Vertical(id="confirm-box"):
            yield Static(Text(self._question, style=f"bold {pal.WARN}"))
            yield OptionList(id="confirm-list")

    def on_dialog_mount(self) -> None:
        options = self.query_one("#confirm-list", OptionList)
        options.add_option(Option(f"是，{self._confirm_label}", id="yes"))
        options.add_option(Option("否", id="no"))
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
        border: tall $nini-brand;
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
        border: tall $nini-brand;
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
        border: tall $nini-brand;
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


HELP_KEYS: tuple[tuple[str, str], ...] = tuple(
    (action.default, action.description) for action in ACTIONS
)


class HelpScreen(KeymapDialog):
    """``?`` — every action with its *resolved* chord."""

    DEFAULT_CSS = """
    HelpScreen { align: center middle; background: $nini-scrim; }
    #help-box {
        width: 78;
        height: auto;
        max-height: 30;
        background: $nini-overlay;
        border: tall $nini-brand;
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
        border: tall $nini-brand;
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
    "HELP_KEYS",
    "AgentsScreen",
    "ApprovalBar",
    "CommandPaletteScreen",
    "ConfirmScreen",
    "FileCompletePanel",
    "FilesScreen",
    "HelpScreen",
    "KeymapDialog",
    "ModelsScreen",
    "PaletteCommand",
    "PaletteItem",
    "PromptArea",
    "RenameScreen",
    "SessionChoice",
    "SessionPanel",
    "SessionSelected",
    "SessionsScreen",
    "StatusBar",
    "TranscriptView",
    "at_token",
    "fuzzy_score",
]
