/**
 * The settings page's **information architecture**, as data.
 *
 * T762（2026-12-13）— 用户拍板「Web 设置页对齐 App」。分区清单现在与
 * `apps/mobile/src/screens/SettingsScreen.tsx` 的 `TABS` 同序：
 *
 *   外观 / 存储 / 连接器 / 导入 / 身份 / 服务
 *
 * 与 T822 ② 的差异（以及为什么改）：
 *
 *   1. **左栏整列已删除**（T761 已在 App 上删掉）。左栏上的 语言 / 主题 只是
 *      **跳转**，控件本来就在「外观」里——删掉 rail 不丢任何入口。
 *   2. **没有独立的「危险操作」分区**。App 把危险 / 低频项按语义放回各自的段：
 *      清缓存 / 重启 → 服务；永久保留 → 存储；删除身份 → 身份。因此 T822 的
 *      「危险只有一个家」规则被用户的对齐决定**取代**。保留的安全性质不变：
 *      每条仍是**两步确认**，且同一设置项在整页只渲染**一个**控件。
 *   3. **配对入口在「服务」段**（App 的 `settings-pairing-row`），不再是左栏卡片。
 *      配对管理（码列表 / 生成码 / 轮换密钥）属于 T800，另起一卡。
 *
 * `?tab=<section>` deep links keep working: an unknown value (including the
 * retired `danger`) falls back to the **first** section (`appearance`).
 *
 * 与 App 同序这条规则由 `scripts/settings-sections-parity.test.mjs` 守着：
 * 它直接读 App 的 `TABS` 常量来比对，两端再分叉就会在该测试里变红。
 *
 * Pure and dependency-free on purpose: the node tests compile this one file.
 */

export type SettingsSection =
  'appearance' | 'storage' | 'connectors' | 'import' | 'identity' | 'service';

export interface SettingsSectionLink {
  key: SettingsSection;
  /** i18n key of the tab label (both languages must define it). */
  labelKey: string;
}

/** The one ordered list both the tabs and the deep-link parser read. */
export const SETTINGS_SECTIONS: readonly SettingsSectionLink[] = [
  { key: 'appearance', labelKey: 'settings.tab.appearance' },
  { key: 'storage', labelKey: 'settings.tab.storage' },
  { key: 'connectors', labelKey: 'settings.tab.connectors' },
  { key: 'import', labelKey: 'settings.tab.import' },
  { key: 'identity', labelKey: 'settings.tab.identity' },
  { key: 'service', labelKey: 'settings.tab.service' },
];

/**
 * T1301 — restart / identity / import are super-admin settings. The two
 * sections below carry that requirement; `service` stays visible because it
 * holds the logs / cache controls, and only its restart row is gated.
 */
export const SUPER_ADMIN_SECTIONS: readonly SettingsSection[] = ['import', 'identity'];

/**
 * The one client-side rule for "is this caller a super admin": host or admin.
 * A missing `actor_role` (old daemon / not yet answered) fails closed, matching
 * `canManagePairings` (§49.5). The server is the real gate (`403 admin_required`);
 * this only keeps a member from seeing controls that would refuse them.
 */
export function isSuperAdminRole(actorRole: unknown): boolean {
  return actorRole === 'host' || actorRole === 'admin';
}

export function canAccessSection(section: SettingsSection, actorRole: unknown): boolean {
  return isSuperAdminRole(actorRole) || !SUPER_ADMIN_SECTIONS.includes(section);
}

/** The sections this caller may see, in the same order as SETTINGS_SECTIONS. */
export function visibleSettingsSections(actorRole: unknown): readonly SettingsSectionLink[] {
  if (isSuperAdminRole(actorRole)) return SETTINGS_SECTIONS;
  return SETTINGS_SECTIONS.filter((section) => !SUPER_ADMIN_SECTIONS.includes(section.key));
}

/**
 * The section `?tab=` names, or the first section for anything unknown.
 * With an explicit `actorRole`, a hidden section falls back to the first
 * legal one instead of painting a tab the caller cannot see.
 */
export function sectionFrom(
  value: string | null | undefined,
  actorRole?: unknown,
): SettingsSection {
  const found = SETTINGS_SECTIONS.find((section) => section.key === value);
  const key = found ? found.key : SETTINGS_SECTIONS[0].key;
  // `arguments.length > 1` distinguishes an explicit role (even `undefined`,
  // which fails closed) from the legacy one-argument call.
  if (arguments.length > 1 && !canAccessSection(key, actorRole)) {
    return SETTINGS_SECTIONS[0].key;
  }
  return key;
}

/** Does this tab render the 存储类 settings? (`appearance` must answer false.) */
export function sectionHoldsStorage(key: SettingsSection): boolean {
  return key === 'storage';
}
