"""Typed errors raised by the core engine.

The service maps these to HTTP status codes; they are deliberately small and
stable so `apps/nini-service` never has to import core internals. The
"not found" errors also derive from :class:`LookupError`, which is what the
service's route helpers already catch (`except (LookupError, KeyError)`), so a
missing session becomes a 404 instead of a 500.
"""

from __future__ import annotations


class NiniError(Exception):
    """Base class for every core error."""

    code = "nini_error"
    http_status = 500

    def __init__(self, message: str = "", *, code: str | None = None) -> None:
        super().__init__(message or self.__class__.__name__)
        if code is not None:
            self.code = code


class SessionNotFound(NiniError, LookupError):
    code = "session_not_found"
    http_status = 404


class MessageNotFound(NiniError, LookupError):
    code = "message_not_found"
    http_status = 404


class PermissionNotFound(NiniError, LookupError):
    code = "permission_not_found"
    http_status = 404


class QuestionNotFound(NiniError, LookupError):
    code = "unknown_question"
    http_status = 404


class SessionBusy(NiniError):
    """A turn is already running for this session.

    ``str(exc)`` stays the session id (older callers log it that way), but the
    session and how long it has been running are attributes so the HTTP layer can
    answer ``409 {"code": "session_busy", "running_ms": N}`` instead of a bare id.
    """

    code = "session_busy"
    http_status = 409

    def __init__(self, session_id: str = "", *, running_ms: int | None = None) -> None:
        super().__init__(session_id)
        self.session = session_id
        self.running_ms = running_ms


class CompactRunning(NiniError):
    """A `/compact` is already summarising this session.

    `Agent.compact` holds one lock per session: two clicks must not each spend a
    model call on the same transcript (and the second result would overwrite the
    first with a summary of a segment that is already summarised). The service
    answers ``409 {"code": "compact_running"}``; nothing has changed on disk.
    """

    code = "compact_running"
    http_status = 409


class NothingToCompact(NiniError):
    """Fewer than two request units would be folded into the summary.

    Summarising one unit saves nothing and would replace a verbatim message with
    a paraphrase of itself. The service answers ``400
    {"code": "nothing_to_compact"}`` and keeps the session untouched.
    """

    code = "nothing_to_compact"
    http_status = 400


class CompactFailed(NiniError):
    """The summarisation call failed or returned nothing usable.

    Compaction is all-or-nothing: `Agent.compact` writes the new floor and
    summary only after a non-empty answer came back, so this error means the
    session is **exactly** as it was (service: ``502 compact_failed``).
    """

    code = "compact_failed"
    http_status = 502

    def __init__(self, message: str = "", *, detail: str = "") -> None:
        super().__init__(message)
        self.detail = detail


class ResolveWithoutWrite(NiniError):
    """A manager's ``resolve()`` was called before the row was closed (T923).

    The conditional write in the store is the single authority for a
    permission/question decision: the REST route and the timeout path write the
    row first, and only then wake the waiter. A caller that skips the write
    would wake a tool with an approval the ledger never recorded. When a
    read-back hook is wired the manager verifies the row is no longer
    ``pending`` and raises this error instead of silently waking or
    announcing. In-memory managers with no ledger still allow ``resolve()`` —
    there is no row to be out of sync with.
    """

    code = "resolve_without_write"
    http_status = 409


class StoreBusy(NiniError):
    """A write ran out of its path's budget before it could touch the file.

    The same ``database is locked`` is a *delay* for a turn and a *refusal* for
    an HTTP request: nobody is waiting on a turn's bookkeeping write (the user
    is watching the stream), while a client is waiting on ``POST /api/sessions``
    or ``.../prompt``. So the patience is injected per path
    (``nini_core.store.BusyWriteBudget``) and this error only exists to say
    "the budget given to *this* write is spent".

    The service answers ``503 {"code": "store_busy", "retry_after_ms": N,
    "waited_ms": N}`` — never a ``500`` (nothing is broken) and never a silent
    success (nothing was written). ``waited_ms`` is measured, not the budget;
    the two differ whenever the file freed up late inside an attempt.
    """

    code = "store_busy"
    http_status = 503

    def __init__(
        self,
        message: str = "",
        *,
        budget: str = "",
        attempts: int = 0,
        waited_ms: int = 0,
        retry_after_ms: int = 1000,
    ) -> None:
        super().__init__(message)
        #: ``turn`` or ``request``: which budget ran out.
        self.budget = budget
        #: Refusals absorbed before giving up (``1`` = the write never retried).
        self.attempts = attempts
        #: Actual time spent trying, from the first attempt to the last refusal.
        self.waited_ms = waited_ms
        #: What the client is told to wait before retrying.
        self.retry_after_ms = retry_after_ms


class DuplicateEvent(NiniError):
    """The same ``seq`` was appended twice.

    Sequence numbers are assigned by the bus, never by callers, so a conflict
    means two writers share one log (two daemons on one database) or a bug.
    Silently overwriting would corrupt replay for every client, so the store
    refuses the write and the caller sees this error instead.
    """

    code = "duplicate_event"
    http_status = 409


class QueueFull(NiniError):
    """The per-session prompt queue already holds :data:`QUEUE_MAX` items.

    Queueing is an explicit opt-in (``POST /api/sessions/{id}/prompt`` with
    ``queue=true``): the client asked for "run this after the current turn", and
    a queue that grows without bound is a memory leak in a long-lived daemon.
    The service answers ``429 {"code": "queue_full"}`` and the client decides
    whether to retry or surface the message now.
    """

    code = "queue_full"
    http_status = 429


class PromptKeyConflict(NiniError):
    """A ``client_request_id`` was presented with a different prompt body.

    A retry must be byte-identical to the original: reusing an idempotency key
    for a different text/attachments would silently answer "already sent" for a
    message the user never sent.
    """

    code = "prompt_key_conflict"
    http_status = 409


class SkillNotFound(NiniError):
    """A prompt referenced `@skill:<name>` but no such skill is installed.

    The service answers ``400 {"code": "skill_not_found"}``: a typo in a skill
    reference must be visible before a turn spends model tokens on a prompt that
    silently lost its context.
    """

    code = "skill_not_found"
    http_status = 400

    def __init__(self, name: str = "") -> None:
        super().__init__(f"unknown skill: {name}" if name else "unknown skill")
        self.name = name


class SkillDenied(NiniError):
    """A referenced/loaded skill is denied by its frontmatter ``permission: deny``.

    The service answers ``400 {"code": "skill_denied"}``. Distinct from an
    approval refusal at the ``skill`` tool (which returns a structured
    ``ToolResult`` with the same code): this one fails the prompt before a turn
    starts, exactly like :class:`SkillNotFound`.
    """

    code = "skill_denied"
    http_status = 400

    def __init__(self, name: str = "", *, reason: str = "") -> None:
        message = f"skill denied: {name}" if name else "skill denied"
        if reason:
            message = f"{message} ({reason})"
        super().__init__(message)
        self.name = name
        self.reason = reason


class SkillSourceUnavailable(NiniError):
    """A remote skill source failed *and* there is no cached snapshot to fall back on.

    Deliberately distinct from :class:`SkillNotFound`: "this source is down and
    has never worked" is an operator problem, not a typo in the user's prompt.
    The registry degrades to whatever sources *did* answer, so a dead remote
    never breaks a turn that does not need it.
    """

    code = "skill_source_unavailable"
    http_status = 503

    def __init__(self, source_id: str = "", detail: str = "") -> None:
        super().__init__(f"skill source {source_id!r} unavailable: {detail}".strip())
        self.source_id = source_id


class PathEscape(NiniError):
    """A tool tried to touch a path outside the workspace root."""

    code = "path_escape"
    http_status = 400


class ToolFailure(NiniError):
    code = "tool_failure"
    http_status = 400


class ProviderFailure(NiniError):
    code = "provider_failure"
    http_status = 502


class AgentFailure(NiniError):
    code = "agent_failure"
    http_status = 500

    def __init__(
        self,
        message: str = "",
        *,
        code: str | None = None,
        detail: str = "",
        partial: bool = False,
    ) -> None:
        super().__init__(message, code=code)
        #: Raw provider/transport summary, kept for the ``error`` event and the
        #: daemon log. The human ``message`` is what clients show.
        self.detail = detail
        #: ``True`` when the turn died *after* part of the answer had already
        #: streamed: the already-emitted parts stay, and the request is safe to
        #: retry as a new message.
        self.partial = partial
