import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** GFM markdown; code highlighting is intentionally left to CSS (no highlighter dep). */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
    </div>
  );
}
