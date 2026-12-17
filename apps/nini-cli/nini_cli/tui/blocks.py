"""The shared transcript block model (pure: no rich, no textual, no store).

This is the TUI twin of ``apps/web/src/lib/transcript.ts`` — same entry point,
same rule order, same folding, same keys:

    group(messages, *, events=(), subagents=None, jobs=(), show_system=False,
          has_older=False) -> list[Block]

Design: ``docs/arch-design/design/20261207-nini-transcript-alignment.md``
(v1.2). Three surfaces implement it independently and are kept honest by one
shared fixture set (``packages/nini-protocol/fixtures/transcript/*.json``); see
``apps/nini-cli/tests/test_tui_blocks.py``.

What the model is for: 87% of a real library's assistant messages have no
prose at all — they only carry ``tool`` / ``reasoning`` parts. One row each
(role header + timestamp + token count + card) is the noise the console showed.
Here a stretch of such messages is **one** ``run`` block folded into
``⚙ 12 次工具调用 · 2 失败 · 41s``; the individual cards are the expanded body.

Purity is a hard constraint (§6.3): every input arrives as a parameter, nothing
here reads a store, a clock, or a file. That is what lets the same JSON fixture
assert all three surfaces and what keeps this module importable without Textual.

Two things this module deliberately does **not** do (they are not blocks):

* ``permission`` — live-only overlay (§2.5): no anchor, no history read channel;
* ``approved`` — a live-only marker on the expanded single row in ``render_run``
  (§4); it never enters ``summary``.

A **steer** row (ADR-0007: ``user`` + ``steer_of`` / ``steer_state``) is not a
block either: its chip is the only representation (§4.1), drawn by the widget
layer. It does end a run, though — see ``group()``.

``events`` is accepted for signature parity with the other two surfaces. Like
Web v1 it is **not** read here: markers (steer / checkpoint / break / evicted /
turn-end) still live in each surface's own rendering path, and the projection's
``markers`` field stays empty for the four contract fixtures (none of them
carry a marker event). Keeping the parameter (instead of dropping it) means the
call sites and the fixtures do not have to change when markers land.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final

# --------------------------------------------------------------------- tokens

STATUS_TOKENS: Final[tuple[str, ...]] = (
    "running",
    "failed",
    "denied",
    "approved",
    "done",
    "waiting",
    "pending",
    "inflight",
    "consumed",
    "queued",
    "discarded",
    "interrupted",
    "evicted",
    "subagent_running",
    "background_running",
    "checkpoint",
    "empty_response",
    "asking",
)
"""The closed 18-token vocabulary (§4). Nothing else may be rendered."""

TOKEN_ICONS: Final[dict[str, str]] = {
    "running": "●",
    "failed": "✕",
    "denied": "⊘",
    "approved": "✓",
    "done": "✓",
    "waiting": "◌",
    "pending": "◷",
    "inflight": "↗",
    "consumed": "✎",
    "queued": "⧗",
    "discarded": "↩",
    "interrupted": "⏹",
    "evicted": "⇢",
    "subagent_running": "⇉",
    "background_running": "▣",
    "checkpoint": "↳",
    "empty_response": "∅",
    "asking": "?",
}

TOKEN_INKS: Final[dict[str, str]] = {
    # Semantic colour names, not hex: each surface maps these onto its palette
    # (Web CSS variables / mobile `Palette` / TUI `pal`). Two deliberate
    # collisions, both allowed by §4: `approved` and `done` share `✓` (one sits
    # before the tool name in success-muted, the other in the status slot in
    # faint); `denied` reuses the error ink but never the failure count.
    "running": "brand",
    "failed": "error",
    "denied": "error-muted",
    "approved": "success-muted",
    "done": "faint",
    "waiting": "faint",
    "pending": "warn",
    "inflight": "warn",
    "consumed": "brand",
    "queued": "warn",
    "discarded": "faint",
    "interrupted": "warn",
    "evicted": "faint",
    "subagent_running": "indigo",
    "background_running": "indigo",
    "checkpoint": "dim",
    "empty_response": "warn",
    "asking": "warn",
}

STEER_TOKENS: Final[dict[str, str]] = {
    # §4.1: the wire values are kept verbatim — no sixth word is invented. An
    # unknown value renders the chip without a status token.
    "pending": "pending",
    "inflight": "inflight",
    "consumed": "consumed",
    "queued": "queued",
    "discarded": "discarded",
}


def steer_token(wire_state: str | None) -> str | None:
    """Wire ``steer_state`` → token (``None`` for anything outside the five)."""

    return STEER_TOKENS.get((wire_state or "").strip())


TURN_NOTICES: Final[tuple[str, ...]] = ("empty", "tools_only", "max_iterations")
"""§29.2 ``message.data.notice`` values — one hint line inside the row."""

# ------------------------------------------------------------------ the input


@dataclass(frozen=True)
class Entry:
    """The slice of one message the grouping needs (parts already resolved).

    Callers flatten their own view model into this — the TUI ``MessageData`` +
    ``PartData``, or a fixture's ``messages[]``. Keeping it structural is what
    keeps this module import-free.
    """

    id: str
    role: str
    parts: tuple[Any, ...] = ()
    created_at: str | None = None
    status: str = ""
    #: ``message.data.error`` — a failed turn has no parts at all, so without
    #: this the row would be dropped and the page would show a tool tally with
    #: no outcome (the 2026-12-04 incident: 20 tools, 5m59s, ``http_error``).
    error: str | None = None
    #: ``message.data.notice`` (§29.2).
    notice: str | None = None
    #: ADR-0007: this user row is a **mid-turn delivery** (``data.steer_of`` /
    #: ``data.steer_state``), not a turn of its own. It never gets a row — the
    #: chip is the only representation — but it still **ends the tool run**
    #: before it: the tools above and below sit on either side of a boundary.
    steer: bool = False


def _field(item: Any, name: str, default: Any = None) -> Any:
    if isinstance(item, Mapping):
        return item.get(name, default)
    return getattr(item, name, default)


def _as_str(value: Any) -> str:
    """``str`` or ``''`` — a non-string never becomes ``"None"``."""

    return value if isinstance(value, str) else ""


def part_id(part: Any) -> str:
    """Tolerant id of a part (dict from a fixture, ``PartData`` in the TUI)."""

    value = _field(part, "id", "")
    return value if isinstance(value, str) else str(value or "")


def part_type(part: Any) -> str:
    value = _field(part, "type", "")
    return value if isinstance(value, str) else ""


def part_text(part: Any) -> str:
    value = _field(part, "text", "")
    return value if isinstance(value, str) else ""


def part_status(part: Any) -> str:
    """``part.state.status`` on the wire, ``part.status`` in the TUI model."""

    state = _field(part, "state")
    if isinstance(state, Mapping):
        status = state.get("status")
        if isinstance(status, str):
            return status
    value = _field(part, "status", "")
    if isinstance(value, str) and value:
        return value
    # TUI ``PartData.running`` is True for running/pending/pending_approval.
    if _field(part, "running", False) is True:
        return "running"
    return ""


def part_approved(part: Any) -> bool:
    """True when the wire marked the tool as approved by a human (§4)."""

    state = _field(part, "state")
    if isinstance(state, Mapping):
        return bool(state.get("approved"))
    return bool(_field(part, "approved", False))


def is_renderable_part(part: Any) -> bool:
    """``text``/``reasoning`` need non-whitespace copy; tools and files always.

    The store creates empty text parts before the first delta: drawing them
    would make a message look like it has prose.
    """

    kind = part_type(part)
    if kind in {"text", "reasoning"}:
        return bool(part_text(part).strip())
    return True


def has_body_text(parts: Iterable[Any]) -> bool:
    """True when the message carries prose — the only thing that earns a header."""

    return any(part_type(part) == "text" and bool(part_text(part).strip()) for part in parts)


def entry_from_wire(message: Mapping[str, Any]) -> Entry:
    """Fixture/wire message → :class:`Entry` (the ``toEntry`` of the Web test)."""

    data = message.get("data")
    data = data if isinstance(data, Mapping) else {}
    error = data.get("error")
    notice = data.get("notice")
    status = message.get("status")
    created = message.get("created_at")
    role = str(message.get("role") or "assistant")
    return Entry(
        id=str(message.get("id") or ""),
        role=role,
        parts=tuple(message.get("parts") or ()),
        created_at=created if isinstance(created, str) else None,
        status=status if isinstance(status, str) else "",
        error=error if isinstance(error, str) and error else None,
        # Kept verbatim (like Web): an unknown notice still enters the model,
        # the renderer simply has no copy for it. Filtering here would make the
        # TUI's projection differ from Web's on a newer service.
        notice=notice if isinstance(notice, str) and notice else None,
        # ADR-0007 §5.2: a steer row is `user` + `steer_of`, and a break
        # takeover is `user` + `steer_state` without a `steer_of`.
        steer=role == "user"
        and bool(_as_str(data.get("steer_of")) or _as_str(data.get("steer_state"))),
    )


# ------------------------------------------------------------------ the blocks


@dataclass
class MessageBlock:
    kind: str = field(default="message", init=False)
    key: str = ""
    role: str = "assistant"
    id: str = ""
    notice: str | None = None
    #: ``message.data.error`` on a turn that **did** stream prose: the body stays
    #: (an answer followed by a failure is still an answer) and the failure is a
    #: second line under it. Only a turn with no prose becomes an error block.
    code: str | None = None

    def __post_init__(self) -> None:
        self.key = self.key or self.id


@dataclass
class SystemBlock:
    kind: str = field(default="system", init=False)
    key: str = ""
    role: str = "system"
    id: str = ""

    def __post_init__(self) -> None:
        self.key = self.key or self.id


@dataclass
class ErrorBlock:
    kind: str = field(default="error", init=False)
    key: str = ""
    role: str = "assistant"
    id: str = ""
    code: str | None = None

    def __post_init__(self) -> None:
        self.key = self.key or f"error:{self.id}"


@dataclass
class RunBlock:
    """Consecutive tool-only assistant messages folded into one header row."""

    kind: str = field(default="run", init=False)
    key: str = ""
    role: str = "assistant"
    #: The folded messages, wire order.
    ids: list[str] = field(default_factory=list)
    #: Their parts, wire order. **The only input of ``summary``** (§3.2).
    part_ids: list[str] = field(default_factory=list)
    #: First→last message span in **raw milliseconds**; ``None`` = unknown/zero.
    duration_ms: int | None = None


@dataclass
class SubagentBlock:
    """§33 aggregate, tail-anchored (``[subagent → background]``)."""

    kind: str = field(default="subagent", init=False)
    key: str = "subagents"
    role: str = "system"
    total: int = 0
    running: int = 0
    descendants: int = 0
    children: list[Any] = field(default_factory=list)


@dataclass
class BackgroundBlock:
    """Background shell jobs, tail-anchored after ``subagent``."""

    kind: str = field(default="background", init=False)
    key: str = "bgjobs"
    role: str = "system"
    total: int = 0
    running: int = 0
    jobs: list[Any] = field(default_factory=list)


Block = MessageBlock | SystemBlock | ErrorBlock | RunBlock | SubagentBlock | BackgroundBlock

#: The four kinds a fixture's ``expect.blocks`` may name, in §6.1's spelling.
BLOCK_KINDS: Final[tuple[str, ...]] = (
    "message",
    "run",
    "error",
    "system",
    "subagent",
    "background",
)


# --------------------------------------------------------------------- stamps


def parse_stamp(iso: str | None) -> int | None:
    """``2026-11-20T08:01:16Z`` → epoch ms; ``None`` when missing/unparsable."""

    if not iso:
        return None
    text = str(iso).strip()
    if not text:
        return None
    try:
        from datetime import datetime

        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        from datetime import UTC

        parsed = parsed.replace(tzinfo=UTC)
    return int(parsed.timestamp() * 1000)


# ------------------------------------------------------------------- grouping


def _entry(message: Any) -> Entry:
    if isinstance(message, Entry):
        return message
    if isinstance(message, Mapping):
        return entry_from_wire(message)
    # A TUI ``MessageData`` (parts are ids there, so callers pass Entry instead;
    # anything else is read tolerantly).
    return Entry(
        id=str(_field(message, "id", "")),
        role=str(_field(message, "role", "assistant")),
        parts=tuple(_field(message, "parts", ()) or ()),
        created_at=_field(message, "created_at") or None,
        status=str(_field(message, "status", "") or ""),
        error=_field(message, "error") or None,
        notice=_field(message, "notice") or None,
    )


def group(
    messages: Sequence[Any],
    *,
    events: Sequence[Any] = (),
    subagents: Any = None,
    jobs: Sequence[Any] = (),
    show_system: bool = False,
    has_older: bool = False,
) -> list[Block]:
    """Fold the message list into blocks (identical to Web ``group()``).

    Rule order (§2.3), one pass: ``system → steer → user/streaming → error →
    empty → prose → run``.

    A run only continues while assistant noise is *adjacent*: a user row, a
    visible system row, a prose assistant row or an error ends it. A **hidden**
    system row does not (it is not on the page, so the two halves of a tool loop
    stay one block), and neither does an empty completed message (the Done tail
    of a tool loop). A **steer** row (ADR-0007) ends a run even though it owns no
    row of its own: the tools above it were emitted before the steer landed and
    the tools below it belong to the continuation.

    ``has_older`` is the page boundary the pure function cannot see: without
    it the first "load older" would flip ``run:first`` to ``run:after:<id>`` and
    remount the list, losing the expand state.
    """

    del events  # accepted for signature parity; see the module docstring
    blocks: list[Block] = []
    run_start: int | None = None
    #: The run still open for folding; ``None`` once a row ended it.
    open_run: RunBlock | None = None
    last_non_run_id: str | None = None

    for raw in messages:
        message = _entry(raw)

        if message.role in ("system", "synthetic"):
            # A hidden system row is invisible, so it must not split a run; a
            # visible one is a real boundary. P0-2b `synthetic` rows (a
            # persisted `<system-update>` guide) are chrome too.
            if not show_system or not any(is_renderable_part(p) for p in message.parts):
                continue
            blocks.append(SystemBlock(id=message.id))
            last_non_run_id = message.id
            run_start = None
            open_run = None
            continue

        # ADR-0007: a mid-turn delivery (``data.steer_of`` / ``steer_state``) is
        # not a turn — the chip is its only row. It still ends the run; folding
        # the tools before it with the tools after it would claim one
        # uninterrupted tool loop that never existed.
        if message.role == "user" and message.steer:
            last_non_run_id = message.id
            run_start = None
            open_run = None
            continue

        # A streaming assistant message keeps its own row (caret + live text): the
        # user must see that something is happening before any text lands.
        if message.role == "user" or message.status == "streaming":
            blocks.append(MessageBlock(id=message.id, role=message.role, notice=message.notice))
            last_non_run_id = message.id
            run_start = None
            open_run = None
            continue

        # A failed turn owns its row: a provider error leaves the message with
        # no parts at all, and it also ends the run before it. A turn that
        # **did** stream prose keeps its text (the failure is secondary) and
        # carries the code on the message row instead.
        body_text = has_body_text(message.parts)
        if message.error and not body_text:
            blocks.append(ErrorBlock(id=message.id, role=message.role, code=message.error))
            last_non_run_id = message.id
            run_start = None
            open_run = None
            continue

        parts = [part for part in message.parts if is_renderable_part(part)]
        if not parts:
            continue  # empty message (only empty parts): it occupies no row
        if body_text:
            blocks.append(
                MessageBlock(
                    id=message.id,
                    role=message.role,
                    notice=message.notice,
                    code=message.error or None,
                )
            )
            last_non_run_id = message.id
            run_start = None
            open_run = None
            continue

        if open_run is not None:
            open_run.ids.append(message.id)
            open_run.part_ids.extend(part_id(part) for part in parts)
            end = parse_stamp(message.created_at)
            if run_start is None or end is None:
                open_run.duration_ms = None
                run_start = None
            else:
                open_run.duration_ms = end - run_start if end - run_start > 0 else None
            continue

        run_start = parse_stamp(message.created_at)
        # §8-7: stable anchor — the last non-run row before this run. A
        # prepended page that ends on a non-run row leaves this id unchanged
        # (the block key, and its expand state, survive); only a run that
        # absorbs an older tool-only tail re-anchors once.
        if last_non_run_id is not None:
            key = f"run:after:{last_non_run_id}"
        elif has_older:
            key = "run:before-window"
        else:
            key = "run:first"
        open_run = RunBlock(
            key=key,
            ids=[message.id],
            part_ids=[part_id(part) for part in parts],
            duration_ms=None,
        )
        blocks.append(open_run)

    # Tail blocks, fixed order [subagent → background] (§2.3 / §5.1). They come
    # from persistent queries, never from events, so a cold start still shows
    # them; both are aggregates, so a state flip repaints one row.
    summary = subagents
    total = _count(_field(summary, "total", 0))
    if summary is not None and total > 0:
        running = min(max(_count(_field(summary, "running", 0)), 0), total)
        descendants = max(_count(_field(summary, "descendants", total), total), total)
        children = _field(summary, "children", [])
        blocks.append(
            SubagentBlock(
                total=total,
                running=running,
                descendants=descendants,
                children=list(children) if isinstance(children, (list, tuple)) else [],
            )
        )
    job_list = [job for job in jobs]
    if job_list:
        blocks.append(
            BackgroundBlock(
                total=len(job_list),
                running=sum(1 for job in job_list if _field(job, "status", "") == "running"),
                jobs=job_list,
            )
        )

    return blocks


def _count(value: Any, fallback: int = 0) -> int:
    """Tolerant non-negative int (bools and junk never raise)."""

    if isinstance(value, bool):
        return fallback
    try:
        return max(0, int(value))
    except (TypeError, ValueError):
        return fallback


# -------------------------------------------------------------------- summary


@dataclass(frozen=True)
class RunSummary:
    """Tool tallies of one run (rendered as ``⚙ N 次工具调用 · M 失败 · …``)."""

    calls: int = 0
    #: Tool parts whose status is an error. **Never** counts denials (§9-1).
    failed: int = 0
    #: Tool parts a human or the system refused — not a failure (§4).
    denied: int = 0
    #: Still pending/running (``status ∈ {pending, running}``).
    active: int = 0
    #: Human approvals (``state.approved``); live-only, secondary in the row.
    approved: int = 0


@dataclass(frozen=True)
class SummarySegment:
    """One summary segment: an i18n key plus its ``{n}`` argument (§3.2)."""

    key: str
    n: int


def summarize_run(parts: Iterable[Any]) -> RunSummary:
    """Count tools/errors/denials/in-flight/approvals over the run's parts."""

    calls = failed = denied = active = approved = 0
    for part in parts:
        if part is None or part_type(part) != "tool":
            continue
        calls += 1
        status = part_status(part)
        if status in {"error", "failed", "failure"}:
            failed += 1
        elif status == "denied":
            denied += 1
        # §4: `waiting` is tool.status ∈ {pending, running}; a tool blocked on
        # approval (`pending_approval`, TUI-only) is `asking` — an overlay
        # state, not a run tally. Never borrow one for the other.
        if status in {"pending", "running"}:
            active += 1
        if part_approved(part):
            approved += 1
    return RunSummary(calls=calls, failed=failed, denied=denied, active=active, approved=approved)


def summary_segments(summary: RunSummary) -> list[SummarySegment]:
    """``summarize_run(...)`` → ordered segments, empty ones omitted.

    Order is fixed: ``summary → failed → denied → active``. ``calls == 0``
    (reasoning-only) returns ``[]`` so the row never shows ``⚙ 0``. Approvals
    are **not** a segment: they are live-only (§4), cannot be derived from
    ``part_ids`` on a reload, and the fixture projection must stay deterministic
    — ``render_run`` appends the live tally after the span instead.
    """

    segments: list[SummarySegment] = []
    if summary.calls > 0:
        segments.append(SummarySegment("chat.tools.summary", summary.calls))
    if summary.failed > 0:
        segments.append(SummarySegment("chat.tools.failed", summary.failed))
    if summary.denied > 0:
        segments.append(SummarySegment("chat.tools.denied", summary.denied))
    if summary.active > 0:
        segments.append(SummarySegment("chat.tools.active", summary.active))
    return segments


def summary_key(summary: RunSummary) -> str:
    """Stable selector key (``"12:2:0:1:1"``) so a row only repaints on change."""

    return f"{summary.calls}:{summary.failed}:{summary.denied}:{summary.active}:{summary.approved}"


def parse_summary_key(key: str) -> RunSummary:
    fields = (key.split(":") + ["0", "0", "0", "0", "0"])[:5]
    numbers = [_count(field) for field in fields]
    return RunSummary(*numbers)


def format_tool_duration(ms: int | None) -> str:
    """First→last span: ``41s`` / ``1m 05s``; ``''`` means "do not show".

    A single message (no span) is not ``0s``: an empty string tells the renderer
    to leave the segment out entirely.
    """

    if ms is None or ms <= 0:
        return ""
    if ms < 1000:
        return f"{round(ms)}ms"
    if ms < 10_000:
        return f"{ms / 1000:.1f}s"
    if ms < 60_000:
        return f"{round(ms / 1000)}s"
    if ms < 3_600_000:
        minutes = ms // 60_000
        seconds = round((ms % 60_000) / 1000)
        return f"{minutes}m {seconds:02d}s"
    hours = ms // 3_600_000
    minutes = (ms % 3_600_000) // 60_000
    return f"{hours}h {minutes:02d}m"


__all__ = [
    "BLOCK_KINDS",
    "STATUS_TOKENS",
    "STEER_TOKENS",
    "TOKEN_ICONS",
    "TOKEN_INKS",
    "TURN_NOTICES",
    "BackgroundBlock",
    "Block",
    "Entry",
    "ErrorBlock",
    "MessageBlock",
    "RunBlock",
    "RunSummary",
    "SubagentBlock",
    "SummarySegment",
    "SystemBlock",
    "entry_from_wire",
    "format_tool_duration",
    "group",
    "has_body_text",
    "is_renderable_part",
    "parse_summary_key",
    "part_approved",
    "part_id",
    "part_status",
    "part_text",
    "parse_stamp",
    "part_type",
    "steer_token",
    "summarize_run",
    "summary_key",
    "summary_segments",
]
