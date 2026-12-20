import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';

import { codeCopyText } from '../lib/copySource';
import remarkGfmCompat from '../lib/remarkGfmCompat';
import { CopyButton } from './CopyButton';

const REMARK_PLUGINS = [remarkGfmCompat];

/**
 * Every fenced block gets its own copy button.
 *
 * The button is a **sibling** of `<pre>` inside a positioned wrapper, not a
 * child: `.md pre` scrolls horizontally, so an absolutely positioned child would
 * scroll away with the code. The payload comes from the rendered children
 * (`codeCopyText`), which keeps only text — the `language-*` class is a hint,
 * not part of the code.
 */
const COMPONENTS: Components = {
  pre({ children }) {
    const text = codeCopyText(children);
    if (!text) return <pre>{children}</pre>;
    return (
      <div className="code-block">
        <pre>{children}</pre>
        <CopyButton text={text} code className="code-copy" />
      </div>
    );
  },
};

/**
 * GFM markdown; code highlighting is intentionally left to CSS (no highlighter dep).
 * Memoised on `text`: a streaming delta only re-parses the part it belongs to.
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
