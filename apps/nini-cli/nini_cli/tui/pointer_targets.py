"""One table decides the mouse-pointer shape — the TUI twin of Web's CSS.

Web says the same three things in every view:

===============  ==========================  ============================
region           Web                          here (OSC 22)
===============  ==========================  ============================
clickable thing  ``cursor: pointer``          ``pointer`` (hand)
text you type    ``cursor: text``             ``text`` (I-beam)
selectable text  ``cursor: text``             ``text`` (I-beam)
chrome/disabled  ``cursor: default``          ``default`` (arrow)
===============  ==========================  ============================

Before this module the mapping lived as an ``isinstance`` ladder inside
``NiniTUIApp._pointer_target``: it knew six widget classes and every widget
added afterwards (the queue / completion panels, the status bar, the pickers,
the steer chips) silently kept the arrow.  Adding a region now means adding one
:class:`Rule` row **here**, not another branch in the app.

A rule may carry a ``hit`` test for the regions whose *content* decides the
shape (a session row vs the empty space under it, a card vs prose, an enabled
option vs a disabled one).  Rules are tried top-to-bottom for each widget on the
ancestor chain, so a more specific rule must sit above a broader one for the
same class (the transcript's chip and card rules above its prose rule).

Only :mod:`nini_cli.tui.pointer` writes the escape; this table is pure data.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from textual.widgets import Input, OptionList

from nini_cli.i18n import t
from nini_cli.tui.widgets import (
    ApprovalBar,
    PromptArea,
    QueuePanel,
    SessionList,
    StatusBar,
    TranscriptView,
)

HitTest = Callable[[Any, float, float], bool]
"""``(widget, screen_x, screen_y) -> is the pointer really on this target?``"""


@dataclass(frozen=True)
class Rule:
    """One region → one pointer shape (and the hint shown in the status bar)."""

    widget: type
    kind: str
    hint_key: str
    shape: str
    hit: HitTest | None = None

    def matches(self, node: Any, x: float, y: float) -> bool:
        if not isinstance(node, self.widget):
            return False
        if self.hit is None:
            return True
        try:
            return bool(self.hit(node, x, y))
        except Exception:  # noqa: BLE001 — a cosmetic classify must never raise
            return False


# -- hit tests ---------------------------------------------------------------
def _row_of_session(node: SessionList, x: float, y: float) -> bool:
    """A session / action row, not a section header or the blank tail."""

    return node.row_at_screen(x, y) is not None


def _chip_of_transcript(node: TranscriptView, x: float, y: float) -> bool:
    """ADR-0007 delivery chips (steer / break) — a hand with its own hint."""

    return node.block_kind_at_screen(x, y) == "steers"


def _card_of_transcript(node: TranscriptView, x: float, y: float) -> bool:
    return node.pointer_shape_at_screen(x, y) == "pointer"


def _prose_of_transcript(node: TranscriptView, x: float, y: float) -> bool:
    return node.pointer_shape_at_screen(x, y) == "text"


def _row_of_queue(node: QueuePanel, x: float, y: float) -> bool:
    return node.row_at_screen(x, y) is not None


def option_at_screen(node: OptionList, x: float, y: float) -> Any | None:
    """Option under a *screen* coordinate, or ``None`` (gaps / padding).

    ``OptionList`` itself only knows the option index of a mouse event through
    ``event.style.meta``; the pointer classifier has raw coordinates, so it
    reads the list's own line cache instead of duplicating its layout maths.
    """

    content = node.content_region
    if not content:
        return None
    if not (content.x <= int(x) < content.right and content.y <= int(y) < content.bottom):
        return None
    node._update_lines()
    local = int(y) - content.y + int(node.scroll_offset.y)
    for index, line in node._index_to_line.items():
        if line <= local < line + node._heights[index]:
            try:
                return node.get_option_at_index(index)
            except Exception:  # noqa: BLE001 — stale cache during a repaint
                return None
    return None


def _enabled_option(node: OptionList, x: float, y: float) -> bool:
    option = option_at_screen(node, x, y)
    return option is not None and not option.disabled


#: The only place a pointer shape is decided.  Order matters: a specific rule
#: for a class must precede the broader one (transcript chip → card → prose).
TABLE: tuple[Rule, ...] = (
    # Typing surfaces are I-beams, never hands: a click drops a caret.
    Rule(PromptArea, "prompt", "tui.hover.text", "text"),
    Rule(Input, "input", "tui.hover.text", "text"),
    # Clickable rows / cards.
    Rule(SessionList, "session", "tui.hover.open", "pointer", _row_of_session),
    Rule(TranscriptView, "chip", "tui.hover.retract", "pointer", _chip_of_transcript),
    Rule(TranscriptView, "card", "tui.hover.expand", "pointer", _card_of_transcript),
    # The rest of the transcript is selectable text (prose, notices, markers).
    Rule(TranscriptView, "prose", "", "text", _prose_of_transcript),
    Rule(ApprovalBar, "approval", "tui.hover.approval", "pointer"),
    Rule(QueuePanel, "queue", "tui.hover.queue", "pointer", _row_of_queue),
    # Every picker (palette, projects, models, agents, sessions, history, …)
    # is an OptionList: an enabled row is a hand, a disabled row an arrow.
    Rule(OptionList, "option", "tui.hover.select", "pointer", _enabled_option),
    # Chrome is not a target; saying so explicitly keeps a hand from lingering.
    Rule(StatusBar, "status", "", "default"),
)

KINDS: tuple[str, ...] = tuple(rule.kind for rule in TABLE)
"""One entry per region — asserted unique by ``test_pointer_targets``."""


def target_at(widget: Any, x: float, y: float) -> tuple[str, str, str] | None:
    """``(kind, hint, shape)`` for the widget under ``(x, y)``, or ``None``.

    Walks the widget's own ancestor chain (the deepest widget first) and returns
    the first table rule that matches.  ``None`` means "nothing here" — the
    caller restores ``default``, exactly like Web's bare canvas.
    """

    if widget is None:
        return None
    try:
        chain = list(widget.ancestors_with_self)
    except Exception:  # noqa: BLE001 — not a widget (defensive)
        return None
    for node in chain:
        for rule in TABLE:
            if rule.matches(node, x, y):
                hint = t(rule.hint_key) if rule.hint_key else ""
                return rule.kind, hint, rule.shape
    return None


def hint_keys() -> tuple[str, ...]:
    """Every i18n key the table references (tests assert they exist)."""

    return tuple(rule.hint_key for rule in TABLE if rule.hint_key)


__all__ = ["KINDS", "TABLE", "Rule", "hint_keys", "option_at_screen", "target_at"]
