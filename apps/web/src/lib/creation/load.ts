/**
 * 创作页的数据装载 —— 把 daemon 的文件接口读成 UI 用得上的形状。
 *
 * 这一层**不做业务判断**：目录语义、字段校验、估算、prompt 全在 `@nini/creative`
 * 与本目录的纯模块里。这里只负责「什么时候发哪个请求」以及「坏数据怎么降级」。
 *
 * 降级口径（与 §11.4 的老 daemon 矩阵一致）：
 *
 *   `files/tree` 404 / 403（老 daemon 没有 `nini-works/`）   → 空列表（首页空态）
 *   `work.json` 读不到 / 解析失败                            → 这张卡不存在
 *   `meta.json` 读不到                                      → 卡片在，用量写 0，`metaError` 记原因
 *   章节正文读不到                                          → 该章标「读不到」，不画半截正文
 *   `chapters/` 列举读不到                                  → `chapterFiles = null`
 *                                                            （「不知道」，不是「没有文件」：见 `chapterBytesOf`）
 *
 * 每次装载都可以被 `AbortSignal` 打断（切走 tab / 换作品），不留下迟到的 setState。
 */

import {
  DEFAULT_ESTIMATION,
  chapterContentState,
  createWork,
  normalizeWork,
  parseMetaJson,
  type MetaDoc,
  type WorkChapter,
  type WorkDoc,
  type WorkForm,
} from './shared';
import {
  WORK_ROOT,
  chapterPath,
  isSafeSlug,
  parseWorkCard,
  type WorkCard,
} from './works';
import { WORKS_DIR, scopedPath, webCreativeTransport, type CreationRequestClient } from './web';
import { usageFromConsoleLog, type CreationUsage } from './usage';

export interface WorkDetail {
  slug: string;
  /** `work.json` 的解析结果（唯一真相）。 */
  work: WorkDoc;
  /** `meta.json`；坏了就是 `null` + `metaError`。 */
  meta: MetaDoc | null;
  metaError: string | null;
  /**
   * `chapters/` 的目录项。`null` = 这次列举**没读到**（老 daemon 没这个目录、
   * 网络断了）——「不知道」不能被写成「没有文件」，否则每章都会被当成待写。
   */
  chapterFiles: ChapterFile[] | null;
  /**
   * T882: non-done chapters whose file exists but lacks the end marker (a turn
   * killed mid-write). Treated as unwritten so the next turn rewrites them.
   */
  partialFiles?: string[];
}

/** `chapters/` 里的一个文件。`size` 是老 daemon 不给时的 `null`（不知道，不冒充 0）。 */
export interface ChapterFile {
  name: string;
  size: number | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readTextOrNull(
  client: CreationRequestClient,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const raw = await client.transport.request<unknown>(
      'GET',
      `/api/files/content?path=${encodeURIComponent(path)}`,
      undefined,
      signal ? { signal } : undefined,
    );
    if (!raw || typeof raw !== 'object') return null;
    const content = (raw as Record<string, unknown>).content;
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
}

/**
 * `chapters/` 的目录项。**读不到就是 `null`**（不是空数组）：空数组会让
 * `chapterBytesOf()` 把每一章都判成「文件不存在 = 空」，于是一本写完的书在首页
 * 显示成「从第 1 章开始」。`size` 只在 daemon 真的给了数字时才带上。
 */
async function listFiles(
  client: CreationRequestClient,
  path: string,
  signal?: AbortSignal,
): Promise<ChapterFile[] | null> {
  try {
    const raw = await client.transport.request<unknown>(
      'GET',
      `/api/files/tree?path=${encodeURIComponent(path)}&depth=1`,
      undefined,
      signal ? { signal } : undefined,
    );
    const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const list = Array.isArray(body.children)
      ? body.children
      : Array.isArray(body.entries)
        ? body.entries
        : [];
    const rows: ChapterFile[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.name !== 'string' || !row.name) continue;
      rows.push({ name: row.name, size: typeof row.size === 'number' ? row.size : null });
    }
    return rows;
  } catch {
    return null;
  }
}

/**
 * 一章正文的**有无**（给 `nextChapterOf` 的 `contentOf` 用）。
 *
 * daemon 的 `files/tree` 只给字节数，所以这里交回 `number`：内容优先的判定规则
 * 仍然只有包层一份（`chapterIsWritten`），这里只负责「这个文件有没有字节」。
 *
 *   - 列举没读到 → `null`（不知道，`status` 兜底）；
 *   - 列举读了但没这个文件 → `0`（文件不存在 = 没写）；
 *   - 有文件没 size（老 daemon）→ `null`（不知道）。
 *
 * T912 — **已知差异（允许，不是 bug）**：只有空白字符的章节（如 `\n\n`，2 字节）在这里
 * 会被当成「有字节 = 写完」（`> 0`），而包层拿到正文时 `trim()` 后为空 → 判「没写完」，
 * 下一轮重写。这是 `files/tree` 只给 `size` 的代价；两端行为不同已由
 * `creation.test.mjs` 的 T912 用例钉住，别把它当成「两端一致」。
 */
export function chapterBytesOf(
  detail: Pick<WorkDetail, 'chapterFiles' | 'partialFiles'>,
  chapter: Pick<WorkChapter, 'file'>,
): number | null {
  if (!detail.chapterFiles) return null;
  const name = chapter.file.split('/').pop() ?? chapter.file;
  if ((detail.partialFiles ?? []).includes(chapter.file)) return 0;
  const entry = detail.chapterFiles.find((row) => row.name === name);
  return entry ? entry.size : 0;
}

/**
 * 首页的全部作品卡。
 *
 * 两次请求的代数量级：`nini-works/` 的树（1 次）+ 每件作品两份 JSON（2 次/件）。
 * 12 件作品 = 25 次小请求，都是毫秒级的本地文件读；比在这里发明一个
 * `/api/works` 索引接口便宜（那要改 daemon，v1 明确不做）。
 */
export interface WorkCardsResult {
  cards: WorkCard[];
  /**
   * `nini-works/` 读不出来时的原因（网络 / 403）。**404 不算错误**：第一次用这个
   * daemon 就是没有这个目录，那是空态而不是故障。为空时调用方不能把「没读到」
   * 说成「没有作品」。
   */
  error: string | null;
}

export async function loadWorkCards(
  client: CreationRequestClient,
  options: { signal?: AbortSignal } = {},
): Promise<WorkCardsResult> {
  const signal = options.signal;
  let children: { name: string; type: string; path?: string }[];
  try {
    const raw = await client.transport.request<unknown>(
      'GET',
      `/api/files/tree?path=${encodeURIComponent(WORKS_DIR)}&depth=2`,
      undefined,
      signal ? { signal } : undefined,
    );
    const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const list = Array.isArray(body.children) ? body.children : [];
    children = list
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
      .map((entry) => ({
        name: typeof entry.name === 'string' ? entry.name : '',
        type: typeof entry.type === 'string' ? entry.type : 'file',
        path: typeof entry.path === 'string' ? entry.path : undefined,
      }));
  } catch (failure) {
    // 404 = 这个 daemon 上还没有作品；其它错误是「读不到」，必须在界面上说清。
    const status = (failure as { status?: number } | null)?.status;
    if (status === 404) return { cards: [], error: null };
    return { cards: [], error: errorText(failure) };
  }

  const slugs = children
    .filter((entry) => entry.type === 'dir' && isSafeSlug(entry.name))
    .map((entry) => entry.name);

  const cards = await Promise.all(
    slugs.map(async (slug) => {
      const dir = scopedPath(WORK_ROOT, slug);
      const [workText, metaText] = await Promise.all([
        readTextOrNull(client, scopedPath(dir, 'work.json'), signal),
        readTextOrNull(client, scopedPath(dir, 'meta.json'), signal),
      ]);
      return parseWorkCard({ slug, workText, metaText });
    }),
  );

  return { cards: cards.filter((card): card is WorkCard => card !== null), error: null };
}

export interface WorkDetailResult {
  detail: WorkDetail | null;
  /** 详情读不出来的原因（404 / 解析失败），原样给 UI。 */
  error: string | null;
}

export async function loadWorkDetail(
  client: CreationRequestClient,
  slug: string,
  options: { signal?: AbortSignal } = {},
): Promise<WorkDetailResult> {
  if (!isSafeSlug(slug)) return { detail: null, error: 'invalid slug' };
  const dir = scopedPath(WORK_ROOT, slug);
  const workText = await readTextOrNull(client, scopedPath(dir, 'work.json'), options.signal);
  if (workText === null) return { detail: null, error: `${dir}/work.json 读不到` };

  let work: WorkDoc;
  try {
    work = parseWorkText(workText);
  } catch (error) {
    return { detail: null, error: errorText(error) };
  }

  const metaText = await readTextOrNull(client, scopedPath(dir, 'meta.json'), options.signal);
  let meta: MetaDoc | null = null;
  let metaError: string | null = null;
  if (metaText !== null) {
    try {
      meta = parseMetaJson(metaText);
    } catch (error) {
      metaError = errorText(error);
    }
  }

  const chapterFiles = await listFiles(client, `${dir}/chapters`, options.signal);
  const partialFiles: string[] = [];
  if (meta?.chapter_end_marker === true && chapterFiles) {
    for (const chapter of work.chapters) {
      if (chapter.status === 'done') continue;
      const name = chapter.file.split('/').pop() ?? chapter.file;
      const entry = chapterFiles.find((row) => row.name === name);
      if (!entry || entry.size === null || entry.size <= 0) continue;
      const text = await readChapterText(client, slug, chapter.file, options);
      if (chapterContentState(text, { requireMarker: true }) === 'partial') {
        partialFiles.push(chapter.file);
      }
    }
  }
  return {
    detail: { slug, work, meta, metaError, chapterFiles, partialFiles },
    error: null,
  };
}

/** `work.json` 的解析：包里的 `normalizeWork` 是唯一的字段校验入口。 */
function parseWorkText(text: string): WorkDoc {
  return normalizeWork(JSON.parse(text) as unknown);
}

/** 一章正文；读不到时 `null`（不是空字符串）。 */
export async function readChapterText(
  client: CreationRequestClient,
  slug: string,
  file: string,
  options: { signal?: AbortSignal } = {},
): Promise<string | null> {
  if (!isSafeSlug(slug)) return null;
  return readTextOrNull(client, scopedPath(scopedPath(WORK_ROOT, slug), file), options.signal);
}

/**
 * 会话的真实用量。走 `/console-log`（v9 的 `console_calls`），**不读 WS**：
 * 断线重进作品页也必须能算出同一个数。
 */
export async function loadUsage(
  client: CreationRequestClient,
  sessionId: string,
  options: { signal?: AbortSignal } = {},
): Promise<CreationUsage | null> {
  try {
    const raw = await client.transport.request<unknown>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/console-log?limit=200`,
      undefined,
      options.signal ? { signal: options.signal } : undefined,
    );
    return usageFromConsoleLog(raw);
  } catch {
    return null;
  }
}

export interface CreateWorkInput {
  workspace: string;
  title: string;
  form: WorkForm;
  /** 章数（篇幅三档 → 3/12/30）。 */
  units: number;
  now: () => Date;
  /** 现成的 slug（重试同一次新建时复用，避免建出两份目录）。 */
  slug?: string;
}

/** 一个稳定、可读、能过 `assertSlug` 的 slug：`w_<随机 4 位>-<标题前 24 字>`。 */
export function makeSlug(title: string, rand: () => number = Math.random): string {
  const id = Math.floor(rand() * 36 ** 4)
    .toString(36)
    .padStart(4, '0');
  const tail = (title ?? '')
    .trim()
    .replace(/[/\\\0]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 24)
    .trim();
  return tail ? `w_${id}-${tail}` : `w_${id}`;
}

/**
 * 新建作品：**三份契约文件由客户端写**（work.json / meta.json / CONTRACT.md），
 * 一个字节都不让 agent 先写 —— 顺序很重要：目录必须先存在，
 * `POST /api/sessions {cwd}` 才不会被 422 拒掉（设计文档 §6.3）。
 *
 * 返回作品目录（绝对路径）与 slug；失败时抛，由调用方显示原因。
 */
export async function createWorkOnDaemon(
  client: CreationRequestClient,
  input: CreateWorkInput,
): Promise<{ slug: string; dir: string }> {
  const slug = input.slug ?? makeSlug(input.title);
  if (!isSafeSlug(slug)) throw new Error('slug 不合法');
  const transport = webCreativeTransport(client, { dir: scopedPath(WORK_ROOT, slug) });
  const chapters = Array.from({ length: Math.max(1, Math.floor(input.units)) }, (_, position) => ({
    index: position + 1,
    file: chapterPath(position + 1),
  }));

  const created = await createWork({
    transport,
    workspace: input.workspace,
    slug,
    title: input.title,
    form: input.form,
    chapters,
    budget: { tokens: 400_000 },
    now: input.now,
  });

  return { slug, dir: created.dir };
}

/** 新建页的估算输入：与 `estimateWork()` 配套，只是把默认值摊平给 UI。 */
export const ESTIMATION_DEFAULTS = {
  ...DEFAULT_ESTIMATION,
};
