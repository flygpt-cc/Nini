/**
 * Server-side directory picker for "add project".
 *
 * A browser cannot give the daemon an absolute path from a native dialog, so the
 * daemon lists its own directories (`/api/browse`) and this modal navigates one
 * level at a time. `onPick(path)` returns the chosen absolute directory; the
 * caller fills the form's path field (the text input stays editable).
 */

import { useCallback, useEffect, useState } from 'react';

import { t } from '../lib/i18n';
import { useLang } from '../lib/useLang';
import { useStore } from '../store/useStore';

interface DirEntry {
  name: string;
  path: string;
}

interface BrowsePayload {
  path?: string;
  parent?: string | null;
  home?: string;
  dirs?: DirEntry[];
}

export function FolderPicker({
  initial,
  onPick,
  onClose,
}: {
  initial?: string;
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  useLang();
  const transport = useStore((state) => state.transport);
  const [path, setPath] = useState(initial ?? '');
  const [parent, setParent] = useState<string | null>(null);
  const [home, setHome] = useState('');
  const [dirs, setDirs] = useState<DirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(
    async (target?: string) => {
      if (!transport) return;
      setLoading(true);
      setError('');
      try {
        const query = target ? `?path=${encodeURIComponent(target)}` : '';
        const raw = await transport.transport.request<BrowsePayload>('GET', `/api/browse${query}`);
        setPath(raw.path ?? '');
        setParent(raw.parent ?? null);
        setHome(raw.home ?? '');
        setDirs(Array.isArray(raw.dirs) ? raw.dirs : []);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLoading(false);
      }
    },
    [transport],
  );

  useEffect(() => {
    void load(initial);
  }, [load, initial]);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="modal folder-picker"
        role="dialog"
        aria-modal="true"
        aria-label={t('project.browse.title')}
        onMouseDown={(event) => event.stopPropagation()}
        data-testid="folder-picker"
      >
        <div className="folder-head">
          <h2>{t('project.browse.title')}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={t('action.close')}>
            ×
          </button>
        </div>
        <code className="folder-path" data-testid="folder-path">
          {path || '…'}
        </code>
        <div className="modal-actions">
          <button
            type="button"
            className="btn small ghost"
            disabled={!parent}
            onClick={() => void load(parent ?? undefined)}
          >
            {t('project.browse.up')}
          </button>
          <button type="button" className="btn small ghost" disabled={!home} onClick={() => void load(home)}>
            {t('project.browse.home')}
          </button>
          <button
            type="button"
            className="btn small primary"
            disabled={!path}
            data-testid="folder-pick"
            onClick={() => onPick(path)}
          >
            {t('project.browse.pick')}
          </button>
        </div>
        {loading ? (
          <p className="muted small">{t('project.browse.loading')}</p>
        ) : error ? (
          <p className="folder-error">{t('project.browse.failed', { message: error })}</p>
        ) : dirs.length === 0 ? (
          <p className="muted small">{t('project.browse.empty')}</p>
        ) : (
          <ul className="folder-list">
            {dirs.map((dir) => (
              <li key={dir.path}>
                <button type="button" onClick={() => void load(dir.path)} data-testid={`folder-${dir.name}`}>
                  <span aria-hidden="true">▸</span> {dir.name}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
