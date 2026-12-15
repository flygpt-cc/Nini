"""Decision cards (``question``) — the CLI half of the frozen contract (§40).

A tool call that needs a human decision emits ``question.requested`` on the
event stream; ``question.resolved`` (from *any* client) closes it.  The CLI has
to be able to answer from the terminal with the same semantics as the web
console and the app:

* a single-choice question is answered by **picking one option** (pick = submit);
* a multi-choice question toggles options and confirms with ``Enter``;
* every question ends with a 「自己输入」 row: the typed text is appended to
  that question's answer array verbatim (contract §2 allows a text-only answer);
* several pending requests queue in arrival order, the title carries ``(1/2)``;
* ``Esc`` only collapses the card — **nothing is submitted**, the request stays
  pending on the service (§7);
* answers are always a per-question array, `[]` meaning "this one is unanswered"
  — skipping is allowed and never becomes a fake answer.

Unattended is the rule that is easiest to get wrong: with no TTY (``--yes``, CI,
piped stdin, a subagent) the CLI answers **immediately** with empty answers and
``reason="no_channel"``, prints 「本题未回答，原因：没人被问过（无人值守 / 无可用
通道）」 plus the original question to stderr, and never blocks a turn on a prompt
nobody can see (§5).

An empty answer and "nobody was ever asked" are different facts (§40.2), so the
copy is derived from the reason and never defaulted: :func:`reason_text` is the
single place a wire token becomes a sentence, and a missing/unknown token says
「原因未知」 instead of guessing ``no_channel``.

The module is dependency-free on purpose (no Textual, no client): the TUI widget
(:mod:`nini_cli.tui.question_card`) and ``nini run`` / ``nini attach``
(:mod:`nini_cli.turn`) both drive the same :class:`QuestionCard` state machine,
and the tests drive it without a daemon.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from nini_cli import ui
from nini_cli.i18n import t

BY = "cli"
"""Attribution this client stamps on every answer (contract §3)."""

DIGITS = "123456789"
"""Keys that pick an option directly.  Ten or more options need arrows."""


# --------------------------------------------------------------------- payload
def prompts(request: Any) -> list[dict[str, Any]]:
    """Normalised ``request.questions``; one entry per wire item, order kept.

    Answers are positional (``answers[i]`` belongs to ``questions[i]``), so a
    malformed item must still take its slot instead of shifting every later
    answer by one.
    """

    source = request.get("questions") if isinstance(request, dict) else None
    items = source if isinstance(source, list) else []
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            out.append({"question": "", "header": "", "options": [], "multiple": False})
            continue
        options: list[dict[str, str]] = []
        raw_options = item.get("options")
        for option in raw_options if isinstance(raw_options, list) else []:
            if not isinstance(option, dict):
                continue
            label = str(option.get("label") or "").strip()
            if not label:
                continue  # a label-less option can never be an answer
            options.append(
                {"label": label, "description": str(option.get("description") or "").strip()}
            )
        out.append(
            {
                "question": str(item.get("question") or "").strip(),
                "header": str(item.get("header") or "").strip(),
                "options": options,
                "multiple": bool(item.get("multiple")),
            }
        )
    return out


def empty_answers(request: Any) -> list[list[str]]:
    return [[] for _ in prompts(request)]


class _Missing:
    """Sentinel: the field was **absent**, which is not the same as `null` (§40.3)."""

    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return "MISSING"


MISSING = _Missing()
"""Arg sentinel for :func:`reason_text`: "no ``reason`` field at all"."""

#: The only place a wire token becomes a sentence.  A token that is not in here
#: is deliberately **not** mapped to a guess — it renders 「原因未知」.
REASON_KEYS: dict[str, str] = {
    "no_channel": "cli.question.reason.noChannel",
    # §40.5: a `/loop` bypass never consults a human either.
    "loop": "cli.question.reason.noChannel",
    "timeout": "cli.question.reason.timeout",
    "declined": "cli.question.reason.declined",
    # §40.5: abort closes every pending card; nobody picked.
    "aborted": "cli.question.reason.declined",
    # T893: the local reader's wait cap expired before any answer arrived. The
    # card is still unanswered (nothing is sent), but it is not "asked, nothing
    # chosen" — the human may never have looked at it.
    "local_timeout": "cli.question.reason.localTimeout",
    "restart": "cli.question.reason.restart",
}


def reason_text(reason: object = MISSING) -> str:
    """Translate one ``reason`` into the sentence the reader sees (T813).

    * absent (:data:`MISSING`) or an unknown token → 「原因未知」 — never guessed,
      and in particular never defaulted to ``no_channel`` (§40.3: an old daemon
      that omits the field must not be reported as "nobody could answer");
    * explicit ``None`` → 「已询问，未选择」: contract §40.2 case 1, the human
      looked at the card and picked nothing;
    * a known token → its own sentence.
    """

    if reason is MISSING:
        return t("cli.question.reason.unknown")
    if reason is None:
        return t("cli.question.reason.declined")
    key = REASON_KEYS.get(str(reason))
    if key is None:
        return t("cli.question.reason.unknown")
    return t(key)


def unanswered_line(reason: object = MISSING) -> str:
    """The one-line statement for a card that answered nobody."""

    return t("cli.question.unanswered", reason=reason_text(reason))


def unanswered_text(request: Any, reason: object = MISSING) -> str:
    """The 「Unanswered」 block printed for a card nobody could answer (§5)."""

    lines = [unanswered_line(reason)]
    for index, prompt in enumerate(prompts(request), start=1):
        header = prompt["header"] or t("cli.question.untitled")
        lines.append(f"  {index}. [{header}] {prompt['question']}".rstrip())
    return "\n".join(lines)


def answered_nobody(answers: Any) -> bool:
    """True when no question carries a label (contract §40.2's "unanswered")."""

    rows = answers if isinstance(answers, list) else []
    return not any(isinstance(row, list) and row for row in rows)


def unanswered_resolution_text(data: Any) -> str | None:
    """The sentence for a ``question.resolved`` that answered nobody, else ``None``.

    An answer is a different fact from an unanswered card: a resolution that
    carries at least one label is rendered 「已由 <client> 回答」 and gets no line
    here.  For the rest, the *why* comes from ``data["reason"]``; an event that
    predates the field is reported as 「原因未知」 rather than guessed (§40.3).
    """

    if not isinstance(data, dict):
        return None
    if not answered_nobody(data.get("answers")):
        return None
    reason: object = data["reason"] if "reason" in data else MISSING
    return unanswered_line(reason)


# ------------------------------------------------------------------- state machine
@dataclass(slots=True)
class QuestionEntry:
    """A ``question.requested`` request plus its resolution, if any.

    The store keeps one of these per request (arrival order = queue order); the
    card widget builds a fresh :class:`QuestionCard` from ``request`` so the
    edit state never outlives one mount.
    """

    request: dict[str, Any]
    answers: list[list[str]] | None = None
    by: str | None = None
    reason: str | None = None
    #: Arrival rank inside the current batch (1-based), for the ``(2/2)`` title.
    queued: int = 1

    @property
    def id(self) -> str:
        return str(self.request.get("id") or "")

    @property
    def session(self) -> str:
        return str(self.request.get("session") or "")

    @property
    def tool_call_id(self) -> str | None:
        value = self.request.get("tool_call_id")
        return value if isinstance(value, str) and value else None

    @property
    def prompts(self) -> list[dict[str, Any]]:
        return prompts(self.request)

    @property
    def resolved(self) -> bool:
        return self.answers is not None


@dataclass(slots=True)
class Row:
    """One selectable line of a card (an option, the free-input row, a summary)."""

    number: str
    label: str
    description: str = ""
    selected: bool = False
    custom: bool = False


@dataclass(slots=True)
class QuestionCard:
    """One ``question.requested`` request as a little state machine.

    ``stage`` is ``pick`` (options on screen), ``editor`` (the inline 「自己输入」
    row is open) or ``summary`` (every question answered, one screen to confirm).
    :meth:`press` maps one key to one transition and returns the *action* the
    view has to perform — ``none`` / ``redraw`` / ``editor`` / ``submit`` /
    ``cancel`` — never a rendering decision, so the Textual widget and the unit
    tests see the same rules.
    """

    request: dict[str, Any]
    index: int = 0
    stage: str = "pick"
    cursor: int = 0
    draft: str = ""
    cancelled: bool = False
    #: Position of this request among the pending ones (0-based) and the total,
    #: for the ``(1/2)`` counter in the title (§7).
    pending_index: int = 0
    pending_total: int = 1
    prompts: list[dict[str, Any]] = field(default_factory=list, init=False)
    answers: list[list[str]] = field(default_factory=list, init=False)

    def __post_init__(self) -> None:
        self.prompts = prompts(self.request)
        self.answers = [[] for _ in self.prompts]

    # ------------------------------------------------------------------ reads
    @property
    def id(self) -> str:
        return str(self.request.get("id") or "")

    @property
    def session(self) -> str:
        return str(self.request.get("session") or "")

    @property
    def tool_call_id(self) -> str | None:
        value = self.request.get("tool_call_id")
        return value if isinstance(value, str) and value else None

    @property
    def count(self) -> int:
        return len(self.prompts)

    @property
    def current(self) -> dict[str, Any]:
        if not self.prompts:
            return {"question": "", "header": "", "options": [], "multiple": False}
        index = min(max(self.index, 0), len(self.prompts) - 1)
        return self.prompts[index]

    @property
    def multiple(self) -> bool:
        return bool(self.current.get("multiple"))

    @property
    def options(self) -> list[dict[str, str]]:
        return list(self.current.get("options") or [])

    @property
    def custom_key(self) -> str:
        """The key that opens 「自己输入」: the next number, else ``0``."""

        slot = len(self.options) + 1
        return str(slot) if slot <= len(DIGITS) else "0"

    def answer_of(self, index: int) -> list[str]:
        if 0 <= index < len(self.answers):
            return self.answers[index]
        return []

    def rows(self) -> list[Row]:
        """The options of the current question plus the 「自己输入」 row."""

        chosen = self.answers[self.index] if self.prompts else []
        rows: list[Row] = []
        for position, option in enumerate(self.options, start=1):
            label = option["label"]
            rows.append(
                Row(
                    number=str(position),
                    label=label,
                    description=option.get("description") or "",
                    selected=label in chosen,
                )
            )
        rows.append(Row(number=self.custom_key, label=t("cli.question.custom"), custom=True))
        return rows

    def summary(self) -> list[tuple[int, str, str]]:
        """``(index, header, answer text)`` for every question, in order."""

        out: list[tuple[int, str, str]] = []
        for position, prompt in enumerate(self.prompts):
            answers = self.answers[position]
            text = ", ".join(answers) if answers else t("cli.question.skipped")
            out.append((position, prompt["header"] or t("cli.question.untitled"), text))
        return out

    def submitted(self) -> list[list[str]]:
        """Exactly the wire shape: one array per question, ``[]`` when skipped."""

        out = [list(self.answers[i]) for i in range(len(self.prompts))]
        while len(out) < self.count:  # pragma: no cover - answers always padded
            out.append([])
        return out

    # ----------------------------------------------------------------- writes
    def press(self, key: str) -> str:
        """Apply one key; return ``none|redraw|editor|submit|cancel``."""

        key = key or ""
        if self.stage == "summary":
            return self._press_summary(key)
        if self.stage == "editor":
            return "none"  # the editor owns every key but Esc / Enter
        return self._press_pick(key)

    def _press_pick(self, key: str) -> str:
        if key == "escape":
            self.cancelled = True
            return "cancel"
        if key in {"tab", "shift+tab"}:
            return self.cycle(-1 if key == "shift+tab" else 1)
        if key in {"up", "down"}:
            return self.move(-1 if key == "up" else 1)
        if key in {"enter", "return"}:
            return self.confirm()
        if key == "space":
            # Digits only reach options 1-9: arrows + space reach all twenty.
            return self.toggle(self.cursor) if self.multiple else self.pick(self.cursor)
        if key in DIGITS:
            return self.number(key)
        if key == "0" and self.custom_key == "0":
            return self.open_editor()
        return "none"

    def _press_summary(self, key: str) -> str:
        if key == "escape":
            self.cancelled = True
            return "cancel"
        if key in {"enter", "return"}:
            return "submit"
        if key in DIGITS:
            position = int(key) - 1
            if position < self.count:
                self.index = position
                self.stage = "pick"
                return "redraw"
        return "none"

    def number(self, key: str) -> str:
        """``1-9`` picks that option; ``len(options)+1`` opens the editor."""

        slot = int(key) - 1
        if 0 <= slot < len(self.options):
            return self.pick(slot)
        if key == self.custom_key:
            return self.open_editor()
        return "none"

    def pick(self, position: int) -> str:
        """Pick (single) or toggle (multi) one option."""

        options = self.options
        if not 0 <= position < len(options):
            return "none"
        label = options[position]["label"]
        self.cursor = position
        if self.multiple:
            self.toggle(position)
            return "redraw"
        self.answers[self.index] = [label]
        return self.advance()

    def toggle(self, position: int) -> str:
        options = self.options
        if not 0 <= position < len(options):
            return "none"
        label = options[position]["label"]
        chosen = self.answers[self.index]
        if label in chosen:
            chosen.remove(label)
        else:
            chosen.append(label)
        self.cursor = position
        return "redraw"

    def move(self, delta: int) -> str:
        """Move the highlight — the only way to reach options past the digits."""

        if not self.options:
            return "none"
        self.cursor = (self.cursor + delta) % len(self.options)
        return "redraw"

    def confirm(self) -> str:
        """``Enter``: confirm the selection, or skip this question when empty.

        Skipping is a first-class answer — the question keeps ``[]`` (contract
        §2), which the service renders as ``Unanswered``.
        """

        return self.advance()

    def advance(self) -> str:
        if self.index + 1 < self.count:
            self.index += 1
            self.cursor = 0
            self.stage = "pick"
            return "redraw"
        if self.count > 1:
            self.stage = "summary"
            return "redraw"
        return "submit"

    def cycle(self, delta: int) -> str:
        """``tab`` / ``shift+tab`` between questions (single question: no-op)."""

        if self.count <= 1:
            return "none"
        self.index = (self.index + delta) % self.count
        self.cursor = 0
        self.stage = "pick"
        return "redraw"

    def open_editor(self) -> str:
        self.stage = "editor"
        self.draft = ""
        return "editor"

    def commit_custom(self, text: str) -> str:
        """``Enter`` in the editor: append the typed text, then advance.

        Text is kept verbatim (only the ends are trimmed — a stray newline is
        not an answer), matching 「原样 append」 in contract §2.
        """

        value = text.strip()
        if not value:
            self.stage = "pick"
            return "redraw"
        chosen = self.answers[self.index]
        if self.multiple:
            if value not in chosen:
                chosen.append(value)
        else:
            self.answers[self.index] = [value]
        self.stage = "pick"
        return self.advance()

    def cancel_editor(self) -> str:
        self.stage = "pick"
        self.draft = ""
        return "redraw"

    def collapse(self) -> str:
        """``Esc`` outside the editor: close the card without answering (§7)."""

        self.cancelled = True
        return "cancel"


# ------------------------------------------------------------------- text views
def card_lines(card: QuestionCard, *, pending: tuple[int, int] | None = None) -> list[str]:
    """Plain-text rendering, shared by the line prompt and error surfaces."""

    lines: list[str] = []
    index, total = pending if pending is not None else (card.pending_index, card.pending_total)
    counter = f" ({index + 1}/{total})" if total > 1 else ""
    header = card.current["header"] or t("cli.question.untitled")
    position = f" [{card.index + 1}/{card.count}]" if card.count > 1 else ""
    lines.append(f"? {header}{counter}{position}")
    if card.current["question"]:
        lines.append(f"  {card.current['question']}")
    for row in card.rows():
        mark = "[x] " if row.selected else ""
        detail = f" — {row.description}" if row.description else ""
        lines.append(f"  {row.number}) {mark}{row.label}{detail}")
    if card.stage == "summary":
        lines.append("")
        lines.append(t("cli.question.summary"))
        for number, head, answer in card.summary():
            lines.append(f"  {number + 1}. {head}: {answer}")
        lines.append(t("cli.question.summaryHint"))
    elif card.stage == "editor":
        lines.append(f"  {t('cli.question.custom')} › {card.draft}")
    else:
        lines.append(t("cli.question.hint.multi" if card.multiple else "cli.question.hint.single"))
    return lines


# ------------------------------------------------------------------------ broker
Reader = Callable[[str], Awaitable[str | None]]
"""``(prompt) -> typed line``; ``None`` means the reader gave up."""


@dataclass(slots=True, frozen=True)
class Outcome:
    """What one question request resolved to, before it is sent to the service."""

    answers: list[list[str]]
    reason: str | None = None  # None | no_channel | aborted | local_timeout

    @property
    def delivers(self) -> bool:
        """A local non-delivery closes the card: nothing is sent to the service.

        ``aborted`` (Ctrl-C / a malformed empty card) and ``local_timeout``
        (the reader's own wait cap expired) both leave the request pending for
        the service's own timer (§5/§7).
        """

        return self.reason not in {"aborted", "local_timeout"}


class QuestionBroker:
    """Decides every ``question.requested`` of one line-mode command invocation.

    Mirrors :class:`nini_cli.permissions.PermissionBroker` on purpose but is a
    separate class: an approval *grants an action*, a question *carries a
    human's answer* — folding them would let one semantic leak into the other.

    Only ``nini run`` / ``nini attach`` use this (the TUI owns its own widget).
    The invariant it protects: **a non-interactive client never waits**.
    """

    def __init__(
        self,
        *,
        interactive: bool,
        allow_all: bool = False,
        reader: Reader | None = None,
        notice: Callable[[str], None] | None = None,
        by: str = BY,
    ) -> None:
        self.interactive = bool(interactive)
        self.allow_all = bool(allow_all)
        self.reader = reader
        self.notice = notice or (lambda text: ui.note(text))
        self.by = by

    # ------------------------------------------------------------------ api
    async def decide(self, request: dict[str, Any]) -> Outcome:
        card = QuestionCard(request)
        if not card.count:
            # A conforming service never sends an empty `questions` array
            # (minItems 1). Nothing can be answered, so send nothing at all —
            # `answers: []` would only earn a 400 bad_answers.
            return Outcome([], reason="aborted")
        if not self.interactive or self.allow_all:
            # §5: no channel at all — answer *now* with empty arrays and say why.
            outcome = Outcome(empty_answers(request), reason="no_channel")
            self.notice(unanswered_text(request, reason=outcome.reason))
            return outcome
        outcome = await self._ask(card)
        if card.count and answered_nobody(outcome.answers):
            # T813: a card the human walked past is 「已询问，未选择」, not a
            # silent empty answer; `aborted` says the same about the card.
            self.notice(unanswered_text(request, reason=outcome.reason))
        return outcome

    # ------------------------------------------------------------ internals
    async def _ask(self, card: QuestionCard) -> Outcome:
        reader = self.reader or read_answer
        for position in range(card.count):
            card.index = position
            card.stage = "pick"
            prompt = "\n".join(card_lines(card)) + f"\n  {t('cli.question.prompt')} › "
            try:
                line = await reader(prompt)
            except asyncio.CancelledError:
                # Ctrl-C while the prompt is up: close the card, answer nothing.
                _uncancel()
                return Outcome(card.submitted(), reason="aborted")
            except (EOFError, OSError):
                line = ""
            if line is None:
                # T893: the reader's own cap expired. The service's 1800 s timeout
                # owns this case; do not invent an answer for the human — and do
                # not call it 「已询问，未选择」, which claims the human looked.
                return Outcome(card.submitted(), reason="local_timeout")
            self._apply_line(card, line)
        return Outcome(card.submitted())

    def _apply_line(self, card: QuestionCard, line: str) -> None:
        """One typed line → one question's answer.

        ``1`` / ``1,3`` picks labels; a non-numeric line **is** the free text
        (§2 allows a text-only answer); an empty line skips the question, which
        leaves that question's array empty — never a placeholder answer.
        """

        text = (line or "").strip()
        if not text:
            return  # skipped: the array stays empty
        tokens = [token for token in text.replace("　", " ").replace(",", " ").split() if token]
        if not all(token.isdigit() for token in tokens):
            card.answers[card.index] = [text]
            return
        slots = [int(token) for token in tokens]
        if slots == [0]:
            # `0` is the 「自己输入」 row with nothing typed: ask again rather than
            # recording an empty string as an answer.
            return
        picked: list[str] = []
        for slot in slots:
            if 1 <= slot <= len(card.options):
                label = card.options[slot - 1]["label"]
                if label not in picked:
                    picked.append(label)
        if not card.multiple:
            picked = picked[:1]
        card.answers[card.index] = picked


async def read_answer(prompt: str) -> str | None:
    """Default reader: one line from stdin, off the event loop."""

    from nini_cli.cli_util import read_line

    return await asyncio.to_thread(read_line, prompt, 0.0)


def _uncancel() -> None:
    """Swallow one cancellation so the turn keeps running after Ctrl-C."""

    task = asyncio.current_task()
    uncancel = getattr(task, "uncancel", None)
    if uncancel is None:  # pragma: no cover - Python < 3.11
        return
    while task is not None and task.cancelling():
        uncancel()


# ------------------------------------------------------------------- transport
async def submit(
    client: Any,
    request_id: str,
    answers: list[list[str]],
    *,
    by: str = BY,
    reason: str | None = None,
) -> dict:
    """``POST /api/questions/{id}`` — one place, one body (§3).

    The body is exactly ``{"answers", "by"}`` plus ``reason`` when the caller has
    one the client is entitled to declare (§40.4 — only ``no_channel``): that is
    how the service knows to store ``expired`` instead of "the user picked
    nothing".  The ``resolve_question`` probe keeps this working when the SDK
    grows the typed call; until then the client's REST entry point speaks the
    documented route.
    """

    typed = getattr(client, "resolve_question", None)
    if callable(typed):
        data = await typed(request_id, answers, by=by)
        return data if isinstance(data, dict) else {}
    request = getattr(client, "_request", None)
    if not callable(request):
        raise QuestionDeliveryError(f"this client cannot answer question {request_id}")
    from urllib.parse import quote

    from nini_client import NiniHTTPError  # local: questions.py stays client-free at import

    path = f"/api/questions/{quote(request_id, safe='')}"
    body: dict[str, Any] = {"answers": answers, "by": by}
    if reason:
        body["reason"] = reason
    try:
        data = await request("POST", path, json_body=body)
    except NiniHTTPError as exc:
        # An older daemon (or a remote adapter) whose body model predates T806:
        # the answer still has to land, so retry without the field.  §40.4 only
        # promises `501 reason_unsupported`; a strict body model answers 400/422.
        if not reason or exc.status_code not in {400, 422, 501}:
            raise
        data = await request("POST", path, json_body={"answers": answers, "by": by})
    return data if isinstance(data, dict) else {}


async def list_pending(client: Any, session_id: str) -> list[dict[str, Any]]:
    """``GET /api/questions?session=`` — pending only, oldest first (§3)."""

    typed = getattr(client, "list_questions", None)
    if callable(typed):
        data = await typed(session_id)
    else:
        request = getattr(client, "_request", None)
        if not callable(request):
            return []
        data = await request("GET", "/api/questions", params={"session": session_id})
    items = data.get("questions") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    return [item for item in items if isinstance(item, dict)]


def questions_capable(capabilities: Any) -> bool:
    """``/api/info.capabilities`` must name ``questions`` (§4).

    An older daemon omits it: the client then renders **no** decision card and
    treats a stray ``question.requested`` as an unknown event (never an error).
    """

    if not capabilities:
        return False
    if isinstance(capabilities, dict):
        return bool(capabilities.get("questions"))
    if isinstance(capabilities, (list, tuple, set, frozenset)):
        return "questions" in capabilities
    return False


class QuestionDeliveryError(Exception):
    """The answers could not reach the service, so the request stays pending."""


__all__ = [
    "BY",
    "DIGITS",
    "MISSING",
    "Outcome",
    "QuestionBroker",
    "QuestionCard",
    "QuestionDeliveryError",
    "QuestionEntry",
    "Row",
    "answered_nobody",
    "card_lines",
    "empty_answers",
    "list_pending",
    "prompts",
    "questions_capable",
    "read_answer",
    "reason_text",
    "submit",
    "unanswered_line",
    "unanswered_resolution_text",
    "unanswered_text",
]
