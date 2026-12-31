"""Watermark-triggered automatic compaction (T808; pre-request sync since T1385).

Why this exists
---------------
Before T808 compaction only happened when a human typed ``/compact``, and a
session that crossed the character budget lost its oldest request units
silently (:mod:`nini_core.context`). The model then re-read files and re-ran
commands it had already handled.

T1385 changed the schedule: the automatic layer now runs **synchronously before
each provider request** (``Agent._compact_before_request``). When the estimated
next request (effective system prompt + wire chars of every unit after the
committed compaction floor) exceeds ``budget.chars * trigger_ratio``, it folds
enough history in one bounded pass to land below the trigger with headroom
(:func:`compact_target_chars`). Below the threshold it does nothing: no summary
call, no floor/summary rewrite, byte-identical prefix. The old background
``auto_compact_due`` / ``auto_compact_once`` entry points and the 24k incremental
budget remain available for manual/test/compat callers, but the turn lifecycle
no longer schedules compaction after a turn ends.

This module holds the pure parts of the automatic layer:

* the **trigger** knobs — ``NINI_AUTOCOMPACT`` (default on, automatic
  compaction only), ``NINI_AUTOCONTEXT`` (default on, cross-session project
  inheritance only; when set *alone* it remains the legacy alias that turns both
  off, T879), and ``NINI_COMPACT_TRIGGER_RATIO`` (default ``0.5`` of
  ``budget.chars``);
* the **pre-request target** — ``compact_target_chars`` keeps
  :data:`COMPACT_TARGET_HEADROOM_RATIO` of the budget below the trigger line,
  with at most :data:`COMPACT_MAX_SYNC_FOLDS` folds per request;
* the **legacy bounded step** — :data:`COMPACT_MAX_DROPPED_CHARS` characters
  (and :data:`COMPACT_MAX_UNITS_PER_CALL` request units) per
  ``auto_compact_once`` background/incremental call;
* the **summary ceiling** — :func:`fit_summary` clips the merged note to
  :data:`COMPACT_SUMMARY_MAX_CHARS`, oldest items first, so the note cannot
  outgrow the segment it replaces;
* the **structured summary template** — fixed sections, model-written; the
  facts / dead-end sections are taken *verbatim* from the working-state ledger
  (:mod:`nini_core.workstate`) and merged by section, never rewritten as a
  whole.

The scheduling, locking and persistence live in :class:`nini_core.agent.Agent`
(``_compact_before_request`` / ``auto_compact_due`` / ``auto_compact_once``),
because only the agent owns the transcript, the compaction state and the event
bus.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from typing import Any

log = logging.getLogger("nini_core.autocompact")

ENV_AUTOCONTEXT = "NINI_AUTOCONTEXT"
ENV_AUTOCOMPACT = "NINI_AUTOCOMPACT"
ENV_COMPACT_TRIGGER_RATIO = "NINI_COMPACT_TRIGGER_RATIO"
#: 2026-12-31 stop-loss: bounded retry for the summary provider call plus the
#: pre-request retry backoff. Each summary attempt set is retried per provider;
#: the pre-request path waits ``backoff`` seconds between compact attempts in
#: the same turn instead of permanently blocking after the first failure.
ENV_COMPACT_RETRY_ATTEMPTS = "NINI_COMPACT_RETRY_ATTEMPTS"
ENV_COMPACT_RETRY_DELAY_S = "NINI_COMPACT_RETRY_DELAY_S"
ENV_COMPACT_RETRY_BACKOFF_S = "NINI_COMPACT_RETRY_BACKOFF_S"

#: Automatic compaction is on unless ``NINI_AUTOCOMPACT=0`` (or the legacy
#: alias ``NINI_AUTOCONTEXT=0`` when ``NINI_AUTOCOMPACT`` is unset). The
#: ledger injection (T807) is a separate layer and is *not* affected by this.
DEFAULT_AUTOCONTEXT = True
#: Compact once the next request is estimated above this fraction of
#: ``budget.chars``. 2026-12-31 stop-loss: lowered from 0.5 to 0.35 so the
#: summary starts shrinking the window long before it balloons to 400k tokens
#: (a 503-heavy provider window then has room to retry without hitting the trim
#: wall on every request).
DEFAULT_COMPACT_TRIGGER_RATIO = 0.35
#: Default attempts per summary provider (routed + fallback each get this many).
DEFAULT_COMPACT_RETRY_ATTEMPTS = 3
#: Base backoff between summary attempts: delay * 2 ** (attempt - 1) seconds.
DEFAULT_COMPACT_RETRY_DELAY_S = 1.0
#: Backoff between pre-request compaction attempts inside one turn.
DEFAULT_COMPACT_RETRY_BACKOFF_S = 30.0
#: A pre-request compaction may fail this many times in one turn before it is
#: blocked for the rest of that turn (the char-trim safety valve still guards
#: every request).
DEFAULT_PRE_COMPACT_MAX_FAILURES = 3
#: One legacy ``auto_compact_once`` call folds at most this many request units.
#: The next call continues from the new floor — a bounded step, never "the
#: whole history in one request". It is a *safety cap* on the unit count only:
#: the real budget is :data:`COMPACT_MAX_DROPPED_CHARS` (2026-12-23), because 12
#: units of short messages were ~4k chars while the merged note could be
#: larger than the segment — the step then grew the request instead of
#: shrinking it. T1385's synchronous pre-request path does not use this cap.
COMPACT_MAX_UNITS_PER_CALL = 200
#: Characters of transcript one legacy ``auto_compact_once`` step may fold. The
#: summary is clipped to :data:`COMPACT_SUMMARY_MAX_CHARS`, so a step whose
#: dropped segment is larger than that is guaranteed to shrink the next request.
COMPACT_MAX_DROPPED_CHARS = 24_000
#: T1385: headroom a synchronous pre-request compaction keeps *below* the
#: trigger line (``budget.chars * trigger_ratio``). 0.20 of the whole budget
#: gives the new turn room to grow before the next compaction boundary, instead
#: of landing just under the trigger and re-compacting on the very next turn.
COMPACT_TARGET_HEADROOM_RATIO = 0.20
#: T1385: maximum number of folds a single synchronous pre-request pass may
#: run. The first keeps ``COMPACT_KEEP_DEFAULT`` units; a second may trim the
#: kept tail to ``COMPACT_KEEP_MIN`` when the first fold could not reach the
#: target (e.g. a very large system prompt). Bounded so a degenerate session
#: cannot turn one request into an unbounded chain of summary calls.
COMPACT_MAX_SYNC_FOLDS = 2
#: Hard ceiling on the compaction note itself. The summarisation prompt asks
#: for ≤1200 tokens, but nothing enforced it: the section-wise union in
#: :func:`merge_summary` grew one real session's note to 87,075 chars (every
#: request then carried it in the system prompt). :func:`fit_summary` clips
#: the merged note to this ceiling, oldest items first.
COMPACT_SUMMARY_MAX_CHARS = 8_000
#: Coalescing window used by the legacy background worker (kept for
#: manual/test/compat callers; T1385's pre-request sync path does not sleep).
#: Back-to-back turns (a drained prompt queue) should not each buy a summary
#: call, and the turn-finished / queue-drain bookkeeping gets to settle first.
#: The turn itself never waits for this window.
AUTO_COMPACT_DEBOUNCE_SECONDS = 0.25

SKIP_TOO_SMALL = "too_small"
SKIP_DISABLED = "disabled"
SKIP_ALREADY_RUNNING = "already_running"
SKIP_FAILED = "failed"
SKIP_REASONS = (SKIP_TOO_SMALL, SKIP_DISABLED, SKIP_ALREADY_RUNNING, SKIP_FAILED)
"""Structured reasons a compaction attempt produced no summary. Never silent."""

#: Fixed section order of the hand-over note. The model is told to use these
#: exact headings; :func:`merge_summary` relies on them to merge old and new
#: notes by section instead of rewriting the whole text. ``需求`` / ``决策`` /
#: ``相关文件`` were added in R6 v3 (opencode's requirements / decisions /
#: relevant-files sections); a note written by an older prompt simply has them
#: empty.
SUMMARY_SECTIONS = (
    "目标",
    "需求",
    "已完成",
    "关键事实",
    "决策",
    "死路",
    "相关文件",
    "未决",
    "下一步",
)
#: Keep only the newest N completed items when two notes are merged.
COMPLETED_KEEP = 20

#: Version of the summarisation rules below (R6 preservation rules). Bump when
#: the rules or the section template change; exposed as
#: ``runtime.info()["prompt"]["compaction_prompt_version"]`` so a summary can
#: be traced to the prompt that produced it.
COMPACTION_PROMPT_VERSION = 3

SUMMARY_SYSTEM = (
    "You compress part of a long coding session into a hand-over note for the "
    "same agent, which continues the work with only this note plus the newest "
    "messages. Everything you leave out is lost to it.\n\n"
    "Reply with exactly these nine sections, in this order, using these exact "
    "headings (## followed by the heading on its own line):\n"
    "## 目标\n"
    "## 需求\n"
    "## 已完成\n"
    "## 关键事实\n"
    "## 决策\n"
    "## 死路\n"
    "## 相关文件\n"
    "## 未决\n"
    "## 下一步\n\n"
    "Rules:\n"
    "- 目标: one or two sentences.\n"
    "- 需求: what the user asked for, as constraints that still hold; write "
    "`无` when nothing beyond the goal is known.\n"
    "- 已完成: one bullet per finished item, each with its evidence — file:line, "
    "the command that proved it, or the measured number.\n"
    "- 关键事实: copy the facts from the supplied 工作台状态 关键事实 block "
    "verbatim. Never paraphrase a path, a number or a value.\n"
    "- 决策: one bullet per decision taken and its reason (what was chosen, "
    "what was rejected and why); keep the user's exact wording for a binding "
    "constraint.\n"
    "- 死路: what was tried and why it did not work; keep the supplied dead ends "
    "verbatim and add any new one you see.\n"
    "- 相关文件: one bullet per file the work still depends on, path verbatim "
    "plus one short note on its role (read / edited / created / test).\n"
    "- 未决 / 下一步: concrete and short.\n"
    "- Exclusions: never restate what the system prompt or AGENTS.md already "
    "says (rules, tool guidance, repository conventions), and never quote raw "
    "tool output — record only the fact it proved.\n"
    "- No greetings, apologies or filler. Keep the note under 1200 tokens.\n"
    "- Write in the language the conversation is in; keep code, paths and "
    "numbers verbatim.\n"
    "- Preservation rules (R6):\n"
    "  1. Keep every file path, symbol name (function/class/variable), command, "
    "error string and URL verbatim — never abbreviate or paraphrase them.\n"
    "  2. Keep unanswered user requests and open questions in the user's exact "
    "wording under 未决.\n"
    "  3. Record workflow state with its status and id: uncommitted / committed / "
    "pushed / in review / merged, plus the commit or PR id (e.g. `committed "
    "abc123`, `PR #42`).\n"
    "  4. A new checkpoint supersedes older facts: restate the current fact and "
    "drop an old item only when it is refuted or resolved.\n"
    "  5. Over budget, progressively shorten old items to a single `id + status` "
    "line and mark it `OMITTED` — never let an item vanish silently.\n"
    "  6. Never invent facts; label any inference or uncertainty as `推测:` and "
    "use it only when necessary."
)
"""Fixed prompt for the summarisation call (manual ``/compact`` and auto)."""

_HEADING_RE = re.compile(
    r"^\s*##\s*(目标|需求|已完成|关键事实|决策|死路|相关文件|未决|下一步)\s*[：:]?\s*$"
)


def _environ() -> dict[str, str]:
    import os

    return dict(os.environ)


def _resolve_switch(source: dict[str, str], name: str) -> bool | None:
    """One env switch as a bool, or ``None`` when it is not set at all."""
    raw = str(source.get(name) or "").strip().lower()
    if not raw:
        return None
    if raw in {"0", "false", "off", "no"}:
        return False
    if raw in {"1", "true", "on", "yes"}:
        return True
    log.warning("invalid %s value %r; falling back to %s", name, raw, DEFAULT_AUTOCONTEXT)
    return DEFAULT_AUTOCONTEXT


def resolve_autocontext(env: dict[str, str] | None = None) -> bool:
    """``NINI_AUTOCONTEXT`` as a bool; unset/invalid means *on*.

    T879: this switch now names **cross-session project inheritance** only. The
    ledger injection is deliberately outside it, and automatic compaction has
    its own switch (:func:`resolve_autocompact`).
    """
    source = env if env is not None else _environ()
    value = _resolve_switch(source, ENV_AUTOCONTEXT)
    return DEFAULT_AUTOCONTEXT if value is None else value


def resolve_autocompact(env: dict[str, str] | None = None) -> bool:
    """``NINI_AUTOCOMPACT`` as a bool; unset/invalid means *on*.

    T879 (A): automatic compaction has its own switch. For compatibility,
    ``NINI_AUTOCONTEXT`` used to control both compaction and inheritance; when
    the new variable is unset, an explicit old value still drives compaction
    too ("``NINI_AUTOCONTEXT=0`` turns both off"). Set both explicitly to
    separate them: ``NINI_AUTOCOMPACT=1 NINI_AUTOCONTEXT=0`` leaves compaction
    on while inheritance is off.
    """
    source = env if env is not None else _environ()
    explicit = _resolve_switch(source, ENV_AUTOCOMPACT)
    if explicit is not None:
        return explicit
    legacy = _resolve_switch(source, ENV_AUTOCONTEXT)
    if legacy is not None:
        return legacy
    return DEFAULT_AUTOCONTEXT


def compact_target_chars(budget_chars: int, trigger_ratio: float) -> int:
    """T1385: the estimate a synchronous pre-request compaction must reach.

    It is the trigger line (``budget_chars * trigger_ratio``) minus
    :data:`COMPACT_TARGET_HEADROOM_RATIO` of the budget, so a turn starts with
    enough room to grow instead of crossing the watermark on the next step. A
    very low trigger ratio falls back to 80 % of the trigger, never a
    non-positive target.
    """
    threshold = int(budget_chars * trigger_ratio)
    headroom = int(budget_chars * COMPACT_TARGET_HEADROOM_RATIO)
    target = threshold - headroom
    if target < 1:
        target = max(1, int(threshold * 0.8))
    return target


def resolve_trigger_ratio(env: dict[str, str] | None = None) -> float:
    """``NINI_COMPACT_TRIGGER_RATIO`` as a float in ``(0, 1]``.

    A value outside the range (or not a number) falls back to the default with a
    warning: a typo must not make the daemon compact on every turn (``0``) or
    never compact (``>1``).
    """
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_COMPACT_TRIGGER_RATIO) or "").strip()
    if not raw:
        return DEFAULT_COMPACT_TRIGGER_RATIO
    try:
        value = float(raw)
    except (TypeError, ValueError):
        log.warning(
            "invalid %s value %r; falling back to %.2f",
            ENV_COMPACT_TRIGGER_RATIO,
            raw,
            DEFAULT_COMPACT_TRIGGER_RATIO,
        )
        return DEFAULT_COMPACT_TRIGGER_RATIO
    if not 0.0 < value <= 1.0:
        log.warning(
            "%s must be in (0, 1], got %r; falling back to %.2f",
            ENV_COMPACT_TRIGGER_RATIO,
            raw,
            DEFAULT_COMPACT_TRIGGER_RATIO,
        )
        return DEFAULT_COMPACT_TRIGGER_RATIO
    return value


def resolve_compact_retry_attempts(env: dict[str, str] | None = None) -> int:
    """``NINI_COMPACT_RETRY_ATTEMPTS`` → attempts per summary provider (min 1)."""
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_COMPACT_RETRY_ATTEMPTS) or "").strip()
    if not raw:
        return DEFAULT_COMPACT_RETRY_ATTEMPTS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        log.warning(
            "invalid %s value %r; falling back to %d",
            ENV_COMPACT_RETRY_ATTEMPTS,
            raw,
            DEFAULT_COMPACT_RETRY_ATTEMPTS,
        )
        return DEFAULT_COMPACT_RETRY_ATTEMPTS
    return max(1, value)


def resolve_compact_retry_delay_s(env: dict[str, str] | None = None) -> float:
    """``NINI_COMPACT_RETRY_DELAY_S`` → base backoff between summary attempts."""
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_COMPACT_RETRY_DELAY_S) or "").strip()
    if not raw:
        return DEFAULT_COMPACT_RETRY_DELAY_S
    try:
        value = float(raw)
    except (TypeError, ValueError):
        log.warning(
            "invalid %s value %r; falling back to %.1f",
            ENV_COMPACT_RETRY_DELAY_S,
            raw,
            DEFAULT_COMPACT_RETRY_DELAY_S,
        )
        return DEFAULT_COMPACT_RETRY_DELAY_S
    if value < 0:
        log.warning(
            "%s must be >= 0, got %r; falling back to %.1f",
            ENV_COMPACT_RETRY_DELAY_S,
            raw,
            DEFAULT_COMPACT_RETRY_DELAY_S,
        )
        return DEFAULT_COMPACT_RETRY_DELAY_S
    return value


def resolve_compact_retry_backoff_s(env: dict[str, str] | None = None) -> float:
    """``NINI_COMPACT_RETRY_BACKOFF_S`` → wait between pre-request retries."""
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_COMPACT_RETRY_BACKOFF_S) or "").strip()
    if not raw:
        return DEFAULT_COMPACT_RETRY_BACKOFF_S
    try:
        value = float(raw)
    except (TypeError, ValueError):
        log.warning(
            "invalid %s value %r; falling back to %.1f",
            ENV_COMPACT_RETRY_BACKOFF_S,
            raw,
            DEFAULT_COMPACT_RETRY_BACKOFF_S,
        )
        return DEFAULT_COMPACT_RETRY_BACKOFF_S
    if value < 0:
        log.warning(
            "%s must be >= 0, got %r; falling back to %.1f",
            ENV_COMPACT_RETRY_BACKOFF_S,
            raw,
            DEFAULT_COMPACT_RETRY_BACKOFF_S,
        )
        return DEFAULT_COMPACT_RETRY_BACKOFF_S
    return value


def parse_summary(text: str | None) -> dict[str, str] | None:
    """Split a summary into the fixed sections, or ``None`` when it has none.

    ``None`` is the legacy / freeform case (a pre-T808 summary, or a model that
    ignored the template). Callers then fall back to replacing the old note, the
    pre-T808 behaviour, instead of trying to merge prose line by line.
    """
    if not text:
        return None
    sections: dict[str, list[str]] = {}
    current: str | None = None
    found = 0
    for line in str(text).splitlines():
        match = _HEADING_RE.match(line)
        if match:
            current = match.group(1)
            sections.setdefault(current, [])
            found += 1
            continue
        if current is not None:
            sections[current].append(line)
    if not found:
        return None
    return {name: "\n".join(lines).strip() for name, lines in sections.items()}


def _content_lines(text: str | None) -> list[str]:
    """Non-empty bullet bodies, with a leading ``-`` normalised away."""
    lines: list[str] = []
    for raw in str(text or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("-"):
            line = line[1:].strip()
        if line:
            lines.append(line)
    return lines


def _dedupe(items: Iterable[str]) -> list[str]:
    seen: set[str] = set()
    kept: list[str] = []
    for item in items:
        text = str(item or "").strip()
        if text and text not in seen:
            seen.add(text)
            kept.append(text)
    return kept


def _render_sections(sections: dict[str, list[str]]) -> str:
    lines: list[str] = []
    for name in SUMMARY_SECTIONS:
        body = sections.get(name) or []
        lines.append(f"## {name}")
        for line in body:
            lines.append(f"- {line}")
    return "\n".join(lines).strip()


def merge_summary(
    previous: str | None,
    new: str,
    *,
    facts: Iterable[str] = (),
    dead_ends: Iterable[str] = (),
) -> str:
    """Merge two structured notes by section; never rewrite the old note.

    * new/previous completed items are concatenated and only the last
      :data:`COMPLETED_KEEP` survive;
    * ``关键事实`` is the union of the ledger facts (authoritative, verbatim),
      the previous note's facts and the new note's facts — de-duplicated;
    * ``死路`` is the same union (previous + new + ledger), de-duplicated;
    * ``目标`` / ``需求`` / ``决策`` / ``未决`` / ``下一步`` take the new note,
      falling back to the old one when the new section is empty;
    * ``相关文件`` is the de-duplicated union (previous + new).

    A freeform new note (no fixed headings) replaces the old summary, which is
    exactly the pre-T808 behaviour and what an old model most likely returns.
    """
    new_sections = parse_summary(new)
    if new_sections is None:
        return str(new or "").strip()
    old_sections = parse_summary(previous) or {}

    completed = [
        *[f"{line}" for line in _content_lines(old_sections.get("已完成"))],
        *[f"{line}" for line in _content_lines(new_sections.get("已完成"))],
    ]
    ledger_facts = _dedupe([str(item) for item in facts])
    if ledger_facts:
        # Facts are *copied* from the ledger, never authored by the model: when
        # the ledger has any, the summary's fact section is the ledger (plus the
        # facts an earlier summary already carried). A model paraphrase that is
        # not in the ledger is dropped by construction.
        fact_lines = _dedupe([*ledger_facts, *_content_lines(old_sections.get("关键事实"))])
    else:
        fact_lines = _dedupe(
            [
                *_content_lines(old_sections.get("关键事实")),
                *_content_lines(new_sections.get("关键事实")),
            ]
        )
    dead_lines = _dedupe(
        [
            *_content_lines(old_sections.get("死路")),
            *_content_lines(new_sections.get("死路")),
            *[str(item) for item in dead_ends],
        ]
    )
    merged: dict[str, list[str]] = {
        "目标": [new_sections.get("目标", "").strip() or old_sections.get("目标", "").strip()],
        "需求": [new_sections.get("需求", "").strip() or old_sections.get("需求", "").strip()],
        "已完成": completed[-COMPLETED_KEEP:],
        "关键事实": fact_lines,
        "决策": [new_sections.get("决策", "").strip() or old_sections.get("决策", "").strip()],
        "死路": dead_lines,
        "相关文件": _dedupe(
            [
                *_content_lines(old_sections.get("相关文件")),
                *_content_lines(new_sections.get("相关文件")),
            ]
        ),
        "未决": [new_sections.get("未决", "").strip() or old_sections.get("未决", "").strip()],
        "下一步": [
            new_sections.get("下一步", "").strip() or old_sections.get("下一步", "").strip()
        ],
    }
    # Drop the wrapper list around multi-line free text sections.
    for name in ("目标", "需求", "决策", "未决", "下一步"):
        merged[name] = _content_lines(merged[name][0])
    return _render_sections(merged)


def fit_summary(summary: str, max_chars: int = COMPACT_SUMMARY_MAX_CHARS) -> str:
    """Clip a structured summary to ``max_chars``, dropping the oldest items first.

    :func:`merge_summary` is a union (facts / dead ends / files only grow), so
    without a ceiling the note outgrew the segment it replaced: one real
    session reached 87,075 chars after 45 background compactions and every
    request carried it in the system prompt. This makes the ceiling explicit.

    Deterministic, no model call. Order: ``已完成`` oldest item first, then
    ``相关文件``, ``关键事实``, ``死路``; the narrative sections (``目标`` /
    ``需求`` / ``决策`` / ``未决`` / ``下一步``) are shortened only once every
    list is empty. A freeform note (no headings) is clipped from the end. The
    input comes back unchanged when it already fits.
    """
    text = str(summary or "")
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    sections = parse_summary(text)
    if sections is None:
        return text[:max_chars]
    bodies: dict[str, list[str]] = {
        name: _content_lines(sections.get(name)) for name in SUMMARY_SECTIONS
    }
    droppable = ("已完成", "相关文件", "关键事实", "死路")
    narrative = ("目标", "需求", "决策", "未决", "下一步")
    while len(_render_sections(bodies)) > max_chars:
        for name in droppable:
            if bodies[name]:
                bodies[name].pop(0)
                break
        else:
            remaining = [name for name in narrative if bodies[name]]
            if not remaining:
                break
            longest = max(remaining, key=lambda name: len("\n".join(bodies[name])))
            body = "\n".join(bodies[longest])
            if len(body) <= 1:
                break
            bodies[longest] = [body[: max(len(body) // 2, 1)]]
    rendered = _render_sections(bodies)
    return rendered if len(rendered) <= max_chars else rendered[:max_chars]


def render_protected_sections(facts: Iterable[str], dead_ends: Iterable[str]) -> str:
    """The never-trimmed part of a summarisation prompt.

    The ledger's facts and dead ends are copied verbatim so the model cannot
    "clean up" a path or a number. They are appended to the prompt outside the
    60k transcript cap (see ``Agent._render_units_text``): a huge tool output
    may be dropped, a decided fact may not.
    """
    blocks: list[str] = []
    fact_lines = _dedupe(facts)
    if fact_lines:
        blocks.append("## 关键事实（逐字，来自工作台状态）")
        blocks.extend(f"- {line}" for line in fact_lines)
    dead_lines = _dedupe(dead_ends)
    if dead_lines:
        blocks.append("## 死路（逐字，来自工作台状态）")
        blocks.extend(f"- {line}" for line in dead_lines)
    return "\n".join(blocks)


def summary_sections_of(text: str | None) -> dict[str, Any] | None:
    """Small public alias kept for callers that only need the parser."""
    return parse_summary(text)


__all__ = [
    "AUTO_COMPACT_DEBOUNCE_SECONDS",
    "COMPACT_MAX_DROPPED_CHARS",
    "COMPACT_MAX_UNITS_PER_CALL",
    "COMPACT_MAX_SYNC_FOLDS",
    "COMPACT_SUMMARY_MAX_CHARS",
    "COMPACT_TARGET_HEADROOM_RATIO",
    "COMPACTION_PROMPT_VERSION",
    "COMPLETED_KEEP",
    "DEFAULT_AUTOCONTEXT",
    "DEFAULT_COMPACT_RETRY_ATTEMPTS",
    "DEFAULT_COMPACT_RETRY_BACKOFF_S",
    "DEFAULT_COMPACT_RETRY_DELAY_S",
    "DEFAULT_COMPACT_TRIGGER_RATIO",
    "DEFAULT_PRE_COMPACT_MAX_FAILURES",
    "ENV_AUTOCOMPACT",
    "ENV_AUTOCONTEXT",
    "ENV_COMPACT_RETRY_ATTEMPTS",
    "ENV_COMPACT_RETRY_BACKOFF_S",
    "ENV_COMPACT_RETRY_DELAY_S",
    "ENV_COMPACT_TRIGGER_RATIO",
    "SKIP_ALREADY_RUNNING",
    "SKIP_DISABLED",
    "SKIP_FAILED",
    "SKIP_REASONS",
    "SKIP_TOO_SMALL",
    "SUMMARY_SECTIONS",
    "SUMMARY_SYSTEM",
    "compact_target_chars",
    "fit_summary",
    "merge_summary",
    "parse_summary",
    "render_protected_sections",
    "resolve_autocompact",
    "resolve_autocontext",
    "resolve_compact_retry_attempts",
    "resolve_compact_retry_backoff_s",
    "resolve_compact_retry_delay_s",
    "resolve_trigger_ratio",
    "summary_sections_of",
]
