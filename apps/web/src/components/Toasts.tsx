import { useEffect } from 'react';
import clsx from 'clsx';

import { t } from '../lib/i18n';
import { useStore } from '../store/useStore';
import type { Toast } from '../store/events';

const AUTO_DISMISS_MS: Record<Toast['kind'], number> = {
  info: 6000,
  success: 5000,
  error: 12000,
};

function ToastItem({ item, dismiss }: { item: Toast; dismiss: (id: number) => void }) {
  useEffect(() => {
    const ms = AUTO_DISMISS_MS[item.kind] ?? 6000;
    const timer = setTimeout(() => dismiss(item.id), ms);
    return () => clearTimeout(timer);
  }, [item.id, item.kind, dismiss]);

  return (
    <div className={clsx('toast', `toast-${item.kind}`)}>
      <span className="toast-text">{item.text}</span>
      {item.href && (
        <a className="toast-link" href={item.href} target="_blank" rel="noopener">
          {t('agents.auth.open')}
        </a>
      )}
      <button
        type="button"
        className="toast-close"
        onClick={() => dismiss(item.id)}
        aria-label={t('toast.close')}
      >
        ×
      </button>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((state) => state.toasts);
  const dismiss = useStore((state) => state.dismissToast);
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((item) => (
        <ToastItem key={item.id} item={item} dismiss={dismiss} />
      ))}
    </div>
  );
}
