/**
 * Unified-diff line classification — the single source both the git diff window
 * (`GitDiffWindow`) and the file panel's `<DiffView>` (`FilePanel`) read from.
 *
 * 用户缺陷报告（2026-12-10）：「diff 要按行着色，用常规 git 对比配色」。
 * 原来的 `FilePanel` 里有一套朴素的 `line.startsWith('+')` / `startsWith('-')`
 * 判定，会把 unified diff 的 `+++ b/path` 当新增行、`--- a/path` 当删除行；
 * `GitDiffWindow` 更是把整段 diff 塞进一个 `<pre>`，完全没有行级信息。
 *
 * 这里只做「一行属于哪一类」的纯计算，不碰 DOM、不碰主题；颜色由 CSS 的
 * `.diff-line.is-<kind>` 决定。判定顺序刻意先判 meta/hunk 再判 +/-，因为
 * file header 的 `--- ` / `+++ ` 本身就以 `-` / `+` 开头。
 */

export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'context';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** git 输出的文件级元信息（都在 hunk 之外，逐行独立可判）。 */
const META_PREFIXES = [
  'diff --git ',
  'index ',
  'old mode ',
  'new mode ',
  'deleted file mode ',
  'new file mode ',
  'similarity index ',
  'rename from ',
  'rename to ',
  'Binary files ',
];

/**
 * Classify one physical diff line (already `\r`-free).
 *
 * `--- ` / `+++ ` are checked before the `-` / `+` branches: they are file
 * headers, not removed/added lines. A real added line whose body starts with
 * `++ ` shows up as `++++ x` (prefix `+` + body `+++ x`), which still starts
 * with `+` but not with `+++ `, so it lands in `add` as intended.
 */
export function classifyLine(line: string): DiffLineKind {
  for (const prefix of META_PREFIXES) {
    if (line.startsWith(prefix)) return 'meta';
  }
  if (line.startsWith('--- ') || line.startsWith('+++ ')) return 'meta';
  if (line.startsWith('@@ ') || line.startsWith('@@\t')) return 'hunk';
  if (line.startsWith('\\ No newline')) return 'meta';
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'context';
}

/**
 * Split a unified diff into one entry per physical line, keeping empty lines.
 *
 * Empty input yields no lines at all (not one blank line). Trailing newlines are
 * **not** trimmed: `'a\n\n'` is three lines, so the rendered line count stays
 * aligned with the source text. CRLF (and lone CR) are normalised to LF before
 * the `\r` can take part in classification.
 */
export function classifyDiff(text: string): DiffLine[] {
  if (text === '') return [];
  const normalized = text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n');
  return normalized.split('\n').map((line) => ({ kind: classifyLine(line), text: line }));
}
