"""Decision cards (contract §40): the agent asks the *user*, the turn keeps going.

A decision card is the model-side counterpart of an approval: the agent needs a
choice only the user can make (which approach, which name, which of two files),
asks through the ``question`` tool, and resumes with the answer in its context.
It is deliberately **not** the permission system: asking is not a privileged
operation, so ``question`` is in :data:`~nini_core.permission.DEFAULT_AUTO_ALLOW`
and never raises a permission dialog first.

Shape (mirrors :mod:`nini_core.permission` on purpose — same pending-future
handshake, same ``publish`` / ``persist_created`` / ``persist_resolved`` hooks,
same ``request`` / ``resolve`` pair, but a *separate* manager so the two
lifecycles cannot leak into each other):

* one pending :class:`asyncio.Future` per card, keyed by ``qst_…``;
* ``question.requested`` published when the card opens, ``question.resolved``
  when it closes;
* idempotent ``resolve()``: only the first submission wakes the waiter;
* **one card at a time can be closed**: ``expire(request_id)`` is the per-card
  counterpart of ``expire_session()`` (T814). Two cards of the same session are
  independent waiters; closing one never touches the other's row or future.

Differences from permission (contract §40 — do not copy the approval defaults):

* **Timeout is 1800s and it is not a denial.** When nobody answers, the card
  closes with every question ``Unanswered`` and the *turn continues*: the tool
  returns ``ok=True`` with ``meta.reason="timeout"``. A permission timeout
  denies; a question timeout just means "no answer this time". Waiting for a
  person may legitimately take minutes, hence the much longer default and the
  tool's ``deadline_s = None``.
* **Unattended / loop sessions answer immediately, not after 30 minutes.** A
  subagent has no client attached (``reason="no_channel"``) and a ``/loop`` run
  has no one watching (``reason="loop"``); both return at once so a headless
  turn never stalls.
* **Abort closes the card as ``aborted``** instead of leaving a future nobody
  will ever wake.
* **Restart marks pending rows ``expired`` with ``reason="restart"``.** The
  card died with the process; pretending it is still pending would show a
  dialog the user cannot affect (see :meth:`RuntimeBase._expire_pending_questions`).
* Answering is never an error. Neither is not answering.

T1124 — **who was asked** travels with the card. ``request(author=…)`` records
the initiator of the turn (``questions.author``, schema v17), written with the
very columns ``permissions.author`` uses (``authors.author_fields``) and from the
same source (``permission.turn_author``). The service's answer gate reads that
row, so "may this visitor answer?" is "was this card asked *of* them?" rather
than "can they see the session?" — a shared visitor area (T803's echo bucket)
makes those two questions very different. A card nobody can attribute reads back
as ``{"kind": "unknown"}`` and is the machine owner's to answer.

Who publishes what: a live waiter publishes ``question.resolved`` for every
outcome it observes; the runtime publishes for rows whose waiter is already
gone (abort / restart). Persistence is conditional (``status='pending'``), so
the two can never overwrite each other — and a conditional write that *raises*
publishes nothing: the row is read back, and only a row nobody closed is
reported (as silence plus a woken waiter, never as a resolution). See
:meth:`QuestionManager._settle_unwritten` (T914).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from ._compat import build_question_request, new_id, now
from ._settle import Settled, WriteVerdict, settle_conditionally
from .authors import author_fields
from .errors import ResolveWithoutWrite

log = logging.getLogger("nini_core.question")

DEFAULT_QUESTION_TIMEOUT = 1800.0
"""Contract §40: 30 minutes. A person may think for a while; a turn must not hang."""

MAX_QUESTIONS = 8
MAX_OPTIONS = 20
MAX_QUESTION_CHARS = 500
MAX_HEADER_CHARS = 30
MAX_LABEL_CHARS = 120
MAX_DESCRIPTION_CHARS = 300
"""Frozen schema bounds (contract §40); the tool schema mirrors them one-to-one."""

UNANSWERED = "Unanswered"
"""What the model reads for a question nobody answered (contract §6)."""

REASON_TIMEOUT = "timeout"
REASON_NO_CHANNEL = "no_channel"
REASON_ABORTED = "aborted"
REASON_RESTART = "restart"
REASON_LOOP = "loop"
SYSTEM_REASONS = frozenset(
    {REASON_TIMEOUT, REASON_NO_CHANNEL, REASON_ABORTED, REASON_RESTART, REASON_LOOP}
)

CLIENT_REASONS = frozenset({REASON_NO_CHANNEL})
"""The one reason a *caller* may attach to a submission (contract §40.4).

``timeout`` / ``aborted`` / ``restart`` / ``loop`` describe what the **engine**
did, so a client may not claim them; they are produced by this manager or by the
runtime's per-card sweeps. ``no_channel`` is the caller's own fact: its client
has no channel to the user (non-tty ``nini run``, ``--yes``, CI)."""

MODEL_VISIBLE_REASONS = frozenset({REASON_NO_CHANNEL})
"""The one reason whitelisted into the model-facing tool return (T888).

``no_channel`` is an *environment fact* ("nobody was reachable"), not a
decision, so the model is allowed to see it — otherwise it cannot tell "asked
and nobody chose" from "no one could be asked" and may keep waiting or re-ask.
Every other reason (declined, timeout, aborted, loop, ...) stays out of the
model-facing text: only this set is forwarded by :meth:`QuestionManager.resolve`
and rendered as ``Unanswered (no channel)`` by :func:`format_answer_output`."""

CLIENT_ANSWERERS = frozenset({"cli", "web", "mobile"})
"""Who may answer over REST/WS; ``system`` is produced internally (contract §40)."""

PublishFn = Callable[[str, str | None, dict[str, Any]], Awaitable[int]]
PersistCreatedFn = Callable[[dict[str, Any]], Awaitable[None]]
PersistResolvedFn = Callable[[str, list[list[str]], str, str | None, str], Awaitable[Any]]
"""``(request_id, answers, by, reason, status) -> bool|None`` (conditional write)."""
GetQuestionFn = Callable[[str], Awaitable[dict[str, Any] | None]]
"""Read one card row back. Used only after a *failed* write, to decide who owns it."""
AttendedFn = Callable[[str], bool]

#: T921: per-verdict counters for system closes (mirrors ``store.BUSY_WRITE_TOTALS``).
#: ``question.settle_unwritten`` is the T914 *silent* branch: the conditional
#: write raised **and** the read-back failed (``WriteVerdict.UNKNOWN``), so the
#: card stays pending for the next sweep and nothing may be announced. It was
#: already logged; now it is also counted so a long-lived daemon can be watched.
QUESTION_SETTLE_TOTALS: dict[str, int] = {
    "question.settle_written": 0,
    "question.settle_lost": 0,
    "question.settle_pending": 0,
    "question.settle_unwritten": 0,
}
_VERDICT_COUNTER: dict[WriteVerdict, str] = {
    WriteVerdict.WRITTEN: "question.settle_written",
    WriteVerdict.LOST: "question.settle_lost",
    WriteVerdict.PENDING: "question.settle_pending",
    WriteVerdict.UNKNOWN: "question.settle_unwritten",
}


class QuestionValidationError(ValueError):
    """A decision card breaks the frozen schema (contract §40)."""

    code = "bad_arguments"


def _require_text(value: Any, *, field: str, limit: int) -> str:
    if not isinstance(value, str):
        raise QuestionValidationError(f"{field} must be a string")
    if not value.strip():
        raise QuestionValidationError(f"{field} must not be empty")
    if len(value) > limit:
        raise QuestionValidationError(f"{field} must be at most {limit} characters")
    return value


def normalize_questions(raw: Any) -> list[dict[str, Any]]:
    """Validate and normalise ``questions`` into the canonical contract shape.

    Raises :class:`QuestionValidationError` (a ``ValueError``) for anything the
    frozen schema forbids — the tool maps that to ``bad_arguments`` and never
    opens a card for an invalid payload.
    """
    if not isinstance(raw, list):
        raise QuestionValidationError("questions must be an array")
    if not raw:
        raise QuestionValidationError("questions must contain at least 1 item")
    if len(raw) > MAX_QUESTIONS:
        raise QuestionValidationError(f"at most {MAX_QUESTIONS} questions are allowed")
    normalized: list[dict[str, Any]] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise QuestionValidationError(f"questions[{index}] must be an object")
        question = _require_text(
            item.get("question"), field=f"questions[{index}].question", limit=MAX_QUESTION_CHARS
        )
        header = _require_text(
            item.get("header"), field=f"questions[{index}].header", limit=MAX_HEADER_CHARS
        )
        options = item.get("options")
        if not isinstance(options, list) or not options:
            raise QuestionValidationError(f"questions[{index}].options must be a non-empty array")
        if len(options) > MAX_OPTIONS:
            raise QuestionValidationError(f"questions[{index}] has more than {MAX_OPTIONS} options")
        normalized_options: list[dict[str, str]] = []
        for option_index, option in enumerate(options):
            if not isinstance(option, dict):
                raise QuestionValidationError(
                    f"questions[{index}].options[{option_index}] must be an object"
                )
            label = _require_text(
                option.get("label"),
                field=f"questions[{index}].options[{option_index}].label",
                limit=MAX_LABEL_CHARS,
            )
            description = option.get("description")
            if not isinstance(description, str):
                raise QuestionValidationError(
                    f"questions[{index}].options[{option_index}].description must be a string"
                )
            if len(description) > MAX_DESCRIPTION_CHARS:
                raise QuestionValidationError(
                    f"questions[{index}].options[{option_index}].description"
                    f" must be at most {MAX_DESCRIPTION_CHARS} characters"
                )
            normalized_options.append({"label": label, "description": description})
        multiple = item.get("multiple", False)
        if not isinstance(multiple, bool):
            raise QuestionValidationError(f"questions[{index}].multiple must be a boolean")
        normalized.append(
            {
                "question": question,
                "header": header,
                "options": normalized_options,
                "multiple": multiple,
            }
        )
    return normalized


def normalize_answers(raw: Any, questions: list[dict[str, Any]]) -> list[list[str]]:
    """Validate an ``answers`` submission against *questions*.

    Shape rules (contract §40): ``answers`` is a list of lists of strings, one
    list per question, in order. A list shorter than ``questions`` is padded
    with ``[]`` ("not answered"); a longer one is rejected as malformed. Free
    text is just an extra string in that question's list — it does not have to
    match a label.
    """
    if raw is None:
        return [[] for _ in questions]
    if not isinstance(raw, list):
        raise QuestionValidationError("answers must be an array of arrays")
    if len(raw) > len(questions):
        raise QuestionValidationError("answers has more items than there are questions")
    normalized: list[list[str]] = []
    for index, item in enumerate(raw):
        if not isinstance(item, list):
            raise QuestionValidationError(f"answers[{index}] must be an array of strings")
        entries: list[str] = []
        for entry in item:
            if not isinstance(entry, str):
                raise QuestionValidationError(f"answers[{index}] must contain only strings")
            entries.append(entry)
        normalized.append(entries)
    while len(normalized) < len(questions):
        normalized.append([])
    return normalized


def unanswered_answers(questions: list[dict[str, Any]]) -> list[list[str]]:
    return [[] for _ in questions]


def format_answer_output(
    questions: list[dict[str, Any]],
    answers: list[list[str]],
    *,
    reason: str | None = None,
) -> str:
    """The exact string the model reads (contract §40 §6).

    ``User has answered your questions: "Q1"="A1, A2", "Q2"="Unanswered".
    You can now continue with the user's answers in mind.``

    ``reason`` only changes the placeholder when it is in
    :data:`MODEL_VISIBLE_REASONS` (T888): ``no_channel`` becomes
    ``Unanswered (no channel)``. Declined / timeout / abort / loop keep plain
    ``Unanswered`` — never add a suffix for them.
    """
    placeholder = f"{UNANSWERED} (no channel)" if reason in MODEL_VISIBLE_REASONS else UNANSWERED
    pairs: list[str] = []
    for index, question in enumerate(questions):
        picked = answers[index] if index < len(answers) else []
        rendered = ", ".join(picked) if picked else placeholder
        pairs.append(f'"{question.get("question", "")}"="{rendered}"')
    return (
        f"User has answered your questions: {', '.join(pairs)}. "
        "You can now continue with the user's answers in mind."
    )


@dataclass(slots=True)
class QuestionOutcome:
    """What ``question`` hands back to the model (never an error, §40)."""

    request_id: str | None
    answers: list[list[str]]
    by: str
    reason: str | None = None
    tool_call_id: str | None = None


@dataclass(slots=True)
class CardClose:
    """What closing *one* card actually did (T814).

    A per-card close is *asked for*, not guaranteed: the card may already be
    answered, already expired by the 1800 s timer, or never exist (a client
    retrying after a reconnect, a sweep racing the waiter). All three are
    outcomes, not errors — raising would force every caller to re-implement the
    "was it already closed?" check. The stored row comes back with the answer:

    * ``applied`` — did **this** call change a ``pending`` row?
    * ``status`` / ``reason`` — what the ledger says now (``resolved`` /
      ``expired``), which is how "already answered" is told apart from "already
      expired" instead of re-deriving it from timestamps;
    * ``known`` — false only for an id that was never a card.
    """

    request_id: str
    applied: bool
    row: dict[str, Any] | None = None

    @property
    def known(self) -> bool:
        return self.row is not None

    @property
    def status(self) -> str | None:
        return None if self.row is None else self.row.get("status")

    @property
    def reason(self) -> str | None:
        return None if self.row is None else self.row.get("reason")


@dataclass(slots=True)
class PendingQuestion:
    """Everything needed to close a card when the answer arrives."""

    future: asyncio.Future[tuple[list[list[str]], str, str | None]]
    session: str
    questions: list[dict[str, Any]]
    tool_call_id: str | None
    message_id: str | None
    created_at: str
    expires_at: str | None
    #: T1124: who initiated the turn that asked — the row's `author`, kept in
    #: memory too so `list_pending` renders the same fact the ledger holds.
    author: dict[str, Any] | None = None


class QuestionManager:
    """Pending decision cards, parallel to :class:`~nini_core.permission.PermissionManager`.

    ``unattended`` / ``bypassed`` are read-only predicates supplied by the
    runtime (they point at the permission manager's attendance and loop state),
    so the two managers cannot drift about "who is allowed to answer".
    """

    def __init__(
        self,
        *,
        publish: PublishFn | None = None,
        persist_created: PersistCreatedFn | None = None,
        persist_resolved: PersistResolvedFn | None = None,
        get_question: GetQuestionFn | None = None,
        timeout: float = DEFAULT_QUESTION_TIMEOUT,
        unattended: AttendedFn | None = None,
        bypassed: AttendedFn | None = None,
    ) -> None:
        self.publish = publish
        self.persist_created = persist_created
        self.persist_resolved = persist_resolved
        self.get_question = get_question
        self.timeout = float(timeout)
        self._unattended = unattended
        self._bypassed = bypassed
        self._pending: dict[str, PendingQuestion] = {}
        self._lock = asyncio.Lock()

    # -- introspection -----------------------------------------------------
    @property
    def pending_ids(self) -> list[str]:
        return sorted(self._pending)

    @property
    def pending_count(self) -> int:
        return len(self._pending)

    def list_pending(self, session: str | None = None) -> list[dict[str, Any]]:
        """In-memory pending cards (canonical rows), oldest first."""
        rows = [
            _question_row(request_id, pending)
            for request_id, pending in self._pending.items()
            if session is None or pending.session == session
        ]
        return sorted(rows, key=lambda row: (row["created_at"], row["id"]))

    # -- request -----------------------------------------------------------
    async def request(
        self,
        *,
        session: str,
        questions: Any,
        tool_call_id: str | None = None,
        message_id: str | None = None,
        timeout: float | None = None,
        author: Mapping[str, Any] | None = None,
    ) -> QuestionOutcome:
        """Open one card and wait for an answer.

        ``author`` (T1124) is *who initiated the turn that asked* — the same
        identity `permissions.author` records (T1028), from the same source
        (`nini_core.permission.turn_author`) — so "who may answer this card" is
        answered by "who was asked", not by which session the card happens to
        sit in. ``None``/an unknown identity is stored as such and reads back as
        ``{"kind": "unknown"}``: a card nobody can attribute is the machine
        owner's to answer (the service gate's fail-closed branch).
        """
        prompts = normalize_questions(questions)

        # Nobody can answer: a subagent has no client, a loop has no watcher.
        # Return at once instead of burning the 30-minute timeout; the reason
        # travels to the model so it can decide how to proceed.
        if self._bypassed is not None and self._bypassed(session):
            return await self._immediate(session, prompts, tool_call_id, REASON_LOOP)
        if self._unattended is not None and self._unattended(session):
            return await self._immediate(session, prompts, tool_call_id, REASON_NO_CHANNEL)

        request_id = new_id("qst")
        effective_timeout = float(timeout if timeout is not None else self.timeout)
        created = now()
        row = {
            "id": request_id,
            "session": session,
            "message_id": message_id,
            "tool_call_id": tool_call_id,
            "questions": prompts,
            "status": "pending",
            "created_at": created.isoformat(),
            "expires_at": (created + timedelta(seconds=effective_timeout)).isoformat(),
            # T1124: the asker travels with the card (see the docstring), so the
            # service's answer gate never has to guess from the session row. The
            # columns are the *same ones* `permissions.author` stores
            # (`authors.author_fields`), which is what makes the two ledgers one
            # fact: one writer expression, two rows.
            "author": author_fields(author),
        }
        future: asyncio.Future[tuple[list[list[str]], str, str | None]] = (
            asyncio.get_running_loop().create_future()
        )
        async with self._lock:
            self._pending[request_id] = PendingQuestion(
                future=future,
                session=session,
                questions=prompts,
                tool_call_id=tool_call_id,
                message_id=message_id,
                created_at=row["created_at"],
                expires_at=row["expires_at"],
                author=row["author"],
            )
        try:
            if self.persist_created is not None:
                await self.persist_created(row)
            if self.publish is not None:
                await self.publish(
                    "question.requested",
                    session,
                    {"request": build_question_request(row).model_dump(mode="json")},
                )
            try:
                answers, by, reason = await asyncio.wait_for(future, timeout=effective_timeout)
            except TimeoutError:
                # Contract §40: the card closes, the turn does NOT. The tool
                # answers `ok=true` with `Unanswered` and this reason.
                answers, by, reason = unanswered_answers(prompts), "system", REASON_TIMEOUT
            if reason is not None:
                # Only the outcomes this manager produces itself (timeout, abort)
                # are persisted+published here. A real answer was already written
                # and announced by the runtime that received it — publishing it
                # again would double the event.
                await self._settle(
                    request_id,
                    session=session,
                    answers=answers,
                    by=by,
                    reason=reason,
                    tool_call_id=tool_call_id,
                )
            return QuestionOutcome(
                request_id=request_id,
                answers=answers,
                by=by,
                reason=reason,
                tool_call_id=tool_call_id,
            )
        finally:
            async with self._lock:
                self._pending.pop(request_id, None)

    # -- resolve -----------------------------------------------------------
    async def resolve(
        self,
        request_id: str,
        answers: Any,
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> bool:
        """Wake the waiter for *request_id*; first submission wins, idempotent.

        **Caller must close the row first (T923).** When a ledger read-back is
        wired (``get_question``), ``resolve`` verifies the card is no longer
        ``pending`` and raises :class:`~nini_core.errors.ResolveWithoutWrite`
        otherwise — the runtime's ``resolve_question`` writes the conditional
        row first and only then wakes; a caller skipping the write would strand
        the ledger at ``pending`` while the tool ran on. In-memory managers
        with no ledger keep allowing it.

        Returns whether this call delivered the answer. ``by`` must be a
        connected client (``cli|web|mobile``); ``system`` is reserved for the
        outcomes this module produces itself.

        ``reason`` (T888) is forwarded to the waiter **only** when it is in
        :data:`MODEL_VISIBLE_REASONS` — today only ``no_channel``, an
        environment fact. Any other value is dropped to ``None`` here so a
        decision reason can never reach the model through this path.
        """
        if by not in CLIENT_ANSWERERS:
            log.warning("ignoring question answer with invalid by=%r (%s)", by, request_id)
            return False
        pending = self._pending.get(request_id)
        if pending is None or pending.future.done():
            return False
        if self.get_question is not None:
            row = await self.get_question(request_id)
            if row is None or row.get("status") == "pending":
                raise ResolveWithoutWrite(
                    f"question {request_id} must be closed in the ledger before resolve()"
                )
        try:
            normalized = normalize_answers(answers, pending.questions)
        except QuestionValidationError:
            log.warning("ignoring malformed answers for %s", request_id)
            return False
        visible = reason if reason in MODEL_VISIBLE_REASONS else None
        pending.future.set_result((normalized, by, visible))
        return True

    def expire_session(self, session: str, reason: str = REASON_ABORTED) -> list[str]:
        """Close every pending card of *session* with a system reason.

        Used by abort before the turn task is cancelled, so the waiter observes
        a normal reason instead of a bare ``CancelledError``; the runtime still
        settles rows whose waiter never ran (see ``_settle_pending_questions``).
        """
        expired: list[str] = []
        for request_id, pending in list(self._pending.items()):
            if pending.session != session or pending.future.done():
                continue
            pending.future.set_result((unanswered_answers(pending.questions), "system", reason))
            expired.append(request_id)
        return expired

    def expire(self, request_id: str, reason: str = REASON_TIMEOUT, by: str = "system") -> bool:
        """Close *one* card's waiter — never its siblings (T814).

        The per-card counterpart of :meth:`expire_session`, and the only place
        that decides "this card's tool call is over". The runtime writes and
        announces the row *first* (conditional ``UPDATE ... WHERE
        status='pending'``), so if this call loses a race with the 1800 s timer
        or a real submission, the waiter it wakes is already the loser: the
        manager's own ``_settle`` sees ``changed == False`` and stays silent.
        """
        pending = self._pending.get(request_id)
        if pending is None or pending.future.done():
            return False
        pending.future.set_result((unanswered_answers(pending.questions), by, reason))
        return True

    def clear_session(self, session: str) -> None:
        """Forget a deleted session's cards (rows are deleted with the session)."""
        for request_id, pending in list(self._pending.items()):
            if pending.session != session:
                continue
            if not pending.future.done():
                pending.future.cancel()
            self._pending.pop(request_id, None)

    # -- internals ---------------------------------------------------------
    async def _immediate(
        self,
        session: str,
        questions: list[dict[str, Any]],
        tool_call_id: str | None,
        reason: str,
    ) -> QuestionOutcome:
        """Answer "nobody can decide this" without storing or waiting (§40)."""
        request_id = new_id("qst")
        answers = unanswered_answers(questions)
        if self.publish is not None:
            await self.publish(
                "question.resolved",
                session,
                {
                    "request_id": request_id,
                    "answers": answers,
                    "by": "system",
                    "tool_call_id": tool_call_id,
                    "reason": reason,
                },
            )
        return QuestionOutcome(
            request_id=request_id,
            answers=answers,
            by="system",
            reason=reason,
            tool_call_id=tool_call_id,
        )

    async def _settle(
        self,
        request_id: str,
        *,
        session: str,
        answers: list[list[str]],
        by: str,
        reason: str,
        tool_call_id: str | None,
    ) -> None:
        """Persist (conditionally) and announce a system-closed card.

        The conditional write is what keeps this single-shot: if the runtime
        already closed the row (abort sweep), the write reports no change and
        this manager stays silent instead of publishing a second resolution.

        A write that *raises* is not a win (T914): the probe in
        :mod:`nini_core._settle` reads the row back (shared with the permission
        manager, T920) and only ``WRITTEN`` may be announced.
        """
        settled = Settled(WriteVerdict.WRITTEN)
        if self.persist_resolved is not None:
            settled = await settle_conditionally(
                lambda: self.persist_resolved(request_id, answers, by, reason, "expired"),
                read_back=self.get_question,
                row_id=request_id,
                what=f"question {request_id}",
                logger=log,
            )
        QUESTION_SETTLE_TOTALS[_VERDICT_COUNTER[settled.verdict]] += 1
        if settled.verdict is WriteVerdict.PENDING:
            self._settle_unwritten(request_id, reason=reason, by=by)
            return
        if settled.verdict is WriteVerdict.UNKNOWN:
            # T921: the read-back also failed, so the row may still be pending
            # and the next sweep owns it. Stay silent on the bus (a wrong event
            # cannot be withdrawn) but make the state observable.
            log.warning(
                "question.settle_unwritten{request_id=%s, reason=%s, count=%d} "
                "conditional write failed and read-back failed; the card stays "
                "pending for the next sweep",
                request_id,
                reason,
                QUESTION_SETTLE_TOTALS["question.settle_unwritten"],
            )
            return
        if not settled.may_announce:
            return
        if self.publish is not None:
            await self.publish(
                "question.resolved",
                session,
                {
                    "request_id": request_id,
                    "answers": answers,
                    "by": by,
                    "tool_call_id": tool_call_id,
                    "reason": reason,
                },
            )

    def _settle_unwritten(self, request_id: str, *, reason: str, by: str) -> None:
        """A card whose write failed and that nobody else closed (T914).

        ``changed`` used to be forced to ``True`` here, so a write that never
        landed looked exactly like a won row and the manager published
        ``question.resolved`` anyway. When another writer (abort / restart sweep,
        a real submission) already owned the row that is a *second* event for one
        card: the model is woken twice, every client pops the dialog twice — and
        it happens precisely when storage is unhealthy (``SQLITE_BUSY``, a full
        disk), the moment a duplicate wake is least affordable.

        The probe has already classified the row (:class:`~nini_core._settle.
        WriteVerdict`): ``LOST`` means the winner owns the event and this method
        is never reached; ``UNKNOWN`` is silent too. Only a row that is still
        ``pending`` gets here, and then this manager announced nothing and must
        not pretend it did. Log it, wake the waiter so the tool call cannot hang,
        and leave the row to the next sweep (which announces it once, honestly).
        """
        log.warning(
            "question %s is still pending after a failed write; waking the waiter without "
            "announcing a resolution (the next sweep owns the row and the event)",
            request_id,
        )
        self.expire(request_id, reason=reason, by=by)


def _question_row(request_id: str, pending: PendingQuestion) -> dict[str, Any]:
    return {
        "id": request_id,
        "session": pending.session,
        "message_id": pending.message_id,
        "tool_call_id": pending.tool_call_id,
        "questions": pending.questions,
        "status": "pending",
        "created_at": pending.created_at,
        "expires_at": pending.expires_at,
        "author": pending.author,
    }


__all__ = [
    "CLIENT_ANSWERERS",
    "CLIENT_REASONS",
    "DEFAULT_QUESTION_TIMEOUT",
    "MAX_DESCRIPTION_CHARS",
    "MAX_HEADER_CHARS",
    "MAX_LABEL_CHARS",
    "MAX_OPTIONS",
    "MAX_QUESTIONS",
    "MAX_QUESTION_CHARS",
    "MODEL_VISIBLE_REASONS",
    "QUESTION_SETTLE_TOTALS",
    "CardClose",
    "PendingQuestion",
    "QuestionManager",
    "QuestionOutcome",
    "QuestionValidationError",
    "REASON_ABORTED",
    "REASON_LOOP",
    "REASON_NO_CHANNEL",
    "REASON_RESTART",
    "REASON_TIMEOUT",
    "SYSTEM_REASONS",
    "UNANSWERED",
    "format_answer_output",
    "normalize_answers",
    "normalize_questions",
    "unanswered_answers",
]
