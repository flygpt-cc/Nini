/**
 * App copy (i18n) — every user-visible string goes through `t()`.
 *
 * Follows the system language (English phone → English, everything else → Chinese).
 * Resolution order: `NINI_LANG` / `NINI_UI_LANG` (node/tests, explicit overrides)
 * → `setLang()` (the user's persisted choice, see `src/lang/`) → system → `zh`.
 * Dependency-free on purpose: the node tests compile it with `tsc` and assert the
 * wording.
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
  'settings.title': { zh: '设置', en: 'Settings' },
  'settings.back': { zh: '返回', en: 'Back' },
  // T761 — 标题下的一行副标题：只描述这一页装了什么，不再复述快捷卡片
  // （左栏已删除，一个设置项只出现一次）。
  'settings.subtitle': {
    zh: '外观、存储、连接器、导入、身份、配对与服务',
    en: 'Appearance, storage, connectors, import, identity, pairing and service',
  },
  'settings.railAria': { zh: '设置快捷项', en: 'Settings shortcuts' },
  // T823 — token usage block (contract §55). Token counts only: no amount,
  // currency or estimate copy anywhere.
  'settings.usage.title': { zh: '用量统计', en: 'Token usage' },
  'settings.usage.subtitle': {
    zh: '按模型调用次数统计 token（只给 token 数，不含任何金额）',
    en: 'Token counts per model call — token counts only, never an amount',
  },
  'settings.usage.refresh': { zh: '刷新', en: 'Refresh' },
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
  'settings.quick.pairing': { zh: '配对', en: 'Pairing' },
  'settings.quick.pairingHint': { zh: '机器与配对码', en: 'Machines & codes' },
  'settings.quick.language': { zh: '语言', en: 'Language' },
  'settings.quick.languageHint': {
    zh: '点击切换，立即生效',
    en: 'Tap to switch, applies instantly',
  },
  'settings.quick.theme': { zh: '主题', en: 'Theme' },
  'settings.quick.themeHint': { zh: '点击循环，立即生效', en: 'Tap to cycle, applies instantly' },
  'settings.lang.zh': { zh: '中文', en: 'Chinese' },
  'settings.lang.en': { zh: 'English', en: 'English' },
  'settings.tab.appearance': { zh: '外观', en: 'Appearance' },
  // T761 — 本地保留期 / 本地容量属于**存储**，从「外观」分出来（原来分类错）。
  'settings.tab.storage': { zh: '存储', en: 'Storage' },
  'settings.tab.connectors': { zh: '连接器', en: 'Connectors' },
  'settings.tab.import': { zh: '导入', en: 'Import' },
  'settings.tab.identity': { zh: '身份', en: 'Identity' },
  'settings.tab.service': { zh: '服务', en: 'Service' },
  // T801 — 配对管理：只在 host / admin 时出现（§49.5），member 连 tab 都不渲染。
  'settings.tab.pairing': { zh: '配对', en: 'Pairing' },
  'settings.appearance.theme': { zh: '主题', en: 'Theme' },
  'settings.appearance.themeHint': {
    zh: '跟随系统或固定浅色 / 深色，立即生效',
    en: 'Follow the system or fix light / dark; applies instantly',
  },
  'settings.appearance.language': { zh: '语言', en: 'Language' },
  'settings.appearance.languageHint': {
    zh: '跟随系统或固定中 / 英文，立即生效',
    en: 'Follow the system or fix Chinese / English; applies instantly',
  },
  // T761 — 一行摘要；长解释在 ⓘ 里（默认折叠）。
  'settings.storage.retentionHint': {
    zh: '超期的会话正文会在本机清理',
    en: 'Expired transcripts are cleaned from this device',
  },
  'settings.storage.cacheHint': {
    zh: '本机最多保留的正文体积',
    en: 'Most transcript text kept on this device',
  },
  'settings.disclosure.title': { zh: '说明', en: 'Details' },
  'settings.disclosure.expand': { zh: '展开说明', en: 'Show details' },
  'settings.disclosure.collapse': { zh: '收起说明', en: 'Hide details' },
  'settings.localRetention.title': { zh: '本地保留期', en: 'Local retention' },
  'settings.localRetention.hint': {
    zh: '超过此期限未打开的会话正文会从本机清理（重开时重新同步）；已删除数据的墓碑另行按 7 天清理，不受此设置影响',
    en: 'Transcripts not opened within this window are evicted from this device (they resync when reopened). Deletion tombstones are swept separately after 7 days, regardless of this setting',
  },
  'settings.localRetention.monthsUnit': { zh: '个月', en: 'months' },
  'settings.localRetention.permanent': { zh: '永久保留', en: 'Keep permanently' },
  'settings.localRetention.permanentHint': {
    zh: '不按时间清理会话正文；本地体积上限仍然生效',
    en: 'Never evict by age; the local size cap still applies',
  },
  'settings.localRetention.belowMin': {
    zh: '本地保留期不能少于 {min} 个月',
    en: 'Local retention cannot be shorter than {min} months',
  },
  'settings.localRetention.invalidFallback': {
    zh: '存储的保留期无效，已按 {months} 个月处理',
    en: 'The stored retention was invalid; using {months} months',
  },
  'settings.localRetention.saved': { zh: '已保存，立即生效', en: 'Saved; applies immediately' },
  'settings.localRetention.evicted': {
    zh: '保留期已更新，已淘汰 {sessions} 个会话（释放 {size}）',
    en: 'Retention updated; evicted {sessions} sessions (freed {size})',
  },
  'settings.localCache.title': { zh: '本地容量', en: 'Local cache size' },
  'settings.localCache.hint': {
    zh: '本机最多保留的会话正文（默认 {def} MiB（1 GiB），最小 {min} MiB，不设上限）；超出后按最久未打开优先淘汰，重开时重新同步',
    en: 'Most transcript text kept on this phone (default {def} MiB / 1 GiB, minimum {min} MiB, no upper limit). Beyond it the least recently opened sessions are evicted first and resync when reopened',
  },
  'settings.localCache.unit': { zh: 'MiB', en: 'MiB' },
  'settings.localCache.save': { zh: '保存', en: 'Save' },
  'settings.localCache.restoreDefault': { zh: '恢复默认', en: 'Reset' },
  'settings.localCache.belowMin': {
    zh: '本地容量不能小于 {min} MiB',
    en: 'Local cache cannot be smaller than {min} MiB',
  },
  'settings.localCache.notNumber': {
    zh: '请输入一个数字（最少 {min} MiB）',
    en: 'Enter a number (at least {min} MiB)',
  },
  'settings.localCache.invalidFallback': {
    zh: '存储的容量值无效，已按 {mib} MiB 处理',
    en: 'The stored cache size was invalid; using {mib} MiB',
  },
  'settings.localCache.saved': {
    zh: '本地容量已设为 {mib} MiB，立即生效',
    en: 'Local cache set to {mib} MiB; applies immediately',
  },
  'settings.localCache.evicted': {
    zh: '本地容量已更新，已淘汰 {sessions} 个会话（释放 {size}）',
    en: 'Cache size updated; evicted {sessions} sessions (freed {size})',
  },
  'settings.theme.system': { zh: '跟随系统', en: 'System' },
  'settings.theme.light': { zh: '浅色', en: 'Light' },
  'settings.theme.dark': { zh: '深色', en: 'Dark' },
  'settings.lang.system': { zh: '跟随系统', en: 'System' },
  'settings.connectors.servers': { zh: 'MCP 服务器', en: 'MCP servers' },
  'settings.connectors.empty': { zh: '还没有 MCP 服务器', en: 'No MCP servers yet' },
  'settings.connectors.refresh': { zh: '刷新', en: 'Refresh' },
  'settings.connectors.start': { zh: '启动', en: 'Start' },
  'settings.connectors.stop': { zh: '停止', en: 'Stop' },
  'settings.connectors.restart': { zh: '重启', en: 'Restart' },
  'settings.connectors.config': { zh: '配置', en: 'Config' },
  'settings.connectors.save': { zh: '保存', en: 'Save' },
  'settings.connectors.saved': { zh: '已保存', en: 'Saved' },
  'settings.connectors.tools': { zh: '个工具', en: 'tools' },
  // T778 — MCP config form / validated JSON editor.
  'settings.connectors.mode.form': { zh: '表单', en: 'Form' },
  'settings.connectors.mode.edit': { zh: '编辑 JSON', en: 'Edit JSON' },
  'settings.connectors.viewJson': { zh: '查看 JSON', en: 'View JSON' },
  'settings.connectors.hideJson': { zh: '收起 JSON', en: 'Hide JSON' },
  'settings.connectors.addServer': { zh: '添加服务器', en: 'Add server' },
  'settings.connectors.removeServer': { zh: '移除', en: 'Remove' },
  'settings.connectors.formHint': {
    zh: '逐项填写；保存前会校验，出错时指出具体字段。',
    en: 'Fill in the fields; saving validates first and points at the exact field on error.',
  },
  'settings.connectors.editHint': {
    zh: '高级：直接编辑 mcp.json，保存前会校验并指出具体字段。',
    en: 'Advanced: edit mcp.json directly; saving validates and points at the exact field.',
  },
  'settings.connectors.field.name': { zh: '服务器名', en: 'Server name' },
  'settings.connectors.field.command': { zh: '命令', en: 'Command' },
  'settings.connectors.field.args': { zh: '参数（每行一个）', en: 'Arguments (one per line)' },
  'settings.connectors.field.env': {
    zh: '环境变量（KEY=VALUE，每行一个）',
    en: 'Environment (KEY=VALUE, one per line)',
  },
  'settings.connectors.error.title': { zh: '配置有误：', en: 'Config has errors:' },
  'settings.connectors.error.withField': {
    zh: '字段 {field}：{message}',
    en: 'Field {field}: {message}',
  },
  'settings.connectors.error.json': {
    zh: 'JSON 语法错误（第 {line} 行，第 {column} 列）：{detail}',
    en: 'JSON syntax error at line {line}, column {column}: {detail}',
  },
  'settings.connectors.error.root': {
    zh: '配置必须是一个 JSON 对象',
    en: 'The config must be a JSON object',
  },
  'settings.connectors.error.mcpServers': {
    zh: '{key} 必须是对象',
    en: '{key} must be an object',
  },
  'settings.connectors.error.serverObject': {
    zh: '服务器「{server}」的配置必须是对象',
    en: 'Server “{server}” must be an object',
  },
  'settings.connectors.error.nameRequired': {
    zh: '第 {index} 个服务器缺少服务器名',
    en: 'Server #{index} is missing a name',
  },
  'settings.connectors.error.nameInvalid': {
    zh: '服务器名「{name}」无效：只能用字母、数字、点、下划线和连字符，且以字母或数字开头',
    en: 'Server name “{name}” is invalid: use letters, digits, dot, underscore or hyphen, starting with a letter or digit',
  },
  'settings.connectors.error.nameDuplicate': {
    zh: '服务器名「{name}」重复',
    en: 'Server name “{name}” is duplicated',
  },
  'settings.connectors.error.commandRequired': {
    zh: '服务器「{server}」缺少命令',
    en: 'Server “{server}” is missing a command',
  },
  'settings.connectors.error.commandString': {
    zh: '服务器「{server}」的 command 必须是非空字符串',
    en: 'Server “{server}” command must be a non-empty string',
  },
  'settings.connectors.error.commandUrlExclusive': {
    zh: '服务器「{server}」不能同时设置 command 和 url',
    en: 'Server “{server}” cannot set both command and url',
  },
  'settings.connectors.error.argsArray': {
    zh: '服务器「{server}」的 args 必须是字符串数组',
    en: 'Server “{server}” args must be an array of strings',
  },
  'settings.connectors.error.envObject': {
    zh: '服务器「{server}」的 env 必须是字符串键值对象',
    en: 'Server “{server}” env must be an object of string values',
  },
  'settings.connectors.error.envFormat': {
    zh: '服务器「{server}」的环境变量第 {line} 行格式应为 KEY=VALUE',
    en: 'Server “{server}” environment line {line} must be KEY=VALUE',
  },
  'settings.connectors.error.envDuplicate': {
    zh: '服务器「{server}」的环境变量「{key}」重复',
    en: 'Server “{server}” environment key “{key}” is duplicated',
  },
  'settings.connectors.error.autoApprove': {
    zh: '服务器「{server}」的 autoApprove 必须是布尔值或工具名数组',
    en: 'Server “{server}” autoApprove must be a boolean or a list of tool names',
  },
  'settings.connectors.error.urlScheme': {
    zh: '服务器「{server}」的 url 必须以 http:// 或 https:// 开头',
    en: 'Server “{server}” url must start with http:// or https://',
  },
  'settings.import.status': { zh: '状态', en: 'Status' },
  'settings.import.scan': { zh: '扫描', en: 'Scan' },
  'settings.import.start': { zh: '开始导入', en: 'Import' },
  'settings.import.running': { zh: '导入中…', en: 'Importing…' },
  'settings.import.last': { zh: '上次导入', en: 'Last import' },
  'settings.import.counts': {
    zh: '会话 {sessions} · 消息 {messages}',
    en: '{sessions} sessions · {messages} messages',
  },
  'settings.identity.files': { zh: '身份文件', en: 'Identity files' },
  'settings.identity.save': { zh: '保存', en: 'Save' },
  // T779 — leaving the identity tab with unsaved text asks first.
  'settings.identity.unsavedTitle': {
    zh: '身份文件有未保存的改动',
    en: 'Unsaved identity changes',
  },
  'settings.identity.unsavedMessage': {
    zh: '{file} 有未保存的改动，离开前要先保存吗？',
    en: '{file} has unsaved changes. Save before leaving?',
  },
  'settings.identity.saveAndLeave': { zh: '保存并离开', en: 'Save and leave' },
  'settings.identity.discard': { zh: '放弃改动', en: 'Discard changes' },
  // T761 — 一行说明；清空是危险操作，见下面 settings.danger.*。
  'settings.identity.hint': {
    zh: '保存后写入工作区，下一次会话生效',
    en: 'Written to the workspace on save; applies to the next session',
  },
  // T761 — 危险 / 低频操作：统一的二次确认文案，每条都写清后果。
  'settings.service.danger': { zh: '危险操作', en: 'Danger zone' },
  'settings.service.dangerHint': {
    zh: '以下操作会中断服务或删除本机数据，均需二次确认',
    en: 'These interrupt the service or delete local data; each asks twice',
  },
  'settings.danger.cacheClear': { zh: '立即按当前策略清理', en: 'Clean by current policy now' },
  'settings.danger.cacheClearTitle': {
    zh: '按当前策略清理本地缓存？',
    en: 'Clean the local cache by current policy?',
  },
  'settings.danger.cacheClearMessage': {
    zh: '按当前保留期与容量重新清算一次：只删除超期或超量的会话正文（不是清空全部正文），重开时重新同步。设置本身不变。',
    en: 'Runs one sweep with the current retention and cap: only transcripts over the age or size limit are deleted (this does not clear all transcripts), and they resync when reopened. The settings themselves do not change.',
  },
  'settings.danger.cacheClearEstimate': {
    zh: '预计清理 {sessions} 个会话，释放约 {size}',
    en: 'Estimated: clean {sessions} sessions and free about {size}',
  },
  'settings.danger.cacheCleared': {
    zh: '已清理 {sessions} 个会话（释放 {size}）',
    en: 'Cleaned {sessions} sessions (freed {size})',
  },
  'settings.danger.cacheClearEmpty': {
    zh: '当前策略下没有需要清理的会话正文',
    en: 'Nothing to clean — no transcript is over the current policy limit',
  },
  'settings.danger.permanentTitle': { zh: '开启永久保留？', en: 'Keep transcripts permanently?' },
  'settings.danger.permanentMessage': {
    zh: '本机将不再按时间清理会话正文，磁盘占用会持续增长（容量上限仍然生效）。可随时关闭。',
    en: 'This device will stop evicting transcripts by age, so disk use keeps growing (the size cap still applies). You can turn it off at any time.',
  },
  'settings.danger.identityClear': { zh: '清空此身份文件', en: 'Clear this identity file' },
  'settings.danger.identityClearTitle': { zh: '清空 {file}？', en: 'Clear {file}?' },
  'settings.danger.identityClearMessage': {
    zh: '该文件会写回空内容并立即生效，agent 的身份提示里不再包含它；无法撤销。',
    en: 'The file is written back empty and takes effect immediately; the agent prompt no longer includes it. This cannot be undone.',
  },
  'settings.danger.identityCleared': { zh: '已清空 {file}', en: '{file} cleared' },
  // T801 — 配对管理（contract §49）。文案是产品承诺的一部分：
  //   - 码 = **完整访问权限凭据**，不是只读（§49.1 码即口令）；
  //   - 撤销按**三层**生效（T875 / §49.3）：① 已打开的通道不踢；② 断线后用
  //     `?ct=` 重连**会被拒**（service 握手查不到活码 → `e2e_failed`），必须
  //     重新配对；③ 要**现在**断开只有「轮换密钥」。
  // 所以撤销文案既不能说「撤销即断开」，也不能说「已连接不受影响」——后者会让
  // 设备在下次重连时静默死掉。
  'settings.pairing.title': { zh: '配对管理', en: 'Pairing management' },
  'settings.pairing.refresh': { zh: '刷新', en: 'Refresh' },
  'settings.pairing.relay': { zh: '中继', en: 'Relay' },
  'settings.pairing.connected': { zh: '已连接', en: 'Connected' },
  'settings.pairing.disconnected': { zh: '可达但未连上', en: 'Reachable, not connected' },
  'settings.pairing.disabled': { zh: '本机未启用中继', en: 'Relay is off on this machine' },
  'settings.pairing.liveCodes': { zh: '可用码', en: 'Live codes' },
  'settings.pairing.liveCodesValue': { zh: '{n} 张', en: '{n}' },
  'settings.pairing.warning': {
    zh: '配对码 = 完整访问权限凭据，不是只读：拿到码的人可以操作这台机器。',
    en: 'A pairing code is a full access credential, not read-only: whoever holds it can act on this machine.',
  },
  'settings.pairing.deviceHint': {
    zh: '本机无法知道每张码是哪台设备用的，列表只显示你填的备注。',
    en: 'This machine cannot tell which device used a code; rows show only the label you typed.',
  },
  'settings.pairing.generate': { zh: '生成配对码', en: 'Create code' },
  'settings.pairing.generated': {
    zh: '新配对码（只显示这一次）',
    en: 'New pairing code (shown once)',
  },
  'settings.pairing.generatedHint': {
    zh: '离开这一页后无法再次查看；请在另一台设备上输入。它等同于这台机器的完整访问权限。',
    en: 'It cannot be shown again after you leave this page. Enter it on the other device. It grants full access to this machine.',
  },
  'settings.pairing.generatedNotice': { zh: '已生成新的配对码', en: 'New pairing code created' },
  'settings.pairing.loading': { zh: '正在读取配对码…', en: 'Loading pairings…' },
  'settings.pairing.empty': { zh: '还没有可用的配对码', en: 'No live pairing codes' },
  'settings.pairing.emptyHint': {
    zh: '生成一张码，在另一台设备上输入即可连接。',
    en: 'Create one and enter it on another device to connect.',
  },
  'settings.pairing.defaultLabel': { zh: '访客', en: 'Guest' },
  'settings.pairing.created': { zh: '生成于 {when}', en: 'Created {when}' },
  'settings.pairing.expires': { zh: '{when} 过期', en: 'expires {when}' },
  'settings.pairing.neverExpires': { zh: '永不过期', en: 'Never expires' },
  'settings.pairing.revoked': { zh: '已撤销', en: 'Revoked' },
  'settings.pairing.revoke': { zh: '撤销', en: 'Revoke' },
  'settings.pairing.revokeTitle': { zh: '撤销「{label}」？', en: 'Revoke “{label}”?' },
  'settings.pairing.revokeMessage': {
    zh: '这张码不能再用于任何新的握手（断线后的重连也算）；已经打开的会话不会立刻断开，但该设备下次连上时需要重新配对。',
    en: 'This code can no longer complete any new handshake, including a reconnect after a drop. Open sessions are not dropped right away, but that device must pair again the next time it connects.',
  },
  'settings.pairing.revokedNotice': { zh: '已撤销这张码', en: 'Code revoked' },
  'settings.pairing.rename': { zh: '改名', en: 'Rename' },
  'settings.pairing.renameLabel': { zh: '备注名', en: 'Label' },
  'settings.pairing.save': { zh: '保存', en: 'Save' },
  'settings.pairing.cancel': { zh: '取消', en: 'Cancel' },
  'settings.pairing.renamed': { zh: '已改名', en: 'Renamed' },
  'settings.pairing.danger': { zh: '危险操作', en: 'Danger zone' },
  'settings.pairing.dangerHint': {
    zh: '以下操作影响所有已配对设备，均需二次确认',
    en: 'These affect every paired device and each asks for confirmation',
  },
  'settings.pairing.revokeAll': { zh: '全部撤销', en: 'Revoke all' },
  'settings.pairing.revokeAllTitle': { zh: '撤销全部配对码？', en: 'Revoke every pairing code?' },
  'settings.pairing.revokeAllMessage': {
    zh: '所有未撤销的码立刻失效，无法再建立新连接；已经打开的会话不会立刻断开，但断线重连会失败、需要重新配对。想现在断开所有设备，请用「轮换密钥」。',
    en: 'Every live code stops working at once and cannot open a new connection. Open sessions are not dropped right away, but a dropped device cannot reconnect and must pair again. To drop every device now, use “Rotate key”.',
  },
  'settings.pairing.revokeAllDone': { zh: '已撤销 {n} 张码', en: 'Revoked {n} codes' },
  'settings.pairing.rotate': { zh: '轮换密钥', en: 'Rotate key' },
  'settings.pairing.rotateTitle': { zh: '轮换机器密钥？', en: 'Rotate the machine key?' },
  'settings.pairing.rotateMessage': {
    zh: '本机立刻以新密钥重连中继：所有已连接的设备会断开，中继令牌随之失效，需要重新配对；配对码列表本身不受影响。',
    en: 'This machine reconnects to the relay with a new key immediately: every connected device is dropped and its relay token stops working, so devices must pair again. The code list itself is unaffected.',
  },
  'settings.pairing.rotated': {
    zh: '密钥已轮换，中继正在重连',
    en: 'Key rotated; the relay is reconnecting',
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
  'settings.pairing.unknown': { zh: '操作失败，请重试', en: 'Failed; try again' },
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
  'settings.pairing.failed': {
    zh: '服务没有返回配对码',
    en: 'The service returned no pairing code',
  },
  // T826 — 「让别人连这台」：二维码 + 明文码 + 倒计时，10 分钟、一码一用。
  // 文案必须说清三件事，否则用户会把一次性当作永久：①只有这一次能看见；
  // ②10 分钟后这张码失效；③它等于这台机器的完全访问权（§49.1）。
  'settings.pairing.showQr': { zh: '让别人连这台', en: 'Let someone connect' },
  'settings.pairing.showQrHint': {
    zh: '生成一张 10 分钟、只能用一次的新码，并在另一台手机上扫码直连。',
    en: 'Create a code for 10 minutes, single use, and connect the other phone by scanning it.',
  },
  'settings.pairing.qrTitle': { zh: '用另一台手机扫这个码', en: 'Scan this with the other phone' },
  'settings.pairing.qrCountdown': { zh: '还有 {time} 失效', en: 'Expires in {time}' },
  'settings.pairing.qrExpired': {
    zh: '这张码已过期，不能再用于连接。',
    en: 'This code has expired and can no longer connect.',
  },
  'settings.pairing.qrAgain': { zh: '再生成一张', en: 'Create another' },
  'settings.pairing.qrSingleUse': {
    zh: '一码一用：连上之后这张码立刻作废，扫第二台会失败。',
    en: 'Single use: the code dies the moment it is used, so a second phone cannot reuse it.',
  },
  'settings.pairing.qrNoRelay': {
    zh: '这台机器没有可用的中继地址，无法生成二维码；请在上面直接生成配对码手输。',
    en: 'This machine has no relay address to put in a QR code; create a code above and type it instead.',
  },
  'settings.pairing.qrNoMachine': {
    zh: '服务没有返回机器标识，二维码会缺少目标信息；请改用上面的明文码。',
    en: 'The service returned no machine id, so a QR would not name its target; use the plaintext code above instead.',
  },
  'settings.pairing.qrNoCode': {
    zh: '服务没有返回明文码，无法生成二维码。',
    en: 'The service returned no plaintext code, so there is nothing to encode.',
  },
  // T757 — 关于：这一行回答「装的是哪一次的包」。它和 daemon 版本（hello.version，
  // 另一端软件的版本）必须分行显示，不能合成一个数字。
  'settings.about.title': { zh: '关于', en: 'About' },
  'settings.about.appLabel': { zh: 'App', en: 'App' },
  'settings.about.buildLine': {
    zh: '{version} ({build}) · {commit}',
    en: '{version} ({build}) · {commit}',
  },
  // A package built without the stamp script has no build number of its own.
  // Say so — a real-looking number inherited from an older build is exactly what
  // T1199 removed (the About row used to print 202612121512 / 68173d89).
  'settings.about.unstamped': { zh: '未标注', en: 'unstamped' },
  'settings.about.unknown': { zh: '未知', en: 'unknown' },
  'settings.service.info': { zh: '服务信息', en: 'Service' },
  'settings.service.name': { zh: '名称', en: 'Name' },
  'settings.service.version': { zh: '版本', en: 'Version' },
  'settings.service.workspace': { zh: '工作区', en: 'Workspace' },
  'settings.service.address': { zh: '地址', en: 'Address' },
  'settings.service.restart': { zh: '重启服务', en: 'Restart service' },
  'settings.service.restartMessage': {
    zh: '正在运行的任务会被中断，连接会短暂断开后自动恢复。',
    en: 'Running tasks will be interrupted. The connection drops briefly and then reconnects by itself.',
  },
  'settings.service.disconnect': { zh: '断开连接', en: 'Disconnect' },
  'settings.service.disconnectMessage': {
    zh: '当前设备与工作区的连接会断开，需要重新配对或选择机器后才能继续使用。',
    en: 'This device will be disconnected from the workspace. Pair again or pick a machine to keep working.',
  },
  'settings.notConnected': { zh: '未连接 daemon', en: 'Not connected to a daemon' },
  'settings.busy': { zh: '处理中…', en: 'Working…' },
  'settings.error': { zh: '操作失败', en: 'Failed' },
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
  // --- copy: one message body, or one code block (all three clients agree on
  // the semantics; these are the phone's strings). `{count}` is code points. --
  'copy.message': {
    zh: '复制整条消息',
    en: 'Copy whole message',
  },
  'copy.code': {
    zh: '复制代码',
    en: 'Copy code',
  },
  'copy.codeLang': {
    zh: '代码',
    en: 'Code',
  },
  'copy.done': {
    zh: '已复制 · {count} 字',
    en: 'Copied · {count} chars',
  },
  'copy.failed': {
    zh: '复制失败，请再试一次',
    en: 'Copy failed — please try again',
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
  // T972 — `e2e_failed`: the service handshake cannot find a live pairing for
  // this route (e.g. a reconnect after revoke). Name the stale pairing and the
  // way out instead of folding it into a generic server error.
  'error.e2eFailedStale.title': {
    zh: '这台机器的配对信息已失效',
    en: "This machine's pairing info is no longer valid",
  },
  'error.e2eFailedStale.body': {
    zh: '在这台机器上运行 `nini pair` 获取新的配对码，用新码更新配对记录。',
    en: 'Run `nini pair` on this machine for a new code, then update the pairing with it.',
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
  // 2026-12-07 (header turn-level states): a streaming turn and a running turn
  // are the only two live states the phone names; per-step progress is gone.
  'mobile.turn.streaming': {
    zh: '模型输出中',
    en: 'Streaming',
  },
  'mobile.turn.running': {
    zh: '回合进行中',
    en: 'Turn running',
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
  'files.title': {
    zh: '文件',
    en: 'Files',
  },
  'files.previewHint': {
    zh: '点击文件打开只读预览；编辑页支持 hash 校验保存与未提交 diff。',
    en: 'Click a file for a read-only preview; the editor saves with a hash check and shows the uncommitted diff.',
  },
  'media.title': {
    zh: '媒体',
    en: 'Media',
  },
  'files.saveConflict': {
    zh: '文件已在别处修改，未保存。',
    en: 'The file changed elsewhere; nothing was saved.',
  },
  'files.saved': {
    zh: '已保存',
    en: 'Saved',
  },
  'terminal.title': {
    zh: '终端',
    en: 'Terminal',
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
  // T755: git panel（对话页工具面板；入口只在仓库根目录出现）。协议与 web 一致。
  'git.title': {
    zh: 'Git',
    en: 'Git',
  },
  'git.loading': {
    zh: '正在读取 Git 状态…',
    en: 'Reading git status…',
  },
  'git.refresh': {
    zh: '刷新',
    en: 'Refresh',
  },
  'git.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'git.close': {
    zh: '关闭',
    en: 'Close',
  },
  'git.offline': {
    zh: '连接已断开，恢复后可查看改动。',
    en: 'Disconnected. Reconnect to view changes.',
  },
  'git.unavailable': {
    zh: '当前目录不是 git 仓库根目录，没有可显示的 Git 面板。',
    en: 'This directory is not a git repository root, so there is no git panel.',
  },
  'git.group.staged': {
    zh: '已暂存（{n}）',
    en: 'Staged ({n})',
  },
  'git.group.unstaged': {
    zh: '未暂存（{n}）',
    en: 'Changes ({n})',
  },
  'git.group.untracked': {
    zh: '未跟踪（{n}）',
    en: 'Untracked ({n})',
  },
  'git.empty.changes': {
    zh: '工作区干净，没有未提交的改动。',
    en: 'The working tree is clean.',
  },
  'git.branch.current': {
    zh: '当前分支：{branch}',
    en: 'Current branch: {branch}',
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
    en: 'Discard',
  },
  'git.action.viewDiff': {
    zh: '查看 Diff',
    en: 'View diff',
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
  'git.discard.title': {
    zh: '丢弃改动',
    en: 'Discard changes',
  },
  'git.discard.confirm': {
    zh: '丢弃「{path}」的未提交改动？这会永久删除这些改动，无法恢复。',
    en: 'Discard the uncommitted changes in “{path}”? This permanently deletes them and cannot be undone.',
  },
  'git.discard.confirmUntracked': {
    zh: '删除未跟踪文件「{path}」？该文件会被永久删除，无法恢复。',
    en: 'Delete the untracked file “{path}”? This permanently removes it and cannot be undone.',
  },
  'git.discard.cancel': {
    zh: '保留改动',
    en: 'Keep changes',
  },
  'git.diff.title': {
    zh: 'Diff · {path}',
    en: 'Diff · {path}',
  },
  'git.diff.loading': {
    zh: '正在读取 Diff…',
    en: 'Loading diff…',
  },
  'git.diff.empty': {
    zh: '没有可显示的差异（文件未变或已全部暂存）。',
    en: 'No diff to show (unchanged, or fully staged).',
  },
  'git.diff.truncated': {
    zh: 'Diff 过大，已截断（最多显示 {lines} 行 / {bytes} KiB）',
    en: 'Diff is large — truncated (showing up to {lines} lines / {bytes} KiB)',
  },
  'git.error': {
    zh: 'Git 操作失败：{message}',
    en: 'Git failed: {message}',
  },
  'git.error.offline': {
    zh: '连接不上服务，检查网络后重试。',
    en: 'Cannot reach the service. Check the network and retry.',
  },
  'git.error.timeout': {
    zh: '读取 Git 超时，稍后重试。',
    en: 'Git timed out. Try again.',
  },
  'git.error.unsupported': {
    zh: '当前服务版本不支持 Git 面板，升级服务后可查看改动。',
    en: 'This daemon does not support the git panel. Upgrade it to view changes.',
  },
  'git.error.notRepo': {
    zh: '这里不是 git 仓库。',
    en: 'This directory is not a git repository.',
  },
  'git.error.noGit': {
    zh: '这台机器上没有安装 git。',
    en: 'git is not installed on that machine.',
  },
  'git.error.sessionGone': {
    zh: '会话不存在或已删除，无法定位仓库。',
    en: 'The session no longer exists, so the repository cannot be located.',
  },
  'git.error.rejected': {
    zh: '{message}',
    en: '{message}',
  },
  'git.error.failed': {
    zh: 'Git 操作失败：{message}',
    en: 'Git failed: {message}',
  },
  'git.error.unknown': {
    zh: 'Git 操作失败：{message}',
    en: 'Git failed: {message}',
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
  'composer.hint': {
    zh: 'Enter 发送 · Shift+Enter 换行',
    en: 'Enter to send · Shift+Enter for a new line',
  },
  'composer.placeholder': {
    zh: '描述你想让 agent 做的事…',
    en: 'Describe what you want the agent to do…',
  },
  'composer.placeholder.noSession': {
    zh: '先选择或新建一个会话',
    en: 'Pick or create a session first',
  },
  'chat.role.user': {
    zh: '你',
    en: 'You',
  },
  'chat.role.system': {
    zh: '系统',
    en: 'System',
  },
  'chat.reasoning': {
    zh: '思考过程',
    en: 'Reasoning',
  },
  'chat.thinking': {
    zh: '思考中…',
    en: 'Thinking…',
  },
  'chat.generating': {
    zh: '正在生成',
    en: 'Generating',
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
  'session.deleteBody': {
    zh: '将从本机数据库永久删除该会话的消息、工具记录、审批与事件，无法恢复。',
    en: 'This permanently deletes the session’s messages, tool records, approvals and events from the local database. It cannot be undone.',
  },
  'session.deleteRunning': {
    zh: '该会话正在运行，删除会先中止当前回合并清空队列。',
    en: 'The session is running right now: deleting it aborts the current turn and clears the queue first.',
  },
  'session.deleteForever': {
    zh: '永久删除',
    en: 'Delete forever',
  },
  'session.deleteAria': {
    zh: '删除会话「{title}」',
    en: 'Delete session “{title}”',
  },
  'session.pin': {
    zh: '置顶',
    en: 'Pin',
  },
  'session.unpin': {
    zh: '取消置顶',
    en: 'Unpin',
  },
  'session.pinFailed': {
    zh: '置顶失败，已恢复原状',
    en: 'Could not pin — the change was reverted',
  },
  'session.unpinFailed': {
    zh: '取消置顶失败，已恢复原状',
    en: 'Could not unpin — the change was reverted',
  },
  /* Contract §35: PATCH /api/sessions/{id}. The entry only exists when the
     connected service advertises `sessions.rename`. */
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
    zh: '重命名失败，已恢复原状',
    en: 'Could not rename — the change was reverted',
  },
  /* T701: rename replay found another writer's name (409). Neutral, not an
     error: the service's name is adopted and the intent leaves the queue. */
  'session.renameConflict': {
    zh: '会话已在其它设备改名，已采用服务端的名字',
    en: 'Renamed on another device — the service’s name is now shown',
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
  /** Action sheet opened by long press / the row's `⋯`. */
  'session.actionsTitle': {
    zh: '会话操作',
    en: 'Session actions',
  },
  'session.deleteFailed.title': {
    zh: '删除失败',
    en: 'Could not delete the session',
  },
  'session.deleteFailed.body': {
    zh: '该会话没有被删除，请重试。',
    en: 'The session was not deleted — try again.',
  },
  'session.loadMore': {
    zh: '加载更多',
    en: 'Load more',
  },
  /**
   * T730 parity / ADR §8.1：本地副本的两种说法。`replicas` 才出现 badge，
   * 提示语固定说「可能不是最新」，不猜第三态。
   */
  'session.replica.badge': {
    zh: '仅本地副本',
    en: 'Local copy only',
  },
  'session.replica.title': {
    zh: '这是本机保存的副本，可能不是最新',
    en: 'This copy is saved on this device and may be out of date',
  },
  'chat.replica.banner': {
    zh: '这是本机副本，可能不是最新',
    en: 'This is a local copy and may be out of date',
  },
  'chat.replica.truncated': {
    zh: '更早的历史本机取不到',
    en: 'Earlier history is not available on this device',
  },
  /** 会话被服务端移除（`session_missing` / 404）时给人看的句子，不含状态码。 */
  'chat.sessionMissing.title': {
    zh: '这个会话已经不在了',
    en: 'This session is gone',
  },
  'chat.sessionMissing.body': {
    zh: '服务器上已经没有了，本机可能只留着一份旧副本',
    en: 'It is gone from the server; this device may only keep an old copy',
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
  'app.panelFiles': {
    zh: '文件',
    en: 'Files',
  },
  'app.panelTerminal': {
    zh: '终端',
    en: 'Terminal',
  },
  'connect.title': {
    zh: 'Nini 控制台',
    en: 'Nini console',
  },
  'connect.subtitle': {
    zh: '远程连接你的 coding agent 服务',
    en: 'Connect to your coding agent service remotely',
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
    zh: '~/.nini/token 的内容',
    en: 'contents of ~/.nini/token',
  },
  'connect.field.tokenHint': {
    zh: '读取方式：',
    en: 'Read it with',
  },
  'connect.field.relayUrl': {
    zh: 'Relay 地址',
    en: 'Relay URL',
  },
  'connect.field.relayUrlHint': {
    zh: 'relay 的根地址，客户端会自动接 /v1/client?h=…；http(s) 会被换成 ws(s)。',
    en: 'The relay root URL; the client appends /v1/client?h=… automatically and rewrites http(s) to ws(s).',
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
  'connect.mock.busy': {
    zh: '准备假数据…',
    en: 'Preparing fake data…',
  },
  'connect.error.relayUrlRequired': {
    zh: '请填写 relay 地址，例如默认的 relay.flygpt.cc，或你的自托管地址',
    en: 'Enter a relay URL, for example the default relay.flygpt.cc or your self-hosted one',
  },
  // T970 ⑤ — the old relay prefilled for "pair again with a new code" is
  // labelled as last-used and can be cleared, so a moved relay cannot hide.
  'mobile.connect.lastUsedRelay': {
    zh: '上次使用的地址：{url}（若已更换 relay，请改成新地址）',
    en: 'Last used address: {url} (change it if the relay moved)',
  },
  'mobile.connect.clearRelay': {
    zh: '清空',
    en: 'Clear',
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
  'terminal.placeholder': {
    zh: '输入命令，回车发送',
    en: 'Type a command',
  },
  'terminal.ctrlC': {
    zh: '发送 Ctrl+C',
    en: 'Send Ctrl+C',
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
  // Design §6.3: the transcript only paints `▸ 推理`; the full text and its
  // line count live in the sheet, so `unit` is only used there.
  'mobile.reasoning.unit': {
    zh: '行',
    en: 'lines',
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
    zh: '当前是 echo 演示，不会真正推理。',
    en: 'This is the echo demo; it does not reason.',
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
  'permission.record': {
    zh: '权限「{name}」{verdict}',
    en: 'Permission “{name}” {verdict}',
  },
  'permission.nameFallback': {
    zh: '该操作',
    en: 'this action',
  },
  'mobile.subtitle': {
    zh: 'Agent 留在你的机器上，会话跟着你走。',
    en: 'Your agent stays on your machine. The session goes with you.',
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
  'mobile.pairings.title': {
    zh: '已配对的机器',
    en: 'Paired machines',
  },
  'mobile.pairings.empty': {
    zh: '还没有配对的机器',
    en: 'No paired machines yet',
  },
  'mobile.pairings.emptyHint': {
    zh: '用下面的配对码连接成功后，会自动记住这台机器，下次点一下就能连。',
    en: 'Connect once with the pairing code below and this machine is remembered, so next time is a single tap.',
  },
  'mobile.pairings.emptyHintAddressbook': {
    zh: '用配对码连接一次后会自动记住，下次点一下就能回来。',
    en: 'Connect once with a pairing code and it is remembered, so next time is a single tap.',
  },
  'mobile.pairings.current': {
    zh: '当前',
    en: 'Current',
  },
  'mobile.pairings.expired': {
    zh: '已过期',
    en: 'Expired',
  },
  'mobile.pairings.lastUsed': {
    zh: '上次使用 {time}',
    en: 'Last used {time}',
  },
  'mobile.pairings.manage': {
    zh: '管理',
    en: 'Manage',
  },
  'mobile.pairings.manageTitle': {
    zh: '管理配对',
    en: 'Manage pairing',
  },
  'mobile.pairings.machineId': {
    zh: '机器标识 {id}',
    en: 'Machine ID {id}',
  },
  'mobile.pairings.token': {
    zh: '令牌 {token}',
    en: 'Token {token}',
  },
  'mobile.pairings.validUntil': {
    zh: '有效期至 {time}',
    en: 'Valid until {time}',
  },
  'mobile.pairings.neverExpires': {
    zh: '长期有效，不会过期',
    en: 'Never expires',
  },
  'mobile.pairings.nameLabel': {
    zh: '显示名称',
    en: 'Display name',
  },
  'mobile.pairings.namePlaceholder': {
    zh: '给这台机器起个名字',
    en: 'Name this machine',
  },
  'mobile.pairings.saveName': {
    zh: '保存名称',
    en: 'Save name',
  },
  'mobile.pairings.updateCode': {
    zh: '用新配对码更新此机器',
    en: 'Pair again with a new code',
  },
  'mobile.pairings.updateHint': {
    zh: '输入新配对码后会刷新这条记录的令牌，不会新增一台机器。',
    en: "A new code refreshes this record's token; no new machine is added.",
  },
  'mobile.pairings.delete': {
    zh: '删除这台机器',
    en: 'Delete this machine',
  },
  'mobile.pairings.deleteTitle': {
    zh: '删除这条配对记录？',
    en: 'Delete this pairing?',
  },
  'mobile.pairings.deleteMessage': {
    zh: '「{name}」将从通讯录中移除，之后需要重新配对才能连接。',
    en: '“{name}” will be removed from the address book. You will need to pair again to connect.',
  },
  'mobile.pairings.deleteConfirm': {
    zh: '删除',
    en: 'Delete',
  },
  'mobile.pairings.expiredTitle': {
    zh: '配对已过期',
    en: 'Pairing expired',
  },
  'mobile.pairings.expiredMessage': {
    zh: '{name} 的重连令牌已过期，需要新的配对码。',
    en: 'The reconnect token for {name} has expired. A new pairing code is required.',
  },
  'mobile.pairings.enterCode': {
    zh: '输入配对码',
    en: 'Enter pairing code',
  },
  // T961 — the relay refused this row's token (revoked / machine re-paired).
  // The row stays in the address book: its (possibly renamed) name is the only
  // reminder of *which* machine now needs a code from the user.
  'mobile.pairings.revokedChip': {
    zh: '需要新码',
    en: 'Needs code',
  },
  'mobile.pairings.revokedHint': {
    zh: '重连凭据已失效，需要新的配对码',
    en: 'Reconnect credential refused — a new code is needed',
  },
  'mobile.pairings.revokedTitle': {
    zh: '这台机器需要新的配对码',
    en: 'This machine needs a new pairing code',
  },
  'mobile.pairings.revokedMessage': {
    zh: '{name} 的重连凭据已失效（令牌过期或被吊销，或这台机器重新配对过）。请在这台机器上运行 `nini pair` 取一个新码，再用下面的配对码连回来。',
    en: 'The reconnect credential for {name} no longer works (the token expired or was revoked, or the machine was paired again). Run `nini pair` on that machine for a new code, then connect with it below.',
  },
  // T953 — a connect that succeeds but cannot be remembered is not an error,
  // but it is not nothing either: a one-use code cannot be typed again, so the
  // address-book row is the only way back to this machine.
  'mobile.pairings.notRememberedTitle': {
    zh: '已连接，但没能记住这台机器',
    en: 'Connected, but this machine was not saved',
  },
  'mobile.pairings.notRememberedBody': {
    zh: '{name} 已连接，但没能写入地址簿。这张配对码只能用一次，下次连接请在这台机器上重新生成配对码。',
    en: '{name} is connected, but it could not be added to your address book. That code can only be used once, so generate a new one on this machine next time.',
  },
  'mobile.pairings.updating': {
    zh: '正在更新：{name}',
    en: 'Updating: {name}',
  },
  'mobile.pairings.cancelUpdate': {
    zh: '取消更新',
    en: 'Cancel update',
  },
  'mobile.pairings.manualTitle': {
    zh: '临时用配对码连接',
    en: 'Connect with a pairing code',
  },
  'mobile.pairings.manualHint': {
    zh: '首次连接，或为已过期的记录换一个新配对码。',
    en: 'Use this for a first connection, or to refresh an expired record with a new code.',
  },
  // S2b — confirm which machine a pairing code opens, before connecting.
  // A code is full access to that workspace (ADR-0002 §4), so this screen exists
  // to show *which* machine and *which* directory before anything is granted.
  'mobile.confirm.title': {
    zh: '连接这台机器？',
    en: 'Connect to this machine?',
  },
  'mobile.confirm.scope': {
    zh: '工作区 {path}',
    en: 'Workspace {path}',
  },
  'mobile.confirm.machineId': {
    zh: '机器标识 {id}',
    en: 'Machine ID {id}',
  },
  'mobile.confirm.grant': {
    zh: '配对码等于这台机器的完全访问权：可以读写它的文件、在它上面运行命令。确认是你自己的机器再继续。',
    en: 'A pairing code is full access to this machine: it can read and write its files and run commands on it. Continue only if this machine is yours.',
  },
  'mobile.confirm.known': {
    zh: '这是你已经配过的机器。',
    en: 'You have paired with this machine before.',
  },
  'mobile.confirm.connect': {
    zh: '连接',
    en: 'Connect',
  },
  'mobile.confirm.back': {
    zh: '返回修改',
    en: 'Back',
  },
  'mobile.confirm.probing': {
    zh: '正在确认是哪台机器…',
    en: 'Checking which machine this is…',
  },
  'mobile.confirm.unknown': {
    zh: '这台机器的版本较旧，无法显示机器标识。',
    en: 'This machine runs an older version and cannot report its identity.',
  },
  'mobile.confirm.badCode': {
    zh: '配对码无效或已过期。在电脑上按回车换一个新码。',
    en: 'That code is invalid or expired. Press enter on the computer for a new one.',
  },
  'mobile.confirm.relayOffline': {
    zh: '连不上中继，无法确认这台机器。稍后再试。',
    en: 'The relay is unreachable, so this machine cannot be confirmed. Try again later.',
  },
  'mobile.confirm.failed': {
    zh: '无法确认这台机器：{message}',
    en: 'Could not confirm this machine: {message}',
  },
  // The code stopped working between the confirm probe and the real dial. Most
  // often a one-use code (legacy /v1/pairing) spent by the probe itself, hence
  // "generate a new one"; an expired code lands here too, so the wording covers
  // both instead of guessing.
  'mobile.confirm.codeBurned': {
    zh: '这台机器已经确认过了，但配对码在连接时失效了——它可能是一码一用（刚才的确认已经用掉），也可能刚好过期。在电脑上重新生成一个码，填到下方表单再连即可。',
    en: 'This machine was confirmed, but the code stopped working when connecting — it may be a single-use code (the confirmation step spent it) or it expired. Generate a new code on the computer, enter it in the form below and connect again.',
  },
  // T962 — a transient failure on the confirm dial (network / relay drop). The
  // probe's client token is still valid and the code is already spent, so the
  // right action is "tap connect again", not "ask for a new code".
  'mobile.confirm.retryable': {
    zh: '这台机器已确认，配对码也已用过，不会再次消耗：刚才只是连接失败（{message}）。直接再点一次「连接」重试即可。',
    en: 'This machine is confirmed and the code is already spent — retrying will not use it again: the connection just failed ({message}). Tap Connect once more to retry.',
  },
  // T826 — 一键配对：B 端扫码。三个承诺写在文案里：
  //   ①扫到的是「这台机器」而不是一段任意链接（v=1 校验）；
  //   ②扫完直接连，不做确认探测（码是一码一用，探测会把它用掉）；
  //   ③相机被拒绝也还能手输。
  'mobile.scan.entry': { zh: '扫码配对', en: 'Scan a code' },
  'mobile.scan.hint': {
    zh: '把另一台手机上的配对二维码对准取景框',
    en: 'Point the pairing QR code on the other phone at the frame',
  },
  'mobile.scan.starting': { zh: '正在启动相机…', en: 'Starting the camera…' },
  'mobile.scan.deniedTitle': { zh: '无法使用相机', en: 'Camera unavailable' },
  'mobile.scan.deniedBody': {
    zh: '相机权限被拒绝，无法扫码。你可以在系统设置里打开相机权限，或者直接输入配对码。',
    en: 'Camera access is denied, so scanning is unavailable. You can allow the camera in system settings, or type the pairing code instead.',
  },
  'mobile.scan.grant': { zh: '允许使用相机', en: 'Allow camera' },
  'mobile.scan.typeInstead': { zh: '改为手动输入配对码', en: 'Type the code instead' },
  // T940 — 一码一用的码手输也能连上：确认探测消耗它 *之后* 用同一次路由拿到的重连
  // 令牌拨号（`pairings/manual-entry.ts`），所以文案不再劝用户「别手输」，只说明
  // 这张码连一次就失效，免得用户把它抄给别人。
  'mobile.scan.manualNote': {
    zh: '这张码来自扫码配对，是一次性的：手输同样能连上，连上之后它就失效了。',
    en: 'The code from a QR pairing is single-use: typing it connects too, and it stops working once you have connected.',
  },
  'mobile.scan.connecting': {
    zh: '正在连接 {machine}…',
    en: 'Connecting to {machine}…',
  },
  'mobile.scan.notUsable': { zh: '这张码不能用', en: 'This code cannot be used' },
  'mobile.scan.notPair': {
    zh: '这不是 Nini 的配对二维码。',
    en: 'That is not a Nini pairing code.',
  },
  'mobile.scan.unsupportedVersion': {
    zh: '这张二维码来自更新的版本（v{version}），当前 App 不支持。请先升级 App。',
    en: 'This code comes from a newer version (v{version}), which this app does not support. Update the app first.',
  },
  'mobile.scan.missingRelay': {
    zh: '二维码里没有中继地址。在电脑上重新生成一张。',
    en: 'The code carries no relay address. Create a new one on the computer.',
  },
  'mobile.scan.badRelay': {
    zh: '二维码里的中继地址不合法。在电脑上重新生成一张。',
    en: 'The relay address in the code is not valid. Create a new one on the computer.',
  },
  'mobile.scan.missingCode': {
    zh: '二维码里没有配对码。在电脑上重新生成一张。',
    en: 'The code carries no pairing code. Create a new one on the computer.',
  },
  'mobile.scan.badCode': {
    zh: '二维码里的配对码格式不对（可能是旧的 6 位码或已损坏）。改为手动输入试试。',
    en: 'The pairing code inside is malformed (it may be an old 6-digit code or damaged). Try typing it instead.',
  },
  'mobile.scan.missingMachine': {
    zh: '二维码里没有机器标识。在电脑上重新生成一张。',
    en: 'The code carries no machine id. Create a new one on the computer.',
  },
  // T826 — 访客区空态：主机还没给这个访客开会话区，App 不能替他建一个。
  'mobile.visitor.empty.title': {
    zh: '主机还没给你开会话区',
    en: 'The host has not opened a conversation yet',
  },
  'mobile.visitor.empty.body': {
    zh: '这台机器的「访客区」还没有会话。请让主机在电脑上打开访客区（或在里面新建一个会话），然后下拉刷新。',
    en: 'This machine’s visitor area has no conversation yet. Ask the host to open it (or create one there) on the computer, then pull to refresh.',
  },
  'mobile.visitor.echoHint': {
    zh: '这条会话使用回声引擎：消息会保存下来，但不会有模型回复。需要主机在这台机器上开启模型回复。',
    en: 'This conversation uses the echo engine: messages are stored, but no model replies. The host needs to enable model replies on this machine.',
  },
  'mobile.visitor.echoSent': {
    zh: '消息已送出，主机需要开启模型回复。',
    en: 'Message sent. The host needs to enable model replies.',
  },
  'mobile.addressbook.title': {
    zh: '已配对的机器',
    en: 'Paired machines',
  },
  'mobile.addressbook.switchTitle': {
    zh: '切换到这台机器？',
    en: 'Switch to this machine?',
  },
  'mobile.addressbook.switchMessage': {
    zh: '会先断开当前连接，再用「{name}」记录的配对码与令牌重新连接。',
    en: 'This disconnects the current machine and reconnects with the saved code and token for “{name}”.',
  },
  'mobile.addressbook.switchRunning': {
    zh: '当前回合会被中断。',
    en: 'The current turn will be interrupted.',
  },
  'mobile.addressbook.switchConfirm': {
    zh: '切换',
    en: 'Switch',
  },
  'mobile.addressbook.switchFailed': {
    zh: '切换失败',
    en: 'Switching failed',
  },
  'mobile.addressbook.expiredHint': {
    zh: '配对已过期，无法直接切换；请输入新的配对码更新这台机器。',
    en: 'This pairing has expired. Enter a new code to refresh this machine instead of switching.',
  },
  // T972 — one-tap cleanup of revoked rows (only `tokenRevokedAt` rows; an
  // expired row with a still-usable credential is kept).
  'mobile.addressbook.clearRevoked': {
    zh: '清理 {n} 条失效记录',
    en: 'Clear {n} invalid pairs',
  },
  'mobile.addressbook.clearRevokedTitle': {
    zh: '清理失效的配对记录？',
    en: 'Clear invalid pairings?',
  },
  'mobile.addressbook.clearRevokedMessage': {
    zh: '会删除 {n} 条重连凭据已失效的记录（仅过期但凭据仍可用的记录不会删除）。删除后需要重新配对才能连接这些机器。',
    en: 'This removes {n} records whose reconnect credential was refused (expired records with a still-usable credential are kept). You will need to pair again to reach those machines.',
  },
  'mobile.addressbook.clearRevokedConfirm': {
    zh: '清理',
    en: 'Clear',
  },
  'mobile.addressbook.clearRevokedDone': {
    zh: '已清理 {n} 条失效记录',
    en: 'Cleared {n} invalid pairs',
  },
  'mobile.topbar.machine.relay': {
    zh: '中继 · {machine}',
    en: 'Relay · {machine}',
  },
  'mobile.topbar.machine.relayPrefix': {
    zh: '中继 · ',
    en: 'Relay · ',
  },
  'mobile.topbar.machine.direct': {
    zh: '直连',
    en: 'Direct',
  },
  'mobile.topbar.machine.unknown': {
    zh: '未知机器',
    en: 'Unknown machine',
  },
  'mobile.topbar.machine.aria': {
    zh: '当前机器 {label}，打开通讯录',
    en: 'Current machine {label}, open address book',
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
    zh: 'relay 地址需以 wss:// 或 https:// 开头（默认 relay.flygpt.cc）',
    en: 'The relay URL must start with wss:// or https:// (default relay.flygpt.cc)',
  },
  'mobile.codeInvalid': {
    zh: '配对码是 10 位（形如 XXXXX-XXXXX，nini pair 输出）',
    en: 'Codes are 10 characters (like XXXXX-XXXXX, printed by nini pair)',
  },
  'mobile.sessions.new': {
    zh: '+ 新建',
    en: '+ New',
  },
  // T818 — the one new-session sheet (agent · model · project · 开始).
  'mobile.newSession.title': {
    zh: '新建会话',
    en: 'New session',
  },
  'mobile.newSession.subtitle': {
    zh: '选择引擎与模型',
    en: 'Choose the engine and model',
  },
  'mobile.newSession.close': {
    zh: '关闭新建会话',
    en: 'Close new session',
  },
  'mobile.newSession.agent': {
    zh: 'Agent',
    en: 'Agent',
  },
  'mobile.newSession.primary': {
    zh: 'Nini 主引擎',
    en: 'Nini primary engine',
  },
  'mobile.newSession.primaryHint': {
    zh: '内置引擎，可使用模型选择器',
    en: 'Built-in engine; the model picker stays available',
  },
  'mobile.newSession.model': {
    zh: '模型',
    en: 'Model',
  },
  'mobile.newSession.modelAria': {
    zh: '模型：{model}',
    en: 'Model: {model}',
  },
  'mobile.newSession.modelChange': {
    zh: '更改',
    en: 'Change',
  },
  'mobile.newSession.modelManaged': {
    zh: '模型由该 agent 自己管理',
    en: 'This agent manages its own model',
  },
  'mobile.newSession.project': {
    zh: '项目',
    en: 'Project',
  },
  'mobile.newSession.create': {
    zh: '开始',
    en: 'Start',
  },
  'mobile.newSession.createBlocked': {
    zh: '访客默认不能新建会话，请主机在访客权限里开启',
    en: 'Guests cannot start sessions by default. Ask the host to enable it for your pairing code.',
  },
  'mobile.newSession.offline': {
    zh: '连接后才能新建会话',
    en: 'Connect before starting a session',
  },
  // T842 — `/api/info.effective.source`（host / code / user / default）诊断文案。
  'mobile.policy.source.host': {
    zh: '权限来源：主机（不受访客策略限制）',
    en: 'Permissions: host (not restricted by guest policy)',
  },
  'mobile.policy.source.code': {
    zh: '权限来源：此配对码的单独授权',
    en: 'Permissions: set for this pairing code',
  },
  'mobile.policy.source.user': {
    zh: '权限来源：用户模板',
    en: 'Permissions: set by the user template',
  },
  'mobile.policy.source.default': {
    zh: '权限来源：访客默认权限',
    en: 'Permissions: default guest permissions',
  },
  /* 收藏（契约 §38）：回合快照，跨同一台 daemon 的客户端共享。 */
  'mobile.favorites.title': {
    zh: '收藏的回合',
    en: 'Saved turns',
  },
  'mobile.favorites.aria': {
    zh: '收藏（{count} 条）',
    en: 'Saved ({count})',
  },
  'mobile.favorites.count': {
    zh: '{n} / {max}',
    en: '{n} / {max}',
  },
  'mobile.favorites.empty': {
    zh: '还没有收藏。消息右上角的 ☆ 可以收藏，★ 可以取消。',
    en: 'Nothing saved yet — the ☆ on a message saves it, ★ removes it.',
  },
  'mobile.favorites.loading': {
    zh: '读取收藏…',
    en: 'Loading saved turns…',
  },
  'mobile.favorites.star': {
    zh: '收藏这条消息',
    en: 'Save this message',
  },
  'mobile.favorites.unstar': {
    zh: '取消收藏',
    en: 'Remove from saved',
  },
  'mobile.favorites.jump': {
    zh: '打开会话',
    en: 'Open conversation',
  },
  'mobile.favorites.jumpAria': {
    zh: '打开会话：{title}',
    en: 'Open conversation: {title}',
  },
  'mobile.favorites.sessionGone': {
    zh: '这条收藏对应的会话已删除',
    en: 'The conversation for this favorite was deleted',
  },
  'mobile.favorites.messageGone': {
    zh: '在会话里没有找到这条消息（可能已被压缩或删除）',
    en: 'This message is no longer in the conversation (compacted or deleted)',
  },
  'mobile.favorites.remove': {
    zh: '删除',
    en: 'Delete',
  },
  'mobile.favorites.removeAria': {
    zh: '删除这条收藏',
    en: 'Delete this saved turn',
  },
  'mobile.favorites.clear': {
    zh: '清空',
    en: 'Clear all',
  },
  'mobile.favorites.clearTitle': {
    zh: '清空收藏？',
    en: 'Clear saved turns?',
  },
  'mobile.favorites.clearBody': {
    zh: '会删除全部 {n} 条收藏，且无法撤销。',
    en: 'This deletes all {n} saved turns and cannot be undone.',
  },
  'mobile.favorites.clearBodyOne': {
    zh: '会删除这条收藏，且无法撤销。',
    en: 'This deletes this saved turn and cannot be undone.',
  },
  'mobile.favorites.clearConfirm': {
    zh: '清空',
    en: 'Clear',
  },
  'mobile.favorites.copy': {
    zh: '复制 Markdown',
    en: 'Copy Markdown',
  },
  'mobile.favorites.added': {
    zh: '已收藏',
    en: 'Turn saved',
  },
  'mobile.favorites.removed': {
    zh: '已取消收藏',
    en: 'Removed from saved',
  },
  'mobile.favorites.untitled': {
    zh: '未命名会话',
    en: 'Untitled conversation',
  },
  'mobile.favorites.unknownModel': {
    zh: '未知模型',
    en: 'Unknown model',
  },
  'mobile.favorites.unavailable': {
    zh: '当前服务不支持收藏（需要更新 daemon）',
    en: 'This service does not support favorites (update the daemon)',
  },
  'mobile.favorites.limitHint': {
    zh: '已到 {max} 条上限；再收藏会移除最早的一条。',
    en: 'At the {max} limit — the next save drops the oldest one.',
  },
  'mobile.favorites.error.offline': {
    zh: '未连接，收藏没有保存',
    en: 'Not connected — the favorite was not saved',
  },
  'mobile.favorites.error.offlineWrite': {
    zh: '未连接，改动没有保存',
    en: 'Not connected — the change was not saved',
  },
  'mobile.favorites.error.unsupported': {
    zh: '当前服务不支持收藏',
    en: 'This service does not support favorites',
  },
  'mobile.favorites.error.tooLarge': {
    zh: '这条消息太长，服务端最多保存 64 KiB',
    en: 'This message is too large — the service caps a favorite at 64 KiB',
  },
  'mobile.favorites.error.invalid': {
    zh: '这条消息没有可收藏的正文',
    en: 'This message has no text to save',
  },
  'mobile.favorites.error.unauthorized': {
    zh: '没有权限访问收藏（token 可能已失效）',
    en: 'Not allowed to read favorites (the token may have expired)',
  },
  'mobile.favorites.error.failed': {
    zh: '收藏请求失败，请再试一次',
    en: 'The favorites request failed — try again',
  },
  /* Design: 项目 → 会话. The filter only exists when `projects.list` is on. */
  'mobile.projects.filter.all': {
    zh: '全部项目',
    en: 'All projects',
  },
  'mobile.projects.sheetTitle': {
    zh: '筛选会话',
    en: 'Filter sessions',
  },
  /* Agent filter — the same sheet as the project one (ADR-0006). */
  'mobile.projects.filter.label': {
    zh: '项目',
    en: 'Project',
  },
  'mobile.agents.filter.all': {
    zh: '所有 agent',
    en: 'All agents',
  },
  'mobile.agents.filter.core': {
    zh: '主引擎',
    en: 'Primary',
  },
  'mobile.agents.filter.label': {
    zh: 'Agent',
    en: 'Agent',
  },
  'mobile.agents.filter.rowAria': {
    zh: '{name} 的会话',
    en: 'Sessions of {name}',
  },
  'mobile.projects.sheetClose': {
    zh: '关闭项目筛选',
    en: 'Close the project filter',
  },
  'mobile.projects.rowAria': {
    zh: '{name}，{count} 个会话',
    en: '{name}, {count} sessions',
  },
  'mobile.projects.count': {
    zh: '{count} 个会话',
    en: '{count} sessions',
  },
  'mobile.projects.chipAria': {
    zh: '项目筛选：{name}',
    en: 'Project filter: {name}',
  },
  /* T749: an agent whose sessions are not archived per project (OpenCode). */
  'mobile.projects.notScopedHint': {
    zh: '该 agent 的会话不按项目归档，列表里显示的就是它的全部会话；切回主引擎后仍会按原来的项目筛选',
    en: "This agent's sessions are not archived by project, so the list shows all of them. Switching back to the primary engine restores your project filter",
  },
  /* The picker groups 有会话 first; empty projects fold behind 无会话 (N). */
  'mobile.projects.group.withSessions': {
    zh: '有会话',
    en: 'With sessions',
  },
  'mobile.projects.group.empty': {
    zh: '无会话 ({count})',
    en: 'No sessions ({count})',
  },
  'mobile.projects.group.expandAria': {
    zh: '展开无会话项目（{count} 个）',
    en: 'Show projects without sessions ({count})',
  },
  'mobile.projects.group.collapseAria': {
    zh: '收起无会话项目',
    en: 'Hide projects without sessions',
  },
  'mobile.projects.gone': {
    zh: '项目「{name}」已不存在，已回到全部项目',
    en: '“{name}” no longer exists — showing all projects',
  },
  // T999 — the saved pick was gone and the current catalogue did not have its
  // name (it only knows the id). Say it was a stale saved pick, not the one the
  // user just tapped, and show the id so it can be matched on the computer.
  'mobile.projects.goneUnknown': {
    zh: '已移除一个不在当前项目目录里的项目（id: {id}），已回到全部项目。它可能已被删除，或属于另一台机器。',
    en: 'Removed a saved project that is no longer in this machine’s project list (id: {id}) — showing all projects. It may have been deleted or belongs to another machine.',
  },
  /* New session filed under the picked project (contract §3.1). */
  'mobile.projects.create.outsideProject': {
    zh: '新会话的目录不在该项目内，未创建会话',
    en: "The new session's directory is outside that project — nothing was created",
  },
  'mobile.projects.create.projectGone': {
    zh: '项目不存在（可能已被删除），未创建会话',
    en: 'That project no longer exists — no session was created',
  },
  'mobile.projects.create.fallback': {
    zh: '该服务不支持把会话归档到项目，已在默认项目下新建',
    en: "This service can't file sessions under a project — created it in the default project",
  },
  'mobile.projects.create.failed': {
    zh: '新建会话失败',
    en: 'Could not create a session',
  },
  'mobile.projects.add.entry': {
    zh: '＋ 新建项目…',
    en: '+ New project…',
  },
  'mobile.projects.add.title': {
    zh: '新建项目',
    en: 'New project',
  },
  'mobile.projects.add.pathLabel': {
    zh: '项目目录',
    en: 'Project directory',
  },
  'mobile.projects.add.pathPlaceholder': {
    zh: '/Users/me/code/foo',
    en: '/Users/me/code/foo',
  },
  'mobile.projects.add.hint': {
    zh: '必须是运行 daemon 的机器上已存在的目录',
    en: 'Must be an existing directory on the machine running the daemon',
  },
  'mobile.projects.add.submit': {
    zh: '添加项目',
    en: 'Add project',
  },
  'mobile.projects.add.submitting': {
    zh: '正在添加…',
    en: 'Adding…',
  },
  'mobile.projects.add.required': {
    zh: '请输入项目目录',
    en: 'Enter a project directory',
  },
  'mobile.projects.add.done': {
    zh: '已添加项目 {name}',
    en: 'Added project {name}',
  },
  'mobile.projects.add.localOnly': {
    zh: '远程连接不能添加项目，请在运行 daemon 的机器上操作',
    en: 'A remote connection cannot add a project — do it on the machine running the daemon',
  },
  'mobile.projects.add.unsupported': {
    zh: '这个 daemon 不支持登记项目，请升级到新版本',
    en: "This daemon can't register projects — update it to a newer version",
  },
  'mobile.projects.add.failed': {
    zh: '添加项目失败，请稍后重试',
    en: 'Could not add the project — try again',
  },
  /* Composer context strip: 项目 · 路径 | agent | 模型. */
  'mobile.context.barAria': {
    zh: '会话上下文：项目、agent、模型',
    en: 'Session context: project, agent, model',
  },
  'mobile.context.projectAria': {
    zh: '项目与路径：{label}，点击选择项目',
    en: 'Project and path: {label}. Choose a project',
  },
  'mobile.context.project.unbound': {
    zh: '未绑定项目',
    en: 'No project',
  },
  'mobile.context.agentAria': {
    zh: 'agent：{name}，点击切换 agent',
    en: 'Agent: {name}. Tap to switch agent',
  },
  'mobile.context.agent.none': {
    zh: 'agent',
    en: 'agent',
  },
  'mobile.context.agent.primary': {
    zh: 'Nini 主引擎',
    en: 'Nini primary engine',
  },
  'mobile.context.agent.title': {
    zh: 'agent 已绑定',
    en: 'Agent is fixed',
  },
  'mobile.context.agent.body': {
    zh: 'agent 在创建会话时确定，如需换 agent 请新建会话',
    en: 'The agent is chosen when a session is created. Start a new session to use a different agent.',
  },
  // T1091 — agent rebind (`PATCH /api/sessions/{id} {agent}`): 501 and 422 are
  // two different situations, never one generic “failed” line.
  'mobile.context.agent.switchTitle': {
    zh: '切换 agent',
    en: 'Switch agent',
  },
  'mobile.context.agent.switching': {
    zh: '正在切换…',
    en: 'Switching…',
  },
  'mobile.context.agent.switched': {
    zh: '已切换到 {agent}',
    en: 'Switched to {agent}',
  },
  'mobile.context.agent.unsupported.title': {
    zh: '此环境不支持切换 agent',
    en: 'This environment cannot switch agents',
  },
  'mobile.context.agent.unsupported.body': {
    zh: '当前 daemon 没有改绑会话 agent 的能力，没有可重试的操作；如需其它 agent 请新建会话。',
    en: 'This daemon has no hook to rebind a session’s agent, so retrying cannot help — start a new session to use a different agent.',
  },
  'mobile.context.agent.notAvailable.title': {
    zh: '该 agent 在此环境不可用',
    en: 'That agent is not available here',
  },
  'mobile.context.agent.notAvailable.body': {
    zh: '它被目录列出，但没有能服务会话的存储。请换一个可用的 agent：',
    en: 'It is listed by this daemon but cannot serve sessions here. Pick another available agent:',
  },
  'mobile.context.agent.failed': {
    zh: '切换 agent 失败：{message}',
    en: 'Could not switch agent: {message}',
  },
  'mobile.context.modelAria': {
    zh: '模型：{model}',
    en: 'Model: {model}',
  },
  'mobile.context.model.none': {
    zh: '未选模型',
    en: 'No model',
  },
  'mobile.context.model.agentManaged': {
    zh: '模型由该 agent 自己管理，不能在这里更改',
    en: 'This agent manages its own model; it cannot be changed here',
  },
  'mobile.context.model.daemonReadonly': {
    zh: '该服务不支持切换模型',
    en: 'This daemon does not support switching models',
  },
  'mobile.context.move.title': {
    zh: '移动会话',
    en: 'Move session',
  },
  'mobile.context.move.message': {
    zh: '把这条会话移动到「{project}」？后续回合将从该目录运行。',
    en: 'Move this session to “{project}”? Later turns will run from that directory.',
  },
  'mobile.context.move.registerMessage': {
    zh: '该目录还不是可写项目根。确认后会先登记它，再把会话移过去。',
    en: 'That directory is not a writable project root yet. If you continue, it is registered first, then the session moves there.',
  },
  'mobile.context.move.registeredButMoveFailed': {
    zh: '已登记为项目根，但会话移动失败：{message}',
    en: 'Registered it as a project root, but the session could not move: {message}',
  },
  'mobile.context.move.confirm': {
    zh: '移动',
    en: 'Move',
  },
  'mobile.context.move.done': {
    zh: '已移动到「{project}」',
    en: 'Moved to “{project}”',
  },
  'mobile.context.move.rootNotAllowed': {
    zh: '目标目录不在服务允许的范围内，请先在服务端添加该项目目录',
    en: 'The target directory is not allowed by the service. Add it as a workspace first.',
  },
  'mobile.context.move.notFound': {
    zh: '会话已不存在，无法移动',
    en: 'This session no longer exists.',
  },
  'mobile.context.move.unsupported': {
    zh: '当前服务不支持移动会话，请升级服务',
    en: 'This service cannot move sessions yet. Upgrade it first.',
  },
  'mobile.context.move.invalid': {
    zh: '目标项目目录不可用，无法移动',
    en: 'The target project directory is unavailable.',
  },
  'mobile.context.move.failed': {
    zh: '移动会话失败，请重试',
    en: 'Could not move the session. Try again.',
  },
  'sessions.group.pinned': {
    zh: '置顶',
    en: 'Pinned',
  },
  'sessions.group.today': {
    zh: '今天',
    en: 'Today',
  },
  'sessions.group.yesterday': {
    zh: '昨天',
    en: 'Yesterday',
  },
  'sessions.group.unknown': {
    zh: '未知日期',
    en: 'Unknown date',
  },
  'sessions.pin.badge': {
    zh: '置顶',
    en: 'Pinned',
  },
  'sessions.pin.aria': {
    zh: '已置顶：{title}',
    en: 'Pinned: {title}',
  },
  'subagents.badge': {
    zh: '↳ {count} 个子代理',
    en: '↳ {count} subagents',
  },
  'subagents.badge.one': {
    zh: '↳ 1 个子代理',
    en: '↳ 1 subagent',
  },
  'subagents.badge.running': {
    zh: '↳ {count} 个子代理 · {running} 运行中',
    en: '↳ {count} subagents · {running} running',
  },
  'subagents.badge.aria': {
    zh: '{count} 个子代理，展开或收起列表',
    en: '{count} subagents — expand or collapse',
  },
  'subagents.badge.ariaRunning': {
    zh: '{count} 个子代理，{running} 个运行中，展开或收起列表',
    en: '{count} subagents, {running} running — expand or collapse',
  },
  'subagents.pinnedChild': {
    zh: '↳ {label}',
    en: '↳ {label}',
  },
  'subagents.pinnedChildFallback': {
    zh: '↳ 子代理',
    en: '↳ subagent',
  },
  'subagents.viewAll': {
    zh: '查看全部 {count} 个…',
    en: 'View all {count}…',
  },
  'subagents.inlineAria': {
    zh: '「{title}」的子代理',
    en: 'Subagents of “{title}”',
  },
  'subagents.sheetTitle': {
    zh: '「{title}」的子代理',
    en: 'Subagents of “{title}”',
  },
  'subagents.sheetHint': {
    zh: '子代理只读：不能在这里启动、停止或继续对话。',
    en: 'Subagents are read-only: nothing here can start, stop or reply.',
  },
  'subagents.loading': {
    zh: '正在读取子代理…',
    en: 'Loading subagents…',
  },
  'subagents.loadFailed': {
    zh: '读取子代理失败',
    en: "Couldn't load the subagents",
  },
  'subagents.empty': {
    zh: '这个会话没有子代理。',
    en: 'This session has no subagents.',
  },
  'subagents.close': {
    zh: '关闭',
    en: 'Close',
  },
  'subagents.back': {
    zh: '返回',
    en: 'Back',
  },
  'subagents.readOnly': {
    zh: '只读',
    en: 'Read-only',
  },
  'subagents.parent': {
    zh: '父会话',
    en: 'Parent',
  },
  'subagents.transcriptEmpty': {
    zh: '这个子代理还没有输出。',
    en: 'This subagent has not produced any output yet.',
  },
  'subagents.transcriptFailed': {
    zh: '读取这个子代理的记录失败。',
    en: 'Could not load this subagent’s transcript.',
  },
  'subagents.meta': {
    zh: '{status} · {span} · {tools} 次工具',
    en: '{status} · {span} · {tools} tool calls',
  },
  'subagents.metaNoSpan': {
    zh: '{status} · {tools} 次工具',
    en: '{status} · {tools} tool calls',
  },
  'subagents.status.running': {
    zh: '运行中',
    en: 'Running',
  },
  'subagents.status.idle': {
    zh: '空闲',
    en: 'Idle',
  },
  'subagents.status.done': {
    zh: '已完成',
    en: 'Done',
  },
  'subagents.status.error': {
    zh: '失败',
    en: 'Failed',
  },
  'subagents.status.queued': {
    zh: '排队中',
    en: 'Queued',
  },
  'subagents.status.unknown': {
    zh: '未知',
    en: 'Unknown',
  },
  // 「进行中」收纳入口：头部图标 + 底部面板 + 子代理只读弹窗（2026-12-07）。
  'running.pill.aria': {
    zh: '未结束：{subagents} 个子代理、{jobs} 个后台任务',
    en: 'Unfinished: {subagents} subagents, {jobs} background jobs',
  },
  'running.pill.ariaTurn': {
    zh: '回合进行中，打开列表',
    en: 'Turn running — open the list',
  },
  'running.pill.ariaRunning': {
    zh: '回合进行中，{subagents} 个子代理、{jobs} 个后台任务，打开列表',
    en: 'Turn running, {subagents} subagents, {jobs} background jobs — open the list',
  },
  'running.turn.active': {
    zh: '当前回合正在运行',
    en: 'The current turn is running',
  },
  'running.panel.title': {
    zh: '进行中',
    en: 'Still running',
  },
  'running.panel.hint': {
    zh: '只列未结束的子代理与后台任务，可以在这里结束。',
    en: 'Only unfinished subagents and background jobs — end them here.',
  },
  'running.panel.subagents': {
    zh: '子代理 ({count})',
    en: 'Subagents ({count})',
  },
  'running.panel.jobs': {
    zh: '后台任务 ({count})',
    en: 'Background jobs ({count})',
  },
  'running.elapsed': {
    zh: '已运行 {span}',
    en: 'Running {span}',
  },
  'running.end': {
    zh: '结束',
    en: 'End',
  },
  'running.ending': {
    zh: '结束中…',
    en: 'Ending…',
  },
  'running.confirm.title': {
    zh: '结束这个子代理？',
    en: 'End this subagent?',
  },
  'running.confirm.message': {
    zh: '「{label}」正在进行的回合会被中止，已经写下的内容保留。',
    en: 'The running turn of “{label}” will be aborted; what it already wrote stays.',
  },
  'running.confirm.ok': {
    zh: '结束',
    en: 'End',
  },
  'running.empty': {
    zh: '当前没有未结束的任务',
    en: 'Nothing is running right now',
  },
  'running.loading': {
    zh: '正在加载进行中的任务…',
    en: 'Loading running work…',
  },
  'running.loadFailed': {
    zh: '加载进行中的任务失败',
    en: "Couldn't load the running work",
  },
  'running.endFailed': {
    zh: '结束失败：{message}',
    en: 'Could not end it: {message}',
  },
  'running.close': {
    zh: '关闭',
    en: 'Close',
  },
  'running.child.title': {
    zh: '子代理 · {label}',
    en: 'Subagent · {label}',
  },
  'running.child.readOnly': {
    zh: '只读',
    en: 'Read-only',
  },
  'running.child.loading': {
    zh: '正在读取子代理记录…',
    en: "Loading this subagent's transcript…",
  },
  'running.child.tools': {
    zh: '{count} 次工具',
    en: '{count} tool calls',
  },
  'running.child.loadFailed': {
    zh: '读取这个子代理的记录失败。',
    en: "Couldn't load this subagent's transcript.",
  },
  'running.child.older': {
    zh: '加载更早',
    en: 'Load earlier',
  },
  'running.child.loadingOlder': {
    zh: '正在加载更早…',
    en: 'Loading earlier…',
  },
  'running.child.noOlder': {
    zh: '没有更早的消息了',
    en: 'No earlier messages',
  },
  'sessions.search.placeholder': {
    zh: '搜索会话',
    en: 'Search sessions',
  },
  'sessions.search.earlier': {
    zh: '更早的会话尚未加载，滚动到底部继续加载后再搜索。',
    en: 'Older sessions are not loaded yet — scroll to the bottom to load and search them.',
  },
  'sessions.search.empty': {
    zh: '没有匹配的会话',
    en: 'No matching sessions',
  },
  'sessions.search.emptyBody': {
    zh: '换个关键词，或滚动到底部加载更早的会话。',
    en: 'Try another keyword, or scroll to the bottom to load older sessions.',
  },
  'sessions.loadingMore': {
    zh: '正在加载更早的会话…',
    en: 'Loading older sessions…',
  },
  'sessions.loadingFirst': {
    zh: '正在加载会话…',
    en: 'Loading sessions…',
  },
  'sessions.moreHint': {
    zh: '继续下滑加载更早的会话',
    en: 'Scroll for older sessions',
  },
  'sessions.loadMoreFailed': {
    zh: '加载更多失败',
    en: "Couldn't load more",
  },
  'mobile.sessions.waiting.title': {
    zh: '等待连接',
    en: 'Waiting for connection',
  },
  'mobile.sessions.waiting.body': {
    zh: '连接就绪后会拉取会话列表，事件也会实时推送。',
    en: 'Once connected, the session list loads and events stream in live.',
  },
  // T1409 — 离线 + 选了项目筛选时，列表用本地库（无 project_id）seed：如实说明。
  'mobile.sessions.offlineProjectNotice': {
    zh: '离线：显示全部本地缓存会话，项目筛选未生效',
    en: 'Offline: showing all locally cached sessions — the project filter is not applied',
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
  'mobile.chat.relayHintShort': {
    zh: 'relay · 发送/停止/审批走 WS RPC',
    en: 'relay · send/stop/approve over WS RPC',
  },
  'mobile.composer.menu.commands': {
    zh: '命令',
    en: 'Commands',
  },
  'mobile.composer.menu.files': {
    zh: '文件',
    en: 'Files',
  },
  'mobile.composer.menu.filesHint': {
    zh: '继续输入以搜索工作区文件',
    en: 'Keep typing to search the workspace',
  },
  'mobile.composer.menu.searching': {
    zh: '搜索中…',
    en: 'Searching…',
  },
  'mobile.composer.menu.searchFailed': {
    zh: '文件搜索不可用（服务版本过旧或已断开）',
    en: 'File search unavailable (older service or disconnected)',
  },
  'mobile.composer.menu.noFiles': {
    zh: '没有匹配的文件',
    en: 'No matching files',
  },
  'mobile.composer.menu.unknown': {
    zh: '未知命令 {name}',
    en: 'Unknown command {name}',
  },
  'mobile.composer.menu.noCommands': {
    zh: '没有匹配的命令',
    en: 'No matching commands',
  },
  'mobile.composer.menu.captionFilter': {
    zh: '继续输入筛选',
    en: 'type to filter',
  },
  'mobile.composer.menu.dismiss': {
    zh: '关闭命令菜单',
    en: 'Dismiss the command menu',
  },
  'mobile.composer.menu.dirTag': {
    zh: '目录',
    en: 'dir',
  },
  'mobile.composer.menu.groupSkills': {
    zh: 'Skills',
    en: 'Skills',
  },
  'mobile.composer.skills.loading': {
    zh: '加载 Skills…',
    en: 'Loading skills…',
  },
  'mobile.composer.skills.unavailable': {
    zh: 'Skills 不可用（服务版本过旧或已断开）',
    en: 'Skills unavailable (older service or disconnected)',
  },
  'mobile.composer.skills.empty': {
    zh: '未安装 Skills',
    en: 'No skills installed',
  },
  'mobile.composer.skills.noMatch': {
    zh: '没有匹配的 Skills',
    en: 'No matching skills',
  },
  'mobile.composer.skills.noDescription': {
    zh: '无描述',
    en: 'No description',
  },
  'mobile.composer.skills.more': {
    zh: '还有 {n} 个 · 继续滚动',
    en: '{n} more · keep scrolling',
  },
  'mobile.composer.skills.total': {
    zh: '共 {n} 个',
    en: '{n} total',
  },
  'mobile.composer.help.body': {
    zh: '/new 新建会话 · /model 切换模型 · /stop 停止 · /compact 压缩上下文 · /files 文件 · /clear 清空 · @ 引用文件',
    en: '/new session · /model switch model · /stop stop · /compact compact context · /files · /clear · @ to reference a file',
  },
  'mobile.stop.stopped': {
    zh: '已停止当前回合；排队消息同时清空',
    en: 'Stopped the running turn; queued messages were cleared too',
  },
  'mobile.stop.noTurn': {
    zh: '没有正在进行的回合',
    en: 'No turn is running',
  },
  'mobile.compact.inProgress': {
    zh: '压缩中…',
    en: 'Compacting…',
  },
  'mobile.compact.done': {
    zh: '已压缩：折叠 {dropped} 条，摘要 {summary} 字',
    en: 'Compacted: folded {dropped} messages, {summary} chars of summary',
  },
  'mobile.compact.running': {
    zh: '回合进行中，先 /stop 再压缩',
    en: 'A turn is running — /stop it before compacting',
  },
  'mobile.compact.busy': {
    zh: '压缩未进行：回合进行中或另一个压缩还在跑，先 /stop 或稍后再试',
    en: 'Not compacted: a turn or another compaction is running — /stop first or retry shortly',
  },
  'mobile.compact.unsupported': {
    zh: '这个 daemon 不支持上下文压缩',
    en: 'This daemon does not support context compaction',
  },
  'mobile.compact.unsupportedAgent': {
    zh: '该会话的 agent 不支持上下文压缩（ACP 自己管理上下文）',
    en: "This session's agent does not support compaction (an ACP agent keeps its own context)",
  },
  'mobile.compact.nothing': {
    zh: '没有可压缩的内容（消息太少）',
    en: 'Nothing to compact yet (too few messages)',
  },
  'mobile.compact.invalid': {
    zh: '用法：/compact 或 /compact <保留条数 2-40>',
    en: 'Usage: /compact or /compact <keep 2-40>',
  },
  'mobile.compact.notConnected': {
    zh: '未连接服务，无法压缩',
    en: 'Not connected to the daemon — cannot compact',
  },
  'mobile.compact.failed': {
    zh: '压缩失败，请重试',
    en: 'Compaction failed — try again',
  },
  'mobile.composer.notice': {
    zh: '该命令请在 Web 或桌面端使用。',
    en: 'Use this command in the web or desktop console.',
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
    zh: '压缩上下文（折叠较早的消息）',
    en: 'Compact context (fold older messages)',
  },
  'cmd.files.desc': {
    zh: '打开文件面板',
    en: 'Open the file panel',
  },
  'cmd.terminal.desc': {
    zh: '终端（请在 Web/桌面端使用）',
    en: 'Terminal (web/desktop only)',
  },
  'cmd.mcp.desc': {
    zh: 'MCP 连接器（请在桌面端管理）',
    en: 'MCP connectors (desktop)',
  },
  'cmd.import.desc': {
    zh: '导入 opencode 历史（桌面端）',
    en: 'Import opencode history (desktop)',
  },
  'cmd.clear.desc': {
    zh: '清空输入框',
    en: 'Clear the draft',
  },
  'cmd.help.desc': {
    zh: '命令与快捷键',
    en: 'Commands and keys',
  },
  'mobile.chat.input': {
    zh: '问点什么…',
    en: 'Ask anything…',
  },
  // Composer frame (`docs/brand/COMPOSER.md`): the label row frames the
  // editable line, the hint mirrors keys the phone actually has.
  'mobile.composer.aria': {
    zh: '输入区',
    en: 'Composer',
  },
  // Only the running-turn hint survives: it is painted in the context row
  // (and only while a draft exists), never as a standing line under the input.
  // `hint.stop` covers a daemon without `prompt.steer`: a tap while a turn
  // runs aborts, so the copy must not promise a steer.
  'mobile.composer.hint.stop': {
    zh: '⏎ 停止',
    en: '⏎ stop',
  },
  'mobile.composer.input.label': {
    zh: '输入消息',
    en: 'Message input',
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
  /* T698 / ADR v2 §7.2：首帧收口文案（离线不出现重试，只有连接态提示）。 */
  'mobile.chat.firstFrame.stalled': {
    zh: '这段会话还没读到 · 重试',
    en: 'Not loaded yet · Retry',
  },
  'mobile.chat.firstFrame.failed': {
    zh: '加载失败 · 重试',
    en: 'Load failed · Retry',
  },
  'mobile.chat.assistant': {
    zh: 'Nini',
    en: 'Nini',
  },
  // T817 / contract §44: sender badge on shared transcripts (guest only).
  'mobile.chat.authorBadge': {
    zh: '{label} · 发送人',
    en: '{label} · Sender',
  },
  'mobile.chat.authorBy': {
    zh: '由 {label} 发送',
    en: 'Sent by {label}',
  },
  'mobile.chat.authorGuest': {
    zh: '访客',
    en: 'Guest',
  },
  'mobile.chat.authorUnknown': {
    zh: '未知',
    en: 'Unknown',
  },
  // ---- turn checkpoints (contract §34) ---------------------------------
  // The marker is one muted line under the message the checkpoint fired in;
  // the bar only appears when the turn ended at the continuation cap.
  'mobile.checkpoint.marker': {
    zh: '↳ 已自动继续 ×{count}',
    en: '↳ auto-continued ×{count}',
  },
  // Contract §34 (0.3.1): the bar names *which* budget ended the turn, and the
  // progress clause never says 「已自动继续 0 次」 (attempt 0 = a hard budget
  // stopped the turn before any auto-continue). The pieces compose exactly like
  // `nini_core.checkpoint_notice`, so the phone bar and the transcript notice
  // read the same sentence.
  'mobile.checkpoint.progress.plain': {
    zh: '本回合共 {steps} 步',
    en: 'This turn ran {steps} steps',
  },
  'mobile.checkpoint.progress.auto': {
    zh: '本回合已自动继续 {attempt} 次（共 {steps} 步）',
    en: 'This turn auto-continued {attempt} time(s) over {steps} steps',
  },
  'mobile.checkpoint.progress.autoNoSteps': {
    zh: '本回合已自动继续 {attempt} 次',
    en: 'This turn auto-continued {attempt} time(s)',
  },
  'mobile.checkpoint.limit': {
    zh: '{progress}，达到上限。发送「继续」可以接着做，或把任务拆小。',
    en: '{progress} and hit the limit. Send “continue” to keep going, or split the task.',
  },
  'mobile.checkpoint.limitBare': {
    zh: '达到上限。发送「继续」可以接着做，或把任务拆小。',
    en: 'Hit the limit. Send “continue” to keep going, or split the task.',
  },
  'mobile.checkpoint.limitTokens': {
    zh: '{progress}，达到 token 预算（{used}/{budget}）。发送「继续」会重置预算，或把任务拆小。',
    en: '{progress} and hit the token budget ({used}/{budget}). Send “continue” to reset the budget, or split the task.',
  },
  'mobile.checkpoint.limitSeconds': {
    zh: '{progress}，达到单回合时间预算（{minutes} 分钟）。发送「继续」会重置预算，或把任务拆小。',
    en: '{progress} and hit the single-turn time budget ({minutes} min). Send “continue” to reset the budget, or split the task.',
  },
  'mobile.checkpoint.continue': {
    zh: '继续',
    en: 'Continue',
  },
  'mobile.checkpoint.continueAria': {
    zh: '继续未完成的回合',
    en: 'Continue the unfinished turn',
  },
  // ---- §34 turn budget bar (remaining tokens / time + auto-continue) ----
  'mobile.turnBudget.aria': {
    zh: '本回合预算',
    en: 'Turn budget',
  },
  'mobile.turnBudget.tokens': {
    zh: '剩余 {remaining} / {budget} tokens',
    en: '{remaining} / {budget} tokens left',
  },
  'mobile.turnBudget.time': {
    zh: '剩余 {remaining} / {budget}',
    en: '{remaining} / {budget} left',
  },
  'mobile.turnBudget.minutes': {
    zh: '{minutes} 分钟',
    en: '{minutes} min',
  },
  'mobile.turnBudget.seconds': {
    zh: '{seconds} 秒',
    en: '{seconds}s',
  },
  'mobile.turnBudget.autoOn': {
    zh: '自动继续：开',
    en: 'Auto-continue: on',
  },
  'mobile.turnBudget.autoOff': {
    zh: '自动继续：关',
    en: 'Auto-continue: off',
  },
  // ---- iPad two-column shell (layout breakpoint at 700pt) ---------------
  'mobile.sidebar.collapse': {
    zh: '收起会话栏',
    en: 'Collapse the session sidebar',
  },
  'mobile.sidebar.expand': {
    zh: '展开会话栏',
    en: 'Expand the session sidebar',
  },
  'mobile.sidebar.palette': {
    zh: '命令面板',
    en: 'Command palette',
  },
  'mobile.sidebar.placeholder.title': {
    zh: '选择一个会话',
    en: 'Select a conversation',
  },
  'mobile.sidebar.placeholder.body': {
    zh: '左侧选一个会话就在右侧打开。改动窗口宽度或旋转屏幕只会重排布局，不会重连。',
    en: 'Pick a session on the left to open it here. Resizing the window or rotating re-flows the layout without reconnecting.',
  },
  'mobile.palette.title': {
    zh: '命令面板',
    en: 'Command palette',
  },
  'mobile.palette.placeholder': {
    zh: '搜索会话或输入命令',
    en: 'Search sessions or type a command',
  },
  'mobile.palette.empty': {
    zh: '没有匹配项',
    en: 'No matches',
  },
  'mobile.palette.footer': {
    zh: '输入即筛选 · 回车执行第一项 · Esc 关闭',
    en: 'Type to filter · Return runs the first row · Esc closes',
  },
  'mobile.palette.dismiss': {
    zh: '关闭命令面板',
    en: 'Dismiss the command palette',
  },
  'mobile.palette.action.new': {
    zh: '新建会话',
    en: 'New session',
  },
  'mobile.palette.action.sessions': {
    zh: '回到会话列表',
    en: 'Go to the session list',
  },
  'mobile.palette.action.files': {
    zh: '浏览文件（只读）',
    en: 'Browse files (read-only)',
  },
  'mobile.palette.action.terminal': {
    zh: '打开终端',
    en: 'Open the terminal',
  },
  'mobile.palette.action.model': {
    zh: '切换模型',
    en: 'Switch model',
  },
  'mobile.palette.action.stop': {
    zh: '停止当前运行',
    en: 'Stop the running turn',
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
  // T1378 — read-only preview for local file links clicked in chat.
  'mobile.filePreview.title': {
    zh: '文件预览',
    en: 'File preview',
  },
  'mobile.filePreview.loading': {
    zh: '读取中…',
    en: 'Loading…',
  },
  'mobile.filePreview.failed': {
    zh: '无法打开文件：{message}',
    en: 'Could not open the file: {message}',
  },
  'mobile.filePreview.tooLarge': {
    zh: '文件过大，无法预览（上限 4 MiB）',
    en: 'File is too large to preview (limit 4 MiB)',
  },
  'mobile.filePreview.notFound': {
    zh: '文件不存在或已被移动',
    en: 'The file does not exist or was moved',
  },
  'mobile.filePreview.forbidden': {
    zh: '无权读取该文件',
    en: 'Not allowed to read this file',
  },
  'mobile.filePreview.invalid': {
    zh: '该路径不是可预览的 UTF-8 文本文件',
    en: 'This path is not a previewable UTF-8 text file',
  },
  'mobile.filePreview.unsupported': {
    zh: '不支持预览此类型的文件（二进制/媒体）',
    en: 'Preview is not supported for this file type (binary/media)',
  },
  'mobile.filePreview.noConnection': {
    zh: '未连接到服务，无法读取文件',
    en: 'Not connected to the service; cannot read the file',
  },
  'mobile.filePreview.htmlNote': {
    zh: 'HTML 在安全沙箱中渲染（脚本已禁用）',
    en: 'HTML renders in a sandbox (scripts disabled)',
  },
  'mobile.filePreview.viewSource': {
    zh: '查看源码',
    en: 'View source',
  },
  'mobile.filePreview.viewRendered': {
    zh: '查看渲染',
    en: 'View rendered',
  },
  // T796 — media rendering & playback. The capability bits decide what may
  // render; these strings are what an honest degradation says out loud.
  'mobile.media.title': {
    zh: '媒体',
    en: 'Media',
  },
  'mobile.media.back': {
    zh: '返回会话',
    en: 'Back to chat',
  },
  'mobile.media.empty.title': {
    zh: '这个会话还没有媒体产物',
    en: 'No media from this session yet',
  },
  'mobile.media.empty.body': {
    zh: '生成的分镜、音频或视频会出现在这里，可以在会话里播放。',
    en: 'Storyboards, audio and video generated here appear on this page and play in place.',
  },
  'mobile.media.count': {
    zh: '{count} 个产物',
    en: '{count} items',
  },
  'mobile.media.generate': {
    zh: '生成',
    en: 'Generate',
  },
  'mobile.media.generating': {
    zh: '生成中…',
    en: 'Generating…',
  },
  'mobile.media.generatorMissing': {
    zh: '未配置生成器',
    en: 'No generator configured',
  },
  'mobile.media.generateFailed': {
    zh: '生成请求失败，请重试',
    en: 'The generate request failed — try again',
  },
  'mobile.media.serviceUnsupported': {
    zh: '此服务不支持预览',
    en: 'This service does not support previews',
  },
  /* T811 §41.8：媒体令牌还没签好 / 签不出来时的两句话（不是白屏、不是坏播放器）。 */
  'mobile.media.pending': {
    zh: '正在准备媒体…',
    en: 'Preparing media…',
  },
  'mobile.media.reauthorize': {
    zh: '此文件需要重新授权',
    en: 'This file needs to be re-authorized',
  },
  'mobile.media.retry': {
    zh: '重新授权',
    en: 'Re-authorize',
  },
  'mobile.media.reason.service': {
    zh: '老版本服务没有 files.raw：只列出产物，不渲染播放器。',
    en: 'This older service has no files.raw: artifacts are listed, no player is mounted.',
  },
  'mobile.media.reason.missingPath': {
    zh: '这条产物没有可读取的文件路径。',
    en: 'This artifact has no readable file path.',
  },
  'mobile.media.reason.unsupportedKind': {
    zh: 'App 暂不支持这种媒体类型。',
    en: 'This media type is not supported by the app yet.',
  },
  'mobile.media.reason.noRoute': {
    zh: '当前连接（relay / 演示）没有字节通道，无法拉取预览。',
    en: 'This connection (relay / demo) has no byte route, so previews are unavailable.',
  },
  'mobile.media.name': {
    zh: '文件名',
    en: 'File name',
  },
  'mobile.media.size': {
    zh: '大小',
    en: 'Size',
  },
  'mobile.media.image.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'mobile.media.image.failed': {
    zh: '这一格加载失败',
    en: 'This panel failed to load',
  },
  'mobile.media.storyboard.title': {
    zh: '分镜',
    en: 'Storyboard',
  },
  'mobile.media.panel': {
    zh: '第 {index} 格',
    en: 'Panel {index}',
  },
  'mobile.media.audio.title': {
    zh: '音频',
    en: 'Audio',
  },
  'mobile.media.audio.play': {
    zh: '播放',
    en: 'Play',
  },
  'mobile.media.audio.pause': {
    zh: '暂停',
    en: 'Pause',
  },
  'mobile.media.audio.back15': {
    zh: '后退 15 秒',
    en: 'Back 15 seconds',
  },
  'mobile.media.audio.forward15': {
    zh: '前进 15 秒',
    en: 'Forward 15 seconds',
  },
  'mobile.media.audio.speed': {
    zh: '倍速 {rate}×',
    en: 'Speed {rate}×',
  },
  'mobile.media.audio.loading': {
    zh: '加载中…',
    en: 'Loading…',
  },
  'mobile.media.audio.ended': {
    zh: '播放完毕',
    en: 'Finished',
  },
  'mobile.media.audio.background': {
    zh: '支持后台播放（锁屏后继续）',
    en: 'Plays in the background (continues when locked)',
  },
  'mobile.media.audio.noRange': {
    zh: '服务不支持 Range，进度不可拖动',
    en: 'This service does not support Range; seeking is unavailable',
  },
  'mobile.media.audio.noDuration': {
    zh: '时长未知',
    en: 'Duration unknown',
  },
  'mobile.media.video.title': {
    zh: '视频',
    en: 'Video',
  },
  'mobile.media.video.fullscreen': {
    zh: '全屏',
    en: 'Full screen',
  },
  'mobile.media.video.failed': {
    zh: '视频无法播放',
    en: 'This video cannot be played',
  },
  'mobile.media.error.notFound': {
    zh: '文件不存在',
    en: 'File not found',
  },
  'mobile.media.error.range': {
    zh: '服务不支持 Range（不可拖动）',
    en: 'This service does not support Range (cannot seek)',
  },
  'mobile.media.error.decode': {
    zh: '解码失败，这个文件无法播放',
    en: 'Could not decode this file',
  },
  'mobile.media.error.unknown': {
    zh: '播放失败，请重试',
    en: 'Playback failed — try again',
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
  'mobile.modelSheet.unavailable': {
    zh: '当前会话不能选择模型',
    en: 'This session has no model to choose',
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
  'mobile.modelSheet.switched': {
    zh: '已切换当前会话的模型：{model}',
    en: 'Switched this session to {model}',
  },
  'mobile.modelSheet.onlyNew': {
    zh: '该服务不支持切换已有会话的模型，这里的选择仅对新会话生效。',
    en: 'This service cannot switch an existing conversation; this pick applies to new sessions only.',
  },
  'mobile.modelSheet.switchInvalid': {
    zh: '模型标识格式不对（应为 provider/model），请重新选择',
    en: 'That model reference is malformed (expected provider/model); pick again',
  },
  'mobile.modelSheet.switchMissing': {
    zh: '服务端模型目录里没有这个模型，刷新目录后再选',
    en: 'The service catalogue does not list this model; refresh and pick again',
  },
  'mobile.modelSheet.switchUnsupported': {
    zh: '该服务版本不支持切换已有会话的模型，请升级 service',
    en: 'This service version cannot switch a conversation’s model; upgrade the service',
  },
  'mobile.modelSheet.switchFailed': {
    zh: '切换模型失败',
    en: 'Could not switch the model',
  },
  // 模型提供商管理（契约 §26）。语义与 Web 的 `provider.*` 一一对应，键前缀按 App
  // 约定用 `mobile.providers.*`；两边改文案时请成对修改，别让三端说两套话。
  'mobile.providers.manage': {
    zh: '管理 provider',
    en: 'Manage providers',
  },
  'mobile.providers.title': {
    zh: '模型提供商',
    en: 'Model providers',
  },
  'mobile.providers.desc': {
    zh: '管理 OpenAI 兼容端点；密钥只写入 service 的 0600 文件，界面只显示「已配置 / 未配置」。',
    en: 'Manage OpenAI-compatible endpoints. Keys live in the service’s 0600 file; the UI only shows “configured / not configured”.',
  },
  'mobile.providers.loading': {
    zh: '正在读取提供商…',
    en: 'Loading providers…',
  },
  'mobile.providers.empty.title': {
    zh: '还没有模型提供商',
    en: 'No providers yet',
  },
  'mobile.providers.empty.body': {
    zh: '添加一个端点，模型下拉里就能选到它。',
    en: 'Add an endpoint and its models show up in the picker.',
  },
  'mobile.providers.add': {
    zh: '添加提供商',
    en: 'Add a provider',
  },
  'mobile.providers.addFirst': {
    zh: '添加第一个提供商',
    en: 'Add your first provider',
  },
  'mobile.providers.choose.title': {
    zh: '选择提供商',
    en: 'Choose a provider',
  },
  'mobile.providers.choose.hint': {
    zh: '选一个预设自动填好端点与常见模型，或从空白开始。',
    en: 'Pick a preset to fill the endpoint and common models, or start from scratch.',
  },
  'mobile.providers.loadingPresets': {
    zh: '正在读取预设…',
    en: 'Loading presets…',
  },
  'mobile.providers.preset.custom.name': {
    zh: '自定义端点',
    en: 'Custom endpoint',
  },
  'mobile.providers.preset.custom.note': {
    zh: '任何 OpenAI 兼容网关',
    en: 'Any OpenAI-compatible gateway',
  },
  'mobile.providers.preset.models': {
    zh: '{n} 个建议模型',
    en: '{n} suggested models',
  },
  'mobile.providers.preset.needsKey': {
    zh: '需要 Key',
    en: 'Key required',
  },
  'mobile.providers.preset.noKey': {
    zh: '无需 Key',
    en: 'No key needed',
  },
  'mobile.providers.form.addTitle': {
    zh: '添加 {name}',
    en: 'Add {name}',
  },
  'mobile.providers.form.editTitle': {
    zh: '编辑 {name}',
    en: 'Edit {name}',
  },
  'mobile.providers.field.name': {
    zh: '名称',
    en: 'Name',
  },
  'mobile.providers.field.namePlaceholder': {
    zh: '例如 My gateway',
    en: 'e.g. My gateway',
  },
  'mobile.providers.field.baseUrl': {
    zh: 'Base URL',
    en: 'Base URL',
  },
  'mobile.providers.field.baseUrlPlaceholder': {
    zh: 'https://api.example.com/v1',
    en: 'https://api.example.com/v1',
  },
  'mobile.providers.field.apiKey': {
    zh: 'API Key',
    en: 'API Key',
  },
  'mobile.providers.field.apiKeyKeep': {
    zh: '已配置；留空保持不变。',
    en: 'Configured. Leave blank to keep it.',
  },
  'mobile.providers.field.apiKeyRequiredHint': {
    zh: '该端点需要 API Key；保存后不再回显。',
    en: 'This endpoint needs an API key. It is never echoed after saving.',
  },
  'mobile.providers.field.apiKeyOptionalHint': {
    zh: '本地端点可留空；保存后不再回显。',
    en: 'Leave blank for local endpoints. It is never echoed after saving.',
  },
  'mobile.providers.field.showKey': {
    zh: '显示',
    en: 'Show',
  },
  'mobile.providers.field.hideKey': {
    zh: '隐藏',
    en: 'Hide',
  },
  'mobile.providers.field.models': {
    zh: '模型清单',
    en: 'Models',
  },
  'mobile.providers.field.modelPlaceholder': {
    zh: '输入 model id，回车添加',
    en: 'Type a model id and press Enter',
  },
  'mobile.providers.field.addModel': {
    zh: '添加',
    en: 'Add',
  },
  'mobile.providers.field.noModels': {
    zh: '还没有模型。手动添加，或勾选下面自动拉取。',
    en: 'No models yet. Add one, or enable auto-fetch below.',
  },
  'mobile.providers.field.refreshModels': {
    zh: '从端点自动拉取模型',
    en: 'Fetch models from the endpoint',
  },
  'mobile.providers.field.refreshModelsHint': {
    zh: '保存时请求 {base_url}/models（失败不阻止保存）。',
    en: 'Requests {base_url}/models on save (a failure does not block the save).',
  },
  'mobile.providers.field.removeModel': {
    zh: '移除 {id}',
    en: 'Remove {id}',
  },
  'mobile.providers.field.modelCount': {
    zh: '{n} 个模型',
    en: '{n} models',
  },
  'mobile.providers.action.back': {
    zh: '返回',
    en: 'Back',
  },
  'mobile.providers.action.edit': {
    zh: '编辑',
    en: 'Edit',
  },
  'mobile.providers.action.delete': {
    zh: '删除',
    en: 'Delete',
  },
  'mobile.providers.action.setDefault': {
    zh: '设为默认',
    en: 'Set as default',
  },
  'mobile.providers.action.default': {
    zh: '默认',
    en: 'Default',
  },
  'mobile.providers.action.test': {
    zh: '测试连接',
    en: 'Test connection',
  },
  'mobile.providers.action.testing': {
    zh: '测试中…',
    en: 'Testing…',
  },
  'mobile.providers.action.saving': {
    zh: '保存中…',
    en: 'Saving…',
  },
  'mobile.providers.action.reload': {
    zh: '刷新列表',
    en: 'Reload',
  },
  'mobile.providers.status.keySet': {
    zh: '已配置',
    en: 'Configured',
  },
  'mobile.providers.status.noKey': {
    zh: '未配置',
    en: 'Not configured',
  },
  'mobile.providers.delete.confirm.title': {
    zh: '删除 {name}？',
    en: 'Delete {name}?',
  },
  'mobile.providers.delete.confirm.body': {
    zh: '会从 providers.json 移除该端点；若它是默认，模型会回退到环境变量或演示模型。',
    en: 'Removes the endpoint from providers.json. If it is the default, the model falls back to the environment or the demo model.',
  },
  'mobile.providers.delete.confirm.yes': {
    zh: '确认删除',
    en: 'Delete it',
  },
  'mobile.providers.toast.created': {
    zh: '已添加 {name}',
    en: 'Added {name}',
  },
  'mobile.providers.toast.saved': {
    zh: '已保存 {name}',
    en: 'Saved {name}',
  },
  'mobile.providers.toast.defaultSet': {
    zh: '已将 {name} 设为默认',
    en: '{name} is now the default',
  },
  'mobile.providers.toast.deleted': {
    zh: '已删除 {name}',
    en: 'Deleted {name}',
  },
  'mobile.providers.toast.deletedDefaultDemo': {
    zh: '已删除默认提供商，模型回退到演示模型',
    en: 'Removed the default provider; the model fell back to the demo model',
  },
  'mobile.providers.toast.deletedDefaultEnv': {
    zh: '已删除默认提供商，模型回退到环境变量的 {model}',
    en: 'Removed the default provider; the model fell back to {model} from the environment',
  },
  'mobile.providers.error.nameRequired': {
    zh: '名称不能为空',
    en: 'Name is required',
  },
  'mobile.providers.error.baseUrlRequired': {
    zh: 'Base URL 不能为空',
    en: 'Base URL is required',
  },
  'mobile.providers.error.baseUrlInvalid': {
    zh: '请输入完整的 http(s) 地址，不能带查询参数',
    en: 'Enter an absolute http(s) URL without a query or fragment',
  },
  'mobile.providers.error.apiKeyRequired': {
    zh: '该端点需要 API Key',
    en: 'This endpoint needs an API key',
  },
  'mobile.providers.error.modelsRequired': {
    zh: '模型清单为空：手动添加一个，或勾选「从端点自动拉取模型」',
    en: 'The model list is empty: add one, or enable “Fetch models from the endpoint”',
  },
  'mobile.providers.test.ok': {
    zh: '连接正常 · {latency} ms · {count} 个模型',
    en: 'Connected · {latency} ms · {count} models',
  },
  'mobile.providers.test.fail': {
    zh: '连接失败：{reason}',
    en: 'Connection failed: {reason}',
  },
  'mobile.providers.err.providerExists': {
    zh: '同名提供商已存在，换一个名称',
    en: 'A provider with that name already exists. Pick another name.',
  },
  'mobile.providers.err.providerNotFound': {
    zh: '提供商已不存在，刷新后再试',
    en: 'The provider no longer exists. Refresh and try again.',
  },
  'mobile.providers.err.invalidBaseUrl': {
    zh: 'Base URL 不合法：需要完整的 http(s) 地址，且不能带查询参数',
    en: 'Invalid Base URL: it must be an absolute http(s) URL without a query or fragment',
  },
  'mobile.providers.err.invalidProviderId': {
    zh: '名称生成了非法 id，请换一个英文名称',
    en: 'The name produced an invalid id. Use a name with ASCII letters.',
  },
  'mobile.providers.err.keyRequired': {
    zh: '该端点需要 API Key',
    en: 'This endpoint requires an API key',
  },
  'mobile.providers.err.keyConflict': {
    zh: 'API Key 与环境变量名只能留一个',
    en: 'Use either an API key or an environment variable, not both',
  },
  'mobile.providers.err.modelNotFound': {
    zh: '默认模型不在新清单里，请保留它或先换默认模型',
    en: 'The default model is missing from the new list. Keep it, or switch the default first.',
  },
  'mobile.providers.err.validation': {
    zh: '表单不完整，检查必填项',
    en: 'The form is incomplete. Check the required fields.',
  },
  'mobile.providers.err.incomplete': {
    zh: '提供商缺少 Base URL',
    en: 'The provider has no Base URL',
  },
  'mobile.providers.err.timeout': {
    zh: '连接超时（10 秒），检查地址或网络',
    en: 'The connection timed out after 10 s. Check the address or network.',
  },
  'mobile.providers.err.unauthorized': {
    zh: '鉴权失败（401），检查 API Key',
    en: 'Authentication failed (401). Check the API key.',
  },
  'mobile.providers.err.forbidden': {
    zh: '访问被拒绝（403），检查 Key 权限',
    en: 'Access denied (403). Check the key permissions.',
  },
  'mobile.providers.err.notFound': {
    zh: '端点返回 404，检查 Base URL 是否以 /v1 结尾',
    en: 'The endpoint returned 404. Check that the Base URL ends with /v1.',
  },
  'mobile.providers.err.rateLimited': {
    zh: '请求过多（429），稍后再试',
    en: 'Too many requests (429). Try again later.',
  },
  'mobile.providers.err.server': {
    zh: '服务端错误（{status}）',
    en: 'Server error ({status})',
  },
  'mobile.providers.err.invalidResponse': {
    zh: '返回不是模型清单（期望 data 或 models 数组）',
    en: 'The response is not a model list (expected a data or models array)',
  },
  'mobile.providers.err.network': {
    zh: '连不上端点，检查地址与网络',
    en: 'Could not reach the endpoint. Check the address and network.',
  },
  'mobile.providers.err.unknown': {
    zh: '测试失败，检查配置后重试',
    en: 'The test failed. Check the configuration and try again.',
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
  'mobile.tool.approved': {
    zh: '已批准',
    en: 'Approved',
  },
  // 统一对话流（design 20261207 §3.2 / §5）：折叠行与尾行。旧文案保留，只做增量。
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
  'chat.tools.approved': {
    zh: '{n} 次批准',
    en: '{n} approved',
  },
  'mobile.notice.empty': {
    zh: '空响应',
    en: 'Empty response',
  },
  'mobile.notice.toolsOnly': {
    zh: '只调用了工具，没有正文',
    en: 'Tools only — no reply text',
  },
  'mobile.notice.maxIterations': {
    zh: '达到迭代上限',
    en: 'Iteration limit reached',
  },
  'mobile.error.turnFailed': {
    zh: '本轮失败',
    en: 'This turn failed',
  },
  // 答到一半失败：正文已经在气泡里了，这行只补「它没写完」。
  'mobile.error.afterBody': {
    zh: '失败 · {code}',
    en: 'Failed · {code}',
  },
  // §34 检查点暂停（checkpoint_exhausted / max_iterations）不是失败：中性提示。
  'mobile.turn.paused.title': {
    zh: '已达到本回合上限',
    en: 'Reached this turn’s limit',
  },
  'mobile.turn.paused.detail': {
    zh: '可点下方「继续」接着做',
    en: 'Press “Continue” below to keep going',
  },
  'mobile.subagents.tail': {
    zh: '⇉ {count} 个子代理 · {running} 运行中',
    en: '⇉ {count} subagents · {running} running',
  },
  'mobile.subagents.tailIdle': {
    zh: '⇉ {count} 个子代理',
    en: '⇉ {count} subagents',
  },
  'mobile.background.tail': {
    zh: '▣ {count} 个后台任务 · {running} 运行中',
    en: '▣ {count} background jobs · {running} running',
  },
  'mobile.background.tailIdle': {
    zh: '▣ {count} 个后台任务',
    en: '▣ {count} background jobs',
  },
  'mobile.background.done': {
    zh: '已结束',
    en: 'Exited',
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
  'mobile.error.notConnected.delete': {
    zh: '未连接 service，无法删除会话',
    en: 'Not connected to the service; cannot delete the session',
  },
  'mobile.error.notConnected.pin': {
    zh: '未连接 service，无法置顶',
    en: 'Not connected to the service; cannot pin the session',
  },
  'mobile.error.notConnected.rename': {
    zh: '未连接 service，无法重命名会话',
    en: 'Not connected to the service; cannot rename the session',
  },
  /* T701: an intent the service refused for good (403/405/422/501, or out of
     retry attempts). The optimistic row is rolled back — this says why once. */
  'mobile.local.rejected.rename': {
    zh: '服务端拒绝了这次重命名，已恢复原来的标题',
    en: 'The service refused this rename — the previous title is back',
  },
  'mobile.local.rejected.pin': {
    zh: '服务端拒绝了这次置顶，已恢复原来的状态',
    en: 'The service refused this pin — the previous state is back',
  },
  'mobile.local.rejected.delete': {
    zh: '服务端拒绝了这次删除，会话已恢复',
    en: 'The service refused this delete — the session is back',
  },
  'mobile.error.notConnected.move': {
    zh: '未连接 service，无法移动会话',
    en: 'Not connected to the service; cannot move the session',
  },
  'mobile.error.notConnected.agent': {
    zh: '未连接 service，无法切换 agent',
    en: 'Not connected to the service; cannot switch the agent',
  },
  'mobile.error.notConnected.model': {
    zh: '未连接 service，无法切换模型',
    en: 'Not connected to the service; cannot switch the model',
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
  // --- T703: the error banner has two layers. The folded state names the
  // *family* of failure; the expanded state keeps the raw code / status / path
  // for troubleshooting (never `[object Object]` or a bare `NOT_FOUND /api/…`).
  'mobile.errorBanner.family.connection': {
    zh: '连接失败',
    en: 'Connection failed',
  },
  'mobile.errorBanner.family.sessionGone': {
    zh: '会话不存在',
    en: 'Session not found',
  },
  'mobile.errorBanner.family.server': {
    zh: '服务端错误',
    en: 'Service error',
  },
  'mobile.errorBanner.family.unknown': {
    zh: '未知错误',
    en: 'Unknown error',
  },
  'mobile.errorBanner.details': {
    zh: '详情',
    en: 'Details',
  },
  'mobile.errorBanner.hideDetails': {
    zh: '收起',
    en: 'Hide',
  },
  'mobile.errorBanner.noDetail': {
    zh: '没有更多信息',
    en: 'No further details',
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
  'mobile.permission.tool.externalPath': {
    zh: '工作区外路径',
    en: 'Path outside workspace',
  },
  'mobile.permission.system.noChannel': {
    zh: '无人值守，没有客户端可以应答，已直接拒绝',
    en: 'Unattended, with no client able to answer, so it was denied outright',
  },
  'mobile.permission.system.default': {
    zh: '系统已处理该审批',
    en: 'The system handled the approval',
  },
  // T950: §21 restart sweep — pending approvals cannot outlive the daemon.
  'mobile.permission.system.restart': {
    zh: '系统拒绝（守护进程重启，审批已作废）',
    en: 'Denied by the system (daemon restarted, approval void)',
  },
  // T1242: a reply made in an external TUI/desktop, not by a Nini client.
  'mobile.permission.external.allow': {
    zh: '外部 TUI 已允许',
    en: 'Allowed in the external TUI',
  },
  'mobile.permission.external.deny': {
    zh: '外部 TUI 已拒绝',
    en: 'Denied in the external TUI',
  },
  // T1029: a host approval releases the next attempt (the refused call ended).
  'mobile.permission.retry': {
    zh: '已批准，可重试',
    en: 'Approved — retry the action',
  },
  // T1143: a guest cannot settle a host-only ask — show why there is no button.
  'mobile.permission.hostOnly.waiting': {
    zh: '等待主机批准',
    en: 'Waiting for the host to approve',
  },
  'mobile.permission.hostOnly.hint': {
    zh: '已提交主机批准；主机批准后请重新执行该操作。',
    en: 'Approval requested from the host; re-run the action once it is approved.',
  },
  // --- appearance / theme (N69b) ---
  'mobile.theme.button': {
    zh: '外观',
    en: 'Appearance',
  },
  /**
   * Accessibility label on the 44pt header button. It carries the *current*
   * state so VoiceOver announces "Appearance: Follow system, currently dark"
   * instead of a bare "Appearance".
   */
  'mobile.theme.buttonAria': {
    zh: '外观：{pref}，当前{resolved}。点按切换',
    en: 'Appearance: {pref}, currently {resolved}. Tap to switch',
  },
  'mobile.theme.title': {
    zh: '外观',
    en: 'Appearance',
  },
  'mobile.theme.subtitle': {
    zh: '切换后立即生效，不用重启',
    en: 'Applies immediately — no restart',
  },
  'mobile.theme.system': {
    zh: '跟随系统',
    en: 'Follow system',
  },
  'mobile.theme.systemHint': {
    zh: '与设备外观一致',
    en: 'Match the device appearance',
  },
  'mobile.theme.light': {
    zh: '浅色',
    en: 'Light',
  },
  'mobile.theme.lightHint': {
    zh: '纸感档案馆',
    en: 'Paper archive',
  },
  'mobile.theme.dark': {
    zh: '深色',
    en: 'Dark',
  },
  'mobile.theme.darkHint': {
    zh: '纯黑档案馆',
    en: 'Black archive',
  },
  'mobile.theme.dismiss': {
    zh: '关闭外观面板',
    en: 'Dismiss the appearance panel',
  },
  'mobile.theme.current': {
    zh: '当前',
    en: 'Current',
  },
  // --- `⋯` details sheet (N106): the phone header's overflow lives here -----
  /** The 44pt `⋯` button at the right end of the top bar. */
  'mobile.topbar.menuAria': {
    zh: '连接、语言与外观详情',
    en: 'Connection, language and appearance',
  },
  'mobile.details.title': {
    zh: '详情',
    en: 'Details',
  },
  'mobile.details.subtitle': {
    zh: '外观、语言、连接与工作区',
    en: 'Appearance, language, connection and workspace',
  },
  'mobile.details.close': {
    zh: '关闭',
    en: 'Close',
  },
  'mobile.details.connection': {
    zh: '连接',
    en: 'Connection',
  },
  'mobile.details.workspace': {
    zh: '工作区',
    en: 'Workspace',
  },
  'mobile.details.transport': {
    zh: '传输方式',
    en: 'Transport',
  },
  'mobile.details.server': {
    zh: '服务器',
    en: 'Server',
  },
  'mobile.details.address': {
    zh: '地址',
    en: 'Address',
  },
  'mobile.details.status': {
    zh: '连接状态',
    en: 'Status',
  },
  'mobile.details.relayStatus': {
    zh: '中继状态',
    en: 'Relay status',
  },
  'mobile.details.projectPath': {
    zh: '项目路径',
    en: 'Project path',
  },
  'mobile.details.copyHint': {
    zh: '长按可复制',
    en: 'Long-press to copy',
  },
  // --- disconnect moved into the sheet (N113): a low-emphasis text action at
  // the very bottom, behind a native confirmation. Nothing destructive sits in
  // the thumb zone of the session list any more.
  'mobile.details.disconnect': {
    zh: '断开连接',
    en: 'Disconnect',
  },
  'mobile.details.disconnectHint': {
    zh: '需要重新输入地址或配对码才能连接',
    en: 'You will need the address or pairing code again to reconnect',
  },
  'mobile.details.disconnectTitle': {
    zh: '断开当前连接？',
    en: 'Disconnect the current connection?',
  },
  'mobile.details.disconnectBody': {
    zh: '断开后需要重新输入地址或配对码；本地会话不会被删除。',
    en: 'You will need to re-enter the address or pairing code; local sessions are not deleted.',
  },
  'mobile.details.disconnectConfirm': {
    zh: '断开',
    en: 'Disconnect',
  },
  // --- restart the daemon (POST /api/service/restart) -----------------------
  // A service-level action, one row above 断开连接: both end the socket on
  // purpose, so they belong in the same bottom-of-sheet block.
  'mobile.restart.action': {
    zh: '重启服务',
    en: 'Restart service',
  },
  'mobile.restart.hint': {
    zh: '会断开连接，约 2–5 秒后自动恢复',
    en: 'Drops the connection; it usually comes back in 2–5 seconds',
  },
  'mobile.restart.title': {
    zh: '重启服务？',
    en: 'Restart the service?',
  },
  'mobile.restart.body': {
    zh: '当前连接会断开，通常 2–5 秒后自动重连；正在进行的回合会被中断。',
    en: 'The connection will drop and normally reconnects in 2–5 seconds. A running turn is interrupted.',
  },
  'mobile.restart.confirm': {
    zh: '重启',
    en: 'Restart',
  },
  'mobile.restart.running': {
    zh: '正在重启…',
    en: 'Restarting…',
  },
  'mobile.restart.busy': {
    zh: '另一个重启正在进行',
    en: 'Another restart is already in progress',
  },
  'mobile.restart.done': {
    zh: '已重启 · 版本 {version}',
    en: 'Restarted · version {version}',
  },
  'mobile.restart.doneNoVersion': {
    zh: '已重启',
    en: 'Restarted',
  },
  'mobile.restart.timeout': {
    zh: '服务没有在 30 秒内恢复',
    en: 'The service did not come back within 30 seconds',
  },
  'mobile.restart.failed': {
    zh: '重启请求没有成功，请检查连接后重试',
    en: 'The restart request failed. Check the connection and retry',
  },
  'mobile.restart.lastErrorWarning': {
    zh: '上次重启没有成功：{reason}',
    en: 'The last restart did not succeed: {reason}',
  },
  'mobile.restart.recovery': {
    zh: '在服务所在机器执行：{command}',
    en: 'On the machine running the service: {command}',
  },
  'mobile.palette.action.theme': {
    zh: '外观 / Theme',
    en: 'Appearance / Theme',
  },
  'mobile.palette.action.themeHint': {
    zh: '跟随系统 / 浅色 / 深色',
    en: 'System / Light / Dark',
  },
  // --- prompt queue (contract §28) ---
  'mobile.queue.title': {
    zh: '队列 {count}',
    en: 'Queue {count}',
  },
  /** The strip's own caption for the `↑` affordances it explains. */
  'mobile.queue.priorityHint': {
    zh: '↑ 插队',
    en: '↑ Jump ahead',
  },
  /** Composer `↑` button: sends this draft to the head of the queue. */
  'mobile.queue.prioritySend': {
    zh: '插队发送',
    en: 'Send to the front',
  },
  'mobile.queue.prioritySendHint': {
    zh: '忙碌时排到队首；空闲时等同发送',
    en: 'Runs first when busy; same as Send when idle',
  },
  'mobile.queue.item': {
    zh: '第 {position} 位',
    en: 'Position {position}',
  },
  'mobile.queue.promote': {
    zh: '把第 {position} 条移到队首',
    en: 'Move item {position} to the front',
  },
  'mobile.queue.remove': {
    zh: '把第 {position} 条移出队列',
    en: 'Remove item {position} from the queue',
  },
  'mobile.queue.full': {
    zh: '队列已满（{count} 条），先删一条或中止当前回合',
    en: 'The queue is full ({count} items). Remove one or abort the current turn.',
  },
  'mobile.queue.cleared': {
    zh: '已清空 {count} 条排队',
    en: 'Cleared {count} queued prompts',
  },
  'mobile.turn.cancelled': {
    zh: '已取消本轮请求',
    en: 'Cancelled this request',
  },
  'mobile.queue.failed': {
    zh: '队列操作失败，请重试',
    en: 'Queue action failed — try again',
  },
  /** Ghost row: the daemon forgot it (restart), so the tap has nothing to move. */
  'mobile.queue.promoteGone': {
    zh: '这条已不在队列中',
    en: 'That prompt is no longer in the queue',
  },
  /** Position 1: nothing to promote, so the row shows a label, not an action. */
  'mobile.queue.atHead': {
    zh: '队首',
    en: 'Head',
  },
  // --- mid-turn delivery (ADR-0007 §4.3 / §8). Chip copy is verbatim. -------
  'mobile.steer.pending': {
    zh: '已受理 · 等待投递点',
    en: 'Accepted · waiting for a delivery point',
  },
  'mobile.steer.consumed': {
    zh: '已插话',
    en: 'Steered',
  },
  'mobile.steer.queued': {
    zh: '已转排队 · 第 {position} 位',
    en: 'Queued · position {position}',
  },
  'mobile.steer.discarded': {
    zh: '未送达 · 已撤回',
    en: 'Not delivered · withdrawn',
  },
  /**
   * Notice after `turn.steer_dropped{outcome:"queued"}`: a pure-text turn has no
   * step boundary, so the steer becomes a queued prompt. The chip alone is easy
   * to miss, hence one toast.
   */
  'mobile.steer.droppedQueued': {
    zh: '插话未能在中途送达，已转为排队 · 第 {position} 位',
    en: 'Steer could not land mid-turn — queued at position {position}',
  },
  'mobile.steer.droppedQueuedAny': {
    zh: '插话未能在中途送达，已转为排队',
    en: 'Steer could not land mid-turn — it is queued',
  },
  /**
   * Composer hint when the daemon can steer but this session's agent cannot
   * (opencode / workbuddy): the send will queue, not steer.
   */
  'mobile.steer.unavailableHint': {
    zh: '该 agent 不支持运行中插话 · 发送将排队',
    en: 'This agent cannot be steered mid-turn · sending queues',
  },
  'mobile.steer.brokenKept': {
    zh: '已打断 · 保留已完成的工作',
    en: 'Interrupted · kept the completed work',
  },
  'mobile.steer.brokenQueued': {
    zh: '已打断 · 回合退场后立即发送（第 {position} 位）',
    en: 'Interrupted · sends as soon as the turn exits (position {position})',
  },
  'mobile.steer.breakFailed': {
    zh: '打断失败 · {reason}（消息没有发送，请重试）',
    en: 'Break failed · {reason} (the message was not sent — try again)',
  },
  /** Details sheet only (§8: the phone never interrupts the transcript for it). */
  'mobile.steer.evicted': {
    zh: '{count} 条插话已滑出上下文',
    en: '{count} steer(s) fell out of the context window',
  },
  'mobile.steer.evictedLabel': {
    zh: '上下文',
    en: 'Context',
  },
  /** Composer key hint while a turn runs (tap steer · hold to queue). */
  'mobile.steer.hint': {
    zh: '⏎ 插话 · 长按 排队',
    en: '⏎ steer · hold to queue',
  },
  'mobile.steer.send': {
    zh: '插话发送',
    en: 'Send steer',
  },
  'mobile.steer.menu.title': {
    zh: '这条插话',
    en: 'This steer',
  },
  'mobile.steer.menu.withdraw': {
    zh: '撤回',
    en: 'Withdraw',
  },
  'mobile.steer.menu.withdrawHint': {
    zh: '正文回到输入框；本机撤回，不会重发',
    en: 'Put the text back in the composer (local only — nothing is resent)',
  },
  'mobile.steer.menu.switch': {
    zh: '改投为插话',
    en: 'Send as steer now',
  },
  'mobile.steer.menu.switchHint': {
    zh: '从队列移除，立即插话',
    en: 'Remove it from the queue and steer the running turn',
  },
  'mobile.steer.queuedNotice': {
    zh: '已强制排队',
    en: 'Forced to the queue',
  },
  'mobile.steer.withdrawn': {
    zh: '已撤回这条插话',
    en: 'Steer withdrawn',
  },
  'mobile.steer.switchFailed': {
    zh: '改投失败，请重试',
    en: 'Could not switch — try again',
  },
  'mobile.steer.chip.snippet': {
    zh: '你插话：{text}',
    en: 'You steered: {text}',
  },
  // --- image attachments / uploads (docs/UPLOADS.md) ------------------------
  /** Composer `＋` button (the input row leads with it). */
  'mobile.upload.add': {
    zh: '添加图片',
    en: 'Add image',
  },
  'mobile.upload.addHint': {
    zh: '从相册选择图片，上限 {limit}',
    en: 'Pick photos from the library, up to {limit}',
  },
  /** `＋` menu rows: the library entry and the camera entry (`docs/UPLOADS.md`). */
  'mobile.upload.library': {
    zh: '从相册选择',
    // Short on purpose: the row shares its line with the limit hint, and
    // "Choose from library" was ellipsised on a 360dp phone.
    en: 'Photo library',
  },
  'mobile.upload.camera': {
    zh: '拍照',
    en: 'Take a photo',
  },
  'mobile.upload.cameraHint': {
    zh: '拍照并随消息上传给模型识别，上限 {limit}',
    en: 'Attach a photo, up to {limit}',
  },
  'mobile.upload.cameraPermissionDenied': {
    zh: '没有相机权限。请到「设置 › Nini › 相机」打开后重试。',
    en: 'Camera access is off. Enable it in Settings › Nini › Camera, then try again.',
  },
  /** The capture threw: no camera app (simulator), no camera, or the OS aborted it. */
  'mobile.upload.cameraFailed': {
    zh: '打不开相机，请检查设备相机是否可用后重试',
    en: 'Could not open the camera. Check that this device has a working camera, then try again.',
  },
  'mobile.upload.counter': {
    zh: '{count}/{max}',
    en: '{count}/{max}',
  },
  'mobile.upload.tooMany': {
    zh: '最多 {count} 张图片',
    en: 'Up to {count} images',
  },
  'mobile.upload.tooLarge': {
    zh: '图片超过 {size}，请换一张或先裁剪',
    en: 'Image is larger than {size}. Pick another one or crop it first.',
  },
  'mobile.upload.unsupported': {
    zh: '不支持的图片格式（仅支持 PNG / JPEG / WebP / GIF）',
    en: 'Unsupported image format (PNG / JPEG / WebP / GIF only)',
  },
  'mobile.upload.empty': {
    zh: '图片内容为空',
    en: 'The image is empty',
  },
  'mobile.upload.demoDisabled': {
    zh: '演示模式不支持上传图片',
    en: 'Image uploads are disabled in the demo',
  },
  'mobile.upload.failed': {
    zh: '图片处理失败，请重试',
    en: 'Image processing failed — try again',
  },
  /** Deadline hit (30 s by default): the chip stays and 重试 is offered. */
  'mobile.upload.timeout': {
    zh: '上传超时，请检查网络后重试',
    en: 'Upload timed out — check your connection and try again',
  },
  'mobile.upload.permissionDenied': {
    zh: '没有相册权限。请到「设置 › Nini › 照片」打开后重试。',
    en: 'Photo access is off. Enable it in Settings › Nini › Photos, then try again.',
  },
  'mobile.upload.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'mobile.upload.remove': {
    zh: '移除图片 {name}',
    en: 'Remove image {name}',
  },
  'mobile.upload.openImage': {
    zh: '查看图片 {name}',
    en: 'Open image {name}',
  },
  'mobile.upload.closeImage': {
    zh: '关闭图片',
    en: 'Close image',
  },
  'mobile.upload.waiting': {
    zh: '图片还在处理，请稍候',
    en: 'Images are still being prepared — one moment',
  },
  'mobile.upload.needsText': {
    zh: '图片要配一句说明才能发送',
    en: 'Add a line of text to send images',
  },
  /** Some chips failed but the prompt still goes out with the rest. */
  'mobile.upload.partialSend': {
    zh: '有 {count} 张图片未上传成功，已发送其余内容；失败的图片可重试或移除',
    en: '{count} image(s) could not be uploaded. The rest was sent — retry or remove the failed ones.',
  },
  /** Nothing sendable left because every chip failed; never drop silently. */
  'mobile.upload.failedRemain': {
    zh: '还有图片未上传成功，请重试或移除后再发送',
    en: 'Some images have not uploaded yet. Retry or remove them before sending.',
  },
  // --- language choice (N126): the second group of the `⋯` sheet -------------
  // The UI language is also offered as a choice ("follow system" / zh / en) and
  // persisted under `nini.app.lang`; the values double as the row hints so the
  // tick never sits on an unexplained option.
  'lang.title': {
    zh: '语言 / Language',
    en: 'Language',
  },
  'lang.subtitle': {
    zh: '切换后立即生效，不用重启',
    en: 'Applies immediately — no restart',
  },
  'lang.system': {
    zh: '跟随系统',
    en: 'Follow system',
  },
  'lang.systemHint': {
    zh: '与设备语言一致',
    en: 'Match the device language',
  },
  'lang.zh': {
    zh: '中文',
    en: 'Chinese',
  },
  'lang.zhHint': {
    zh: '简体中文界面',
    en: 'Simplified Chinese interface',
  },
  'lang.en': {
    zh: 'English',
    en: 'English',
  },
  'lang.enHint': {
    zh: '英文界面',
    en: 'English interface',
  },
  'lang.dismiss': {
    zh: '关闭语言设置',
    en: 'Dismiss the language settings',
  },
  /* ADR-0006 — rendered only when `/api/info` advertises `agents.multi`. */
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
  'agents.sheetTitle': {
    zh: '选择 Agent',
    en: 'Choose an agent',
  },
  'agents.filterSessions': {
    zh: '按 Agent 筛选会话',
    en: 'Filter sessions by agent',
  },
  'agents.sheetClose': {
    zh: '关闭',
    en: 'Close',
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
  /* Phase 4 — an agent's own historical sessions (`agents.history`). */
  'agents.history.title': {
    zh: 'Agent 历史（直接打开，不复制）',
    en: 'Agent history (opened directly, nothing copied)',
  },
  'agents.history.open': {
    zh: '历史',
    en: 'History',
  },
  'agents.history.openAria': {
    zh: '打开该 agent 的历史会话',
    en: "Open one of this agent's saved sessions",
  },
  'agents.history.agentLabel': {
    zh: 'Agent',
    en: 'Agent',
  },
  'agents.history.loading': {
    zh: '正在加载历史会话…',
    en: 'Loading session history…',
  },
  'agents.history.empty.title': {
    zh: '没有历史会话',
    en: 'No saved sessions',
  },
  'agents.history.empty.body': {
    zh: '这个 agent 还没有在磁盘上留下会话。',
    en: 'This agent has no sessions on disk yet.',
  },
  'agents.history.unsupported.title': {
    zh: '不支持历史会话',
    en: 'Session history is unavailable',
  },
  'agents.history.unsupported.body': {
    zh: '当前后端没有提供 agent 历史会话接口（501）。',
    en: 'This daemon does not expose the agent history API (501).',
  },
  'agents.history.error.title': {
    zh: '加载失败',
    en: "Couldn't load history",
  },
  'agents.history.error.body': {
    zh: '无法读取历史会话，请重试。',
    en: 'The history list could not be read. Try again.',
  },
  'agents.history.loadingMore': {
    zh: '正在加载更多…',
    en: 'Loading more…',
  },
  'agents.history.loadMore': {
    zh: '加载更多',
    en: 'Load more',
  },
  'agents.history.loadMoreFailed': {
    zh: '加载更多失败',
    en: "Couldn't load more",
  },
  'agents.history.missing': {
    zh: '会话不在当前列表里，可能已被 agent 删除',
    en: 'That session is not in the current list — the agent may have deleted it',
  },
  'agents.history.messages': {
    zh: '{n} 条消息',
    en: '{n} messages',
  },
  'agents.history.back': {
    zh: '返回',
    en: 'Back',
  },
  'mobile.loop.entry': {
    zh: '托管模式',
    en: 'Managed loop',
  },
  'mobile.loop.start.title': {
    zh: '托管模式',
    en: 'Managed mode',
  },
  'mobile.loop.start.goal': {
    zh: '目标',
    en: 'Goal',
  },
  'mobile.loop.start.risk': {
    zh: '托管期间该会话所有工具自动放行、没有确认框，可能删除工作区外文件或覆盖未提交工作。',
    en: 'Every tool call in this session is auto-approved with no prompt — it may delete files outside the workspace or overwrite uncommitted work.',
  },
  'mobile.loop.start.ack': {
    zh: '我已理解风险',
    en: 'I understand the risk',
  },
  'mobile.loop.start.submit': {
    zh: '开始托管',
    en: 'Start',
  },
  'mobile.loop.sheet.title': {
    zh: '托管运行态',
    en: 'Loop status',
  },
  'mobile.loop.sheet.round': {
    zh: '第 {round}/{max} 轮',
    en: 'Round {round}/{max}',
  },
  'mobile.loop.sheet.spent': {
    zh: '已花 {rounds} 轮 · 无进展 {noProgress} · {elapsed}',
    en: 'Spent {rounds} rounds · {noProgress} without progress · {elapsed}',
  },
  'mobile.loop.sheet.checks': {
    zh: '验收 {passed}/{total} 通过',
    en: 'Checks {passed}/{total} passing',
  },
  'mobile.loop.action.pause': {
    zh: '暂停',
    en: 'Pause',
  },
  'mobile.loop.action.resume': {
    zh: '继续',
    en: 'Resume',
  },
  'mobile.loop.action.stop': {
    zh: '停止托管',
    en: 'Stop loop',
  },
  'mobile.loop.stop.confirm': {
    zh: '停止托管后该会话恢复逐次确认。',
    en: 'Stopping restores per-call approvals for this session.',
  },
  'mobile.loop.notice.started': {
    zh: '托管已开始 · 所有工具自动放行',
    en: 'Loop started · every tool call is auto-approved',
  },
  'mobile.loop.notice.failed': {
    zh: '托管操作失败',
    en: 'Loop action failed',
  },
  'mobile.loop.legacy': {
    zh: 'daemon 不支持托管，已按普通消息发送',
    en: 'This daemon has no managed loop; sent as a normal message',
  },

  // ---------------------------------------------------------------- §T659 tabs
  // 底部三 tab（对话 / 娱乐 / 创作）。key 与 web 端同名同义，方便两端对稿。
  // 娱乐 / 创作 只有空态骨架：标题 + 一句「即将上线」，没有任何真实功能。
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
  // T771 — 娱乐 v1：8 个内置包 + 对局 + 本地存档 + 真实结算。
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
  // T899 — the offline pack list is interpolated from the cards' `offline`
  // flag (`offlinePackList`), never a second hand-written copy of pack titles.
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
  // T1349 — the NGE web player runs in an in-app WebView; every state of that
  // screen (loading / error / retry / browser fallback) has copy here.
  'entertainment.visual.loading': {
    zh: '正在加载游戏…',
    en: 'Loading game…',
  },
  'entertainment.visual.error': {
    zh: '游戏加载失败，请检查网络后重试。',
    en: 'The game failed to load. Check your connection and try again.',
  },
  'entertainment.visual.httpError': {
    zh: '游戏加载失败（HTTP {status}），请稍后重试。',
    en: 'The game failed to load (HTTP {status}). Please try again later.',
  },
  'entertainment.visual.retry': {
    zh: '重试',
    en: 'Retry',
  },
  'entertainment.visual.back': {
    zh: '返回',
    en: 'Back',
  },
  'entertainment.visual.openBrowser': {
    zh: '在浏览器打开',
    en: 'Open in browser',
  },
  // T1351 — immersive full-screen player floating bar (exit / share H5 link).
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
  'entertainment.visual.shareFailedTitle': {
    zh: '分享失败',
    en: 'Could not share',
  },
  'entertainment.visual.shareFailedBody': {
    zh: '无法打开系统分享，请稍后重试。',
    en: 'The share sheet could not be opened. Please try again.',
  },
  'entertainment.visual.unsupportedTitle': {
    zh: '此端暂不支持',
    en: 'Not supported on this device',
  },
  'entertainment.visual.unsupportedBody': {
    zh: '这个视觉游戏需要 PICO / 桌面运行时，手机端暂不可玩。',
    en: 'This visual game needs the PICO / desktop runtime and cannot be played on this phone.',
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
  // ─────────────────────────────────────────────────────────────── 创作（T774）
  // 作品 = 目录（work.json agent 写 / meta.json 客户端写）。文案口径：
  // 只说「作品 / 继续 / 导出」，不出现「发布 / 上架 / 定价」——Nini 没有分发与收款。
  'creation.home.title': { zh: '创作', en: 'Creation' },
  'creation.home.subtitle': {
    zh: '选一个模板，让 agent 一章一章往下写。',
    en: 'Pick a template and let the agent write it one chapter at a time.',
  },
  'creation.home.templates': { zh: '模板', en: 'Templates' },
  'creation.home.recent': { zh: '最近作品', en: 'Recent works' },
  'creation.home.recentEmpty': {
    zh: '还没有作品。选上面的模板开始第一篇。',
    en: 'No works yet — pick a template above to start the first one.',
  },
  'creation.home.new': { zh: '新建作品', en: 'New work' },
  'creation.home.recentMeta': {
    zh: '{done}/{units} · 更新于 {at}',
    en: '{done}/{units} · updated {at}',
  },
  'creation.home.footnote': {
    zh: '作品存在 daemon 的 nini-works/ 目录里：整目录可拷走，导出即交付。',
    en: 'Works live in nini-works/ on the daemon: copy the folder, export to deliver.',
  },
  'creation.form.novel': { zh: '小说', en: 'Novel' },
  'creation.form.novelHint': {
    zh: '一章一个文件，3000 字左右',
    en: 'One file per chapter, ~3000 chars',
  },
  'creation.form.podcast': { zh: '播客脚本', en: 'Podcast script' },
  'creation.form.podcastHint': { zh: '一集一份口播稿', en: 'One spoken script per episode' },
  'creation.form.storyboard': { zh: '分镜稿', en: 'Storyboard' },
  'creation.form.storyboardHint': {
    zh: '文字分镜：镜头、台词、机位',
    en: 'Text boards: shot, line, camera',
  },
  'creation.form.image': { zh: '图片', en: 'Image' },
  'creation.form.imageHint': { zh: '需要本机图片生成器', en: 'Needs a local image generator' },
  'creation.form.music': { zh: '音乐', en: 'Music' },
  'creation.form.musicHint': { zh: '需要本机音乐生成器', en: 'Needs a local music generator' },
  'creation.form.textOnly': {
    zh: '本机已配置生成器；v1 的手机端只创建文本作品。',
    en: 'A generator is configured; the phone app only creates text works in v1.',
  },
  'creation.form.musicMissing': {
    zh: '本机未配置音乐生成器',
    en: 'No music generator configured on this machine',
  },
  'creation.form.imageMissing': {
    zh: '本机未配置图片生成器',
    en: 'No image generator configured on this machine',
  },
  'creation.form.videoMissing': {
    zh: '本机未配置视频生成器',
    en: 'No video generator configured on this machine',
  },
  'creation.unit.chapter': { zh: '章', en: 'chapters' },
  'creation.unit.episode': { zh: '集', en: 'episodes' },
  'creation.unit.board': { zh: '话', en: 'boards' },
  'creation.unit.image': { zh: '张', en: 'images' },
  'creation.unit.track': { zh: '首', en: 'tracks' },
  'creation.length.short': { zh: '短篇 · 3 章', en: 'Short · 3' },
  'creation.length.medium': { zh: '中篇 · 12 章', en: 'Medium · 12' },
  'creation.length.long': { zh: '长篇 · 30 章', en: 'Long · 30' },
  'creation.length.one': { zh: '1 篇', en: '1' },
  'creation.length.six': { zh: '6 篇', en: '6' },
  'creation.length.twelve': { zh: '12 篇', en: '12' },
  'creation.length.three': { zh: '3 篇', en: '3' },
  'creation.new.title': { zh: '新建作品', en: 'New work' },
  'creation.new.form': { zh: '做什么？', en: 'What are we making?' },
  'creation.new.titleLabel': { zh: '作品名', en: 'Title' },
  'creation.new.titleMissing': { zh: '先给作品起个名字。', en: 'Give the work a title first.' },
  'creation.new.titlePlaceholder': { zh: '雨夜书店', en: 'Rainy-night bookshop' },
  'creation.new.brief': { zh: '一句话想法', en: 'One-line idea' },
  'creation.new.briefPlaceholder': {
    zh: '雨夜里，旧书店老板发现每本书都在记录明天',
    en: 'On a rainy night the bookshop owner finds every book records tomorrow',
  },
  'creation.new.length': { zh: '篇幅', en: 'Length' },
  'creation.new.estimate': { zh: '预计', en: 'Estimate' },
  'creation.new.estimateCalls': {
    zh: '{calls} 次生成 · 每章约 {chars} 字',
    en: '{calls} turns · ~{chars} chars each',
  },
  'creation.new.estimateRange': {
    zh: '输入 {low}–{high} · 输出 {lowOut}–{highOut} tokens',
    en: 'Input {low}–{high} · output {lowOut}–{highOut} tokens',
  },
  'creation.new.estimateNote': {
    zh: '按一章一回合、每回合 3 步估算；没有本地单价表，所以只显示 token，不显示金额。',
    en: 'One chapter per turn, 3 steps each. No local price table, so this shows tokens only.',
  },
  'creation.new.confirmTitle': {
    zh: '确认开始第 1 章？',
    en: 'Start chapter 1?',
  },
  'creation.new.confirmLine': {
    zh: '将建好 {count} 个{unit}的作品目录（meta / work / CONTRACT），再发第一个回合。',
    en: 'This creates the directory with {count} {unit}, then sends the first turn.',
  },
  'creation.new.confirm': { zh: '开始创作', en: 'Start' },
  'creation.new.cancel': { zh: '取消', en: 'Cancel' },
  'creation.new.needConnection': {
    zh: '还没连上 daemon，作品目录要在 daemon 上创建。',
    en: 'Not connected yet — the work directory has to be created on the daemon.',
  },
  'creation.new.failed': {
    zh: '没能创建作品：{reason}',
    en: 'Could not create the work: {reason}',
  },
  'creation.work.back': { zh: '我的作品', en: 'My works' },
  'creation.work.loading': { zh: '读取作品目录…', en: 'Reading the work directory…' },
  'creation.work.broken': {
    zh: '这个作品目录读不出来（work.json / meta.json 损坏）。',
    en: 'This work directory is unreadable (work.json / meta.json).',
  },
  'creation.work.tab.body': { zh: '正文', en: 'Text' },
  'creation.work.tab.versions': { zh: '版本', en: 'Versions' },
  'creation.work.tab.export': { zh: '导出', en: 'Export' },
  'creation.work.tree': { zh: '目录', en: 'Files' },
  'creation.work.previewEmpty': { zh: '点左边的一章看正文。', en: 'Tap a chapter to read it.' },
  'creation.work.noChapter': { zh: '这一章还没写。', en: 'This chapter is not written yet.' },
  'creation.work.created': { zh: '创建 {at}', en: 'Created {at}' },
  'creation.work.updated': { zh: '更新 {at}', en: 'Updated {at}' },
  'creation.work.continue': { zh: '继续第 {chapter} 章', en: 'Continue chapter {chapter}' },
  'creation.work.retry': { zh: '重试第 {chapter} 章', en: 'Retry chapter {chapter}' },
  'creation.work.done': { zh: '全部写完', en: 'All chapters written' },
  'creation.work.exportTitle': { zh: '导出', en: 'Export' },
  'creation.work.exportNote': {
    zh: 'Nini 不提供分发与收款；导出的文件由你自己交接。',
    en: 'Nini has no distribution or payment channel; you hand the files over yourself.',
  },
  'creation.export.copyAll': { zh: '复制全文', en: 'Copy full text' },
  'creation.export.copyNote': {
    zh: '退化为「复制全文 + 逐个文件路径」：全文进剪贴板，其余文件按路径列出。',
    en: 'Falls back to clipboard text plus the file paths of everything else.',
  },
  'creation.export.share': { zh: '导出 zip 并分享', en: 'Export .zip & share' },
  'creation.export.shareNote': {
    zh: '把整个作品目录打包成一个 zip，通过系统分享面板交给你自己（Nini 不分发）。',
    en: 'Packs the whole work directory into one zip and hands it to the system sheet.',
  },
  'creation.export.aiLabel': { zh: 'AI 生成内容', en: 'AI-generated content' },
  'creation.export.shareDialog': {
    zh: '分享 AI 生成内容 · {name}',
    en: 'Share AI-generated content · {name}',
  },
  'creation.export.reason.empty': {
    zh: '这个作品目录里还没有文件，导出会得到一个空包，所以按钮先禁用。',
    en: 'This work has no files yet — an export would be an empty archive, so the button stays disabled.',
  },
  'creation.export.reason.name': {
    zh: '作品目录名不是一个安全的单段路径（含 / 、.. 或控制字符），不生成 zip；已改为复制全文 + 文件路径。',
    en: 'The work slug is not one safe path segment (slash, ".." or a control character), so no zip is written; copy the text and paths instead.',
  },
  'creation.export.reason.raw': {
    zh: '这台 daemon 没有 files.raw（§41），取不到原始字节；已改为复制全文 + 文件路径。',
    en: 'This daemon has no files.raw (§41), so the raw bytes cannot be fetched; copy the text and paths instead.',
  },
  'creation.export.reason.relay': {
    zh: '中继模式只走 JSON 帧，取不到文件字节；已改为复制全文 + 文件路径。',
    en: 'Relay mode carries JSON frames only, so file bytes are out of reach; copy the text and paths instead.',
  },
  'creation.export.reason.sharing': {
    zh: '这台设备没有可用的系统分享面板；已改为复制全文 + 文件路径。',
    en: 'No system share sheet on this device; copy the text and paths instead.',
  },
  'creation.export.progress': { zh: '第 {done}/{total}', en: '{done}/{total}' },
  'creation.export.aiNote': {
    zh: '分享对话框与导出说明都标注「AI 生成内容」；Nini 没有上架/分发渠道，导出即交付。',
    en: 'The share sheet and this export are labelled AI-generated content; Nini has no store or distribution channel, so exporting is delivering.',
  },
  'creation.export.shareError': {
    zh: 'zip 已生成，但分享面板没打开：{message}。文件在应用缓存里，可以重试。',
    en: 'The zip was written but the share sheet did not open: {message}. It stays in the app cache, so you can retry.',
  },
  'creation.export.done': {
    zh: '已生成 {name}，{count} 个文件都在里面。',
    en: 'Wrote {name} with all {count} files.',
  },
  'creation.export.partial': {
    zh: '{name}：已写入 {written} 个文件，跳过 {skipped} 个超过 10 MiB 的文件（files.raw 上限）。',
    en: '{name}: wrote {written} files, skipped {skipped} above the 10 MiB files.raw cap.',
  },
  'creation.export.failed': {
    zh: '导出失败（{failed} 个文件没取到），没有生成任何 zip；已回退为复制全文 + 文件路径。',
    en: 'Export failed ({failed} files unreachable) and no zip was written; copied the text and paths instead.',
  },
  'creation.export.files': { zh: '作品目录里的文件', en: 'Files in the work directory' },
  'creation.export.copied': { zh: '已复制全文 · 共 {chars} 字', en: 'Copied {chars} chars' },
  'creation.usage.missing': { zh: '未获取到用量', en: 'Usage unavailable' },
  'creation.usage.real': {
    zh: '输入 {input} · 输出 {output} tokens',
    en: 'Input {input} · output {output} tokens',
  },
  'creation.run.title': { zh: '正在写', en: 'Writing' },
  'creation.run.progress': {
    zh: '第 {chapter} 章 · 共 {units} 章 · 已完成 {done}',
    en: 'Chapter {chapter} of {units} · {done} done',
  },
  'creation.run.phase.running': { zh: '正在生成…', en: 'Generating…' },
  'creation.run.phase.paused': {
    zh: '已停止 · 本次已消耗 {tokens} tokens · 已生成的章节保留',
    en: 'Stopped · {tokens} tokens spent · written chapters are kept',
  },
  'creation.run.phase.failed': {
    zh: '这一章失败了，可以直接重试。',
    en: 'This chapter failed — retry it directly.',
  },
  'creation.run.phase.done': { zh: '全部章节写完了。', en: 'Every chapter is written.' },
  'creation.run.pause': { zh: '停止', en: 'Stop' },
  'creation.run.retry': { zh: '重试这一章', en: 'Retry this chapter' },
  'creation.run.back': { zh: '回到作品', en: 'Back to the work' },
  'creation.run.abortNote': {
    zh: '停止只中断当前回合：已写入的章节留在磁盘上，已花掉的 token 不会退回。',
    en: 'Stop only interrupts the current turn: written chapters stay, spent tokens do not come back.',
  },

  // ─────────────────────────────────────────────────────── 决策卡（`question`）
  // 契约 §40。key 与 web 端同名同义，两端对稿时逐条可直接比；中文 / 英文必须
  // 都写全（`scripts/i18n.test.mjs` 与 `scripts/questions.test.mjs` 都会读）。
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
    zh: '直接写答案',
    en: 'Type an answer',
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
  'question.collapse': {
    zh: '收起（不会提交）',
    en: 'Collapse (never submits)',
  },
  'question.collapsed': {
    zh: '已收起 · 点此展开',
    en: 'Collapsed · tap to expand',
  },
  'question.own.submit': {
    zh: '提交这条回答',
    en: 'Submit this answer',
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
    zh: '单选点一下即提交；多选选好后确认。收起不会提交。',
    en: 'A single choice submits on tap; tick several then confirm. Collapsing never submits.',
  },
  // T1337 — message share links (POST/DELETE /api/share). The phone shows the
  // link in a native Alert with copy / revoke / close; these strings cover the
  // entry, the alert and every failure the daemon can answer with.
  'mobile.share.action': { zh: '分享链接', en: 'Share link' },
  'mobile.share.title': { zh: '分享链接', en: 'Share link' },
  'mobile.share.copy': { zh: '复制链接', en: 'Copy link' },
  'mobile.share.revoke': { zh: '撤销分享', en: 'Revoke share' },
  'mobile.share.revoked': { zh: '已撤销分享', en: 'Share revoked' },
  'mobile.share.failedTitle': { zh: '分享失败', en: 'Share failed' },
  'mobile.share.revokeFailedTitle': { zh: '撤销分享失败', en: 'Revoke failed' },
  'mobile.share.error.notConfigured': {
    zh: '分享服务未配置（未配置 TOS），请联系管理员',
    en: 'Sharing is not configured (TOS is not set up) — ask the host to configure it',
  },
  'mobile.share.error.uploadFailed': {
    zh: '分享链接生成失败（上传到 TOS 失败），请稍后重试',
    en: 'Could not create the share link (upload to TOS failed) — try again later',
  },
  'mobile.share.error.sessionNotFound': {
    zh: '当前会话不存在，无法分享',
    en: 'This conversation no longer exists, so it cannot be shared',
  },
  'mobile.share.error.messageNotFound': {
    zh: '这条消息不存在或已被删除，无法分享',
    en: 'This message no longer exists, so it cannot be shared',
  },
  'mobile.share.error.unauthorized': {
    zh: '登录已失效，无法分享',
    en: 'Session expired — cannot share',
  },
  'mobile.share.error.offline': {
    zh: '还没有连上守护进程，无法分享',
    en: 'Not connected to the daemon — cannot share',
  },
  'mobile.share.error.notFound': {
    zh: '分享接口不可用（服务端不支持分享）',
    en: 'Sharing is unavailable on this daemon',
  },
  'mobile.share.error.invalidResponse': {
    zh: '分享服务返回了无法识别的结果',
    en: 'The share service returned an unreadable response',
  },
  'mobile.share.error.failed': { zh: '分享失败：{message}', en: 'Share failed: {message}' },
  'mobile.share.error.failedGeneric': {
    zh: '分享失败，请稍后重试',
    en: 'Share failed — try again later',
  },
  // The preview page the phone opens after POST /api/share: what the recipient
  // will see, plus the top-right 「分享」 button that opens the system share
  // sheet (the Alert only carried the bare URL).
  'mobile.share.previewTitle': { zh: '分享预览', en: 'Share preview' },
  'mobile.share.send': { zh: '分享', en: 'Share' },
  'mobile.share.previewTruncated': {
    zh: '内容较长，链接页只展示前 512 KiB',
    en: 'Long message — the public page shows only the first 512 KiB',
  },
  'mobile.share.previewNoText': {
    zh: '这条消息没有可展示的文字',
    en: 'This message has no text to show',
  },
  'mobile.share.previewUnavailable': {
    zh: '原消息已不在本机，无法预览内容；链接仍可打开',
    en: 'The original message is no longer on this device — the link still opens',
  },
  'mobile.share.previewFooter': { zh: '由 Nini 分享', en: 'Shared with Nini' },
  // --- C100-011 经典 100 游戏中心（GameCenterScreen / ClassicGameScreen） -----
  'classic.home.title': { zh: '经典 100', en: 'Classic 100' },
  'classic.home.subtitle': {
    zh: '离线可玩 · 0 token · 跨端一致',
    en: 'Offline · 0 tokens · same on every device',
  },
  'classic.ring.label': { zh: '已通关 {cleared}/{total}', en: '{cleared}/{total} cleared' },
  'classic.ring.played': { zh: '玩过 {played}/{live}', en: 'Played {played}/{live}' },
  'classic.search.placeholder': { zh: '搜索游戏', en: 'Search games' },
  'classic.search.empty': { zh: '没有匹配的游戏', en: 'No games match' },
  'classic.daily.title': { zh: '今日挑战', en: 'Today\u2019s challenge' },
  'classic.daily.progress': { zh: '今日 {done}/{total}', en: 'Today {done}/{total}' },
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
  'classic.played.title': { zh: '我玩过的', en: 'Played' },
  'classic.played.empty': { zh: '还没玩过', en: 'Nothing played yet' },
  'classic.played.row': { zh: '{title} · 玩过 {plays} 次', en: '{title} · played {plays}\u00d7' },
  'classic.achievements.title': { zh: '成就', en: 'Achievements' },
  'classic.achievements.empty': { zh: '还没有成就', en: 'No achievements yet' },
  'classic.card.new': { zh: '未玩', en: 'New' },
  'classic.card.saved': { zh: '有存档', en: 'Saved' },
  'classic.card.cleared': { zh: '已通关', en: 'Cleared' },
  'classic.card.plays': { zh: '玩过 {plays} 次', en: 'Played {plays}\u00d7' },
  'classic.detail.back': { zh: '返回', en: 'Back' },
  'classic.player.back': { zh: '返回游戏中心', en: 'Back to Game Center' },
  'classic.player.frameTitle': { zh: '{title} 对局', en: '{title} game' },
  'classic.player.loading': { zh: '加载中…', en: 'Loading\u2026' },
  'classic.player.error': { zh: '游戏加载失败', en: 'The game failed to load' },
  'classic.player.httpError': {
    zh: '游戏加载失败（HTTP {status}）',
    en: 'The game failed to load (HTTP {status})',
  },
  'classic.player.retry': { zh: '重试', en: 'Retry' },
  'classic.player.openBrowser': { zh: '在浏览器打开', en: 'Open in browser' },
};

/**
 * Overrides: NINI_LANG / NINI_UI_LANG (node/tests, explicit) -> setLang()
 * (the persisted user choice) -> system -> zh.
 *
 * `active` is the *user choice* only; an explicit env var still wins so a test
 * or a scripted run can pin the copy even when the device has a stored choice.
 */
let active: Lang | null = null;
const listeners = new Set<() => void>();
const warned = new Set<string>();

function isLang(value: unknown): value is Lang {
  return value === 'zh' || value === 'en';
}

function readEnv(): Lang | null {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  // `NINI_LANG` is the documented knob; `NINI_UI_LANG` is the older spelling the
  // node tests have always used. Either one pins the language for this process.
  const raw = env?.NINI_LANG ?? env?.NINI_UI_LANG;
  return isLang(raw) ? raw : null;
}

/**
 * Chinese unless the phone itself is set to English (matches the web rule). Only
 * a React Native runtime reports a device locale: node (the unit tests) has a
 * `navigator` but no `navigator.product`, so it stays on Chinese.
 */
export function systemLang(): Lang | null {
  const nav = (globalThis as { navigator?: { product?: string } }).navigator;
  if (nav?.product !== 'ReactNative') return null;
  try {
    const locale = new Intl.DateTimeFormat().resolvedOptions().locale;
    if (!locale) return null;
    return /^en\b/i.test(locale) ? 'en' : 'zh';
  } catch {
    return null;
  }
}

export function resolveLang(): Lang {
  return readEnv() ?? systemLang() ?? 'zh';
}

/**
 * Locale tag for date / number formatting. Always derived from the *active copy*
 * language, never from the device locale, so a Chinese UI on an English phone
 * still prints `2026年12月3日`.
 */
export function getLocale(): string {
  return getLang() === 'en' ? 'en-US' : 'zh-CN';
}

export function getLang(): Lang {
  // An explicit env var beats both the stored choice and the system language.
  const env = readEnv();
  if (env) return env;
  if (active === null) active = systemLang() ?? 'zh';
  return active;
}

/**
 * Pin the user's language for this process (`null` = follow the system again).
 * Persistence lives one layer up (`src/lang/runtime.ts`) so this module stays
 * dependency-free and importable by the node tests.
 */
export function setLang(lang: Lang | null): void {
  active = lang;
  for (const listener of listeners) listener();
}

export function subscribeLang(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isDev(): boolean {
  const dev = (globalThis as { __DEV__?: boolean }).__DEV__;
  if (typeof dev === 'boolean') return dev;
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.NODE_ENV !== 'production';
}

/** `{name}` placeholders; unknown ones are left untouched (visible in review). */
export function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]),
  );
}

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
