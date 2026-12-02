import clsx from 'clsx';

import type { ConnState } from '../lib/types';

const LABELS: Record<ConnState, string> = {
  idle: '未连接',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  disconnected: '已断开',
  error: '连接失败',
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
  return (
    <div
      className={clsx('pill', `pill-${status}`)}
      title={detail ?? LABELS[status]}
      role="status"
      aria-label={`连接状态：${LABELS[status]}${seq ? `，seq ${seq}` : ''}`}
    >
      <span className="pill-dot" aria-hidden="true" />
      <span className="pill-label">{LABELS[status]}</span>
      <span className="pill-seq">seq {seq}</span>
    </div>
  );
}
