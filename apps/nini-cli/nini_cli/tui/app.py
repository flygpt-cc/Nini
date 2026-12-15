"""The three-zone Nini TUI (opencode-style) built on Textual.

    Nini   /repo                                doubao · ● 已连接 · seq 42
    sessions                 │  ❯ ───────────────────────── 10:40
    ▌ ▌把 TUI 重做…           │  ❯ 把 TUI 重做…
      3m · 12 条             │  ▏nini ────────────────────── 10:41
    · relay 断线重连          │    markdown 现在按块渲染。
      2h · 4 条              │      ╭ ▸ bash · completed · 12ms
    ⌁ 1 客户端               │      ╰ ctrl+t 展开 · 12 行
                             │  tokens 0 in / 0 out · enter 发送 …

Key handling is **entirely** driven by :mod:`nini_cli.tui.keymap`: the app
installs one Textual ``Binding`` per configured key (leader chords go through a
small state machine with a timeout), and every component asks the app to
``dispatch('<action.id>')`` instead of branching on raw keys.  The defaults are
opencode's defaults, so muscle memory carries over; interaction design is
modelled on opencode (MIT).

State lives in :class:`~nini_cli.tui.store.TuiStore`; the event pump owns
reconnect/coalescing; this module is only wiring plus action handlers.
"""

from __future__ import annotations

import asyncio
import os
import re
import shlex
import subprocess
import tempfile
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from rich.text import Text
from textual import events
from textual.app import App, ComposeResult
from textual.containers import Horizontal, Vertical
from textual.widgets import Input, Static

from nini_cli import compact_ui, loop_ui
from nini_cli.i18n import t
from nini_cli.permissions import waits_for_host
from nini_cli.questions import QuestionEntry, questions_capable
from nini_cli.retention import RETENTION_DEFAULT_MONTHS
from nini_cli.tui import palette as pal
from nini_cli.tui import splash as motion
from nini_cli.tui.agent_caps import agent_id_of, feature_supported
from nini_cli.tui.client import (
    ShellCwdRefused,
    TuiClient,
    accepts_keyword,
    make_client,
    supports,
)
from nini_cli.tui.clipboard import copy_text
from nini_cli.tui.keymap import (
    LEADER_KEY_ACTION,
    Keymap,
    action_spec,
)
from nini_cli.tui.models import Change, PermissionEntry, SessionData, SubagentChild
from nini_cli.tui.pointer import PointerCursor
from nini_cli.tui.pointer_targets import target_at
from nini_cli.tui.question_card import QuestionBar
from nini_cli.tui.render import flatten_tree
from nini_cli.tui.session_timeline import SessionPage, is_within
from nini_cli.tui.status_line import FRAME_MS, StatusKeys
from nini_cli.tui.store import TuiStore, env_max_iterations, shell_header
from nini_cli.tui.stream import EventPump
from nini_cli.tui.widgets import (
    COMMANDS,
    AgentsScreen,
    ApprovalBar,
    CommandPaletteScreen,
    CompletionPanel,
    ConfirmScreen,
    FilesScreen,
    HelpScreen,
    HistorySearchScreen,
    LoadEarlier,
    ModelsScreen,
    ProjectAddScreen,
    ProjectsScreen,
    PromptArea,
    PromptNotice,
    QueuePanel,
    QueueScreen,
    RenameScreen,
    SessionChoice,
    SessionList,
    SessionPanel,
    SessionRowAction,
    SessionSelected,
    SessionsScreen,
    SidebarAction,
    SplashScreen,
    StatusBar,
    TranscriptView,
    TurnStatus,
    at_token,
    command_token,
    fuzzy_score,
)

MAX_HISTORY = 100

SKILL_PAGE = 10
"""Skills rendered per page in the `@` list, matching the web panel.

Scrolling past the last row (or pressing ↓ on it) appends the next page; the
footer line reports how many are left.
"""

SESSION_LIST_LIMIT = 30
"""Sessions fetched at startup — the sidebar needs a screenful, not the archive.

The picker pages backwards from this same page size (30 per request), so opening
it never re-fetches what startup already loaded.
"""


def _raw_rows(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _wire_sessions(value: Any) -> list[SessionData]:
    """Tolerant ``[{...}]`` → ``[SessionData]`` (a broken row is skipped)."""

    if not isinstance(value, list):
        return []
    return [SessionData.from_wire(item) for item in value if isinstance(item, dict)]


def _project_add_error(exc: Exception) -> str:
    """One registration refusal → the line the add panel shows.

    * ``403 local_only`` — the daemon only accepts this over loopback, so the
      TUI is talking to another machine (relay / remote). It says so instead of
      printing the raw ``HTTP 403``.
    * any other 4xx with a server message — the daemon explained itself (the
      directory does not exist, ``/`` is too broad); shown verbatim.
    * everything else — the generic line with the detail appended.
    """

    status = getattr(exc, "status_code", None)
    code = getattr(exc, "code", None)
    body = getattr(exc, "body", None)
    message = ""
    if isinstance(body, dict):
        message = str(body.get("message") or body.get("detail") or "").strip()
    if code == "local_only" or (status == 403 and not message):
        return t("tui.project.addLocalOnly")
    if isinstance(status, int) and 400 <= status < 500 and message:
        return message
    return t("tui.project.addFailed", detail=str(exc))


def _match_project(rows: Sequence[dict[str, Any]], term: str) -> dict[str, Any] | None:
    """Resolve ``/project <name|id|path>`` against the service's own rows.

    Exact id, exact path, exact name, then a **unique** prefix of either — an
    ambiguous prefix resolves to nothing (showing the wrong project's sessions is
    worse than asking the user to be more specific).
    """

    needle = term.strip()
    if not needle:
        return None
    for row in rows:
        if str(row.get("id") or "") == needle:
            return row
    path = needle.rstrip("/")
    for row in rows:
        if str(row.get("path") or "").rstrip("/") == path:
            return row
    folded = needle.casefold()
    for row in rows:
        if str(row.get("name") or "").casefold() == folded:
            return row
    prefixed = [
        row
        for row in rows
        if str(row.get("name") or "").casefold().startswith(folded)
        or str(row.get("id") or "").casefold().startswith(folded)
    ]
    return prefixed[0] if len(prefixed) == 1 else None


LOAD_EARLIER_PAGE = 50
"""Messages per history page (snapshot?limit= and messages?before=)."""

PROMPT_QUEUE_MAX = 10
"""The service's per-session queue cap (contract §28): the 11th is 429."""

MOTION_FRAME_MS = 100
"""Loading-row repaint cadence (10 fps), only while something is in flight."""

_BUSY_SECONDS_RE = re.compile(r'(?:running_ms"?\s*:\s*(\d+)|\((\d+)s\))', re.IGNORECASE)

_MODEL_LABELS: dict[str, str] | None = None
"""``provider/model`` → display name, read from ``providers.json`` once."""


def _catalog_model_labels() -> dict[str, str]:
    """Friendly model names for the status row (cached for the process).

    Read-only and fully guarded: a corrupt catalogue just means the row shows
    the model id, which is still correct.
    """

    global _MODEL_LABELS
    if _MODEL_LABELS is not None:
        return dict(_MODEL_LABELS)
    labels: dict[str, str] = {}
    try:
        from nini_core import providers as catalog

        config = catalog.load()
        for provider_id, provider in getattr(config, "providers", {}).items():
            for model in getattr(provider, "models", []):
                name = getattr(model, "name", None)
                model_id = getattr(model, "id", None)
                if name and model_id:
                    labels[f"{provider_id}/{model_id}"] = name
    except Exception:  # noqa: BLE001 — labels are cosmetic, never fatal
        labels = {}
    _MODEL_LABELS = labels
    return dict(labels)


def _busy_seconds(exc: BaseException) -> int | None:
    """Whole seconds a ``409 session_busy`` turn has been running, if reported."""

    detail = str(getattr(exc, "detail", "") or "") + " " + str(exc)
    match = _BUSY_SECONDS_RE.search(detail)
    if match is None:
        return None
    if match.group(1) is not None:
        return max(0, int(match.group(1)) // 1000)
    return max(0, int(match.group(2)))


def _cleared_items(result: Any) -> list[dict[str, Any]]:
    """``abort``'s ``cleared`` list as ``[{queue_id, text}]`` (tolerant)."""

    if not isinstance(result, dict):
        return []
    cleared = result.get("cleared")
    if not isinstance(cleared, list):
        return []
    return [dict(item) for item in cleared if isinstance(item, dict)]


def _snippet(text: str, limit: int = 40) -> str:
    """One-line, first-``limit``-character summary for queue / cleared rows."""

    flat = " ".join((text or "").split())
    return flat if len(flat) <= limit else flat[:limit] + "…"


def _loop_state_of(raw: object) -> dict[str, Any] | None:
    """`{loop: state}` / a bare state → the cached dict (`None` = no run)."""

    if not isinstance(raw, Mapping):
        return None
    loop = raw.get("loop")
    if isinstance(loop, Mapping):
        return dict(loop)
    if "goal" in raw or "session" in raw or "status" in raw:
        return dict(raw)
    return None


class NiniTUIApp(App[None]):
    """`nini` with no subcommand: pick a session, type, watch the agent work."""

    CSS_PATH = "app.tcss"
    TITLE = "Nini"
    ENABLE_COMMAND_PALETTE = False
    """Our palette is ``command.palette.show`` (ctrl+p); disable the built-in one."""

    ALLOW_SELECT = True
    """Dragging selects real text; ``TranscriptView.get_selection`` maps it back
    to the rendered lines, and ``ctrl+c`` copies it instead of quitting."""

    BINDINGS: list[Any] = []
    """Every binding is generated from :class:`Keymap` in ``__init__``."""

    def get_theme_variable_defaults(self) -> dict[str, str]:
        """Expose our palette to ``app.tcss`` / ``DEFAULT_CSS`` as ``$nini-*``.

        Textual calls this while building the stylesheet, i.e. *inside*
        ``App.__init__`` — ``self._palette`` is therefore resolved before
        ``super().__init__()`` in :meth:`__init__`.
        """

        return self._palette.css_variables()

    @property
    def palette_name(self) -> str:
        """``dark`` / ``light`` — the palette this app paints with."""

        return self._theme_name

    def __init__(
        self,
        *,
        client: TuiClient | None = None,
        config: Any | None = None,
        service_url: str | None = None,
        project: str = "",
        workspace_root: str = "",
        keymap: Keymap | None = None,
        reconnect_initial: float = 0.5,
        flush_interval: float = 0.04,
        splash: bool | None = None,
        splash_manual: bool = False,
    ) -> None:
        # Resolve the palette *before* ``App.__init__``: Textual queries
        # ``get_theme_variable_defaults()`` while building its stylesheet.
        self._theme_mode, self.theme_warning = pal.requested_theme(
            getattr(config, "appearance_theme", None)
        )
        self._theme_name = (
            self._theme_mode
            if self._theme_mode != "auto"
            else ("light" if pal.terminal_is_light() else "dark")
        )
        self._palette = pal.activate(self._theme_name)
        self._scrollbar_mode = getattr(config, "appearance_scrollbar", "auto")
        self._notices: list[str] = list(getattr(config, "warnings", []) or [])
        if self.theme_warning:
            self._notices.append(self.theme_warning)
        super().__init__()
        self._client = client
        self._config = config
        self._service_url = service_url
        #: Project label shown in the status bar (`name · /abs/root`).
        self.project = project
        #: The project's root; preferred over the daemon's `--workspace` so the
        #: bar shows the mapping the shell resolved (they are equal when we
        #: attach, but the bar must not display *some other* tree).
        self.workspace_root = workspace_root
        #: `/project` filter — the row ``{id, name, path, sessions}`` the TUI is
        #: scoped to, or ``None`` for "all projects".  Independent of the CLI's
        #: ``nini --project``: that one still only resolves the default project
        #: context (status label / project root), and this selection wins here.
        self.project_filter: dict[str, Any] | None = None
        #: The rows the last ``GET /api/projects`` returned (the picker resolves
        #: an id against these, never against the highlighted option text).
        self._project_cache: list[dict[str, Any]] = []
        self._project_gone_noticed = False
        """``404 project_not_found`` is reported once, not once per page."""
        self._project_notice_pending = False
        """A page fell back to "all projects"; the caller reports it after the list."""
        self._reconnect_initial = reconnect_initial
        self._flush_interval = flush_interval
        #: Entry length in ms: ``NINI_SPLASH_MS`` > ``[appearance] splash_ms`` >
        #: 1400.  An unreadable value falls back to the default with a warning
        #: (toasted below, next to the config warnings).
        self.splash_ms, splash_warnings = motion.resolve_splash_ms(
            getattr(config, "appearance_splash_ms", None)
        )
        self._notices.extend(splash_warnings)
        #: Entry overlay: ``None`` = auto (on for users, off under pytest),
        #: ``False`` for screenshots, and ``NINI_SPLASH=0`` always wins.
        #: ``splash_ms = 0`` means the same "off" as ``NINI_SPLASH=0``.
        self.splash_enabled = self.splash_ms > 0 and motion.splash_enabled(splash)
        #: Test hook: push the overlay but let the caller drive ``advance``
        #: frames instead of starting Textual's real-time interval.
        self._splash_manual = splash_manual
        self._splash_active = False
        self._splash_screen: Any | None = None

        self.store = TuiStore(
            retention=getattr(config, "local_retention", RETENTION_DEFAULT_MONTHS)
        )
        #: `/loop`（设计 §5）：运行态存在 `store.loop_state`（事件 + 响应）；
        #: 这里只放「待确认动作」—— 输入 `yes` 之前绝不发请求。
        self._loop_session: str | None = None
        self._loop_confirm: dict[str, str] | None = None
        # Contract §24: the daemon started from this environment honours
        # `NINI_MAX_ITERATIONS`; knowing it turns the progress bar determinate.
        # `server.hello` (or `turn.finished{iterations}`) can refine it later.
        self.store.max_iterations = env_max_iterations()
        self.pump: EventPump | None = None
        self.connection = "connecting"
        self.connection_detail = ""
        self.pointer = PointerCursor()
        """OSC 22 state: set only when the hovered *kind* flips."""
        self._hover_kind: str | None = None
        """What the pointer is over right now (``session`` / ``card`` / …)."""
        self._hover_shape = "default"
        """The OSC 22 shape for ``_hover_kind`` (``pointer`` / ``text`` / default)."""
        self.completion_blurred = False
        """Set by the prompt's ``on_blur``: the inline panel closed because of a click."""
        self._switch_generation = 0
        """Bumped per click; a late snapshot may not overwrite a newer one."""
        self.opening_session: str | None = None
        """Session whose snapshot is in flight (renders the opening line)."""
        self.opening_title = ""
        #: N140: a subagent transcript opens **read-only**.  While true the
        #: prompt refuses input and the banner shows `父标题 › label`.
        self.readonly = False
        self.readonly_crumb = ""
        self._readonly_parent: str | None = None
        self._opening_timer: Any | None = None
        self.bootstrap_done = asyncio.Event()
        self._session_allow: set[tuple[str, str]] = set()
        self._clients = 1
        #: `info.capabilities` — contract §32's `sessions.pin` lives here and in
        #: `server.hello`; keeping our own copy means a hello that omits the
        #: list cannot silently hide the pin entry.
        self.capabilities: list[str] = []
        #: `/api/info.agents` — ADR-0006 per-agent capability maps. Kept here
        #: (not on `store.server`) because `server.hello` replaces that dict.
        self.agents: Any = None
        self._bootstrapping = False
        self._exiting = False
        self._last_change: Change | None = None
        self._sidebar_ready = False
        self._notices_announced = False
        self._loading_earlier = False
        self._hint_plain = ""
        # -- entry / loading motion (MOTION.md) ---------------------------
        self._motion_timer: Any | None = None
        """10 fps repaint of the loading rows; alive only while one is shown."""
        self._awaiting_first_token = False
        """A prompt was sent and no token has landed yet (renders 等待模型…)."""
        self._waiting_shown = False
        # Turn status: one 10 fps interval while a turn runs (the status row
        # animates), and a single one-shot hold timer after it ends.  Idle keeps
        # no timer at all — the N72 CPU budget.
        self._turn_timer: Any | None = None
        self._fade_timer: Any | None = None
        self._turn_second: int | None = None
        """Last whole second painted onto running tool cards (1 Hz, not 10 Hz)."""

        # -- keymap / leader state machine ------------------------------
        self.keymap = keymap or Keymap.load()
        self.keymap_warnings = list(self.keymap.warnings)
        self._leader_deadline: float | None = None
        self._leader_timer: Any | None = None
        self._hint_extra = ""
        # Pin Textual's own theme to the same side as our palette: a mismatch
        # would recolour widget defaults (`$background`, `$text`) — e.g. a light
        # theme behind our black strips.  Our truecolor hex values still win.
        self.theme = "textual-light" if self._theme_name == "light" else "textual-dark"
        self._install_bindings()

        # -- prompt history / model preference --------------------------
        self._history: list[str] = []
        self._history_index: int | None = None
        self._history_draft = ""
        self._new_model: str | None = None
        self._agents: list[str] = ["default"]
        # Skills are fetched lazily on the first `@` (never at boot): a TUI start
        # stays at info + sessions, and a daemon without /api/skills costs one
        # failed request, not a broken picker.
        self._skills: list[dict[str, Any]] | None = None
        # Paging: which skills page is painted, the file rows of the current
        # query (kept so a page flip does not re-run the file search), and the
        # `@` token the rows were built for (a new query rewinds the page).
        self._skill_page = 0
        self._completion_files: list[dict[str, Any]] = []
        self._completion_token: tuple[int, str] | None = None
        self.ime_composing = False

    # ------------------------------------------------------------- bindings
    def _install_bindings(self) -> None:
        bindings: dict[str, str] = dict(self.keymap.single_bindings())
        # Transcript scrolling has to work *while the prompt has focus* — that is
        # where the cursor spends its life, and the old widget-scope bindings on
        # TranscriptView only fired after a click had stolen focus, which is why
        # scrolling read as "broken".  PageUp/PageDown are no-ops in a three-line
        # TextArea, so claiming them here costs nothing and wins the scroll.
        for action_id in ("messages.page_up", "messages.page_down"):
            for key in self.keymap.keys_for(action_id):
                if self.keymap.leader is not None and key == self.keymap.leader:
                    continue
                bindings.setdefault(key, action_id)
        for key, action_id in bindings.items():
            self._bindings.bind(key, f"dispatch({action_id!r})", priority=True)

    def check_action(self, action: str, parameters: tuple[object, ...]) -> bool | None:
        """Textual hook: keep global bindings out of modal dialogues."""

        if action != "dispatch":
            return None
        action_id = str(parameters[0]) if parameters else ""
        if action_id == LEADER_KEY_ACTION:
            return self.keymap.leader is not None and not self._modal_open()
        if self._modal_open():
            return False
        return True

    def action_dispatch(self, action_id: str) -> bool:
        """Entry point for every generated binding."""

        self.dispatch(action_id)
        return True

    def dispatch(self, action_id: str) -> None:
        if action_id == LEADER_KEY_ACTION:
            self._arm_leader()
            return
        # The sidebar filter owns Esc (clear + close) and Enter (open the
        # highlighted row) while it is visible: the global priority bindings
        # would otherwise abort the turn / submit the prompt from under it.
        if self._sidebar_search_visible():
            if action_id == "session.interrupt":
                self.sidebar.close_search()
                return
            if action_id == "session.new":
                self.sidebar.close_search()
        # With the ledger focused, End/Home move the row cursor instead of the
        # transcript (``end`` is an App-level priority binding).
        if isinstance(self.focused, SessionList):
            if action_id == "messages.bottom":
                self.query_one(SessionList).action_cursor_last()
                return
            if action_id == "messages.top":
                self.query_one(SessionList).action_cursor_first()
                return
        # `escape` is a *priority* app binding (interrupt the turn), so it never
        # reaches the prompt's own key handler. When the `@` panel is open, the
        # first Esc must close the panel instead of aborting the agent.
        if action_id == "session.interrupt" and self.completion_visible():
            self.file_complete.hide()
            return
        # §40: a decision card owns Esc while it is focused — it collapses the
        # card and submits nothing. Aborting the turn is the *second* Esc.
        if action_id == "session.interrupt" and self.question_bar.takes_escape():
            self.question_bar.handle_escape()
            return
        # A read-only subagent transcript has nothing to interrupt: Esc goes
        # back to the parent session (the only way out of the fold view).
        if action_id == "session.interrupt" and self.readonly and not self._modal_open():
            self._exit_readonly()
            return
        spec = action_spec(action_id)
        handler = getattr(self, spec.handler, None) if spec is not None else None
        if spec is None or handler is None:
            self._toast(t("tui.notImplemented", action=action_id))
            return
        handler(action_id)

    # ------------------------------------------------------------- compose
    def compose(self) -> ComposeResult:
        yield StatusBar()
        with Horizontal(id="work"):
            yield SessionPanel()
            with Vertical(id="chat"):
                yield Static(id="readonly-banner")
                yield TranscriptView()
                yield ApprovalBar()
                yield QuestionBar()
                yield QueuePanel()
                yield PromptNotice()
                yield CompletionPanel()
                yield PromptArea()
                yield TurnStatus()
                yield Static(id="hint")

    # -- widgets ---------------------------------------------------------
    @property
    def status_bar(self) -> StatusBar:
        return self.query_one(StatusBar)

    @property
    def sidebar(self) -> SessionPanel:
        return self.query_one(SessionPanel)

    @property
    def transcript(self) -> TranscriptView:
        return self.query_one(TranscriptView)

    @property
    def approval(self) -> ApprovalBar:
        return self.query_one(ApprovalBar)

    @property
    def question_bar(self) -> QuestionBar:
        return self.query_one(QuestionBar)

    @property
    def file_complete(self) -> CompletionPanel:
        return self.query_one(CompletionPanel)

    @property
    def prompt_notice(self) -> PromptNotice:
        return self.query_one(PromptNotice)

    @property
    def queue_panel(self) -> QueuePanel:
        return self.query_one(QueuePanel)

    @property
    def turn_status(self) -> TurnStatus:
        return self.query_one(TurnStatus)

    @property
    def turn_timer_active(self) -> bool:
        """True while the once-per-second running-timer is alive (tests)."""

        return self._turn_timer is not None

    @property
    def fade_timer_pending(self) -> bool:
        """True while the single 30 s fade timer is pending (tests)."""

        return self._fade_timer is not None

    @property
    def prompt(self) -> PromptArea:
        return self.query_one(PromptArea)

    # ------------------------------------------------------------ lifecycle
    def on_mount(self) -> None:
        wanted = "textual-light" if self._theme_name == "light" else "textual-dark"
        if self.theme != wanted or self.current_theme.dark != (self._theme_name == "dark"):
            self.theme = wanted
        for notice in self._notices:
            self._toast(notice, severity="warning")
        self.transcript.attach_store(self.store)
        self.transcript.set_scrollbar_mode(self._scrollbar_mode)
        self.sidebar.set_scrollbar_mode(self._scrollbar_mode)
        self._refresh_readonly_banner()
        self.prompt.focus()
        self._load_model_labels()
        self._refresh_all(force=True)
        self.call_after_refresh(self._refresh_hint)
        for warning in self.keymap_warnings:
            self.store.add_system_message(f"! {t('tui.keymapNotice', detail=warning)}")
            self._toast(t("tui.keymapNotice", detail=warning), severity="warning")
        if self.keymap_warnings:
            self._refresh_views(Change(structural=True))
        self.run_worker(self._bootstrap(), name="bootstrap", exclusive=True)
        # The entry overlay is painted *while* the service probe runs, so it
        # hides latency instead of adding to it.  Input is live underneath: the
        # first key skips the overlay and is inserted into the prompt.
        self._start_splash()

    # ------------------------------------------------------- entry / motion
    def _start_splash(self) -> None:
        if not self.splash_enabled or self._splash_active:
            return
        screen = SplashScreen(
            reduced=motion.reduced_motion(),
            truecolor=motion.truecolor_console(self.console),
            theme=self._theme_name,
            auto=not self._splash_manual,
            total_ms=self.splash_ms,
        )
        self._splash_screen = screen
        self._splash_active = True
        self.push_screen(screen)

    def finish_splash(self) -> None:
        """Skip or finish the entry: clear the overlay, never leave residue."""

        if not self._splash_active:
            return
        self._splash_active = False
        screen, self._splash_screen = self._splash_screen, None
        if screen is not None and self.screen is screen:
            try:
                self.pop_screen()
            except Exception:  # noqa: BLE001 — teardown
                pass
        try:
            self.prompt.focus()
        except Exception:  # noqa: BLE001 — not mounted yet
            pass

    @property
    def splash_active(self) -> bool:
        return self._splash_active

    @property
    def motion_timer_active(self) -> bool:
        """True while the loading rows are animating (tests: False when idle)."""

        return self._motion_timer is not None

    def waiting_for_first_token(self) -> bool:
        """A prompt was sent and the model has not produced a token yet."""

        if not self._awaiting_first_token:
            return False
        return self.store.turn_is_running() and self.store.turn_state == "thinking"

    def waiting_elapsed_ms(self) -> int:
        return int(self.store.turn_elapsed_ms() or 0)

    def _motion_kind(self) -> str | None:
        if self._exiting:
            return None
        if self.opening_session:
            return "opening"
        # The timer is armed *by* this method, so it can fire one last time while
        # the app tears down: children are removed before ``on_unmount`` runs, and
        # `query_one` then raises `NoMatches`.  Nothing is animating any more, so
        # the tick reports "idle" and stops itself instead of failing the run.
        try:
            earlier = self.transcript.earlier_state
        except Exception:  # noqa: BLE001 — transcript already unmounted
            return None
        if earlier == "loading":
            return "earlier"
        if self.waiting_for_first_token():
            return "waiting"
        # A background job / subagent can outlive its turn: keep the marker rows
        # moving on the motion timer when no turn timer is running.
        if not self.store.turn_is_running():
            try:
                if self.transcript.has_live_markers():
                    return "markers"
            except Exception:  # noqa: BLE001 — transcript already unmounted
                return None
        return None

    def _sync_motion(self) -> None:
        """Start/stop the loading timer and keep the waiting row in the layout."""

        if self._awaiting_first_token and (
            not self.store.turn_is_running() or self.store.turn_state != "thinking"
        ):
            # First token (or a tool) arrived, or the turn ended: the waiting
            # line has done its job.  A later return to `thinking` is not a
            # first token any more and must not resurrect it.
            self._awaiting_first_token = False
        waiting = self.waiting_for_first_token()
        if waiting != self._waiting_shown:
            self._waiting_shown = waiting
            try:
                self.transcript.refresh_content(structural=True)
            except Exception:  # noqa: BLE001 — before mount / teardown
                pass
        if self._motion_kind() is None:
            self._stop_motion_timer()
            return
        if self._motion_timer is None:
            self._motion_timer = self.set_interval(MOTION_FRAME_MS / 1000, self._tick_motion)

    def _stop_motion_timer(self) -> None:
        timer, self._motion_timer = self._motion_timer, None
        if timer is not None:
            try:
                timer.stop()
            except Exception:  # noqa: BLE001 — already stopped
                pass

    def _tick_motion(self) -> None:
        if self._motion_kind() is None:
            self._stop_motion_timer()
            return
        try:
            self.transcript.tick_motion(time.monotonic() * 1000.0)
        except Exception:  # noqa: BLE001 — the rows are cosmetic
            self._stop_motion_timer()
            return

    async def _bootstrap(self) -> None:
        if self._bootstrapping:
            return
        self._bootstrapping = True
        try:
            client = self._ensure_client()
            info = await client.info()
            if isinstance(info, dict):
                self.store.server = dict(info)
                role = info.get("actor_role")
                self.store.actor_role = role if isinstance(role, str) and role else None
                caps = info.get("capabilities")
                if isinstance(caps, list):
                    self.capabilities = [str(item) for item in caps if isinstance(item, str)]
                # §4: no `questions` bit (older daemon) → no decision-card UI at
                # all. The store drops a stray event instead of rendering a card.
                self.store.questions_enabled = questions_capable(self.capabilities)
                # ADR-0006: the per-agent maps ride on `/api/info.agents`; keep
                # them across `server.hello` (which replaces `store.server`).
                if isinstance(info.get("agents"), (dict, list)):
                    self.agents = info.get("agents")
                # `/api/info` carries the live budget (§24); the ws hello may
                # not.  Either way the bar goes determinate only when told.
                self.store.set_max_iterations(info.get("max_iterations"))
                workspace = info.get("workspace")
                if isinstance(workspace, str) and workspace:
                    self.store.workspace = workspace
                if self.workspace_root:
                    self.store.workspace = self.workspace_root
            if supports(client, "page_sessions"):
                # Startup uses the same keyset page the picker resumes from, so
                # opening the panel continues *after* these 30 rows instead of
                # fetching page one again. `pinned` is a separate block
                # (contract §32): the service keeps those rows out of `items`,
                # so merging it here is what keeps pinned sessions in the
                # sidebar at all. No `/project` filter exists yet at boot.
                self._apply_session_payload(await self._page_sessions())
            else:
                sessions = await client.list_sessions(limit=SESSION_LIST_LIMIT)
                self.store.set_sessions(sessions)
                self.store.sessions_has_more = False
                self.store.sessions_cursor = None
            # The list is the whole startup payload. No snapshot, no messages:
            # a transcript is fetched only when the reader opens a session (the
            # main pane shows the welcome state until then).
            await self._load_clients()
            self._refresh_all(force=True)
            self._start_pump()
            self._set_connection("connected")
            self._announce_startup_warnings()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 — the UI must survive a dead service
            self._set_connection("disconnected", f"{type(exc).__name__}: {exc}")
            self._announce_startup_warnings()
            if not self._exiting:
                self.set_timer(2.0, self._retry_bootstrap)
        finally:
            self._bootstrapping = False
            self.bootstrap_done.set()

    def _announce_startup_warnings(self) -> None:
        """System messages survive ``load_snapshot`` only if added after it."""

        if not self._notices or self._notices_announced:
            return
        self._notices_announced = True
        for notice in self._notices:
            self.store.add_system_message(f"! {notice}")
        self._refresh_views(Change(structural=True))

    def _retry_bootstrap(self) -> None:
        if self._exiting:
            return
        self.run_worker(self._bootstrap(), name="bootstrap", exclusive=True)

    def _ensure_client(self) -> TuiClient:
        if self._client is not None:
            return self._client
        if self._config is None:
            from nini_cli.config import load_config

            self._config = load_config()
        from nini_cli.cli_util import service_token

        url = self._service_url or self._config.service_url
        self.store.default_model = getattr(self._config, "default_model", "") or ""
        self._client = make_client(url, token=service_token())
        return self._client

    # ------------------------------------------------------ model labels
    def _load_model_labels(self) -> None:
        """``provider/model`` → display name from ``providers.json`` (one read).

        The status row shows ``Build · DeepSeek V4.1 Flash · deepseek-mainland``
        like opencode instead of the raw id.  A missing / broken catalogue is not
        an error: the row falls back to the ref's own id.
        """

        if self.store.model_display:
            return
        self.store.model_display = _catalog_model_labels()

    def _start_pump(self) -> None:
        if self.pump is not None:
            return
        self.pump = EventPump(
            self._ensure_client(),
            self.store,
            on_change=self._on_change,
            on_status=self._on_status,
            on_resync=self._resync,
            flush_interval=self._flush_interval,
            initial_backoff=self._reconnect_initial,
        )
        self.pump.start()

    async def _on_key(self, event: events.Key) -> None:
        """Type-through: a printable key in a panel goes back to the prompt.

        Clicking the transcript / sidebar focuses that panel (so PgUp and arrows
        work), but the next character must not be swallowed by a widget: focus
        returns to the prompt and the character is inserted verbatim.

        During the entry overlay the first key is never lost either: it skips
        the splash and, when printable, is typed into the prompt immediately.
        """

        if self._splash_active:
            self.finish_splash()
            if event.is_printable and event.character and not self._modal_open():
                try:
                    self.type_through(event.character)
                except Exception:  # noqa: BLE001 — fall back to normal handling
                    return
                event.stop()
                event.prevent_default()
            return
        if (
            event.is_printable
            and not self._modal_open()
            and isinstance(self.focused, (TranscriptView, SessionList))
        ):
            try:
                self.type_through(event.character or "")
            except Exception:  # noqa: BLE001 — fall back to normal handling
                return
            event.stop()
            event.prevent_default()
            return
        # No `super()`: Textual dispatches `_on_key` for *every* class in the
        # MRO, so App._on_key runs by itself and would otherwise fire a binding
        # twice.

    def push_screen(self, *args: Any, **kwargs: Any) -> Any:
        self._clear_hover()
        return super().push_screen(*args, **kwargs)

    def pop_screen(self, *args: Any, **kwargs: Any) -> Any:
        self._clear_hover()
        result = super().pop_screen(*args, **kwargs)
        # The pointer never moved, but the thing under it changed: re-classify
        # so closing a panel leaves the I-beam / hand exactly where it belongs.
        self.call_after_refresh(self._restore_pointer)
        return result

    async def on_unmount(self) -> None:
        self._clear_hover()
        self._exiting = True
        self._clear_leader()
        self._stop_turn_timer()
        self._stop_motion_timer()
        self._cancel_fade_timer()
        self._splash_active = False
        if self.pump is not None:
            await self.pump.stop()
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception:  # noqa: BLE001 — teardown is best effort
                pass

    # -------------------------------------------------------- leader machine
    @property
    def leader_armed(self) -> bool:
        return self._leader_deadline is not None

    def _arm_leader(self) -> None:
        if self.keymap.leader is None:
            self._toast(t("tui.leader.disabled"))
            return
        self._clear_leader()
        timeout = self.keymap.leader_timeout_ms / 1000
        self._leader_deadline = time.monotonic() + timeout
        self._leader_timer = self.set_timer(timeout, self._leader_expired)
        self._set_hint_extra(self.keymap.leader_hint())

    def _clear_leader(self) -> None:
        self._leader_deadline = None
        if self._leader_timer is not None:
            try:
                self._leader_timer.stop()
            except Exception:  # noqa: BLE001 — a fired timer cannot be stopped
                pass
            self._leader_timer = None

    def _leader_expired(self) -> None:
        self._leader_timer = None
        if self._leader_deadline is None:
            return
        self._leader_deadline = None
        self._set_hint_extra(t("tui.leader.timeout"))

    async def on_event(self, event: events.Event) -> None:
        """Intercept the key after a leader press *before* the prompt sees it.

        Copy keys live here too: the focused ``PromptArea`` handles ``ctrl+c``
        as "clear the draft" before the app's own key handler ever runs, so a
        drag-selected transcript would be discarded instead of copied.  With a
        selection, ``ctrl+c`` (and ``ctrl+shift+c``) copy and stop right here.
        """

        if isinstance(event, events.Key) and not event.is_forwarded:
            if not self._splash_active and event.key in ("ctrl+c", "ctrl+shift+c"):
                selection = self._selection_text()
                if selection:
                    self._copy_payload(selection)
                    event.stop()
                    event.prevent_default()
                    return
                if event.key == "ctrl+shift+c":
                    self._act_copy()
                    event.stop()
                    event.prevent_default()
                    return
            if self._leader_deadline is not None:
                if self._consume_leader_key(event):
                    return
        await super().on_event(event)

    def _consume_leader_key(self, event: events.Key) -> bool:
        deadline = self._leader_deadline
        if deadline is None:
            return False
        if time.monotonic() > deadline:
            # The window closed after the timer was due but before its callback
            # ran (a busy loop can let a keystroke win that race). The leader is
            # dead, so this is an ordinary keystroke — swallow it and the user
            # loses the first character they typed after the timeout.
            self._clear_leader()
            self._set_hint_extra(t("tui.leader.timeout"))
            return False
        self._clear_leader()
        event.stop()
        event.prevent_default()
        key = event.key
        if key == self.keymap.leader:
            self._set_hint_extra(t("tui.leader.cancelled"))
            return True
        # ADR-0007 §8: `ctrl+x enter` forces `delivery:"queue"`. It stays out
        # of the action table on purpose — with no `prompt.steer` capability the
        # chord resolves to nothing, so today's keymap is unchanged.
        if key == "enter" and self.steer_capable():
            self._set_hint_extra("")
            self._act_submit_queue()
            return True
        action = self.keymap.leader_bindings().get(key)
        if action is None:
            self._set_hint_extra(t("tui.leader.unbound", key=key))
            return True
        self._set_hint_extra("")
        self.dispatch(action)
        return True

    # -------------------------------------------------------------- stream
    def _on_status(self, state: str, detail: str = "") -> None:
        self._set_connection(state, detail)

    def _set_connection(self, state: str, detail: str = "") -> None:
        self.connection = state
        self.connection_detail = detail
        self._refresh_status()
        if state == "connected":
            self.call_later(self._refresh_clients_from_service)
            # A reconnect may have missed ``prompt.queued`` / ``queue.cleared``
            # while the socket was down: one GET restores the queue rows.
            self.call_later(self._reload_queue)
            # Same for a decision card raised while we were away (§40).
            self.call_later(self._reload_questions)

    def _on_change(self, change: Change) -> None:
        if change.notices:
            for notice in change.notices:
                self.store.add_system_message(f"! {notice}")
        self._last_change = change
        self._refresh_views(change)
        self._sync_permissions()

    async def _resync(self) -> None:
        session_id = self.store.active_session
        if not session_id or not self.store.has_transcript(session_id):
            return
        try:
            payload = await self._fetch_snapshot_page(session_id)
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message("! " + t("tui.rebuildFailed", detail=exc))
            self._refresh_views(Change(structural=True))
            return
        self.store.load_snapshot(payload, session_id=session_id, reset_cursor=True)
        self.store.add_system_message("· " + t("tui.rebuilt"))
        self._refresh_all(force=True)
        self.transcript.go_bottom()

    # -------------------------------------------------- lazy history loading
    async def _fetch_snapshot_page(self, session_id: str) -> dict[str, Any]:
        """Newest page of one session (``snapshot?limit=``), falling back whole.

        The fallback keeps protocol doubles and older services working: they
        answer without paging fields, which ``load_snapshot`` reads as "this is
        the entire transcript" (so no "load earlier" row appears).
        """

        client = self._ensure_client()
        if supports(client, "snapshot_page"):
            return await client.snapshot_page(  # type: ignore[attr-defined]
                session_id, limit=LOAD_EARLIER_PAGE
            )
        return await client.snapshot(session_id)

    def on_load_earlier(self, message: LoadEarlier) -> None:
        """The transcript reached the top (or the row was clicked): fetch a page."""

        self.run_worker(self.load_earlier_now(), name="earlier", exclusive=True)

    async def load_earlier_now(self) -> bool:
        """Fetch exactly one older page for the active session.

        Returns True when a page was appended. Public and awaitable so the bench
        and screenshot scripts can drive paging deterministically; the UI reaches
        it through the ``LoadEarlier`` message.
        """

        session_id = self.store.active_session
        window = self.store.window(session_id)
        if session_id is None or window is None or not self.store.has_more_older(session_id):
            self.transcript.set_earlier_state("idle")
            return False
        if self.store.loaded_count(session_id) >= self.store.message_limit:
            # At the cap: one more page could only be released again. Stop asking
            # (and say so in the top row) instead of burning a request per scroll.
            window.capped = True
            self.transcript.set_earlier_state("idle")
            self._refresh_hint()
            return False
        before = window.oldest_seq
        client = self._ensure_client()
        self._loading_earlier = True
        self.transcript.set_earlier_state("loading")
        self._sync_motion()
        try:
            if not supports(client, "messages_page"):
                raise RuntimeError("this client cannot page history")
            payload = await client.messages_page(  # type: ignore[attr-defined]
                session_id, limit=LOAD_EARLIER_PAGE, before=before
            )
        except Exception as exc:  # noqa: BLE001 — the row offers a retry
            # The row itself is the error surface (click = retry); a transcript
            # line here would count as a message and skew the loaded counter.
            self.transcript.set_earlier_state("error")
            self._sync_motion()
            self._toast(t("tui.loadEarlierFailed", detail=exc), severity="warning")
            return False
        finally:
            self._loading_earlier = False
        if self.store.active_session != session_id:
            # The reader switched sessions while the page was in flight.
            return False
        change = self.store.prepend_page(payload, session_id=session_id)
        self.transcript.set_earlier_state("idle")
        self._sync_motion()
        self.transcript.refresh_content(structural=True, preserve_anchor=True)
        self._refresh_status()
        self._refresh_hint()
        for notice in change.notices:
            self._toast(notice, severity="warning")
        return change.structural

    # ------------------------------------------------------------- refresh
    def _refresh_views(self, change: Change | None = None) -> None:
        change = change or Change()
        self._refresh_status()
        if change.sessions_changed or not self._sidebar_ready:
            self._refresh_sidebar()
        if change.queue_changed:
            self._refresh_queue()
        if change.turn_changed:
            if self.store.turn_is_running():
                self._turn_second = None
            self._sync_turn_status()
        elif change.queue_changed and self.store.turn_is_running():
            # The right edge of the status row advertises `alt+enter 插队` only
            # while something is queued — so a queue change repaints it.
            self._sync_turn_status()
        self.transcript.refresh_content(
            change.touched_messages,
            structural=change.structural,
            policy=change.policy_changed,
            steers=change.steer_changed,
        )
        if change.permissions_changed:
            # §4 `approved` is a live-only overlay on the folded rows: a decision
            # does not change the block sequence, so only those rows repaint.
            self.transcript.refresh_approvals()
        if change.questions_changed:
            self._refresh_question()
        self._refresh_hint()
        self._refresh_approval()
        self._sync_motion()

    def _refresh_all(self, *, force: bool = False, preserve_anchor: bool = False) -> None:
        self._refresh_status()
        self._refresh_sidebar()
        self._refresh_queue()
        self._sync_turn_status()
        self.transcript.attach_store(self.store)
        self.transcript.refresh_content(
            force=force, structural=True, preserve_anchor=preserve_anchor
        )
        self._refresh_hint()
        self._refresh_approval()
        self._refresh_question()
        self._sync_motion()

    def _refresh_status(self) -> None:
        workspace = self._project_path() or self.workspace_root or self.store.workspace
        if not workspace:
            session = self.store.active
            workspace = (session.cwd if session and session.cwd else "") or "(local)"
        self.status_bar.update_view(
            workspace=workspace,
            project=self.project,
            project_filter=self._filter_label() if self.project_filter else "",
            model=self.store.model_name(),
            connection=self.connection,
            seq=self.store.last_seq,
            detail=self.connection_detail,
            focus=self._focus_label(),
            queue=self.store.queue_count(),
        )
        self._sync_prompt_chrome()

    def _sync_prompt_chrome(self) -> None:
        """One box around the prompt: brand while a turn runs, faint offline.

        ``:focus`` in the widget's CSS already paints the active state; the two
        classes here cover what CSS cannot see.  There is no transition in a
        terminal — the box is simply one of three colours, and the send badge
        rides the same two flags (docs/brand/COMPOSER.md).
        """

        try:
            self.prompt.set_chrome(
                running=self.store.turn_is_running(),
                offline=self.connection == "disconnected",
            )
        except Exception:  # noqa: BLE001 — not mounted yet / teardown
            return

    # ------------------------------------------------------------- focus / hover
    def _focus_label(self) -> str:
        """Where the next keystroke goes — shown as ``▸ 输入`` in the status bar."""

        focused = self.focused
        if isinstance(focused, PromptArea):
            return t("tui.focus.prompt")
        if isinstance(focused, TranscriptView):
            return t("tui.focus.chat")
        if isinstance(focused, SessionList):
            return t("tui.focus.sessions")
        if isinstance(focused, ApprovalBar):
            return t("tui.focus.approval")
        if isinstance(focused, QuestionBar):
            return t("tui.focus.question")
        return ""

    def on_descendant_focus(self, event: Any) -> None:
        self._refresh_status()

    def on_descendant_blur(self, event: Any) -> None:
        self._refresh_status()

    def type_through(self, character: str) -> None:
        """Focus the prompt and insert one character (click-through typing)."""

        if self.readonly:
            self._toast(t("tui.readonly.blocked"), severity="warning")
            return
        self.prompt.focus()
        if character:
            self.prompt.insert(character)

    def hover_enter(self, kind: str, hint: str, *, shape: str = "pointer") -> None:
        """The pointer entered a target of type ``kind``.

        ``shape`` is the OSC 22 pointer: ``pointer`` (hand) for clickable rows,
        cards and buttons, ``text`` (I-beam) for anything you type into.  An
        input must **never** be ``pointer`` — a hand promises "this opens", a
        click there actually drops a caret.

        Only a *(kind, shape)* change writes OSC 22 or repaints the status
        affordance; sliding along one session row / across one card costs
        nothing.
        """

        if kind == self._hover_kind and shape == self._hover_shape:
            self._set_hover_hint(hint)
            return
        self._hover_kind = kind
        self._hover_shape = shape
        self.pointer.set_shape(self, shape)
        self._set_hover_hint(hint)

    def hover_leave(self) -> None:
        self._set_hover_hint("")
        if self._hover_kind is None and self._hover_shape == "default":
            return
        self._hover_kind = None
        self._hover_shape = "default"
        self.pointer.reset(self)

    # -- one classifier for the whole screen (OSC 22) --------------------
    def on_mouse_move(self, event: Any) -> None:
        """Every mouse move goes through one classifier.

        Per-widget ``on_mouse_move`` handlers only own their *visual* state (a
        row tint, a card plate): deciding the cursor in five widgets made
        "moved from a card to prose" leave a hand behind, because a widget that
        never saw its own hover enter also never saw a leave.  The shape is
        derived from what is under the pointer *now*, so the state machine can
        only move forward.
        """

        self._track_pointer(event)

    def _track_pointer(self, event: Any) -> None:
        x = getattr(event, "screen_x", None)
        y = getattr(event, "screen_y", None)
        if x is None or y is None:
            x, y = self.mouse_position
        widget = getattr(event, "widget", None)
        if widget is None:
            try:
                widget, _ = self.screen.get_widget_at(x, y)
            except Exception:  # noqa: BLE001 — outside the layout
                self.hover_leave()
                return
        target = self._pointer_target(widget, x, y)
        if target is None:
            self.hover_leave()
        else:
            kind, hint, shape = target
            self.hover_enter(kind, hint, shape=shape)

    def _pointer_target(self, widget: Any, x: float, y: float) -> tuple[str, str, str] | None:
        """``(kind, hint, shape)`` for the widget under ``(x, y)``, or ``None``.

        The decision lives in one table (``tui/pointer_targets.py``) so a new
        panel is one row there, never another branch here.
        """

        return target_at(widget, x, y)

    def _restore_pointer(self) -> None:
        """Re-classify the widget under the (unchanged) pointer position.

        Called after a modal closes: the shape was reset to ``default`` on push,
        and without a new mouse move the terminal would keep the arrow even
        though the pointer is back over the prompt / a session row.
        """

        try:
            x, y = self.mouse_position
            widget, _ = self.screen.get_widget_at(x, y)
        except Exception:  # noqa: BLE001 — no layout / no pointer
            self.hover_leave()
            return
        target = self._pointer_target(widget, x, y)
        if target is None:
            self.hover_leave()
        else:
            kind, hint, shape = target
            self.hover_enter(kind, hint, shape=shape)

    def on_mouse_down(self, event: Any) -> None:
        """A click anywhere outside the inline panel puts it away.

        The `/` `@` completer is docked above the prompt and never owns focus,
        so clicking the transcript, the sidebar or the header has to clear it;
        the prompt keeps the caret (typing continues into the same draft).

        This runs on *mouse down* — before Textual has settled the new focus —
        so the panel is still visible here even though the prompt's blur is
        already queued; the caret is put back explicitly.
        """

        if not self.file_complete.visible:
            # A blur (focus leaving the prompt because of this very click) hides
            # the panel before this handler runs; the composer still gets the
            # caret back, so the next keystroke edits the same draft.
            if getattr(self, "completion_blurred", False):
                self.completion_blurred = False
                widget = getattr(event, "widget", None)
                try:
                    chain = list(widget.ancestors_with_self) if widget is not None else []
                except Exception:  # noqa: BLE001
                    chain = []
                if not any(isinstance(node, (PromptArea, CompletionPanel)) for node in chain):
                    self.prompt.focus()
            return
        self.completion_blurred = False
        widget = getattr(event, "widget", None)
        try:
            chain = list(widget.ancestors_with_self) if widget is not None else []
        except Exception:  # noqa: BLE001
            chain = []
        if any(isinstance(node, (PromptArea, CompletionPanel)) for node in chain):
            return
        self.hide_completion()
        self.prompt.focus()

    def _selection_text(self) -> str:
        """The drag-selected text on the current screen ("" when nothing selected)."""

        try:
            text = self.screen.get_selected_text() or ""
        except Exception:  # noqa: BLE001 — before mount / no screen
            return ""
        return text if text.strip() else ""

    def _copy_payload(self, text: str, *, done_key: str = "tui.copied") -> bool:
        """Copy text and toast the count; False when no clipboard channel worked."""

        if not text:
            self._toast(t("tui.nothingToCopy"), severity="warning")
            return False
        method = copy_text(self, text)
        if method is None:
            self._toast(t("tui.copyFailed", detail="clipboard"), severity="error")
            return False
        self._toast(t(done_key, count=len(text)))
        return True

    def _act_copy(self, action_id: str = "") -> None:
        """`/copy` and ctrl+shift+c: selection first, last reply as the fallback."""

        text = self._selection_text() or self._last_assistant_text()
        if not text:
            self._toast(t("tui.nothingToCopy"), severity="warning")
            return
        self._copy_payload(text)

    def _set_hover_hint(self, hint: str) -> None:
        try:
            self.status_bar.set_hover_hint(hint)
        except Exception:  # noqa: BLE001 — status bar is cosmetic
            return

    def _clear_hover(self) -> None:
        """Drop any hover state and restore the arrow (one writer: ``hover_leave``)."""

        self.hover_leave()

    async def _on_app_blur(self, event: events.AppBlur) -> None:
        await super()._on_app_blur(event)
        # Terminal lost focus: never leave a hand cursor behind.
        self._clear_hover()

    async def _on_app_focus(self, event: events.AppFocus) -> None:
        await super()._on_app_focus(event)
        self._refresh_status()

    def _refresh_sidebar(self) -> None:
        self.sidebar.update_view(
            self.store,
            self._clients,
            workspace_root=self._sidebar_root(),
            can_pin=self.pin_capable(),
        )
        self._sidebar_ready = True

    def _sidebar_search_visible(self) -> bool:
        try:
            return self.sidebar.search_visible
        except Exception:  # noqa: BLE001 — before mount / teardown race
            return False

    # ---------------------------------------------------- per-agent capability
    def agent_catalogue(self) -> object:
        """`/api/info.agents` (`{items, default}`) — `None` on a single agent.

        The TUI reads it from the server snapshot the stream/store already
        holds; nothing new is fetched (an older daemon simply has no key, which
        means "unknown ⇒ every entry stays on").
        """

        server = self.store.server if isinstance(self.store.server, dict) else {}
        return self.agents if self.agents is not None else server.get("agents")

    def active_agent(self, session: SessionData | None = None) -> str | None:
        sess = session if session is not None else self.store.active
        return agent_id_of(sess)

    def agent_supports(self, feature: str, session: SessionData | None = None) -> bool:
        """Per-agent gate for a named feature (`model` / `pin` / …)."""

        return feature_supported(self.agent_catalogue(), self.active_agent(session), feature)

    def agent_unavailable(self, feature: str, session: SessionData | None = None) -> str | None:
        """The one line a disabled entry shows, or `None` when it is available."""

        if self.agent_supports(feature, session):
            return None
        return t("tui.agent.unsupported", feature=t(f"tui.feature.{feature}"))

    def subagents_supported(self, session: SessionData | None = None) -> bool:
        """ADR-0006: does this session's agent have `sessions.subagents`?"""

        return self.agent_supports("subagents", session)

    def pin_capable(self) -> bool:
        """Contract §32 pin is opt-in: advertise bit *and* client method.

        A service that does not advertise ``sessions.pin`` gets no pin entry at
        all (an older daemon has no ``pinned_at``); the method check keeps a
        protocol double that only implements the read side from showing one.
        """

        capabilities = set(self.capabilities)
        server = self.store.server if isinstance(self.store.server, dict) else {}
        advertised = server.get("capabilities")
        if isinstance(advertised, list):
            capabilities.update(str(item) for item in advertised if isinstance(item, str))
        if "sessions.pin" not in capabilities:
            return False
        client = self._client
        return client is not None and supports(client, "set_pin")

    def steer_capable(self) -> bool:
        """ADR-0007: is mid-turn delivery available on this daemon + client?

        Both halves matter: the service must advertise ``prompt.steer`` in
        ``/api/info`` and the client seam must know the steer entry point.  When
        either is missing the TUI keeps today's behaviour byte for byte — busy
        Enter queues, there are no chips, no new keys, no ``delivery`` field.
        """

        capabilities = set(self.capabilities)
        server = self.store.server if isinstance(self.store.server, dict) else {}
        advertised = server.get("capabilities")
        if isinstance(advertised, list):
            capabilities.update(str(item) for item in advertised if isinstance(item, str))
        if "prompt.steer" not in capabilities:
            return False
        # ADR-0006: the union bit is not this conversation's agent.
        if not self.agent_supports("steer"):
            return False
        client = self._client
        return client is not None and supports(client, "prompt_steer")

    def _primary_key(self, action_id: str) -> str:
        display = self.keymap.display(action_id)
        return display.split(" / ")[0]

    def primary_key(self, action_id: str) -> str:
        """Public spelling for widgets that render a key hint (welcome state)."""

        return self._primary_key(action_id)

    def _refresh_hint(self) -> None:
        hint = self.query_one("#hint", Static)
        usage = self.store.tokens
        text = Text()
        loaded, total, _has_more = self.store.stats()
        if self.store.active_session is not None:
            if total is not None:
                text.append(t("tui.history.loaded", loaded=loaded, total=total), style=pal.DIM)
            else:
                text.append(t("tui.history.loadedPlus", loaded=loaded), style=pal.DIM)
            text.append("  ·  ", style=pal.RULE)
        text.append(
            f"tokens {usage.get('input_tokens', 0)} in / {usage.get('output_tokens', 0)} out",
            style=pal.FAINT,
        )
        if self.store.turn_is_running() or (
            self.store.turn_started and self.store.turn_state == "idle"
        ):
            text.append("  ·  ", style=pal.RULE)
            text.append(t("tui.hint.generating"), style=pal.WARN)
        text.append("  ·  ", style=pal.RULE)
        text.append(
            t(
                "tui.hint.keys",
                submit=self._primary_key("input.submit"),
                priority=self._primary_key("input.submitPriority"),
                newline=self._primary_key("input.newline"),
                palette=self._primary_key("command.palette.show"),
            ),
            style=pal.DIM,
        )
        if self._hint_extra:
            text.append(f"  · {self._hint_extra}", style=pal.WARN)
        self._hint_plain = text.plain
        width = hint.size.width
        if width <= 0:
            # Not laid out yet: re-run once the compositor knows the width,
            # otherwise the line gets clipped mid-separator by the widget.
            self.call_after_refresh(self._refresh_hint)
        else:
            text.truncate(width, overflow="ellipsis")
        hint.update(text)

    def _set_hint_extra(self, value: str) -> None:
        self._hint_extra = value
        self._refresh_hint()

    def _toast(self, message: str, *, severity: str = "information") -> None:
        try:
            self.notify(message, severity=severity, timeout=4)
        except Exception:  # noqa: BLE001 — notifications are cosmetic
            pass

    # ---------------------------------------------------------- turn status
    #: How long a finished turn keeps its colour before fading (contract §1.6.1:
    #: the `✓` stays OK for two seconds; a failure is worth reading for longer).
    HOLD_SECONDS = {"completed": 2.0}
    DEFAULT_HOLD_SECONDS = 8.0

    def _status_keys(self) -> StatusKeys:
        """The real bindings, so a hint can never advertise a dead key."""

        interrupt = self._primary_key("session.interrupt") or "esc"
        if interrupt == "escape":
            interrupt = "esc"  # same key, one cell cheaper and universally read
        priority = self._primary_key("input.submitPriority") or "alt+enter"
        queue = self._primary_key("queue.open") or "ctrl+x q"
        return StatusKeys(interrupt=interrupt, priority=priority, queue=queue)

    def _sync_turn_status(self) -> None:
        """Render the turn row and own its timers.

        Running: a 10 fps interval repaints **only** this row (tool cards get
        their clock at 1 Hz from the same tick).  Finished: the tick stops and a
        single hold timer is armed.  Idle before any turn: no timer at all.
        """

        store = self.store
        elapsed = store.turn_elapsed_ms() or 0
        model, provider = store.model_label()
        try:
            self.turn_status.update_state(
                state=store.turn_state,
                tool=store.turn_tool,
                elapsed_ms=elapsed,
                steps=store.turn_steps,
                error=store.turn_error,
                faded=store.turn_faded,
                frame=elapsed // FRAME_MS,
                model=model,
                provider=provider,
                queue_len=store.queue_count(),
                max_iterations=store.max_iterations,
                keys=self._status_keys(),
                continuations=store.checkpoint_exhausted_count(),
                continue_key=self._primary_key("input.submit") or "enter",
                budget_hit=store.turn_budget_hit,
                # §N98: the coarse live state — 「模型输出中」while a message
                # streams, 「回合进行中」for the rest of the turn.  Never a step
                # ordinal: tool-level detail belongs to the tool cards.
                phase=store.turn_phase(),
                # 设计 §5：`/loop` 前缀 chip（窄屏由 chip_prefix 折成 `⏳ N/M`）。
                loop_chip=loop_ui.chip_prefix(self.store.loop_state, self.size.width or 0),
            )
        except Exception:  # noqa: BLE001 — not mounted yet / teardown
            return
        if store.turn_is_running():
            self._cancel_fade_timer()
            self._ensure_turn_timer()
            return
        self._stop_turn_timer()
        if (
            store.turn_state in TurnStatus.FINAL_REASONS
            # §34: the cap line is an offer, not a notice — it must not dim while
            # the user is still deciding, so it arms no hold timer at all.
            and store.turn_state != "checkpoint_exhausted"
            and not store.turn_faded
        ):
            self._ensure_fade_timer()

    def _ensure_turn_timer(self) -> None:
        if self._turn_timer is not None:
            return
        self._turn_timer = self.set_interval(FRAME_MS / 1000, self._tick_turn)

    def _stop_turn_timer(self) -> None:
        timer, self._turn_timer = self._turn_timer, None
        if timer is not None:
            try:
                timer.stop()
            except Exception:  # noqa: BLE001 — already stopped
                pass

    def _ensure_fade_timer(self) -> None:
        if self._fade_timer is not None:
            return
        state = self.store.turn_state
        delay = self.HOLD_SECONDS.get(state, self.DEFAULT_HOLD_SECONDS)
        self._fade_timer = self.set_timer(delay, self._fade_turn_status)

    def _cancel_fade_timer(self) -> None:
        timer, self._fade_timer = self._fade_timer, None
        if timer is not None:
            try:
                timer.stop()
            except Exception:  # noqa: BLE001
                pass

    def _fade_turn_status(self) -> None:
        self._fade_timer = None
        change = self.store.mark_turn_faded()
        if change.turn_changed:
            self._sync_turn_status()

    def _tick_turn(self) -> None:
        """One animation frame (10 fps): the status row, and cards at 1 Hz.

        The transcript's *marker rows* (a folded run header, a live tail row, a
        pending steer chip) advance with the same tick — but only while they are
        collapsed, so the expanded cards keep their 1 Hz clock and a big
        transcript is not re-laid out ten times a second.
        """

        if not self.store.turn_is_running():
            self._stop_turn_timer()
            return
        self._sync_turn_status()
        try:
            self.transcript.tick_running()
        except Exception:  # noqa: BLE001 — cosmetic; can race the app teardown
            pass
        elapsed = (self.store.turn_elapsed_ms() or 0) // 1000
        if elapsed != self._turn_second:
            self._turn_second = elapsed
            touched = self.store.running_tool_messages()
            if touched:
                self.transcript.refresh_content(touched)
            # ADR-0007: a pending chip's `(Ns)` wait advances once a second —
            # local clock only, the service still owns the 90 s timeout.
            if self.store.has_pending_steer():
                self.transcript.refresh_steers()

    def _reset_turn_status(self) -> None:
        """Session switch: forget the previous turn (and its timers)."""

        self.store.reset_turn()
        self._cancel_fade_timer()
        self._stop_turn_timer()
        self._awaiting_first_token = False
        self._turn_second = None
        if self.store.active is not None and self.store.active.status == "running":
            self.store.begin_turn()
        self.store.turn_started = self.store.turn_is_running()
        self._sync_turn_status()

    def _refresh_approval(self) -> None:
        bar = self.approval
        pending = self.store.pending_permission()
        if pending is None:
            if bar.display:
                had_focus = bar.has_focus
                bar.hide()
                if had_focus:
                    self.prompt.focus()
            return
        waiting = waits_for_host(pending.host_only, self.store.actor_role)
        if bar.entry is None or bar.entry.id != pending.id or bar.waiting_host != waiting:
            bar.show(pending, waiting_host=waiting)
        if not bar.has_focus and len(self.screen_stack) == 1:
            bar.focus()

    def _sync_permissions(self) -> None:
        pending = self.store.pending_permission()
        waiting = pending is not None and waits_for_host(pending.host_only, self.store.actor_role)
        if (
            pending is not None
            and not waiting
            and (pending.session, pending.tool) in self._session_allow
        ):
            self.run_worker(self._resolve_permission(pending, "allow"), name="permission")
        self._refresh_approval()

    # ---------------------------------------------------------------- questions
    def _refresh_question(self) -> None:
        """Show the earliest pending card, or hide the widget (§7)."""

        bar = self.question_bar
        pending = self.store.pending_question()
        if pending is None:
            if bar.visible_state:
                had_focus = bar.has_focus or bar.editor.has_focus
                bar.forget()
                if had_focus:
                    self.prompt.focus()
            return
        index, total = self.store.pending_question_position()
        bar.show(pending, index=index, total=total)
        if not bar.has_focus and not bar.collapsed and len(self.screen_stack) == 1:
            bar.focus()

    def submit_question(self, answers: list[list[str]]) -> None:
        """The card's final answers (the widget never talks to the service)."""

        pending = self.store.pending_question()
        if pending is None:
            return
        self.run_worker(self._resolve_question(pending, answers), name="question")

    async def _resolve_question(self, entry: QuestionEntry, answers: list[list[str]]) -> None:
        if not self.store.resolve_question(entry.id, answers, by="cli"):
            return  # resolved elsewhere while the card was open
        self._refresh_question()
        self._refresh_views(Change(questions_changed=True))
        try:
            client = self._ensure_client()
            if not supports(client, "resolve_question"):
                raise RuntimeError("this client cannot answer questions")
            await client.resolve_question(entry.id, answers)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 — the card stays answerable
            entry.answers = None
            entry.by = None
            self.store.add_system_message("! " + t("cli.question.deliveryFailed", detail=exc))
            self._refresh_views(Change(structural=True))
        finally:
            if self.store.pending_question() is None:
                self.prompt.focus()
            else:
                self._refresh_question()

    async def _reload_questions(self) -> None:
        """``GET /api/questions?session=`` after a (re)connect (§3, pending only)."""

        session_id = self.store.active_session
        if not session_id or not self.store.questions_enabled:
            return
        try:
            client = self._ensure_client()
            if not supports(client, "list_questions"):
                return
            pending = await client.list_questions(session_id)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 — a reconnect must not fail on this
            return
        change = Change()
        for request in pending:
            change.merge(
                self.store.apply_event(
                    {
                        "type": "question.requested",
                        "session": session_id,
                        "data": {"request": request},
                    }
                )
            )
        if change.questions_changed:
            self._refresh_views(change)

    async def _load_clients(self) -> None:
        client = self._ensure_client()
        if not supports(client, "relay_status"):
            return
        try:
            status = await client.relay_status()
        except Exception:  # noqa: BLE001 — cosmetic
            return
        paired = status.get("paired_clients") if isinstance(status, dict) else 0
        self._clients = 1 + (int(paired) if isinstance(paired, int) else 0)
        self._refresh_sidebar()

    def _refresh_clients_from_service(self) -> None:
        self.run_worker(self._load_clients(), name="clients")

    # ------------------------------------------------------------------ queue
    def _refresh_queue(self) -> None:
        """Repaint the queue rows for the active session (no-op when empty)."""

        items = self.store.queue_items()
        try:
            self.queue_panel.update_items(items)
        except Exception:  # noqa: BLE001 — before mount / teardown
            pass
        try:
            screen = self.screen
            if isinstance(screen, QueueScreen):
                screen.set_items(items)
        except Exception:  # noqa: BLE001 — no screen yet
            pass

    def _reload_queue(self) -> None:
        """Fetch ``GET /queue`` once for the active session (silent on failure)."""

        session_id = self.store.active_session
        if not session_id or not self.store.has_transcript(session_id):
            return
        if not supports(self._ensure_client(), "queue_list"):
            return
        # Its own group: batch queuing must never cancel an unrelated worker
        # (Textual's `exclusive=True` cancels the whole default group).
        self.run_worker(
            self._load_queue(session_id),
            name="queue-load",
            group="queue-load",
            exclusive=True,
        )

    async def _load_queue(self, session_id: str) -> None:
        client = self._ensure_client()
        if not supports(client, "queue_list"):
            return
        try:
            items = await client.queue_list(session_id)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 — a reconnect restore is best effort
            return
        if self.store.active_session != session_id:
            return  # the reader switched while the request was in flight
        change = self.store.set_queue(session_id, items)
        if change.queue_changed:
            self._refresh_queue()
            self._refresh_status()

    # -- queue panel actions (Ctrl+X q / /queue) ---------------------------
    def promote_queue_item(self, queue_id: str) -> None:
        """Move one queued prompt to the head (optimistic, then reconcile)."""

        self.run_worker(self._promote_queue(queue_id), name="queue-promote", group="queue-op")

    def remove_queue_item(self, queue_id: str) -> None:
        """Drop one queued prompt (DELETE single; a 404 is the desired state)."""

        self.run_worker(self._remove_queue(queue_id), name="queue-remove", group="queue-op")

    async def _promote_queue(self, queue_id: str) -> None:
        session_id = self.store.active_session
        if not session_id or not queue_id:
            return
        self.store.promote_queue_item(session_id, queue_id)
        self._refresh_queue()
        self._refresh_status()
        client = self._ensure_client()
        if not supports(client, "queue_promote"):
            return
        try:
            data = await client.queue_promote(session_id, queue_id)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 — the service is authoritative
            self._toast(t("tui.queue.promoteFailed", detail=exc), severity="warning")
            await self._load_queue(session_id)
            return
        items = data.get("items") if isinstance(data, dict) else None
        if isinstance(items, list):
            self.store.set_queue(session_id, items)
        else:
            await self._load_queue(session_id)
        self._refresh_queue()
        self._refresh_status()

    async def _remove_queue(self, queue_id: str) -> None:
        session_id = self.store.active_session
        if not session_id or not queue_id:
            return
        self.store.dequeue(session_id, queue_id)
        self._refresh_queue()
        self._refresh_status()
        client = self._ensure_client()
        if not supports(client, "queue_remove"):
            return
        try:
            await client.queue_remove(session_id, queue_id)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            # 404 means it is already gone — exactly the state we wanted.
            if getattr(exc, "status_code", None) != 404:
                self._toast(t("tui.queue.removeFailed", detail=exc), severity="warning")
                await self._load_queue(session_id)
                return
        self._refresh_queue()
        self._refresh_status()

    # -------------------------------------------------------------- helpers
    def _modal_open(self) -> bool:
        return len(self.screen_stack) > 1

    def _prompt_text(self) -> str:
        try:
            return self.prompt.text
        except Exception:  # noqa: BLE001 — before mount
            return ""

    @property
    def history_navigating(self) -> bool:
        """True while ↑/↓ walk the input history (from a non-empty prompt too)."""

        return self._history_index is not None

    def _clear_prompt(self) -> None:
        self.prompt.load_text("")
        self._history_index = None

    def _toast_no_action(self, action_id: str) -> None:
        self._toast(t("tui.notImplemented", action=action_id))

    # --------------------------------------------------------- action table
    def _act_app_exit(self, action_id: str = "") -> None:
        if self._modal_open():
            self.pop_screen()
            return
        if self.store.turn_running:
            self._interrupt()
            return
        if self._prompt_text().strip():
            self._clear_prompt()
            return
        self._exit_app()

    def _exit_app(self) -> None:
        self._exiting = True
        self.exit()

    def _act_prompt_clear(self, action_id: str = "") -> None:
        if self._prompt_text().strip():
            self._clear_prompt()
            return
        if self.store.turn_running:
            self._interrupt()
            return
        self._toast(t("tui.draftEmpty"))

    def _act_submit(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.action_submit()

    def _act_submit_priority(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.action_submit(priority=True)

    def _act_submit_queue(self, action_id: str = "") -> None:
        """``ctrl+x enter``: force ``delivery:"queue"`` even when steer is on.

        Only registered as a real behaviour once the daemon advertises
        ``prompt.steer``; otherwise the chord is inert (ADR-0007 §8: no new keys
        without the capability, so today's keymap is unchanged).
        """

        if self._modal_open():
            return
        if not self.steer_capable():
            return
        self.action_submit(queue=True)

    def _act_queue_open(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.push_screen(QueueScreen(self.store.queue_items()))

    def _act_newline(self, action_id: str = "") -> None:
        if self.readonly:
            return
        self.prompt.insert("\n")

    def _act_command_palette(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.push_screen(CommandPaletteScreen(self.keymap), self._palette_result)

    def _act_help(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.push_screen(HelpScreen(self.keymap))

    def _act_toggle_card(self, action_id: str = "") -> None:
        self.action_toggle_last_card()

    def _act_sidebar_toggle(self, action_id: str = "") -> None:
        self.action_toggle_sidebar()

    def _act_sidebar_search(self, action_id: str = "") -> None:
        """``ctrl+f``: filter the *loaded* sidebar rows (never the whole archive)."""

        if self._modal_open():
            return
        panel = self.sidebar
        if not panel.display:
            panel.display = True
        self._refresh_sidebar()
        panel.show_search()

    def on_sidebar_action(self, message: SidebarAction) -> None:
        """Non-session rows: fold toggle, "new session here", pin, search hint."""

        message.stop()
        if message.action == "expand:current":
            self.sidebar.toggle_current(True)
        elif message.action == "collapse:current":
            self.sidebar.toggle_current(False)
        elif message.action == "new-here":
            self._act_session_new()
        elif message.action == "pin:toggle":
            self._act_session_pin()
        elif message.action == "search:older":
            # The full picker pages backwards; the sidebar only filters what is
            # already loaded (the row says so).
            self._open_sessions()

    def _act_session_new(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.run_worker(self._new_session(), name="session")

    def _act_session_list(self, action_id: str = "") -> None:
        self._open_sessions()

    def _open_sessions(self) -> None:
        """Open the session timeline (one entry point for ``<leader>l`` and ``/sessions``).

        The picker **always spans every project** (T444): ``/project X`` filters
        the sidebar's list, not this panel, so a reader can find and open any
        past conversation without clearing the filter first.  That is a second
        scope with its own cursor, which is why the seed and the loader are
        chosen together:

        * no filter — the store's page *is* the all-projects page one, so it is
          seed and cursor verbatim (opening the panel still costs no request);
        * filter active — the store's rows and ``sessions_cursor`` were issued
          *inside* that filter; seeding them here and then asking the service
          for the next page without ``project=`` would splice two scopes.  The
          panel therefore starts empty and fetches page one of its own scope
          (``_load_picker_page``), labelled by the scope line.
        """

        if self._modal_open():
            return
        client = self._client
        loader = (
            self._load_picker_page
            if client is not None and supports(client, "page_sessions")
            else None
        )
        deleter = (
            self._delete_session_quiet
            if client is not None and supports(client, "delete_session")
            else None
        )
        child_loader = (
            self._load_session_children
            if client is not None and supports(client, "session_children")
            else None
        )
        filtered = self.project_filter_id() is not None and loader is not None
        rows = (
            []
            if filtered
            else [
                self.store.sessions[sid]
                for sid in self.store.session_order
                if sid in self.store.sessions
            ]
        )
        self.push_screen(
            SessionsScreen(
                rows,
                self.store.active_session,
                loader=loader,
                deleter=deleter,
                child_loader=child_loader,
                # Inside a filter the seeded page is page one of *another*
                # scope: the panel must ask for its own page one instead.
                has_more=True if filtered else self.store.sessions_has_more,
                cursor=None if filtered else self.store.sessions_cursor,
                initial_fetch=filtered,
                scope=None,
                scope_note=self._picker_scope_note(),
            ),
            self._session_result,
        )

    def _picker_scope_note(self) -> str:
        """The faint clause after ``全部项目`` while ``/project`` is on.

        The two scopes (panel: everything, sidebar: one project) are both
        correct but can look contradictory; naming the sidebar's filter here is
        what stops the reader from thinking the panel forgot the filter.
        """

        if not self.project_filter:
            return ""
        return t("tui.sessions.scope.sidebarNote", name=self._filter_label())

    async def _load_session_page(self, before: str | None) -> SessionPage:
        """One ``GET /api/sessions?before=<cursor>`` page for the sidebar's list.

        Scoped to the active ``/project`` filter: paging without it would walk
        the machine-wide list from a cursor the service issued for one project,
        i.e. silently switch scopes mid-scroll.

        The **session picker does not use this reader** — it uses
        :meth:`_load_picker_page`, whose scope is always "every project".  The
        two cursors are scope-bound and are never interchanged (T444).
        """

        client = self._ensure_client()
        if not supports(client, "page_sessions"):
            return SessionPage(items=[], has_more=False)
        payload = await self._page_sessions(before)
        if self._project_notice_pending:
            # The filter died between pages: the payload is page one of the
            # unfiltered list, so reset the sidebar and the picker together.
            # Rows the timeline already holds are deduped; resuming from a cursor
            # issued inside the dead filter is not.
            self._apply_session_payload(payload)
            self._consume_project_notice()
            self._refresh_all(force=True)
        else:
            self._consume_project_notice()
        return self._session_page_of(payload)

    async def _load_picker_page(self, before: str | None) -> SessionPage:
        """One page for the **session picker**: always every project.

        The picker's scope is not the sidebar's: it never carries ``project=``,
        so both its rows and its cursor live in the machine-wide list.  A cursor
        returned here must not be handed to :meth:`_load_session_page` (which
        adds the filter) and vice versa — the service issued each one *inside*
        one scope, and mixing them splices two lists together.
        """

        client = self._ensure_client()
        if not supports(client, "page_sessions"):
            return SessionPage(items=[], has_more=False)
        payload = await self._page_sessions(before, all_projects=True)
        return self._session_page_of(payload)

    @staticmethod
    def _session_page_of(payload: dict[str, Any]) -> SessionPage:
        """One wire page → :class:`SessionPage` (tolerant of missing keys)."""

        cursor = payload.get("next_before")
        return SessionPage(
            items=_wire_sessions(payload.get("items")),
            pinned=_wire_sessions(payload.get("pinned")),
            has_more=bool(payload.get("has_more")),
            cursor=cursor if isinstance(cursor, str) and cursor else None,
        )

    # ---------------------------------------------------- session list / paging
    def _apply_session_payload(self, payload: dict[str, Any]) -> None:
        """Replace the loaded list from one page (startup and ``/project``)."""

        wire = [*_raw_rows(payload.get("pinned")), *_raw_rows(payload.get("items"))]
        rows = [item for item in wire if isinstance(item, dict)]
        self.store.set_sessions(rows)
        self.store.sessions_has_more = bool(payload.get("has_more"))
        cursor = payload.get("next_before")
        self.store.sessions_cursor = cursor if isinstance(cursor, str) and cursor else None
        active = self.store.active_session
        if active is not None and active not in self.store.sessions:
            # The open transcript belongs to a project the filter just hid: go
            # back to the welcome pane instead of showing a stale conversation.
            self.store.active_session = None

    async def _page_sessions(
        self, before: str | None = None, *, all_projects: bool = False
    ) -> dict[str, Any]:
        """One session page, scoped to the active ``/project`` filter.

        The filter travels as the ``project`` keyword on **every** page (first
        page and ``before=`` continuations alike) — the service's cursor is
        issued *inside* the filter, so a later page without it would resume the
        machine-wide list from a project cursor and splice two scopes together.

        ``all_projects=True`` is the session picker's scope (T444): never send
        ``project=``, whatever the sidebar filter is.  It is a **separate**
        scope with its own cursors; a ``before=`` value must have been issued by
        the same scope (see :meth:`_load_picker_page`).

        A ``404 project_not_found`` means the project was deleted while we were
        looking at it: the filter drops back to "all projects" and the page is
        re-fetched unfiltered.  The notice is queued (``_project_notice_pending``)
        and emitted once the caller has replaced the list, so it is not wiped by
        ``set_sessions``.
        """

        client = self._ensure_client()
        if not supports(client, "page_sessions"):
            return {
                "items": list(await client.list_sessions(limit=SESSION_LIST_LIMIT)),
                "pinned": [],
                "has_more": False,
                "next_before": None,
            }
        project = None if all_projects else self.project_filter_id()
        kwargs: dict[str, Any] = {"limit": SESSION_LIST_LIMIT}
        if before:
            kwargs["before"] = before
        if project:
            kwargs["project"] = project
        try:
            raw = await client.page_sessions(**kwargs)  # type: ignore[attr-defined]
        except Exception as exc:
            if project and getattr(exc, "code", None) == "project_not_found":
                self.project_filter = None
                self._project_notice_pending = True
                # Page one of the machine-wide list: the old cursor was issued
                # inside the dead filter and means nothing outside it.
                return await self._page_sessions(None)
            raise
        return raw if isinstance(raw, dict) else {}

    def _consume_project_notice(self) -> None:
        """Emit the "project is gone" line once the list it describes is installed."""

        if not self._project_notice_pending:
            return
        self._project_notice_pending = False
        if self._project_gone_noticed:
            return
        self._project_gone_noticed = True
        self.store.add_system_message("! " + t("tui.project.gone"))

    async def _reload_session_list(self) -> dict[str, Any]:
        """Re-fetch page one for the current filter, cursor reset."""

        payload = await self._page_sessions()
        self._apply_session_payload(payload)
        self._consume_project_notice()
        self._refresh_all(force=True)
        return payload

    # -------------------------------------------------------- /project filter
    def project_filter_id(self) -> str | None:
        """The active project id, or ``None`` for the machine-wide list."""

        if not self.project_filter:
            return None
        value = str(self.project_filter.get("id") or "")
        return value or None

    def _project_path(self) -> str:
        if not self.project_filter:
            return ""
        return str(self.project_filter.get("path") or "")

    def _filter_label(self) -> str:
        """``nini-6a44f17c`` / ``全部`` — the status row's ``项目：…`` value."""

        if not self.project_filter:
            return t("tui.project.all")
        return str(self.project_filter.get("name") or self.project_filter.get("id") or "")

    def _sidebar_root(self) -> str:
        """The root the sidebar's ``当前项目`` block claims.

        A TUI filter wins over the shell's launch root: when the user asked to
        look at project X, "current project" means X, not where `nini` started.
        """

        return self._project_path() or self.workspace_root

    def _workspace_path(self) -> str:
        """The workspace the TUI was pointed at — the no-session fallback.

        Same precedence as the status row: a ``/project`` filter, then the
        launch root, then whatever the daemon advertises. Empty stays empty:
        the daemon's own default is the right answer then, not ``os.getcwd()``
        (which is the *client's* directory and usually not the project).
        """

        return (
            self._project_path()
            or self.workspace_root
            or str(getattr(self.store, "workspace", "") or "")
        ).strip()

    def _session_cwd(self) -> str:
        """The one start directory for files and shells.

        ``session.cwd`` when a session is open (the user asked for the file and
        terminal paths to follow the project path, not the launch directory);
        otherwise the workspace, exactly like before. Empty means "let the
        daemon decide" — never a silently substituted parent directory.
        """

        session = self.store.active
        cwd = getattr(session, "cwd", None) if session is not None else None
        if isinstance(cwd, str) and cwd.strip():
            return cwd.strip()
        return self._workspace_path()

    def _shell_root(self) -> str:
        """The root a shell header displays its cwd against (project name on it)."""

        return self._workspace_path()

    def _default_cwd(self) -> str:
        """Where a new session is created: the filtered project, else this shell."""

        return self._project_path() or os.getcwd()

    def project_capable(self) -> bool:
        """``projects.list`` advertised **and** the client has ``list_projects``.

        Same shape as `pin_capable`: on an old daemon ``/project`` still exists
        (it is a documented command) but answers with one prompt line and sends
        nothing — no picker that would then 404 after the user picked a row.
        """

        capabilities = set(self.capabilities)
        server = self.store.server if isinstance(self.store.server, dict) else {}
        advertised = server.get("capabilities")
        if isinstance(advertised, list):
            capabilities.update(str(item) for item in advertised if isinstance(item, str))
        if "projects.list" not in capabilities:
            return False
        client = self._client
        return client is not None and supports(client, "list_projects")

    async def _project_rows(self) -> list[dict[str, Any]]:
        """One ``GET /api/projects`` — the picker's rows and the id resolver's map."""

        client = self._ensure_client()
        raw = await client.list_projects()  # type: ignore[attr-defined]
        rows = [dict(item) for item in raw if isinstance(item, dict) and item.get("id")]
        self._project_cache = rows
        return rows

    def _act_project_picker(self, action_id: str = "") -> None:
        """``<leader>p`` — the project picker, exactly as ``/project`` opens it.

        The capability gate stays in :meth:`_run_project_command`: a daemon
        without ``projects.list`` gets the one-line ``tui.project.unsupported``
        notice and sends **no** request, so the picker can never hand back a row
        that would 404 on the page after it.
        """

        self.run_worker(self._run_project_command(""), name="project")

    async def _run_project_command(self, argument: str = "") -> None:
        """``/project`` — picker, direct switch, or ``/project all``."""

        text = argument.strip()
        self.prompt_notice.clear()
        if not self.project_capable():
            # Requirement: one line, no picker, no request.
            self.prompt_notice.show(t("tui.project.unsupported"))
            self.prompt.focus()
            return
        if text.casefold() in {"all", "*"} or text == "全部":
            await self._set_project_filter(None)
            return
        try:
            projects = await self._project_rows()
        except Exception as exc:  # noqa: BLE001 — a broken projects route is a notice
            self.prompt_notice.show(t("tui.project.failed", detail=exc))
            self.prompt.focus()
            return
        if not text:
            self._open_project_picker(projects)
            return
        row = _match_project(projects, text)
        if row is None:
            self.prompt_notice.show(t("tui.project.unknown", value=text))
            self.prompt.focus()
            return
        await self._set_project_filter(row)

    def _open_project_picker(self, projects: Sequence[dict[str, Any]]) -> None:
        if self._modal_open():
            return
        self.push_screen(
            ProjectsScreen(
                projects,
                self.project_filter_id(),
                can_add=self.project_add_capable(),
                recent=self._recent_project_names(),
            ),
            self._project_result,
        )

    def _recent_project_names(self, limit: int = 3) -> list[str]:
        """Project basenames of the loaded sessions, newest first (no new stats).

        ``SessionData.project`` is the same basename the sidebar/Web badge a row
        with; this only de-duplicates those labels for the empty-state hint. The
        project picker's own rows still come from ``GET /api/projects`` — this is
        the fallback when that list has nothing in it, not a second source of
        truth for counts.
        """

        newest: dict[str, str] = {}
        for session_id in self.store.session_order:
            session = self.store.sessions.get(session_id)
            name = session.project if session is not None else None
            if not name:
                continue
            stamp = session.updated_at or ""
            if name not in newest or stamp > newest[name]:
                newest[name] = stamp
        ordered = sorted(newest.items(), key=lambda item: item[1], reverse=True)
        return [name for name, _stamp in ordered[:limit]]

    def project_add_capable(self) -> bool:
        """``workspaces`` advertised **and** the client can register one.

        Same shape as :meth:`project_capable`: on a daemon older than R1 the
        picker simply has no 「＋ 新建项目…」 row (the route would 404), and a
        client without the seam would fail in the panel.
        """

        capabilities = set(self.capabilities)
        server = self.store.server if isinstance(self.store.server, dict) else {}
        advertised = server.get("capabilities")
        if isinstance(advertised, list):
            capabilities.update(str(item) for item in advertised if isinstance(item, str))
        if "workspaces" not in capabilities:
            return False
        client = self._client
        return client is not None and supports(client, "register_workspace")

    async def _project_add(self, path: str) -> tuple[dict[str, Any] | None, str | None]:
        """``POST /api/workspaces`` → ``(row, error)`` for the add panel.

        Registration is idempotent on the daemon; the project list is re-read
        afterwards so the picker's cache (and the row we return) is the one
        ``GET /api/projects`` just answered — the panel selects **that** row.
        """

        client = self._ensure_client()
        try:
            raw = await client.register_workspace(path)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 — the panel renders the reason
            return None, _project_add_error(exc)
        root = raw.get("root") if isinstance(raw, dict) else None
        row = dict(root) if isinstance(root, dict) else {}
        try:
            projects = await self._project_rows()
        except Exception:  # noqa: BLE001 — the registration itself already landed
            projects = self._project_cache
        match = next(
            (
                item
                for item in projects
                if (row.get("id") and str(item.get("id")) == str(row.get("id")))
                or (row.get("path") and str(item.get("path")) == str(row.get("path")))
            ),
            None,
        )
        resolved = dict(match) if isinstance(match, dict) else row
        if not resolved.get("id") and not resolved.get("path"):
            return None, t("tui.project.addNoRow")
        return resolved, None

    def _project_added(self, row: dict[str, Any] | None) -> None:
        if not isinstance(row, dict):
            self.prompt.focus()
            return
        self.run_worker(self._set_project_filter(row), name="project")

    def _project_result(self, project_id: str | None) -> None:
        if project_id is None:  # dismissed with esc / click-away
            self.prompt.focus()
            return
        if project_id == ProjectsScreen.NEW_ID:
            # 「＋ 新建项目…」: a form on top of the picker's place. A refusal
            # keeps the panel open (the form owns that line).
            self.push_screen(ProjectAddScreen(self._project_add), self._project_added)
            return
        if not project_id:  # the 全部项目 row
            self.run_worker(self._set_project_filter(None), name="project")
            return
        row = next(
            (item for item in self._project_cache if str(item.get("id")) == project_id),
            None,
        )
        if row is not None:
            self.run_worker(self._set_project_filter(row), name="project")

    async def _set_project_filter(self, row: dict[str, Any] | None) -> None:
        """Apply one project row (or ``None``) and reload page one."""

        if row is not None and not row.get("id"):
            return
        self.project_filter = dict(row) if row is not None else None
        # A fresh selection may report its own disappearance again.
        self._project_gone_noticed = False
        try:
            await self._reload_session_list()
        except Exception as exc:  # noqa: BLE001 — a dead page is a notice, not a crash
            self.prompt_notice.show(t("tui.project.failed", detail=exc))
            self.prompt.focus()
            return
        notice = (
            t("tui.project.cleared")
            if self.project_filter is None
            else t("tui.project.switched", name=self._filter_label())
        )
        self.store.add_system_message("· " + notice)
        self._refresh_views(Change(structural=True))
        self._refresh_status()
        self.prompt.focus()

    async def _load_session_children(self, session_id: str) -> list[SubagentChild]:
        """``GET /api/sessions/{id}/children`` for an expanded parent row."""

        client = self._ensure_client()
        if not supports(client, "session_children"):
            return []
        raw = await client.session_children(session_id)  # type: ignore[attr-defined]
        children: list[SubagentChild] = []
        for item in raw if isinstance(raw, list) else []:
            if isinstance(item, dict):
                child = SubagentChild.from_wire(item)
                if child is not None:
                    children.append(child)
        return children

    def _act_session_interrupt(self, action_id: str = "") -> None:
        if self._modal_open():
            self.pop_screen()
            return
        # 设计 §5：loop 活跃时 Esc 从「打断本轮」升级为「暂停托管」。
        state = self.store.loop_state
        if state and state.get("status") == "running" and self.loop_capable():
            self.run_worker(self._loop_action("pause"), name="loop")
            return
        if self.store.turn_running:
            # ADR-0007 §8: Esc on a running turn *breaks* it (queue takeover)
            # when the capability is present and the user has typed the message
            # that takes over.  With an empty input (or no capability) this
            # stays the existing abort — Esc must always stop the agent.
            text = self._prompt_text()
            if self.steer_capable() and text.strip():
                self.prompt.clear()
                self.run_worker(self._send_break(text), name="break")
                return
            self._interrupt()
            return
        self.prompt.focus()

    def _act_session_next(self, action_id: str = "") -> None:
        self._cycle_session(1)

    def _act_session_previous(self, action_id: str = "") -> None:
        self._cycle_session(-1)

    def _act_session_quick_switch(self, action_id: str = "") -> None:
        try:
            index = int(action_id.rsplit(".", 1)[-1])
        except (IndexError, ValueError):
            return
        order = self.store.session_order
        if 0 < index <= len(order):
            self.run_worker(self._switch_session(order[index - 1]), name="session")
        else:
            self._toast(t("tui.noSuchSession", index=index))

    def _act_session_rename(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        # `ctrl+r` is shared: it searches prompt history once this session has
        # sent something, and renames the session before that (the historic
        # binding, kept so muscle memory from earlier builds still works).
        if self._history and self.prompt.has_focus:
            self._act_history_search()
            return
        session = self.store.active
        if session is None:
            self._toast(t("tui.noSessionToRename"))
            return
        reason = self.agent_unavailable("rename", session)
        if reason is not None:
            self._toast(reason, severity="warning")
            return
        self.push_screen(RenameScreen(session.title), self._rename_result)

    def _act_session_delete(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        session_id = self.store.active_session
        if not session_id:
            self._toast(t("tui.noSessionToDelete"))
            return
        self._confirm_delete(session_id)

    def on_session_row_action(self, message: SessionRowAction) -> None:
        """``d`` / ``p`` on the highlighted sidebar row (T436 / T450)."""

        message.stop()
        session_id = message.session_id
        session = self.store.sessions.get(session_id)
        if session is None:
            return
        if message.action == "delete":
            # A subagent is owned through its parent (same rule as the picker):
            # the sidebar never offers to delete it.
            if session.is_subagent:
                self._toast(t("tui.deleteSubagent"), severity="warning")
                return
            self._confirm_delete(session_id)
        elif message.action == "pin":
            self._pin_session(session_id)

    def _act_session_pin(self, action_id: str = "") -> None:
        """Pin / unpin the open session (contract §32), idempotent by intent."""

        if self._modal_open():
            return
        session = self.store.active
        if session is None:
            self._toast(t("tui.noSessionToPin"))
            return
        self._pin_session(session.id)

    def _pin_session(self, session_id: str) -> None:
        """Pin / unpin one specific row (the sidebar's ``p`` and ``<leader>s``).

        Capability and per-agent support are checked **before** the optimistic
        move, so the rail never shows a pin the service cannot honour.
        """

        if self._modal_open():
            return
        session = self.store.sessions.get(session_id)
        if session is None:
            self._toast(t("tui.noSessionToPin"))
            return
        if not self.pin_capable():
            self._toast(t("tui.pinUnsupported"))
            return
        reason = self.agent_unavailable("pin", session)
        if reason is not None:
            self._toast(reason, severity="warning")
            return
        self.run_worker(self._toggle_pin(session_id), name="pin")

    async def _toggle_pin(self, session_id: str) -> None:
        """Optimistic pin: the rail moves now, a failure puts it back.

        The service returns the session with its new ``pinned_at``; an older
        double that returns nothing keeps the optimistic local value.
        """

        session = self.store.sessions.get(session_id)
        if session is None:
            return
        reason = self.agent_unavailable("pin", session)
        if reason is not None:
            self._toast(reason, severity="warning")
            return
        previous = session.pinned_at
        pinned = not session.pinned
        session.pinned_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) if pinned else None
        self.store._sort_sessions()
        self._refresh_views(Change(sessions_changed=True))
        client = self._ensure_client()
        try:
            raw = await client.set_pin(session_id, pinned=pinned)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 — the row must not lie
            session.pinned_at = previous
            self.store._sort_sessions()
            self._refresh_views(Change(sessions_changed=True))
            self._toast(t("tui.pinFailed", detail=exc), severity="error")
            return
        if isinstance(raw, Mapping) and raw.get("id"):
            self.store.upsert_session(raw)
        self._refresh_views(Change(sessions_changed=True))

    def _act_model_list(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        reason = self.agent_unavailable("model")
        if reason is not None:
            self._toast(reason, severity="warning")
            return
        self.push_screen(
            ModelsScreen(self._known_models(), self.store.model_name()),
            self._model_result,
        )

    def _act_model_cycle(self, action_id: str = "") -> None:
        reason = self.agent_unavailable("model")
        if reason is not None:
            self._toast(reason, severity="warning")
            return
        models = self._known_models()
        if not models:
            self._toast(t("tui.noModel"))
            return
        current = self._new_model or self.store.model_name()
        try:
            index = (models.index(current) + 1) % len(models)
        except ValueError:
            index = 0
        self._select_model(models[index])

    def _act_agent_list(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.push_screen(AgentsScreen(self._agents, self._agents[0]))

    def _act_agent_cycle(self, action_id: str = "") -> None:
        self._toast(t("tui.singleAgent"))

    def _act_files_open(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        self.run_worker(self._show_files("."), name="files")

    def _act_import_open(self, action_id: str = "") -> None:
        self.run_worker(self._notice(t("tui.importNotice")), name="import-notice")

    def _act_terminal_toggle(self, action_id: str = "") -> None:
        self._toast_no_action(t("tui.stub.terminal"))

    def _act_diff_open(self, action_id: str = "") -> None:
        self._toast_no_action(t("tui.stub.diff"))

    def _act_messages_copy(self, action_id: str = "") -> None:
        """`<leader>y` / `ctrl+y`: copy this message, one keypress.

        Priority: a drag selection (a tool card's output, a paragraph) wins —
        copying the last reply while text is selected would be surprising — then
        the block under the pointer (the message the reader is looking at),
        then the last assistant reply, exactly like before.  The block copy is
        raw markdown: prose parts only, never the tool summary / status chips.
        """

        selection = self._selection_text()
        if selection:
            self._copy_payload(selection)
            return
        block_text = self._pointed_block_text()
        if block_text:
            self._copy_payload(block_text, done_key="tui.copyDone")
            return
        text = self._last_assistant_text()
        if not text:
            self._toast(t("tui.copyNothing"), severity="warning")
            return
        self._copy_payload(text, done_key="tui.copyDone")

    def _pointed_block_text(self) -> str:
        """Raw markdown of the transcript block under the pointer ("" when none)."""

        try:
            return self.transcript.pointed_block_text() or ""
        except Exception:  # noqa: BLE001 — no transcript yet / cold layout
            return ""

    def _act_prompt_editor(self, action_id: str = "") -> None:
        editor = (os.environ.get("EDITOR") or os.environ.get("VISUAL") or "").strip()
        if not editor:
            self._toast(t("tui.editorMissing"), severity="warning")
            return
        try:
            command = shlex.split(editor)
        except ValueError as exc:
            self._toast(t("tui.editorInvalid", detail=exc), severity="error")
            return
        if not command:
            self._toast(t("tui.editorEmpty"), severity="error")
            return
        handle = tempfile.NamedTemporaryFile(
            "w", suffix=".md", prefix="nini-prompt-", delete=False, encoding="utf-8"
        )
        path = Path(handle.name)
        try:
            with handle:
                handle.write(self._prompt_text())
            argv = [*command, str(path)]
            if self.is_headless:
                subprocess.run(argv, check=False, timeout=300)
            else:
                with self.suspend():
                    subprocess.run(argv, check=False, timeout=300)
            new_text = path.read_text(encoding="utf-8")
        except Exception as exc:  # noqa: BLE001 — an editor may fail for many reasons
            self._toast(t("tui.editorFailed", detail=exc), severity="error")
            return
        finally:
            path.unlink(missing_ok=True)
        self.prompt.load_text(new_text)
        self.prompt.focus()
        self._toast(t("tui.draftUpdated", editor=command[0]))

    def retract_latest_steer(self) -> bool:
        """Take the newest still-pending steer back into the composer.

        Returns False when there is nothing to take back (the caller keeps its
        normal behaviour — history in the prompt, nothing for a chip click).
        Shared by `↑` on an empty prompt and a click on a steer chip (Web parity:
        the chip's withdraw action puts the text back in the composer).
        """

        chip = self.store.latest_pending_steer()
        if chip is None:
            return False
        text = self.store.retract_steer(chip.message_id)
        self._load_history(text)
        self._refresh_views(Change(structural=True, steer_changed=True))
        return True

    def _act_prompt_history_previous(self, action_id: str = "") -> None:
        # ADR-0007 §8: with an empty input, `↑` first takes back the newest
        # still-pending steer so it can be edited or re-sent as queue/steer.
        if not self._prompt_text() and self.retract_latest_steer():
            return
        if not self._history:
            return
        if self._prompt_text() and self._history_index is None:
            return
        if self._history_index is None:
            self._history_draft = ""
            self._history_index = len(self._history) - 1
        else:
            self._history_index = max(0, self._history_index - 1)
        self._load_history(self._history[self._history_index])

    def _act_prompt_history_next(self, action_id: str = "") -> None:
        if self._history_index is None:
            return
        if self._history_index >= len(self._history) - 1:
            self._history_index = None
            self._load_history(self._history_draft)
            return
        self._history_index += 1
        self._load_history(self._history[self._history_index])

    def _load_history(self, text: str) -> None:
        self.prompt.load_text(text)
        try:
            self.prompt.cursor_position = len(text)
        except Exception:  # noqa: BLE001 — cursor placement is cosmetic
            pass

    def _act_page_up(self, action_id: str = "") -> None:
        self.transcript.page_up()

    def _act_page_down(self, action_id: str = "") -> None:
        self.transcript.page_down()

    def _act_half_page_up(self, action_id: str = "") -> None:
        self.transcript.half_page_up()

    def _act_half_page_down(self, action_id: str = "") -> None:
        self.transcript.half_page_down()

    def _act_top(self, action_id: str = "") -> None:
        self.transcript.go_top()

    def _act_bottom(self, action_id: str = "") -> None:
        self.transcript.go_bottom()

    # --------------------------------------------------------------- submit
    def action_submit(self, *, priority: bool = False, queue: bool = False) -> None:
        """Enter sends; Alt+Enter (``priority=True``) sends to the queue head."""

        if self.readonly:
            # A subagent transcript is a *view*: nothing here can reply to it.
            self._toast(t("tui.readonly.blocked"), severity="warning")
            return
        if self.store.pending_permission() is not None:
            self.bell()
            return
        text = self.prompt.text
        stripped = text.strip()
        if not stripped and self.store.is_checkpoint_exhausted():
            # Contract §34: the turn paused at the automatic-continuation cap and
            # the status line says `enter 继续`. Enter sends the prompt; nothing
            # is ever sent on the user's behalf.
            text = t("tui.checkpoint.continuePrompt")
            stripped = text.strip()
        if not stripped:
            # Enter with an empty prompt opens the most recent session (or creates
            # one when the workspace has none) — startup never picks one for you.
            if self.store.active_session is None:
                self.run_worker(self._open_recent_session(), name="session")
            return
        self.file_complete.hide()
        # 设计 §5：`/loop <goal>` / `/loop stop` 的确认输入。只有 `yes` 才会
        # 发请求；输入别的内容既取消确认，又照常当作普通消息处理。
        pending = self._loop_confirm
        if pending is not None:
            self._loop_confirm = None
            if stripped.lower() in {"yes", "y"}:
                self.prompt.clear()
                self._remember(text)
                self.run_worker(self._confirm_loop(pending), name="loop")
                return
            self.run_worker(self._notice(t("tui.loop.cancelled")), name="notice")
        # `!command` runs in the session's PTY; `#note` appends to MEMORY.md.
        if stripped.startswith("!"):
            command = stripped[1:].strip()
            if not command:
                self.prompt_notice.show(t("tui.shell.empty"))
                return
            self.prompt.clear()
            self._remember(text)
            self.run_worker(self._run_shell(command), name="shell")
            return
        if stripped.startswith("#"):
            note = stripped[1:].strip()
            if not note:
                self.prompt.clear()
                return
            self.prompt.clear()
            self._remember(text)
            self.run_worker(self._append_memory(note), name="memory")
            return
        if stripped.startswith("/"):
            # Unknown commands keep the draft: the error is one red line above
            # the input, so the typo is editable instead of lost.
            head = stripped.split("\n", 1)[0].split(" ", 1)[0]
            name = head.lstrip("/").strip()
            if name not in {command.name for command in COMMANDS}:
                self.prompt_notice.show(self._unknown_command_text(name))
                self.prompt.focus()
                return
            self.prompt.clear()
            self._remember(text)
            self._run_slash(stripped)
            return
        busy = self.store.turn_running
        self.prompt.clear()
        self._remember(text)
        # Set the flag synchronously: the worker may not have run yet when a
        # caller (or `run_tui --screenshot`) starts waiting for the turn.
        self.store.turn_started = True
        if not busy:
            # A fresh turn: show `⠋ 回合进行中` immediately, before the POST lands,
            # and a `等待模型…` row in the transcript until the first token.
            self.store.begin_turn()
            self._awaiting_first_token = True
            self._sync_turn_status()
            self._sync_motion()
        self._refresh_hint()
        if self.store.active_session is None:
            # Typing before picking a session is not an error: open the newest
            # one and send the draft there (same as Enter on an empty prompt).
            worker = (
                self._open_recent_then_send_priority if priority else self._open_recent_then_send
            )
            self.run_worker(worker(text), name="turn")
            return
        if priority:
            # Alt+Enter: send with `priority: true` so a busy service puts it at
            # the head of the queue; when idle the service just runs it.
            self.run_worker(self._send_priority(text), name="send-priority", group="send-priority")
            return
        if queue:
            # ctrl+x enter: force delivery:"queue" — never a steer chip.  The
            # 202 receipt still lands in the same queue rows as before.
            self.run_worker(self._send_queue_delivery(text), name="send-queue", group="send-queue")
            return
        if busy:
            if self.steer_capable():
                # ADR-0007 §8: a busy Enter steers the running turn.  A
                # `delivered:"turn"` response (the turn ended in flight) is a
                # plain turn and draws no chip.
                self.run_worker(self._send_steer(text), name="send-steer", group="send-steer")
                return
            # No `prompt.steer` capability: today's behaviour, byte for byte —
            # ask the service to queue this prompt (contract §28) instead of a
            # raw 409.  The input stays editable, so more prompts queue behind.
            self.run_worker(self._send_queued(text), name="send-queue", group="send-queue")
            return
        self.run_worker(self._send(text), name="turn")

    async def _open_recent_then_send(self, text: str) -> None:
        await self._open_recent_session()
        # Opening a session resets the turn state; this prompt starts one.
        self._awaiting_first_token = True
        self._sync_motion()
        await self._send(text)

    async def _open_recent_then_send_priority(self, text: str) -> None:
        await self._open_recent_session()
        self._awaiting_first_token = True
        self._sync_motion()
        await self._send_priority(text)

    async def _send_priority(self, text: str) -> None:
        """Alt+Enter: ``priority:true`` — head of the queue when busy."""

        session_id = self.store.active_session
        if not session_id:
            self._restore_draft(text)
            self.store.turn_started = False
            self._fail_turn_without_session()
            return
        client = self._ensure_client()
        try:
            if supports(client, "prompt_priority"):
                data = await client.prompt_priority(session_id, text)  # type: ignore[attr-defined]
            else:  # older client seam: no priority, behave like a normal send
                await client.prompt(session_id, text)
                data = {}
        except Exception as exc:  # noqa: BLE001
            self._handle_prompt_error(exc, text, was_running=self.store.turn_running)
            return
        if data.get("queued") or data.get("queue_id"):
            self.prompt_notice.clear()
            self.store.enqueue(session_id, data)
            self.store.turn_started = True
            self._refresh_queue()
            self._refresh_status()
            self._refresh_hint()

    def _remember(self, text: str) -> None:
        self._history.append(text)
        if len(self._history) > MAX_HISTORY:
            del self._history[: len(self._history) - MAX_HISTORY]
        self._history_index = None
        self._history_draft = ""

    async def _send(self, text: str) -> None:
        session_id = self.store.active_session
        if not session_id:
            self.store.turn_started = False
            self.store.add_system_message(
                "! " + t("tui.noSessionHint", key=self._primary_key("session.new"))
            )
            self._fail_turn_without_session()
            return
        try:
            await self._ensure_client().prompt(session_id, text)
        except Exception as exc:  # noqa: BLE001
            self._handle_prompt_error(exc, text, was_running=False)

    async def _send_queued(self, text: str) -> None:
        """Ask the service to queue ``text`` behind the running turn.

        202 → a queue row (no fake user message); 429 → keep the draft and say
        the queue is full; 409 → a legacy service: the readable busy line with
        the abort affordance.  The prompt was already cleared on Enter, so a
        rejected queue restores it when the input is still empty.
        """

        session_id = self.store.active_session
        if not session_id:
            self._restore_draft(text)
            self.store.turn_started = False
            self._fail_turn_without_session()
            return
        client = self._ensure_client()
        try:
            if supports(client, "prompt_queued"):
                data = await client.prompt_queued(session_id, text)  # type: ignore[attr-defined]
            else:  # older client seam: best effort, still a normal prompt
                await client.prompt(session_id, text)
                data = {}
        except Exception as exc:  # noqa: BLE001
            self._handle_prompt_error(exc, text, was_running=True)
            return
        if data.get("queued") or data.get("queue_id"):
            self.prompt_notice.clear()
            self.store.enqueue(session_id, data)
            self.store.turn_started = True
            self._refresh_queue()
            self._refresh_status()
            self._refresh_hint()
            return
        # The turn finished between the busy check and the POST: the service
        # ran the prompt normally, and message events will render it.

    async def _send_steer(self, text: str) -> None:
        """Busy Enter with ``prompt.steer``: ``delivery:"steer"``.

        ``delivered:"steer"`` (+ ``delivery_state:"accepted"``) draws the
        pending chip; ``delivered:"turn"`` is the idle-race degradation and is
        treated as an ordinary turn (no chip, §5).  A 202 receipt still lands in
        the queue rows.
        """

        session_id = self.store.active_session
        if not session_id:
            self._restore_draft(text)
            self.store.turn_started = False
            self._fail_turn_without_session()
            return
        client = self._ensure_client()
        try:
            data = await client.prompt_steer(session_id, text)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            self._handle_prompt_error(exc, text, was_running=True)
            return
        if data.get("queued") or data.get("queue_id"):
            self.prompt_notice.clear()
            self.store.enqueue(session_id, data)
            self.store.turn_started = True
            self._refresh_queue()
            self._refresh_status()
            self._refresh_hint()
            return
        delivered = data.get("delivered")
        message_id = str(data.get("message_id") or "")
        if delivered == "steer" and message_id:
            change = self.store.add_steer(
                session_id,
                message_id,
                text,
                state="pending",
                turn_id=str(data.get("turn_id") or ""),
                # tools 阶段：pending 芯片追加「完成后读到」 (§4.3；不再显示步号).
                step=self.store.turn_steps if self.store.turn_state == "tool" else None,
            )
            self.store.turn_started = True
            self._refresh_views(Change(structural=change.structural, steer_changed=True))
            self._refresh_hint()
            return
        # delivered:"turn": the running turn ended between check and POST; the
        # service runs this as a normal turn. No chip, no queue row.

    async def _send_queue_delivery(self, text: str) -> None:
        """``ctrl+x enter``: ``delivery:"queue"`` — queue even with steer on."""

        session_id = self.store.active_session
        if not session_id:
            self._restore_draft(text)
            self.store.turn_started = False
            self._fail_turn_without_session()
            return
        client = self._ensure_client()
        try:
            data = await client.prompt_queue_delivery(session_id, text)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            self._handle_prompt_error(exc, text, was_running=self.store.turn_running)
            return
        if data.get("queued") or data.get("queue_id"):
            self.prompt_notice.clear()
            self.store.enqueue(session_id, data)
            self.store.turn_started = True
            self._refresh_queue()
            self._refresh_status()
            self._refresh_hint()

    async def _send_break(self, text: str) -> None:
        """Esc on a running turn: ``delivery:"break"`` and a break chip.

        The response distinguishes the two exits by ``queued_next`` (no status
        code needed): ``false`` = 200, the old turn retired and the new one is
        running; ``true`` = 202, the message waits at the head once the turn
        exits.  A 202 must **not** start a turn locally — the daemon is the one
        that starts it after the old turn retires.
        """

        session_id = self.store.active_session
        if not session_id:
            self._restore_draft(text)
            self.store.turn_started = False
            self._fail_turn_without_session()
            return
        self._remember(text)
        client = self._ensure_client()
        try:
            data = await client.prompt_break(session_id, text)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            self._restore_draft(text)
            self.store.add_system_message("! " + t("tui.steer.breakFailed", reason=str(exc)))
            self._refresh_views(Change(structural=True))
            return
        message_id = str(data.get("message_id") or "")
        queued_next = data.get("queued_next") is True
        state = "broken_queued" if queued_next else "broken"
        change = self.store.add_steer(
            session_id,
            message_id,
            text,
            state=state,
            origin="break",
            position=1 if queued_next else None,
        )
        self.store.turn_started = True
        self._refresh_views(Change(structural=change.structural, steer_changed=True))
        self._refresh_hint()

    def _handle_prompt_error(self, exc: Exception, text: str, *, was_running: bool) -> None:
        """One readable outcome for every prompt refusal (429 / 409 / other)."""

        code = getattr(exc, "code", None)
        status = getattr(exc, "status_code", None)
        if code == "queue_full" or status == 429:
            # Queue full: the draft must survive so the user can resend later.
            self._restore_draft(text)
            self.store.turn_started = True
            # Restoring the draft fires TextArea.Changed, whose handler clears
            # the inline notice; show it after that frame so the refusal sticks.
            self.call_after_refresh(
                self.prompt_notice.show,
                t("tui.queue.full", limit=PROMPT_QUEUE_MAX),
            )
            self._refresh_hint()
            return
        if code == "session_busy" or status == 409:
            self._restore_draft(text)
            seconds = _busy_seconds(exc)
            key = self._primary_key("session.interrupt")
            line = (
                t("tui.busy", seconds=seconds, key=key)
                if seconds is not None
                else t("tui.busyNoTime", key=key)
            )
            self.store.turn_started = True
            self.store.add_system_message("! " + line)
            self._refresh_views(Change(structural=True))
            self._refresh_hint()
            return
        self._restore_draft(text)
        self.store.turn_started = was_running
        turn_change = Change()
        if not was_running:
            turn_change = self.store.finish_turn("error", error=str(exc))
        self.store.add_system_message("! " + t("tui.sendFailed", detail=exc))
        self._refresh_views(Change(structural=True, turn_changed=turn_change.turn_changed))
        self._refresh_hint()

    def _fail_turn_without_session(self) -> None:
        """A send with no session open: don't leave the line on `回合进行中`."""

        if self.store.turn_is_running():
            self.store.finish_turn(
                "error",
                error=t("tui.noSessionHint", key=self._primary_key("session.new")),
            )
        self._refresh_views(Change(structural=True, turn_changed=True))
        self._refresh_hint()

    def _restore_draft(self, text: str) -> None:
        """Put a rejected prompt back — never clobber something newly typed."""

        try:
            if not self.prompt.text:
                self.prompt.load_text(text)
                self.prompt.move_cursor(self.prompt.document.end)
        except Exception:  # noqa: BLE001 — before mount
            pass

    def action_stop_or_quit(self) -> None:
        """Compatibility wrapper for the pre-keymap Ctrl+C behaviour."""

        self._act_app_exit("app.exit")

    def _interrupt(self) -> None:
        self.run_worker(self._abort(), name="abort")

    async def _abort(self) -> None:
        session_id = self.store.active_session
        self.store.turn_started = False
        self._refresh_hint()
        if not session_id:
            return
        local_items = self.store.queue_items(session_id)
        try:
            result = await self._ensure_client().abort(session_id)
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message("! " + t("tui.abortFailed", detail=exc))
            self._refresh_views(Change(structural=True))
            return
        cleared = _cleared_items(result)
        if not cleared and local_items:
            # Older service: it cleared the queue but did not hand the drafts
            # back, so the local rows are what we can restore.
            cleared = [{"queue_id": item.queue_id, "text": item.text} for item in local_items]
        self.store.clear_queue(session_id)
        self._refresh_queue()
        for item in cleared:
            draft = str(item.get("text") or "")
            if not draft:
                continue
            self.store.add_system_message("· " + t("tui.queue.cleared", text=_snippet(draft)))
        if len(cleared) == 1 and str(cleared[0].get("text") or ""):
            # Exactly one draft: restore it so a single Enter re-sends it.
            self._restore_draft(str(cleared[0]["text"]))
        self.store.finish_turn("aborted")
        self.store.add_system_message("· " + t("tui.stopped"))
        self._refresh_views(Change(structural=True, queue_changed=True, turn_changed=True))
        self._refresh_status()

    def action_new_session(self) -> None:
        if self._modal_open():
            return
        self.run_worker(self._new_session(), name="session")

    async def _new_session(self) -> None:
        client = self._ensure_client()
        model = self._new_model or None
        cwd = self._default_cwd()
        # R1: the daemon writes into workspace ∪ registered roots, so register the
        # directory this new session will live in before asking for it there. With
        # no `/project` filter the root is the shell's own project root (the
        # `host_root` seam); a filter registers that project instead.
        await self._register_root(client, self._project_path() or None)
        try:
            if supports(client, "create_session"):
                try:
                    # The default title is data (stored in the DB), not UI copy:
                    # keep the protocol default so tests and the web console
                    # agree on what a fresh session is called.
                    created = await client.create_session(  # type: ignore[call-arg]
                        "New session", model=model, cwd=cwd
                    )
                except TypeError:
                    try:
                        created = await client.create_session("New session", model=model)  # type: ignore[call-arg]
                    except TypeError:  # a minimal client that only takes the title
                        created = await client.create_session("New session")  # type: ignore[call-arg]
            else:  # pragma: no cover - protocol requires it
                raise RuntimeError("client cannot create sessions")
        except Exception as exc:  # noqa: BLE001
            if getattr(exc, "code", None) == "root_not_allowed":
                self._toast(t("tui.cwdNotAllowed", path=cwd), severity="warning")
            self.store.add_system_message("! " + t("tui.newFailed", detail=exc))
            self._refresh_views(Change(structural=True))
            return
        session_id = str(created.get("id") or "")
        if not session_id:
            return
        self.store.upsert_session(created)
        await self._switch_session(session_id)

    async def _register_root(self, client: TuiClient, root: str | None = None) -> None:
        """Best effort R1: make this shell's project root writable on the daemon.

        A pre-R1 daemon answers 404, which is not an error (`nini` behaves exactly
        like today). Anything else is a warning, never a blocked new session.

        ``root`` defaults to the shell's own project root; a ``/project`` filter
        passes **its** root, so a session created "in this project" is writable
        there even when `nini` was launched elsewhere.
        """
        from nini_cli.roots import ensure_root_registered

        _, error = await ensure_root_registered(client, root)
        if error:
            self._toast(t("cli.registerFailed", detail=error), severity="warning")

    async def _switch_session(self, session_id: str) -> None:
        await self.open_session(session_id)

    async def open_session(
        self,
        session_id: str,
        *,
        refresh: bool = False,
        readonly: bool = False,
        breadcrumb: str = "",
        parent_id: str | None = None,
    ) -> None:
        """Open (or re-activate) one session's transcript.

        A warm session switches instantly out of the LRU cache; a cold one costs
        exactly one ``snapshot?limit=50`` request — never a request for any other
        session.  The sidebar highlight moves **before** the request (the click
        must feel immediate), the transcript says ``正在打开 …`` until the page
        lands, and a generation counter drops a late page from an older click.

        ``readonly`` opens a subagent (contract N140): the transcript renders
        normally but the prompt refuses input, and ``breadcrumb`` (``父标题 ›
        label``) is shown at the top.  ``parent_id`` is where ``esc`` returns.
        """

        if not session_id:
            return
        self._apply_readonly(readonly, breadcrumb=breadcrumb, parent_id=parent_id)
        self._switch_generation += 1
        generation = self._switch_generation
        if self.store.has_transcript(session_id) and not refresh:
            self.store.activate(session_id)
            self._reset_turn_status()
            self.transcript.set_earlier_state("idle")
            self._refresh_all(force=True)
            self.transcript.go_bottom()
            self._focus_after_open()
            self._reload_queue()
            self.call_later(self._reload_questions)
            return
        # Optimistic: highlight the clicked row now; the pane says what is
        # loading instead of showing the previous session's transcript.
        self.opening_session = session_id
        self.opening_title = self._session_title(session_id)
        self.store.active_session = session_id
        self._reset_turn_status()
        self.transcript.set_earlier_state("idle")
        self._refresh_all(force=True)
        self._refresh_hint()
        try:
            payload = await self._fetch_snapshot_page(session_id)
        except Exception as exc:  # noqa: BLE001
            if generation != self._switch_generation:
                return
            self.opening_session = None
            self._toast(t("tui.openFailed", detail=exc), severity="warning")
            self._refresh_all(force=True)
            return
        if generation != self._switch_generation:
            return  # a newer click owns the pane
        self.opening_session = None
        change = self.store.load_snapshot(payload, session_id=session_id)
        self.store.activate(session_id)
        self._reset_turn_status()
        self.transcript.set_earlier_state("idle")
        self._refresh_all(force=True)
        self.transcript.go_bottom()
        self._focus_after_open()
        self._reload_queue()
        self.call_later(self._reload_questions)
        for notice in change.notices:
            self._toast(notice, severity="warning")

    def _focus_after_open(self) -> None:
        """A click on a row keeps the list focused (arrows keep working);
        opening from a dialog / command lands in the prompt."""

        if not isinstance(self.focused, (SessionList, TranscriptView)):
            self.prompt.focus()

    def _session_title(self, session_id: str) -> str:
        session = self.store.sessions.get(session_id)
        title = (session.title or "") if session is not None else ""
        return title or t("tui.newSession")

    # ------------------------------------------------------- read-only subagent
    def _apply_readonly(
        self, readonly: bool, *, breadcrumb: str = "", parent_id: str | None = None
    ) -> None:
        """Enter/leave the read-only subagent view (N140).

        The prompt is disabled instead of hidden: the reader still sees where a
        reply *would* go, and `只读（子代理）` sits above the transcript with the
        breadcrumb back to the parent.
        """

        self.readonly = bool(readonly)
        self.readonly_crumb = breadcrumb if readonly else ""
        self._readonly_parent = parent_id if readonly else None
        try:
            self.prompt.read_only = self.readonly
            self.prompt.placeholder = (
                t("tui.readonly.placeholder") if self.readonly else t("tui.prompt.placeholder")
            )
        except Exception:  # noqa: BLE001 — prompt might not be mounted yet
            pass
        self._refresh_readonly_banner()

    def _exit_readonly(self) -> None:
        """Esc from a subagent transcript: back to its parent (or just unlock)."""

        parent = self._readonly_parent
        self._apply_readonly(False)
        if parent:
            self.run_worker(self.open_session(parent), name="session")
        else:
            self._refresh_all(force=True)

    def _refresh_readonly_banner(self) -> None:
        try:
            banner = self.query_one("#readonly-banner", Static)
        except Exception:  # noqa: BLE001 — before compose / teardown race
            return
        if self.readonly and self.readonly_crumb:
            banner.update(Text(t("tui.readonly.banner", crumb=self.readonly_crumb), style=pal.WARN))
            banner.display = True
        else:
            banner.display = False
            banner.update(Text(""))

    async def _open_recent_session(self) -> None:
        """Enter on an empty prompt with nothing open: the newest session."""

        order = self.store.session_order
        if not order:
            await self._new_session()
            return
        await self.open_session(order[0])

    def _cycle_session(self, step: int) -> None:
        order = self.store.session_order
        if not order:
            self._toast(t("tui.emptySessions"))
            return
        try:
            index = order.index(self.store.active_session or "")
        except ValueError:
            index = -1 if step > 0 else 0
        target = order[(index + step) % len(order)]
        self.run_worker(self._switch_session(target), name="session")

    def action_toggle_sidebar(self) -> None:
        if self._modal_open():
            return
        panel = self.sidebar
        panel.display = not panel.display
        if panel.display:
            self._refresh_sidebar()
        self.prompt.focus()

    def action_toggle_last_card(self) -> None:
        change = self.store.toggle_last_card()
        self.transcript.refresh_content(change.touched_messages)

    def action_command_palette(self) -> None:
        self._act_command_palette("command.palette.show")

    def action_help(self) -> None:
        self._act_help("help.show")

    def _palette_result(self, result: tuple[str, str] | None) -> None:
        if result is not None:
            kind, identifier = result
            if kind == "action":
                self.dispatch(identifier)
            else:
                self.run_worker(self.run_command(identifier), name="command")
        if not self._modal_open():
            self.prompt.focus()

    # ------------------------------------------- inline completion (/, @)
    def update_completion(self, text: str) -> None:
        """Prompt changed: refresh the inline panel for `/` or `@`."""

        if self._modal_open() or getattr(self, "ime_composing", False):
            self.file_complete.hide()
            return
        command = command_token(text)
        if command is not None:
            self._show_commands(command[1])
            return
        token = at_token(text)
        if token is None:
            self.file_complete.hide()
            return
        self.run_worker(self._refresh_completion(token), name="file-complete", exclusive=True)

    # Backwards-compatible name (older callers / scripts).
    def update_file_complete(self, token: tuple[int, str] | None) -> None:
        if token is None:
            self.file_complete.hide()
            return
        self.update_completion(self.prompt.text)

    def hide_completion(self) -> None:
        self.file_complete.hide()

    def _show_commands(self, query: str) -> None:
        needle = query.strip().lower()
        # Prefix matches win outright (`/mo` is `/model`, never `/import` via a
        # subsequence); fuzzy matching only fills in when nothing starts with it.
        prefix = [command for command in COMMANDS if command.name.startswith(needle)]
        candidates = prefix or [
            command
            for command in COMMANDS
            if not needle
            or needle in command.name.lower()
            or needle in command.description.lower()
            or fuzzy_score(needle, command.name) is not None
        ]
        rows = [
            {
                "kind": "command",
                "name": command.name,
                "description": command.description,
                "insert": f"/{command.name} ",
            }
            for command in candidates
        ]
        if not rows:
            # A filtered-to-nothing list is not an error; the red line is for
            # commands that were actually executed and did not exist.
            self.file_complete.hide()
            return
        self.prompt_notice.clear()
        self.file_complete.show(rows, query, mode="command")

    async def _refresh_completion(self, token: tuple[int, str] | None) -> None:
        # 120 ms: one request per pause, not one per keystroke. `exclusive=True`
        # cancels the previous worker, so a stale answer can never win.
        await asyncio.sleep(0.12)
        if token is None or at_token(self.prompt.text) != token:
            return
        query = token[1]
        client = self._ensure_client()
        # `@` lists the session's project (the same directory `!cmd` runs in),
        # not the directory `nini` was launched from.
        root = self._session_cwd()
        files: list[dict[str, Any]] = []
        if supports(client, "files_search"):
            try:
                if accepts_keyword(client.files_search, "root"):
                    files = await client.files_search(query, limit=10, root=root)  # type: ignore[attr-defined]
                else:
                    files = await client.files_search(query, limit=10)  # type: ignore[attr-defined]
            except Exception:  # noqa: BLE001 — completion is best-effort
                files = []
        if self._skills is None:
            self._skills = await self._load_skills()
        if at_token(self.prompt.text) != token:
            return
        if self._session_cwd() != root:
            # The user switched project while the search was in flight: rows for
            # the old root would insert paths that do not exist here.
            return
        # A new `@` query rewinds paging to page 0. A page flip within the same
        # query keeps the cached file rows, so scrolling skills never costs a
        # second file search.
        if token != self._completion_token:
            self._completion_token = token
            self._skill_page = 0
        self._completion_files = []
        for item in files:
            kind = str(item.get("kind") or "file")
            path = str(item.get("path") or "")
            if not path:
                continue
            self._completion_files.append(
                {
                    **item,
                    "kind": kind,
                    "path": path,
                    "insert": f"@{path}" + ("/" if kind == "dir" else " "),
                }
            )
        self._render_completion(query)

    async def _load_skills(self) -> list[dict[str, Any]]:
        client = self._ensure_client()
        if not supports(client, "skills"):
            return []
        try:
            items = await client.skills()  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 — the picker degrades, it never breaks
            return []
        return [item for item in items if isinstance(item, dict) and item.get("name")]

    def _skill_matches(self, query: str) -> list[dict[str, Any]]:
        """Every skill that matches `query`, ranked — the *unpaged* list."""
        needle = query.strip().lower()
        ranked: list[tuple[int, int, str, dict[str, Any]]] = []
        for skill in self._skills or []:
            name = str(skill.get("name") or "")
            triggers = [str(item) for item in skill.get("triggers") or []]
            haystack = " ".join([name, str(skill.get("description") or ""), *triggers]).lower()
            prefix = bool(needle) and name.lower().startswith(needle)
            if needle and needle not in haystack and not prefix:
                continue
            # Name-prefix matches first, then local sources (project > nini),
            # then remote: `@sk` must surface `skill-runner` even when 40
            # imported skills also contain the letters "sk" somewhere in their
            # description.
            source_rank = {"project": 0, "nini": 1}
            own = source_rank.get(str(skill.get("source") or ""), 2)
            ranked.append((0 if prefix else 1, own, name, skill))
        ranked.sort(key=lambda row: (row[0], row[1], row[2]))
        return [row[3] for row in ranked]

    def _match_skills(self, query: str, page: int = 0) -> list[dict[str, Any]]:
        """One page (`page * SKILL_PAGE` onward) of the ranked skills."""
        matched = self._skill_matches(query)
        start = max(0, page) * SKILL_PAGE
        return matched[start : start + SKILL_PAGE]

    def _skill_has_more(self, query: str, page: int | None = None) -> bool:
        """`true` while a page after `page` (default: the current one) exists."""
        current = max(0, self._skill_page if page is None else page)
        return (current + 1) * SKILL_PAGE < len(self._skill_matches(query))

    def _render_completion(self, query: str) -> None:
        """Paint the cached file rows + every skills page loaded so far + footer.

        Skills *append*: reaching the bottom of page N appends page N+1, so the
        list grows the same way the web panel grows (the OptionList scrolls).
        """
        matched = self._skill_matches(query)
        shown_end = (max(0, self._skill_page) + 1) * SKILL_PAGE
        shown_skills = matched[:shown_end]
        rows = list(self._completion_files)
        for skill in shown_skills:
            rows.append(
                {
                    "kind": "skill",
                    "name": skill["name"],
                    "path": f"@skill:{skill['name']}",
                    "description": skill.get("description") or "",
                    "source": skill.get("source") or "",
                    "insert": f"@skill:{skill['name']} ",
                }
            )
        if not rows:
            self.file_complete.hide()
            self.prompt_notice.show(t("tui.complete.empty", query=f"@{query}"))
            return
        self.prompt_notice.clear()
        footer: str | None = None
        if matched:
            remaining = len(matched) - len(shown_skills)
            footer = (
                t("tui.complete.more", n=remaining)
                if remaining > 0
                else t("tui.complete.total", n=len(matched))
            )
        # A query that only matches skills (`@sk`) shows the Skills group alone:
        # drop the (empty) file group by not passing any path rows.
        self.file_complete.show(rows, query, footer=footer)

    def completion_visible(self) -> bool:
        return self.file_complete.visible

    def completion_key(self, key: str) -> bool:
        """Handle a key while the inline panel is open. Returns True when consumed."""

        if not self.file_complete.visible:
            return False
        if key == "escape":
            self.file_complete.hide()
            return True
        if key == "up":
            self.file_complete.move(-1)
            return True
        if key == "down":
            token = at_token(self.prompt.text)
            query = token[1] if token else ""
            # On the last row, ↓ appends the next skills page (and lands on its
            # first skill) instead of wrapping — the TUI's "keep scrolling".
            if (
                token is not None
                and self.file_complete.at_last_selectable()
                and self._skill_has_more(query)
            ):
                self._skill_page += 1
                self._render_completion(query)
                # Land on the first row of the page just appended.
                self.file_complete.highlight_skill(self._skill_page * SKILL_PAGE)
                return True
            self.file_complete.move(1)
            return True
        if key in {"tab", "enter"}:
            self._accept_completion(execute=key == "enter")
            return True
        return False

    def _accept_completion(self, *, execute: bool) -> None:
        item = self.file_complete.highlighted()
        mode = self.file_complete.mode
        if item is None:
            self.file_complete.hide()
            return
        if mode == "command":
            self.file_complete.hide()
            if execute:
                line = str(item.get("insert") or "").strip()
                self.prompt.load_text("")
                self._run_slash(line)
            else:
                self.prompt.load_text(str(item.get("insert") or ""))
                self.prompt.move_cursor(self.prompt.document.end)
            self.prompt.focus()
            return
        token = at_token(self.prompt.text)
        if token is None:
            self.file_complete.hide()
            return
        insert = str(item.get("insert") or "")
        if not insert:
            self.file_complete.hide()
            return
        head = self.prompt.text[: token[0]]
        # `load_text` fires the change handler, which hides the panel for a file
        # (`@README.md ` is no longer a live token) and refreshes it for a
        # directory (`@src/` is) — no manual bookkeeping.
        self.prompt.load_text(head + insert)
        self.prompt.move_cursor(self.prompt.document.end)
        self.prompt.focus()

    def _session_result(self, result: SessionChoice | None) -> None:
        """Dialog callback — **synchronous**, by design (docs/TUI.md: 点击处理没有同步重活).

        Textual runs a screen's result callback on the message pump
        (``Screen.dismiss`` → ``ResultCallback`` → ``requester.call_next`` →
        ``_flush_next_callbacks`` → ``await invoke(...)``): anything awaited here
        blocks every key, click and repaint until it returns.  So this method
        only builds strings and starts a worker; the alignment and the
        ``snapshot?limit=50`` both happen inside that worker.

        Deleting happens inside the panel (confirm dialog on top, row removed in
        place); the dialog only ever reports a session to open.  The panel spans
        **every** project (T444), so the pick may be foreign to the active
        ``/project`` filter — see :meth:`_align_project_for`.
        """

        if result is None:
            self.prompt.focus()
            return
        if result.readonly:
            crumb = (
                f"{result.parent_title} › {result.label}" if result.parent_title else result.label
            )
            self.run_worker(self._open_readonly(result, crumb), name="session")
            return
        self.run_worker(self._open_picked(result), name="session")

    async def _open_picked(self, result: SessionChoice) -> None:
        """Align the project context, then open — as one worker, never on the pump."""

        await self._align_project_for(result.cwd)
        await self._switch_session(result.session_id)

    async def _open_readonly(self, result: SessionChoice, crumb: str) -> None:
        """A subagent opens read-only; its worker aligns the project too."""

        await self._align_project_for(result.cwd)
        await self.open_session(
            result.session_id,
            readonly=True,
            breadcrumb=crumb,
            parent_id=result.parent_id,
        )

    async def _align_project_for(self, cwd: str) -> None:
        """Move the ``/project`` context onto the project a picked session belongs to.

        One daemon serves every project on the machine (``GET /api/sessions``
        takes ``?project=``; ``GET /api/sessions/{id}/snapshot`` takes none —
        ``apps/nini-service/nini_service/routes.py:1586`` / ``:2315``), so a
        foreign session opens over the same connection.  What has to move is
        *our* context: the sidebar highlights the filter's project and the status
        row names it, so leaving the old filter on would point at a project the
        open transcript is not part of.

        Policy — deliberately only these outcomes:

        * no filter active — nothing to do, every project is already included;
        * the pick's ``cwd`` already sits under the filtered root — nothing to
          do either, and no request is spent proving it;
        * the session resolves to another project row (its ``cwd`` sits under
          that root) — switch the filter to it; the page-one reload that follows
          is the same one ``/project`` does, so the sidebar stays consistent;
        * it does not resolve — fall back to 全部项目 and say why.  Guessing a
          project, or silently keeping the old highlight, is not an option.

        A session from **another workspace** cannot reach this point: workspaces
        are separate ``NINI_HOME`` profiles with their own daemon and token
        (``apps/nini-cli/nini_cli/commands/workspace.py:1``), so their sessions
        are not in this connection's list at all.
        """

        if self.project_filter_id() is None:
            return
        root = self._project_path()
        if root and cwd.strip() and is_within(cwd, root):
            # The pick is already inside the filtered project: nothing moves,
            # and no request is spent proving what `cwd` already says.
            return
        target = await self._project_row_for_cwd(cwd)
        if target is not None and str(target.get("id") or "") == self.project_filter_id():
            return
        await self._set_project_filter(target)
        if target is None:
            self.store.add_system_message("· " + t("tui.sessions.scopeFellBack"))
        self._refresh_all(force=True)

    async def _project_row_for_cwd(self, cwd: str) -> dict[str, Any] | None:
        """The project row whose root contains ``cwd`` (the most specific one).

        ``GET /api/projects`` is the only authority here — the same table
        ``/project`` resolves ids against.  A broken list reads as "unknown"
        (the caller then falls back to 全部项目) instead of a guessed row.
        """

        if not cwd.strip():
            return None
        try:
            rows = await self._project_rows()
        except Exception:  # noqa: BLE001 — unknown beats a wrong project
            rows = list(self._project_cache)
        best: dict[str, Any] | None = None
        best_len = -1
        for row in rows:
            path = str(row.get("path") or "")
            if path and len(path) > best_len and is_within(cwd, path):
                best, best_len = row, len(path)
        return best

    def _confirm_delete(self, session_id: str) -> None:
        if self._modal_open():
            return
        session = self.store.sessions.get(session_id)
        label = session.short_title if session is not None else session_id
        # T436: the confirm names the session, says it is irreversible, and —
        # only when the transcript is already in memory — how many messages go
        # with it. A never-opened session gets no invented count.
        detail = ""
        count = self.store.loaded_count(session_id) if self.store.has_transcript(session_id) else 0
        if count:
            detail = t("tui.confirmDelete.count", count=count)
        self.push_screen(
            ConfirmScreen(t("tui.confirmDelete", title=label), detail=detail),
            lambda confirmed: self._delete_result(session_id, bool(confirmed)),
        )

    def _delete_result(self, session_id: str, confirmed: bool) -> None:
        if not confirmed:
            self.prompt.focus()
            return
        self.run_worker(self._delete_session(session_id), name="delete")

    async def _delete_session(self, session_id: str) -> None:
        try:
            await self._delete_session_quiet(session_id)
        except Exception as exc:  # noqa: BLE001 — the row stays, the line says why
            self._toast(t("tui.deleteFailed", detail=exc), severity="error")
            self._refresh_views(Change(sessions_changed=True))
            return
        self._toast(t("tui.deleted"))

    async def _delete_session_quiet(self, session_id: str) -> None:
        """Delete through the service; raises so the picker can show the error.

        The sidebar path wraps this in :meth:`_delete_session`; the session
        picker keeps its own error row instead of posting a transcript line
        behind a modal.

        Deleting the **open** session returns to the list (the welcome pane) and
        clears the draft instead of silently opening a neighbour: the reader
        asked to remove *this* conversation, not to be dropped into another one.
        """

        client = self._ensure_client()
        if not supports(client, "delete_session"):
            raise RuntimeError(t("tui.deleteUnsupported"))
        was_active = self.store.active_session == session_id
        await client.delete_session(session_id)  # type: ignore[attr-defined]
        self.store.remove_session(session_id)
        if was_active:
            self.store.active_session = None
            self._clear_prompt()
        self.store.add_system_message("· " + t("tui.deleted"))
        self._refresh_all(force=True)

    def _rename_result(self, title: str | None) -> None:
        session = self.store.active
        if title and session is not None:
            self.run_worker(self._apply_rename(session.id, title), name="rename")
        self.prompt.focus()

    async def _apply_rename(self, session_id: str, title: str) -> None:
        """Persist a rename through ``PATCH /api/sessions/{id}`` (contract TBD).

        The title is painted optimistically (the row and the header move now);
        a server that cannot rename is refused **before** the optimistic edit,
        so the ledger never claims a rename that never happened. A failed call
        restores the old title.
        """

        session = self.store.sessions.get(session_id)
        if session is None:
            return
        client = self._ensure_client()
        if not supports(client, "update_session"):
            self._toast(t("tui.renameUnsupported"), severity="warning")
            return
        previous = session.title
        session.title = title
        self._refresh_views(Change(structural=True, sessions_changed=True))
        try:
            raw = await client.update_session(session_id, title=title)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 — roll back, then say so
            session.title = previous
            self._refresh_views(Change(structural=True, sessions_changed=True))
            self._toast(t("tui.renameFailed", detail=exc), severity="error")
            return
        if isinstance(raw, Mapping) and raw.get("id"):
            self.store.upsert_session(raw)
        self.store.add_system_message("· " + t("tui.renamed", title=session.short_title))
        self._refresh_views(Change(structural=True, sessions_changed=True))

    def _known_models(self) -> list[str]:
        models: list[str] = []
        for candidate in [self._new_model, self.store.default_model, self.store.model_name()]:
            if candidate and candidate not in models and candidate != "default":
                models.append(candidate)
        for sid in self.store.session_order:
            session = self.store.sessions.get(sid)
            if session is not None and session.model and session.model not in models:
                models.append(session.model)
        return models

    def _model_result(self, model: str | None) -> None:
        if model:
            self._select_model(model, announce=True)
        self.prompt.focus()

    def _select_model(self, model: str, *, announce: bool = False) -> None:
        self._new_model = model
        self.store.default_model = model
        self.store.add_system_message("· " + t("tui.modelSelected", model=model))
        self._refresh_views(Change(structural=True))
        if announce:
            self._refresh_status()

    def _last_assistant_text(self) -> str:
        for message in reversed(self.store.active_messages()):
            if message.role != "assistant":
                continue
            chunks = [
                part.text.strip()
                for part in self.store.parts_of(message)
                if part.type == "text" and part.text.strip()
            ]
            if chunks:
                return "\n\n".join(chunks)
        return ""

    def _unknown_command_text(self, name: str) -> str:
        match = min(
            (
                (score, command.name)
                for command in COMMANDS
                if (score := fuzzy_score(name, command.name)) is not None
            ),
            default=None,
        )
        hint = t("tui.unknownCommandHint", name=match[1]) if match else ""
        return t("tui.unknownCommand", name=name, hint=hint)

    def clear_prompt_notice(self) -> None:
        """The red line lives until the next keystroke or a successful action."""

        try:
            self.prompt_notice.clear()
        except Exception:  # noqa: BLE001 — before mount
            pass

    def _run_slash(self, line: str) -> None:
        head, _, tail = line.partition(" ")
        name = head.lstrip("/").strip()
        if name not in {command.name for command in COMMANDS}:
            self.prompt_notice.show(self._unknown_command_text(name))
            self.prompt.focus()
            return
        self.prompt_notice.clear()
        self.run_worker(self.run_command(name, tail.strip()), name="command")

    # ------------------------------------------------------- !shell / #memory
    async def _run_shell(self, command: str) -> None:
        """`!cmd` — run in the session's PTY and show the output in the main pane.

        The PTY is created for the session's cwd — the path the session is bound
        to — and torn down right after the command: this is a one-shot run, not
        a live terminal. With no session (or a session without ``cwd``) it falls
        back to the workspace. Output is echoed as a normal system block, so it
        scrolls, copies and survives the next redraw like any other message.
        """
        if self.store.active_session is None:
            # Like typing a message: `!cmd` needs a session for its transcript
            # block, so open the newest one instead of writing to the welcome pane.
            await self._open_recent_session()
        client = self._ensure_client()
        if not (supports(client, "run_shell") or supports(client, "start_shell_job")):
            self.store.add_system_message("! " + t("tui.shell.failed", detail="unsupported"))
            self._refresh_views(Change(structural=True))
            self.prompt.focus()
            return
        session = self.store.active
        # One source for both the daemon call and the header: the session's cwd.
        # `_session_cwd` is re-read here, after a possible `_open_recent_session`,
        # so a just-opened session's project is the directory the command uses.
        cwd = self._session_cwd() or None
        root = self._shell_root()
        if supports(client, "start_shell_job"):
            # A daemon with `shell.background` does not make the prompt wait:
            # the job streams into a transcript block while typing stays live.
            await self._start_shell_job(client, command, cwd=cwd, root=root, session=session)
            return
        try:
            output = await client.run_shell(command, cwd=cwd)  # type: ignore[attr-defined]
        except ShellCwdRefused as exc:
            # R4.2: show the daemon's hint; the session keeps its cwd (no silent
            # fallback to the parent root — that would hide the real problem).
            path = exc.path or str(cwd or "")
            hint = exc.hint or f"nini workspace add {path}".strip()
            self.store.add_system_message("! " + t("tui.shellCwdNotAllowed", path=path, hint=hint))
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message("! " + t("tui.shell.failed", detail=exc))
        else:
            header = shell_header(command, background=False, cwd=cwd, root=root)
            body = str(output or "").rstrip() or "(no output)"
            self.store.add_system_message(f"{header}\n{body}")
        self._refresh_views(Change(structural=True))
        self._refresh_hint()
        self.prompt.focus()

    def _act_shell_kill(self, action_id: str = "") -> None:
        """`<leader>k`: stop the newest background `!cmd`.

        Only one at a time: the common case is a single runaway `npm run dev`,
        and a picker would be more ceremony than the problem. Jobs are killed
        newest-first, so pressing it twice stops the last two.
        """

        running = self.store.running_shell_jobs()
        if not running:
            self.run_worker(self._notice(t("tui.shell.jobNoneRunning")), name="notice")
            return
        self.run_worker(self._kill_shell_job(running[-1]), name="shell-kill")

    async def _kill_shell_job(self, view: object) -> None:
        """Ask the daemon to stop a job, then freeze the block either way.

        The daemon also emits ``shell.exited`` with ``status="killed"``; freezing
        here means the transcript stops looking live even if that frame is lost
        (dead socket, daemon restarted mid-kill). The event path is idempotent.
        """

        job_id = str(getattr(view, "job_id", "") or "")
        if not job_id:
            return
        client = self._ensure_client()
        try:
            if not supports(client, "kill_shell_job"):
                raise RuntimeError("unsupported")
            await client.kill_shell_job(job_id)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001 — a dead daemon lands here too
            self.store.add_system_message("! " + t("tui.shell.failed", detail=exc))
        else:
            self._refresh_views(
                self.store.finish_shell_job(job_id, status="killed", exit_code=None)
            )
            # The block's footer changes, but the block itself is often scrolled
            # out of view by the time the user wants to stop a job. Without a
            # line at the bottom, the keypress looks like it did nothing.
            self.store.add_system_message(
                t("tui.shell.killedNotice", command=str(getattr(view, "command", "")))
            )
        self._refresh_views(Change(structural=True))
        self._refresh_hint()
        self.prompt.focus()

    async def _start_shell_job(
        self,
        client: TuiClient,
        command: str,
        *,
        cwd: str | None,
        root: str,
        session: object,
    ) -> None:
        """`!cmd` on a daemon with `shell.background`: start it and keep typing.

        Only the *start* is awaited. Output arrives later as ``shell.output``
        events and lands in the block this creates, so a long command never
        freezes the prompt (the old `run_shell` path had to wait for the marker).
        """

        sid = getattr(session, "id", None)
        try:
            job = await client.start_shell_job(command, cwd=cwd, session=sid)
        except ShellCwdRefused as exc:
            # R4.2: same rule as the blocking path — show the fix, keep cwd.
            path = exc.path or str(cwd or "")
            hint = exc.hint or f"nini workspace add {path}".strip()
            self.store.add_system_message("! " + t("tui.shellCwdNotAllowed", path=path, hint=hint))
        except Exception as exc:  # noqa: BLE001 — a dead daemon lands here too
            self.store.add_system_message("! " + t("tui.shell.failed", detail=exc))
        else:
            job_id = str(job.get("job_id") or "")
            if not job_id:
                self.store.add_system_message("! " + t("tui.shell.failed", detail="no job_id"))
            else:
                # cwd/root are frozen with the job: a later session switch must
                # not change where this (possibly still running) block says it ran.
                self._refresh_views(
                    self.store.begin_shell_job(job_id, command, session_id=sid, cwd=cwd, root=root)
                )
        self._refresh_views(Change(structural=True))
        self._refresh_hint()
        self.prompt.focus()

    async def _append_memory(self, note: str) -> None:
        """`#note` — append one line to `<NINI_HOME>/MEMORY.md` and say so."""

        if self.store.active_session is None:
            # The confirmation is a transcript line, which needs a session.
            await self._open_recent_session()
        home = Path(os.environ.get("NINI_HOME") or (Path.home() / ".nini")).expanduser()
        path = home / "MEMORY.md"
        try:
            home.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as handle:
                handle.write(note.replace("\n", " ").strip() + "\n")
        except OSError as exc:
            self.prompt_notice.show(t("tui.memoryFailed", detail=exc))
            self.prompt.focus()
            return
        self.store.add_system_message("· " + t("tui.memorySaved", path=path))
        self._refresh_views(Change(structural=True))
        self.prompt.focus()

    def _act_history_search(self, action_id: str = "") -> None:
        if self._modal_open():
            return
        if not self._history:
            self._toast(t("tui.history.empty"))
            return
        self.push_screen(HistorySearchScreen(self._history), self._history_result)

    def _history_result(self, text: str | None) -> None:
        if text is not None:
            self.prompt.load_text(text)
            self.prompt.move_cursor(self.prompt.document.end)
        self.prompt.focus()

    async def run_command(self, name: str, argument: str = "") -> None:
        if name == "quit":
            self._exit_app()
            return
        if name == "new":
            await self._new_session()
            return
        if name == "sessions":
            self._open_sessions()
            return
        if name == "project":
            await self._run_project_command(argument)
            return
        if name == "queue":
            self._act_queue_open()
            return
        if name == "files":
            await self._show_files(argument or ".")
            return
        if name == "terminal":
            await self._notice(t("tui.stub.terminal"))
            return
        if name == "clear":
            self.prompt.load_text("")
            self.prompt.focus()
            await self._notice(t("tui.cleared"))
            return
        if name == "copy":
            self._act_copy()
            self.prompt.focus()
            return
        if name == "help":
            self.action_help()
            return
        if name == "mcp":
            await self._notice(t("tui.mcpNotice"))
            return
        if name == "model":
            reason = self.agent_unavailable("model")
            if reason is not None:
                await self._notice(reason)
                return
            self._act_model_list()
            return
        if name == "pin":
            reason = self.agent_unavailable("pin")
            if reason is not None:
                await self._notice(reason)
                return
            session = self.store.active
            if session is None:
                await self._notice(t("tui.noSessionToPin"))
                return
            self.run_worker(self._toggle_pin(session.id), name="pin")
            return
        if name == "stop":
            self._interrupt()
            return
        if name == "compact":
            await self._compact_session(argument)
            return
        if name == "loop":
            self._run_loop_command(argument)
            return
        if name == "lang":
            await self._set_interface_language(argument)
            return
        if name == "theme":
            await self._set_interface_theme(argument)
            return
        if name == "import":
            await self._notice(t("tui.importNotice"))
            return
        await self._notice(t("tui.commandNotImplemented", name=name))

    # ------------------------------------------------------------- /compact
    def compact_capable(self) -> bool:
        """`/api/info.capabilities` advertises `context.compact` *and* the seam.

        The bit is only set by a daemon whose engine owns the transcript (core,
        or a router with a core agent connected). The method check keeps a
        protocol double from pretending to compact.
        """

        capabilities = set(self.capabilities)
        server = self.store.server if isinstance(self.store.server, dict) else {}
        advertised = server.get("capabilities")
        if isinstance(advertised, list):
            capabilities.update(str(item) for item in advertised if isinstance(item, str))
        if "context.compact" not in capabilities:
            return False
        client = self._client
        return client is None or supports(client, "compact")

    async def _compact_session(self, argument: str) -> None:
        """`/compact [keep]` — fold the older transcript into a summary.

        Runs in the prompt worker, so the keyboard stays live; the only feedback
        is one line above the prompt (in flight) and one line in the transcript
        (the numbers). No full-screen state, no confirmation.
        """

        keep = compact_ui.parse_keep(argument)
        if keep is None:
            await self._notice(t("tui.compact.usage"))
            return
        session = self.store.active
        if session is None:
            await self._notice(t("tui.compact.needSession"))
            return
        if self.store.turn_running:
            await self._notice(t("tui.compact.running"))
            return
        if not self.compact_capable():
            await self._notice(t("tui.compact.unsupported"))
            return
        client = self._ensure_client()
        self.prompt_notice.show(t("tui.compact.inProgress"))
        try:
            payload = await client.compact(session.id, keep=keep)
        except Exception as exc:  # noqa: BLE001 — a dead daemon lands here too
            self.prompt_notice.clear()
            await self._notice(self._compact_failure_text(exc))
            return
        self.prompt_notice.clear()
        dropped, summary = compact_ui.summary_counts(payload)
        await self._notice(t("tui.compact.done", dropped=dropped, summary=summary))

    def _compact_failure_text(self, exc: Exception) -> str:
        """409 / 400 / 501 → the sentence that unblocks the user."""

        code = str(getattr(exc, "code", "") or "")
        status = getattr(exc, "status_code", None)
        if code in {"turn_running", "compact_running"} or status == 409:
            return t("tui.compact.busy")
        if code == "nothing_to_compact" or status == 400:
            return t("tui.compact.nothing")
        # The bit was on, but this session's agent keeps its own context (ACP).
        if code == "compact_unsupported" or status == 501:
            return t("tui.compact.unsupportedAgent")
        return t("tui.compact.failed", detail=exc)

    # ---------------------------------------------------------------- /loop
    def loop_capable(self) -> bool:
        """`/api/info.capabilities` advertises `loop` *and* the seam knows it.

        A daemon without the bit gets no entry at all (design §6.3); the method
        check keeps a protocol double from pretending to support a run.
        """

        capabilities = set(self.capabilities)
        server = self.store.server if isinstance(self.store.server, dict) else {}
        capabilities |= loop_ui.normalize_capabilities(server)
        if not loop_ui.loop_capable(capabilities):
            return False
        client = self._client
        return client is None or supports(client, "loop_get")

    def _loop_session_id(self) -> str:
        session = self.store.active
        return str(getattr(session, "id", "") or "")

    def _loop_confirm_pending(self, kind: str) -> bool:
        return bool(self._loop_confirm and self._loop_confirm.get("kind") == kind)

    def _run_loop_command(self, argument: str) -> None:
        """`/loop <goal>` asks for consent first; subcommands act directly."""

        action, rest = loop_ui.parse_loop_args(argument)
        if not self.loop_capable():
            if rest:
                # §6.3: honest degradation — the goal becomes a normal prompt.
                self.run_worker(self._notice(t("tui.loop.unsupported")), name="notice")
                self.run_worker(self._open_recent_then_send(rest), name="turn")
            else:
                self.run_worker(self._notice(t("tui.loop.unsupported")), name="notice")
            return
        if action == "start":
            if not rest:
                self.run_worker(self._notice(t("tui.loop.usage")), name="notice")
                return
            if not self._loop_session_id():
                self.run_worker(self._notice(t("tui.loop.needSession")), name="notice")
                return
            # Design §5: the risk text *is* the confirmation. Nothing is sent
            # until the user answers `yes` on the next submit.
            self._loop_confirm = {"kind": "start", "goal": rest}
            self.run_worker(self._notice(t("tui.loop.risk", goal=rest)), name="notice")
            return
        if action == "status":
            self.run_worker(self._loop_status(), name="loop")
            return
        if action in {"pause", "resume", "done"}:
            self.run_worker(self._loop_action(action), name="loop")
            return
        if action == "stop":
            self._loop_confirm = {"kind": "stop"}
            self.run_worker(self._notice(t("tui.loop.stopConfirm")), name="notice")
            return
        if action == "audit":
            self.run_worker(self._loop_audit(rest), name="loop")
            return
        if action == "budget":
            # 服务端契约目前只开放 pause/resume/done；预算只允许上调一次，
            # 没有接口前不假装能改。
            self.run_worker(self._notice(t("tui.loop.budgetUnsupported")), name="notice")
            return
        self.run_worker(self._notice(t("tui.loop.usage")), name="notice")

    def on_loop_chip_clicked(self, _event: object) -> None:
        """Clicking the chip opens the `/loop status` panel (design §5)."""

        if not self.loop_capable():
            return
        self.run_worker(self._loop_status(), name="loop")

    async def _confirm_loop(self, pending: Mapping[str, str]) -> None:
        """The `yes` path: start (acknowledged:true) or stop (DELETE once)."""

        session_id = self._loop_session_id()
        client = self._ensure_client()
        kind = pending.get("kind") or ""
        try:
            if kind == "start":
                if not supports(client, "loop_start"):
                    raise RuntimeError("unsupported")
                raw = await client.loop_start(  # type: ignore[attr-defined]
                    session_id, pending.get("goal", ""), acknowledged=True
                )
                self.store.loop_state = _loop_state_of(raw)
                await self._notice(t("tui.loop.started"))
            elif kind == "stop":
                if not supports(client, "loop_stop"):
                    raise RuntimeError("unsupported")
                raw = await client.loop_stop(session_id)  # type: ignore[attr-defined]
                self.store.loop_state = _loop_state_of(raw)
                await self._notice(t("tui.loop.stopped"))
        except Exception as exc:  # noqa: BLE001 — a dead daemon lands here too
            await self._notice(t("tui.loop.failed", detail=exc))
            return
        self._sync_turn_status()

    async def _loop_status(self) -> None:
        session_id = self._loop_session_id()
        if not session_id:
            await self._notice(t("tui.loop.needSession"))
            return
        client = self._ensure_client()
        try:
            if not supports(client, "loop_get"):
                raise RuntimeError("unsupported")
            raw = await client.loop_get(session_id)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            await self._notice(t("tui.loop.failed", detail=exc))
            return
        self.store.loop_state = _loop_state_of(raw)
        lines = loop_ui.status_lines(self.store.loop_state)
        await self._notice("\n".join(lines))
        self._sync_turn_status()

    async def _loop_action(self, action: str) -> None:
        session_id = self._loop_session_id()
        if not session_id:
            await self._notice(t("tui.loop.needSession"))
            return
        client = self._ensure_client()
        try:
            if not supports(client, "loop_action"):
                raise RuntimeError("unsupported")
            raw = await client.loop_action(session_id, action)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            await self._notice(t("tui.loop.failed", detail=exc))
            return
        self.store.loop_state = _loop_state_of(raw)
        copy = {
            "pause": t("tui.loop.paused"),
            "resume": t("tui.loop.resumed"),
            "done": t("tui.loop.done"),
        }.get(action, t("tui.loop.paused"))
        await self._notice(copy)
        self._sync_turn_status()

    async def _loop_audit(self, argument: str) -> None:
        session_id = self._loop_session_id()
        client = self._ensure_client()
        last = 20
        if argument.strip().isdigit():
            last = max(1, int(argument.strip()))
        try:
            if not supports(client, "loop_audit"):
                raise RuntimeError("unsupported")
            items = await client.loop_audit(session_id, last=last)  # type: ignore[attr-defined]
        except Exception as exc:  # noqa: BLE001
            await self._notice(t("tui.loop.failed", detail=exc))
            return
        if not items:
            await self._notice(t("tui.loop.none"))
            return
        lines = [
            f"{item.get('tool', '?')} · {str(item.get('argv_digest', ''))[:8]}" for item in items
        ]
        await self._notice("\n".join(lines))

    async def _show_files(self, path: str) -> None:
        client = self._ensure_client()
        # `/files` opens the session's project, like `@` and `!cmd`; a relative
        # path is resolved there by the daemon (`root=`), never against the
        # directory the CLI happened to be launched from.
        root = self._session_cwd()
        try:
            if accepts_keyword(client.files_tree, "root"):
                tree = await client.files_tree(path, depth=2, root=root)  # type: ignore[call-arg]
            else:
                tree = await client.files_tree(path, depth=2)  # type: ignore[call-arg]
        except Exception as exc:  # noqa: BLE001
            await self._notice(t("tui.filesFailed", detail=exc))
            return
        nodes: Sequence[dict] = []
        if isinstance(tree, dict):
            children = tree.get("children")
            if isinstance(children, list):
                nodes = [node for node in children if isinstance(node, dict)]
            elif isinstance(tree.get("items"), list):
                nodes = [node for node in tree["items"] if isinstance(node, dict)]
        elif isinstance(tree, list):
            nodes = [node for node in tree if isinstance(node, dict)]
        lines = flatten_tree(nodes)
        # The title says which directory was listed: `.` alone is ambiguous once
        # the root can be any session's project.
        label = path or "."
        if root and not os.path.isabs(label):
            label = os.path.normpath(os.path.join(root, label))
        self.push_screen(FilesScreen(lines, label))

    async def _notice(self, text: str) -> None:
        self.store.add_system_message(f"· {text}")
        self._refresh_views(Change(structural=True))
        self.prompt.focus()

    # -------------------------------------------------------------- language
    def _config_file(self) -> Path:
        """The config file ``/lang`` writes: the loaded one, else the default path."""

        source = getattr(self._config, "source", None)
        if source:
            return Path(source).expanduser()
        from nini_cli.config import config_path

        return config_path()

    async def _set_interface_language(self, argument: str) -> None:
        """``/lang`` — show the current language, or switch it (``zh``/``en``/``auto``).

        The switch is immediate: :mod:`nini_cli.i18n` holds the override in memory
        (``t()`` never reads a file) and :meth:`_relocalize` repaints the widgets
        that built their copy once — placeholder, sidebar heading, transcript
        blocks, approval bar. Everything else renders through ``t()`` per frame.
        """

        from nini_cli import i18n

        value = argument.strip().lower()
        if not value:
            await self._notice(t("tui.lang.usage", active=i18n.describe_active()))
            return
        mode = i18n.parse_language(value)
        if mode is None:
            self.prompt_notice.show(t("tui.lang.invalid", value=value))
            self.prompt.focus()
            return

        i18n.set_language(mode, source=i18n.SOURCE_RUNTIME)
        i18n.set_config_preference(None if mode == i18n.AUTO else mode)
        self._relocalize()

        from nini_cli.config import ConfigError, set_appearance_language

        path = self._config_file()
        try:
            set_appearance_language(mode, path)
        except (ConfigError, OSError, ValueError) as exc:
            self.prompt_notice.show(t("tui.lang.unsaved", path=path, detail=exc))
            self.prompt.focus()
            return

        if mode == i18n.AUTO:
            await self._notice(t("tui.lang.auto", active=i18n.describe_active()))
        else:
            await self._notice(t("tui.lang.switched", path=path))
        self.prompt.focus()

    def _relocalize(self) -> None:
        """Repaint every piece of chrome that captured its copy at build time."""

        try:
            self.prompt.placeholder = t("tui.prompt.placeholder")
        except Exception:  # noqa: BLE001 — before mount / teardown
            pass
        try:
            self.sidebar.query_one(".panel-title", Static).update(t("tui.sidebar.title"))
            self.sidebar.query_one("#session-search", Input).placeholder = t("tui.sidebar.search")
        except Exception:  # noqa: BLE001 — sidebar not built yet
            pass
        self._refresh_all(force=True)
        # `_refresh_approval` only re-renders when the request id changes; a
        # pending approval must follow the switch too.
        try:
            self.approval.relocalize()
        except Exception:  # noqa: BLE001 — no bar / not mounted
            pass
        # The session picker builds its day labels and hint once per render;
        # `置顶 / 今天 / 昨天` have to follow the language while it is open.
        screen = self.screen
        if isinstance(screen, SessionsScreen) and hasattr(screen, "relocalize"):
            try:
                screen.relocalize()
            except Exception:  # noqa: BLE001 — screen went away mid-switch
                pass

    # ----------------------------------------------------------------- theme
    _THEME_LABEL_KEYS = {
        "dark": "tui.theme.mode.dark",
        "light": "tui.theme.mode.light",
        "auto": "tui.theme.mode.auto",
    }
    """Localized name for a mode — ``深色`` / ``light`` — used inside notices."""

    def _theme_label(self, mode: str) -> str:
        return t(self._THEME_LABEL_KEYS.get(mode, "tui.theme.mode.auto"))

    def _switch_palette(self, mode: str, resolved: str) -> None:
        """Repaint every surface with ``resolved`` — no recompose, no scroll jump.

        ``$nini-*`` variables are re-read from :meth:`get_theme_variable_defaults`
        when the stylesheet is rebuilt, so swapping the palette + ``refresh_css``
        recolours the chrome in place.  Widgets that painted Rich text
        (transcript / status / sidebar / hint / approval) are re-rendered from
        the store afterwards with the reader's anchor held, so the transcript,
        the prompt draft and the scroll position all survive the switch.
        """

        self._theme_mode = mode
        self._theme_name = resolved
        self._palette = pal.activate(resolved)
        wanted = "textual-light" if resolved == "light" else "textual-dark"
        if self.theme != wanted:
            self.theme = wanted
        # Same tick as the swap: the watcher above also schedules a refresh, but
        # the repaint below must not run against the old variable values.
        self.refresh_css(animate=False)
        self.transcript.forget_render_theme()
        self._refresh_all(force=True, preserve_anchor=True)
        self._refresh_readonly_banner()

    async def _set_interface_theme(self, argument: str) -> None:
        """``/theme`` — show the current theme, or switch it (``dark``/``light``/``auto``).

        The switch repaints immediately (:meth:`_switch_palette`) and then writes
        ``[appearance] theme``.  A write failure never undoes the repaint: the UI
        keeps the new palette and one red line says the config was not saved.
        """

        value = argument.strip().lower()
        if not value:
            await self._notice(
                t(
                    "tui.theme.usage",
                    active=self._theme_label(self._theme_mode),
                    name=self._theme_label(self._theme_name),
                )
            )
            return
        if value not in pal.VALID_THEMES:
            self.prompt_notice.show(t("tui.theme.invalid", value=value))
            self.prompt.focus()
            return

        if value == "auto":
            # Same resolution as startup: NINI_THEME, then the terminal.
            resolved, warning = pal.resolve_theme(None)
        else:
            resolved, warning = value, None
        if warning:
            self._toast(warning, severity="warning")

        self._switch_palette(value, resolved)

        from nini_cli.config import ConfigError, set_appearance_theme

        path = self._config_file()
        forced = (os.environ.get("NINI_THEME") or "").strip()
        note = t("tui.theme.envNote", value=forced) if forced else ""
        try:
            set_appearance_theme(value, path)
        except (ConfigError, OSError, ValueError) as exc:
            self.prompt_notice.show(t("tui.theme.unsaved", path=path, detail=exc))
            self.prompt.focus()
            return

        # Keep the in-memory config honest for anything that reads it later.
        try:
            self._config.appearance_theme = value
        except Exception:  # noqa: BLE001 — no config object / frozen config in tests
            pass

        if value == "auto":
            await self._notice(
                t("tui.theme.auto", name=self._theme_label(resolved), path=path, note=note)
            )
        else:
            await self._notice(
                t("tui.theme.switched", name=self._theme_label(resolved), path=path, note=note)
            )

    def action_escape(self) -> None:
        # 设计 §5 / §6.1：loop 活跃时 Esc 从「打断本轮」升级为「暂停托管」，
        # 两者后果一致，暂停更符合意图；再按一次才打断本轮。
        state = self.store.loop_state
        if state and state.get("status") == "running" and self.loop_capable():
            self.run_worker(self._loop_action("pause"), name="loop")
            return
        self._act_session_interrupt("session.interrupt")

    # ---------------------------------------------------------- permissions
    def approve_permission(
        self, decision: str, *, remember: bool = False, scope: str = "once"
    ) -> None:
        pending = self.store.pending_permission()
        if pending is None:
            return
        self.run_worker(
            self._resolve_permission(pending, decision, remember=remember, scope=scope),
            name="permission",
        )

    async def _resolve_permission(
        self,
        entry: PermissionEntry,
        decision: str,
        *,
        remember: bool = False,
        scope: str = "once",
    ) -> None:
        if remember and decision == "allow":
            self._session_allow.add((entry.session, entry.tool))
        entry.decision = decision
        entry.by = "cli"
        self.store._trim_permissions()
        self._refresh_approval()
        self._refresh_views(Change(permissions_changed=True))
        try:
            await self._ensure_client().resolve_permission(entry.id, decision, scope=scope)
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message("! " + t("tui.approveFailed", detail=exc))
            self._refresh_views(Change(structural=True))
        finally:
            if self.store.pending_permission() is None:
                self.prompt.focus()
            else:
                # A remembered tool resolves the next queued request too.
                self._sync_permissions()

    # --------------------------------------------------------------- helpers
    def on_session_selected(self, message: SessionSelected) -> None:
        self.run_worker(self._switch_session(message.session_id), name="session")

    async def wait_bootstrap(self, timeout: float = 8.0) -> None:
        await asyncio.wait_for(self.bootstrap_done.wait(), timeout)

    async def wait_layout(self, timeout: float = 10.0) -> None:
        """Wait until the transcript has measured its whole history.

        Only the tail is measured on the first frame (a 1000-turn session must not
        delay the first keystroke); the rest follows in a background worker.
        """

        async def _wait() -> None:
            while not self.transcript.layout_complete:
                await asyncio.sleep(0.01)

        await asyncio.wait_for(_wait(), timeout)

    async def wait_scroll(self, timeout: float = 5.0) -> None:
        """Wait until the transcript's layout is complete and no scroll is pending.

        ``scroll_end`` (``go_bottom``, ``_reflow``, ``_finish_measure``) runs
        after the next screen refresh, which ``pilot.pause()`` does not wait
        for.  This waits on the transcript's own completion counter instead of
        adding pauses (T1221).
        """

        async def _wait() -> None:
            while not (self.transcript.layout_complete and self.transcript.scroll_settled):
                await asyncio.sleep(0.01)

        await asyncio.wait_for(_wait(), timeout)

    async def wait_turn(self, timeout: float = 8.0) -> None:
        """Wait until the optimistic turn flag clears (message.completed / abort)."""

        async def _wait() -> None:
            while self.store.turn_running:
                await asyncio.sleep(0.02)

        await asyncio.wait_for(_wait(), timeout)

    async def wait_for_earlier(self, timeout: float = 8.0) -> None:
        """Wait until an older-page request (and its layout) has settled."""

        async def _wait() -> None:
            while self._loading_earlier or self.transcript.earlier_state == "loading":
                await asyncio.sleep(0.01)
            # One more frame so the prepend's layout/anchor restore has run.
            await asyncio.sleep(0)

        await asyncio.wait_for(_wait(), timeout)

    def hint_text(self) -> str:
        """The bottom line as plain text (status counters, keys, tokens)."""

        return self._hint_plain

    def submit_text(self, text: str, *, priority: bool = False, queue: bool = False) -> None:
        """Programmatic submit (screenshot capture and tests).

        ``priority=True`` is Alt+Enter: ``priority:true`` on the wire.
        ``queue=True`` is ctrl+x enter: ``delivery:"queue"``.
        """

        self.prompt.load_text(text)
        self.action_submit(priority=priority, queue=queue)


__all__ = ["NiniTUIApp"]
