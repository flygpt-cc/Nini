/**
 * Copy helpers for the sub-session fold (zh/en via `i18n.ts`).
 *
 * Kept out of the pure model so `scripts/subagents.test.mjs` can load
 * `subagents.ts` without a bundler: the test asserts the `subagents.*` copy
 * keys directly.
 */

import { t } from '../i18n';
import { childStatusKey, formatSpan, type SubagentChild, type SubagentSummary } from './subagents';

/** `↳ N 个子代理` / `↳ N 个子代理 · M 运行中` (390pt wide, one line). */
export function badgeText(summary: SubagentSummary): string {
  if (summary.running > 0) {
    return t('subagents.badge.running', { count: summary.total, running: summary.running });
  }
  if (summary.total === 1) return t('subagents.badge.one');
  return t('subagents.badge', { count: summary.total });
}

/** Screen-reader label: the same counts, spelled out. */
export function badgeAria(summary: SubagentSummary): string {
  return summary.running > 0
    ? t('subagents.badge.ariaRunning', { count: summary.total, running: summary.running })
    : t('subagents.badge.aria', { count: summary.total });
}

/** `label · 状态 · 耗时 · N 次工具` — one line; tokens stay in the sheet. */
export function childMetaLine(child: SubagentChild, now = Date.now()): string {
  const status = t(childStatusKey(child.status));
  const start = child.started_at ? Date.parse(child.started_at) : Number.NaN;
  const end = child.finished_at ? Date.parse(child.finished_at) : now;
  const elapsed =
    Number.isNaN(start) || Number.isNaN(end) ? null : formatSpan(Math.max(0, end - start));
  return elapsed === null
    ? t('subagents.metaNoSpan', { status, tools: child.tool_calls })
    : t('subagents.meta', { status, span: elapsed, tools: child.tool_calls });
}

/** `label · 状态 · 耗时 · N 次工具 · tokens` for the sheet rows. */
export function childSheetMeta(child: SubagentChild, now = Date.now()): string {
  return `${childMetaLine(child, now)} · ${child.tokens} tokens`;
}
