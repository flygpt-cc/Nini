import clsx from 'clsx';
import { useState } from 'react';

import { formatClock, prettyJSON, timeAgo, toolArgSummary } from '../lib/format';
import { approvalLabelKey, APPROVED_ICON } from '../lib/approval';
import { t } from '../lib/i18n';
import type { ToolPart, ToolStatus } from '../lib/types';

const LABEL_KEY: Record<ToolStatus, string> = {
  pending: 'tool.waiting',
  running: 'status.session.running',
  done: 'tool.done',
  error: 'tool.failed',
  // Not 「失败」: nothing broke, the call was refused (contract §21).
  denied: 'tool.denied',
};

/** Legacy parts persisted with the placeholder name still read 「工具调用」. */
function toolTitle(name: string): string {
  const trimmed = (name ?? '').trim();
  return !trimmed || trimmed === 'tool' ? t('tool.fallback') : trimmed;
}

export function ToolCard({ part, time }: { part: ToolPart; time?: string }) {
  const [open, setOpen] = useState(part.state.status === 'error' || part.state.status === 'denied');
  const input = prettyJSON(part.state.input);
  const output = prettyJSON(part.state.output);
  const summary = toolArgSummary(part.state.input);
  const hasBody = Boolean(input || output || part.state.error);
  // §4 `approved`: a human allow leaves a trace on the tool row (in-memory,
  // lost on reload — see lib/approval.ts). Not a status: it sits beside one.
  const approvedKey = approvalLabelKey(part.state.approved);

  return (
    <div className={clsx('tool', `tool-${part.state.status}`)}>
      <button
        type="button"
        className="tool-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="tool-caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="tool-icon" aria-hidden="true">
          ⚙
        </span>
        <span className="tool-name">{toolTitle(part.tool)}</span>
        {summary && (
          <span className="tool-summary" title={summary}>
            {summary}
          </span>
        )}
        {/* A folded tool run hides every message header, so each card keeps its
            own wall clock (the run header only shows the first→last span). */}
        {time && (
          <time className="tool-time" dateTime={time} title={timeAgo(time)}>
            {formatClock(time)}
          </time>
        )}
        <span className={clsx('tool-status', `is-${part.state.status}`)}>
          {t(LABEL_KEY[part.state.status])}
        </span>
        {approvedKey && part.state.approved && (
          <span
            className="tool-approved"
            data-approved={part.state.approved}
            title={t(approvedKey)}
          >
            <span aria-hidden="true">{APPROVED_ICON}</span> {t(approvedKey)}
          </span>
        )}
        {part.state.duration_ms !== undefined && (
          <span className="tool-duration">{part.state.duration_ms}ms</span>
        )}
      </button>
      {open && (
        <div className="tool-body">
          {input && (
            <>
              <div className="tool-label">{t('tool.input')}</div>
              <pre>{input}</pre>
            </>
          )}
          {part.state.error && (
            <>
              <div className="tool-label">{t('tool.error')}</div>
              <pre className="is-error">{part.state.error}</pre>
            </>
          )}
          {output && (
            <>
              <div className="tool-label">{t('tool.output')}</div>
              <pre>{output}</pre>
            </>
          )}
          {!hasBody && <div className="muted small">{t('tool.empty')}</div>}
        </div>
      )}
    </div>
  );
}
