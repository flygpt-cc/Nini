/**
 * The daemon side of 创作: `CreativeTransport` over the existing REST routes.
 *
 * Three rules this file exists to keep:
 *
 * 1. **Paths never leave the work directory.** Every `readText` / `writeText` /
 *    `listDir` path is work-relative (`work.json`, `chapters/ch-01.md`); the
 *    adapter prefixes `nini-works/<slug>/` and passes the absolute workspace as
 *    `root=`, so the daemon's own containment check (§R2.1) stays the authority.
 * 2. **`prompt` resolves only when the turn is over.** The runtime reads the
 *    chapter file the moment `prompt` returns; if this adapter returned after
 *    the POST, the pipeline would find an empty file and fail a chapter that the
 *    agent was still writing. So it polls `snapshot` until the session is idle
 *    *after* having been seen running (or after the message count grew).
 * 3. **Degrade, don't pretend.** A missing capability bit means "do not ask":
 *    no generator list without `media.jobs`, and no byte URL without
 *    `files.raw` (chapter text uses `files/content`, which is plain UTF-8).
 *
 * No React, no `fetch`: the `request` function is injected (the store's transport
 * in the app, a fake in `scripts/creation.test.mjs`).
 */
import {
  TURN_TIMEOUT_MS,
  WORK_ROOT,
  countAssistantText,
  waitForTurnEnd,
  workDirPath,
  type CreativeTransport,
  type MediaGenerator,
} from '@nini/creative';

/** The store's transport, narrowed to what 创作 needs. */
export type RequestFn = (method: string, path: string, body?: unknown) => Promise<unknown>;

/** `files.raw` (§41) — bytes for images / audio / video previews. */
export const FILES_RAW_CAPABILITY = 'files.raw';
/** `media.jobs` (§11.3) — the daemon has a generator wired. */
export const MEDIA_JOBS_CAPABILITY = 'media.jobs';

/**
 * 15 minutes is the per-turn wall-clock ceiling on the daemon's side (§5.3: 1800 s).
 *
 * The *wait* policy itself lives in the package (`waitForTurnEnd` / `planTurnWait`):
 * a prompt response without `message_id` gets a 120 s fallback instead of this
 * ceiling so an old daemon cannot make a fast turn look stuck for 15 minutes (T820).
 */
export const DEFAULT_TURN_TIMEOUT_MS = TURN_TIMEOUT_MS;
export const DEFAULT_POLL_MS = 500;

export interface CreationCaps {
  /** `files.raw` is advertised: media could be painted inline. */
  canPreview: boolean;
  /** `media.jobs` is advertised: a generator list / job submit is meaningful. */
  canGenerate: boolean;
}

export function creationCaps(capabilities: readonly string[] | null | undefined): CreationCaps {
  const has = (bit: string) => Array.isArray(capabilities) && capabilities.includes(bit);
  return {
    canPreview: has(FILES_RAW_CAPABILITY),
    canGenerate: has(MEDIA_JOBS_CAPABILITY),
  };
}

/**
 * What an asset looks like without `files.raw`: a path and a size, no thumb.
 *
 * §41.5 forbids rendering a dead `<Image>` / `<video>`; a line of text is the
 * honest fallback and is also what the 正文 tree shows for `assets/`.
 */
export function assetLine(input: { path: string; size: number; canPreview: boolean }): string {
  const bytes = Number.isFinite(input.size) && input.size > 0 ? Math.round(input.size) : 0;
  const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
  return `${input.path} · ${size}${input.canPreview ? '' : ' · 本机不支持预览'}`;
}

/* --------------------------------------------------------------- generators */

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

const MEDIA_KINDS = new Set(['image', 'audio', 'video', 'music', 'concat']);

function generatorOf(raw: unknown): MediaGenerator | null {
  const row = asRecord(raw);
  const id = typeof row.id === 'string' ? row.id : '';
  const kind = typeof row.kind === 'string' && MEDIA_KINDS.has(row.kind) ? row.kind : '';
  if (!id || !kind) return null;
  return {
    id,
    kind: kind as MediaGenerator['kind'],
    label: typeof row.label === 'string' && row.label ? row.label : id,
    available: row.available === true,
    reason: typeof row.reason === 'string' && row.reason ? row.reason : null,
    output_ext: typeof row.output_ext === 'string' ? row.output_ext : '',
  };
}

/**
 * `GET /api/media/generators`, gated on `media.jobs`.
 *
 * Without the bit there is no route to read, so the answer is `[]` **without a
 * request** — the picker then says 「本机未配置…生成器」, which is true for this
 * daemon as well as for an old one. A failing route is the same `[]`, never a
 * thrown screen.
 */
export async function readGenerators(input: {
  request: RequestFn;
  capabilities: readonly string[] | null | undefined;
}): Promise<MediaGenerator[]> {
  if (!creationCaps(input.capabilities).canGenerate) return [];
  try {
    const raw = await input.request('GET', '/api/media/generators');
    const items = asRecord(raw).items;
    if (!Array.isArray(items)) return [];
    return items.map(generatorOf).filter((item): item is MediaGenerator => item !== null);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ usage */

/** One console-log row's usage, as the phone displays it. */
export interface ConsoleUsage {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
}

function usageOf(raw: unknown): ConsoleUsage | null {
  const row = asRecord(raw);
  const usage = asRecord(row.usage);
  const pick = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  const totals: ConsoleUsage = {
    input: pick(usage.input),
    output: pick(usage.output),
    cached: pick(usage.cached),
    reasoning: pick(usage.reasoning),
  };
  return totals.input + totals.output + totals.reasoning + totals.cached === 0 ? null : totals;
}

/**
 * `GET /api/sessions/{id}/console-log` — the real per-call usage (§5.5 闸三).
 *
 * `null` means **unknown**, not zero: an old daemon answers 501, a dead network
 * throws, and both must read as 「未获取到用量」 instead of a fabricated 0.
 */
export async function readSessionUsage(
  request: RequestFn,
  sessionId: string | null,
): Promise<ConsoleUsage | null> {
  if (!sessionId) return null;
  try {
    const raw = await request(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/console-log?limit=200`,
    );
    const items = asRecord(raw).items;
    if (!Array.isArray(items)) return null;
    const total: ConsoleUsage = { input: 0, output: 0, cached: 0, reasoning: 0 };
    let seen = false;
    for (const item of items) {
      const usage = usageOf(item);
      if (!usage) continue;
      seen = true;
      total.input += usage.input;
      total.output += usage.output;
      total.cached += usage.cached;
      total.reasoning += usage.reasoning;
    }
    return seen ? total : null;
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------- transport */

export interface DaemonTransportOptions {
  request: RequestFn;
  /** Absolute workspace root on the daemon (from `server.hello.workspace`). */
  workspace: string;
  slug: string;
  /** Session title, so the row is recognisable in 对话. */
  title?: string;
  turnTimeoutMs?: number;
  pollMs?: number;
  /** Injected for the test: no real clock, no real sleep. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  requestId?: () => string;
  /** Called when this adapter creates its session (the screen reads usage). */
  onSession?: (sessionId: string) => void;
}

export interface DaemonTransport extends CreativeTransport {
  /** The session this adapter created, or `null` before the first turn. */
  sessionId(): string | null;
}

export function createDaemonTransport(options: DaemonTransportOptions): DaemonTransport {
  const { request, workspace, slug } = options;
  const turnTimeoutMs = positive(options.turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  const pollMs = positive(options.pollMs, DEFAULT_POLL_MS);
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const requestId = options.requestId ?? counter('nini-create');
  const dir = workDirPath(workspace, slug);
  let session: string | null = null;
  /**
   * `null` until a prompt response proves whether this daemon sends `message_id`.
   * While it is not `true`, `prompt` reads the assistant count before sending, so
   * a fast turn can still be recognised (T820).
   */
  let messageIdDaemon: boolean | null = null;

  const fullPath = (relative: string): string => {
    const clean = String(relative ?? '').replace(/^\/+/, '');
    return clean ? `${WORK_ROOT}/${slug}/${clean}` : `${WORK_ROOT}/${slug}`;
  };

  const snapshotPath = (sessionId: string): string =>
    `/api/sessions/${encodeURIComponent(sessionId)}/snapshot`;

  /**
   * How many assistant messages with text the session already has.
   *
   * `Infinity` on a failed read: "no baseline" then means **only `running` ends
   * the turn**, which is slower but never resolves a turn that has not started.
   */
  const assistantBaseline = async (
    sessionId: string,
  ): Promise<{ count: number; userIds: string[] }> => {
    try {
      const snapshot = await request('GET', snapshotPath(sessionId));
      const messages =
        snapshot &&
        typeof snapshot === 'object' &&
        Array.isArray((snapshot as { messages?: unknown }).messages)
          ? (snapshot as { messages: unknown[] }).messages
          : [];
      const userIds: string[] = [];
      for (const raw of messages) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as { id?: unknown; role?: unknown };
        if (row.role === 'user' && typeof row.id === 'string' && row.id) userIds.push(row.id);
      }
      return { count: countAssistantText(snapshot), userIds };
    } catch {
      return { count: Number.POSITIVE_INFINITY, userIds: [] };
    }
  };

  /**
   * Wait until the turn that was just queued is over.
   *
   * Two signals are needed because a fast turn may start and finish between two
   * polls (then `running` is never observed), while a slow one is covered by the
   * status. The policy — which signal, and which ceiling — lives in the package
   * (`waitForTurnEnd`): 1800 s when the response carried a `message_id`, the
   * 120 s `no_message_id` fallback when it did not (T820).
   */
  const readSnapshot = async (sessionId: string): Promise<unknown> =>
    request('GET', snapshotPath(sessionId));

  return {
    sessionId() {
      return session;
    },

    async createSession(input) {
      const raw = await request('POST', '/api/sessions', {
        title: input.title || options.title || `创作 · ${slug}`,
        cwd: input.cwd || dir,
      });
      const body = asRecord(raw);
      const id = String(asRecord(body.session).id ?? body.id ?? '');
      if (!id) throw new Error('POST /api/sessions answered without an id');
      session = id;
      options.onSession?.(id);
      return { sessionId: id };
    },

    async prompt(input) {
      const id = input.sessionId || session;
      if (!id) throw new Error('prompt before createSession');

      // Read the assistant count *before* sending while the daemon has not yet
      // proven it answers with `message_id`: without an id this baseline is the
      // only way to tell a finished fast turn from one that never started.
      const baseline =
        messageIdDaemon === true
          ? { count: 0, userIds: [] as string[] }
          : await assistantBaseline(id);

      const raw = await request('POST', `/api/sessions/${encodeURIComponent(id)}/prompt`, {
        text: input.text,
        client_request_id: requestId(),
      });
      const messageId = String(asRecord(raw).message_id ?? '') || null;
      if (messageId) messageIdDaemon = true;

      await waitForTurnEnd({
        messageId,
        baseline: baseline.count,
        baselineUserIds: baseline.userIds,
        snapshot: () => readSnapshot(id),
        abort: () => request('POST', `/api/sessions/${encodeURIComponent(id)}/abort`),
        now,
        sleep,
        pollMs,
        turnTimeoutMs,
      });
    },

    async abort(input) {
      const id = input.sessionId || session;
      if (!id) return;
      // The daemon's `{ aborted }` is passed through for the diagnostic path; the
      // pipeline never decides a chapter's status from it (T820).
      return asRecord(await request('POST', `/api/sessions/${encodeURIComponent(id)}/abort`));
    },

    async readText(input) {
      const query = `path=${encodeURIComponent(fullPath(input.path))}&root=${encodeURIComponent(workspace)}`;
      const raw = await request('GET', `/api/files/content?${query}`);
      const content = asRecord(raw).content;
      if (typeof content !== 'string') throw new Error(`${input.path} is not UTF-8 text`);
      return content;
    },

    async writeText(input) {
      const query = `root=${encodeURIComponent(workspace)}`;
      await request('PUT', `/api/files/content?${query}`, {
        path: fullPath(input.path),
        content: input.text,
      });
    },

    async listDir(input) {
      const query = `path=${encodeURIComponent(fullPath(input.path))}&root=${encodeURIComponent(workspace)}&depth=1`;
      const raw = await request('GET', `/api/files/tree?${query}`);
      const body = asRecord(raw);
      const rows = Array.isArray(body.children) ? body.children : body.entries;
      if (!Array.isArray(rows)) return [];
      const out: { name: string; kind: 'file' | 'dir' }[] = [];
      for (const row of rows) {
        const entry = asRecord(row);
        const name = typeof entry.name === 'string' ? entry.name : '';
        if (!name) continue;
        out.push({ name, kind: entry.type === 'dir' ? 'dir' : 'file' });
      }
      return out;
    },

    async tokens(input) {
      const id = input.sessionId || session;
      const usage = await readSessionUsage(request, id);
      if (!usage) throw new Error('usage_unavailable');
      return { input: usage.input, output: usage.output, reasoning: usage.reasoning };
    },
  };
}

/** One `GET /api/files/tree` for the whole work directory (2 levels deep). */
export async function readWorkTree(input: {
  request: RequestFn;
  workspace: string;
  slug: string;
}): Promise<{ name: string; path: string; type: 'file' | 'dir'; size?: number }[]> {
  const path = `${WORK_ROOT}/${input.slug}`;
  const query = `path=${encodeURIComponent(path)}&root=${encodeURIComponent(input.workspace)}&depth=2`;
  const raw = await input.request('GET', `/api/files/tree?${query}`);
  const body = asRecord(raw);
  const rows = Array.isArray(body.children) ? body.children : body.entries;
  if (!Array.isArray(rows)) return [];
  const out: { name: string; path: string; type: 'file' | 'dir'; size?: number }[] = [];
  for (const row of rows) {
    const entry = asRecord(row);
    const name = typeof entry.name === 'string' ? entry.name : '';
    const entryPath = typeof entry.path === 'string' ? entry.path : '';
    if (!name || !entryPath) continue;
    out.push({
      name,
      path: entryPath,
      type: entry.type === 'dir' ? 'dir' : 'file',
      ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
    });
  }
  return out;
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function counter(prefix: string): () => string {
  let n = 0;
  return () => `${prefix}-${(n += 1)}`;
}
