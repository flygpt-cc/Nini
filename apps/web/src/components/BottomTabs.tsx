import clsx from 'clsx';

import { TABS, type TabId } from '../lib/bottom-tabs';
import { t } from '../lib/i18n';

export interface BottomTabsProps {
  active: TabId;
  /** Called with the tapped tab. The layout owns the state — no routing. */
  onChange(id: TabId): void;
}

/**
 * 底部三 tab —— 对话 / 娱乐 / 创作（T659）。
 *
 * Rendered once in `AppLayout` and hidden by CSS above 901px (`.bottom-tabs` is
 * `display: none` by default, `display: flex` only inside `@media (max-width:
 * 900px)`), so a desktop window keeps its exact pre-change markup and layout.
 *
 * Switching is pure local state: no router navigation, no history entry, no reload.
 */
export function BottomTabs({ active, onChange }: BottomTabsProps) {
  return (
    <nav className="bottom-tabs" role="tablist" aria-label={t('tabs.aria')} data-tab={active}>
      {TABS.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            className={clsx('bottom-tab', selected && 'is-active')}
            data-testid={tab.testID}
            onClick={() => onChange(tab.id)}
          >
            <span className="bottom-tab-glyph" aria-hidden="true">
              {tab.glyph}
            </span>
            <span className="bottom-tab-label">{t(tab.labelKey)}</span>
          </button>
        );
      })}
    </nav>
  );
}
