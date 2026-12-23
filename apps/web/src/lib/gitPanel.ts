/**
 * Git floating panel: the wire shapes, parsing, and the pure bits of the window.
 *
 * 用户需求（2026-12-09）：各端加一个 git 浮窗，「检测到当前目录是 git 初始化的
 * 项目根目录」才显示，内容 = 代码改动列表 + 本地分支列表 + 当前分支与远程分支的
 * 版本差异；**懒加载**。
 *
 * 所以这里的原则：
 *
 * * `probe` 只有一次 `rev-parse`（发现不是仓库根就什么都不显示），
 * * `status` 只在浮窗真正打开时读，关掉后不轮询，
 * * 解析一律防御式：老 daemon 没有 `/api/git/*`（404）就当作「没有这个功能」，
 *   而不是让整个界面报错。
 */

export interface GitProbe {
  isGit: boolean;
  isRoot: boolean;
  root: string;
  branch: string;
  sha: string;
  /** The probed directory is a linked worktree (`git worktree add`), not the main tree. */
  isWorktree: boolean;
  /** The repository's main working tree (`root` itself outside a worktree). */
  mainRoot: string;
  /** `bare_repository` / `no_worktree` when git sees a repo but no work tree; else ''. */
  error: string;
}

export interface GitChange {
  path: string;
  status: string;
  staged: boolean;
  untracked: boolean;
  renameFrom: string | null;
}

export interface GitBranch {
  name: string;
  sha: string;
  upstream: string;
  ahead: number;
  behind: number;
  current: boolean;
}

export interface GitCommit {
  sha: string;
  subject: string;
}

export interface GitStatus {
  root: string;
  branch: string;
  detached: boolean;
  sha: string;
  upstream: string;
  ahead: number;
  behind: number;
  hasRemote: boolean;
  changes: GitChange[];
  branches: GitBranch[];
  aheadCommits: GitCommit[];
  behindCommits: GitCommit[];
  isWorktree: boolean;
  mainRoot: string;
  /** `bare_repository` / `no_worktree` / `git_not_installed` — why nothing can be shown. */
  error: string;
}

export type GitChangeGroup = 'staged' | 'unstaged' | 'untracked' | 'conflict';

/** One file touched by a commit (from `GET /api/git/log` / `/commit`). */
export interface GitCommitFile {
  path: string;
  /** added | modified | deleted | renamed | copied | typechange | conflict */
  status: string;
  /** null when git reports `-` (binary file: no line counts). */
  additions: number | null;
  deletions: number | null;
  /** Original path for a rename/copy; null otherwise. */
  oldPath: string | null;
}

/** One row of the history tab: time, author, subject, changed files. */
export interface GitLogEntry {
  sha: string;
  shortSha: string;
  author: string;
  authorEmail: string;
  /** ISO 8601 author date (`%aI`). */
  date: string;
  subject: string;
  files: GitCommitFile[];
  additions: number;
  deletions: number;
  fileCount: number;
}

/** A commit's full detail: the log entry plus the unified patch. */
export interface GitCommitDetail extends GitLogEntry {
  diff: string;
  truncated: boolean;
}

export interface GitLog {
  isGit: boolean;
  root: string;
  branch: string;
  entries: GitLogEntry[];
}

/** One row of `GET /api/git/worktrees`: git's own facts plus nini's ledger. */
export interface GitWorktree {
  path: string;
  name: string;
  branch: string;
  head: string;
  detached: boolean;
  bare: boolean;
  /** first record of `git worktree list` — never removable. */
  isMain: boolean;
  /** the worktree the open session sits in (`current`). */
  isCurrent: boolean;
  locked: string;
  prunable: string;
  /** under `<home>/worktrees` — created by nini's own panel. */
  managed: boolean;
  /** `taskScoped` (disposable) / `permanent`; '' for a hand-made worktree. */
  retention: string;
  createdAt: string;
  lastAccessedAt: string;
  sessionId: string;
}

export interface GitWorktreeList {
  isGit: boolean;
  root: string;
  mainRoot: string;
  isWorktree: boolean;
  current: string;
  items: GitWorktree[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function lineCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function parseCommitFile(raw: unknown): GitCommitFile | null {
  const data = asRecord(raw);
  const path = text(data.path);
  if (!path) return null;
  return {
    path,
    status: text(data.status, 'modified'),
    additions: lineCount(data.additions),
    deletions: lineCount(data.deletions),
    oldPath: typeof data.old_path === 'string' ? data.old_path : null,
  };
}

function parseLogEntry(raw: unknown): GitLogEntry | null {
  const data = asRecord(raw);
  const sha = text(data.sha);
  if (!sha) return null;
  const files = parseList(data.files, parseCommitFile);
  const shortSha = text(data.short_sha, sha.slice(0, 8));
  return {
    sha,
    shortSha,
    author: text(data.author),
    authorEmail: text(data.author_email),
    date: text(data.date),
    subject: text(data.subject),
    files,
    additions: count(data.additions),
    deletions: count(data.deletions),
    fileCount: typeof data.file_count === 'number' ? count(data.file_count) : files.length,
  };
}

/**
 * `GET /api/git/log` → the history list. Tolerant on purpose: a 404 from an
 * older daemon, a missing field or a non-object answer yields an empty list
 * instead of breaking the panel.
 */
export function parseGitLog(raw: unknown): GitLog {
  if (Array.isArray(raw)) {
    return {
      isGit: true,
      root: '',
      branch: '',
      entries: parseList(raw, parseLogEntry),
    };
  }
  const data = asRecord(raw);
  return {
    isGit: data.is_git === true,
    root: text(data.root),
    branch: text(data.branch),
    entries: parseList(data.entries, parseLogEntry),
  };
}

/** `GET /api/git/commit` → one commit's detail, or null when it has none. */
export function parseGitCommit(raw: unknown): GitCommitDetail | null {
  const data = asRecord(raw);
  const commit = parseLogEntry(data.commit);
  if (!commit) return null;
  const payload = asRecord(data.commit);
  return {
    ...commit,
    diff: text(payload.diff),
    truncated: payload.truncated === true,
  };
}

/** ISO 8601 → local `YYYY-MM-DD HH:mm`; an unparseable value is returned as-is. */
export function formatGitTime(iso: string): string {
  const value = (iso || '').trim();
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** Letter badge for a file in a commit (same vocabulary as `changeBadge`). */
export function commitFileBadge(file: GitCommitFile): string {
  const map: Record<string, string> = {
    added: 'A',
    deleted: 'D',
    renamed: 'R',
    copied: 'C',
    typechange: 'T',
    conflict: '!',
    modified: 'M',
  };
  return map[file.status] ?? 'M';
}

export function parseGitProbe(raw: unknown, fallbackRoot: string): GitProbe {
  const data = asRecord(raw);
  return {
    isGit: data.is_git === true,
    isRoot: data.is_root === true,
    root: text(data.root, fallbackRoot),
    branch: text(data.branch),
    sha: text(data.sha),
    isWorktree: data.is_worktree === true,
    mainRoot: text(data.main_root),
    error: text(data.error),
  };
}

/** `bare_repository` / `no_worktree` — a repository git found but cannot read as a work tree. */
export function gitProbeBroken(probe: GitProbe | null | undefined): boolean {
  return Boolean(probe && !probe.isRoot && probe.error);
}

/**
 * Whether the panel and the ball exist for this probe: a repository root, **or**
 * a repository whose work tree cannot be read (`error`), so the failure is said
 * out loud instead of the ball silently vanishing (`~/nini` with core.bare=true).
 */
export function gitProbeOpenable(probe: GitProbe | null | undefined): boolean {
  return Boolean(probe && (probe.isRoot || probe.error));
}

/** i18n key for a `/api/git/*` `error` code. */
export function gitErrorKey(code: string): string {
  if (code === 'bare_repository') return 'git.error.bare';
  if (code === 'no_worktree') return 'git.error.noWorktree';
  if (code === 'git_not_installed') return 'git.error.notInstalled';
  return 'git.error.generic';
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

function parseBranch(raw: unknown): GitBranch | null {
  const data = asRecord(raw);
  const name = text(data.name);
  if (!name) return null;
  return {
    name,
    sha: text(data.sha),
    upstream: text(data.upstream),
    ahead: count(data.ahead),
    behind: count(data.behind),
    current: data.current === true,
  };
}

function parseCommit(raw: unknown): GitCommit | null {
  const data = asRecord(raw);
  const sha = text(data.sha);
  if (!sha) return null;
  return { sha, subject: text(data.subject) };
}

function parseList<T>(value: unknown, parse: (raw: unknown) => T | null): T[] {
  return Array.isArray(value) ? value.map(parse).filter((item): item is T => item !== null) : [];
}

export function parseGitStatus(raw: unknown): GitStatus {
  const data = asRecord(raw);
  return {
    root: text(data.root),
    branch: text(data.branch),
    detached: data.detached === true,
    sha: text(data.sha),
    upstream: text(data.upstream),
    ahead: count(data.ahead),
    behind: count(data.behind),
    hasRemote: data.has_remote === true,
    changes: parseList(data.changes, parseChange),
    branches: parseList(data.branches, parseBranch),
    aheadCommits: parseList(data.ahead_commits, parseCommit),
    behindCommits: parseList(data.behind_commits, parseCommit),
    isWorktree: data.is_worktree === true,
    mainRoot: text(data.main_root),
    error: text(data.error),
  };
}

function parseWorktree(raw: unknown): GitWorktree | null {
  const data = asRecord(raw);
  const path = text(data.path);
  if (!path) return null;
  return {
    path,
    name: text(data.name, path.split('/').pop() ?? path),
    branch: text(data.branch),
    head: text(data.head),
    detached: data.detached === true,
    bare: data.bare === true,
    isMain: data.is_main === true,
    isCurrent: data.is_current === true,
    locked: text(data.locked),
    prunable: text(data.prunable),
    managed: data.managed === true,
    retention: text(data.retention),
    createdAt: text(data.created_at),
    lastAccessedAt: text(data.last_accessed_at),
    sessionId: text(data.session_id),
  };
}

/** `GET /api/git/worktrees` → the Worktree tab's list (tolerant like the other parsers). */
export function parseGitWorktrees(raw: unknown): GitWorktreeList {
  const data = asRecord(raw);
  return {
    isGit: data.is_git === true,
    root: text(data.root),
    mainRoot: text(data.main_root),
    isWorktree: data.is_worktree === true,
    current: text(data.current),
    items: parseList(data.items, parseWorktree),
  };
}

/** Main working tree first, then the one this session is in, then by path. */
export function sortWorktrees(items: readonly GitWorktree[]): GitWorktree[] {
  return [...items].sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
}

/** `main ↑2 ↓1` — the one-line state shown on the chip and the panel header. */
export function gitBranchLabel(status: GitStatus | null): string {
  if (!status) return '';
  const name = status.branch || (status.detached ? `@${status.sha}` : 'HEAD');
  const parts = [name];
  if (status.ahead) parts.push(`↑${status.ahead}`);
  if (status.behind) parts.push(`↓${status.behind}`);
  return parts.join(' ');
}

/**
 * Right-side badge of a change row: the *most interesting* porcelain letter.
 *
 * Worktree wins over index (a file staged and then edited again shows the new
 * edit), and untracked/conflict are spelled out because a bare `?`/`U` is
 * opaque in a small window.
 */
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

/** Where a change belongs in the list: staged first, untracked/conflict last. */
export function changeGroup(change: GitChange): GitChangeGroup {
  if (change.untracked) return 'untracked';
  if (change.status === 'conflict') return 'conflict';
  return change.staged ? 'staged' : 'unstaged';
}

export const GIT_GROUP_ORDER: GitChangeGroup[] = ['staged', 'unstaged', 'conflict', 'untracked'];

export interface GitChangeBuckets {
  staged: GitChange[];
  unstaged: GitChange[];
  conflict: GitChange[];
  untracked: GitChange[];
}

export function groupChanges(changes: readonly GitChange[]): GitChangeBuckets {
  const buckets: GitChangeBuckets = { staged: [], unstaged: [], conflict: [], untracked: [] };
  for (const change of changes) buckets[changeGroup(change)].push(change);
  return buckets;
}

/** Newest-commit-ordered local branches, current one first. */
export function sortBranches(branches: readonly GitBranch[]): GitBranch[] {
  return [...branches].sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** `↑2 ↓0` for one branch row; empty when it tracks nothing. */
export function branchTrackingLabel(branch: GitBranch): string {
  if (!branch.upstream) return '';
  const parts: string[] = [];
  if (branch.ahead) parts.push(`↑${branch.ahead}`);
  if (branch.behind) parts.push(`↓${branch.behind}`);
  return parts.length ? parts.join(' ') : '✓';
}

/* ------------------------------------------------------------------ window */

export interface GitBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const GIT_BOX_KEY = 'nini.web.gitBox';
export const GIT_MIN_WIDTH = 340;
export const GIT_MIN_HEIGHT = 260;

export function defaultGitBox(viewport: { width: number; height: number }): GitBox {
  const width = Math.min(420, Math.max(GIT_MIN_WIDTH, viewport.width - 48));
  const height = Math.min(520, Math.max(GIT_MIN_HEIGHT, Math.round(viewport.height * 0.6)));
  return {
    x: Math.max(12, viewport.width - width - 24),
    y: Math.max(12, viewport.height - height - 120),
    width,
    height,
  };
}

/** Keep the window on screen: a shrunk viewport must never hide its header. */
export function clampGitBox(box: GitBox, viewport: { width: number; height: number }): GitBox {
  const width = Math.min(
    Math.max(box.width, GIT_MIN_WIDTH),
    Math.max(GIT_MIN_WIDTH, viewport.width - 16),
  );
  const height = Math.min(
    Math.max(box.height, GIT_MIN_HEIGHT),
    Math.max(GIT_MIN_HEIGHT, viewport.height - 16),
  );
  return {
    x: Math.min(Math.max(box.x, 8 - width + 80), viewport.width - 80),
    y: Math.min(Math.max(box.y, 8), viewport.height - 40),
    width,
    height,
  };
}

export function moveGitBox(box: GitBox, dx: number, dy: number): GitBox {
  return { ...box, x: box.x + dx, y: box.y + dy };
}

export function resizeGitBox(box: GitBox, dx: number, dy: number): GitBox {
  return {
    ...box,
    width: Math.max(GIT_MIN_WIDTH, box.width + dx),
    height: Math.max(GIT_MIN_HEIGHT, box.height + dy),
  };
}

export function loadGitBox(
  storage: Pick<Storage, 'getItem'> | null,
  key: string = GIT_BOX_KEY,
): GitBox | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const data = asRecord(JSON.parse(raw));
    const box = {
      x: Number(data.x),
      y: Number(data.y),
      width: Number(data.width),
      height: Number(data.height),
    };
    if (!Object.values(box).every((value) => Number.isFinite(value))) return null;
    return box;
  } catch {
    return null;
  }
}

export function saveGitBox(
  storage: Pick<Storage, 'setItem'> | null,
  box: GitBox,
  key: string = GIT_BOX_KEY,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(box));
  } catch {
    /* a full quota must not break dragging */
  }
}

/**
 * A status read is worth keeping only while the panel is open, and only after
 * the branch/dir it was read for is still the one on screen.
 */
export function gitStatusIsStale(status: GitStatus | null, root: string | null): boolean {
  if (!status) return true;
  return Boolean(root) && status.root !== root;
}
