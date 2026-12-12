"""The TUI half of a decision card (contract §40).

:class:`nini_cli.questions.QuestionCard` owns every rule (what a key means, what
the answer arrays look like); this module only paints it and forwards keys, so
the widget can never disagree with the tests that drive the state machine.

Focus is the part that breaks in a real terminal: the prompt is a ``TextArea``
that eats printable keys, so a digit must never reach it while a card is up.
The card therefore takes focus itself (like :class:`ApprovalBar` does for
``y/n/a/t``) and declares the digits as bindings; only the inline editor takes
focus back, and only while it is open.

``Esc`` cannot be a binding here — it is an **app-level priority** binding that
interrupts the turn — so the app routes it to :meth:`QuestionBar.takes_escape`
first (see ``NiniTUIApp.dispatch``).  Esc collapses the card and sends nothing;
the request stays pending on the service (§7), and the one-line collapsed row is
the way back in.
"""

from __future__ import annotations

from rich.text import Text
from textual.app import ComposeResult
from textual.binding import Binding
from textual.containers import Vertical
from textual.widgets import Input, Static

from nini_cli.i18n import t
from nini_cli.questions import QuestionCard, QuestionEntry
from nini_cli.tui import palette as pal

DIGIT_BINDINGS = [Binding(str(digit), f"pick({digit - 1})", show=False) for digit in range(1, 10)]


class QuestionBar(Vertical):
    """One decision card, docked above the composer like the approval bar."""

    can_focus = True
    BINDINGS = [
        *DIGIT_BINDINGS,
        Binding("0", "custom", show=False),
        Binding("enter", "confirm", show=False),
        Binding("tab", "next_question", show=False),
        Binding("shift+tab", "prev_question", show=False),
        Binding("up", "cursor_up", show=False),
        Binding("down", "cursor_down", show=False),
        Binding("space", "toggle", show=False),
        Binding("q", "reopen", show=False),
    ]

    DEFAULT_CSS = """
    QuestionBar {
        height: auto;
        max-height: 20;
        background: $nini-ink;
        color: $nini-text;
        border: none;
        border-left: solid $nini-brand;
        padding: 0 1;
        display: none;
    }
    QuestionBar.visible { display: block; }
    #question-body { height: auto; background: $nini-ink; }
    #question-input {
        height: 1;
        border: none;
        background: $nini-overlay;
        color: $nini-text;
        padding: 0 0;
    }
    """

    def __init__(self) -> None:
        super().__init__(id="question")
        self.card: QuestionCard | None = None
        self.entry_id: str | None = None
        self.pending_index = 0
        self.pending_total = 1
        self.collapsed = False
        self._plain = ""

    def compose(self) -> ComposeResult:
        yield Static(id="question-body")
        yield Input(id="question-input")

    # ------------------------------------------------------------------ state
    @property
    def body(self) -> Static:
        return self.query_one("#question-body", Static)

    @property
    def editor(self) -> Input:
        return self.query_one("#question-input", Input)

    @property
    def visible_state(self) -> bool:
        return self.has_class("visible")

    @property
    def plain_text(self) -> str:
        return self._plain

    def show(self, entry: QuestionEntry, *, index: int = 0, total: int = 1) -> None:
        """(Re)build the card for ``entry`` — a new request resets the selection."""

        if self.entry_id != entry.id:
            self.card = QuestionCard(entry.request)
            self.entry_id = entry.id
            self.collapsed = False
        self.pending_index, self.pending_total = index, total
        if self.card is not None:
            self.card.pending_index = index
            self.card.pending_total = total
        self.add_class("visible")
        self.repaint()

    def forget(self) -> None:
        """No pending card: hide, release focus and drop the edit state."""

        self.card = None
        self.entry_id = None
        self.collapsed = False
        self._plain = ""
        self._close_editor()
        self.remove_class("visible")
        self.body.update("")

    # -------------------------------------------------------------- rendering
    def repaint(self) -> None:
        if self.card is None:
            return
        if self.collapsed:
            self.update_plain(
                t("cli.question.collapsed", count=max(self.pending_total, 1), key="Enter"),
                style=pal.WARN,
            )
            return
        text = self._text()
        self._plain = text.plain
        self.body.update(text)
        self._sync_editor()

    def _text(self) -> Text:
        card = self.card
        assert card is not None
        text = Text()
        counter = (
            f"  ({self.pending_index + 1}/{self.pending_total})" if self.pending_total > 1 else ""
        )
        header = card.current["header"] or t("cli.question.untitled")
        text.append(f"? {header}", style=f"bold {pal.WARN}")
        if counter:
            text.append(counter, style=pal.DIM)
        if card.count > 1:
            text.append(f"  [{card.index + 1}/{card.count}]", style=pal.FAINT)
        text.append("\n")
        if card.stage == "summary":
            text.append(t("cli.question.summary"), style=f"bold {pal.TEXT}")
            for number, head, answer in card.summary():
                row = t(
                    "cli.question.summaryRow",
                    number=number + 1,
                    header=head,
                    answer=answer,
                )
                text.append("\n" + row, style=pal.TEXT)
            text.append("\n  " + t("cli.question.summaryHint"), style=pal.FAINT)
            return text
        if card.current["question"]:
            text.append("  " + card.current["question"], style=pal.TEXT)
            text.append("\n")
        for row in card.rows():
            mark = "[x] " if row.selected else "[ ] " if card.multiple else ""
            text.append(f"  {row.number}) ", style=pal.DIM)
            if row.selected:
                text.append(mark, style=pal.BRAND)
            elif card.multiple:
                text.append(mark, style=pal.DIM)
            text.append(row.label, style=pal.BRAND if row.selected else pal.TEXT)
            if row.description:
                text.append(f" — {row.description}", style=pal.DIM)
            text.append("\n")
        hint = "cli.question.hint.multi" if card.multiple else "cli.question.hint.single"
        text.append("  " + t(hint), style=pal.FAINT)
        return text

    def update_plain(self, text: str, *, style: str | None = None) -> None:
        self._plain = text
        self.body.update(text)
        self.body.styles.color = style or pal.TEXT

    def _sync_editor(self) -> None:
        assert self.card is not None
        open_editor = self.card.stage == "editor" and not self.collapsed
        editor = self.editor
        if editor.display is open_editor:
            if open_editor and not editor.has_focus:
                editor.focus()
            return
        editor.display = open_editor
        if open_editor:
            editor.value = ""
            editor.focus()
        elif editor.has_focus:
            self.focus()

    def _close_editor(self) -> None:
        editor = self.editor
        editor.value = ""
        if editor.display:
            editor.display = False
        if editor.has_focus and self.visible_state:
            self.focus()

    # ------------------------------------------------------------------ keys
    def _act(self, action: str) -> None:
        if action == "redraw":
            self.repaint()
        elif action == "submit" and self.card is not None:
            answers = self.card.submitted()
            self.app.submit_question(answers)  # type: ignore[attr-defined]
        elif action == "cancel":
            self.collapse()
        elif action == "editor":
            self.repaint()

    def _press(self, key: str) -> None:
        """Every key goes through the state machine, so stages stay in one place."""

        if self.card is None or self.collapsed:
            return
        self._act(self.card.press(key))

    def action_pick(self, position: str) -> None:
        self._press(str(int(position) + 1))

    def action_custom(self) -> None:
        if self.card is None or self.collapsed:
            return
        self._act(self.card.open_editor() if self.card.custom_key == "0" else "none")

    def action_confirm(self) -> None:
        if self.card is None:
            return
        if self.collapsed:
            self.reopen()
            return
        self._press("enter")

    def action_reopen(self) -> None:
        self.reopen()

    def action_next_question(self) -> None:
        self._press("tab")

    def action_prev_question(self) -> None:
        self._press("shift+tab")

    def action_cursor_up(self) -> None:
        self._press("up")

    def action_cursor_down(self) -> None:
        self._press("down")

    def action_toggle(self) -> None:
        self._press("space")

    def on_input_submitted(self, event: Input.Submitted) -> None:
        if self.card is None or self.card.stage != "editor":
            return
        event.stop()
        self._act(self.card.commit_custom(event.value))

    def collapse(self) -> None:
        """Esc: hide the options, keep the request pending, offer the way back."""

        if self.card is None:
            return
        self.collapsed = True
        self._close_editor()
        self.repaint()

    def reopen(self) -> None:
        if self.card is None:
            return
        self.collapsed = False
        self.repaint()
        self.focus()

    def takes_escape(self) -> bool:
        """Whether Esc belongs to this card (it must not abort the turn).

        Only while the options are on screen: once collapsed, the next Esc is the
        normal "interrupt the turn" — that is the way out of a card that stays
        pending on the service (§7 leaves it pending; §5's abort closes it).
        """

        return (
            self.visible_state and not self.collapsed and (self.has_focus or self.editor.has_focus)
        )

    def handle_escape(self) -> None:
        if self.card is not None and self.card.stage == "editor":
            self._act(self.card.cancel_editor())
            return
        self.collapse()

    # ------------------------------------------------------------- relocalize
    def relocalize(self) -> None:
        """Redraw after ``/lang``; selection state is untouched."""

        if self.card is not None:
            self.repaint()


__all__ = ["QuestionBar"]
