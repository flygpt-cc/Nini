import { useEffect, useState } from 'react';

import { listenDesktop } from '../lib/desktop';
import {
  loadDesktopRecent,
  selectProject,
  type DesktopRecent,
  type RecentProject,
} from '../lib/desktopProjects';
import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';
import { BrandMark } from './BrandMark';
import { ModeSwitch } from './ModeSwitch';
import { RemoteSheet } from './RemoteSheet';

/**
 * First launch inside a **host window without a project** (`projectSelected:
 * false`). Not an onboarding wizard: the same top bar as the console, then one
 * card — choose a folder or reopen a recent project.
 *
 * Choosing is what starts the daemon (the shell boots the service and replaces
 * this window). Until then nothing is running, and the top bar says so.
 */
export function HostSetup() {
  const notify = useStore((state) => state.notify);
  const [recent, setRecent] = useState<DesktopRecent>({ projects: [], machines: [] });
  const [loaded, setLoaded] = useState(false);
  /** `'picker'` or the path being opened; `null` = idle. */
  const [busy, setBusy] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    void loadDesktopRecent().then((next) => {
      if (!alive) return;
      setRecent(next);
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  // The tray's 「连接远程…」 must work before a project is chosen too.
  useEffect(() => {
    let teardown: (() => void) | undefined;
    let alive = true;
    void listenDesktop('nini://remote-entry', () => setSheetOpen(true)).then((off) => {
      if (alive) teardown = off;
      else off();
    });
    return () => {
      alive = false;
      teardown?.();
    };
  }, []);

  const choose = async (path?: string) => {
    if (busy) return;
    setBusy(path ?? 'picker');
    const result = await selectProject(path);
    setBusy(null);
    if (result.status === 'failed') {
      const detail = result.message.trim();
      notify(
        detail ? `${t('project.failed')}${detail}` : t('project.failed').trim(),
        'error',
      );
    }
    // `opened`: the shell boots the daemon and replaces this window.
  };

  const row = (project: RecentProject) => (
    <li key={project.path}>
      <button
        type="button"
        className="host-setup-recent"
        disabled={busy !== null}
        onClick={() => void choose(project.path)}
        title={project.path}
      >
        <span className="host-setup-recent-name">{project.name}</span>
        <span className="host-setup-recent-path">{project.path}</span>
        <span className="host-setup-recent-action">
          {busy === project.path ? t('project.opening') : t('project.open')}
        </span>
      </button>
    </li>
  );

  return (
    <div className="host-setup">
      <header className="topbar">
        <div className="brand">
          <BrandMark size="sm" />
          <span className="brand-name">Nini</span>
        </div>
        <div className="topbar-right">
          <ModeSwitch active="host" onPick={(target) => target === 'client' && setSheetOpen(true)} />
          <span className="badge host-setup-role" data-window-mode="host">
            <span className="mode-badge-dot" aria-hidden="true" />
            {t('mode.switch.host')}
          </span>
          <span className="badge host-setup-noproject">{t('project.none')}</span>
        </div>
      </header>

      <div className="host-setup-body">
        <div className="host-setup-card">
          <h1>{t('project.title')}</h1>
          <p className="muted">{t('project.body')}</p>
          <button
            type="button"
            id="host-setup-choose"
            className="btn primary block"
            disabled={busy !== null}
            onClick={() => void choose()}
          >
            {busy === 'picker' ? t('project.opening') : t('project.choose')}
          </button>

          <div className="host-setup-recents">
            <h2>{t('project.recent')}</h2>
            {!loaded ? null : recent.projects.length === 0 ? (
              <p className="muted small">{t('project.recentEmpty')}</p>
            ) : (
              <ul>{recent.projects.map(row)}</ul>
            )}
          </div>
        </div>
      </div>

      <RemoteSheet open={sheetOpen} onClose={() => setSheetOpen(false)} />
    </div>
  );
}
