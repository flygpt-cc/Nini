/**
 * T822 ② — the two building blocks of the settings page's information
 * architecture.
 *
 * `InfoHint` keeps every 说明文案 **one line**: the short summary is what the
 * row shows, and the long explanation (the paragraph that used to sit under
 * every row and push the page to four different densities) is folded into a
 * `ⓘ` disclosure that is **closed by default**. One click opens it; it is a
 * real `<button aria-expanded>` so a keyboard opens it too.
 *
 * `DangerAction` is the one shape every 危险 / 低频 action takes: a row with a
 * label, a one-line hint, and a **two-step confirm** — the first press only arms
 * the action (`确认` appears next to `取消`), the second press runs it. No
 * `window.confirm` (it cannot be styled, cannot be read by a screenshot and
 * blocks the event loop), and no single-click destructive action.
 *
 * Both are dependency-light and render on the server, so a node test can pin
 * their default (closed / unarmed) markup with `react-dom/server`.
 */

import { useState } from 'react';

export function InfoHint({
  summary,
  detail,
  moreLabel,
  testId,
}: {
  /** What the row shows: one line, short. */
  summary: string;
  /** The long explanation, folded into `ⓘ`. Omitted ⇒ no disclosure at all. */
  detail?: string;
  /** Accessible name of the `ⓘ` button (e.g. 「详细说明」). */
  moreLabel: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="settings-hint" data-testid={testId}>
      <span className="settings-hint-line muted small" title={summary}>
        {summary}
      </span>
      {detail ? (
        <button
          type="button"
          className="settings-info-btn"
          aria-expanded={open}
          aria-label={moreLabel}
          title={moreLabel}
          data-testid={testId ? `${testId}-more` : undefined}
          onClick={() => setOpen((value) => !value)}
        >
          <span aria-hidden="true">ⓘ</span>
        </button>
      ) : null}
      {detail && open ? (
        <p
          className="settings-hint-detail muted small"
          data-testid={testId ? `${testId}-detail` : undefined}
        >
          {detail}
        </p>
      ) : null}
    </div>
  );
}

export function DangerAction({
  label,
  hint,
  actionLabel,
  confirmLabel,
  cancelLabel,
  confirmQuestion,
  busy = false,
  onConfirm,
  testId,
}: {
  label: string;
  hint: string;
  /** The first press: arms the action, runs nothing. */
  actionLabel: string;
  confirmLabel: string;
  cancelLabel: string;
  /** e.g. 「确认重启服务？」 — shown while armed. */
  confirmQuestion: string;
  busy?: boolean;
  onConfirm: () => void;
  testId: string;
}) {
  const [armed, setArmed] = useState(false);
  return (
    <div className="settings-row settings-danger-row" data-testid={testId}>
      <div className="settings-row-text">
        <span className="settings-row-label">{label}</span>
        <span className="settings-danger-hint muted small" title={hint}>
          {hint}
        </span>
      </div>
      {armed ? (
        <div className="settings-danger-confirm" data-testid={`${testId}-confirm`}>
          <span className="settings-danger-question">{confirmQuestion}</span>
          <button
            type="button"
            className="btn small danger"
            disabled={busy}
            data-testid={`${testId}-go`}
            onClick={() => {
              setArmed(false);
              onConfirm();
            }}
          >
            {confirmLabel}
          </button>
          <button
            type="button"
            className="btn small ghost"
            data-testid={`${testId}-cancel`}
            onClick={() => setArmed(false)}
          >
            {cancelLabel}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn small ghost"
          disabled={busy}
          data-testid={`${testId}-action`}
          onClick={() => setArmed(true)}
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}
