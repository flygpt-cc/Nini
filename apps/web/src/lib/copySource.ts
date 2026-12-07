/**
 * Where a copy takes its text from (no React, no store).
 *
 * The rule on every surface: copy the **source**, not the pixels. A message's
 * `text` parts hold the wire text verbatim (`parse.ts` does not transform it),
 * so an assistant reply is copied as the markdown the model produced — fences,
 * `**bold**`, `- list`, link targets and all. Reading the rendered DOM instead
 * (`innerText` / `textContent`) would lose the syntax, collapse whitespace,
 * and sweep in neighbours that are *not* the message: the role label, the
 * relative time, the `2 341 tokens` usage chip, steer chips, tool-run summaries.
 *
 * Code blocks are extracted from the rendered `<pre><code>` children: only the
 * text node is kept, so the `language-ts` class (a syntax hint, not content)
 * never ends up on the clipboard.
 *
 * Pure and dependency-free (type-only imports) so `scripts/copy.test.mjs` can
 * drive it directly.
 */

import type { MessageData, Part } from './types';

/** Concatenated raw text of a message body, with leading/trailing blanks cut. */
export function messageCopyText(parts: ReadonlyArray<Part | undefined> | null | undefined): string {
  const chunks: string[] = [];
  for (const part of parts ?? []) {
    if (part?.type === 'text' && part.text) chunks.push(part.text);
  }
  return chunks.join('\n\n').trim();
}

/**
 * The copy affordance's payload, or `null` when the block has no body.
 *
 * A tool-only assistant message folds into a `⚙ n 次工具调用` run and a pure
 * reasoning message has no prose: both return `null`, and the row renders no
 * copy button at all (an action that copies `''` is worse than no action).
 */
export function messageCopyAction(
  parts: ReadonlyArray<Part | undefined> | null | undefined,
): string | null {
  const text = messageCopyText(parts);
  return text ? text : null;
}

/**
 * A failed turn's payload: the machine code and the provider/model it died on.
 * Those *are* the error block's content (it has no parts), and they are already
 * language-neutral — nothing here is a rendered chip or a timestamp.
 */
export function errorCopyText(data: MessageData | null | undefined): string | null {
  const code = (data?.error ?? '').trim();
  if (!code) return null;
  const model = (data?.model ?? data?.provider_id ?? '').trim();
  return model ? `${code} · ${model}` : code;
}

/**
 * Text content of a rendered code element tree (React children / hast-ish
 * nodes). Strings and numbers are content; anything with `props.children`
 * (an element) is visited for its children only, so attributes such as
 * `className="language-rust"` are never part of the copied text.
 */
export function codeCopyText(children: unknown): string | null {
  const text = childrenText(children).trim();
  return text ? text : null;
}

function childrenText(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(childrenText).join('');
  if (typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: unknown } }).props;
    return childrenText(props?.children);
  }
  return '';
}
