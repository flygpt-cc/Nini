/**
 * T780 — settings search: one index derived from the page's own items.
 *
 * The page now has six sections and dozens of rows; a user looks for a row by
 * what it is *called* (zh or en) or by a short pinyin initial (`yy` → 语言).
 * So:
 *
 *   - every row's **title and hint come from the i18n keys the page already
 *     renders** (`labelKey` / `hintKey`) — no second copy of the sentence lives
 *     here; both languages are indexed regardless of the current UI language;
 *   - only the extra **keyword aliases** are declared here (the one shared list
 *     the card asked for: App and Web should agree on it — this file is the Web
 *     copy; the App side is a recorded cross-module gap for this card);
 *   - `target` is the CSS selector of the DOM row the page highlights when the
 *     user presses Enter / clicks a result. A target that is not on screen in
 *     the current section still switches the section first (`section`).
 *
 * Pure, dependency-free beyond `i18n` + `settingsSections`, so the node test can
 * compile it directly.
 */

import { MESSAGES, t } from './i18n';
import { SETTINGS_SECTIONS, type SettingsSection } from './settingsSections';

export interface SettingsSearchItem {
  id: string;
  section: SettingsSection;
  /** Existing i18n key of the row title — never retyped copy. */
  labelKey: string;
  /** Existing i18n key of the one-line hint (indexed, shown under the title). */
  hintKey?: string;
  /** Extra aliases: zh synonyms, English synonyms, pinyin initials. */
  keywords: readonly string[];
  /** Selector of the row/block the jump highlights. */
  target: string;
  /** T1301: super-admin-only control inside a visible section (e.g. restart). */
  superAdminOnly?: boolean;
}

export const SETTINGS_SEARCH_ITEMS: readonly SettingsSearchItem[] = [
  {
    id: 'appearance.theme',
    section: 'appearance',
    labelKey: 'settings.appearance.theme',
    hintKey: 'settings.appearance.themeHint',
    keywords: [
      '外观',
      '主题',
      '深色',
      '浅色',
      '暗色',
      '跟随系统',
      'theme',
      'appearance',
      'dark',
      'light',
      'system',
      'zt',
    ],
    target: '[data-testid="settings-appearance-theme"]',
  },
  {
    id: 'appearance.language',
    section: 'appearance',
    labelKey: 'settings.appearance.language',
    hintKey: 'settings.appearance.languageHint',
    keywords: [
      '外观',
      '语言',
      '中文',
      '英文',
      '界面语言',
      'language',
      'lang',
      'chinese',
      'english',
      'ui',
      'yy',
    ],
    target: '[data-testid="settings-appearance-language"]',
  },
  {
    id: 'storage.retention',
    section: 'storage',
    labelKey: 'settings.localRetention.title',
    hintKey: 'settings.localRetention.summary',
    keywords: [
      '存储',
      '本地保留期',
      '保留期',
      '保留',
      '清理',
      '过期',
      '历史',
      '本地',
      'retention',
      'local',
      'history',
      'evict',
      'storage',
      'blq',
      'bl',
    ],
    target: '[data-testid="settings-retention-row"]',
  },
  {
    id: 'storage.permanent',
    section: 'storage',
    labelKey: 'settings.localRetention.permanent',
    hintKey: 'settings.localRetention.permanentHint',
    keywords: ['存储', '永久保留', '永久', '不清理', 'permanent', 'keep', 'forever', 'yjbl'],
    target: '[data-testid="settings-retention-permanent"]',
  },
  {
    id: 'storage.cache',
    section: 'storage',
    labelKey: 'settings.localCache.title',
    hintKey: 'settings.localCache.summary',
    keywords: [
      '存储',
      '本地容量',
      '容量',
      '缓存',
      '上限',
      '磁盘',
      '空间',
      'cache',
      'size',
      'limit',
      'local',
      'disk',
      'rl',
      'hc',
    ],
    target: '[data-testid="settings-cache-cap"]',
  },
  {
    id: 'connectors.mcp',
    section: 'connectors',
    labelKey: 'connectors.mcp.servers',
    keywords: [
      '连接器',
      'MCP',
      'MCP 服务器',
      '服务器',
      '工具',
      'server',
      'servers',
      'tools',
      'mcp',
      'fwq',
    ],
    target: '[data-testid="settings-mcp"]',
  },
  {
    id: 'connectors.hosts',
    section: 'connectors',
    labelKey: 'settings.hosts.title',
    hintKey: 'settings.hosts.hint',
    keywords: [
      '连接器',
      '远程主机',
      '主机',
      '地址簿',
      '远程机器',
      'hosts',
      'remote hosts',
      'machines',
      'host',
    ],
    target: '[data-testid="settings-hosts"]',
  },
  {
    id: 'import.sessions',
    section: 'import',
    labelKey: 'settings.tab.import',
    hintKey: 'connectors.import.body',
    keywords: [
      '导入',
      'opencode',
      '历史会话',
      '会话导入',
      '迁移',
      'import',
      'sessions',
      'history',
      'dr',
    ],
    target: '[data-testid="settings-import"]',
  },
  {
    id: 'identity.files',
    section: 'identity',
    labelKey: 'settings.tab.identity',
    hintKey: 'connectors.identity.body',
    keywords: [
      '身份',
      '身份文件',
      '编辑身份',
      '删除身份',
      'IDENTITY.md',
      'SOUL.md',
      'USER.md',
      'MEMORY.md',
      'identity',
      'soul',
      'user',
      'memory',
      'sf',
    ],
    target: '[data-testid="settings-identity"]',
  },
  {
    id: 'service.logs',
    section: 'service',
    labelKey: 'connectors.service.workspaces',
    keywords: ['服务', '日志', '工作区', 'service', 'logs', 'workspaces', 'rz', 'gzz'],
    target: '[data-testid="service-logs"]',
  },
  {
    id: 'service.pairing',
    section: 'service',
    labelKey: 'settings.pairing.title',
    hintKey: 'settings.pairing.subtitle',
    keywords: [
      '服务',
      '配对',
      '配对管理',
      '配对码',
      '中继',
      '生成码',
      '轮换密钥',
      '撤销',
      'pairing',
      'relay',
      'code',
      'rotate',
      'revoke',
      'pd',
    ],
    target: '[data-testid="settings-pairing-admin"]',
  },
  {
    id: 'service.guestPolicy',
    section: 'service',
    labelKey: 'settings.guestPolicy.title',
    hintKey: 'settings.guestPolicy.subtitle',
    keywords: [
      '服务',
      '访客',
      '访客权限',
      '权限',
      '审批',
      'guest',
      'policy',
      'permission',
      'approval',
      'fk',
      'fq',
    ],
    target: '[data-testid="settings-guest-policy"]',
  },
  {
    id: 'service.remoteMachines',
    section: 'service',
    labelKey: 'settings.service.remoteMachines',
    hintKey: 'settings.service.remoteMachinesHint',
    keywords: [
      '服务',
      '远程机器',
      '我连别人',
      '地址簿',
      '配对码',
      'remote machines',
      'machines',
      'pairing',
      'yj',
    ],
    target: '[data-testid="settings-pairing-row"]',
  },
  {
    id: 'service.cacheClear',
    section: 'service',
    labelKey: 'settings.danger.cache',
    hintKey: 'settings.danger.cacheHint',
    keywords: [
      '服务',
      '清空界面缓存',
      '清理缓存',
      '界面缓存',
      '缓存',
      'clear ui cache',
      'clear cache',
      'cache',
      'ui',
      'qqhc',
    ],
    target: '[data-testid="settings-cache-clear"]',
  },
  {
    id: 'service.restart',
    section: 'service',
    labelKey: 'settings.danger.restart',
    hintKey: 'settings.danger.restartHint',
    keywords: ['服务', '重启服务', '重启', 'restart', 'service', 'cq'],
    target: '[data-testid="settings-restart"]',
    superAdminOnly: true,
  },
];

export interface SettingsSearchResult {
  id: string;
  section: SettingsSection;
  sectionLabel: string;
  label: string;
  hint: string;
  target: string;
}

function entryText(key: string | undefined, lang: 'zh' | 'en'): string {
  if (!key) return '';
  const entry = MESSAGES[key];
  if (!entry) return '';
  return entry[lang] ?? entry.zh ?? '';
}

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/[\s\u3000·\-_/]+/g, ' ')
    .trim();
}

function sectionLabelKey(section: SettingsSection): string {
  return SETTINGS_SECTIONS.find((item) => item.key === section)?.labelKey ?? '';
}

/** Both languages + section titles + the shared aliases, one haystack. */
function haystackOf(item: SettingsSearchItem): string {
  const parts: string[] = [];
  const sectionKey = sectionLabelKey(item.section);
  for (const lang of ['zh', 'en'] as const) {
    parts.push(entryText(item.labelKey, lang));
    parts.push(entryText(item.hintKey, lang));
    parts.push(entryText(sectionKey, lang));
  }
  parts.push(item.keywords.join(' '));
  return normalize(parts.join(' '));
}

/** A hidden section or super-admin-only row: never listed for a non-super admin. */
function superAdminOnly(item: SettingsSearchItem): boolean {
  return item.superAdminOnly === true || item.section === 'import' || item.section === 'identity';
}

/** Every token must appear somewhere (so `pairing code` narrows to 配对). */
export function searchSettings(
  query: string,
  options: { superAdmin?: boolean } = {},
): SettingsSearchResult[] {
  const text = normalize(query);
  if (!text) return [];
  const tokens = text.split(' ').filter(Boolean);
  const superAdmin = options.superAdmin !== false;
  return SETTINGS_SEARCH_ITEMS.filter((item) => {
    if (!superAdmin && superAdminOnly(item)) return false;
    const haystack = haystackOf(item);
    return tokens.every((token) => haystack.includes(token));
  }).map((item) => ({
    id: item.id,
    section: item.section,
    sectionLabel: t(sectionLabelKey(item.section)),
    label: t(item.labelKey),
    hint: item.hintKey ? t(item.hintKey) : '',
    target: item.target,
  }));
}

/** What Enter does: jump to the first result, if any. */
export function firstSearchHit(
  query: string,
  options: { superAdmin?: boolean } = {},
): SettingsSearchResult | null {
  return searchSettings(query, options)[0] ?? null;
}

/** Does the input hold a query at all? (Empty input renders no list/empty line.) */
export function hasSearchQuery(query: string): boolean {
  return normalize(query).length > 0;
}
