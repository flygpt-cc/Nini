/**
 * Unified diff → side-by-side (two-column) row model (T1367).
 *
 * 用户要求：「提交详情采用左右两两对比」。后端 `/api/git/commit` 仍只返回
 * unified diff 字符串，所以这里做纯计算：把 unified diff 拆成「整行跨两列」
 * 的 meta / hunk 行，以及左右各一个单元格的 change 行。
 *
 * 规则：
 *
 *   * 文件元信息（`diff --git` / `index` / `---` / `+++` / `rename` /
 *     `Binary files` / `\ No newline` 等）与 hunk 头 `@@ -a,b +c,d @@` 是
 *     整行跨两列的行；
 *   * hunk 头解析并重置旧/新行号（`@@ -a,b +c,d @@` 省略行数时默认 1）；
 *   * 上下文行左右同一内容，各带对应的旧行号与新行号；
 *   * 连续变更块里，删除行按索引与新增行左右配对：左侧 kind=`del` 旧行号、
 *     右侧 kind=`add` 新行号；多出来的删除行右侧为 `empty`（空占位），多出来
 *     的新增行左侧为 `empty`；
 *   * 畸形行 / 畸形 hunk 头不抛异常；CRLF / 单独 CR 先归一化成 LF；空字符串
 *     返回空数组。
 *
 * 判定顺序与 `src/lib/diffLines.ts` 的 `classifyLine` 保持一致（meta / hunk
 * 先判，再判 `+` / `-`），但不 import 它：测试用 node 的类型剥离直接加载本文件，
 * 相对 import 必须带扩展名而仓库 tsconfig 不允许 `.ts` 扩展名，所以这里保持
 * 零依赖、自包含。
 */

export type SplitSideKind = 'add' | 'del' | 'context' | 'empty';

/** One side of a change row (left = old, right = new). */
export interface SplitDiffSide {
  kind: SplitSideKind;
  /** Old line number on the left, new line number on the right; null for `empty`. */
  line: number | null;
  /** Line body without the unified-diff prefix (`+` / `-` / leading space). */
  text: string;
}

/** A file meta or hunk header row: shown full-width across both columns. */
export interface SplitMetaRow {
  kind: 'meta' | 'hunk';
  text: string;
}

/** One side-by-side comparison row. Both sides are always present (possibly empty). */
export interface SplitChangeRow {
  kind: 'change';
  left: SplitDiffSide;
  right: SplitDiffSide;
}

export type SplitDiffRow = SplitMetaRow | SplitChangeRow;

/** File-level metadata emitted by git outside hunks. */
const META_PREFIXES = [
  'diff --git ',
  'index ',
  'old mode ',
  'new mode ',
  'deleted file mode ',
  'new file mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  'Binary files ',
];

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface HunkStart {
  oldStart: number;
  newStart: number;
}

function isMetaLine(line: string): boolean {
  if (line.startsWith('--- ') || line.startsWith('+++ ')) return true;
  if (line.startsWith('\\ No newline')) return true;
  for (const prefix of META_PREFIXES) {
    if (line.startsWith(prefix)) return true;
  }
  return false;
}

function parseHunkHeader(line: string): HunkStart | null {
  const match = HUNK_HEADER.exec(line);
  if (!match) return null;
  const oldStart = Number(match[1]);
  const newStart = Number(match[3]);
  if (!Number.isFinite(oldStart) || !Number.isFinite(newStart)) return null;
  return { oldStart, newStart };
}

function emptySide(): SplitDiffSide {
  return { kind: 'empty', line: null, text: '' };
}

/**
 * Split a unified diff into side-by-side rows.
 *
 * Never throws: any line that does not look like a hunk header, meta or
 * `+`/`-` line is rendered as a context row (numbers still advance) so a
 * malformed diff stays visible instead of breaking the window.
 */
export function splitDiff(text: string): SplitDiffRow[] {
  if (typeof text !== 'string' || text === '') return [];
  let normalized = text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n');
  // A single trailing newline terminates the last content line; it is not an
  // extra blank context row.
  if (normalized.endsWith('\n')) normalized = normalized.slice(0, -1);
  if (normalized === '') return [];

  const rows: SplitDiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let pendingDel: SplitDiffSide[] = [];
  let pendingAdd: SplitDiffSide[] = [];

  const flush = () => {
    if (pendingDel.length === 0 && pendingAdd.length === 0) return;
    const count = Math.max(pendingDel.length, pendingAdd.length);
    for (let i = 0; i < count; i += 1) {
      rows.push({
        kind: 'change',
        left: pendingDel[i] ?? emptySide(),
        right: pendingAdd[i] ?? emptySide(),
      });
    }
    pendingDel = [];
    pendingAdd = [];
  };

  for (const line of normalized.split('\n')) {
    if (line.startsWith('@@')) {
      flush();
      const hunk = parseHunkHeader(line);
      if (hunk) {
        oldLine = hunk.oldStart;
        newLine = hunk.newStart;
      }
      // Even a malformed hunk header is a full-width row, never an exception.
      rows.push({ kind: 'hunk', text: line });
      continue;
    }
    if (isMetaLine(line)) {
      flush();
      rows.push({ kind: 'meta', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      pendingAdd.push({ kind: 'add', line: newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-')) {
      pendingDel.push({ kind: 'del', line: oldLine, text: line.slice(1) });
      oldLine += 1;
      continue;
    }
    // Context row: unified diff prefixes it with a space; tolerate a missing
    // space on malformed input rather than throwing the line away.
    flush();
    const body = line.startsWith(' ') ? line.slice(1) : line;
    rows.push({
      kind: 'change',
      left: { kind: 'context', line: oldLine, text: body },
      right: { kind: 'context', line: newLine, text: body },
    });
    oldLine += 1;
    newLine += 1;
  }

  flush();
  return rows;
}
