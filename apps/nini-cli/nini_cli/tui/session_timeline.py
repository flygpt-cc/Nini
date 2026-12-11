"""The session picker's timeline: ordering, day groups, pages and search.

The panel used to show a flat list of ``session_order`` (the 30 rows startup
fetched) with a truncated id as its only differentiator. Web and mobile render
the same service data as a **timeline**: pinned first, then newest-first, split
into local-calendar-day groups, paged backwards through ``GET /api/sessions``.

This module is that model, kept pure — no Textual, no IO — so the ordering and
grouping rules are tested directly and the screen only paints them:

    sort_sessions(rows)          pinned_at DESC, then updated_at DESC
    group_sessions(rows, now)    置顶 / 今天 / 昨天 / YYYY-MM-DD
    SessionTimeline              loaded pages + cursor + query

``SessionTimeline`` deliberately holds only what has been loaded: the service
owns the archive (700+ sessions on a long-lived machine), and the panel asks for
one page at a time as the reader scrolls.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta

from nini_cli.i18n import t
from nini_cli.tui.models import SessionData, SubagentChild

PINNED_KEY = "pinned"
"""Group key for the pin block (never a calendar day)."""

UNKNOWN_KEY = "unknown"
"""Group key for a row whose ``updated_at`` cannot be parsed."""

SIDEBAR_CURRENT = "current"
"""Sidebar section: sessions whose ``cwd`` sits under the project root."""

SIDEBAR_PINNED = "pinned"
"""Sidebar section: pinned rows the current-project block did not claim."""

SIDEBAR_TIMELINE = "timeline"
"""Sidebar section: everything else, bucketed by local day."""

SIDEBAR_TODAY = "today"
SIDEBAR_YESTERDAY = "yesterday"
SIDEBAR_WEEK = "week"
SIDEBAR_EARLIER = "earlier"
"""The timeline's four buckets (今天 / 昨天 / 本周 / 更早)."""

INLINE_CHILD_LIMIT = 5
"""Inline rows a parent may expand before ``…`` / ``/children`` takes over."""


@dataclass
class SessionPage:
    """One ``GET /api/sessions`` page as the panel consumes it.

    ``pinned`` is contract §32's separate block (the service keeps those rows
    out of ``items``); ``cursor`` is the opaque ``next_before`` to resume from.
    """

    items: list[SessionData] = field(default_factory=list)
    pinned: list[SessionData] = field(default_factory=list)
    has_more: bool = False
    cursor: str | None = None


@dataclass
class SessionGroup:
    """One header row and the sessions under it."""

    key: str
    label: str
    items: list[SessionData] = field(default_factory=list)


@dataclass
class SidebarGroup:
    """One sidebar block: a section header plus the rows under it.

    ``section`` is ``current`` / ``pinned`` / ``timeline``; a timeline group
    also carries its day bucket (``today`` / ``yesterday`` / ``week`` /
    ``earlier``) in ``key``. ``detail`` is the second header line — the
    current project's root path.
    """

    section: str
    key: str
    label: str
    items: list[SessionData] = field(default_factory=list)
    detail: str = ""


# ------------------------------------------------------------------ timestamps
def parse_iso(value: str) -> datetime | None:
    """A tolerant ISO-8601 parser (``Z`` suffix, millisecond precision)."""

    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed


def local_day_key(value: str) -> str | None:
    """Local-time ``YYYY-MM-DD`` — the user thinks in their own calendar."""

    parsed = parse_iso(value)
    if parsed is None:
        return None
    local = parsed.astimezone()
    return f"{local.year:04d}-{local.month:02d}-{local.day:02d}"


def local_clock(value: str) -> str:
    """``2026-12-03T10:40:00Z`` → local ``10:40`` ("" when unparsable)."""

    parsed = parse_iso(value)
    return parsed.astimezone().strftime("%H:%M") if parsed is not None else ""


def day_label(key: str, now: datetime | None = None) -> str:
    """``置顶`` / ``今天`` / ``昨天`` / the key itself / ``—``."""

    if key == PINNED_KEY:
        return t("tui.sessions.group.pinned")
    if key == UNKNOWN_KEY:
        return "—"
    current = now or datetime.now(UTC)
    if current.tzinfo is None:
        current = current.replace(tzinfo=UTC)
    local = current.astimezone()
    if key == local.strftime("%Y-%m-%d"):
        return t("tui.sessions.group.today")
    if key == (local - timedelta(days=1)).strftime("%Y-%m-%d"):
        return t("tui.sessions.group.yesterday")
    return key


# --------------------------------------------------------------------- sorting
def sort_sessions(rows: Iterable[SessionData]) -> list[SessionData]:
    """Pinned first (``pinned_at`` desc), everything else newest-updated first."""

    pinned: list[SessionData] = []
    rest: list[SessionData] = []
    for row in rows:
        (pinned if row.pinned else rest).append(row)
    pinned.sort(key=lambda item: (item.pinned_at or "", item.updated_at, item.id), reverse=True)
    rest.sort(key=lambda item: (item.updated_at, item.id), reverse=True)
    return pinned + rest


# ------------------------------------------------------------- subagent rows
def format_span(ms: int) -> str:
    """``3000`` → ``3s``, ``95000`` → ``1m 35s``, ``3900000`` → ``1h 05m``."""

    if ms < 0:
        return ""
    seconds = round(ms / 1000)
    if seconds < 60:
        return f"{seconds}s"
    minutes = seconds // 60
    if minutes < 60:
        return f"{minutes}m {seconds % 60:02d}s"
    hours = minutes // 60
    return f"{hours}h {minutes % 60:02d}m"


def child_elapsed_ms(child: SubagentChild, now: datetime | None = None) -> int | None:
    """How long the child ran (or has been running); ``None`` without a start."""

    start = parse_iso(child.started_at or "")
    if start is None:
        return None
    end = parse_iso(child.finished_at or "") or now or datetime.now(UTC)
    return max(0, int((end - start).total_seconds() * 1000))


def child_status_label(status: str) -> str:
    """Localised child status (``运行中`` / ``已完成`` …), the raw value as fallback."""

    key = {
        "running": "tui.subagent.status.running",
        "queued": "tui.subagent.status.queued",
        "pending": "tui.subagent.status.queued",
        "done": "tui.subagent.status.done",
        "completed": "tui.subagent.status.done",
        "error": "tui.subagent.status.error",
        "failed": "tui.subagent.status.error",
    }.get(status)
    return t(key) if key else status


def child_meta(child: SubagentChild, now: datetime | None = None) -> str:
    """``label · 运行中 · 1m 35s · 14 次工具`` — one inline child row's tail."""

    pieces = [child.label or "subagent", child_status_label(child.status)]
    elapsed = child_elapsed_ms(child, now)
    if elapsed is not None:
        pieces.append(format_span(elapsed))
    pieces.append(t("tui.subagent.tools", n=child.tool_calls))
    return " · ".join(pieces)


def filter_sessions(rows: Sequence[SessionData], query: str) -> list[SessionData]:
    """Case-insensitive substring match on title, project name and id.

    Only the **loaded** rows are filtered — the caller offers "search older
    sessions" to page more in instead of fetching the whole archive here.
    """

    needle = query.strip().casefold()
    if not needle:
        return list(rows)
    matches: list[SessionData] = []
    for row in rows:
        title = (row.title or "").casefold()
        project = (row.project or "").casefold()
        if (
            needle in title
            or needle in (row.id or "").casefold()
            or (project and needle in project)
        ):
            matches.append(row)
    return matches


def group_sessions(rows: Sequence[SessionData], now: datetime | None = None) -> list[SessionGroup]:
    """Group **already sorted** rows: one pinned group above the day groups."""

    groups: list[SessionGroup] = []
    by_key: dict[str, SessionGroup] = {}
    pinned: list[SessionData] = []
    unknown: list[SessionData] = []
    for row in rows:
        if row.pinned:
            pinned.append(row)
            continue
        key = local_day_key(row.updated_at)
        if key is None:
            unknown.append(row)
            continue
        group = by_key.get(key)
        if group is None:
            group = SessionGroup(key=key, label=day_label(key, now))
            by_key[key] = group
            groups.append(group)
        group.items.append(row)
    result: list[SessionGroup] = []
    if pinned:
        result.append(SessionGroup(PINNED_KEY, day_label(PINNED_KEY, now), pinned))
    result.extend(groups)
    if unknown:
        result.append(SessionGroup(UNKNOWN_KEY, day_label(UNKNOWN_KEY, now), unknown))
    return result


# --------------------------------------------------------------------- sidebar
def _normalize_path(value: str) -> str:
    """One spelling for path comparison: backslashes, duplicate/trailing slashes."""

    text = (value or "").strip().replace("\\", "/")
    while "//" in text:
        text = text.replace("//", "/")
    if not text:
        return ""
    text = text.rstrip("/")
    return text or "/"


def is_within(path: str, root: str) -> bool:
    """True when ``path`` is ``root`` or sits below it (pure string compare)."""

    if not path or not root:
        return False
    inner = _normalize_path(path)
    outer = _normalize_path(root)
    if not inner or not outer:
        return False
    if inner == outer:
        return True
    if outer == "/":
        return inner.startswith("/")
    return inner.startswith(outer + "/")


def sidebar_day_bucket(value: str, now: datetime | None = None) -> str:
    """``今天 / 昨天 / 本周 / 更早`` bucket for one ``updated_at``.

    Reuses :func:`local_day_key` (local calendar, same as the picker) instead of
    inventing a second time model; "本周" starts on Monday and only covers the
    days *before* yesterday.
    """

    key = local_day_key(value)
    parsed = parse_iso(value)
    if key is None or parsed is None:
        return SIDEBAR_EARLIER
    current = now or datetime.now(UTC)
    if current.tzinfo is None:
        current = current.replace(tzinfo=UTC)
    today = current.astimezone().date()
    day = parsed.astimezone().date()
    if day == today:
        return SIDEBAR_TODAY
    if day == today - timedelta(days=1):
        return SIDEBAR_YESTERDAY
    week_start = today - timedelta(days=today.weekday())
    if day >= week_start:
        return SIDEBAR_WEEK
    return SIDEBAR_EARLIER


def sidebar_bucket_label(bucket: str) -> str:
    """Localised bucket heading (``本周`` / ``更早`` share the day-group copy)."""

    return {
        SIDEBAR_TODAY: t("tui.sessions.group.today"),
        SIDEBAR_YESTERDAY: t("tui.sessions.group.yesterday"),
        SIDEBAR_WEEK: t("tui.sidebar.week"),
        SIDEBAR_EARLIER: t("tui.sidebar.earlier"),
    }.get(bucket, bucket)


def build_sidebar_sections(
    rows: Sequence[SessionData],
    workspace_root: str = "",
    *,
    query: str = "",
    now: datetime | None = None,
) -> list[SidebarGroup]:
    """Split **loaded** rows into the sidebar's three mutually exclusive blocks.

    Priority is ``当前项目 > 置顶 > 时间线``: a session appears exactly once, in
    the first block that claims it. A session belongs to the current project when
    its ``cwd`` is the root itself or a directory below it (so subdirectories of
    the project stay in the same block). The current-project header is rendered
    even when the block is empty — it is the only place the "new session here"
    row lives — but a non-matching search hides it.

    The pinned block always sits **above** the timeline (never mixed into the
    day groups) and is ordered by ``pinned_at`` DESC — the most recent pin
    first; two pins written in the same instant fall back to ``updated_at``
    DESC, and ``id`` breaks the final tie so the order is total and stable.
    Unpinning puts the row back where ``updated_at`` puts it, because a pin is
    an overlay, not a mutation of the update clock.
    """

    loaded = filter_sessions(list(rows), query)
    claimed: set[str] = set()
    groups: list[SidebarGroup] = []

    current: list[SessionData] = []
    if workspace_root:
        current = [row for row in loaded if is_within(row.cwd or "", workspace_root)]
        current.sort(key=lambda row: (row.updated_at, row.id), reverse=True)
        claimed.update(row.id for row in current)
        if current or not query.strip():
            groups.append(
                SidebarGroup(
                    SIDEBAR_CURRENT,
                    SIDEBAR_CURRENT,
                    t("tui.sidebar.current"),
                    current,
                    detail=workspace_root,
                )
            )

    pinned = [row for row in loaded if row.pinned and row.id not in claimed]
    pinned.sort(key=lambda row: (row.pinned_at or "", row.updated_at, row.id), reverse=True)
    if pinned:
        claimed.update(row.id for row in pinned)
        groups.append(SidebarGroup(SIDEBAR_PINNED, SIDEBAR_PINNED, t("tui.sidebar.pinned"), pinned))

    timeline = [row for row in loaded if row.id not in claimed and not row.pinned]
    timeline.sort(key=lambda row: (row.updated_at, row.id), reverse=True)
    for bucket in (SIDEBAR_TODAY, SIDEBAR_YESTERDAY, SIDEBAR_WEEK, SIDEBAR_EARLIER):
        items = [row for row in timeline if sidebar_day_bucket(row.updated_at, now) == bucket]
        if items:
            groups.append(
                SidebarGroup(
                    SIDEBAR_TIMELINE,
                    bucket,
                    sidebar_bucket_label(bucket),
                    items,
                )
            )
    return groups


# --------------------------------------------------------------------- timeline
class SessionTimeline:
    """Everything the picker has loaded so far, plus where to resume.

    ``rows`` seeds it from the store (the startup page the sidebar already
    shows), ``has_more`` / ``cursor`` come from the same response so "load
    older" continues after the 30 rows the reader can already see.
    """

    def __init__(
        self,
        rows: Iterable[SessionData] = (),
        *,
        has_more: bool = False,
        cursor: str | None = None,
    ) -> None:
        self._pinned: dict[str, SessionData] = {}
        self._items: list[SessionData] = []
        self._ids: set[str] = set()
        self.has_more = has_more
        self.cursor = cursor
        self.query = ""
        self.error = ""
        for row in rows:
            self._remember(row)

    # -- data ------------------------------------------------------------
    def _remember(self, row: SessionData) -> bool:
        """Add one row; a sub-session only joins the **pinned** block.

        ``page_sessions`` already filters children out of the timeline, but a
        service that has not started doing so (or an ``upsert`` from an event)
        must not make a child look like a root group row.  A pinned child stays
        visible in the pin block — that is the only place folds never reach.
        """

        if not row.id or row.id in self._ids:
            return False
        if row.is_subagent and not row.pinned:
            return False
        self._ids.add(row.id)
        if row.pinned:
            self._pinned[row.id] = row
        else:
            self._items.append(row)
        return True

    def add_page(self, page: SessionPage) -> int:
        """Append one page; returns how many *new* rows it contained."""

        added = 0
        for row in page.pinned:
            added += 1 if self._remember(row) else 0
        for row in page.items:
            added += 1 if self._remember(row) else 0
        # A pinned row arriving in ``items`` on a later page belongs to the pin
        # block, not the timeline (its id is already remembered).
        self.has_more = page.has_more
        if page.cursor:
            self.cursor = page.cursor
        return added

    def delete(self, session_id: str) -> bool:
        """Drop one row **without** touching the paging cursor."""

        if session_id not in self._ids:
            return False
        self._ids.discard(session_id)
        self._pinned.pop(session_id, None)
        self._items = [row for row in self._items if row.id != session_id]
        return True

    # -- views -----------------------------------------------------------
    @property
    def pinned_rows(self) -> list[SessionData]:
        return list(self._pinned.values())

    @property
    def items(self) -> list[SessionData]:
        return list(self._items)

    @property
    def rows(self) -> list[SessionData]:
        """All loaded rows in timeline order (pinned first)."""

        return sort_sessions([*self._pinned.values(), *self._items])

    def get(self, session_id: str) -> SessionData | None:
        return self._pinned.get(session_id) or next(
            (row for row in self._items if row.id == session_id), None
        )

    def loaded_count(self) -> int:
        return len(self._ids)

    def matches(self) -> list[SessionData]:
        return filter_sessions(self.rows, self.query)

    def match_count(self) -> int:
        return len(filter_sessions(self.rows, self.query))

    def groups(self, now: datetime | None = None) -> list[SessionGroup]:
        return group_sessions(self.matches(), now)

    def is_empty(self) -> bool:
        return not self._ids


__all__ = [
    "INLINE_CHILD_LIMIT",
    "PINNED_KEY",
    "SIDEBAR_CURRENT",
    "SIDEBAR_EARLIER",
    "SIDEBAR_PINNED",
    "SIDEBAR_TIMELINE",
    "SIDEBAR_TODAY",
    "SIDEBAR_WEEK",
    "SIDEBAR_YESTERDAY",
    "UNKNOWN_KEY",
    "SessionGroup",
    "SessionPage",
    "SessionTimeline",
    "SidebarGroup",
    "build_sidebar_sections",
    "child_elapsed_ms",
    "child_meta",
    "child_status_label",
    "day_label",
    "filter_sessions",
    "format_span",
    "group_sessions",
    "is_within",
    "local_clock",
    "local_day_key",
    "parse_iso",
    "sidebar_bucket_label",
    "sidebar_day_bucket",
    "sort_sessions",
]
