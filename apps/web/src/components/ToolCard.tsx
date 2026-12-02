import clsx from 'clsx';
import { useState } from 'react';

import { prettyJSON } from '../lib/format';
import type { ToolPart, ToolStatus } from '../lib/types';

const LABELS: Record<ToolStatus, string> = {
  pending: '等待',
  running: '运行中',
  done: '完成',
  error: '失败',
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
          {LABELS[part.state.status]}
        </span>
        {part.state.duration_ms !== undefined && (
          <span className="tool-duration">{part.state.duration_ms}ms</span>
        )}
      </button>
      {open && (
        <div className="tool-body">
          {input && (
            <>
              <div className="tool-label">输入</div>
              <pre>{input}</pre>
            </>
          )}
          {part.state.error && (
            <>
              <div className="tool-label">错误</div>
              <pre className="is-error">{part.state.error}</pre>
            </>
          )}
          {output && (
            <>
              <div className="tool-label">输出</div>
              <pre>{output}</pre>
            </>
          )}
          {!hasBody && <div className="muted small">暂无输出</div>}
        </div>
      )}
    </div>
  );
}
