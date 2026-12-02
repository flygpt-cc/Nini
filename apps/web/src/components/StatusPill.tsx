import clsx from 'clsx';

import { t } from '../lib/i18n';
import type { ConnState } from '../lib/types';

const LABEL_KEY: Record<ConnState, string> = {
  idle: 'status.connection.idle',
  connecting: 'status.connection.connecting',
  connected: 'status.connection.connected',
  reconnecting: 'status.connection.reconnecting',
  disconnected: 'status.connection.disconnected',
  error: 'status.connection.error',
};

export function StatusPill({
  status,
  seq,
  detail,
}: {
  status: ConnState;
  seq: number;
  detail?: string;
}) {
  const label = t(LABEL_KEY[status]);
  return (
    <div
      className={clsx('pill', `pill-${status}`)}
      title={detail ?? label}
      role="status"
      aria-label={t('status.aria', {
        label,
        seq: seq ? t('status.aria.seq', { seq }) : '',
      })}
    >
      <span className="pill-dot" aria-hidden="true" />
      <span className="pill-label">{label}</span>
      <span className="pill-seq">seq {seq}</span>
    </div>
  );
}
