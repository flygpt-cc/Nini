import { useState } from 'react';

import { t } from '../lib/i18n';
import { policyScopeName, policyShortText, policySummaryText } from '../lib/permissionScope';
import type { PolicyNotice } from '../lib/types';

/** One row per tool; more than three tool kinds fold into a `… +N 类工具` line. */
const MAX_ROWS = 3;

function stamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function SummaryRow({ notice }: { notice: PolicyNotice }) {
  const [open, setOpen] = useState(false);
  const full = policySummaryText(notice.tool, notice.scope, notice.count);
  return (
    <div className="policy-row">
      <button
        type="button"
        className="policy-notice"
        data-policy-notice="1"
        data-policy-summary="1"
        data-tool={notice.tool ?? ''}
        data-scope={notice.scope}
        data-count={notice.count}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        title={`${full} · ${t('approval.policyRecent', { n: notice.recent.length })}`}
      >
        {/* Both forms are in the DOM; `data-policy-float="compact"` swaps the
            sentence for 「bash ×5」 when the gutter is too narrow for it. */}
        <span className="policy-text">{full}</span>
        <span className="policy-text policy-text-short">
          {policyShortText(notice.tool, notice.count)}
        </span>
        <span className="policy-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
      </button>
      {open && (
        <ul className="policy-detail">
          {notice.recent.map((item, index) => (
            <li key={`${item.ts}-${index}`}>
              <span>{stamp(item.ts)}</span>
              <span>{policyScopeName(notice.tool, item.scope)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The turn's auto-approvals, folded into at most three quiet rows (the rest is
 * a fold line). This is deliberately not a card: a granted scope can serve a
 * dozen tool calls and the transcript must stay readable.
 */
export function PolicySummary({ notices }: { notices: PolicyNotice[] }) {
  if (notices.length === 0) return null;
  const shown = notices.slice(0, MAX_ROWS);
  const hidden = notices.length - shown.length;
  return (
    <div className="policy-summary" role="status">
      {/* 2026-12-25: the rows live in `.policy-float`, absolutely positioned in
          the blank gutter left of the 880px column — see `.policy-summary` in
          index.css. The outer box stays in the transcript for DOM order (it
          follows the turn's last row) but takes zero height. */}
      <div className="policy-float">
        {shown.map((notice) => (
          <SummaryRow key={notice.id} notice={notice} />
        ))}
        {hidden > 0 && (
          <div className="policy-notice policy-more" data-policy-more={hidden}>
            <span className="policy-text">{t('approval.policyMore', { n: hidden })}</span>
            <span className="policy-text policy-text-short">
              {t('approval.policyMoreShort', { n: hidden })}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
