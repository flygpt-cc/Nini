import clsx from 'clsx';
import { useEffect, useState } from 'react';

import { loadConnectionForm } from '../lib/api';
import {
  desktopBoot,
  focusClientWindow,
  loadClientWindow,
  loadPairings,
  openPairing,
  pairingTarget,
  type ClientWindowState,
  type Pairing,
} from '../lib/desktop';
import { t } from '../lib/i18n';
import { currentWindowMode, identityOf, remotePanelRows } from '../lib/mode';
import { useStore } from '../store/useStore';

/** `2026-12-03T12:34:00Z` → `12-03 12:34`; an unusable date says 未使用. */
function formatLastUsed(value: string): string {
  if (!value) return t('machines.never');
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return t('machines.never');
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * The single identity chip of the top bar.
 *
 * It replaces the two badges the bar used to carry (`远程 · 1KE6A5` **and**
 * `中继 · leodemac-mini`), because both were saying the same thing. One click
 * opens the machine switcher: the way back to an already-paired remote lives
 * there, so a host window can always return to the machine it came from.
 */
export function ModeBadge({ onOpenMachines }: { onOpenMachines?: () => void } = {}) {
  const mode = currentWindowMode();
  const server = useStore((state) => state.server);
  const relayMachine = useStore((state) => state.relayMachine);
  const connectionMode = useStore((state) => state.connectionMode);
  const boot = desktopBoot();
  // The live store wins; the bootstrap may carry a hint (the shell and the
  // screenshot harness can describe a relay without opening a socket).
  const hintedMode =
    boot?.connectionMode === 'relay'
      ? 'relay'
      : boot?.connectionMode === 'direct'
        ? 'direct'
        : null;
  const effectiveMode = connectionMode ?? hintedMode;
  const effectiveMachine = relayMachine ?? boot?.relayMachine;

  // A plain browser has no window role. A connected relay/direct console still
  // gets the identity chip (the old separate relay badge did); anything else
  // stays desktop-only.
  if (!mode && effectiveMode !== 'relay' && effectiveMode !== 'direct') return null;

  const form = loadConnectionForm();
  const projectCandidates = [boot?.project, server?.workspace, boot?.workspace];
  const project =
    projectCandidates.find(
      (value): value is string => typeof value === 'string' && value.startsWith('/'),
    ) ||
    projectCandidates.find(
      (value): value is string => typeof value === 'string' && value.length > 0,
    ) ||
    '';
  const remoteHost = form?.mode === 'direct' ? hostOf(form.baseUrl) : '';
  const identity = identityOf({
    mode: mode ?? 'client',
    project,
    machine: boot?.machine,
    relayMachine: effectiveMachine,
    connectionMode: effectiveMode,
    directHost: remoteHost,
  });
  const prefix =
    identity.kind === 'host'
      ? t('mode.switch.host')
      : identity.kind === 'relay'
        ? t('mode.relay')
        : identity.kind === 'direct'
          ? t('mode.direct')
          : t('mode.switch.client');
  const fallbackName = identity.kind === 'relay' ? t('app.relayPending') : '';
  const name = identity.name || fallbackName;
  const label = name ? `${prefix} · ${name}` : prefix;
  const title =
    identity.kind === 'relay'
      ? t('app.relayBadgeTitle')
      : identity.kind === 'direct'
        ? t('machines.pairedHint')
        : t('machines.aria');

  return (
    <button
      type="button"
      id="mode-badge"
      className={clsx(
        'identity-chip chip',
        identity.kind === 'relay' && 'badge-relay',
        `identity-chip-${identity.kind}`,
      )}
      data-window-mode={mode ?? undefined}
      data-identity={identity.kind}
      aria-haspopup="dialog"
      aria-label={title}
      title={title}
      onClick={() => onOpenMachines?.()}
    >
      <span className="identity-chip-dot" aria-hidden="true" />
      <span className="identity-chip-label">{label}</span>
    </button>
  );
}

export interface RemotePrefill {
  relayUrl?: string;
  machine?: string;
}

/**
 * 「远程机器」 — the panel behind the host window's 「远程」 segment and the
 * identity chip. Order is fixed (contract in `docs/DESKTOP-MODES.md`):
 *
 *   1. the open client window (`↗ <machine>（已打开）`) — focus, never re-seed;
 *   2. up to eight pairings (`machine · 已配对/已过期 · 最近使用`) — open or focus;
 *   3. 「用配对码连接…」 — the existing pairing-code sheet.
 *
 * A closed client window is re-opened with the pairing's code **and** token, so
 * `本机 → 远程` lands back on the same machine instead of an empty form.
 */
export function MachineSwitcher({
  open,
  onClose,
  onOpenPairing,
}: {
  open: boolean;
  onClose: () => void;
  onOpenPairing: (prefill?: RemotePrefill) => void;
}) {
  const notify = useStore((state) => state.notify);
  const [pairings, setPairings] = useState<Pairing[]>([]);
  const [client, setClient] = useState<ClientWindowState>({
    open: false,
    label: '',
    machine: '',
  });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState('');

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoaded(false);
    void Promise.all([loadPairings(), loadClientWindow()])
      .then(([nextPairings, nextClient]) => {
        if (!alive) return;
        setPairings(nextPairings);
        setClient(nextClient);
        setLoaded(true);
      })
      .catch(() => {
        if (!alive) return;
        setPairings([]);
        setClient({ open: false, label: '', machine: '' });
        setLoaded(true);
        notify(t('machines.loadFailed'), 'error');
      });
    return () => {
      alive = false;
    };
  }, [open, notify]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const rows = remotePanelRows({
    openMachine: client.open ? client.machine || t('mode.switch.client') : '',
    pairings,
  });

  const fail = (prefix: string, message: string) => {
    const detail = message.trim();
    notify(detail ? `${prefix}${detail}` : prefix.trim(), 'error');
  };

  const focusOpen = async (key: string) => {
    setBusy(key);
    const result = await focusClientWindow();
    setBusy('');
    if (!result.ok) {
      fail(t('machines.focusFailed'), result.message);
      return;
    }
    onClose();
  };

  const openPaired = async (pairing: Pairing, key: string) => {
    // The same machine is already open: just bring it forward (no reload).
    if (client.open && client.machine && client.machine === pairing.machine) {
      await focusOpen(key);
      return;
    }
    const target = pairingTarget(pairing);
    if (!target) {
      // Expired / legacy row: prefill the relay and ask for a new pairing code.
      onClose();
      onOpenPairing({ relayUrl: pairing.relayUrl, machine: pairing.machine });
      return;
    }
    setBusy(key);
    const result = await openPairing(pairing);
    setBusy('');
    if (!result.ok) {
      fail(t('machines.failed'), result.message);
      return;
    }
    onClose();
  };

  return (
    <>
      <button className="machines-scrim" aria-label={t('machines.close')} onClick={onClose} />
      <div
        className="machines-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t('machines.title')}
      >
        <div className="machines-head">
          <div>
            <h2>{t('machines.title')}</h2>
            <p className="muted small">{t('machines.aria')}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={t('machines.close')}
          >
            ×
          </button>
        </div>

        <div className="machines-list" role="list">
          {!loaded && <p className="muted small">{t('app.connecting.restore')}</p>}
          {loaded && pairings.length === 0 && !client.open && (
            <p className="muted small">{t('machines.empty')}</p>
          )}
          {rows.map((row) => {
            if (row.kind === 'open') {
              return (
                <button
                  key="open"
                  type="button"
                  role="listitem"
                  className="machine-row is-open"
                  title={t('machines.openHint')}
                  disabled={busy === 'open'}
                  onClick={() => void focusOpen('open')}
                >
                  <span className="machine-row-name">
                    <span aria-hidden="true">↗</span> {row.machine}
                  </span>
                  <span className="machine-row-state is-open">{t('machines.openHint')}</span>
                </button>
              );
            }
            if (row.kind === 'paired') {
              return (
                <button
                  key={row.id}
                  type="button"
                  role="listitem"
                  className={clsx('machine-row', row.state === 'expired' && 'is-expired')}
                  title={
                    row.state === 'expired' ? t('machines.expiredHint') : t('machines.pairedHint')
                  }
                  disabled={busy === row.id}
                  onClick={() => {
                    const pairing = pairings.find((entry) => entry.id === row.id);
                    if (pairing) void openPaired(pairing, row.id);
                  }}
                >
                  <span className="machine-row-name">{row.machine}</span>
                  <span className="machine-row-meta">
                    <span className={clsx('machine-row-state', `is-${row.state}`)}>
                      {row.state === 'expired' ? t('pairing.expired') : t('pairing.paired')}
                    </span>
                    <span className="machine-row-used">
                      {t('machines.lastUsed', { when: formatLastUsed(row.lastUsedAt) })}
                    </span>
                  </span>
                </button>
              );
            }
            return (
              <button
                key="connect"
                type="button"
                role="listitem"
                className="machine-row is-connect"
                onClick={() => {
                  onClose();
                  onOpenPairing();
                }}
              >
                <span className="machine-row-name">
                  <span aria-hidden="true">＋</span> {t('machines.connect')}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </>
  );
}
