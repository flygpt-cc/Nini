"""The three-zone Nini TUI (opencode-style) built on Textual.

    ┌ Nini · workspace · model · ● connected · seq 42 ────────────────┐
    │ sessions   │ transcript                                          │
    │ ● today    │ ▌ You …                                             │
    │ ○ earlier  │ ✦ Nini …                                            │
    │            │   ╭─ ▸ bash · completed · 12ms                       │
    │            │   ╰─ ctrl+t 展开                                     │
    │            ├──────────────────────────────────────────────────────┤
    │ ⌁ 1 client │ Enter 发送 · Shift+Enter 换行 · Ctrl+C 停止           │
    └──────────────────────────────────────────────────────────────────┘

State lives in :class:`~nini_cli.tui.store.TuiStore`; the event pump owns
reconnect/coalescing; this module is only wiring plus key handling.
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from typing import Any

from rich.text import Text
from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.containers import Horizontal, Vertical
from textual.widgets import Static

from nini_cli.tui.client import TuiClient, make_client, supports
from nini_cli.tui.models import Change, PermissionEntry
from nini_cli.tui.render import flatten_tree
from nini_cli.tui.store import TuiStore
from nini_cli.tui.stream import EventPump
from nini_cli.tui.widgets import (
    COMMANDS,
    ApprovalBar,
    CommandPaletteScreen,
    FilesScreen,
    HelpScreen,
    PromptArea,
    SessionPanel,
    SessionSelected,
    SessionsScreen,
    StatusBar,
    TranscriptView,
    fuzzy_score,
)


class NiniTUIApp(App[None]):
    """`nini` with no subcommand: pick a session, type, watch the agent work."""

    CSS_PATH = "app.tcss"
    TITLE = "Nini"

    BINDINGS = [
        Binding("ctrl+c", "stop_or_quit", "停止 / 退出", priority=True, show=False),
        Binding("ctrl+k", "command_palette", "命令面板", priority=True, show=False),
        Binding("ctrl+b", "toggle_sidebar", "侧栏", priority=True, show=False),
        Binding("ctrl+n", "new_session", "新会话", priority=True, show=False),
        Binding("ctrl+t", "toggle_last_card", "展开卡片", priority=True, show=False),
        Binding("escape", "escape", "关闭", show=False),
    ]

    def __init__(
        self,
        *,
        client: TuiClient | None = None,
        config: Any | None = None,
        service_url: str | None = None,
        reconnect_initial: float = 0.5,
        flush_interval: float = 0.04,
    ) -> None:
        super().__init__()
        self._client = client
        self._config = config
        self._service_url = service_url
        self._reconnect_initial = reconnect_initial
        self._flush_interval = flush_interval

        self.store = TuiStore()
        self.pump: EventPump | None = None
        self.connection = "connecting"
        self.connection_detail = ""
        self.bootstrap_done = asyncio.Event()
        self._session_allow: set[tuple[str, str]] = set()
        self._clients = 1
        self._bootstrapping = False
        self._exiting = False
        self._last_change: Change | None = None
        self._sidebar_ready = False

    # ------------------------------------------------------------- compose
    def compose(self) -> ComposeResult:
        yield StatusBar()
        with Horizontal(id="work"):
            yield SessionPanel()
            with Vertical(id="chat"):
                yield TranscriptView()
                yield ApprovalBar()
                yield PromptArea()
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
    def prompt(self) -> PromptArea:
        return self.query_one(PromptArea)

    # ------------------------------------------------------------ lifecycle
    def on_mount(self) -> None:
        self.transcript.attach_store(self.store)
        self.prompt.focus()
        self._refresh_all(force=True)
        self.run_worker(self._bootstrap(), name="bootstrap", exclusive=True)

    async def _bootstrap(self) -> None:
        if self._bootstrapping:
            return
        self._bootstrapping = True
        try:
            client = self._ensure_client()
            info = await client.info()
            if isinstance(info, dict):
                self.store.server = dict(info)
                workspace = info.get("workspace")
                if isinstance(workspace, str) and workspace:
                    self.store.workspace = workspace
            sessions = await client.list_sessions()
            self.store.set_sessions(sessions)
            sid = self.store.session_order[0] if self.store.session_order else None
            if sid is None:
                created = await client.create_session("New session")
                self.store.upsert_session(created)
                sid = created.get("id") if isinstance(created, dict) else None
                if not sid:
                    raise RuntimeError("service did not return a session id")
            self.store.active_session = str(sid)
            payload = await client.snapshot(str(sid))
            self.store.load_snapshot(payload, session_id=str(sid))
            await self._load_clients()
            self._refresh_all(force=True)
            self._start_pump()
            self._set_connection("connected")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 — the UI must survive a dead service
            self._set_connection("disconnected", f"{type(exc).__name__}: {exc}")
            if not self._exiting:
                self.set_timer(2.0, self._retry_bootstrap)
        finally:
            self._bootstrapping = False
            self.bootstrap_done.set()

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

    async def on_unmount(self) -> None:
        self._exiting = True
        if self.pump is not None:
            await self.pump.stop()
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception:  # noqa: BLE001 — teardown is best effort
                pass

    # -------------------------------------------------------------- stream
    def _on_status(self, state: str, detail: str = "") -> None:
        self._set_connection(state, detail)

    def _set_connection(self, state: str, detail: str = "") -> None:
        self.connection = state
        self.connection_detail = detail
        self._refresh_status()
        if state == "connected":
            self.call_later(self._refresh_clients_from_service)

    def _on_change(self, change: Change) -> None:
        if change.notices:
            for notice in change.notices:
                self.store.add_system_message(f"! {notice}")
        self._last_change = change
        self._refresh_views(change)
        self._sync_permissions()

    async def _resync(self) -> None:
        session_id = self.store.active_session
        if not session_id:
            return
        try:
            payload = await self._ensure_client().snapshot(session_id)
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message(f"! 重建失败：{exc}")
            self._refresh_views(Change(structural=True))
            return
        self.store.load_snapshot(payload, session_id=session_id, reset_cursor=True)
        self.store.add_system_message("· 事件流缺口过大，已用快照重建")
        self._refresh_all(force=True)

    # ------------------------------------------------------------- refresh
    def _refresh_views(self, change: Change | None = None) -> None:
        change = change or Change()
        self._refresh_status()
        if change.sessions_changed or not self._sidebar_ready:
            self._refresh_sidebar()
        self.transcript.refresh_content(change.touched_messages, structural=change.structural)
        self._refresh_hint()
        self._refresh_approval()

    def _refresh_all(self, *, force: bool = False) -> None:
        self._refresh_status()
        self._refresh_sidebar()
        self.transcript.attach_store(self.store)
        self.transcript.refresh_content(force=force, structural=True)
        self._refresh_hint()
        self._refresh_approval()

    def _refresh_status(self) -> None:
        workspace = self.store.workspace
        if not workspace:
            session = self.store.active
            workspace = (session.cwd if session and session.cwd else "") or "(local)"
        self.status_bar.update_view(
            workspace=workspace,
            model=self.store.model_name(),
            connection=self.connection,
            seq=self.store.last_seq,
            detail=self.connection_detail,
        )

    def _refresh_sidebar(self) -> None:
        self.sidebar.update_view(self.store, self._clients)
        self._sidebar_ready = True

    def _refresh_hint(self) -> None:
        hint = self.query_one("#hint", Static)
        usage = self.store.tokens
        text = Text()
        text.append(
            f"tokens in {usage.get('input_tokens', 0)} / out {usage.get('output_tokens', 0)}",
            style="#8C8FA3",
        )
        text.append("   Enter 发送 · Shift+Enter 换行 · Ctrl+C 停止", style="#8C8FA3")
        if self.store.turn_running:
            text.append("  · 正在生成…", style="#E8C46A")
        hint.update(text)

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
        if bar.entry is None or bar.entry.id != pending.id:
            bar.show(pending)
        if not bar.has_focus and len(self.screen_stack) == 1:
            bar.focus()

    def _sync_permissions(self) -> None:
        pending = self.store.pending_permission()
        if pending is not None and (pending.session, pending.tool) in self._session_allow:
            self.run_worker(self._resolve_permission(pending, "allow"), name="permission")
        self._refresh_approval()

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

    # -------------------------------------------------------------- actions
    def action_submit(self) -> None:
        if self.store.pending_permission() is not None:
            self.bell()
            return
        text = self.prompt.text
        if not text.strip():
            return
        self.prompt.clear()
        if text.lstrip().startswith("/"):
            self._run_slash(text.strip())
            return
        # Set the flag synchronously: the worker may not have run yet when a
        # caller (or `run_tui --screenshot`) starts waiting for the turn.
        self.store.turn_started = True
        self._refresh_hint()
        self.run_worker(self._send(text), name="turn")

    async def _send(self, text: str) -> None:
        session_id = self.store.active_session
        if not session_id:
            self.store.turn_started = False
            self.store.add_system_message("! 还没有会话：按 Ctrl+N 新建一个")
            self._refresh_views(Change(structural=True))
            self._refresh_hint()
            return
        try:
            await self._ensure_client().prompt(session_id, text)
        except Exception as exc:  # noqa: BLE001
            self.store.turn_started = False
            self.store.add_system_message(f"! 发送失败：{exc}")
            self._refresh_views(Change(structural=True))
            self._refresh_hint()

    def action_stop_or_quit(self) -> None:
        if self.store.turn_running:
            self.run_worker(self._abort(), name="abort")
            return
        if self.prompt.text.strip():
            self.prompt.clear()
            return
        self._exiting = True
        self.exit()

    async def _abort(self) -> None:
        session_id = self.store.active_session
        self.store.turn_started = False
        self._refresh_hint()
        if not session_id:
            return
        try:
            await self._ensure_client().abort(session_id)
            self.store.add_system_message("· 已停止当前回合")
            self._refresh_views(Change(structural=True))
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message(f"! 停止失败：{exc}")
            self._refresh_views(Change(structural=True))

    def action_new_session(self) -> None:
        if len(self.screen_stack) > 1:
            return
        self.run_worker(self._new_session(), name="session")

    async def _new_session(self) -> None:
        client = self._ensure_client()
        try:
            created = await client.create_session("New session")
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message(f"! 新建会话失败：{exc}")
            self._refresh_views(Change(structural=True))
            return
        session_id = str(created.get("id") or "")
        if not session_id:
            return
        self.store.upsert_session(created)
        await self._switch_session(session_id)

    async def _switch_session(self, session_id: str) -> None:
        if not session_id:
            return
        if session_id == self.store.active_session:
            self._refresh_all(force=True)
            return
        client = self._ensure_client()
        try:
            payload = await client.snapshot(session_id)
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message(f"! 打开会话失败：{exc}")
            self._refresh_views(Change(structural=True))
            return
        self.store.load_snapshot(payload, session_id=session_id)
        self.store.active_session = session_id
        self.store.turn_started = False
        self._refresh_all(force=True)
        self.prompt.focus()

    def action_toggle_sidebar(self) -> None:
        if len(self.screen_stack) > 1:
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
        if len(self.screen_stack) > 1:
            return
        self.push_screen(CommandPaletteScreen(), self._palette_result)

    def _palette_result(self, command: str | None) -> None:
        if command:
            self.run_worker(self.run_command(command), name="command")
        self.prompt.focus()

    def _run_slash(self, line: str) -> None:
        head, _, tail = line.partition(" ")
        name = head.lstrip("/").strip()
        if name not in {command.name for command in COMMANDS}:
            match = min(
                (
                    (score, command.name)
                    for command in COMMANDS
                    if (score := fuzzy_score(name, command.name)) is not None
                ),
                default=None,
            )
            hint = f"，你是想 /{match[1]} 吗？" if match else ""
            self.store.add_system_message(f"! 未知命令 /{name}{hint}")
            self._refresh_views(Change(structural=True))
            return
        self.run_worker(self.run_command(name, tail.strip()), name="command")

    async def run_command(self, name: str, argument: str = "") -> None:
        if name == "quit":
            self._exiting = True
            self.exit()
            return
        if name == "new":
            await self._new_session()
            return
        if name == "sessions":
            self.push_screen(
                SessionsScreen(
                    [self.store.sessions[sid] for sid in self.store.session_order],
                    self.store.active_session,
                ),
                self._session_result,
            )
            return
        if name == "files":
            await self._show_files(argument or ".")
            return
        if name == "mcp":
            await self._notice(
                "MCP 管理尚未在 TUI 内实现：请运行 `nini mcp ls`"
                "（service 已提供 /api/mcp，后续版本会接入面板）。"
            )
            return
        if name == "model":
            await self._notice(
                f"当前模型：{self.store.model_name()}。"
                "TUI 内暂不支持切换；可在 ~/.nini/config.toml 设置 default_model。"
            )
            return
        if name == "import":
            await self._notice(
                "导入请在终端运行 `nini import opencode`（TUI 内暂未实现交互式导入）。"
            )
            return
        await self._notice(f"命令 /{name} 尚未实现")

    def _session_result(self, session_id: str | None) -> None:
        if session_id:
            self.run_worker(self._switch_session(session_id), name="session")
        else:
            self.prompt.focus()

    async def _show_files(self, path: str) -> None:
        try:
            tree = await self._ensure_client().files_tree(path, depth=2)  # type: ignore[call-arg]
        except Exception as exc:  # noqa: BLE001
            await self._notice(f"读取文件树失败：{exc}")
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
        self.push_screen(FilesScreen(lines, path or "."))

    async def _notice(self, text: str) -> None:
        self.store.add_system_message(f"· {text}")
        self._refresh_views(Change(structural=True))
        self.prompt.focus()

    def action_help(self) -> None:
        if len(self.screen_stack) > 1:
            return
        self.push_screen(HelpScreen())

    def action_escape(self) -> None:
        if len(self.screen_stack) > 1:
            self.pop_screen()
            return
        self.prompt.focus()

    # ---------------------------------------------------------- permissions
    def approve_permission(self, decision: str, *, remember: bool = False) -> None:
        pending = self.store.pending_permission()
        if pending is None:
            return
        self.run_worker(
            self._resolve_permission(pending, decision, remember=remember), name="permission"
        )

    async def _resolve_permission(
        self, entry: PermissionEntry, decision: str, *, remember: bool = False
    ) -> None:
        if remember and decision == "allow":
            self._session_allow.add((entry.session, entry.tool))
        entry.decision = decision
        entry.by = "cli"
        self.store._trim_permissions()
        self._refresh_approval()
        self._refresh_views(Change(permissions_changed=True))
        try:
            await self._ensure_client().resolve_permission(entry.id, decision)
        except Exception as exc:  # noqa: BLE001
            self.store.add_system_message(f"! 审批提交失败：{exc}")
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

    async def wait_turn(self, timeout: float = 8.0) -> None:
        """Wait until the optimistic turn flag clears (message.completed / abort)."""

        async def _wait() -> None:
            while self.store.turn_running:
                await asyncio.sleep(0.02)

        await asyncio.wait_for(_wait(), timeout)

    def submit_text(self, text: str) -> None:
        """Programmatic submit (screenshot capture and tests)."""

        self.prompt.load_text(text)
        self.action_submit()


__all__ = ["NiniTUIApp"]
