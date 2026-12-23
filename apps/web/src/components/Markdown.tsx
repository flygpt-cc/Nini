import clsx from 'clsx';
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useContext,
  type ReactElement,
  type ReactNode,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';

import { codeCopyText } from '../lib/copySource';
import {
  findBareLocalPaths,
  localFileTarget,
  localFileTargetFromCode,
} from '../lib/localFileLink';
import {
  LocalFileLinkContext,
  useOpenLocalFile,
  type OpenLocalFile,
} from '../lib/localFileLinkContext';
import remarkGfmCompat from '../lib/remarkGfmCompat';
import { CopyButton } from './CopyButton';

const REMARK_PLUGINS = [remarkGfmCompat];

/** True while rendering the contents of a fenced code block. */
const InCodeBlockContext = createContext(false);

function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return '';
}

function bareLink(text: string, open: OpenLocalFile): ReactNode {
  const parts = findBareLocalPaths(text);
  if (parts.length === 0) return text;
  const out: ReactNode[] = [];
  let cursor = 0;
  parts.forEach((part, index) => {
    if (part.start > cursor) out.push(text.slice(cursor, part.start));
    out.push(
      <button
        key={`file-link-${index}-${part.start}`}
        type="button"
        className="file-link"
        data-file-link={part.path}
        title={part.path}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          open(part.path);
        }}
      >
        {part.text}
      </button>,
    );
    cursor = part.end;
  });
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}

function linkifyChildren(children: ReactNode, open: OpenLocalFile | null): ReactNode {
  if (!open) return children;
  return Children.map(children, (child) => {
    if (typeof child === 'string') return bareLink(child, open);
    if (!isValidElement(child)) return child;
    if (
      child.type === A ||
      child.type === Code ||
      child.type === Pre ||
      (typeof child.type === 'string' &&
        ['a', 'code', 'button', 'pre'].includes(child.type))
    ) {
      return child;
    }
    const element = child as ReactElement<{ children?: ReactNode; 'data-file-link'?: string }>;
    if (element.props && 'data-file-link' in element.props) return child;
    if (element.props.children === undefined) return child;
    return cloneElement(element, undefined, linkifyChildren(element.props.children, open));
  });
}

/** Markdown link: local file links open the read-only preview. */
function A({ href, children }: { href?: string; children?: ReactNode }) {
  const open = useOpenLocalFile();
  const target = localFileTarget(href);
  if (target) {
    if (!open) {
      return <span className="file-link is-static">{children}</span>;
    }
    return (
      <button
        type="button"
        className="file-link"
        data-file-link={target}
        title={target}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          open(target);
        }}
      >
        {children}
      </button>
    );
  }
  return <a href={href}>{children}</a>;
}

/** Inline code containing a strong file path (`file://`, `/abs`, `~/…`) opens it. */
function Code({ className, children }: { className?: string; children?: ReactNode }) {
  const open = useOpenLocalFile();
  const inBlock = useContext(InCodeBlockContext);
  const target = inBlock ? null : localFileTargetFromCode(nodeText(children));
  if (target && open) {
    return (
      <code
        className={clsx(className, 'file-link file-link-inline')}
        data-file-link={target}
        role="button"
        tabIndex={0}
        title={target}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          open(target);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open(target);
          }
        }}
      >
        {children}
      </code>
    );
  }
  return <code className={className}>{children}</code>;
}

/**
 * Every fenced block gets its own copy button.
 *
 * The button is a **sibling** of `<pre>` inside a positioned wrapper, not a
 * child: `.md pre` scrolls horizontally, so an absolutely positioned child would
 * scroll away with the code. The payload comes from the rendered children
 * (`codeCopyText`), which keeps only text — the `language-*` class is a hint,
 * not part of the code.
 */
function Pre({ children }: { children?: ReactNode }) {
  const text = codeCopyText(children);
  const body = <InCodeBlockContext.Provider value={true}>{children}</InCodeBlockContext.Provider>;
  if (!text) return <pre>{body}</pre>;
  return (
    <div className="code-block">
      <pre>{body}</pre>
      <CopyButton text={text} code className="code-copy" />
    </div>
  );
}

function P({ children }: { children?: ReactNode }) {
  const open = useOpenLocalFile();
  return <p>{linkifyChildren(children, open)}</p>;
}

function Li({ children }: { children?: ReactNode }) {
  const open = useOpenLocalFile();
  return <li>{linkifyChildren(children, open)}</li>;
}

function Td({ children }: { children?: ReactNode }) {
  const open = useOpenLocalFile();
  return <td>{linkifyChildren(children, open)}</td>;
}

function Th({ children }: { children?: ReactNode }) {
  const open = useOpenLocalFile();
  return <th>{linkifyChildren(children, open)}</th>;
}

function makeHeading(Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6') {
  return function Heading({ children }: { children?: ReactNode }) {
    const open = useOpenLocalFile();
    return <Tag>{linkifyChildren(children, open)}</Tag>;
  };
}

const H1 = makeHeading('h1');
const H2 = makeHeading('h2');
const H3 = makeHeading('h3');
const H4 = makeHeading('h4');
const H5 = makeHeading('h5');
const H6 = makeHeading('h6');

function Blockquote({ children }: { children?: ReactNode }) {
  const open = useOpenLocalFile();
  return <blockquote>{linkifyChildren(children, open)}</blockquote>;
}

const COMPONENTS: Components = {
  a: A,
  code: Code,
  pre: Pre,
  p: P,
  li: Li,
  td: Td,
  th: Th,
  h1: H1,
  h2: H2,
  h3: H3,
  h4: H4,
  h5: H5,
  h6: H6,
  blockquote: Blockquote,
};

/**
 * GFM markdown; code highlighting is intentionally left to CSS (no highlighter dep).
 * Memoised on `text`: a streaming delta only re-parses the part it belongs to.
 *
 * T1378: local file links (`file://`, absolute, `~/`, relative file paths),
 * bare paths in prose and inline-code paths become buttons that call the
 * console's `LocalFileLinkContext` handler (the read-only preview dialog).
 * `disableFileLinks` turns that off — the preview dialog renders markdown with
 * it so a file link inside a preview cannot open another dialog recursively.
 */
export const Markdown = memo(function Markdown({
  text,
  disableFileLinks = false,
}: {
  text: string;
  disableFileLinks?: boolean;
}) {
  const open = useOpenLocalFile();
  const effective = disableFileLinks ? null : open;
  return (
    <div className="md">
      <LocalFileLinkContext.Provider value={effective}>
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={COMPONENTS}>
          {text}
        </ReactMarkdown>
      </LocalFileLinkContext.Provider>
    </div>
  );
});
