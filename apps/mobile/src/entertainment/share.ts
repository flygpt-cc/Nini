/**
 * Share text (T783) — outcome card as plain text, tokens only, no ranking.
 *
 * The export carries the game name, turn count, result and the **real** token
 * observation (`usage === null` → 「未获取到用量」, never a guess). It never
 * mentions money, prices or any rank/leaderboard.
 */

import type { Usage } from './cost';

export interface ShareInput {
  title: string;
  turns: number;
  outcomeTitle: string | null;
  calls: number;
  usage: Usage | null;
  lang?: 'zh' | 'en';
  daily?: boolean;
}

export interface ShareCard {
  format: 'nini.game.share/1';
  title: string;
  lines: string[];
  text: string;
  fileName: string;
}

export function buildShareText(input: ShareInput): string {
  const lang = input.lang ?? 'zh';
  const outcome = input.outcomeTitle ?? (lang === 'zh' ? '未结束' : 'Unfinished');
  if (lang === 'en') {
    const usage = input.usage
      ? `calls ${input.calls} · input ${input.usage.input} · output ${input.usage.output} · cached ${input.usage.cached} tokens`
      : `usage unavailable (calls ${input.calls})`;
    return [
      `Game: ${input.title}`,
      `Turns: ${input.turns}`,
      `Result: ${outcome}`,
      `Real token usage: ${usage}`,
    ].join('\n');
  }
  const usage = input.usage
    ? `调用 ${input.calls} 次 · 输入 ${input.usage.input} · 输出 ${input.usage.output} · 缓存 ${input.usage.cached} token`
    : `未获取到用量（调用 ${input.calls} 次）`;
  return [
    `局名：${input.title}`,
    `回合数：${input.turns}`,
    `结果：${outcome}`,
    `真实消耗：${usage}`,
  ].join('\n');
}

export function buildShareCard(input: ShareInput): ShareCard {
  const text = buildShareText(input);
  const safeTitle = input.title.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'game';
  return {
    format: 'nini.game.share/1',
    title: input.title,
    lines: text.split('\n'),
    text,
    fileName: `nini-game-${safeTitle}.md`,
  };
}
