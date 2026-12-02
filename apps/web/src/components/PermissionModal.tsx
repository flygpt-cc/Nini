import { useEffect, useState } from 'react';

import { prettyJSON } from '../lib/format';
import { useStore } from '../store/useStore';

/**
 * One pending permission at a time, queue order = arrival order.
 * After a decision is submitted the buttons lock; the final "who approved it"
 * line comes from the `permission.resolved` event (and a toast).
 */
export function PermissionModal() {
  const entry = useStore((state) => state.permissions.find((item) => !item.decision));
  const resolvePermission = useStore((state) => state.resolvePermission);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    setSubmitted(false);
  }, [entry?.request.id]);

  if (!entry) return null;
  const request = entry.request;
  const disabled = submitted || entry.submitting === true;

  const decide = (decision: 'allow' | 'deny') => {
    setSubmitted(true);
    void resolvePermission(request.id, decision);
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="permission-title"
    >
      <div className="modal">
        <div className="modal-eyebrow">需要你的批准</div>
        <h2 id="permission-title">{request.title}</h2>
        <div className="modal-meta">
          <span className="tag">{request.tool}</span>
          <span className="muted">会话 {request.session || '—'}</span>
        </div>
        <div className="modal-label">参数</div>
        <pre className="modal-payload">{prettyJSON(request.payload) || '（无参数）'}</pre>
        <div className="modal-actions">
          <button
            type="button"
            className="btn ghost"
            disabled={disabled}
            onClick={() => decide('deny')}
          >
            拒绝
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={disabled}
            onClick={() => decide('allow')}
          >
            允许
          </button>
        </div>
        <p className="modal-hint">
          {submitted
            ? '已提交，等待 service 确认…'
            : '任一端都可审批；审批人（cli / web / mobile）会记录在事件里，超时由系统拒绝。'}
        </p>
      </div>
    </div>
  );
}
