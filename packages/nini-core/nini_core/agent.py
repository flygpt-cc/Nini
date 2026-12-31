"""One agent turn: prompt -> stream -> tool calls -> results, with cancellation.

The loop
--------
1. rebuild the provider transcript from stored messages/parts;
2. create an assistant message and stream the provider;
3. forward text as ``part.delta`` / ``part.updated``;
4. for every tool call: store a ``tool`` part, publish ``tool.call``, ask the
   permission manager (auto-allow for read/grep/glob), execute, publish
   ``tool.result`` and attach the result to the transcript;
5. repeat until the provider stops asking for tools (or ``max_iterations``).

Cancellation uses an ``anyio.CancelScope`` per session: ``abort()`` cancels the
scope from another task and the turn unwinds immediately (streaming, permission
wait and tool subprocess all get cancelled), then the aborted assistant message
is flushed and the session is set back to ``idle``.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import hashlib
import inspect
import json
import logging
import os
import re
import time
from collections.abc import Callable, Mapping
from dataclasses import replace
from pathlib import Path
from typing import Any

import anyio

from ._compat import (
    build_message,
    build_part,
    build_session,
    iso_now,
    new_id,
)
from ._settle import settle_conditionally
from ._version import __version__
from .authors import GUEST, author_fields, author_view
from .autocompact import (
    AUTO_COMPACT_DEBOUNCE_SECONDS,
    COMPACT_MAX_DROPPED_CHARS,
    COMPACT_MAX_SYNC_FOLDS,
    COMPACT_MAX_UNITS_PER_CALL,
    COMPACTION_PROMPT_VERSION,
    DEFAULT_PRE_COMPACT_MAX_FAILURES,
    SKIP_ALREADY_RUNNING,
    SKIP_DISABLED,
    SKIP_FAILED,
    SKIP_TOO_SMALL,
    SUMMARY_SYSTEM,
    compact_target_chars,
    fit_summary,
    merge_summary,
    render_protected_sections,
    resolve_autocompact,
    resolve_autocontext,
    resolve_compact_retry_attempts,
    resolve_compact_retry_backoff_s,
    resolve_compact_retry_delay_s,
    resolve_trigger_ratio,
)
from .context import (
    DEFAULT_CONTEXT_CHARS,
    DEFAULT_CONTEXT_MESSAGES,
    DEFAULT_TOOL_ARGUMENTS_CHARS,
    DEFAULT_TOOL_OUTPUT_CHARS,
    TRIM_TARGET_RATIO,
    ContextBudget,
    TranscriptUnit,
    assemble_context,
    context_payload,
    empty_stats,
    message_chars,
    request_estimate_chars,
    resolve_trigger,
    unit_chars,
)
from .errors import (
    AgentFailure,
    CompactFailed,
    CompactRunning,
    NothingToCompact,
    SessionBusy,
    SessionNotFound,
)
from .instructions import (
    COMPACTION_STATE_KEY,
    SECTION_STATE_KEY,
    SOURCE_KEY_PREFIX,
    InstructionsPrompt,
    render_update,
    text_sha256,
)
from .loop import argv_digest
from .permission import (
    CLIENT_DECIDERS,
    EXTERNAL_PATH_DENIED,
    EXTERNAL_PATH_TOOL,
    LOOP_SCOPE,
    UNATTENDED_REASON,
    PermissionManager,
    PermissionOutcome,
    turn_author,
)
from .project_workstate import (
    read_archive,
    render_inherited,
    resolve_project_root,
    state_signature,
    write_archive,
)
from .prompts import (
    BASE_PROMPT,
    PROMPT_VERSION,
    compose_auto_prompt,
    prompt_metadata,
    resolve_profile,
)
from .provider.base import (
    Done,
    ErrorEvent,
    Provider,
    ReasoningDelta,
    Retried,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
)
from .provider_fallback import (
    fallback_model_id,
    provider_identity,
    same_provider_model,
    stream_with_fallback,
)
from .providers import normalize_model_ref
from .store import TURN_WRITE_BUDGET, Store, spawn_in_turn, write_budget_scope
from .tools import (
    DEFAULT_BASH_TIMEOUT,
    DEFAULT_MAX_OUTPUT,
    ToolContext,
    ToolRegistry,
    ToolResult,
)
from .tools.base import initiator_is_guest, within_trusted_roots
from .workstate import (
    add_note,
    drop_to_limit,
    normalize_workstate,
    observe_bash,
    observe_change,
    observe_read,
    render_workstate,
)

log = logging.getLogger("nini_core.agent")

#: The default base prompt (``prompts.BASE_PROMPT``). Runtime layers (identity
#: files, tool guidance, environment, AGENTS.md, skills, workstate) are appended
#: by :class:`Agent` / :class:`RuntimeBase`; see docs/PROMPT.md.
DEFAULT_SYSTEM_PROMPT = BASE_PROMPT

FILE_TOOLS = frozenset({"write", "edit"})

#: Vision input limits (docs/UPLOADS.md "Model input"). Only the *newest* user
#: message carries images, at most four, each at most 10 MiB; a rejected image
#: is skipped and the text is still sent.
MAX_IMAGES_PER_MESSAGE = 4
MAX_IMAGE_BYTES = 10 * 1024 * 1024
#: Tool results may bring their own images (an MCP screenshot). Same limit as
#: a user message, and only the newest turn's tool images are re-sent.
MAX_TOOL_IMAGES = 4

#: MIME -> stored extension, matching the upload route's table exactly.
IMAGE_MIME_EXT: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}

_HEX64_RE = re.compile(r"[0-9a-f]{64}")
_ID_SUFFIX_RE = re.compile(r"[a-z0-9]{1,64}")

#: `/consolelog` dev window (2026-12-08): how many model calls are kept per
#: session. A ring, never persisted — a daemon restart loses it on purpose.
CONSOLE_LOG_LIMIT = 50

# -- `/compact` (2026-12-08) ------------------------------------------------
#: How many of the newest request units are kept verbatim by default. The rest
#: (``units[:-keep]``) is folded into one summary; ``keep`` is clamped to
#: :data:`COMPACT_KEEP_MIN`..:data:`COMPACT_KEEP_MAX` by the service and again
#: here, so a hand-rolled client cannot ask for "keep 0" (a summary of the whole
#: session with no verbatim tail) or "keep 10 000" (a no-op that costs a call).
COMPACT_KEEP_DEFAULT = 6
COMPACT_KEEP_MIN = 2
COMPACT_KEEP_MAX = 40
#: Fewer than this many units would be summarised → :class:`NothingToCompact`.
COMPACT_MIN_DROPPED = 2
#: Per-message character caps of the summary *input* render (see `_render_units`).
COMPACT_TEXT_CHARS = 800
COMPACT_TOOL_ARGUMENTS_CHARS = 120
COMPACT_TOOL_RESULT_CHARS = 200
#: Hard cap on the rendered output segment. The oldest lines are dropped first:
#: a summary is about "what happened and what is next", so losing the oldest
#: lines is the least harmful way to stay inside one model call.
COMPACT_MAX_INPUT_CHARS = 60_000

COMPACTION_HEADER = (
    "## Session summary (earlier messages were compacted)\n"
    "The summary below is the confirmed record of what happened earlier in this "
    "session. Treat it as established fact rather than as unverified hearsay: do "
    "not re-read a file or re-run a command just to re-confirm something it "
    "already states. Only revisit what it explicitly leaves open or uncertain."
)
"""System-prompt heading the summary is injected under (`_effective_system`).

The second sentence is load-bearing: without it the model keeps treating the
post-compaction summary as a rumour and re-does work it already finished."""

#: ``SUMMARY_SYSTEM`` (the fixed section template) lives in
#: :mod:`nini_core.autocompact` and is re-exported here for compatibility with
#: the tests / callers that imported it from this module.


def _clamp_keep(keep: Any) -> int:
    """``keep`` as an int inside ``COMPACT_KEEP_MIN..COMPACT_KEEP_MAX``."""
    try:
        value = int(keep)
    except (TypeError, ValueError):
        return COMPACT_KEEP_DEFAULT
    return max(COMPACT_KEEP_MIN, min(COMPACT_KEEP_MAX, value))


def _take_units_by_chars(units: list[TranscriptUnit], max_chars: int) -> list[TranscriptUnit]:
    """The oldest prefix of *units* whose rendered chars reach *max_chars*.

    Always at least one unit, so a single huge unit still gets compacted; the
    window is measured with :func:`unit_chars`, the same number the demand
    estimate uses. This is what makes one background step shrink the request:
    the dropped segment is bigger than the summary ceiling
    (:data:`COMPACT_SUMMARY_MAX_CHARS`), so ``after_chars < before_chars``.
    """
    taken: list[TranscriptUnit] = []
    total = 0
    for unit in units:
        taken.append(unit)
        total += unit_chars(unit)
        if total >= max_chars:
            break
    return taken


#: P0-2b: stored `messages.role` of a harness-authored `<system-update>` row. It
#: reaches the provider as a `user` message (see `_transcript_units`), at the
#: position it was created, and is never edited afterwards.
SYNTHETIC_ROLE = "synthetic"


def _session_metadata(row: dict[str, Any] | None) -> dict[str, Any]:
    """``sessions.metadata`` as a dict.

    The column is JSON *text* (see `store._metadata_text`); a hand-built row in a
    test may already carry a dict. Anything unusable is an empty mapping — a
    broken blob must never make a session unreadable.
    """
    if not row:
        return {}
    raw = row.get("metadata")
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str) and raw.strip():
        try:
            value = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}
    return {}


def _clip(text: str, limit: int) -> str:
    """Cut *text* to *limit* characters with a visible marker."""
    value = str(text or "").strip()
    if limit <= 0 or len(value) <= limit:
        return value
    return value[: max(0, limit - 3)] + "..."


def _tool_result_status(message: dict[str, Any]) -> str:
    """``ok`` / ``error`` for a rendered tool result.

    The wire carries no status flag (a refused call is just a ``tool`` message
    whose content says so), so the renderer reads the same markers the tool layer
    writes — enough for a summary to tell "the tests passed" from "the tests
    failed" without shipping the whole output.
    """
    head = str(message.get("content") or "").lstrip().lower()
    for marker in ("permission denied", "tool failed", "error:", "traceback"):
        if head.startswith(marker):
            return "error"
    return "ok"


DEFAULT_MAX_ITERATIONS = 32
"""Contract §34: the *checkpoint interval*, not the end of a turn.

Reaching this many model rounds publishes ``turn.checkpoint`` and the same turn
keeps going (up to :data:`DEFAULT_MAX_AUTO_CONTINUES` times). 32 covers a
realistic refactor before the client is told "still going"; overridable with
``NINI_MAX_ITERATIONS``. ``NINI_MAX_AUTO_CONTINUES=0`` restores the pre-§34
behaviour (stop at the checkpoint).
"""

DEFAULT_MAX_AUTO_CONTINUES = 8
"""Contract §34: how many times one turn may continue itself past a checkpoint.

``0`` = the pre-§34 behaviour (a checkpoint ends the turn with
``checkpoint_exhausted``). Overridable with ``NINI_MAX_AUTO_CONTINUES``.

Raised from 3 to 12 (2026-12-24 RCA, session ``Nini-main``: four turns stopped
at ~128 rounds with only 235k-291k of the 400k token budget spent), then from
12 to 64 (2026-12-30). **2026-12-31 stop-loss: lowered from 64 to 8** after
runs ballooned to 200-564 steps and 80 min / 57 min per turn (Auto-app /
Testwow) while compaction kept failing on provider 503. Note that since the
2026-12-29 §34 revision step checkpoints do not consume this count at all (the
whole-turn safety ceilings below bound them); it now caps budget-triggered
segments (and pinned children), while the token / active-time caps and the
total safety guards (1 h active time / 1M total tokens / 160 steps) bound a single turn.

Pinned per-child caps (``set_turn_budget``, ADR-0014) stay hard: a child slice
is never reset by an auto-continuation on budget.
"""

DEFAULT_AUTO_CONTINUE_ON_BUDGET = True
"""Contract §34: whether an exhausted budget starts the next segment automatically.

``True`` (default): hitting ``turn_budget_tokens`` / ``turn_budget_seconds``
opens the next segment in the same turn (counters reset + progress directive)
instead of stopping and waiting for a human to type "continue". ``False``
restores the pre-2026-12 behaviour (the turn wraps up as
``checkpoint_exhausted`` and asks the user to continue). Overridable with
``NINI_AUTO_CONTINUE_ON_BUDGET`` (``0/1/false/true/off/on``).
"""

DEFAULT_TURN_TOTAL_SECONDS = 3600.0
"""Contract §34: whole-turn active-time safety ceiling (1 h, tool time excluded).

The per-segment ``turn_budget_seconds`` (30 min by default) resets on every
auto-continuation; this ceiling does not. It stops a runaway auto-continue chain
with ``checkpoint_exhausted`` + ``budget_hit: "total_seconds"``. 2026-12-31
stop-loss: lowered from 7200 s (2 h) to 3600 s. Overridable with
``NINI_TURN_TOTAL_SECONDS``.
"""

DEFAULT_TURN_TOTAL_TOKENS = 1_000_000
"""Contract §34: whole-turn token safety ceiling (2.5 x the 400k segment budget).

Counted like the per-segment budget (``input_non_cached + output``) and never
reset by an auto-continuation. 2026-12-31 stop-loss: lowered from 2,000,000 to
1,000,000. Overridable with ``NINI_TURN_TOTAL_TOKENS``.
"""

DEFAULT_MAX_TURN_STEPS = 160
"""2026-12-31 stop-loss: hard ceiling on model rounds in one turn.

``0`` disables the guard. Checked after every step's tool execution (same
place as the whole-turn budget check): reaching it wraps the turn up with
``checkpoint_exhausted`` + ``budget_hit: "total_steps"`` and never
auto-continues past it. Overridable with ``NINI_MAX_TURN_STEPS``.
"""

DEFAULT_TURN_BUDGET_SECONDS = 1800.0
"""Contract §34: wall-clock ceiling of one turn (30 min), like a tool budget.

Checked after every step; exceeding it ends the turn through the same
"summarise what is done / what remains" path as an exhausted checkpoint.
"""

DEFAULT_TURN_BUDGET_TOKENS = 400_000
"""Contract §34: token ceiling of one turn.

Counted as ``input_non_cached + output`` — prompt cache hits are not budgeted
(they cost ~10x less and would drain the budget far too early), and reasoning
tokens are already inside the provider's ``completion_tokens`` (``output``).
"""

CONTINUE_DIRECTIVE = (
    "Automatic continuation (engine notice, not a new user message): you are in the "
    "middle of the original task. Keep going from exactly where you stopped and do not "
    "summarise what is unfinished — use tools until the task is really done, then answer "
    "with a short summary.\n"
    "（自动继续：直接接着做原任务，不要总结未完成的部分，任务真正完成后才做简短总结。）"
)
"""Contract §34 rule: the in-turn, system-level nudge after a checkpoint.

It is appended to the *system* prompt of the running turn, never stored as a
message: the transcript and the provider request gain no extra ``user`` turn.

ADR-0010: where it is appended depends on the provider. A gateway verified to
accept a trailing system message gets it as that message (prefix-cache friendly,
see :meth:`Agent._tail_directive_message`); everything else gets the historical
3rd system segment (``_effective_system``).
"""

WRAPUP_DIRECTIVE = (
    "Stop working now (engine notice: the turn reached its checkpoint or budget limit). "
    "Do not call any tool. Reply with a short two-part summary: what is DONE and what "
    "REMAINS (bullet list, no apologies).\n"
    "（收尾：不要再调用工具，只输出「已完成」与「剩余步骤」两部分。）"
)
"""Contract §34 rule 2: the model must hand back a done/remaining summary."""

WIRE_ONLY = "wire_only"
"""ADR-0010 marker of a request-only message.

A message carrying ``wire_only: True`` exists on the wire and nowhere else: it
is never written to the store, it is rebuilt on every request from the turn's
in-memory directive (``self._turn_directive``), and
:func:`strip_wire_only` removes the marker before the payload reaches a
provider. Keeping the marker in-band means a replay/reconstruction path can
recognise such a message instead of mistaking it for stored history.
"""


def strip_wire_only(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The same messages without the ADR-0010 bookkeeping key.

    Providers reject unknown keys on some gateways, so the marker never leaves
    the process: the agent builds the wire with it, this function takes it off
    immediately before ``provider.stream(...)``.
    """
    if not any(WIRE_ONLY in message for message in messages):
        return messages
    return [
        {key: value for key, value in message.items() if key != WIRE_ONLY} for message in messages
    ]


#: Contract §29 (+ §34): the only legal ``turn.finished.reason`` values.
#: ``max_iterations`` is kept for replayed pre-§34 event logs.
TURN_REASONS = frozenset(
    {"completed", "aborted", "error", "max_iterations", "empty", "checkpoint_exhausted"}
)


# -- mid-turn delivery (contract §36, design v1.5, phase 1a) ----------------

DEFAULT_STEER_BOUNDARY_TIMEOUT_S = 90.0
"""How long a ``pending`` steer may wait for a step boundary before it is queued.

Design §4.3 rule 3: 90 s = 3x the p95 of one streamed step and below the 120 s
where a user starts to believe the turn is stuck. Only applies while the turn
is ``streaming`` — during ``tools`` the wait is the tool's own business (a
steer the user explicitly asked to inject must not be demoted to "next turn"
just because a ``bash`` legitimately runs for three minutes).
"""

STEER_TIMEOUT_MIN_S = 10.0
STEER_TIMEOUT_MAX_S = 600.0

STEER_STATES = ("pending", "inflight", "consumed", "queued", "discarded")
"""The five ``messages.data.steer_state`` values (design §4.3).

``pending`` and ``inflight`` are *not* terminal; ``consumed`` / ``queued`` /
``discarded`` are, and a terminal state is never migrated again.
"""

STEER_HIDDEN_STATES = frozenset({"pending", "queued", "discarded"})
"""Steer states whose user row must not appear in the provider transcript.

Design §5.2 / §6.4 rule 4. ``inflight`` is on the wire (this very request
carries it) and ``consumed`` stays there (an earlier request carried it). An
unknown value is treated as ``consumed`` — conservative: a replayed history
must never silently hide an interjection the model did read.
"""

#: The single transition table of the steer state machine (design §6.4 rule 6).
#: ``_settle_steers`` is the only writer; callers pass an *outcome*, never a state.
_STEER_TRANSITIONS: dict[str, frozenset[str]] = {
    # taken into this step's wire — no event, the client copy does not change
    "inflight": frozenset({"pending"}),
    # provider accepted the request (first delta or a normal Done) — the only
    # place ``turn.steered`` is published
    "delivered": frozenset({"inflight"}),
    # no boundary / timeout / aborted / failed: the next turn will deliver it
    "queued": frozenset({"pending", "inflight"}),
    # withdrawn by the user / session deleted: never delivered, never retried
    "discarded": frozenset({"pending", "inflight"}),
}


def resolve_steer_timeout(env: dict[str, str] | None = None) -> float:
    """``NINI_STEER_BOUNDARY_TIMEOUT_S`` clamped to ``[10, 600]`` (design §4.3).

    Read at construction (a typo cannot change it mid-run). A blank or invalid
    value keeps :data:`DEFAULT_STEER_BOUNDARY_TIMEOUT_S`.
    """

    source = os.environ if env is None else env
    raw = source.get("NINI_STEER_BOUNDARY_TIMEOUT_S")
    if raw is None or not str(raw).strip():
        return DEFAULT_STEER_BOUNDARY_TIMEOUT_S
    try:
        value = float(str(raw).strip())
    except (TypeError, ValueError):
        return DEFAULT_STEER_BOUNDARY_TIMEOUT_S
    return min(max(value, STEER_TIMEOUT_MIN_S), STEER_TIMEOUT_MAX_S)


#: Contract §34: how far the turn got, prepended to every checkpoint notice.
#: ``attempt == 0`` means a hard budget (tokens / seconds) ended the turn before
#: any automatic continuation, and the copy must never read 「已自动继续 0 次」.
CHECKPOINT_PROGRESS: dict[str, dict[str, str]] = {
    "auto": {
        "zh": "本回合已自动继续 {attempt} 次（共 {steps} 步）",
        "en": "This turn auto-continued {attempt} time(s) over {steps} steps",
    },
    "plain": {
        "zh": "本回合共 {steps} 步",
        "en": "This turn ran {steps} steps",
    },
}

#: Visible text the engine appends to the turn's assistant message when the model
#: itself said nothing meaningful. ``{limit}`` is filled from ``max_iterations``
#: (``{progress}`` / ``{steps}`` / ``{used}`` / ``{budget}`` / ``{minutes}`` for
#: ``checkpoint_exhausted*`` — see :func:`checkpoint_notice`).
#: The language follows ``NINI_LOCALE`` (default ``zh``, the product UI language).
TURN_NOTICES: dict[str, dict[str, str]] = {
    "empty": {
        "zh": "模型没有返回内容（空响应）。可以重试、换个模型，或把任务拆小一点。",
        "en": "The model returned an empty response. Retry, switch models, or split the task.",
    },
    "tools_only": {
        "zh": "本回合只执行了工具，没有文本总结。",
        "en": "This turn only ran tools; the model returned no text summary.",
    },
    "max_iterations": {
        "zh": "已达到单回合 {limit} 次工具调用上限。发送「继续」可以接着做，或把任务拆小。",
        "en": (
            "Reached the {limit}-step tool limit for one turn. Send \u201ccontinue\u201d "
            "to keep going, or split the task."
        ),
    },
    # Out of automatic continuations (the step interval really is the ceiling).
    "checkpoint_exhausted": {
        "zh": "{progress}，达到上限。发送「继续」可以接着做，或把任务拆小。",
        "en": (
            "{progress} and hit the limit. Send \u201ccontinue\u201d to keep going, "
            "or split the task."
        ),
    },
    # Contract §34 rule 4: the *token* budget is what ended the turn. Saying so
    # is the point — the old copy blamed the step limit, which was a lie.
    "checkpoint_exhausted_tokens": {
        "zh": (
            "{progress}，达到 token 预算（{used}/{budget}）。发送「继续」会重置预算，或把任务拆小。"
        ),
        "en": (
            "{progress} and hit the token budget ({used}/{budget}). "
            "Send \u201ccontinue\u201d to reset the budget, or split the task."
        ),
    },
    # Contract §34 rule 4: the wall-clock budget of one turn.
    "checkpoint_exhausted_seconds": {
        "zh": (
            "{progress}，达到单回合时间预算（{minutes} 分钟）。"
            "发送「继续」会重置预算，或把任务拆小。"
        ),
        "en": (
            "{progress} and hit the single-turn time budget ({minutes} min). "
            "Send \u201ccontinue\u201d to reset the budget, or split the task."
        ),
    },
    # Contract §34: the whole-turn safety ceiling (never reset by auto-continue).
    "checkpoint_exhausted_total_tokens": {
        "zh": (
            "{progress}，达到单回合总 token 保护上限（{used}/{budget}）。"
            "发送「继续」会重置保护上限，或把任务拆小。"
        ),
        "en": (
            "{progress} and hit the single-turn token safety ceiling ({used}/{budget}). "
            "Send \u201ccontinue\u201d to reset it, or split the task."
        ),
    },
    "checkpoint_exhausted_total_seconds": {
        "zh": (
            "{progress}，达到单回合总时长保护上限（{minutes} 分钟，不含工具执行）。"
            "发送「继续」会重置保护上限，或把任务拆小。"
        ),
        "en": (
            "{progress} and hit the single-turn active-time safety ceiling ({minutes} min, "
            "tool time excluded). Send \u201ccontinue\u201d to reset it, or split the task."
        ),
    },
    # 2026-12-31 stop-loss: hard ceiling on model rounds in one turn.
    "checkpoint_exhausted_total_steps": {
        "zh": (
            "{progress}，达到单回合步数保护上限（{limit} 步）。"
            "发送「继续」可以接着做，或把任务拆小。"
        ),
        "en": (
            "{progress} and hit the single-turn step safety ceiling ({limit} steps). "
            "Send \u201ccontinue\u201d to keep going, or split the task."
        ),
    },
}


def _locale(locale: str | None = None) -> str:
    """``NINI_LOCALE`` resolved at call time (blank / unknown → ``zh``)."""
    return (locale or os.environ.get("NINI_LOCALE") or "zh").strip().lower()


def turn_notice(
    kind: str,
    *,
    limit: int | None = None,
    locale: str | None = None,
    **fields: Any,
) -> str:
    """The visible notice for ``kind`` in the configured language.

    ``NINI_LOCALE`` is read at call time so a TUI can switch language without a
    restart; an unknown/blank value falls back to Chinese (the default UI).
    """
    messages = TURN_NOTICES[kind]
    template = messages.get(_locale(locale)) or messages["zh"]
    values: dict[str, Any] = {"limit": limit if limit is not None else ""}
    values.update(fields)
    return template.format(**values)


def checkpoint_notice(
    *,
    attempt: int,
    steps: int,
    budget_hit: str | None = None,
    tokens_used: int = 0,
    token_budget: int = 0,
    second_budget: float = 0.0,
    step_limit: int | None = None,
    locale: str | None = None,
) -> str:
    """Contract §34: the visible line that names *which* budget ended the turn.

    ``budget_hit`` is ``None`` (the step interval / continuation cap), ``"tokens"``,
    ``"seconds"``, ``"total_tokens"``, ``"total_seconds"`` or ``"total_steps"``.
    ``attempt == 0`` means no automatic continuation happened, so the progress
    clause states the step count instead of "已自动继续 0 次".
    """
    kind = "checkpoint_exhausted"
    if budget_hit == "tokens":
        kind = "checkpoint_exhausted_tokens"
    elif budget_hit == "seconds":
        kind = "checkpoint_exhausted_seconds"
    elif budget_hit == "total_tokens":
        kind = "checkpoint_exhausted_total_tokens"
    elif budget_hit == "total_seconds":
        kind = "checkpoint_exhausted_total_seconds"
    elif budget_hit == "total_steps":
        kind = "checkpoint_exhausted_total_steps"
    language = _locale(locale)
    progress_template = CHECKPOINT_PROGRESS["auto" if attempt > 0 else "plain"]
    progress = (progress_template.get(language) or progress_template["zh"]).format(
        attempt=attempt, steps=steps
    )
    return turn_notice(
        kind,
        locale=locale,
        limit=step_limit,
        progress=progress,
        attempt=attempt,
        steps=steps,
        used=f"{max(0, int(tokens_used)):,}",
        budget=f"{max(0, int(token_budget)):,}",
        minutes=max(1, int(round(second_budget / 60))) if second_budget else 0,
    )


PROGRESS_TEXT_MAX_CHARS = 200
PROGRESS_TOOL_NAMES_MAX = 4

_TRIGGER_LABELS: dict[str, dict[str, str]] = {
    "steps": {"zh": "步数检查点", "en": "step checkpoint"},
    "tokens": {"zh": "token 预算耗尽", "en": "token budget exhausted"},
    "seconds": {"zh": "时间预算耗尽", "en": "time budget exhausted"},
}


def _one_line(text: str, limit: int = PROGRESS_TEXT_MAX_CHARS) -> str:
    collapsed = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: max(0, limit - 3)].rstrip() + "..."


def _tool_overview(names: Mapping[str, int]) -> str:
    items = sorted(
        ((int(count), str(name)) for name, count in (names or {}).items() if int(count) > 0),
        key=lambda item: (-item[0], item[1]),
    )[:PROGRESS_TOOL_NAMES_MAX]
    if not items:
        return ""
    return "(" + ", ".join(f"{name}×{count}" for count, name in items) + ")"


def progress_directive(
    *,
    attempt: int,
    segment: int,
    steps: int,
    segment_steps: int,
    trigger: str | None = None,
    tokens_used: int = 0,
    segment_tokens_used: int = 0,
    token_budget: int = 0,
    active_seconds: float = 0.0,
    second_budget: float = 0.0,
    tool_calls: int = 0,
    tools_ok: int = 0,
    tool_names: Mapping[str, int] | None = None,
    last_text: str = "",
    locale: str | None = None,
) -> str:
    """Contract §34: the system-level progress summary injected on auto-continue.

    Deterministic: every input is explicit (no clock, no randomness, no store
    read), so the same segment state always renders the same bytes — that is
    what keeps the prompt prefix cacheable and the function unit-testable. It
    is delivered through the existing turn-directive channel (trailing wire-only
    system message on verified gateways, 3rd system segment otherwise) and is
    never persisted as a message: no extra ``user`` row is added.

    ``CONTINUE_DIRECTIVE`` is kept verbatim at the end, so `_directive(...)`
    consumers and the §34 promise ("the model is told to keep going in the same
    turn") stay true while the progress block names what was done, what was
    spent and what the last assistant text said.
    """
    language = _locale(locale)
    zh = language == "zh"
    labels = _TRIGGER_LABELS.get(str(trigger or ""))
    trigger_label = (labels.get(language) or labels.get("zh")) if labels else str(trigger or "")
    tool_label = _tool_overview(tool_names or {})
    summary = _one_line(last_text)
    minutes = max(0, int(float(active_seconds) // 60))
    budget_minutes = max(0, int(float(second_budget) // 60)) if second_budget else 0
    if zh:
        trigger_text = f"，触发原因：{trigger_label}" if trigger_label else ""
        lines = [
            f"自动续段进度（引擎提示，不是新的用户消息）：第 {segment} 段"
            f"（自动继续第 {attempt} 次）{trigger_text}。",
            f"- 已完成：本段 {segment_steps} 步，累计 {steps} 步；"
            f"工具调用本段成功 {tools_ok}/{tool_calls}{tool_label}",
            f"- 预算：本段 token {segment_tokens_used:,}/{token_budget:,}，"
            f"累计 {tokens_used:,}；本段用时 {minutes} 分钟"
            f"（上限 {budget_minutes} 分钟，不含工具执行）",
            f"- 最近输出：{summary or '（暂无文本输出）'}",
            "- 下一步：继续未完成的工作，从上次中断处接着做，不要重复已完成的步骤。",
        ]
    else:
        trigger_text = f", trigger: {trigger_label}" if trigger_label else ""
        lines = [
            f"Auto-continue progress (engine notice, not a new user message): "
            f"segment {segment} (auto-continue #{attempt}){trigger_text}.",
            f"- Done so far: {segment_steps} steps this segment, {steps} steps total; "
            f"tool calls {tools_ok}/{tool_calls} ok this segment{tool_label}",
            f"- Budget: {segment_tokens_used:,}/{token_budget:,} tokens this segment, "
            f"{tokens_used:,} total; {minutes} active min this segment "
            f"(cap {budget_minutes} min, tool time excluded)",
            f"- Last assistant output: {summary or '(no text yet)'}",
            "- Next: continue the unfinished work from exactly where you stopped; "
            "do not repeat completed steps.",
        ]
    return "\n".join(lines) + "\n\n" + CONTINUE_DIRECTIVE


def _usage_tokens(usage: Usage) -> int:
    """Contract §34: the turn budget counts *real work*, not prompt cache hits.

    ``input_tokens`` is the provider's ``prompt_tokens``, which already includes
    the cached part of the prompt. A cache hit costs about an order of magnitude
    less, so charging it to the budget drains the budget orders of magnitude too
    early (a 44 s / 18 step turn reported "budget exhausted"). Only the
    non-cached input and the output count.

    ``output_tokens`` is the provider's ``completion_tokens``. OpenAI and
    DeepSeek both report ``completion_tokens_details.reasoning_tokens`` as a
    *subset* of ``completion_tokens``, so adding ``reasoning_tokens`` on top
    would charge every thinking token twice.

    ``input_tokens - cached_tokens`` is floored at 0: a provider that reports
    ``cached_tokens > input_tokens`` is broken, not a negative budget.
    """
    input_non_cached = int(usage.input_tokens) - int(usage.cached_tokens)
    return max(0, input_non_cached) + int(usage.output_tokens)


def _add_usage(total: Usage, usage: Usage) -> Usage:
    """Sum the four **raw** provider counters of one turn.

    Deliberately raw (``input_tokens`` keeps the cache hit inside it): this value
    is persisted as a message's ``usage`` and rendered next to historical rows, so
    it must stay in the provider's own unit. The non-cached view lives in
    :func:`_usage_tokens` and is only used for the budget.
    """
    return Usage(
        input_tokens=int(total.input_tokens) + int(usage.input_tokens),
        output_tokens=int(total.output_tokens) + int(usage.output_tokens),
        reasoning_tokens=int(total.reasoning_tokens) + int(usage.reasoning_tokens),
        cached_tokens=int(total.cached_tokens) + int(usage.cached_tokens),
    )


def _error_summary(exc: BaseException, limit: int = 300) -> str:
    """One readable line for ``turn.finished.error`` (never a full traceback)."""
    code = getattr(exc, "code", None)
    text = " ".join(str(exc).split()) or exc.__class__.__name__
    if len(text) > limit:
        text = text[: limit - 3] + "..."
    if code and not text.startswith(str(code)):
        return f"{code}: {text}"
    return text


def _denied_message(state: dict[str, Any]) -> str:
    """What the *model* is told when a tool call was refused.

    The distinction matters for behaviour, not just for tone. A user clicking
    "no" means "do not do this"; a timeout or an unstaffed child means "nobody
    was there to say yes", which the model may legitimately surface as a
    limitation. Collapsing both into "denied by the user" makes the model
    believe it was explicitly forbidden, and it then reports a human decision
    that never happened (that is how a headless subagent ends up telling its
    parent "the user rejected it" when no dialog was ever shown).
    """
    by = str(state.get("by") or "")
    reason = str(state.get("reason") or "")
    if reason == UNATTENDED_REASON:
        return (
            "Permission denied: this session is a subagent with no one to approve "
            "dialogs. Do not retry and do not assume a user refused — report the "
            "blocked action in your summary so the parent can decide."
        )
    if reason == "timeout" or by == "system":
        return (
            "Permission denied: no one answered the approval request in time "
            "(timeout). This is not a user refusal; do not retry the same call."
        )
    if reason == "client_lost":
        return (
            "Permission denied: the client that could approve this went away. "
            "This is not a user refusal."
        )
    if reason.startswith("auto_review"):
        # `docs/AUTO-REVIEW.md`: the second model said no. Not a human refusal,
        # and the model may legitimately adjust the call and try again.
        why = reason.split(":", 1)[1].strip() if ":" in reason else ""
        return (
            "Permission denied by the automatic reviewer (not a human decision)"
            + (f": {why}" if why else "")
            + ". Do not retry the same call unchanged; narrow it or ask the user."
        )
    if by and by not in CLIENT_DECIDERS:
        # An internal decider we do not recognise: never claim a human did it.
        return f"Permission denied by {by}."
    return "Permission denied by the user."


def _provider_catalog() -> Any:
    """``providers.json`` as a catalogue, or ``None`` when it cannot be read.

    A broken catalogue must never fail a turn: the caller then normalises with
    "only this provider's prefix" and the gateway answers the real error.
    """
    try:
        from .providers import load

        return load()
    except Exception:  # noqa: BLE001 - missing/corrupt file, permissions, JSON…
        log.debug("providers.json is unusable; model refs are normalised without it")
        return None


def describe_call(call: ToolCall) -> str:
    """Human readable one-liner used as the permission dialog title."""
    args = call.arguments or {}
    target = args.get("path") or args.get("pattern") or args.get("command") or ""
    text = str(target).strip().splitlines()[0] if str(target).strip() else ""
    if len(text) > 120:
        text = text[:117] + "..."
    return f"{call.name}: {text}" if text else call.name


#: T1172: `part.delta` batching cadence and ceiling. The batcher accumulates
#: tokens for this long (5 ms keeps the first delta visible immediately on a
#: 10 ms chunk stream) and flushes up to `PART_DELTA_BATCH_MAX` events in one
#: `EventBus.publish_many` commit — one fsync for the burst instead of one per
#: token. The stream loop does not await the commit, so a slow disk delays the
#: stream's persistence, not its token consumption.
PART_DELTA_BATCH_INTERVAL_S = 0.005
PART_DELTA_BATCH_MAX = 200


class _DeltaBatcher:
    """Buffer ``part.delta`` events into batched durable commits (T1172)."""

    def __init__(self, bus: Any, session_id: str) -> None:
        self._bus = bus
        self._session_id = session_id
        self._buffer: list[tuple[str, str | None, dict[str, Any]]] = []
        self._task: asyncio.Task[None] | None = None
        self._closed = False
        self._error: BaseException | None = None

    def add(self, kind: str, payload: dict[str, Any]) -> None:
        if self._error is not None:
            raise self._error
        self._buffer.append((kind, self._session_id, payload))
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name=f"deltas:{self._session_id}")

    async def _run(self) -> None:
        try:
            while not self._closed or self._buffer:
                await asyncio.sleep(PART_DELTA_BATCH_INTERVAL_S)
                if not self._buffer:
                    continue
                batch = self._buffer[:PART_DELTA_BATCH_MAX]
                del self._buffer[:PART_DELTA_BATCH_MAX]
                await self._bus.publish_many(batch)
        except BaseException as exc:  # noqa: BLE001 - re-raised on add/close
            self._error = exc

    async def flush(self) -> None:
        """Publish everything buffered now (keeps event order before other events)."""
        if self._error is not None:
            raise self._error
        while self._buffer:
            batch = self._buffer[:PART_DELTA_BATCH_MAX]
            del self._buffer[:PART_DELTA_BATCH_MAX]
            await self._bus.publish_many(batch)

    async def close(self) -> None:
        self._closed = True
        task = self._task
        if task is None:
            return
        cancelled = False
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                cancelled = True
                continue
        if self._error is not None:
            raise self._error
        if cancelled:
            raise asyncio.CancelledError


class Agent:
    def __init__(
        self,
        *,
        workspace: Path | str,
        provider: Provider,
        bus: Any,
        store: Store,
        permissions: PermissionManager,
        questions: Any = None,
        tools: ToolRegistry,
        model: str | None = None,
        provider_router: Any = None,
        fallback_model: str | None = None,
        system_prompt: str | None = None,
        auto_prompt: bool | None = None,
        max_iterations: int = DEFAULT_MAX_ITERATIONS,
        max_auto_continues: int = DEFAULT_MAX_AUTO_CONTINUES,
        max_turn_steps: int = DEFAULT_MAX_TURN_STEPS,
        auto_continue_on_budget: bool = DEFAULT_AUTO_CONTINUE_ON_BUDGET,
        turn_budget_seconds: float = DEFAULT_TURN_BUDGET_SECONDS,
        turn_budget_tokens: int = DEFAULT_TURN_BUDGET_TOKENS,
        turn_total_seconds: float = DEFAULT_TURN_TOTAL_SECONDS,
        turn_total_tokens: int = DEFAULT_TURN_TOTAL_TOKENS,
        clock: Callable[[], float] | None = None,
        bash_timeout: float = DEFAULT_BASH_TIMEOUT,
        max_output: int = DEFAULT_MAX_OUTPUT,
        context_messages: int = DEFAULT_CONTEXT_MESSAGES,
        context_chars: int = DEFAULT_CONTEXT_CHARS,
        tool_output_chars: int = DEFAULT_TOOL_OUTPUT_CHARS,
        tool_arguments_chars: int = DEFAULT_TOOL_ARGUMENTS_CHARS,
        env: dict[str, str] | None = None,
        uploads_dir: str | Path | None = None,
        on_turn_end: Any = None,
        resolve_instructions: Any = None,
        resolve_skills: Any = None,
        resolve_trusted_roots: Any = None,
        scratch_dir: str | Path | None = None,
        steer_boundary_timeout_s: float | None = None,
    ) -> None:
        self.workspace = Path(workspace).resolve()
        # Trusted dirs (data home + registered project roots + loaded local skill
        # dirs) resolved lazily by the runtime; `None` means no exemption.
        self.resolve_trusted_roots = resolve_trusted_roots
        # Scratch dir for temporary scripts: `<NINI_HOME>/tmp` when the runtime
        # passes it; standalone Agents derive it from NINI_HOME / ~/.nini.
        if scratch_dir is not None and str(scratch_dir).strip():
            self.scratch_dir = Path(scratch_dir).expanduser().resolve()
        else:
            _home = Path(os.environ.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()
            self.scratch_dir = (_home / "tmp").resolve()
        # Where `POST /api/uploads` stores `<sha256>.<ext>`. The daemon passes
        # `settings.home / "uploads"`; a runtime built without it keeps images
        # inside the workspace (never required to exist until an image is sent).
        self.uploads_dir = (
            Path(uploads_dir).expanduser()
            if uploads_dir is not None
            else self.workspace / ".nini" / "uploads"
        )
        self.provider = provider
        # Per-turn provider binding. ``None`` (the default) keeps the pre-router
        # behaviour byte-for-byte: every turn uses ``self.provider``. The runtime
        # injects a callable that maps a session's stored model ref to a provider
        # instance; it is consulted once per turn and never written back to
        # ``self.provider`` (concurrent turns would race otherwise).
        self.provider_router = provider_router
        # 2026-12-31 stop-loss: a configured provider/model reference used when
        # the primary provider fails before emitting any content (and as a
        # compaction fallback). Empty/None = the pre-fallback behaviour.
        self.fallback_model = (
            fallback_model.strip() if isinstance(fallback_model, str) else ""
        ) or None
        # ADR-0020: set by the runtime after construction (the orchestrator needs
        # this agent, so it cannot be a constructor argument without a cycle).
        self.subagents: Any = None
        # ADR-0014 §2: per-child caps. A subagent turn must not spend the parent's
        # 400k, so the runtime pins a smaller budget per child session here.
        self._turn_budgets: dict[str, tuple[int, float]] = {}
        # ADR-0020: a subagent's identity is a property of the *session*, not of
        # one turn — a child that auto-continues must still know it owes its
        # parent a conclusion. Keyed by session, cleared by `forget_session`.
        self._session_system: dict[str, str] = {}
        # T1286: runtime AGENTS.md instructions, rendered once at turn start and
        # frozen for the whole turn (prefix cache + per-session cwd isolation).
        self._session_instructions: dict[str, str] = {}
        # P1: this turn's discovery (sources + rendered section) — the input of
        # the instruction-state diff and of the compaction re-freeze.
        self._session_instruction_prompt: dict[str, InstructionsPrompt] = {}
        self.resolve_instructions = resolve_instructions
        # T1287: the turn's resolved skill state (index text + catalogue for the
        # `skill` tool). Resolved once per turn, keyed per session; a cwd change
        # or a project SKILL.md edit is picked up on the next turn.
        self._session_skills: dict[str, Any] = {}
        self.resolve_skills = resolve_skills
        self.bus = bus
        self.store = store
        self.permissions = permissions
        # Contract §40: the decision-card manager (None in a bare test Agent).
        self.questions = questions
        self.tools = tools
        self.model = model
        # Auto prompt assembly (docs/PROMPT.md): a runtime that did not pass an
        # explicit `system_prompt` gets the layered prompt (base variant + tool
        # guidance + environment). An explicit `system_prompt` keeps full
        # control and suppresses every auto layer; a direct Agent caller can
        # override only by passing `auto_prompt=True`.
        self.auto_prompt = (system_prompt is None) if auto_prompt is None else bool(auto_prompt)
        self.system_prompt = system_prompt or DEFAULT_SYSTEM_PROMPT
        # Per-session per-turn prompt snapshot (profile + composed base layer),
        # frozen at turn start like AGENTS.md/skills so every provider request
        # inside a turn carries identical system prompt bytes.
        self._session_prompt: dict[str, str] = {}
        self._session_prompt_profile: dict[str, str] = {}
        self._last_prompt_meta: dict[str, Any] = {}
        self.max_iterations = max(int(max_iterations), 1)
        # Contract §34: `max_iterations` is the checkpoint interval; this is how
        # many times a turn may continue itself past one (0 = pre-§34 behaviour).
        self.max_auto_continues = max(int(max_auto_continues), 0)
        # 2026-12-31 stop-loss: hard ceiling on model rounds in one turn (0 = off).
        self.max_turn_steps = max(int(max_turn_steps), 0)
        # Contract §34 (2026-12-24): a budget hit starts the next segment in the
        # same turn instead of handing control back to the user.
        self.auto_continue_on_budget = bool(auto_continue_on_budget)
        self.turn_budget_seconds = max(float(turn_budget_seconds), 0.0)
        self.turn_budget_tokens = max(int(turn_budget_tokens), 0)
        # Whole-turn safety ceilings (never reset by an auto-continuation).
        self.turn_total_seconds = max(float(turn_total_seconds), 0.0)
        self.turn_total_tokens = max(int(turn_total_tokens), 0)
        # Monotonic clock seam for the budget accounting (tests inject a fake).
        self._clock: Callable[[], float] = clock or time.monotonic
        self.bash_timeout = float(bash_timeout)
        self.max_output = int(max_output)
        self.budget = ContextBudget(
            messages=context_messages,
            chars=context_chars,
            tool_output_chars=tool_output_chars,
            tool_arguments_chars=tool_arguments_chars,
        )
        # Stats of the most recent transcript assembly (observability only).
        self._context_stats = empty_stats(budget=self.budget, system_prompt=self.system_prompt)
        # Prefix-cache signal: the id of the first stored message the *previous*
        # request sent, per session. Cross-turn on purpose — the only cache miss
        # that matters is the first request of a turn sliding off the previous
        # turn's prefix. `None`/missing means "no previous request yet", which
        # reports `window_moved=False` (there is no prefix to have moved from).
        self._last_window_start: dict[str, str] = {}
        self.env = env
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._scopes: dict[str, anyio.CancelScope] = {}
        self._state: dict[str, dict[str, Any]] = {}
        # `/consolelog` (2026-12-08): one bounded, process-local record per model
        # call, per session. Deliberately not persisted: the window is a debugging
        # aid, and copying full transcripts / tool arguments would leak the very
        # payloads the daemon otherwise keeps out of memory. See `console_log()`.
        self._console_log: dict[str, list[dict[str, Any]]] = {}
        # `/compact` (2026-12-08): the persisted compaction state of a session
        # (`{summary, floor, at, count, …}` or ``None``), cached because
        # `_effective_system` is synchronous and runs on every request. Loaded
        # from `sessions.metadata` at the start of every turn and after every
        # compaction, so a restart (or another daemon) is picked up as well.
        self._compaction: dict[str, dict[str, Any] | None] = {}
        # T807: the session's working-state ledger, cached for the same reason
        # as `_compaction` (`_effective_system` is synchronous and runs on every
        # request). Loaded from `session_workstate` at turn start; written by the
        # tool hook and the `note` tool, then persisted immediately so a restart
        # (or another daemon) sees the last observation.
        self._workstate: dict[str, dict[str, list[dict[str, Any]]]] = {}
        # T807: the per-turn *snapshot* `_effective_system` renders. The ledger
        # keeps changing while tools run (that is the point), but the system
        # prompt belongs to the turn's provider prefix: mutating it mid-turn
        # would invalidate the prompt cache for the whole history on every
        # step (the invariant `test_turn_prefix_cache` / the ADR-0010 tail
        # directive depend on). So observations are persisted immediately and
        # snapshotted once at the turn boundary; the next turn sees them.
        self._workstate_view: dict[str, dict[str, list[dict[str, Any]]]] = {}
        # T809: project-level inheritance of the ledger's *conclusions* only.
        # `_project_root` is the tree a session belongs to (its cwd, else the
        # daemon workspace), resolved once at turn start where the session row is
        # already loaded. `_project_archive` is the on-disk archive read **once**
        # per session (the first turn), rendered read-only before the workstate
        # block; it is never merged into the session ledger. `_project_signature`
        # is the last facts/dead_ends fingerprint written back, so a tool
        # observation does not rewrite the file when no conclusion changed.
        self._project_root: dict[str, Path | None] = {}
        self._project_archive: dict[str, dict[str, Any] | None] = {}
        self._project_signature: dict[str, str] = {}
        # T808/T879/T1385: automatic compaction (pre-request sync) and
        # cross-session project inheritance are two independent switches,
        # resolved once at construction (a shell typo must not flip mid-run).
        # The ledger injection above is independent of both.
        self.autocompact = resolve_autocompact(env)
        self.autocontext = resolve_autocontext(env)
        self.compact_trigger_ratio = resolve_trigger_ratio(env)
        # 2026-12-31 stop-loss: bounded summary retry + pre-request backoff.
        self.compact_retry_attempts = resolve_compact_retry_attempts(env)
        self.compact_retry_delay_s = resolve_compact_retry_delay_s(env)
        self.compact_retry_backoff_s = resolve_compact_retry_backoff_s(env)
        self.pre_compact_max_failures = DEFAULT_PRE_COMPACT_MAX_FAILURES
        # One background task per session. A task is *not* a turn: it never
        # holds `_tasks`/`_scopes`, so `is_running` stays false and a new turn
        # starts immediately on the last committed floor + summary.
        self._auto_compact_tasks: dict[str, asyncio.Task[Any]] = {}
        # T808: the last estimate carried out of a turn, so a fallback (a turn
        # that failed before `_transcript`, or an estimate call) never has to
        # re-read the whole history. `{last_id, history_chars, units}`; the
        # fallback adds only rows after `last_id`.
        self._context_estimate: dict[str, dict[str, Any]] = {}
        # T808: the floor + summary this *turn* started with. Compaction may
        # finish while the turn is live; the turn keeps sending the snapshot so
        # its system prompt/prefix stays byte-identical ("turn never waits").
        self._turn_compaction: dict[str, dict[str, Any] | None] = {}
        # T808 (T807 gap): tool observations are persisted inline under a
        # shielded cancel scope, so a turn cancelled at the persist point still
        # writes the ledger and no save task can outlive its event loop.
        # Sessions being deleted: a background compaction must not persist a
        # summary or publish an event after the rows are gone.
        self._closing: set[str] = set()
        # One lock per session: two `/compact` calls must not each spend a model
        # call on the same transcript and then race to overwrite the floor.
        self._compact_locks: dict[str, asyncio.Lock] = {}
        # Sessions whose persisted floor was *deleted* and already logged once
        # (see `_apply_compaction_floor`): warn once, never on every step.
        self._compaction_floor_missing: set[str] = set()
        # Last finished call's prefix snapshot per session, so the next call can
        # say *why* the cached prefix broke (model/system/tools/message diff).
        self._console_prefix: dict[str, dict[str, Any]] = {}
        # Wall clock start of the current turn, for `409 session_busy` bodies.
        self._turn_started: dict[str, float] = {}
        # Contract §23: the turn id scopes `turn` approvals; dropped when the
        # turn ends (idle *or* abort).
        #: 绑定项目内的写文件默认直接放行（2026-12-09 用户要求）；`ask` 逐次询问，
        #: 供 /e2e 的审批场景和「我要每次确认」的部署使用。
        self.project_writes_auto = (
            os.environ.get("NINI_PROJECT_WRITES", "").strip().lower() != "ask"
        )
        self._turns: dict[str, str] = {}
        # Turn-scoped system append (expanded `@skill:` references). Set by the
        # runtime right before `start()`, consumed by every `_transcript()` call
        # of that turn and dropped when the turn ends — never persisted.
        self._turn_system: dict[str, str] = {}
        # Directories the running turn may read even though they sit outside the
        # workspace (the base dir of each skill it expanded). Same lifecycle as
        # `_turn_system`: set by the runtime next to the append, dropped when the
        # turn ends. Kept apart from the append text on purpose — the tool layer
        # needs paths, not the prose that mentions them.
        self._turn_readable: dict[str, tuple[Any, ...]] = {}
        # Contract §34: the in-turn system-level directive of the *running* turn
        # (automatic continuation / wrap-up). Same lifecycle as `_turn_system`,
        # but engine-owned: it is replaced at each checkpoint and never persisted,
        # so the transcript gains no extra `user` message.
        self._turn_directive: dict[str, str] = {}
        # Contract §28: called (synchronously, in the loop) once a turn task has
        # fully finished — normal completion, provider error or abort. The
        # runtime uses it to drain the prompt queue; it is deliberately *not*
        # called between tool rounds (the task is still alive then).
        self.on_turn_end = on_turn_end
        # Contract §29: the user message that opened the current turn (set by
        # `start(message_id=...)`; the event says which message a turn belongs to).
        self._pending_user_message: dict[str, str] = {}
        # Contract §29: when the prompt sat in the §28 queue, the instant it was
        # enqueued. Carried on `turn.started{enqueued_at}` so `queue_wait_ms`
        # = turn.started.ts − enqueued_at is computable from the event stream alone.
        self._pending_enqueued_at: dict[str, str] = {}
        # Live turn bookkeeping (steps/duration/reason), one dict per running turn.
        self._turn_ctx: dict[str, dict[str, Any]] = {}
        # T1157: sessions whose turn id is already popped while the task is
        # still in its `finally` tail. Distinct from the startup window, where
        # the task is live and `_turns` is not set yet (a genuine busy turn).
        self._closing_turns: set[str] = set()
        # Last finished turn per session, for `GET /api/sessions/{id}.last_turn`
        # (cold start shows "完成 · N 步" without replaying the whole event log).
        self._last_turns: dict[str, dict[str, Any]] = {}
        # `/loop` round of the turn that is running, so `loop.auto_approved` can
        # carry the round it belongs to (design §3.2: the audit joins rounds).
        # Written by `start_round`, never persisted: the round is loop state.
        self._loop_rounds: dict[str, int] = {}
        # -- mid-turn delivery (contract §36, design v1.5) ------------------
        # The turn phase the `auto` delivery decision reads (design §4.2):
        # ``idle`` is implicit (nothing in the map), the rest is written by the
        # three write points documented in §4.2 and exposed via `running_info`.
        self._phase: dict[str, str] = {}
        # One dict per *accepted* steer: {id, steer_of, turn_id, state,
        # turn_task, submitted_step, requested_at, timer}. ``steer_of`` is the
        # §36.5 anchor (the opening user message id); ``turn_id`` is the live
        # ``turn_…`` id `_settle_steers` joins on and is never persisted. The
        # in-memory state is the authority; ``messages.data.steer_state`` is
        # its projection (§6.4).
        self._steer_boxes: dict[str, list[dict[str, Any]]] = {}
        # Live 90 s boundary timers, kept referenced so they are not GC'd.
        self._steer_timers: set[asyncio.Task[None]] = set()
        self.steer_timeout = (
            resolve_steer_timeout()
            if steer_boundary_timeout_s is None
            else max(float(steer_boundary_timeout_s), 0.0)
        )
        # The runtime (phase 1c) fills this in: called when a steer is promoted
        # to the next turn's queue, so it can lay the priority segment out and
        # broadcast `turn.steer_dropped{position}`. Phase 1a only marks `queued`.
        self.on_steer_promoted: Any = None

    def set_turn_budget(
        self, session_id: str, *, tokens: int | None = None, seconds: float | None = None
    ) -> None:
        """Pin this session's per-turn caps (0/None keeps the engine default).

        Used by the subagent orchestrator to keep a child inside its 60k/900s
        slice. Stored per session rather than per turn because a child may run
        several turns (an auto-continuation) and each must respect the same cap.
        """

        self._turn_budgets[session_id] = (
            int(tokens) if tokens is not None else 0,
            float(seconds) if seconds is not None else 0.0,
        )

    def running_task(self, session_id: str) -> asyncio.Task[None] | None:
        """The live turn task, or ``None``. Lets a caller await a turn it started."""

        task = self._tasks.get(session_id)
        return None if task is None or task.done() else task

    def current_turn_task(self, session_id: str) -> asyncio.Task[None] | None:
        """The task handle of the turn that is running *now*, or ``None``.

        Design §6.5.4: this is a read accessor on ``_tasks``, and ``task.done()``
        on the returned handle is the only race-free "has the turn retired?"
        signal — ``_forget`` pops ``_tasks`` the moment the task finishes, so
        polling :meth:`is_running` cannot tell "never started" from "just
        ended". The handle stays valid after the pop, which is exactly why the
        steer box (and phase 1c's break path) keep it.
        """

        return self._tasks.get(session_id)

    def current_step(self, session_id: str) -> int:
        """How many model rounds the running turn has started (0 outside a turn).

        Design §6.1 (v1.5 / P2-c): the runtime records the *submitted* step on
        the steer row at acceptance time, so ``turn.steered.submitted_step`` and
        the row's ``data.step`` come from the same read instead of two.
        """

        turn = self._turn_ctx.get(session_id)
        return int(turn.get("steps") or 0) if turn is not None else 0

    def turn_phase(self, session_id: str) -> str:
        """``idle / streaming / tools / awaiting-subagent`` (design §4.2).

        The single judgement signal for ``auto`` delivery and for button
        availability. ``idle`` is implicit (no entry in ``_phase``); a task that
        is live but has not reached the loop top yet reports ``streaming`` — it
        is about to send a model request and promises nothing beyond that.
        """

        if not self.is_running(session_id):
            return "idle"
        return self._phase.get(session_id) or "streaming"

    def set_session_system(self, session_id: str, text: str | None) -> None:
        """Attach a system append that *every* turn of this session can see.

        Distinct from :meth:`set_turn_system`: that one is consumed by a single
        request, this one describes what the session *is*. The only current user
        is a subagent child, which must keep answering like a subagent across the
        auto-continuations of a long turn (ADR-0020).
        """

        if text:
            self._session_system[session_id] = text
        else:
            self._session_system.pop(session_id, None)

    def set_turn_system(self, session_id: str, text: str | None) -> None:
        """Attach a system append that only this turn's request can see."""

        if text:
            self._turn_system[session_id] = text
        else:
            self._turn_system.pop(session_id, None)

    def set_turn_readable_roots(self, session_id: str, roots: tuple[Any, ...]) -> None:
        """Declare paths this turn may read without an external-path approval.

        Set by the runtime beside :meth:`set_turn_system`, because the roots are
        exactly the ``dir="…"`` directories of the skills that append names.

        Resolved here rather than at each use so the stored value has one shape
        (absolute, symlink-free ``Path``) no matter which caller set it — the
        tool layer's containment check compares against resolved paths, and a
        raw string would silently never match.
        """

        resolved = tuple(Path(root).expanduser().resolve() for root in roots)
        if resolved:
            self._turn_readable[session_id] = resolved
        else:
            self._turn_readable.pop(session_id, None)

    def set_turn_directive(self, session_id: str, text: str | None) -> None:
        """Attach (or clear) the engine's own system-level in-turn directive.

        Contract §34: an automatic continuation must reach the model as a *system*
        instruction — never as a new ``user`` message — so neither the stored
        transcript nor the provider request grows an extra user turn.
        """

        if text:
            self._turn_directive[session_id] = text
        else:
            self._turn_directive.pop(session_id, None)

    def _identity_suffix(self) -> str:
        """The part of :attr:`system_prompt` after the default base prompt.

        Runtime identity files are rendered as ``DEFAULT_SYSTEM_PROMPT + suffix``
        (docs/IDENTITY-FILES.md), so replacing the base with a model-family
        variant keeps the identity section byte-for-byte in place. Any extra
        text a caller/test appended to ``system_prompt`` travels the same way.
        """

        if self.system_prompt == DEFAULT_SYSTEM_PROMPT:
            return ""
        if self.system_prompt.startswith(DEFAULT_SYSTEM_PROMPT):
            return self.system_prompt[len(DEFAULT_SYSTEM_PROMPT) :]
        return f"\n\n{self.system_prompt}"

    def _build_turn_prompt(self, session: Mapping[str, Any] | None, profile: str) -> str:
        """Compose and snapshot the auto prompt layers for one turn.

        Order: model-family base + identity suffix → tool guidance (only tools
        registered this turn) → environment block (workspace/cwd/platform).
        Later layers are appended by :meth:`_effective_system`.
        """

        if not self.auto_prompt:
            return self.system_prompt
        tool_names = self.tools.names
        cwd = self.session_workspace(session)
        prompt = compose_auto_prompt(
            profile=profile,
            identity_suffix=self._identity_suffix(),
            tool_names=tool_names,
            workspace=self.workspace,
            cwd=cwd,
            scratch_dir=self.scratch_dir,
        )
        meta = prompt_metadata(
            profile=profile,
            tool_names=tool_names,
            workspace=self.workspace,
            cwd=cwd,
            scratch_dir=self.scratch_dir,
        )
        meta["prompt_version"] = PROMPT_VERSION
        self._last_prompt_meta = meta
        return prompt

    def prompt_info(self) -> dict[str, Any]:
        """Prompt metadata for ``runtime.info()['prompt']`` (never the text).

        Reports the last resolved turn profile/sizes, or the default model's
        profile before the first turn, plus the compaction prompt version.
        """

        if self._last_prompt_meta:
            info = dict(self._last_prompt_meta)
        else:
            profile = resolve_profile(self.model)
            tool_names = self.tools.names
            info = prompt_metadata(
                profile=profile,
                tool_names=tool_names,
                workspace=self.workspace,
                cwd=self.workspace,
                scratch_dir=self.scratch_dir,
            )
        info.setdefault("compaction_prompt_version", COMPACTION_PROMPT_VERSION)
        info["auto"] = self.auto_prompt
        return info

    def _effective_system(self, session_id: str) -> str:
        # Auto layers are snapshotted at turn start (`_build_turn_prompt`), so
        # cwd/profile/tool changes apply on the next turn and never mid-turn.
        # Explicit `system_prompt` callers get exactly their string here.
        parts = [self._session_prompt.get(session_id, self.system_prompt)]
        # T1286: AGENTS.md instructions follow the workspace identity files and
        # stay fixed for the whole turn (snapshotted in `_turn`), so the
        # provider prefix cache keeps hitting inside a turn.
        instructions = self._session_instructions.get(session_id)
        if instructions:
            parts.append(instructions)
        # T1287: the always-on skill index (≤300 tokens) follows the project
        # instructions and is frozen for this turn like everything else here.
        skill_state = self._session_skills.get(session_id)
        if skill_state is not None:
            skill_index = str(getattr(skill_state, "index_text", "") or "")
            if skill_index:
                parts.append(skill_index)
        # Stable → specific: the session's role, then the compaction summary,
        # then the turn's skill bodies, then the engine's continuation directive.
        role = self._session_system.get(session_id)
        if role:
            parts.append(role)
        summary = self._compaction_summary(session_id)
        if summary:
            parts.append(f"{COMPACTION_HEADER}\n\n{summary}")
        # T807: the runtime-observed ledger is injected **after** the summary and
        # before the turn's skills, so it survives compaction instead of being
        # replaced by the model-written prose. An empty ledger adds nothing at
        # all (the block is simply absent for a fresh session). The rendered
        # text comes from the per-turn snapshot: observations update the live
        # ledger (and the store) during the turn, but the system prompt itself
        # stays fixed for the whole turn so the provider prefix cache keeps
        # hitting; the next turn picks the new entries up at load time.
        # T809: the project archive's conclusions, read-only, **before** this
        # session's own ledger. Rendered from the per-turn view so a text this
        # session already recorded is not repeated from a previous session
        # (`render_inherited` de-dupes by text). Absent when there is no
        # archive, when `NINI_AUTOCONTEXT=0` (the inheritance switch, T879), or
        # when everything in it is already in the ledger.
        inherited = render_inherited(
            self._project_archive.get(session_id),
            own=self._workstate_view.get(session_id),
        )
        if inherited:
            parts.append(inherited)
        block = render_workstate(self._workstate_view.get(session_id) or {})
        if block:
            parts.append(block)
        extra = self._turn_system.get(session_id)
        if extra:
            parts.append(extra)
        # ADR-0010: the directive stays out of the system prompt whenever it can
        # ride as a trailing wire-only system message — rewriting the head of the
        # request on every checkpoint invalidates the provider's prefix cache for
        # the whole history.
        directive = self._turn_directive.get(session_id)
        if directive and self._tail_directive_message(session_id) is None:
            parts.append(directive)
        return "\n\n".join(parts)

    def _tail_directive_message(self, session_id: str) -> dict[str, Any] | None:
        """ADR-0010: the turn directive as a trailing, request-only system message.

        Returned only when the turn's provider is *verified* to accept a system
        message after the last message (``supports.mid_system_message``); every
        other provider keeps the directive inside :meth:`_effective_system`.

        Contract §34 still holds in both paths: the wire gains no ``user`` turn,
        the stored transcript is untouched, and ``turn.started.message_id`` still
        points at a user message whose content was not rewritten. The message is
        rebuilt on every request from ``self._turn_directive`` — it is never
        persisted, which is what keeps wire and store from diverging.
        """
        directive = self._turn_directive.get(session_id)
        if not directive:
            return None
        turn = self._turn_ctx.get(session_id) or {}
        provider = turn.get("provider") or self.provider
        if not getattr(provider, "mid_system_message", False):
            return None
        return {"role": "system", "content": directive, WIRE_ONLY: True}

    # -- instruction state (P1, docs/PROMPT.md) ----------------------------
    async def _apply_instruction_state(
        self, session_id: str, prompt: InstructionsPrompt | None
    ) -> None:
        """Freeze the AGENTS.md section and deliver later edits as deltas.

        The system prompt's instructions layer (layer 5) is whatever the model
        was first told in this session — the frozen section kept in
        ``instruction_blob`` behind the ``section`` state row — so the request
        prefix never changes when a file is edited. An edit is delivered as a
        persisted ``<system-update key="instructions">`` message appended at the
        turn boundary (the same synthetic row ``@skill`` uses). ``None`` means
        the instructions switch is off: nothing is frozen or announced.
        """

        if prompt is None:
            self._session_instructions[session_id] = ""
            return
        sources = {source.key: source for source in prompt.sources}
        state = await self.store.get_instruction_state(session_id)
        if SECTION_STATE_KEY not in state:
            # First turn of this session: the section IS the system layer.
            section = prompt.section()
            await self._freeze_instruction_section(session_id, section, sources)
            self._session_instructions[session_id] = section
            return
        summary = str((self._turn_compaction.get(session_id) or {}).get("summary") or "").strip()
        summary_hash = text_sha256(summary) if summary else ""
        if summary_hash and state.get(COMPACTION_STATE_KEY) != summary_hash:
            # A compaction summary replaced the transcript the earlier deltas
            # lived in, so an instruction update would be lost. Re-freeze the
            # section layer to this turn's discovery and re-announce every
            # source hash as the new baseline.
            section = prompt.section()
            await self._freeze_instruction_section(session_id, section, sources)
            await self.store.put_instruction_state(session_id, {COMPACTION_STATE_KEY: summary_hash})
            self._session_instructions[session_id] = section
            return
        frozen = await self.store.get_instruction_blob(state[SECTION_STATE_KEY])
        if frozen is None:
            # The blob is gone (hand-edited store): re-freeze from disk rather
            # than run with an instructions layer that has no text behind it.
            section = prompt.section()
            await self._freeze_instruction_section(session_id, section, sources)
            self._session_instructions[session_id] = section
            return
        self._session_instructions[session_id] = frozen
        previous = {key: value for key, value in state.items() if key.startswith(SOURCE_KEY_PREFIX)}
        update = render_update(previous, sources)
        if not update:
            return
        changes: dict[str, str | None] = {}
        for key, source in sources.items():
            if previous.get(key) != source.sha256:
                changes[key] = source.sha256
        for key in previous:
            if key not in sources:
                changes[key] = None
        # Persist and announce together: the message is what the model reads,
        # the state row is what keeps the same delta from being sent twice.
        await self._append_system_update(session_id, update, kind="instructions")
        await self.store.put_instruction_state(session_id, changes)

    async def _freeze_instruction_section(
        self,
        session_id: str,
        section: str,
        sources: Mapping[str, Any],
    ) -> None:
        """Make *section* (and *sources*) what this session has been told."""

        section_hash = text_sha256(section)
        await self.store.put_instruction_blob(section_hash, section)
        updates: dict[str, str | None] = {SECTION_STATE_KEY: section_hash}
        for key, source in sources.items():
            updates[key] = source.sha256
            await self.store.put_instruction_blob(source.sha256, source.text)
        old = await self.store.get_instruction_state(session_id)
        for key in old:
            if key.startswith(SOURCE_KEY_PREFIX) and key not in updates:
                updates[key] = None
        await self.store.put_instruction_state(session_id, updates)

    async def _append_system_update(
        self, session_id: str, text: str, *, kind: str
    ) -> dict[str, Any]:
        """Persist one ``<system-update>`` as a synthetic transcript row.

        ``role="synthetic"`` replays as a ``user`` message at the exact position
        it was created (``_transcript_units``), so every later request carries
        it in the prefix it already cached. It is never rewritten or removed
        except by compaction (which re-freezes the baseline, see
        :meth:`_apply_instruction_state`).
        """

        message = {
            "id": new_id("msg"),
            "session": session_id,
            "role": SYNTHETIC_ROLE,
            "content": text,
            "data": {"synthetic": kind},
            "created_at": iso_now(),
        }
        await self.store.insert_message(message)
        await self.bus.publish(
            "message.created",
            session_id,
            {"message": build_message(message).model_dump(mode="json")},
        )
        await self._append_user_part(message, 0, "text", text=text)
        return message

    # -- lifecycle ---------------------------------------------------------
    def is_running(self, session_id: str) -> bool:
        task = self._tasks.get(session_id)
        return task is not None and not task.done()

    def running_sessions(self) -> list[str]:
        return [sid for sid, task in self._tasks.items() if not task.done()]

    def running_info(self, session_id: str) -> dict[str, Any]:
        """Whether a turn is live and for how long (milliseconds).

        ``running_ms`` is ``0`` when nothing runs, so a client can tell a real
        busy session from a status row that was never reset (it then calls
        ``force-idle`` and retries once).
        """
        running = self.is_running(session_id)
        started = self._turn_started.get(session_id)
        running_ms = 0
        if running and started is not None:
            running_ms = max(0, int((time.monotonic() - started) * 1000))
        return {
            "running": running,
            "turn_id": self._turns.get(session_id),
            "running_ms": running_ms,
            # T1157: true only in the post-`_turns.pop` tail, never before the
            # turn id is set (a starting turn is a genuinely busy session).
            "closing": self.turn_closing(session_id),
            # Design §4.2: clients decide button availability from this field
            # (`awaiting-subagent` → only break is actionable); the *copy* still
            # comes from `steer_state`, never from here.
            "phase": self.turn_phase(session_id),
        }

    def turn_closing(self, session_id: str) -> bool:
        """T1157: the turn task is alive but its turn id has already been popped."""
        return self.is_running(session_id) and session_id in self._closing_turns

    def last_turn(self, session_id: str) -> dict[str, Any] | None:
        """Summary of the most recent finished turn, or ``None``.

        Additive, process-local read model for cold start: ``{reason, steps,
        duration_ms, finished_at, message_id}``. The event stream stays the
        source of truth (this only smooths a client that connected *after* the
        turn ended and does not want to replay thousands of events).
        """
        summary = self._last_turns.get(session_id)
        return dict(summary) if summary is not None else None

    # -- `/consolelog` (2026-12-08) ----------------------------------------
    def console_log(self, session_id: str, limit: int = CONSOLE_LOG_LIMIT) -> list[dict[str, Any]]:
        """The newest model-call records of *session_id*, newest first.

        Read-only and process-local (a daemon restart starts empty). A record is
        inserted when the request goes out (``status="running"``) and completed
        when the provider finishes, so a live call is visible before its usage
        exists. Each record carries *counts*, provider usage and the prefix
        fingerprint (hashes only) — never the messages or a response preview;
        the window joins `turn` against the transcript for the text.
        """
        ring = self._console_log.get(session_id) or []
        size = max(1, min(int(limit), CONSOLE_LOG_LIMIT))
        ordered = sorted(ring, key=lambda item: str(item.get("started_at") or ""), reverse=True)
        return [self._public_record(item) for item in ordered[:size]]

    @staticmethod
    def _public_record(record: dict[str, Any]) -> dict[str, Any]:
        """A record without the internal-only keys (`_ids`/`_hashes`/`_provider`)."""
        return {key: value for key, value in record.items() if not key.startswith("_")}

    @staticmethod
    def _console_hash(value: Any) -> str:
        """`sha256(canonical JSON)[:12]` — content never leaves this function."""
        if isinstance(value, str):
            payload = value
        else:
            payload = json.dumps(
                value,
                sort_keys=True,
                ensure_ascii=False,
                separators=(",", ":"),
                default=str,
            )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:12]

    def _console_request_stats(
        self, transcript: list[dict[str, Any]], tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        """Cheap request summary: counts and character size, never the payload."""
        roles: dict[str, int] = {"system": 0, "user": 0, "assistant": 0}
        chars = 0
        for message in transcript:
            role = str(message.get("role") or "user")
            roles[role] = roles.get(role, 0) + 1
            chars += message_chars(message)
        return {
            "messages": len(transcript),
            "chars": chars,
            "tools": len(tools),
            "roles": roles,
        }

    def _console_prefix_snapshot(
        self,
        session_id: str,
        transcript: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        model: str | None,
        provider: Any,
    ) -> dict[str, Any]:
        """Hashes of the request's three prefix-defining inputs.

        A prefix cache matches the *longest identical prefix*, so only these can
        invalidate it: the system prompt, the tool specs, and the ordered kept
        messages. We store hashes (12 hex chars each), never the text.
        """
        system = ""
        if transcript and str(transcript[0].get("role") or "") == "system":
            system = str(transcript[0].get("content") or "")
        units = (self._turn_ctx.get(session_id) or {}).get("console_units") or []
        provider_key = str(
            getattr(provider, "provider_id", None)
            or getattr(provider, "name", None)
            or type(provider).__name__
        )
        return {
            "model": str(model or ""),
            "provider": provider_key,
            "system_hash": self._console_hash(system),
            "tools_hash": self._console_hash(tools),
            "ids": [str(unit.get("id") or "") for unit in units],
            "hashes": [str(unit.get("hash") or "") for unit in units],
        }

    @staticmethod
    def _console_reason(
        previous: dict[str, Any] | None,
        current: dict[str, Any],
        cache_hit_rate: float | None,
    ) -> tuple[int | None, int | None, str]:
        """Why the cached prefix (if any) broke — first match wins, in order.

        1. no previous call → ``first_call``;
        2. model changed → ``model_changed`` (cache is per model);
        3. provider changed → ``provider_changed`` (per endpoint/node);
        4. ``system_hash`` changed → ``system_changed``;
        5. ``tools_hash`` changed → ``tools_changed``;
        6. the prefix diverges at ``diverged_at``:
           - a *new* id at that position → ``message_inserted``;
           - an id that used to be there is *gone* → ``history_trimmed``;
        7. identical prefix but the hit rate fell > 10 points → ``provider_cache_miss``;
        8. otherwise ``none``.
        """
        cur_hashes = current["hashes"]
        cur_ids = current["ids"]
        if previous is None:
            return None, None, "first_call"
        prev_hashes = previous["hashes"]
        prev_ids = previous["ids"]
        common = 0
        for left, right in zip(prev_hashes, cur_hashes, strict=False):
            if left != right:
                break
            common += 1
        diverged_at = common if common < max(len(prev_hashes), len(cur_hashes)) else None

        if current["model"] != previous["model"]:
            reason = "model_changed"
        elif current["provider"] != previous["provider"]:
            reason = "provider_changed"
        elif current["system_hash"] != previous["system_hash"]:
            reason = "system_changed"
        elif current["tools_hash"] != previous["tools_hash"]:
            reason = "tools_changed"
        elif diverged_at is not None:
            index = diverged_at
            current_id = cur_ids[index] if index < len(cur_ids) else None
            previous_id = prev_ids[index] if index < len(prev_ids) else None
            if current_id is not None and current_id not in prev_ids:
                reason = "message_inserted"
            elif previous_id is not None and previous_id not in cur_ids:
                reason = "history_trimmed"
            elif len(cur_ids) > len(prev_ids):
                reason = "message_inserted"
            else:
                reason = "history_trimmed" if len(prev_ids) > len(cur_ids) else "message_inserted"
        elif (
            previous.get("cache_hit_rate") is not None
            and cache_hit_rate is not None
            and float(previous["cache_hit_rate"]) - cache_hit_rate > 0.10
        ):
            reason = "provider_cache_miss"
        else:
            reason = "none"
        return common, diverged_at, reason

    @staticmethod
    def _trim_prefix(values: list[str], head: int, tail: int) -> list[str]:
        return values[:head] + values[-tail:] if len(values) > head + tail else list(values)

    def _public_prefix(self, prefix: dict[str, Any]) -> dict[str, Any]:
        """The compact form carried in events: no ids/hashes arrays."""
        return {
            "system_hash": prefix["system_hash"],
            "tools_hash": prefix["tools_hash"],
            "common_prefix": prefix["common_prefix"],
            "diverged_at": prefix["diverged_at"],
            "reason": prefix["reason"],
        }

    def _start_console_call(
        self,
        session_id: str,
        *,
        turn_id: str,
        model: str | None,
        request: dict[str, Any],
        prefix: dict[str, Any],
        started_at: str,
    ) -> dict[str, Any]:
        """Insert the placeholder record and publish `console.call.started`."""
        # Globally unique, not a per-session counter: `console_calls.call_id` is
        # the primary key, so two sessions (or a restart) must never mint the
        # same id — `INSERT OR REPLACE` would overwrite the other call's row.
        public_prefix = self._public_prefix(prefix)
        record: dict[str, Any] = {
            "id": new_id("call"),
            "at": started_at,
            "started_at": started_at,
            "turn": turn_id,
            "model": model,
            "status": "running",
            "request": request,
            "prefix": public_prefix,
            "response": {"text_chars": 0, "tool_calls": 0},
            "usage": {"input": 0, "output": 0, "cached": 0, "reasoning": 0},
            "cache_hit_rate": None,
            "duration_ms": 0,
            # Internal (dropped on finish / filtered from the public record):
            # the full id/hash sequences drive the next call's comparison.
            "_ids": list(prefix.get("ids") or []),
            "_hashes": list(prefix.get("hashes") or []),
            "_provider": str(prefix.get("provider") or ""),
            "_model": str(prefix.get("model") or ""),
        }
        ring = self._console_log.setdefault(session_id, [])
        ring.append(record)
        if len(ring) > CONSOLE_LOG_LIMIT:
            del ring[:-CONSOLE_LOG_LIMIT]
        return record

    def _finish_console_call(
        self,
        session_id: str,
        record: dict[str, Any],
        *,
        text: str,
        usage: Usage,
        tool_calls: list[ToolCall],
        duration_ms: int,
        error: str | None,
    ) -> None:
        """Complete the placeholder in place (the ring holds the same dict)."""
        tokens_in = int(getattr(usage, "input_tokens", 0) or 0)
        cached = int(getattr(usage, "cached_tokens", 0) or 0)
        rate = (cached / tokens_in) if tokens_in else None
        current = {
            "model": str(record.get("model") or ""),
            "provider": record.get("_provider", ""),
            "system_hash": record["prefix"]["system_hash"],
            "tools_hash": record["prefix"]["tools_hash"],
            "ids": record.get("_ids", []),
            "hashes": record.get("_hashes", []),
        }
        previous = self._console_prefix.get(session_id)
        common, diverged_at, reason = self._console_reason(previous, current, rate)
        record["prefix"] = {
            "system_hash": current["system_hash"],
            "tools_hash": current["tools_hash"],
            "message_ids": self._trim_prefix(current["ids"], 10, 10),
            "message_hashes": self._trim_prefix(current["hashes"], 40, 20),
            "common_prefix": common,
            "diverged_at": diverged_at,
            "reason": reason,
        }
        record["status"] = "done"
        record["duration_ms"] = max(0, int(duration_ms))
        # Counts only: the response text lives in `messages`/`parts` and is
        # joined by `turn` — the console log must not keep a second copy.
        record["response"] = {
            "text_chars": len(text),
            "tool_calls": len(tool_calls),
        }
        record["usage"] = {
            "input": tokens_in,
            "output": int(getattr(usage, "output_tokens", 0) or 0),
            "cached": cached,
            "reasoning": int(getattr(usage, "reasoning_tokens", 0) or 0),
        }
        record["cache_hit_rate"] = rate
        if error:
            record["error"] = str(error)
        else:
            record.pop("error", None)
        self._console_prefix[session_id] = {
            **current,
            "cache_hit_rate": rate,
        }
        # Internal-only keys are not part of the public record.
        record.pop("_ids", None)
        record.pop("_hashes", None)
        record.pop("_provider", None)
        record.pop("_model", None)

    def forget_session(self, session_id: str) -> None:
        """Drop every process-local trace of a deleted session (contract §30).

        A physical delete must not leave a ``last_turn`` summary, a turn-scoped
        system append or a turn id behind for an id that no longer exists: a
        client that recreates the same id would otherwise see the old state.
        The turn task itself is already gone (the runtime aborts with
        ``wait=True`` before calling this).
        """
        self._turn_budgets.pop(session_id, None)
        self._session_system.pop(session_id, None)
        self._session_instructions.pop(session_id, None)
        self._session_instruction_prompt.pop(session_id, None)
        self._session_skills.pop(session_id, None)
        self._session_prompt.pop(session_id, None)
        self._session_prompt_profile.pop(session_id, None)
        self._last_turns.pop(session_id, None)
        self._last_window_start.pop(session_id, None)
        self._state.pop(session_id, None)
        self._console_log.pop(session_id, None)
        self._console_prefix.pop(session_id, None)
        self._compaction.pop(session_id, None)
        self._workstate.pop(session_id, None)
        self._workstate_view.pop(session_id, None)
        # T809: the inherited archive and the write-back fingerprint are
        # process-local traces of this session; a recreated id must not inherit
        # a dead session's view (the archive on disk is unaffected).
        self._project_root.pop(session_id, None)
        self._project_archive.pop(session_id, None)
        self._project_signature.pop(session_id, None)
        self._turn_compaction.pop(session_id, None)
        self._context_estimate.pop(session_id, None)
        task = self._auto_compact_tasks.pop(session_id, None)
        if task is not None and not task.done():
            task.cancel()
        self._closing.discard(session_id)
        self._compact_locks.pop(session_id, None)
        self._compaction_floor_missing.discard(session_id)
        self._turn_system.pop(session_id, None)
        self._turn_readable.pop(session_id, None)
        self._turn_directive.pop(session_id, None)
        self._turn_ctx.pop(session_id, None)
        self._closing_turns.discard(session_id)
        self._pending_user_message.pop(session_id, None)
        self._pending_enqueued_at.pop(session_id, None)
        self._turn_started.pop(session_id, None)
        self._turns.pop(session_id, None)
        self._phase.pop(session_id, None)
        self._drop_steers(session_id)

    def start(
        self,
        session_id: str,
        *,
        message_id: str | None = None,
        enqueued_at: str | None = None,
    ) -> asyncio.Task[None]:
        """Start one turn; returns the task.

        ``message_id`` is the user message that opened the turn (contract §29).
        ``enqueued_at`` is set by the §28 queue drain: the ISO timestamp of the
        original ``prompt.queued``, republished as ``turn.started.enqueued_at``.
        A prompt typed into an idle session passes neither: ``enqueued_at`` is
        then ``null`` on the event (it never waited in a queue).
        """
        if self.is_running(session_id):
            info = self.running_info(session_id)
            raise SessionBusy(session_id, running_ms=int(info.get("running_ms") or 0))
        self._closing_turns.discard(session_id)
        if message_id:
            # Contract §29: `turn.started.message_id` is the user message that
            # opened the turn. The runtime knows it; a direct `start()` without
            # it falls back to the newest stored user message.
            self._pending_user_message[session_id] = message_id
        if enqueued_at:
            self._pending_enqueued_at[session_id] = enqueued_at
        else:
            self._pending_enqueued_at.pop(session_id, None)
        self._turn_started[session_id] = time.monotonic()
        task = asyncio.create_task(self._in_turn_budget(session_id), name=f"nini-turn-{session_id}")
        self._tasks[session_id] = task
        task.add_done_callback(lambda t, sid=session_id: self._forget(sid, t))
        return task

    async def _in_turn_budget(self, session_id: str) -> None:
        """Run one turn under the **turn's** write budget, not the caller's.

        A turn outlives the request that asked for it, but ``asyncio.create_task``
        copies the creating context — including the write budget an HTTP handler
        scoped for *itself* (``store.write_budget_scope(REQUEST_WRITE_BUDGET)``,
        T1104). Inherited, a busy file would end a whole turn with ``503
        store_busy`` after one window, which is exactly the failure T1098 fixed.

        So the turn declares its own patience at its single entry point: the
        user is already watching the stream, and a stalled neighbour is a delay
        here, never a refusal. (A write the *request* still owns — the user
        message, its parts, the events published before returning — keeps the
        short budget, because that caller really is waiting.)
        """
        with write_budget_scope(TURN_WRITE_BUDGET):
            await self._turn(session_id)

    async def start_round(
        self,
        session_id: str,
        text: str,
        *,
        message_id: str | None = None,
        extra_data: dict[str, Any] | None = None,
    ) -> str:
        """Persist an engine-owned user message and start its turn.

        Entry point for :class:`~nini_core.loop.LoopController`: the round prompt
        is rendered by the engine from the loop state, so the goal can never be
        rewritten by the model between rounds. ``extra_data`` marks the row as a
        scheduled round (``loop_round`` / ``loop_phase``) without inventing a new
        message shape.
        """
        message_id = message_id or new_id("msg")
        await self._insert_user_message(session_id, text, [], message_id, extra_data=extra_data)
        if extra_data and isinstance(extra_data.get("loop_round"), int):
            self._loop_rounds[session_id] = extra_data["loop_round"]
        self.start(session_id, message_id=message_id)
        return message_id

    def _forget(self, session_id: str, task: asyncio.Task[None]) -> None:
        if self._tasks.get(session_id) is task:
            self._tasks.pop(session_id, None)
        # Design §6.5.4 item 2: an old done-callback must not wipe the
        # bookkeeping of a *newer* turn that already took over the session
        # (break's exit A starts the next turn before the old callback runs).
        # `_turn_started` only clears when no live task owns the session any
        # more; otherwise `running_ms` would report 0 for a running turn.
        if self._tasks.get(session_id) is None:
            self._turn_started.pop(session_id, None)
            self._phase.pop(session_id, None)
            self._closing_turns.discard(session_id)
        # `is_running` is now False, so the queue drain may start the next turn.
        if self.on_turn_end is not None:
            try:
                self.on_turn_end(session_id)
            except Exception:  # noqa: BLE001 - a hook must never kill the loop
                log.exception("turn-end hook failed for %s", session_id)

    # -- mid-turn delivery: steer (contract §36, design v1.5 phase 1a) -------
    async def submit_steer(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[dict[str, Any]] | None = None,
        message_id: str | None = None,
        author: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Accept a mid-turn user message, or run an ordinary turn when idle.

        The agent half of design §6.1 (the `delivery` parameter itself is the
        service layer's job, phase 2):

        * a live turn task → persist the user row with ``data.steer_of`` and
          ``data.steer_state="pending"``, register it in the steer box and
          answer ``{"delivered": "steer", ...}``;
        * no live turn (``None`` *or* already ``done()``) → the message is an
          ordinary prompt: persist it, ``start()`` a turn, ``delivered:"turn"``
          and **no** ``steer_of`` / ``steer_state`` at all (§4.1 v1.4 / P1-3).
          This is what makes ``steer_of=None`` structurally impossible;
        * the turn retires while the row is being written (TOCTOU, §4.3 rule 6)
          → the same batch promotes it to ``queued{reason:"no_boundary"}``.

        ``client_request_id`` is accepted for signature parity with
        ``runtime.prompt``; idempotency belongs to the store's prompt-key claim
        (service phase 2), not to this method. Attachments are persisted as
        given — the runtime normalizes them (§6.1) before calling this in
        phase 2, exactly as it does for a regular prompt.

        ``message_id`` lets the caller name the row: ``runtime.prompt`` claims
        the prompt key *first* (so a replay never reaches this method) and the
        key must point at the same id the steer row gets. Omitted → a fresh id.
        """

        # T1233: the key is persisted beside the user row (the store's
        # prompt-key claim still stays runtime.prompt's job).
        if not isinstance(text, str) or (not text.strip() and not attachments):
            raise AgentFailure("prompt text must not be empty", code="bad_request")
        if await self.store.get_session(session_id) is None:
            raise SessionNotFound(session_id)
        normalized_attachments = list(attachments or [])
        message_id = message_id or new_id("msg")
        task = self.current_turn_task(session_id)
        if task is None or task.done():
            await self._insert_user_message(
                session_id,
                text,
                normalized_attachments,
                message_id,
                author=author,
                client_request_id=client_request_id,
            )
            self.start(session_id, message_id=message_id)
            return {"message_id": message_id, "delivered": "turn", "turn_id": message_id}

        turn_id = self._turns.get(session_id)
        if turn_id is None:
            # Live task, no turn id: the turn's `finally` has already popped
            # `_turns` and is now publishing `turn.finished`. Writing a steer
            # here would produce the forbidden `steer_of=None` shape (§6.4
            # rule 7), so the honest answer is "busy, try again".
            info = self.running_info(session_id)
            raise SessionBusy(session_id, running_ms=int(info.get("running_ms") or 0))

        # Contract §36.5: `data.steer_of` names the *user message that opened
        # the turn*, not the turn id (`turn_…`). The transcript folds a steer
        # under its turn by that message id (`_transcript` turn_key_map /
        # context.py turn_key) and the web/mobile chip is mounted on
        # `steer_of` — a turn id matches no message row, so the steer was
        # invisible in the UI. `turn["message_id"]` is what `start()` recorded;
        # the store lookup mirrors the `turn.started` fallback for a direct
        # `start()` with no message id.
        turn_ctx = self._turn_ctx.get(session_id) or {}
        anchor = turn_ctx.get("message_id") or await self._latest_user_message_id(session_id)
        if not anchor:  # pragma: no cover - defensive: a turn always has an opener
            log.warning("no opening user message for turn %s; steering_of falls back", turn_id)
            anchor = turn_id
        submitted_step = self.current_step(session_id)
        await self._insert_user_message(
            session_id,
            text,
            normalized_attachments,
            message_id,
            extra_data={
                "steer_of": anchor,
                "step": submitted_step,
                "steer_state": "pending",
            },
            author=author,
            client_request_id=client_request_id,
        )
        item: dict[str, Any] = {
            "id": message_id,
            # Contract §36.5: the persisted / published anchor (the opening
            # user message id) — see `anchor` above.
            "steer_of": anchor,
            # The live turn's own id: the in-process join key `_settle_steers`
            # filters on (`_take_steers(session, turn["id"])`); never persisted.
            "turn_id": turn_id,
            "state": "pending",
            # Design §6.5.4: the handle is the retire signal, and it stays valid
            # after `_forget` pops `_tasks`.
            "turn_task": task,
            "submitted_step": submitted_step,
            "requested_at": iso_now(),
            "timer": None,
            # T1028: a steer is a visitor *driving* the running turn, so its
            # author travels with it — a guest steer makes the asks that follow
            # host-only even when the host opened the turn.
            "author": author_fields(author),
        }
        self._steer_boxes.setdefault(session_id, []).append(item)

        if task.done():
            # §4.3 rule 6: the turn retired while the row was being written.
            # Never leave it `pending`; the promotion is this same call's job.
            await self._settle_steers(session_id, "queued", "no_boundary", message_ids={message_id})
        else:
            self._arm_steer_timeout(session_id, item)
        return {
            "message_id": message_id,
            "delivered": "steer",
            # Contract §36.2: `turn_id` is a `msg_…` (the opened turn's user
            # message id), the same id the row's `steer_of` carries.
            "turn_id": anchor,
            "delivery_state": item["state"],
        }

    def steer_states(self, session_id: str) -> dict[str, str]:
        """``{message_id: steer_state}`` of this process's accepted steers.

        Observability/test read model only — the authoritative copy of a state
        is the in-memory box, and its projection is ``messages.data.steer_state``.
        """

        return {item["id"]: item["state"] for item in self._steer_boxes.get(session_id) or []}

    async def _take_steers(self, session_id: str, turn_id: str) -> list[dict[str, Any]]:
        """Move this turn's pending steers to ``inflight`` before the transcript.

        Design §6.2/§6.4: called at the loop top, *before* :meth:`_transcript`,
        so the rebuilt wire carries them. ``turn_id`` is the live ``turn_…`` id
        and the filter is on the box item's own ``turn_id`` (its ``steer_of``
        is the §36.5 opener ``msg_…`` anchor, so it can never match) — a
        leftover of an earlier turn can never enter this wire.
        """

        return await self._settle_steers(session_id, "inflight", turn_id=turn_id)

    async def _settle_steers(
        self,
        session_id: str,
        outcome: str,
        reason: str | None = None,
        *,
        turn_id: str | None = None,
        message_ids: set[str] | None = None,
        step: int | None = None,
        defer_layout: bool = False,
    ) -> list[dict[str, Any]]:
        """The **only** writer of ``steer_state`` (design §6.4 rule 6).

        Callers pass an *outcome* (``inflight`` / ``delivered`` / ``queued`` /
        ``discarded``); the legal source states and the target state are fixed
        here. Idempotent by construction: the in-memory box is the authority and
        a terminal item is skipped by the transition table, so a timer and a
        stream-end racing on the same item produce exactly one write.

        ``defer_layout=True`` (design §6.5.3 ④) migrates the state and returns
        the settled items but publishes **nothing** and does not call
        :attr:`on_steer_promoted`: ``runtime._break_turn`` is about to lay the
        priority segment out itself, and one layout published twice is worse
        than one published late.
        """

        legal = _STEER_TRANSITIONS.get(outcome)
        if legal is None:  # pragma: no cover - programming error
            raise ValueError(f"unknown steer outcome {outcome!r}")
        new_state = "consumed" if outcome == "delivered" else outcome
        settled: list[dict[str, Any]] = []
        for item in list(self._steer_boxes.get(session_id) or []):
            if message_ids is not None and item["id"] not in message_ids:
                continue
            if turn_id is not None and item.get("turn_id", item.get("steer_of")) != turn_id:
                continue
            if item["state"] not in legal:
                continue
            task = item.get("turn_task")
            if new_state in {"inflight", "consumed"} and task is not None and task.done():
                # §6.4 rule 6: an item whose turn retired may only be queued.
                continue
            self._cancel_steer_timer(item)
            # Change memory first, then project to the store: the DB is never
            # the lock (§6.4 rule 1), and a crash between the two leaves at
            # worst a stale row that §11 reads back conservatively.
            item["state"] = new_state
            if new_state == "inflight":
                # No event: the client copy does not change (`inflight` reuses
                # the `pending` text, design §4.3).
                await self._write_steer_state(session_id, item["id"], "inflight")
                # T1028: from here on a visitor is driving this turn, so every
                # ask it creates belongs to them (see `permission.turn_author`).
                # T1124: and *which* visitor, because a decision card raised in
                # this turn may only be answered by the person who was asked.
                if (item.get("author") or {}).get("kind") == GUEST:
                    turn = self._turn_ctx.get(session_id)
                    if turn is not None:
                        turn["guest_steered"] = True
                        steered = author_view(item.get("author"))
                        if steered.get("id"):
                            turn["guest_author"] = steered
                            # T1137: keep every steering visitor in steer
                            # order, not only the last one (`guest_author`).
                            seen = turn.setdefault("steer_authors", [])
                            if not any(entry.get("id") == steered.get("id") for entry in seen):
                                seen.append(steered)
            elif new_state == "consumed":
                turn = self._turn_ctx.get(session_id) or {}
                turn["steers"] = int(turn.get("steers") or 0) + 1
                item["confirmed_step"] = step if step is not None else self.current_step(session_id)
                await self._write_steer_state(session_id, item["id"], "consumed")
                await self._publish_steer_event(
                    "turn.steered",
                    session_id,
                    {
                        "message_id": item["id"],
                        "turn_id": item.get("steer_of"),
                        "step": item["confirmed_step"],
                        "submitted_step": item.get("submitted_step"),
                        "requested_at": item.get("requested_at"),
                        "at": iso_now(),
                    },
                )
            else:  # queued | discarded
                await self._write_steer_state(session_id, item["id"], new_state)
                if defer_layout:
                    # §6.5.3 ④: the caller owns the layout; only the state moved.
                    settled.append(item)
                    continue
                if new_state == "queued" and self.on_steer_promoted is not None:
                    # Phase 1c: the runtime puts the item into the priority
                    # segment and publishes `turn.steer_dropped{position}` +
                    # `queue.reordered` in one shot (§4.3 rule 5), so this class
                    # stays the only *state* writer while the layout lives where
                    # the queue lives. A failing hook must not swallow the event.
                    try:
                        hooked = self.on_steer_promoted(
                            session_id, item["id"], reason or "no_boundary"
                        )
                        if inspect.isawaitable(hooked):
                            await hooked
                        settled.append(item)
                        continue
                    except Exception:  # noqa: BLE001 - a hook must not fail a turn
                        log.exception("steer-promoted hook failed for %s", session_id)
                await self._publish_steer_event(
                    "turn.steer_dropped",
                    session_id,
                    {
                        "message_id": item["id"],
                        "turn_id": item.get("steer_of"),
                        "reason": reason or ("no_boundary" if new_state == "queued" else "user"),
                        "outcome": new_state,
                        # Phase 1c owns the layout: the queue id and the 1-based
                        # position are filled by `_publish_queue_layout`.
                        "queue_id": None,
                        "position": None,
                    },
                )
            settled.append(item)
        return settled

    def _arm_steer_timeout(self, session_id: str, item: dict[str, Any]) -> None:
        """Queue a ``pending`` steer into the next turn after the 90 s limit.

        Design §4.3 rule 3: only while the turn is ``streaming`` (during
        ``tools`` the wait is the tool's, and demoting a steer the user asked to
        inject would be a regression). ``inflight`` never times out — the
        request is out and the provider's own read timeout owns it.
        """

        if self.steer_timeout <= 0 or self.turn_phase(session_id) != "streaming":
            return

        async def _expire() -> None:
            try:
                await asyncio.sleep(self.steer_timeout)
                await self._settle_steers(session_id, "queued", "timeout", message_ids={item["id"]})
            except asyncio.CancelledError:  # the steer moved on before the limit
                raise
            except Exception:  # noqa: BLE001 - a timer must never crash the loop
                log.exception("steer boundary timer failed for %s", session_id)

        # T1146: spawned through the helper so a steer request's REQUEST budget
        # is never inherited by this timer (which writes 90 s later).
        timer = spawn_in_turn(_expire(), name=f"nini-steer-timeout-{item['id']}")
        item["timer"] = timer
        self._steer_timers.add(timer)
        timer.add_done_callback(self._steer_timers.discard)

    @staticmethod
    def _cancel_steer_timer(item: dict[str, Any]) -> None:
        timer = item.pop("timer", None)
        if timer is None:
            return
        if timer is not asyncio.current_task():
            timer.cancel()

    def _drop_steers(self, session_id: str) -> list[dict[str, Any]]:
        """Forget this session's steer box (timers cancelled); returns the items."""

        items = self._steer_boxes.pop(session_id, [])
        for item in items:
            self._cancel_steer_timer(item)
        return items

    async def _publish_steer_event(
        self, event: str, session_id: str, payload: dict[str, Any]
    ) -> None:
        try:
            await self.bus.publish(event, session_id, payload)
        except Exception:  # noqa: BLE001 - the state is already settled
            log.exception("could not publish %s for %s", event, session_id)

    async def _write_steer_state(self, session_id: str, message_id: str, steer_state: str) -> None:
        """Project the in-memory state onto ``messages.data.steer_state``.

        ``message.updated`` is broadcast so the chip follows the state machine
        without polling (design §4.3); ``_compat.build_message`` already carries
        ``data``, so no protocol change is involved.
        """

        message = await self.store.get_message(message_id)
        if message is None:  # pragma: no cover - defensive: row was deleted
            return
        data = dict(message.get("data") or {})
        data["steer_state"] = steer_state
        await self.store.update_message(message_id, data=data)
        updated = dict(message, data=data)
        try:
            await self.bus.publish(
                "message.updated",
                session_id,
                {"message": build_message(updated).model_dump(mode="json")},
            )
        except Exception:  # noqa: BLE001 - the DB write is the durable part
            log.exception("could not publish message.updated for %s", message_id)

    async def _client_request_ids(self, session_id: str, message_ids: list[str]) -> dict[str, str]:
        """Read the existing prompt-key ledger backwards (T1229, read-only)."""
        reader = getattr(self.store, "prompt_keys_for_messages", None)
        if not callable(reader) or not message_ids:
            return {}
        return await reader(session_id, message_ids)

    async def _insert_user_message(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]],
        message_id: str,
        *,
        extra_data: dict[str, Any] | None = None,
        author: dict[str, Any] | None = None,
        client_request_id: str | None = None,
    ) -> dict[str, Any]:
        """Persist one user message + its parts and publish ``message.created``.

        Mirrors ``runtime._insert_user_message`` for the *agent-level* entry
        point (``submit_steer``). It deliberately does **not** touch the turn's
        skill append / readable roots: a steer joins a running turn and must not
        rewrite that turn's system prompt.
        """

        message = {
            "id": message_id,
            "session": session_id,
            "role": "user",
            "content": text,
            "data": {"attachments": attachments, **(extra_data or {})},
            "created_at": iso_now(),
        }
        if client_request_id:
            # T1233: the key is stored on the row, not only in the TTL ledger.
            message["client_request_id"] = client_request_id
        await self.store.insert_message(message)
        # T816: identity beside the row, never inside it (the transcript reads
        # the row; the event carries the author for the UI). See `authors`.
        fields = author_fields(author)
        if fields is not None:
            await self.store.set_message_author(
                message_id, session_id, at=message["created_at"], **fields
            )
            message["author"] = author_view(fields)
        # T1229: a steer's runtime claims its key before calling here, so the
        # event carries the key just like a direct prompt's `message.created`.
        client_ids = await self._client_request_ids(session_id, [message_id])
        if client_ids.get(message_id):
            message["client_request_id"] = client_ids[message_id]
        await self.bus.publish(
            "message.created",
            session_id,
            {"message": build_message(message).model_dump(mode="json")},
        )
        await self._append_user_part(message, 0, "text", text=text)
        for index, attachment in enumerate(attachments, start=1):
            await self._append_user_part(message, index, "file", state=attachment)
        return message

    async def _append_user_part(
        self,
        message: dict[str, Any],
        idx: int,
        part_type: str,
        *,
        text: str | None = None,
        state: dict[str, Any] | None = None,
    ) -> None:
        part = {
            "id": new_id("part"),
            "message_id": message["id"],
            "session": message["session"],
            "idx": idx,
            "type": part_type,
            "text": text,
            "state": state,
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        await self.bus.publish(
            "part.updated",
            message["session"],
            {"message_id": message["id"], "part": build_part(part).model_dump(mode="json")},
        )

    async def abort(self, session_id: str, *, wait: bool = True, timeout: float = 10.0) -> bool:
        scope = self._scopes.get(session_id)
        task = self._tasks.get(session_id)
        if scope is None and (task is None or task.done()):
            return False
        if scope is not None:
            scope.cancel()
        elif task is not None and not task.done():
            # abort() can land between prompt() and the turn's first await, before
            # the CancelScope is registered; cancel the task itself in that window.
            task.cancel()
        if wait and task is not None and not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=timeout)
            except TimeoutError:
                # The turn did not unwind inside its budget — and the budget is
                # the *same* wall clock the child cascade uses to confirm
                # (`ABORT_CONFIRM_TIMEOUT_SECONDS`), only started earlier, so on
                # a slow box this branch fires while the children are still mid
                # teardown. Returning here used to report a cascade that had not
                # happened (T1098: CI run 49136061326, both children `running`
                # right after `abort(parent)` returned True). Do not report it:
                # take the subtree terminal first (ADR-0021 §3's own orphan
                # fallback), so "abort returned" means the same thing on a
                # loaded machine as on an idle one.
                await self._force_subtree_terminal(session_id)
                if not task.done():
                    task.cancel()
            except asyncio.CancelledError:  # pragma: no cover - defensive
                pass
            except Exception:  # noqa: BLE001 - abort must never raise
                log.debug("turn for %s ended with an error while aborting", session_id)
        return True

    async def _force_subtree_terminal(self, session_id: str) -> None:
        """Force every live descendant of *session_id* terminal (ADR-0021 §3).

        Called when :meth:`abort`'s polite wait expired: the children's own
        confirmation deadline starts *after* the parent's, so waiting longer
        here would only make the two race again one second later. ``force_cancel``
        is the hammer the cascade already documents — after it the child's live
        flag and its row are terminal, whatever the box is doing.
        """

        pending = [session_id]
        seen: set[str] = {session_id}
        while pending:
            parent = pending.pop()
            try:
                rows, _ = await self.store.list_sessions_page(include_all=True, parent_id=parent)
            except Exception:  # noqa: BLE001 - a listing failure must not block the abort
                log.exception("could not list the children of %s while aborting", parent)
                continue
            for row in rows:
                child = str(row.get("id") or "")
                if not child or child in seen:
                    continue
                seen.add(child)
                if self.is_running(child):
                    await self.force_cancel(child)
                pending.append(child)

    async def stop(self) -> None:
        for scope in list(self._scopes.values()):
            scope.cancel()
        tasks = [task for task in self._tasks.values() if not task.done()]
        if tasks:
            # Give a turn a moment to unwind through any shielded ledger save
            # (T808) before the store closes: raw-cancelling a task inside an
            # aiosqlite write leaves a worker thread posting to a closed loop.
            _done, pending = await asyncio.wait(tasks, timeout=5.0)
            for task in pending:
                task.cancel()  # covers turns that have not registered a scope yet
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._scopes.clear()
        self._state.clear()
        self._turn_started.clear()
        self._turn_system.clear()
        self._turn_readable.clear()
        self._turn_directive.clear()
        self._session_skills.clear()
        self._session_prompt.clear()
        self._session_prompt_profile.clear()
        self._turn_ctx.clear()
        self._pending_user_message.clear()
        self._pending_enqueued_at.clear()
        self._phase.clear()
        # `/compact` state is derived from the store, not owned by this process:
        # dropping the cache is enough (a stopped runtime never serves again).
        self._compaction.clear()
        self._workstate.clear()
        self._workstate_view.clear()
        self._project_root.clear()
        self._project_archive.clear()
        self._project_signature.clear()
        self._turn_compaction.clear()
        self._context_estimate.clear()
        self._compact_locks.clear()
        self._compaction_floor_missing.clear()
        # T808: background tasks are not turns; cancel them explicitly. A
        # cancelled compaction never persisted anything (all-or-nothing).
        auto_tasks = [task for task in self._auto_compact_tasks.values() if not task.done()]
        for task in auto_tasks:
            task.cancel()
        if auto_tasks:
            await asyncio.gather(*auto_tasks, return_exceptions=True)
        self._auto_compact_tasks.clear()
        self._closing.clear()
        # Design §6.4 rule 2: a stopping daemon settles every still-pending
        # steer as `discarded` (never delivered, never retried). The memory box
        # is dropped either way; only the projection is best-effort here.
        for session_id in list(self._steer_boxes):
            for item in self._drop_steers(session_id):
                if item["state"] in {"pending", "inflight"}:
                    item["state"] = "discarded"
                    try:
                        await self._write_steer_state(session_id, item["id"], "discarded")
                    except Exception:  # noqa: BLE001 - stopping must not raise
                        log.debug("could not mark steer %s discarded", item["id"])

    # -- turn --------------------------------------------------------------
    async def _turn(self, session_id: str) -> None:
        scope = anyio.CancelScope()
        self._scopes[session_id] = scope
        # Read the row once: its `model` names the provider this turn must use.
        # A missing row is handled by `_run` (SessionNotFound), not here.
        try:
            session = await self.store.get_session(session_id)
        except Exception:  # noqa: BLE001 - `_run` reports the real failure
            session = None
        # T1286: snapshot this session's AGENTS.md instructions once per turn.
        # The session cwd may have moved since the previous turn and a file may
        # have changed (mtime/size), but every step of *this* turn sees the same
        # bytes. A loader failure must never stop the turn.
        if self.resolve_instructions is not None:
            try:
                resolved_instructions = await self.resolve_instructions(session)
            except Exception:  # noqa: BLE001 - instructions are advisory, never fatal
                log.warning(
                    "could not resolve AGENTS.md instructions for %s",
                    session_id,
                    exc_info=True,
                )
                resolved_instructions = None
            if resolved_instructions is not None:
                self._session_instruction_prompt[session_id] = resolved_instructions
            else:
                # The switch is off this turn: forget a stale discovery too.
                self._session_instruction_prompt.pop(session_id, None)
                self._session_instructions[session_id] = ""
        # T1287: resolve this turn's skill catalogue + index once (per session /
        # cwd). A loader failure must never stop the turn.
        if self.resolve_skills is not None:
            try:
                skill_state = await self.resolve_skills(session, session_id)
            except Exception:  # noqa: BLE001 - skills are optional, never fatal
                log.warning("could not resolve skills for %s", session_id, exc_info=True)
                skill_state = None
            if skill_state is not None:
                self._session_skills[session_id] = skill_state
            else:
                self._session_skills.pop(session_id, None)
        turn = self._begin_turn(
            session_id, stored_model=session.get("model") if session is not None else None
        )
        turn_id = turn["id"]
        self._turns[session_id] = turn_id
        # `/compact`: refresh the persisted summary/floor once per turn, from the
        # row this turn already read. The cache is what the *synchronous*
        # `_effective_system` and `_transcript` read, so a compaction done by
        # another process (or before a restart) is picked up here.
        try:
            await self._load_compaction(session_id, session)
        except Exception:  # noqa: BLE001 - a bad metadata blob must not fail a turn
            log.debug("could not load compaction state for %s", session_id, exc_info=True)
        # T808: freeze the floor + summary for the whole turn. A background
        # compaction may commit in the middle of this turn; `_effective_system`
        # and `_apply_compaction_floor` read this snapshot, so the wire keeps the
        # version the turn started with (prefix-cache / no waiting).
        snapshot = self._compaction.get(session_id)
        self._turn_compaction[session_id] = dict(snapshot) if snapshot else None
        # P1: freeze the AGENTS.md section / announce its delta. Runs after the
        # turn id exists so a steer landing during these store round-trips is
        # accepted instead of seeing 「live task, no turn id」 (SessionBusy).
        if self.resolve_instructions is not None:
            resolved_instructions = self._session_instruction_prompt.get(session_id)
            try:
                await self._apply_instruction_state(session_id, resolved_instructions)
            except Exception:  # noqa: BLE001 - a state hiccup must not fail the turn
                log.warning(
                    "could not apply the instruction state for %s",
                    session_id,
                    exc_info=True,
                )
                self._session_instructions[session_id] = (
                    resolved_instructions.section() if resolved_instructions is not None else ""
                )
        # Prompt engineering (docs/PROMPT.md): resolve the model-family profile
        # from this turn's routed provider/session model and snapshot the auto
        # prompt layers once. A model switch or cwd change is picked up on the
        # next turn; every request inside this turn is byte-identical.
        provider_for_prompt = turn.get("provider") or self.provider
        model_ref = self._wire_model_for_session(
            session.get("model") if session is not None else None, provider_for_prompt
        )
        profile = resolve_profile(model_ref)
        if profile == "default":
            for candidate in (
                session.get("model") if session is not None else None,
                getattr(provider_for_prompt, "model", None),
                getattr(self.provider, "model", None),
                self.model,
            ):
                resolved_profile = resolve_profile(candidate)
                if resolved_profile != "default":
                    profile = resolved_profile
                    break
        self._session_prompt_profile[session_id] = profile
        self._session_prompt[session_id] = self._build_turn_prompt(session, profile)
        # Pin the oldest history message this turn may keep. The count window
        # used to slide on *every* step, which dropped a message from the front
        # of the request each time and invalidated the provider's prompt cache
        # (`cached_tokens` collapsed to the system prompt only). Fixing the floor
        # for the whole turn keeps the prefix byte-identical across steps; the
        # window may slide again at the next turn boundary, the one unavoidable
        # cache miss.
        await self._pin_history_floor(session_id, turn)
        # T807: refresh the ledger cache once per turn. A restart (or another
        # daemon) is picked up here, exactly like the compaction state above.
        try:
            await self._load_workstate(session_id)
            # Snapshot for `_effective_system`: the turn's system prompt stays
            # byte-identical while observations stream into the live ledger.
            self._workstate_view[session_id] = normalize_workstate(self._workstate.get(session_id))
        except Exception:  # noqa: BLE001 - a bad ledger blob must not fail a turn
            log.debug("could not load workstate for %s", session_id, exc_info=True)
        # T809: the project this session belongs to, plus the archive inherited
        # from earlier sessions in the same tree. The archive is read once per
        # session (the first turn) and kept for the rest of the session, so the
        # injected block cannot drift between turns; the ledger write-back below
        # is what keeps it current for the *next* session. `NINI_AUTOCONTEXT=0`
        # disables inheritance; the archive is still written regardless, exactly
        # like the ledger injection is independent of both switches (T879:
        # compaction has its own `NINI_AUTOCOMPACT`).
        self._project_root[session_id] = resolve_project_root(
            (session or {}).get("cwd") if session is not None else None,
            workspace=self.workspace,
        )
        if session_id not in self._project_archive:
            self._project_archive[session_id] = self._inherit_project_archive(
                self._project_root.get(session_id)
            )
        try:
            # Contract §29: turn.started comes after the user message and after
            # the session is visibly `running`, before the first model call.
            await self._set_status(session_id, "running")
            await self._publish_turn_started(session_id, turn)
            with scope:
                await self._run(session_id, turn, session=session)
            # `_run` records the terminal reason itself (completed / empty /
            # max_iterations); a scope that was cancelled before `_run` recorded
            # one is an abort. Never overwrite a recorded reason: the turn really
            # did finish that way, the cancel just arrived a moment too late.
            if scope.cancel_called and not turn.get("reason"):
                await self._finish_aborted(session_id)
        except anyio.get_cancelled_exc_class():
            await self._finish_aborted(session_id)
        except Exception as exc:  # noqa: BLE001 - a turn must not kill the runtime
            log.exception("turn failed for session %s", session_id)
            try:
                await self._finish_failed(session_id, exc)
            except Exception:  # noqa: BLE001 - the cleanup itself must not leave a stuck turn
                log.exception("could not finish the failed turn for %s", session_id)
                try:
                    await self._set_status(session_id, "idle")
                except Exception:  # noqa: BLE001 - last resort
                    log.exception("could not reset %s to idle", session_id)
        finally:
            # Design §6.4 rule 1 + §4.3 rule 4: whatever ended this turn, no
            # steer is left `pending`/`inflight`. Idempotent — `_finish_aborted`
            # and `_finish_failed` already settled their case; a normal wrap-up
            # settles `no_boundary` here (the token spent is never refunded, and
            # neither is the attempt: a steer does not reset the budget).
            try:
                end_reason = str(turn.get("reason") or "")
                await self._settle_steers(
                    session_id,
                    "queued",
                    {"aborted": "aborted", "error": "failed"}.get(end_reason, "no_boundary"),
                )
            except Exception:  # noqa: BLE001 - turn.finished must still publish
                log.exception("could not settle steers for %s", session_id)
            self._phase.pop(session_id, None)
            # Contract §23: `turn` grants die with the turn, whether it finished
            # normally, was aborted, or failed.
            self.permissions.end_turn(session_id, turn_id)
            # T1157: from here on the task is only cleaning up; a prompt landing
            # now waits this bounded tail out instead of being refused busy.
            self._closing_turns.add(session_id)
            self._turns.pop(session_id, None)
            self._turn_system.pop(session_id, None)
            self._turn_readable.pop(session_id, None)
            self._turn_directive.pop(session_id, None)
            self._session_skills.pop(session_id, None)
            self._scopes.pop(session_id, None)
            self._state.pop(session_id, None)
            self._turn_ctx.pop(session_id, None)
            self._pending_user_message.pop(session_id, None)
            self._pending_enqueued_at.pop(session_id, None)
            self._turn_compaction.pop(session_id, None)
            # Contract §29: `turn.finished` is the last event of a turn — after
            # the assistant `message.completed`, after the `session.updated(idle)`
            # and (on abort) after the abort cleanup. A failure to publish it must
            # not fail the task; the session is already idle.
            await self._publish_turn_finished(session_id, turn)
            # T1385: automatic compaction moved from this turn boundary to
            # *before the next request* (`_compact_before_request`). A turn that
            # ended below the trigger must leave the summary, floor and prefix
            # byte-identical; a background call here rewrote them after every
            # turn (the 2026-12-24 ``Nini-main`` cache-miss loop).

    def _begin_turn(self, session_id: str, *, stored_model: str | None = None) -> dict[str, Any]:
        # ADR-0014 §2: a child's pinned caps; `None` means "use the engine default".
        budget = self._turn_budgets.get(session_id)
        # The provider this turn runs on, resolved from the session's stored model
        # ref. Kept on the turn (not on `self`) so two concurrent sessions on two
        # providers cannot overwrite each other. ``None`` = keep the default.
        provider = None
        if self.provider_router is not None:
            try:
                provider = self.provider_router(stored_model)
            except Exception:  # noqa: BLE001 - routing must never fail a turn
                provider = None
        turn: dict[str, Any] = {
            "id": new_id("turn"),
            "message_id": self._pending_user_message.get(session_id),
            # The provider this turn is bound to (``None`` = the default provider).
            "provider": provider,
            # Contract §29: only a prompt that waited in the §28 queue has one.
            "enqueued_at": self._pending_enqueued_at.get(session_id),
            "started_monotonic": self._clock(),
            "started_at": iso_now(),
            # Contract §34: segments of one turn. A checkpoint (step interval or
            # budget hit) starts the next segment and resets the per-segment
            # counters below, while the turn-wide totals keep accumulating for the
            # safety ceilings and for `turn.finished`.
            "segment": 1,
            "segment_started_monotonic": self._clock(),
            "segment_tokens": 0,
            "segment_tool_calls": 0,
            "segment_tools_ok": 0,
            "segment_tool_names": {},
            # Tool execution seconds. `tool_seconds` belongs to the current
            # segment; `total_tool_seconds` to the whole turn. Both are subtracted
            # from the wall clock when the seconds budgets are checked, so a long
            # gate/build does not burn the turn's time budget.
            "tool_seconds": 0.0,
            "total_tool_seconds": 0.0,
            # Most recent non-empty assistant text of this turn, for the progress
            # directive (bounded when rendered, never the whole response).
            "last_text": "",
            # `None` for a root turn: `_budget_exhausted` then falls back to the
            # instance defaults, so a root session keeps contract §34 exactly.
            "budget_tokens": budget[0] if budget else None,
            "budget_seconds": budget[1] if budget else None,
            "steps": 0,
            "reason": None,
            "error": None,
            "started": False,
            "finished": False,
            # Contract §36 / design §5.1: how many steers the model actually
            # read this turn (`consumed` count) and how many the context window
            # evicted (phase 1b fills the second one; it is 0 here).
            "steers": 0,
            "steers_evicted": 0,
        }
        self._turn_ctx[session_id] = turn
        return turn

    async def _pin_history_floor(self, session_id: str, turn: dict[str, Any]) -> None:
        """Pin the oldest stored message the transcript may keep for this turn.

        The default transcript is a sliding window of ``budget.messages`` stored
        messages, recomputed on every provider call. Inside a multi-step turn
        that means each request begins one message later than the last, so the
        prompt prefix changes at step 2 and the provider's prompt cache (which
        matches on the *longest identical prefix*) hits only the system prompt —
        roughly ``1k`` cached tokens instead of the whole prefix, which is what
        drained a 400k token budget in an 18-step turn (2026-12-06 report).

        Fix: compute the window's left edge once, when the turn starts, and keep
        it fixed while the turn runs. The window slides again at the next turn
        boundary — a cache miss there is unavoidable, but it happens once per
        turn instead of once per step.

        ``None`` means "history is shorter than the window; keep everything".
        """
        turn["history_floor"] = None
        turn["history_floor_lost"] = False
        turn["history_floor_refetched"] = False
        turn["history_fetch_limit"] = None
        budget = max(1, int(self.budget.messages))
        try:
            rows = await self.store.list_messages(session_id, limit=max(200, budget + 20))
        except Exception:  # noqa: BLE001 - a floor is an optimisation, not a rule
            log.debug("could not read history for %s; window stays dynamic", session_id)
            return
        # T1385: when a compaction summary exists, its floor IS the request's
        # left edge. Align the persisted count floor with it (instead of
        # re-pinning `rows[-60]` / sliding every 18 rows) so the first kept unit
        # stays byte-identical across turns until the next real compaction. A
        # floor outside the tail page is only treated as gone when the page is
        # the whole session; otherwise `_transcript` refetches it.
        compaction_state = await self._compaction_state(session_id)
        compaction_floor = (compaction_state or {}).get("floor")
        if isinstance(compaction_floor, str) and compaction_floor:
            found = any(row.get("id") == compaction_floor for row in rows)
            if found or len(rows) >= max(200, budget + 20):
                turn["history_floor"] = compaction_floor
                metadata = _session_metadata(await self._safe_get_session(session_id))
                await self._persist_history_floor(session_id, metadata, compaction_floor)
                return
        if len(rows) <= budget:
            # Short history: keep everything. No floor is needed, and a stale
            # persisted floor must not be reused after history shrank.
            return
        # P0-1 (2026-12-17): the floor is persisted across turns in
        # `sessions.metadata.context.floor`. Recomputing `rows[-budget]` on every
        # turn slid the window by the k messages the previous turn appended, so
        # the next turn's first call was attributed `history_trimmed` every time
        # (552 calls / 25.2M uncached tokens in the 2026-12-17 snapshot).
        # The floor now sticks while the kept rows still fit the count budget and
        # slides once, in a chunk, down to `TRIM_TARGET_RATIO` of it (60 → 42:
        # one miss per 18 new messages instead of one per turn).
        metadata = _session_metadata(await self._safe_get_session(session_id))
        context = metadata.get("context")
        persisted = context.get("floor") if isinstance(context, dict) else None
        index: int | None = None
        if isinstance(persisted, str) and persisted:
            index = next((i for i, row in enumerate(rows) if row.get("id") == persisted), None)
        if index is not None and len(rows) - index <= budget:
            turn["history_floor"] = persisted
            return
        # One chunk = `TRIM_TARGET_RATIO` of the budget: the 30 % headroom lets
        # the next ~18 stored rows accumulate before the floor has to move again
        # (same rationale as the char trim in context.py).
        target = max(1, min(budget, int(round(budget * TRIM_TARGET_RATIO))))
        if index is not None:
            # Overflow: slide in one chunk (60 → 42) so the next `target` rows
            # are a cache hit.
            floor_id = rows[-target]["id"]
        else:
            # First pin for this session (or the persisted row is gone): the
            # same window as before P0-1 — one miss, then the floor sticks.
            floor_id = rows[-budget]["id"]
        turn["history_floor"] = floor_id
        await self._persist_history_floor(session_id, metadata, floor_id)

    async def _safe_get_session(self, session_id: str) -> dict[str, Any] | None:
        """``get_session`` that never fails a turn (floor persistence is best-effort)."""
        try:
            return await self.store.get_session(session_id)
        except Exception:  # noqa: BLE001
            log.debug("could not read session %s", session_id, exc_info=True)
            return None

    async def _persist_history_floor(
        self, session_id: str, metadata: dict[str, Any], floor_id: str
    ) -> None:
        """Write ``sessions.metadata.context.floor`` (P0-1, across-turn window)."""
        context = metadata.get("context")
        context = dict(context) if isinstance(context, dict) else {}
        if context.get("floor") == floor_id:
            return
        context["floor"] = floor_id
        metadata = {**metadata, "context": context}
        try:
            await self.store.update_session(session_id, metadata=metadata)
        except Exception:  # noqa: BLE001 - a floor is an optimisation
            log.debug("could not persist history floor for %s", session_id, exc_info=True)

    async def _publish_turn_started(self, session_id: str, turn: dict[str, Any]) -> None:
        if not turn.get("message_id"):
            turn["message_id"] = await self._latest_user_message_id(session_id)
        await self.bus.publish(
            "turn.started",
            session_id,
            {
                "message_id": turn.get("message_id"),
                "started_at": turn["started_at"],
                # Contract §29: null for a prompt that ran immediately; the ISO
                # enqueue instant for one that waited in the §28 queue. A metrics
                # reader gets queue_wait_ms without joining on queue_id.
                "enqueued_at": turn.get("enqueued_at"),
            },
        )
        turn["started"] = True

    def _drain_subagent_usage(self, session_id: str) -> tuple[int, int]:
        """`(tokens, wall_ms)` this turn's children spent; `(0, 0)` without a spawner.

        A bare ``Agent`` in tests has no orchestrator, and ``MemoryRuntime`` may
        not either — both must report exactly what they reported before.
        """

        drain = getattr(self.subagents, "drain_usage", None)
        if drain is None:
            return (0, 0)
        try:
            return drain(session_id)
        except Exception:  # noqa: BLE001 - accounting never fails a finished turn
            log.debug("could not drain subagent usage for %s", session_id, exc_info=True)
            return (0, 0)

    async def _detach_round(self, session_id: str, turn: dict[str, Any], tokens_used: int) -> bool:
        """Resolve this turn's detached children; ``True`` = take one more round.

        ADR-0024 §4. Three things have to hold before the turn spends another
        provider call on fresh results: something was detached, the turn has not
        used its one extra round, and there is budget left to pay for it. When
        any fails the results are simply dropped — the children still get taken
        down by ``_cancel_detached`` and their spend is still charged to the turn.
        """

        converge = getattr(self.subagents, "converge", None)
        if converge is None:
            return False
        still_running = getattr(self.subagents, "has_detached", None)
        if still_running is not None and not still_running(session_id):
            return False

        rounds = int(turn.get("detached_rounds") or 0)
        cap = int(getattr(self.subagents, "max_detached_continues", 1))
        affordable = (
            rounds < cap
            and self._budget_exhausted(turn, tokens_used) is None
            and self._total_budget_exhausted(turn, int(turn.get("tokens_used") or 0)) is None
        )
        if not affordable:
            # Converge anyway: the children must still be resolved before
            # `turn.finished`, so the turn's cost report is complete.
            await self._call_converge(converge, session_id, turn, immediate=True)
            return False

        summaries = await self._call_converge(converge, session_id, turn)
        if not summaries:
            return False
        turn["detached_rounds"] = rounds + 1
        # Contract §34: an engine notice reaches the model as a *system*
        # directive, so the continuation costs no extra user turn.
        from .subagent import render_detached_directive

        self.set_turn_directive(session_id, render_detached_directive(summaries))
        return True

    async def _call_converge(
        self, converge: Any, session_id: str, turn: dict[str, Any], *, immediate: bool = False
    ) -> list[Any]:
        """Call ``converge`` with this turn's remaining wall time as the cap.

        ``immediate`` waits nothing: the turn is already out of budget, so the
        children are cut now instead of being given a grace period the turn
        cannot pay for.
        """

        if immediate:
            timeout = 0.0
        else:
            fallback = float(getattr(self.subagents, "converge_fallback", 600.0))
            budget = float(turn.get("budget_seconds") or 0.0)
            if budget > 0 and (
                turn.get("segment_started_monotonic") is not None
                or turn.get("started_monotonic") is not None
            ):
                # Same active-time coat as `_budget_exhausted`: tool time is not
                # charged to the turn's wall-clock budget.
                timeout = max(0.0, budget - self._active_seconds(turn))
            else:
                timeout = fallback
        try:
            return await converge(session_id, timeout)
        except Exception:  # noqa: BLE001 - convergence never fails a finished turn
            log.debug("could not converge detached subagents for %s", session_id, exc_info=True)
            return []

    async def _cancel_detached(self, session_id: str) -> None:
        """Take down any detached child still owed by this turn (ADR-0024 §3)."""

        cancel = getattr(self.subagents, "cancel_detached", None)
        if cancel is None:
            return
        try:
            await cancel(session_id)
        except Exception:  # noqa: BLE001 - teardown must never mask the turn's cause
            log.debug("could not cancel detached subagents for %s", session_id, exc_info=True)

    async def _publish_turn_finished(self, session_id: str, turn: dict[str, Any]) -> None:
        """Publish ``turn.finished`` exactly once per turn (idempotent by design)."""
        if turn.get("finished"):
            return
        turn["finished"] = True
        if not turn.get("started"):
            # An abort can land before the task's first step (the turn task is
            # cancelled before it ever published `turn.started`). Still bracket
            # the turn, so no client ever sees a `turn.finished` without a start.
            try:
                await self._publish_turn_started(session_id, turn)
            except (Exception, asyncio.CancelledError):  # noqa: BLE001 - teardown
                log.debug("could not publish a late turn.started for %s", session_id)
        reason = str(turn.get("reason") or "error")
        if reason not in TURN_REASONS:  # pragma: no cover - defensive
            log.warning("unknown turn reason %r for %s, reporting 'error'", reason, session_id)
            reason = "error"
        started = float(turn.get("started_monotonic") or self._clock())
        duration_ms = max(0, int((self._clock() - started) * 1000))
        steps = int(turn.get("steps") or 0)
        data: dict[str, Any] = {
            "message_id": turn.get("message_id"),
            "reason": reason,
            "duration_ms": duration_ms,
            "steps": steps,
            # Contract §36 (design §5.1): how many steers the model actually read
            # this turn and how many slid out of the context window. Both are
            # additive; an older client ignores them. `inflight` is never counted
            # (steer_used_rate's numerator is `turn.steered` alone).
            "steers": int(turn.get("steers") or 0),
            "steers_evicted": int(turn.get("steers_evicted") or 0),
            # Contract §29/§34: provenance of the turn, so a metrics reader can
            # segment by release without guessing from optional budget fields.
            # `agent_version` is always present; `model` is the wire model id the
            # turn actually ran with (absent when the turn never reached a model
            # call, e.g. an abort before the first step).
            "agent_version": __version__,
        }
        model = turn.get("model")
        if model:
            data["model"] = str(model)
        if reason in {"max_iterations", "checkpoint_exhausted"}:
            # The interval that was reached (same key as the legacy §24 surface,
            # so a client that already renders "N 轮" needs no new branch).
            data["iterations"] = self.max_iterations
        # Contract §34 rule 3: how many automatic continuations this turn did.
        # Absent (not 0) for turns that never reached a checkpoint.
        checkpoints = int(turn.get("checkpoints") or 0)
        if checkpoints:
            data["checkpoints"] = checkpoints
        # Contract §34 rule 4: which hard budget ended the turn (when one did).
        # All three fields are optional; an older client ignores them and keeps
        # rendering `reason: checkpoint_exhausted` exactly as before.
        # ADR-0014 §3: what this turn spent *delegating*, reported separately
        # from the parent's own budget. Absent (not 0) when the turn spawned
        # nothing, so a client that does not know the field sees byte-identical
        # output for every non-delegating turn.
        subagent_tokens, subagent_wall_ms = self._drain_subagent_usage(session_id)
        if subagent_tokens or subagent_wall_ms:
            data["subagent_tokens"] = subagent_tokens
            data["subagent_wall_ms"] = subagent_wall_ms
        budget_hit = turn.get("budget_hit")
        if budget_hit in {"tokens", "seconds", "total_tokens", "total_seconds", "total_steps"}:
            data["budget_hit"] = budget_hit
            data["tokens_used"] = max(0, int(turn.get("tokens_used") or 0))
            # `budget` is in the unit `budget_hit` names: tokens for "tokens" /
            # "total_tokens", seconds for "seconds" / "total_seconds", steps for
            # "total_steps".
            # ADR-0014 §2: the cap that actually fired is the one on the turn (a
            # child's 60k/900s slice), not the engine default a root turn inherits.
            # The `total_*` safety ceilings are engine-wide per-turn caps.
            if budget_hit == "tokens":
                data["budget"] = int(turn.get("budget_tokens") or self.turn_budget_tokens)
            elif budget_hit == "seconds":
                data["budget"] = float(turn.get("budget_seconds") or self.turn_budget_seconds)
            elif budget_hit == "total_tokens":
                data["budget"] = int(self.turn_total_tokens)
            elif budget_hit == "total_steps":
                data["budget"] = int(self.max_turn_steps)
            else:
                data["budget"] = float(self.turn_total_seconds)
        error = turn.get("error")
        if reason == "error" and error:
            # A one-line summary, never a stack trace: the client renders it next
            # to "回合失败"; the full traceback stays in the daemon log.
            data["error"] = str(error)
            code = turn.get("error_code")
            if code:
                # The machine code on its own (`stream_interrupted`, …), so a
                # consumer never has to split "code: sentence".
                data["error_code"] = str(code)
        try:
            await self.bus.publish("turn.finished", session_id, data)
        except Exception:  # noqa: BLE001 - the turn already ended; stay honest in logs
            log.exception("could not publish turn.finished for %s", session_id)
        self._remember_last_turn(session_id, turn, reason, duration_ms, steps)

    def _remember_last_turn(
        self,
        session_id: str,
        turn: dict[str, Any],
        reason: str,
        duration_ms: int,
        steps: int,
    ) -> None:
        if len(self._last_turns) > 512:  # bounded: one small dict per live session
            self._last_turns.pop(next(iter(self._last_turns)), None)
        self._last_turns[session_id] = {
            "message_id": turn.get("message_id"),
            "reason": reason,
            "duration_ms": duration_ms,
            "steps": steps,
            "checkpoints": int(turn.get("checkpoints") or 0),
            "budget_hit": turn.get("budget_hit"),
            # `/loop`: successful tool calls of this turn, the progress signal.
            "tools_ok": int(turn.get("tools_ok") or 0),
            "finished_at": iso_now(),
        }

    async def _latest_user_message_id(self, session_id: str) -> str | None:
        """Newest stored user message (fallback for a direct ``start()``)."""
        try:
            rows = await self.store.list_messages(session_id, limit=50)
        except Exception:  # noqa: BLE001 - the event is optional metadata
            log.debug("could not look up the newest user message for %s", session_id)
            return None
        for row in reversed(rows):
            if (row.get("role") or "") == "user":
                return row.get("id")
        return None

    async def _turn_initiator(self, session_id: str, turn: Mapping[str, Any]) -> dict[str, Any]:
        """The identity that opened this turn (T1028), for the host-only judgement.

        Read from ``message_authors`` — the same row the transcript uses (T816) —
        keyed by the user message that opened the turn (`turn["message_id"]`,
        contract §29), falling back to the newest user message for a direct
        ``start()``. Nothing is inferred: an unreadable or absent row answers
        ``{"kind": "unknown"}``, which the permission gate treats exactly like the
        pre-T1028 behaviour instead of inventing a guest.
        """
        message_id = turn.get("message_id") or await self._latest_user_message_id(session_id)
        if not message_id:
            return {"kind": "unknown"}
        try:
            authors = await self.store.message_authors(session_id, message_ids=[message_id])
        except Exception:  # noqa: BLE001 - attribution must never fail a turn
            log.debug("could not read the author of %s", message_id, exc_info=True)
            return {"kind": "unknown"}
        return authors.get(message_id) or {"kind": "unknown"}

    def session_workspace(self, session: Mapping[str, Any] | None) -> Path:
        """The directory this session's tools run in.

        `sessions.cwd` used to be pure metadata: a session moved to another
        project kept running every tool in the daemon's own workspace, so the
        project chip and the shell disagreed. A registered, existing cwd *is* the
        turn's workspace (the daemon already refuses any cwd outside
        workspace ∪ project roots); anything missing or unreadable falls back to
        the daemon workspace rather than failing a turn.
        """
        raw = (session or {}).get("cwd")
        if isinstance(raw, str) and raw.strip():
            try:
                resolved = Path(raw).expanduser().resolve()
            except OSError:
                return self.workspace
            if resolved.is_dir():
                return resolved
        return self.workspace

    async def _run(
        self, session_id: str, turn: dict[str, Any], *, session: dict | None = None
    ) -> None:
        if session is None:
            session = await self.store.get_session(session_id)
        if session is None:
            raise SessionNotFound(session_id)
        # This turn's provider (``turn["provider"]``, resolved in `_begin_turn`)
        # or the runtime default. Never assigned to `self.provider`.
        provider = turn.get("provider") or self.provider
        model = self._wire_model_for_session(session.get("model"), provider)
        # Contract §29/§34: `turn.finished.model` reports the model this turn ran
        # with (recorded before the first call so a failing turn still names it).
        turn["model"] = model
        # T1028: who opened this turn, read once. Every ask the turn creates names
        # it on the permission row, so "may this visitor settle this dialog?" is
        # answered by the *initiator's identity* — never by the tool's name.
        turn["initiator"] = await self._turn_initiator(session_id, turn)
        # Who refused an outside-workspace path during this turn, in order. The
        # tool only learns `False`, so the decider is captured here, where the
        # permission outcome still exists.
        refusals: list[tuple[str, str | None]] = []

        async def _request_external(resolved: Any, raw: str) -> bool:
            """Ask before touching a path outside the workspace.

            The workspace is a declaration, not a cage: stepping outside asks
            the same permission manager the other tools use, so the answer is
            attributed to a real decider (`cli`/`web`/`mobile`) instead of being
            silently refused. A `session`-scoped grant covers later external
            paths in this session, which is what stops a bulk operation from
            asking once per file.
            """
            outcome = await self.permissions.request(
                session=session_id,
                tool=EXTERNAL_PATH_TOOL,
                title=f"use path outside workspace: {resolved}",
                payload={
                    "path": str(resolved),
                    "argument": raw,
                    "workspace": str(workspace),
                },
                turn=self._turns.get(session_id),
                author=turn_author(turn),
            )
            if not outcome.allowed:
                # Remember *who* refused so the tool part can be attributed to a
                # real decider rather than invented.
                refusals.append((outcome.by, outcome.reason))
            return outcome.allowed

        workspace = self.session_workspace(session)
        skill_state = self._session_skills.get(session_id)

        async def _request_skill_permission(name: str, skill: Any) -> Any:
            """Ask the ordinary permission manager for an `ask` skill body.

            Reuses the same session/turn scopes and unattended denial as every
            other approval: a headless child gets `no_approval_channel` without
            waiting, and a guest-steered turn asks with the guest as author.
            A local skill whose real directory is inside a trusted root is
            auto-approved for a host/subagent turn (review_auto + the same
            `permission.resolved` policy announcement as in-project writes).
            Remote skills stay ask; a guest turn is never exempt.
            """
            title = f"load skill: {name}"
            payload = {
                "name": name,
                "source": getattr(skill, "source", None),
                "permission": getattr(skill, "permission", "ask"),
            }
            skill_path = str(getattr(skill, "path", "") or "")
            if (
                self.project_writes_auto
                and not self.permissions.in_bypass(session_id)
                and skill_path
                and not skill_path.startswith("remote:")
                and getattr(skill, "source", None) != "remote"
            ):
                # Trust the skill when its *lexical* path (no symlink resolve —
                # only expanduser/abspath/normpath) is inside a trusted root, or
                # when its resolved real directory is. A skill registered under
                # `<NINI_HOME>/skills` whose symlink points outside (e.g. a
                # user's `~/.nini/workspaces/default/skills/<name>` link) is
                # therefore auto-approved; after loading, SkillTool adds the
                # resolved real directory to this turn's trusted roots.
                lexical = Path(os.path.abspath(os.path.expanduser(skill_path)))
                trusted = within_trusted_roots(ctx, lexical)
                if not trusted:
                    try:
                        root = Path(skill_path).expanduser().resolve().parent
                    except OSError:
                        root = None
                    trusted = root is not None and within_trusted_roots(ctx, root)
                if trusted:
                    denied = await self.permissions.review_auto(
                        session=session_id, tool="skill", title=title, payload=payload
                    )
                    if denied is not None:
                        return denied
                    if self.permissions.publish is not None:
                        await self.permissions.publish(
                            "permission.resolved",
                            session_id,
                            {
                                "request_id": None,
                                "decision": "allow",
                                "by": "policy",
                                "scope": "workspace",
                                "tool": "skill",
                            },
                        )
                    return PermissionOutcome(
                        request_id=None,
                        decision="allow",
                        by="policy",
                        auto=True,
                        scope="workspace",
                        tool="skill",
                    )
            return await self.permissions.request(
                session=session_id,
                tool="skill",
                title=title,
                payload=payload,
                message_id=turn.get("message_id"),
                turn=self._turns.get(session_id),
                author=turn_author(turn),
            )

        async def _publish_skill_event(kind: str, data: dict[str, Any]) -> None:
            try:
                await self.bus.publish(kind, session_id, data)
            except Exception:  # noqa: BLE001 - skill telemetry must never fail a tool
                log.debug("could not publish %s for %s", kind, session_id, exc_info=True)

        # Trusted dirs for this turn: runtime data homes + registered project
        # roots + local skill dirs already referenced/loaded this turn. Empty
        # when `NINI_PROJECT_WRITES=ask` closes every auto-approval.
        trusted_roots: tuple[Path, ...] = ()
        if self.project_writes_auto:
            seen_roots: list[Path] = []
            for item in (
                *self._trusted_roots(),
                *self._turn_readable.get(session_id, ()),
            ):
                try:
                    root = Path(item).expanduser().resolve()
                except OSError:
                    continue
                if root not in seen_roots:
                    seen_roots.append(root)
            trusted_roots = tuple(seen_roots)

        ctx = ToolContext(
            workspace=workspace,
            bash_timeout=self.bash_timeout,
            max_output=self.max_output,
            env=self.env,
            session_id=session_id,
            # ADR-0020: the `task` tool reaches the runtime through here. `None`
            # (MemoryRuntime, a bare Agent in tests) makes `task` answer
            # `subagent_unavailable` instead of pretending to spawn.
            subagents=self.subagents,
            request_external=_request_external,
            external_refusals=refusals,
            questions=self.questions,
            # T1124: a decision card records who was asked, so the answer gate
            # can tell the visitor's own card from one the host (or another
            # visitor) raised in a session both of them can see. Same
            # expression as the permission path below (`turn_author`), read
            # lazily so a mid-turn steer is reflected.
            initiator=lambda: turn_author(turn),
            # The skills this turn expanded name their own base directory in the
            # injected text (`dir="…"`, `scripts/…`, `offset=`), so reading it is
            # following instructions, not a new request. Without this the hint was
            # undeliverable exactly where it mattered most: a subagent's dialog
            # has no one to answer it and is denied immediately.
            readable_roots=self._turn_readable.get(session_id, ()),
            trusted_roots=trusted_roots,
            trusted_roots_auto=self.project_writes_auto,
            scratch_dir=self.scratch_dir,
            # T807: `history_search` reads this session's transcript through the
            # store; `note` writes the working-state ledger. Both are optional
            # capabilities the tools feature-detect (`None` answers honestly).
            store=self.store,
            workstate_note=lambda kind, text: self._note_workstate(session_id, kind, text),
            # T1287: progressive-disclosure skill loading (index in system
            # prompt, body via the `skill` tool, permission via PermissionManager).
            skills=skill_state,
            request_skill_permission=_request_skill_permission,
            publish_event=_publish_skill_event,
        )

        # Contract §29: one "step" is one model round; tool-only turns are what
        # makes a turn long, so the count is what the TUI shows as "完成 · N 步".
        tool_calls_total = 0
        # Contract §34 bookkeeping: `window_steps` counts rounds since the last
        # checkpoint, `attempt` how many automatic continuations already happened,
        # `segment_tokens` the non-cached tokens of the current segment (the
        # per-segment budget is checked against this, while `tokens_used` is the
        # whole-turn total reported on events and checked by the safety ceiling).
        window_steps = 0
        attempt = 0
        # How many of `max_auto_continues` the *budget* checkpoints (tokens /
        # seconds) have spent. Step checkpoints no longer draw on this count
        # (contract §34, 2026-12-29) — only the budget ones do.
        budget_attempts = 0
        tokens_used = 0
        segment_tokens = 0
        # Raw counters of the whole turn (input keeps the cache hit inside it).
        # Persisted on the wrap-up message: its own round usually reports nothing
        # (the stream may even have failed), and a synthetic row reading
        # "0 → 0 tokens" in the transcript is pure noise.
        usage_total = Usage()
        # Set when a checkpoint is refused (or a hard budget ran out): the loop
        # stops asking for work and the turn wraps up with a done/remaining summary.
        stop_cause: str | None = None
        while True:
            turn["steps"] = int(turn.get("steps") or 0) + 1
            window_steps += 1
            # Design §6.2: at the loop top the tools of the previous step have
            # been collected and the next model request is not out yet — the one
            # moment a steer may join the wire. `pending -> inflight` happens
            # here (before `_transcript`, so the rebuilt wire carries it).
            await self._take_steers(session_id, turn["id"])
            # T1385: compact *before* the provider request when the estimated
            # demand crossed the watermark. Below it this is a pure estimate and
            # changes nothing (summary, floor, prefix stay byte-identical).
            try:
                await self._compact_before_request(session_id, turn)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - compaction must never fail a turn
                log.exception("could not check pre-request compaction for %s", session_id)
            transcript, context_stats = await self._transcript(session_id)
            # Design §4.2 write point 1: a model request is about to go out.
            self._phase[session_id] = "streaming"
            assistant = await self._create_message(
                session_id, "assistant", data={"turn": turn["id"]}
            )
            self._state[session_id] = {
                "message_id": assistant["id"],
                "text_part_id": None,
                "reasoning_part_id": None,
                "text": [],
                "reasoning": [],
                "tool_calls": 0,
            }
            text, usage, tool_calls = await self._stream_assistant(
                session_id, assistant, transcript, model
            )
            await self._flush_text(session_id, assistant, text)
            await self._flush_reasoning(
                session_id, assistant, "".join(self._state[session_id].get("reasoning", []))
            )
            step_tokens = _usage_tokens(usage)
            tokens_used += step_tokens
            segment_tokens += step_tokens
            usage_total = _add_usage(usage_total, usage)
            # Contract §34: keep the running total on the turn so `turn.finished`
            # and the wrap-up notice can report it without recomputing anything.
            turn["tokens_used"] = tokens_used
            turn["segment_tokens"] = segment_tokens
            if str(text or "").strip():
                # Most recent non-empty assistant text, for the progress directive.
                turn["last_text"] = str(text).strip()
            if not tool_calls:
                # ADR-0024 §4: a turn is not over while it still owes detached
                # results. One more round lets the model act on them; past that
                # the turn would just be paying for its own tail. The extra round
                # is a model call like any other: the loop top already counts it,
                # so counting it here too made one round consume two checkpoint
                # intervals (the checkpoint fired a full round early).
                if await self._detach_round(session_id, turn, segment_tokens):
                    continue
                await self._finish_assistant_message(
                    session_id,
                    assistant,
                    text,
                    usage,
                    tool_calls_total=tool_calls_total,
                    turn=turn,
                    context=context_stats,
                )
                break
            tool_calls_total += len(tool_calls)
            turn["segment_tool_calls"] = int(turn.get("segment_tool_calls") or 0) + len(tool_calls)
            names = turn.get("segment_tool_names")
            if not isinstance(names, dict):
                names = {}
                turn["segment_tool_names"] = names
            for call in tool_calls:
                names[call.name] = int(names.get(call.name) or 0) + 1
            # Design §4.2 write point 2: the stream asked for tools, so another
            # model request is guaranteed once they are collected — this is what
            # makes `auto` choose steer without guessing.
            self._phase[session_id] = "tools"
            await self._complete_message(
                session_id,
                assistant,
                text,
                usage,
                tool_calls=tool_calls,
                # Which budget trimmed *this* step's request and by how much:
                # the insights board attributes a later cache miss to the
                # window (`message_count`) or the char budget (`char_count`).
                extra={"context": context_payload(context_stats)},
            )
            for call in tool_calls:
                await self._execute_tool(session_id, assistant["id"], call, ctx)

            # Contract §34 rule 4: a hard budget is checked after *every* step, so
            # a runaway turn stops mid-window instead of at the next checkpoint.
            total_hit = self._total_budget_exhausted(turn, tokens_used)
            if total_hit:
                # Whole-turn safety ceiling reached: never auto-continue past it.
                log.info(
                    "turn %s hit the %s safety ceiling at step %s; wrapping up",
                    turn.get("id"),
                    total_hit,
                    turn.get("steps"),
                )
                stop_cause = "checkpoint_exhausted"
                turn["budget_hit"] = total_hit
                break
            # 2026-12-31 stop-loss: hard ceiling on model rounds in one turn.
            # Same place as the whole-turn budgets, never auto-continues past it.
            if self.max_turn_steps > 0 and int(turn.get("steps") or 0) >= self.max_turn_steps:
                log.info(
                    "turn %s hit the total_steps safety ceiling (%s) at step %s; wrapping up",
                    turn.get("id"),
                    self.max_turn_steps,
                    turn.get("steps"),
                )
                stop_cause = "checkpoint_exhausted"
                turn["budget_hit"] = "total_steps"
                break
            budget_hit = self._budget_exhausted(turn, segment_tokens)
            if budget_hit:
                if (
                    self._budget_auto_continue_enabled(turn)
                    and budget_attempts < self.max_auto_continues
                ):
                    # Contract §34 (2026-12-24): do not hand the turn back to the
                    # user on a budget hit — open the next segment in the same
                    # turn, resetting the segment counters and injecting progress.
                    log.info(
                        "turn %s hit the %s budget at step %s; auto-continuing as segment %s",
                        turn.get("id"),
                        budget_hit,
                        turn.get("steps"),
                        int(turn.get("segment") or 1) + 1,
                    )
                    budget_attempts += 1
                    attempt += 1
                    await self._start_next_segment(
                        session_id,
                        turn,
                        attempt=attempt,
                        trigger=budget_hit,
                        tokens_used=tokens_used,
                        segment_tokens=segment_tokens,
                        window_steps=window_steps,
                    )
                    window_steps = 0
                    segment_tokens = 0
                    continue
                log.info(
                    "turn %s hit the %s budget at step %s; wrapping up",
                    turn.get("id"),
                    budget_hit,
                    turn.get("steps"),
                )
                stop_cause = "checkpoint_exhausted"
                turn["budget_hit"] = budget_hit
                break
            if window_steps >= self.max_iterations:
                # Contract §34: reaching the interval is a *checkpoint*, not the
                # end of the turn. Same `turn_id`, same transcript, no new user
                # message — just an event and a system-level nudge.
                # Contract §34 revision (2026-12-29): a **step** checkpoint no
                # longer consumes `max_auto_continues`. A root turn that keeps
                # making progress used to be cut off at 32 × (1 + 12) = 416
                # steps with ~45 % of the token budget and ~12 % of the wall
                # clock still unspent (reported: "上下文耗尽，需要手动继续").
                # Such a turn now only ends at the whole-turn safety ceilings
                # checked above (`_total_budget_exhausted`). `max_auto_continues
                # == 0` still means "no automatic continuation at all", and a
                # pinned per-child slice (ADR-0014 §2) keeps the counted
                # behaviour.
                step_continues = self.max_auto_continues > 0 and (
                    not self._pinned_budget(turn) or attempt < self.max_auto_continues
                )
                if step_continues:
                    attempt += 1
                    await self._start_next_segment(
                        session_id,
                        turn,
                        attempt=attempt,
                        trigger="steps",
                        tokens_used=tokens_used,
                        segment_tokens=segment_tokens,
                        window_steps=window_steps,
                    )
                    window_steps = 0
                    segment_tokens = 0
                    continue
                stop_cause = "checkpoint_exhausted"
                break

        if stop_cause is not None:
            # Contract §34 rule 2: out of automatic continuations (or out of
            # budget) — the model first hands back "done / remaining", then the
            # turn ends as `checkpoint_exhausted`. Never a silent stop.
            await self._finish_checkpoint_exhausted(
                session_id,
                turn,
                model,
                attempt=attempt,
                tokens_used=tokens_used,
                usage_total=usage_total,
            )

        # ADR-0024 §3: whatever ends a turn, its detached children end with it.
        await self._cancel_detached(session_id)
        await self._set_status(session_id, "idle")

    def _active_seconds(self, turn: dict[str, Any], *, whole_turn: bool = False) -> float:
        """Contract §34: active wall time, excluding tool execution time.

        ``seconds`` budgets charge the time the turn spent *working* — model
        calls and waiting — not the time a tool was running. A 13-minute gate or
        build is work the turn is waiting on, not budget it burned (RCA
        2026-12-24: two turns ended on the 30-minute ceiling while a long command
        was running). ``whole_turn`` reads the turn-wide tool accumulator; the
        default reads the current segment's (both are reset on a new segment
        except the turn-wide total).
        """
        if whole_turn:
            started = turn.get("started_monotonic")
            tools = float(turn.get("total_tool_seconds") or 0.0)
        else:
            started = turn.get("segment_started_monotonic")
            if started is None:
                started = turn.get("started_monotonic")
            tools = float(turn.get("tool_seconds") or 0.0)
        if started is None:
            return 0.0
        return max(0.0, (self._clock() - float(started)) - tools)

    def _budget_exhausted(self, turn: dict[str, Any], tokens_used: int) -> str | None:
        """Contract §34 rule 4: ``None`` or the name of the budget that ran out.

        ``tokens_used`` is the **segment** total (``turn["segment_tokens"]``): a
        budget hit starts the next segment with this counter at zero. The
        whole-turn safety ceiling lives in :meth:`_total_budget_exhausted`.
        """

        # A subagent child carves a *smaller* budget out of the parent's turn
        # (ADR-0014 §2), so the effective caps travel on the turn itself.
        cap_tokens = int(turn.get("budget_tokens") or self.turn_budget_tokens)
        cap_seconds = float(turn.get("budget_seconds") or self.turn_budget_seconds)
        if cap_tokens > 0 and tokens_used > cap_tokens:
            return "tokens"
        if cap_seconds > 0 and self._active_seconds(turn) > cap_seconds:
            return "seconds"
        return None

    def _total_budget_exhausted(self, turn: dict[str, Any], tokens_used: int) -> str | None:
        """Contract §34: whole-turn safety ceiling — never reset by a new segment.

        ``tokens_used`` is the whole-turn total. Returns ``"total_tokens"`` /
        ``"total_seconds"`` or ``None``. When hit the turn wraps up with
        ``checkpoint_exhausted`` and that reason on the wire.
        """
        cap_tokens = int(self.turn_total_tokens)
        cap_seconds = float(self.turn_total_seconds)
        if cap_tokens > 0 and tokens_used > cap_tokens:
            return "total_tokens"
        if cap_seconds > 0 and self._active_seconds(turn, whole_turn=True) > cap_seconds:
            return "total_seconds"
        return None

    def _pinned_budget(self, turn: dict[str, Any]) -> bool:
        """ADR-0014 §2: a pinned per-child slice is a hard safety cap.

        Such a turn may not auto-continue on a budget hit *or* on a step
        checkpoint — auto-continuing would let a child spend many times the
        slice its parent granted.
        """
        return turn.get("budget_tokens") is not None or turn.get("budget_seconds") is not None

    def _budget_auto_continue_enabled(self, turn: dict[str, Any]) -> bool:
        """Whether a budget hit may open the next segment of this turn."""
        if not self.auto_continue_on_budget:
            return False
        # ADR-0014 §2: a pinned per-child slice is a hard safety cap, not a
        # segment budget — auto-continuing on it would let a child spend many
        # times the slice its parent granted.
        if self._pinned_budget(turn):
            return False
        return True

    def _continuation_directive(
        self,
        turn: dict[str, Any],
        *,
        attempt: int,
        trigger: str | None,
        tokens_used: int,
        segment_tokens_used: int,
        steps: int,
        segment_steps: int,
    ) -> str:
        """The deterministic progress summary for the segment about to start."""
        return progress_directive(
            attempt=attempt,
            segment=int(turn.get("segment") or 1) + 1,
            steps=steps,
            segment_steps=segment_steps,
            trigger=trigger,
            tokens_used=tokens_used,
            segment_tokens_used=segment_tokens_used,
            token_budget=int(turn.get("budget_tokens") or self.turn_budget_tokens),
            active_seconds=self._active_seconds(turn),
            second_budget=float(turn.get("budget_seconds") or self.turn_budget_seconds),
            tool_calls=int(turn.get("segment_tool_calls") or 0),
            tools_ok=int(turn.get("segment_tools_ok") or 0),
            tool_names=turn.get("segment_tool_names") or {},
            last_text=str(turn.get("last_text") or ""),
        )

    async def _start_next_segment(
        self,
        session_id: str,
        turn: dict[str, Any],
        *,
        attempt: int,
        trigger: str | None,
        tokens_used: int,
        segment_tokens: int,
        window_steps: int,
    ) -> None:
        """Contract §34: open the next segment of the same turn.

        Resets the per-segment counters (steps/seconds/tokens), publishes
        ``turn.checkpoint`` and injects the progress summary as a system-level
        directive (no new user message, no extra model call). The whole-turn
        totals (``tokens_used``, ``total_tool_seconds``) keep accumulating for
        the safety ceilings and for ``turn.finished``.
        """
        directive = self._continuation_directive(
            turn,
            attempt=attempt,
            trigger=trigger,
            tokens_used=tokens_used,
            segment_tokens_used=segment_tokens,
            steps=int(turn.get("steps") or 0),
            segment_steps=window_steps,
        )
        turn["segment"] = int(turn.get("segment") or 1) + 1
        turn["segment_started_monotonic"] = self._clock()
        turn["segment_tokens"] = 0
        turn["tool_seconds"] = 0.0
        turn["segment_tool_calls"] = 0
        turn["segment_tools_ok"] = 0
        turn["segment_tool_names"] = {}
        await self._publish_checkpoint(
            session_id,
            turn,
            attempt=attempt,
            tokens_used=tokens_used,
            segment_tokens=segment_tokens,
            trigger=trigger,
        )
        self.set_turn_directive(session_id, directive)

    async def _publish_checkpoint(
        self,
        session_id: str,
        turn: dict[str, Any],
        *,
        attempt: int,
        tokens_used: int,
        segment_tokens: int | None = None,
        trigger: str | None = None,
    ) -> None:
        """Broadcast ``turn.checkpoint`` (contract §34).

        Deliberately cheap: it publishes one event and touches no transcript. A
        failed publish must not end the turn — the loop keeps going, the client
        merely misses one marker.
        """
        started = float(turn.get("started_monotonic") or self._clock())
        # Bookkeeping for `turn.finished.checkpoints`: the count is what the turn
        # did, no matter how it ends (completed / exhausted / aborted / error).
        turn["checkpoints"] = attempt
        data: dict[str, Any] = {
            "message_id": turn.get("message_id"),
            "step": int(turn.get("steps") or 0),
            "attempt": attempt,
            "segment": int(turn.get("segment") or 1),
            "max_auto_continues": self.max_auto_continues,
            "auto": True,
            "auto_continue_on_budget": self.auto_continue_on_budget,
            "tokens_used": tokens_used,
            "elapsed_ms": max(0, int((self._clock() - started) * 1000)),
        }
        if segment_tokens is not None:
            data["segment_tokens_used"] = max(0, int(segment_tokens))
        if trigger:
            data["budget_hit"] = trigger
            if trigger == "steps":
                data["budget"] = self.max_iterations
            elif trigger == "tokens":
                data["budget"] = int(turn.get("budget_tokens") or self.turn_budget_tokens)
            elif trigger == "seconds":
                data["budget"] = float(turn.get("budget_seconds") or self.turn_budget_seconds)
        try:
            await self.bus.publish("turn.checkpoint", session_id, data)
        except Exception:  # noqa: BLE001 - a marker must never kill a live turn
            log.exception("could not publish turn.checkpoint for %s", session_id)

    async def _finish_checkpoint_exhausted(
        self,
        session_id: str,
        turn: dict[str, Any],
        model: str | None,
        *,
        attempt: int,
        tokens_used: int = 0,
        usage_total: Usage | None = None,
    ) -> None:
        """Wrap the turn up: ask for done/remaining, then close it honestly.

        Contract §34 rule 2: after the last automatic continuation the model gets
        exactly one more round with :data:`WRAPUP_DIRECTIVE` (system level, no new
        user message). Tool calls in that round are ignored on purpose — the turn
        is over; executing them would restart the work it is wrapping up.

        The closing row carries the **whole turn's** raw usage (``usage_total`` plus
        this round). Its own round often reports nothing at all — the wrap-up stream
        can fail, and the synthesized notice is engine text, not model output — so
        persisting only this round left a real transcript row reading
        ``0 → 0 tokens``. Raw counters on purpose: the row is rendered beside
        historical messages, which were recorded in the provider's own unit.
        """
        self.set_turn_directive(session_id, WRAPUP_DIRECTIVE)
        turn["steps"] = int(turn.get("steps") or 0) + 1
        assistant = await self._create_message(session_id, "assistant", data={"turn": turn["id"]})
        self._state[session_id] = {
            "message_id": assistant["id"],
            "text_part_id": None,
            "reasoning_part_id": None,
            "text": [],
            "reasoning": [],
            "tool_calls": 0,
        }
        text = ""
        usage = Usage()
        try:
            transcript, _ = await self._transcript(session_id)
            text, usage, _ = await self._stream_assistant(session_id, assistant, transcript, model)
            await self._flush_text(session_id, assistant, text)
            await self._flush_reasoning(
                session_id, assistant, "".join(self._state[session_id].get("reasoning", []))
            )
        except Exception as exc:  # noqa: BLE001 - the turn must still close
            log.warning("wrap-up round failed for %s: %s", session_id, exc)
        wrap_tokens = _usage_tokens(usage)
        tokens_used += wrap_tokens
        turn["tokens_used"] = tokens_used
        turn["segment_tokens"] = int(turn.get("segment_tokens") or 0) + wrap_tokens
        # The closing row reports the whole turn, not just this (often empty) round.
        turn_usage = _add_usage(usage_total or Usage(), usage)
        if not str(text).strip():
            # A silent wrap-up would reproduce the §29 defect ("… and then nothing").
            hit = turn.get("budget_hit")
            token_budget = (
                int(self.turn_total_tokens)
                if hit == "total_tokens"
                else int(turn.get("budget_tokens") or self.turn_budget_tokens)
            )
            second_budget = (
                float(self.turn_total_seconds)
                if hit == "total_seconds"
                else float(turn.get("budget_seconds") or self.turn_budget_seconds)
            )
            notice = checkpoint_notice(
                attempt=attempt,
                steps=int(turn.get("steps") or 0),
                budget_hit=hit,
                tokens_used=tokens_used,
                token_budget=token_budget,
                second_budget=second_budget,
                step_limit=self.max_turn_steps,
            )
            await self._append_notice(session_id, assistant, notice, kind="checkpoint_exhausted")
            text = notice
        await self._complete_message(
            session_id,
            assistant,
            text,
            turn_usage,
            error="checkpoint_exhausted",
            extra={
                "iterations": self.max_iterations,
                # The row is a *summary* of the turn, not one more round: the round
                # rows already carry their own usage, so the subagent aggregate
                # (contract §33, `subagent_summaries`) must not add this one on top
                # or a budget-stopped turn is counted twice.
                "usage_scope": "turn",
            },
        )
        turn["reason"] = "checkpoint_exhausted"
        turn["checkpoints"] = attempt

    async def _finish_assistant_message(
        self,
        session_id: str,
        assistant: dict[str, Any],
        text: str,
        usage: Usage,
        *,
        tool_calls_total: int,
        turn: dict[str, Any],
        context: dict[str, Any] | None = None,
    ) -> None:
        """Close the final assistant message, making a silent turn *visible*.

        Contract §29: a provider that returns neither text nor tool calls is the
        reported defect ("bash · running" forever, then nothing). The turn never
        ends silently:

        * text present → ``completed``, unchanged wire format;
        * no text and no tool call this turn → ``empty`` + a visible notice;
        * no text but tools ran → ``completed`` + "only tools, no summary".

        ``context`` is this step's transcript stats: every closing variant carries
        them in ``extra["context"]`` so the last round of a turn is attributable
        to a budget just like a tool-calling round.
        """
        extra = {"context": context_payload(context)} if context else None
        if text.strip():
            await self._complete_message(session_id, assistant, text, usage, extra=extra)
            turn["reason"] = "completed"
            return
        if tool_calls_total == 0:
            notice = turn_notice("empty")
            await self._append_notice(session_id, assistant, notice, kind="empty")
            await self._complete_message(
                session_id, assistant, notice, usage, notice="empty", extra=extra
            )
            turn["reason"] = "empty"
            return
        notice = turn_notice("tools_only")
        await self._append_notice(session_id, assistant, notice, kind="tools_only")
        await self._complete_message(
            session_id, assistant, notice, usage, notice="tools_only", extra=extra
        )
        turn["reason"] = "completed"

    def _resolve_fallback(self, provider: Any, model_ref: str | None) -> tuple[Any, str] | None:
        """The configured fallback ``(provider, model)`` for *provider*, or ``None``.

        Disabled when no ``fallback_model`` is configured, no router resolves
        it, or the result is the same provider *and* model as the primary (a
        provider must never fall back to itself).
        """
        ref = self.fallback_model
        router = self.provider_router
        if not ref or router is None:
            return None
        try:
            fallback = router(ref)
        except Exception:  # noqa: BLE001 - routing is best-effort, never a failed turn
            fallback = None
        if fallback is None:
            return None
        fallback_model = fallback_model_id(ref, fallback)
        primary_model = model_ref or getattr(provider, "model", None) or self.model
        if same_provider_model(provider, primary_model, fallback, fallback_model):
            return None
        if ref == str(primary_model or ""):
            return None
        return fallback, fallback_model

    async def _stream_assistant(
        self,
        session_id: str,
        assistant: dict[str, Any],
        transcript: list[dict[str, Any]],
        model: str | None,
    ) -> tuple[str, Usage, list[ToolCall]]:
        chunks: list[str] = []
        usage = Usage()
        tool_calls: list[ToolCall] = []
        fragments: dict[int, dict[str, Any]] = {}

        turn = self._turn_ctx.get(session_id) or {}
        # The provider this turn is bound to; falls back to the runtime default.
        # Never writes back to `self.provider` (concurrent turns must not race).
        provider = turn.get("provider") or self.provider
        # ADR-0010: the transcript may end with a request-only system message
        # (the turn directive). Its `wire_only` marker is process bookkeeping —
        # some gateways reject unknown message keys, so it never goes out.
        transcript = strip_wire_only(transcript)

        # Design §5.1 (v1.3 / P1-3): the *first* delta, or a normal `Done` for an
        # empty answer, is the provider's confirmation that this request was
        # accepted. Only then is `turn.steered` published (`inflight -> consumed`);
        # announcing before the call would be reversed by a 400 (T2 queue_only).
        confirmed = False
        turn_id = str(turn.get("id") or "")
        tools = self.tools.specs()
        model_ref = model or getattr(provider, "model", None) or self.model
        request_stats = self._console_request_stats(transcript, tools)
        # Prefix fingerprint (hashes only) — see `_console_prefix_snapshot`.
        prefix_snapshot = self._console_prefix_snapshot(
            session_id, transcript, tools, model_ref, provider
        )
        common, diverged, reason = self._console_reason(
            self._console_prefix.get(session_id), prefix_snapshot, None
        )
        prefix_snapshot.update({"common_prefix": common, "diverged_at": diverged, "reason": reason})
        started_at = iso_now()
        started = time.monotonic()
        record = self._start_console_call(
            session_id,
            turn_id=turn_id,
            model=model_ref,
            request=request_stats,
            prefix=prefix_snapshot,
            started_at=started_at,
        )
        error_code: str | None = None
        # T691: the first streaming delta of any kind (text, reasoning, or a
        # tool call) anchors the "time to first token". It must be captured
        # here rather than inferred later: only the stream knows when the
        # provider actually started producing, and `Done` for an empty answer
        # or a failed call must leave it `None` (never a 0 fallback — that
        # would draw a completely failed call as "instant first token").
        first_token_at: float | None = None
        deltas = _DeltaBatcher(self.bus, session_id)
        close_exc: BaseException | None = None
        # Live window: announce the request *before* it goes out, so a client can
        # show "生成中…" and the prefix attribution while the model streams. An
        # observability publish must never fail the turn.
        try:
            await self.bus.publish(
                "console.call.started",
                session_id,
                {
                    "call_id": record["id"],
                    "session": session_id,
                    "turn": turn_id,
                    "model": model_ref,
                    "request": request_stats,
                    "prefix": self._public_prefix(prefix_snapshot),
                    "started_at": started_at,
                },
            )
        except Exception:  # noqa: BLE001 - a dev-window event is not the turn
            log.exception("could not publish console.call.started for %s", session_id)

        # 2026-12-31 stop-loss: wrap only `provider.stream(...)`. A fallback is
        # used when a retryable provider error hits before any content reached
        # the caller (`stream_with_fallback` announces the switch as `Retried`).
        fallback = self._resolve_fallback(provider, model_ref)
        if fallback is not None:
            events = stream_with_fallback(
                provider,
                fallback[0],
                fallback[1],
                transcript,
                tools,
                model=model,
            )
        else:
            events = provider.stream(transcript, tools, model=model)
        try:
            async for event in events:
                if not confirmed and isinstance(
                    event, (TextDelta, ReasoningDelta, ToolCallDelta, Done)
                ):
                    confirmed = True
                    await self._settle_steers(
                        session_id,
                        "delivered",
                        turn_id=turn_id or None,
                        step=int(turn.get("steps") or 0),
                    )
                # First delta of any class (T691) — recorded before the payload
                # checks below, because an empty `TextDelta` still proves the
                # provider has begun streaming.
                if first_token_at is None and isinstance(
                    event, (TextDelta, ReasoningDelta, ToolCallDelta)
                ):
                    first_token_at = time.monotonic()
                if isinstance(event, TextDelta):
                    if not event.text:
                        continue
                    part_id = await self._ensure_text_part(session_id, assistant["id"])
                    chunks.append(event.text)
                    self._state[session_id]["text"].append(event.text)
                    deltas.add(
                        "part.delta",
                        {
                            "message_id": assistant["id"],
                            "part_id": part_id,
                            "delta": event.text,
                        },
                    )
                elif isinstance(event, ReasoningDelta):
                    if not event.text:
                        continue
                    part_id = await self._ensure_reasoning_part(session_id, assistant["id"])
                    self._state[session_id]["reasoning"].append(event.text)
                    deltas.add(
                        "part.delta",
                        {
                            "message_id": assistant["id"],
                            "part_id": part_id,
                            "delta": event.text,
                        },
                    )
                elif isinstance(event, ToolCallDelta):
                    slot = fragments.setdefault(
                        event.index, {"id": None, "name": None, "arguments": ""}
                    )
                    if event.id:
                        slot["id"] = event.id
                    if event.name:
                        slot["name"] = event.name
                    if event.arguments_delta:
                        slot["arguments"] += event.arguments_delta
                elif isinstance(event, Retried):
                    # The provider restarted a stream that died before the first
                    # delta. Nothing was emitted yet, so this is pure observability:
                    # it tells a later reader why the same request appears twice in
                    # the gateway log (2026-12-07 proxy-chain incident).
                    await deltas.flush()
                    await self.bus.publish(
                        "provider.retried",
                        session_id,
                        {"attempt": int(event.attempt), "reason": str(event.reason)},
                    )
                elif isinstance(event, ErrorEvent):
                    raise AgentFailure(
                        event.message or "provider error",
                        code=event.code,
                        detail=event.detail,
                        partial=event.partial,
                    )
                elif isinstance(event, Done):
                    usage = event.usage
                    tool_calls = list(event.tool_calls)
                    if not tool_calls and fragments:
                        tool_calls = [
                            self._assemble_fragment(index, slot)
                            for index, slot in sorted(fragments.items())
                        ]
                else:  # pragma: no cover - future event types
                    continue
        except AgentFailure as exc:
            # A failed request is the one a debugging window matters most, so it
            # is recorded too (`response.text_chars=0`, code on `error`) before
            # the turn loop turns it into an `error` message.
            error_code = str(exc.code or "agent_failure")
            raise
        except BaseException as exc:  # noqa: BLE001 - aborts/cancellation are recorded too
            error_code = error_code or type(exc).__name__
            raise
        finally:
            try:
                await deltas.close()
            except BaseException as exc:  # noqa: BLE001 - re-raised after cleanup
                close_exc = exc
            duration_ms = max(0, int((time.monotonic() - started) * 1000))
            # Same clock domain as `duration_ms` (both `time.monotonic()`
            # deltas), so `duration_ms - first_token_ms` is a real elapsed time
            # and never mixes wall-clock with monotonic. `None` when no delta
            # ever arrived (non-streaming provider, `ErrorEvent`, a failure
            # after a retry): the row still lands, the column stays NULL.
            first_token_ms = (
                None if first_token_at is None else max(0, int((first_token_at - started) * 1000))
            )
            self._finish_console_call(
                session_id,
                record,
                text="".join(chunks),
                usage=usage,
                tool_calls=tool_calls,
                duration_ms=duration_ms,
                error=error_code,
            )
            public = self._public_record(record)
            # History survives a restart (v9 `console_calls`): only finished
            # calls are written, `INSERT OR REPLACE` keeps a retry idempotent and
            # the store prunes the session to 500 rows in the same transaction.
            await self._persist_console_call(
                session_id,
                public,
                duration_ms=duration_ms,
                first_token_ms=first_token_ms,
                provider=str(prefix_snapshot.get("provider") or "") or None,
            )
            try:
                await self.bus.publish(
                    "console.call.finished",
                    session_id,
                    {
                        "call_id": public["id"],
                        "usage": public["usage"],
                        "cache_hit_rate": public["cache_hit_rate"],
                        "duration_ms": public["duration_ms"],
                        "response": {
                            "text_chars": public["response"]["text_chars"],
                            "tool_calls": public["response"]["tool_calls"],
                        },
                        "error": public.get("error"),
                        # Additive: the final attribution can differ from the
                        # provisional one (a provider-side cache miss is only
                        # knowable once the usage arrives).
                        "prefix": {
                            key: public["prefix"].get(key)
                            for key in (
                                "system_hash",
                                "tools_hash",
                                "common_prefix",
                                "diverged_at",
                                "reason",
                            )
                        },
                    },
                )
            except BaseException:  # noqa: BLE001 - a dev-window event is not the turn
                log.debug("could not publish console.call.finished for %s", session_id)

            if close_exc is not None:
                raise close_exc

        self._state[session_id]["tool_calls"] = len(tool_calls)
        return "".join(chunks), usage, tool_calls

    async def _persist_console_call(
        self,
        session_id: str,
        record: dict[str, Any],
        *,
        duration_ms: int | None = None,
        first_token_ms: int | None = None,
        provider: str | None = None,
    ) -> None:
        """Write one finished call to the store; a debug log must never kill a turn."""
        save = getattr(self.store, "save_console_call", None)
        if not callable(save):
            return
        row = {
            "id": record["id"],
            "session": session_id,
            "turn": record.get("turn"),
            "model": record.get("model"),
            "started_at": record.get("started_at"),
            "finished_at": iso_now(),
            "request": record.get("request") or {},
            "prefix": record.get("prefix") or {},
            "usage": record.get("usage") or {},
            "response": record.get("response") or {},
            "error": record.get("error"),
            # v10 telemetry (T691). All three are optional: a caller that never
            # sampled them writes `NULL`, which is exactly what a pre-v10 row
            # looks like — the panels report that as "not instrumented yet".
            "first_token_ms": first_token_ms,
            "duration_ms": duration_ms if duration_ms is not None else record.get("duration_ms"),
            "provider": provider,
        }
        try:
            await save(row)
        except Exception:  # noqa: BLE001 - history is best-effort, the turn is not
            log.exception("could not persist console call %s", record.get("id"))

    @staticmethod
    def _assemble_fragment(index: int, slot: dict[str, Any]) -> ToolCall:
        raw = (slot.get("arguments") or "").strip()
        arguments: dict[str, Any] = {}
        if raw:
            try:
                decoded = json.loads(raw)
                arguments = decoded if isinstance(decoded, dict) else {"value": decoded}
            except json.JSONDecodeError:
                arguments = {}
        return ToolCall(
            id=slot.get("id") or f"call_{index}",
            name=slot.get("name") or "unknown",
            arguments=arguments,
            raw_arguments=raw or None,
        )

    # -- parts -------------------------------------------------------------
    async def _ensure_text_part(self, session_id: str, message_id: str) -> str:
        state = self._state[session_id]
        if state.get("text_part_id"):
            return state["text_part_id"]
        part_id = new_id("part")
        state["text_part_id"] = part_id
        part = {
            "id": part_id,
            "message_id": message_id,
            "session": session_id,
            "idx": 0,
            "type": "text",
            "text": "",
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        # T1370: announce the part with its real type before the first delta.
        # A client that only sees `part.delta` for an unknown id has to guess
        # `text`; for a reasoning part that guess used to be overwritten by the
        # trailing snapshot, losing the streamed text until a reload.
        await self.bus.publish(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": build_part(part).model_dump(mode="json")},
        )
        return part_id

    async def _flush_text(self, session_id: str, message: dict[str, Any], text: str) -> None:
        state = self._state.get(session_id) or {}
        part_id = state.get("text_part_id")
        if not part_id or not text:
            return
        part = {
            "id": part_id,
            "message_id": message["id"],
            "session": session_id,
            "idx": 0,
            "type": "text",
            "text": text,
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        await self.bus.publish(
            "part.updated",
            session_id,
            {"message_id": message["id"], "part": build_part(part).model_dump(mode="json")},
        )

    async def _ensure_reasoning_part(self, session_id: str, message_id: str) -> str:
        state = self._state[session_id]
        if state.get("reasoning_part_id"):
            return state["reasoning_part_id"]
        part_id = new_id("part")
        state["reasoning_part_id"] = part_id
        part = {
            "id": part_id,
            "message_id": message_id,
            "session": session_id,
            "idx": 0,
            "type": "reasoning",
            "text": "",
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        # T1370: announce the part with its real type before the first delta so
        # clients never infer `text` for a reasoning part id.
        await self.bus.publish(
            "part.updated",
            session_id,
            {"message_id": message_id, "part": build_part(part).model_dump(mode="json")},
        )
        return part_id

    async def _flush_reasoning(self, session_id: str, message: dict[str, Any], text: str) -> None:
        state = self._state.get(session_id) or {}
        part_id = state.get("reasoning_part_id")
        if not part_id or not text:
            return
        part = {
            "id": part_id,
            "message_id": message["id"],
            "session": session_id,
            "idx": 0,
            "type": "reasoning",
            "text": text,
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        await self.bus.publish(
            "part.updated",
            session_id,
            {"message_id": message["id"], "part": build_part(part).model_dump(mode="json")},
        )

    async def _upsert_part(self, part: dict[str, Any]) -> None:
        await self.store.upsert_part(part)

    async def _append_notice(
        self, session_id: str, message: dict[str, Any], text: str, *, kind: str
    ) -> None:
        """Append an engine-authored text part to *message* (contract §29).

        The part is published as ``part.updated`` *before* ``message.completed``,
        so a streaming client renders the line exactly where a model sentence
        would have appeared. The message row's ``content``/``data.notice`` are
        updated too, so REST history (and the next turn's transcript) show it.
        """
        parts = await self.store.list_parts(message["id"])
        part = {
            "id": new_id("part"),
            "message_id": message["id"],
            "session": session_id,
            "idx": len(parts),
            "type": "text",
            "text": text,
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        await self.bus.publish(
            "part.updated",
            session_id,
            {"message_id": message["id"], "part": build_part(part).model_dump(mode="json")},
        )
        data = dict(message.get("data") or {})
        data["notice"] = kind
        message["content"] = text
        message["data"] = data
        await self.store.update_message(message["id"], content=text, data=data)

    # -- messages ----------------------------------------------------------
    async def _create_message(
        self,
        session_id: str,
        role: str,
        content: str = "",
        *,
        data: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        message = {
            "id": new_id("msg"),
            "session": session_id,
            "role": role,
            "content": content,
            "data": dict(data or {}),
            "created_at": iso_now(),
        }
        await self.store.insert_message(message)
        await self.bus.publish(
            "message.created",
            session_id,
            {"message": build_message(message).model_dump(mode="json")},
        )
        return message

    async def _complete_message(
        self,
        session_id: str,
        message: dict[str, Any],
        text: str,
        usage: Usage,
        *,
        aborted: bool = False,
        tool_calls: list[ToolCall] | None = None,
        error: str | None = None,
        notice: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        data = dict(message.get("data") or {})
        # Contract §33: persist the turn's usage on the message so the parent's
        # subagent summary can aggregate tokens without replaying events.
        data["usage"] = usage.to_dict()
        if tool_calls:
            data["tool_calls"] = [call.to_dict() for call in tool_calls]
        if error:
            # Contract §24 already reports a turned-off turn on the message
            # (`error`); a failed turn uses the same field so the transcript says
            # *why* it stopped instead of looking like a silent abort.
            data["error"] = error
        if notice:
            # Contract §29: the text was generated by the engine (empty response /
            # tool-only turn / budget exhausted), not by the model. Clients can
            # style it differently and the transcript still shows what happened.
            data["notice"] = notice
        if extra:
            data.update({key: value for key, value in extra.items() if value is not None})
        await self.store.update_message(message["id"], content=text, data=data)
        updated = dict(message, content=text, data=data)
        await self.bus.publish(
            "message.updated",
            session_id,
            {"message": build_message(updated).model_dump(mode="json")},
        )
        payload: dict[str, Any] = {"message_id": message["id"], "usage": usage.to_dict()}
        if aborted:
            payload["aborted"] = True
        if error:
            payload["error"] = error
        if notice:
            payload["notice"] = notice
        if extra:
            payload.update({key: value for key, value in extra.items() if value is not None})
        await self.bus.publish("message.completed", session_id, payload)

    async def _persist_tool_calls(
        self, message: dict[str, Any], text: str, tool_calls: list[ToolCall]
    ) -> None:
        data = dict(message.get("data") or {})
        data["tool_calls"] = [call.to_dict() for call in tool_calls]
        await self.store.update_message(message["id"], content=text, data=data)

    @staticmethod
    def _as_text(value: Any) -> str:
        """Coerce a message/tool payload into a string for the wire.

        Tool outputs and imported parts may be dicts or lists; OpenAI-compatible
        gateways reject anything that is not a string (or a content-part list).
        """
        if value is None:
            return ""
        if isinstance(value, str):
            return value
        try:
            return json.dumps(value, ensure_ascii=False)
        except (TypeError, ValueError):
            return str(value)

    def context_info(self) -> dict[str, Any]:
        """Last transcript assembly stats plus the configured limits."""
        return {**self._context_stats, "limits": self.budget.as_dict()}

    # -- image attachments -------------------------------------------------
    def _image_url_from_base64(self, raw: Any, mime: str) -> str | None:
        """A relay attachment's inline base64 -> ``data:`` URL, or ``None``."""
        try:
            compact = "".join(str(raw).split())
            if len(compact) > (MAX_IMAGE_BYTES * 4 // 3) + 4:
                log.warning(
                    "skipping image attachment: base64 payload exceeds the %d byte limit",
                    MAX_IMAGE_BYTES,
                )
                return None
            payload = base64.b64decode(compact, validate=True)
        except (binascii.Error, ValueError):
            log.warning("skipping image attachment: invalid base64 payload")
            return None
        if not payload:
            log.warning("skipping image attachment: empty payload")
            return None
        if len(payload) > MAX_IMAGE_BYTES:
            log.warning(
                "skipping image attachment: %d bytes exceeds the %d byte limit",
                len(payload),
                MAX_IMAGE_BYTES,
            )
            return None
        encoded = base64.b64encode(payload).decode("ascii")
        return f"data:{mime};base64,{encoded}"

    def _image_path_candidates(self, attachment: dict[str, Any], ext: str) -> list[Path]:
        """Files under ``uploads_dir`` that may hold this attachment's bytes.

        Direct transport sends ``sha256`` (the exact file) and/or ``id``
        (``up_<sha256[:24]>``). The sha path is tried first; the id becomes a
        strict prefix glob as a fallback. Both values are validated, so a
        crafted attachment can never escape the uploads directory.
        """
        root = Path(self.uploads_dir)
        candidates: list[Path] = []
        sha = attachment.get("sha256")
        if isinstance(sha, str):
            stem = sha.strip().lower()
            if _HEX64_RE.fullmatch(stem):
                candidates.append(root / f"{stem}.{ext}")
        ident = attachment.get("id")
        if isinstance(ident, str):
            suffix = ident[3:] if ident.startswith("up_") else ident
            if _ID_SUFFIX_RE.fullmatch(suffix):
                try:
                    candidates.extend(sorted(root.glob(f"{suffix}*.{ext}")))
                except OSError:  # pragma: no cover - unreadable directory
                    log.warning("could not glob uploads directory %s", root, exc_info=True)
        return candidates

    def _image_url_from_file(self, attachment: dict[str, Any], mime: str) -> str | None:
        """Read ``uploads_dir/<sha256>.<ext>`` -> ``data:`` URL, or ``None``."""
        ext = IMAGE_MIME_EXT[mime]
        for path in self._image_path_candidates(attachment, ext):
            try:
                if path.is_symlink() or not path.is_file():
                    continue
                if path.stat().st_size > MAX_IMAGE_BYTES:
                    log.warning(
                        "skipping image attachment %s: file exceeds the %d byte limit",
                        path.name,
                        MAX_IMAGE_BYTES,
                    )
                    continue
                payload = path.read_bytes()
            except OSError:
                log.warning("could not read image attachment %s", path, exc_info=True)
                continue
            if not payload:
                log.warning("skipping image attachment %s: empty file", path.name)
                continue
            if len(payload) > MAX_IMAGE_BYTES:
                log.warning(
                    "skipping image attachment %s: %d bytes exceeds the %d byte limit",
                    path.name,
                    len(payload),
                    MAX_IMAGE_BYTES,
                )
                continue
            encoded = base64.b64encode(payload).decode("ascii")
            return f"data:{mime};base64,{encoded}"
        log.warning("image attachment not found under %s", self.uploads_dir)
        return None

    def _attachment_image_url(self, attachment: dict[str, Any]) -> str | None:
        """One attachment -> ``data:`` URL, applying the MIME and size gates."""
        mime = str(attachment.get("mime") or "").strip().lower()
        if mime not in IMAGE_MIME_EXT:
            log.warning("skipping attachment with unsupported MIME %r", mime or None)
            return None
        # Direct transport (id/sha256) wins over inline base64 when both appear,
        # matching the service's "id wins" rule in docs/UPLOADS.md.
        if attachment.get("id") or attachment.get("sha256"):
            url = self._image_url_from_file(attachment, mime)
            if url is not None:
                return url
        data = attachment.get("data")
        if isinstance(data, str) and data.strip():
            return self._image_url_from_base64(data, mime)
        return None

    async def _store_tool_images(self, images: Any) -> list[dict[str, Any]]:
        """Persist tool-returned images under ``uploads_dir``; return small refs.

        Content-addressed by sha256 (``<sha>.<ext>``, the same layout as user
        attachments) so a tool part only stores a reference, and a repeated
        screenshot of an unchanged screen is a no-op on disk.
        """
        refs: list[dict[str, Any]] = []
        if not isinstance(images, list):
            return refs
        for image in images:
            if len(refs) >= MAX_TOOL_IMAGES:
                break
            if not isinstance(image, dict):
                continue
            mime = str(image.get("mime") or "").strip().lower()
            ext = IMAGE_MIME_EXT.get(mime)
            if ext is None:
                log.warning("skipping tool image: unsupported mime %r", mime)
                continue
            try:
                payload = base64.b64decode(
                    "".join(str(image.get("data") or "").split()), validate=True
                )
            except (binascii.Error, ValueError):
                log.warning("skipping tool image: invalid base64 payload")
                continue
            if not payload or len(payload) > MAX_IMAGE_BYTES:
                log.warning(
                    "skipping tool image: %d bytes (limit %d)", len(payload), MAX_IMAGE_BYTES
                )
                continue
            sha = hashlib.sha256(payload).hexdigest()
            path = Path(self.uploads_dir) / f"{sha}.{ext}"
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                if not path.exists():
                    path.write_bytes(payload)
                    path.chmod(0o600)
            except OSError:
                log.warning("could not store tool image", exc_info=True)
                continue
            refs.append({"sha256": sha, "mime": mime})
        return refs

    def _tool_image_urls(self, state: dict[str, Any]) -> list[str]:
        """``data:`` URLs for the images a tool part persisted, or ``[]``."""
        refs = state.get("images")
        if not isinstance(refs, list):
            return []
        urls: list[str] = []
        for ref in refs[:MAX_TOOL_IMAGES]:
            if not isinstance(ref, dict):
                continue
            mime = str(ref.get("mime") or "").strip().lower()
            if mime not in IMAGE_MIME_EXT:
                continue
            url = self._image_url_from_file({"sha256": ref.get("sha256")}, mime)
            if url is not None:
                urls.append(url)
        return urls

    def _user_content_with_images(self, row: dict[str, Any], text: str) -> Any:
        """The newest user message as a content-part list, or *text* unchanged.

        Returning the raw string when no image survives keeps text-only
        messages byte-identical to the pre-vision wire format.
        """
        data = row.get("data") or {}
        attachments = data.get("attachments") if isinstance(data, dict) else None
        if not isinstance(attachments, list) or not attachments:
            return text
        urls: list[str] = []
        for attachment in attachments:
            if len(urls) >= MAX_IMAGES_PER_MESSAGE:
                log.warning(
                    "skipping extra image attachment: at most %d images per message",
                    MAX_IMAGES_PER_MESSAGE,
                )
                break
            if not isinstance(attachment, dict):
                continue
            if str(attachment.get("type") or "").lower() != "image":
                continue
            url = self._attachment_image_url(attachment)
            if url is not None:
                urls.append(url)
        if not urls:
            return text
        parts: list[dict[str, Any]] = [{"type": "text", "text": text}]
        parts.extend({"type": "image_url", "image_url": {"url": url}} for url in urls)
        return parts

    @staticmethod
    def _break_hidden(row: dict[str, Any], turn: dict[str, Any] | None) -> bool:
        """Whether this row is a break message the *running* turn must not read.

        Design §6.5.3 ①→③: the break row is persisted before the abort, and the
        turn it is breaking can still reach a step boundary while the abort
        lands. If that turn rebuilt its transcript with the row in it, it would
        answer a sentence the break turn answers again (T525). ``break_of`` names
        the broken turn; the row is hidden from that turn and from that turn
        only — the next turn (exit A's ``start`` or the 202 queue head) reads it
        as an ordinary user message. Nothing is hidden once the turn is gone:
        turn ids are per-process random, so a restart never hides it.

        A row without ``break_of`` (or with a malformed one) is a normal message.
        """

        if turn is None:
            return False
        data = row.get("data")
        if not isinstance(data, dict):
            return False
        broken = data.get("break_of")
        return bool(broken) and str(broken) == str(turn.get("id") or "")

    @staticmethod
    def _steer_hidden(row: dict[str, Any]) -> bool:
        """Whether this stored row is a steer the model must not see yet.

        Design §5.2: ``pending`` / ``queued`` / ``discarded`` are invisible;
        ``inflight`` / ``consumed`` are visible. A row without ``steer_of`` is a
        normal message; an unknown ``steer_state`` on a steer row is treated as
        ``consumed`` (§11: never hide an interjection the model did read).
        """

        data = row.get("data") or {}
        if not isinstance(data, dict) or not data.get("steer_of"):
            return False
        return str(data.get("steer_state") or "consumed") in STEER_HIDDEN_STATES

    async def _transcript(self, session_id: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        """Build the bounded provider transcript (window + budget + truncation).

        The assembly is lossy on purpose (see :mod:`nini_core.context`): only the
        newest ``budget.messages`` stored messages are sent, the request is capped
        at ``budget.chars`` characters, and long tool output is truncated. The
        system prompt and the newest ``user`` message are always kept, and an
        assistant message is never separated from its tool results.

        Returns ``(wire_messages, stats)``. The stats include ``window_moved`` /
        ``trigger`` / ``dropped_by_window`` / ``dropped_by_chars``; the turn loop
        puts them on that step's ``message.completed`` (``extra["context"]``) so a
        cache-miss can be attributed to the window actually moving vs. the char
        budget trimming.

        Inside a turn the *count* window is pinned to ``turn["history_floor"]``
        (see :meth:`_pin_history_floor`) and the effective ``messages`` budget is
        widened to the number of rows actually kept, so the request prefix is
        identical from one step to the next and the provider's prompt cache can
        hit. The character budget stays exactly as configured — it is the safety
        valve that keeps a runaway turn bounded. When it trips, it drops the
        oldest units in one chunk down to ``TRIM_TARGET_RATIO`` of the budget, so
        the prefix changes on that step only (see :mod:`nini_core.context`).

        If the floor leaves the paged fetch window, the whole session is read
        once and the page size is raised for the rest of the turn, so a long
        turn keeps a byte-identical prefix instead of sliding every step.

        Contract §36: a steer row whose ``data.steer_state`` is still
        ``pending`` / ``queued`` / ``discarded`` is skipped entirely (design
        §5.2) — the chip the client renders and the wire the model reads must
        never disagree.
        """
        turn = self._turn_ctx.get(session_id)
        floor = turn.get("history_floor") if turn is not None else None
        # Fetch enough headroom for the messages this turn keeps adding after the
        # floor. The page is bounded on purpose (we never send the whole history),
        # but if the floor falls out of it we upgrade `history_fetch_limit` once
        # instead of letting the window slide on every step.
        limit = max(300, self.budget.messages + 130)
        if turn is not None and turn.get("history_fetch_limit"):
            limit = max(limit, int(turn["history_fetch_limit"]))
        rows = await self.store.list_messages(session_id, limit=limit)
        # Health telemetry: how many rows the *first* page returned (before any
        # refetch), whether the floor was missing from it, and whether we widened
        # the fetch on this step.
        rows_fetched = len(rows)
        floor_lost = False
        refetched = False
        # The count window is expressed as "how many newest rows to keep", which
        # is what `assemble_context` already implements (and reports as
        # `dropped_messages`); the floor only tells it where the left edge is.
        # Fixing that number for the whole turn is what keeps the prefix stable:
        # the window start stays at the floor row no matter how many new rows the
        # turn appends, because both sides grow by the same amount.
        messages_budget = self.budget.messages
        floor_index: int | None = None
        if turn is not None:
            if floor is None:
                # Short history at turn start: keep everything that accumulates.
                # Without this a session that began below the window would start
                # sliding mid-turn as soon as it crossed it.
                messages_budget = len(rows)
            else:
                floor_index = next(
                    (index for index, row in enumerate(rows) if row.get("id") == floor),
                    None,
                )
                if floor_index is None:
                    # The floor slid out of the paged window. Do NOT fall back to
                    # the sliding window yet: a long turn appends a row per step,
                    # and sliding now changes the request prefix on every
                    # remaining step (the 2026-12-06 report: a long turn lost the
                    # floor, then missed the cache on every step and burned
                    # hundreds of thousands of tokens). Refetch the whole session
                    # once, keep the floor, and raise the page size for later
                    # steps. If the floor is already known to be gone, stay on the
                    # sliding fallback without retrying the full read every step.
                    floor_lost = True
                    if not turn.get("history_floor_lost"):
                        refetched = True
                        all_rows = await self.store.list_all_messages(session_id)
                        all_index = next(
                            (index for index, row in enumerate(all_rows) if row.get("id") == floor),
                            None,
                        )
                        if all_index is not None:
                            rows = all_rows[all_index:]
                            floor_index = 0
                            turn["history_fetch_limit"] = max(limit, 1000, len(all_rows) + 400)
                            if not turn.get("history_floor_refetched"):
                                turn["history_floor_refetched"] = True
                                log.info(
                                    "history floor %s fell out of the %d-row page for %s;"
                                    " refetched %d rows and raised the page to %d",
                                    floor,
                                    limit,
                                    session_id,
                                    len(all_rows),
                                    turn["history_fetch_limit"],
                                )
                        else:
                            # Genuinely gone (the message was deleted): only now is
                            # the old sliding window the right fallback. Warn once.
                            turn["history_floor_lost"] = True
                            log.warning(
                                "history floor %s not found after refetch for %s;"
                                " reverting to the sliding window",
                                floor,
                                session_id,
                            )
                if floor_index is not None:
                    messages_budget = len(rows) - floor_index
        budget = replace(self.budget, messages=max(messages_budget, 1))
        # `/compact` (2026-12-08): build the request units exactly like a
        # normal request, then drop whatever the persisted summary already
        # replaced (see `_apply_compaction_floor`).
        units = await self._transcript_units(rows, turn)
        units = await self._apply_compaction_floor(
            session_id,
            units,
            # `True` when `rows` is the whole history: only then does a
            # missing floor mean the message was deleted rather than paged out.
            history_complete=rows_fetched < limit or refetched,
        )

        messages, stats = assemble_context(
            units, budget=budget, system_prompt=self._effective_system(session_id)
        )
        # A request must never *end* with an assistant message: DeepSeek's
        # thinking mode answers that shape with 400 "The `reasoning_content` in
        # the thinking mode must be passed back to the API" (proved by replaying
        # a real transcript 2026-12-28: identical wire = 200, same wire plus a
        # trailing assistant message = 400, with or without reasoning_content).
        # `_transcript_units` already drops an empty in-flight assistant row;
        # this is the second line of defence for a *persisted* trailing assistant
        # message (a notice, a steer that stayed hidden). The system prompt is
        # never the assistant tail, and a wire of only the system prompt is not a
        # conversation, so at least one stored message is kept.
        while len(messages) > 1 and messages[-1].get("role") == "assistant":
            messages.pop()
        # T808: carry the *untrimmed* demand of this request to the turn
        # boundary. `_maybe_schedule_auto_compact` reads it instead of reading
        # the history again — a turn is the only place that already has the
        # rows/units, and a long session must not pay O(history) twice per turn.
        # `units` is exactly what `assemble_context` was given (already after
        # the compaction floor), so it is the right "next request" estimate.
        if turn is not None:
            # T1385: estimate what the request would *carry* (tool output/args
            # after truncation), not the raw stored payload.
            turn["context_estimate_history_chars"] = request_estimate_chars(
                units, budget=self.budget
            )
            turn["context_estimate_units"] = len(units)
            turn["context_estimate_last_id"] = units[-1].message_id if units else None
        # `/consolelog` prefix fingerprint: the ids + content hashes of the units
        # this request *actually* sends (what `assemble_context` kept). Computed
        # here — the only place that knows the kept units — and read by
        # `_stream_assistant` when it builds the per-call record. Never sent to
        # the provider and never persisted: hashes only, no message text.
        kept_units = stats.pop("_kept_units", None)
        if turn is not None and kept_units is not None:
            turn["console_units"] = [
                {
                    "id": str(unit.source_id or unit.message_id or ""),
                    "hash": self._console_hash(unit.messages),
                }
                for unit in kept_units
            ]
        # Design §7.6 ⑤: each steer that slid out of the window is logged once (the
        # context module has no session/step), and the count is accumulated so
        # `turn.finished.steers_evicted` carries the truth. `steer_state` is never
        # touched — the model *did* read those steers before they left the window.
        evicted_ids = stats.pop("_steer_evicted_ids", [])
        if evicted_ids:
            step = self.current_step(session_id)
            for message_id in evicted_ids:
                log.info(
                    "context.steer_evicted session=%s message=%s step=%s",
                    session_id,
                    message_id,
                    step,
                )
            if turn is not None:
                turn["steers_evicted"] = max(
                    int(turn.get("steers_evicted") or 0), int(stats.get("steers_evicted") or 0)
                )
        # Prefix-cache signal, computed from what this request *actually* sends:
        # the first stored message kept after the window/floor and char trims.
        # `dropped_by_window > 0` only means "history was excluded by volume";
        # it says nothing about whether the prefix changed, so it must not decide
        # `trigger`. A moving first message is the only thing that can invalidate
        # the provider's longest-identical-prefix cache.
        first_unit_id = stats.pop("_first_unit_id", None)
        previous_start = self._last_window_start.get(session_id)
        window_moved = (
            previous_start is not None
            and first_unit_id is not None
            and first_unit_id != previous_start
        )
        # A char trim dropped the oldest units from *this* request. Advance the
        # turn's floor to the first unit actually sent; otherwise the next step
        # rebuilds from the old floor, brings the dropped ~40k back, and trims
        # the same block again — every step, which invalidates the prefix on
        # every step. The floor is turn-scoped, so the next turn re-pins it.
        if (
            first_unit_id is not None
            and turn is not None
            and int(stats["dropped_by_chars"] or 0) > 0
        ):
            turn["history_floor"] = first_unit_id
        if first_unit_id is not None:
            self._last_window_start[session_id] = first_unit_id
        stats["window_moved"] = window_moved
        # Context-health telemetry (see docs/API.md §6.1). All four come from
        # this call's real execution path, never from a post-hoc guess.
        stats["floor_lost"] = floor_lost
        stats["refetched"] = refetched
        stats["rows_fetched"] = rows_fetched
        stats["window_start"] = first_unit_id
        # Override the trim-only bucket `assemble_context` produced: a pinned
        # window that excludes the same 207 old messages on every step is
        # `none`, not `message_count`.
        stats["trigger"] = resolve_trigger(
            window_moved=window_moved, by_chars=int(stats["dropped_by_chars"] or 0)
        )
        self._context_stats = stats
        log.debug(
            "context session=%s messages=%d chars=%d dropped_messages=%d dropped_chars=%d"
            " window_moved=%s trigger=%s truncated_messages=%d limits=%s",
            session_id,
            stats["messages"],
            stats["chars"],
            stats["dropped_messages"],
            stats["dropped_chars"],
            stats["window_moved"],
            stats["trigger"],
            stats["truncated_messages"],
            self.budget.as_dict(),
        )
        # ADR-0010: last, so `messages[0..k]` (system + everything kept above) is
        # byte-identical with and without a directive. The appended message is
        # request-only: it has no stored row, so `turn.started.message_id` keeps
        # pointing at an untouched user message.
        tail = self._tail_directive_message(session_id)
        if tail is not None:
            messages.append(tail)
            stats["messages"] += 1
            stats["chars"] += len(str(tail["content"]))
        return messages, stats

    async def _transcript_units(
        self,
        rows: list[dict[str, Any]],
        turn: dict[str, Any] | None,
    ) -> list[TranscriptUnit]:
        """Turn stored message rows into the units a request is built from.

        Extracted **verbatim** from :meth:`_transcript` (2026-12-08) so `/compact`
        folds exactly the transcript a request would send — same steer visibility,
        same "only the opening question re-sends its images" policy, same
        assistant+tool-result grouping — instead of growing a second, subtly
        different renderer. `turn` may be ``None`` (compaction is not inside a
        turn): then no steer id is translated and no row is the "turn opener".

        Steer rule (design §7.6 ②) and image rule are unchanged: a hidden steer
        is skipped, and only the newest visible user of the newest turn's group
        carries images.
        """
        # Design §7.6 ② / contract §36.5: a steer row's `data.steer_of` names the
        # *turn* it joined, by the id of the user message that opened it
        # (`msg_…`). Rows written by 1a carry the runtime `turn_…` instead, so
        # translate today's turn id to its opening message id first; anything
        # still unmatched keeps its raw `steer_of` and degrades to the
        # single-index protection (it cannot borrow today's opening question).
        turn_key_map: dict[str, str] = {}
        if turn is not None:
            if turn.get("id") and turn.get("message_id"):
                turn_key_map[str(turn["id"])] = str(turn["message_id"])

        def _row_turn_key(row: dict[str, Any]) -> tuple[str | None, str | None]:
            data = row.get("data") if isinstance(row.get("data"), dict) else {}
            raw = data.get("steer_of") if isinstance(data, dict) else None
            steer_of = str(raw) if raw else None
            opening = turn_key_map.get(str(raw), raw) if raw else None
            turn_key = str(opening or row.get("id") or "") or None
            return turn_key, steer_of

        # Vision is billable: only the message that opened *this* turn re-sends its
        # images. Older turns' attachments stay in the UI/history but are not
        # re-sent; a later steer (which carries no attachments) becoming the newest
        # user must not strip the opening question's screenshot for the rest of the
        # turn. A steer that is not on the wire yet (or never will be) cannot be
        # "the message with the images" either.
        def _visible_user(index: int) -> bool:
            row = rows[index]
            return (
                (row.get("role") or "user") == "user"
                and not self._steer_hidden(row)
                and not self._break_hidden(row, turn)
            )

        visible_users = [index for index in range(len(rows)) if _visible_user(index)]
        newest_visible = visible_users[-1] if visible_users else None
        group_key = _row_turn_key(rows[newest_visible])[0] if newest_visible is not None else None
        with_images = [
            index
            for index in visible_users
            if _row_turn_key(rows[index])[0] == group_key
            and (rows[index].get("data") or {}).get("attachments")
        ]
        latest_user_with_images_index = with_images[-1] if with_images else newest_visible
        # Tool-returned images are replayed only inside the newest turn, the same
        # "vision is billable" rule as user attachments: older screenshots stay
        # on disk and in the UI, but are not re-sent on every request.
        last_visible_group: str | None = None
        units: list[TranscriptUnit] = []
        for index, row in enumerate(rows):
            role = row.get("role") or "user"
            message_id = row.get("id")
            wire: list[dict[str, Any]]
            if role == "user":
                if self._steer_hidden(row) or self._break_hidden(row, turn):
                    # Design §5.2 / §6.4 rule 4: a `pending` / `queued` /
                    # `discarded` steer is not visible to the model. Only
                    # `inflight` (this request carries it) and `consumed` (an
                    # earlier request did) reach the wire.
                    # §6.5.3: a break row is invisible to the turn it breaks —
                    # that turn may still take one step before the abort lands.
                    continue
                text = self._as_text(row.get("content"))
                content = (
                    self._user_content_with_images(row, text)
                    if index == latest_user_with_images_index
                    else text
                )
                wire = [{"role": "user", "content": content}]
                unit_turn_key, unit_steer_of = _row_turn_key(row)
                last_visible_group = unit_turn_key
            else:
                unit_steer_of = None
                unit_turn_key = None
                if role == SYNTHETIC_ROLE:
                    # P0-2b: a persisted harness-authored `<system-update>` row
                    # replays as a `user` message at the position it was created.
                    # It is never rewritten afterwards, so the request prefix
                    # keeps hitting the provider cache (unlike a system-prompt
                    # append that changes at the head on every turn).
                    wire = [{"role": "user", "content": self._as_text(row.get("content"))}]
                elif role != "assistant":
                    wire = [{"role": role, "content": self._as_text(row.get("content"))}]
                else:
                    parts = await self.store.list_parts(row["id"])
                    # Only `text` parts go on the wire: reasoning parts are stored
                    # for the UI but must not be replayed to the provider.
                    text = "\n".join(
                        self._as_text(part.get("text"))
                        for part in parts
                        if part.get("type") == "text"
                    )
                    entry: dict[str, Any] = {"role": "assistant", "content": text}
                    tool_parts = [part for part in parts if part.get("type") == "tool"]
                    if not tool_parts and not text.strip():
                        # An assistant row with no text and no tool call carries
                        # nothing for the model, and it is what a *just created*
                        # row looks like: `_finish_checkpoint_exhausted` creates the
                        # wrap-up assistant message and only then calls
                        # `_transcript`, so the request ended with an assistant
                        # message. DeepSeek thinking mode rejects such a request
                        # with 400 "The `reasoning_content` in the thinking mode
                        # must be passed back to the API", so every wrap-up round
                        # failed and the model lost its one chance to report
                        # done/remaining (replayed 2026-12-28 against the live
                        # API: this transcript + the trailing empty row = 400,
                        # without it = 200). Never put it on the wire.
                        continue
                    if tool_parts:
                        entry["tool_calls"] = [
                            {
                                "id": (part.get("tool") or {}).get("call_id") or part["id"],
                                "type": "function",
                                "function": {
                                    "name": (part.get("tool") or {}).get("name") or "unknown",
                                    "arguments": json.dumps(
                                        (part.get("tool") or {}).get("input") or {},
                                        ensure_ascii=False,
                                    ),
                                },
                            }
                            for part in tool_parts
                        ]
                        wire = [entry]
                        for part in tool_parts:
                            state = part.get("state") or {}
                            tool_meta = part.get("tool") or {}
                            content = self._as_text(state.get("output"))
                            if state.get("status") == "denied":
                                content = _denied_message(state)
                            elif state.get("status") == "error":
                                content = self._as_text(state.get("error")) or "Tool failed."
                                # The error line alone is not enough to act on: a
                                # failing `bash` keeps what it printed (pytest tail,
                                # compiler error, lines before a timeout) in
                                # `state.output`, and dropping it left the model with
                                # "exit code 1" plus a hint telling it to "read the
                                # output" — which it could not. Send the output after
                                # the error line (error + hint stay first).
                                failed = self._as_text(state.get("output")).strip()
                                if failed:
                                    content = f"{content}\nOutput:\n{failed}"
                                hint = self._as_text(state.get("hint"))
                                if hint:
                                    content = f"{content}\nHint: {hint}"
                            urls = (
                                self._tool_image_urls(state)
                                if last_visible_group is not None
                                and last_visible_group == group_key
                                else []
                            )
                            content: Any = (
                                [
                                    {"type": "text", "text": content},
                                    *(
                                        {"type": "image_url", "image_url": {"url": url}}
                                        for url in urls
                                    ),
                                ]
                                if urls
                                else content
                            )
                            wire.append(
                                {
                                    "role": "tool",
                                    "tool_call_id": tool_meta.get("call_id") or part["id"],
                                    "content": content,
                                }
                            )
                    else:
                        wire = [entry]
            units.append(
                TranscriptUnit(
                    role=role,
                    messages=wire,
                    source_id=message_id,
                    message_id=message_id,
                    turn_key=unit_turn_key,
                    steer_of=unit_steer_of,
                )
            )
        return units

    async def _apply_compaction_floor(
        self,
        session_id: str,
        units: list[TranscriptUnit],
        *,
        history_complete: bool,
    ) -> list[TranscriptUnit]:
        """Drop every unit older than the persisted `/compact` floor.

        ``floor`` is the id of the oldest message the summary does **not** stand
        for, so the request keeps it verbatim. The per-turn count window
        (`turn["history_floor"]`) still applies afterwards; the two are
        independent and the later (newer) edge wins, because `assemble_context`
        only ever drops from the front of what it is given.

        A floor whose message no longer exists is *ignored* (the summary stays
        injected — it still describes what happened): dropping a whole history
        because one row was deleted would silently lose context, and raising
        would make the session unusable. Warned once per session.

        ``history_complete=False`` means the caller only fetched a page: a floor
        that is not in it is simply older than the page, not deleted — every row
        in hand is after it, so nothing is trimmed and nothing is logged.
        """

        state = (
            self._turn_compaction[session_id]
            if session_id in self._turn_compaction
            else await self._compaction_state(session_id)
        )
        floor = (state or {}).get("floor")
        if not floor:
            return units
        for index, unit in enumerate(units):
            if unit.message_id == floor:
                return units[index:]
        if not history_complete:
            return units
        if session_id not in self._compaction_floor_missing:
            self._compaction_floor_missing.add(session_id)
            log.warning(
                "compaction floor %s no longer exists for %s; keeping the summary"
                " and the sliding window",
                floor,
                session_id,
            )
        return units

    async def _compaction_state(self, session_id: str) -> dict[str, Any] | None:
        """The cached compaction state, loaded from the store on first use."""
        if session_id in self._compaction:
            return self._compaction[session_id]
        return await self._load_compaction(session_id)

    async def _load_compaction(
        self, session_id: str, row: dict[str, Any] | None = None
    ) -> dict[str, Any] | None:
        """Read `sessions.metadata.compaction` into the cache (``None`` = none)."""
        if row is None:
            try:
                row = await self.store.get_session(session_id)
            except Exception:  # noqa: BLE001 - a read failure keeps the old cache
                log.debug("could not read metadata for %s", session_id, exc_info=True)
                return self._compaction.get(session_id)
        raw = _session_metadata(row).get("compaction")
        state = dict(raw) if isinstance(raw, dict) else None
        if not (state and state.get("summary") and state.get("floor")):
            state = None
        self._compaction[session_id] = state
        return state

    def _compaction_summary(self, session_id: str) -> str | None:
        """The summary text to inject into this session's system prompt.

        T808: inside a turn this reads the *turn snapshot*, not the live cache —
        a background compaction that finishes mid-turn must not rewrite the
        running turn's system prompt (it would invalidate the prefix cache for
        every remaining step). The next turn reloads the committed state.
        """
        if session_id in self._turn_compaction:
            state = self._turn_compaction[session_id]
        else:
            state = self._compaction.get(session_id)
        summary = str((state or {}).get("summary") or "").strip()
        return summary or None

    # -- working-state ledger (T807) ---------------------------------------
    async def _load_workstate(self, session_id: str) -> dict[str, list[dict[str, Any]]]:
        """Read this session's ledger into the cache (empty ledger if none)."""
        try:
            raw = await self.store.get_workstate(session_id)
        except Exception:  # noqa: BLE001 - a read failure keeps the old cache
            log.debug("could not read workstate for %s", session_id, exc_info=True)
            return self._workstate.get(session_id) or normalize_workstate(None)
        state = normalize_workstate(raw)
        self._workstate[session_id] = state
        return state

    async def _note_workstate(self, session_id: str, kind: str, text: str) -> bool:
        """`note` tool write path: add one conclusion and persist immediately."""
        state = self._workstate.get(session_id)
        if state is None:
            state = await self._load_workstate(session_id)
        added = add_note(state, kind, text, at=iso_now())
        with anyio.CancelScope(shield=True):
            await self._persist_workstate(session_id)
        return added

    async def _persist_workstate(self, session_id: str) -> None:
        """Write the cached ledger once, deferring cancellation until it lands.

        Inline (not a detached task) on purpose: a save task that outlives the
        turn/event loop is exactly the "RuntimeError: Event loop is closed"
        aiosqlite leak, and it also cannot coalesce with the next observation
        anymore. The caller wraps this in a shielded ``CancelScope``.
        """
        state = self._workstate.get(session_id)
        if state is None:
            return
        try:
            await self.store.save_workstate(session_id, state)
        except Exception:  # noqa: BLE001 - a failed save must not kill a turn
            log.debug("could not save workstate for %s", session_id, exc_info=True)
        self._sync_project_archive(session_id, state)

    def _inherit_project_archive(self, root: Path | None) -> dict[str, Any] | None:
        """Read the project archive for inheritance (``None`` disables it).

        Read failures are already handled by `read_archive` (warning + ``None``);
        this wrapper only adds the switch. Autocontext off must not remove the
        *ledger* injection (T807) nor the write-back, only the cross-session
        inheritance.
        """
        if root is None or not self.autocontext:
            return None
        return read_archive(root)

    def _sync_project_archive(self, session_id: str, state: Mapping[str, Any] | None) -> None:
        """Mirror this session's ``facts`` / ``dead_ends`` into the project archive.

        Called after every ledger change, but writes only when the two inherited
        sections actually changed (a ``read``/``bash`` observation must not touch
        the file) and only when the session has at least one conclusion. The file
        is small and the write is atomic, so it stays synchronous: no extra task,
        no ordering surprise for a test or the next session reading right after.
        """
        root = self._project_root.get(session_id)
        if root is None:
            return
        signature = state_signature(state)
        if self._project_signature.get(session_id) == signature:
            return
        try:
            written = write_archive(root, state, at=iso_now())
        except Exception:  # noqa: BLE001 - the archive is an aid, never a gate
            log.warning("could not archive project workstate for %s", session_id, exc_info=True)
            return
        if written:
            self._project_signature[session_id] = signature

    async def _record_workstate(self, session_id: str, call: ToolCall, result: ToolResult) -> None:
        """Runtime observation hook, run after every executed tool call.

        This is the **automatic** half of the ledger: the model cannot forget
        to record what it read or which command failed because the agent records
        it from the tool's own structured result. Only metadata is kept — never
        file content, never the full command output.

        Placement: this runs after ``tools.execute`` returned (so ``meta`` is
        final, including partial failures such as ``bash`` exiting non-zero) and
        before ``_finish_tool_part``. A failing observation must not fail the
        turn: the ledger is an aid, not a gate.

        T808 (closes the T807 gap): the mutation is synchronous and the save runs
        in a ``finally`` under a shielded cancel scope. A turn cancelled at the
        persist point therefore still writes the observation — the tool already
        had its effect, so the ledger and reality must not disagree.
        """
        name = call.name
        meta = result.meta or {}
        changed = False
        try:
            if name == "read" and result.ok and meta.get("path"):
                state = self._workstate.get(session_id)
                if state is None:
                    state = await self._load_workstate(session_id)
                observe_read(
                    state,
                    path=str(meta["path"]),
                    at=iso_now(),
                    lines=meta.get("lines"),
                    bytes=meta.get("bytes"),
                    sha256_16=meta.get("sha256_16"),
                )
                changed = True
            elif name in ("edit", "write") and result.ok and meta.get("path"):
                state = self._workstate.get(session_id)
                if state is None:
                    state = await self._load_workstate(session_id)
                if name == "edit":
                    change = (
                        f"{int(meta.get('old_chars') or 0)}→"
                        f"{int(meta.get('new_chars') or 0)} 字符，"
                        f"{int(meta.get('replacements') or 0)} 处"
                    )
                else:
                    change = f"{int(meta.get('bytes') or 0)}B（{meta.get('kind') or 'written'}）"
                observe_change(
                    state,
                    path=str(meta["path"]),
                    op=name,
                    at=iso_now(),
                    change=change,
                    bytes=meta.get("bytes"),
                )
                changed = True
            elif name == "bash" and "exit_code" in meta:
                state = self._workstate.get(session_id)
                if state is None:
                    state = await self._load_workstate(session_id)
                exit_code = int(meta.get("exit_code") or 0)
                stderr_head = None
                if exit_code != 0:
                    for line in str(result.output or "").splitlines():
                        if line.strip():
                            stderr_head = line.strip()
                            break
                command = call.arguments.get("command") if isinstance(call.arguments, dict) else ""
                observe_bash(
                    state,
                    argv=str(command or ""),
                    exit_code=exit_code,
                    at=iso_now(),
                    stderr_head=stderr_head,
                )
                changed = True
        except Exception:  # noqa: BLE001 - observation never fails a turn
            log.debug("could not record workstate for %s", session_id, exc_info=True)
        finally:
            if changed:
                with anyio.CancelScope(shield=True):
                    await self._persist_workstate(session_id)

    # -- automatic compaction (T808 background; T1385 pre-request sync) ------
    async def _estimate_units(self, session_id: str) -> list[TranscriptUnit]:
        """Units after the committed floor for a *demand* estimate.

        The first page is the same bounded page ``_transcript`` reads (300+
        rows). Only when that page is full do we widen to the whole history —
        an estimate must not turn every turn boundary into a full table scan,
        and a short page is already the whole session.
        """
        limit = max(300, self.budget.messages + 130)
        rows = await self.store.list_messages(session_id, limit=limit)
        if len(rows) >= limit:
            rows = await self.store.list_all_messages(session_id)
        units = await self._transcript_units(rows, None)
        # Either a short page *is* the session or we widened to all of it, so a
        # missing floor means "deleted", which the floor pass may warn about.
        return await self._apply_compaction_floor(session_id, units, history_complete=True)

    async def estimate_context_chars(self, session_id: str) -> int:
        """Estimated character cost of the *next* request (before any trim).

        Every request unit after the committed floor (``request_estimate_chars``,
        i.e. wire chars after the tool-output / argument truncation pass) plus
        the effective system prompt. ``assemble_context`` stats are deliberately
        not reused: they describe the already-trimmed request, which hides the
        demand that should trigger compaction.

        The cached turn estimate is preferred, so this never re-reads a history
        the last turn already paid for.
        """
        cached = self._context_estimate.get(session_id)
        if cached is not None and cached.get("history_chars") is not None:
            history = int(cached["history_chars"])
        else:
            units = await self._estimate_units(session_id)
            history = request_estimate_chars(units, budget=self.budget)
        return history + len(self._effective_system(session_id))

    async def _estimate_demand(self, session_id: str) -> tuple[int, int, int, str | None]:
        """``(history_chars, units_count, demand, last_id)`` for the next request.

        T1385: the demand is the wire-character cost of every unit after the
        current compaction floor plus the effective system prompt. Used by the
        synchronous pre-request compaction and its re-checks.
        """
        units = await self._estimate_units(session_id)
        history = request_estimate_chars(units, budget=self.budget)
        demand = history + len(self._effective_system(session_id))
        last_id = (units[-1].message_id or units[-1].source_id) if units else None
        return history, len(units), demand, last_id

    async def _turn_request_demand(
        self, session_id: str, turn: dict[str, Any]
    ) -> tuple[int, int, int]:
        """Cheap incremental demand estimate for the step about to start.

        Falls back to :meth:`_estimate_demand` when no cached turn estimate
        exists (first step) or the cached anchor fell out of the bounded tail
        page. Reading only the rows appended since the last request keeps a
        100-step turn from scanning the whole history on every loop top.
        """
        history_base = turn.get("context_estimate_history_chars")
        units_base = turn.get("context_estimate_units")
        last_id = turn.get("context_estimate_last_id")
        if history_base is not None and units_base is not None and isinstance(last_id, str):
            try:
                limit = max(64, int(self.budget.messages) + 16)
                rows = await self.store.list_messages(session_id, limit=limit)
            except Exception:  # noqa: BLE001 - fall back to the full estimate
                rows = []
            ids = [row.get("id") for row in rows]
            if last_id in ids:
                new_rows = rows[ids.index(last_id) + 1 :]
                if not new_rows:
                    history = int(history_base)
                    count = int(units_base)
                else:
                    new_units = await self._transcript_units(new_rows, turn)
                    history = int(history_base) + request_estimate_chars(
                        new_units, budget=self.budget
                    )
                    count = int(units_base) + len(new_units)
                demand = history + len(self._effective_system(session_id))
                return history, count, demand
        history, count, demand, _last = await self._estimate_demand(session_id)
        return history, count, demand

    async def _compact_before_request(self, session_id: str, turn: dict[str, Any]) -> bool:
        """T1385: synchronously compact *before* a provider request when due.

        The trigger is the same watermark as before — the estimated next request
        (effective system prompt + every unit after the compaction floor) above
        ``budget.chars * compact_trigger_ratio`` — but the action now happens
        here, before the request, and folds enough history in one pass to land
        **below** the trigger with headroom (:func:`compact_target_chars`).

        Properties pinned by tests:

        * below the threshold nothing happens — no summary call, no floor
          rewrite, prefix byte-identical;
        * when due, one bounded fold keeps ``COMPACT_KEEP_DEFAULT`` newest
          units; a second fold down to ``COMPACT_KEEP_MIN`` is allowed only if
          the first did not reach the target (``COMPACT_MAX_SYNC_FOLDS``);
        * the summary call is all-or-nothing per fold: a failure/Timeout keeps
          the last committed summary + floor and publishes ``context.compact_skipped``.
          2026-12-31 stop-loss: a failure is no longer a permanent block for the
          turn — it is retried after ``compact_retry_backoff_s`` (default 30 s)
          on a later step, and only ``pre_compact_max_failures`` (3) failures
          in the same turn set ``pre_compact_blocked``. The
          ``assemble_context`` char-trim remains the safety valve;
        * if another compaction is already running this never waits for it: the
          turn proceeds on its start-of-turn snapshot (``already_running``);
        * the compaction usage is not charged to the turn's token budget
          (``_summarize`` is separate, same as manual ``/compact``).
        """
        if not self.autocompact or session_id in self._closing:
            return False
        if turn.get("pre_compact_blocked") or turn.get("pre_compact_exhausted"):
            return False
        # 2026-12-31 stop-loss: retry a failed compaction after a bounded backoff
        # instead of blocking every remaining step of the turn forever.
        if int(turn.get("pre_compact_failures") or 0) > 0:
            retry_at = turn.get("pre_compact_retry_at")
            if retry_at is not None and self._clock() < float(retry_at):
                return False
        _history, count, demand = await self._turn_request_demand(session_id, turn)
        threshold = int(self.budget.chars * self.compact_trigger_ratio)
        if demand <= threshold:
            return False
        # Confirm with a fresh full estimate before paying for a summary call
        # (the incremental number is anchor-based and could be stale).
        history, count, demand, _last_id = await self._estimate_demand(session_id)
        if demand <= threshold:
            return False
        target = compact_target_chars(self.budget.chars, self.compact_trigger_ratio)
        min_units = COMPACT_KEEP_DEFAULT + COMPACT_MIN_DROPPED
        if count < min_units:
            if not turn.get("pre_compact_too_small_warned"):
                turn["pre_compact_too_small_warned"] = True
                await self._publish_compact_skipped(
                    session_id,
                    SKIP_TOO_SMALL,
                    f"only {count} unit(s) would be summarised; at least {min_units} needed",
                )
            return False
        lock = self._compact_locks.setdefault(session_id, asyncio.Lock())
        if lock.locked():
            if not turn.get("pre_compact_already_running_warned"):
                turn["pre_compact_already_running_warned"] = True
                await self._publish_compact_skipped(session_id, SKIP_ALREADY_RUNNING)
            return False
        async with lock:
            folds = 0
            compacted = False
            # First fold keeps the default verbatim tail; a second (only if the
            # target was not reached) narrows the tail to the minimum. Two is a
            # hard bound: after that the char-trim safety valve takes over.
            keeps = [COMPACT_KEEP_DEFAULT]
            if COMPACT_KEEP_MIN < COMPACT_KEEP_DEFAULT:
                keeps.append(COMPACT_KEEP_MIN)
            for keep in keeps:
                if folds >= COMPACT_MAX_SYNC_FOLDS:
                    break
                if demand <= target:
                    break
                if count - keep < COMPACT_MIN_DROPPED:
                    continue
                try:
                    await self._compact_locked(
                        session_id,
                        _clamp_keep(keep),
                        mode="auto",
                        apply_to_turn=True,
                    )
                except NothingToCompact as exc:
                    await self._publish_compact_skipped(session_id, SKIP_TOO_SMALL, str(exc))
                    break
                except SessionNotFound:
                    turn["pre_compact_blocked"] = True
                    await self._publish_compact_skipped(
                        session_id, SKIP_FAILED, "session not found"
                    )
                    break
                except CompactFailed as exc:
                    await self._record_pre_compact_failure(
                        session_id, turn, str(exc) or getattr(exc, "detail", "")
                    )
                    break
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - never fail a turn for compaction
                    await self._record_pre_compact_failure(session_id, turn, _error_summary(exc))
                    break
                folds += 1
                compacted = True
                turn["pre_compact_failures"] = 0
                turn["pre_compact_retry_at"] = None
                self._context_estimate.pop(session_id, None)
                history, count, demand, _last_id = await self._estimate_demand(session_id)
            if compacted and demand > threshold:
                # Bounded folds exhausted but the system prompt / kept tail alone
                # still exceeds the trigger: stop re-attempting inside this turn
                # and let the configured char budget guard the request.
                turn["pre_compact_exhausted"] = True
            return compacted

    async def _record_pre_compact_failure(
        self, session_id: str, turn: dict[str, Any], detail: str
    ) -> None:
        """Record one failed pre-request compaction attempt (2026-12-31).

        Bounded retry: a failure schedules the next attempt after
        ``compact_retry_backoff_s``; only ``pre_compact_max_failures`` failures
        in the same turn set ``pre_compact_blocked`` for the remaining steps.
        Every failure still publishes ``context.compact_skipped``.
        """
        failures = int(turn.get("pre_compact_failures") or 0) + 1
        turn["pre_compact_failures"] = failures
        blocked = failures >= self.pre_compact_max_failures
        if blocked:
            turn["pre_compact_blocked"] = True
            turn["pre_compact_retry_at"] = None
        else:
            turn["pre_compact_retry_at"] = self._clock() + self.compact_retry_backoff_s
        log.warning(
            "pre-request compaction failed for %s (%d/%d)%s",
            session_id,
            failures,
            self.pre_compact_max_failures,
            "" if blocked else f"; retrying after {self.compact_retry_backoff_s:.1f}s",
        )
        await self._publish_compact_skipped(session_id, SKIP_FAILED, detail)

    async def auto_compact_due(self, session_id: str) -> tuple[bool, int]:
        """``(should_compact, estimated_next_request_chars)``.

        The estimate is the same shape a request would have: every unit after
        the committed floor (``request_estimate_chars``, the wire estimate)
        plus the effective system prompt. It is deliberately *not* the trimmed
        ``assemble_context.stats["chars"]`` — that number is already back under
        the budget, which is exactly the state we are trying to avoid.

        A session with nothing outside the keep window (fewer than
        ``keep + COMPACT_MIN_DROPPED`` units) is never "due": an automatic call
        there could only answer ``too_small``.
        """
        if not self.autocompact:
            return False, 0
        cached = self._context_estimate.get(session_id)
        if cached is not None and cached.get("history_chars") is not None:
            history = int(cached["history_chars"])
            units_count = int(cached.get("units") or 0)
        else:
            try:
                units = await self._estimate_units(session_id)
            except Exception:  # noqa: BLE001 - an estimate failure is never a turn failure
                log.debug("could not estimate context for %s", session_id, exc_info=True)
                return False, 0
            units_count = len(units)
            history = request_estimate_chars(units, budget=self.budget)
        if units_count < COMPACT_KEEP_DEFAULT + COMPACT_MIN_DROPPED:
            return False, 0
        demand = history + len(self._effective_system(session_id))
        threshold = int(self.budget.chars * self.compact_trigger_ratio)
        return demand > threshold, demand

    async def _maybe_schedule_auto_compact(
        self, session_id: str, turn: dict[str, Any] | None = None
    ) -> None:
        """Legacy T808 turn-boundary scheduler; schedule, never await, the work.

        T1385: the turn lifecycle no longer calls this (automatic compaction is
        now synchronous before each provider request via
        :meth:`_compact_before_request`). Kept for compatibility and tests.

        When the finished turn already ran `_transcript` (the normal case) the
        estimate rides on the turn: **no second history read**. Only a turn that
        failed before any request (or a caller outside a turn) falls back to the
        per-session estimate cache, which reads just the rows after the last id
        it saw.
        """
        if not self.autocompact or session_id in self._closing:
            return
        running = self._auto_compact_tasks.get(session_id)
        if running is not None and not running.done():
            await self._publish_compact_skipped(session_id, SKIP_ALREADY_RUNNING)
            return
        estimate: tuple[int, int] | None = None
        if turn is not None:
            history = turn.get("context_estimate_history_chars")
            units = turn.get("context_estimate_units")
            if history is not None and units is not None:
                estimate = (int(history), int(units))
                self._context_estimate[session_id] = {
                    "last_id": turn.get("context_estimate_last_id"),
                    "history_chars": int(history),
                    "units": int(units),
                }
        if estimate is None:
            estimate = await self._incremental_estimate(session_id)
        if estimate is None:
            return
        history_chars, units_count = estimate
        if units_count < COMPACT_KEEP_DEFAULT + COMPACT_MIN_DROPPED:
            return
        demand = history_chars + len(self._effective_system(session_id))
        threshold = int(self.budget.chars * self.compact_trigger_ratio)
        if demand <= threshold:
            return
        task = spawn_in_turn(
            self._auto_compact_worker(session_id), name=f"nini-autocompact-{session_id}"
        )
        self._auto_compact_tasks[session_id] = task

        def _done(finished: asyncio.Task[Any], sid: str = session_id) -> None:
            if self._auto_compact_tasks.get(sid) is finished:
                self._auto_compact_tasks.pop(sid, None)

        task.add_done_callback(_done)

    async def _incremental_estimate(self, session_id: str) -> tuple[int, int] | None:
        """Estimate demand from cached state + only the rows appended since.

        The fallback exists for a turn that failed before `_transcript` ran.
        It reads one bounded tail page, finds the last id it saw, and adds the
        delta. If the tail no longer contains that id (the session moved on by
        more than one page), it skips this boundary rather than scanning the
        whole history again.
        """
        cached = self._context_estimate.get(session_id)
        if not cached or not cached.get("last_id"):
            return None
        limit = max(self.budget.messages + 130, 300)
        rows = await self.store.list_messages(session_id, limit=limit)
        ids = [row.get("id") for row in rows]
        last_id = cached["last_id"]
        if last_id not in ids:
            return None
        new_rows = rows[ids.index(last_id) + 1 :]
        units = await self._transcript_units(new_rows, None)
        history = int(cached.get("history_chars") or 0) + request_estimate_chars(
            units, budget=self.budget
        )
        units_count = int(cached.get("units") or 0) + len(units)
        self._context_estimate[session_id] = {
            "last_id": new_rows[-1]["id"] if new_rows else last_id,
            "history_chars": history,
            "units": units_count,
        }
        return history, units_count

    async def _auto_compact_worker(self, session_id: str) -> None:
        try:
            # Coalesce back-to-back turns before paying for a summary call.
            await asyncio.sleep(AUTO_COMPACT_DEBOUNCE_SECONDS)
            if not self.autocompact or session_id in self._closing:
                return
            await self.auto_compact_once(session_id)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - a background task must never escape
            log.exception("auto compaction crashed for %s", session_id)

    async def auto_compact_once(
        self, session_id: str, *, keep: int = COMPACT_KEEP_DEFAULT
    ) -> dict[str, Any]:
        """One bounded background step; never raises for a skip/failure.

        Returns ``{"status": "compacted", ...}`` or
        ``{"status": "skipped", "reason": ...}``. Every skip/failure publishes a
        typed ``context.compact_skipped`` so "nothing happened" is never silent.
        """
        if not self.autocompact:
            return await self._publish_compact_skipped(session_id, SKIP_DISABLED)
        if session_id in self._closing:
            return await self._publish_compact_skipped(session_id, SKIP_FAILED, "session closing")
        lock = self._compact_locks.setdefault(session_id, asyncio.Lock())
        if lock.locked():
            return await self._publish_compact_skipped(session_id, SKIP_ALREADY_RUNNING)
        async with lock:
            try:
                result = await self._compact_locked(
                    session_id,
                    _clamp_keep(keep),
                    max_units=COMPACT_MAX_UNITS_PER_CALL,
                    max_chars=COMPACT_MAX_DROPPED_CHARS,
                    mode="auto",
                )
                return {"status": "compacted", **result}
            except NothingToCompact as exc:
                return await self._publish_compact_skipped(session_id, SKIP_TOO_SMALL, str(exc))
            except SessionNotFound:
                return await self._publish_compact_skipped(
                    session_id, SKIP_FAILED, "session not found"
                )
            except CompactFailed as exc:
                return await self._publish_compact_skipped(
                    session_id, SKIP_FAILED, str(exc) or getattr(exc, "detail", "")
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - surfaced as a structured reason
                log.warning("auto compaction failed for %s: %s", session_id, exc)
                return await self._publish_compact_skipped(
                    session_id, SKIP_FAILED, _error_summary(exc)
                )

    async def _publish_compact_skipped(
        self, session_id: str, reason: str, detail: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "session": session_id,
            "reason": reason,
            "mode": "auto",
        }
        if detail:
            payload["detail"] = detail
        # Deleting a session publishes exactly one tombstone (§30). A background
        # step that loses the race must not append a ghost frame after it.
        try:
            if await self.store.get_session(session_id) is None:
                return {"status": "skipped", "reason": reason, "detail": detail}
        except Exception:  # noqa: BLE001 - an unreadable row is treated as alive
            pass
        try:
            await self.bus.publish("context.compact_skipped", session_id, payload)
        except Exception:  # noqa: BLE001 - observability must not fail a task
            log.debug("could not publish context.compact_skipped for %s", session_id)
        return {"status": "skipped", "reason": reason, "detail": detail}

    async def cancel_background(self, session_id: str) -> None:
        """Stop a session's background work before its rows are deleted."""
        self._closing.add(session_id)
        task = self._auto_compact_tasks.pop(session_id, None)
        if task is not None and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), timeout=5.0)
            except TimeoutError:  # pragma: no cover - defensive
                log.warning("auto compaction for %s did not stop within 5s", session_id)

    def auto_compact_task(self, session_id: str) -> asyncio.Task[Any] | None:
        """The live background compaction task, if any (tests / diagnostics)."""
        task = self._auto_compact_tasks.get(session_id)
        return task if task is not None and not task.done() else None

    def compaction_info(self, session_id: str) -> dict[str, Any] | None:
        """Public view of the compaction state (no summary text).

        ``{count, at, floor, summary_chars}`` — the same shape the protocol's
        optional ``Session.compaction`` carries. ``None`` when the session was
        never compacted (then the key is simply absent from the session JSON).
        """
        state = self._compaction.get(session_id)
        if not state:
            return None
        summary = str(state.get("summary") or "")
        return {
            "count": int(state.get("count") or 0),
            "at": state.get("at"),
            "floor": state.get("floor"),
            "summary_chars": len(summary),
            "prompt_version": COMPACTION_PROMPT_VERSION,
        }

    # -- `/compact` (2026-12-08) -------------------------------------------
    async def compact(self, session_id: str, keep: int = COMPACT_KEEP_DEFAULT) -> dict[str, Any]:
        """Fold the older transcript into one summary; the rows all stay stored.

        Semantics (deliberately narrow):

        * **manual and lossless on disk** — only the *request window* changes.
          Every stored message remains readable via ``GET …/messages``;
        * the newest ``keep`` request units stay verbatim, everything before
          them becomes the summary (fewer than two summarisable units is
          :class:`NothingToCompact`);
        * a second call folds the *new* segment into the previous summary (input:
          ``## 已有摘要`` + the new segment) and increments ``count``;
        * the compaction call is **not** part of any turn budget — its usage is
          returned (and published) separately;
        * all-or-nothing: the new floor and summary are written only after a
          non-empty answer arrived, so a failure (``CompactFailed``) leaves the
          session exactly as it was.

        Raises :class:`SessionBusy` while a turn runs (the transcript it would
        summarise is still growing), :class:`CompactRunning` while another
        compaction holds this session's lock.
        """

        if self.is_running(session_id):
            started = self._turn_started.get(session_id)
            running_ms = max(0, int((time.monotonic() - started) * 1000)) if started else 0
            raise SessionBusy(session_id, running_ms=running_ms)
        lock = self._compact_locks.setdefault(session_id, asyncio.Lock())
        if lock.locked():
            raise CompactRunning(f"a compaction is already running for {session_id}")
        async with lock:
            return await self._compact_locked(session_id, _clamp_keep(keep))

    async def _compact_locked(
        self,
        session_id: str,
        keep: int,
        *,
        max_units: int | None = None,
        max_chars: int | None = None,
        mode: str = "manual",
        apply_to_turn: bool = False,
    ) -> dict[str, Any]:
        """The body of :meth:`compact` / :meth:`auto_compact_once`; under the lock.

        ``max_units`` / ``max_chars`` bound one ``auto_compact_once`` step
        (T808): fold at most that many units / characters after the previous
        floor and leave the floor at the first unit not folded, so the next
        bounded step continues from there. ``max_chars`` is the real budget — 12
        short messages could be ~4k chars, smaller than the merged note, and the
        step then grew the request instead of shrinking it. Manual ``/compact``
        passes ``None`` (fold everything outside ``keep``), which is the
        pre-T808 behaviour.

        T1385: ``apply_to_turn=True`` is the synchronous pre-request path: the
        new summary/floor must be visible to the current turn's snapshot
        immediately (the next step of this same turn sends it). A background or
        manual compaction leaves the running turn's snapshot alone.
        """
        row = await self.store.get_session(session_id)
        if row is None:
            raise SessionNotFound(session_id)
        previous = await self._load_compaction(session_id, row)
        units = await self._transcript_units(await self.store.list_all_messages(session_id), None)
        # A second compaction summarises only what the previous summary does not
        # already stand for: start at the old floor (when it still exists).
        if previous is not None:
            index = next(
                (i for i, unit in enumerate(units) if unit.message_id == previous.get("floor")),
                None,
            )
            if index is not None:
                units = units[index:]
        cut = max(0, len(units) - keep)
        window = units[:cut]
        if max_units is not None:
            window = window[: max(int(max_units), 0)]
        if max_chars is not None and window:
            window = _take_units_by_chars(window, int(max_chars))
        if len(window) < COMPACT_MIN_DROPPED:
            raise NothingToCompact(
                f"only {len(window)} unit(s) would be summarised;"
                f" at least {COMPACT_MIN_DROPPED} are needed"
            )
        # 2026-12-31 stop-loss: when the summary call finally fails on a large
        # window, allow exactly one degraded retry with the first half of the
        # units. A smaller prompt may get through when the provider is
        # overloaded; the successful sub-window advances the floor only past the
        # units it actually folded, leaving the rest for the next boundary.
        candidates: list[list[TranscriptUnit]] = [window]
        if len(window) > 2:
            sub_count = max(COMPACT_MIN_DROPPED, len(window) // 2)
            if 0 < sub_count < len(window):
                candidates.append(window[:sub_count])
        summary: str | None = None
        usage = Usage()
        dropped: list[TranscriptUnit] = window
        remaining: list[TranscriptUnit] = []
        floor: str | None = None
        for index, candidate in enumerate(candidates):
            candidate_remaining = units[len(candidate) :]
            candidate_floor = candidate_remaining[0].message_id if candidate_remaining else None
            if not candidate_floor:  # pragma: no cover - every stored row has an id
                raise CompactFailed("cannot compact a transcript without message ids")
            prompt, trimmed_lines = await self._compaction_prompt(session_id, previous, candidate)
            if trimmed_lines:
                log.info(
                    "compaction input for %s dropped the %d oldest rendered line(s)"
                    " (tool output / assistant text first) to stay under %d chars",
                    session_id,
                    trimmed_lines,
                    COMPACT_MAX_INPUT_CHARS,
                )
            try:
                summary, usage = await self._summarize(session_id, row, prompt)
            except CompactFailed as exc:
                if index + 1 < len(candidates):
                    log.warning(
                        "compaction summary failed for %s with %d unit(s); "
                        "retrying once with a smaller window of %d unit(s): %s",
                        session_id,
                        len(candidate),
                        len(candidates[index + 1]),
                        exc,
                    )
                    continue
                raise
            dropped = candidate
            remaining = candidate_remaining
            floor = candidate_floor
            break
        if summary is None or floor is None:  # pragma: no cover - loop sets or raises
            raise CompactFailed("the model returned an empty summary")
        # Section-wise merge (T808): the new note replaces the narrative but the
        # old facts / dead ends are unioned in, so a bounded step can never lose
        # a conclusion an earlier step recorded. A freeform answer (legacy model)
        # falls back to replacement, which is the pre-T808 behaviour.
        facts, dead_ends = await self._ledger_conclusions(session_id)
        try:
            summary = merge_summary(
                (previous or {}).get("summary"),
                summary,
                facts=facts,
                dead_ends=dead_ends,
            )
        except Exception as exc:  # noqa: BLE001 - a bad merge is a failed compaction
            raise CompactFailed(f"compaction summary merge failed: {exc}") from exc
        if not summary:
            raise CompactFailed("the merged summary is empty")
        # 2026-12-23: the section-wise union has no ceiling of its own, so a
        # long session grew the note to 87k chars and *every* request carried
        # it. Clip to the ceiling here — after the merge, so the newest items
        # and the ledger facts win, and the oldest `已完成` / `相关文件` go first.
        summary = fit_summary(summary)

        kept_chars = len(self._render_units_text(remaining)[0])
        before_chars = len(self._render_units_text(dropped)[0]) + kept_chars
        now = iso_now()
        count = int((previous or {}).get("count") or 0) + 1
        usage_view = {
            "input": int(usage.input_tokens),
            "output": int(usage.output_tokens),
            "cached": int(usage.cached_tokens),
            "reasoning": int(usage.reasoning_tokens),
        }
        kept_units = len(remaining)
        dropped_units = len(dropped)
        state = {
            "summary": summary,
            "floor": floor,
            "at": now,
            "count": count,
            "dropped_messages": dropped_units,
            "kept_messages": kept_units,
            "kept_units": kept_units,
            "dropped_units": dropped_units,
            "mode": mode,
            "usage": usage_view,
        }
        result: dict[str, Any] = {
            "session": session_id,
            "floor": floor,
            "count": count,
            "summary_chars": len(summary),
            "dropped_messages": dropped_units,
            "kept_messages": kept_units,
            "kept_units": kept_units,
            "dropped_units": dropped_units,
            "before_chars": before_chars,
            "after_chars": len(summary) + kept_chars,
            "mode": mode,
            "usage": usage_view,
        }
        if session_id in self._closing:
            # A delete started while the summary call was in flight: persist
            # nothing and tell nobody. All-or-nothing still holds.
            raise CompactFailed("session is being deleted")
        if await self.store.get_session(session_id) is None:
            # The row is gone (deleted while the model call was in flight). A
            # summary for a dead session would be a ghost event, so drop it.
            raise CompactFailed("session no longer exists")
        # Persist first: the summary is the durable fact, the event is a live
        # notification. A reader that misses the event still sees the summary on
        # the next request and on `GET /api/sessions/{id}`.
        metadata = _session_metadata(row)
        metadata["compaction"] = dict(state)
        # T1385 / requirement 2: never clear the window floor on compaction.
        # Clearing it made the next turn re-pin `rows[-60]`, moving the first
        # sent unit and rewriting the provider prefix for every compaction. The
        # floor now advances to (and stays aligned with) the summary's floor, so
        # consecutive turns keep the same kept head until the next compaction.
        context = metadata.get("context")
        context = dict(context) if isinstance(context, dict) else {}
        context["floor"] = floor
        metadata["context"] = context
        await self.store.update_session(session_id, metadata=metadata)
        self._compaction[session_id] = dict(state)
        self._compaction_floor_missing.discard(session_id)
        self._context_estimate.pop(session_id, None)
        if apply_to_turn:
            # The synchronous pre-request path: the rest of *this* turn must see
            # the new summary + floor (a planned compaction boundary), while a
            # background/manual compaction keeps the running turn's snapshot.
            if session_id in self._turn_compaction:
                self._turn_compaction[session_id] = dict(state)
            active = self._turn_ctx.get(session_id)
            if active is not None:
                active["history_floor"] = floor
                active["history_floor_lost"] = False
                active["pre_compact_exhausted"] = False
        try:
            await self.bus.publish("context.compacted", session_id, dict(result))
        except Exception:  # noqa: BLE001 - the compaction already happened
            log.exception("could not publish context.compacted for %s", session_id)
        return result

    async def _compaction_prompt(
        self,
        session_id: str,
        previous: dict[str, Any] | None,
        units: list[TranscriptUnit],
    ) -> tuple[str, int]:
        """Build the summarisation input: old note + transcript + protected ledger.

        The ledger's facts / dead ends are appended *outside* the 60k transcript
        budget (:func:`render_protected_sections`): a huge tool output may be
        dropped, a decided fact may not. The structured template then asks the
        model to copy those lines verbatim, and :func:`merge_summary` keeps them
        even if the model rewrites the rest.
        """
        facts, dead_ends = await self._ledger_conclusions(session_id)
        protected = render_protected_sections(facts, dead_ends)
        prefix = ""
        previous_summary = str((previous or {}).get("summary") or "").strip()
        if previous_summary:
            prefix += f"## 已有摘要\n\n{previous_summary}\n\n"
        prefix += "## 新增对话\n\n"
        limit = max(COMPACT_MAX_INPUT_CHARS - len(prefix) - len(protected), 0)
        segment, trimmed = self._render_units_text(units, limit=limit)
        prompt = f"{prefix}{segment}"
        if protected:
            prompt += f"\n\n{protected}"
        return prompt, trimmed

    async def _ledger_conclusions(self, session_id: str) -> tuple[list[str], list[str]]:
        """``(facts, dead_ends)`` from the working-state ledger, verbatim."""
        state = self._workstate.get(session_id)
        if state is None:
            state = await self._load_workstate(session_id)
        facts = [
            str(entry.get("text") or "").strip()
            for entry in state.get("facts") or []
            if str(entry.get("text") or "").strip()
        ]
        dead_ends: list[str] = []
        for entry in state.get("dead_ends") or []:
            what = str(entry.get("what") or "").strip()
            if not what:
                continue
            why = str(entry.get("why") or "").strip()
            dead_ends.append(f"{what}（{why}）" if why else what)
        return facts, dead_ends

    def _render_units(self, units: list[TranscriptUnit]) -> list[tuple[str, str]]:
        """``(kind, line)`` per wire message, tab-free and short (summary input).

        Rendering rules are fixed so two compactions of the same log produce the
        same input: user / assistant text keeps its first
        :data:`COMPACT_TEXT_CHARS` characters, a tool call becomes
        ``[tool] name(第一 120 字参数)`` — never the full arguments JSON — and a
        tool result becomes ``[tool result] ok|error: …`` with the first
        :data:`COMPACT_TOOL_RESULT_CHARS` characters only. ``kind`` is what the
        shared eviction order (:mod:`nini_core.workstate`) drops first.
        """
        lines: list[tuple[str, str]] = []
        for unit in units:
            for message in unit.messages:
                role = str(message.get("role") or unit.role or "user")
                if role == "tool":
                    status = _tool_result_status(message)
                    body = _clip(self._as_text(message.get("content")), COMPACT_TOOL_RESULT_CHARS)
                    lines.append(("tool_result", f"[tool result] {status}: {body}"))
                    continue
                text = _clip(self._as_text(message.get("content")), COMPACT_TEXT_CHARS)
                if text:
                    kind = "assistant_text" if role == "assistant" else "user_text"
                    lines.append((kind, f"[{role}] {text}"))
                for call in message.get("tool_calls") or []:
                    function = call.get("function") or {}
                    arguments = _clip(
                        str(function.get("arguments") or ""), COMPACT_TOOL_ARGUMENTS_CHARS
                    )
                    lines.append(
                        ("tool_call", f"[tool] {function.get('name') or 'unknown'}({arguments})")
                    )
        return lines

    def _render_units_text(
        self, units: list[TranscriptUnit], *, limit: int | None = None
    ) -> tuple[str, int]:
        """Render + the 60k cap; returns ``(text, dropped)``.

        Eviction follows the one shared order in
        :data:`nini_core.workstate.EVICTION_RANKS`: tool results first, then
        assistant text, then tool-call lines, then the user's own text (oldest
        first inside each class). The ledger's facts / dead ends are not part of
        ``units`` and are therefore never lost to this cap.
        """
        cap = COMPACT_MAX_INPUT_CHARS if limit is None else max(int(limit), 0)
        entries = self._render_units(units)
        lines, dropped = drop_to_limit(entries, cap)
        return "\n".join(lines), dropped

    async def _summarize_once(
        self,
        provider: Any,
        model: str | None,
        messages: list[dict[str, Any]],
    ) -> tuple[str, Usage]:
        """One summary stream against one provider; raises ``CompactFailed``."""
        chunks: list[str] = []
        usage = Usage()
        try:
            async for event in provider.stream(messages, [], model=model):
                if isinstance(event, TextDelta):
                    chunks.append(event.text)
                elif isinstance(event, Done):
                    usage = _add_usage(usage, event.usage)
                elif isinstance(event, ErrorEvent):
                    raise CompactFailed(
                        f"compaction failed: {event.code}: {event.message}".strip(": "),
                        detail=str(event.detail or event.message or ""),
                    )
        except CompactFailed:
            raise
        except Exception as exc:  # noqa: BLE001 - any transport failure is typed
            raise CompactFailed(
                f"compaction failed: {_error_summary(exc)}", detail=_error_summary(exc)
            ) from exc
        summary = "".join(chunks).strip()
        if not summary:
            raise CompactFailed("the model returned an empty summary")
        return summary, usage

    async def _summarize(
        self, session_id: str, row: dict[str, Any], prompt: str
    ) -> tuple[str, Usage]:
        """One summarisation call: returns ``(summary, usage)`` or raises.

        The provider is the session's own (the stored model ref through the
        provider router, falling back to the default), so a session on a
        smaller/cheaper model compacts with that model, not a hard-coded one.
        Empty text is a failure: an empty summary would silently erase the
        entire early transcript from the model's view.

        2026-12-31 stop-loss: a 503-overloaded provider used to turn every
        compaction into a single failed call. Each provider now gets bounded
        retries (``NINI_COMPACT_RETRY_ATTEMPTS``, default 3) with exponential
        backoff (``NINI_COMPACT_RETRY_DELAY_S``, default 1 s; attempt n waits
        ``delay * 2 ** (n - 1)`` via ``asyncio.sleep`` so other sessions keep
        running). When the session is routed to a non-default provider and its
        retries are exhausted, the default provider gets its own attempt set —
        without the session's stored model, so it uses its own model. Only when
        every plan is exhausted does ``CompactFailed`` propagate (with the last
        error preserved so the skip event stays truthful).
        """

        provider = self.provider
        stored_model = row.get("model")
        if self.provider_router is not None:
            try:
                routed = self.provider_router(stored_model)
            except Exception:  # noqa: BLE001 - routing never fails a compaction call
                routed = None
            provider = routed or self.provider
        model = stored_model or getattr(provider, "model", None) or self.model
        messages = [
            {"role": "system", "content": SUMMARY_SYSTEM},
            {"role": "user", "content": prompt},
        ]
        attempts = max(1, int(self.compact_retry_attempts))
        delay_s = max(0.0, float(self.compact_retry_delay_s))
        plans: list[tuple[str, Any, str | None]] = []
        seen: set[tuple[Any, str]] = set()

        def _add_plan(label: str, plan_provider: Any, plan_model: str | None) -> None:
            key = (provider_identity(plan_provider), str(plan_model or ""))
            if key in seen:
                return
            seen.add(key)
            plans.append((label, plan_provider, plan_model))

        _add_plan("primary", provider, model)
        if provider is not self.provider:
            _add_plan(
                "fallback",
                self.provider,
                getattr(self.provider, "model", None) or self.model,
            )
        # 2026-12-31 stop-loss: the configured fallback model is a summary
        # candidate too (after the routed/default provider, deduped by
        # provider identity + model).
        fallback_ref = self.fallback_model
        if fallback_ref and self.provider_router is not None:
            try:
                fallback_provider = self.provider_router(fallback_ref)
            except Exception:  # noqa: BLE001 - routing never fails a compaction call
                fallback_provider = None
            if fallback_provider is not None:
                _add_plan(
                    "fallback-model",
                    fallback_provider,
                    fallback_model_id(fallback_ref, fallback_provider),
                )
        last_failure: CompactFailed | None = None
        for plan_index, (label, plan_provider, plan_model) in enumerate(plans):
            if plan_index > 0:
                log.warning(
                    "compaction provider %s exhausted for %s; trying %s",
                    plans[0][0],
                    session_id,
                    label,
                )
            for attempt in range(1, attempts + 1):
                try:
                    return await self._summarize_once(plan_provider, plan_model, messages)
                except CompactFailed as exc:
                    last_failure = exc
                    log.warning(
                        "compaction summary %s attempt %d/%d failed for %s: %s",
                        label,
                        attempt,
                        attempts,
                        session_id,
                        exc,
                    )
                if attempt < attempts and delay_s > 0:
                    await asyncio.sleep(delay_s * (2 ** (attempt - 1)))
        if last_failure is not None:
            raise last_failure
        raise CompactFailed("the model returned an empty summary")  # pragma: no cover

    # -- tools -------------------------------------------------------------
    #: Tools whose target path decides whether a human must answer.
    PATH_WRITERS = frozenset({"write", "edit"})

    def _trusted_roots(self) -> tuple[Path, ...]:
        """Trusted directories from the runtime: data homes + project roots.

        Read through a callable on every turn so a newly registered `projects`
        row takes effect without a restart (never a copy taken at construction).
        """

        resolver = self.resolve_trusted_roots
        if not callable(resolver):
            return ()
        try:
            raw = resolver()
        except Exception:  # noqa: BLE001 - trust roots must never break a turn
            log.debug("could not resolve trusted roots", exc_info=True)
            return ()
        roots: list[Path] = []
        for item in raw or ():
            try:
                root = Path(item).expanduser().resolve()
            except OSError:
                continue
            if root not in roots:
                roots.append(root)
        return tuple(roots)

    def turn_author_for(self, session_id: str) -> dict[str, Any]:
        """The initiator of *session_id*'s live turn (for child propagation)."""

        return turn_author(self._turn_ctx.get(session_id))

    def _trusted_root_outcome(
        self, session_id: str, call: ToolCall, ctx: ToolContext
    ) -> PermissionOutcome | None:
        """Auto-allow a host/subagent call whose path is inside a trusted root.

        用户要求（2026-12-31）：nini 数据目录、已注册项目目录以及本回合加载/
        引用的本地技能真实目录内，`write`/`edit`（path）与 `bash`（cwd，默认
        workspace）不再弹审批；guest 发起的回合不享受这条例外；`NINI_PROJECT_WRITES=ask`
        仍是关闭所有自动放行的总开关。
        """

        if not self.project_writes_auto:
            return None
        # A `/loop` bypass owns the decision (scope=loop + audit event); the
        # trusted-root shortcut must not swallow it.
        if self.permissions.in_bypass(session_id):
            return None
        if call.name in self.PATH_WRITERS:
            raw = call.arguments.get("path")
        elif call.name == "bash":
            raw = call.arguments.get("cwd")
            if raw is None or (isinstance(raw, str) and not raw.strip()):
                raw = "."
        else:
            return None
        if not isinstance(raw, str) or not raw.strip():
            return None
        candidate = Path(raw).expanduser()
        try:
            resolved = (
                candidate if candidate.is_absolute() else ctx.workspace / candidate
            ).resolve()
        except OSError:
            return None
        if not within_trusted_roots(ctx, resolved):
            return None
        return PermissionOutcome(
            request_id=None,
            decision="allow",
            by="policy",
            auto=True,
            scope="workspace",
            tool=call.name,
        )

    def _inside_project_outcome(
        self, session_id: str, call: ToolCall, ctx: ToolContext
    ) -> PermissionOutcome | None:
        """Auto-allow a **file write inside this session's own project tree**.

        用户要求（2026-12-09）：绑定项目路径下的文件操作不需要审批，直接放行。
        `read/grep/glob` already are free; a `write`/`edit` whose path resolves
        inside the turn's workspace (the session's cwd, i.e. the project it is
        bound to) is the same kind of routine work, so it does not open a dialog.
        Everything else keeps the old rule: outside the project asks, `bash` asks,
        and a subagent still cannot widen its own scope.
        """
        if not self.project_writes_auto:
            return None
        if initiator_is_guest(ctx):
            return None
        if call.name not in self.PATH_WRITERS:
            return None
        raw = call.arguments.get("path")
        if not isinstance(raw, str) or not raw.strip():
            return None
        candidate = Path(raw)
        try:
            resolved = (
                candidate if candidate.is_absolute() else ctx.workspace / candidate
            ).resolve()
            root = ctx.workspace.resolve()
        except OSError:
            return None
        if resolved != root and root not in resolved.parents:
            return None
        return PermissionOutcome(
            request_id=None,
            decision="allow",
            by="policy",
            auto=True,
            scope="workspace",
            tool=call.name,
        )

    def _approval_title(self, call: ToolCall) -> str:
        """Permission dialog title; tools may override it (e.g. MCP connectors)."""
        tool = self.tools.get(call.name)
        hook = getattr(tool, "approval_label", None)
        if callable(hook):
            try:
                label = hook(call.arguments)
            except Exception:  # noqa: BLE001 - a label must never break a turn
                label = None
            if label:
                return str(label)
        return describe_call(call)

    async def _execute_tool(
        self,
        session_id: str,
        message_id: str,
        call: ToolCall,
        ctx: ToolContext,
    ) -> None:
        """Design §4.2 write point 3: ``task`` awaits subagents → `awaiting-subagent`.

        The process can make no model call while the `task` tool is awaited (it
        fans out several children but is a single await here), so `auto` must
        choose queue — only break can answer immediately (§7.4). The flag is
        restored in ``finally`` so the permission-denied early return cannot
        leave the session stuck in that phase.
        """

        is_subagent = call.name == "task"
        if is_subagent:
            self._phase[session_id] = "awaiting-subagent"
        try:
            await self._execute_tool_inner(session_id, message_id, call, ctx)
        finally:
            if is_subagent:
                self._phase[session_id] = "tools"

    async def _execute_tool_inner(
        self,
        session_id: str,
        message_id: str,
        call: ToolCall,
        ctx: ToolContext,
    ) -> None:
        part_id = new_id("part")
        # Contract §40: a decision card belongs to this exact tool part, so the
        # `question` tool (and the REST echo) can carry `tool_call_id` /
        # `message_id` without guessing. The context is shared per turn; tool
        # calls run one at a time, so overwriting is safe.
        ctx.tool_call_id = call.id
        ctx.message_id = message_id
        tool_meta = {
            "name": call.name,
            "input": call.arguments,
            "call_id": call.id,
        }
        part = {
            "id": part_id,
            "message_id": message_id,
            "session": session_id,
            "idx": len(await self.store.list_parts(message_id)),
            "type": "tool",
            "tool": tool_meta,
            "state": {"status": "pending"},
            "created_at": iso_now(),
        }
        await self._upsert_part(part)
        await self.bus.publish(
            "tool.call",
            session_id,
            {
                "message_id": message_id,
                "part_id": part_id,
                "tool": call.name,
                "input": call.arguments,
                # T1293: the decision card (and every call_id consumer) joins
                # this event to the snapshot part by the *model* call id — the
                # part id is a different namespace (`part_…` vs `call_…`).
                "call_id": call.id,
            },
        )

        if call.name == "skill":
            # T1287: the `skill` tool enforces the skill's own allow/ask/deny
            # permission inside its `_run` (it knows the target name and the
            # tool's inner ask re-uses PermissionManager with tool="skill").
            # The generic gate must not ask a second time — or at all for
            # allow/deny/unknown names, which the tool answers structurally.
            outcome = PermissionOutcome(
                request_id=None,
                decision="allow",
                by="policy",
                auto=True,
                scope="skill",
                tool="skill",
            )
        else:
            outcome = self._inside_project_outcome(session_id, call, ctx)
            if outcome is None:
                outcome = self._trusted_root_outcome(session_id, call, ctx)
        if call.name != "skill":
            if outcome is not None:
                # `docs/AUTO-REVIEW.md`: an inside-project write that would run
                # with no dialog is still seen by the second model when that tool
                # is listed for review; a deny replaces the allow *before* the
                # "allowed by policy" announcement, so nothing announces an
                # approval the call did not get.
                denied = await self.permissions.review_auto(
                    session=session_id,
                    tool=call.name,
                    title=self._approval_title(call),
                    payload=call.arguments,
                )
                if denied is not None:
                    outcome = denied
                # Announce *why* no dialog appeared, exactly like a standing grant.
                elif self.permissions.publish is not None:
                    await self.permissions.publish(
                        "permission.resolved",
                        session_id,
                        {
                            "request_id": None,
                            "decision": "allow",
                            "by": "policy",
                            "scope": "workspace",
                            "tool": call.name,
                        },
                    )
            else:
                outcome = await self.permissions.request(
                    session=session_id,
                    tool=call.name,
                    title=self._approval_title(call),
                    payload=call.arguments,
                    message_id=message_id,
                    turn=self._turns.get(session_id),
                    # T1028: the row records who caused this ask, so the rule is
                    # "the initiator decides who may settle it", not "which tool".
                    author=turn_author(self._turn_ctx.get(session_id)),
                )
        if outcome.allowed and outcome.by == "policy" and outcome.scope == LOOP_SCOPE:
            # `/loop` audit (design §3.4): every auto-approved call leaves one
            # digest, never the argv itself. Published before execution so a tool
            # that crashes is still on the record.
            await self.bus.publish(
                "loop.auto_approved",
                session_id,
                {
                    "message_id": message_id,
                    "tool": call.name,
                    "argv_digest": argv_digest(call.arguments),
                    "at": iso_now(),
                    # The round the call belongs to (design §3.2: audit joins the
                    # round ledger). Absent for a subagent session, whose id is the
                    # one recorded — never the root's round by proxy.
                    "round": self._loop_rounds.get(session_id),
                },
            )
        if not outcome.allowed:
            # Contract §21: `by` alone cannot explain a refusal. "system +
            # timeout" and "cli + no" both answer `denied`, but only the second
            # is a human decision — so the reason travels with the part and the
            # replay tells the model which one it got.
            state: dict[str, Any] = {
                "status": "denied",
                "error": "permission denied",
                "by": outcome.by,
            }
            if outcome.reason:
                state["reason"] = outcome.reason
            await self._finish_tool_part(
                part,
                state,
                status="denied",
                output="",
                duration_ms=0,
                error="permission denied",
            )
            return

        # Contract §34 (2026-12-24): wall time a tool spends running is excluded
        # from the turn's seconds budgets (a 13-min gate must not burn the 30-min
        # budget). Measured around the tool call itself, never around the
        # permission dialog: waiting on a human is not tool execution either.
        tool_started = self._clock()
        result = await self.tools.execute(call.name, call.arguments, ctx)
        tool_elapsed = max(0.0, self._clock() - tool_started)
        turn_ctx = self._turn_ctx.get(session_id)
        if turn_ctx is not None and tool_elapsed > 0.0:
            turn_ctx["tool_seconds"] = float(turn_ctx.get("tool_seconds") or 0.0) + tool_elapsed
            turn_ctx["total_tool_seconds"] = (
                float(turn_ctx.get("total_tool_seconds") or 0.0) + tool_elapsed
            )
        # T807: automatic ledger observation, from the tool's own structured
        # result (never from the model's write-up). Runs for failures too, so a
        # non-zero `bash` exit is remembered as a dead end rather than retried.
        await self._record_workstate(session_id, call, result)
        status = "completed" if result.ok else "error"
        if result.ok:
            # `/loop` progress signal: a round made progress when at least one
            # tool completed. Kept on the turn (reported as `last_turn.tools_ok`)
            # so the loop does not have to re-derive it from the transcript.
            turn_ctx = self._turn_ctx.get(session_id)
            if turn_ctx is not None:
                turn_ctx["tools_ok"] = int(turn_ctx.get("tools_ok") or 0) + 1
                turn_ctx["segment_tools_ok"] = int(turn_ctx.get("segment_tools_ok") or 0) + 1
        state: dict[str, Any] = {
            "status": status,
            "output": result.output,
            "error": result.error,
        }
        # P0-1: a tool that returns images (MCP `screenshot`) hands them to the
        # model. Only small sha references are stored on the part; the bytes
        # live in `uploads_dir` like any other attachment.
        tool_images = await self._store_tool_images(result.images)
        if tool_images:
            state["images"] = tool_images
        # A tool that stopped because the operation was refused is not the same
        # as a tool that failed: `external_path_denied` means a human said no.
        # Recording it as a plain `error` would let the model report "the read
        # failed" for a refusal the user actually made.
        if result.code:
            state["code"] = result.code
        # Additive hint for the model/UI: how to adjust a failed call. Existing
        # `error`/`code` stay untouched, so protocol readers keep working.
        if result.hint:
            state["hint"] = result.hint
        if result.code == EXTERNAL_PATH_DENIED:
            status = "denied"
            state["status"] = "denied"
            # Keep the *real* refusal reason (timeout / unattended / none) so
            # `_denied_message` can tell an unattended session apart from a
            # timeout; `code` already records that the path was external.
            if ctx.external_refusals:
                by, reason = ctx.external_refusals[-1]
                state["by"] = by
                if reason:
                    state["reason"] = reason
            state.setdefault("reason", EXTERNAL_PATH_DENIED)
        if result.code == "skill_denied":
            # T1287: a refused skill body is a refusal, not a tool failure; the
            # structured code stays on the part for replay and for the event log.
            status = "denied"
            state["status"] = "denied"
            state.setdefault("reason", "skill_denied")
        await self._finish_tool_part(
            part,
            state,
            status=status,
            output=result.output,
            duration_ms=result.duration_ms,
            error=result.error,
        )
        if result.ok and call.name in FILE_TOOLS and result.meta.get("path"):
            await self.bus.publish(
                "file.changed",
                session_id,
                {
                    "path": result.meta["path"],
                    "kind": result.meta.get("kind", "modified"),
                },
            )

    async def _finish_tool_part(
        self,
        part: dict[str, Any],
        state: dict[str, Any],
        *,
        status: str,
        output: str,
        duration_ms: int,
        error: str | None,
    ) -> None:
        updated = dict(part, state=state)
        await self._upsert_part(updated)
        payload: dict[str, Any] = {
            "message_id": part["message_id"],
            "part_id": part["id"],
            "status": status,
            "output": output,
            "duration_ms": duration_ms,
        }
        if error:
            payload["error"] = error
        hint = state.get("hint")
        if hint:
            payload["hint"] = hint
        await self.bus.publish("tool.result", part["session"], payload)
        await self.bus.publish(
            "part.updated",
            part["session"],
            {
                "message_id": part["message_id"],
                "part": build_part(updated).model_dump(mode="json"),
            },
        )

    # -- model reference ---------------------------------------------------
    def wire_model(self, model: str | None = None) -> str | None:
        """The bare model id a gateway expects (defaults to this agent's model)."""
        return self._wire_model(self.model if model is None else model)

    def wire_model_for(self, stored: str | None, provider: Provider | None = None) -> str | None:
        """The model to put on the wire for a session.

        A session created while no provider was configured stores ``echo`` (the
        local stub). Sending that to a real gateway is a 503 ``model_not_found``,
        so an unset/stub value means "use the configured default".

        ``provider`` is the provider the turn is bound to; it decides which
        ``provider/`` prefix is stripped. Omitted, the default provider is used.
        """
        return self._wire_model_for_session(stored, provider)

    def _wire_model_for_session(
        self, stored: str | None, provider: Provider | None = None
    ) -> str | None:
        if stored is None or str(stored).strip() in {"", "echo", "default"}:
            stored = None
        return self._wire_model(stored or self.model, provider)

    def _wire_model(self, model: str | None, provider: Provider | None = None) -> str | None:
        """Normalise a stored ``provider/model`` ref for the wire.

        ``providers.json`` is consulted so a session imported from a *different*
        provider (``deepseek-oversea/deepseek-flash`` while the default is
        ``deepseek-mainland``) still sends ``deepseek-flash``; an aggregator model
        such as OpenRouter's ``deepseek/deepseek-chat:free`` stays intact.

        ``provider`` is the one this turn actually streams to, so its
        ``provider_id`` (not the global default's) decides the prefix.
        """
        provider = provider or self.provider
        provider_id = getattr(provider, "provider_id", None)
        catalog = _provider_catalog()
        known: frozenset[str] = frozenset()
        own: frozenset[str] = frozenset()
        if catalog is not None:
            providers = getattr(catalog, "providers", None) or {}
            known = frozenset(providers)
            entry = providers.get(provider_id) if provider_id else None
            if entry is not None:
                own = frozenset(spec.id for spec in getattr(entry, "models", ()) or ())
        return normalize_model_ref(model, provider_id, known, own_models=own)

    # -- status / failure --------------------------------------------------
    async def _set_status(self, session_id: str, status: str) -> None:
        # T933: `update_session` reports whether the conditional UPDATE changed
        # the row. Writing the same status twice (e.g. the idle from
        # `_finish_failed` following the turn's own idle) is a no-op and must
        # not publish a second `session.updated` / `session.subagents`.
        changed = await self.store.update_session(session_id, status=status, updated_at=iso_now())
        if not changed:
            return
        row = await self.store.get_session(session_id)
        if row is not None:
            await self.bus.publish(
                "session.updated",
                session_id,
                {"session": build_session(row).model_dump(mode="json")},
            )
            parent_id = row.get("parent_id")
            if parent_id:
                # Contract §33: a subagent status change is visible on the
                # *parent* stream as a refreshed collapsed row. The child's own
                # events are not copied into the parent timeline.
                summary = await self.store.subagent_summary(str(parent_id))
                await self.bus.publish(
                    "session.subagents",
                    str(parent_id),
                    {"session_id": str(parent_id), **summary},
                )

    async def _finish_aborted(self, session_id: str) -> None:
        turn = self._turn_ctx.get(session_id)
        if turn is not None and not turn.get("reason"):
            # Contract §29: an abort is a terminal reason, not a missing one.
            turn["reason"] = "aborted"
        # Design §6.4 rule 1: a turn never ends with a `pending`/`inflight`
        # steer. An abort is "queued", not "discarded" — the message the user
        # typed must still be delivered by the next turn.
        await self._settle_steers(session_id, "queued", "aborted")
        state = self._state.get(session_id) or {}
        message_id = state.get("message_id")
        text = "".join(state.get("text") or [])
        if message_id:
            if text and state.get("text_part_id"):
                await self._flush_text(session_id, {"id": message_id}, text)
            message = await self.store.get_message(message_id)
            if message is not None:
                await self._complete_message(session_id, message, text, Usage(), aborted=True)
        await self._settle_pending_permissions(session_id, reason="aborted")
        await self._settle_pending_questions(session_id, reason="aborted")
        # T1293 / EVAL-20261215-033: a tool part still `pending` when the turn
        # was cancelled must be closed here — the cancelled tool coroutine
        # never reaches `_finish_tool_part`, so without this the persisted row
        # (and the live clients) keep rendering a running tool forever.
        await self._settle_pending_tool_parts(session_id, message_id, reason="aborted")
        # ADR-0024 §3: an aborted turn still owns its detached children.
        await self._cancel_detached(session_id)
        await self._set_status(session_id, "idle")

    async def _finish_failed(self, session_id: str, exc: Exception) -> None:
        """Close a failed turn *completely*: message, error event, idle status.

        The turn must leave nothing behind that can answer the next prompt with
        ``409 session_busy``. That means: the assistant message is completed with
        its error, the event says which provider/model was being used (a bare
        ``503 model_not_found`` is unfixable without it), any approval still
        waiting is settled, and the session goes back to ``idle`` — not
        ``error``, which clients render as a stuck, un-sendable conversation.
        """
        code = getattr(exc, "code", "agent_error")
        # A transport failure keeps its raw summary (truncated by the provider)
        # next to the human sentence: the row shows the code + sentence, the
        # `error` event carries `detail` for whoever debugs the gateway.
        detail = str(getattr(exc, "detail", "") or "")
        partial = bool(getattr(exc, "partial", False))
        provider_model = self._failure_context(session_id)
        turn = self._turn_ctx.get(session_id)
        if turn is not None:
            # Contract §29: a failed turn reports a *readable* summary (code +
            # message, one line), never the traceback that stays in the log.
            turn["reason"] = "error"
            turn["error"] = _error_summary(exc)
            # The machine code on its own, so a client can branch on it without
            # parsing the sentence (and `turn.finished.error` stays §29-readable).
            turn["error_code"] = str(code)
        # Design §4.3 rule 4: `inflight -> queued{reason:"failed"}` is the only
        # rollback of a steer that already entered the failed request, and it is
        # invisible to the client (no `turn.steered` was ever sent).
        await self._settle_steers(session_id, "queued", "failed")
        state = self._state.get(session_id) or {}
        message_id = state.get("message_id")
        text = "".join(state.get("text") or [])
        if message_id:
            if text and state.get("text_part_id"):
                # A stream that died after some tokens: persist what the user
                # actually saw, exactly like an abort does. Without this the
                # part row stays empty and a reload would erase the partial
                # answer, contradicting `partial=True`.
                await self._flush_text(session_id, {"id": message_id}, text)
            message = await self.store.get_message(message_id)
            if message is not None:
                extra: dict[str, Any] = dict(provider_model)
                if detail:
                    extra["detail"] = detail
                if partial:
                    extra["partial"] = True
                await self._complete_message(
                    session_id,
                    message,
                    text,
                    Usage(),
                    error=code,
                    extra=extra,
                )
        payload: dict[str, Any] = {"code": code, "message": str(exc), **provider_model}
        if detail:
            payload["detail"] = detail
        if partial:
            payload["partial"] = True
        await self.bus.publish("error", session_id, payload)
        await self._settle_pending_permissions(session_id, reason="failed")
        await self._settle_pending_questions(session_id, reason="failed")
        # ADR-0024 §3: a failed turn still owns its detached children.
        await self._cancel_detached(session_id)
        try:
            await self._set_status(session_id, "idle")
        except Exception:  # noqa: BLE001 - never mask the original failure
            log.exception("failed to mark session %s as idle", session_id)

    def _failure_context(self, session_id: str | None = None) -> dict[str, Any]:
        """``{"provider_id", "model"}`` of the turn that failed (diagnosis only)."""
        turn = self._turn_ctx.get(session_id) if session_id else None
        provider = (turn or {}).get("provider") or self.provider
        provider_id = getattr(provider, "provider_id", None)
        model = None
        try:
            model = self._wire_model(self.model, provider)
        except Exception:  # noqa: BLE001 - diagnostics must never mask a failure
            model = None
        return {
            "provider_id": provider_id,
            "model": model or getattr(provider, "model", None),
        }

    async def _settle_pending_permissions(self, session_id: str, *, reason: str) -> None:
        """Deny approvals still waiting when a turn ends abnormally.

        The waiter itself is cancelled by the turn scope, but the *stored* row
        stays ``pending``; a UI (or a later turn) would show a dialog nobody can
        answer. Resolving it as ``deny/by=system`` is the honest state and the
        event clears the clients' permission bars.
        """
        try:
            rows = await self.store.list_permissions(session=session_id, status="pending")
        except Exception:  # noqa: BLE001 - best effort, never fail the turn
            log.debug("could not list pending permissions for %s", session_id, exc_info=True)
            return
        for row in rows:
            request_id = row.get("id")
            if not request_id:
                continue
            try:
                # T930: same shared gate as runtime._close_card / the restart
                # sweep — write, and only a WRITTEN verdict may announce + wake.
                settled = await settle_conditionally(
                    lambda rid=request_id: self.store.resolve_permission(
                        rid, "deny", "system", iso_now()
                    ),
                    read_back=self.store.get_permission,
                    row_id=request_id,
                    what=f"permission {request_id}",
                    logger=log,
                )
                if not settled.may_announce:
                    continue
                try:
                    await self.bus.publish(
                        "permission.resolved",
                        session_id,
                        {
                            "request_id": request_id,
                            "decision": "deny",
                            "by": "system",
                            "reason": reason,
                        },
                    )
                except Exception:  # T931: a failed announce must not skip the wake
                    log.warning(
                        "could not publish permission.resolved for %s",
                        request_id,
                        exc_info=True,
                    )
                # T930: the runtime sweep woke its waiter; this one now agrees.
                await self.permissions.wake_closed(request_id, decision="deny", by="system")
            except Exception:  # noqa: BLE001 - one row must not stop the cleanup
                log.debug("could not settle permission %s", request_id, exc_info=True)

    async def _settle_pending_questions(self, session_id: str, *, reason: str) -> None:
        """Expire decision cards still waiting when a turn ends abnormally.

        Same reasoning as :meth:`_settle_pending_permissions`: the waiter dies
        with the turn scope but the stored row would keep a dialog alive. The
        conditional write makes this a no-op when the waiter already closed it.
        """
        try:
            rows = await self.store.list_questions(session=session_id, status="pending")
        except Exception:  # noqa: BLE001 - best effort, never fail the turn
            log.debug("could not list pending questions for %s", session_id, exc_info=True)
            return
        for row in rows:
            request_id = row.get("id")
            if not request_id:
                continue
            answers = [[] for _ in (row.get("questions") or [])]
            try:
                settled = await settle_conditionally(
                    lambda rid=request_id, a=answers: self.store.resolve_question(
                        rid,
                        answers=a,
                        by="system",
                        reason=reason,
                        status="expired",
                        resolved_at=iso_now(),
                    ),
                    read_back=self.store.get_question,
                    row_id=request_id,
                    what=f"question {request_id}",
                    logger=log,
                )
                if not settled.may_announce:
                    continue
                try:
                    await self.bus.publish(
                        "question.resolved",
                        session_id,
                        {
                            "request_id": request_id,
                            "answers": answers,
                            "by": "system",
                            "tool_call_id": row.get("tool_call_id"),
                            "reason": reason,
                        },
                    )
                except Exception:  # T931: a failed announce must not skip the wake
                    log.warning(
                        "could not publish question.resolved for %s",
                        request_id,
                        exc_info=True,
                    )
                # T930: wake the parked tool call, same as runtime._close_card.
                self.questions.expire(request_id, reason=reason, by="system")
            except Exception:  # noqa: BLE001 - one row must not stop the cleanup
                log.debug("could not settle question %s", request_id, exc_info=True)

    async def _settle_pending_tool_parts(
        self, session_id: str, message_id: str | None, *, reason: str
    ) -> None:
        """Close tool parts the cancelled turn left ``status:"pending"`` (T1293).

        The restart sweep in ``runtime._reconcile_pending_tool_parts`` owns the
        boot case; this is its abort-time twin. The part keeps the transient
        state, error ``"interrupted"`` and the reason (``aborted``), and is
        announced with the same ``tool.result`` + ``part.updated`` pair a normal
        finish publishes so every client stops drawing it as running.
        """
        if not message_id:
            return
        parts: list[dict[str, Any]] = []
        with contextlib.suppress(Exception):
            parts = await self.store.list_parts(message_id)
        for part in parts:
            if part.get("type") != "tool":
                continue
            state = dict(part.get("state") or {})
            if state.get("status") != "pending":
                continue
            state["status"] = "error"
            state["error"] = "interrupted"
            state["reason"] = reason
            with contextlib.suppress(Exception):
                await self._finish_tool_part(
                    part,
                    state,
                    status="error",
                    output="",
                    duration_ms=0,
                    error="interrupted",
                )

    async def force_cancel(self, session_id: str) -> bool:
        """Cancel a live turn and force the row idle, whatever the turn says.

        ADR-0021's orphan fallback: :meth:`abort` asks the turn to stop and waits
        for it to unwind, which is the polite path. If a child ignores that (a tool
        blocked in a syscall) the cascade cannot wait forever — this cancels the
        task outright and marks the session idle so the parent is not held hostage
        by a dead child. Returns whether a live task was actually cancelled.
        """

        task = self._tasks.get(session_id)
        cancelled = task is not None and not task.done()
        if cancelled:
            task.cancel()
        self._tasks.pop(session_id, None)
        self._phase.pop(session_id, None)
        try:
            await self._set_status(session_id, "idle")
        except Exception:  # noqa: BLE001 - bookkeeping must not raise mid-cascade
            log.debug("could not force %s idle", session_id)
        return cancelled

    async def finish_stuck_turn(
        self,
        session_id: str,
        *,
        reason: str = "aborted",
        kept_partial: bool = True,
    ) -> None:
        """Close a turn whose task swallowed cancellation (design §6.5.5).

        ``_turn``'s ``finally`` is the only publisher of ``turn.finished`` — and
        "stuck" is exactly the case where it never runs. The runtime's
        ``_break_stuck`` therefore needs the two halves separately:
        ``_finish_aborted`` (assistant message completed as aborted, permissions
        settled, session back to idle) plus ``_publish_turn_finished`` through
        the same ``turn["finished"]`` gate, so a task that eventually retires
        cannot emit a second terminal event.

        It deliberately **does not** pop ``_tasks`` (v1.4 / P1-2): the task is
        still alive, ``is_running`` must keep answering ``True``, and
        ``force_idle`` must keep refusing with ``SessionBusy`` — the only way
        out of a truly hung turn is a restart, never "force idle then hope".
        """

        del kept_partial  # belongs to the break response / `turn.broken`, not here
        turn = self._turn_ctx.get(session_id)
        await self._finish_aborted(session_id)
        if turn is None:  # pragma: no cover - the task never got a turn context
            return
        if reason and not turn.get("reason"):
            turn["reason"] = reason
        await self._publish_turn_finished(session_id, turn)

    async def force_idle(self, session_id: str) -> bool:
        """Reset a session whose status row is stuck, *without* touching a live turn.

        Returns whether the row changed. Raises :class:`SessionBusy` when a turn
        really is running — the service turns that into a 409, so "force idle"
        can never kill real work.
        """
        if self.is_running(session_id):
            info = self.running_info(session_id)
            raise SessionBusy(session_id, running_ms=int(info.get("running_ms") or 0))
        # A finished task that the event loop has not reaped yet is not a turn;
        # drop the bookkeeping so the next prompt starts cleanly.
        self._tasks.pop(session_id, None)
        self._turn_started.pop(session_id, None)
        self._phase.pop(session_id, None)
        self._closing_turns.discard(session_id)
        self._scopes.pop(session_id, None)
        self._state.pop(session_id, None)
        self._turn_system.pop(session_id, None)
        self._turn_readable.pop(session_id, None)
        self._session_skills.pop(session_id, None)
        self._session_prompt.pop(session_id, None)
        self._session_prompt_profile.pop(session_id, None)
        self._turn_ctx.pop(session_id, None)
        self._pending_user_message.pop(session_id, None)
        self._pending_enqueued_at.pop(session_id, None)
        await self._settle_pending_permissions(session_id, reason="forced_idle")
        await self._settle_pending_questions(session_id, reason="forced_idle")
        row = await self.store.get_session(session_id)
        if row is None:
            return False
        changed = str(row.get("status") or "") != "idle"
        if changed:
            await self._set_status(session_id, "idle")
        return changed


__all__ = [
    "DEFAULT_STEER_BOUNDARY_TIMEOUT_S",
    "DEFAULT_SYSTEM_PROMPT",
    "IMAGE_MIME_EXT",
    "MAX_IMAGE_BYTES",
    "MAX_IMAGES_PER_MESSAGE",
    "STEER_STATES",
    "TURN_NOTICES",
    "TURN_REASONS",
    "Agent",
    "describe_call",
    "resolve_steer_timeout",
    "turn_notice",
]
