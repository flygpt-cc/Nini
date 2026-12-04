/**
 * A deliberately small, dependency-free Markdown parser for chat replies.
 *
 * The web console renders assistant text with `react-markdown`; the phone must
 * not pull a parser + AST stack into the bundle, so this module covers the
 * subset chat models actually emit:
 *
 *   - ATX headings `#` … `###`
 *   - unordered / ordered lists (indented, nested by two spaces per level)
 *   - fenced code blocks (``` ``` ``` / `~~~`, optional language), closed or not
 *   - block quotes `>`
 *   - GFM tables (header row + delimiter row + body rows, `:--` alignment)
 *   - inline code, bold, italic, strikethrough, links
 *
 * Everything is a pure function so `scripts/markdown.test.mjs` can run the exact
 * code the app ships (compiled by the workspace `tsc`).
 *
 * Boundaries, on purpose:
 *   - task lists, footnotes, HTML, images, setext headings: not parsed;
 *   - `*` emphasis does not nest inside `**` (the inner text is kept verbatim);
 *   - a paragraph keeps its single newlines (chat replies use them as breaks)
 *     instead of joining them into one line like CommonMark does;
 *   - only `http(s)://` links become links; anything else (`mailto:`, relative
 *     paths, bare domains) renders as its label text and never calls `Linking`.
 */

export type HeadingLevel = 1 | 2 | 3;

export interface HeadingBlock {
  type: 'heading';
  level: HeadingLevel;
  text: string;
}

export interface ParagraphBlock {
  type: 'paragraph';
  text: string;
}

export interface CodeBlock {
  type: 'code';
  /** Fence marker as written (``` or ~~~, at least three). */
  fence: string;
  /** First word of the info string, e.g. `ts`; may be empty. */
  lang: string;
  text: string;
  /** False while streaming: the closing fence has not arrived yet. */
  closed: boolean;
}

export interface ListItem {
  /** Raw item text (inline markdown still to be parsed by the renderer). */
  text: string;
  /** Nesting level, 0-based (two spaces or one tab per level, capped at 3). */
  depth: number;
}

export interface ListBlock {
  type: 'list';
  ordered: boolean;
  /** First number of an ordered list (`3.` starts at 3); 1 for bullets. */
  start: number;
  items: ListItem[];
}

export interface QuoteBlock {
  type: 'quote';
  /** Quoted lines joined with `\n`, `>` prefixes stripped. */
  text: string;
}

export interface DividerBlock {
  type: 'divider';
}

/** GFM column alignment; `null` means "no marker" (renderer falls back to left). */
export type TableAlign = 'left' | 'center' | 'right';

/**
 * A GFM table. Cells are parsed inline at parse time (not raw strings like the
 * other blocks) so `**a**` / `` `x` `` inside a cell cost nothing per render.
 *
 * Every `rows` entry has exactly `header.length` cells: short rows are padded
 * with an empty cell and long rows are truncated, like cmark-gfm.
 */
export interface TableBlock {
  type: 'table';
  header: InlineToken[][];
  align: (TableAlign | null)[];
  rows: InlineToken[][][];
}

export type Block =
  HeadingBlock | ParagraphBlock | CodeBlock | ListBlock | QuoteBlock | DividerBlock | TableBlock;

export type InlineToken =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; text: string }
  | { type: 'em'; text: string }
  | { type: 'del'; text: string }
  | { type: 'link'; text: string; href: string };

/* ------------------------------------------------------------------ constants */

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,3})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/;
const LIST_ITEM = /^([ \t]*)([-*+]|(\d{1,9})[.)])[ \t]+(.*)$/;
const BLOCK_START =
  /^( {0,3}(`{3,}|~{3,})| {0,3}#{1,3}[ \t]| {0,3}>| {0,3}[-*+][ \t]| {0,3}\d{1,9}[.)][ \t])/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const SAFE_HREF = /^https?:\/\/[^\s]+$/i;
const MAX_LIST_DEPTH = 3;

/** True only for `http(s)` URLs — the only hrefs the app will open. */
export function isExternalHref(href: string): boolean {
  return SAFE_HREF.test(href.trim());
}

/* -------------------------------------------------------------------- inline */

function findClosing(text: string, delim: string, from: number): number {
  let index = from;
  while (index < text.length) {
    const hit = text.indexOf(delim, index);
    if (hit === -1) return -1;
    if (text[hit - 1] === '\\') {
      index = hit + delim.length;
      continue;
    }
    return hit;
  }
  return -1;
}

/** `_` may not sit inside a word (`snake_case_name` stays literal). */
function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

/**
 * Split one line of markdown into styled runs.
 *
 * Code spans are extracted first (their content is literal), then emphasis.
 * Unmatched openers are emitted as text, so a half-streamed `**bo` never loses
 * characters.
 */
export function parseInline(source: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let text = '';
  let i = 0;

  const flush = () => {
    if (text) {
      tokens.push({ type: 'text', text });
      text = '';
    }
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === '\\' && i + 1 < source.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(source[i + 1])) {
      text += source[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      const ticks = /^`+/.exec(source.slice(i))?.[0] ?? '`';
      const close = findClosing(source, ticks, i + ticks.length);
      if (close !== -1 && close > i + ticks.length) {
        flush();
        tokens.push({ type: 'code', text: source.slice(i + ticks.length, close) });
        i = close + ticks.length;
        continue;
      }
      text += ticks;
      i += ticks.length;
      continue;
    }

    if (ch === '[') {
      const labelEnd = findClosing(source, ']', i + 1);
      if (labelEnd !== -1 && source[labelEnd + 1] === '(') {
        const hrefEnd = findClosing(source, ')', labelEnd + 2);
        if (hrefEnd !== -1) {
          const label = source.slice(i + 1, labelEnd);
          const href =
            source
              .slice(labelEnd + 2, hrefEnd)
              .trim()
              .split(/\s+/)[0] ?? '';
          flush();
          if (isExternalHref(href)) {
            tokens.push({ type: 'link', text: label || href, href });
          } else {
            // No https: keep the words, never hand it to Linking.
            text += label || href;
          }
          i = hrefEnd + 1;
          continue;
        }
      }
    }

    if (ch === '~' && source[i + 1] === '~') {
      const close = findClosing(source, '~~', i + 2);
      if (close !== -1 && close > i + 2) {
        flush();
        tokens.push({ type: 'del', text: source.slice(i + 2, close) });
        i = close + 2;
        continue;
      }
    }

    if (ch === '*') {
      const double = source[i + 1] === '*';
      const delim = double ? '**' : '*';
      const openAt = i + delim.length;
      const close = findClosing(source, delim, openAt);
      const inner = close === -1 ? '' : source.slice(openAt, close);
      if (close !== -1 && inner.trim() && !/^\s/.test(inner) && !/\s$/.test(inner)) {
        flush();
        tokens.push({ type: double ? 'strong' : 'em', text: inner });
        i = close + delim.length;
        continue;
      }
    }

    if (ch === '_' && !isWordChar(source[i - 1])) {
      const close = findClosing(source, '_', i + 1);
      const inner = close === -1 ? '' : source.slice(i + 1, close);
      if (
        close !== -1 &&
        inner.trim() &&
        !isWordChar(source[close + 1]) &&
        !/^\s/.test(inner) &&
        !/\s$/.test(inner)
      ) {
        flush();
        tokens.push({ type: 'em', text: inner });
        i = close + 1;
        continue;
      }
    }

    text += ch;
    i += 1;
  }

  flush();
  return tokens;
}

/* --------------------------------------------------------------------- block */

function listDepth(indent: string): number {
  let width = 0;
  for (const ch of indent) width += ch === '\t' ? 2 : 1;
  return Math.min(MAX_LIST_DEPTH, Math.floor(width / 2));
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

/* --------------------------------------------------------------------- table */

const DELIM_CELL = /^:?-+:?$/;

/**
 * Split one table line into raw cell sources.
 *
 * `\|` is kept escaped (the inline parser turns it back into a literal `|`) and
 * pipes inside `` `code spans` `` never split — both are ordinary table cells
 * in the wild (`| `a|b` |`, `| x \| y |`). A leading / trailing `|` is framing,
 * not an empty cell.
 */
function splitTableRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) {
    const body = text.slice(0, -1);
    // `x \|` is an escaped pipe in the last cell, not framing.
    const trailingSlashes = /\\*$/.exec(body)?.[0].length ?? 0;
    if (trailingSlashes % 2 === 0) text = body;
  }

  const cells: string[] = [];
  let buffer = '';
  let ticks = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      buffer += text[i] + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = 0;
      while (text[i + run] === '`') run += 1;
      // A run only closes a span of the same length (`` ` `` vs ``` `` ```).
      ticks = ticks === 0 ? run : ticks === run ? 0 : ticks;
      buffer += '`'.repeat(run);
      i += run;
      continue;
    }
    if (ch === '|' && ticks === 0) {
      cells.push(buffer.trim());
      buffer = '';
      i += 1;
      continue;
    }
    buffer += ch;
    i += 1;
  }
  cells.push(buffer.trim());
  return cells;
}

/** `null` when the line is not a delimiter row, else one align per column. */
function parseDelimiterRow(line: string): (TableAlign | null)[] | null {
  // A delimiter row without a pipe would be `---` (a divider / setext rule).
  if (!line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const align: (TableAlign | null)[] = [];
  for (const cell of cells) {
    if (!DELIM_CELL.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    align.push(left && right ? 'center' : left ? 'left' : right ? 'right' : null);
  }
  return align;
}

/**
 * True when `lines[index]` is a table header: it carries a pipe, the next line
 * is a delimiter row of the same width, and the header itself is not blank.
 *
 * GFM lets a table start right after a paragraph line (no blank line in
 * between), so callers also probe inside a paragraph — see `parseMarkdown`.
 */
function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index];
  if (header === undefined || !header.includes('|')) return false;
  const align = parseDelimiterRow(lines[index + 1] ?? '');
  if (align === null) return false;
  const headerCells = splitTableRow(header);
  return headerCells.length === align.length && headerCells.some((cell) => cell !== '');
}

/** Parse a table starting at `start`; `next` is the first line after it. */
function parseTable(lines: string[], start: number): { block: TableBlock; next: number } | null {
  if (!isTableStart(lines, start)) return null;
  const align = parseDelimiterRow(lines[start + 1]) ?? [];
  const header = splitTableRow(lines[start]).map((cell) => parseInline(cell));
  const rows: InlineToken[][][] = [];

  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i];
    // A blank line ends the table (GFM); so does a new block (heading, quote,
    // list, fence). A line without any pipe is prose, not a one-cell row:
    // stopping keeps a following paragraph from being eaten.
    if (isBlank(line) || !line.includes('|') || BLOCK_START.test(line)) break;
    const cells = splitTableRow(line);
    rows.push(align.map((_, column) => parseInline(cells[column] ?? '')));
    i += 1;
  }

  return { block: { type: 'table', header, align, rows }, next: i };
}

/**
 * Parse a whole reply into blocks. Streaming-safe: an unterminated fence yields
 * `closed: false` so the renderer can show it as plain text until it closes.
 */
export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (isBlank(line)) {
      i += 1;
      continue;
    }

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const marker = fence[1];
      const markerChar = marker[0];
      const info = fence[2].trim();
      const lang = info.split(/\s+/)[0] ?? '';
      const body: string[] = [];
      let closed = false;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[j]);
        if (closing && closing[1][0] === markerChar && closing[1].length >= marker.length) {
          closed = true;
          break;
        }
        body.push(lines[j]);
      }
      blocks.push({ type: 'code', fence: marker, lang, text: body.join('\n'), closed });
      i = closed ? j + 1 : j;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length as HeadingLevel,
        text: heading[2],
      });
      i += 1;
      continue;
    }

    // A table starts at a header row whose next line is a delimiter row.
    const table = parseTable(lines, i);
    if (table) {
      blocks.push(table.block);
      i = table.next;
      continue;
    }

    if (HR.test(line)) {
      blocks.push({ type: 'divider' });
      i += 1;
      continue;
    }

    if (QUOTE_LINE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length) {
        const quote = QUOTE_LINE.exec(lines[i]);
        if (!quote) break;
        quoted.push(quote[1]);
        i += 1;
      }
      const text = quoted.join('\n').replace(/^\n+|\n+$/g, '');
      blocks.push({ type: 'quote', text });
      continue;
    }

    const item = LIST_ITEM.exec(line);
    if (item) {
      const ordered = item[3] !== undefined;
      const start = ordered ? Number(item[3]) : 1;
      const items: ListItem[] = [];
      let j = i;
      while (j < lines.length) {
        const current = LIST_ITEM.exec(lines[j]);
        if (!current) {
          // A continuation line (indented, not a new block) belongs to the item.
          const previous = items[items.length - 1];
          const continuation = /^([ \t]+)(.*)$/.exec(lines[j]);
          if (previous && continuation && !BLOCK_START.test(lines[j])) {
            previous.text = `${previous.text} ${continuation[2].trim()}`.trim();
            j += 1;
            continue;
          }
          break;
        }
        const isOrdered = current[3] !== undefined;
        if (isOrdered !== ordered) break;
        items.push({ text: current[4], depth: listDepth(current[1]) });
        j += 1;
      }
      blocks.push({ type: 'list', ordered, start, items });
      i = j;
      continue;
    }

    const paragraph: string[] = [];
    let j = i;
    while (j < lines.length && !isBlank(lines[j])) {
      if (j > i && BLOCK_START.test(lines[j])) break;
      // GFM: a table may begin directly after a paragraph line — the header row
      // ends the paragraph instead of continuing it.
      if (j > i && isTableStart(lines, j)) break;
      paragraph.push(lines[j].trim());
      j += 1;
    }
    blocks.push({ type: 'paragraph', text: paragraph.join('\n') });
    i = j;
  }

  return blocks;
}
