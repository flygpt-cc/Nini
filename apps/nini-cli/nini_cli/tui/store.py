"""The TUI reducer: the single place where wire events become UI state.

The dedupe rules are the same ones the web console uses
(``apps/web/src/store/events.ts``), because both clients sit on the same
contract:

1. ``seq`` is monotonic and applied once — a replayed batch (reconnect with
   ``?since=``, duplicated frames, overlapping snapshot) is dropped when
   ``0 < seq <= last_seq``.  ``resync.required`` is honoured *before* that
   check, because the whole point of the event is that the cursor is stale.
   The pointer frames stamped with the live max (``server.heartbeat``, ``ack``,
   ``error``) skip the check *and* never move the cursor, so a caught-up client
   sees ``seq == last_seq`` without losing the frame (see
   :data:`SEQ_SHARED_FRAMES`; ``server.hello`` is ``seq: 0`` and
   ``resync.required`` carries ``latest``, so for those two the exclusion is
   inert — they are listed to keep the set identical across clients).
2. Text accumulates per ``(message_id, part_id)``.  A part id reused by a
   different message never absorbs another message's text.
3. A ``part.updated`` snapshot never shortens text that already streamed in.
4. Snapshots replace a session's transcript wholesale; the cursor only moves
   forward unless the caller explicitly asks for a resync reset.

**Memory is bounded by design.**  A session's transcript is loaded lazily as a
*window*: the newest page when it opens, older pages only when the reader asks
for them.  At most :attr:`~TuiStore.cache_size` sessions keep a transcript (LRU),
and one transcript never exceeds :attr:`~TuiStore.message_limit` messages.  See
``docs/TUI.md`` for the lifecycle diagram.  Two consequences matter here:

* events for a session with no loaded transcript are **ignored** — otherwise a
  busy *other* session would grow this process's memory while the user reads
  one transcript (opening it later re-fetches its page anyway);
* a session whose transcript was evicted is re-snapshotted on the next open,
  never reconstructed from a partial event stream.

No Textual import lives here on purpose: this module is testable headless and
the pump can be reasoned about without a terminal.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from nini_cli import loop_ui
from nini_cli.i18n import error_title, t
from nini_cli.questions import QuestionEntry, answered_nobody, unanswered_resolution_text
from nini_cli.retention import (
    RETENTION_DEFAULT_MONTHS,
    RetentionValue,
    parse_retention,
    retention_cutoff_seconds,
)
from nini_cli.tui.models import (
    TEXT_PART_TYPES,
    Change,
    MessageData,
    PartData,
    PermissionEntry,
    PolicyGroup,
    QueueItem,
    SessionData,
    SteerChip,
    TranscriptWindow,
)
from nini_cli.tui.paths import cwd_label

DEFAULT_PAGE_SIZE = 50
"""Messages per page — the same number the service's snapshot/limit and the
TUI's ``messages?before=`` request use."""

SEQ_SHARED_FRAMES = frozenset(
    {"server.hello", "server.heartbeat", "ack", "error", "resync.required"}
)
"""Frames whose ``seq`` is the *live maximum pointer*, not a durable position.

Contract §4.  The service stamps ``server.heartbeat``, ``ack`` and ``error`` with
``stream.seq`` (``nini_service/ws.py``), so a caught-up client receives them with
``seq == last_seq``.  Deduping them would swallow the frame (a failed turn would
never reach the notice line and the TUI would stay on 「停止」), and advancing the
cursor from one would skip the replay a reconnect just asked for.  Kept in sync
with ``SEQ_SHARED_FRAMES`` in ``@nini/sdk-ts`` and ``SEQ_POINTER_FRAMES`` in
``apps/web/src/store/events.ts``.
"""

DEFAULT_SESSION_LIMIT = 500
"""Hard cap on the messages one session may keep in memory."""

DEFAULT_CACHE_SIZE = 3
"""How many sessions keep a warm transcript (LRU); the rest are re-snapshotted."""

TURN_RUNNING_STATES = frozenset({"thinking", "tool", "generating"})
"""States that mean a turn is live (the status line animates at 10 fps)."""

TURN_FINAL_STATES = frozenset(
    {"completed", "aborted", "error", "max_iterations", "empty", "checkpoint_exhausted"}
)
"""``turn.finished`` reasons (§N95) — each has its own status-line copy.

``checkpoint_exhausted`` (contract §34) is the one that leaves an action behind:
the turn paused at the automatic-continuation cap and Enter sends 「继续」.
"""

SHELL_JOB_HISTORY = 8
"""How many *finished* `!cmd` blocks stay addressable by ``shell_jobs``.

The transcript keeps every block forever (they are ordinary messages); this cap
is only about the side table the store needs to route ``shell.output``. Without
it a long session that runs ``!`` a few hundred times would hold a view — and
its 8k tail — for every one of them. Running jobs are never trimmed.
"""

SHELL_TAIL_CHARS = 8_000
"""How much of a `!cmd` job's output the transcript keeps.

`npm run dev` prints for hours; the daemon already tails its own buffer, and a
TUI that kept everything would be the process that runs out of memory. The
newest characters win — that is the part the user is looking at.
"""

MAX_ITERATIONS_ENV = "NINI_MAX_ITERATIONS"
"""Contract §24: the same variable the daemon uses for one turn's tool budget."""


def env_max_iterations(environ: Mapping[str, str] | None = None) -> int | None:
    """The budget the daemon started from this environment honours, if set.

    A malformed value is ignored (a typo must not silently change the bar into
    something absurd); an unset variable means "unknown", which keeps the
    progress bar indeterminate rather than pretending to know.
    """

    raw = (environ if environ is not None else os.environ).get(MAX_ITERATIONS_ENV)
    if raw is None or not str(raw).strip():
        return None
    try:
        value = int(str(raw).strip())
    except ValueError:
        return None
    return value if value > 0 else None


def _as_dict(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _str(value: Any, default: str = "") -> str:
    return value if isinstance(value, str) else default


def _duration(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    return None


def _seq_or_none(value: Any) -> int | None:
    """A paging cursor: ints only (bool is not a cursor, and a string seq is not trusted)."""

    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    return None


def _tool_name(part: Mapping[str, Any]) -> str:
    """``Part.tool`` is either a name or a full tool object (both spellings ship)."""
    tool = part.get("tool")
    if isinstance(tool, str):
        return tool
    if isinstance(tool, dict):
        return _str(tool.get("name")) or _str(tool.get("tool"))
    return ""


def _tool_input(part: Mapping[str, Any]) -> Any:
    tool = part.get("tool")
    if isinstance(tool, dict) and "input" in tool:
        return tool.get("input")
    state = _as_dict(part.get("state"))
    if "input" in state:
        return state.get("input")
    return None


def shell_header(command: str, *, background: bool, cwd: str | None, root: str | None) -> str:
    """The line above a `!cmd` block: what ran, and **where** it ran.

    The directory is frozen at start (see ``ShellJobView.cwd``), so a session
    switch never relabels a job that keeps running in the old project. The
    label is relative to the project root: ``src/api`` below it, the project
    name on it, the absolute path outside it.
    """

    key = "tui.shell.jobHeader" if background else "tui.shell.header"
    header = t(key, command=command)
    label = cwd_label(cwd, root)
    if label:
        header += t("tui.shell.cwdSuffix", cwd=label)
    return header


@dataclass
class ShellJobView:
    """One background `!cmd` as the transcript renders it.

    The block is a normal local system message whose single text part is
    rewritten on every ``shell.output``. Keeping it in the transcript (rather
    than in a floating panel) means it scrolls, copies and survives a redraw
    like any other line — the same choice `!cmd` made before it could stream.
    """

    job_id: str
    command: str
    message_id: str
    part_id: str
    status: str = "running"
    exit_code: int | None = None
    timed_out: bool = False
    #: The directory this job was started in, captured once at start. A later
    #: session switch must not relabel a running job: the header says where it
    #: actually runs, not where the TUI is looking now.
    cwd: str = ""
    #: The project root ``cwd`` is displayed against (session cwd's ancestor).
    root: str = ""
    #: Newest output only, capped at :data:`SHELL_TAIL_CHARS`.
    tail: str = ""

    @property
    def finished(self) -> bool:
        return self.status != "running"


class TuiStore:
    """Everything the three zones render, plus the event cursor."""

    def __init__(
        self,
        *,
        cache_size: int = DEFAULT_CACHE_SIZE,
        message_limit: int = DEFAULT_SESSION_LIMIT,
        page_size: int = DEFAULT_PAGE_SIZE,
        retention: RetentionValue = RETENTION_DEFAULT_MONTHS,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self.last_seq: int = 0
        self.server: dict = {}
        #: T1110: `/api/info.actor_role` (`host` / `admin` / `member`), kept on
        #: its own field because `server.hello` replaces `self.server`.
        self.actor_role: str | None = None
        self.workspace: str = ""
        self.default_model: str = ""
        self.sessions: dict[str, SessionData] = {}
        self.session_order: list[str] = []
        self.active_session: str | None = None
        #: Session-list paging state (contract §27). ``sessions_cursor`` is the
        #: opaque ``next_before`` of the newest page the app has loaded; the
        #: picker resumes from it so opening the panel never re-fetches page 1.
        self.sessions_has_more: bool = False
        self.sessions_cursor: str | None = None
        self.messages: dict[str, list[str]] = {}
        self.message_by_id: dict[str, MessageData] = {}
        self.parts: dict[str, PartData] = {}
        self.part_order: dict[str, list[str]] = {}
        self.permissions: list[PermissionEntry] = []
        #: Contract §40: decision cards, in arrival order. The first unresolved
        #: one is what the card widget shows; ``questions_enabled`` is the
        #: `/api/info.capabilities` gate — an older daemon never gets one.
        self.questions: list[QuestionEntry] = []
        self.questions_enabled: bool = False
        self.tokens: dict = {"input_tokens": 0, "output_tokens": 0}
        self.turn_started: bool = False
        self._local_seq: int = 0
        #: `!cmd` jobs this client started, by job id (`shell.background`).
        self.shell_jobs: dict[str, ShellJobView] = {}
        # §23: the user message that opened the current turn, per session. It is
        # the stable turn key for folded policy approvals.
        self.turn_key: dict[str, str] = {}
        #: True once ``turn.started`` arrived: `message.completed` then waits for
        #: the authoritative ``turn.finished`` instead of ending the turn itself.
        self._turn_event_seen: bool = False
        #: ``(session, turn key) -> [PolicyGroup]`` — one row per (turn, tool).
        self.policy_by_turn: dict[tuple[str, str], list[PolicyGroup]] = {}
        #: Contract §34: ``message id -> highest continuation attempt``. One
        #: muted line is painted under that message; dropped with the message.
        self.checkpoints: dict[str, int] = {}
        #: Contract §34: ``session -> turn.finished.checkpoints`` for a turn that
        #: ended at the continuation cap (the status line offers 「继续」).
        self.checkpoint_exhausted: dict[str, int] = {}
        #: ``session -> [QueueItem]`` — prompts waiting behind the running turn
        #: (contract §28).  Kept per session; dropped with its transcript.
        self.queues: dict[str, list[QueueItem]] = {}
        #: ADR-0007: ``session -> [SteerChip]`` in acceptance order.  A steer's
        #: wire user message is *not* rendered as a normal turn; its chip is the
        #: one visible representation.  Break messages get a chip too.
        self.steers: dict[str, list[SteerChip]] = {}
        #: ``↑`` took these back locally: a later ``message.updated`` for one of
        #: them must not resurrect a chip the user already pulled out.
        self.steer_retracted: set[str] = set()
        # -- turn status (§N95) -------------------------------------------
        #: ``idle | thinking | tool | generating | completed | aborted |
        #: error | max_iterations | empty``.
        #: 设计 §5：`/loop` 当前会话的运行态（事件增量归并；HTTP 响应整份替换）。
        self.loop_state: dict[str, Any] | None = None
        self.turn_state: str = "idle"
        #: §N98: True between the first ``part.delta`` of a message and that
        #: message's ``message.completed`` (a tool call also ends it).  The status
        #: line reads it to pick ``模型输出中`` over ``回合进行中``.
        self.turn_streaming: bool = False
        #: The message whose text is currently streaming (``""`` = none).
        self.turn_stream_message: str = ""
        self.turn_tool: str = ""
        self.turn_error: str = ""
        self.turn_steps: int = 0
        #: Contract §34: ``"tokens" | "seconds" | ""`` — which hard budget ended
        #: the turn, so the status line can name it instead of blaming the steps.
        self.turn_budget_hit: str = ""
        self.turn_started_at: float | None = None
        self.turn_finished_at: float | None = None
        self.turn_duration_ms: int | None = None
        self.turn_faded: bool = False
        #: Tool rounds one turn gets (contract §24): ``None`` = the daemon never
        #: told us, so the status bar runs its indeterminate sweep instead of
        #: drawing a percentage it cannot back up.
        self.max_iterations: int | None = None
        #: ``provider/model`` → display name from ``providers.json``
        #: (``DeepSeek V4.1 Flash``); filled once by the app, never by the store.
        self.model_display: dict[str, str] = {}
        # -- memory bound -------------------------------------------------
        self.cache_size = max(1, int(cache_size))
        self.message_limit = max(1, int(message_limit))
        self.page_size = max(1, int(page_size))
        #: `local_retention` from `~/.nini/config.toml`: a transcript untouched
        #: for longer than this (30-day months) is dropped on the next cache
        #: touch. `"permanent"` turns the age rule off; `cache_size` /
        #: `message_limit` (the in-memory size bound) still apply, exactly as the
        #: package keeps `maxBytes` under a permanent retention.
        parsed = parse_retention(retention)
        self.retention: RetentionValue = (
            parsed.value if parsed.ok and parsed.fallback is None else RETENTION_DEFAULT_MONTHS
        )
        #: Injectable for tests; monotonic so a wall-clock jump cannot expire a
        #: transcript that is still in use.
        self._clock: Callable[[], float] = clock or time.monotonic
        #: ``session -> last cache touch`` (monotonic seconds), pruned on drop.
        self._touched_at: dict[str, float] = {}
        #: ``session -> window`` for every session whose transcript is in memory.
        self.windows: dict[str, TranscriptWindow] = {}
        #: Most-recently-opened first; ``cache_size`` entries at most.
        self.cache_order: list[str] = []
        #: Chrome lines produced before any transcript is open (config warnings,
        #: connection errors): the welcome pane shows them, and the first session
        #: opened carries them into its transcript.
        self.pending_notices: list[str] = []

    # ------------------------------------------------------------------ lookup
    @property
    def active(self) -> SessionData | None:
        if self.active_session is None:
            return None
        return self.sessions.get(self.active_session)

    def active_messages(self) -> list[MessageData]:
        if self.active_session is None:
            return []
        return [
            self.message_by_id[mid]
            for mid in self.messages.get(self.active_session, [])
            if mid in self.message_by_id
        ]

    def parts_of(self, message: MessageData) -> list[PartData]:
        return [self.parts[pid] for pid in message.parts if pid in self.parts]

    # ------------------------------------------------------------- windows
    def window(self, session_id: str | None = None) -> TranscriptWindow | None:
        sid = session_id or self.active_session
        if sid is None:
            return None
        return self.windows.get(sid)

    def has_transcript(self, session_id: str) -> bool:
        return session_id in self.windows

    def has_more_older(self, session_id: str | None = None) -> bool:
        window = self.window(session_id)
        return bool(window and window.has_more and not window.capped)

    def loaded_count(self, session_id: str | None = None) -> int:
        """History messages in memory (CLI-local system lines are not history)."""

        sid = session_id or self.active_session
        if sid is None:
            return 0
        return sum(1 for mid in self.messages.get(sid, []) if not mid.startswith("local_"))

    def _touch_cache(self, session_id: str) -> list[str]:
        """Mark ``session_id`` as most-recently-used; returns the evicted ids."""

        now = self._clock()
        self._touched_at[session_id] = now
        evicted: list[str] = self._expire(now)
        if session_id in self.cache_order:
            self.cache_order.remove(session_id)
        self.cache_order.insert(0, session_id)
        while len(self.cache_order) > self.cache_size:
            sid = self.cache_order.pop()
            self._drop_transcript(sid)
            evicted.append(sid)
        return evicted

    def purge_expired(self) -> list[str]:
        """Drop transcripts untouched past ``local_retention``; returns their ids.

        The TUI keeps transcripts **in memory only** (the daemon owns the stored
        bodies), so there is no scheduled disk purge here: the value is applied
        on the next cache touch — opening or activating a session. `permanent`
        makes this a no-op, exactly like the package's age cutoff.
        """

        return self._expire(self._clock())

    def _expire(self, now: float) -> list[str]:
        """Age half of the cache bound (``cache_size`` is the size half)."""

        cutoff = retention_cutoff_seconds(self.retention, now)
        if cutoff is None:
            return []
        expired = [sid for sid, touched in self._touched_at.items() if touched < cutoff]
        for sid in expired:
            if sid in self.cache_order:
                self.cache_order.remove(sid)
            self._drop_transcript(sid)
        return expired

    def _drop_transcript(self, session_id: str) -> None:
        """Release one session's messages/parts (the session row stays)."""

        self._touched_at.pop(session_id, None)
        for mid in self.messages.pop(session_id, []):
            self._drop_message(mid)
        self.messages.pop(session_id, None)
        self.windows.pop(session_id, None)
        self.queues.pop(session_id, None)
        for chip in self.steers.pop(session_id, []):
            self.steer_retracted.discard(chip.message_id)
        for key in [item for item in self.policy_by_turn if item[0] == session_id]:
            self.policy_by_turn.pop(key, None)
        self.turn_key.pop(session_id, None)
        if self.active_session == session_id:
            self.active_session = None

    def _drop_message(self, message_id: str) -> None:
        message = self.message_by_id.pop(message_id, None)
        if message is not None:
            for pid in message.parts:
                self.parts.pop(pid, None)
        self.part_order.pop(message_id, None)
        self.checkpoints.pop(message_id, None)

    def cached_sessions(self) -> list[str]:
        """Sessions holding a transcript right now (most recent first)."""

        return list(self.cache_order)

    def activate(self, session_id: str) -> None:
        """Point the transcript at a cached session without re-fetching it."""

        self.active_session = session_id
        self._touch_cache(session_id)

    def _trim_to_limit(self, session_id: str) -> int:
        """Drop oldest pages until the transcript fits ``message_limit``.

        Returns how many messages were released. The caller turns a non-zero
        return into a visible notice; this method stays a pure bookkeeping step.
        """

        order = self.messages.get(session_id, [])
        window = self.windows.get(session_id)
        dropped = 0
        while len(order) > self.message_limit:
            overflow = len(order) - self.message_limit
            take = min(self.page_size, overflow)
            for mid in order[:take]:
                self._drop_message(mid)
            del order[:take]
            dropped += take
        if dropped and window is not None:
            window.dropped += dropped
            if window.oldest_seq is not None:
                # The released messages are the oldest ones, so the cursor for
                # "load earlier" moves forward with them.
                window.oldest_seq += dropped
        return dropped

    def stats(self, session_id: str | None = None) -> tuple[int, int | None, bool]:
        """``(loaded, total, has_more)`` for the status line; ``total`` may be None.

        ``total`` is exact when the page carried a cursor: ``oldest_seq`` is the
        1-based ordinal of the page's first item inside the service window, so the
        session (as the service can serve it) holds ``loaded + oldest_seq - 1``
        messages. A payload without a cursor (an unpaged snapshot from an older
        service) leaves the total unknown and the footer says ``N+``.
        """

        window = self.window(session_id)
        loaded = self.loaded_count(session_id)
        if window is None:
            return loaded, None, False
        total = window.total
        if window.oldest_seq is not None:
            total = loaded + window.oldest_seq - 1
        return loaded, total, window.has_more and not window.capped

    def policy_groups(self, session: str, turn: str) -> list[PolicyGroup]:
        """Folded policy approvals for one turn (insertion order = tool order)."""

        return self.policy_by_turn.get((session, turn), [])

    def policy_turns(self, session: str) -> list[str]:
        return [turn for (sid, turn) in self.policy_by_turn if sid == session]

    # ------------------------------------------------------------------ queue
    def queue_items(self, session_id: str | None = None) -> list[QueueItem]:
        """Prompts waiting for ``session_id`` (arrival / position order)."""

        sid = session_id or self.active_session
        if sid is None:
            return []
        return list(self.queues.get(sid, []))

    def queue_count(self, session_id: str | None = None) -> int:
        return len(self.queue_items(session_id))

    def set_queue(self, session_id: str, items: Iterable[Mapping[str, Any]]) -> Change:
        """Replace one session's queue from ``GET /sessions/{id}/queue``."""

        parsed = [self._parse_queue_item(item) for item in items]
        parsed = [item for item in parsed if item is not None]
        parsed.sort(key=lambda item: (item.position, item.created_at))
        if any(item.position <= 0 for item in parsed):
            # A payload without positions is already in execution order.
            self._renumber(parsed)
        previous = self.queues.get(session_id, [])
        if self._same_queue(previous, parsed):
            return Change()
        if parsed:
            self.queues[session_id] = parsed
        else:
            self.queues.pop(session_id, None)
        return Change(queue_changed=True)

    def enqueue(self, session_id: str, raw: Mapping[str, Any]) -> Change:
        """Insert/replace one ``prompt.queued`` item (idempotent by queue_id)."""

        item = self._parse_queue_item(raw)
        if item is None or not session_id:
            return Change()
        waiting = self.queues.setdefault(session_id, [])
        index = next(
            (i for i, existing in enumerate(waiting) if existing.queue_id == item.queue_id),
            None,
        )
        if index is not None:
            waiting.pop(index)
        # `position` is the *insertion* slot (1-based): a `priority` receipt
        # arrives with position 1 while the existing rows still say 1..n, so
        # inserting at the slot (and renumbering) is what puts it at the head.
        target = min(max(0, (item.position or len(waiting) + 1) - 1), len(waiting))
        waiting.insert(target, item)
        self._renumber(waiting)
        return Change(queue_changed=True)

    def dequeue(self, session_id: str | None, queue_id: str) -> Change:
        """Remove one item after ``prompt.dequeued`` (the message arrives separately)."""

        sid = session_id or self.active_session
        if sid is None or not queue_id:
            return Change()
        waiting = self.queues.get(sid)
        if not waiting:
            return Change()
        remaining = [item for item in waiting if item.queue_id != queue_id]
        if len(remaining) == len(waiting):
            return Change()
        if remaining:
            self.queues[sid] = remaining
        else:
            self.queues.pop(sid, None)
        return Change(queue_changed=True)

    def clear_queue(
        self, session_id: str | None = None, queue_ids: Iterable[str] | None = None
    ) -> Change:
        """Drop the whole queue, or only the ids named by ``queue.cleared``."""

        sid = session_id or self.active_session
        if sid is None or sid not in self.queues:
            return Change()
        drop = {str(value) for value in queue_ids} if queue_ids is not None else None
        waiting = self.queues[sid]
        if drop is None:
            del self.queues[sid]
            return Change(queue_changed=True)
        remaining = [item for item in waiting if item.queue_id not in drop]
        if len(remaining) == len(waiting):
            return Change()
        if remaining:
            self.queues[sid] = remaining
        else:
            self.queues.pop(sid, None)
        return Change(queue_changed=True)

    def promote_queue_item(self, session_id: str | None, queue_id: str) -> Change:
        """Move one item to the head (optimistic; the service is authoritative)."""

        sid = session_id or self.active_session
        if sid is None or not queue_id:
            return Change()
        waiting = self.queues.get(sid)
        if not waiting:
            return Change()
        index = next((i for i, item in enumerate(waiting) if item.queue_id == queue_id), None)
        if index is None or index == 0:
            return Change()
        item = waiting.pop(index)
        waiting.insert(0, item)
        self._renumber(waiting)
        return Change(queue_changed=True)

    def reorder_queue(self, session_id: str | None, raw: Mapping[str, Any]) -> Change:
        """Apply a ``queue.reordered`` payload (tolerant of its spelling).

        Accepted shapes, most specific first:

        * ``{items: [...]}`` — a full authoritative list (same as GET);
        * ``{queue_ids: [...]}`` — the ids in execution order;
        * ``{queue_id, position}`` — one item moved (1-based position).
        """

        sid = session_id or self.active_session
        if sid is None:
            return Change()
        items = raw.get("items")
        if isinstance(items, list):
            return self.set_queue(sid, items)
        waiting = self.queues.get(sid)
        if not waiting:
            return Change()
        ids = raw.get("queue_ids") or raw.get("order")
        if isinstance(ids, list):
            by_id = {item.queue_id: item for item in waiting}
            ordered = [by_id.pop(str(qid)) for qid in ids if str(qid) in by_id]
            ordered.extend(by_id.values())
            self.queues[sid] = ordered
            self._renumber(ordered)
            return Change(queue_changed=True)
        queue_id = _str(raw.get("queue_id"))
        position = _seq_or_none(raw.get("position"))
        if queue_id and position:
            index = next((i for i, item in enumerate(waiting) if item.queue_id == queue_id), None)
            if index is None:
                return Change()
            target = min(max(0, position - 1), len(waiting) - 1)
            item = waiting.pop(index)
            waiting.insert(target, item)
            self._renumber(waiting)
            return Change(queue_changed=True)
        # Unparseable reorder: still repaint (and let the caller re-fetch).
        return Change(queue_changed=True)

    @staticmethod
    def _renumber(items: list[QueueItem]) -> None:
        for index, item in enumerate(items):
            item.position = index + 1

    @staticmethod
    def _parse_queue_item(raw: Any) -> QueueItem | None:
        if not isinstance(raw, Mapping):
            return None
        queue_id = _str(raw.get("queue_id"))
        if not queue_id:
            return None
        attachments = raw.get("attachments")
        return QueueItem(
            queue_id=queue_id,
            position=_seq_or_none(raw.get("position")) or 0,
            text=_str(raw.get("text")),
            attachments=list(attachments) if isinstance(attachments, list) else [],
            created_at=_str(raw.get("created_at")),
        )

    @staticmethod
    def _same_queue(left: list[QueueItem], right: list[QueueItem]) -> bool:
        if len(left) != len(right):
            return False
        return all(
            a.queue_id == b.queue_id and a.position == b.position and a.text == b.text
            for a, b in zip(left, right, strict=False)
        )

    # ------------------------------------------------------------------ steers
    def steer_chips(self, session_id: str | None = None) -> list[SteerChip]:
        """Visible mid-turn delivery chips for one session, acceptance order."""

        sid = session_id or self.active_session
        if sid is None:
            return []
        return list(self.steers.get(sid, []))

    def has_pending_steer(self, session_id: str | None = None) -> bool:
        return any(chip.pending_visible for chip in self.steer_chips(session_id))

    def _find_chip(self, message_id: str) -> tuple[str, SteerChip] | None:
        if not message_id:
            return None
        for sid, chips in self.steers.items():
            for chip in chips:
                if chip.message_id == message_id:
                    return sid, chip
        return None

    def add_steer(
        self,
        session_id: str,
        message_id: str,
        text: str = "",
        *,
        state: str = "pending",
        origin: str = "steer",
        turn_id: str = "",
        step: int | None = None,
        position: int | None = None,
    ) -> Change:
        """Add (or merge) one chip after a ``delivery:"steer"`` / break response."""

        if not session_id or not message_id or message_id in self.steer_retracted:
            return Change()
        chips = self.steers.setdefault(session_id, [])
        found = next((chip for chip in chips if chip.message_id == message_id), None)
        if found is None:
            chips.append(
                SteerChip(
                    message_id=message_id,
                    text=text,
                    state=state,
                    origin=origin,
                    turn_id=turn_id,
                    step=step,
                    position=position,
                )
            )
            return Change(structural=True, steer_changed=True)
        changed = False
        if text and not found.text:
            found.text = text
            changed = True
        if state and found.state != state:
            found.state = state
            changed = True
        if step is not None and found.step != step:
            found.step = step
            changed = True
        if position is not None and found.position != position:
            found.position = position
            changed = True
        return Change(steer_changed=changed)

    def update_steer(self, message_id: str, **fields: Any) -> Change:
        """Patch one chip in place by ``message_id`` (event-driven transitions)."""

        if not message_id or message_id in self.steer_retracted:
            return Change()
        located = self._find_chip(message_id)
        if located is None:
            return Change()
        _, chip = located
        changed = False
        for key, value in fields.items():
            if not hasattr(chip, key):
                continue
            if value is None:
                continue
            if getattr(chip, key) != value:
                setattr(chip, key, value)
                changed = True
        return Change(steer_changed=changed)

    def latest_pending_steer(self, session_id: str | None = None) -> SteerChip | None:
        """The most recent still-pending steer (what ``↑`` takes back)."""

        for chip in reversed(self.steer_chips(session_id)):
            if chip.retractable:
                return chip
        return None

    def retract_steer(self, message_id: str) -> str:
        """Take one pending steer out of the chip list; return its body text.

        Local-only: ADR-0007's contract has no client retract verb for stage 3,
        so this drops the chip the user is editing (a later ``message.updated``
        cannot resurrect it via :attr:`steer_retracted`).
        """

        located = self._find_chip(message_id)
        if located is None:
            return ""
        sid, chip = located
        chips = self.steers.get(sid, [])
        self.steers[sid] = [item for item in chips if item.message_id != message_id]
        if not self.steers[sid]:
            self.steers.pop(sid, None)
        self.steer_retracted.add(message_id)
        return chip.text

    def is_steer_message(self, message: MessageData) -> bool:
        """A user message that carries ADR-0007 ``steer_of`` / ``steer_state``."""

        if message.role != "user":
            return False
        data = message.data or {}
        return bool(data.get("steer_of") or data.get("steer_state"))

    def _upsert_steer_message(self, message: MessageData, raw: Mapping[str, Any]) -> Change:
        """Create/refresh a chip from a steer message (snapshot or live event)."""

        if not self.is_steer_message(message) or message.id in self.steer_retracted:
            return Change()
        data = message.data or {}
        text = "".join(part.text for part in self.parts_of(message))
        if not text:
            value = raw.get("text")
            text = value if isinstance(value, str) else ""
        return self.add_steer(
            message.session,
            message.id,
            text,
            state=_str(data.get("steer_state")) or "pending",
            turn_id=_str(data.get("steer_of")),
            step=_seq_or_none(data.get("step")),
        )

    def pending_permission(self) -> PermissionEntry | None:
        for entry in self.permissions:
            if not entry.decision:
                return entry
        return None

    # -------------------------------------------------------------- questions
    def pending_questions(self) -> list[QuestionEntry]:
        """Every unresolved card, oldest first (arrival order = queue order)."""

        return [entry for entry in self.questions if not entry.resolved]

    def pending_question(self) -> QuestionEntry | None:
        """The card to show now — §7: the earliest pending one first."""

        pending = self.pending_questions()
        return pending[0] if pending else None

    def pending_question_position(self) -> tuple[int, int]:
        """``(index, total)`` for the title's ``(2/2)`` counter.

        The rank is the arrival order of the *batch*: answering the first of two
        leaves the second showing ``2/2`` (it is still the last of that batch),
        not ``1/1``.
        """

        pending = self.pending_questions()
        if not pending:
            return (0, 0)
        total = max(entry.queued for entry in pending)
        return (pending[0].queued - 1, total)

    def resolve_question(
        self,
        request_id: str,
        answers: list[list[str]],
        *,
        by: str = "cli",
        reason: str | None = None,
    ) -> bool:
        """Mark one card answered locally (server truth still comes from events)."""

        entry = next((item for item in self.questions if item.id == request_id), None)
        if entry is None or entry.resolved:
            return False
        entry.answers = [list(item) for item in answers]
        entry.by = by
        entry.reason = reason
        self._trim_questions()
        return True

    def model_name(self) -> str:
        session = self.active
        if session is not None and session.model:
            return session.model
        return self.default_model or "default"

    def model_label(self) -> tuple[str, str]:
        """``(model, provider)`` for the status line's ``Build · …`` tag.

        A session model is a ``provider/model`` ref; the friendly name comes from
        ``providers.json`` when it has one (``DeepSeek V4.1 Flash``), otherwise
        the ref's own id is shown.  ``provider`` may be empty — the tag then
        prints just the model rather than inventing a provider.
        """

        ref = self.model_name()
        provider = ""
        model = ref
        if "/" in ref:
            head, _, tail = ref.partition("/")
            if head and tail:
                provider, model = head, tail
        advertised = _str(self.server.get("provider_id"))
        if advertised and not provider:
            provider = advertised
        display = self.model_display.get(ref) or self.model_display.get(model)
        return display or model, provider

    def set_max_iterations(self, value: Any) -> bool:
        """Record the daemon's tool-round budget (contract §24) when it says it.

        ``None`` / junk leaves the current value alone: unknown must stay unknown
        so the progress bar keeps sweeping instead of inventing a percentage.
        """

        if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
            return False
        if self.max_iterations == value:
            return False
        self.max_iterations = int(value)
        return True

    @property
    def turn_running(self) -> bool:
        if self.turn_started:
            return True
        session = self.active
        return bool(session and session.status == "running")

    # ------------------------------------------------------------ turn status
    def turn_elapsed_ms(self) -> int | None:
        """Milliseconds since the turn started (frozen at the final duration)."""

        if self.turn_started_at is None:
            return None
        if self.turn_finished_at is not None and self.turn_duration_ms is not None:
            return max(0, int(self.turn_duration_ms))
        end = self.turn_finished_at if self.turn_finished_at is not None else time.monotonic()
        return max(0, int((end - self.turn_started_at) * 1000))

    def turn_is_running(self) -> bool:
        return self.turn_state in TURN_RUNNING_STATES

    def turn_is_streaming(self) -> bool:
        """§N98: a message of the live turn is producing text right now."""

        return self.turn_streaming and self.turn_is_running()

    def turn_phase(self) -> str:
        """``"streaming" | "running" | ""`` — the coarse state of the status line.

        The two live states are mutually exclusive by construction: streaming
        wins when a message is producing text, running is the rest of the turn.
        """

        if self.turn_is_streaming():
            return "streaming"
        if self.turn_is_running():
            return "running"
        return ""

    def _mark_streaming(self, message_id: str) -> None:
        if not self.turn_is_running():
            return
        self.turn_streaming = True
        self.turn_stream_message = message_id

    def _clear_streaming(self, message_id: str = "") -> None:
        """Stop ``streaming``; a message id only clears its own stream."""

        if message_id and self.turn_stream_message and message_id != self.turn_stream_message:
            return
        self.turn_streaming = False
        self.turn_stream_message = ""

    def running_tool_messages(self) -> set[str]:
        """Message ids holding a running tool card (repaint targets for the tick)."""

        return {
            part.message_id
            for part in self.parts.values()
            if part.type == "tool" and part.running and part.message_id
        }

    def reset_turn(self) -> Change:
        """Forget the previous turn (session switch / fresh transcript)."""

        changed = (
            self.turn_state != "idle"
            or self.turn_started_at is not None
            or self.turn_finished_at is not None
        )
        self.turn_state = "idle"
        self.turn_streaming = False
        self.turn_stream_message = ""
        self.turn_tool = ""
        self.turn_error = ""
        self.turn_steps = 0
        self.turn_started_at = None
        self.turn_finished_at = None
        self.turn_duration_ms = None
        self.turn_faded = False
        self._turn_event_seen = False
        return Change(turn_changed=changed)

    def begin_turn(self) -> Change:
        """A turn is starting: the status line goes to ``⠋ 回合进行中`` and ticks."""

        self.turn_state = "thinking"
        self.turn_streaming = False
        self.turn_stream_message = ""
        self.turn_tool = ""
        self.turn_error = ""
        self.turn_steps = 0
        self.turn_budget_hit = ""
        self.turn_started_at = time.monotonic()
        self.turn_finished_at = None
        self.turn_duration_ms = None
        self.turn_faded = False
        # Contract §34: a new turn (or the user's 「继续」) resolves the pause.
        if self.active_session is not None:
            self.checkpoint_exhausted.pop(self.active_session, None)
        return Change(turn_changed=True)

    # ------------------------------------------------------ checkpoints §34
    def checkpoint_count(self, message_id: str) -> int:
        """How many times this message was auto-continued (`0` → no marker)."""

        return max(0, int(self.checkpoints.get(message_id, 0)))

    def note_checkpoint(self, message_id: str, attempt: Any) -> bool:
        """Record one ``turn.checkpoint``; returns True when the marker changed.

        Attempts are 1-based and monotonic inside a turn, so a replayed frame
        (``since=`` reconnect) or an out-of-order duplicate never lowers the
        number the transcript shows.
        """

        value = _seq_or_none(attempt)
        if not message_id or value is None or value < 1:
            return False
        if value <= self.checkpoint_count(message_id):
            return False
        self.checkpoints[message_id] = value
        return True

    def checkpoint_exhausted_count(self) -> int:
        """``turn.finished.checkpoints`` of the active session, ``0`` if none."""

        if self.active_session is None:
            return 0
        return max(0, int(self.checkpoint_exhausted.get(self.active_session, 0)))

    def is_checkpoint_exhausted(self) -> bool:
        """True while the active session's last turn stopped at the cap."""

        return self.checkpoint_exhausted_count() > 0

    def finish_turn(
        self,
        reason: str,
        *,
        duration_ms: int | None = None,
        steps: int | None = None,
        error: str = "",
        budget_hit: str = "",
    ) -> Change:
        """A turn ended (``turn.finished`` or a local/fallback inference)."""

        state = reason if reason in TURN_FINAL_STATES else "completed"
        now = time.monotonic()
        elapsed = (
            max(0, int((now - self.turn_started_at) * 1000))
            if self.turn_started_at is not None
            else None
        )
        if isinstance(steps, int) and not isinstance(steps, bool):
            self.turn_steps = max(0, steps)
        self.turn_state = state
        self.turn_streaming = False
        self.turn_stream_message = ""
        self.turn_error = error
        # Contract §34: only an optional, additive field — an older service sends
        # nothing and the status line falls back to the step wording.
        self.turn_budget_hit = budget_hit if budget_hit in {"tokens", "seconds"} else ""
        self.turn_finished_at = now
        self.turn_duration_ms = (
            max(0, int(duration_ms))
            if isinstance(duration_ms, int) and not isinstance(duration_ms, bool)
            else elapsed
        )
        self.turn_faded = False
        return Change(turn_changed=True)

    def mark_turn_faded(self) -> Change:
        """30 s after the turn ended the line turns dim (one-shot timer)."""

        if self.turn_faded:
            return Change()
        self.turn_faded = True
        return Change(turn_changed=True)

    # ---------------------------------------------------------------- sessions
    def set_sessions(self, raw: Iterable[Mapping[str, Any]]) -> Change:
        parsed = [self._parse_session(item) for item in raw]
        self.sessions = {item.id: item for item in parsed}
        self.session_order = [item.id for item in parsed]
        self._sort_sessions()
        # Sessions are listed, not loaded: no transcript is created here, which
        # is what keeps startup at two requests and O(list) memory.
        for sid in list(self.windows):
            if sid not in self.sessions:
                self._drop_transcript(sid)
                if sid in self.cache_order:
                    self.cache_order.remove(sid)
        return Change(sessions_changed=True)

    def upsert_session(self, raw: Mapping[str, Any]) -> Change:
        session = self._parse_session(raw)
        if not session.id:
            return Change()
        existed = session.id in self.sessions
        if not existed:
            self.session_order.append(session.id)
        self.sessions[session.id] = session
        self._sort_sessions()
        return Change(sessions_changed=True)

    def remove_session(self, session_id: str) -> Change:
        self.sessions.pop(session_id, None)
        if session_id in self.session_order:
            self.session_order.remove(session_id)
        self._drop_transcript(session_id)
        if session_id in self.cache_order:
            self.cache_order.remove(session_id)
        # With no session selected the transcript shows the welcome state: the
        # app opens one only when the user asks (Enter / click / palette).
        return Change(structural=True, sessions_changed=True)

    def _parse_session(self, raw: Mapping[str, Any]) -> SessionData:
        return SessionData.from_wire(raw)

    def _sort_sessions(self) -> None:
        """Pinned first (``pinned_at`` desc), then newest ``updated_at`` first.

        Same order Web and mobile render (contract §32): a pin lifts a session
        out of the timeline without touching ``updated_at``, so the two keys are
        independent. ISO-8601 UTC strings sort lexicographically; ``id`` breaks
        timestamp ties so paging never skips or repeats a row.
        """

        def key(session_id: str) -> tuple[int, str, str, str]:
            session = self.sessions.get(session_id)
            if session is None:
                return (0, "", "", session_id)
            if session.pinned:
                return (1, session.pinned_at or "", session.updated_at, session.id)
            return (0, "", session.updated_at, session.id)

        self.session_order.sort(key=key, reverse=True)

    # ---------------------------------------------------------------- snapshot
    def load_snapshot(
        self,
        payload: Mapping[str, Any],
        *,
        session_id: str | None = None,
        reset_cursor: bool = False,
    ) -> Change:
        """Replace one session's transcript with one page of ``/snapshot``.

        ``limit`` on the request means the payload is the *newest* page:
        ``has_more`` / ``oldest_seq`` say whether anything older exists.  The
        service omits them on a non-paged snapshot (older services, the SDK's
        plain ``snapshot()``), which reads as "this is the whole transcript".
        """

        session_raw = payload.get("session")
        session = (
            self._parse_session(_as_dict(session_raw)) if isinstance(session_raw, dict) else None
        )
        sid = (session.id if session and session.id else session_id) or self.active_session
        if not sid:
            return Change()

        # Drop the old transcript of this session (parts included). Folded policy
        # approvals were derived from events, so they go with the old transcript.
        for key in [item for item in self.policy_by_turn if item[0] == sid]:
            self.policy_by_turn.pop(key, None)
        for mid in self.messages.get(sid, []):
            self._drop_message(mid)
        self.messages[sid] = []
        self.turn_key.pop(sid, None)

        window = TranscriptWindow(
            oldest_seq=_seq_or_none(payload.get("oldest_seq")),
            has_more=bool(payload.get("has_more")),
            total=_seq_or_none(payload.get("total")),
        )
        self.windows[sid] = window

        if session is not None and session.id:
            if session.id not in self.sessions:
                self.session_order.append(session.id)
            self.sessions[session.id] = session
            self._sort_sessions()

        order = self.messages[sid]
        for raw_message in payload.get("messages") or []:
            message = self._ingest_block(raw_message, sid)
            if message is not None:
                order.append(message.id)

        # Chrome produced while nothing was open (config warnings) belongs to the
        # transcript the reader just opened.
        pending, self.pending_notices = self.pending_notices, []
        for line in pending:
            self.add_system_message(line, sid)

        # A non-paged snapshot (no has_more field) that overflows the cap keeps
        # its newest messages and cannot page further — say so instead of
        # pretending a cursor exists.
        dropped = self._trim_to_limit(sid)
        notices: list[str] = []
        if dropped:
            notices.append(t("tui.history.capped", limit=self.message_limit))
        if dropped and not payload.get("has_more") and window.oldest_seq is None:
            window.capped = True
            window.has_more = False

        self._touch_cache(sid)

        last_seq = payload.get("last_seq")
        if isinstance(last_seq, int) and not isinstance(last_seq, bool):
            self.last_seq = last_seq if reset_cursor else max(self.last_seq, last_seq)
        return Change(structural=True, sessions_changed=session is not None, notices=notices)

    def prepend_page(
        self,
        payload: Mapping[str, Any],
        *,
        session_id: str | None = None,
    ) -> Change:
        """Put one older page (``messages?before=``) in front of the transcript.

        The page is *older* than everything loaded, so the cursor moves to the
        page's own ``oldest_seq``; ``has_more`` comes straight from the service.
        Overflow is bounded by :attr:`message_limit`: the oldest page is released
        and the window stops paging (``capped``), so a scroll at the cap can
        never turn into a request loop.
        """

        sid = session_id or self.active_session
        if not sid:
            return Change()
        window = self.windows.get(sid)
        if window is None:
            return Change()

        items = payload.get("items")
        raws: list[Mapping[str, Any]] = (
            [item for item in items if isinstance(item, Mapping)] if isinstance(items, list) else []
        )
        order = self.messages.setdefault(sid, [])
        fresh: list[str] = []
        for raw_message in raws:
            message = self._ingest_block(raw_message, sid)
            if message is None or message.id in order or message.id in fresh:
                continue
            fresh.append(message.id)
        if fresh:
            order[:0] = fresh
            self._invalidate_earlier_policy(sid, fresh)

        cursor = _seq_or_none(payload.get("oldest_seq"))
        if cursor is not None:
            window.oldest_seq = cursor
        window.has_more = bool(payload.get("has_more"))
        if payload.get("total") is not None:
            window.total = _seq_or_none(payload.get("total"))

        dropped = self._trim_to_limit(sid)
        if dropped:
            # Nothing older can be kept at the cap: stop paging rather than
            # re-requesting a page that would immediately be released.
            window.capped = True
        return Change(
            structural=bool(fresh),
            sessions_changed=False,
            notices=[t("tui.history.capped", limit=self.message_limit)] if dropped else [],
        )

    def _invalidate_earlier_policy(self, sid: str, fresh: list[str]) -> None:
        """Freshly loaded turns own no folded policy rows (those live in events)."""

        for key in [item for item in self.policy_by_turn if item[0] == sid]:
            self.policy_by_turn.pop(key, None)

    # ------------------------------------------------------------------ events
    def apply(self, events: Iterable[Mapping[str, Any]]) -> Change:
        change = Change()
        for event in events:
            change.merge(self.apply_event(event))
            if change.resync:
                break
        return change

    def apply_event(self, event: Mapping[str, Any]) -> Change:
        if not isinstance(event, Mapping):
            return Change()
        kind = _str(event.get("type"))
        data = _as_dict(event.get("data"))
        session_id = _str(event.get("session")) or None

        if kind == "resync.required":
            return Change(resync=True)

        seq = event.get("seq")
        shared = kind in SEQ_SHARED_FRAMES
        if (
            not shared
            and isinstance(seq, int)
            and not isinstance(seq, bool)
            and 0 < seq <= self.last_seq
        ):
            return Change()
        if kind.startswith("loop."):
            self.loop_state = loop_ui.apply_event(self.loop_state, kind, data)
        change = self._dispatch(kind, data, session_id, ts=_str(event.get("ts")))
        if not shared and isinstance(seq, int) and not isinstance(seq, bool):
            self.last_seq = max(self.last_seq, seq)
        return change

    def _tracked(self, session_id: str | None, data: Mapping[str, Any]) -> bool:
        """Whether an incremental event belongs to a transcript that is in memory."""

        raw_message = data.get("message")
        sid = (
            _str(data.get("session"))
            or _str(_as_dict(raw_message).get("session"))
            or (session_id or "")
        )
        if sid:
            return self.has_transcript(sid) or sid == self.active_session
        # A few events (part.delta / tool.result) may omit the session: fall back
        # to the message they name, which is only known when it is loaded.
        mid = _str(data.get("message_id"))
        if mid:
            message = self.message_by_id.get(mid)
            if message is None:
                return False
            return self.has_transcript(message.session) or message.session == self.active_session
        return True

    def _dispatch(self, kind: str, data: dict, session_id: str | None, *, ts: str = "") -> Change:
        if kind == "turn.checkpoint":
            # Contract §34: not the end of the turn — only a light marker under
            # the message it fired in. Another session's turn must not repaint
            # the transcript the user is reading.
            sid = _str(data.get("session")) or session_id
            if sid and self.active_session and sid != self.active_session:
                return Change()
            message_id = _str(data.get("message_id"))
            if not self.note_checkpoint(message_id, data.get("attempt")):
                return Change()
            return Change(touched_messages={message_id})

        if kind == "turn.steered":
            return self._apply_steered(data, session_id)

        if kind == "turn.steer_dropped":
            return self._apply_steer_dropped(data, session_id)

        if kind == "turn.broken":
            return self._apply_broken(data, session_id)

        if kind == "turn.break_failed":
            return self._apply_break_failed(data, session_id)

        if kind in {"turn.started", "turn.finished"}:
            sid = _str(data.get("session")) or session_id
            if sid and self.active_session and sid != self.active_session:
                return Change()  # another session's turn must not repaint this one
            if kind == "turn.started":
                self._turn_event_seen = True
                self.turn_started = True
                return self.begin_turn()
            self._turn_event_seen = True
            self.turn_started = False
            reason = _str(data.get("reason"), "completed")
            change = self.finish_turn(
                reason,
                duration_ms=_duration(data.get("duration_ms")),
                steps=_seq_or_none(data.get("steps")),
                error=_str(data.get("error")),
                budget_hit=_str(data.get("budget_hit")),
            )
            # §34: only the cap end leaves the 「继续」 affordance behind; every
            # other reason (including a resumed turn's completion) clears it.
            exhausted_session = sid or self.active_session
            if exhausted_session:
                if reason == "checkpoint_exhausted":
                    count = _seq_or_none(data.get("checkpoints"))
                    if count is None:
                        # Older services may omit `checkpoints`; the markers
                        # still tell how many continuations ran.
                        count = max(self.checkpoints.values(), default=0)
                    self.checkpoint_exhausted[exhausted_session] = max(0, int(count))
                else:
                    self.checkpoint_exhausted.pop(exhausted_session, None)
            # ADR-0007 §7.6: steers pushed out of the context window are counted,
            # never silently dropped — one muted tail line closes the turn.
            evicted = _seq_or_none(data.get("steers_evicted"))
            if evicted and evicted > 0:
                change = change.merge(
                    self.add_system_message(
                        "▸ " + t("tui.steer.evicted", n=evicted),
                        exhausted_session or self.active_session,
                    )
                )
            return change

        if kind == "server.hello":
            self.server = dict(data)
            self.workspace = _str(data.get("workspace")) or self.workspace
            self.set_max_iterations(data.get("max_iterations"))
            protocol = data.get("protocol")
            if isinstance(protocol, int) and protocol > 1:
                return Change(notices=[t("tui.protocolTooNew", protocol=protocol)])
            return Change()

        if kind in {"server.heartbeat", "server.bye"}:
            return Change()

        if kind == "prompt.queued":
            sid = _str(data.get("session")) or _str(data.get("session_id")) or session_id or ""
            return self.enqueue(sid, data)

        if kind == "prompt.dequeued":
            sid = _str(data.get("session")) or _str(data.get("session_id")) or session_id
            return self.dequeue(sid, _str(data.get("queue_id")))

        if kind == "queue.cleared":
            sid = _str(data.get("session")) or _str(data.get("session_id")) or session_id
            items = data.get("items")
            ids: list[str] | None = None
            if isinstance(items, list):
                ids = [_str(item.get("queue_id")) for item in items if isinstance(item, Mapping)]
            return self.clear_queue(sid, ids)

        if kind == "queue.reordered":
            sid = _str(data.get("session")) or _str(data.get("session_id")) or session_id
            return self.reorder_queue(sid, data)

        if kind in {"shell.output", "shell.exited"}:
            # Only jobs this client started are in `shell_jobs`, so another
            # client's `!cmd` (or a job from a previous run) paints nothing here.
            job_id = _str(data.get("job_id"))
            if kind == "shell.output":
                return self.append_shell_output(job_id, _str(data.get("data")))
            code = data.get("exit_code")
            return self.finish_shell_job(
                job_id,
                status=_str(data.get("status")),
                exit_code=code if isinstance(code, int) and not isinstance(code, bool) else None,
                timed_out=data.get("timed_out") is True,
            )

        if kind in {
            "message.created",
            "message.updated",
            "part.updated",
            "part.delta",
            "tool.call",
            "tool.result",
        } and not self._tracked(session_id, data):
            # No transcript in memory for this session: a page fetched on open
            # is the source of truth, so there is nothing to accumulate here.
            return Change()

        if kind in {"session.created", "session.updated"}:
            raw = _as_dict(data.get("session"))
            if not raw and session_id:
                raw = dict(data, id=session_id)
            return self.upsert_session(raw)

        if kind == "session.deleted":
            sid = _str(data.get("session_id")) or session_id or ""
            return self.remove_session(sid) if sid else Change()

        if kind in {"message.created", "message.updated"}:
            raw = _as_dict(data.get("message"))
            sid = _str(raw.get("session")) or session_id or ""
            message = self._ingest_message(raw, sid)
            if message is None:
                return Change()
            order = self.messages.setdefault(sid, [])
            structural = False
            if message.id not in order:
                order.append(message.id)
                structural = True
            turn_change = Change()
            # ADR-0007: a steer user row is delivered *inside* the running turn —
            # it must not open a new turn key or reset the status timer.
            steer_message = self.is_steer_message(message)
            if message.role == "user" and sid and not steer_message:
                # A new turn starts here: policy counts bucket under its id, so
                # the previous turn's folded line stays frozen at its count.
                self.turn_key[sid] = message.id
                self.turn_started = True
                # Old services have no `turn.started`: this is the fallback
                # starting point for the status line and its duration.
                self._turn_event_seen = False
                turn_change = self.begin_turn()
            dropped = self._trim_to_limit(sid) if structural else 0
            steer_change = self._upsert_steer_message(message, raw)
            return Change(
                touched_messages={message.id},
                structural=structural or steer_change.structural,
                turn_changed=turn_change.turn_changed,
                steer_changed=steer_change.steer_changed,
                notices=[t("tui.history.capped", limit=self.message_limit)] if dropped else [],
            )

        if kind == "message.completed":
            mid = _str(data.get("message_id"))
            message = self.message_by_id.get(mid)
            if message is None:
                return Change()
            message.status = "completed"
            usage = _as_dict(data.get("usage"))
            message.usage = {
                "input_tokens": int(usage.get("input_tokens") or 0),
                "output_tokens": int(usage.get("output_tokens") or 0),
            }
            self.tokens = dict(message.usage)
            session = self.sessions.get(message.session)
            # §N98: this message stopped streaming → back to 「回合进行中」 (the
            # turn may still have more steps) before the extra bookkeeping.
            was_streaming = self.turn_streaming and (not mid or mid == self.turn_stream_message)
            self._clear_streaming(mid)
            turn_change = Change()
            if self.turn_is_running() and self._turn_event_seen:
                # New service: `message.completed` can fire per assistant
                # message inside a multi-step turn.  Wait for `turn.finished`
                # so a tool-call turn does not end after its first step.
                pass
            else:
                if self.turn_is_running() or self.turn_started:
                    # Old service (no turn events): infer the end from the
                    # message itself (`error` / `aborted` / plain completion).
                    raw_error = _str(data.get("error"))
                    if data.get("aborted"):
                        reason = "aborted"
                    elif raw_error == "max_iterations":
                        reason = "max_iterations"
                    elif raw_error:
                        reason = "error"
                    else:
                        reason = "completed"
                    steps = _seq_or_none(data.get("iterations"))
                    turn_change = self.finish_turn(reason, steps=steps, error=raw_error)
                if session is not None:
                    session.status = "idle"
                self.turn_started = False
            return Change(
                touched_messages={mid},
                sessions_changed=session is not None,
                usage_changed=True,
                permissions_changed=False,
                turn_changed=turn_change.turn_changed or was_streaming,
            )

        if kind == "part.updated":
            mid = _str(data.get("message_id"))
            part = _as_dict(data.get("part"))
            if not part:
                return Change()
            pid = self._ingest_part(session_id or "", mid or _str(part.get("message_id")), part)
            if pid is None:
                return Change()
            return Change(touched_messages={self.parts[pid].message_id})

        if kind == "part.delta":
            return self._apply_delta(data, session_id)

        if kind == "tool.call":
            return self._apply_tool_call(data, session_id)

        if kind == "tool.result":
            return self._apply_tool_result(data)

        if kind == "permission.requested":
            request = _as_dict(data.get("request")) or data
            rid = _str(request.get("id"))
            if not rid or any(entry.id == rid for entry in self.permissions):
                return Change()
            host_only = data.get("host_only") is True or request.get("host_only") is True
            self.permissions.append(PermissionEntry(request=dict(request), host_only=host_only))
            return Change(permissions_changed=True)

        if kind == "permission.resolved":
            rid = _str(data.get("request_id"))
            changed = False
            entry = next(
                (item for item in self.permissions if item.id == rid and not item.decision),
                None,
            )
            for item in self.permissions:
                if item.id == rid and not item.decision:
                    item.decision = _str(data.get("decision"), "deny")
                    item.by = _str(data.get("by"), "system")
                    item.reason = _str(data.get("reason")) or None
                    changed = True
            if _str(data.get("by")) == "policy":
                # §23: served from the scope table. Fold it into the turn's row —
                # no approval bar, no per-event transcript line.
                self._fold_policy(data, entry, session_id, ts=ts)
                if changed:
                    self._trim_permissions()
                return Change(permissions_changed=changed, policy_changed=True)
            if not changed:
                return Change()
            self._trim_permissions()
            return Change(permissions_changed=True)

        if kind == "question.requested":
            # §4: an older daemon never advertises `questions`; if an event still
            # arrives it is an *unknown* event, never an error and never a card.
            if not self.questions_enabled:
                return Change()
            request = _as_dict(data.get("request")) or data
            rid = _str(request.get("id"))
            if not rid or any(entry.id == rid for entry in self.questions):
                return Change()
            # Rank inside the batch: a lone request is 1/1 (no counter), the
            # second of a queued pair is 2/2 even after the first is answered.
            pending = self.pending_questions()
            rank = (max(entry.queued for entry in pending) + 1) if pending else 1
            self.questions.append(QuestionEntry(request=dict(request), queued=rank))
            return Change(questions_changed=True)

        if kind == "question.resolved":
            if not self.questions_enabled:
                return Change()
            rid = _str(data.get("request_id"))
            entry = next(
                (item for item in self.questions if item.id == rid and not item.resolved),
                None,
            )
            if entry is None:
                return Change()
            raw_answers = data.get("answers")
            answers = [
                [str(label) for label in item if isinstance(label, str)]
                for item in (raw_answers if isinstance(raw_answers, list) else [])
                if isinstance(item, list)
            ]
            entry.answers = answers or [[] for _ in entry.prompts]
            entry.by = _str(data.get("by")) or None
            entry.reason = _str(data.get("reason")) or None
            self._trim_questions()
            # T813: a card that closed without an answer must say *why* — an
            # empty card and 「没人被问过」 are different facts (§40.2).  The
            # sentence is derived from `reason`, never defaulted.
            notice = unanswered_resolution_text({**data, "answers": answers or [[]]})
            if notice is None:
                # T1293 / EVAL-20261215-032: labels really arrived. When another
                # client answered first, say so with the 「已在其它设备回答」 copy
                # instead of rendering nothing (or, before the parse fix, a
                # bogus 「本题未回答」 line).
                if not answered_nobody(entry.answers) and entry.by in {"cli", "web", "mobile"}:
                    notice = t("cli.question.answeredElsewhere", by=entry.by)
                    return Change(questions_changed=True, structural=True, notices=[notice])
                return Change(questions_changed=True)
            # `structural` so the appended system line is painted now: the reader
            # must see why the card vanished, not on the next unrelated repaint.
            return Change(questions_changed=True, structural=True, notices=[notice])

        if kind == "error":
            message = _str(data.get("message")) or t("tui.unknownError")
            code = _str(data.get("code"))
            turn_change = Change()
            if self.turn_is_running() or self.turn_started:
                self.turn_started = False
                turn_change = self.finish_turn("error", error=message)
            title = error_title(code)
            notice = (
                f"{title} — {message}"
                if title is not None
                else (f"{code}: {message}" if code else message)
            )
            return Change(notices=[notice], turn_changed=turn_change.turn_changed)

        # Unknown event types are ignored, never raise (contract §7).
        return Change()

    # ------------------------------------------------------------ steer events
    def _steer_event_session(self, data: Mapping[str, Any], session_id: str | None) -> str:
        return _str(data.get("session")) or session_id or self.active_session or ""

    def _apply_steered(self, data: dict, session_id: str | None) -> Change:
        """``turn.steered`` → the chip becomes 「已插话 · 已读到」."""

        message_id = _str(data.get("message_id"))
        if not message_id or message_id in self.steer_retracted:
            return Change()
        step = _seq_or_none(data.get("step"))
        located = self._find_chip(message_id)
        if located is None:
            sid = self._steer_event_session(data, session_id)
            return self.add_steer(
                sid,
                message_id,
                "",
                state="consumed",
                turn_id=_str(data.get("turn_id")),
                step=step,
            )
        return self.update_steer(message_id, state="consumed", step=step)

    def _apply_steer_dropped(self, data: dict, session_id: str | None) -> Change:
        """``turn.steer_dropped`` → queued (keeps a position) or discarded."""

        message_id = _str(data.get("message_id"))
        if not message_id or message_id in self.steer_retracted:
            return Change()
        outcome = _str(data.get("outcome")) or "discarded"
        state = "queued" if outcome == "queued" else "discarded"
        position = _seq_or_none(data.get("position"))
        reason = _str(data.get("reason"))
        located = self._find_chip(message_id)
        if located is None:
            sid = self._steer_event_session(data, session_id)
            return self.add_steer(
                sid,
                message_id,
                "",
                state=state,
                turn_id=_str(data.get("turn_id")),
                position=position,
            )
        return self.update_steer(message_id, state=state, position=position, reason=reason)

    def _apply_broken(self, data: dict, session_id: str | None) -> Change:
        """``turn.broken`` → the break chip's authoritative state (200 / 202)."""

        message_id = _str(data.get("message_id"))
        if not message_id:
            return Change()
        queued_next = data.get("queued_next") is True
        state = "broken_queued" if queued_next else "broken"
        position = _seq_or_none(data.get("position"))
        located = self._find_chip(message_id)
        if located is None:
            sid = self._steer_event_session(data, session_id)
            return self.add_steer(
                sid,
                message_id,
                "",
                state=state,
                origin="break",
                turn_id=_str(data.get("turn_id")),
                position=position,
            )
        return self.update_steer(message_id, state=state, position=position)

    def _apply_break_failed(self, data: dict, session_id: str | None) -> Change:
        """``turn.break_failed`` → an explicit failure chip (never "will send")."""

        message_id = _str(data.get("message_id"))
        if not message_id:
            return Change()
        reason = _str(data.get("reason")) or "turn_stuck"
        located = self._find_chip(message_id)
        if located is None:
            sid = self._steer_event_session(data, session_id)
            return self.add_steer(
                sid,
                message_id,
                "",
                state="break_failed",
                origin="break",
                reason=reason,
            )
        return self.update_steer(message_id, state="break_failed", reason=reason)

    # ------------------------------------------------------------------- parts
    def _apply_delta(self, data: dict, session_id: str | None) -> Change:
        mid = _str(data.get("message_id"))
        pid = _str(data.get("part_id"))
        delta = _str(data.get("delta"))
        if not pid or not delta:
            return Change()
        part = self.parts.get(pid)
        if part is None:
            part = PartData(id=pid, message_id=mid, type="text", text=delta)
            self.parts[pid] = part
            self._link_part(mid, pid, session_id)
            self._mark_streaming(mid)
            return Change(
                touched_messages={mid},
                structural=True,
                turn_changed=self.turn_is_streaming(),
            )
        if part.type not in TEXT_PART_TYPES:
            return Change()
        # A part id reused by another message must never absorb this text.
        if mid and part.message_id and part.message_id != mid:
            return Change()
        part.text += delta
        turn_changed = False
        if self.turn_state in {"thinking", "tool"}:
            # Text is streaming: the coarse status flips to 「模型输出中」.
            self.turn_state = "generating"
            turn_changed = True
        if self.turn_is_running():
            # §N98: 「模型输出中」until this message's `message.completed` (or a
            # tool call in the same step ends the text).
            streaming = not self.turn_streaming or (
                self.turn_stream_message != (mid or part.message_id)
            )
            self._mark_streaming(mid or part.message_id)
            turn_changed = turn_changed or streaming
        return Change(touched_messages={part.message_id}, turn_changed=turn_changed)

    def _apply_tool_call(self, data: dict, session_id: str | None) -> Change:
        mid = _str(data.get("message_id"))
        pid = _str(data.get("part_id"))
        if not pid:
            return Change()
        part = self.parts.get(pid)
        if part is None:
            part = PartData(id=pid, message_id=mid, type="tool")
            self.parts[pid] = part
            self._link_part(mid, pid, session_id)
        part.type = "tool"
        part.tool_name = _str(data.get("tool")) or part.tool_name or "tool"
        if "input" in data:
            part.tool_input = data.get("input")
        part.status = "running"
        if part.started_at is None:
            part.started_at = time.monotonic()
        # A tool call means the turn is live: the status line says
        # `回合进行中` and the step counter advances.
        self.turn_started = True
        self.turn_state = "tool"
        self.turn_tool = part.tool_name
        self.turn_steps += 1
        self._clear_streaming()
        return Change(touched_messages={part.message_id}, structural=True, turn_changed=True)

    def _apply_tool_result(self, data: dict) -> Change:
        mid = _str(data.get("message_id"))
        pid = _str(data.get("part_id"))
        if not pid:
            return Change()
        part = self.parts.get(pid)
        if part is None:
            part = PartData(id=pid, message_id=mid, type="tool")
            self.parts[pid] = part
            self._link_part(mid, pid, None)
        raw_status = _str(data.get("status"), "completed")
        part.status = {
            "error": "error",
            "failed": "error",
            "denied": "denied",
            "completed": "completed",
            "done": "completed",
        }.get(raw_status, raw_status or "completed")
        part.output = data.get("output")
        part.error = _str(data.get("error")) or None
        duration = _duration(data.get("duration_ms"))
        if duration is None and part.started_at is not None:
            # Older services omit duration_ms: derive it so the completed card
            # still says `bash · completed · 1.2s`.
            duration = max(0, int((time.monotonic() - part.started_at) * 1000))
        part.duration_ms = duration
        turn_changed = False
        if not self.running_tool_messages() and self.turn_state == "tool":
            # Every tool card is done: back to waiting on the model.
            self.turn_state = "thinking"
            turn_changed = True
        return Change(touched_messages={part.message_id}, turn_changed=turn_changed)

    def _ingest_message(self, raw: Mapping[str, Any], session_id: str) -> MessageData | None:
        mid = _str(raw.get("id"))
        if not mid:
            return None
        sid = _str(raw.get("session")) or session_id
        existing = self.message_by_id.get(mid)
        if existing is None:
            message = MessageData(
                id=mid,
                session=sid,
                role=_str(raw.get("role"), "assistant"),
                created_at=_str(raw.get("created_at")),
            )
            self.message_by_id[mid] = message
        else:
            message = existing
            if sid:
                message.session = sid
            if raw.get("role"):
                message.role = _str(raw.get("role"), message.role)
        raw_data = raw.get("data")
        if isinstance(raw_data, Mapping):
            message.data = dict(raw_data)
        return message

    def _ingest_block(self, raw: Any, session_id: str) -> MessageData | None:
        """One wire message *with its parts* (a snapshot/page item)."""

        if not isinstance(raw, Mapping):
            return None
        message = self._ingest_message(raw, session_id)
        if message is None:
            return None
        for raw_part in raw.get("parts") or []:
            if isinstance(raw_part, Mapping):
                self._ingest_part(session_id, message.id, raw_part, structural=True)
        self._upsert_steer_message(message, raw)
        return message

    def _ingest_part(
        self,
        session_id: str,
        message_id: str,
        raw: Mapping[str, Any],
        *,
        structural: bool = False,
    ) -> str | None:
        pid = _str(raw.get("id"))
        if not pid:
            return None
        mid = _str(raw.get("message_id")) or message_id
        part = self.parts.get(pid)
        if part is None:
            part = PartData(id=pid, message_id=mid, type="text")
            self.parts[pid] = part
            self._link_part(mid, pid, session_id)
        if mid:
            part.message_id = mid
        part.type = _str(raw.get("type"), part.type) or part.type

        name = _tool_name(raw)
        if name:
            part.tool_name = name
        value = _tool_input(raw)
        if value is not None:
            part.tool_input = value

        state = raw.get("state")
        if isinstance(state, str):
            part.status = state
        elif isinstance(state, dict):
            part.status = _str(state.get("status"), part.status)
            if "output" in state:
                part.output = state.get("output")
            if state.get("error"):
                part.error = _str(state.get("error")) or part.error
            duration = _duration(state.get("duration_ms"))
            if duration is not None:
                part.duration_ms = duration
            if "input" in state and value is None:
                part.tool_input = state.get("input")

        text = raw.get("text")
        if isinstance(text, str):
            if part.type in TEXT_PART_TYPES:
                # Events stream text; a shorter snapshot must not rewind it.
                if len(text) >= len(part.text):
                    part.text = text
            else:
                part.text = text
        if structural:
            self._link_part(mid, pid, session_id)
        return pid

    def _link_part(self, message_id: str, part_id: str, session_id: str | None) -> None:
        if not message_id:
            return
        message = self.message_by_id.get(message_id)
        if message is None:
            message = MessageData(id=message_id, session=session_id or "")
            self.message_by_id[message_id] = message
            self.messages.setdefault(message.session, [])
            if message_id not in self.messages[message.session]:
                self.messages[message.session].append(message_id)
        order = self.part_order.setdefault(message_id, [])
        if part_id not in order:
            order.append(part_id)
        if part_id not in message.parts:
            message.parts.append(part_id)

    # ------------------------------------------------------------ permissions
    def _fold_policy(
        self,
        data: dict,
        entry: PermissionEntry | None,
        session_id: str | None,
        *,
        ts: str = "",
    ) -> None:
        session = session_id or (entry.session if entry is not None else "")
        tool = _str(data.get("tool")) or (entry.tool if entry is not None else "tool")
        scope = _str(data.get("scope")) or "once"
        turn = self.turn_key.get(session, "")
        groups = self.policy_by_turn.setdefault((session, turn), [])
        for group in groups:
            if group.tool == tool and group.scope == scope:
                group.count += 1
                group.ts = ts or group.ts
                return
        groups.append(PolicyGroup(tool=tool, scope=scope, count=1, ts=ts))

    def _trim_permissions(self) -> None:
        pending = [entry for entry in self.permissions if not entry.decision]
        decided = [entry for entry in self.permissions if entry.decision][-8:]
        self.permissions = pending + decided

    def _trim_questions(self) -> None:
        """Bound the answered cards kept for the transcript (pending never dropped)."""

        pending = [entry for entry in self.questions if not entry.resolved]
        answered = [entry for entry in self.questions if entry.resolved][-8:]
        self.questions = pending + answered

    # ------------------------------------------------------- background `!cmd`
    def begin_shell_job(
        self,
        job_id: str,
        command: str,
        session_id: str | None = None,
        *,
        cwd: str | None = None,
        root: str | None = None,
    ) -> Change:
        """Start the transcript block a `!cmd` job streams into.

        The block is a local system message with one mutable text part, so
        every ``shell.output`` repaints one message instead of appending lines.
        Repeated calls for the same job are idempotent (a reconnect replays
        ``shell.started``).

        ``cwd`` / ``root`` are frozen here (the directory the job was actually
        started in), so switching sessions later never rewrites the header of a
        job that is still running somewhere else.
        """

        view = self.shell_jobs.get(job_id)
        if view is not None:
            return Change(touched_messages={view.message_id})
        sid = session_id or self.active_session
        if not sid:
            # No transcript open: keep it as chrome, like `add_system_message`.
            self.pending_notices = [
                *self.pending_notices[-7:],
                shell_header(command, background=True, cwd=cwd, root=root),
            ]
            return Change(structural=True)
        self._local_seq += 1
        mid = f"local_{self._local_seq}"
        pid = f"{mid}_part"
        message = MessageData(id=mid, session=sid, role="system")
        part = PartData(id=pid, message_id=mid, type="text", text="")
        self.message_by_id[mid] = message
        self.parts[pid] = part
        message.parts.append(pid)
        self.part_order[mid] = [pid]
        self.messages.setdefault(sid, []).append(mid)
        view = ShellJobView(
            job_id=job_id,
            command=command,
            message_id=mid,
            part_id=pid,
            cwd=str(cwd or ""),
            root=str(root or ""),
        )
        self.shell_jobs[job_id] = view
        self._render_shell_job(view)
        return Change(touched_messages={mid}, structural=True)

    def running_shell_jobs(self) -> list[ShellJobView]:
        """Jobs still running, newest last (dict order = start order)."""

        return [view for view in self.shell_jobs.values() if not view.finished]

    def append_shell_output(self, job_id: str, data: str) -> Change:
        """One ``shell.output`` chunk: keep the newest tail and repaint the block."""

        view = self.shell_jobs.get(job_id)
        if view is None or not data:
            return Change()
        view.tail = (view.tail + data)[-SHELL_TAIL_CHARS:]
        self._render_shell_job(view)
        return Change(touched_messages={view.message_id})

    def finish_shell_job(
        self,
        job_id: str,
        *,
        status: str = "",
        exit_code: int | None = None,
        timed_out: bool = False,
    ) -> Change:
        """One ``shell.exited``: freeze the status line under the output."""

        view = self.shell_jobs.get(job_id)
        if view is None:
            return Change()
        view.status = status or view.status
        if view.status == "running":
            view.status = "exited"
        view.exit_code = exit_code
        view.timed_out = timed_out
        self._render_shell_job(view)
        self._trim_shell_jobs()
        return Change(touched_messages={view.message_id})

    def _trim_shell_jobs(self) -> None:
        """Forget the oldest finished blocks; their text already lives in `parts`."""

        finished = [job_id for job_id, view in self.shell_jobs.items() if view.finished]
        for job_id in finished[:-SHELL_JOB_HISTORY] if len(finished) > SHELL_JOB_HISTORY else []:
            del self.shell_jobs[job_id]

    def _render_shell_job(self, view: ShellJobView) -> None:
        part = self.parts.get(view.part_id)
        if part is None:
            return
        body = view.tail.rstrip() or t("tui.shell.jobWaiting")
        header = shell_header(view.command, background=True, cwd=view.cwd, root=view.root)
        part.text = f"{header}\n{body}"
        if not view.finished:
            return
        if view.timed_out:
            footer = t("tui.shell.jobTimedOut")
        elif view.status == "killed":
            footer = t("tui.shell.jobKilled")
        elif view.exit_code is None:
            # A daemon that dropped the code (or a proxy that ate the field) must
            # not render as "exit 0": that reads as success, and the user would
            # believe a failed command ran fine.
            footer = t("tui.shell.jobExitUnknown")
        elif view.exit_code < 0:
            # `proc.wait()` is negative when a signal ended the process; "exit -9"
            # means nothing to a shell user, "signal 9" does.
            footer = t("tui.shell.jobSignal", signal=-view.exit_code)
        else:
            footer = t("tui.shell.jobExit", code=view.exit_code)
        part.text = f"{part.text}\n\n{footer}"

    # ------------------------------------------------------------- local text
    def add_system_message(self, text: str, session_id: str | None = None) -> Change:
        """Append a CLI-local system line (command results, errors, hints).

        With no session open there is no transcript to append to, so the line
        becomes chrome for the welcome pane (and rides into the first session
        opened) instead of being dropped.
        """

        sid = session_id or self.active_session
        if not text:
            return Change()
        if not sid:
            self.pending_notices = [*self.pending_notices[-7:], text]
            return Change(structural=True)
        self._local_seq += 1
        mid = f"local_{self._local_seq}"
        pid = f"{mid}_part"
        message = MessageData(id=mid, session=sid, role="system")
        part = PartData(id=pid, message_id=mid, type="text", text=text)
        self.message_by_id[mid] = message
        self.parts[pid] = part
        message.parts.append(pid)
        self.part_order[mid] = [pid]
        self.messages.setdefault(sid, []).append(mid)
        return Change(touched_messages={mid}, structural=True)

    # ------------------------------------------------------------- toggling
    def toggle_last_card(self) -> Change:
        """Flip the newest collapsible part (tool or reasoning) in the transcript."""

        for message in reversed(self.active_messages()):
            for part in reversed(self.parts_of(message)):
                if part.collapsible:
                    self._cycle_part(part)
                    return Change(touched_messages={message.id})
        return Change()

    def toggle_part(self, part_id: str) -> Change:
        part = self.parts.get(part_id)
        if part is None or not part.collapsible:
            return Change()
        self._cycle_part(part)
        return Change(touched_messages={part.message_id})

    @staticmethod
    def _cycle_part(part: PartData) -> None:
        """Collapsed → open, and for reasoning open → full → collapsed.

        A tool card is binary.  A reasoning card is three-state so the open
        state can stay bounded (``MAX_REASONING_PREVIEW`` rows) without taking
        the full text away: the second toggle shows everything, the third folds
        the card again.
        """

        if part.type != "reasoning":
            part.expanded = not part.expanded
            return
        if not part.expanded:
            part.expanded = True
            part.expanded_all = False
        elif not part.expanded_all:
            part.expanded_all = True
        else:
            part.expanded = False
            part.expanded_all = False


__all__ = ["TuiStore", "shell_header"]
