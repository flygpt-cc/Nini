/**
 * 「进行中 / 作品详情」里的真实用量 —— 只读 daemon 已经记下的数。
 *
 * 口径（设计文档 §5.5 闸三）：
 *
 *   逐调用 usage   `GET /api/sessions/{id}/console-log`（v9 `console_calls` 表）
 *                 与 `/ws` 的 `console.call.finished`
 *
 * 所以这里做的全部事情就是「把 daemon 给的记录加起来」。三条不许：
 *
 *   1. **不估**：没有记录就写「未获取到用量」，不按字数乘一个系数；
 *   2. **不编金额**：`/api/models` 不带价格字段，这一层连一个金额字段都不存在；
 *   3. **不把 0 当成有数**：一条 `usage` 都没上报的调用（老 provider）不算「用量 0」，
 *      它算「没拿到」，界面上与空列表同一种说法。
 *
 * 解析复用 `/consolelog` 窗口那一份（`parseConsoleLogPage`），不另写一个线上格式解析器。
 */

import { parseConsoleLogPage, type ConsoleLogRecord } from '../consoleLog';

export interface CreationUsage {
  /** 有 usage 上报的调用数（不是记录条数）。 */
  calls: number;
  input: number;
  output: number;
  reasoning: number;
  cached: number;
  /** input + output + reasoning（与 `meta.tokens.total` 同口径）。 */
  total: number;
}

/**
 * 累加。`null` = **一条 usage 都没拿到**（老 daemon / 老 provider / 还没有调用），
 * 界面上必须说「未获取到用量」，而不是画一个 0。
 */
export function sumUsage(records: readonly ConsoleLogRecord[]): CreationUsage | null {
  if (!Array.isArray(records) || records.length === 0) return null;
  let calls = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cached = 0;
  for (const record of records) {
    const usage = record?.usage;
    if (!usage) continue;
    const rowIn = Number(usage.input ?? 0);
    const rowOut = Number(usage.output ?? 0);
    const rowReasoning = Number(usage.reasoning ?? 0);
    const rowCached = Number(usage.cached ?? 0);
    const reported =
      (Number.isFinite(rowIn) ? rowIn : 0) +
      (Number.isFinite(rowOut) ? rowOut : 0) +
      (Number.isFinite(rowReasoning) ? rowReasoning : 0);
    if (reported <= 0) continue;
    calls += 1;
    input += Number.isFinite(rowIn) ? rowIn : 0;
    output += Number.isFinite(rowOut) ? rowOut : 0;
    reasoning += Number.isFinite(rowReasoning) ? rowReasoning : 0;
    cached += Number.isFinite(rowCached) ? rowCached : 0;
  }
  if (calls === 0) return null;
  return { calls, input, output, reasoning, cached, total: input + output + reasoning };
}

/** `{items, source}` / 裸数组 / 空响应都吃；坏行由解析器丢掉。 */
export function usageFromConsoleLog(raw: unknown): CreationUsage | null {
  try {
    return sumUsage(parseConsoleLogPage(raw).items);
  } catch {
    return null;
  }
}

/**
 * 服务端没有这条路由（`501 console_log_unsupported` / 404）与「有路由但还没调用」
 * 在界面上是同一句话，但原因不同：这个函数只是把「拿不到」压成一个 `null`，
 * 由调用方决定文案（`creation.usage.missing`）。
 */
export const USAGE_MISSING_KEY = 'creation.usage.missing';
