"""Runtime copy for the CLI and the TUI (see ``docs/brand/COPY.md``).

Every user-visible string that the CLI or the TUI renders goes through :func:`t`.
The catalog lives here (not in ``.po`` files) on purpose: the CLI ships as a
single wheel, and a dict keeps ``nini --help`` free of file IO at import time.

Language resolution, in order:

1. the runtime override — ``/lang zh`` inside the TUI, or the CLI's ``--lang``
   flag (process-scoped, never written to the config file);
2. ``NINI_LANG=zh|en`` — explicit, wins over the config file (also accepts
   ``zh-CN``);
3. ``[appearance] language`` from ``~/.nini/config.toml`` (``zh`` / ``en`` /
   ``auto``); the config file is read once at startup, never from :func:`t`, so
   a redraw stays free of file IO;
4. ``LC_ALL`` / ``LC_MESSAGES`` / ``LANG`` — ``zh*`` means Chinese, anything else
   that is set means English;
5. default ``en``.

A key that is missing from the active language falls back to English and emits a
:class:`UserWarning`; a key that is missing everywhere returns the key itself so
a broken build is visible in the UI instead of blanking a line.
"""

from __future__ import annotations

import os
import warnings
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Final

ZH: Final = "zh"
EN: Final = "en"
SUPPORTED: Final[tuple[str, ...]] = (ZH, EN)
DEFAULT_LANGUAGE: Final = EN
AUTO: Final = "auto"
"""``[appearance] language = "auto"`` — follow the environment (the default)."""

LANGUAGES: Final[tuple[str, ...]] = (AUTO, ZH, EN)
"""What ``/lang`` and ``[appearance] language`` accept."""

SOURCE_FLAG: Final = "--lang"
SOURCE_RUNTIME: Final = "/lang"
SOURCE_CONFIG: Final = "config"
SOURCE_DEFAULT: Final = "default"

#: ``key -> (zh, en)``. Keys from ``docs/brand/COPY.md`` keep their published
#: name (``error.connect.title``); CLI/TUI-only copy uses ``cli.*`` / ``tui.*``.
CATALOG: Final[dict[str, tuple[str, str]]] = {
    # ------------------------------------------------------ onboarding (TUI)
    "onboard.tui.title": ("在终端里工作", "Work in the terminal"),
    # One cell shorter than the COPY.md draft ("直接运行" → "运行"): Typer indents
    # the help body by two columns but wraps at the full width, so 79 cells of
    # copy render as 81 and break `nini --help` at COLUMNS=80.
    "onboard.tui.body": (
        "运行 `nini` 打开 TUI；键位与 opencode 对齐，可在 `~/.nini/config.toml` 改。",
        "Run `nini` to open the TUI. Keys follow opencode and can be changed in "
        "`~/.nini/config.toml`.",
    ),
    # -------------------------------------------------------- approval (CLI)
    "approval.scope.once.label": ("允许", "Allow"),
    "approval.scope.turn.label": ("本轮都允许", "Allow this turn"),
    "approval.scope.session.label": ("本会话都允许", "Allow this session"),
    # One aggregated line per (turn, tool) for §23 policy approvals. Same copy
    # as web / mobile / TUI: 「已按「本会话」授权自动放行 bash ×12」.
    "approval.policyAuto": (
        "已按「{scope}」授权自动放行 {tool} ×{count}",
        "Auto-allowed {tool} ×{count} ({scope})",
    ),
    "approval.scopeName.turn": ("本回合", "this turn"),
    "approval.scopeName.session": ("本会话", "this session"),
    "approval.scopeName.all": ("本轮全部", "all tools this turn"),
    "approval.scopeName.once": ("单次", "single approval"),
    "approval.toolAll": ("全部工具", "all tools"),
    "approval.toolFallback": ("该操作", "this action"),
    # `external_path` 是伪工具（契约 §21.1）：审批的是「越出工作区」这件事。
    "approval.tool.externalPath": ("工作区外路径", "path outside workspace"),
    "approval.deny.label": ("拒绝", "Deny"),
    # --------------------------------------------------------------- errors
    "error.unauthorized.title": ("连接被拒绝", "Connection refused"),
    "error.unauthorized.body": (
        "Token 无效或已被轮换。在 service 机器上运行 `nini token` 查看当前 token。",
        "The token is invalid or was rotated. Run `nini token` on the daemon machine "
        "to read the current one.",
    ),
    "error.connect.title": ("连接失败", "Connection failed"),
    "error.connect.body": (
        "检查 service 地址、端口和 token；本机可先运行 `nini status`。",
        "Check the address, port and token; on the same machine, run `nini status` first.",
    ),
    "error.relayOffline.title": ("中继离线", "Relay offline"),
    "error.relayOffline.body": (
        "service 没有连上中继（默认连官方 relay.flygpt.cc）。确认它已启动且能出网；"
        "若你主动关闭了中继，用 `nini config set relay.url default` 恢复。",
        "The daemon is not connected to its relay (the official relay.flygpt.cc by "
        "default). Check that it is running and can reach the network; if you turned "
        "the relay off, restore it with `nini config set relay.url default`.",
    ),
    "error.invalidCode.title": ("配对码无效", "Invalid pairing code"),
    "error.invalidCode.body": (
        "配对码是 10 位（形如 `XXXXX-XXXXX`），默认 300 s 有效。运行 `nini pair` 重新取码。",
        "Codes are 10 characters (for example `XXXXX-XXXXX`) and valid for 300 s by "
        "default. Run `nini pair` again.",
    ),
    "error.invalidToken.title": ("重连凭据失效", "Reconnect token expired"),
    "error.invalidToken.body": (
        "重连令牌过期，或机器已轮换 key。请用配对码重新配对。",
        "The client token expired, or the machine key rotated. Pair again with a code.",
    ),
    "error.rateLimited.title": ("请求过多", "Too many requests"),
    "error.rateLimited.body": (
        "relay 每分钟连接次数超限，请稍后再试。",
        "The relay's per-minute connection limit was hit. Try again shortly.",
    ),
    "error.maxIterations.title": ("工具轮次用尽", "Tool rounds exhausted"),
    "error.maxIterations.body": (
        "本回合已跑满 {n} 个工具轮次。继续发送一条消息即可续跑。",
        "This turn used all {n} tool rounds. Send another message to continue.",
    ),
    "error.contextTruncated.title": ("上下文已截断", "Context truncated"),
    "error.contextTruncated.body": (
        "只发送了最近的对话窗口；更早的内容没有发给模型。",
        "Only the recent context window was sent; earlier content was not given to the model.",
    ),
    # ------------------------------------------------------------ import (progress)
    "import.progress.sessions": (
        "已处理 {sessions} 个会话",
        "{sessions} sessions processed",
    ),
    "import.progress": (
        "已处理 {sessions} 个会话 · {messages} 条消息",
        "{sessions} sessions · {messages} messages processed",
    ),
    # --------------------------------------------------------------- status
    "status.connection.idle": ("未连接", "Not connected"),
    "status.connection.connecting": ("连接中", "Connecting"),
    "status.connection.connected": ("已连接", "Connected"),
    "status.connection.reconnecting": ("重连中", "Reconnecting"),
    "status.connection.disconnected": ("已断开", "Disconnected"),
    "status.connection.error": ("连接失败", "Connection failed"),
    "import.done.title": ("导入完成", "Import complete"),
    "import.error.unsupported": (
        "service 版本不支持导入，请升级。",
        "This daemon version does not support import. Upgrade it.",
    ),
    # ------------------------------------------------------------------ TUI
    "tui.policyMore": ("… +{n} 类工具", "… +{n} tool kinds"),
    "tui.approval.title": ("! 需要审批  ", "! Approval needed  "),
    "tui.approval.hint": (
        "`y` 允许 · `a` 本会话允许 · `n` 拒绝",
        "`y` allow · `a` allow this session · `n` deny",
    ),
    "tui.approval.hostOnly.waiting": (
        "等待主机批准（只有主机能处理这条请求）",
        "Waiting for the host to approve (only the host can settle this)",
    ),
    "tui.empty.transcript": (
        "还没有消息，输入后回车发送。",
        "No messages yet. Type and press Enter.",
    ),
    "tui.empty.welcome": (
        "按 enter 打开最近会话 · {newKey} 新建",
        "Enter opens the most recent · {newKey} new",
    ),
    "tui.history.loaded": (
        "已加载 {loaded} 条 / 共 {total} 条",
        "{loaded} loaded / {total} total",
    ),
    "tui.history.loadedPlus": (
        "已加载 {loaded} 条 / {loaded}+",
        "{loaded} loaded / {loaded}+",
    ),
    "tui.history.loadEarlier": ("上滚加载更早", "scroll up for earlier messages"),
    "tui.history.loading": ("加载更早…", "Loading earlier…"),
    "tui.history.loadFailed": (
        "加载更早失败 · 点击重试",
        "Could not load earlier · click to retry",
    ),
    "tui.history.capRow": ("已达 {limit} 条上限", "{limit}-message cap reached"),
    "tui.history.capped": (
        "已达单会话 {limit} 条上限，最早的消息已释放",
        "Hit the {limit}-message cap for one session; the oldest messages were released",
    ),
    "tui.loadEarlierFailed": (
        "加载更早失败：{detail}",
        "Could not load earlier messages: {detail}",
    ),
    "tui.help.title": ("快捷键", "Shortcuts"),
    "tui.help.heading": (
        "Nini {title}（键位参考 opencode, MIT）",
        "Nini {title} (keys follow opencode, MIT)",
    ),
    # Row keys live on the sidebar list itself (chords, not the action table:
    # `ctrl+d` / `ctrl+p` are also app-global bindings, so the ledger claims
    # them through `check_consume_key` while focused). The help panel still has
    # to name them.
    "tui.help.sidebar": ("会话行", "Session rows"),
    "tui.help.row.cursor": ("移动光标", "Move the cursor"),
    "tui.help.row.open": ("打开会话", "Open the session"),
    "tui.help.row.pin": ("置顶 / 取消置顶该会话", "Pin / unpin that session"),
    "tui.help.row.delete": (
        "删除该会话（侧栏或会话列表，二次确认）",
        "Delete that session (sidebar or session list, with confirmation)",
    ),
    "tui.leader.hint": (
        "leader: {key}（{seconds}s 超时）… 再按一个键",
        "leader: {key} ({seconds}s timeout)… press one more key",
    ),
    "tui.status.disconnected": (
        "未连接 service（运行 `nini serve`）",
        "Not connected to the daemon (run `nini serve`)",
    ),
    "tui.stub.diff": (
        "diff 视图尚未实现，请用 Web 或桌面端。",
        "The diff view is not implemented here. Use the web or desktop console.",
    ),
    "tui.stub.terminal": (
        "内嵌终端尚未实现，请用 Web 或桌面端。",
        "The embedded terminal is not implemented here. Use the web or desktop console.",
    ),
    "tui.sidebar.title": ("会话", "sessions"),
    # Sidebar sections (三段式): current project / pinned / timeline.  The day
    # bucket copy reuses `tui.sessions.group.*`; only the two extra buckets and
    # the block headings live here.
    "tui.sidebar.current": ("当前项目", "Current project"),
    "tui.sidebar.pinned": ("置顶", "Pinned"),
    "tui.sidebar.timeline": ("时间线", "Timeline"),
    "tui.sidebar.week": ("本周", "This week"),
    "tui.sidebar.earlier": ("更早", "Earlier"),
    "tui.sidebar.more": ("＋ 还有 {n} 个", "+ {n} more"),
    "tui.sidebar.less": ("＋ 收起", "+ Collapse"),
    "tui.sidebar.newHere": ("＋ 在此路径新建会话", "+ New session here"),
    "tui.sidebar.search": (
        "搜索会话（标题 / 项目 / id）",
        "Search sessions (title / project / id)",
    ),
    "tui.sidebar.searchStatus": (
        "搜索「{query}」· {count} 个 · esc 清空",
        "Search “{query}” · {count} · esc clears",
    ),
    "tui.sidebar.searchOlder": (
        "＋ 还有更早的没加载",
        "+ older sessions are not loaded",
    ),
    "tui.sidebar.pin": ("★ 置顶当前会话", "★ Pin current session"),
    "tui.sidebar.unpin": ("★ 取消置顶当前会话", "★ Unpin current session"),
    "tui.pinUnsupported": (
        "当前服务端不支持置顶会话",
        "this server cannot pin sessions",
    ),
    "tui.pinFailed": ("置顶失败：{detail}", "Pin failed: {detail}"),
    "tui.noSessionToPin": ("没有可置顶的会话", "no session to pin"),
    "tui.prompt.placeholder": (
        "给 Nini 发消息…（/ 打开命令）",
        "Message Nini… (/ for commands)",
    ),
    "tui.newSession": ("新会话", "New session"),
    "tui.clients": ("⌁ {clients} 客户端", "⌁ {clients} client(s)"),
    "tui.clients.remote": ("（远程 {remote}）", " ({remote} remote)"),
    "tui.session.count": ("{count} 条", "{count} msgs"),
    "tui.focus.prompt": ("输入", "prompt"),
    "tui.focus.chat": ("对话", "chat"),
    "tui.focus.sessions": ("会话", "sessions"),
    "tui.focus.approval": ("审批", "approval"),
    "tui.focus.question": ("回答问题", "question"),
    "tui.hover.open": ("↗ 点击打开", "↗ click to open"),
    "tui.hover.expand": ("↗ 点击展开", "↗ click to expand"),
    "tui.hover.select": ("↗ 点击选择", "↗ click to select"),
    "tui.hover.approval": ("↗ 点击聚焦，y/a/n 选择", "↗ click to focus, y/a/n to choose"),
    "tui.hover.queue": ("↗ 点击查看队列", "↗ click to open the queue"),
    "tui.hover.retract": ("↗ 点击取回", "↗ click to take back"),
    "tui.opening": ("正在打开 {title}…", "Opening {title}…"),
    # Loading row after a prompt is sent and before the first token streams in.
    "tui.waiting.model": ("等待模型…", "Waiting for the model…"),
    "tui.waiting.still": ("仍在等待…", "Still waiting…"),
    "tui.hint.generating": ("正在生成…", "Generating…"),
    # Turn status line (contract N95/N97): running states + finished reasons.
    "tui.turn.thinking": ("思考中", "Thinking"),
    "tui.turn.thinkingSecs": ("思考中 · {seconds}s", "Thinking · {seconds}s"),
    "tui.turn.tool": ("调用 {tool} · {seconds}s", "Calling {tool} · {seconds}s"),
    # Coarse turn states (§N98): the status line says *one* thing per frame —
    # the turn is alive, or the model is producing text.  No step ordinals.
    "tui.turn.running": ("回合进行中", "Turn running"),
    "tui.turn.streaming": ("模型输出中", "Model output"),
    "tui.turn.generating": ("生成中 · {seconds}s", "Generating · {seconds}s"),
    "tui.turn.completed": ("完成 · {seconds}s · {steps} 步", "Done · {seconds}s · {steps} steps"),
    "tui.turn.aborted": ("已停止", "Stopped"),
    "tui.turn.error": ("失败: {detail}", "Failed: {detail}"),
    "tui.turn.empty": ("模型空响应", "Model returned an empty response"),
    "tui.turn.maxIterations": ("达到 {steps} 轮上限", "Hit the {steps}-round limit"),
    # Contract §34: the turn paused at the automatic-continuation cap. The
    # transcript keeps one muted marker per checkpoint (`↳ 已自动继续 ×2`), and
    # the status line offers Enter to send 「继续」 — never automatically.
    "tui.turn.checkpointExhausted": (
        "已连续自动继续 {count} 次后暂停",
        "Paused after {count} automatic continuations",
    ),
    # Contract §34: `continuations == 0` (a hard budget stopped the turn before
    # any auto-continue) must not read "已自动继续 0 次".
    "tui.turn.checkpointExhaustedPlain": (
        "到达步数检查点后暂停",
        "Paused at the step checkpoint",
    ),
    "tui.turn.budgetTokens": ("达到 token 预算后暂停", "Paused at the token budget"),
    "tui.turn.budgetSeconds": ("达到单回合时间预算后暂停", "Paused at the turn time budget"),
    "tui.checkpoint.marker": ("↳ 已自动继续 ×{count}", "↳ auto-continued ×{count}"),
    "tui.checkpoint.exhaustedTail": (
        "已达自动继续上限 · {key} 继续",
        "auto-continue cap reached · {key} to continue",
    ),
    "tui.checkpoint.plainTail": (
        "已到检查点 · {key} 继续",
        "checkpoint reached · {key} to continue",
    ),
    "tui.checkpoint.budgetTokensTail": (
        "token 预算用完 · {key} 继续",
        "token budget spent · {key} to continue",
    ),
    "tui.checkpoint.budgetSecondsTail": (
        "时间预算用完 · {key} 继续",
        "time budget spent · {key} to continue",
    ),
    "tui.checkpoint.continuePrompt": ("继续", "Continue"),
    # §1.6.1: the animated row's model tag and the key hints on its right edge.
    "tui.status.build": ("Build", "Build"),
    "tui.status.interrupt": ("{key} 中断", "{key} interrupt"),
    "tui.status.queue": ("{key} 队列", "{key} queue"),
    "tui.status.priority": ("{key} 插队", "{key} jump the queue"),
    "tui.hint.keys": (
        "{submit} 发送 · {priority} 插队 · {newline} 换行 · {palette} 命令",
        "{submit} send · {priority} jump the queue · {newline} newline · {palette} commands",
    ),
    "tui.card.collapse": ("ctrl+t 折叠", "ctrl+t collapse"),
    "tui.card.expand": ("ctrl+t 展开", "ctrl+t expand"),
    "tui.card.expandCount": ("ctrl+t 展开 · {n} 行", "ctrl+t expand · {n} lines"),
    # -- unified transcript blocks (design 2026-12-07 §3.2 / §4 / §5.2) ------
    # The folded run header: `⚙ 12 次工具调用 · 2 失败 · 41s`. The keys are the
    # shared `chat.tools.*` family Web uses; TUI keeps its own `tui.tools.*`
    # entry so the two catalogs stay 1:1 without importing web copy.
    "tui.tools.summary": ("{n} 次工具调用", "{n} tool calls"),
    "tui.tools.failed": ("{n} 失败", "{n} failed"),
    "tui.tools.denied": ("{n} 拒绝", "{n} denied"),
    "tui.tools.active": ("{n} 进行中", "{n} running"),
    "tui.tools.approved": ("{n} 次批准", "{n} approved"),
    # A background job's state inside the tail row's expanded detail. Card rows
    # print the ASCII token name instead (`done`/`denied`/`failed`), so the
    # ledger reads the same in every language.
    "tui.status.running": ("运行中", "running"),
    # §29.2 notice: why a turn ended without prose (one line inside the row).
    "tui.notice.empty": ("空响应 · 服务没有返回内容", "Empty response · nothing came back"),
    "tui.notice.toolsOnly": ("只跑了工具，没有正文", "Tools only, no prose"),
    "tui.notice.maxIterations": ("到达工具步数上限", "Tool step cap reached"),
    # A failed turn: one terminal row with the machine code (§2.2 `error`).
    "tui.error.line": ("失败 · {code}", "Failed · {code}"),
    # §5.2 tail rows — aggregates only; the detail lives behind the expand.
    "tui.subagent.row": (
        "{total} 个子代理 · {marker}{running} 运行中",
        "{total} subagents · {marker}{running} running",
    ),
    "tui.subagent.done": ("{total} 个子代理", "{total} subagents"),
    "tui.background.row": (
        "{total} 个后台任务 · {marker}{running} 运行中",
        "{total} background jobs · {marker}{running} running",
    ),
    "tui.background.done": ("{total} 个后台任务", "{total} background jobs"),
    "tui.background.job": ("{id} · {command} · {status}", "{id} · {command} · {status}"),
    "tui.time.now": ("刚刚", "now"),
    "tui.time.yesterday": ("昨天", "yesterday"),
    "tui.key.unbound": ("(未绑定)", "(unbound)"),
    "tui.unknownError": ("未知错误", "Unknown error"),
    "tui.protocolTooNew": (
        "服务协议 v{protocol} 高于客户端 v1，请升级 nini",
        "Server protocol v{protocol} is newer than client v1 — upgrade nini",
    ),
    "tui.emptySessions": ("还没有会话", "No sessions yet"),
    # Session picker: a timeline (pinned → day groups), paged backwards from the
    # startup page. Copy mirrors Web/mobile (session.group.*) so the three clients
    # read the same.
    "tui.sessions.title": ("切换会话", "Sessions"),
    # -- scope line (T444): the picker always spans **all** projects, even when
    # `/project X` filters the sidebar; the label says what the panel is showing
    # and, when a filter is on, that the sidebar keeps its own scope.
    "tui.sessions.scope.all": ("全部项目", "All projects"),
    "tui.sessions.scope.project": ("项目 {name}", "Project {name}"),
    "tui.sessions.scope.sidebarNote": (
        "侧栏仍按项目筛选：{name}",
        "sidebar still filtered by {name}",
    ),
    "tui.sessions.scopeFellBack": (
        "无法确定该会话所属项目，已改为显示全部项目",
        "Could not tell which project that session belongs to; showing all projects",
    ),
    "tui.sessions.loadingFirst": ("正在读取会话…", "Loading sessions…"),
    "tui.sessions.search": ("搜索标题 / 项目 / id", "Filter by title / project / id"),
    "tui.sessions.hint": (
        "enter 打开 · tab 子代理 · / 搜索 · ctrl+d 删除 · esc 关闭",
        "enter open · tab subagents · / search · ctrl+d delete · esc close",
    ),
    "tui.sessions.group.pinned": ("置顶", "Pinned"),
    "tui.sessions.group.today": ("今天", "Today"),
    "tui.sessions.group.yesterday": ("昨天", "Yesterday"),
    "tui.sessions.noMatch": ("没有匹配的会话", "No session matches"),
    "tui.sessions.loadOlder": ("加载更早…", "Load older…"),
    "tui.sessions.loadingMore": ("正在加载更早…", "Loading older…"),
    "tui.sessions.searchOlder": ("搜索更早的会话…", "Search older sessions…"),
    "tui.sessions.searchingOlder": ("正在搜索更早的会话…", "Searching older sessions…"),
    "tui.sessions.loadFailed": (
        "加载失败：{detail} · enter 重试",
        "Could not load: {detail} · enter to retry",
    ),
    "tui.sessions.searchCapped": (
        "只搜索了最近 {pages} 页，未找到更早的匹配",
        "Searched the latest {pages} pages; no older match found",
    ),
    "tui.sessions.count": (
        "{loaded} 个会话 · 继续下滚加载更早",
        "{loaded} sessions · scroll for older",
    ),
    # Subagent folding (N140): the picker only folds; it never starts or stops a
    # subagent. A pinned child still shows in the pin block with a `↳` mark.
    "tui.subagent.status.running": ("运行中", "Running"),
    "tui.subagent.status.queued": ("排队中", "Queued"),
    "tui.subagent.status.done": ("已完成", "Done"),
    "tui.subagent.status.error": ("失败", "Failed"),
    "tui.subagent.tools": ("{n} 次工具", "{n} tool calls"),
    "tui.subagent.loading": ("正在读取子代理…", "Loading subagents…"),
    "tui.subagent.more": ("… 查看全部 {total} 个", "… view all {total}"),
    "tui.subagent.failed": (
        "子代理加载失败：{detail} · enter 重试",
        "Could not load subagents: {detail} · enter to retry",
    ),
    "tui.readonly.banner": (
        "只读（子代理） · {crumb}",
        "Read-only (subagent) · {crumb}",
    ),
    "tui.readonly.placeholder": (
        "只读 · 子代理会话不能输入",
        "Read-only · subagent session",
    ),
    "tui.readonly.blocked": (
        "只读（子代理）会话：不能发送消息",
        "Read-only (subagent): cannot send",
    ),
    "tui.noSessionHint": (
        "还没有会话：按 {key} 新建一个",
        "No session yet — press {key} to create one",
    ),
    "tui.noModel": ("还没有发现任何模型", "No models found"),
    "tui.stopped": ("已停止当前回合", "Stopped the current turn"),
    "tui.sendFailed": ("发送失败：{detail}", "Send failed: {detail}"),
    # §28 prompt queue: rows, status counter, refusals and abort hand-back.
    # ADR-0007 mid-turn delivery: verbatim §8 chip copy (TUI must not paraphrase).
    "tui.steer.pending": ("已受理 · 等待投递点", "Accepted · waiting for a delivery point"),
    "tui.steer.pendingTools": (
        " · 完成后读到",
        " · read once this step completes",
    ),
    "tui.steer.consumed": ("已插话 · 已读到", "Steered · read"),
    "tui.steer.queued": ("已转排队 · 第 {position} 位", "Queued · position {position}"),
    "tui.steer.discarded": ("未送达 · 已撤回", "Not delivered · withdrawn"),
    "tui.steer.brokenKept": (
        "已打断 · 保留已完成的工作",
        "Interrupted · kept the completed work",
    ),
    "tui.steer.brokenQueued": (
        "已打断 · 回合退场后立即发送（第 {position} 位）",
        "Interrupted · sends as soon as the turn exits (position {position})",
    ),
    "tui.steer.breakFailed": (
        "打断失败 · {reason}（消息没有发送，请重试）",
        "Break failed · {reason} (the message was not sent — try again)",
    ),
    "tui.steer.evicted": (
        "{n} 条插话已滑出上下文",
        "{n} steer(s) fell out of the context window",
    ),
    "tui.queue.row": ("⏳ 已排队 #{position} · {snippet}", "⏳ Queued #{position} · {snippet}"),
    "tui.queue.status": ("队列 {n}", "queue {n}"),
    "tui.queue.full": (
        "队列已满（{limit} 条）：等前面的消息跑完再发",
        "Queue is full ({limit}) — wait for the running turn to finish",
    ),
    "tui.queue.cleared": ("已撤销排队：{text}", "Removed from queue: {text}"),
    "tui.queue.title": ("发送队列 · ctrl+x q", "Prompt queue · ctrl+x q"),
    "tui.queue.hint": (
        "j/k 选择 · p 移到队首（插队）· d 删除 · esc 关闭",
        "j/k select · p move to head · d remove · esc close",
    ),
    "tui.queue.empty": ("队列为空", "The queue is empty"),
    "tui.queue.promoteFailed": ("插队失败：{detail}", "Could not promote: {detail}"),
    "tui.queue.removeFailed": ("删除排队失败：{detail}", "Could not remove: {detail}"),
    "tui.busy": (
        "上一回合仍在运行（{seconds}s）—— 按 {key} 中止，或稍后重试",
        "The previous turn is still running ({seconds}s) — press {key} to stop, or retry later",
    ),
    "tui.busyNoTime": (
        "上一回合仍在运行 —— 按 {key} 中止，或稍后重试",
        "The previous turn is still running — press {key} to stop, or retry later",
    ),
    "tui.hover.text": ("↗ 点击输入", "↗ click to type"),
    "tui.newFailed": ("新建会话失败：{detail}", "Could not create the session: {detail}"),
    # R1: the session cwd is outside workspace ∪ registered project roots.
    "tui.cwdNotAllowed": (
        "路径不在已登记的项目根内：{path}。先在该目录运行 nini，或用 nini workspace add 登记",
        "That path is not inside a registered project root: {path}. Start nini in "
        "that directory, or register it with nini workspace add",
    ),
    # R4.2: `!cmd` in a session whose cwd left the writable roots.
    "tui.shellCwdNotAllowed": (
        "该会话的目录已不可写：{path}。{hint}（不会自动切换目录）",
        "This session's directory is not writable any more: {path}. {hint} "
        "(the cwd is left unchanged)",
    ),
    "tui.openFailed": ("打开会话失败：{detail}", "Could not open the session: {detail}"),
    "tui.deleteFailed": ("删除会话失败：{detail}", "Could not delete the session: {detail}"),
    "tui.approveFailed": ("审批提交失败：{detail}", "Could not send the approval: {detail}"),
    "tui.abortFailed": ("停止失败：{detail}", "Could not stop the turn: {detail}"),
    "tui.rebuildFailed": ("重建失败：{detail}", "Rebuild failed: {detail}"),
    "tui.filesFailed": ("读取文件树失败：{detail}", "Could not read the file tree: {detail}"),
    "tui.notImplemented": (
        "动作 {action} 还没有实现",
        "Action {action} is not implemented yet",
    ),
    "tui.keymapNotice": ("键位配置：{detail}", "Keymap: {detail}"),
    "tui.leader.disabled": ("leader 键已在配置中禁用", "the leader key is disabled in config"),
    "tui.leader.timeout": ("leader 超时", "leader timed out"),
    "tui.leader.cancelled": ("leader 已取消", "leader cancelled"),
    "tui.leader.unbound": ("leader {key} 没有绑定", "leader {key} has no binding"),
    "tui.rebuilt": (
        "事件流缺口过大，已用快照重建",
        "event stream gap was too large; rebuilt from the snapshot",
    ),
    "tui.draftEmpty": ("草稿已经是空的", "the draft is already empty"),
    "tui.noSuchSession": ("没有第 {index} 个会话", "there is no session {index}"),
    "tui.noSessionToRename": ("没有可重命名的会话", "no session to rename"),
    "tui.noSessionToDelete": ("没有可删除的会话", "no session to delete"),
    "tui.singleAgent": (
        "nini 目前只有一个 agent（default）",
        "nini has a single agent (default)",
    ),
    "tui.nothingToCopy": ("没有可复制的助手回复", "no assistant reply to copy"),
    "tui.copyFailed": ("复制失败：{detail}", "Copy failed: {detail}"),
    "tui.copied": ("已复制 {count} 字", "Copied {count} characters"),
    "tui.copyDone": ("已复制 · {count} 字", "Copied · {count} chars"),
    "tui.copyNothing": ("没有可复制的文本", "Nothing to copy"),
    "tui.editorMissing": (
        "未设置 EDITOR（或 VISUAL）环境变量",
        "EDITOR (or VISUAL) is not set",
    ),
    "tui.editorInvalid": ("$EDITOR 无法解析：{detail}", "cannot parse $EDITOR: {detail}"),
    "tui.editorEmpty": ("$EDITOR 为空", "$EDITOR is empty"),
    "tui.editorFailed": ("编辑器失败：{detail}", "The editor failed: {detail}"),
    "tui.draftUpdated": ("已用 {editor} 更新草稿", "Draft updated with {editor}"),
    "tui.confirmDelete": (
        "删除会话「{title}」？该操作不可撤销。",
        "Delete session “{title}”? This cannot be undone.",
    ),
    "tui.confirmDelete.count": (
        "已载入 {count} 条消息，会一并删除。",
        "{count} loaded messages will be deleted with it.",
    ),
    "tui.confirmDelete.yes": ("是，删除", "Yes, delete"),
    "tui.confirmDelete.no": ("否", "No"),
    "tui.confirmDelete.keys": (
        "↑ ↓ 选择 · enter 执行所选 · esc 取消",
        "↑ ↓ select · enter apply · esc cancel",
    ),
    "tui.deleteUnsupported": (
        "当前客户端不支持删除会话",
        "this client cannot delete sessions",
    ),
    "tui.deleteSubagent": (
        "子 agent 会话随父会话一起删除，不能单独删",
        "a subagent session belongs to its parent and cannot be deleted alone",
    ),
    "tui.deleted": ("会话已删除", "session deleted"),
    "tui.renamed": (
        "会话已重命名为「{title}」",
        "Renamed to “{title}”",
    ),
    "tui.renameUnsupported": (
        "当前服务端不支持重命名",
        "this server cannot rename sessions",
    ),
    "tui.renameFailed": (
        "重命名失败：{detail}",
        "Rename failed: {detail}",
    ),
    "tui.modelSelected": (
        "新会话将使用模型 {model}（现有会话的服务端模型不变；切换需重开会话）",
        "New sessions will use {model} (existing sessions keep their model; "
        "switch by opening a new session)",
    ),
    "tui.unknownCommand": ("未知命令 /{name}{hint}", "unknown command /{name}{hint}"),
    "tui.unknownCommandHint": ("，你是想 /{name} 吗？", " — did you mean /{name}?"),
    "tui.cleared": ("已清空输入框。", "Draft cleared."),
    "tui.fileComplete.title": (
        "文件补全 · @{query}",
        "File completion · @{query}",
    ),
    "tui.fileComplete.hint": (
        "↑↓ 选择   tab/enter 插入   esc 关闭",
        "↑↓ select   tab/enter insert   esc close",
    ),
    "tui.fileComplete.empty": (
        "没有匹配的文件：{query}",
        "No matching files for {query}",
    ),
    "tui.fileComplete.dirTag": ("目录", "dir"),
    "tui.commandComplete.title": (
        "命令 · /{query}（tab 补全 · enter 执行 · esc 关闭）",
        "Commands · /{query} (tab complete · enter run · esc close)",
    ),
    "tui.complete.files": ("文件", "Files"),
    "tui.complete.skills": ("Skills", "Skills"),
    "tui.complete.empty": ("没有匹配项：{query}", "No matches for {query}"),
    "tui.complete.more": ("还有 {n} 个 · 继续滚动", "{n} more · keep scrolling"),
    "tui.complete.total": ("共 {n} 个", "{n} total"),
    "tui.complete.hint": (
        "↑↓ 选择 · tab/enter 接受 · esc 关闭",
        "↑↓ select · tab/enter accept · esc close",
    ),
    "tui.promptNotice.unknownCommand": (
        "未知命令 /{name}{hint}",
        "unknown command /{name}{hint}",
    ),
    "tui.memorySaved": ("已记入记忆：{path}", "Saved to memory: {path}"),
    "tui.memoryFailed": ("写入记忆失败：{detail}", "Could not write memory: {detail}"),
    "tui.shell.empty": ("`!` 后需要一条命令", "`!` needs a command"),
    "tui.shell.header": ("终端 · $ {command}", "Terminal · $ {command}"),
    "tui.shell.cwdSuffix": (" · 在 {cwd}", " · in {cwd}"),
    "tui.shell.failed": ("命令执行失败：{detail}", "Command failed: {detail}"),
    # `!cmd` runs as a background job so the prompt stays usable while it runs.
    "tui.shell.jobHeader": ("终端 · $ {command} · 后台运行", "Terminal · $ {command} · background"),
    "tui.shell.jobWaiting": ("（等待输出…）", "(waiting for output…)"),
    "tui.shell.jobExit": ("已结束 · 退出码 {code}", "finished · exit {code}"),
    "tui.shell.jobKilled": ("已结束 · 已终止", "finished · killed"),
    "tui.shell.jobTimedOut": ("已结束 · 超时被终止", "finished · killed by timeout"),
    "tui.shell.jobExitUnknown": ("已结束 · 退出码未知", "finished · exit code unknown"),
    "tui.shell.jobSignal": (
        "已结束 · 被信号 {signal} 终止",
        "finished · killed by signal {signal}",
    ),
    "tui.shell.jobNoneRunning": ("没有正在运行的后台命令", "No background command is running"),
    "tui.shell.killedNotice": (
        "已终止后台命令：{command}",
        "Stopped background command: {command}",
    ),
    "tui.action.shell.kill": ("终止最近的后台命令", "Stop the newest background command"),
    "tui.history.title": ("历史搜索 · ctrl+r", "History search · ctrl+r"),
    "tui.history.placeholder": ("输入关键词过滤已发送的输入…", "Filter sent prompts…"),
    "tui.history.empty": ("还没有可搜索的输入历史", "No prompt history yet"),
    "tui.mcpNotice": (
        "MCP 管理尚未在 TUI 内实现：请运行 `nini mcp ls`"
        "（service 已提供 /api/mcp，后续版本会接入面板）。",
        "MCP management is not implemented in the TUI yet: run `nini mcp ls` "
        "(the daemon already serves /api/mcp; a panel comes later).",
    ),
    "tui.modelNotice": (
        "当前模型：{model}。按 {key} 打开模型列表；也可在 ~/.nini/config.toml 设置 default_model。",
        "Current model: {model}. Press {key} for the model list, or set default_model "
        "in ~/.nini/config.toml.",
    ),
    "tui.importNotice": (
        "导入请在终端运行 `nini import opencode`（TUI 内暂未实现交互式导入）。",
        "Run `nini import opencode` in a terminal (interactive import is not in the TUI yet).",
    ),
    "tui.commandNotImplemented": ("命令 /{name} 尚未实现", "command /{name} is not implemented"),
    "tui.agent.unsupported": (
        "该 agent 不支持{feature}",
        "this agent does not support {feature}",
    ),
    "tui.feature.model": ("切换模型", "switching models"),
    "tui.feature.pin": ("置顶", "pinning"),
    "tui.feature.rename": ("重命名", "renaming"),
    "tui.feature.subagents": ("子代理", "subagents"),
    "tui.feature.steer": ("中途插话", "mid-turn steering"),
    "tui.feature.queue": ("排队", "queueing"),
    "tui.feature.loop": ("循环模式", "loop mode"),
    # ------------------------------------------------------------ CLI: help
    "cli.help.root": (
        "Nini — Agent 留在你的机器上，会话跟着你走。",
        "Nini — Your agent stays on your machine. The session goes with you.",
    ),
    "cli.help.version": ("显示版本。", "Show version."),
    "cli.help.project": (
        "指定显示项目（名称 / id）；不改目录、不换服务。",
        "Show this project by default; cwd and service stay as they are.",
    ),
    "cli.help.serve": (
        "启动 nini-service（前台运行，或用 --detach 后台运行）。",
        "Start nini-service (foreground, or --detach).",
    ),
    "cli.help.status": ("查看 daemon 健康状态与信息。", "Show daemon health and info."),
    "cli.help.ls": ("列出会话。", "List sessions."),
    "cli.help.search": (
        "在全部会话正文里全文搜索（服务端索引）。",
        "Full-text search across every session transcript (server side).",
    ),
    "cli.help.new": ("新建一个会话。", "Create a session."),
    "cli.help.run": ("发送一条 prompt 并流式接收回复。", "Send one prompt and stream the reply."),
    "cli.help.attach": ("接入一个会话并对话。", "Attach to a session and chat."),
    "cli.help.token": ("查看或轮换 service token。", "Show or rotate the service token."),
    "cli.help.pair": ("生成 relay 配对码。", "Generate a relay pairing code."),
    "cli.help.doctor": (
        "检查 token、service、协议、relay 与工作区。",
        "Check token, service, protocol, relay and workspace.",
    ),
    "cli.help.workspace": (
        "管理 $NINI_HOME 工作区；list/add/remove 管理可写项目根。",
        "Manage $NINI_HOME workspaces; list/add/remove manage writable roots.",
    ),
    "cli.help.identity": (
        "查看或编辑当前工作区的身份文档。",
        "Show or edit the active workspace's identity documents.",
    ),
    "cli.help.mcp": (
        "通过运行中的 service 管理 MCP 连接器。",
        "Manage MCP connectors through the running service.",
    ),
    "cli.help.import": (
        "从其他 agent（opencode）导入历史与配置。",
        "Import history and config from other agents (opencode).",
    ),
    "cli.help.provider": (
        "列出 / 新增 / 删除模型 provider（~/.nini/providers.json）。",
        "List / add / remove model providers (~/.nini/providers.json).",
    ),
    "cli.help.model": (
        "列出模型并选择默认（provider/model）。",
        "List models and choose the default (provider/model).",
    ),
    "cli.help.config": (
        "查看配置，或设置中继地址（relay.url）。",
        "Show config, or set the relay URL (relay.url).",
    ),
    "cli.help.agent": (
        "接入 ACP agent（workbuddy / opencode）：add/list/remove/doctor。",
        "Add ACP agents (workbuddy / opencode): add / list / remove / doctor.",
    ),
    "cli.help.skill": (
        "Skills 工程：list/validate/new（项目与全局）。",
        "Skill toolchain: list / validate / new (project and global).",
    ),
    "cli.help.agents": (
        "AGENTS.md 项目指令：init/validate。",
        "AGENTS.md project instructions: init / validate.",
    ),
    "cli.help.routine": (
        "定时例程：到点开新会话执行 prompt（ls/add/rm/run/runs…）。",
        "Routines: on schedule open a new session and run a prompt "
        "(ls/add/enable/disable/run/runs/rm).",
    ),
    "cli.help.task": (
        "任务工作台：创建/查看/审批/合并（ls/new/show/merge…）。",
        "Workstation tasks: create / inspect / approve / merge (ls/new/show/merge...).",
    ),
    "cli.routine.ackRequired": (
        "首次创建需要确认：加 --yes（之后每次触发都会沿用当前会话的全放行策略）。",
        "First create needs an explicit acknowledgement: pass --yes "
        "(each fire reuses the session's full-access policy).",
    ),
    "cli.routine.badBody": (
        "服务端返回了无法解析的响应。",
        "The service returned an unreadable response.",
    ),
    "cli.routine.badName": ("需要一个非空的 --name。", "A non-empty --name is required."),
    "cli.routine.created": (
        "已创建例程 {id}（{name}）：{schedule}，下次 {next}。",
        "Created routine {id} ({name}): {schedule}, next {next}.",
    ),
    "cli.routine.empty": ("还没有任何例程。", "No routines yet."),
    "cli.routine.enabled": ("例程 {id} 现在是 {state}。", "Routine {id} is now {state}."),
    "cli.routine.failed": (
        "请求失败（HTTP {status}）：{detail}",
        "Request failed (HTTP {status}): {detail}",
    ),
    "cli.routine.fireFailed": (
        "例程 {id} 触发失败：{error}",
        "Routine {id} failed to fire: {error}",
    ),
    "cli.routine.fired": (
        "例程 {id} 已触发，会话 {session}。",
        "Routine {id} fired, session {session}.",
    ),
    "cli.routine.lastError": ("例程 {id} 上次错误：{error}", "Routine {id} last error: {error}"),
    "cli.routine.missing": ("没有这个例程：{id}", "No such routine: {id}"),
    "cli.routine.noRuns": ("例程 {id} 还没有运行记录。", "Routine {id} has no runs yet."),
    "cli.routine.off": ("关闭", "off"),
    "cli.routine.on": ("开启", "on"),
    "cli.routine.removed": ("已删除例程 {id}。", "Removed routine {id}."),
    "cli.routine.unauthorized": (
        "service 拒绝了请求（401）：token 失效或缺失。",
        "The service rejected the request (401): token missing or stale.",
    ),
    "cli.task.approved": (
        "任务 {id} 已提交审批 {action}，当前状态 {status}。",
        "Submitted {action} for task {id} (status {status}).",
    ),
    "cli.task.badAcceptance": (
        "--acceptance 需要 JSON 对象或 @文件：{detail}",
        "--acceptance needs a JSON object or @file: {detail}",
    ),
    "cli.task.badAction": (
        "不支持的 --action：{detail}（可选：{choices}）",
        "Unsupported --action: {detail} (choose from: {choices})",
    ),
    "cli.task.badBody": (
        "服务端返回了无法解析的响应。",
        "The service returned an unreadable response.",
    ),
    "cli.task.badBudget": (
        "--tokens / --seconds 必须是正整数。",
        "--tokens / --seconds must be positive integers.",
    ),
    "cli.task.badDeliveryMode": (
        "--delivery-mode 只能是 workspace 或 worktree。",
        "--delivery-mode must be workspace or worktree.",
    ),
    "cli.task.badGoal": ("需要一个非空的 GOAL。", "A non-empty GOAL is required."),
    "cli.task.badId": ("需要一个非空的任务 ID。", "A non-empty task ID is required."),
    "cli.task.badIsolation": (
        "--isolation 只能是 shared 或 worktree。",
        "--isolation must be shared or worktree.",
    ),
    "cli.task.badSeq": (
        "--since-task-seq 不能是负数。",
        "--since-task-seq cannot be negative.",
    ),
    "cli.task.budgetExtended": (
        "任务 {id} 预算已追加，当前状态 {status}。",
        "Extended the budget of task {id} (status {status}).",
    ),
    "cli.task.cancelled": (
        "任务 {id} 已取消（状态 {status}）。",
        "Cancelled task {id} (status {status}).",
    ),
    "cli.task.cleaned": (
        "清理完成：移除 {removed}，跳过 {skipped}，释放 {size}。",
        "Cleanup done: removed {removed}, skipped {skipped}, freed {size}.",
    ),
    "cli.task.created": (
        "已创建任务 {id}（{title}），状态 {status}。",
        "Created task {id} ({title}), status {status}.",
    ),
    "cli.task.empty": ("还没有任何任务。", "No tasks yet."),
    "cli.task.failed": (
        "请求失败（HTTP {status}）：{detail}",
        "Request failed (HTTP {status}): {detail}",
    ),
    "cli.task.field.baseRef": ("基线", "Base ref"),
    "cli.task.field.blockedFrom": ("阻塞自", "Blocked from"),
    "cli.task.field.created": ("创建时间", "Created"),
    "cli.task.field.cwd": ("工作目录", "CWD"),
    "cli.task.field.deliveryMode": ("交付方式", "Delivery"),
    "cli.task.field.goal": ("目标", "Goal"),
    "cli.task.field.isolation": ("隔离", "Isolation"),
    "cli.task.field.phase": ("阶段", "Phase"),
    "cli.task.field.revertReason": ("回滚原因", "Revert reason"),
    "cli.task.field.status": ("状态", "Status"),
    "cli.task.field.title": ("标题", "Title"),
    "cli.task.field.tokens": ("已用 token", "Tokens"),
    "cli.task.field.updated": ("更新时间", "Updated"),
    "cli.task.merged": (
        "任务 {id} 已批准合并，当前状态 {status}。",
        "Approved the merge for task {id} (status {status}).",
    ),
    "cli.task.noRoles": ("没有配置角色模型。", "No role models configured."),
    "cli.task.orphans": ("孤儿工作区目录：{dirs}", "Orphan worktree dirs: {dirs}"),
    "cli.task.rejected": (
        "任务 {id} 已驳回（状态 {status}）。",
        "Rejected task {id} (status {status}).",
    ),
    "cli.task.resyncRequired": (
        "事件窗口已裁剪，请拉取完整快照（nini task snapshot）。",
        "The event window was trimmed: pull a full snapshot (nini task snapshot).",
    ),
    "cli.task.retried": (
        "任务 {id} 已重试（状态 {status}）。",
        "Retried task {id} (status {status}).",
    ),
    "cli.task.rolesOff": ("关闭", "off"),
    "cli.task.rolesOn": ("开启", "on"),
    "cli.task.rolesState": ("角色路由：{state}", "Role routing: {state}"),
    "cli.task.section.artifacts": ("产物", "Artifacts"),
    "cli.task.section.runs": ("运行", "Runs"),
    "cli.task.section.tasks": ("任务", "Tasks"),
    "cli.task.section.verifications": ("验证", "Verifications"),
    "cli.task.section.worktrees": ("工作区", "Worktrees"),
    "cli.task.snapshot": (
        "快照：{tasks} 个任务，{events} 条事件，最新 task_seq={seq}。",
        "Snapshot: {tasks} tasks, {events} events, latest task_seq={seq}.",
    ),
    "cli.task.unauthorized": (
        "service 拒绝了请求（401）：token 失效或缺失。",
        "The service rejected the request (401): token missing or stale.",
    ),
    "cli.skill.created": ("已创建 skill：{path}", "Created skill: {path}"),
    "cli.skill.next": (
        "下一步：编辑 {path}，然后运行 `nini skill validate`。",
        "Next: edit {path}, then run `nini skill validate`.",
    ),
    "cli.agents.created": ("已创建 AGENTS.md：{path}", "Created AGENTS.md: {path}"),
    "cli.agents.valid": ("AGENTS.md 校验通过：{path}", "AGENTS.md is valid: {path}"),
    "cli.help.restart": (
        "停止并重启 nini-service（沿用记录的端口与工作区）。",
        "Stop and restart nini-service (reusing its port and workspace).",
    ),
    "cli.help.upgrade": (
        "升级 nini-cli 并重启 service；--check 只看有没有新版。",
        "Upgrade nini-cli and restart the service; --check only looks.",
    ),
    # ------------------------------------------------------------ CLI: config
    "cli.config.file": ("machine.json：{path}", "machine.json: {path}"),
    "cli.config.serviceDown": (
        "service 未响应，先显示本地配置；daemon 的实际中继见启动日志或 `nini status`。",
        "the daemon did not answer; showing local config — see its start log or "
        "`nini status` for the effective relay.",
    ),
    "cli.config.unknownKey": (
        "未知配置项 `{key}`（当前只支持 `{allowed}`）",
        "unknown setting `{key}` (only `{allowed}` is supported)",
    ),
    "cli.config.relayOff": (
        "已关闭中继（machine.json 里 relay_url = null），重启 nini-service 生效。",
        "relay turned off (relay_url = null in machine.json); restart nini-service.",
    ),
    "cli.config.relayDefault": (
        "已改回官方中继（删除 machine.json 里的 relay_url），重启 nini-service 生效。",
        "back to the official relay (relay_url removed from machine.json); restart nini-service.",
    ),
    "cli.config.relaySet": (
        "已设置中继：{relay}，重启 nini-service 生效。",
        "relay set to {relay}; restart nini-service to apply.",
    ),
    "cli.config.badRelay": (
        "`{value}` 不是合法中继地址（需要 ws:// 或 wss://）",
        "`{value}` is not a relay URL (ws:// or wss:// required)",
    ),
    "cli.config.restart": (
        "修改在 nini-service 重启后生效（文件：{path}）",
        "takes effect after nini-service restarts (file: {path})",
    ),
    "cli.config.retentionMonths": (
        "{months} 个月",
        "{months} months",
    ),
    "cli.config.retentionPermanent": (
        "永久（体积上限仍生效）",
        "permanent (size cap still applies)",
    ),
    "cli.config.retentionSet": (
        "本地保留期已设为 {value}（文件：{path}），下次清理生效。",
        "local retention set to {value} (file: {path}); the next purge uses it.",
    ),
    "cli.config.retentionBad": (
        "本地保留期必须是 `permanent` 或 ≥ {minimum} 的整数月（收到 `{value}`）；"
        "未修改，不会把低于下限的值静默抬到 {minimum}。",
        "local retention must be `permanent` or a whole number of months ≥ "
        "{minimum} (got `{value}`); nothing changed — values below the floor "
        "are never silently raised to {minimum}.",
    ),
    # ------------------------------------------------------- CLI: agent
    "cli.agent.added": (
        "已{action} agent {id}（{path}）",
        "{action} agent {id} ({path})",
    ),
    "cli.agent.nextRestart": (
        "下一步：`nini restart`（或用 `nini agent add ... --restart`）。",
        "Next: `nini restart` (or pass `--restart` to `nini agent add`).",
    ),
    "cli.agent.workbuddyLogin": (
        "首次使用需登录：运行 `{wrapper}`，然后在提示符输入 `/login`。",
        "First use needs a login: run `{wrapper}`, then type `/login` at its prompt.",
    ),
    "cli.agent.restarted": ("已重启 daemon（{url}）", "daemon restarted ({url})"),
    # -------------------------------------------------- CLI: service / boot
    "cli.service.started": (
        "· 已启动 nini-service（pid {pid}，{url}）",
        "· nini-service started (pid {pid}, {url})",
    ),
    "cli.service.adopted": (
        "· 复用已在运行的 nini-service：{detail}",
        "· reusing the running nini-service: {detail}",
    ),
    "cli.service.needsToken": (
        "{who}需要 nini-service，但 {origin} 上的服务不认当前 token（{detail}）——不会自动再起一个",
        "{who} needs nini-service, but the service on {origin} rejects the current token "
        "({detail}) — not starting a second one",
    ),
    "cli.service.needsPort": (
        "{who}需要 nini-service，但 {origin} 已被其他进程占用（{detail}）——未做任何改动",
        "{who} needs nini-service, but {origin} is taken by another process "
        "({detail}) — nothing was changed",
    ),
    "cli.service.notLocal": (
        "{who}需要 nini-service，但 {base} 上没有服务；自动启动只支持本机地址"
        "（127.0.0.1 / localhost），请手动运行 `nini serve --detach`",
        "{who} needs nini-service, but nothing answers at {base}; auto-start only works "
        "for localhost — run `nini serve --detach` yourself",
    ),
    "cli.service.currentUrl": ("当前 service_url：{origin}", "current service_url: {origin}"),
    "cli.service.lockTimeout": (
        "{who}需要 nini-service，但等待启动锁超时（{path}）；另一个 nini 可能卡住了",
        "{who} needs nini-service, but the start lock timed out ({path}); "
        "another nini may be stuck",
    ),
    "cli.service.tokenRejected": (
        "nini-service 已启动，但 {path} 里的 token 不被接受",
        "nini-service started, but the token in {path} is not accepted",
    ),
    "cli.service.startTimeout": (
        "{who}需要 nini-service，但它在 {seconds}s 内没有就绪",
        "{who} needs nini-service, but it was not ready within {seconds}s",
    ),
    "cli.service.foreign": (
        "/health 不是 nini-service（name={name}）",
        "/health is not nini-service (name={name})",
    ),
    "cli.service.spawnFailed": (
        "{who}无法执行 `nini serve --detach`：{detail}",
        "{who} could not run `nini serve --detach`: {detail}",
    ),
    "cli.service.exitCode": (
        "{who}启动 nini-service 失败（退出码 {code}）",
        "{who} could not start nini-service (exit code {code})",
    ),
    "cli.serve.portInUse": (
        "{host}:{port} 已被占用 —— 另一个 service 正在监听。"
        "先看 `nini status`，或换一个 `--port`，或停掉那个进程。",
        "port {port} on {host} is already in use — another service is listening. "
        "Check `nini status`, pick another `--port`, or stop the other process.",
    ),
    "cli.serve.publicBind": (
        "绑定到 {host}：任何能连上且拿到 token 的人都可以用你的身份执行命令；"
        "建议只监听回环地址并配合 `nini pair`",
        "binding to {host}: anyone who can reach it and has the token can run commands "
        "as you; prefer loopback plus `nini pair`",
    ),
    "cli.serve.starting": (
        "正在启动 nini-service：{url}（工作区 {workspace}）",
        "starting nini-service on {url} (workspace {workspace})",
    ),
    "cli.serve.token": ("token：{path}", "token: {path}"),
    "cli.serve.spawnFailed": (
        "无法启动 nini_service：{detail}",
        "cannot start nini_service: {detail}",
    ),
    "cli.serve.unhealthy": (
        "nini-service 在 {seconds}s 内没有就绪（pid {pid}）",
        "nini-service did not become healthy within {seconds}s (pid {pid})",
    ),
    "cli.serve.dbLine": (
        "  数据库：{path}（{count} 个会话）",
        "  db:    {path} ({count} sessions)",
    ),
    "cli.serve.dbNew": (
        "  数据库：{path}（新建，尚无会话）",
        "  db:    {path} (new, no sessions yet)",
    ),
    "cli.serve.dbEmpty": (
        "数据库 {path} 是空的，但旁边还有带数据的库：{others}。"
        "确认 NINI_HOME 是否指错了（本次不会自动切换）。",
        "The database at {path} is empty, but other databases with data exist: {others}. "
        "Check NINI_HOME — this run will not switch automatically.",
    ),
    # Nested legacy home (incident 2026-12-29): the outer home is the one the
    # desktop/CLI resolve, the real database sits one `workspaces/<name>` deeper.
    "cli.serve.nestedHome.body": (
        "检测到嵌套的旧数据目录，拒绝启动（否则会静默新建一个空库）。\n"
        "  当前 home：{home}\n"
        "  当前数据库：{db}（{sessions}）\n"
        "  带数据的嵌套库：{nested}",
        "nested legacy data directory detected — refusing to start "
        "(it would silently create an empty database).\n"
        "  current home: {home}\n"
        "  current db: {db} ({sessions})\n"
        "  nested databases with sessions: {nested}",
    ),
    "cli.serve.nestedHome.nested": ("{path}（{count} 个会话）", "{path} ({count} sessions)"),
    "cli.serve.nestedHome.count": ("{count} 个会话", "{count} sessions"),
    "cli.serve.nestedHome.missing": ("不存在或为空", "missing or empty"),
    "cli.serve.nestedHome.hint": (
        "用数据所在目录启动：`NINI_HOME={start_home} nini serve`；或先把该库迁移到 {home}。"
        "确认要用新的空库时加 `--allow-nested-home` 或设置 NINI_ALLOW_NESTED_HOME=1。",
        "start with the directory that holds the data: `NINI_HOME={start_home} nini serve`; "
        "or migrate that database into {home} first. To use the fresh empty database on "
        "purpose, pass `--allow-nested-home` or set NINI_ALLOW_NESTED_HOME=1.",
    ),
    "cli.serve.started": (
        "nini-service 已启动 —— pid {pid}，{url}",
        "nini-service started — pid {pid}, {url}",
    ),
    "cli.serve.logLine": ("  日志：{path}", "  log:   {path}"),
    "cli.serve.pidLine": ("  pid：{path}", "  pid:   {path}"),
    # ----------------------------------------------------------- CLI: restart
    "cli.restart.notRunning": (
        "nini-service 原本没在运行（残留记录已清理），直接启动。",
        "nini-service was not running (stale record cleared); starting it now.",
    ),
    "cli.restart.stateFromPs": (
        "旧安装没有 service.json，已从进程命令行恢复端口与工作区。",
        "no service.json on this install; port and workspace came from the process command line.",
    ),
    "cli.restart.stateDefault": (
        "无法确定旧参数，用默认地址：端口 {port}、工作区 {workspace}"
        "（如需更改请加 --port / --workspace，或在 config.toml 写 [service] port）。",
        "could not read the old parameters; using port {port} and workspace "
        "{workspace} (pass --port / --workspace, or set [service] port in config.toml).",
    ),
    "cli.restart.stateExplicit": (
        "没有旧参数记录（全新安装），按命令行参数启动：端口 {port}、工作区 {workspace}。",
        "no recorded parameters (fresh install); starting with the command-line "
        "ones: port {port}, workspace {workspace}.",
    ),
    "cli.restart.stopping": ("停止旧进程 pid {pid}…", "stopping the old process (pid {pid})…"),
    "cli.restart.killed": (
        "pid {pid} 未在 {seconds}s 内退出，已发送 SIGKILL。",
        "pid {pid} did not exit within {seconds}s; sent SIGKILL.",
    ),
    "cli.restart.spawnTimeout": (
        "等待 `nini serve --detach` 超时（{seconds}s）。",
        "waiting for `nini serve --detach` timed out ({seconds}s).",
    ),
    "cli.restart.portBusy": (
        "{host}:{port} 仍被占用 —— 占用者不是刚停掉的 service。",
        "port {port} on {host} is still in use — something other than the old service holds it.",
    ),
    "cli.restart.portBusyHint": (
        "用 `lsof -i :{port}` 找到占用进程，或加 `--port <其他>` 重启。",
        "find the holder with `lsof -i :{port}`, or restart with `--port <other>`.",
    ),
    "cli.restart.startFailed": (
        "新 service 启动失败（退出码 {code}，工作区 {workspace}）。旧进程已停止，服务当前不可用。",
        "the new service failed to start (exit code {code}, workspace {workspace}). "
        "The old process is gone, so nothing is serving right now.",
    ),
    "cli.restart.unhealthy": (
        "新 service 在 {seconds}s 内没有通过健康检查（端口 {port}）。",
        "the new service did not answer its health check within {seconds}s (port {port}).",
    ),
    "cli.restart.recover": (
        "恢复：修好上面的问题后运行 `nini serve --detach --host {host} "
        "--port {port} --workspace {workspace}`。",
        "to recover, fix the error above and run `nini serve --detach --host {host} "
        "--port {port} --workspace {workspace}`.",
    ),
    "cli.restart.ok": (
        "nini-service 已重启 — pid {pid}，{url}（{old} → {new}）",
        "nini-service restarted — pid {pid}, {url} ({old} → {new})",
    ),
    "cli.restart.versionUnknown": ("版本未知", "version unknown"),
    # ----------------------------------------------------------- CLI: upgrade
    "cli.upgrade.available": (
        "有新版本：{local} → {latest}（运行 `nini upgrade` 安装）",
        "update available: {local} → {latest} (run `nini upgrade`)",
    ),
    "cli.upgrade.latest": ("已是最新：{version}", "already up to date: {version}"),
    "cli.upgrade.network": (
        "检查更新失败：{detail}（网络不可用，未改动任何东西）",
        "update check failed: {detail} (network is down; nothing was changed)",
    ),
    "cli.upgrade.index": (
        "包索引返回 HTTP {status}：{url}",
        "the package index answered HTTP {status}: {url}",
    ),
    "cli.upgrade.indexShape": (
        "包索引响应无法解析：{detail}",
        "cannot parse the package index response: {detail}",
    ),
    "cli.upgrade.sourceMissing": (
        "{path} 下没有 scripts/install-cli.sh，无法从源码升级",
        "no scripts/install-cli.sh under {path}; cannot upgrade from source",
    ),
    "cli.upgrade.installing": (
        "用 {kind} 安装 {package}…",
        "installing {package} via {kind}…",
    ),
    "cli.upgrade.failed": (
        "升级失败（退出码 {code}）",
        "upgrade failed (exit code {code})",
    ),
    "cli.upgrade.done": ("nini-cli 已升级：{old} → {new}", "nini-cli upgraded: {old} → {new}"),
    "cli.upgrade.doneUnknown": (
        "nini-cli 已升级（新版本号未知，重开终端后生效）。",
        "nini-cli upgraded (new version unknown; reopen the terminal to use it).",
    ),
    "cli.upgrade.restartSkipped": (
        "已按要求不重启（--no-restart）；新版本在下次 `nini serve --detach` 后生效。",
        "restart skipped as requested (--no-restart); the new version applies on the "
        "next `nini serve --detach`.",
    ),
    "cli.upgrade.serviceDown": (
        "nini-service 没在运行，跳过重启。",
        "nini-service is not running; skipping the restart.",
    ),
    "cli.upgrade.restartFailed": (
        "nini-cli 已升级，但重启失败：{detail}（运行 `nini restart` 可重试）",
        "nini-cli was upgraded, but the restart failed: {detail} (retry with `nini restart`)",
    ),
    "cli.hint.startService": (
        "还没有正在运行的 daemon：先 `nini serve --detach --workspace <项目>`"
        "（0.4.12+ 也可 `nini restart`），或设置 NINI_SERVICE_URL",
        "no daemon is running: start one with "
        "`nini serve --detach --workspace <project>` (0.4.12+ also `nini restart`), "
        "or set NINI_SERVICE_URL",
    ),
    # Delayed stderr line (`nini_cli.progress`) while a command waits on the
    # daemon; stdout is never touched, so `--json` stays parseable.
    "cli.progress.connecting": ("正在连接…", "Connecting…"),
    "cli.hint.startDetached": (
        "先启动它：`nini serve --detach`；否则命令会替你启动，"
        "除非 `--no-auto-start` / {env}=1 / `auto_start = false` 关掉了自动启动",
        "start it with `nini serve --detach`; commands can start it for you unless "
        "`--no-auto-start` / {env}=1 / `auto_start = false` turns that off",
    ),
    "cli.hint.port": (
        "1) 端口被占用：lsof -i :{port}（换端口用 `nini serve --port <其他>` 并同步 service_url）",
        "1) port taken: lsof -i :{port} (use `nini serve --port <other>` and update service_url)",
    ),
    "cli.hint.token": (
        "2) token 不匹配：`nini token`（CLI 与 service 必须读同一个 NINI_HOME/工作区）",
        "2) token mismatch: `nini token` (CLI and service must read the same NINI_HOME/workspace)",
    ),
    "cli.hint.log": ("3) 看日志：{path}", "3) read the log: {path}"),
    # ------------------------------------------------------------ CLI: doctor
    "cli.table.check": ("检查项", "CHECK"),
    "cli.table.detail": ("详情", "DETAIL"),
    "cli.doctor.summary": ("{ok} 通过", "{ok} ok"),
    "cli.doctor.failed": ("，{n} 失败", ", {n} failed"),
    "cli.doctor.skipped": ("，{n} 跳过", ", {n} skipped"),
    "cli.doctor.tokenMissing": (
        "{path} 不存在 —— 运行 `nini serve`",
        "{path} missing — run `nini serve`",
    ),
    "cli.doctor.tokenEmpty": ("{path} 是空文件", "{path} is empty"),
    "cli.doctor.tokenMode": ("{path} 权限 {mode}；应为 600", "{path} mode {mode}; should be 600"),
    "cli.doctor.serviceDown": (
        "{url} 上没有回应（{detail}）",
        "no answer at {url} ({detail})",
    ),
    "cli.doctor.unauthorized": (
        "{title}（401）—— 运行 `nini token` 检查",
        "{title} (401) — check `nini token`",
    ),
    "cli.doctor.infoFailed": ("info 失败：HTTP {status}", "info failed: HTTP {status}"),
    "cli.doctor.infoError": ("info 失败：{detail}", "info failed: {detail}"),
    "cli.doctor.protocolMismatch": (
        "service v{got}，客户端期望 v{want}",
        "service v{got}, client expects v{want}",
    ),
    "cli.doctor.relayConnected": (
        "已连接到 {url}（machine {machine}{suffix}）",
        "connected to {url} (machine {machine}{suffix})",
    ),
    "cli.doctor.relayClients": ("，{n} 个客户端", ", {n} client(s)"),
    "cli.doctor.relayNotConfigured": ("未配置（跳过）", "not configured (skipped)"),
    "cli.doctor.relayDisabled": (
        "已关闭（不连 {relay}）",
        "turned off (not dialing {relay})",
    ),
    "cli.doctor.relayUnreachable": (
        "{relay} 无法连接（{kind}）",
        "{relay} unreachable ({kind})",
    ),
    "cli.doctor.workspaceNotDir": ("{path} 不是目录", "{path} is not a directory"),
    "cli.doctor.workspaceReadOnly": ("{path} 不可写", "{path} is not writable"),
    "cli.doctor.workspaceWriteFailed": (
        "{path} 写入测试失败（{kind}）",
        "{path} write test failed ({kind})",
    ),
    "cli.doctor.importMissing": ("未发现 {path}（无历史可导入）", "no {path} (nothing to import)"),
    "cli.doctor.importUnsupported": (
        "{db}；service 版本不支持导入，请升级",
        "{db}; this daemon does not support import — upgrade it",
    ),
    "cli.doctor.importUnknown": (
        "{db}；上次导入未知（service 未回答 status）",
        "{db}; last import unknown (the daemon did not answer status)",
    ),
    "cli.doctor.importLast": (
        "{db}；上次导入 {when} · {sessions} 会话 / {messages} 消息",
        "{db}; last import {when} · {sessions} sessions / {messages} messages",
    ),
    "cli.doctor.neverImported": ("从未导入", "never"),
    # ------------------------------------------------------------ CLI: status
    "cli.status.relayDisabled": ("– 未启用", "– not enabled"),
    "cli.status.relayConnected": ("已连接（{machine}{suffix}）", "connected ({machine}{suffix})"),
    "cli.status.relayWaiting": ("已启用，未连接", "enabled, not connected"),
    "cli.status.relayConnectedShort": ("已连接", "connected"),
    "cli.status.relayWaitingShort": ("已启用，未连接", "enabled, not connected"),
    "cli.status.stoppedRecord": (
        "daemon 未运行（上次 `nini serve` 记录的 {url} 已停止，pid 已退出）",
        "daemon not running (the last `nini serve` recorded {url}; its pid has exited)",
    ),
    "cli.status.tokenMissing": ("缺失（运行 `nini serve` 生成）", "missing (run `nini serve`)"),
    "cli.status.tokenMode": ("权限 {mode} —— 应为 600", "mode {mode} — should be 600"),
    "cli.status.pidStale": ("{pid}（过期 pid 文件 {path}）", "{pid} (stale pid file {path})"),
    "cli.status.pidDetached": ("{pid}（后台运行，{path}）", "{pid} (detached, {path})"),
    # `nini status` runs its probes in parallel with a 1.5 s cap each; a probe
    # that misses the cap is reported in the `auth` row instead of hanging.
    "cli.status.probeTimeout": (
        "{seconds} 秒内没有响应",
        "no answer within {seconds}s",
    ),
    # `db` row: the session count makes an accidentally empty database visible.
    "cli.status.dbSessions": ("{count} 个会话", "{count} sessions"),
    # Nested legacy home (incident 2026-12-29): `serve` would build an empty db.
    "cli.status.nestedDb": ("{path}（{count} 个会话）", "{path} ({count} sessions)"),
    "cli.status.nestedHome": (
        "发现嵌套数据：{nested} —— 当前 home 的库没有会话，"
        "`nini serve` 会新建空库（加 `--allow-nested-home` 才会这样启动）",
        "nested data found: {nested} — the current home's database has no sessions, "
        "so `nini serve` would create an empty one (only with `--allow-nested-home`)",
    ),
    "cli.status.context": (
        "{title}：丢弃 {dropped} 条消息 · 截断 {truncated} 条",
        "{title}: {dropped} messages dropped · {truncated} truncated",
    ),
    # Contract §34: the turn budgets, so "why did the turn stop" is one screen.
    "cli.status.turnSteps": ("检查点 {steps} 步", "checkpoint {steps} steps"),
    "cli.status.turnContinues": ("自动继续 {count} 次", "auto-continue {count}x"),
    "cli.status.turnTokens": ("token 预算 {tokens}", "token budget {tokens}"),
    "cli.status.turnSeconds": ("时间预算 {minutes} 分钟", "time budget {minutes} min"),
    "cli.status.turnTotalTokens": ("总 token 上限 {tokens}", "total token cap {tokens}"),
    "cli.status.turnTotalSeconds": ("总时间上限 {minutes} 分钟", "total time cap {minutes} min"),
    "cli.status.turnAutoContinue": ("自动继续 {state}", "auto-continue {state}"),
    "cli.status.on": ("开", "on"),
    "cli.status.off": ("关", "off"),
    # -------------------------------------------------------------- CLI: pair
    "cli.pair.code": ("配对码：{code}", "pairing code: {code}"),
    "cli.pair.adminBadge": (
        "超管配对码（admin）：{code}",
        "super-admin pairing code (admin): {code}",
    ),
    "cli.pair.adminHint": (
        "  此码配对后拥有超管权限（可管理访客与配对码）",
        "  this code pairs a super-admin guest (can manage visitors and pairings)",
    ),
    "cli.pair.adminUnsupported": (
        "服务端不支持超管配对码（响应未标明 admin 角色）——请升级 nini-service",
        "this service cannot mint a super-admin code (no admin role in the response) "
        "— upgrade nini-service",
    ),
    "cli.pair.adminLegacyUnsupported": (
        "旧版 /api/pair 不支持超管配对码，无法回退——请升级 nini-service",
        "the legacy /api/pair cannot mint a super-admin code — upgrade nini-service",
    ),
    "cli.pair.hostBadge": (
        "主机级配对码（host）：{code}",
        "host-level pairing code (host): {code}",
    ),
    "cli.pair.hostHint": (
        "  此码配对后拥有等同主机的权限（项目/会话/Agent 全部可见可用，"
        "本机专属的 /api/policy 与 /api/guest 除外）",
        "  this code pairs a host-level guest (host abilities everywhere; "
        "local-only /api/policy and /api/guest stay host-only)",
    ),
    "cli.pair.hostUnsupported": (
        "服务端不支持主机级配对码（响应未标明 host 角色）——请升级 nini-service",
        "this service cannot mint a host-level code (no host role in the response) "
        "— upgrade nini-service",
    ),
    "cli.pair.hostLegacyUnsupported": (
        "旧版 /api/pair 不支持主机级配对码，无法回退——请升级 nini-service",
        "the legacy /api/pair cannot mint a host-level code — upgrade nini-service",
    ),
    "cli.pair.hostAdminConflict": (
        "--host 与 --admin 不能同时使用",
        "--host and --admin cannot be combined",
    ),
    "cli.pair.expiresIn": ("  {n}s 内有效", "  expires in {n}s"),
    "cli.pair.expiresAt": ("  到期时间 {when}", "  expires at {when}"),
    "cli.pair.enterHint": (
        "  在客户端的配对页输入这个码",
        "  enter it in the client's pairing screen",
    ),
    "cli.pair.machine": ("  machine：{machine}", "  machine: {machine}"),
    "cli.pair.relay": ("  relay：  {relay}", "  relay:   {relay}"),
    "cli.pair.codeHint": (
        "配对码 10 位（形如 XXXXX-XXXXX），默认 300 s 有效。",
        "The code is 10 characters (like XXXXX-XXXXX) and valid for 300 s.",
    ),
    "cli.pair.unsupported": (
        "service 尚未支持 relay，请升级 nini-service（需要 POST /api/relay/pair 或 /api/pair）",
        "this daemon does not support relay yet — upgrade nini-service "
        "(needs POST /api/relay/pair or /api/pair)",
    ),
    "cli.pair.noRelay": (
        "中继已关闭 —— 用 `nini config set relay.url default` 恢复官方中继，"
        "或传 --relay wss://your-relay",
        "the relay is turned off — run `nini config set relay.url default` for the "
        "official relay, or pass --relay wss://your-relay",
    ),
    "cli.pair.failed": (
        "配对失败：HTTP {status} {message}",
        "pairing failed: HTTP {status} {message}",
    ),
    "cli.pair.noCode": (
        "配对失败：响应里没有配对码",
        "pairing failed: response has no pairing code",
    ),
    # -------------------------------------------------------- CLI: permission
    "cli.permission.choices": (
        "[y] 允许 [a] 本会话该工具 [t] 本轮该工具 [A] 本轮全部 [N] 拒绝",
        "[y] allow [a] this tool for the session [t] this tool for the turn "
        "[A] everything this turn [N] deny",
    ),
    "cli.permission.prompt": ("允许 {tool}？ {choices} ", "Allow {tool}? {choices} "),
    "cli.permission.requested": ("请求审批：{label}", "permission requested: {label}"),
    "cli.permission.hostOnly.waiting": (
        "等待主机批准：{label}",
        "waiting for the host to approve: {label}",
    ),
    "cli.permission.timeout": (
        "{seconds}s 内没有回答 —— 拒绝 {tool}",
        "no answer in {seconds}s — denying {tool}",
    ),
    "cli.permission.interrupted": (
        "审批被中断 —— 拒绝 {tool}",
        "permission interrupted — denying {tool}",
    ),
    "cli.permission.unrecognised": (
        "无法识别的回答 {choice} —— 按拒绝处理",
        "unrecognised answer {choice} — treating it as no",
    ),
    # ----------------------------------------------------------- CLI: question
    # Decision cards (contract §40). A question is *not* an approval: picking an
    # option is the answer itself, and Esc only collapses the card.
    "cli.question.unanswered": (
        "本题未回答，原因：{reason}",
        "Not answered: {reason}",
    ),
    # T813: why a card went unanswered is never guessed — these are the only
    # sentences, and an unknown/missing token falls back to the last one.
    "cli.question.reason.noChannel": (
        "没人被问过（无人值守 / 无可用通道）",
        "nobody was ever asked (unattended / no channel)",
    ),
    "cli.question.reason.timeout": ("等待超时", "timed out waiting"),
    "cli.question.reason.declined": ("已询问，未选择", "asked, but nothing was chosen"),
    # T893: the CLI's own reader wait expired (not the service's timeout).
    "cli.question.reason.localTimeout": (
        "本地等待超时，未收到回答",
        "local wait timed out; no answer was received",
    ),
    "cli.question.reason.restart": (
        "服务重启，卡片已过期",
        "the service restarted; the card expired",
    ),
    "cli.question.reason.unknown": ("原因未知", "reason unknown"),
    "cli.question.untitled": ("问题", "question"),
    "cli.question.custom": ("自己输入", "Type my own answer"),
    "cli.question.skipped": ("未作答", "Unanswered"),
    "cli.question.summary": ("确认答案", "Confirm these answers"),
    "cli.question.summaryRow": ("{number}. {header}：{answer}", "{number}. {header}: {answer}"),
    "cli.question.summaryHint": (
        "Enter 提交 · 数字回到该题 · Esc 收起（不提交）",
        "Enter submits · a number reopens that question · Esc collapses (nothing sent)",
    ),
    "cli.question.hint.single": (
        "数字键 / ↑↓+空格 选择 · 选中即提交 · Esc 收起（不提交）",
        "Numbers or ↑↓+Space pick · picking submits · Esc collapses (nothing sent)",
    ),
    "cli.question.hint.multi": (
        "数字键切换 · Enter 确认 · Tab 换题 · Esc 收起（不提交）",
        "Numbers toggle · Enter confirms · Tab switches · Esc collapses (nothing sent)",
    ),
    "cli.question.prompt": (
        "选择（多个用逗号；直接输入文字即自定答案；留空跳过）",
        "Choose (comma for several, type text for your own answer, empty to skip)",
    ),
    "cli.question.collapsed": (
        "? {count} 个问题待回答 · {key} 重开",
        "? {count} question(s) waiting · {key} to reopen",
    ),
    "cli.question.deliveryFailed": (
        "决策卡提交失败：{detail}",
        "Could not send the answer: {detail}",
    ),
    "cli.question.resolved": (
        "问题已由 {by} 回答",
        "Question answered by {by}",
    ),
    # T1293: TUI cross-device answer — same wording as the Web/App read-only card.
    "cli.question.answeredElsewhere": (
        "已在其它设备回答（{by}）",
        "Answered on another device ({by})",
    ),
    "cli.turn.resync": (
        "事件日志已被裁剪，正在用快照重建",
        "event log was trimmed; rebuilding from snapshot",
    ),
    "cli.turn.sessionError": ("会话进入错误状态", "session entered error state"),
    "cli.service.error": ("service 错误：{detail}", "service error: {detail}"),
    # -------------------------------------------------------------- CLI: misc
    "cli.registerFailed": (
        "登记项目根失败（会话仍会尝试创建）：{detail}",
        "Could not register the project root (the session is still attempted): {detail}",
    ),
    "cli.rootNotAllowed": (
        "路径不在已登记的项目根内：{path}",
        "That path is not inside a registered project root: {path}",
    ),
    "cli.rootNotAllowedHint": (
        "先在该目录运行 nini，或 POST /api/workspaces 登记该路径",
        "Start nini in that directory, or register it with POST /api/workspaces",
    ),
    # ------------------------------------------------- CLI: project roots (R4)
    "cli.roots.listHint": (
        "`*` = daemon workspace（serve --workspace），`›` = 当前目录所在的根",
        "`*` = daemon workspace (serve --workspace), `›` = the root holding the cwd",
    ),
    "cli.roots.empty": (
        "还没有登记任何项目根（只允许 daemon workspace）。用 nini workspace add <path> 登记",
        "No project roots registered yet (the daemon workspace only). "
        "Register one with nini workspace add <path>",
    ),
    "cli.roots.added": ("已登记项目根：{path}", "Project root registered: {path}"),
    "cli.roots.removed": ("已从根集合移除：{path}", "Removed from the root set: {path}"),
    "cli.roots.alreadyAbsent": (
        "该路径本来就不在根集合内：{path}",
        "That path was not in the root set: {path}",
    ),
    "cli.roots.keepSessions": (
        "会话没有被删除，cwd 也没有改：重新 add 该路径即可恢复可写",
        "No session was deleted and no cwd changed: add the path again to make it writable",
    ),
    "cli.roots.inUse": (
        "{total} 个会话的 cwd 仍在 {path} 下：",
        "{total} session(s) still work in {path}:",
    ),
    "cli.roots.inUseHint": (
        '先移动这些会话（PATCH /api/sessions/{id} {"cwd"}），或加 --force（只取消登记，不删会话）',
        'Move them first (PATCH /api/sessions/{id} {"cwd"}), or add --force '
        "(unregister only; sessions are kept)",
    ),
    "cli.roots.workspacePinned": (
        "{path} 是 daemon 自己的 workspace，永远是可写根，不能移除",
        "{path} is the daemon's own workspace: always a root, cannot be removed",
    ),
    "cli.roots.unsupported": (
        "服务端版本不支持该功能（没有 /api/workspaces）：升级 nini-service 后重试",
        "This service is too old for that (no /api/workspaces): upgrade nini-service",
    ),
    "cli.run.defaultModel": ("默认模型", "default model"),
    "cli.attach.header": (
        "已接入 {session} · {title} · {model}",
        "attached to {session} · {title} · {model}",
    ),
    "cli.attach.newSession": ("已新建会话 {session} · {title}", "new session {session} · {title}"),
    "cli.sessions.empty": (
        '还没有会话 —— 用 `nini new` 或 `nini run "..."` 建一个',
        'no sessions yet — create one with `nini new` or `nini run "..."`',
    ),
    # ------------------------------------------------------------- CLI: search
    "cli.search.empty": (
        "没有匹配「{query}」的内容（已搜索全部会话正文）",
        "no matches for “{query}” (searched every session transcript)",
    ),
    "cli.search.badQuery": (
        '关键词不能为空：`nini search "部署网关"`',
        'the query must not be empty: `nini search "deploy gateway"`',
    ),
    "cli.search.unauthorized": (
        "服务拒绝了 token（HTTP 401）—— CLI 与 service 必须读同一个 NINI_HOME/工作区",
        "the service rejected the token (HTTP 401) — the CLI and the service must "
        "read the same NINI_HOME/workspace",
    ),
    "cli.search.failed": (
        "搜索失败（HTTP {status}）：{detail}",
        "search failed (HTTP {status}): {detail}",
    ),
    "cli.search.badBody": (
        "服务返回了无法解析的搜索响应（不是 JSON 对象）",
        "the service returned an unparseable search response (not a JSON object)",
    ),
    "cli.search.degraded": (
        "服务端降级：没有全文索引，结果来自有界扫描",
        "degraded: no full-text index; results come from a bounded scan",
    ),
    "cli.search.degradedWhy": (
        "服务端降级：{reason}",
        "degraded: {reason}",
    ),
    "cli.search.restarted": (
        "服务端重启过搜索索引，本次结果可能不完整",
        "the service restarted its search index; these results may be incomplete",
    ),
    "cli.search.restartedWhy": (
        "服务端重置了搜索结果（原因：{reason}），请从第一页重新渲染",
        "the service reset the result set ({reason}); re-render from the first page",
    ),
    "cli.search.more": (
        "还有更多结果：加 --cursor {cursor} 看下一页",
        "more results: pass --cursor {cursor} for the next page",
    ),
    "cli.search.moreNoCursor": (
        "还有更多结果：这台 daemon 不支持翻页，调大 --limit（上限 {max}）",
        "more results: this daemon cannot page; raise --limit (max {max})",
    ),
    "cli.provider.imported": (
        "导入完成（{source}）：{added} 新增 / {updated} 更新 / {skipped} 跳过 · {models} 个模型",
        "Import complete ({source}): {added} new / {updated} updated / "
        "{skipped} skipped · {models} models",
    ),
    "cli.provider.skippedSuffix": ("（跳过）", " (skipped)"),
    "cli.provider.echoNotice": (
        "未配置真实模型，nini 当前使用 echo 演示模型",
        "No real model configured — nini is using the echo demo model",
    ),
    "cli.import.scanTitle": (
        "扫描结果（dry run，未写库）",
        "Scan result (dry run, nothing written)",
    ),
    "cli.import.item": ("项目", "ITEM"),
    "cli.import.count": ("数量", "COUNT"),
    "cli.import.sessions": ("会话", "Sessions"),
    "cli.import.messages": ("消息", "Messages"),
    "cli.import.rundown": ("扫描到的会话（含已导入）", "Sessions scanned (including imported)"),
    "cli.import.existsUpdate": ("已存在（将更新）", "Existing (will update)"),
    "cli.import.newSessions": ("新增会话", "New sessions"),
    "cli.import.updatedSessions": ("更新会话", "Updated sessions"),
    "cli.import.newMessages": ("新增消息", "New messages"),
    "cli.import.newParts": ("新增 part", "New parts"),
    "cli.import.breakdown": ("会话构成", "Session breakdown"),
    "cli.import.breakdownValue": (
        "{subagents} 个子代理 / {roots} 个根",
        "{subagents} subagents / {roots} roots",
    ),
    "cli.import.orphaned": ("孤儿父级（降级 root）", "Orphan parents (degraded to root)"),
    "cli.import.relinkTitle": ("回填子代理关系（relink）", "Relink subagent parents"),
    "cli.import.relinkScanned": ("扫描", "Scanned"),
    "cli.import.relinkBackfilled": ("回填", "Backfilled"),
    "cli.import.relinkRoots": ("已是根", "Already roots"),
    "cli.import.relinkUnmatched": ("未匹配", "Unmatched"),
    "cli.import.relinkUnchanged": ("无需改动", "Unchanged"),
    "cli.import.relinkComplete": (
        "扫描 {scanned} · 回填 {relinked} · 已是根 {roots} · 未匹配 {unmatched}",
        "scanned {scanned} · backfilled {relinked} · already roots {roots} · unmatched {unmatched}",
    ),
    "cli.import.optRelink": (
        "只回填已导入会话的父子关系（不重复插入）。",
        "Only backfill parent links of imported sessions (no re-insert).",
    ),
    "cli.import.skippedSessions": ("跳过会话", "Skipped sessions"),
    "cli.import.elapsed": ("耗时", "Elapsed"),
    "cli.import.noNew": (
        "没有新增：上次导入的内容已经在库里（幂等）。",
        "Nothing new: the previous import is already in the database (idempotent).",
    ),
    "cli.import.complete": (
        "+{sessions} 会话 / ~{updated} 更新 / +{messages} 消息 / +{parts} part，用时 {elapsed}",
        "+{sessions} sessions, ~{updated} updated, +{messages} messages, "
        "+{parts} parts in {elapsed}",
    ),
    "cli.mcp.unsupported": (
        "service 版本不支持 MCP，请升级",
        "this daemon does not support MCP — upgrade it",
    ),
    "cli.import.optDryRun": (
        "只扫描并打印将导入的数量、跳过的 MCP 与待配置模型。",
        "Only scan: print what would be imported, skipped MCPs and models to configure.",
    ),
    "cli.import.optSince": (
        "只导入该日期之后创建的会话。",
        "Only import sessions created after this date.",
    ),
    "cli.import.optSession": (
        "只导入指定会话 id；可重复。",
        "Only import these session ids; repeatable.",
    ),
    "cli.import.optNoConfig": (
        "只导会话，不改动 MCP 连接器与默认模型。",
        "Sessions only: leave MCP connectors and the default model alone.",
    ),
    "cli.import.optJson": (
        "输出结构化 JSON 报告（进度改走 stderr）。",
        "Emit a structured JSON report (progress moves to stderr).",
    ),
    "cli.autoStartOff": (
        "不自动启动 nini-service。",
        "Do not start nini-service automatically.",
    ),
    "cli.import.badDate": (
        "--since 需要 YYYY-MM-DD，收到 {value}",
        "--since expects YYYY-MM-DD, got {value}",
    ),
    "cli.import.moreSessions": (
        "… 另有 {n} 个会话（完整列表见 --json）",
        "… {n} more sessions (see --json for the full list)",
    ),
    "cli.import.moreSkipped": (
        "… 另有 {n} 条（--json 看全部）",
        "… {n} more (see --json for all)",
    ),
    "cli.import.scanElapsed": (
        "扫描用时 {elapsed}",
        "scan elapsed {elapsed}",
    ),
    "cli.import.dryRunNote": (
        "dry run：没有写入任何数据；去掉 --dry-run 才会真正导入。",
        "dry run: nothing was written; drop --dry-run to import for real.",
    ),
    "cli.import.skippedTitle": ("跳过的会话", "Skipped sessions"),
    "cli.import.mcpImported": (
        "{verb} MCP 连接器: {names}",
        "MCP connectors {verb}: {names}",
    ),
    "cli.import.mcpVerbDry": ("将导入", "to import"),
    "cli.import.mcpVerbDone": ("已导入", "imported"),
    "cli.import.mcpSkipped": (
        "跳过的 MCP 连接器（Nini V1 只支持 stdio，需手动配置）: {names}",
        "skipped MCP connectors (Nini V1 only speaks stdio; configure them by hand): {names}",
    ),
    "cli.import.modelSuggestion": ("默认模型建议：{model}", "suggested default model: {model}"),
    "cli.import.keyNotice": (
        "模型 key 不会从 auth.json 迁移，请在 ~/.nini/config.toml 或环境变量里自行配置。",
        "Model keys are not migrated from auth.json; configure them in "
        "~/.nini/config.toml or an environment variable.",
    ),
    # ----------------------------------------------------- language switching
    "cli.help.lang": (
        "本次进程使用指定界面语言（zh / en），不改配置。",
        "Use this interface language for this process (zh / en); the config file stays as it is.",
    ),
    "cli.lang.invalid": (
        "`--lang` 需要 zh 或 en，收到 `{value}`",
        "`--lang` expects zh or en, got `{value}`",
    ),
    "cli.status.language": ("语言", "language"),
    "cli.doctor.language": ("语言", "language"),
    "tui.cmd.new": ("新建会话", "New session"),
    "tui.cmd.sessions": ("切换会话", "Switch session"),
    "tui.cmd.project": ("按项目筛选会话", "Filter sessions by project"),
    "tui.cmd.model": ("查看当前模型", "Model"),
    "tui.cmd.pin": ("置顶 / 取消置顶当前会话", "Pin / unpin this session"),
    "tui.cmd.queue": ("发送队列（插队 / 删除）", "Prompt queue"),
    "tui.cmd.files": ("查看工作区文件", "Files"),
    "tui.cmd.terminal": ("内嵌终端", "Terminal"),
    "tui.cmd.mcp": ("MCP 连接器", "Connectors"),
    "tui.cmd.import": ("导入 opencode 历史", "Import"),
    "tui.cmd.stop": ("停止当前回合", "Stop"),
    "tui.cmd.copy": ("复制选区（无选区则最后一条回复）", "Copy selection / last reply"),
    "tui.cmd.clear": ("清空输入", "Clear"),
    "tui.cmd.help": ("帮助", "Help"),
    "tui.cmd.quit": ("退出", "Quit"),
    "tui.cmd.lang": (
        "切换界面语言（zh / en / auto）",
        "Switch the interface language (zh / en / auto)",
    ),
    "tui.cmd.theme": (
        "切换主题（dark / light / auto）",
        "Switch the theme (dark / light / auto)",
    ),
    "tui.cmd.loop": ("托管模式（目标 + 工具放行）", "Managed loop (goal + tool approvals)"),
    "tui.cmd.compact": (
        "压缩上下文（折叠较早的消息）",
        "Compact context (fold older messages)",
    ),
    "tui.compact.done": (
        "已压缩：折叠 {dropped} 条，摘要 {summary} 字",
        "Compacted: folded {dropped} messages, {summary} chars of summary",
    ),
    "tui.compact.inProgress": ("压缩中…", "Compacting…"),
    "tui.compact.running": (
        "回合进行中，先 /stop 再压缩",
        "A turn is running — /stop it before compacting",
    ),
    "tui.compact.busy": (
        "压缩未进行：回合进行中或另一个压缩还在跑，先 /stop 或稍后再试",
        "Not compacted: a turn or another compaction is running — /stop first or retry shortly",
    ),
    "tui.compact.unsupported": (
        "这个 daemon 不支持上下文压缩",
        "This daemon does not support context compaction",
    ),
    "tui.compact.unsupportedAgent": (
        "该会话的 agent 不支持上下文压缩（ACP 自己管理上下文）",
        "This session's agent does not support compaction (an ACP agent keeps its own context)",
    ),
    "tui.compact.nothing": (
        "没有可压缩的内容（消息太少）",
        "Nothing to compact yet (too few messages)",
    ),
    "tui.compact.usage": (
        "用法：/compact 或 /compact <保留条数 2-40>",
        "Usage: /compact or /compact <keep 2-40>",
    ),
    "tui.compact.needSession": ("先打开一个会话再压缩", "Open a session before compacting"),
    "tui.compact.failed": ("压缩失败：{detail}", "Compaction failed: {detail}"),
    "tui.loop.risk": (
        "托管期间该会话所有工具自动放行、没有确认框，"
        "可能删除工作区外文件、覆盖未提交工作或外发数据。\n"
        "目标：{goal}\n确认请输入 yes（其它任何输入都会取消）。",
        "While the loop runs every tool call in this session is auto-approved with no prompt — "
        "it may delete files outside the workspace, overwrite uncommitted work, or send data out.\n"
        "Goal: {goal}\nType yes to confirm (anything else cancels).",
    ),
    "tui.loop.needSession": ("先打开一个会话再开始托管", "Open a session before starting a loop"),
    "tui.loop.unsupported": (
        "daemon 不支持托管，已按普通消息发送",
        "This daemon has no managed loop; sent as a normal message",
    ),
    "tui.loop.cancelled": ("已取消托管", "Loop cancelled"),
    "tui.loop.started": (
        "托管已开始 · 所有工具自动放行",
        "Loop started · every tool call is auto-approved",
    ),
    "tui.loop.stopConfirm": (
        "停止托管后该会话恢复逐次确认。再次输入 yes 确认。",
        "Stopping restores per-call approvals. Type yes again to confirm.",
    ),
    "tui.loop.stopped": ("托管已停止", "Loop stopped"),
    "tui.loop.paused": (
        "已暂停 · /loop resume 继续 · /loop stop 结束",
        "Paused · /loop resume to continue · /loop stop to end",
    ),
    "tui.loop.resumed": ("已继续", "Resumed"),
    "tui.loop.done": ("已标记完成", "Marked done"),
    "tui.loop.none": ("当前会话没有托管运行", "No loop is running in this session"),
    "tui.loop.failed": ("托管操作失败：{detail}", "Loop action failed: {detail}"),
    "tui.loop.budgetUnsupported": (
        "预算调整暂未开放（当前服务端契约只支持 pause / resume / done）",
        "Budget changes are not exposed yet (the contract supports pause / resume / done)",
    ),
    "tui.loop.usage": (
        "用法：/loop <目标> 起托管 · /loop status|pause|resume|stop|done|audit|budget",
        "Usage: /loop <goal> to start · /loop status|pause|resume|stop|done|audit|budget",
    ),
    "tui.lang.usage": (
        "当前语言：{active}。用法：/lang zh 中文 · /lang en English · /lang auto 跟随环境",
        "Current language: {active}. Usage: /lang zh 中文 · /lang en English · "
        "/lang auto follow the environment",
    ),
    "tui.lang.switched": (
        "已切换为中文，写入 {path}",
        "Switched to English; saved to {path}",
    ),
    "tui.lang.auto": (
        "已恢复跟随环境：{active}",
        "Following the environment again: {active}",
    ),
    "tui.lang.unsaved": (
        "界面已切换，但写入 {path} 失败：{detail}",
        "Interface switched, but saving to {path} failed: {detail}",
    ),
    "tui.lang.invalid": (
        "未知语言 `{value}`：可用 zh / en / auto",
        "Unknown language `{value}`: use zh / en / auto",
    ),
    # --------------------------------------------------------- theme switching
    "tui.theme.usage": (
        "当前主题：{active}（实际 {name}）。用法：/theme dark 深色 · /theme light 浅色 · "
        "/theme auto 跟随终端",
        "Current theme: {active} (painting {name}). Usage: /theme dark · /theme light · "
        "/theme auto follows the terminal",
    ),
    "tui.theme.switched": (
        "已切换为{name}主题，写入 {path}{note}",
        "Switched to the {name} theme; saved to {path}{note}",
    ),
    "tui.theme.auto": (
        "已设为跟随终端，本次生效{name}，写入 {path}{note}",
        "Set to auto — painting {name}; saved to {path}{note}",
    ),
    "tui.theme.unsaved": (
        "界面已切换，但未写入 {path}：{detail}",
        "Theme switched, but not saved to {path}: {detail}",
    ),
    "tui.theme.invalid": (
        "未知主题 `{value}`：可用 dark / light / auto",
        "Unknown theme `{value}`: use dark / light / auto",
    ),
    "tui.theme.envNote": (
        "（注意 NINI_THEME={value}，下次启动仍以它为准）",
        " (heads up: NINI_THEME={value} still wins at the next start)",
    ),
    "tui.theme.mode.dark": ("深色", "dark"),
    "tui.theme.mode.light": ("浅色", "light"),
    "tui.theme.mode.auto": ("跟随终端", "auto"),
    # ------------------------------------------------- TUI: project filter (/project)
    "tui.project.filter": ("项目：{name}", "Project: {name}"),
    "tui.project.all": ("全部", "All"),
    "tui.project.allProjects": ("全部项目", "All projects"),
    "tui.project.title": ("项目 / Projects", "Projects"),
    "tui.project.hint": ("enter 选择 · esc 取消", "enter select · esc cancel"),
    "tui.project.unsupported": (
        "该服务不支持项目筛选",
        "This service does not support project filtering",
    ),
    "tui.project.unknown": ("没有名为 `{value}` 的项目", "No project named `{value}`"),
    "tui.project.gone": (
        "项目已不存在，已退回全部项目",
        "That project no longer exists; showing all projects",
    ),
    "tui.project.switched": ("已筛选项目：{name}", "Filtering by project: {name}"),
    "tui.project.cleared": ("已显示全部项目的会话", "Showing sessions from every project"),
    "tui.project.failed": ("项目列表读取失败：{detail}", "Could not list projects: {detail}"),
    "tui.project.emptyHint": (
        "还没有项目 · 最近使用：{names}",
        "No projects yet · recently used: {names}",
    ),
    "tui.project.emptySessions": (
        "这些项目下还没有会话 · 最近使用：{names}",
        "No sessions in these projects yet · recently used: {names}",
    ),
    "tui.project.emptyNone": (
        "还没有项目：用下方「＋ 新建项目…」或 `nini serve --workspace <dir>` 添加",
        "No projects yet: add one below with 「+ New project…」 or `nini serve --workspace <dir>`",
    ),
    # -------------------------------------- TUI: add a project (/project → ＋)
    "tui.project.add": ("＋ 新建项目…", "+ New project…"),
    "tui.project.addTitle": ("新建项目 / New project", "New project"),
    "tui.project.addPlaceholder": ("/Users/me/code/foo", "/Users/me/code/foo"),
    "tui.project.addHint": (
        "必须是运行 daemon 的机器上已存在的目录 · enter 添加 · esc 取消",
        "An existing directory on the daemon’s machine · enter add · esc cancel",
    ),
    "tui.project.addRequired": ("请输入项目路径", "Enter a project path"),
    "tui.project.addLocalOnly": (
        "远程连接不能添加项目，请在运行 daemon 的机器上操作",
        "A remote connection cannot add a project — do it on the machine running the daemon",
    ),
    "tui.project.addFailed": ("添加项目失败：{detail}", "Could not add the project: {detail}"),
    "tui.project.addUnsupported": ("该服务不支持添加项目", "This service cannot add a project"),
    "tui.project.addNoRow": (
        "项目已登记，但项目列表里没有它",
        "The project was registered but is not in the project list",
    ),
    # --------------------------------------------- TUI help: action groups
    "tui.group.app": ("应用", "App"),
    "tui.group.session": ("会话", "Sessions"),
    "tui.group.model": ("模型与 Agent", "Models & agents"),
    "tui.group.input": ("输入", "Input"),
    "tui.group.view": ("视图", "Views"),
    "tui.group.dialog": ("对话框", "Dialogs"),
    "tui.group.general": ("其他", "Other"),
    # ------------------------------------------- TUI help: action descriptions
    "tui.action.app.exit": ("退出 Nini", "Exit Nini"),
    "tui.action.command.palette.show": ("命令面板", "Command palette"),
    "tui.action.help.show": ("快捷键帮助", "Keyboard shortcuts"),
    "tui.action.session.new": ("新建会话", "New session"),
    "tui.action.session.list": ("会话列表", "Session list"),
    "tui.action.session.sidebar.toggle": ("显示 / 隐藏侧栏", "Toggle the sidebar"),
    "tui.action.session.sidebar.search": ("搜索侧栏会话", "Search sidebar sessions"),
    "tui.action.project.picker": (
        "选择项目 / 切换当前项目",
        "Pick a project / switch the current project",
    ),
    "tui.action.session.pin.toggle": ("置顶 / 取消置顶当前会话", "Pin / unpin the current session"),
    "tui.action.session.interrupt": (
        "中断当前回合 / 关闭弹窗",
        "Interrupt the turn / close a dialog",
    ),
    "tui.action.session.rename": ("重命名当前会话", "Rename the current session"),
    "tui.action.session.delete": ("删除会话（二次确认）", "Delete a session (with confirmation)"),
    "tui.action.session.tab.next": ("下一个会话", "Next session"),
    "tui.action.session.tab.previous": ("上一个会话", "Previous session"),
    "tui.action.model.list": ("模型列表", "Model list"),
    "tui.action.model.cycle_recent": ("循环最近使用的模型", "Cycle recent models"),
    "tui.action.agent.list": ("Agent 列表", "Agent list"),
    "tui.action.agent.cycle": ("切换 Agent", "Cycle the agent"),
    "tui.action.input.submit": ("发送消息", "Send the message"),
    "tui.action.input.submitPriority": (
        "插队发送（忙时排到队首）",
        "Send first in line when busy",
    ),
    "tui.action.input.newline": ("输入换行", "Insert a newline"),
    "tui.action.prompt.clear": ("清空草稿", "Clear the draft"),
    "tui.action.prompt.editor": ("用 $EDITOR 编辑草稿", "Edit the draft in $EDITOR"),
    "tui.action.prompt.history.previous": ("上一条输入历史", "Previous prompt"),
    "tui.action.prompt.history.next": ("下一条输入历史", "Next prompt"),
    "tui.action.prompt.history.search": ("搜索输入历史", "Search prompt history"),
    "tui.action.queue.open": ("打开发送队列", "Open the prompt queue"),
    "tui.action.files.open": ("打开文件列表", "Open the file list"),
    "tui.action.terminal.toggle": ("切换终端面板", "Toggle the terminal panel"),
    "tui.action.import.open": ("导入 opencode 历史", "Import opencode history"),
    "tui.action.diff.open": ("查看改动 diff", "Show the diff"),
    "tui.action.messages.copy": (
        "复制光标所在消息（无光标时复制最后一条回复）",
        "Copy the message under the cursor (else the last reply)",
    ),
    "tui.action.messages.toggle_card": ("展开 / 折叠最近一张卡片", "Toggle the latest card"),
    "tui.action.messages.page_up": ("上翻一页", "Page up"),
    "tui.action.messages.page_down": ("下翻一页", "Page down"),
    "tui.action.messages.half_page_up": ("上翻半页", "Half page up"),
    "tui.action.messages.half_page_down": ("下翻半页", "Half page down"),
    "tui.action.messages.top": ("跳到顶部", "Jump to the top"),
    "tui.action.messages.bottom": ("跳到底部", "Jump to the bottom"),
    "tui.action.dialog.previous": ("上一项", "Previous item"),
    "tui.action.dialog.next": ("下一项", "Next item"),
    "tui.action.dialog.accept": ("选中", "Select"),
    "tui.action.dialog.close": ("关闭", "Close"),
}

# The nine quick-switch rows share one template; expanding them keeps every key
# explicit so the "paired placeholder" coverage test still applies.
for _index in range(1, 10):
    CATALOG[f"tui.action.session.quick_switch.{_index}"] = (
        f"切换到第 {_index} 个会话",
        f"Switch to session {_index}",
    )

#: Event ``code`` values that have published copy; the TUI/CLI show the title
#: instead of the raw code when one matches (the code itself stays in the text).
ERROR_CODES: Final[dict[str, str]] = {
    "unauthorized": "error.unauthorized",
    "connect_failed": "error.connect",
    "relay_offline": "error.relayOffline",
    "invalid_code": "error.invalidCode",
    "invalid_token": "error.invalidToken",
    "rate_limited": "error.rateLimited",
    "max_iterations": "error.maxIterations",
    "context_truncated": "error.contextTruncated",
}

_WARNED: set[str] = set()


def _match(value: str) -> str | None:
    """``zh-CN`` / ``en_US.UTF-8`` / ``C`` → a supported language, or ``None``."""
    lowered = value.strip().lower()
    if not lowered:
        return None
    if lowered.startswith(ZH):
        return ZH
    if lowered.startswith(EN):
        return EN
    return None


def parse_language(value: str | None) -> str | None:
    """``auto`` / ``zh`` / ``en`` (any spelling) → the canonical value, else ``None``.

    ``""`` and ``None`` mean "no opinion" and return ``None`` as well: an absent
    key is not the same thing as an explicit ``auto``.
    """

    if value is None:
        return None
    cleaned = value.strip().lower()
    if not cleaned:
        return None
    if cleaned in ("auto", "system", "env", "environment", "跟随", "自动"):
        return AUTO
    return _match(cleaned)


def detect_language(environ: Mapping[str, str] | None = None) -> str:
    """Resolve the active language from the environment (see the module docstring).

    Environment only: the config file and the runtime override are not consulted
    here — :func:`resolve` layers those on top.
    """

    env = os.environ if environ is None else environ
    override = env.get("NINI_LANG") or ""
    if override.strip():
        matched = _match(override)
        if matched is not None:
            return matched
        warn_once(
            f"NINI_LANG={override!r} 不是 zh/en，回退 {DEFAULT_LANGUAGE} / "
            f"not zh|en, falling back to {DEFAULT_LANGUAGE}",
            key="NINI_LANG",
        )
        return DEFAULT_LANGUAGE
    for variable in ("LC_ALL", "LC_MESSAGES", "LANG"):
        matched = _match(env.get(variable) or "")
        if matched is not None:
            return matched
    return DEFAULT_LANGUAGE


# -- runtime state -----------------------------------------------------------
# Two module-level slots, both written at most once per language change and only
# read by :func:`resolve` — ``t()`` therefore never touches the filesystem.
_runtime_language: str | None = None
"""``/lang zh`` / ``nini --lang en``: wins over everything for this process."""

_runtime_source: str = ""
"""``--lang`` or ``/lang`` — what :func:`resolve` reports as the source."""

_config_language: str | None = None
"""``[appearance] language`` (``zh`` / ``en``); ``None`` for ``auto``."""


@dataclass(frozen=True, slots=True)
class ActiveLanguage:
    """What :func:`resolve` decided, and where it came from."""

    language: str
    source: str

    def __str__(self) -> str:  # pragma: no cover - display helper
        return f"{self.language} ({self.source})"


def set_language(value: str | None, *, source: str = SOURCE_RUNTIME) -> bool:
    """Switch the runtime language (``zh`` / ``en`` / ``auto``); ``False`` if invalid.

    ``auto`` (and ``None`` / an empty string) drops the override, so the next
    :func:`resolve` falls back to ``NINI_LANG`` → config → locale → ``en``.
    """

    global _runtime_language, _runtime_source
    parsed = parse_language(value)
    if parsed is None:
        return False
    if parsed == AUTO:
        clear_language()
        return True
    _runtime_language = parsed
    _runtime_source = source or SOURCE_RUNTIME
    return True


def clear_language() -> None:
    """Forget the runtime override (back to the environment / config order)."""

    global _runtime_language, _runtime_source
    _runtime_language = None
    _runtime_source = ""


def set_config_preference(value: str | None) -> None:
    """Apply ``[appearance] language``; ``auto`` / unknown clears the preference."""

    global _config_language
    parsed = parse_language(value)
    _config_language = parsed if parsed in SUPPORTED else None


def runtime_language() -> str | None:
    """The override in force right now (``None`` when there is none)."""

    return _runtime_language


def _active(environ: Mapping[str, str] | None = None) -> tuple[str, str]:
    """``(language, source)`` — the hot path behind :func:`t` (no dataclass)."""

    if _runtime_language is not None:
        return _runtime_language, _runtime_source or SOURCE_RUNTIME
    env = os.environ if environ is None else environ
    explicit = (env.get("NINI_LANG") or "").strip()
    matched = _match(explicit)
    if matched is not None:
        return matched, "NINI_LANG"
    if explicit:
        # Invalid value: warn exactly as `detect_language` does, then fall through
        # to the config file instead of jumping straight to English.
        warn_once(
            f"NINI_LANG={explicit!r} 不是 zh/en，忽略该变量 / not zh|en, ignoring it",
            key="NINI_LANG",
        )
    if _config_language in SUPPORTED:
        return _config_language, SOURCE_CONFIG
    for variable in ("LC_ALL", "LC_MESSAGES", "LANG"):
        matched = _match(env.get(variable) or "")
        if matched is not None:
            return matched, variable
    return DEFAULT_LANGUAGE, SOURCE_DEFAULT


def resolve(environ: Mapping[str, str] | None = None) -> ActiveLanguage:
    """The language the next :func:`t` call renders, plus where it came from."""

    return ActiveLanguage(*_active(environ))


def language() -> str:
    """The language the next :func:`t` call will render."""

    return _active()[0]


def active_source() -> str:
    """``NINI_LANG`` / ``config`` / ``LC_ALL`` / ``LANG`` / ``default`` / ``--lang`` / ``/lang``."""

    return resolve().source


def describe_active() -> str:
    """``zh (NINI_LANG)`` — the one-line form `nini status` / `/lang` print."""

    return str(resolve())


def warn_once(message: str, *, key: str | None = None) -> None:
    """Warn about a copy problem once per key, so a TUI frame cannot spam."""
    marker = key or message
    if marker in _WARNED:
        return
    _WARNED.add(marker)
    warnings.warn(message, UserWarning, stacklevel=2)


def reset_warnings() -> None:
    """Forget which warnings were already emitted (tests reset between cases)."""
    _WARNED.clear()


def t(key: str, /, **params: object) -> str:
    """Render ``key`` in the active language, interpolating ``params``.

    Missing translations fall back to English (with a warning); a key that is
    absent everywhere renders as the key itself so the gap is visible.
    """
    values = CATALOG.get(key)
    if values is None:
        warn_once(f"i18n: unknown key {key!r}", key=key)
        return key
    zh, en = values
    if language() == ZH:
        if zh:
            text = zh
        else:
            warn_once(f"i18n: key {key!r} has no zh text; using en", key=key)
            text = en
    else:
        text = en or zh
    if not text:
        warn_once(f"i18n: key {key!r} has no text", key=key)
        return key
    if not params:
        return text
    try:
        return text.format(**params)
    except (KeyError, IndexError, ValueError) as exc:
        warn_once(f"i18n: cannot format {key!r} ({exc})", key=key)
        return text


def error_title(code: str | None) -> str | None:
    """Localized title for a protocol error ``code`` (``None`` when unknown)."""
    prefix = ERROR_CODES.get((code or "").strip())
    return t(f"{prefix}.title") if prefix else None


def keys() -> tuple[str, ...]:
    """Every catalog key, sorted — used by the coverage test."""
    return tuple(sorted(CATALOG))


__all__ = [
    "AUTO",
    "CATALOG",
    "DEFAULT_LANGUAGE",
    "EN",
    "ERROR_CODES",
    "LANGUAGES",
    "SOURCE_CONFIG",
    "SOURCE_DEFAULT",
    "SOURCE_FLAG",
    "SOURCE_RUNTIME",
    "SUPPORTED",
    "ZH",
    "ActiveLanguage",
    "active_source",
    "clear_language",
    "describe_active",
    "detect_language",
    "error_title",
    "keys",
    "language",
    "parse_language",
    "resolve",
    "reset_warnings",
    "runtime_language",
    "set_config_preference",
    "set_language",
    "t",
    "warn_once",
]
