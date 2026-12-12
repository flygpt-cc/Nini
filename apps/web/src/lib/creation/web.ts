/**
 * 把 `@nini/creative` 的 `CreativeTransport` 接到 daemon 的真实路由上。
 *
 * 这是「两端共用同一个产线」的最后一块：包里的 `createWork()` / `pipeline.ts` /
 * 本目录的 `turn.ts` 都只认这个接口，Web 的实现在这里，App 的实现将来在 App 里
 * —— 契约、目录、prompt 文字全都还是同一份。
 *
 * **作用域**：包里的 transport 路径是**相对作品目录**的（`work.json`、
 * `chapters/ch-01.md`），与 `layout.ts` 的 `workDirPath(workspace, slug)` 配对
 * 使用。所以这里的实现带一个 `dir` 前缀（`nini-works/<slug>`），把包里的相对路径
 * 拼成 daemon workspace 相对路径；`createSession` 收到的 `cwd` 已经是绝对路径
 * （包自己拼好了），原样透传。
 *
 * 路由对照（全部是已经存在的接口，v1 不新增 daemon 路由）：
 *
 *   readText / writeText   `GET|PUT /api/files/content`（相对 daemon workspace）
 *   listDir                `GET /api/files/tree?depth=1`
 *   createSession          `POST /api/sessions`（`cwd` 必须是**已存在**的目录）
 *   prompt                 `POST /api/sessions/{id}/prompt`
 *   abort                  `POST /api/sessions/{id}/abort`（幂等）
 *   tokens                 `GET /api/sessions/{id}/console-log`（只求和真实 usage）
 *
 * 三条硬规矩：
 *   1. 相对路径永远相对 **daemon workspace**（web 不拼本机绝对路径）；
 *   2. `files.content` 只吃 UTF-8 文本 ≤4 MiB —— 二进制（图片/音频）走
 *      `files.raw`，绝不从这里过（`lib/media.ts` 负责那条路）；
 *   3. 读不到就抛，让上层决定降级；**不返回空字符串冒充「文件是空的」**。
 */

import { WORK_ROOT, workPaths, type CreativeTransport } from './works';
import { usageFromConsoleLog } from './usage';

/** 只要有 `request` 的客户端就能当传输层（store 的 `NiniClient` 就是这个形状）。 */
export interface CreationRequestClient {
  transport: {
    request<T>(
      method: string,
      path: string,
      body?: unknown,
      options?: { signal?: AbortSignal; cache?: boolean },
    ): Promise<T>;
  };
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

function textField(raw: unknown, field: string): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = (raw as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : null;
}

/** 作品目录的**绝对**路径（`POST /api/sessions` 的 `cwd`）。 */
export function absoluteWorkDir(workspace: string | null | undefined, slug: string): string | null {
  const root = (workspace ?? '').trim().replace(/\/+$/, '');
  if (!root) return null;
  return `${root}/${workPaths(slug).dir}`;
}

/** `nini-works` 的相对路径（列作品用）。 */
export const WORKS_DIR = WORK_ROOT;

/** 包里给的相对路径 → daemon workspace 相对路径（`dir` 已带 `nini-works/<slug>`）。 */
export function scopedPath(dir: string, path: string): string {
  const clean = (path ?? '').replace(/^\.?\//, '');
  const base = (dir ?? '').replace(/\/+$/, '');
  return base ? `${base}/${clean}` : clean;
}

export function webCreativeTransport(
  client: CreationRequestClient,
  options: { dir: string; signal?: AbortSignal },
): CreativeTransport {
  const request = client.transport.request.bind(client.transport);
  const opts = options.signal ? { signal: options.signal } : undefined;
  const scoped = (path: string) => scopedPath(options.dir, path);

  return {
    async readText({ path }) {
      const target = scoped(path);
      const raw = await request<unknown>(
        'GET',
        `/api/files/content${query({ path: target })}`,
        undefined,
        opts,
      );
      const content = textField(raw, 'content');
      if (content === null) throw new Error(`files.content 没有返回 ${target} 的正文`);
      return content;
    },

    async writeText({ path, text }) {
      // `expected_hash` 不带 = 「覆盖写」；作品目录里两个写者各写各的文件
      // （agent 写 work.json、客户端写 meta.json），不需要乐观锁。
      await request<unknown>(
        'PUT',
        '/api/files/content',
        { path: scoped(path), content: text },
        opts,
      );
    },

    async listDir({ path }) {
      const raw = await request<unknown>(
        'GET',
        `/api/files/tree${query({ path: scoped(path), depth: 1 })}`,
        undefined,
        opts,
      );
      return treeEntries(raw);
    },

    async createSession({ cwd, title }) {
      const raw = await request<unknown>('POST', '/api/sessions', { cwd, title }, opts);
      const id = textField(raw, 'id');
      if (!id) throw new Error('POST /api/sessions 没有返回会话 id');
      return { sessionId: id };
    },

    async prompt({ sessionId, text }) {
      await request<unknown>(
        'POST',
        `/api/sessions/${encodeURIComponent(sessionId)}/prompt`,
        { text },
        opts,
      );
    },

    async abort({ sessionId }) {
      await request<unknown>(
        'POST',
        `/api/sessions/${encodeURIComponent(sessionId)}/abort`,
        undefined,
        opts,
      );
    },

    async tokens({ sessionId }) {
      const raw = await request<unknown>(
        'GET',
        `/api/sessions/${encodeURIComponent(sessionId)}/console-log${query({ limit: 200 })}`,
        undefined,
        opts,
      );
      const usage = usageFromConsoleLog(raw);
      // `CreativeTransport.tokens` 要三个数（没有 reasoning 的 provider 报 0）；
      // 一条 usage 都没有时全 0 —— 上层看到 0 就知道「没拿到」，不会当成真的零消耗。
      return {
        input: usage?.input ?? 0,
        output: usage?.output ?? 0,
        reasoning: usage?.reasoning ?? 0,
      };
    },
  };
}

/** `files/tree` 的 `{children}` / `{entries}` / 裸数组都吃。 */
export function treeEntries(raw: unknown): { name: string; kind: 'file' | 'dir' }[] {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(body.children)
      ? body.children
      : Array.isArray(body.entries)
        ? body.entries
        : Array.isArray(body.items)
          ? body.items
          : [];
  const out: { name: string; kind: 'file' | 'dir' }[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const name = typeof row.name === 'string' ? row.name : '';
    if (!name) continue;
    const type =
      typeof row.type === 'string' ? row.type : typeof row.kind === 'string' ? row.kind : '';
    out.push({ name, kind: type === 'dir' || type === 'directory' ? 'dir' : 'file' });
  }
  return out;
}
