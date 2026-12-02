import clsx from 'clsx';
import { useState } from 'react';

import { prettyJSON } from '../lib/format';
import { t } from '../lib/i18n';
import type { ToolPart, ToolStatus } from '../lib/types';

const LABEL_KEY: Record<ToolStatus, string> = {
  pending: 'tool.waiting',
  running: 'status.session.running',
  done: 'tool.done',
  error: 'tool.failed',
};

export function ToolCard({ part }: { part: ToolPart }) {
  const [open, setOpen] = useState(part.state.status === 'error');
  const input = prettyJSON(part.state.input);
  const output = prettyJSON(part.state.output);
  const hasBody = Boolean(input || output || part.state.error);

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
        <span className="tool-name">{part.tool}</span>
        <span className={clsx('tool-status', `is-${part.state.status}`)}>
          {t(LABEL_KEY[part.state.status])}
        </span>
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
