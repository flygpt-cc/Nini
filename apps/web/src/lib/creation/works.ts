/**
 * 作品索引（窄屏创作首页 / 进行中页的数据面）—— 纯函数，无 React、无 DOM、无请求。
 *
 * **目录语义只有一份**：作品就是 `nini-works/<slug>/` 下的三份契约文件（`work.json`
 * 由 agent 写、`meta.json` 由客户端写、`CONTRACT.md` 给 agent 读），来自
 * `@nini/creative`（T773）。这里做的只是「把已有的两个 JSON 读成一个卡片投影」，
 * 不新增字段、不发明第二套目录。
 *
 * 两条容忍规则（读文件永远可能读到半个文件）：
 *
 *   1. `work.json` 坏 → 卡片不存在（不猜标题、不猜章数），点击也不会进详情；
 *   2. `meta.json` 坏或缺失 → 卡片仍然出现（work.json 是产线的真相），
 *      但用量显示 0。`parseMetaJson` 抛出的错误在这里只记成 `metaError`。
 *
 * 「已发布 / 进行中」的段控**不是**读 `meta.status`：v1 契约里没有这个字段
 * （`MetaDoc` 只有 chapters_done / tokens / budget / cancelled_at），
 * 所以「已完成」= 所有章节都 `done`，其余都是进行中。派生规则放在
 * `workStateOf()` 里，测试直接钉它。
 */

import {
  WORK_FILE,
  META_FILE,
  CONTRACT_FILE,
  chapterFilePath,
  chapterIsWritten,
  parseMetaJson,
  normalizeWork,
  type MetaDoc,
  type WorkChapter,
  type WorkDoc,
  type WorkForm,
} from './shared';

/** `<workspace>/nini-works` —— 与 `layout.ts#WORK_ROOT` 同一个常量，不另写一个字面量。 */
export { WORK_ROOT } from './shared';

/** 契约里存在的四种形态（`novel | storyboard | podcast-script | template-pack`）。 */
export { WORK_FORMS } from './shared';

/**
 * 本目录其它模块只用 `./works` 当入口，所以把要用的类型在这里按 `export type`
 * 显式转一次（`export *` 不会把类型带过来：`verbatimModuleSyntax` 下两者分开）。
 */
export type {
  CreativeErrorInfo,
  CreativeTransport,
  MetaDoc,
  WorkChapter,
  WorkDoc,
  WorkForm,
} from './shared';

/** 首页三段控（`全部 / 进行中 / 已发布`）。 */
export const WORK_SEGMENTS = ['all', 'active', 'done'] as const;
export type WorkSegment = (typeof WORK_SEGMENTS)[number];

export function isWorkSegment(value: unknown): value is WorkSegment {
  return value === 'all' || value === 'active' || value === 'done';
}

export interface WorkCard {
  slug: string;
  title: string;
  form: WorkForm;
  /** 已写章数 / 总章数（`chapters_done` 与 `chapters.length`）。 */
  chaptersDone: number;
  chaptersTotal: number;
  /** `meta.tokens.total`；meta 缺失时为 0。 */
  tokens: number;
  /** `meta.updated_at`，缺失时退回 `meta.created_at`，再退回 `''`。 */
  updatedAt: string;
  /** 下一个可写的章节号（没有未完成章节 → `null`）。 */
  nextChapter: number | null;
  /** 全部章节 `done` → 首页段控里的「已发布」。 */
  done: boolean;
  /** `meta.json` 读不出来时的原因（原样显示，不吞）。 */
  metaError: string | null;
}

/** 作品目录下的三份契约文件（相对路径 = 相对作品目录，也是 `files.content` 的 `path` 后缀）。 */
export interface WorkPaths {
  /** `nini-works/<slug>` —— 工作区相对路径。 */
  dir: string;
  work: string;
  meta: string;
  contract: string;
}

/** `nini-works/<slug>` 与三份文件的相对路径。slug 只在 `assertSlug` 会用它的地方被校验。 */
export function workPaths(slug: string): WorkPaths {
  const dir = `nini-works/${slug}`;
  return {
    dir,
    work: `${dir}/${WORK_FILE}`,
    meta: `${dir}/${META_FILE}`,
    contract: `${dir}/${CONTRACT_FILE}`,
  };
}

/** 章节文件的相对作品目录路径（`chapters/ch-01.md`）；越界索引由包里的函数抛错。 */
export function chapterPath(index: number): string {
  return chapterFilePath(index);
}

/**
 * 下一个要写的章节 —— **内容优先**，与包层 T820 同一条判据（T884）。
 *
 * `status !== 'done'` 不是判据：被停的章如果正文已经落盘，`work.json` 里可能还是
 * `failed`，照旧写法会把这一章再写一遍 —— 那一章的钱已经花过一次了。所以判定交给
 * 包层的 `chapterIsWritten`（正文优先，`status` 只在读不到正文时兜底），这里只挑
 * 最小的未完成章号。
 *
 * `contentOf` 的约定（不传 = 没有正文信息）：
 *   - 读到正文 → 给 `string`；
 *   - 只有目录列举（`files/tree` 的 `size`）→ 给 `number`（字节数，`> 0` 算有正文；
 *     T912：只有空白字符的文件在这里算写完、在包层按正文 `trim()` 算没写完，差异见 `load.ts#chapterBytesOf`）；
 *   - 读不到 / 不知道 → 给 `null`（`status` 兜底，不能把每章都算成待写）。
 *
 * 不传就是首页那条路（只读 work.json）：行为与以前一致，按 `status` 判断。
 */
export function nextChapterOf(
  chapters: readonly WorkChapter[],
  contentOf?: (chapter: WorkChapter) => string | number | null | undefined,
): number | null {
  const pending = chapters
    .filter((chapter) => !chapterIsWritten(chapter, contentOf ? contentOf(chapter) : null))
    .map((chapter) => chapter.index)
    .sort((a, b) => a - b);
  return pending[0] ?? null;
}

export function doneCountOf(chapters: readonly WorkChapter[]): number {
  return chapters.filter((chapter) => chapter.status === 'done').length;
}

/** 一张卡：`work.json` 必须能解析，`meta.json` 尽力而为。 */
export function parseWorkCard(input: {
  slug: string;
  workText: string | null | undefined;
  metaText?: string | null;
}): WorkCard | null {
  if (typeof input.slug !== 'string' || input.slug.trim().length === 0) return null;
  if (typeof input.workText !== 'string' || input.workText.trim().length === 0) return null;

  let work: WorkDoc;
  try {
    work = normalizeWork(JSON.parse(input.workText));
  } catch {
    return null;
  }

  let meta: MetaDoc | null = null;
  let metaError: string | null = null;
  if (typeof input.metaText === 'string' && input.metaText.trim().length > 0) {
    try {
      meta = parseMetaJson(input.metaText);
    } catch (error) {
      metaError = error instanceof Error ? error.message : String(error);
    }
  }

  const chaptersDone = meta ? meta.chapters_done : doneCountOf(work.chapters);
  return {
    slug: input.slug,
    title: meta?.title?.trim() ? meta.title : work.title,
    form: work.form,
    chaptersDone,
    chaptersTotal: work.chapters.length,
    tokens: meta?.tokens.total ?? 0,
    updatedAt: meta?.updated_at ?? meta?.created_at ?? '',
    nextChapter: nextChapterOf(work.chapters),
    done: work.chapters.length > 0 && chaptersDone >= work.chapters.length,
    metaError,
  };
}

/** 最近的在前；`updatedAt` 为空（没有 meta）的排最后。 */
export function sortWorkCards(cards: readonly WorkCard[]): WorkCard[] {
  return cards
    .slice()
    .sort((a, b) => {
      if (a.updatedAt === b.updatedAt) return a.slug.localeCompare(b.slug);
      if (!a.updatedAt) return 1;
      if (!b.updatedAt) return -1;
      return a.updatedAt < b.updatedAt ? 1 : -1;
    });
}

export function filterWorkCards(cards: readonly WorkCard[], segment: WorkSegment): WorkCard[] {
  if (segment === 'done') return cards.filter((card) => card.done);
  if (segment === 'active') return cards.filter((card) => !card.done);
  return cards.slice();
}

/**
 * 首页段控的每段计数。空段也要显示 `0`（不是隐藏），否则「已发布 0」会被误读成
 * 「没有这个筛选」。
 */
export function segmentCounts(cards: readonly WorkCard[]): Record<WorkSegment, number> {
  return {
    all: cards.length,
    active: cards.filter((card) => !card.done).length,
    done: cards.filter((card) => card.done).length,
  };
}

/** 形态 → i18n key（`form.id` 与包里的 `WORK_FORMS` 一一对应，不另起名字）。 */
export function formLabelKey(form: WorkForm): string {
  return `creation.form.${form}`;
}

/* ------------------------------------------------------------------ 估算 */

/**
 * 跑前估算（闸一，本地算）。
 *
 * 单步输入的两个锚点来自实测（设计文档 §3.4，本机 514 次调用 / 17 个会话）：
 * 输入 tokens 中位 **27.3k**、p90 **44.3k**。所以给出的是一段区间，而不是一个
 * 看起来很准的数字。输出取包里的 `DEFAULT_ESTIMATION.outputTokensPerCall`（800）。
 *
 * **没有任何金额**：`/api/models` 不带价格字段，任何货币符号都是编的。
 */
export const INPUT_TOKENS_MEDIAN = 27_300;
export const INPUT_TOKENS_P90 = 44_300;
export const OUTPUT_TOKENS_PER_CALL = 800;

export interface WorkEstimate {
  /** 回合数 = 大纲 1 + 每章 1（一章一 turn）。 */
  calls: number;
  tokensInLow: number;
  tokensInHigh: number;
  tokensOutLow: number;
  tokensOutHigh: number;
}

/** `units` 章的作品：`units + 1` 个回合（大纲也占一个）。 */
export function estimateWork(units: number): WorkEstimate {
  const total = Number.isFinite(units) && units > 0 ? Math.floor(units) : 0;
  const calls = total + 1;
  return {
    calls,
    tokensInLow: calls * INPUT_TOKENS_MEDIAN,
    tokensInHigh: calls * INPUT_TOKENS_P90,
    // 输出按「一步 800，落到 0.6–1.6 倍」估：区间的意义是提醒这是估算。
    tokensOutLow: Math.round(calls * OUTPUT_TOKENS_PER_CALL * 0.6),
    tokensOutHigh: Math.round(calls * OUTPUT_TOKENS_PER_CALL * 1.6),
  };
}

/** 新建页的篇幅三档（章数）。 */
export const WORK_LENGTHS = ['short', 'medium', 'long'] as const;
export type WorkLength = (typeof WORK_LENGTHS)[number];

export const LENGTH_UNITS: Record<WorkLength, number> = { short: 3, medium: 12, long: 30 };

export function unitsOfLength(length: WorkLength): number {
  return LENGTH_UNITS[length] ?? LENGTH_UNITS.medium;
}

/** `1.2M` / `44.3k` / `812` —— 首页与估算卡共用一种写法。 */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(value));
}

/** 卡片上的 `第 4/12 章`；没有章节时 `null`。 */
export function chapterProgress(card: Pick<WorkCard, 'chaptersDone' | 'chaptersTotal'>): {
  done: number;
  total: number;
} | null {
  if (!Number.isFinite(card.chaptersTotal) || card.chaptersTotal <= 0) return null;
  return { done: Math.min(card.chaptersDone, card.chaptersTotal), total: card.chaptersTotal };
}

/** 从 `files/tree` 的一个目录节点里挑出作品目录（必须带 `work.json`）。 */
export function isWorkDir(children: readonly { name: string; type: string }[]): boolean {
  return children.some((node) => node.type === 'file' && node.name === WORK_FILE);
}

/** 只接受能进 `files.content` 的 slug（防 `..`、分隔符、空段）。 */
export function isSafeSlug(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 96) return false;
  if (value === '.' || value === '..') return false;
  if (/[/\\\0]/.test(value)) return false;
  return true;
}
