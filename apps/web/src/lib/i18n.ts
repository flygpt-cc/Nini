/**
 * Console copy (i18n) — every user-visible string goes through `t()`.
 *
 * Chinese is the default; `navigator.language` starting with `en` switches to English.
 * `?lang=en|zh` and `localStorage["nini.web.lang"]` override it (screenshots, manual
 * switch). Node tests import this file directly (type stripping), so it stays
 * dependency-free.
 *
 * Keys and both languages are copied 1:1 from `docs/brand/COPY.md`; the
 * `Extra` keys at the end cover chrome the copy table does not name yet (field
 * labels, panel hints, status words). Never rename a key — edit the values.
 */

export type Lang = 'zh' | 'en';

interface Entry {
  zh: string;
  en: string;
}

/** Stable key → { zh, en }. */
export const MESSAGES: Record<string, Entry> = {
  'action.send': {
    zh: '发送',
    en: 'Send',
  },
  'action.stop': {
    zh: '停止',
    en: 'Stop',
  },
  'action.abortTurn': {
    zh: '中止',
    en: 'Abort',
  },
  'action.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'action.reconnect': {
    zh: '重新连接',
    en: 'Reconnect',
  },
  'action.disconnect': {
    zh: '断开连接',
    en: 'Disconnect',
  },
  'action.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'action.confirm': {
    zh: '确认',
    en: 'Confirm',
  },
  'action.close': {
    zh: '关闭',
    en: 'Close',
  },
  'action.create': {
    zh: '创建',
    en: 'Create',
  },
  'action.newSession': {
    zh: '新建会话',
    en: 'New session',
  },
  'action.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'action.save': {
    zh: '保存',
    en: 'Save',
  },
  'action.dismiss': {
    zh: '知道了',
    en: 'Got it',
  },
  'action.copy': {
    zh: '复制',
    en: 'Copy',
  },
  'action.import': {
    zh: '导入',
    en: 'Import',
  },
  'action.scan': {
    zh: '扫描',
    en: 'Scan',
  },
  'action.pair': {
    zh: '配对',
    en: 'Pair',
  },
  'action.openSettings': {
    zh: '打开系统设置',
    en: 'Open System Settings',
  },
  'action.learnMore': {
    zh: '查看文档',
    en: 'Read the docs',
  },
  'empty.sessions.title': {
    zh: '暂无会话',
    en: 'No sessions yet',
  },
  'empty.sessions.body': {
    zh: '新建一个会话开始对话。',
    en: 'Create a session to start.',
  },
  'empty.chat.title': {
    zh: '还没有选中的会话',
    en: 'No session selected',
  },
  'empty.chat.body': {
    zh: '在左侧新建一个会话开始对话。',
    en: 'Create one in the sidebar to start.',
  },
  'chat.loadOlder': {
    zh: '加载更早的消息',
    en: 'Load earlier messages',
  },
  'chat.loading': {
    zh: '正在加载这段会话…',
    en: 'Loading this conversation…',
  },
  // T696（§7.2）：首帧收口 —— 超时未落地 / 读失败 只留一行文案 + 重试，
  // 不再继续画骨架条。文案分开给，重试按钮单独一个字。
  'chat.firstFrame.stalled': {
    zh: '这段会话还没读到',
    en: 'Not loaded yet',
  },
  'chat.firstFrame.failed': {
    zh: '加载失败',
    en: 'Load failed',
  },
  'chat.firstFrame.retry': {
    zh: '重试',
    en: 'Retry',
  },
  // T656: 离线且本地没缓存这段会话 —— 明确文案，不是骨架转圈到永远。
  'chat.offline.unsynced': {
    zh: '离线：本地没有这段会话的缓存',
    en: 'Offline: this conversation is not cached locally',
  },
  // T730 / ADR `20261212-t694` §8.1：本地副本（`local_state: 'replicas'`）。
  // 「可能不是最新」必须说出来 —— 权威方（agent / 服务端）已经不再列这一行，
  // 本机留的只是上一次看到的样子。`truncated` 是正交事实，只在副本上追加。
  'chat.replica.banner': {
    zh: '这是本机副本，可能不是最新',
    en: 'Local copy — it may not be the latest',
  },
  'chat.replica.truncated': {
    zh: '更早的历史本机取不到',
    en: 'Earlier history is not on this device',
  },
  // T730：`session_missing` / 404 不再甩 HTTP 文案（与 T703 的错误族同一思路）。
  'chat.sessionMissing.title': {
    zh: '这个会话已经不在了',
    en: 'This session is gone',
  },
  'chat.sessionMissing.body': {
    zh: '服务端和该 Agent 都不再持有它（可能已在别处删除）；本机只保留了上次同步的副本，仍可阅读。',
    en: 'Neither the service nor that agent holds it any more (it may have been deleted elsewhere). Only the copy synced to this device is left, and it is still readable.',
  },
  'empty.messages': {
    zh: '还没有消息，发一条试试。',
    en: 'No messages yet — send one.',
  },
  'empty.files.title': {
    zh: '工作区为空',
    en: 'This workspace is empty',
  },
  'empty.files.body': {
    zh: '让 agent 读一个文件，或把文件放进工作区。',
    en: 'Ask the agent to read a file, or add files to the workspace.',
  },
  'empty.models.title': {
    zh: '还没有可选的模型',
    en: 'No models configured',
  },
  'empty.models.body': {
    zh: '运行 `nini provider import opencode` 导入，或编辑 `~/.nini/providers.json`。',
    en: 'Run `nini provider import opencode`, or edit `~/.nini/providers.json`.',
  },
  'empty.models.search': {
    zh: '没有匹配「{query}」的模型。',
    en: 'No model matches “{query}”.',
  },
  'empty.connectors.title': {
    zh: '还没有连接器',
    en: 'No connectors yet',
  },
  'empty.connectors.body': {
    zh: '用下方模板或「添加」写入 `mcp.json`。',
    en: 'Use a template below, or “Add” to write into `mcp.json`.',
  },
  'empty.connectors.tools': {
    zh: '该连接器没有暴露工具。',
    en: 'This connector exposes no tools.',
  },
  'empty.history.loading': {
    zh: '载入更早的消息…',
    en: 'Loading earlier messages…',
  },
  'empty.mobile.sessions': {
    zh: '还没有会话。点右上角「+ 新建」创建一个。',
    en: 'No sessions yet. Tap “+ New” in the top right.',
  },
  'empty.mobile.files': {
    zh: '目录为空',
    en: 'This folder is empty',
  },
  'approval.eyebrow': {
    zh: '需要你的批准 · 本回合第 {n} 个审批',
    en: 'Approval needed · request {n} this turn',
  },
  'approval.titleFallback': {
    zh: '该操作需要你的确认',
    en: 'This action needs your approval',
  },
  'approval.meta.session': {
    zh: '会话 {session}',
    en: 'Session {session}',
  },
  'approval.params': {
    zh: '参数',
    en: 'Arguments',
  },
  'approval.params.empty': {
    zh: '（无参数）',
    en: '(no arguments)',
  },
  'approval.scope.once.label': {
    zh: '允许',
    en: 'Allow',
  },
  'approval.scope.once.sub': {
    zh: '只批这一次',
    en: 'This call only',
  },
  'approval.deny.label': {
    zh: '拒绝',
    en: 'Deny',
  },
  'approval.scope.turn.label': {
    zh: '本轮都允许',
    en: 'Allow this turn',
  },
  'approval.scope.turn.sub': {
    zh: '本回合后续 {tool} 不再询问',
    en: 'No more {tool} prompts this turn',
  },
  'approval.scope.turnAll.label': {
    zh: '本轮全部允许',
    en: 'Allow everything this turn',
  },
  'approval.scope.turnAll.sub': {
    zh: '本回合所有工具都不再询问',
    en: 'No tool prompts for the rest of this turn',
  },
  'approval.scope.session.label': {
    zh: '本会话都允许',
    en: 'Allow this session',
  },
  'approval.scope.session.sub': {
    zh: '本会话内 {tool} 都不再询问',
    en: 'No more {tool} prompts in this session',
  },
  'approval.more': {
    zh: '更多授权',
    en: 'More options',
  },
  'approval.hint': {
    zh: '「本轮」到本回合结束；选更长的授权后，同类请求不再弹窗，只在消息流里留一行记录。',
    en: '“This turn” ends when the turn ends. Longer grants stop the prompts and leave a single line in the transcript.',
  },
  'approval.misclick': {
    zh: '选错范围？「本轮」在本回合结束时失效；「本会话」持续到会话删除或 service 重启。当前没有单独的撤销入口。',
    en: 'Picked the wrong scope? “This turn” expires when the turn ends; “this session” lasts until the session is deleted or the daemon restarts. There is no separate revoke control yet.',
  },
  'approval.reopen': {
    zh: '审批 · {n}',
    en: 'Approval · {n}',
  },
  'approval.submitted': {
    zh: '已提交，等待 service 确认…',
    en: 'Sent — waiting for the daemon…',
  },
  'approval.policyNotice': {
    zh: '已按本轮授权放行 {tool}',
    en: "Allowed {tool} under this turn's grant",
  },
  'approval.policyNotice.session': {
    zh: '已按本会话授权放行 {tool}',
    en: "Allowed {tool} under this session's grant",
  },
  'approval.policyAuto': {
    zh: '已按「{scope}」授权自动放行 {tool} ×{count}',
    en: 'Auto-allowed {tool} ×{count} ({scope})',
  },
  /* 2026-12-25: the gutter left of the 880px column is only ~87px wide at a
     1360 window — the full sentence wraps to four lines there, so the row
     shows this short form instead (the full text stays in its `title`). */
  'approval.policyShort': {
    zh: '{tool} ×{count}',
    en: '{tool} ×{count}',
  },
  'approval.scopeName.turn': {
    zh: '本回合',
    en: 'this turn',
  },
  'approval.scopeName.session': {
    zh: '本会话',
    en: 'this session',
  },
  'approval.scopeName.all': {
    zh: '本轮全部',
    en: 'all tools this turn',
  },
  'approval.scopeName.once': {
    zh: '单次',
    en: 'single approval',
  },
  'approval.policyMore': {
    zh: '… +{n} 类工具',
    en: '… +{n} tool kinds',
  },
  'approval.policyMoreShort': {
    zh: '+{n} 类',
    en: '+{n} kinds',
  },
  'approval.policyRecent': {
    zh: '最近 {n} 次',
    en: 'Last {n} approvals',
  },
  'approval.by': {
    zh: '由 {by} 批准',
    en: 'Approved by {by}',
  },
  'approval.timeout': {
    zh: '系统超时拒绝',
    en: 'Timed out and denied by the system',
  },
  'approval.denyHint': {
    zh: '拒绝只影响这一次请求；agent 会收到拒绝结果。',
    en: 'Denying affects this request only; the agent receives the denial.',
  },
  'approval.closeHint': {
    zh: '关闭不会替你决定；请求仍在等待。',
    en: 'Closing does not decide; the request is still waiting.',
  },
  /* ── 决策卡（`question` 工具）。契约 §7：内联卡片 + 「N 个问题待回答」重开入口。 */
  'question.aria': {
    zh: '待回答的问题',
    en: 'Questions waiting for you',
  },
  'question.eyebrow': {
    zh: '需要你的选择',
    en: 'Your call',
  },
  'question.queue': {
    zh: '第 {index}/{total} 个问题',
    en: 'Question {index} of {total}',
  },
  'question.multiple': {
    zh: '可多选',
    en: 'Select any',
  },
  'question.own.add': {
    zh: '自己输入',
    en: 'Type my own',
  },
  'question.own.placeholder': {
    zh: '直接写答案，Enter 提交，Shift+Enter 换行',
    en: 'Type an answer — Enter submits, Shift+Enter adds a line',
  },
  'question.own.value': {
    zh: '自己输入',
    en: 'Your answer',
  },
  'question.confirm': {
    zh: '确认',
    en: 'Confirm',
  },
  'question.submitAll': {
    zh: '提交全部',
    en: 'Submit all',
  },
  'question.submitting': {
    zh: '提交中…',
    en: 'Submitting…',
  },
  'question.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'question.unanswered': {
    zh: '未回答',
    en: 'Unanswered',
  },
  'question.answered': {
    zh: '已回答',
    en: 'Answered',
  },
  'question.answeredBy': {
    zh: '已在其它设备回答（{by}）',
    en: 'Answered on another device ({by})',
  },
  'question.expired': {
    zh: '已过期',
    en: 'Expired',
  },
  'question.reason.aborted': {
    zh: '回合已中止，没有人回答',
    en: 'The turn was aborted before anyone answered',
  },
  'question.reason.loop': {
    zh: '无人值守循环里跳过',
    en: 'Skipped in an unattended loop',
  },
  'question.reason.noChannel': {
    zh: '没有人可以回答（子代理 / 无人值守）',
    en: 'No one could answer (subagent / unattended)',
  },
  'question.reason.restart': {
    zh: '服务重启，这张卡已过期',
    en: 'The daemon restarted; this card expired',
  },
  'question.reason.timeout': {
    zh: '超过等待时间，自动跳过',
    en: 'Timed out and skipped automatically',
  },
  'question.by.cli': {
    zh: 'CLI',
    en: 'CLI',
  },
  'question.by.web': {
    zh: '网页',
    en: 'web',
  },
  'question.by.mobile': {
    zh: '手机',
    en: 'phone',
  },
  'question.by.system': {
    zh: '系统',
    en: 'system',
  },
  'question.reopen': {
    zh: '{n} 个问题待回答',
    en: '{n} question(s) waiting',
  },
  'question.reopen.hint': {
    zh: '点这里回到卡片',
    en: 'Jump back to the card',
  },
  'question.collapsed': {
    zh: '已收起 · 点此展开',
    en: 'Collapsed · click to expand',
  },
  'question.error.unknown': {
    zh: '这个问题已经不在等待了（可能已过期或被处理）。可以重试。',
    en: 'This question is no longer pending (expired or already handled). You can retry.',
  },
  'question.error.badAnswers': {
    zh: '答案格式不被接受，请重新选择后重试。',
    en: 'The answers were rejected; pick again and retry.',
  },
  'question.error.network': {
    zh: '提交失败：连不上服务（{message}）。选择已保留，可以重试。',
    en: 'Submit failed: the daemon is unreachable ({message}). Your choices are kept — retry.',
  },
  'question.error.other': {
    zh: '提交失败：{message}。选择已保留，可以重试。',
    en: 'Submit failed: {message}. Your choices are kept — retry.',
  },
  'question.hint': {
    zh: '数字键 1–9 选择，Esc 收起（不会提交）',
    en: 'Number keys 1–9 pick, Esc collapses (never submits)',
  },
  'error.unauthorized.title': {
    zh: '连接被拒绝',
    en: 'Connection refused',
  },
  'error.unauthorized.body': {
    zh: 'Token 无效或已被轮换。在 service 机器上运行 `nini token` 查看当前 token。',
    en: 'The token is invalid or was rotated. Run `nini token` on the daemon machine to read the current one.',
  },
  'error.connect.title': {
    zh: '连接失败',
    en: 'Connection failed',
  },
  'error.connect.body': {
    zh: '检查 service 地址、端口和 token；本机可先运行 `nini status`。',
    en: 'Check the address, port and token; on the same machine, run `nini status` first.',
  },
  'error.relayOffline.title': {
    zh: '中继离线',
    en: 'Relay offline',
  },
  'error.relayOffline.body': {
    zh: '中继没有路由到这台机器。确认 daemon 已连上中继，或在本页填写自托管中继地址。',
    en: 'The relay has no route to this machine. Check that the daemon is connected to the relay, or enter a self-hosted relay URL on this page.',
  },
  'error.invalidCode.title': {
    zh: '配对码无效',
    en: 'Invalid pairing code',
  },
  'error.invalidCode.body': {
    zh: '配对码是 10 位（形如 `XXXXX-XXXXX`），默认 300 s 有效。运行 `nini pair` 重新取码。',
    en: 'Codes are 10 characters (for example `XXXXX-XXXXX`) and valid for 300 s by default. Run `nini pair` again.',
  },
  'error.invalidToken.title': {
    zh: '重连凭据失效',
    en: 'Reconnect token expired',
  },
  'error.invalidToken.body': {
    zh: '重连令牌过期，或机器已轮换 key。请用配对码重新配对。',
    en: 'The client token expired, or the machine key rotated. Pair again with a code.',
  },
  'error.rateLimited.title': {
    zh: '请求过多',
    en: 'Too many requests',
  },
  'error.rateLimited.body': {
    zh: 'relay 每分钟连接次数超限，请稍后再试。',
    en: "The relay's per-minute connection limit was hit. Try again shortly.",
  },
  'error.maxIterations.title': {
    zh: '工具轮次用尽',
    en: 'Tool rounds exhausted',
  },
  'error.maxIterations.body': {
    zh: '本回合已跑满 {n} 个工具轮次。继续发送一条消息即可续跑。',
    en: 'This turn used all {n} tool rounds. Send another message to continue.',
  },
  'error.contextTruncated.title': {
    zh: '上下文已截断',
    en: 'Context truncated',
  },
  'error.contextTruncated.body': {
    zh: '只发送了最近的对话窗口；更早的内容没有发给模型。',
    en: 'Only the recent context window was sent; earlier content was not given to the model.',
  },
  'error.fileTooLarge.title': {
    zh: '文件太大',
    en: 'File too large',
  },
  'error.fileTooLarge.body': {
    zh: '超过 2 MiB 的文件不在浏览器里渲染，请用 CLI 或桌面端打开。',
    en: 'Files over 2 MiB are not rendered in the browser. Open them with the CLI or desktop app.',
  },
  'error.conflict.title': {
    zh: '文件已被修改',
    en: 'File changed',
  },
  'error.conflict.body': {
    zh: '保存前文件在别处被改过。重新加载后再保存。',
    en: 'The file changed elsewhere before saving. Reload, then save.',
  },
  'error.sessionBusy.title': {
    zh: '上一回合仍在运行',
    en: 'A turn is still running',
  },
  'error.sessionBusy.body': {
    zh: '已运行 {seconds} 秒，可等待或中止。',
    en: 'It has been running for {seconds}s. Wait for it, or abort and resend.',
  },
  'error.sessionBusy.message': {
    zh: '上一回合仍在运行（已 {seconds} 秒），可等待或中止。',
    en: 'The previous turn has been running for {seconds}s. Wait for it, or abort and resend.',
  },
  'error.providerModel': {
    zh: '{provider} · {model}',
    en: '{provider} · {model}',
  },
  'error.imageUnsupported.title': {
    zh: '当前模型不支持图片',
    en: 'The model does not take images',
  },
  'error.imageUnsupported.body': {
    zh: '当前模型不支持图片输入。请切换到视觉模型（如 GLM-4.6V、Qwen-VL、GPT-4o、Claude、Gemini），或移除图片后重发。',
    en: 'This model does not accept image input. Switch to a vision model (GLM-4.6V, Qwen-VL, GPT-4o, Claude, Gemini) or remove the image and resend.',
  },
  'error.rpcDisconnected.title': {
    zh: '连接中断',
    en: 'Connection dropped',
  },
  'error.rpcDisconnected.body': {
    zh: '中继连接断开，未完成的请求已取消。重连后可以重试。',
    en: 'The relay link dropped and pending requests were cancelled. Retry after reconnecting.',
  },
  'error.e2eFailed.title': {
    zh: '加密握手失败',
    en: 'Encryption handshake failed',
  },
  'error.e2eFailed.body': {
    zh: '配对码不匹配或密文被篡改。请重新配对。',
    en: 'The code did not match or the ciphertext was tampered with. Pair again.',
  },
  'error.permissionDenied.title': {
    zh: '缺少系统权限',
    en: 'Missing system permission',
  },
  'error.permissionDenied.body': {
    zh: 'computer-use 需要「辅助功能」或「屏幕录制」权限。在系统设置里授权后重启宿主 App。',
    en: 'computer-use needs Accessibility or Screen Recording. Grant it in System Settings, then restart the host app.',
  },
  // T1217 — contract §43 capability refusals (`agent_tools_denied` and any
  // future 403 that names a `capability`): say *which* permission is missing
  // instead of folding it into a generic error.
  'error.agentToolsDenied.title': {
    zh: '这台机器没有允许你驱动会执行工具的会话',
    en: 'This machine does not let you drive a session that runs host tools',
  },
  'error.agentToolsDenied.body': {
    zh: '请主机在访客权限里开启 {capability}',
    en: 'Ask the host to enable {capability} in guest permissions',
  },
  'error.capabilityDenied.title': {
    zh: '缺少权限：{capability}',
    en: 'Missing permission: {capability}',
  },
  // B covers every capability bit (including `host_only` / `ask` reasons), so
  // the follow-up must not tell the guest to flip a guest switch that may not
  // exist — name the permission, ask for the host's authorization.
  'error.capabilityDenied.body': {
    zh: '这个操作需要主机的授权',
    en: "This action needs the host's permission",
  },
  // T1226 — server error codes the console names directly (one table in
  // `lib/errorCopy.ts`): never 「未知错误」 / a raw `（HTTP 503）` for these.
  'error.storeBusy.title': {
    zh: '存储正忙',
    en: 'The store is busy',
  },
  'error.storeBusy.body': {
    zh: '本次请求没有写入，请稍后重试。',
    en: 'Nothing was written; try the request again shortly.',
  },
  // T1147 — shared store_busy retry notice (web + mobile use the same keys).
  'storeBusy.retrying': {
    zh: '正在重试（第 {n} 次）',
    en: 'Retrying (attempt {n})',
  },
  'storeBusy.wait': {
    zh: '稍等 {seconds} 秒',
    en: 'Try again in {seconds}s',
  },
  'error.hostOnlyApproval.title': {
    zh: '只有主机能批准这个操作',
    en: 'Only the host can approve this action',
  },
  'error.hostOnlyApproval.body': {
    zh: '访客不能处理主机专属的审批。',
    en: 'A guest cannot decide a host-only approval.',
  },
  'error.nameTaken.title': {
    zh: '名字已被占用',
    en: 'Name already taken',
  },
  'error.nameTaken.body': {
    zh: '另一个访客已经用了这个名字，请换一个名字。',
    en: 'Another guest already uses that name; choose a different one.',
  },
  'error.codeTaken.title': {
    zh: '配对码已被占用',
    en: 'Pairing code already taken',
  },
  'error.codeTaken.body': {
    zh: '这张配对码已经属于另一个访客，请重新生成。',
    en: 'That pairing code already belongs to another guest; create a new code.',
  },
  'error.importBusy.title': {
    zh: '导入正在进行',
    en: 'Import already running',
  },
  'error.importBusy.body': {
    zh: '另一个 opencode 导入还没有结束，请等它完成后再试。',
    en: 'Another opencode import is still running; wait for it to finish.',
  },
  'error.importFailed.title': {
    zh: '导入失败',
    en: 'Import failed',
  },
  'error.importFailed.body': {
    zh: '导入没有完成，请查看服务日志后重试。',
    en: 'The import did not finish; check the service log and try again.',
  },
  'error.mediaTokenInvalid.title': {
    zh: '媒体授权已失效',
    en: 'Media token is invalid',
  },
  'error.mediaTokenInvalid.body': {
    zh: '请重新授权后再查看这个文件。',
    en: 'Re-authorize to view this file.',
  },
  'error.restartHelperFailed.title': {
    zh: '重启助手启动失败',
    en: 'Restart helper failed',
  },
  'error.restartHelperFailed.body': {
    zh: '没能在主机上启动重启助手，请手动重启服务。',
    en: 'The restart helper could not start; restart the service on the host manually.',
  },
  'error.approvalPending.title': {
    zh: '已发送给主机审批（等待批准）',
    en: 'Sent to the host for approval (waiting)',
  },
  'error.approvalPending.body': {
    zh: '需要主机批准 {capability}（审批号 {approvalId}）',
    en: 'The host needs to approve {capability} (request {approvalId})',
  },
  'error.unsupportedService.title': {
    zh: 'service 版本过旧',
    en: 'Daemon too old',
  },
  'error.unsupportedService.body': {
    zh: '这个功能需要更新的 nini-service。升级后重试。',
    en: 'This feature needs a newer nini-service. Upgrade it and retry.',
  },
  'onboard.firstRun.title': {
    zh: '先连上一台机器',
    en: 'Connect a machine first',
  },
  'onboard.firstRun.body': {
    zh: 'Nini 不托管你的会话；它连接你机器上的 `nini-service`。',
    en: 'Nini does not host your sessions; it connects to `nini-service` on your machine.',
  },
  'onboard.direct.title': {
    zh: '直连（本机 / 同网段 / VPN）',
    en: 'Direct (local / LAN / VPN)',
  },
  'onboard.direct.body': {
    zh: '填 service 地址和 `~/.nini/token` 的内容。',
    en: 'Enter the daemon URL and the contents of `~/.nini/token`.',
  },
  'onboard.relay.title': {
    zh: '中继（NAT 后也能连）',
    en: 'Relay (works behind NAT)',
  },
  'onboard.relay.step1': {
    zh: '在 service 机器运行 `nini pair`，得到 10 位配对码。',
    en: 'Run `nini pair` on the daemon machine to get a 10-character code.',
  },
  'onboard.relay.step2': {
    zh: '填 relay 地址和配对码；默认 300 s 内有效。',
    en: 'Enter the relay URL and the code; it is valid for 300 s by default.',
  },
  'onboard.relay.step3': {
    zh: '连上后客户端会保存重连凭据，断线自动续传。',
    en: 'After connecting, the client keeps a reconnect token and resumes automatically.',
  },
  'onboard.noModel.title': {
    zh: '还没有真实模型',
    en: 'No real model yet',
  },
  'onboard.noModel.body': {
    zh: '当前是 echo 演示，不会真正推理。导入 provider 或填 `~/.nini/providers.json`。',
    en: 'This is the echo demo; it does not reason. Import a provider or edit `~/.nini/providers.json`.',
  },
  'onboard.import.title': {
    zh: '从 opencode 导入',
    en: 'Import from opencode',
  },
  'onboard.import.body': {
    zh: '会话、MCP 连接器与默认模型可以一起导入；重复导入不会产生重复数据。',
    en: 'Sessions, MCP connectors and the default model can be imported together; re-importing creates no duplicates.',
  },
  'onboard.import.keys': {
    zh: '密钥不会导入。导入后请自己配置 key。',
    en: 'Keys are not imported. Configure them yourself after importing.',
  },
  'onboard.tui.title': {
    zh: '在终端里工作',
    en: 'Work in the terminal',
  },
  'onboard.tui.body': {
    zh: '直接运行 `nini` 打开 TUI；键位与 opencode 对齐，可在 `~/.nini/config.toml` 改。',
    en: 'Run `nini` to open the TUI. Keys follow opencode and can be changed in `~/.nini/config.toml`.',
  },
  'onboard.mock.hint': {
    zh: '演示模式提供假会话、流式回复、工具卡片、权限弹窗、文件与 diff；不连接真实 service。',
    en: 'Demo mode provides fake sessions, streaming, tool cards, approvals and files; it does not connect to a real daemon.',
  },
  'onboard.mobile.demo': {
    zh: '离线演示只用于商店审核与体验，不会连接你的机器。',
    en: 'The offline demo is for store review and trials; it does not connect to your machine.',
  },
  'notify.permission.title': {
    zh: 'Nini 需要你审批',
    en: 'Nini needs your approval',
  },
  'notify.permission.body': {
    zh: '{tool} 正在等待你的决定。',
    en: '{tool} is waiting for your decision.',
  },
  'notify.permission.multi': {
    zh: '{count} 个操作在等你审批',
    en: '{count} actions are waiting for your approval',
  },
  'notify.turn.title': {
    zh: '回合完成',
    en: 'Turn complete',
  },
  'notify.turn.body': {
    zh: 'Nini 已完成一个回合，点击回到控制台。',
    en: 'Nini finished a turn. Click to return to the console.',
  },
  'notify.background.title': {
    zh: '后台已暂停',
    en: 'Paused in background',
  },
  'notify.background.body': {
    zh: '为省电，App 在后台断开事件流；回到前台会从上次 `seq` 续传。',
    en: 'To save power, the app drops the event stream in the background and resumes from the last `seq` when you return.',
  },
  'status.connection.idle': {
    zh: '未连接',
    en: 'Not connected',
  },
  'status.connection.connecting': {
    zh: '连接中',
    en: 'Connecting',
  },
  'status.connection.connected': {
    zh: '已连接',
    en: 'Connected',
  },
  'status.connection.reconnecting': {
    zh: '重连中',
    en: 'Reconnecting',
  },
  'status.connection.disconnected': {
    zh: '已断开',
    en: 'Disconnected',
  },
  'status.connection.error': {
    zh: '连接失败',
    en: 'Connection failed',
  },
  /* 2026-12-07 第四版：回合只有两个粗粒度「进行中」状态，互斥。
     streaming = 本会话还有消息在吐 token；running = 会话在跑但没有 token 流
     （工具 / 等子代理）。不要在这里再加「第 N 步 / 工具中 / 等待中」这类细分。 */
  'chat.status.streaming': {
    zh: '模型输出中',
    en: 'Model streaming',
  },
  'chat.status.running': {
    zh: '回合进行中',
    en: 'Turn in progress',
  },
  'status.session.idle': {
    zh: '空闲',
    en: 'Idle',
  },
  'status.session.running': {
    zh: '运行中',
    en: 'Running',
  },
  'status.session.error': {
    zh: '错误',
    en: 'Error',
  },
  'status.needsApproval': {
    zh: '等待审批',
    en: 'Needs approval',
  },
  'status.modelEcho': {
    zh: '演示模型（无真实推理）',
    en: 'Demo model (no real inference)',
  },
  'status.relayBadge': {
    zh: '中继 · {machine}',
    en: 'Relay · {machine}',
  },
  'status.transport.direct': {
    zh: '直连 · HTTP',
    en: 'Direct · HTTP',
  },
  'status.transport.relay': {
    zh: '中继 · WS RPC',
    en: 'Relay · WS RPC',
  },
  'status.reconnectBanner': {
    zh: '连接中断，正在重连…',
    en: 'Connection lost. Reconnecting…',
  },
  'status.offlineComposer': {
    zh: '连接已断开，恢复后再发送',
    en: 'Disconnected. Reconnect to send.',
  },
  'status.offlineReadOnly': {
    zh: '离线只读模式，重试连接后可发送',
    en: 'Offline read-only. Retry the connection to send.',
  },
  'files.title': {
    zh: '文件',
    en: 'Files',
  },
  'files.previewHint': {
    zh: '点击文件打开只读预览；编辑页支持 hash 校验保存，并可对照「未保存改动」与「工作区 diff」。',
    en: 'Click a file for a read-only preview; the editor saves with a hash check and compares unsaved changes against the workspace diff.',
  },
  'files.saveConflict': {
    zh: '文件已在别处修改，未保存。',
    en: 'The file changed elsewhere; nothing was saved.',
  },
  'files.saved': {
    zh: '已保存',
    en: 'Saved',
  },
  'files.up': {
    zh: '上一级',
    en: 'Parent folder',
  },
  'files.location': {
    zh: '当前目录',
    en: 'Current folder',
  },
  'terminal.title': {
    zh: '终端',
    en: 'Terminal',
  },
  'terminal.cwd': {
    zh: '工作目录',
    en: 'Working dir',
  },
  'terminal.closed': {
    zh: '终端已关闭（退出码 {code}）',
    en: 'Terminal closed (exit {code})',
  },
  'terminal.limit': {
    zh: '最多同时开 4 个终端。',
    en: 'Up to 4 terminals per connection.',
  },
  'terminal.unavailable': {
    zh: '终端连接已断开，请重新打开。',
    en: 'The terminal disconnected. Reopen the panel.',
  },
  'import.scan.title': {
    zh: '扫描 opencode 库',
    en: 'Scan the opencode database',
  },
  'import.scan.body': {
    zh: '只读打开 `~/.local/share/opencode/opencode.db`，不复制、不修改。',
    en: 'Opens `~/.local/share/opencode/opencode.db` read-only; nothing is copied or modified.',
  },
  'import.select.title': {
    zh: '勾选要导入的会话',
    en: 'Choose sessions to import',
  },
  'import.progress': {
    zh: '已处理 {sessions} 个会话 · {messages} 条消息',
    en: '{sessions} sessions · {messages} messages processed',
  },
  'import.done.title': {
    zh: '导入完成',
    en: 'Import complete',
  },
  'import.done.idempotent': {
    zh: '没有新增数据：上次导入的内容已经在库里。',
    en: 'Nothing new: the previous import is already in the database.',
  },
  'import.error.unsupported': {
    zh: 'service 版本不支持导入，请升级。',
    en: 'This daemon version does not support import. Upgrade it.',
  },
  'tui.help.title': {
    zh: '快捷键',
    en: 'Shortcuts',
  },
  'tui.commandPalette': {
    zh: '命令面板',
    en: 'Command palette',
  },
  'tui.empty.transcript': {
    zh: '还没有消息，输入后回车发送。',
    en: 'No messages yet. Type and press Enter.',
  },
  'tui.status.disconnected': {
    zh: '未连接 service（运行 `nini serve`）',
    en: 'Not connected to the daemon (run `nini serve`)',
  },
  'tui.approval.hint': {
    zh: '`y` 允许 · `a` 本会话允许 · `n` 拒绝',
    en: '`y` allow · `a` allow this session · `n` deny',
  },
  'tui.stub.diff': {
    zh: 'diff 视图尚未实现，请用 Web 或桌面端。',
    en: 'The diff view is not implemented here. Use the web or desktop console.',
  },
  'tui.stub.terminal': {
    zh: '内嵌终端尚未实现，请用 Web 或桌面端。',
    en: 'The embedded terminal is not implemented here. Use the web or desktop console.',
  },
  'queue.title': {
    zh: '队列 {n}',
    en: 'Queue {n}',
  },
  'queue.atHead': {
    zh: '已在队首',
    en: 'Already first',
  },
  'queue.promoted': {
    zh: '已插队到队首',
    en: 'Moved to the front',
  },
  'queue.promote': {
    zh: '↑ 插队',
    en: '↑ Jump',
  },
  'queue.remove': {
    zh: '× 删除',
    en: '× Delete',
  },
  'queue.removeAria': {
    zh: '从队列删除：{text}',
    en: 'Remove from queue: {text}',
  },
  'queue.full': {
    zh: '队列已满（{n} 条）',
    en: 'The queue is full ({n})',
  },
  // 排队策略收口到服务端后：客户端按 Enter / 点发送都用 `delivery:"auto"`，
  // 由服务端决定插话还是排队。服务端选了排队时要明说，否则「发了没上屏」看起来像没反应。
  'queue.autoQueued': {
    zh: '已排队 · 第 {position} 位，当前回合结束后发送',
    en: 'Queued at position {position} — it sends when this turn ends',
  },
  'queue.promoteGone': {
    zh: '这条已不在队列中',
    en: 'That prompt is no longer in the queue',
  },
  'queue.promoteFailed': {
    zh: '插队失败：{message}',
    en: 'Could not jump the queue: {message}',
  },
  'queue.removeFailed': {
    zh: '删除排队项失败：{message}',
    en: 'Could not remove the queued prompt: {message}',
  },
  'composer.aria': {
    zh: '输入区',
    en: 'Composer',
  },
  'composer.input.label': {
    zh: '输入消息',
    en: 'Message input',
  },
  'composer.hint.interrupt': {
    zh: 'esc 中断',
    en: 'esc to interrupt',
  },
  'composer.send.queue': {
    zh: '排队发送',
    en: 'Queue the prompt',
  },
  'composer.placeholder': {
    zh: '问点什么…',
    en: 'Ask anything…',
  },
  'composer.placeholder.noSession': {
    zh: '先选择或新建一个会话',
    en: 'Pick or create a session first',
  },
  'composer.menu.commands': {
    zh: '命令',
    en: 'Commands',
  },
  'composer.menu.files': {
    zh: '文件',
    en: 'Files',
  },
  'composer.menu.keys': {
    zh: '↑↓ 选择 · Enter 执行 · Tab 补全 · Esc 关闭',
    en: '↑↓ select · Enter run · Tab complete · Esc close',
  },
  'composer.menu.unknown': {
    zh: '未知命令 {name}',
    en: 'Unknown command {name}',
  },
  'composer.menu.unknownHint': {
    zh: '按 Esc 关掉，文本会保留',
    en: 'Esc closes this; your text stays',
  },
  'composer.menu.searching': {
    zh: '搜索文件中…',
    en: 'Searching files…',
  },
  'composer.menu.searchFailed': {
    zh: '文件搜索不可用（服务版本过旧或已断开）',
    en: 'File search unavailable (older service or disconnected)',
  },
  'composer.menu.noFiles': {
    zh: '没有匹配的文件',
    en: 'No matching files',
  },
  'composer.menu.filesHint': {
    zh: '继续输入以搜索工作区文件',
    en: 'Keep typing to search the workspace',
  },
  'composer.menu.dirTag': {
    zh: '目录',
    en: 'dir',
  },
  'composer.menu.mention': {
    zh: '引用',
    en: 'Mention',
  },
  'composer.menu.groupFiles': {
    zh: '文件',
    en: 'Files',
  },
  'composer.menu.groupSkills': {
    zh: 'Skills',
    en: 'Skills',
  },
  'composer.skills.loading': {
    zh: '加载 Skills…',
    en: 'Loading skills…',
  },
  'composer.skills.unavailable': {
    zh: 'Skills 不可用（服务版本过旧或已断开）',
    en: 'Skills unavailable (older service or disconnected)',
  },
  'composer.skills.empty': {
    zh: '未安装 Skills',
    en: 'No skills installed',
  },
  'composer.skills.noMatch': {
    zh: '没有匹配的 Skills',
    en: 'No matching skills',
  },
  'composer.skills.noDescription': {
    zh: '无描述',
    en: 'No description',
  },
  'composer.skills.more': {
    zh: '还有 {n} 个 · 继续滚动',
    en: '{n} more · keep scrolling',
  },
  'composer.skills.total': {
    zh: '共 {n} 个',
    en: '{n} total',
  },
  'composer.help.body': {
    zh: '/new 新建会话 · /model 切换模型 · /stop 停止 · /compact 压缩上下文 · /theme 外观 · /files 文件 · /terminal 终端 · /clear 清空 · @ 引用文件',
    en: '/new session · /model switch model · /stop stop · /compact compact the context · /theme appearance · /files · /terminal · /clear · @ to reference a file',
  },
  'composer.notice.stopped': {
    zh: '已停止当前回合；排队消息同时清空',
    en: 'Stopped the running turn; queued messages were cleared too',
  },
  'composer.notice.noTurn': {
    zh: '没有正在进行的回合',
    en: 'No turn is running',
  },
  'composer.compact.running': {
    zh: '压缩中…',
    en: 'Compacting…',
  },
  'composer.compact.done': {
    zh: '已压缩：折叠 {n} 条，摘要 {m} 字',
    en: 'Compacted: {n} messages folded, {m} chars of summary',
  },
  'composer.compact.turnRunning': {
    zh: '回合进行中，先 /stop 再压缩',
    en: 'A turn is running — /stop first, then /compact',
  },
  'composer.compact.unsupported': {
    zh: '这个 daemon 不支持上下文压缩',
    en: 'This daemon does not support context compaction',
  },
  'composer.compact.compactRunning': {
    zh: '已有一个压缩在跑',
    en: 'A compaction is already running',
  },
  'composer.compact.nothing': {
    zh: '对话太短，不需要压缩',
    en: 'The conversation is too short to compact',
  },
  'composer.compact.acp': {
    zh: '这个 agent 的上下文不归我们管（ACP）',
    en: 'This agent manages its own context (ACP)',
  },
  'composer.compact.badArg': {
    zh: '用法：/compact [保留条数]，例如 /compact 10',
    en: 'Usage: /compact [keep], for example /compact 10',
  },
  'composer.compact.noSession': {
    zh: '先选择或新建一个会话',
    en: 'Pick or create a session first',
  },
  'composer.compact.failed': {
    zh: '压缩失败：{message}',
    en: 'Compaction failed: {message}',
  },
  'compact.divider': {
    zh: '上下文已压缩 · 更早的 {n} 条折叠为摘要',
    en: 'Context compacted · {n} earlier messages folded into a summary',
  },
  'compact.dividerPlain': {
    zh: '上下文已压缩 · 更早的对话折叠为摘要',
    en: 'Context compacted · earlier messages folded into a summary',
  },
  'composer.notice.mcp': {
    zh: 'MCP 连接器请在桌面端「连接器」窗口管理，或运行 `nini mcp`。',
    en: 'Manage MCP connectors in the desktop Connectors window, or run `nini mcp`.',
  },
  'composer.notice.import': {
    zh: '导入 opencode 历史请在桌面端使用「导入」窗口。',
    en: 'Import opencode history from the desktop Import window.',
  },
  'composer.attach.aria': {
    zh: '添加图片附件',
    en: 'Add image attachment',
  },
  'composer.attach.button': {
    zh: '图片',
    en: 'Image',
  },
  'composer.attach.readFailed': {
    zh: '无法读取这张图片，请重新选择',
    en: 'Could not read that image — please pick it again',
  },
  'composer.attach.list': {
    zh: '待发送的图片',
    en: 'Staged images',
  },
  'composer.attach.mock': {
    zh: '演示模式不支持上传',
    en: 'Demo mode does not support uploads',
  },
  'composer.attach.uploading': {
    zh: '上传中',
    en: 'Uploading',
  },
  'composer.attach.failed': {
    zh: '上传失败',
    en: 'Upload failed',
  },
  'composer.attach.badType': {
    zh: '只支持 PNG / JPEG / WebP / GIF',
    en: 'Only PNG / JPEG / WebP / GIF are supported',
  },
  'composer.attach.tooLarge': {
    zh: '图片超过 {size}',
    en: 'Image exceeds {size}',
  },
  'composer.attach.tooLargeRelay': {
    zh: '中继模式单张图片不能超过 {size}',
    en: 'Relay mode allows at most {size} per image',
  },
  'composer.attach.tooMany': {
    zh: '最多添加 {n} 张图片',
    en: 'At most {n} images',
  },
  'composer.attach.tooManyRelay': {
    zh: '中继模式最多 {n} 张图片',
    en: 'Relay mode allows at most {n} images',
  },
  'composer.attach.remove': {
    zh: '移除 {name}',
    en: 'Remove {name}',
  },
  'chat.image.open': {
    zh: '查看图片 {name}',
    en: 'Open image {name}',
  },
  'chat.image.close': {
    zh: '关闭图片',
    en: 'Close image',
  },
  /* 媒体（T797）：图片 / 音频 / 视频 / 分镜。降级文案都在这里，组件里不写死。 */
  'media.preview.unsupported': {
    zh: '此服务不支持预览',
    en: 'This service cannot preview files',
  },
  'media.preview.noRoute': {
    zh: '这个连接没有字节通道（中继 / 演示），文件无法预览。',
    en: 'This connection has no byte route (relay / demo), so the file cannot be previewed.',
  },
  'media.preview.serviceHint': {
    zh: '当前服务没有 files.raw 能力位，只能显示文件信息。',
    en: 'This service does not advertise files.raw, so only the file info is shown.',
  },
  'media.preview.missingPath': {
    zh: '这条产物的路径不可用（没有路径，或不是工作区相对路径）',
    en: 'This artifact has no usable path (missing, or not workspace-relative)',
  },
  'media.preview.unsupportedKind': {
    zh: '这种媒体暂时不能预览',
    en: 'This media kind cannot be previewed yet',
  },
  'media.generator.missing': {
    zh: '未配置生成器',
    en: 'No generator configured',
  },
  /* T811 §41.8：媒体令牌签不出来时，唯一的降级文案（不是白屏、不是坏图）。 */
  'media.auth.pending': {
    zh: '正在准备媒体…',
    en: 'Preparing media…',
  },
  'media.auth.reauthorize': {
    zh: '此文件需要重新授权',
    en: 'This file needs to be re-authorized',
  },
  'media.auth.retry': {
    zh: '重新授权',
    en: 'Re-authorize',
  },
  'media.image.failed': {
    zh: '图片加载失败',
    en: 'Image failed to load',
  },
  'media.image.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'media.audio.loading': {
    zh: '正在加载音频…',
    en: 'Loading audio…',
  },
  'media.audio.seek': {
    zh: '播放进度',
    en: 'Playback position',
  },
  'media.audio.ended': {
    zh: '播放结束',
    en: 'Finished',
  },
  'media.audio.noDuration': {
    zh: '长度未知',
    en: 'Length unknown',
  },
  'media.audio.rangeUnknown': {
    zh: '正在确认是否支持拖动…',
    en: 'Checking whether seeking is supported…',
  },
  'media.audio.rangeUnsupported': {
    zh: '该服务不支持拖动',
    en: 'This service does not support seeking',
  },
  'media.audio.back': {
    zh: '后退 15 秒',
    en: 'Back 15 seconds',
  },
  'media.audio.forward': {
    zh: '前进 15 秒',
    en: 'Forward 15 seconds',
  },
  'media.audio.play': {
    zh: '播放',
    en: 'Play',
  },
  'media.audio.pause': {
    zh: '暂停',
    en: 'Pause',
  },
  'media.audio.speed': {
    zh: '播放速度 {rate} 倍，点击切换',
    en: 'Playback speed {rate}×, click to change',
  },
  'media.video.fullscreen': {
    zh: '全屏',
    en: 'Fullscreen',
  },
  'media.storyboard.title': {
    zh: '分镜',
    en: 'Storyboard',
  },
  'media.panel.alt': {
    zh: '第 {index} 格 · {caption}',
    en: 'Panel {index} · {caption}',
  },
  'media.panel.altPlain': {
    zh: '第 {index} 格',
    en: 'Panel {index}',
  },
  'media.error.notFound': {
    zh: '文件不存在（404）',
    en: 'The file is gone (404)',
  },
  'media.error.range': {
    zh: '这个文件无法按区间读取',
    en: 'This file cannot be read in ranges',
  },
  'media.error.decode': {
    zh: '这个文件无法解码',
    en: 'This file cannot be decoded',
  },
  'media.error.unknown': {
    zh: '播放失败',
    en: 'Playback failed',
  },
  'media.generate': {
    zh: '生成',
    en: 'Generate',
  },
  'media.generate.busy': {
    zh: '生成中…',
    en: 'Generating…',
  },
  'media.generate.failed': {
    zh: '生成请求失败',
    en: 'The generate request failed',
  },
  'cmd.new.desc': {
    zh: '新建会话',
    en: 'New session',
  },
  'cmd.sessions.desc': {
    zh: '切换会话',
    en: 'Switch session',
  },
  'cmd.model.desc': {
    zh: '切换模型',
    en: 'Switch model',
  },
  'cmd.stop.desc': {
    zh: '停止当前回合',
    en: 'Stop the running turn',
  },
  'cmd.compact.desc': {
    zh: '压缩上下文（把更早的对话折成摘要）',
    en: 'Compact the context (fold older turns into a summary)',
  },
  'cmd.files.desc': {
    zh: '打开文件面板',
    en: 'Open the file panel',
  },
  'cmd.terminal.desc': {
    zh: '打开终端面板',
    en: 'Open the terminal panel',
  },
  'cmd.mcp.desc': {
    zh: 'MCP 连接器',
    en: 'MCP connectors',
  },
  'cmd.import.desc': {
    zh: '导入 opencode 历史',
    en: 'Import opencode history',
  },
  'cmd.clear.desc': {
    zh: '清空输入框',
    en: 'Clear the draft',
  },
  'cmd.theme.desc': {
    zh: '切换主题（外观：跟随系统 / 浅色 / 深色）',
    en: 'Switch theme (appearance: system / light / dark)',
  },
  'cmd.help.desc': {
    zh: '命令与快捷键',
    en: 'Commands and keys',
  },
  'cmd.consolelog.desc': {
    zh: '打开模型调用窗口（调试）',
    en: 'Open the model-call window (debug)',
  },
  'consoleLog.title': {
    zh: '模型调用',
    en: 'Model calls',
  },
  'consoleLog.drag': {
    zh: '拖动标题栏移动窗口',
    en: 'Drag the header to move this window',
  },
  'consoleLog.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'consoleLog.auto': {
    zh: '自动刷新（2s）',
    en: 'Auto refresh (2s)',
  },
  'consoleLog.loading': {
    zh: '加载中…',
    en: 'Loading…',
  },
  'consoleLog.failed': {
    zh: '读取调用记录失败',
    en: 'Could not load the call log',
  },
  'consoleLog.unsupported': {
    zh: '当前会话的 agent 不提供模型调用记录',
    en: 'This session’s agent keeps no model-call log',
  },
  'consoleLog.empty': {
    zh: '还没有模型调用',
    en: 'No model calls yet',
  },
  'consoleLog.usage.in': {
    zh: '入',
    en: 'in',
  },
  'consoleLog.usage.out': {
    zh: '出',
    en: 'out',
  },
  'consoleLog.usage.cached': {
    zh: '缓存',
    en: 'cached',
  },
  'consoleLog.cacheHit': {
    zh: '缓存命中率 {pct}',
    en: 'Cache hit rate {pct}',
  },
  'consoleLog.messages': {
    zh: '{n} 条消息',
    en: '{n} messages',
  },
  'consoleLog.chars': {
    zh: '{n} 字符',
    en: '{n} chars',
  },
  'consoleLog.tools': {
    zh: '{n} 工具',
    en: '{n} tools',
  },
  'consoleLog.textChars': {
    zh: '{n} 字符',
    en: '{n} chars',
  },
  'consoleLog.toolCalls': {
    zh: '{n} 次工具调用',
    en: '{n} tool calls',
  },
  'consoleLog.error': {
    zh: '本次调用失败：{code}',
    en: 'This call failed: {code}',
  },
  'consoleLog.generating': {
    zh: '⏳ 生成中…',
    en: '⏳ Generating…',
  },
  'consoleLog.textGone': {
    zh: '消息已不在转录中',
    en: 'This message is no longer in the transcript',
  },
  'consoleLog.expand': {
    zh: '展开全文',
    en: 'Show full text',
  },
  'consoleLog.collapse': {
    zh: '收起',
    en: 'Collapse',
  },
  'consoleLog.loadOlder': {
    zh: '加载更早',
    en: 'Load earlier calls',
  },
  'consoleLog.filter': {
    zh: '按分叉原因过滤',
    en: 'Filter by break reason',
  },
  'consoleLog.filter.all': {
    zh: '全部分叉原因',
    en: 'All break reasons',
  },
  'consoleLog.summary.empty': {
    zh: '还没有调用数据',
    en: 'No call data yet',
  },
  'consoleLog.summary.hit': {
    zh: '命中率 {rate}',
    en: 'Hit rate {rate}',
  },
  'consoleLog.summary.recent': {
    zh: '最近 5 次 {rate}',
    en: 'Last 5: {rate}',
  },
  'consoleLog.summary.reason': {
    zh: '主要分叉原因：{reason} ×{n}',
    en: 'Top break reason: {reason} ×{n}',
  },
  'consoleLog.summary.stable': {
    zh: '前缀稳定',
    en: 'Prefix stable',
  },
  'consoleLog.summary.total': {
    zh: '共 {n} 次调用 · 其中 {low} 次命中率 < 40%',
    en: '{n} calls · {low} below 40% hit rate',
  },
  'consoleLog.diverged': {
    zh: '⚠ 缓存分叉：第 {at} 条消息处 · {reason}',
    en: '⚠ Cache broke at message {at} · {reason}',
  },
  'consoleLog.diverged.model': {
    zh: '（{from} → {to}）',
    en: '({from} → {to})',
  },
  'consoleLog.reason.first': {
    zh: '首次调用',
    en: 'First call',
  },
  'consoleLog.reason.none': {
    zh: '前缀未变',
    en: 'Prefix unchanged',
  },
  'consoleLog.reason.system': {
    zh: '系统提示变化',
    en: 'System prompt changed',
  },
  'consoleLog.reason.tools': {
    zh: '工具定义变化',
    en: 'Tool specs changed',
  },
  'consoleLog.reason.history': {
    zh: '历史被裁剪',
    en: 'History trimmed',
  },
  'consoleLog.reason.inserted': {
    zh: '插入了新消息',
    en: 'Message inserted',
  },
  'consoleLog.reason.model': {
    zh: '换了模型',
    en: 'Model changed',
  },
  'consoleLog.reason.provider': {
    zh: '换了供应商',
    en: 'Provider changed',
  },
  'consoleLog.reason.cacheMiss': {
    zh: '供应商未命中缓存',
    en: 'Provider cache miss',
  },
  'chat.role.user': {
    zh: '你',
    en: 'You',
  },
  // T1284 / EVAL-20261214-002 — the Web counterpart of the App's
  // `chat-echo-notice` (T826). A paired visitor on an echo session reads one
  // rule line before typing and the 「已送出」 line after; neither copy prints
  // the hidden engine word (contract: echo never reaches visible UI copy).
  'chat.echoHint': {
    zh: '这条会话使用回声引擎：消息会保存下来，但不会有模型回复。需要主机在这台机器上开启模型回复。',
    en: 'This conversation is not connected to a model yet: messages are saved, but no model replies. Ask the host to enable model replies on this machine.',
  },
  'chat.echoSent': {
    zh: '消息已送出，主机需要开启模型回复。',
    en: 'Message sent. The host needs to enable model replies.',
  },
  // T817 / contract §44: sender badge on shared transcripts. Guest only —
  // the host has nothing to distinguish, and an unknown speaker is never shown
  // as the owner. The full label rides in the `by` tooltip / aria-label.
  'chat.author.badge': {
    zh: '{label} · 发送人',
    en: '{label} · Sender',
  },
  'chat.author.by': {
    zh: '由 {label} 发送',
    en: 'Sent by {label}',
  },
  'chat.author.guest': {
    zh: '访客',
    en: 'Guest',
  },
  'chat.author.unknown': {
    zh: '未知',
    en: 'Unknown',
  },
  'chat.role.system': {
    zh: '系统',
    en: 'System',
  },
  'chat.reasoning': {
    zh: '推理',
    en: 'Reasoning',
  },
  'chat.reasoning.step': {
    zh: '推理 {step}',
    en: 'Reasoning {step}',
  },
  'chat.reasoning.detail': {
    zh: '推理内容（可滚动）',
    en: 'Reasoning content (scrollable)',
  },
  'chat.reasoning.detailAction': {
    zh: '详细',
    en: 'Details',
  },
  'chat.reasoning.detailOpen': {
    zh: '查看本回合全部推理',
    en: 'Show all reasoning in this turn',
  },
  'chat.reasoning.detailTitle': {
    zh: '本回合全部推理',
    en: 'All reasoning in this turn',
  },
  'chat.reasoning.detailClose': {
    zh: '关闭',
    en: 'Close',
  },
  'chat.reasoning.detailEmpty': {
    zh: '暂无推理',
    en: 'No reasoning yet',
  },
  'chat.reasoning.detailStep': {
    zh: '#{n}',
    en: '#{n}',
  },
  'chat.reasoning.detailStreaming': {
    zh: '生成中',
    en: 'Streaming',
  },
  'chat.reasoning.tokens': {
    zh: '推理 · {tokens} tokens',
    en: 'Reasoning · {tokens} tokens',
  },
  'chat.reasoning.expand': {
    zh: '展开全部',
    en: 'Show all',
  },
  'chat.reasoning.collapse': {
    zh: '收起',
    en: 'Collapse',
  },
  'chat.tools.summary': {
    zh: '{n} 次工具调用',
    en: '{n} tool calls',
  },
  'chat.tools.failed': {
    zh: '{n} 失败',
    en: '{n} failed',
  },
  'chat.tools.denied': {
    zh: '{n} 拒绝',
    en: '{n} denied',
  },
  'chat.tools.active': {
    zh: '{n} 进行中',
    en: '{n} running',
  },
  // §4 `approved`: a human allow leaves a trace (secondary run-summary segment).
  'chat.tools.approved': {
    zh: '{n} 次批准',
    en: '{n} approved',
  },
  'chat.approved.once': {
    zh: '已批准 · 一次',
    en: 'Approved · once',
  },
  'chat.approved.turn': {
    zh: '已批准 · 本轮',
    en: 'Approved · this turn',
  },
  'chat.approved.session': {
    zh: '已批准 · 本会话',
    en: 'Approved · this session',
  },
  // §29.2 `message.data.notice`: the engine's own words for a turn with no prose.
  'chat.notice.empty': {
    zh: '本轮没有产出回答',
    en: 'This turn produced no answer',
  },
  'chat.notice.tools_only': {
    zh: '本轮只执行了工具调用，没有正文',
    en: 'This turn only ran tools, no reply',
  },
  'chat.notice.max_iterations': {
    zh: '本轮达到自动继续上限，已暂停',
    en: 'Hit the auto-continue limit and paused',
  },
  // Tail-anchored session blocks (§5.2). Icons live in the component (§4).
  'chat.subagent.row': {
    zh: '{total} 个子代理 · {running} 运行中 / {done} 完成',
    en: '{total} subagents · {running} running / {done} done',
  },
  'chat.subagent.expand': {
    zh: '展开',
    en: 'Expand',
  },
  'chat.subagent.child': {
    zh: '{label} · {status} · {tools} 次工具',
    en: '{label} · {status} · {tools} tool calls',
  },
  'chat.background.row': {
    zh: '{total} 个后台任务 · {running} 运行中',
    en: '{total} background jobs · {running} running',
  },
  'chat.background.expand': {
    zh: '展开',
    en: 'Expand',
  },
  'chat.background.job': {
    zh: '{command} · {status}',
    en: '{command} · {status}',
  },
  // 一轮在产出任何正文前就死了（provider/transport 报错）。消息本身没有 part，
  // 所以这行是用户唯一能看到的失败信号 —— 必须点名哪个模型、没产出回答。
  'chat.turn.error.title': {
    zh: '本轮失败',
    en: 'Turn failed',
  },
  'chat.turn.error.detail': {
    zh: '{code} · {model} · 未产出回答',
    en: '{code} · {model} · no answer produced',
  },
  'chat.turn.error.detailPlain': {
    zh: '{code} · 未产出回答',
    en: '{code} · no answer produced',
  },
  // 答到一半失败：正文已经在页面上了，这行只是补一句「它没写完」。
  'chat.turn.error.afterBody': {
    zh: '失败 · {code}',
    en: 'Failed · {code}',
  },
  // §34 检查点暂停（checkpoint_exhausted / max_iterations）不是失败：
  // 中性 amber 提示，正文通知与「继续」横幅已经说明发生了什么。
  'chat.turn.paused.title': {
    zh: '已达到本回合上限',
    en: 'Reached this turn’s limit',
  },
  'chat.turn.paused.detail': {
    zh: '可点下方「继续」接着做',
    en: 'Press “Continue” below to keep going',
  },
  'chat.system.toggle': {
    zh: '显示系统事件',
    en: 'System events',
  },
  'chat.thinking': {
    zh: '思考中…',
    en: 'Thinking…',
  },
  'chat.generating': {
    zh: '正在生成',
    en: 'Generating',
  },
  // T626 (§14.14): the local-first delivery line under a user row. `sending` and
  // `slow` (still unacked after 5 s) are the two in-flight faces; `sent` means
  // the service named it, `synced` means its own frame confirmed it.
  'chat.send.sending': {
    zh: '发送中…',
    en: 'Sending…',
  },
  'chat.send.slow': {
    zh: '仍在发送…',
    en: 'Still sending…',
  },
  'chat.send.sent': {
    zh: '已发送',
    en: 'Sent',
  },
  'chat.send.synced': {
    zh: '已同步',
    en: 'Synced',
  },
  'chat.send.failed': {
    zh: '发送失败',
    en: 'Not sent',
  },
  'chat.send.rejected': {
    zh: '服务端拒绝了这条消息，正文已放回输入框',
    en: 'The service refused this message; the draft is back in the composer',
  },
  // Copy affordances: one action per message block and per code block. The
  // success toast carries the visible character count (`charCount`, code points).
  'chat.copy.aria': {
    zh: '复制这条消息',
    en: 'Copy this message',
  },
  'chat.copy.codeAria': {
    zh: '复制这段代码',
    en: 'Copy this code',
  },
  'chat.copy.done': {
    zh: '已复制 · {n} 字',
    en: 'Copied · {n} chars',
  },
  'chat.copy.failed': {
    zh: '复制失败，请手动选择文本',
    en: 'Copy failed — select the text manually',
  },
  'chat.attachment': {
    zh: '附件 {path}',
    en: 'Attachment {path}',
  },
  'chat.jump.aria': {
    zh: '回到底部',
    en: 'Back to bottom',
  },
  'chat.jump.aria.new': {
    zh: '回到底部（有新消息）',
    en: 'Back to bottom (new messages)',
  },
  /* §34 检查点：到达工具步数上限不算回合结束，引擎自动继续。
     转录里只留一行很轻的标记；自动继续用尽后给一个「继续」动作。 */
  'turn.checkpoint.auto': {
    zh: '已自动继续 ×{n}',
    en: 'Auto-continued ×{n}',
  },
  'turn.checkpoint.detail': {
    zh: '第 {attempt} 次自动继续',
    en: 'Auto-continue {attempt}',
  },
  'turn.checkpoint.exhausted': {
    zh: '{progress}，达到上限。发送「继续」可以接着做，或把任务拆小。',
    en: '{progress} and hit the limit. Send “continue” to keep going, or split the task.',
  },
  'turn.checkpoint.exhaustedBare': {
    zh: '达到上限。发送「继续」可以接着做，或把任务拆小。',
    en: 'Hit the limit. Send “continue” to keep going, or split the task.',
  },
  'turn.checkpoint.exhaustedTokens': {
    zh: '{progress}，达到 token 预算（{used}/{budget}）。发送「继续」会重置预算，或把任务拆小。',
    en: '{progress} and hit the token budget ({used}/{budget}). Send “continue” to reset the budget, or split the task.',
  },
  'turn.checkpoint.exhaustedSeconds': {
    zh: '{progress}，达到单回合时间预算（{minutes} 分钟）。发送「继续」会重置预算，或把任务拆小。',
    en: '{progress} and hit the single-turn time budget ({minutes} min). Send “continue” to reset the budget, or split the task.',
  },
  'turn.checkpoint.progress.plain': {
    zh: '本回合共 {steps} 步',
    en: 'This turn ran {steps} steps',
  },
  'turn.checkpoint.progress.auto': {
    zh: '本回合已自动继续 {attempt} 次（共 {steps} 步）',
    en: 'This turn auto-continued {attempt} time(s) over {steps} steps',
  },
  'turn.checkpoint.progress.autoNoSteps': {
    zh: '本回合已自动继续 {attempt} 次',
    en: 'This turn auto-continued {attempt} time(s)',
  },
  'turn.checkpoint.continue': {
    zh: '继续',
    en: 'Continue',
  },
  /* §34 剩余预算条：当前回合 token / 时间预算与自动继续开关。 */
  'turn.budget.aria': {
    zh: '本回合预算',
    en: 'Turn budget',
  },
  'turn.budget.tokens': {
    zh: '剩余 {remaining} / {budget} tokens',
    en: '{remaining} / {budget} tokens left',
  },
  'turn.budget.time': {
    zh: '剩余 {remaining} / {budget}',
    en: '{remaining} / {budget} left',
  },
  'turn.budget.minutes': {
    zh: '{minutes} 分钟',
    en: '{minutes} min',
  },
  'turn.budget.seconds': {
    zh: '{seconds} 秒',
    en: '{seconds}s',
  },
  'turn.budget.autoOn': {
    zh: '自动继续：开',
    en: 'Auto-continue: on',
  },
  'turn.budget.autoOff': {
    zh: '自动继续：关',
    en: 'Auto-continue: off',
  },
  'session.title': {
    zh: '会话',
    en: 'Sessions',
  },
  'session.collapse': {
    zh: '收起会话列表',
    en: 'Hide the session list',
  },
  'session.newTitle': {
    zh: '会话标题（可留空）',
    en: 'Session title (optional)',
  },
  'session.delete': {
    zh: '删除会话',
    en: 'Delete session',
  },
  'session.deleteConfirm': {
    zh: '删除会话「{title}」？',
    en: 'Delete the session “{title}”?',
  },
  'session.deleteEyebrow': {
    zh: '永久删除 · 无法恢复',
    en: 'Permanent · cannot be undone',
  },
  'session.deleteTitle': {
    zh: '删除会话「{title}」？',
    en: 'Delete the session “{title}”?',
  },
  'session.deleteBody': {
    zh: '将从本机数据库永久删除该会话的消息、工具记录、审批与事件，无法恢复。',
    en: 'This permanently deletes the session’s messages, tool records, approvals and events from the local database. It cannot be undone.',
  },
  'session.deleteRunning': {
    zh: '该会话正在运行，删除会先中止当前回合并清空队列。',
    en: 'This session is running: deleting it aborts the current turn and clears the queue first.',
  },
  'session.deleteDanger': {
    zh: '永久删除',
    en: 'Delete permanently',
  },
  'session.deleteDeleting': {
    zh: '删除中…',
    en: 'Deleting…',
  },
  'session.deleteFailed': {
    zh: '删除失败：{message}',
    en: 'Could not delete the session: {message}',
  },
  'session.deleteAria': {
    zh: '删除会话「{title}」',
    en: 'Delete the session “{title}”',
  },
  'session.loadMore': {
    zh: '加载更多',
    en: 'Load more',
  },
  'session.count': {
    zh: '{n} 个会话',
    en: '{n} sessions',
  },
  'project.switcher': {
    zh: '项目',
    en: 'Project',
  },
  'project.all': {
    zh: '全部项目',
    en: 'All projects',
  },
  'project.option': {
    zh: '{name}（{count}）',
    en: '{name} ({count})',
  },
  'project.group.withSessions': {
    zh: '有会话',
    en: 'With sessions',
  },
  'project.group.empty': {
    zh: '无会话（{count}）',
    en: 'No sessions ({count})',
  },
  'project.group.expand': {
    zh: '展开 {count} 个无会话项目',
    en: 'Show {count} projects without sessions',
  },
  'project.group.collapse': {
    zh: '收起无会话项目',
    en: 'Hide projects without sessions',
  },
  'project.menu': {
    zh: '选择项目',
    en: 'Choose a project',
  },
  'project.gone': {
    zh: '项目「{name}」已不存在，已回到全部项目',
    en: 'The project “{name}” is gone — back to all projects',
  },
  'project.create.unsupported': {
    zh: '该服务不支持项目归档，已按默认目录创建',
    en: 'This service cannot file sessions under a project — created in the default directory',
  },
  'project.create.outside': {
    zh: '新会话目录不在该项目内，未创建会话',
    en: 'The new session’s directory is outside this project — nothing was created',
  },
  'project.create.notFound': {
    zh: '项目不存在或已被移除，未创建会话',
    en: 'The project no longer exists — nothing was created',
  },
  'project.add.entry': {
    zh: '＋ 新建项目…',
    en: '+ New project…',
  },
  'project.add.title': {
    zh: '新建项目',
    en: 'New project',
  },
  'project.add.pathLabel': {
    zh: '项目目录',
    en: 'Project directory',
  },
  'project.add.pathPlaceholder': {
    zh: '/Users/me/code/foo',
    en: '/Users/me/code/foo',
  },
  'project.add.browse': {
    zh: '浏览…',
    en: 'Browse…',
  },
  'project.browse.title': {
    zh: '选择项目目录',
    en: 'Choose a project directory',
  },
  'project.browse.up': {
    zh: '上一级',
    en: 'Up',
  },
  'project.browse.home': {
    zh: '主目录',
    en: 'Home',
  },
  'project.browse.pick': {
    zh: '选择此目录',
    en: 'Use this folder',
  },
  'project.browse.loading': {
    zh: '加载中…',
    en: 'Loading…',
  },
  'project.browse.empty': {
    zh: '这里没有子目录',
    en: 'No subdirectories here',
  },
  'project.browse.failed': {
    zh: '无法读取目录：{message}',
    en: 'Could not read the directory: {message}',
  },
  'project.add.pathHint': {
    zh: '必须是运行 daemon 的那台机器上已存在的目录',
    en: 'Must be an existing directory on the machine running the daemon',
  },
  'project.add.nameLabel': {
    zh: '名称（可选）',
    en: 'Name (optional)',
  },
  'project.add.namePlaceholder': {
    zh: '默认使用目录名',
    en: 'Defaults to the folder name',
  },
  'project.add.submit': {
    zh: '添加项目',
    en: 'Add project',
  },
  'project.add.submitting': {
    zh: '正在添加…',
    en: 'Adding…',
  },
  'project.add.required': {
    zh: '请输入项目目录',
    en: 'Enter a project directory',
  },
  'project.add.done': {
    zh: '已添加项目 {name}',
    en: 'Added project {name}',
  },
  'project.add.localOnly': {
    zh: '远程连接不能添加项目，请在运行 daemon 的机器上操作',
    en: 'A remote connection cannot add a project — do it on the machine running the daemon',
  },
  'project.add.failed': {
    zh: '添加项目失败，请稍后重试',
    en: 'Could not add the project — try again',
  },
  'project.add.untitled': {
    zh: '新项目',
    en: 'New project',
  },
  'context.bar': {
    zh: '会话上下文',
    en: 'Session context',
  },
  'context.project.chip': {
    zh: '项目与路径：{name}。点击切换项目',
    en: 'Project and path: {name}. Click to switch project',
  },
  'context.project.choose': {
    zh: '把会话移动到其他项目',
    en: 'Move the session to another project',
  },
  'context.project.chooseNew': {
    zh: '选择新会话使用的项目',
    en: 'Choose the project for the new session',
  },
  'context.project.moveTitle': {
    zh: '移动会话',
    en: 'Move session',
  },
  'context.project.moveConfirm': {
    zh: '把这条会话移动到「{project}」？后续回合将从该目录运行。',
    en: 'Move this session to “{project}”? Later turns will run from that directory.',
  },
  'context.project.move': {
    zh: '移动',
    en: 'Move',
  },
  'context.project.moved': {
    zh: '已把会话移动到「{project}」',
    en: 'Session moved to “{project}”',
  },
  'context.project.missing': {
    zh: '这条会话已不存在，可能已被删除。',
    en: 'This session no longer exists — it may have been deleted.',
  },
  'context.project.rootNotAllowed': {
    zh: '该目录不在服务允许的项目根内，无法把会话移动过去。',
    en: 'That directory is not inside a root the service allows, so the session cannot move there.',
  },
  'context.project.noRoot': {
    zh: '「{project}」没有可用的根目录，无法移动。',
    en: '“{project}” has no root directory, so the session cannot move there.',
  },
  'context.project.moveFailed': {
    zh: '移动失败：{message}',
    en: 'Move failed: {message}',
  },
  'git.chip.title': {
    zh: 'Git：{root}（点击打开改动/分支浮窗）',
    en: 'Git: {root} (open the changes/branches window)',
  },
  'favorites.title': {
    zh: '收藏的回合',
    en: 'Saved turns',
  },
  'favorites.short': {
    zh: '收藏',
    en: 'Saved',
  },
  'favorites.count': {
    zh: '{n} / {max}',
    en: '{n} / {max}',
  },
  'favorites.empty': {
    zh: '还没有收藏。回合右上角的 ☆ 可以收藏，★ 可以取消。',
    en: 'Nothing saved yet — the ☆ on a turn saves it, ★ removes it.',
  },
  'favorites.star': {
    zh: '收藏这个回合',
    en: 'Save this turn',
  },
  'favorites.unstar': {
    zh: '取消收藏',
    en: 'Remove from saved',
  },
  'favorites.jump': {
    zh: '定位到会话',
    en: 'Go to conversation',
  },
  'favorites.sessionGone': {
    zh: '这条收藏对应的会话已删除',
    en: 'The conversation for this favorite was deleted',
  },
  'favorites.messageGone': {
    zh: '在会话里没有找到这条消息（可能已被压缩或删除）',
    en: 'This message is no longer in the conversation (compacted or deleted)',
  },
  'favorites.download': {
    zh: '下载 Markdown',
    en: 'Download Markdown',
  },
  'favorites.remove': {
    zh: '删除',
    en: 'Delete',
  },
  'favorites.added': {
    zh: '已收藏这个回合',
    en: 'Turn saved',
  },
  'favorites.removed': {
    zh: '已取消收藏',
    en: 'Removed from saved',
  },
  'favorites.downloaded': {
    zh: '已下载 Markdown',
    en: 'Markdown downloaded',
  },
  'favorites.downloadFailed': {
    zh: '下载失败：当前环境不支持保存文件',
    en: 'Download failed: this environment cannot save files',
  },
  'favorites.limitHint': {
    zh: '已经收藏满 {max} 条，再收藏会移除最早的一条',
    en: 'At the {max}-turn cap — saving another removes the oldest one',
  },
  'favorites.offline': {
    zh: '还没有连上守护进程，这次收藏改动没有保存',
    en: 'Not connected to the daemon — that change was not saved',
  },
  'favorites.unauthorized': {
    zh: '登录已失效，收藏没有保存',
    en: 'Session expired — the favorite was not saved',
  },
  'favorites.tooLarge': {
    zh: '这段文本太长，无法收藏（上限 64 KiB）',
    en: 'This turn is too long to save (64 KiB limit)',
  },
  'favorites.rejected': {
    zh: '服务端拒绝了这次收藏（内容为空或格式不对）',
    en: 'The daemon rejected this favorite (empty or malformed)',
  },
  'favorites.writeFailed': {
    zh: '收藏保存失败：{message}',
    en: 'Could not save the favorite: {message}',
  },
  'favorites.readFailed': {
    zh: '读取收藏失败：{message}（显示的是本机缓存）',
    en: 'Could not read saved turns: {message} (showing the local cache)',
  },
  'favorites.migrateFailed': {
    zh: '部分旧收藏还没同步到守护进程，稍后会自动重试',
    en: 'Some saved turns are not on the daemon yet — they will be retried',
  },
  'file.preview.title': {
    zh: '预览 {path}',
    en: 'Preview {path}',
  },
  'file.preview.loading': {
    zh: '读取中…',
    en: 'Loading…',
  },
  'file.preview.meta': {
    zh: '{lines} 行 · {bytes} 字节',
    en: '{lines} lines · {bytes} bytes',
  },
  'file.preview.edit': {
    zh: '在文件面板中编辑',
    en: 'Edit in the file panel',
  },
  'file.preview.failed': {
    zh: '无法读取文件：{message}',
    en: 'Could not read the file: {message}',
  },
  // 图片 / 视频预览（文件树点开，`previewMediaArtifact` 认出来的那些）。
  'file.preview.kindImage': {
    zh: '图片',
    en: 'Image',
  },
  'file.preview.kindVideo': {
    zh: '视频',
    en: 'Video',
  },
  'file.preview.mediaMeta': {
    zh: '{kind} · {size}',
    en: '{kind} · {size}',
  },
  // T1378 — read-only preview for local file links in a conversation.
  'file.linkPreview.title': {
    zh: '文件预览',
    en: 'File preview',
  },
  'file.linkPreview.loading': {
    zh: '读取中…',
    en: 'Loading…',
  },
  'file.linkPreview.failed': {
    zh: '无法打开文件：{message}',
    en: 'Could not open the file: {message}',
  },
  'file.linkPreview.tooLarge': {
    zh: '文件过大，无法预览（上限 4 MiB）',
    en: 'File is too large to preview (limit 4 MiB)',
  },
  // T1401 — image links use the raw-byte cap (10 MiB), not the text cap.
  'file.linkPreview.tooLargeImage': {
    zh: '图片过大，无法预览（上限 10 MiB）',
    en: 'Image is too large to preview (limit 10 MiB)',
  },
  'file.linkPreview.notFound': {
    zh: '文件不存在或已被移动',
    en: 'The file does not exist or was moved',
  },
  'file.linkPreview.forbidden': {
    zh: '无权读取该文件',
    en: 'Not allowed to read this file',
  },
  'file.linkPreview.invalid': {
    zh: '该路径不是可预览的 UTF-8 文本文件',
    en: 'This path is not a previewable UTF-8 text file',
  },
  'file.linkPreview.unsupported': {
    zh: '不支持预览此类型的文件（二进制/媒体）',
    en: 'Preview is not supported for this file type (binary/media)',
  },
  'file.linkPreview.noConnection': {
    zh: '未连接到服务，无法读取文件',
    en: 'Not connected to the service; cannot read the file',
  },
  'file.linkPreview.htmlNote': {
    zh: 'HTML 在安全沙箱中渲染（脚本已禁用）',
    en: 'HTML renders in a sandbox (scripts disabled)',
  },
  'file.linkPreview.viewSource': {
    zh: '查看源码',
    en: 'View source',
  },
  'file.linkPreview.viewRendered': {
    zh: '查看渲染',
    en: 'View rendered',
  },
  'file.linkPreview.kind.markdown': {
    zh: 'Markdown',
    en: 'Markdown',
  },
  'file.linkPreview.kind.html': {
    zh: 'HTML',
    en: 'HTML',
  },
  'file.linkPreview.kind.code': {
    zh: '代码',
    en: 'Code',
  },
  'file.linkPreview.kind.text': {
    zh: '文本',
    en: 'Text',
  },
  'file.linkPreview.kind.image': {
    zh: '图片',
    en: 'Image',
  },
  'file.linkPreview.imageMeta': {
    zh: '{mime} · {size}',
    en: '{mime} · {size}',
  },
  'file.linkPreview.kind.unsupported': {
    zh: '不支持',
    en: 'Unsupported',
  },
  'app.resizePanel': {
    zh: '拖动调整文件/终端面板宽度',
    en: 'Drag to resize the files/terminal panel',
  },
  'git.action.fetch': {
    zh: '拉取远程（更新领先/落后）',
    en: 'Fetch remote (refresh ahead/behind)',
  },
  'git.action.viewDiff': {
    zh: '查看改动 diff',
    en: 'View diff',
  },
  'git.diff.title': {
    zh: '文件改动',
    en: 'File diff',
  },
  'git.action.stage': {
    zh: '暂存',
    en: 'Stage',
  },
  'git.action.unstage': {
    zh: '取消暂存',
    en: 'Unstage',
  },
  'git.action.discard': {
    zh: '丢弃改动',
    en: 'Discard changes',
  },
  'git.action.confirm': {
    zh: '确认',
    en: 'Confirm',
  },
  'git.action.failed': {
    zh: '操作失败：{message}',
    en: 'The action failed: {message}',
  },
  'git.toast.staged': {
    zh: '已暂存',
    en: 'Staged',
  },
  'git.toast.unstaged': {
    zh: '已取消暂存',
    en: 'Unstaged',
  },
  'git.toast.discarded': {
    zh: '已丢弃改动',
    en: 'Changes discarded',
  },
  'git.toast.branchCreated': {
    zh: '已新建并切换到 {name}',
    en: 'Created and switched to {name}',
  },
  'git.toast.branchSwitched': {
    zh: '已切换到 {name}',
    en: 'Switched to {name}',
  },
  'git.diff.staged': {
    zh: '已暂存',
    en: 'staged',
  },
  'git.diff.untracked': {
    zh: '新文件',
    en: 'new file',
  },
  'git.diff.empty': {
    zh: '（没有可显示的内容）',
    en: '(nothing to show)',
  },
  'git.discard.confirm': {
    zh: '丢弃 {path} 的本地改动？此操作不可撤销。',
    en: 'Discard local changes in {path}? This cannot be undone.',
  },
  'git.discard.confirmUntracked': {
    zh: '删除未跟踪的文件 {path}？此操作不可撤销。',
    en: 'Delete the untracked file {path}? This cannot be undone.',
  },
  'git.branch.switch': {
    zh: '切换到这个分支',
    en: 'Switch to this branch',
  },
  'git.branch.confirm': {
    zh: '切换到分支 {name}？',
    en: 'Switch to branch {name}?',
  },
  'git.branch.new': {
    zh: '新分支名',
    en: 'New branch name',
  },
  'git.branch.newPlaceholder': {
    zh: '新分支名，例如 feat/panel',
    en: 'New branch name, e.g. feat/panel',
  },
  'git.branch.create': {
    zh: '新建并切换',
    en: 'Create',
  },
  'git.fab.title': {
    zh: 'Git 浮窗：{branch}（点击打开/收起，可拖动）',
    en: 'Git window: {branch} (click to open/close, drag to move)',
  },
  'git.panel.title': {
    zh: 'Git',
    en: 'Git',
  },
  'git.action.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'git.action.resize': {
    zh: '缩放浮窗',
    en: 'Resize window',
  },
  'git.loading': {
    zh: '读取仓库状态…',
    en: 'Reading repository status…',
  },
  'git.error': {
    zh: '读取失败：{message}',
    en: 'Could not read the repository: {message}',
  },
  'git.empty.changes': {
    zh: '工作区干净，没有改动',
    en: 'Working tree clean — no changes',
  },
  'git.empty.branches': {
    zh: '没有本地分支',
    en: 'No local branches',
  },
  'git.tab.changes': {
    zh: '改动 {n}',
    en: 'Changes {n}',
  },
  'git.tab.branches': {
    zh: '分支 {n}',
    en: 'Branches {n}',
  },
  'git.group.staged': {
    zh: '已暂存 · {n}',
    en: 'Staged · {n}',
  },
  'git.group.unstaged': {
    zh: '未暂存 · {n}',
    en: 'Unstaged · {n}',
  },
  'git.group.conflict': {
    zh: '冲突 · {n}',
    en: 'Conflicts · {n}',
  },
  'git.group.untracked': {
    zh: '未跟踪 · {n}',
    en: 'Untracked · {n}',
  },
  'git.branch.current': {
    zh: '当前',
    en: 'current',
  },
  'git.sync.summary': {
    zh: '领先 {ahead} · 落后 {behind}',
    en: '{ahead} ahead · {behind} behind',
  },
  'git.divergence.title': {
    zh: '与 {upstream} 的版本差异',
    en: 'Difference from {upstream}',
  },
  'git.divergence.ahead': {
    zh: '本地领先（{n} 个提交）',
    en: 'Local ahead ({n} commits)',
  },
  'git.divergence.behind': {
    zh: '远程领先（{n} 个提交）',
    en: 'Remote ahead ({n} commits)',
  },
  'git.noUpstream': {
    zh: '当前分支没有上游分支（未与远程关联）',
    en: 'This branch has no upstream (not linked to a remote)',
  },
  'git.divergence.none': {
    zh: '无',
    en: 'None',
  },
  'git.tab.history': {
    zh: '历史',
    en: 'History',
  },
  'git.history.loading': {
    zh: '读取提交历史…',
    en: 'Reading commit history…',
  },
  'git.history.error': {
    zh: '读取历史失败：{message}',
    en: 'Could not read history: {message}',
  },
  'git.empty.history': {
    zh: '还没有提交历史',
    en: 'No commits yet',
  },
  'git.history.author': {
    zh: '作者',
    en: 'Author',
  },
  'git.history.time': {
    zh: '时间',
    en: 'Time',
  },
  'git.history.filesCount': {
    zh: '{n} 个文件',
    en: '{n} files',
  },
  'git.history.moreFiles': {
    zh: '还有 {n} 个文件',
    en: '+{n} more files',
  },
  'git.commit.title': {
    zh: '提交详情',
    en: 'Commit',
  },
  'git.commit.loading': {
    zh: '读取提交…',
    en: 'Reading commit…',
  },
  'git.commit.notFound': {
    zh: '找不到这个提交',
    en: 'Commit not found',
  },
  'git.commit.error': {
    zh: '读取提交失败：{message}',
    en: 'Could not read commit: {message}',
  },
  'git.commit.files': {
    zh: '改动文件',
    en: 'Changed files',
  },
  'git.commit.noFiles': {
    zh: '这个提交没有文件改动',
    en: 'This commit changed no files',
  },
  'git.commit.diff': {
    zh: '改动内容',
    en: 'Changes',
  },
  'git.commit.diffEmpty': {
    zh: '（这个提交没有可显示的 diff）',
    en: '(This commit has no diff to show)',
  },
  'git.commit.truncated': {
    zh: 'diff 内容过长，已截断显示',
    en: 'Diff is too long; only the beginning is shown',
  },
  'git.commit.binary': {
    zh: '二进制',
    en: 'binary',
  },
  'git.commit.old': {
    zh: '旧',
    en: 'Old',
  },
  'git.commit.new': {
    zh: '新',
    en: 'New',
  },
  'git.tab.worktrees': {
    zh: '工作树 {n}',
    en: 'Worktrees {n}',
  },
  'git.error.bare': {
    zh: '这是一个裸仓库（core.bare=true），没有可显示的工作区',
    en: 'This repository is bare (core.bare=true): there is no working tree to show',
  },
  'git.error.noWorktree': {
    zh: 'git 找到了仓库，但读不到它的工作区',
    en: 'git found a repository but could not read a working tree',
  },
  'git.error.notInstalled': {
    zh: '这台机器上找不到 git 命令',
    en: 'git is not installed on this machine',
  },
  'git.error.generic': {
    zh: '这个目录打不开 git 面板',
    en: 'The git panel cannot be opened for this directory',
  },
  'git.worktree.loading': {
    zh: '读取工作树…',
    en: 'Reading worktrees…',
  },
  'git.worktree.error': {
    zh: '读取工作树失败：{message}',
    en: 'Could not read worktrees: {message}',
  },
  'git.worktree.empty': {
    zh: '没有工作树',
    en: 'No worktrees',
  },
  'git.worktree.badge': {
    zh: '工作树',
    en: 'worktree',
  },
  'git.worktree.main': {
    zh: '主仓',
    en: 'main',
  },
  'git.worktree.current': {
    zh: '当前',
    en: 'current',
  },
  'git.worktree.managed': {
    zh: '面板创建',
    en: 'panel',
  },
  'git.worktree.remove': {
    zh: '移除',
    en: 'Remove',
  },
  'git.worktree.removeConfirm': {
    zh: '这个工作树有未提交的改动，仍要强制移除？',
    en: 'This worktree has uncommitted changes. Remove it anyway?',
  },
  'git.worktree.removeForce': {
    zh: '强制移除',
    en: 'Force remove',
  },
  'git.worktree.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'git.worktree.branchPlaceholder': {
    zh: '分支名，如 feat/panel',
    en: 'Branch name, e.g. feat/panel',
  },
  'git.worktree.basePlaceholder': {
    zh: '起点（分支或提交，默认 HEAD）',
    en: 'Start point (branch or commit, default HEAD)',
  },
  'git.worktree.create': {
    zh: '新建工作树',
    en: 'New worktree',
  },
  'git.worktree.created': {
    zh: '已新建工作树：{path}',
    en: 'Worktree created: {path}',
  },
  'git.worktree.removed': {
    zh: '已移除工作树：{path}',
    en: 'Worktree removed: {path}',
  },
  'git.worktree.removeFailed': {
    zh: '移除工作树失败：{message}',
    en: 'Could not remove the worktree: {message}',
  },
  'git.fab.title.worktree': {
    zh: 'Git 浮窗：{branch}（工作树，点击打开/收起，可拖动）',
    en: 'Git window: {branch} (worktree; click to open/close, drag to move)',
  },
  'git.fab.title.broken': {
    zh: 'Git 浮窗：{message}',
    en: 'Git window: {message}',
  },
  'context.project.moveFailedFallback': {
    zh: '移动失败，会话没有变化，请稍后重试。',
    en: 'The move failed and the session is unchanged. Try again.',
  },
  'context.project.registerAndMoveConfirm': {
    zh: '该目录还不是可写项目根。确认后会先登记它，再把会话移过去。',
    en: 'That directory is not a writable project root yet. If you continue, it is registered first, then the session moves there.',
  },
  'context.project.registeredButMoveFailed': {
    zh: '已登记为项目根，但会话移动失败：{message}',
    en: 'Registered it as a project root, but the session could not move: {message}',
  },
  'context.agent.title': {
    zh: '会话绑定的 agent',
    en: 'The agent bound to this session',
  },
  'context.agent.locked': {
    zh: 'agent 在创建会话时确定，如需换 agent 请新建会话。',
    en: 'The agent is fixed when the session is created — start a new session to use a different agent.',
  },
  'context.agent.none': {
    zh: '未记录',
    en: 'not recorded',
  },
  // T1091 — agent rebind (`PATCH /api/sessions/{id} {agent}`): 501 and 422 are
  // two different situations, never one generic "failed" line.
  'context.agent.switchTitle': {
    zh: '切换 agent',
    en: 'Switch agent',
  },
  'context.agent.switched': {
    zh: '已切换到 {agent}',
    en: 'Switched to {agent}',
  },
  'context.agent.switching': {
    zh: '正在切换…',
    en: 'Switching…',
  },
  'context.agent.unsupported.title': {
    zh: '此环境不支持切换 agent',
    en: 'This environment cannot switch agents',
  },
  'context.agent.unsupported.body': {
    zh: '当前 daemon 没有改绑会话 agent 的能力，没有可重试的操作；如需其它 agent 请新建会话。',
    en: 'This daemon has no hook to rebind a session’s agent, so retrying cannot help — start a new session to use a different agent.',
  },
  'context.agent.notAvailable.title': {
    zh: '该 agent 在此环境不可用',
    en: 'That agent is not available here',
  },
  'context.agent.notAvailable.body': {
    zh: '它被目录列出，但没有能服务会话的存储。请换一个可用的 agent：',
    en: 'It is listed by this daemon but cannot serve sessions here. Pick another available agent:',
  },
  'context.agent.failed': {
    zh: '切换 agent 失败：{message}',
    en: 'Could not switch agent: {message}',
  },
  'context.model.chip': {
    zh: '模型：{model}',
    en: 'Model: {model}',
  },
  'context.model.readonly': {
    zh: '该服务不支持在已有会话里切换模型',
    en: 'This service cannot switch the model of an open session',
  },
  'context.model.agentDisabled': {
    zh: '该 agent 不支持切换模型',
    en: 'This agent does not support switching models',
  },
  'context.model.choose': {
    zh: '切换模型',
    en: 'Switch model',
  },
  /* T818 — the three engine states. These are the only strings the closed
   * new-session UI renders; the virtual echo engine deliberately has none. */
  'engine.nini': {
    zh: 'Nini 主引擎',
    en: 'Nini main engine',
  },
  'engine.niniTitle': {
    zh: '内置 Nini 主引擎',
    en: 'The built-in Nini main engine',
  },
  'engine.model.agentManaged': {
    zh: '模型由该 agent 自己管理',
    en: 'This agent manages its own model',
  },
  'session.create.denied': {
    zh: '没有新建会话的权限，请联系主机在访客权限里开启。',
    en: 'You cannot create sessions. Ask the host to enable it in guest permissions.',
  },
  // T842 — `/api/info.effective.source`（host / code / user / default）诊断文案。
  'policy.source.host': {
    zh: '权限来源：主机（不受访客策略限制）',
    en: 'Permissions: host (not restricted by guest policy)',
  },
  'policy.source.code': {
    zh: '权限来源：此配对码的单独授权',
    en: 'Permissions: set for this pairing code',
  },
  'policy.source.user': {
    zh: '权限来源：用户模板',
    en: 'Permissions: set by the user template',
  },
  'policy.source.default': {
    zh: '权限来源：访客默认权限',
    en: 'Permissions: default guest permissions',
  },
  'context.steerHint': {
    zh: '⏎ 插话 · ⌘/Ctrl+Enter 排队',
    en: '⏎ steer · ⌘/Ctrl+Enter queue',
  },
  'context.steerHint.noQueue': {
    zh: '⏎ 插话',
    en: '⏎ steer',
  },
  'context.steerUnavailable': {
    zh: '该 agent 不支持运行中插话 · 回车将排队',
    en: 'This agent cannot be steered mid-turn · Enter queues',
  },
  'session.search.placeholder': {
    zh: '搜索会话',
    en: 'Search sessions',
  },
  'session.search.clear': {
    zh: '清空搜索',
    en: 'Clear search',
  },
  'session.search.hint': {
    zh: '继续加载以搜索更早',
    en: 'Load more to search older sessions',
  },
  'session.search.empty': {
    zh: '没有匹配的会话',
    en: 'No session matches',
  },
  // T651 — 本地搜索（按需索引 + 索引预算）的文案。搜索框原来的行为只是过滤
  // 「已加载的行」，这里把「本地搜到的子集」和「联网搜全部」分开说清楚。
  'session.search.localHeading': {
    zh: '本地消息',
    en: 'Local messages',
  },
  'session.search.all': {
    zh: '联网搜索全部',
    en: 'Search all online',
  },
  'session.search.allOffline': {
    zh: '离线：无法联网搜索全部',
    en: 'Offline: cannot search everything online',
  },
  'session.search.allUnsupported': {
    zh: '当前服务不支持全量搜索',
    en: 'This service does not support searching everything',
  },
  'session.search.allLoading': {
    zh: '正在联网搜索…',
    en: 'Searching online…',
  },
  'session.search.allFailed': {
    zh: '联网搜索失败：{reason}',
    en: 'Online search failed: {reason}',
  },
  'session.search.subsetEmpty': {
    zh: '本地还没有同步任何会话',
    en: 'No sessions synced locally yet',
  },
  'session.search.indexing': {
    zh: '索引中 {percent}%',
    en: 'Indexing {percent}%',
  },
  'session.search.degraded': {
    zh: '部分会话超出索引预算，已改用关键字扫描',
    en: 'Some sessions exceed the index budget and are scanned instead',
  },
  'session.search.tooShort': {
    zh: '至少输入 {count} 个字符',
    en: 'Type at least {count} characters',
  },
  'session.search.hitCount': {
    zh: '本地 {count} 条',
    en: '{count} local hits',
  },
  'session.search.budget': {
    zh: '索引预算 {budget} · 已用 {used}（{measured}）',
    en: 'Index budget {budget} · used {used} ({measured})',
  },
  'session.search.budgetNone': {
    zh: '索引已用 {used}（无预算上限）',
    en: 'Index used {used} (no ceiling)',
  },
  // T681-C — federated search page (multi-host). Every status is a 「这台怎么了」
  // claim, never 「没有结果」: `partial` + `skipped` say the list is short, not empty.
  'search.federated.title': {
    zh: '搜索所有主机',
    en: 'Search all hosts',
  },
  'search.federated.placeholder': {
    zh: '在每台主机上搜同一句话',
    en: 'Search the same phrase on every host',
  },
  'search.federated.submit': {
    zh: '合并搜索',
    en: 'Merged search',
  },
  'search.federated.heading': {
    zh: '合并结果',
    en: 'Merged results',
  },
  'search.federated.hostCount': {
    zh: '{count} 台',
    en: '{count} hosts',
  },
  'search.federated.statusBar': {
    zh: '主机状态',
    en: 'Host status',
  },
  'search.federated.status.ok': {
    zh: '正常',
    en: 'OK',
  },
  'search.federated.status.unavailable': {
    zh: '不可用',
    en: 'Unavailable',
  },
  'search.federated.status.exhausted': {
    zh: '仅单页扫描',
    en: 'Single-page scan',
  },
  'search.federated.status.truncated': {
    zh: '已截断',
    en: 'Truncated',
  },
  'search.federated.status.timeout': {
    zh: '超时',
    en: 'Timed out',
  },
  'search.federated.status.unsupported': {
    zh: '不支持',
    en: 'Unsupported',
  },
  'search.federated.status.unauthorized': {
    zh: '未授权',
    en: 'Unauthorized',
  },
  'search.federated.status.offline': {
    zh: '离线',
    en: 'Offline',
  },
  'search.federated.status.stuck': {
    zh: '翻页失效',
    en: 'Stuck',
  },
  'search.federated.status.error': {
    zh: '出错',
    en: 'Error',
  },
  'search.federated.degraded': {
    zh: '{status}（降级：{reason}）',
    en: '{status} (degraded: {reason})',
  },
  'search.federated.degraded.short_query': {
    zh: '关键词过短',
    en: 'short query',
  },
  'search.federated.degraded.no_fts5': {
    zh: '无全文索引',
    en: 'no full-text index',
  },
  'search.federated.degraded.like_fallback': {
    zh: '回退子串匹配',
    en: 'substring fallback',
  },
  'search.federated.partial': {
    zh: '部分结果：有主机没有完整作答，下面的空窗说明了缺的是哪台、哪段时间。',
    en: 'Partial results: some hosts did not answer fully. The gaps below say which host and which time range is missing.',
  },
  'search.federated.skipped': {
    zh: '缺数据：{host} 在 {from} 到 {to} 之间的结果缺失（这是「没取到」，不是「没有结果」）。',
    en: 'Missing data: results from {host} between {from} and {to} were not retrieved (this is "not fetched", not "no results").',
  },
  // T689 §25.9.1 — a terminal host that never contributed an anchor reports a
  // window with **both** ends unknown, which means the *whole* history is
  // missing. Filling both with 「最新」 would read like "nothing is missing", so
  // this case gets its own sentence instead of the range template.
  'search.federated.skippedAll': {
    zh: '缺数据：{host} 的整段结果都缺失（这是「没取到」，不是「没有结果」）。',
    en: 'Missing data: all results from {host} are missing (this is "not fetched", not "no results").',
  },
  'search.federated.edgeNewest': {
    zh: '最新',
    en: 'the newest',
  },
  'search.federated.duplicates': {
    zh: '更早的页可能会出现重复（已隐藏 {suppressed} 条重复，另有 {dropped} 条旧摘要被淘汰）。',
    en: 'Earlier pages may repeat (hid {suppressed} duplicate(s); {dropped} old digest(s) evicted).',
  },
  'search.federated.empty': {
    zh: '各台都没有匹配。',
    en: 'No matches on any host.',
  },
  'search.federated.loading': {
    zh: '合并中…',
    en: 'Merging…',
  },
  'search.federated.more': {
    zh: '加载更多',
    en: 'Load more',
  },
  'search.federated.error': {
    zh: '合并搜索失败：{reason}',
    en: 'Federated search failed: {reason}',
  },
  'search.federated.needHosts': {
    zh: '还没有配置多台主机（至少两台才合并）。',
    en: 'No multi-host setup yet (merging needs at least two hosts).',
  },
  'search.federated.open': {
    zh: '搜索所有主机（合并）',
    en: 'Search all hosts (merged)',
  },
  // T686 / T731 — 侧栏入口 + 「按 host 打开一条结果」。入口只在清单 ≥2 台时挂载；
  // T731 起点开**非当前主机**的行是「显式切连接 + 续聊」（R3-4 禁止的是**静默**换
  // 连接，不是用户点出来的切换），所以这一组文案讲的是「切换」而不是「只读预览」。
  'search.federated.sidebarEntry': {
    zh: '搜索所有主机（{count} 台）',
    en: 'Search all hosts ({count})',
  },
  'search.federated.open.title': {
    zh: '在 {host} 上打开这个会话',
    en: 'Open this session on {host}',
  },
  'search.federated.open.hostBadge': {
    zh: '在 {host}',
    en: 'on {host}',
  },
  'search.federated.switch.title': {
    zh: '切换到 {host}？',
    en: 'Switch to {host}?',
  },
  'search.federated.switch.reason': {
    zh: '这条会话在 {host} 上；只有切换到这个窗口的连接才能继续和它对话。',
    en: 'This session lives on {host}; continuing it means pointing this window at that machine.',
  },
  'search.federated.switch.running': {
    zh: '当前会话还有回合在运行。切走会断开它的事件流——这个窗口不会再收到这一回合的后续输出（回合本身仍在那台机器上跑）。',
    en: 'A turn is still running in the current session. Switching drops its event stream: this window will not receive the rest of that turn (it keeps running on that machine).',
  },
  'search.federated.switch.draft': {
    zh: '当前会话还有未发送的草稿。重建连接会重新挂载输入框，这段文字会丢。',
    en: 'The current session has an unsent draft. Rebuilding the connection remounts the composer, so that text is lost.',
  },
  'search.federated.switch.proceed': {
    zh: '仍然切换',
    en: 'Switch anyway',
  },
  'search.federated.switch.failed': {
    zh: '切换到 {host} 失败：{reason}（已回到原来的连接）',
    en: 'Could not switch to {host}: {reason} (back on the previous connection)',
  },
  'search.federated.switch.failedDetached': {
    zh: '切换到 {host} 失败：{reason}（没能回到原来的连接，请重新连接）',
    en: 'Could not switch to {host}: {reason} (the previous connection could not be restored — reconnect from the connect page)',
  },
  'search.federated.switch.sessionMissing': {
    zh: '已切换到 {host}，但这条会话不在它的列表里（可能已被删除，或不在首屏）。',
    en: 'Switched to {host}, but that session is not in its list (deleted, or not on the first page).',
  },
  'search.federated.open.noHost': {
    zh: '这条结果没有主机信息，无法确定在哪台机器上打开。',
    en: 'This result carries no host id, so there is no machine to open it on.',
  },
  'search.federated.open.missingHost': {
    zh: '{host} 不在当前清单里（可能已被移除），没有可用连接。',
    en: '{host} is not in the host list any more, so there is no connection for it.',
  },
  'search.federated.open.failed': {
    zh: '读取 {host} 上的会话失败：{reason}',
    en: 'Could not read the session on {host}: {reason}',
  },
  // T688 / R-2 — 多主机注册表（`lib/hosts.ts` + 设置页「远程主机」区）。
  // 文案纪律（ADR §8.5）：删除 = 「从本机清单移除」，绝不写「已断开访问」；
  // 作废凭据必须写明 `nini rotate` 会踢掉该机**全部**已配对客户端。
  'hosts.error.invalidBaseUrl': {
    zh: '地址要写成 http(s)://主机:端口',
    en: 'The address must be http(s)://host:port',
  },
  'hosts.error.invalidRelayUrl': {
    zh: '中继地址要写成 ws(s):// 或 http(s)://',
    en: 'The relay address must be ws(s):// or http(s)://',
  },
  'hosts.error.invalidCode': {
    zh: '配对码是 10 位（XXXXX-XXXXX）',
    en: 'A pairing code is 10 characters (XXXXX-XXXXX)',
  },
  'hosts.error.unauthorized': {
    zh: 'token 不对（401）：请在那台机上确认 token',
    en: 'Wrong token (401): check the token on that machine',
  },
  'hosts.error.unreachable': {
    zh: '连不上：地址、端口或网络不通',
    en: 'Unreachable: check the address, port and network',
  },
  'hosts.error.missingUserId': {
    zh: '这台机器版本过旧，无法稳定识别（需要 0.6 及以上的 daemon）',
    en: 'This machine is too old to be identified reliably (needs daemon 0.6 or newer)',
  },
  'hosts.error.targetChanged': {
    zh: '这台的地址从 {from} 变成了 {to}：确认替换，还是当作另一台？',
    en: 'This host moved from {from} to {to}: replace it, or treat it as another machine?',
  },
  'hosts.error.hostIdConflict': {
    zh: '主机 id 冲突（{hostId}），请报告',
    en: 'Host id conflict ({hostId}); please report it',
  },
  'hosts.error.limit': {
    zh: '清单上限 {limit} 台：先移除一台再添加',
    en: 'The list holds at most {limit} hosts; remove one first',
  },
  'hosts.dropped.session': {
    zh: '{count} 条会话级凭据已随标签关闭失效，已从清单移除',
    en: '{count} session-scoped credential(s) expired with the closed tab and were removed',
  },
  'hosts.corrupt': {
    zh: '本机主机清单无法读取，已按空清单处理（原数据未改动）',
    en: 'The local host list could not be read; it was ignored (the stored bytes are untouched)',
  },
  'settings.hosts.title': {
    zh: '远程主机',
    en: 'Remote hosts',
  },
  'settings.hosts.hint': {
    zh: '本窗口的清单（最多 8 台）。这是「额外的几台」，当前连接仍在连接页管理。',
    en: 'This window’s list (up to 8). These are the extras; the current connection stays on the connect page.',
  },
  'settings.hosts.empty': {
    zh: '还没有添加其它主机。',
    en: 'No other hosts added yet.',
  },
  'settings.hosts.current': {
    zh: '当前连接',
    en: 'Current connection',
  },
  'settings.hosts.target': {
    zh: '地址',
    en: 'Target',
  },
  'settings.hosts.searchable': {
    zh: '可合并搜索',
    en: 'Searchable',
  },
  'settings.hosts.notSearchable': {
    zh: '不支持合并搜索',
    en: 'No merged search',
  },
  'settings.hosts.remove': {
    zh: '从本机清单移除',
    en: 'Remove from this list',
  },
  'settings.hosts.removeHint': {
    zh: '只删除本机记录，远端凭据仍然有效：要作废请在那台机执行 nini rotate —— 会断开该机上所有已配对的客户端，需要重新配对。',
    en: 'Removes the local record only; the remote credential stays valid. To revoke it, run nini rotate on that machine — it disconnects every paired client there and they must pair again.',
  },
  'settings.hosts.clear': {
    zh: '清空本机所有远程凭据',
    en: 'Forget all remote credentials on this machine',
  },
  'settings.hosts.clearHint': {
    zh: '清空本窗口清单、两条秘密表与备份（不动「当前连接」）。远端凭据不会因此失效，作废方式同上。',
    en: 'Clears this window’s list, both secret tables and the backup (the current connection stays). Remote credentials remain valid; revoke them as described above.',
  },
  'settings.hosts.addTitle': {
    zh: '添加一台主机',
    en: 'Add a host',
  },
  'settings.hosts.addDirect': {
    zh: '直连',
    en: 'Direct',
  },
  'settings.hosts.addRelay': {
    zh: '配对码',
    en: 'Pairing code',
  },
  'settings.hosts.baseUrl': {
    zh: '地址（http://主机:4096）',
    en: 'Address (http://host:4096)',
  },
  'settings.hosts.token': {
    zh: 'token',
    en: 'token',
  },
  'settings.hosts.relayUrl': {
    zh: '中继地址',
    en: 'Relay address',
  },
  'settings.hosts.code': {
    zh: '配对码 XXXXX-XXXXX',
    en: 'Pairing code XXXXX-XXXXX',
  },
  'settings.hosts.label': {
    zh: '显示名（可选）',
    en: 'Display name (optional)',
  },
  'settings.hosts.persistSession': {
    zh: '凭据只留到关闭标签（会话级）',
    en: 'Keep the credential until this tab closes (session only)',
  },
  'settings.hosts.add': {
    zh: '探测并添加',
    en: 'Probe and add',
  },
  'settings.hosts.adding': {
    zh: '探测中…',
    en: 'Probing…',
  },
  'settings.hosts.added': {
    zh: '已加入清单：{label}',
    en: 'Added to the list: {label}',
  },
  'settings.hosts.removed': {
    zh: '已从本机清单移除（远端凭据仍然有效）',
    en: 'Removed from this list (the remote credential is still valid)',
  },
  'settings.hosts.cleared': {
    zh: '已清空本机远程凭据（远端凭据仍然有效）',
    en: 'All remote credentials were forgotten here (they are still valid remotely)',
  },
  'settings.hosts.confirmReplace': {
    zh: '确认替换地址',
    en: 'Replace the address',
  },
  'settings.hosts.keepOther': {
    zh: '取消',
    en: 'Cancel',
  },
  'session.local.synced': {
    zh: '本地已同步 {count} 个会话',
    en: '{count} sessions synced locally',
  },
  'session.local.offline': {
    zh: '离线中：联网后可搜索更多',
    en: 'Offline: reconnect to search more',
  },
  // T656: 离线且本地一条都没同步过 —— 明确文案，不是转圈/骨架。
  'session.local.unsynced': {
    zh: '离线：本地还没有可用的会话缓存',
    en: 'Offline: no sessions cached locally yet',
  },
  // T656: 「加载更多 / 同步中」的非阻塞小圆点（title 文案）。
  'session.sync.loading': {
    zh: '正在同步更早的会话',
    en: 'Syncing older sessions',
  },
  'session.filter.agentMenu': {
    zh: '选择 Agent',
    en: 'Choose an agent',
  },
  'session.filter.agentKey': {
    zh: 'Agent',
    en: 'Agent',
  },
  'session.filter.allAgents': {
    zh: '所有 agent',
    en: 'All agents',
  },
  'session.filter.core': {
    zh: '主引擎',
    en: 'Primary',
  },
  'session.filter.empty': {
    zh: '该过滤条件下没有会话',
    en: 'No sessions match these filters',
  },
  'session.filter.clearAll': {
    zh: '显示全部',
    en: 'Show all',
  },
  'session.empty': {
    zh: '还没有会话',
    en: 'No sessions yet',
  },
  'session.group.today': {
    zh: '今天',
    en: 'Today',
  },
  'session.group.yesterday': {
    zh: '昨天',
    en: 'Yesterday',
  },
  'session.group.pinned': {
    zh: '置顶',
    en: 'Pinned',
  },
  'session.pin': {
    zh: '置顶',
    en: 'Pin',
  },
  'session.unpin': {
    zh: '取消置顶',
    en: 'Unpin',
  },
  'session.pinAria': {
    zh: '置顶会话「{title}」',
    en: 'Pin the session “{title}”',
  },
  'session.unpinAria': {
    zh: '取消置顶会话「{title}」',
    en: 'Unpin the session “{title}”',
  },
  'session.pinDone': {
    zh: '已置顶「{title}」',
    en: 'Pinned “{title}”',
  },
  'session.unpinDone': {
    zh: '已取消置顶「{title}」',
    en: 'Unpinned “{title}”',
  },
  'session.pinFailed': {
    zh: '置顶失败：{message}',
    en: 'Could not pin the session: {message}',
  },
  'session.unpinFailed': {
    zh: '取消置顶失败：{message}',
    en: 'Could not unpin the session: {message}',
  },
  /* Contract §35: PATCH /api/sessions/{id}. Hidden when the connected service
     does not advertise `sessions.rename` (an older daemon). */
  'session.rename': {
    zh: '重命名',
    en: 'Rename',
  },
  'session.renameTitle': {
    zh: '重命名会话',
    en: 'Rename session',
  },
  'session.renameAria': {
    zh: '重命名会话「{title}」',
    en: 'Rename the session “{title}”',
  },
  'session.renameLabel': {
    zh: '会话标题',
    en: 'Session title',
  },
  'session.renamePlaceholder': {
    zh: '输入新的会话标题',
    en: 'Enter a new session title',
  },
  'session.renameEmpty': {
    zh: '标题不能为空',
    en: 'A title is required',
  },
  'session.renameHint': {
    zh: '只改标题，不会移动会话、清空消息或中止正在运行的回合。',
    en: 'Only the title changes: the row keeps its place, its messages and any running turn.',
  },
  'session.renameSave': {
    zh: '保存',
    en: 'Save',
  },
  'session.renameSaving': {
    zh: '保存中…',
    en: 'Saving…',
  },
  'session.renameDone': {
    zh: '已重命名为「{title}」',
    en: 'Renamed to “{title}”',
  },
  'session.renameFailed': {
    zh: '重命名失败：{message}',
    en: 'Could not rename the session: {message}',
  },
  'session.renameFailedFallback': {
    zh: '请稍后重试',
    en: 'Try again shortly',
  },
  'session.renameInvalid': {
    zh: '标题需为 1–200 个字符',
    en: 'A title must be 1–200 characters',
  },
  'session.renameMissing': {
    zh: '会话已不存在',
    en: 'The session no longer exists',
  },
  'session.renameUnsupported': {
    zh: '该服务版本不支持重命名，请升级',
    en: 'This service version cannot rename sessions — upgrade it',
  },
  'session.loadFailed': {
    zh: '加载失败',
    en: 'Could not load sessions',
  },
  // T730：这一页没读到 ⇒ 「本机副本」标记也可能不是最新（保守失败，不落库）。
  'session.loadFailedStale': {
    zh: '本机副本标记可能不是最新：这一页没读到',
    en: 'Local-copy marks may be out of date — this page failed to load',
  },
  // T730 / ADR §8.1：行上那枚 pill 与它的 tooltip（「可能不是最新」必须出现在
  // 会话行自己身上，不能只靠会话页）。
  'session.replica.badge': {
    zh: '仅本地副本',
    en: 'Local copy',
  },
  'session.replica.title': {
    zh: '这是本机保存的副本，可能不是最新',
    en: 'Saved on this device — it may not be the latest',
  },
  'session.actions': {
    zh: '更多操作',
    en: 'More actions',
  },
  'session.footer': {
    zh: '项目 · 连接 · 模型',
    en: 'Project · connection · model',
  },
  'app.noSession': {
    zh: '未选择会话',
    en: 'No session selected',
  },
  'app.openSessions': {
    zh: '打开会话列表',
    en: 'Open the session list',
  },
  'app.filesTerminal': {
    zh: '文件与终端',
    en: 'Files and terminal',
  },
  'app.mockBadgeTitle': {
    zh: '内置假数据，不连接后端',
    en: 'Built-in fake data; no backend connection',
  },
  'app.relayBadgeTitle': {
    zh: '事件流与全部 REST 调用都经 relay 桥接',
    en: 'The event stream and every REST call are bridged through the relay',
  },
  'app.relayPending': {
    zh: '配对中',
    en: 'Pairing',
  },
  'app.relayAlert.before': {
    zh: '中继连接已断开{detail}。重试会自动重连；如果配对码已过期，请回 service 侧重新 ',
    en: 'The relay link dropped{detail}. Retries reconnect automatically; if the code expired, run ',
  },
  'app.relayAlert.after': {
    zh: '。',
    en: ' on the service machine.',
  },
  'app.relayAlert.detail': {
    zh: '：{detail}',
    en: ': {detail}',
  },
  'app.repair': {
    zh: '重新配对',
    en: 'Pair again',
  },
  // P1 离线只读模式横幅（`AppLayout`，bootstrap 失败但本地层有会话行时）。
  'app.offlineBanner.title': {
    zh: '离线模式',
    en: 'Offline mode',
  },
  'app.offlineBanner.detail': {
    zh: '仅显示本地已同步的会话，正文仅限打开过的会话',
    en: 'Only locally synced sessions are shown; transcripts are limited to sessions opened before',
  },
  'app.offlineBanner.retry': {
    zh: '重试连接',
    en: 'Retry connection',
  },
  'app.offlineBanner.switch': {
    zh: '切换连接',
    en: 'Switch connection',
  },
  // P2 server_id 切换提示（`localColdStart.syncIdentity` → `bootstrap` 一次性 notify）。
  'local.serverSwitch': {
    zh: '已切换数据源：本地缓存属于另一个服务（旧缓存未删除）',
    en: 'Data source switched: the local cache belongs to another service (old cache kept)',
  },
  'app.collapsePanel': {
    zh: '收起面板',
    en: 'Hide panel',
  },
  'app.disconnectShort': {
    zh: '断开',
    en: 'Disconnect',
  },
  'app.connecting.mock': {
    zh: '准备 mock 数据…',
    en: 'Preparing mock data…',
  },
  'app.connecting.restore': {
    zh: '恢复上次连接…',
    en: 'Restoring the last connection…',
  },
  // T731 — 显式切连接（`lib/federatedOpen.switchTo`）期间整屏是 boot 骨架；文案
  // 必须说清「这是你点的那一下」，不能和掉线重连混为一谈。
  'app.switching': {
    zh: '正在切换到 {host}…',
    en: 'Switching to {host}…',
  },
  'app.panelFiles': {
    zh: '文件',
    en: 'Files',
  },
  'app.panelTerminal': {
    zh: '终端',
    en: 'Terminal',
  },
  'mode.details': {
    zh: '连接详情',
    en: 'Connection details',
  },
  'mode.close': {
    zh: '关闭连接详情',
    en: 'Close connection details',
  },
  'mode.hostWindow': {
    zh: '本机窗口',
    en: 'Host window',
  },
  'mode.clientWindow': {
    zh: '远程窗口',
    en: 'Client window',
  },
  'mode.project': {
    zh: '项目',
    en: 'Project',
  },
  'mode.port': {
    zh: '端口',
    en: 'Port',
  },
  'mode.token': {
    zh: 'Token',
    en: 'Token',
  },
  'mode.relay': {
    zh: '中继',
    en: 'Relay',
  },
  'mode.relayOn': {
    zh: '已启用',
    en: 'Enabled',
  },
  'mode.relayOff': {
    zh: '未使用',
    en: 'Not used',
  },
  'mode.terminalHint': {
    zh: '在本机终端打开：',
    en: 'Open in a local terminal:',
  },
  'mode.connectedTo': {
    zh: '连接到',
    en: 'Connected to',
  },
  'mode.machine': {
    zh: '机器',
    en: 'Machine',
  },
  'mode.status': {
    zh: '状态',
    en: 'Status',
  },
  'mode.disconnect': {
    zh: '断开连接',
    en: 'Disconnect',
  },
  'mode.connectRemote': {
    zh: '连接远程…',
    en: 'Connect to remote…',
  },
  'mode.connectRemoteHint': {
    zh: '在新窗口连接另一台机器，本机服务保持运行',
    en: 'Connect another machine in a new window; this service keeps running',
  },
  'mode.connectRemoteFailed': {
    zh: '无法打开远程窗口：',
    en: 'Could not open the remote window: ',
  },
  'mode.switch': {
    zh: '窗口角色',
    en: 'Window role',
  },
  'mode.switch.host': {
    zh: '本机',
    en: 'Host',
  },
  'mode.switch.client': {
    zh: '远程',
    en: 'Remote',
  },
  'mode.switch.toHost': {
    zh: '回到本机窗口',
    en: 'Go to the host window',
  },
  'mode.switch.toRemote': {
    zh: '连接远程机器',
    en: 'Connect to a remote machine',
  },
  'mode.switch.hostFailed': {
    zh: '无法打开本机窗口：',
    en: 'Could not open the host window: ',
  },
  'mode.direct': {
    zh: '直连',
    en: 'Direct',
  },
  'machines.title': {
    zh: '远程机器',
    en: 'Remote machines',
  },
  'machines.aria': {
    zh: '切换远程机器',
    en: 'Switch remote machine',
  },
  'machines.close': {
    zh: '关闭远程机器',
    en: 'Close remote machines',
  },
  'machines.openHint': {
    zh: '已打开，点击切到那个窗口',
    en: 'Open — click to bring that window forward',
  },
  'machines.pairedHint': {
    zh: '点击打开或聚焦这个远程窗口',
    en: 'Click to open or focus this remote window',
  },
  'machines.expiredHint': {
    zh: '配对已过期，需要新的配对码',
    en: 'Pairing expired — a new pairing code is needed',
  },
  'machines.empty': {
    zh: '还没有已配对的机器，用配对码连接一次后会记住',
    en: 'No paired machines yet. Connect once with a pairing code and it is remembered.',
  },
  'machines.connect': {
    zh: '用配对码连接…',
    en: 'Connect with a pairing code…',
  },
  'machines.lastUsed': {
    zh: '最近使用 {when}',
    en: 'Last used {when}',
  },
  'machines.never': {
    zh: '未使用',
    en: 'Never used',
  },
  'machines.failed': {
    zh: '无法打开远程窗口：',
    en: 'Could not open the remote window: ',
  },
  'machines.focusFailed': {
    zh: '无法聚焦远程窗口：',
    en: 'Could not focus the remote window: ',
  },
  'machines.loadFailed': {
    zh: '无法读取已配对的机器',
    en: 'Could not load the paired machines',
  },
  'app.disconnectConfirm': {
    zh: '断开与这台机器的连接？',
    en: 'Disconnect from this machine?',
  },
  'app.more': {
    zh: '更多操作',
    en: 'More actions',
  },
  'app.moreModel': {
    zh: '模型',
    en: 'Model',
  },
  'app.moreTheme': {
    zh: '主题',
    en: 'Theme',
  },
  'app.moreMachine': {
    zh: '切换机器',
    en: 'Switch machine',
  },
  'narrow.aria': {
    zh: '窄屏顶栏',
    en: 'Narrow top bar',
  },
  'narrow.backAria': {
    zh: '返回会话列表',
    en: 'Back to the session list',
  },
  'narrow.connection.unknown': {
    zh: '未知机器',
    en: 'Unknown machine',
  },
  'narrow.connection.aria': {
    zh: '当前连接：{name}（点击切换机器）',
    en: 'Connected to {name} (switch machine)',
  },
  'remote.title': {
    zh: '连接远程',
    en: 'Connect to a remote machine',
  },
  'remote.tab.direct': {
    zh: '直连',
    en: 'Direct',
  },
  'remote.tab.relay': {
    zh: '中继',
    en: 'Relay',
  },
  'remote.field.baseUrl': {
    zh: 'Service 地址',
    en: 'Service URL',
  },
  'remote.field.token': {
    zh: 'Token',
    en: 'Token',
  },
  'remote.field.relayUrl': {
    zh: '中继地址',
    en: 'Relay URL',
  },
  'remote.field.code': {
    zh: '配对码',
    en: 'Pairing code',
  },
  'remote.field.tokenHint': {
    zh: '远程机器上的 ~/.nini/token',
    en: 'The token on the remote machine: ~/.nini/token',
  },
  'remote.field.codeHint': {
    zh: '在远程机器上运行 nini pair 获取',
    en: 'Run nini pair on the remote machine',
  },
  'remote.recent': {
    zh: '最近远程',
    en: 'Recent remotes',
  },
  'remote.recentEmpty': {
    zh: '还没有连接过的远程',
    en: 'No remotes yet',
  },
  'remote.recent.fill': {
    zh: '填入右侧表单（可改 token / 配对码）',
    en: 'Fill the form (edit the token or code)',
  },
  'remote.recent.connect': {
    zh: '连接',
    en: 'Connect',
  },
  'remote.recent.connectHint': {
    zh: '直接用这条记录打开远程窗口',
    en: 'Open the remote window with this record',
  },
  'pairing.title': {
    zh: '已配对的远程',
    en: 'Paired remotes',
  },
  'pairing.empty': {
    zh: '还没有配对过的远程。输入配对码连接一次后会自动记住。',
    en: 'No paired remotes yet. Connect once with a pairing code and this machine is remembered.',
  },
  'pairing.paired': {
    zh: '已配对',
    en: 'Paired',
  },
  'pairing.expired': {
    zh: '已过期',
    en: 'Expired',
  },
  'pairing.connectHint': {
    zh: '用保存的凭证直接连接（不需要配对码）',
    en: 'Connect with the saved credential (no pairing code needed)',
  },
  'pairing.expiredHint': {
    zh: '配对已过期：需要新的配对码（在远程机器上运行 nini pair）。',
    en: 'This pairing expired: a new pairing code is needed (run nini pair on the remote machine).',
  },
  'pairing.rekey': {
    zh: '更新',
    en: 'Update',
  },
  'pairing.rekeyHint': {
    zh: '输入新的配对码后连接，会更新这条配对（token 与到期时间）。',
    en: 'Enter a new pairing code and connect: this pairing’s token and expiry are updated.',
  },
  'pairing.rename': {
    zh: '重命名',
    en: 'Rename',
  },
  'pairing.renameSave': {
    zh: '保存',
    en: 'Save',
  },
  'pairing.delete': {
    zh: '删除',
    en: 'Delete',
  },
  'remote.submit': {
    zh: '在远程窗口打开',
    en: 'Open in a remote window',
  },
  'remote.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'remote.error.directUrl': {
    zh: '请填写 URL，例如 http://mac-mini.local:4096',
    en: 'Enter a URL, e.g. http://mac-mini.local:4096',
  },
  'remote.error.relayUrl': {
    zh: '请填写中继地址，例如默认的 relay.flygpt.cc，或你的自托管地址',
    en: 'Enter a relay URL, e.g. the default relay.flygpt.cc or your self-hosted one',
  },
  'remote.error.code': {
    zh: '配对码是 10 位字母数字（XXXXX-XXXXX）',
    en: 'A pairing code is 10 letters or digits (XXXXX-XXXXX)',
  },
  'project.title': {
    zh: '选择一个项目',
    en: 'Choose a project',
  },
  'project.body': {
    zh: '本机窗口要知道服务在哪个项目里运行。选择之后才会启动本机服务，现在什么都没在跑。',
    en: 'A host window needs a project before it can start this machine’s service. Nothing is running yet.',
  },
  'project.choose': {
    zh: '选择项目目录…',
    en: 'Choose a project folder…',
  },
  'project.recent': {
    zh: '最近项目',
    en: 'Recent projects',
  },
  'project.recentEmpty': {
    zh: '这台机器还没有最近项目',
    en: 'No recent projects on this machine',
  },
  'project.open': {
    zh: '打开',
    en: 'Open',
  },
  'project.opening': {
    zh: '正在打开…',
    en: 'Opening…',
  },
  'project.failed': {
    zh: '无法选择项目：',
    en: 'Could not choose a project: ',
  },
  'project.none': {
    zh: '未选择项目',
    en: 'No project',
  },
  'lang.group': {
    zh: '语言',
    en: 'Language',
  },
  'lang.zh': {
    zh: '中文',
    en: 'Chinese',
  },
  'lang.en': {
    zh: 'English',
    en: 'English',
  },
  'lang.switchTo': {
    zh: '切换到{lang}',
    en: 'Switch to {lang}',
  },
  'lang.current': {
    zh: '当前语言：{lang}',
    en: 'Current language: {lang}',
  },
  'theme.toggle': {
    zh: '主题：{mode} · 点击切换到{next}',
    en: 'Theme: {mode} · click to switch to {next}',
  },
  'theme.current': {
    zh: '当前：{mode}',
    en: 'Current: {mode}',
  },
  'appearance.title': {
    zh: '外观',
    en: 'Appearance',
  },
  'appearance.menu': {
    zh: '外观选项',
    en: 'Appearance options',
  },
  'theme.light': {
    zh: '浅色',
    en: 'Light',
  },
  'theme.dark': {
    zh: '深色',
    en: 'Dark',
  },
  'theme.system': {
    zh: '跟随系统',
    en: 'Follow system',
  },
  'connect.title': {
    zh: '先连上一台机器',
    en: 'Connect a machine first',
  },
  // `docs/brand/POSITIONING-v2.md` §0 一句话（四端统一用原句，勿改写）。
  'connect.subtitle': {
    zh: 'Agent 留在你的机器上，会话跟着你走。',
    en: 'Your agent stays on your machine. The session goes with you.',
  },
  'connect.mode': {
    zh: '连接方式',
    en: 'Connection mode',
  },
  'connect.mode.direct': {
    zh: '直连',
    en: 'Direct',
  },
  'connect.mode.relay': {
    zh: '中继（NAT 穿透）',
    en: 'Relay (NAT traversal)',
  },
  'connect.field.baseUrl': {
    zh: 'Service 地址',
    en: 'Service URL',
  },
  'connect.field.baseUrlHint': {
    zh: 'Vite dev 下可留空走同源代理（/api、/ws、/health 已转发到 127.0.0.1:4096）',
    en: 'In Vite dev you can leave this empty to use the same-origin proxy (/api, /ws and /health are forwarded to 127.0.0.1:4096).',
  },
  'connect.field.token': {
    zh: 'Token',
    en: 'Token',
  },
  'connect.field.tokenPlaceholder': {
    zh: '~/.nini/workspaces/default/token 的内容',
    en: 'contents of ~/.nini/workspaces/default/token',
  },
  'connect.field.tokenHint': {
    zh: '读取方式（多工作区默认工作区）：',
    en: 'Read it with (default workspace in a multi-workspace layout):',
  },
  'connect.field.relayUrl': {
    zh: 'Relay 地址',
    en: 'Relay URL',
  },
  'connect.field.relayUrlHint': {
    zh: '默认 relay.flygpt.cc；自托管可改成自己的地址，清空后需填写才能连接（客户端会自动接 /v1/client?h=…）。',
    en: 'Defaults to relay.flygpt.cc; use your own self-hosted address — a cleared field must be filled before connecting (the client appends /v1/client?h=…).',
  },
  'connect.field.code': {
    zh: '配对码',
    en: 'Pairing code',
  },
  'connect.field.codeHint.before': {
    zh: '在 service 所在机器执行 ',
    en: 'Run ',
  },
  'connect.field.codeHint.after': {
    zh: ' 取 10 位码（形如 XXXXX-XXXXX），300 秒内有效；旧的 6 位数字码仍可用。配对链路端到端加密，relay 只看到密文。',
    en: ' on the service machine to get a 10-character code (like XXXXX-XXXXX), valid for 300 s; the legacy 6-digit code still works. The pairing link is end-to-end encrypted and the relay only sees ciphertext.',
  },
  'connect.submit': {
    zh: '连接',
    en: 'Connect',
  },
  'connect.submit.relay': {
    zh: '通过中继连接',
    en: 'Connect through relay',
  },
  'connect.submit.busy': {
    zh: '连接中…',
    en: 'Connecting…',
  },
  'connect.status.relay': {
    zh: '正在连接 relay 并等待机器路由…',
    en: 'Connecting to the relay and waiting for the machine route…',
  },
  'connect.status.direct': {
    zh: '正在校验 /health 与 /api/info…',
    en: 'Checking /health and /api/info…',
  },
  'connect.or': {
    zh: '或者',
    en: 'or',
  },
  'connect.mock.enter': {
    zh: '进入 Mock 演示（无需后端）',
    en: 'Open the mock demo (no backend)',
  },
  'connect.clientTitle': {
    zh: '连接远程',
    en: 'Connect to a remote machine',
  },
  'connect.clientSubtitle': {
    zh: '作为客户端连到另一台运行 Nini 的机器；这个窗口不会启动本机服务。',
    en: 'Use this window as a client for a machine that runs Nini; it never starts a local service.',
  },
  'connect.choice.title': {
    zh: '这是一个远程地址',
    en: 'This is a remote address',
  },
  'connect.choice.body': {
    zh: '本机窗口不会静默切到远程。选一个：',
    en: 'A host window never switches silently. Pick one:',
  },
  'connect.choice.newWindow': {
    zh: '在新窗口作为客户端打开',
    en: 'Open in a new client window',
  },
  'connect.choice.stopSwitch': {
    zh: '停止本机并切换（需确认）',
    en: 'Stop local service and switch (asks first)',
  },
  'connect.choice.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'connect.choice.stopConfirm': {
    zh: '停止本机 nini-service 并打开远程客户端窗口？正在进行的会话会中断。',
    en: 'Stop the local nini-service and open the remote client window? Running turns will be interrupted.',
  },
  'connect.choice.opened': {
    zh: '已在新窗口作为客户端打开。',
    en: 'Opened in a new client window.',
  },
  'connect.mock.busy': {
    zh: '准备假数据…',
    en: 'Preparing fake data…',
  },
  'connect.error.relayUrlRequired': {
    zh: '请填写 relay 地址，例如默认的 relay.flygpt.cc，或你的自托管地址',
    en: 'Enter a relay URL, for example the default relay.flygpt.cc or your self-hosted one',
  },
  'connect.error.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'file.empty.title': {
    zh: '工作区为空',
    en: 'This workspace is empty',
  },
  'file.loading': {
    zh: '加载中…',
    en: 'Loading…',
  },
  'file.treeError': {
    zh: '读取文件树失败：{message}',
    en: 'Could not read the file tree: {message}',
  },
  'file.outsideWorkspace': {
    zh: '这个会话的目录 {path} 不在工作区或已注册项目内，已改为显示工作区。可在终端运行 `nini workspace add {path}` 把它加进来。',
    en: 'This session runs in {path}, outside the daemon workspace and registered projects, so the workspace is shown instead. Run `nini workspace add {path}` to include it.',
  },
  'file.refresh': {
    zh: '刷新文件树',
    en: 'Refresh the file tree',
  },
  'file.back': {
    zh: '返回文件树',
    en: 'Back to the file tree',
  },
  'file.tabs.preview': {
    zh: '预览',
    en: 'Preview',
  },
  'file.tabs.edit': {
    zh: '编辑',
    en: 'Edit',
  },
  'file.tabs.diff': {
    zh: '工作区 diff',
    en: 'Workspace diff',
  },
  'file.unsaved': {
    zh: '未保存改动',
    en: 'Unsaved changes',
  },
  'file.unsavedHint': {
    zh: '查看编辑器里尚未保存的改动',
    en: 'Show the changes the editor has not saved yet',
  },
  'file.unsavedTooLarge': {
    zh: '改动太大，浏览器里没有生成逐行 diff。保存后可以看「工作区 diff」。',
    en: 'These changes are too large to diff line by line here. Save, then check the workspace diff.',
  },
  'file.reload': {
    zh: '重新加载',
    en: 'Reload',
  },
  'file.saved': {
    zh: '已保存（hash 已更新）',
    en: 'Saved (hash updated)',
  },
  'file.saveFailed': {
    zh: '保存失败：{message}',
    en: 'Save failed: {message}',
  },
  'file.diffFailed': {
    zh: '读取 diff 失败：{message}',
    en: 'Could not read the diff: {message}',
  },
  'file.diff.empty': {
    zh: '没有未提交的改动。',
    en: 'No uncommitted changes.',
  },
  'file.meta': {
    zh: '{chars} 字符 · hash {hash}',
    en: '{chars} characters · hash {hash}',
  },
  'file.tooLarge': {
    zh: '{hint}（{size} MiB > 2 MiB 上限）',
    en: '{hint} ({size} MiB > the 2 MiB limit)',
  },
  'terminal.connecting': {
    zh: '连接终端…',
    en: 'Connecting the terminal…',
  },
  'terminal.ready': {
    zh: '终端已连接',
    en: 'Terminal connected',
  },
  'terminal.disconnected': {
    zh: '终端已断开',
    en: 'Terminal disconnected',
  },
  'terminal.error': {
    zh: '终端不可用',
    en: 'Terminal unavailable',
  },
  'terminal.clear': {
    zh: '清屏',
    en: 'Clear screen',
  },
  'terminal.reconnect': {
    zh: '重连终端',
    en: 'Reconnect the terminal',
  },
  'terminal.exit': {
    zh: 'pty 进程已退出（code={code}）',
    en: 'The pty process exited (code={code})',
  },
  'terminal.dropped': {
    zh: 'pty 连接已断开',
    en: 'The pty link dropped',
  },
  'model.choose': {
    zh: '选择模型',
    en: 'Choose a model',
  },
  'model.none': {
    zh: '未配置',
    en: 'Not configured',
  },
  'model.currentAria': {
    zh: '当前模型：{model}，点击切换',
    en: 'Current model: {model}. Click to switch',
  },
  'model.envSuffix': {
    zh: '环境变量',
    en: 'Environment variable',
  },
  'model.demoTag': {
    zh: '演示',
    en: 'Demo',
  },
  'model.search': {
    zh: '搜索模型 / provider…',
    en: 'Search models / providers…',
  },
  'model.searchAria': {
    zh: '搜索模型',
    en: 'Search models',
  },
  'model.keys': {
    zh: 'Enter 选择 · Esc 关闭',
    en: 'Enter to pick · Esc to close',
  },
  'model.loading': {
    zh: '正在读取模型目录…',
    en: 'Loading the model catalogue…',
  },
  'model.switching': {
    zh: '切换中…',
    en: 'Switching…',
  },
  'model.reasoning': {
    zh: '推理',
    en: 'reasoning',
  },
  'model.noKey': {
    zh: '未配置 key',
    en: 'No key configured',
  },
  'model.noKeyTitle': {
    zh: 'providers.json 里没有 key，也没有约定环境变量',
    en: 'No key in providers.json and no matching environment variable',
  },
  'model.noCatalogue': {
    zh: '当前 service 未提供模型目录（{error}）。',
    en: 'This service does not expose a model catalogue ({error}).',
  },
  'model.upgrade.before': {
    zh: '升级 service 或运行 ',
    en: 'Upgrade the service, or run ',
  },
  'model.upgrade.after': {
    zh: '。',
    en: '.',
  },
  'model.importHint.before': {
    zh: '运行 ',
    en: 'Run ',
  },
  'model.importHint.middle': {
    zh: ' 导入，或编辑 ',
    en: ' to import, or edit ',
  },
  'model.importHint.after': {
    zh: '。',
    en: '.',
  },
  'model.importProvider.before': {
    zh: '运行 ',
    en: 'Run ',
  },
  'model.importProvider.after': {
    zh: ' 导入 provider。',
    en: ' to import a provider.',
  },
  'model.unset': {
    zh: '（未设置）',
    en: '(not set)',
  },
  'model.footerNote': {
    zh: '凭据只报告 has_key，永不返回给客户端',
    en: 'Credentials are only reported as has_key and never returned to the client',
  },
  'model.envNote.before': {
    zh: '当前由 ',
    en: 'Overridden by ',
  },
  'model.envNote.after': {
    zh: ' 覆盖；选中后会写入 providers.json 并立即生效，但重启后环境变量仍优先。',
    en: '; picking a model writes providers.json and applies immediately, but the environment still wins after a restart.',
  },
  'model.echoTitle': {
    zh: '还没有真实模型',
    en: 'No real model yet',
  },
  'model.echo.body': {
    zh: '当前是演示引擎，不会真正推理。',
    en: 'This is the demo engine; it does not reason.',
  },
  'model.switchDone': {
    zh: '已切换到 {model}',
    en: 'Switched to {model}',
  },
  'model.sessionOnlyNote': {
    zh: '该服务不支持在已有会话里切换模型：下面的选择只影响新建会话。',
    en: 'This service cannot switch an open conversation; picks below only affect new sessions.',
  },
  'model.defaultOnlyDone': {
    zh: '已设为默认模型 {model}，仅对新建会话生效',
    en: 'Default model set to {model}; it applies to new sessions only',
  },
  'model.invalidRef': {
    zh: '模型引用格式不对，需要 provider/model。',
    en: 'That model reference is malformed — expected provider/model.',
  },
  'model.notFound': {
    zh: '模型目录里没有这个模型（或该 provider 没有列出它）。',
    en: 'The catalogue has no such model (or the provider does not list it).',
  },
  'model.switchUnsupported': {
    zh: '该服务版本不支持在已有会话里切换模型，请升级。',
    en: 'This service cannot switch a conversation’s model; please upgrade it.',
  },
  'model.sessionMissing': {
    zh: '会话已不存在。',
    en: 'That conversation no longer exists.',
  },
  'model.switchFailed': {
    zh: '切换模型失败：{message}',
    en: 'Could not switch the model: {message}',
  },
  'model.switchFailedFallback': {
    zh: '切换模型失败',
    en: 'Could not switch the model',
  },
  'tool.waiting': {
    zh: '等待',
    en: 'Waiting',
  },
  'tool.done': {
    zh: '完成',
    en: 'Done',
  },
  'tool.failed': {
    zh: '失败',
    en: 'Failed',
  },
  // A refusal is a decision, not a fault: 「失败」 would blame the tool.
  // Same word as the mobile badge (`mobile.tool.denied`) for the same state.
  'tool.denied': {
    zh: '拒绝',
    en: 'Denied',
  },
  'tool.input': {
    zh: '输入',
    en: 'Input',
  },
  'tool.error': {
    zh: '错误',
    en: 'Error',
  },
  'tool.output': {
    zh: '输出',
    en: 'Output',
  },
  'tool.empty': {
    zh: '暂无输出',
    en: 'No output yet',
  },
  'tool.fallback': {
    zh: '工具调用',
    en: 'Tool call',
  },
  'toast.close': {
    zh: '关闭提示',
    en: 'Dismiss',
  },
  'status.aria': {
    zh: '连接状态：{label}{seq}',
    en: 'Connection status: {label}{seq}',
  },
  'status.aria.seq': {
    zh: '，seq {seq}',
    en: ', seq {seq}',
  },
  'approval.turnCount': {
    zh: '本回合第 {n} 个审批',
    en: 'request {n} this turn',
  },
  'approval.aria.open': {
    zh: '打开待审批的权限请求',
    en: 'Open the pending approval',
  },
  'approval.menu': {
    zh: '更长的授权范围',
    en: 'Longer approval scopes',
  },
  'approval.denyTitle': {
    zh: '拒绝这一次（n）',
    en: 'Deny this call (n)',
  },
  'approval.allowTitle': {
    zh: '只允许这一次（y）',
    en: 'Allow this call only (y)',
  },
  'approval.turnTitle': {
    zh: '本回合后续 {tool} 的请求不再询问（t）',
    en: 'No more {tool} prompts this turn (t)',
  },
  'approval.turnAllTitle': {
    zh: '本回合所有工具的请求都不再询问（A）',
    en: 'No tool prompts for the rest of this turn (A)',
  },
  'approval.sessionTitle': {
    zh: '本会话内 {tool} 的请求都不再询问',
    en: 'No more {tool} prompts in this session',
  },
  'approval.params.session': {
    zh: '会话 {session}',
    en: 'Session {session}',
  },
  'error.unknown': {
    zh: '未知审批方',
    en: 'Unknown approver',
  },
  'error.network': {
    zh: '网络不可达',
    en: 'Network unreachable',
  },
  'error.generic': {
    zh: '连接失败',
    en: 'Connection failed',
  },
  'status.connection.online': {
    zh: '在线',
    en: 'Online',
  },
  'status.connection.offline': {
    zh: '离线',
    en: 'Offline',
  },
  'chat.role.assistant': {
    zh: 'Nini',
    en: 'Nini',
  },
  'common.loading': {
    zh: '加载中…',
    en: 'Loading…',
  },
  'time.justNow': {
    zh: '刚刚',
    en: 'just now',
  },
  'time.minutes': {
    zh: '{n} 分钟前',
    en: '{n} min ago',
  },
  'time.hours': {
    zh: '{n} 小时前',
    en: '{n} h ago',
  },
  'time.days': {
    zh: '{n} 天前',
    en: '{n} d ago',
  },
  'file.tooLargeHint': {
    zh: '文件过大，请用 CLI 查看',
    en: 'File too large — open it with the CLI',
  },
  'approval.policyNotice.once': {
    zh: '已按授权放行 {tool}',
    en: 'Allowed {tool}',
  },
  'approval.toolAll': {
    zh: '全部工具',
    en: 'all tools',
  },
  'approval.toolFallback': {
    zh: '该操作',
    en: 'this action',
  },
  'permission.verdict.allow': {
    zh: '{by} 允许',
    en: '{by} allowed',
  },
  'permission.verdict.deny': {
    zh: '{by} 拒绝',
    en: '{by} denied',
  },
  'permission.by.system': {
    zh: '系统',
    en: 'System',
  },
  'permission.by.external': {
    zh: '外部 TUI',
    en: 'External TUI',
  },
  'permission.system.allow': {
    zh: '系统允许',
    en: 'Allowed by the system',
  },
  'permission.system.deny': {
    zh: '系统拒绝',
    en: 'Denied by the system',
  },
  'permission.system.clientLost': {
    zh: '系统拒绝（客户端已断开）',
    en: 'Denied by the system (client disconnected)',
  },
  'permission.system.policy': {
    zh: '系统拒绝（策略）',
    en: 'Denied by the system (policy)',
  },
  // `external_path` 是伪工具（契约 §21.1）：审批的是「越出工作区」这件事。
  'permission.tool.externalPath': {
    zh: '工作区外路径',
    en: 'Path outside workspace',
  },
  'permission.system.noChannel': {
    zh: '未询问（无人值守，无客户端可应答）',
    en: 'Not asked (unattended: no client to answer)',
  },
  // T950: §21 restart sweep — pending approvals cannot outlive the daemon.
  'permission.system.restart': {
    zh: '系统拒绝（守护进程重启，审批已作废）',
    en: 'Denied by the system (daemon restarted, approval void)',
  },
  'permission.record': {
    zh: '权限「{name}」{verdict}',
    en: 'Permission “{name}” {verdict}',
  },
  // T1029: a host approval releases the next attempt (the refused call ended).
  'permission.retry': {
    zh: '已批准，可重试',
    en: 'Approved — retry the action',
  },
  // T1143: a guest cannot settle a host-only ask — show why there is no button.
  'approval.hostOnly.waiting': {
    zh: '等待主机批准',
    en: 'Waiting for the host to approve',
  },
  'approval.hostOnly.hint': {
    zh: '已提交主机批准；主机批准后请重新执行该操作。',
    en: 'Approval requested from the host; re-run the action once it is approved.',
  },
  'permission.nameFallback': {
    zh: '该操作',
    en: 'this action',
  },
  'mobile.subtitle': {
    zh: '远程控制你的 coding agent',
    en: 'Control your coding agent remotely',
  },
  'mobile.mode.direct': {
    zh: '直连 service',
    en: 'Direct service',
  },
  'mobile.mode.relay': {
    zh: 'relay 配对',
    en: 'Relay pairing',
  },
  'mobile.field.baseUrlHint': {
    zh: '模拟器可直接用 http://127.0.0.1:4096；真机填 Mac 的局域网 IP。',
    en: "The simulator can use http://127.0.0.1:4096; on a real phone use the Mac's LAN IP.",
  },
  'mobile.field.tokenHint': {
    zh: '来自服务端 ~/.nini/token（32 字节 urlsafe）。',
    en: 'From ~/.nini/token on the service (32 url-safe bytes).',
  },
  'mobile.field.codeLabel': {
    zh: '配对码（10 位）',
    en: 'Pairing code (10 characters)',
  },
  'mobile.field.codeHint': {
    zh: '在电脑上运行 `nini pair` 获取（10 位，300s 内有效；旧 6 位码仍可用）。',
    en: 'Run `nini pair` on the computer to get one (10 characters, valid for 300 s; the legacy 6-digit code still works).',
  },
  'mobile.notice.relay': {
    zh: 'relay 模式可写且端到端加密（契约 v1.2 §15 / v1.3 §17）：事件走 WS 推送，REST 调用自动降级为 WS RPC，relay 只转发密文。',
    en: 'Relay mode is writable and end-to-end encrypted (contract v1.2 §15 / v1.3 §17): events arrive over the WS, REST calls fall back to WS RPC, and the relay only forwards ciphertext.',
  },
  'mobile.connect': {
    zh: '连接',
    en: 'Connect',
  },
  'mobile.footer': {
    zh: 'Nini protocol v1 · 所有状态由 service 持有',
    en: 'Nini protocol v1 · all state lives in the service',
  },
  'mobile.demo.cardTitle': {
    zh: 'Try the demo',
    en: 'Try the demo',
  },
  'mobile.demo.cardBody': {
    zh: 'Walk through a scripted session with streamed text, a tool call, an approval and a file preview. No network, no account, no daemon.',
    en: 'Walk through a scripted session with streamed text, a tool call, an approval and a file preview. No network, no account, no daemon.',
  },
  'mobile.tokenRequired': {
    zh: '请填写 service 的 token（cat ~/.nini/token）',
    en: 'Enter the service token (cat ~/.nini/token)',
  },
  'mobile.relayUrlInvalid': {
    zh: 'relay 地址需以 wss:// 或 https:// 开头',
    en: 'The relay URL must start with wss:// or https://',
  },
  'mobile.codeInvalid': {
    zh: '配对码是 10 位（形如 XXXXX-XXXXX，nini pair 输出）',
    en: 'Codes are 10 characters (like XXXXX-XXXXX, printed by nini pair)',
  },
  'mobile.sessions.new': {
    zh: '+ 新建',
    en: '+ New',
  },
  'mobile.sessions.relayHint': {
    zh: 'relay 模式：事件走 WS 推送，新建 / 删除 / 发消息 / 审批全部经 WS RPC 转发（契约 v1.2 §15）。',
    en: 'Relay mode: events are pushed over the WS; create, delete, send and approve all go through WS RPC (contract v1.2 §15).',
  },
  'mobile.sessions.waiting.title': {
    zh: '等待连接',
    en: 'Waiting for connection',
  },
  'mobile.sessions.waiting.body': {
    zh: '连接就绪后会拉取会话列表，事件也会实时推送。',
    en: 'Once connected, the session list loads and events stream in live.',
  },
  'empty.mobile.sessions.body': {
    zh: '点右上角「+ 新建」创建一个。',
    en: 'Tap “+ New” in the top right to create one.',
  },
  'mobile.chat.back': {
    zh: '‹ 会话',
    en: '‹ Sessions',
  },
  'mobile.chat.syncing': {
    zh: '会话同步中',
    en: 'Syncing the session',
  },
  'mobile.chat.protocolTooNew': {
    zh: '服务端协议版本高于客户端（v > 1），请升级 App 后再写入。',
    en: 'The service protocol is newer than this app (v > 1). Upgrade the app before writing.',
  },
  'mobile.chat.relayHint': {
    zh: 'relay 模式：发送 / 停止 / 审批经 WS RPC 发出（30s 无响应会提示可重试）。',
    en: 'Relay mode: send, stop and approve go out over WS RPC (a 30 s silence is reported as retryable).',
  },
  'mobile.chat.input': {
    zh: '给 agent 发消息…',
    en: 'Message the agent…',
  },
  'mobile.chat.inputOffline': {
    zh: '连接就绪后可发送',
    en: 'You can send once connected',
  },
  'mobile.chat.jump': {
    zh: '回到底部',
    en: 'Back to bottom',
  },
  'mobile.chat.waitReady': {
    zh: '等待连接就绪…',
    en: 'Waiting for the connection…',
  },
  'mobile.chat.assistant': {
    zh: 'assistant',
    en: 'assistant',
  },
  'mobile.files.title': {
    zh: '文件（只读）',
    en: 'Files (read-only)',
  },
  'mobile.files.up': {
    zh: '上一级',
    en: 'Up one level',
  },
  'mobile.files.protocolTooNew': {
    zh: '协议版本高于客户端，已禁止写入。',
    en: 'The protocol is newer than this client; writing is disabled.',
  },
  'mobile.files.waitReady': {
    zh: '连接就绪后加载目录。',
    en: 'The folder loads once connected.',
  },
  'mobile.files.relayHint': {
    zh: 'relay 模式：文件读取经 WS RPC（只读）。',
    en: 'Relay mode: files are read over WS RPC (read-only).',
  },
  'mobile.files.noData': {
    zh: '无数据',
    en: 'No data',
  },
  'mobile.files.tooLarge': {
    zh: '文件过大（{size} KiB），请用 CLI 查看',
    en: 'File too large ({size} KiB) — open it with the CLI',
  },
  'mobile.files.loadingFailed': {
    zh: '目录加载失败',
    en: 'Could not load the folder',
  },
  'mobile.modelSheet.close': {
    zh: '关闭模型选择',
    en: 'Close the model picker',
  },
  'mobile.modelSheet.title': {
    zh: '选择模型',
    en: 'Choose a model',
  },
  'mobile.modelSheet.closeShort': {
    zh: '关闭',
    en: 'Close',
  },
  'mobile.modelSheet.noteEcho': {
    zh: '未配置真实模型，当前为 echo 演示。',
    en: 'No real model configured; this is the echo demo.',
  },
  'mobile.modelSheet.noteImport': {
    zh: '运行 nini provider import opencode 导入 provider。',
    en: 'Run nini provider import opencode to import a provider.',
  },
  'mobile.modelSheet.empty': {
    zh: '还没有可选的模型。',
    en: 'No models configured.',
  },
  'mobile.modelSheet.empty.body': {
    zh: '运行 nini provider import opencode 导入，或编辑 ~/.nini/providers.json。',
    en: 'Run nini provider import opencode, or edit ~/.nini/providers.json.',
  },
  'mobile.modelSheet.noMatch': {
    zh: '没有匹配「{query}」的模型。',
    en: 'No model matches “{query}”.',
  },
  'mobile.modelSheet.noCatalogue': {
    zh: '当前 service 未提供模型目录（{error}）。',
    en: 'This service does not expose a model catalogue ({error}).',
  },
  'mobile.modelSheet.upgrade': {
    zh: '升级 service 或运行 nini provider import opencode。',
    en: 'Upgrade the service, or run nini provider import opencode.',
  },
  'mobile.modelSheet.refresh': {
    zh: '刷新目录',
    en: 'Refresh the catalogue',
  },
  'mobile.modelSheet.credentials': {
    zh: '凭据只报告 has_key，永不返回',
    en: 'Credentials are only reported as has_key, never returned',
  },
  'mobile.modelChip.none': {
    zh: '模型',
    en: 'Model',
  },
  'mobile.tool.input': {
    zh: '输入',
    en: 'Input',
  },
  'mobile.tool.output': {
    zh: '输出',
    en: 'Output',
  },
  'mobile.tool.empty': {
    zh: '暂无内容',
    en: 'Nothing here',
  },
  'mobile.tool.truncated': {
    zh: '… (已截断)',
    en: '… (truncated)',
  },
  'mobile.tool.waiting': {
    zh: '等待',
    en: 'Waiting',
  },
  'mobile.tool.done': {
    zh: '完成',
    en: 'Done',
  },
  'mobile.tool.denied': {
    zh: '拒绝',
    en: 'Denied',
  },
  'mobile.retryable': {
    zh: '可重试',
    en: 'Retryable',
  },
  'mobile.approval.badge': {
    zh: '审批',
    en: 'Approval',
  },
  'mobile.approval.hint': {
    zh: '「本轮」到本回合结束；更长授权后同类请求不再弹窗。',
    en: '“This turn” ends when the turn does; longer grants stop the prompts.',
  },
  'mobile.approval.more': {
    zh: '更多',
    en: 'More',
  },
  'mobile.approval.turnSub': {
    zh: '后续 {tool} 不再询问',
    en: 'No more {tool} prompts',
  },
  'mobile.approval.sessionSub': {
    zh: '本会话内 {tool} 都不再询问',
    en: 'No more {tool} prompts this session',
  },
  'mobile.notify.permission.title': {
    zh: 'Nini 需要你的确认',
    en: 'Nini needs your confirmation',
  },
  'mobile.notify.permission.single': {
    zh: '有一个操作在等你审批',
    en: 'An action is waiting for your approval',
  },
  'mobile.phase.background': {
    zh: '应用在后台，连接与定时器已暂停',
    en: 'The app is in the background; the connection and timers are paused',
  },
  'mobile.phase.resume': {
    zh: '回到前台，从 seq {seq} 续传',
    en: 'Back in the foreground; resuming from seq {seq}',
  },
  'mobile.error.notConnected.newSession': {
    zh: '未连接 service，无法新建会话',
    en: 'Not connected to the service; cannot create a session',
  },
  'mobile.error.notConnected.prompt': {
    zh: '未连接 service，无法发送消息',
    en: 'Not connected to the service; cannot send a message',
  },
  'mobile.error.notConnected.abort': {
    zh: '未连接 service，无法停止回合',
    en: 'Not connected to the service; cannot stop the turn',
  },
  'mobile.error.notConnected.permission': {
    zh: '未连接 service，无法审批',
    en: 'Not connected to the service; cannot approve',
  },
  'mobile.error.providerHook': {
    zh: 'useStore 必须在 <StoreProvider> 内使用',
    en: 'useStore must be used inside <StoreProvider>',
  },
  'mobile.error.unknown': {
    zh: '未知错误',
    en: 'Unknown error',
  },
  'mobile.error.demoModelSwitch': {
    zh: 'demo 模式不能切换真实模型',
    en: 'The demo cannot switch to a real model',
  },
  'mobile.transport.demo': {
    zh: 'demo · no service',
    en: 'demo · no service',
  },
  'mobile.config.demo': {
    zh: 'Demo · no service',
    en: 'Demo · no service',
  },
  'mobile.config.relayCode': {
    zh: '{relayUrl} · 配对码 {code}',
    en: '{relayUrl} · code {code}',
  },
  'mobile.preview.toolCalls': {
    zh: '⚙ {count} 次工具调用',
    en: '⚙ {count} tool calls',
  },
  'mobile.permission.system.timeout': {
    zh: '系统超时，已自动拒绝该操作',
    en: 'The system timed out and denied the action',
  },
  'mobile.permission.system.clientLost': {
    zh: '审批端已断开，系统已拒绝该操作',
    en: 'The approver disconnected, so the system denied it',
  },
  'mobile.permission.system.policy': {
    zh: '策略不允许，系统已拒绝该操作',
    en: 'Policy does not allow it, so the system denied it',
  },
  'mobile.permission.system.default': {
    zh: '系统已处理该审批',
    en: 'The system handled the approval',
  },
  'provider.add': {
    zh: '添加模型提供商',
    en: 'Add a model provider',
  },
  'provider.addFirst': {
    zh: '添加第一个提供商',
    en: 'Add your first provider',
  },
  'provider.eyebrow': {
    zh: '模型接入 · PROVIDERS',
    en: 'MODEL PROVIDERS',
  },
  'provider.title': {
    zh: '模型提供商',
    en: 'Model providers',
  },
  'provider.desc': {
    zh: '管理 OpenAI 兼容端点；密钥只写入 service 的 0600 文件，界面只显示「已配置 / 未配置」。',
    en: 'Manage OpenAI-compatible endpoints. Keys live in the service’s 0600 file; the UI only shows “configured / not configured”.',
  },
  'provider.empty.title': {
    zh: '还没有模型提供商',
    en: 'No providers yet',
  },
  'provider.empty.body': {
    zh: '添加一个端点，模型下拉里就能选到它。',
    en: 'Add an endpoint and its models show up in the picker.',
  },
  'provider.choose.title': {
    zh: '选择提供商',
    en: 'Choose a provider',
  },
  'provider.choose.hint': {
    zh: '选一个预设自动填好端点与常见模型，或从空白开始。',
    en: 'Pick a preset to fill the endpoint and common models, or start from scratch.',
  },
  'provider.preset.custom.name': {
    zh: '自定义端点',
    en: 'Custom endpoint',
  },
  'provider.preset.custom.note': {
    zh: '任何 OpenAI 兼容网关',
    en: 'Any OpenAI-compatible gateway',
  },
  'provider.preset.models': {
    zh: '{n} 个建议模型',
    en: '{n} suggested models',
  },
  'provider.preset.needsKey': {
    zh: '需要 Key',
    en: 'Key required',
  },
  'provider.preset.noKey': {
    zh: '无需 Key',
    en: 'No key needed',
  },
  'provider.loadingPresets': {
    zh: '正在读取预设…',
    en: 'Loading presets…',
  },
  'provider.form.addTitle': {
    zh: '添加 {name}',
    en: 'Add {name}',
  },
  'provider.form.editTitle': {
    zh: '编辑 {name}',
    en: 'Edit {name}',
  },
  'provider.field.name': {
    zh: '名称',
    en: 'Name',
  },
  'provider.field.namePlaceholder': {
    zh: '例如 My gateway',
    en: 'e.g. My gateway',
  },
  'provider.field.baseUrl': {
    zh: 'Base URL',
    en: 'Base URL',
  },
  'provider.field.baseUrlPlaceholder': {
    zh: 'https://api.example.com/v1',
    en: 'https://api.example.com/v1',
  },
  'provider.field.apiKey': {
    zh: 'API Key',
    en: 'API Key',
  },
  'provider.field.apiKeyKeep': {
    zh: '已配置；留空保持不变。',
    en: 'Configured. Leave blank to keep it.',
  },
  'provider.field.apiKeyRequiredHint': {
    zh: '该端点需要 API Key；保存后不再回显。',
    en: 'This endpoint needs an API key. It is never echoed after saving.',
  },
  'provider.field.apiKeyOptionalHint': {
    zh: '本地端点可留空；保存后不再回显。',
    en: 'Leave blank for local endpoints. It is never echoed after saving.',
  },
  'provider.field.showKey': {
    zh: '显示',
    en: 'Show',
  },
  'provider.field.hideKey': {
    zh: '隐藏',
    en: 'Hide',
  },
  'provider.field.models': {
    zh: '模型清单',
    en: 'Models',
  },
  'provider.field.modelPlaceholder': {
    zh: '输入 model id，回车添加',
    en: 'Type a model id and press Enter',
  },
  'provider.field.addModel': {
    zh: '添加',
    en: 'Add',
  },
  'provider.field.noModels': {
    zh: '还没有模型。手动添加，或勾选下面自动拉取。',
    en: 'No models yet. Add one, or enable auto-fetch below.',
  },
  'provider.field.refreshModels': {
    zh: '从端点自动拉取模型',
    en: 'Fetch models from the endpoint',
  },
  'provider.field.refreshModelsHint': {
    zh: '保存时请求 {base_url}/models（失败不阻止保存）。',
    en: 'Requests {base_url}/models on save (a failure does not block the save).',
  },
  'provider.field.removeModel': {
    zh: '移除 {id}',
    en: 'Remove {id}',
  },
  'provider.action.test': {
    zh: '测试连接',
    en: 'Test connection',
  },
  'provider.action.testing': {
    zh: '测试中…',
    en: 'Testing…',
  },
  'provider.action.saving': {
    zh: '保存中…',
    en: 'Saving…',
  },
  'provider.field.modelCount': {
    zh: '{n} 个模型',
    en: '{n} models',
  },
  'provider.action.back': {
    zh: '返回',
    en: 'Back',
  },
  'provider.action.edit': {
    zh: '编辑',
    en: 'Edit',
  },
  'provider.action.delete': {
    zh: '删除',
    en: 'Delete',
  },
  'provider.action.setDefault': {
    zh: '设为默认',
    en: 'Set as default',
  },
  'provider.action.default': {
    zh: '默认',
    en: 'Default',
  },
  'provider.action.useInSession': {
    zh: '用于当前会话',
    en: 'Use in this chat',
  },
  'provider.action.inSession': {
    zh: '当前会话',
    en: 'In use here',
  },
  'provider.status.enabled': {
    zh: '已启用',
    en: 'Enabled',
  },
  'provider.status.disabled': {
    zh: '已停用',
    en: 'Disabled',
  },
  'provider.status.keySet': {
    zh: '已配置',
    en: 'Configured',
  },
  'provider.status.noKey': {
    zh: '未配置',
    en: 'Not configured',
  },
  'provider.toggle.enable': {
    zh: '启用',
    en: 'Enable',
  },
  'provider.toggle.disable': {
    zh: '停用',
    en: 'Disable',
  },
  'provider.delete.confirm.title': {
    zh: '删除 {name}？',
    en: 'Delete {name}?',
  },
  'provider.delete.confirm.body': {
    zh: '会从 providers.json 移除该端点；若它是默认，模型会回退到环境变量或演示模型。',
    en: 'Removes the endpoint from providers.json. If it is the default, the model falls back to the environment or the demo model.',
  },
  'provider.delete.confirm.yes': {
    zh: '确认删除',
    en: 'Delete it',
  },
  'provider.toast.created': {
    zh: '已添加 {name}',
    en: 'Added {name}',
  },
  'provider.toast.saved': {
    zh: '已保存 {name}',
    en: 'Saved {name}',
  },
  'provider.toast.defaultSet': {
    zh: '已将 {name} 设为默认',
    en: '{name} is now the default',
  },
  'provider.toast.sessionModelSet': {
    zh: '当前会话已切换到 {model}',
    en: 'This conversation now uses {model}',
  },
  'provider.toast.deleted': {
    zh: '已删除 {name}',
    en: 'Deleted {name}',
  },
  'provider.toast.deletedDefaultDemo': {
    zh: '已删除默认提供商，模型回退到演示模型',
    en: 'Removed the default provider; the model fell back to the demo model',
  },
  'provider.toast.deletedDefaultEnv': {
    zh: '已删除默认提供商，模型回退到环境变量的 {model}',
    en: 'Removed the default provider; the model fell back to {model} from the environment',
  },
  'provider.error.nameRequired': {
    zh: '名称不能为空',
    en: 'Name is required',
  },
  'provider.error.baseUrlRequired': {
    zh: 'Base URL 不能为空',
    en: 'Base URL is required',
  },
  'provider.error.baseUrlInvalid': {
    zh: '请输入完整的 http(s) 地址，不能带查询参数',
    en: 'Enter an absolute http(s) URL without a query or fragment',
  },
  'provider.error.apiKeyRequired': {
    zh: '该端点需要 API Key',
    en: 'This endpoint needs an API key',
  },
  'provider.error.modelsRequired': {
    zh: '模型清单为空：手动添加一个，或勾选「从端点自动拉取模型」',
    en: 'The model list is empty: add one, or enable “Fetch models from the endpoint”',
  },
  'provider.test.ok': {
    zh: '连接正常 · {latency} ms · {count} 个模型',
    en: 'Connected · {latency} ms · {count} models',
  },
  'provider.test.fail': {
    zh: '连接失败：{reason}',
    en: 'Connection failed: {reason}',
  },
  'provider.err.providerExists': {
    zh: '同名提供商已存在，换一个名称',
    en: 'A provider with that name already exists. Pick another name.',
  },
  'provider.err.providerNotFound': {
    zh: '提供商已不存在，刷新后再试',
    en: 'The provider no longer exists. Refresh and try again.',
  },
  'provider.err.invalidBaseUrl': {
    zh: 'Base URL 不合法：需要完整的 http(s) 地址，且不能带查询参数',
    en: 'Invalid Base URL: it must be an absolute http(s) URL without a query or fragment',
  },
  'provider.err.invalidProviderId': {
    zh: '名称生成了非法 id，请换一个英文名称',
    en: 'The name produced an invalid id. Use a name with ASCII letters.',
  },
  'provider.err.keyRequired': {
    zh: '该端点需要 API Key',
    en: 'This endpoint requires an API key',
  },
  'provider.err.keyConflict': {
    zh: 'API Key 与环境变量名只能留一个',
    en: 'Use either an API key or an environment variable, not both',
  },
  'provider.err.modelNotFound': {
    zh: '默认模型不在新清单里，请保留它或先换默认模型',
    en: 'The default model is missing from the new list. Keep it, or switch the default first.',
  },
  'provider.err.validation': {
    zh: '表单不完整，检查必填项',
    en: 'The form is incomplete. Check the required fields.',
  },
  'provider.err.incomplete': {
    zh: '提供商缺少 Base URL',
    en: 'The provider has no Base URL',
  },
  'provider.err.timeout': {
    zh: '连接超时（10 秒），检查地址或网络',
    en: 'The connection timed out after 10 s. Check the address or network.',
  },
  'provider.err.unauthorized': {
    zh: '鉴权失败（401），检查 API Key',
    en: 'Authentication failed (401). Check the API key.',
  },
  'provider.err.forbidden': {
    zh: '访问被拒绝（403），检查 Key 权限',
    en: 'Access denied (403). Check the key permissions.',
  },
  'provider.err.notFound': {
    zh: '端点返回 404，检查 Base URL 是否以 /v1 结尾',
    en: 'The endpoint returned 404. Check that the Base URL ends with /v1.',
  },
  'provider.err.rateLimited': {
    zh: '请求过多（429），稍后再试',
    en: 'Too many requests (429). Try again later.',
  },
  'provider.err.server': {
    zh: '服务端错误（{status}）',
    en: 'Server error ({status})',
  },
  'provider.err.invalidResponse': {
    zh: '返回不是模型清单（期望 data 或 models 数组）',
    en: 'The response is not a model list (expected a data or models array)',
  },
  'provider.err.network': {
    zh: '连不上端点，检查地址与网络',
    en: 'Could not reach the endpoint. Check the address and network.',
  },
  'provider.err.unknown': {
    zh: '测试失败，检查配置后重试',
    en: 'The test failed. Check the configuration and try again.',
  },
  'insights.eyebrow': {
    zh: '上下文洞察',
    en: 'Context insights',
  },
  'insights.title': {
    zh: '上下文命中与裁剪',
    en: 'Context cache & trimming',
  },
  'insights.subtitle': {
    zh: '缓存命中率、非缓存 token 与每一回合的裁剪原因。',
    en: 'Cache hit rate, non-cached tokens and why each turn was trimmed.',
  },
  'insights.entry': {
    zh: '上下文洞察',
    en: 'Insights',
  },
  'insights.back': {
    zh: '返回会话',
    en: 'Back to chats',
  },
  'insights.rangeAria': {
    zh: '统计时间范围',
    en: 'Insights time range',
  },
  'insights.rangeOption': {
    zh: '{n} 天',
    en: '{n}d',
  },
  'insights.generated': {
    zh: '最近 {n} 天 · 更新于 {time}',
    en: 'Last {n} days · updated {time}',
  },
  'insights.card.hitRate': {
    zh: '加权缓存命中率',
    en: 'Weighted cache hit rate',
  },
  'insights.card.hitRateHint': {
    zh: 'p50 {p50} · p90 {p90}',
    en: 'p50 {p50} · p90 {p90}',
  },
  'insights.card.nonCached': {
    zh: '非缓存 token',
    en: 'Non-cached tokens',
  },
  'insights.card.nonCachedHint': {
    zh: '每回合中位数 {value}',
    en: 'Median {value} per turn',
  },
  'insights.card.triggers': {
    zh: '裁剪触发分布',
    en: 'Trim triggers',
  },
  'insights.card.sample': {
    zh: '样本回合',
    en: 'Sampled turns',
  },
  'insights.card.sampleHint': {
    zh: '{measured} / {total} 个回合参与统计',
    en: '{measured} of {total} turns measured',
  },
  'insights.health.title': {
    zh: '上下文健康',
    en: 'Context health',
  },
  'insights.health.hint': {
    zh: '前缀窗口与历史地板的取数行为，是缓存失效的根因。',
    en: 'How the prompt window and history floor were loaded — the root cause of cache misses.',
  },
  'insights.health.windowMoved': {
    zh: '窗口移动步数',
    en: 'Window moved',
  },
  'insights.health.windowMovedHint': {
    zh: '前缀窗口起点真正移动过的步数',
    en: 'Steps where the prefix-window origin actually moved',
  },
  'insights.health.floorLost': {
    zh: '地板丢失步数',
    en: 'Floor lost',
  },
  'insights.health.floorLostHint': {
    zh: '历史地板被挤出取数窗口的步数',
    en: 'Steps where the history floor fell out of the fetch window',
  },
  'insights.health.refetched': {
    zh: '回退重取步数',
    en: 'Refetched',
  },
  'insights.health.refetchedHint': {
    zh: '因地板丢失而扩大取数的步数',
    en: 'Steps that widened the fetch to recover the floor',
  },
  'insights.health.avgRows': {
    zh: '平均取数条数',
    en: 'Avg rows fetched',
  },
  'insights.health.avgRowsHint': {
    zh: '每步从库里取回的消息条数',
    en: 'Messages fetched from storage per step',
  },
  'insights.health.warn.title': {
    zh: '前缀反复失效',
    en: 'Prefix keeps invalidating',
  },
  'insights.health.warn.body': {
    zh: '有 {n} 个回合的历史地板被挤出取数窗口，前缀反复失效、缓存难以命中。',
    en: 'The history floor fell out of the fetch window on {n} turns, so the prefix kept invalidating and the cache could not hit.',
  },
  'insights.health.ok.title': {
    zh: '正常',
    en: 'Healthy',
  },
  'insights.health.ok.body': {
    zh: '窗口与地板稳定，前缀没有被反复重取。',
    en: 'Window and floor stayed stable; the prefix was not refetched.',
  },
  'insights.chart.title': {
    zh: '每日缓存命中率',
    en: 'Daily cache hit rate',
  },
  'insights.chart.hint': {
    zh: '悬停或点击某一天查看回合数与非缓存 token。',
    en: 'Hover or tap a day for turns and non-cached tokens.',
  },
  'insights.chart.point': {
    zh: '{date} · 命中 {ratio} · {steps} 个回合 · 非缓存 {tokens}',
    en: '{date} · {ratio} hit · {steps} turns · {tokens} non-cached',
  },
  'insights.chart.empty': {
    zh: '窗口内还没有按天的数据。',
    en: 'No daily data in this window.',
  },
  /* Mid-turn delivery board (design §9): rates + counts from the same event
   * log. A rate whose denominator is under 20 samples prints
   * 「数据不足（样本 N）」; it never rounds to 0 %. */
  'insights.delivery.title': {
    zh: '中途投递',
    en: 'Mid-turn delivery',
  },
  'insights.delivery.hint': {
    zh: '插话有没有被用上、又因为什么丢掉：使用率、超时率、滑出率与打断率。',
    en: 'Whether mid-turn steers were used or lost: usage, timeout, eviction and break rates.',
  },
  'insights.delivery.empty': {
    zh: '还没有中途投递数据',
    en: 'No mid-turn delivery yet',
  },
  'insights.delivery.emptyHint': {
    zh: '在回合进行中插话或排队一次，这里就开始统计。',
    en: 'Steer or queue a prompt while a turn is running and this board starts counting.',
  },
  'insights.delivery.insufficient': {
    zh: '数据不足（样本 {n}）',
    en: 'Not enough data (n={n})',
  },
  'insights.delivery.steerUsed': {
    zh: '插话使用率',
    en: 'Steer used',
  },
  'insights.delivery.steerUsedHint': {
    zh: '插话 ÷（插话 + 忙时转排队）',
    en: 'Steers ÷ (steers + prompts queued while busy)',
  },
  'insights.delivery.steerTimeout': {
    zh: '插话超时率',
    en: 'Steer timeout',
  },
  'insights.delivery.steerTimeoutHint': {
    zh: '超时降级 ÷（插话 + 全部降级）',
    en: 'Timed out ÷ (steers + every dropped steer)',
  },
  'insights.delivery.steerEvict': {
    zh: '插话滑出率',
    en: 'Steer evicted',
  },
  'insights.delivery.steerEvictHint': {
    zh: '滑出上下文的插话 ÷ 插话次数',
    en: 'Steers evicted from context ÷ steers',
  },
  'insights.delivery.breakRate': {
    zh: '打断率',
    en: 'Break rate',
  },
  'insights.delivery.breakRateHint': {
    zh: '打断 ÷ 回合数',
    en: 'Breaks ÷ turns',
  },
  'insights.delivery.stepLag': {
    zh: '插话延迟',
    en: 'Steer step lag',
  },
  'insights.delivery.stepLagHint': {
    zh: '从提交到模型读到的步数（步，不是秒）',
    en: 'Steps from submit to the model reading it (steps, not seconds)',
  },
  'insights.delivery.stepLagValue': {
    zh: 'p50 {p50} · p95 {p95} 步',
    en: 'p50 {p50} · p95 {p95} steps',
  },
  'insights.delivery.evictWarn': {
    zh: '插话容量与预算不匹配',
    en: 'Steer volume does not fit the context budget',
  },
  'insights.delivery.evictWarnBody': {
    zh: '有 {n} 次插话被上下文窗口滑出（{rate}），超过 3% 预算。调大消息预算，或减少同时插话。',
    en: '{n} steers slid out of the context window ({rate}), above the 3% budget. Raise the message budget or steer less.',
  },
  'insights.delivery.counts': {
    zh: '计数明细',
    en: 'Counts',
  },
  'insights.delivery.count.steered': {
    zh: '已插话',
    en: 'Steered',
  },
  'insights.delivery.count.queued': {
    zh: '转排队',
    en: 'Queued',
  },
  'insights.delivery.count.timeout': {
    zh: '超时',
    en: 'Timed out',
  },
  'insights.delivery.count.broken': {
    zh: '打断',
    en: 'Broken',
  },
  'insights.delivery.count.breakFailed': {
    zh: '打断失败',
    en: 'Break failed',
  },
  'insights.delivery.count.evicted': {
    zh: '滑出上下文',
    en: 'Evicted',
  },
  'insights.table.title': {
    zh: '会话排行',
    en: 'Sessions ranked',
  },
  'insights.table.hint': {
    zh: '按非缓存 token 降序，点击打开会话。',
    en: 'Sorted by non-cached tokens; click a row to open the session.',
  },
  'insights.table.session': {
    zh: '会话',
    en: 'Session',
  },
  'insights.table.steps': {
    zh: '回合',
    en: 'Turns',
  },
  'insights.table.hitRate': {
    zh: '命中率',
    en: 'Hit rate',
  },
  'insights.table.nonCached': {
    zh: '非缓存',
    en: 'Non-cached',
  },
  'insights.table.triggers': {
    zh: '触发',
    en: 'Triggers',
  },
  'insights.table.empty': {
    zh: '窗口内没有会话数据。',
    en: 'No session data in this window.',
  },
  'insights.openSession': {
    zh: '打开会话 {title}',
    en: 'Open session {title}',
  },
  'insights.trigger.none': {
    zh: '未裁剪',
    en: 'No trim',
  },
  'insights.trigger.message_count': {
    zh: '消息数',
    en: 'Messages',
  },
  'insights.trigger.char_count': {
    zh: '字符数',
    en: 'Chars',
  },
  'insights.trigger.both': {
    zh: '两者',
    en: 'Both',
  },
  'insights.trigger.unknown': {
    zh: '未知',
    en: 'Unknown',
  },
  'insights.state.loading': {
    zh: '正在加载洞察…',
    en: 'Loading insights…',
  },
  'insights.state.error': {
    zh: '洞察数据加载失败',
    en: 'Could not load insights',
  },
  'insights.state.unsupported.title': {
    zh: '当前 daemon 版本不支持',
    en: "This daemon doesn't support insights",
  },
  'insights.state.unsupported.body': {
    zh: '升级 service 后即可查看缓存命中率与裁剪原因。',
    en: 'Upgrade the service to see cache hit rates and trim reasons.',
  },
  'insights.empty.title': {
    zh: '还没有足够的回合',
    en: 'Not enough turns yet',
  },
  'insights.empty.body': {
    zh: '在最近的时间窗口里完成几轮对话，再回来看缓存表现。',
    en: 'Finish a few turns in this window, then come back to see cache behaviour.',
  },
  /* 模型流速（`/api/insights/model`，T690 §3.8）。这些文案承担口径：
   * 「长回复」≠「全部成功回复」，「样本不足」≠「0」，「没记录」≠「没有调用」。
   * 改文案时不要把它们改得含糊——面板的诚实程度写在这里。 */
  'insights.flow.eyebrow': {
    zh: '模型流速',
    en: 'Model flow',
  },
  'insights.flow.title': {
    zh: '模型这几天是变快还是变慢了',
    en: 'Is the model faster or slower these days',
  },
  'insights.flow.subtitle': {
    zh: '逐次调用的速度、首字、上下文与失败数，按 UTC 日聚合。',
    en: 'Speed, first token, context and failures per call, grouped by UTC day.',
  },
  'insights.flow.providers': {
    zh: '只看 provider {provider}',
    en: 'provider {provider} only',
  },
  'insights.flow.rangeAria': {
    zh: '模型流速时间范围',
    en: 'Model-flow time range',
  },
  'insights.flow.loading': {
    zh: '正在读取模型调用记录',
    en: 'Loading model calls',
  },
  'insights.flow.error.title': {
    zh: '模型流速暂时读不出来',
    en: 'The model-flow board is unavailable',
  },
  'insights.flow.error.body': {
    zh: '这台 daemon 可能还没提供 /api/insights/model。可以重试，或升级 service。',
    en: 'This daemon may not serve /api/insights/model yet. Retry, or upgrade the service.',
  },
  'insights.flow.empty.title': {
    zh: '还没有模型调用记录',
    en: 'No model calls yet',
  },
  'insights.flow.empty.body': {
    zh: '第一次调用结束后这里开始有数据；没有调用的一天不会被画成 0。',
    en: 'Data starts after the first finished call; a day without calls is never drawn as 0.',
  },
  'insights.flow.speed.title': {
    zh: '速度 · 长回复整体',
    en: 'Speed · long replies',
  },
  'insights.flow.speed.hint': {
    zh: '长回复 ≥500 token · 含首字 · tok/s · 阴影为 p50–p90',
    en: 'Long replies ≥500 tokens · includes the first token · tok/s · band p50–p90',
  },
  'insights.flow.gen.title': {
    zh: '产出与首字',
    en: 'Generation & first token',
  },
  'insights.flow.gen.hint': {
    zh: '首字之后的速度与首个增量的延迟；v10 起才有数据。',
    en: 'Speed after the first token, and the first delta latency; data exists only from v10.',
  },
  'insights.flow.genBlock.title': {
    zh: '产出阶段',
    en: 'Generation stage',
  },
  'insights.flow.genBlock.hint': {
    zh: '首字之后 · output ≥50 token · tok/s',
    en: 'After the first token · output ≥50 tokens · tok/s',
  },
  'insights.flow.ttftBlock.title': {
    zh: '首字延迟',
    en: 'First-token latency',
  },
  'insights.flow.ttftBlock.hint': {
    zh: '首个增量到达的毫秒数（含推理增量）· p50/p90',
    en: 'Milliseconds until the first delta, reasoning included · p50/p90',
  },
  'insights.flow.e2e.title': {
    zh: '端到端与上下文',
    en: 'End to end & context',
  },
  'insights.flow.e2e.hint': {
    zh: '一次调用的实际体感耗时与喂进去的上下文规模。',
    en: 'How a call actually felt, and how large the context fed into it was.',
  },
  'insights.flow.e2e.scope': {
    zh: '注意：端到端这一块是全部成功回复（error 为空且 output>0），不是只算长回复。',
    en: 'Note: the end-to-end block covers every successful reply (error empty and output>0), not only long ones.',
  },
  'insights.flow.e2eBlock.title': {
    zh: '端到端',
    en: 'End to end',
  },
  'insights.flow.e2eBlock.hint': {
    zh: '全部成功回复 · 含首字与收尾 · tok/s',
    en: 'Every successful reply · includes first token and teardown · tok/s',
  },
  'insights.flow.contextBlock.title': {
    zh: '单请求上下文',
    en: 'Per-request context',
  },
  'insights.flow.contextBlock.hint': {
    zh: 'usage.input 已含缓存命中 · token',
    en: 'usage.input already contains cache hits · tokens',
  },
  'insights.flow.coverage.from': {
    zh: '数据自 {from} 起 · {days} 天有记录',
    en: 'Data starts {from} · {days} days with records',
  },
  'insights.flow.coverage.window': {
    zh: '窗口 {from} → {to} · {n} 天',
    en: 'Window {from} → {to} · {n} days',
  },
  'insights.flow.coverage.instrumented': {
    zh: '首字时间自 {from} 起采集；此前的日期没有生成阶段与首字延迟。',
    en: 'First-token time is collected from {from}; earlier days have no generation or TTFT series.',
  },
  'insights.flow.coverage.notInstrumented': {
    zh: 'TTFT 与产出面板从上线当天起才有数据：本库还没有记到首字时间，历史不可回填，这里不画点、不补 0。',
    en: 'TTFT and generation panels start on the day the field shipped: this database has no first-token time yet, history cannot be backfilled, so nothing is drawn and nothing is zero-filled.',
  },
  'insights.flow.coverage.truncated': {
    zh: '{n} 个会话已达 500 行上限，较早日期可能偏低。',
    en: '{n} session(s) hit the 500-row cap, so earlier days may be under-counted.',
  },
  'insights.flow.coverage.gaps': {
    zh: '只画有记录的天：没有调用的一天不连线、不补 0；日桶固定 UTC。',
    en: 'Only days with records are drawn: a day without calls is a gap, never a 0. Days are UTC.',
  },
  'insights.flow.coverage.percentile': {
    zh: '分位是服务端的 round((n-1)p/100)，与上下文面板的线性插值可能差一个样本。',
    en: 'Percentiles are the server’s round((n-1)p/100) and can differ by one sample from the context board’s interpolation.',
  },
  'insights.flow.coverage.at': {
    zh: '更新于 {time}',
    en: 'Updated {time}',
  },
  'insights.flow.table.day': {
    zh: '日期',
    en: 'Day',
  },
  'insights.flow.table.n': {
    zh: '样本',
    en: 'n',
  },
  'insights.flow.samples': {
    zh: 'n={n}',
    en: 'n={n}',
  },
  'insights.flow.table.status': {
    zh: '状态',
    en: 'Status',
  },
  'insights.flow.insufficientN': {
    zh: '样本不足（n={n}）',
    en: 'Not enough samples (n={n})',
  },
  'insights.flow.insufficientNote': {
    zh: '{n} 天样本不足（n<30），不画点也不外推。',
    en: '{n} day(s) have fewer than 30 samples: no point is drawn and nothing is extrapolated.',
  },
  'insights.flow.noRecord': {
    zh: '无记录',
    en: 'No records',
  },
  'insights.flow.noPoints': {
    zh: '窗口内没有达到 30 个样本的一天，不画点。',
    en: 'No day in this window reaches 30 samples, so nothing is plotted.',
  },
  'insights.flow.notInstrumentedShort': {
    zh: '还没有采到首字时间（v10 起），不画点也不补 0。',
    en: 'No first-token time has been recorded yet (v10+); nothing is plotted or zero-filled.',
  },
  'insights.flow.p50': {
    zh: 'p50',
    en: 'p50',
  },
  'insights.flow.p75': {
    zh: 'p75',
    en: 'p75',
  },
  'insights.flow.p90': {
    zh: 'p90',
    en: 'p90',
  },
  /* ADR-0006 multi-agent selector. Only rendered when `/api/info` advertises
   * `agents.multi`; a single-agent daemon never sees these strings. */
  'agents.label': {
    zh: 'Agent',
    en: 'Agent',
  },
  'agents.choose': {
    zh: '选择 agent',
    en: 'Choose an agent',
  },
  'agents.newSession': {
    zh: '新会话使用',
    en: 'New sessions use',
  },
  'agents.defaultTag': {
    zh: '默认',
    en: 'Default',
  },
  'agents.badgeAria': {
    zh: '会话 agent：{name}',
    en: 'Session agent: {name}',
  },
  'agents.state.running': {
    zh: '运行中',
    en: 'Running',
  },
  'agents.state.stopped': {
    zh: '按需启动',
    en: 'Starts on demand',
  },
  'agents.state.error': {
    zh: '启动失败',
    en: 'Failed to start',
  },
  'agents.errorHint': {
    zh: '发送消息会由后端报错，仍可继续编辑会话。',
    en: 'Sending still goes through the daemon, which will report the error.',
  },
  'agents.idleHint': {
    zh: '不在后台常驻，打开它的会话或发送消息时自动启动。',
    en: 'Not kept warm: it starts when you open its sessions or send a message.',
  },
  'agents.auth.required': {
    zh: '需要登录',
    en: 'Login required',
  },
  'agents.auth.open': {
    zh: '打开登录链接',
    en: 'Open login link',
  },
  'agents.auth.createFailed': {
    zh: '该 agent 需要登录后才能新建会话，请打开登录链接完成登录后重试。',
    en: 'This agent needs a login before a new session can start. Open the login link, then retry.',
  },
  /* 「添加 Agent」 (`agents.manage`). Only a daemon that advertises the bit and
   * answers `GET /api/agents/presets` 200 ever renders these strings. */
  'agentAdd.entry': {
    zh: '添加 Agent',
    en: 'Add agent',
  },
  'agentAdd.title': {
    zh: '添加 Agent',
    en: 'Add an agent',
  },
  'agentAdd.hint': {
    zh: '选一个预设，或自定义一条 command。',
    en: 'Pick a preset, or define a command of your own.',
  },
  'agentAdd.aria': {
    zh: '添加 agent 弹窗',
    en: 'Add agent dialog',
  },
  'agentAdd.presets': {
    zh: '预设',
    en: 'Presets',
  },
  'agentAdd.custom': {
    zh: '自定义',
    en: 'Custom',
  },
  'agentAdd.customHint': {
    zh: '自己给一条启动命令；id 就是之后写进会话的 agent 名。',
    en: 'Give a start command; the id is what sessions will bind to.',
  },
  'agentAdd.field.id': {
    zh: 'ID',
    en: 'ID',
  },
  'agentAdd.field.name': {
    zh: '名称',
    en: 'Name',
  },
  'agentAdd.field.command': {
    zh: '命令',
    en: 'Command',
  },
  'agentAdd.field.cwd': {
    zh: '工作目录',
    en: 'Working directory',
  },
  'agentAdd.commandHint': {
    zh: '空格分隔；含空格的参数用引号包起来，例如 `"code buddy" --acp`。',
    en: 'Space separated; quote arguments that contain spaces, e.g. `"code buddy" --acp`.',
  },
  'agentAdd.unavailable': {
    zh: '未安装',
    en: 'Not installed',
  },
  'agentAdd.howToFix': {
    zh: '修复方式',
    en: 'How to fix',
  },
  'agentAdd.login': {
    zh: '打开登录链接',
    en: 'Open login link',
  },
  'agentAdd.authBadge': {
    zh: '未登录',
    en: 'Not signed in',
  },
  'agentAdd.action.add': {
    zh: '添加',
    en: 'Add',
  },
  'agentAdd.action.adding': {
    zh: '正在添加…',
    en: 'Adding…',
  },
  'agentAdd.action.remove': {
    zh: '移除',
    en: 'Remove',
  },
  'agentAdd.restarting': {
    zh: '正在重启，稍后自动重连…',
    en: 'Restarting — the console will reconnect automatically…',
  },
  'agentAdd.added': {
    zh: '已添加 {name}',
    en: 'Added {name}',
  },
  'agentAdd.error.exists': {
    zh: '该 agent 已存在',
    en: 'That agent already exists',
  },
  'agentAdd.error.unsupported': {
    zh: '当前 service 版本不支持管理 agent，请升级 daemon 后重试。',
    en: 'This service does not support managing agents yet. Upgrade the daemon and retry.',
  },
  'agentAdd.error.failed': {
    zh: '添加失败：{message}',
    en: 'Could not add the agent: {message}',
  },
  'agentAdd.error.idRequired': {
    zh: '请填写 ID',
    en: 'ID is required',
  },
  'agentAdd.error.idInvalid': {
    zh: 'ID 只能包含字母、数字、`_`、`.`、`-`',
    en: 'ID may only use letters, digits, `_`, `.` and `-`',
  },
  'agentAdd.error.nameRequired': {
    zh: '请填写名称',
    en: 'Name is required',
  },
  'agentAdd.error.commandRequired': {
    zh: '请填写启动命令',
    en: 'Command is required',
  },
  'agentAdd.error.cwdRequired': {
    zh: '请填写工作目录',
    en: 'Working directory is required',
  },
  'agentAdd.error.cwdAbsolute': {
    zh: '工作目录必须是绝对路径',
    en: 'Working directory must be an absolute path',
  },
  'agentAdd.remove.title': {
    zh: '移除 agent',
    en: 'Remove agent',
  },
  'agentAdd.remove.body': {
    zh: '移除「{name}」后，新会话将不能再选它；已开的会话不受影响。',
    en: 'After removing “{name}” new sessions can no longer pick it. Open sessions are untouched.',
  },
  'agentAdd.remove.confirm': {
    zh: '确认移除',
    en: 'Remove it',
  },
  'agentAdd.remove.removing': {
    zh: '正在移除…',
    en: 'Removing…',
  },
  'agentAdd.remove.failed': {
    zh: '移除失败：{message}',
    en: 'Could not remove the agent: {message}',
  },
  'agentAdd.remove.aria': {
    zh: '移除 agent 确认',
    en: 'Remove agent confirmation',
  },
  /* Phase 4 — browse an agent's own session log (`agents.history`). */
  'agentHistory.entry': {
    zh: 'Agent 历史',
    en: 'Agent history',
  },
  'agentHistory.entryHint': {
    zh: '浏览这个 agent 自己保存的会话，点开即可继续',
    en: 'Browse the sessions this agent kept for itself — open one directly',
  },
  'agentHistory.eyebrow': {
    zh: 'Agent 历史',
    en: 'Agent history',
  },
  'agentHistory.title': {
    zh: 'Agent 历史（直接打开，不复制）',
    en: 'Agent history (opened directly, nothing copied)',
  },
  'agentHistory.hint': {
    zh: '这里的会话已经在这个 agent 的会话列表里：选中一条就直接打开并接着用，不复制、不新建。',
    en: 'These sessions already sit in this agent’s session list: picking one opens it as-is — nothing is copied or created.',
  },
  'agentHistory.open': {
    zh: '打开',
    en: 'Open',
  },
  'agentHistory.agent': {
    zh: 'Agent',
    en: 'Agent',
  },
  'agentHistory.chooseAgent': {
    zh: '选择 agent',
    en: 'Choose an agent',
  },
  'agentHistory.state.loading': {
    zh: '正在加载历史会话…',
    en: 'Loading history…',
  },
  'agentHistory.state.unsupported': {
    zh: '当前 agent 不支持浏览历史',
    en: 'This agent does not support history browsing',
  },
  'agentHistory.state.unsupportedBody': {
    zh: '升级 service 或换一个支持 agents.history 的 agent 后再试。',
    en: 'Upgrade the service or pick an agent that advertises agents.history.',
  },
  'agentHistory.state.error': {
    zh: '历史会话加载失败',
    en: 'Could not load history',
  },
  'agentHistory.empty': {
    zh: '这个 agent 没有历史会话',
    en: 'This agent has no history sessions',
  },
  'agentHistory.emptyBody': {
    zh: '换一个 agent，或先让它跑几轮对话再回来。',
    en: 'Pick another agent, or run a few turns with this one first.',
  },
  'agentHistory.loadMore': {
    zh: '加载更多',
    en: 'Load more',
  },
  'agentHistory.loadFailed': {
    zh: '加载下一页失败：{message}',
    en: 'Could not load the next page: {message}',
  },
  'agentHistory.messages': {
    zh: '{n} 条消息',
    en: '{n} messages',
  },
  'agentHistory.missing': {
    zh: '会话不在当前列表里，可能已被 agent 删除',
    en: 'That session is not in the current list — the agent may have deleted it',
  },
  // ADR-0007 mid-turn delivery: the §8 chip copy, verbatim (TUI keeps the same
  // strings so all three clients read the same). `▸` is added by the view.
  'steer.chip.pending': {
    zh: '已受理 · 等待投递点 ({seconds}s)',
    en: 'Accepted · waiting for a delivery point ({seconds}s)',
  },
  'steer.chip.pendingTools': {
    zh: ' · 已读到',
    en: ' · read',
  },
  'steer.chip.consumed': {
    zh: '已插话',
    en: 'Steered',
  },
  'steer.chip.queued': {
    zh: '已转排队 · 第 {position} 位',
    en: 'Queued · position {position}',
  },
  'steer.chip.discarded': {
    zh: '未送达 · 已撤回',
    en: 'Not delivered · withdrawn',
  },
  'steer.chip.brokenKept': {
    zh: '已打断 · 保留已完成的工作',
    en: 'Interrupted · kept the completed work',
  },
  'steer.chip.brokenQueued': {
    zh: '已打断 · 回合退场后立即发送（第 {position} 位）',
    en: 'Interrupted · sends as soon as the turn exits (position {position})',
  },
  'steer.chip.evicted': {
    zh: '{n} 条插话已滑出上下文',
    en: '{n} steer(s) fell out of the context window',
  },
  'steer.action.withdraw': {
    zh: '撤回',
    en: 'Withdraw',
  },
  'steer.action.switch': {
    zh: '改投',
    en: 'Switch',
  },
  'steer.hint.switchQueued': {
    zh: '已取回插话：按 ctrl+Enter 改为排队，或 Enter 重新插话',
    en: 'Took the steer back: press ctrl+Enter to queue it, or Enter to steer again',
  },
  'steer.hint.switchSteered': {
    zh: '已取回排队消息：按 Enter 改为插话，或 ctrl+Enter 重新排队',
    en: 'Took the queued message back: press Enter to steer, or ctrl+Enter to queue again',
  },
  'steer.accepted': {
    zh: '已插话，将在下一步生效',
    en: 'Steer accepted — it lands at the next step',
  },
  'steer.dropped.queued': {
    zh: '插话未能在中途送达，已转为排队 · 第 {position} 位',
    en: 'Steer could not land mid-turn — queued at position {position}',
  },
  'steer.dropped.queuedAny': {
    zh: '插话未能在中途送达，已转为排队',
    en: 'Steer could not land mid-turn — it is queued',
  },

  /* -------------------------------------------------- remote restart (daemon) */
  'restart.card.title': {
    zh: '守护进程',
    en: 'Daemon',
  },
  'restart.card.hint': {
    zh: '重启这台机器上的 nini 服务。正在运行的回合会被中断。',
    en: 'Restart the nini service on this machine. Running turns are interrupted.',
  },
  'restart.action': {
    zh: '重启服务',
    en: 'Restart service',
  },
  'restart.confirm.title': {
    zh: '重启服务？',
    en: 'Restart the service?',
  },
  'restart.confirm.body': {
    zh: '会断开所有客户端的连接，服务重启约需 2–5 秒。',
    en: 'Every client will disconnect. The restart takes about 2–5 seconds.',
  },
  'restart.confirm.action': {
    zh: '确认重启',
    en: 'Restart now',
  },
  'restart.state.restarting': {
    zh: '正在重启…',
    en: 'Restarting…',
  },
  'restart.state.restartingHint': {
    zh: '最多等待 30 秒；超时会给出可通过 SSH 执行的恢复命令。',
    en: 'Waiting up to 30 seconds; a timeout prints the recovery command to run over SSH.',
  },
  'restart.state.busy': {
    zh: '另一个重启正在进行中，正在等待服务恢复…',
    en: 'Another restart is already in progress — waiting for the service to come back…',
  },
  'restart.state.recovered': {
    zh: '已重启 · 版本 {version}',
    en: 'Restarted · version {version}',
  },
  'restart.state.timeout': {
    zh: '服务没有在 30 秒内恢复。',
    en: 'The service did not come back within 30 seconds.',
  },
  'restart.state.timeoutHint': {
    zh: '在这台机器上通过 SSH 执行下面这条命令手动恢复：',
    en: 'Recover it by running this on the machine over SSH:',
  },
  'restart.state.failed': {
    zh: '重启请求失败：{message}',
    en: 'The restart request failed: {message}',
  },
  'restart.lastError': {
    zh: '上次重启失败：{error}',
    en: 'The last restart failed: {error}',
  },
  'restart.lastErrorHint': {
    zh: '如果服务当前没有响应，请在机器上通过 SSH 执行：',
    en: 'If the service is not answering, run this on the machine over SSH:',
  },
  'loop.entry': {
    zh: '托管模式',
    en: 'Managed loop',
  },
  'loop.entry.aria': {
    zh: '开启托管模式：把目标与工具放行一起交给 agent',
    en: 'Start managed mode: hand the goal and tool approvals to the agent',
  },
  'loop.start.title': {
    zh: '托管模式',
    en: 'Managed mode',
  },
  'loop.start.goal': {
    zh: '目标（原样交给 agent，不解释不改写）',
    en: 'Goal (handed to the agent verbatim)',
  },
  'loop.start.risk': {
    zh: '托管期间该会话所有工具自动放行、没有确认框，可能删除工作区外文件、覆盖未提交工作或外发数据。',
    en: 'While the loop runs every tool call in this session is auto-approved with no prompt — it may delete files outside the workspace, overwrite uncommitted work, or send data out.',
  },
  'loop.start.ack': {
    zh: '我已理解风险，托管期间不再询问',
    en: 'I understand the risk; do not ask again while it runs',
  },
  'loop.start.submit': {
    zh: '开始托管',
    en: 'Start',
  },
  'loop.start.needAck': {
    zh: '请先勾选风险确认',
    en: 'Tick the risk confirmation first',
  },
  'loop.start.needGoal': {
    zh: '请填写目标',
    en: 'Enter a goal first',
  },
  'loop.sheet.title': {
    zh: '托管运行态',
    en: 'Loop status',
  },
  'loop.sheet.round': {
    zh: '第 {round}/{max} 轮',
    en: 'Round {round}/{max}',
  },
  'loop.sheet.spent': {
    zh: '已花 {rounds} 轮 · 无进展 {noProgress} · {elapsed}',
    en: 'Spent {rounds} rounds · {noProgress} without progress · {elapsed}',
  },
  'loop.reason': {
    zh: '最近一条原因',
    en: 'Last reason',
  },
  'loop.sheet.checks': {
    zh: '验收 {passed}/{total} 通过',
    en: 'Checks {passed}/{total} passing',
  },
  'loop.sheet.noChecks': {
    zh: '还没有验收项',
    en: 'No checks yet',
  },
  'loop.action.pause': {
    zh: '暂停',
    en: 'Pause',
  },
  'loop.action.resume': {
    zh: '继续',
    en: 'Resume',
  },
  'loop.action.stop': {
    zh: '停止托管',
    en: 'Stop loop',
  },
  'loop.action.audit': {
    zh: '看审计',
    en: 'Audit',
  },
  'loop.stop.confirm': {
    zh: '停止托管后该会话恢复逐次确认。确定停止？',
    en: 'Stopping restores per-call approvals for this session. Stop the loop?',
  },
  'loop.stop.confirmAction': {
    zh: '停止',
    en: 'Stop',
  },
  'loop.notice.started': {
    zh: '托管已开始 · 所有工具自动放行',
    en: 'Loop started · every tool call is auto-approved',
  },
  'loop.notice.paused': {
    zh: '已暂停',
    en: 'Paused',
  },
  'loop.notice.resumed': {
    zh: '已继续',
    en: 'Resumed',
  },
  'loop.notice.stopped': {
    zh: '托管已停止',
    en: 'Loop stopped',
  },
  'loop.notice.failed': {
    zh: '托管操作失败：{message}',
    en: 'Loop action failed: {message}',
  },
  'loop.legacy': {
    zh: 'daemon 不支持托管，已按普通消息发送',
    en: 'This daemon has no managed loop; sent as a normal message',
  },
  'settings.short': {
    zh: '设置',
    en: 'Settings',
  },
  'settings.title': {
    zh: '设置',
    en: 'Settings',
  },
  'settings.back': {
    zh: '返回控制台',
    en: 'Back to console',
  },
  'settings.subtitle': {
    zh: '配对、语言、主题与应用级设置都在这一页',
    en: 'Pairing, language, theme and app-level settings in one page',
  },
  // T780 — settings search. Empty input renders nothing extra; a query with no
  // hits says so instead of showing a blank area.
  'settings.search.label': {
    zh: '搜索设置',
    en: 'Search settings',
  },
  'settings.search.placeholder': {
    zh: '搜索设置项（支持中英文 / 拼音首字母）',
    en: 'Search settings (zh / en / pinyin initials)',
  },
  'settings.search.empty': {
    zh: '没有匹配的设置',
    en: 'No matching settings',
  },
  // T822 ② — 长解释的展开按钮（默认折叠）。
  'settings.info.more': {
    zh: '详细说明',
    en: 'Details',
  },
  'settings.lang.zh': {
    zh: '中文',
    en: '中文',
  },
  'settings.lang.en': {
    zh: 'English',
    en: 'English',
  },
  'settings.tab.appearance': {
    zh: '外观',
    en: 'Appearance',
  },
  'settings.tab.storage': {
    zh: '存储',
    en: 'Storage',
  },
  'settings.tab.connectors': {
    zh: '连接器',
    en: 'Connectors',
  },
  'settings.tab.import': {
    zh: '导入',
    en: 'Import',
  },
  'settings.tab.identity': {
    zh: '身份',
    en: 'Identity',
  },
  'settings.tab.service': {
    zh: '服务',
    en: 'Service',
  },
  // T800 — 服务段里两个**不同方向**的配对入口，文案不许混用：
  //   远程机器 = 我连别人（本窗口地址簿）；配对管理 = 别人连我（本机发的码）。
  'settings.service.remoteMachines': {
    zh: '远程机器',
    en: 'Remote machines',
  },
  'settings.service.remoteMachinesHint': {
    zh: '我连别人：地址簿与配对码输入',
    en: 'Me → others: address book and code entry',
  },
  // T823 — token usage panel (contract §55). Token counts only: no amount,
  // currency or estimate copy anywhere.
  'settings.usage.title': { zh: '用量统计', en: 'Token usage' },
  'settings.usage.subtitle': {
    zh: '按模型调用次数统计 token（只给 token 数，不含任何金额）',
    en: 'Token counts per model call — token counts only, never an amount',
  },
  'settings.usage.refresh': { zh: '刷新', en: 'Refresh' },
  'settings.usage.range': { zh: '时间范围', en: 'Time range' },
  'settings.usage.rangeDays': { zh: '近 {n} 天', en: 'Last {n} days' },
  'settings.usage.dimension.project': { zh: '项目', en: 'Project' },
  'settings.usage.dimension.agent': { zh: 'Agent', en: 'Agent' },
  'settings.usage.dimension.code': { zh: '配对码', en: 'Pairing code' },
  'settings.usage.dimension.user': { zh: '用户', en: 'User' },
  'settings.usage.col.input': { zh: '输入', en: 'Input' },
  'settings.usage.col.output': { zh: '输出', en: 'Output' },
  'settings.usage.col.cached': { zh: '缓存', en: 'Cached' },
  'settings.usage.col.reasoning': { zh: '推理', en: 'Reasoning' },
  'settings.usage.col.total': { zh: '合计', en: 'Total' },
  'settings.usage.col.calls': { zh: '调用', en: 'Calls' },
  'settings.usage.col.sessions': { zh: '会话', en: 'Sessions' },
  'settings.usage.unattributed': { zh: '未归属', en: 'Unattributed' },
  'settings.usage.unattributedHint': {
    zh: '未归属：{tokens} token / {calls} 次调用（旧数据不回填，也不按后续会话猜测）',
    en: 'Unattributed: {tokens} tokens / {calls} calls (old rows are never backfilled or guessed)',
  },
  'settings.usage.credibleFrom': {
    zh: '归属可信起点：{from}',
    en: 'Attribution is credible from {from}',
  },
  'settings.usage.empty': { zh: '该时间范围内没有用量。', en: 'No usage in this range.' },
  'settings.usage.loading': { zh: '正在读取用量……', en: 'Loading usage…' },
  'settings.usage.error': { zh: '读取用量失败。', en: 'Failed to load usage.' },
  'settings.usage.unsupported': {
    zh: '此服务不支持用量统计。',
    en: 'This service does not support usage stats.',
  },
  // T800 — 配对管理（contract §49）。文案与 App 同口径（apps/mobile/src/i18n.ts），
  // 撤销的语义按 T875：已开通道不踢 / 断线后 ?ct= 重连被拒、需要重新配对。
  'settings.pairing.title': {
    zh: '配对管理',
    en: 'Pairing management',
  },
  'settings.pairing.subtitle': {
    zh: '别人连这台：中继状态、本机发出的配对码与撤销',
    en: 'Others → this machine: relay status, codes this machine minted, and revocation',
  },
  'settings.pairing.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'settings.pairing.loading': {
    zh: '正在读取配对码…',
    en: 'Loading pairings…',
  },
  'settings.pairing.relay': {
    zh: '中继',
    en: 'Relay',
  },
  'settings.pairing.connected': {
    zh: '已连接',
    en: 'Connected',
  },
  'settings.pairing.disconnected': {
    zh: '未连接',
    en: 'Not connected',
  },
  'settings.pairing.disabled': {
    zh: '未启用',
    en: 'Off',
  },
  'settings.pairing.disabledHint': {
    zh: '这台机器没有启用中继，无法生成配对码。启用中继后这里会出现配对码与在线客户端。',
    en: 'The relay is off on this machine, so no pairing code can be minted. Once it is enabled, the code list and online clients appear here.',
  },
  'settings.pairing.relayUrl': {
    zh: '中继地址',
    en: 'Relay address',
  },
  'settings.pairing.machineId': {
    zh: '本机 machine id',
    en: 'Machine id',
  },
  'settings.pairing.clients': {
    zh: '当前在线客户端',
    en: 'Online clients',
  },
  'settings.pairing.listTitle': {
    zh: '配对码',
    en: 'Pairing codes',
  },
  'settings.pairing.empty': {
    zh: '没有待使用的码',
    en: 'No codes waiting to be used',
  },
  'settings.pairing.defaultLabel': {
    zh: '未命名',
    en: 'Unnamed',
  },
  'settings.pairing.expires': {
    zh: '{when} 到期',
    en: 'expires {when}',
  },
  'settings.pairing.expiresRelay': {
    zh: '{when} 到期（本机记录，实际由中继决定）',
    en: 'expires {when} (local record; relay decides)',
  },
  // T1014: the key name is historical. A null `expires_at` in the roster is
  // what this machine recorded (PairingStore ttl=None), NOT “never expires”:
  // the relay always applies a finite TTL (default 300 s, ceiling 3600 s).
  'settings.pairing.forever': {
    zh: '本机未记录到期 · 实际由中继决定',
    en: 'No local expiry recorded · relay decides',
  },
  'settings.pairing.revoked': {
    zh: '已撤销',
    en: 'Revoked',
  },
  'settings.pairing.revoke': {
    zh: '撤销',
    en: 'Revoke',
  },
  'settings.pairing.revokeMessage': {
    zh: '撤销后这个码不能再用于新连接；已经连上的设备不会被断开，但断线后重连会被拒绝，需要重新配对。',
    en: 'Once revoked, this code cannot open any new connection. Devices already connected are not dropped, but a reconnect after a drop is refused and they must pair again.',
  },
  'settings.pairing.revokeConfirm': {
    zh: '确认撤销',
    en: 'Revoke code',
  },
  'settings.pairing.generate': {
    zh: '生成配对码',
    en: 'Create code',
  },
  'settings.pairing.ttl': {
    zh: '有效期',
    en: 'Valid for',
  },
  'settings.pairing.ttl.10m': {
    zh: '10 分钟',
    en: '10 minutes',
  },
  'settings.pairing.ttl.1h': {
    zh: '1 小时',
    en: '1 hour',
  },
  'settings.pairing.ttl.forever': {
    zh: '由中继决定（默认 5 分钟）',
    en: 'Relay decides (default 5 min)',
  },
  'settings.pairing.ttlHint': {
    zh: '「由中继决定」= 不指定 TTL，由中继按自己的默认值（5 分钟）与上限（1 小时）裁定；列表里的时间只是本机记录，实际有效期以中继为准。',
    en: '“Relay decides” omits the TTL: the relay applies its own default (5 minutes) and ceiling (1 hour). The time in the list is only this machine’s record; the relay decides the real expiry.',
  },
  'settings.pairing.singleUse': {
    zh: '一码一用',
    en: 'Single use',
  },
  'settings.pairing.singleUseHint': {
    zh: '连上后这张码立刻作废',
    en: 'the code dies the moment it is used',
  },
  'settings.pairing.generated': {
    zh: '新配对码',
    en: 'New pairing code',
  },
  'settings.pairing.generatedHint': {
    zh: '在另一台设备的 Nini 里输入这个码',
    en: 'Enter this code in Nini on the other device',
  },
  'settings.pairing.generatedOnce': {
    zh: '只显示这一次，离开后无法再次查看',
    en: 'shown once; it cannot be shown again after you leave',
  },
  'settings.pairing.copy': {
    zh: '复制',
    en: 'Copy',
  },
  'settings.pairing.copied': {
    zh: '已复制',
    en: 'Copied',
  },
  'settings.pairing.copyFailed': {
    zh: '复制失败',
    en: 'Copy failed',
  },
  // T1015 — 与 App 对齐的两项功能：改名（PATCH 按 pairing_id）与全部撤销
  // （POST /api/relay/pairings/revoke-all）。文案沿用 App 的 T875 三层语义：
  // 已打开的会话不立刻断开；断线重连会被拒 → 需要重新配对；要现在断开只有轮换密钥。
  'settings.pairing.rename': {
    zh: '改名',
    en: 'Rename',
  },
  'settings.pairing.renameLabel': {
    zh: '备注名',
    en: 'Label',
  },
  'settings.pairing.save': {
    zh: '保存',
    en: 'Save',
  },
  'settings.pairing.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'settings.pairing.renamed': {
    zh: '已改名',
    en: 'Renamed',
  },
  'settings.pairing.danger': {
    zh: '危险操作',
    en: 'Danger zone',
  },
  'settings.pairing.dangerHint': {
    zh: '以下操作影响所有已配对设备，均需二次确认',
    en: 'These affect every paired device and each asks for confirmation',
  },
  'settings.pairing.revokeAll': {
    zh: '全部撤销',
    en: 'Revoke all',
  },
  'settings.pairing.revokeAllTitle': {
    zh: '撤销全部配对码？',
    en: 'Revoke every pairing code?',
  },
  'settings.pairing.revokeAllMessage': {
    zh: '所有未撤销的码立刻失效，无法再建立新连接；已经打开的会话不会立刻断开，但断线重连会失败、需要重新配对。想现在断开所有设备，请用「轮换密钥」。',
    en: 'Every live code stops working at once and cannot open a new connection. Open sessions are not dropped right away, but a dropped device cannot reconnect and must pair again. To drop every device now, use “Rotate machine key”.',
  },
  'settings.pairing.revokeAllConfirm': {
    zh: '确认全部撤销',
    en: 'Revoke every code',
  },
  'settings.pairing.revokeAllDone': {
    zh: '已撤销 {n} 张码',
    en: 'Revoked {n} codes',
  },
  'settings.pairing.rotate': {
    zh: '轮换机器密钥',
    en: 'Rotate machine key',
  },
  'settings.pairing.rotateHint': {
    zh: '所有已连接设备都会断开，需要重新配对',
    en: 'Every connected device is dropped and must pair again',
  },
  'settings.pairing.rotateQuestion': {
    zh: '确认轮换机器密钥？',
    en: 'Rotate the machine key?',
  },
  'settings.pairing.rotateConfirm': {
    zh: '轮换',
    en: 'Rotate',
  },
  'settings.pairing.note': {
    zh: '本机不知道每个配对码是哪台设备用的：中继持有客户端身份，所以列表里没有设备名。',
    en: 'This machine cannot tell which device used each code — the relay holds the client identity — so the list carries no device names.',
  },
  'settings.pairing.generatedNotice': {
    zh: '已生成新的配对码',
    en: 'New pairing code created',
  },
  'settings.pairing.revokedNotice': {
    zh: '已撤销这张码',
    en: 'Code revoked',
  },
  'settings.pairing.rotatedNotice': {
    zh: '密钥已轮换，中继正在重连',
    en: 'Key rotated; the relay is reconnecting',
  },
  'settings.pairing.failed': {
    zh: '服务没有返回配对码',
    en: 'The service returned no pairing code',
  },
  'settings.pairing.needAdmin': {
    zh: '需要管理员权限：当前账号不能管理配对',
    en: 'Admin required: this account cannot manage pairings',
  },
  'settings.pairing.relayOffline': {
    zh: '中继不可达：请检查这台机器的中继配置或网络',
    en: 'Relay unreachable: check this machine’s relay config or network',
  },
  'settings.pairing.relayError': {
    zh: '中继拒绝了这次操作，请稍后重试',
    en: 'The relay refused this action; try again later',
  },
  'settings.pairing.conflict': {
    zh: '状态冲突，请刷新后重试',
    en: 'State conflict; refresh and try again',
  },
  'settings.pairing.network': {
    zh: '网络中断：没能连上这台机器',
    en: 'Network interrupted: could not reach this machine',
  },
  'settings.pairing.unknown': {
    zh: '操作失败，请重试',
    en: 'Failed; try again',
  },
  // T1226 — the server error codes both clients name directly (mirrors
  // `apps/web/src/lib/errorCopy.ts` SERVICE_ERROR_KEYS).
  'settings.pairing.storeBusy': {
    zh: '存储正忙：本次操作没有写入，请稍后重试',
    en: 'Store busy: nothing was written — try again shortly',
  },
  'settings.pairing.hostOnlyApproval': {
    zh: '只有主机能批准这个操作',
    en: 'Only the host can approve this action',
  },
  'settings.pairing.nameTaken': {
    zh: '名字已被占用：请换一个访客名字',
    en: 'Name taken: choose a different guest name',
  },
  'settings.pairing.codeTaken': {
    zh: '配对码已被占用：请重新生成',
    en: 'Pairing code taken: create a new code',
  },
  'settings.appearance.theme': {
    zh: '主题',
    en: 'Theme',
  },
  'settings.appearance.themeHint': {
    zh: '跟随系统 / 浅色 / 深色',
    en: 'System / light / dark',
  },
  'settings.appearance.themeDetail': {
    zh: '「跟随系统」会随操作系统的外观切换；选择浅色或深色后固定不变。主题只影响这个浏览器窗口。',
    en: 'Following the system flips with the OS appearance; choosing light or dark pins it. The theme is local to this browser window.',
  },
  'settings.appearance.language': {
    zh: '语言',
    en: 'Language',
  },
  'settings.appearance.languageHint': {
    zh: '界面语言，立即生效',
    en: 'UI language, applied immediately',
  },
  'settings.appearance.languageDetail': {
    zh: '只影响控制台界面的文案；会话内容、模型输出与工作区文件不会被翻译。选择会记住，下次打开直接生效。',
    en: 'Only the console UI copy changes; session text, model output and workspace files are never translated. The pick is remembered for the next visit.',
  },
  'settings.localRetention.title': {
    zh: '本地保留期',
    en: 'Local retention',
  },
  'settings.localRetention.summary': {
    zh: '超过期限的正文从本机清理',
    en: 'Bodies past the window are evicted locally',
  },
  'settings.localRetention.hint': {
    zh: '超过此期限未打开的会话正文会从本机清理（重开时重新同步）；已删除数据的墓碑另行按 7 天清理，不受此设置影响',
    en: 'Transcripts not opened within this window are evicted from this device (they resync when reopened). Deletion tombstones are swept separately after 7 days, regardless of this setting',
  },
  'settings.localRetention.permanent': {
    zh: '永久保留',
    en: 'Keep permanently',
  },
  'settings.localRetention.permanentHint': {
    zh: '不按时间清理会话正文；本地体积上限仍然生效',
    en: 'Never evict by age; the local size cap still applies',
  },
  // T822 ② — 永久保留的开关在「危险操作」里；存储页只显示状态与跳转。
  'settings.localRetention.permanentOn': {
    zh: '永久保留已开启（不按时间清理）。',
    en: 'Permanent retention is on (nothing is evicted by age).',
  },
  'settings.localRetention.permanentJump': {
    zh: '在「危险操作」里关闭',
    en: 'Turn it off in the danger zone',
  },
  'settings.localRetention.belowMin': {
    zh: '本地保留期不能少于 {min} 个月',
    en: 'Local retention cannot be shorter than {min} months',
  },
  'settings.localRetention.invalidFallback': {
    zh: '存储的保留期无效，已按 {months} 个月处理',
    en: 'The stored retention was invalid; using {months} months',
  },
  'settings.localRetention.saved': {
    zh: '已保存，立即生效',
    en: 'Saved; applies immediately',
  },
  'settings.localCache.title': {
    zh: '本地容量',
    en: 'Local cache size',
  },
  'settings.localCache.summary': {
    zh: '本机缓存占用上限',
    en: 'Cap on this device’s cached transcript',
  },
  'settings.localCache.hint': {
    zh: '本机缓存占用上限：默认 1024 MiB（1 GiB），最小 256 MiB，不设上限；超过上限的旧正文会被清理（重开时重新同步）',
    en: 'Cap on this device’s cached transcript: default 1024 MiB (1 GiB), minimum 256 MiB, no maximum; older bodies over the cap are evicted (they resync when reopened)',
  },
  'settings.localCache.unit': {
    zh: 'MiB',
    en: 'MiB',
  },
  'settings.localCache.save': {
    zh: '保存',
    en: 'Save',
  },
  'settings.localCache.restoreDefault': {
    zh: '恢复默认',
    en: 'Restore default',
  },
  'settings.localCache.belowMin': {
    zh: '本地容量不能小于 {min} MiB',
    en: 'Local cache size cannot be smaller than {min} MiB',
  },
  'settings.localCache.invalidFallback': {
    zh: '存储的容量设置无效，已按 {mib} MiB 处理',
    en: 'The stored cache size was invalid; using {mib} MiB',
  },
  'settings.localCache.saved': {
    zh: '已保存，立即生效',
    en: 'Saved; applies immediately',
  },
  // T822 ② — 「危险操作」一屏：五项集中在这里，每条两步确认（第一下只 arm）。
  'settings.danger.title': {
    zh: '危险操作',
    en: 'Danger zone',
  },
  'settings.danger.intro': {
    zh: '这些操作不常用，且无法撤销或会话会短暂中断；每一条都需要再确认一次。',
    en: 'These are rare and cannot be undone (or briefly interrupt the session); each one asks for a second confirmation.',
  },
  'settings.danger.cache': {
    zh: '清空界面缓存',
    en: 'Clear UI cache',
  },
  'settings.danger.cacheHint': {
    zh: '只清列表快照、浮窗位置（收藏的离线副本仅当会话在服务端持有时一并清）；本地会话库与偏好原样保留',
    en: 'Only the list snapshot and float-window positions (the favourites offline copy too, when the server owns the list); transcripts and preferences stay',
  },
  'settings.danger.cacheConfirm': {
    zh: '确认清空界面缓存？',
    en: 'Clear the UI cache?',
  },
  // T841 — appended to the two-step confirm line: a server-owned favourites
  // list stays on the daemon even when its local offline copy is cleared.
  'settings.danger.cacheConfirmKeepFavorites': {
    zh: '服务端持有的收藏不会被删除。',
    en: 'Favourites stored on the server will not be deleted.',
  },
  'settings.danger.cacheDone': {
    zh: '已清空界面缓存（{count} 项）',
    en: 'UI cache cleared ({count} entries)',
  },
  'settings.danger.permanentOn': {
    zh: '开启永久保留',
    en: 'Keep transcripts forever',
  },
  'settings.danger.permanentOff': {
    zh: '关闭永久保留',
    en: 'Stop keeping forever',
  },
  'settings.danger.permanentHint': {
    zh: '开启后不按时间清理正文；本地容量上限仍然生效，磁盘会持续增长',
    en: 'Nothing is evicted by age; the size cap still applies and the disk keeps growing',
  },
  'settings.danger.hosts': {
    zh: '清空主机清单',
    en: 'Clear host list',
  },
  'settings.danger.hostsHint': {
    zh: '只清空**本窗口**记住的机器，不影响远端凭据',
    en: 'Only the machines this window remembered; remote credentials are untouched',
  },
  'settings.danger.hostsConfirm': {
    zh: '确认清空主机清单？',
    en: 'Clear the host list?',
  },
  'settings.danger.identity': {
    zh: '删除身份',
    en: 'Delete identity',
  },
  'settings.danger.identityHint': {
    zh: '清空 IDENTITY / SOUL / USER / MEMORY 四个文件的内容，不可撤销',
    en: 'Empties IDENTITY / SOUL / USER / MEMORY; this cannot be undone',
  },
  'settings.danger.identityConfirm': {
    zh: '确认删除身份？',
    en: 'Delete the identity files?',
  },
  'settings.danger.identityDone': {
    zh: '身份文件已清空',
    en: 'Identity files emptied',
  },
  'settings.danger.restart': {
    zh: '重启服务',
    en: 'Restart service',
  },
  'settings.danger.restartHint': {
    zh: '在「洞察」页的守卫卡片里执行（那里有断连提示与重启状态）',
    en: 'Runs from the guarded card on the Insights page (it shows the disconnect and restart state)',
  },
  'settings.danger.confirm': {
    zh: '确认执行',
    en: 'Confirm',
  },
  'settings.danger.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'connectors.short': {
    zh: '连接器',
    en: 'Connectors',
  },
  'connectors.title': {
    zh: '连接器 · MCP 与导入',
    en: 'Connectors · MCP & import',
  },
  'connectors.notConnected': {
    zh: '未连接 daemon',
    en: 'Not connected to a daemon',
  },
  'connectors.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'connectors.tab.mcp': {
    zh: 'MCP',
    en: 'MCP',
  },
  'connectors.tab.import': {
    zh: '导入',
    en: 'Import',
  },
  'connectors.mcp.servers': {
    zh: 'MCP 服务器',
    en: 'MCP servers',
  },
  'connectors.mcp.empty': {
    zh: '还没有 MCP 服务器；在下方 config 里添加 mcpServers。',
    en: 'No MCP servers yet; add mcpServers in the config below.',
  },
  'connectors.mcp.toolsUnit': {
    zh: '个工具',
    en: 'tools',
  },
  'connectors.mcp.start': {
    zh: '启动',
    en: 'Start',
  },
  'connectors.mcp.stop': {
    zh: '停止',
    en: 'Stop',
  },
  'connectors.mcp.restart': {
    zh: '重启',
    en: 'Restart',
  },
  'connectors.mcp.tools': {
    zh: '工具',
    en: 'Tools',
  },
  'connectors.mcp.noTools': {
    zh: '没有工具（先启动服务器）',
    en: 'No tools (start the server first)',
  },
  'connectors.mcp.logs': {
    zh: '日志',
    en: 'Logs',
  },
  'connectors.mcp.noLogs': {
    zh: '暂无日志',
    en: 'No logs yet',
  },
  'connectors.mcp.config': {
    zh: '配置文件',
    en: 'Config',
  },
  'connectors.mcp.saved': {
    zh: '已保存并重载',
    en: 'Saved and reloaded',
  },
  'connectors.import.body': {
    zh: '把 opencode 的历史会话导入到当前 daemon（只读源库，不复制）。',
    en: 'Import opencode sessions into this daemon (read-only source, nothing copied).',
  },
  'connectors.import.scan': {
    zh: '预扫描',
    en: 'Scan',
  },
  'connectors.import.run': {
    zh: '开始导入',
    en: 'Import',
  },
  'connectors.import.scanned': {
    zh: '可导入 {sessions} 个会话、{messages} 条消息',
    en: '{sessions} sessions / {messages} messages available',
  },
  'connectors.import.done': {
    zh: '导入完成：{sessions} 个会话、{messages} 条消息',
    en: 'Import finished: {sessions} sessions / {messages} messages',
  },
  'connectors.import.state': {
    zh: '状态',
    en: 'State',
  },
  'connectors.import.running': {
    zh: '导入中…',
    en: 'Importing…',
  },
  'connectors.import.idle': {
    zh: '空闲',
    en: 'Idle',
  },
  'connectors.import.sessions': {
    zh: '会话',
    en: 'Sessions',
  },
  'connectors.import.messages': {
    zh: '消息',
    en: 'Messages',
  },
  'connectors.tab.identity': {
    zh: '身份',
    en: 'Identity',
  },
  'connectors.identity.body': {
    zh: '编辑 daemon 工作区里的身份文件（{home}）。桌面和浏览器读写同一份。',
    en: 'Edit the identity files in the daemon workspace ({home}). Desktop and browser share the same files.',
  },
  'connectors.identity.saved': {
    zh: '身份文件已保存',
    en: 'Identity file saved',
  },
  'connectors.tab.service': {
    zh: '服务',
    en: 'Service',
  },
  'connectors.service.logName': {
    zh: '{name} 日志',
    en: '{name} log',
  },
  'connectors.service.noLogs': {
    zh: '暂无日志',
    en: 'No logs yet',
  },
  'connectors.service.restart': {
    zh: '重启 daemon',
    en: 'Restart daemon',
  },
  'connectors.service.restartConfirm': {
    zh: '重启 daemon 会短暂断开当前连接，继续？',
    en: 'Restarting the daemon briefly drops this connection. Continue?',
  },
  'connectors.service.restarting': {
    zh: '已请求重启，稍等后会自动重连',
    en: 'Restart requested; the connection will return shortly',
  },
  'connectors.service.workspaces': {
    zh: '本地工作区',
    en: 'Local workspaces',
  },
  'connectors.service.noWorkspaces': {
    zh: '没有其它工作区',
    en: 'No other workspaces',
  },
  'connectors.service.active': {
    zh: '当前',
    en: 'current',
  },
  'connectors.service.running': {
    zh: '运行中',
    en: 'running',
  },
  'connectors.service.stopped': {
    zh: '未运行',
    en: 'stopped',
  },

  // ------------------------------------------------------------ §T659 底部三 tab
  // key 与手机端同名同义。娱乐已不是空态（T772：8 个内置包 + 对局 + 本地存档），
  // 只有创作还是骨架。
  'tabs.aria': {
    zh: '主导航',
    en: 'Main navigation',
  },
  'tabs.chat': {
    zh: '对话',
    en: 'Chat',
  },
  'tabs.entertainment': {
    zh: '娱乐',
    en: 'Entertainment',
  },
  'tabs.creation': {
    zh: '创作',
    en: 'Creation',
  },

  // -------------------------------------------- T772 娱乐 v1（与手机端同一批 key）
  // 包名 / 一句话是**内容**（包自己声明 locale: zh），这里只放页面自身的话术。
  'entertainment.home.title': {
    zh: '娱乐',
    en: 'Entertainment',
  },
  'entertainment.home.subtitle': {
    zh: '8 个内置局，离线也能开；开跑前先确认这一局的调用量。',
    en: 'Eight built-in games that start offline; each run confirms its call count first.',
  },
  'entertainment.home.continue': {
    zh: '继续上一局',
    en: 'Continue',
  },
  'entertainment.home.continueHint': {
    zh: '{title} · 第 {turn} 回合',
    en: '{title} · turn {turn}',
  },
  'entertainment.home.played': {
    zh: '我玩过的',
    en: 'Played',
  },
  'entertainment.home.playedEmpty': {
    zh: '还没有玩过。挑一个开局吧。',
    en: 'Nothing played yet — pick one.',
  },
  'entertainment.home.playedRow': {
    zh: '{title} · 玩过 {plays} 次',
    en: '{title} · played {plays}×',
  },
  // T899 — 包名不再是手写文案：组件从 `packCards()` 过滤 `offline === true`
  // 拼接标题后填进 `{packs}`（i18n 只保留句式，新增离线包无需改文案）。
  'entertainment.home.offlineNote': {
    zh: '没有模型时，{packs}全程本地，其余的 AI 角色改用包内固定台词。',
    en: 'Without a model, {packs} run fully local; the rest fall back to the pack’s own lines.',
  },
  'entertainment.home.packs': {
    zh: '全部玩法',
    en: 'All games',
  },
  'entertainment.home.visual': {
    zh: '视觉游戏（NGE）',
    en: 'Visual games (NGE)',
  },
  'entertainment.home.visualPlaceholder': {
    zh: '视觉运行时尚未接入此端，已生成启动请求（占位）。',
    en: 'Visual runtime is not embedded on this host yet; launch request built (placeholder).',
  },
  'entertainment.home.visualLaunched': {
    zh: '已向宿主发送视觉游戏启动请求。',
    en: 'Sent the visual game launch request to the host.',
  },
  'entertainment.visual.loading': {
    zh: '正在加载视觉运行时…',
    en: 'Loading the visual runtime…',
  },
  'entertainment.visual.running': {
    zh: '运行中',
    en: 'Running',
  },
  'entertainment.visual.paused': {
    zh: '已暂停',
    en: 'Paused',
  },
  'entertainment.visual.exited': {
    zh: '游戏已结束',
    en: 'Game finished',
  },
  'entertainment.visual.frameTitle': {
    zh: '视觉游戏：{title}',
    en: 'Visual game: {title}',
  },
  'entertainment.visual.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'entertainment.visual.close': {
    zh: '关闭',
    en: 'Close',
  },
  // T1351 — full-screen player floating bar (exit / share H5 link).
  'entertainment.visual.exit': {
    zh: '退出',
    en: 'Exit',
  },
  'entertainment.visual.share': {
    zh: '分享',
    en: 'Share',
  },
  // T1352 — auto-hidden floating bar reveal hotspot.
  'entertainment.visual.showControls': {
    zh: '显示控制栏',
    en: 'Show controls',
  },
  // T1377 — landscape games show a rotate hint while the phone is upright.
  'entertainment.visual.rotateHint': {
    zh: '请横屏游玩 · Rotate to landscape',
    en: 'Rotate to landscape to play',
  },
  'entertainment.visual.shareCopied': {
    zh: '已复制分享链接',
    en: 'Share link copied',
  },
  'entertainment.visual.shareFailed': {
    zh: '复制失败，请手动复制下面的链接',
    en: 'Copy failed. Copy the link below manually.',
  },
  'entertainment.visual.error.title': {
    zh: '视觉游戏加载失败',
    en: 'Could not load the visual game',
  },
  'entertainment.visual.error.load': {
    zh: '无法加载 Web 运行时。',
    en: 'The web runtime could not be loaded.',
  },
  'entertainment.visual.error.timeout': {
    zh: '等待视觉运行时握手超时（20 秒）。',
    en: 'Timed out waiting for the visual runtime handshake (20s).',
  },
  'entertainment.visual.error.runtime': {
    zh: '运行时报告错误：{reason}',
    en: 'Runtime reported an error: {reason}',
  },
  'entertainment.visual.error.hint': {
    zh: '请先运行 scripts/build-web-runtime.sh 构建，并部署到 /games/nge/web/（或把 VITE_NGE_WEB_BASE 指向运行时地址）。',
    en: 'Run scripts/build-web-runtime.sh and deploy to /games/nge/web/ (or point VITE_NGE_WEB_BASE at the runtime).',
  },
  'entertainment.class.B': {
    zh: '主持人',
    en: 'Host',
  },
  'entertainment.class.D': {
    zh: '对手',
    en: 'Rival',
  },
  'entertainment.class.E': {
    zh: '编剧',
    en: 'Writer',
  },
  'entertainment.class.aria': {
    zh: '玩法类型',
    en: 'Game class',
  },
  'entertainment.card.calls': {
    zh: '{calls} 次模型调用',
    en: '{calls} model calls',
  },
  'entertainment.card.noCalls': {
    zh: '不需要模型',
    en: 'No model needed',
  },
  'entertainment.card.minutes': {
    zh: '约 {minutes} 分钟',
    en: 'about {minutes} min',
  },
  'entertainment.confirm.title': {
    zh: '开始「{title}」？',
    en: 'Start {title}?',
  },
  'entertainment.confirm.calls': {
    zh: '预计 {calls} 次调用 · 每次约 {chars} 字',
    en: 'About {calls} calls · about {chars} chars each',
  },
  'entertainment.confirm.tokens': {
    zh: '预计输入 {input} · 输出 {output} tokens',
    en: 'About {input} input · {output} output tokens',
  },
  'entertainment.confirm.cap': {
    zh: '本局最多 {cap} 次调用，到上限就改用本地固定台词',
    en: 'At most {cap} calls this run; past the cap the pack’s fixed lines take over',
  },
  'entertainment.confirm.noPrice': {
    zh: '未配置单价，这里不显示金额，只估 token',
    en: 'No unit price is configured, so this screen shows tokens only, never money',
  },
  'entertainment.confirm.offline': {
    zh: '这一局完全不需要模型调用。',
    en: 'This run needs no model calls at all.',
  },
  'entertainment.confirm.start': {
    zh: '开始',
    en: 'Start',
  },
  'entertainment.confirm.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'entertainment.cost.noPrice': {
    zh: '未配置单价，不显示金额。',
    en: 'No unit price configured — no money is shown.',
  },
  'entertainment.usage.real': {
    zh: '输入 {input} · 输出 {output} · 缓存 {cached} tokens（真实用量）',
    en: 'Input {input} · output {output} · cached {cached} tokens (measured)',
  },
  'entertainment.usage.missing': {
    zh: '未获取到用量',
    en: 'Usage not available',
  },
  'entertainment.save.stale': {
    zh: '存档版本过旧，没法接着这一局了',
    en: 'This save is from an older version of the game',
  },
  'entertainment.save.corrupt': {
    zh: '存档已损坏，已忽略',
    en: 'This save is damaged and was ignored',
  },
  'entertainment.save.different': {
    zh: '存档属于另一个游戏',
    en: 'This save belongs to another game',
  },
  'entertainment.save.missing': {
    zh: '没有可继续的存档',
    en: 'No save to continue',
  },
  'entertainment.run.local': {
    zh: 'AI 不可用 · 这一局用本地固定台词',
    en: 'No AI here — this run uses the pack’s own lines',
  },
  'entertainment.run.thinking': {
    zh: '正在等对方回应…',
    en: 'Waiting for a reply…',
  },
  'entertainment.run.transcript': {
    zh: '对局记录',
    en: 'Transcript',
  },
  'entertainment.run.state': {
    zh: '本局状态',
    en: 'Run state',
  },
  'entertainment.run.turn': {
    zh: '第 {turn} 回合',
    en: 'Turn {turn}',
  },
  'entertainment.run.calls': {
    zh: '已调用 {calls} 次',
    en: '{calls} calls so far',
  },
  'entertainment.run.timer': {
    zh: '本回合剩 {seconds} 秒',
    en: '{seconds}s left this turn',
  },
  'entertainment.run.noTimer': {
    zh: '本回合不限时',
    en: 'No timer on this turn',
  },
  'entertainment.run.input': {
    zh: '说点什么…',
    en: 'Say something…',
  },
  'entertainment.run.send': {
    zh: '发送',
    en: 'Send',
  },
  'entertainment.run.exit': {
    zh: '离开',
    en: 'Leave',
  },
  'entertainment.run.capReached': {
    zh: '本局调用已达上限，接下来用本地固定台词',
    en: 'Call ceiling reached — the rest of this run uses the pack’s fixed lines',
  },
  'entertainment.run.outcome': {
    zh: '这一局结束了',
    en: 'Run finished',
  },
  'entertainment.run.again': {
    zh: '再来一局',
    en: 'Play again',
  },
  'entertainment.run.back': {
    zh: '回到列表',
    en: 'Back to list',
  },
  'entertainment.run.usage': {
    zh: '用量',
    en: 'Usage',
  },
  'entertainment.run.paused': {
    zh: '已存档，随时可以接着玩',
    en: 'Saved — pick it up any time',
  },
  'entertainment.daily.title': {
    zh: '每日一局',
    en: 'Daily game',
  },
  'entertainment.daily.subtitle': {
    zh: '今天由 agent 现造一局；同一天同一台机器只有这一局。',
    en: 'One agent-made game per day; same day, same machine, same game.',
  },
  'entertainment.daily.generate': {
    zh: '生成今日一局',
    en: "Generate today's game",
  },
  'entertainment.daily.generating': {
    zh: '正在生成…',
    en: 'Generating…',
  },
  'entertainment.daily.estimate': {
    zh: '生成前估算：{calls} 次调用 · 约 {tokens} token',
    en: 'Estimate: {calls} call · about {tokens} tokens',
  },
  'entertainment.daily.start': {
    zh: '开始今日一局',
    en: "Play today's game",
  },
  'entertainment.daily.usage': {
    zh: '真实消耗：{usage}',
    en: 'Real usage: {usage}',
  },
  'entertainment.daily.source.agent': {
    zh: '来源：agent 现造',
    en: 'Source: agent-made',
  },
  'entertainment.daily.source.builtin': {
    zh: '来源：内置包回落（{reason}）',
    en: 'Source: built-in fallback ({reason})',
  },
  'entertainment.daily.unavailable.offline': {
    zh: '每日一局暂不可用：离线时只能玩内置包。',
    en: 'Daily game unavailable offline — only built-in games work.',
  },
  'entertainment.daily.unavailable.oldDaemon': {
    zh: '每日一局暂不可用：当前连接的旧 daemon 不支持生成。',
    en: 'Daily game unavailable: the connected old daemon cannot generate.',
  },
  'entertainment.daily.fallback.offline': {
    zh: '离线',
    en: 'offline',
  },
  'entertainment.daily.fallback.old_daemon': {
    zh: '旧 daemon',
    en: 'old daemon',
  },
  'entertainment.daily.fallback.agent_failed': {
    zh: 'agent 没有返回可用结果',
    en: 'the agent returned nothing usable',
  },
  'entertainment.daily.fallback.invalid_pack': {
    zh: '生成结果未通过校验',
    en: 'the generated pack failed validation',
  },
  'entertainment.daily.fallback.quality_loop': {
    zh: '生成结果有死循环或无结局',
    en: 'the generated pack loops or has no ending',
  },
  'entertainment.daily.fallback.quality_turns': {
    zh: '生成结果不足 3 回合',
    en: 'the generated pack is shorter than 3 turns',
  },
  'entertainment.daily.fallback.quality_outcome': {
    zh: '生成结果缺少明确的胜负',
    en: 'the generated pack lacks a clear win/lose',
  },
  'entertainment.replay.title': {
    zh: '我的回放',
    en: 'My replays',
  },
  'entertainment.replay.open': {
    zh: '回放这一局',
    en: 'Replay this game',
  },
  'entertainment.replay.back': {
    zh: '返回',
    en: 'Back',
  },
  'entertainment.replay.corrupt': {
    zh: '回放已损坏',
    en: 'Replay is corrupted',
  },
  'entertainment.replay.missing': {
    zh: '没有找到这条回放',
    en: 'Replay not found',
  },
  'entertainment.replay.turn': {
    zh: '第 {turn} 回合 · {label}',
    en: 'Turn {turn} · {label}',
  },
  'entertainment.replay.empty': {
    zh: '还没有可回放的对局。',
    en: 'No replays yet.',
  },
  'entertainment.share.copy': {
    zh: '复制分享文本',
    en: 'Copy share text',
  },
  'entertainment.share.download': {
    zh: '下载分享卡片',
    en: 'Download share card',
  },
  'entertainment.share.send': {
    zh: '分享这一局',
    en: 'Share this game',
  },
  'entertainment.share.copied': {
    zh: '已复制分享文本',
    en: 'Share text copied',
  },

  /* ───────────────────────────── 创作（T775） ─────────────────────────────
   * 三句不许改口径的话（设计文档 §5.4 / §3.4）：
   *   · 停止后是「已停止 · 本次已消耗 N tokens · 已生成的章节保留」，**不是**
   *     「已取消，未产生费用」—— abort 退不回已经花掉的 token；
   *   · 拿不到用量就说「未获取到用量」，不估、不显示金额；
   *   · 本机没有生成器时说「未配置」，不说「生成失败」、更不假装生成成功。
   */
  'creation.home.title': {
    zh: '我的作品',
    en: 'My works',
  },
  'creation.home.emptyTitle': {
    zh: '还没有作品',
    en: 'No works yet',
  },
  'creation.home.emptyBody': {
    zh: '让 agent 先写一个开头，剩下的它自己会往下走。',
    en: 'Let the agent write the opening — it will carry on from there.',
  },
  'creation.home.emptyAction': {
    zh: '新建第一件作品',
    en: 'Start your first work',
  },
  'creation.home.new': {
    zh: '新建作品',
    en: 'New work',
  },
  'creation.home.progress': {
    zh: '第 {done}/{total} 章',
    en: 'ch. {done}/{total}',
  },
  'creation.home.noChapters': {
    zh: '还没有章节',
    en: 'no chapters yet',
  },
  'creation.home.tokens': {
    zh: '{tokens} tokens',
    en: '{tokens} tokens',
  },
  'creation.home.continue': {
    zh: '继续',
    en: 'Continue',
  },
  'creation.home.open': {
    zh: '打开',
    en: 'Open',
  },
  'creation.home.readError': {
    zh: '读不到作品目录：{reason}（不是「没有作品」）。',
    en: 'The works directory could not be read: {reason} (this is not "no works").',
  },
  'creation.home.segmentEmpty': {
    zh: '这一段还没有作品。',
    en: 'Nothing in this list yet.',
  },
  'creation.home.footnote': {
    zh: '作品是 daemon 上的文件：换设备打开同一个工作区就能接着写。',
    en: 'Works are files on the daemon — open the same workspace on another device to carry on.',
  },
  'creation.segment.aria': {
    zh: '作品筛选',
    en: 'Filter works',
  },
  'creation.segment.all': {
    zh: '全部',
    en: 'All',
  },
  'creation.segment.active': {
    zh: '进行中',
    en: 'In progress',
  },
  'creation.segment.done': {
    zh: '已发布',
    en: 'Finished',
  },
  'creation.form.novel': {
    zh: '小说',
    en: 'Novel',
  },
  'creation.form.storyboard': {
    zh: '漫画分镜',
    en: 'Comic storyboard',
  },
  'creation.form.podcast-script': {
    zh: '播客脚本',
    en: 'Podcast script',
  },
  'creation.form.template-pack': {
    zh: '模板包',
    en: 'Template pack',
  },
  'creation.new.title': {
    zh: '新建作品',
    en: 'New work',
  },
  'creation.new.cancel': {
    zh: '取消',
    en: 'Cancel',
  },
  'creation.new.form': {
    zh: '做什么？',
    en: 'What are you making?',
  },
  'creation.new.mediaReady': {
    zh: '这四种形态产出文本稿。图片 / 音频 / 视频成片由本机生成器产出（这一页不触发生成）。',
    en: 'These four forms produce text. Images / audio / video come from a generator on this machine — this page does not trigger one.',
  },
  'creation.new.mediaMissing': {
    zh: '本机未配置生成器：图片 / 音频 / 视频 / 音乐成片都不会生成，这里只产出文本稿。',
    en: 'No generator configured on this machine: images / audio / video / music will not be produced here — text only.',
  },
  'creation.new.idea': {
    zh: '一句话想法',
    en: 'The idea, in one line',
  },
  'creation.new.ideaPlaceholder': {
    zh: '雨夜里，旧书店老板发现每本书都在记录明天',
    en: 'Rainy night: a bookshop owner finds every book records tomorrow',
  },
  'creation.new.titleLabel': {
    zh: '作品名',
    en: 'Title',
  },
  'creation.new.titlePlaceholder': {
    zh: '雨夜书店',
    en: 'The Rainy Bookshop',
  },
  'creation.new.untitled': {
    zh: '未命名作品',
    en: 'Untitled work',
  },
  'creation.new.length': {
    zh: '篇幅',
    en: 'Length',
  },
  'creation.length.short': {
    zh: '短篇（{units} 章）',
    en: 'Short ({units} ch.)',
  },
  'creation.length.medium': {
    zh: '中篇（{units} 章）',
    en: 'Medium ({units} ch.)',
  },
  'creation.length.long': {
    zh: '长篇（{units} 章）',
    en: 'Long ({units} ch.)',
  },
  'creation.new.estimateCalls': {
    zh: '预计 {calls} 次生成（大纲 1 次 + 每章 1 次）',
    en: 'About {calls} turns (one outline + one per chapter)',
  },
  'creation.new.estimateTokens': {
    zh: '输入 {inLow}–{inHigh} · 输出 {outLow}–{outHigh} tokens',
    en: 'Input {inLow}–{inHigh} · output {outLow}–{outHigh} tokens',
  },
  'creation.new.estimateNote': {
    zh: '按单步输入 27.3k（中位）–44.3k（p90）估；没配置单价表，所以这里只报 token。',
    en: 'Estimated from 27.3k (median) – 44.3k (p90) input tokens per step; no price table is configured, so only tokens are shown.',
  },
  'creation.new.start': {
    zh: '开始创作第 1 章',
    en: 'Start chapter 1',
  },
  'creation.new.starting': {
    zh: '正在创建作品…',
    en: 'Creating the work…',
  },
  'creation.new.needConnection': {
    zh: '还没有连上 daemon：连上之后才能写文件、发 prompt。',
    en: 'Not connected to a daemon yet — writing files and prompting need a connection.',
  },
  'creation.chapter.label': {
    zh: '第 {index} 章',
    en: 'Chapter {index}',
  },
  'creation.chapter.planned': {
    zh: '待写',
    en: 'planned',
  },
  'creation.chapter.writing': {
    zh: '在写',
    en: 'writing',
  },
  'creation.chapter.done': {
    zh: '已写完',
    en: 'done',
  },
  'creation.chapter.failed': {
    zh: '失败',
    en: 'failed',
  },
  'creation.run.title': {
    zh: '进行中',
    en: 'In progress',
  },
  'creation.run.back': {
    zh: '我的作品',
    en: 'My works',
  },
  'creation.run.outlineHeading': {
    zh: '《{title}》· 大纲',
    en: '{title} · outline',
  },
  'creation.run.chapterHeading': {
    zh: '《{title}》· 第 {chapter} 章',
    en: '{title} · chapter {chapter}',
  },
  'creation.run.progress': {
    zh: '已写 {done}/{total} 章',
    en: '{done}/{total} chapters written',
  },
  'creation.run.stateIdle': {
    zh: '还没开始这一回合',
    en: 'This turn has not started',
  },
  'creation.run.stateSubmitting': {
    zh: '正在发送…',
    en: 'Sending…',
  },
  'creation.run.stateRunning': {
    zh: '已提交 · 正在写',
    en: 'Submitted · writing',
  },
  'creation.run.stateStopping': {
    zh: '正在停止…',
    en: 'Stopping…',
  },
  'creation.run.stateStopped': {
    zh: '已停止',
    en: 'Stopped',
  },
  'creation.run.stateDone': {
    zh: '这一回合写完了',
    en: 'This turn is done',
  },
  'creation.run.stateFailed': {
    zh: '这一回合没有成功',
    en: 'This turn failed',
  },
  'creation.run.usage': {
    zh: '用量',
    en: 'Usage',
  },
  'creation.run.usageCalls': {
    zh: '{calls} 次调用',
    en: '{calls} calls',
  },
  'creation.run.usageTokens': {
    zh: '输入 {input} · 输出 {output} tokens',
    en: 'input {input} · output {output} tokens',
  },
  'creation.run.spentTotal': {
    zh: '本作累计 {tokens} tokens',
    en: '{tokens} tokens for this work',
  },
  'creation.run.spentUnknown': {
    zh: '本作累计用量：还没有记录',
    en: 'Work total: no record yet',
  },
  'creation.run.noMoney': {
    zh: '没有配置单价表，所以这里只有 token，没有金额。',
    en: 'No price table is configured, so this shows tokens, never money.',
  },
  'creation.run.stopped': {
    zh: '已停止 · {after} · 已生成的章节保留',
    en: 'Stopped · {after} · finished chapters are kept',
  },
  'creation.run.stoppedSpent': {
    zh: '本次已消耗 {tokens} tokens',
    en: '{tokens} tokens used this time',
  },
  'creation.run.stoppedUnknown': {
    zh: '本次用量未获取到',
    en: 'usage for this turn was not available',
  },
  'creation.run.stop': {
    zh: '停止',
    en: 'Stop',
  },
  'creation.run.next': {
    zh: '继续下一章',
    en: 'Write the next chapter',
  },
  'creation.run.startFirst': {
    zh: '先生成大纲',
    en: 'Start with the outline',
  },
  'creation.run.loadError': {
    zh: '这一回合没有发出去，原因见下面那一行。',
    en: 'This turn was not sent — see the line below.',
  },
  'creation.run.noWorkspace': {
    zh: '这个服务没有报告工作区路径，建不了会话。',
    en: 'This service reports no workspace path, so a session cannot be opened.',
  },
  'creation.run.noChapter': {
    zh: '没有可写的章节了。',
    en: 'There is no chapter left to write.',
  },
  'creation.usage.missing': {
    zh: '未获取到用量',
    en: 'Usage not available',
  },
  'creation.work.title': {
    zh: '作品',
    en: 'Work',
  },
  'creation.work.back': {
    zh: '我的作品',
    en: 'My works',
  },
  'creation.work.chapterCount': {
    zh: '共 {total} 章',
    en: '{total} chapters',
  },
  'creation.work.doneCount': {
    zh: '已写 {done} 章',
    en: '{done} written',
  },
  'creation.work.tabs': {
    zh: '作品分区',
    en: 'Work sections',
  },
  'creation.work.tab.text': {
    zh: '正文',
    en: 'Text',
  },
  'creation.work.tab.assets': {
    zh: '素材',
    en: 'Assets',
  },
  'creation.work.tab.deliver': {
    zh: '交付',
    en: 'Deliver',
  },
  'creation.work.metaError': {
    zh: 'meta.json 读不出来（{reason}），用量先按未获取处理。',
    en: 'meta.json could not be read ({reason}); usage is treated as unavailable.',
  },
  'creation.work.noChapters': {
    zh: '这个作品还没有章节：先跑一次大纲。',
    en: 'This work has no chapters yet — run the outline first.',
  },
  'creation.work.chapterMissing': {
    zh: '这一章还没写。',
    en: 'This chapter has not been written yet.',
  },
  'creation.work.noAssets': {
    zh: '这个作品还没有素材。',
    en: 'This work has no assets yet.',
  },
  'creation.work.assetNotImage': {
    zh: '这类素材不在本页预览',
    en: 'This asset kind is not previewed here',
  },
  'creation.work.aiLabel': {
    zh: '导出物自带 AI 生成标注与来源清单；产品不为「原创」背书。',
    en: 'Exports carry an AI-generated label and a source list; the product does not vouch for originality.',
  },
  'creation.work.export': {
    zh: '导出（清单 + 逐文件）',
    en: 'Export (manifest + files)',
  },
  'creation.work.exporting': {
    zh: '正在导出…',
    en: 'Exporting…',
  },
  'creation.work.exportNote': {
    zh: '浏览器只能逐个文件下载：先下 manifest.json，再下每一章（文件名带作品前缀）。App 端可以整目录走系统分享。',
    en: 'The browser downloads one file at a time: manifest.json first, then each chapter (prefixed with the work title). The app shares the whole folder instead.',
  },
  'creation.work.exportDone': {
    zh: '已下载 {files} 个文件（含 manifest.json）。',
    en: 'Downloaded {files} files, including manifest.json.',
  },
  'creation.work.copyAll': {
    zh: '复制全文',
    en: 'Copy everything',
  },
  'creation.work.copyDone': {
    zh: '已复制到剪贴板。',
    en: 'Copied to the clipboard.',
  },
  'creation.work.metaUpdated': {
    zh: 'meta.json 更新于 {at}',
    en: 'meta.json updated {at}',
  },
  'creation.work.continueChapter': {
    zh: '继续第 {chapter} 章',
    en: 'Write chapter {chapter}',
  },
  'creation.work.startOutline': {
    zh: '先生成大纲',
    en: 'Start with the outline',
  },
  'creation.work.allDone': {
    zh: '全部章节已写完',
    en: 'All chapters are written',
  },
  'creation.work.loadError': {
    zh: '这个作品读不出来：work.json 可能还没写。',
    en: 'This work cannot be read — work.json may not exist yet.',
  },
  // T805 — 访客权限（contract §43 + §43.5.2 / §43.6 / §43.7）。真实策略形状是
  // 35 个可授予能力位（allow/ask/deny）+ approval {mode, timeout_s}。
  'settings.guestPolicy.title': {
    zh: '访客权限',
    en: 'Guest permissions',
  },
  'settings.guestPolicy.subtitle': {
    zh: '控制通过配对码连进来的访客能做什么；改动保存后对已连接访客立即生效。',
    en: 'Control what paired visitors may do. Saved changes apply immediately to already-connected guests.',
  },
  'settings.guestPolicy.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'settings.guestPolicy.loading': {
    zh: '正在读取访客权限…',
    en: 'Loading guest permissions…',
  },
  'settings.guestPolicy.loadFailed': {
    zh: '读取访客权限失败。',
    en: 'Could not load guest permissions.',
  },
  'settings.guestPolicy.save': {
    zh: '保存更改',
    en: 'Save changes',
  },
  'settings.guestPolicy.saving': {
    zh: '保存中…',
    en: 'Saving…',
  },
  'settings.guestPolicy.saved': {
    zh: '已保存，改动即时生效',
    en: 'Saved — applied immediately',
  },
  'settings.guestPolicy.dirty': {
    zh: '有未保存的改动',
    en: 'Unsaved changes',
  },
  'settings.guestPolicy.discard': {
    zh: '撤销修改',
    en: 'Discard changes',
  },
  'settings.guestPolicy.auditGap': {
    zh: '策略改动保存后立即生效；当前服务端没有策略变更审计接口，不会记录谁改的与改前改后。',
    en: 'Policy changes apply immediately; the daemon exposes no policy-change audit, so who changed what (before/after) is not recorded.',
  },
  'settings.guestPolicy.group.data': {
    zh: '数据（访客能看什么）',
    en: 'Data (what guests can see)',
  },
  'settings.guestPolicy.group.function': {
    zh: '功能（访客能做什么）',
    en: 'Functions (what guests can do)',
  },
  'settings.guestPolicy.group.host': {
    zh: '主机读写（会动这台机器）',
    en: 'Host access (touches this machine)',
  },
  'settings.guestPolicy.group.approval': {
    zh: '审批（ask 与权限批准）',
    en: 'Approvals (ask + permission approval)',
  },
  'settings.guestPolicy.group.other': {
    zh: '其他能力',
    en: 'Other capabilities',
  },
  'settings.guestPolicy.state.allow': {
    zh: '允许',
    en: 'Allow',
  },
  'settings.guestPolicy.state.ask': {
    zh: '询问主机',
    en: 'Ask host',
  },
  'settings.guestPolicy.state.deny': {
    zh: '拒绝',
    en: 'Deny',
  },
  'settings.guestPolicy.approval.mode': {
    zh: 'ask 的处理方式',
    en: 'How "ask" is handled',
  },
  'settings.guestPolicy.approval.mode.deny': {
    zh: '直接拒绝',
    en: 'Deny outright',
  },
  'settings.guestPolicy.approval.mode.ask-host': {
    zh: '询问主机（等待批准）',
    en: 'Ask the host (wait for approval)',
  },
  'settings.guestPolicy.approval.mode.denyDesc': {
    zh: '访客触发 ask 时直接拒绝，不入队也不通知主机。',
    en: 'An "ask" capability is refused immediately — nothing is queued or shown to the host.',
  },
  'settings.guestPolicy.approval.mode.ask-hostDesc': {
    zh: '访客触发 ask 时进入下方待批准队列；主机批准后放行一次。',
    en: 'An "ask" capability opens a request in the queue below; one host approval grants one use.',
  },
  'settings.guestPolicy.approval.timeout': {
    zh: '超时秒数',
    en: 'Timeout (seconds)',
  },
  'settings.guestPolicy.approval.timeoutDesc': {
    zh: '主机超过该秒数未处理，请求会自动按超时拒绝并标注。',
    en: 'If the host does not decide within this many seconds, the request is auto-denied and marked as timed out.',
  },
  'settings.guestPolicy.approval.timeoutInvalid': {
    zh: '超时必须是大于 0 的秒数。',
    en: 'Timeout must be a positive number of seconds.',
  },
  'settings.guestPolicy.approval.unavailable': {
    zh: '当前服务没有提供审批策略（approval）。',
    en: 'This service does not expose the approval policy.',
  },
  'settings.guestPolicy.pending.title': {
    zh: '待批准（访客的 host-only 请求）',
    en: 'Pending approvals (host-only guest requests)',
  },
  'settings.guestPolicy.pending.empty': {
    zh: '当前没有待批准的请求',
    en: 'No pending approvals',
  },
  'settings.guestPolicy.pending.unknownRequester': {
    zh: '未知访客',
    en: 'Unknown visitor',
  },
  'settings.guestPolicy.pending.channel': {
    zh: '通道 {channel}',
    en: 'Channel {channel}',
  },
  'settings.guestPolicy.pending.remaining': {
    zh: '剩余 {seconds} 秒',
    en: '{seconds}s remaining',
  },
  'settings.guestPolicy.pending.noExpiry': {
    zh: '未提供过期时间',
    en: 'No expiry reported',
  },
  'settings.guestPolicy.pending.allow': {
    zh: '批准一次',
    en: 'Approve once',
  },
  'settings.guestPolicy.pending.deny': {
    zh: '拒绝',
    en: 'Deny',
  },
  'settings.guestPolicy.pending.timedOutTitle': {
    zh: '已超时自动拒绝',
    en: 'Timed out and auto-denied',
  },
  'settings.guestPolicy.pending.timedOutTag': {
    zh: '已超时自动拒绝',
    en: 'Timed out',
  },
  'settings.guestPolicy.pending.timedOutLine': {
    zh: '{who} 对 {capability} 的请求超时了',
    en: "{who}'s request for {capability} timed out",
  },
  'settings.guestPolicy.pending.decisionFailed': {
    zh: '提交审批失败：{message}',
    en: 'Could not submit the decision: {message}',
  },
  'settings.guestPolicy.pending.loadFailed': {
    zh: '读取待批准队列失败：{message}',
    en: 'Could not load pending approvals: {message}',
  },
  'settings.guestPolicy.denied.title': {
    zh: '最近被拦记录（guest.denied）',
    en: 'Recent denied attempts (guest.denied)',
  },
  'settings.guestPolicy.denied.empty': {
    zh: '暂无被拦记录',
    en: 'No denied attempts yet',
  },
  'settings.guestPolicy.denied.unknownCapability': {
    zh: '未知能力',
    en: 'Unknown capability',
  },
  'settings.guestPolicy.online.title': {
    zh: '在线访客',
    en: 'Online visitors',
  },
  'settings.guestPolicy.online.gap': {
    zh: '当前服务端未提供中继通道列表与单条断开接口（契约 §19）：无法列出在线访客，也不能只断开某一条连接；需要立刻断开全部设备时请到「配对管理 → 轮换机器密钥」。',
    en: 'The daemon does not expose a relay channel list or a per-channel disconnect (contract §19): online visitors cannot be listed here and one channel cannot be dropped. To drop every device now, use “Pairing management → Rotate machine key”.',
  },
  'settings.guestPolicy.error.forbidden': {
    zh: '只有主机可以读取或修改访客权限。',
    en: 'Only the host may read or change guest permissions.',
  },
  'settings.guestPolicy.error.invalid': {
    zh: '策略无效：{message}',
    en: 'Invalid policy: {message}',
  },
  'settings.guestPolicy.error.invalidGeneric': {
    zh: '策略无效（服务端拒绝了这次修改）。',
    en: 'Invalid policy (the service rejected this change).',
  },
  'settings.guestPolicy.error.failed': {
    zh: '操作失败：{message}',
    en: 'Request failed: {message}',
  },
  'settings.guestPolicy.error.failedGeneric': {
    zh: '操作失败，请稍后重试。',
    en: 'Request failed; try again.',
  },
  'settings.guestPolicy.bit.unknownDesc': {
    zh: '此版本客户端还不认识这个能力位，关闭后服务端会按自己的规则拒绝或询问。',
    en: 'This client does not know this capability yet; leaving it off lets the daemon deny or ask on its own terms.',
  },
  'settings.guestPolicy.bit.sessions.list.label': { zh: '会话列表', en: 'Session list' },
  'settings.guestPolicy.bit.sessions.list.desc': {
    zh: '关闭后访客看不到会话列表。',
    en: 'When off, guests cannot see the session list.',
  },
  'settings.guestPolicy.bit.sessions.read.label': {
    zh: '会话内容与搜索',
    en: 'Session contents & search',
  },
  'settings.guestPolicy.bit.sessions.read.desc': {
    zh: '关闭后访客打不开会话正文，也不能用搜索和收藏。',
    en: 'When off, guests cannot open transcripts, search, or favourites.',
  },
  'settings.guestPolicy.bit.agents.list.label': { zh: 'Agent 目录', en: 'Agent directory' },
  'settings.guestPolicy.bit.agents.list.desc': {
    zh: '关闭后访客看不到可选 agent 列表。',
    en: 'When off, guests cannot see the agent directory.',
  },
  'settings.guestPolicy.bit.projects.list.label': {
    zh: '项目与工作区列表',
    en: 'Project & workspace list',
  },
  'settings.guestPolicy.bit.projects.list.desc': {
    zh: '关闭后访客看不到主机上的项目与工作区列表。',
    en: 'When off, guests cannot list projects or workspaces on this machine.',
  },
  'settings.guestPolicy.bit.projects.select.label': { zh: '切换项目', en: 'Select a project' },
  'settings.guestPolicy.bit.projects.select.desc': {
    zh: '关闭后访客不能指定项目或工作目录，只能落在共享访客区。',
    en: 'When off, guests cannot pick a project or cwd; sessions stay in the shared echo area.',
  },
  'settings.guestPolicy.bit.files.read.label': { zh: '读取文件', en: 'Read files' },
  'settings.guestPolicy.bit.files.read.desc': {
    zh: '关闭后访客不能看目录树、读文件正文、搜索或预览。',
    en: 'When off, guests cannot browse trees, read files, search, or preview.',
  },
  'settings.guestPolicy.bit.git.read.label': { zh: 'Git 只读', en: 'Git read-only' },
  'settings.guestPolicy.bit.git.read.desc': {
    zh: '关闭后访客看不到仓库状态与 git diff。',
    en: 'When off, guests cannot see repository status or diffs.',
  },
  'settings.guestPolicy.bit.questions.answer.label': { zh: '决策卡', en: 'Decision cards' },
  'settings.guestPolicy.bit.questions.answer.desc': {
    zh: '关闭后访客不能读取或回答决策卡。',
    en: 'When off, guests cannot read or answer decision cards.',
  },
  'settings.guestPolicy.bit.insights.read.label': { zh: '洞察看板', en: 'Insights' },
  'settings.guestPolicy.bit.insights.read.desc': {
    zh: '关闭后访客打不开洞察数据与用量看板。',
    en: 'When off, guests cannot open insights or usage dashboards.',
  },
  'settings.guestPolicy.bit.info.read.label': { zh: '连接信息', en: 'Connection info' },
  'settings.guestPolicy.bit.info.read.desc': {
    zh: '关闭后访客连能力位与版本都读不到（连接第一步会失败，请谨慎关闭）。',
    en: 'When off, guests cannot read capabilities or version (their very first request fails — turn off with care).',
  },
  'settings.guestPolicy.bit.sessions.create.label': { zh: '新建会话', en: 'Create sessions' },
  'settings.guestPolicy.bit.sessions.create.desc': {
    zh: '关闭后访客不能在主机上新建会话。',
    en: 'When off, guests cannot create sessions on this machine.',
  },
  'settings.guestPolicy.bit.sessions.prompt.label': { zh: '发送消息', en: 'Send messages' },
  'settings.guestPolicy.bit.sessions.prompt.desc': {
    zh: '关闭后访客不能向会话发送消息或排队。',
    en: 'When off, guests cannot send, queue, or steer messages.',
  },
  'settings.guestPolicy.bit.sessions.manage.label': { zh: '管理会话', en: 'Manage sessions' },
  'settings.guestPolicy.bit.sessions.manage.desc': {
    zh: '关闭后访客不能改名、置顶、删除会话或清空队列。',
    en: 'When off, guests cannot rename, pin, delete sessions, or clear queues.',
  },
  'settings.guestPolicy.bit.sessions.abort.label': { zh: '中止回合', en: 'Abort turns' },
  'settings.guestPolicy.bit.sessions.abort.desc': {
    zh: '关闭后访客不能中止正在进行的回复。',
    en: 'When off, guests cannot abort a running turn.',
  },
  'settings.guestPolicy.bit.agents.use.label': { zh: '使用内置 Nini', en: 'Use built-in Nini' },
  'settings.guestPolicy.bit.agents.use.desc': {
    zh: '关闭后访客新建的会话只能落 echo，不会进入模型。',
    en: 'When off, new guest sessions fall back to echo and never reach a model.',
  },
  'settings.guestPolicy.bit.agents.select.label': {
    zh: '选择其它 Agent',
    en: 'Select other agents',
  },
  'settings.guestPolicy.bit.agents.select.desc': {
    zh: '关闭后访客不能把会话绑到已配置的其它 agent。',
    en: 'When off, guests cannot bind sessions to other configured agents.',
  },
  'settings.guestPolicy.bit.agents.tools.label': {
    zh: '驱动执行工具的会话',
    en: 'Tool-capable sessions',
  },
  'settings.guestPolicy.bit.agents.tools.desc': {
    zh: '关闭后访客不能向会执行主机工具（bash/write/edit）的会话发消息。',
    en: 'When off, guests cannot prompt a session whose engine runs host tools (bash/write/edit).',
  },
  // T1284 / EVAL-20261214-003 — the T1141 gate made concrete for the host:
  // rebinding a visitor-area session to the built-in Nini engine is not enough
  // for a guest to receive replies; `agents.tools` must be granted too (default
  // deny is deliberate and is not changed here).
  'settings.guestPolicy.toolsHint': {
    zh: '访客区会话切到 Nini 主引擎后，访客发消息还需要开启「驱动执行工具的会话」（agents.tools）；该项默认关闭是有意的安全收紧。',
    en: 'After a visitor-area session is switched to the Nini engine, guests still need “Tool-capable sessions” (agents.tools) to send messages. It is off by default on purpose.',
  },
  'settings.guestPolicy.bit.agents.manage.label': { zh: '管理 Agent', en: 'Manage agents' },
  'settings.guestPolicy.bit.agents.manage.desc': {
    zh: '关闭后访客不能新增、修改或删除 agent。',
    en: 'When off, guests cannot add, edit, or delete agents.',
  },
  'settings.guestPolicy.bit.projects.add.label': { zh: '添加项目', en: 'Add projects' },
  'settings.guestPolicy.bit.projects.add.desc': {
    zh: '关闭后访客不能注册新的项目根目录。',
    en: 'When off, guests cannot register new project roots.',
  },
  'settings.guestPolicy.bit.projects.remove.label': { zh: '移除项目', en: 'Remove projects' },
  'settings.guestPolicy.bit.projects.remove.desc': {
    zh: '关闭后访客不能移除项目或工作区根目录。',
    en: 'When off, guests cannot remove project or workspace roots.',
  },
  'settings.guestPolicy.bit.files.write.label': { zh: '写文件', en: 'Write files' },
  'settings.guestPolicy.bit.files.write.desc': {
    zh: '关闭后访客不能在主机上写入或修改文件。',
    en: 'When off, guests cannot write or modify files on this machine.',
  },
  'settings.guestPolicy.bit.git.write.label': { zh: 'Git 写入', en: 'Git write' },
  'settings.guestPolicy.bit.git.write.desc': {
    zh: '关闭后访客不能 stage、unstage 或丢弃改动。',
    en: 'When off, guests cannot stage, unstage, or discard changes.',
  },
  'settings.guestPolicy.bit.media.generate.label': { zh: '生成媒体', en: 'Generate media' },
  'settings.guestPolicy.bit.media.generate.desc': {
    zh: '关闭后访客不能调用图片、视频或音频生成。',
    en: 'When off, guests cannot generate images, video, or audio.',
  },
  'settings.guestPolicy.bit.settings.read.label': { zh: '读设置', en: 'Read settings' },
  'settings.guestPolicy.bit.settings.read.desc': {
    zh: '关闭后访客不能读取模型目录与 MCP 配置。',
    en: 'When off, guests cannot read the model catalogue or MCP config.',
  },
  'settings.guestPolicy.bit.settings.write.label': { zh: '写设置', en: 'Write settings' },
  'settings.guestPolicy.bit.settings.write.desc': {
    zh: '关闭后访客不能修改服务配置与 MCP 配置。',
    en: 'When off, guests cannot change service or MCP configuration.',
  },
  'settings.guestPolicy.bit.providers.manage.label': {
    zh: '管理 Provider',
    en: 'Manage providers',
  },
  'settings.guestPolicy.bit.providers.manage.desc': {
    zh: '关闭后访客不能增删改或测试模型服务商。',
    en: 'When off, guests cannot add, edit, delete, or test model providers.',
  },
  'settings.guestPolicy.bit.mcp.manage.label': { zh: '管理 MCP', en: 'Manage MCP' },
  'settings.guestPolicy.bit.mcp.manage.desc': {
    zh: '关闭后访客不能增删改 MCP server。',
    en: 'When off, guests cannot add, edit, or remove MCP servers.',
  },
  'settings.guestPolicy.bit.imports.run.label': { zh: '导入数据', en: 'Run imports' },
  'settings.guestPolicy.bit.imports.run.desc': {
    zh: '关闭后访客不能触发导入任务。',
    en: 'When off, guests cannot start import jobs.',
  },
  'settings.guestPolicy.bit.pairing.manage.label': {
    zh: '管理配对与中继',
    en: 'Manage pairing & relay',
  },
  'settings.guestPolicy.bit.pairing.manage.desc': {
    zh: '关闭后访客不能读取或操作配对码与中继设置。',
    en: 'When off, guests cannot read or change pairing codes or relay settings.',
  },
  'settings.guestPolicy.bit.restart.label': { zh: '重启服务', en: 'Restart service' },
  'settings.guestPolicy.bit.restart.desc': {
    zh: '关闭后访客不能请求重启主机上的服务。',
    en: 'When off, guests cannot request a service restart on this machine.',
  },
  'settings.guestPolicy.bit.workspaces.manage.label': { zh: '管理工作区', en: 'Manage workspaces' },
  'settings.guestPolicy.bit.workspaces.manage.desc': {
    zh: '关闭后访客不能新增或移除主机工作区。',
    en: 'When off, guests cannot add or remove host workspaces.',
  },
  'settings.guestPolicy.bit.pty.open.label': { zh: '终端', en: 'Terminal' },
  'settings.guestPolicy.bit.pty.open.desc': {
    zh: '关闭后访客无法在主机上开交互式 shell。',
    en: 'When off, guests cannot open an interactive shell on this machine.',
  },
  'settings.guestPolicy.bit.shell.jobs.label': { zh: 'Shell 任务', en: 'Shell jobs' },
  'settings.guestPolicy.bit.shell.jobs.desc': {
    zh: '关闭后访客不能启动或结束后台 !cmd 任务。',
    en: 'When off, guests cannot start or stop background !cmd jobs.',
  },
  'settings.guestPolicy.bit.files.upload.label': { zh: '上传', en: 'Upload' },
  'settings.guestPolicy.bit.files.upload.desc': {
    zh: '关闭后访客不能向主机上传文件。',
    en: 'When off, guests cannot upload files to this machine.',
  },
  'settings.guestPolicy.bit.permissions.approve.label': {
    zh: '批准权限请求',
    en: 'Approve permission requests',
  },
  'settings.guestPolicy.bit.permissions.approve.desc': {
    zh: '关闭后访客不能批准任何权限请求（访客也不能批自己的 host-only 请求）。',
    en: 'When off, guests cannot approve permission requests (and never their own host-only ones).',
  },
  // T1337 — message share links (POST/DELETE /api/share). The link is public
  // read-only; these strings cover the action, the compact bar and every
  // failure the daemon can answer with.
  'share.action': { zh: '分享链接', en: 'Share link' },
  'share.copy': { zh: '复制链接', en: 'Copy link' },
  'share.revoke': { zh: '撤销分享', en: 'Revoke share' },
  'share.revoking': { zh: '撤销中…', en: 'Revoking…' },
  'share.copied': { zh: '已复制链接', en: 'Link copied' },
  'share.openBlocked': {
    zh: '浏览器拦截了新页面，请用下方链接复制打开',
    en: 'The browser blocked the new tab — copy the link below instead',
  },
  'share.copyFailed': {
    zh: '复制失败，请手动复制链接',
    en: 'Copy failed — copy the link manually',
  },
  'share.revoked': { zh: '已撤销分享', en: 'Share revoked' },
  'share.revokeFailed': {
    zh: '撤销分享失败：{message}',
    en: 'Could not revoke the share: {message}',
  },
  'share.error.notConfigured': {
    zh: '分享服务未配置（未配置 TOS），请联系管理员',
    en: 'Sharing is not configured (TOS is not set up) — ask the host to configure it',
  },
  'share.error.uploadFailed': {
    zh: '分享链接生成失败（上传到 TOS 失败），请稍后重试',
    en: 'Could not create the share link (upload to TOS failed) — try again later',
  },
  'share.error.sessionNotFound': {
    zh: '当前会话不存在，无法分享',
    en: 'This conversation no longer exists, so it cannot be shared',
  },
  'share.error.messageNotFound': {
    zh: '这条消息不存在或已被删除，无法分享',
    en: 'This message no longer exists, so it cannot be shared',
  },
  'share.error.unauthorized': { zh: '登录已失效，无法分享', en: 'Session expired — cannot share' },
  'share.error.offline': {
    zh: '还没有连上守护进程，无法分享',
    en: 'Not connected to the daemon — cannot share',
  },
  'share.error.notFound': {
    zh: '分享接口不可用（服务端不支持分享）',
    en: 'Sharing is unavailable on this daemon',
  },
  'share.error.invalidResponse': {
    zh: '分享服务返回了无法识别的结果',
    en: 'The share service returned an unreadable response',
  },
  // T1402 — file shares (`POST /api/share { file_path }`).
  'share.creating': { zh: '生成中…', en: 'Creating…' },
  'share.error.fileNotFound': {
    zh: '这个文件不存在或已被删除，无法分享',
    en: 'This file no longer exists, so it cannot be shared',
  },
  'share.error.fileForbidden': {
    zh: '这个文件不在可分享的范围内（越出允许的目录或无读取权限）',
    en: 'This file is outside what the daemon is allowed to share',
  },
  'share.error.fileTooLarge': {
    zh: '文件太大，生成不了分享页',
    en: 'The file is too large to publish a share page for',
  },
  'share.error.fileUnsupported': {
    zh: '只能分享图片或文本文件',
    en: 'Only images and text files can be shared',
  },
  'share.error.fileUnreadable': {
    zh: '文件读取失败，无法分享',
    en: 'The file could not be read, so it cannot be shared',
  },
  'share.error.failed': { zh: '分享失败：{message}', en: 'Share failed: {message}' },
  'share.error.failedGeneric': {
    zh: '分享失败，请稍后重试',
    en: 'Share failed — try again later',
  },
  // T1368 — right-click quick actions (context menu aria labels). Item labels
  // reuse `action.copy` / `session.*` / `favorites.*` / `share.*`.
  'contextMenu.label': { zh: '快捷操作', en: 'Quick actions' },
  'contextMenu.session': { zh: '会话快捷操作', en: 'Session quick actions' },
  'contextMenu.message': { zh: '消息快捷操作', en: 'Message quick actions' },
  // C100-010 — 经典 100 游戏中心（GameCenterHome / Detail / ClassicPlayer）。
  'classic.home.title': { zh: '经典 100', en: 'Classic 100' },
  'classic.home.subtitle': {
    zh: '离线可玩 · 0 token · 跨端一致',
    en: 'Offline · 0 tokens · same on every device',
  },
  'classic.ring.label': { zh: '已通关 {cleared}/{total}', en: '{cleared}/{total} cleared' },
  'classic.ring.played': { zh: '玩过 {played}/{live}', en: 'Played {played}/{live}' },
  'classic.search.placeholder': { zh: '搜索游戏', en: 'Search games' },
  'classic.search.empty': { zh: '没有匹配的游戏', en: 'No games match' },
  'classic.daily.title': { zh: '今日挑战', en: 'Today’s challenge' },
  'classic.daily.progress': { zh: '今日 {done}/{total}', en: 'Today {done}/{total}' },
  'classic.daily.done': { zh: '已完成', en: 'Done' },
  'classic.resume.title': { zh: '继续上一局', en: 'Continue' },
  'classic.resume.button': { zh: '继续 {title}', en: 'Continue {title}' },
  'classic.resume.empty': { zh: '还没有可继续的对局', en: 'No game to continue yet' },
  'classic.family.board': { zh: '棋类', en: 'Board' },
  'classic.family.cards': { zh: '牌类', en: 'Cards' },
  'classic.family.puzzle': { zh: '益智', en: 'Puzzle' },
  'classic.family.arcade': { zh: '街机', en: 'Arcade' },
  'classic.family.word': { zh: '文字', en: 'Word' },
  'classic.family.casual': { zh: '休闲', en: 'Casual' },
  'classic.grid.title': { zh: '经典 100', en: 'All 100' },
  'classic.grid.empty': { zh: '目录里还没有游戏', en: 'No games in the catalog yet' },
  'classic.visual.title': { zh: '视觉', en: 'Visual' },
  'classic.played.title': { zh: '我玩过的', en: 'Played' },
  'classic.played.empty': { zh: '还没玩过', en: 'Nothing played yet' },
  'classic.played.row': { zh: '{title} · 玩过 {plays} 次', en: '{title} · played {plays}×' },
  'classic.achievements.title': { zh: '成就', en: 'Achievements' },
  'classic.achievements.empty': { zh: '还没有成就', en: 'No achievements yet' },
  'classic.card.new': { zh: '未玩', en: 'New' },
  'classic.card.saved': { zh: '有存档', en: 'Saved' },
  'classic.card.cleared': { zh: '已通关', en: 'Cleared' },
  'classic.card.best': { zh: '最高分 {best}', en: 'Best {best}' },
  'classic.card.plays': { zh: '玩过 {plays} 次', en: 'Played {plays}×' },
  'classic.detail.back': { zh: '返回', en: 'Back' },
  'classic.detail.start': { zh: '开始游戏', en: 'Start' },
  'classic.detail.resume': { zh: '继续游戏', en: 'Resume' },
  'classic.detail.players': { zh: '{n} 人', en: '{n} player(s)' },
  'classic.detail.minutes': { zh: '约 {minutes} 分钟', en: '~{minutes} min' },
  'classic.detail.difficulty': { zh: '难度 {level}', en: 'Difficulty {level}' },
  'classic.detail.offline': { zh: '离线 · 0 token', en: 'Offline · 0 tokens' },
  'classic.detail.best': { zh: '最高分 {best}', en: 'Best {best}' },
  'classic.detail.plays': { zh: '玩过 {plays} 次', en: 'Played {plays}×' },
  'classic.detail.noRecord': { zh: '还没玩过', en: 'Not played yet' },
  'classic.player.back': { zh: '返回游戏中心', en: 'Back to Game Center' },
  'classic.player.undo': { zh: '撤销', en: 'Undo' },
  'classic.player.restart': { zh: '重开', en: 'Restart' },
  'classic.player.frameTitle': { zh: '{title} 对局', en: '{title} game' },
  'classic.player.loading': { zh: '加载中…', en: 'Loading…' },
  'classic.result.win': { zh: '胜利', en: 'You win' },
  'classic.result.lose': { zh: '惜败', en: 'You lose' },
  'classic.result.draw': { zh: '和棋', en: 'Draw' },
  'classic.result.saved': { zh: '成绩已记入进度', en: 'Result saved to your progress' },
};

/** `?lang=` and the stored choice both beat the browser language. */
export const LANG_QUERY_KEY = 'lang';
export const LANG_STORAGE_KEY = 'nini.web.lang';

let active: Lang | null = null;
const listeners = new Set<() => void>();
const warned = new Set<string>();

function isLang(value: unknown): value is Lang {
  return value === 'zh' || value === 'en';
}

function readQuery(): Lang | null {
  try {
    const search = globalThis.location?.search;
    if (!search) return null;
    const value = new URLSearchParams(search).get(LANG_QUERY_KEY);
    return isLang(value) ? value : null;
  } catch {
    return null;
  }
}

function readStored(): Lang | null {
  try {
    const value = globalThis.localStorage?.getItem(LANG_STORAGE_KEY);
    return isLang(value) ? value : null;
  } catch {
    return null;
  }
}

/** Chinese is the product default; only an `en*` browser switches to English. */
function readBrowser(): Lang | null {
  // No DOM = no browser (node tests, the CLI's build step): stay on Chinese.
  if (typeof document === 'undefined') return null;
  const nav = (globalThis as { navigator?: { language?: string; languages?: readonly string[] } })
    .navigator;
  const tag = nav?.language ?? nav?.languages?.[0];
  if (!tag) return null;
  return /^en\b/i.test(tag) ? 'en' : 'zh';
}

/** Resolution order: explicit `?lang=` → stored choice → browser → `zh`. */
export function resolveLang(): Lang {
  return readQuery() ?? readStored() ?? readBrowser() ?? 'zh';
}

/** Keep `<html lang>` in step with the copy layer (a11y, spellcheck, CSS). */
function syncDocumentLang(lang: Lang): void {
  try {
    const root = globalThis.document?.documentElement;
    if (root) root.lang = lang === 'zh' ? 'zh-CN' : 'en';
  } catch {
    /* no DOM (node tests) — nothing to sync */
  }
}

export function getLang(): Lang {
  if (active === null) {
    active = resolveLang();
    syncDocumentLang(active);
  }
  return active;
}

/** Pin a language for this page (`null` = back to auto-detection). */
export function setLang(lang: Lang | null): void {
  active = lang ?? resolveLang();
  syncDocumentLang(active);
  try {
    if (lang) globalThis.localStorage?.setItem(LANG_STORAGE_KEY, lang);
    else globalThis.localStorage?.removeItem(LANG_STORAGE_KEY);
  } catch {
    /* private mode / storage disabled: the choice still applies to this page */
  }
  for (const listener of listeners) listener();
}

/** Re-render hook for the app root (no React import here: keep this file testable). */
export function subscribeLang(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Dev-only warnings. main.tsx pins this from Vite's import.meta.env.DEV
 * (Vite-only API, kept out of this file so node's type-stripping tests can
 * import it); until then it is "on", which is what a dev server and tests want.
 */
let dev = true;

export function setDev(value: boolean): void {
  dev = value;
}

function isDev(): boolean {
  return dev;
}

/** `{name}` placeholders; unknown ones are left untouched (visible in review). */
export function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]),
  );
}

/**
 * Pure lookup: missing language → Chinese, unknown key → the key itself.
 * Exported so the tests can drive a synthetic table.
 */
export function translate(
  messages: Record<string, Entry>,
  lang: Lang,
  key: string,
  params?: Record<string, string | number>,
): string {
  const entry = messages[key];
  if (!entry) return key;
  return interpolate(entry[lang] ?? entry.zh, params);
}

/** The only call sites need: `t('empty.sessions.title')`, `t('approval.eyebrow', { n })`. */
export function t(key: string, params?: Record<string, string | number>): string {
  const entry = MESSAGES[key];
  if (!entry) {
    if (isDev() && !warned.has(key)) {
      warned.add(key);
      console.warn(`[i18n] missing key: ${key}`);
    }
    return key;
  }
  const lang = getLang();
  if (!entry[lang]) {
    if (isDev() && !warned.has(key)) {
      warned.add(key);
      console.warn(`[i18n] missing ${lang} value, falling back to zh: ${key}`);
    }
    return interpolate(entry.zh, params);
  }
  return interpolate(entry[lang], params);
}
