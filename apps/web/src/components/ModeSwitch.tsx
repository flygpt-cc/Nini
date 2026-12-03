import clsx from 'clsx';

import { t } from '../lib/i18n';
import type { WindowMode } from '../lib/mode';

/**
 * `本机 | 远程` — the primary way to move between the two window roles.
 *
 * It is a *switch between windows*, not a mode toggle for this one: a desktop
 * window is fixed at creation (`docs/DESKTOP-MODES.md`). The parent decides what
 * picking the other side does (host → remote sheet, client → focus the host).
 *
 * Rendered only inside the desktop shell (`modeSwitchView()` gate).
 */
export function ModeSwitch({
  active,
  onPick,
  disabled = false,
}: {
  active: WindowMode;
  onPick: (target: WindowMode) => void;
  disabled?: boolean;
}) {
  return (
    <div
      className="seg mode-switch-topbar"
      role="group"
      aria-label={t('mode.switch')}
      data-window-mode={active}
    >
      <button
        type="button"
        id="mode-switch-host"
        className={clsx('seg-btn', active === 'host' && 'is-active')}
        aria-pressed={active === 'host'}
        title={t('mode.switch.toHost')}
        disabled={disabled}
        onClick={() => onPick('host')}
      >
        {t('mode.switch.host')}
      </button>
      <button
        type="button"
        id="mode-switch-remote"
        className={clsx('seg-btn', active === 'client' && 'is-active')}
        aria-pressed={active === 'client'}
        title={t('mode.switch.toRemote')}
        disabled={disabled}
        onClick={() => onPick('client')}
      >
        {t('mode.switch.client')}
      </button>
    </div>
  );
}
