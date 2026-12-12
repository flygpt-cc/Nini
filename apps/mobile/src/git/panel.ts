/**
 * Git panel on the phone — the pure half (T755).
 *
 * 用户已确认范围：**只读 + 暂存 / 取消暂存 / 丢弃**（分支切换与新建不在本期）。
 * 协议完全对齐 web（`apps/web/src/lib/gitPanel.ts` + `useStore` 的 `git*`
 * action），这里只做手机需要的子集 + 手机特有的三件事：
 *
 *   1. **入口门禁**：`probe` 只认 `is_git && is_root`；404 / 老 daemon / 网络
 *      失败 / 不是仓库 —— 一律没有入口（不给空面板）。
 *   2. **丢弃必须二次确认**：`writeRequest()` 对 `discard` 返回 `null`，除非
 *      调用方显式带 `confirmed: true`。确认对话框之前根本构造不出请求，所以
 *      「忘了弹确认」在结构上不可能发出写请求。
 *   3. **diff 上限**：200 KiB / 3000 行，超限截断并在界面明确标注「已截断」，
 *      且截断点不切开 UTF-8 码点（否则 diff 里会出现 `\uFFFD`）。
 *
 * Dependency-free on purpose（无 React / react-native / SDK import），所以
 * `apps/mobile/scripts/git-panel.test.mjs` 能用 node 的类型剥离直接 import。
 */

/* ---------------------------------------------------------------- types */

export interface GitProbe {
  isGit: boolean;
  isRoot: boolean;
  root: string;
  branch: string;
  sha: string;
}

export interface GitChange {
  path: string;
  status: string;
  staged: boolean;
  untracked: boolean;
  renameFrom: string | null;
}

export interface GitStatus {
  isGit: boolean;
  isRoot: boolean;
  root: string;
  branch: string;
  detached: boolean;
  sha: string;
  changes: GitChange[];
}

export type GitChangeGroup = 'staged' | 'unstaged' | 'untracked';

export const GIT_GROUP_ORDER: readonly GitChangeGroup[] = ['staged', 'unstaged', 'untracked'];

export interface GitChangeBuckets {
  staged: GitChange[];
  unstaged: GitChange[];
  untracked: GitChange[];
}

/* -------------------------------------------------------------- parsing */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

export function parseGitProbe(raw: unknown): GitProbe {
  const data = asRecord(raw);
  return {
    isGit: data.is_git === true,
    isRoot: data.is_root === true,
    root: text(data.root),
    branch: text(data.branch),
    sha: text(data.sha),
  };
}

function parseChange(raw: unknown): GitChange | null {
  const data = asRecord(raw);
  const path = text(data.path);
  if (!path) return null;
  return {
    path,
    status: text(data.status, 'modified'),
    staged: data.staged === true,
    untracked: data.untracked === true,
    renameFrom: typeof data.rename_from === 'string' ? data.rename_from : null,
  };
}

export function parseGitStatus(raw: unknown): GitStatus {
  const data = asRecord(raw);
  const changes = Array.isArray(data.changes)
    ? data.changes.map(parseChange).filter((item): item is GitChange => item !== null)
    : [];
  return {
    isGit: data.is_git === true,
    isRoot: data.is_root === true,
    root: text(data.root),
    branch: text(data.branch),
    detached: data.detached === true,
    sha: text(data.sha),
    changes,
  };
}

/**
 * The one gate for the header entry: nothing renders until a probe answered
 * *and* the session directory is the repository root.
 */
export function gitEntryVisible(probe: GitProbe | null, ready: boolean): boolean {
  if (!ready) return false;
  if (!probe) return false;
  return probe.isGit && probe.isRoot;
}

/* ------------------------------------------------------------- requests */

export interface GitRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
}

function sessionQuery(sessionId: string): string {
  return `session=${encodeURIComponent(sessionId)}`;
}

export function probeRequest(sessionId: string): GitRequest {
  return { method: 'GET', path: `/api/git/probe?${sessionQuery(sessionId)}` };
}

export function statusRequest(sessionId: string): GitRequest {
  return { method: 'GET', path: `/api/git/status?${sessionQuery(sessionId)}` };
}

/** `path` / `staged` / `untracked` spell exactly like web's `loadGitDiff`. */
export function diffRequest(
  sessionId: string,
  path: string,
  staged = false,
  untracked = false,
): GitRequest {
  const params = new URLSearchParams({ session: sessionId, path });
  if (staged) params.set('staged', 'true');
  if (untracked) params.set('untracked', 'true');
  return { method: 'GET', path: `/api/git/diff?${params.toString()}` };
}

export type GitWriteKind = 'stage' | 'unstage' | 'discard';

export interface GitWriteIntent {
  kind: GitWriteKind;
  paths: readonly string[];
  /** Only read by `discard` — mirrors `GitDiscardIn.untracked`. */
  untracked?: boolean;
  /**
   * The user has answered the discard dialog. `stage` / `unstage` ignore it;
   * `discard` without it yields **no request at all**.
   */
  confirmed?: boolean;
}

/**
 * Build the write request, or `null` when the intent is not sendable.
 *
 * `discard` is deliberately gated here rather than only in the screen: the
 * confirmation is a property of the action, and a caller that skips the dialog
 * gets `null` instead of silently destroying uncommitted work.
 */
export function writeRequest(intent: GitWriteIntent, sessionId?: string): GitRequest | null {
  const paths = (intent.paths ?? []).map((path) => String(path).trim()).filter(Boolean);
  if (paths.length === 0) return null;
  if (intent.kind === 'discard' && intent.confirmed !== true) return null;
  const session = sessionId ?? '';
  if (!session) return null;
  const query = sessionQuery(session);
  if (intent.kind === 'stage') {
    return { method: 'POST', path: `/api/git/stage?${query}`, body: { paths } };
  }
  if (intent.kind === 'unstage') {
    return { method: 'POST', path: `/api/git/unstage?${query}`, body: { paths } };
  }
  return {
    method: 'POST',
    path: `/api/git/discard?${query}`,
    body: { paths, untracked: intent.untracked === true },
  };
}

/* --------------------------------------------------------------- errors */

export type GitErrorKind =
  | 'offline'
  | 'timeout'
  | 'unsupported'
  | 'notRepo'
  | 'noGit'
  | 'sessionGone'
  | 'rejected'
  | 'failed'
  | 'unknown';

export const GIT_ERROR_KINDS: readonly GitErrorKind[] = [
  'offline',
  'timeout',
  'unsupported',
  'notRepo',
  'noGit',
  'sessionGone',
  'rejected',
  'failed',
  'unknown',
];

export const GIT_ERROR_KEYS: Record<GitErrorKind, string> = {
  offline: 'git.error.offline',
  timeout: 'git.error.timeout',
  unsupported: 'git.error.unsupported',
  notRepo: 'git.error.notRepo',
  noGit: 'git.error.noGit',
  sessionGone: 'git.error.sessionGone',
  rejected: 'git.error.rejected',
  failed: 'git.error.failed',
  unknown: 'git.error.unknown',
};

function errorParts(error: unknown): { status: number; code: string; message: string } {
  const data = asRecord(error);
  const status = typeof data.status === 'number' ? data.status : 0;
  const code = text(data.code);
  const message = text(data.message);
  return { status, code, message };
}

/** Map an SDK `NiniApiError`-shaped failure to one kind the copy table knows. */
export function gitErrorKind(error: unknown): GitErrorKind {
  // Only the SDK's error object carries `status`/`code`; anything else (a bare
  // string, `undefined`, a DOM event) has nothing to map and stays generic.
  if (!error || typeof error !== 'object') return 'unknown';
  const { status, code } = errorParts(error);
  if (status === 0 || code === 'network_error' || code === 'rpc_offline' || code === 'rpc_disconnected') {
    return 'offline';
  }
  if (code === 'rpc_timeout' || status === 504) return 'timeout';
  if (code === 'session_not_found') return 'sessionGone';
  if (code === 'not_a_repository') return 'notRepo';
  if (code === 'git_not_installed') return 'noGit';
  if (status === 404 || code === 'not_found' || code === 'http_404') return 'unsupported';
  if (code === 'git_failed' || status === 422 || code === 'unprocessable') return 'rejected';
  if (status >= 500) return 'failed';
  return 'unknown';
}

/**
 * Readable copy for a git failure. The translate function is `t` from
 * `src/i18n.ts`: keeping the table out of this module is what makes it
 * dependency-free (and the test asserts every key exists in both languages).
 *
 * `422 git_failed` carries git's own stderr as `message` — that text *is* the
 * diagnosis (dirty tree, detached HEAD, …), so `rejected` shows it verbatim.
 */
export function gitErrorText(
  error: unknown,
  translate: (key: string, params?: Record<string, string | number>) => string,
): string {
  const kind = gitErrorKind(error);
  const { message } = errorParts(error);
  const params: Record<string, string | number> = { message: message || kind };
  return translate(GIT_ERROR_KEYS[kind], params);
}

/* ------------------------------------------------------------------ diff */

/** One preview: 200 KiB or 3000 lines, whichever comes first. */
export const GIT_DIFF_MAX_BYTES = 200 * 1024;
export const GIT_DIFF_MAX_LINES = 3000;

export interface TruncatedDiff {
  text: string;
  lines: number;
  truncated: boolean;
}

/** UTF-8 byte length without Node types (the `Buffer` global is not in the RN lib). */
export function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // Surrogate pair = one 4-byte codepoint; a lone high surrogate below is
      // not a character we ever emit, but count it as 3 to stay conservative.
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

/** `wc -l` semantics: a trailing newline ends the last line, it does not add one. */
function countLines(value: string): number {
  if (value === '') return 0;
  const parts = value.split('\n');
  return value.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * Cap a diff without ever emitting half a UTF-8 codepoint.
 *
 * `lines` counts complete lines in `text` (a trailing newline ends the last
 * one), so `text.split('\n').length === lines` holds for the UI's line count.
 */
export function truncateDiff(diff: string): TruncatedDiff {
  if (typeof diff !== 'string' || diff.length === 0) {
    return { text: '', lines: 0, truncated: false };
  }
  if (
    utf8Length(diff) <= GIT_DIFF_MAX_BYTES &&
    countLines(diff) <= GIT_DIFF_MAX_LINES
  ) {
    return { text: diff, lines: countLines(diff), truncated: false };
  }

  const rawLines = diff.split('\n');
  const kept: string[] = [];
  let bytes = 0;
  for (const line of rawLines) {
    if (kept.length >= GIT_DIFF_MAX_LINES) break;
    const extra = utf8Length(line) + (kept.length > 0 ? 1 : 0);
    if (bytes + extra <= GIT_DIFF_MAX_BYTES) {
      kept.push(line);
      bytes += extra;
      continue;
    }
    // This line would cross the byte cap: keep the longest prefix that fits,
    // slicing on code-unit boundaries only and trimming a dangling high
    // surrogate (which is what produces `\uFFFD` after encoding).
    let budget = GIT_DIFF_MAX_BYTES - bytes - (kept.length > 0 ? 1 : 0);
    let prefix = '';
    for (const char of line) {
      const charBytes = utf8Length(char);
      if (charBytes > budget) break;
      prefix += char;
      budget -= charBytes;
    }
    if (prefix) kept.push(prefix);
    return { text: kept.join('\n'), lines: kept.length, truncated: true };
  }

  const text = kept.join('\n');
  return { text, lines: kept.length, truncated: true };
}

/* -------------------------------------------------------------- grouping */

export function changeGroup(change: GitChange): GitChangeGroup {
  if (change.untracked) return 'untracked';
  return change.staged ? 'staged' : 'unstaged';
}

export function groupChanges(changes: readonly GitChange[]): GitChangeBuckets {
  const buckets: GitChangeBuckets = { staged: [], unstaged: [], untracked: [] };
  for (const change of changes) buckets[changeGroup(change)].push(change);
  return buckets;
}

/** Same vocabulary as web's `changeBadge`: the worktree letter wins. */
export function changeBadge(change: GitChange): string {
  if (change.untracked) return 'U?';
  if (change.status === 'conflict') return '!!';
  const map: Record<string, string> = {
    added: 'A',
    deleted: 'D',
    renamed: 'R',
    copied: 'C',
    typechange: 'T',
    modified: 'M',
  };
  return map[change.status] ?? 'M';
}

/* --------------------------------------------------------------- shell glue */

/** iOS/Android minimum comfortable tap target — every row/button owns this. */
export const GIT_TOUCH = 44;

export interface GitToolTab {
  tool: 'files' | 'terminal' | 'git';
  labelKey: 'files.title' | 'terminal.title' | 'git.title';
  glyph: string;
  testID: string;
}

/**
 * The chat header's git tab. It is appended to `chatToolTabs()` only when the
 * probe said root; keeping the constant here (next to the probe gate) makes the
 * label / glyph / testID a single source for the header and the tests.
 */
export const GIT_TOOL_TAB: GitToolTab = {
  tool: 'git',
  labelKey: 'git.title',
  glyph: '⑂',
  testID: 'chat-git',
};

/**
 * The chat header's tool tabs, with git appended **only** when the probe said
 * root. Kept here (not in `layout/chat-tools.ts`) because it depends on the
 * probe answer; `chat-tools.ts` still owns the session-present gate.
 */
export function chatToolsWithGit(hasGit: boolean): GitToolTab[] {
  const tabs: GitToolTab[] = [
    { tool: 'files', labelKey: 'files.title', glyph: '▤', testID: 'chat-files' },
    { tool: 'terminal', labelKey: 'terminal.title', glyph: '>_', testID: 'chat-terminal' },
  ];
  if (hasGit) tabs.push(GIT_TOOL_TAB);
  return tabs;
}
