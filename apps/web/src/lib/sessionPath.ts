/**
 * 文件面板 / 终端 的「路径」= 当前会话的 `cwd`（项目路径），不是 daemon 的 workspace。
 *
 * 用户反馈（2026-12-07）：「文件和终端的路径应该和项目路径保持一致」。
 *
 * 事实（读代码确认，不是猜的）：
 *
 *   - 服务端 `GET /api/files/{tree,content,diff}`、`PUT /api/files/content` 都接受
 *     `?root=<绝对路径>`，值必须落在 `RootSet`（workspace ∪ `projects.path`）内，
 *     越界仍是 403 `root_not_allowed`（`nini_service/files.py#scoped`）。
 *     这条参数是 R2.1 加的，能力位 `files.roots` 宣告；没有它的老 daemon 会忽略
 *     `root`，把相对 `path` 落到 workspace —— 所以能力位不在时**不发 root**，
 *     行为与改动前逐字节一致。
 *   - `POST /api/pty` 接受 `cwd`，由 `RootSet.resolve()` 校验（越界 403）。
 *   - 会话的 `cwd` 本身已经是服务端 `realpath` 之后的绝对路径（`create_session` /
 *     `update_session` 都会 `refresh_roots()` + `_resolve_cwd()`），所以「把会话 cwd
 *     原样作为 root / pty cwd 传回去」既合法，也不会因为符号链接而指向别处。
 *
 * 这个模块是纯函数 + 一个薄薄的请求层（`fetchFileTree` 等），好处是 node 测试
 * （`scripts/session-path.test.mjs`）可以直接对着「会话 → 请求 URL」断言，
 * 不必起浏览器。
 */

import type {
  FileContent,
  FileNode,
  NiniClient,
  RequestOptions,
  WriteFileResult,
} from '@nini/sdk-ts';

import { parseTree } from './parse';
import { isEchoBucketSession } from './echoHide';

/** `GET /api/info.capabilities` 里宣告「`/api/files/*` 接受 ?root=」的位。 */
export const FILES_ROOTS_CAPABILITY = 'files.roots';

export function hasCapability(capabilities: unknown, name: string): boolean {
  return Array.isArray(capabilities) && capabilities.includes(name);
}

/* --------------------------------------------------------------------- path */

/**
 * 绝对路径的展示形式：`\\` → `/`，折叠重复 `/`，去掉尾部 `/`（根除外）。
 * 不做 `realpath`、不解析 `..` —— 那是服务端的事（`FileService.resolve` 会做，
 * 并且仍然拒绝越界）；这里只负责「同一目录的两个写法能比较相等」。
 */
export function normalizePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\\/g, '/');
  if (!trimmed) return null;
  let path = trimmed.replace(/\/{2,}/g, '/');
  if (path.length > 1 && path.endsWith('/')) path = path.replace(/\/+$/, '');
  return path || '/';
}

/** `target` 是否就是 `root` 或在它下面（按路径分隔符判断，不做字符串前缀）。 */
export function isInside(root: string | null, target: string | null): boolean {
  if (!root || !target) return false;
  if (target === root) return true;
  const base = root === '/' ? '/' : `${root}/`;
  return target.startsWith(base);
}

export function basenameOf(path: string | null): string {
  const normalized = normalizePath(path);
  if (!normalized) return '';
  if (normalized === '/') return '/';
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

/** 最深的、包含 `target` 的那个根（服务端 `RootSet.root_for` 的同一条规则）。 */
export function deepestRoot(
  roots: readonly (string | null | undefined)[],
  target: string | null,
): string | null {
  const normalized = normalizePath(target);
  if (!normalized) return null;
  let best: string | null = null;
  for (const candidate of roots) {
    const root = normalizePath(candidate);
    if (!root || !isInside(root, normalized)) continue;
    if (best === null || root.length > best.length) best = root;
  }
  return best;
}

/**
 * 「上一级」目标：`null` 表示已经到顶/不允许再上。
 *
 * 顶部是**项目根**（会话 cwd 所属的最深 RootSet 根），不是 `/` —— 用户不能一路
 * 点回文件系统根；越界服务端也会 403，所以这里先按同一规则挡住。
 */
export function parentDir(current: string | null, ceiling: string | null): string | null {
  const dir = normalizePath(current);
  const top = normalizePath(ceiling);
  if (!dir || !top || dir === top) return null;
  if (!isInside(top, dir)) return null;
  const cut = dir.lastIndexOf('/');
  const parent = cut <= 0 ? '/' : dir.slice(0, cut);
  return isInside(top, parent) ? parent : null;
}

export function canGoUp(current: string | null, ceiling: string | null): boolean {
  return parentDir(current, ceiling) !== null;
}

export interface Crumb {
  name: string;
  /** 该级目录的绝对路径（点击 → `root=<path>`）。 */
  path: string;
}

/** 面包屑：从项目根到当前目录，最后一段是当前目录。 */
export function breadcrumb(current: string | null, ceiling: string | null): Crumb[] {
  const dir = normalizePath(current);
  if (!dir) return [];
  const top = normalizePath(ceiling);
  const start = top && isInside(top, dir) ? top : dir;
  const crumbs: Crumb[] = [{ name: basenameOf(start) || start, path: start }];
  if (start === dir) return crumbs;
  const tail = start === '/' ? dir.slice(1) : dir.slice(start.length + 1);
  let acc = start;
  for (const part of tail.split('/').filter(Boolean)) {
    acc = acc === '/' ? `/${part}` : `${acc}/${part}`;
    crumbs.push({ name: part, path: acc });
  }
  return crumbs;
}

/* ------------------------------------------------------------------- roots */

export interface RootContext {
  /** `/api/info.workspace`（daemon 自己的 workspace）。 */
  workspace?: string | null;
  /** `GET /api/projects` 的行（`path` = 项目根）。 */
  projects?: ReadonlyArray<{ path?: unknown }> | null;
  /** `/api/info.capabilities`。 */
  capabilities?: readonly string[] | null;
}

export interface FileRoot {
  /**
   * 打开文件面板时发给 `?root=` 的绝对目录；`null` = 不传（= daemon workspace，
   * 与改动前的请求逐字节一致：老 daemon 或不支持 `files.roots` 时走这条）。
   */
  root: string | null;
  /** 导航上界（项目根）；`null` = 不提供「上一级」/面包屑（保持旧行为）。 */
  ceiling: string | null;
  /** 会话 cwd（没有会话 / 没有 cwd 时 `null`）。 */
  cwd: string | null;
  /**
   * 会话 cwd 不在工作区 / 任何已注册项目内（例如 ACP agent 在 `$HOME` 里启动的
   * 会话）。此时 `root` 回退为 `null`（= daemon workspace），请求本身合法；面板
   * 渲染一条 `file.outsideWorkspace` 提示，告诉用户可以用 `nini workspace add`
   * 把该目录加进来。
   */
  outside: boolean;
}

/**
 * 文件面板的根：当前会话 cwd；没有会话或 daemon 不支持 `?root=` 时退回 workspace。
 *
 * 空态（`session` 为 undefined / cwd 为空）→ `root: null`，请求不带 `root`，
 * 与改动前完全一致。
 */
export function fileRootFor(
  session:
    | {
        cwd?: unknown;
        engine?: unknown;
        agent?: unknown;
        model?: unknown;
        project_id?: unknown;
      }
    | undefined
    | null,
  context: RootContext = {},
): FileRoot {
  // T1284: the echo bucket is a private data-layer project (`$NINI_HOME/echo`).
  // Its cwd must not reach the panel as a banner / root / breadcrumb; fall back
  // to the daemon workspace (root omitted) with no 「outside workspace」 line.
  if (isEchoBucketSession(session)) {
    return { root: null, ceiling: null, cwd: null, outside: false };
  }
  const cwd = normalizePath(session?.cwd);
  const workspace = normalizePath(context.workspace);
  if (!cwd) return { root: null, ceiling: null, cwd: null, outside: false };
  if (!hasCapability(context.capabilities, FILES_ROOTS_CAPABILITY)) {
    // 老 daemon 忽略 `root`：发了也只会读到 workspace 的树，所以按老行为不传，
    // 并把「上一级」关掉（没有可靠的边界就不让用户越界）。
    return { root: null, ceiling: null, cwd, outside: false };
  }
  const rootSet: (string | null | undefined)[] = [
    workspace,
    ...(context.projects ?? []).map((row) => {
      const value = row?.path;
      return typeof value === 'string' ? value : null;
    }),
  ];
  const ceiling = deepestRoot(rootSet, cwd);
  if (ceiling === null) {
    // The cwd is outside the daemon workspace *and* every registered project
    // (an ACP agent can run anywhere, e.g. `$HOME`). Sending it as `?root=`
    // would be refused with `root_not_allowed`; fall back to the daemon
    // workspace so the panel still opens, and let the UI explain why.
    return { root: null, ceiling: null, cwd, outside: true };
  }
  return { root: cwd, ceiling, cwd, outside: false };
}

/**
 * 会话切换 / 移动到别的项目后，面板应该停在哪个目录。
 *
 * 同一个根（只是 watcher 刷新、重新渲染）→ 保留用户当前的导航位置，不能把人
 * 从子目录里拽回会话 cwd；根变了（切会话、PATCH cwd 移动项目）→ 从新会话的
 * cwd（或 workspace，`null`）重新打开。
 */
export function reconcileDirectory(
  currentDir: string | null,
  previousRoot: string | null,
  nextRoot: string | null,
): string | null {
  return currentDir !== null && previousRoot === nextRoot ? currentDir : nextRoot;
}

/* --------------------------------------------------------------- requests */

function query(params: Array<[string, string | number | null | undefined]>): string {
  const search = new URLSearchParams();
  for (const [key, value] of params) {
    if (value === null || value === undefined || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export interface FileTarget {
  /** 绝对根（`?root=`）；`null`/缺省 = daemon workspace。 */
  root?: string | null;
  /**
   * 当前会话 id（`?session=`）。服务端据此把「该会话的 cwd」也当作合法根：
   * 会话目录内不校验、不审批（opencode 会话的 cwd 可以在 workspace 之外）。
   */
  session?: string | null;
}

export interface FileTreeTarget extends FileTarget {
  path?: string;
  depth?: number;
}

/** 与 `NiniClient.fileTree` 相同的形状，只多一个 `root`（不传时逐字节一致）。 */
export function fileTreeUrl(input: FileTreeTarget = {}): string {
  return `/api/files/tree${query([
    ['path', input.path ?? '.'],
    ['depth', input.depth ?? 2],
    ['root', input.root],
    ['session', input.session],
  ])}`;
}

export function fileContentUrl(input: FileTarget & { path: string }): string {
  return `/api/files/content${query([
    ['path', input.path],
    ['root', input.root],
    ['session', input.session],
  ])}`;
}

/**
 * T1378 — read-only preview for a local file link in a conversation.
 *
 * Unlike `/files/content` the host may name an absolute path outside every
 * root; a relative path is resolved against the session cwd (`session=`) or an
 * explicit `root=`. The route answers a `FileContent` shape.
 */
export function fileLinkPreviewUrl(
  input: FileTarget & { path: string; media?: boolean },
): string {
  return `/api/files/link-preview${query([
    ['path', input.path],
    ['root', input.root],
    ['session', input.session],
    // T1401: `media=true` asks for an image's bytes (base64) instead of UTF-8
    // text. A chat link can point outside every root, so `/api/files/raw` (which
    // needs `?root=`) cannot serve it — the JSON body is the one transport both
    // the web and the phone can draw from.
    ['media', input.media ? 'true' : null],
  ])}`;
}

/** `PUT /api/files/content`：正文走 body，根/会话走 query（与 `?root=` 同一规则）。 */
export function fileWriteUrl(root?: string | null, session?: string | null): string {
  return `/api/files/content${query([
    ['root', root],
    ['session', session],
  ])}`;
}

export function fileDiffUrl(input: FileTarget & { path?: string } = {}): string {
  return `/api/files/diff${query([
    ['path', input.path ?? '.'],
    ['root', input.root],
    ['session', input.session],
  ])}`;
}

type RequestClient = Pick<NiniClient, 'transport'>;

const asOptions = (signal?: AbortSignal): RequestOptions | undefined =>
  signal ? { signal } : undefined;

export async function fetchFileTree(
  client: RequestClient,
  input: FileTreeTarget & { signal?: AbortSignal } = {},
): Promise<FileNode[]> {
  const raw = await client.transport.request<unknown>(
    'GET',
    fileTreeUrl(input),
    undefined,
    asOptions(input.signal),
  );
  return parseTree(raw);
}


export async function fetchFileContent(
  client: RequestClient,
  input: FileTarget & { path: string; signal?: AbortSignal },
): Promise<FileContent> {
  return client.transport.request<FileContent>(
    'GET',
    fileContentUrl(input),
    undefined,
    asOptions(input.signal),
  );
}

export async function fetchLinkPreview(
  client: RequestClient,
  input: FileTarget & { path: string; signal?: AbortSignal },
): Promise<FileContent> {
  return client.transport.request<FileContent>(
    'GET',
    fileLinkPreviewUrl(input),
    undefined,
    asOptions(input.signal),
  );
}

/** T1401: the image answer of `GET /api/files/link-preview?media=true`. */
export interface LinkMedia {
  path: string;
  /** `image/png`, `image/jpeg`, … chosen by the daemon's extension whitelist. */
  mime: string;
  size: number;
  hash: string;
  /** Base64 (no data-URL prefix) bytes of the image. */
  content: string;
}

/**
 * `GET /api/files/link-preview?media=true` — the image bytes of a chat file
 * link. A daemon that does not know the flag answers the *text* shape instead
 * (FastAPI drops the unknown query param), so the answer is verified here: a
 * body without `encoding: 'base64'` or a non-image `mime` is `null`, and the
 * dialog falls back to "unsupported" rather than drawing a broken `<img>`.
 */
export async function fetchLinkMedia(
  client: RequestClient,
  input: FileTarget & { path: string; signal?: AbortSignal },
): Promise<LinkMedia | null> {
  const raw = await client.transport.request<unknown>(
    'GET',
    fileLinkPreviewUrl({ ...input, media: true }),
    undefined,
    asOptions(input.signal),
  );
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mime = typeof record.mime === 'string' ? record.mime : '';
  const content = typeof record.content === 'string' ? record.content : '';
  if (record.encoding !== 'base64' || !mime.startsWith('image/') || !content) return null;
  return {
    path: typeof record.path === 'string' ? record.path : input.path,
    mime,
    size: typeof record.size === 'number' ? record.size : 0,
    hash: typeof record.hash === 'string' ? record.hash : '',
    content,
  };
}

export async function fetchFileDiff(
  client: RequestClient,
  input: FileTarget & { path?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const raw = await client.transport.request<unknown>(
    'GET',
    fileDiffUrl(input),
    undefined,
    asOptions(input.signal),
  );
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return typeof record.diff === 'string' ? record.diff : '';
}

export async function writeFileContent(
  client: RequestClient,
  input: FileTarget & { path: string; content: string; expected_hash?: string },
): Promise<WriteFileResult> {
  const raw = await client.transport.request<unknown>('PUT', fileWriteUrl(input.root), {
    path: input.path,
    content: input.content,
    ...(input.expected_hash ? { expected_hash: input.expected_hash } : {}),
  });
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return { hash: typeof record.hash === 'string' ? record.hash : '' };
}

/* --------------------------------------------------------------------- pty */

/**
 * 新建 PTY 的 `cwd` 默认 = 会话 cwd；`null` 时**不带**这个字段，让 daemon 用
 * 它自己的 workspace（空态语义，与改动前一致）。
 */
export function ptyCwdOf(
  session:
    | {
        cwd?: unknown;
        engine?: unknown;
        agent?: unknown;
        model?: unknown;
        project_id?: unknown;
      }
    | undefined
    | null,
): string | null {
  if (isEchoBucketSession(session)) return null;
  return normalizePath(session?.cwd);
}

export interface PtyStartOptions {
  cwd?: string;
  cols: number;
  rows: number;
}

export function ptyOptions(
  cwd: string | null,
  cols: number,
  rows: number,
): PtyStartOptions {
  const start = normalizePath(cwd);
  return { cols, rows, ...(start ? { cwd: start } : {}) };
}
