/**
 * What a tool call *did*, in one readable line — and where its arguments live.
 *
 * 与 Web 同一语义（`apps/web/src/lib/format.ts` + `src/lib/parse.ts`，
 * commit `a46990b1`「a tool card shows what the call did, not a JSON blob」）：
 *
 *   1. 摘要走一张有序键表（command → cmd → path → … → questions），对象按键表
 *      递归、数组取第一个可读项；**只有顶层**允许降级成 `k: v · k: v`，
 *      任何层级都**不再 `JSON.stringify`**——旧实现把 `subagent` / `question` /
 *      `skill` / MCP 调用渲染成 `{"agent":"…`。
 *   2. 手机没有 Web 的 parse 层（store 直接存 wire part），所以参数回收放在这里：
 *      `state.input` 优先，缺失才读 `tool.input` / `tool.arguments`（以及 `call.*`）。
 *      历史导入的行参数只在 `tool.input` 上，旧卡片于是「有名字、没摘要、展开为空」。
 *
 * 纯函数、零依赖：`scripts/tool-summary.test.mjs` 直接 import 本文件（node 类型
 * 擦除），不经过 bundler，也不需要 RN 渲染器。
 */

/**
 * Keys that make a readable one-line summary, most useful first. The order is
 * deliberate (same list as Web): a `bash` input carries both `command` and
 * `description`, and the command is what the user scans for; a `subagent` input
 * has no command, so its `description` (the delegated job) is the line that
 * answers 「这次调用在做什么？」.
 *
 * `questions` is not a scalar: the recursive lookup reaches into the first
 * question object, so a `question` tool reads 「要不要…」 instead of a JSON blob.
 */
const SUMMARY_KEYS = [
  'command',
  'cmd',
  'path',
  'file_path',
  'filePath',
  'file',
  'target',
  'pattern',
  'query',
  'url',
  'description',
  'question',
  'header',
  'label',
  'title',
  'name',
  'agent',
  'id',
  'prompt',
  'text',
  'code',
  'questions',
] as const;

/** An object that is not an array (`null` / primitives ⇒ `{}`). */
function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Reduce an argument value to its most human-readable piece. Objects are read
 * through {@link SUMMARY_KEYS}; arrays through their first non-empty item. Only
 * the top level may fall back to a compact `key: value · key: value`, so a
 * nested object cannot smuggle a long JSON blob into the header.
 */
function summarizeValue(value: unknown, depth: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = summarizeValue(item, depth + 1).trim();
      if (text) return text;
    }
    return '';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of SUMMARY_KEYS) {
      const text = summarizeValue(record[key], depth + 1).trim();
      if (text) return text;
    }
    if (depth > 0) return '';
    // Unknown shape (an MCP tool's own arguments): a couple of scalars beat a
    // `{"a":1,"b":2}` dump, which is what the header used to show.
    const pairs: string[] = [];
    for (const [key, item] of Object.entries(record)) {
      if (typeof item === 'string' && item.trim()) pairs.push(`${key}: ${item.trim()}`);
      else if (typeof item === 'number' || typeof item === 'boolean') pairs.push(`${key}: ${item}`);
      if (pairs.length >= 3) break;
    }
    return pairs.join(' · ');
  }
  return String(value);
}

/**
 * One-line argument summary for a tool card header (≤ `limit` characters).
 * Empty-ish arguments return `''` so the header does not render a blank line.
 * Long strings / multi-line arguments collapse to one truncated line; a JSON
 * blob is never the fallback when any readable value exists.
 */
export function toolArgSummary(value: unknown, limit = 80): string {
  if (value === undefined || value === null) return '';
  const text = summarizeValue(value, 0);
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat || flat === '{}' || flat === '[]') return '';
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * Tool arguments from either wire shape: `state.input` or the full tool object
 * (`tool.input` / `tool.arguments`, and the same under `tool.call`).
 *
 * Mirrors Web's `toolInputFrom` exactly. Returns `undefined` when no shape
 * carries arguments, letting the caller keep whatever it already has.
 */
export function toolInputFrom(raw: unknown): unknown {
  const value = rec(raw);
  if (value.input !== undefined && value.input !== null) return value.input;
  if (value.arguments !== undefined && value.arguments !== null) return value.arguments;
  const nested = rec(value.call);
  if (nested.input !== undefined && nested.input !== null) return nested.input;
  if (nested.arguments !== undefined && nested.arguments !== null) return nested.arguments;
  return undefined;
}

/** The wire part the phone stores verbatim — only the keys we read. */
export interface ToolPartLike {
  tool?: unknown;
  call?: unknown;
  state?: unknown;
}

/**
 * The arguments a tool part carries, preferring the explicit `state.input`.
 *
 * Web does this in `parsePart` (there is no parse layer on the phone), so the
 * same precedence has to live at the render boundary: an explicit state blob
 * wins, and only a missing one falls back to the tool object's copy. Rows from
 * history import put the arguments on `tool.input` alone; without this they had
 * neither a summary nor a body.
 */
export function toolInputOf(part: ToolPartLike): unknown {
  const state = rec(part.state);
  if (state.input !== undefined && state.input !== null) return state.input;
  const fromTool = toolInputFrom(part.tool);
  if (fromTool !== undefined) return fromTool;
  const fromCall = toolInputFrom(part.call);
  if (fromCall !== undefined) return fromCall;
  return undefined;
}
