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

from nini_cli.tui.models import MessageData, PermissionEntry, SessionData
from nini_cli.tui.render import (
    BRAND,
    DANGER,
    MUTED,
    SUCCESS,
    WARN,
    arg_summary,
    compact,
    render_message,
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


# --------------------------------------------------------------------- status
class StatusBar(Static):
    """Top bar: brand, workspace, model, connection dot and the event cursor."""

    DEFAULT_CSS = """
    StatusBar {
        height: 1;
        background: #12121A;
        color: #8C8FA3;
        padding: 0 1;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="status")
        self._plain = ""

    def update_view(
        self,
        *,
        workspace: str,
        model: str,
        connection: str,
        seq: int,
        detail: str = "",
    ) -> None:
        colors = {
            "connected": SUCCESS,
            "connecting": WARN,
            "reconnecting": DANGER,
            "disconnected": DANGER,
        }
        marks = {"connected": "●", "connecting": "◌", "reconnecting": "◐", "disconnected": "○"}
        labels = {
            "connected": "已连接",
            "connecting": "连接中",
            "reconnecting": "重连中",
            "disconnected": "未连接",
        }
        text = Text()
        text.append("Nini", style=f"bold {BRAND}")
        text.append("  ·  ", style=MUTED)
        text.append(workspace or "(no workspace)", style=MUTED)
        text.append("  ·  ", style=MUTED)
        text.append(model, style=f"{MUTED}")
        text.append("  ·  ", style=MUTED)
        colour = colors.get(connection, MUTED)
        text.append(marks.get(connection, "◌"), style=colour)
        text.append(" " + labels.get(connection, connection), style=colour)
        if detail and connection != "connected":
            text.append(f" ({compact(detail, 48)})", style=MUTED)
        text.append(f"  ·  seq {seq}", style=MUTED)
        self._plain = text.plain
        self.update(text)

    @property
    def plain_text(self) -> str:
        return self._plain


# -------------------------------------------------------------------- sidebar
class SessionSelected(Message):
    def __init__(self, session_id: str) -> None:
        super().__init__()
        self.session_id = session_id


class SessionPanel(Vertical):
    """Session list, current one highlighted, client count at the bottom."""

    DEFAULT_CSS = """
    SessionPanel {
        width: 28;
        border-right: solid #262636;
        padding: 0 1;
        background: #0B0B10;
    }
    #session-list { height: 1fr; background: #0B0B10; }
    #session-footer { height: 1; color: #8C8FA3; }
    """

    def __init__(self) -> None:
        super().__init__(id="sidebar")
        self._titles: list[str] = []
        self._clients_text = ""

    def compose(self) -> ComposeResult:
        yield Static("SESSIONS", classes="panel-title")
        yield OptionList(id="session-list")
        yield Static("", id="session-footer")

    def update_view(self, store: TuiStore, clients: int) -> None:
        sessions = [
            store.sessions[sid] for sid in store.session_order if sid in store.sessions
        ]
        options = self.query_one("#session-list", OptionList)
        options.clear_options()
        self._titles = []
        active_index = 0
        for index, session in enumerate(sessions):
            label = Text()
            active = session.id == store.active_session
            colour = {"running": WARN, "error": DANGER}.get(
                session.status, SUCCESS if active else MUTED
            )
            label.append("● ", style=colour)
            label.append(session.short_title, style=f"bold {BRAND}" if active else "")
            stamp = session.updated_at[11:16] if len(session.updated_at) >= 16 else ""
            if stamp:
                label.append(f"  {stamp}", style=MUTED)
            options.add_option(Option(label, id=session.id))
            self._titles.append(session.short_title)
            if active:
                active_index = index
        if sessions:
            options.highlighted = active_index
        footer = self.query_one("#session-footer", Static)
        remote = max(0, clients - 1)
        label = f"⌁ {clients} 客户端"
        if remote:
            label += f"（远程 {remote}）"
        self._clients_text = label
        footer.update(Text(label, style=MUTED))

    @property
    def titles(self) -> list[str]:
        return list(self._titles)

    @property
    def clients_text(self) -> str:
        return self._clients_text

    def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
        if event.option_list.id == "session-list" and event.option.id:
            self.post_message(SessionSelected(str(event.option.id)))


# ----------------------------------------------------------------- transcript
@dataclass
class _Block:
    message_id: str
    height: int | None = None
    lines: list[Strip] | None = None
    cards: list[tuple[str, int, int]] = field(default_factory=list)


class TranscriptView(ScrollView):
    """Virtualised message flow (only visible lines are rendered)."""

    can_focus = True
    BINDINGS = [
        Binding("enter", "toggle_selected", "Toggle card", show=False),
        Binding("space", "toggle_selected", "Toggle card", show=False),
    ]

    DEFAULT_CSS = """
    TranscriptView { height: 1fr; background: #0B0B10; padding: 0 1; }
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
    ) -> None:
        if self.store is None:
            return
        messages = self.store.active_messages()
        ids = [message.id for message in messages]
        if force or structural or ids != [block.message_id for block in self._blocks]:
            self._rebuild(messages)
        else:
            for message_id in touched or ():
                block = self._by_id.get(message_id)
                if block is not None:
                    block.lines = None
                    block.height = None
        self._measure()
        self.refresh()

    def _rebuild(self, messages: Sequence[MessageData]) -> None:
        blocks: list[_Block] = []
        by_id: dict[str, _Block] = {}
        for message in messages:
            block = self._by_id.get(message.id) or _Block(message.id)
            block.lines = None
            block.height = None
            blocks.append(block)
            by_id[message.id] = block
        self._blocks = blocks
        self._by_id = by_id

    def _width(self) -> int:
        return max(10, self.size.width)

    def _ensure_console(self, width: int) -> Console:
        if width != self._rich_width:
            self._rich_console = Console(
                width=width, color_system="truecolor", force_terminal=False, legacy_windows=False
            )
            self._rich_width = width
        return self._rich_console

    def _render(self, block: _Block) -> list[Strip]:
        if self.store is None:
            return []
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
            return Strip.blank(width)
        block, local = found
        lines = self._block_lines(block)
        if 0 <= local < len(lines):
            return lines[local].adjust_cell_length(width)
        return Strip.blank(width)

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
        Binding("y", "allow", "允许"),
        Binding("n", "deny", "拒绝"),
        Binding("a", "allow_all", "本会话允许"),
    ]

    DEFAULT_CSS = """
    ApprovalBar {
        height: auto;
        background: #1F1A0F;
        color: #E8C46A;
        border: solid #E8C46A;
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
        text.append("⚠ 需要审批  ", style=f"bold {WARN}")
        text.append(entry.tool, style=f"bold {BRAND}")
        summary = arg_summary(entry.payload) or compact(entry.payload, 80)
        if summary:
            text.append(f"  {summary}", style=MUTED)
        if title and title != entry.tool:
            text.append(f"  · {compact(title, 60)}", style=MUTED)
        text.append("\n  [y] 允许   [n] 拒绝   [a] 本会话该工具全允许", style=MUTED)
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
        self.app.approve_permission("allow", remember=True)


# ---------------------------------------------------------------- prompt area
class PromptArea(TextArea):
    """Multi-line prompt: Enter sends, Shift+Enter inserts a newline."""

    BINDINGS = [
        Binding("ctrl+j", "insert_newline", "换行", show=False),
    ]

    DEFAULT_CSS = """
    PromptArea {
        height: 3;
        max-height: 8;
        border: solid #5B5BF5;
        background: #12121A;
        padding: 0 1;
    }
    PromptArea:focus { border: solid #5B5BF5; }
    """

    def __init__(self) -> None:
        super().__init__(
            "",
            placeholder="给 Nini 发消息…（/ 打开命令）",
            id="prompt",
            show_line_numbers=False,
            soft_wrap=True,
            compact=True,
        )
        self._opening_palette = False

    async def _on_key(self, event: Any) -> None:
        key = event.key
        if key == "enter":
            event.stop()
            event.prevent_default()
            self.app.action_submit()
            return
        if key in {"shift+enter"}:
            event.stop()
            event.prevent_default()
            self.insert("\n")
            return
        if not self.text and (key == "?" or event.character == "?"):
            event.stop()
            event.prevent_default()
            self.app.action_help()
            return
        await super()._on_key(event)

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


# ------------------------------------------------------------------ palette
@dataclass(frozen=True)
class PaletteCommand:
    name: str
    description: str


COMMANDS: tuple[PaletteCommand, ...] = (
    PaletteCommand("new", "新建会话 / New session"),
    PaletteCommand("sessions", "切换会话 / Switch session"),
    PaletteCommand("files", "查看工作区文件 / Files"),
    PaletteCommand("mcp", "MCP 连接器 / Connectors"),
    PaletteCommand("model", "查看当前模型 / Model"),
    PaletteCommand("import", "导入 opencode 历史 / Import"),
    PaletteCommand("quit", "退出 / Quit"),
)


class CommandPaletteScreen(ModalScreen[str | None]):
    """Fuzzy command palette (Ctrl+K or a leading ``/``)."""

    BINDINGS = [Binding("escape", "cancel", "关闭")]

    DEFAULT_CSS = """
    CommandPaletteScreen {
        align: center middle;
        background: #000000 55%;
    }
    #palette {
        width: 64;
        height: auto;
        max-height: 18;
        background: #12121A;
        border: tall #5B5BF5;
        padding: 1 2;
    }
    #palette-query { height: 1; margin-bottom: 1; }
    #palette-options { height: auto; max-height: 11; background: #12121A; }
    """

    def __init__(self) -> None:
        super().__init__()
        self._shown: list[PaletteCommand] = []

    def compose(self) -> ComposeResult:
        with Vertical(id="palette"):
            yield Input(
                placeholder="输入命令…（/new /sessions /files /mcp /model /import /quit）",
                id="palette-query",
            )
            yield OptionList(id="palette-options")

    def on_mount(self) -> None:
        self._refresh("")
        self.query_one("#palette-query", Input).focus()

    def _refresh(self, query: str) -> None:
        ranked: list[tuple[int, int, PaletteCommand]] = []
        for index, command in enumerate(COMMANDS):
            score = fuzzy_score(query, command.name)
            if score is None:
                continue
            ranked.append((score, index, command))
        ranked.sort(key=lambda item: (item[0], item[1]))
        self._shown = [item[2] for item in ranked]
        options = self.query_one("#palette-options", OptionList)
        options.clear_options()
        for command in self._shown:
            label = Text()
            label.append(f"/{command.name}", style=f"bold {BRAND}")
            label.append(f"   {command.description}", style=MUTED)
            options.add_option(Option(label, id=command.name))
        if self._shown:
            options.highlighted = 0

    def on_input_changed(self, event: Input.Changed) -> None:
        self._refresh(event.value)

    def on_input_submitted(self, event: Input.Submitted) -> None:
        options = self.query_one("#palette-options", OptionList)
        highlighted = options.highlighted
        if highlighted is None:
            if not self._shown:
                self.dismiss(None)
                return
            self.dismiss(self._shown[0].name)
            return
        self.dismiss(self._shown[highlighted].name)

    def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
        self.dismiss(str(event.option.id))

    def action_cancel(self) -> None:
        self.dismiss(None)


class SessionsScreen(ModalScreen[str | None]):
    """``/sessions`` — pick another session without leaving the TUI."""

    BINDINGS = [Binding("escape", "cancel", "关闭")]

    DEFAULT_CSS = """
    SessionsScreen { align: center middle; background: #000000 55%; }
    #sessions-box {
        width: 70;
        height: auto;
        max-height: 22;
        background: #12121A;
        border: tall #5B5BF5;
        padding: 1 2;
    }
    #sessions-list { height: auto; max-height: 16; background: #12121A; }
    """

    def __init__(self, sessions: Sequence[SessionData], active: str | None) -> None:
        super().__init__()
        self._sessions = list(sessions)
        self._active = active

    def compose(self) -> ComposeResult:
        with Vertical(id="sessions-box"):
            yield Static(Text("切换会话 / Sessions", style=f"bold {BRAND}"))
            yield OptionList(id="sessions-list")

    def on_mount(self) -> None:
        options = self.query_one("#sessions-list", OptionList)
        for index, session in enumerate(self._sessions):
            label = Text()
            mark = "●" if session.id == self._active else "○"
            label.append(f"{mark} ", style=SUCCESS if session.id == self._active else MUTED)
            label.append(session.short_title, style="bold" if session.id == self._active else "")
            label.append(f"  {session.id[:10]} · {session.status}", style=MUTED)
            options.add_option(Option(label, id=session.id))
            if session.id == self._active:
                options.highlighted = index
        options.focus()

    def on_option_list_option_selected(self, event: OptionList.OptionSelected) -> None:
        self.dismiss(str(event.option.id))

    def action_cancel(self) -> None:
        self.dismiss(None)


HELP_KEYS: tuple[tuple[str, str], ...] = (
    ("Enter", "发送消息"),
    ("Shift+Enter", "输入换行"),
    ("Ctrl+C", "停止当前回合（输入为空时退出）"),
    ("Ctrl+N", "新建会话"),
    ("Ctrl+K", "命令面板"),
    ("Ctrl+B", "折叠 / 展开侧栏"),
    ("Ctrl+T", "展开 / 折叠最近一张工具卡"),
    ("Esc", "关闭弹窗"),
    ("?", "打开本帮助"),
    ("/", "命令面板"),
)


class HelpScreen(ModalScreen[None]):
    BINDINGS = [Binding("escape", "dismiss", "关闭")]

    DEFAULT_CSS = """
    HelpScreen { align: center middle; background: #000000 55%; }
    #help-box {
        width: 62;
        height: auto;
        background: #12121A;
        border: tall #5B5BF5;
        padding: 1 2;
    }
    """

    def compose(self) -> ComposeResult:
        with VerticalScroll(id="help-box"):
            title = Text("Nini 快捷键 / Keys", style=f"bold {BRAND}")
            yield Static(title)
            for key, description in HELP_KEYS:
                row = Text()
                row.append(f"{key:<14}", style=f"bold {SUCCESS}")
                row.append(description, style=MUTED)
                yield Static(row)

    def action_dismiss(self) -> None:  # type: ignore[override]
        self.dismiss()


class FilesScreen(ModalScreen[None]):
    """``/files`` — a read-only tree so the command is useful, not just a notice."""

    BINDINGS = [Binding("escape", "dismiss", "关闭")]

    DEFAULT_CSS = """
    FilesScreen { align: center middle; background: #000000 55%; }
    #files-box {
        width: 74;
        height: auto;
        max-height: 24;
        background: #12121A;
        border: tall #5B5BF5;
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
            yield Static(Text(f"文件 / Files · {self._path}", style=f"bold {BRAND}"))
            for line in self._lines or ["(空)"]:
                yield Static(Text(line, style=MUTED))

    def action_dismiss(self) -> None:  # type: ignore[override]
        self.dismiss()


__all__ = [
    "COMMANDS",
    "HELP_KEYS",
    "ApprovalBar",
    "CommandPaletteScreen",
    "FilesScreen",
    "HelpScreen",
    "PaletteCommand",
    "PromptArea",
    "SessionPanel",
    "SessionSelected",
    "SessionsScreen",
    "StatusBar",
    "TranscriptView",
    "fuzzy_score",
]
