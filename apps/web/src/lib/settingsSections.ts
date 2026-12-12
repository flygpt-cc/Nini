/**
 * T822 ② — the settings page's **information architecture**, as data.
 *
 * Seven sections, in the order the page renders them. Two rules this list
 * encodes (and the node test pins):
 *
 *   1. **外观 is only 主题 / 语言.** 存储类（本地保留期 / 本地容量）live in their
 *      own `storage` section: they have nothing to do with how the console
 *      looks, and mixing them made 「外观」 a junk drawer.
 *   2. **危险 / 低频 has one home.** `danger` holds 清空网页缓存 / 永久保留 /
 *      清空主机清单 / 删除身份 / 重启服务入口. Every other section that used to
 *      own one of those controls now *jumps* there (or, for 重启服务, to the
 *      `/insights` card that owns the confirmed action) — a second control for
 *      the same setting on the same screen is what this task removes.
 *
 * `?tab=<section>` deep links keep working: an unknown value falls back to the
 * **first** section (`appearance`), which is also the cold start.
 *
 * Pure and dependency-free on purpose: the node test compiles this one file.
 */

export type SettingsSection =
  | 'appearance'
  | 'storage'
  | 'connectors'
  | 'import'
  | 'identity'
  | 'service'
  | 'danger';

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
  { key: 'danger', labelKey: 'settings.tab.danger' },
];

/** The section `?tab=` names, or the first section for anything unknown. */
export function sectionFrom(value: string | null | undefined): SettingsSection {
  const found = SETTINGS_SECTIONS.find((section) => section.key === value);
  return found ? found.key : SETTINGS_SECTIONS[0].key;
}

/** Does this tab render the 存储类 settings? (`appearance` must answer false.) */
export function sectionHoldsStorage(key: SettingsSection): boolean {
  return key === 'storage';
}

/** Does this tab render the danger actions? (Only one section may.) */
export function sectionHoldsDanger(key: SettingsSection): boolean {
  return key === 'danger';
}
