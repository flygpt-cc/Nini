/**
 * T1341: `remark-gfm` with the mdast autolink transform disabled on engines that
 * cannot parse regex lookbehind assertions.
 *
 * Why: `mdast-util-gfm-autolink-literal` runs a transform whose four regexes use
 * lookbehind (`(?<![\da-z])…`). Regex lookbehind is Safari 16.4+. On an older
 * macOS WKWebView:
 *
 *   - with Vite 8's default `safari16.4` target the regex literal ships as-is,
 *     so the **entire bundle fails to parse** → silent white screen;
 *   - with our `safari14` target the bundler turns it into `new RegExp("(?<!…)")`,
 *     which parses but throws a `SyntaxError` the first time a markdown message
 *     renders (the transform runs on every `remarkGfm` parse) → React unmounts
 *     → white screen again.
 *
 * The micromark GFM tokenizer already produces every autolink literal in the
 * common cases (URLs, `www.`, emails, `mailto:` / `xmpp:`), which is what the
 * transform would otherwise re-scan from plain text nodes. We strip the mdast
 * transform so the lookbehind pattern is never constructed. Modern engines are
 * handled the same way on purpose: one code path, and the result is verified by
 * `apps/web/scripts/boot-diag.test.mjs` (autolinks still become links).
 */
import remarkGfm from 'remark-gfm';

interface TransformExtension {
  transforms?: unknown[];
  extensions?: unknown[];
}

interface DataOwner {
  data(): { fromMarkdownExtensions?: unknown[] };
}

const stripTransforms = (extension: unknown): void => {
  if (Array.isArray(extension)) {
    for (const item of extension) stripTransforms(item);
    return;
  }
  if (!extension || typeof extension !== 'object') return;
  const candidate = extension as TransformExtension;
  if (Array.isArray(candidate.transforms)) {
    candidate.transforms = candidate.transforms.filter((fn) => {
      // Every GFM mdast extension except autolink-literal has no transforms.
      // Keep anything that is not a function just in case, drop function
      // transforms (the only one is `transformGfmAutolinkLiterals`).
      return typeof fn !== 'function';
    });
  }
  if (Array.isArray(candidate.extensions)) {
    for (const nested of candidate.extensions) stripTransforms(nested);
  }
};

const applyRemarkGfm = remarkGfm as unknown as (this: unknown, ...args: unknown[]) => void;

export default function remarkGfmCompat(this: unknown, ...args: unknown[]): void {
  const self = this as DataOwner;
  applyRemarkGfm.apply(self, args);
  const extensions = self.data().fromMarkdownExtensions;
  if (!Array.isArray(extensions)) return;
  for (const extension of extensions) stripTransforms(extension);
}
