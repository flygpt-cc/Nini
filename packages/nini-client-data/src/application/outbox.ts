import type { HostStorage } from '../domain/ports';

/**
 * outbox (application layer, order 2) — §7.
 *
 * One job: keep the user's *unconfirmed intent* durable and reconcile it with
 * the server. Two rules shape the whole module:
 *
 *   1. **canonical never sees an optimistic row.** `sessions` / `messages` hold
 *      server-confirmed state only; the pending prompt is projected from
 *      `outbox` as `pending_writes` and rendered at the transcript tail (§4.4,
 *      I8). A rollback is therefore "delete one row", not "un-apply an event".
 *   2. **retry is only safe with the same key.** `client_request_id` is written
 *      to storage *before* the HTTP call (strict), and a retry reuses it — the
 *      server returns the same `message_id` for 24h (F2). A keyless entry is
 *      refused rather than silently retried, because a keyless replay would
 *      create a duplicate message.
 *
 * The outbox is intentionally outside the event cursor: enqueueing, confirming
 * and failing never touch `stream_cursors.persisted_seq` (§6.1, §6.4).
 */

export const MAX_CLIENT_REQUEST_ID_LENGTH = 200;

export const OUTBOX_KINDS = [
  'prompt',
  'queue',
  'steer',
  'pin',
  'rename',
  'model',
  'cwd',
  'permission',
  'create_session',
  /** Destructive intent, kept durable until the service confirms the tombstone. */
  'delete',
] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export const OUTBOX_STATUSES = ['pending', 'inflight', 'confirmed', 'failed', 'abandoned'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

/** Kinds whose retry is only idempotent when the caller supplied a key (F2). */
const KEY_REQUIRED_KINDS: ReadonlySet<OutboxKind> = new Set(['prompt', 'queue', 'steer']);

/** Stored shape (`outbox` store, key path `client_request_id`, §7.1). */
export type OutboxEntry = {
  client_request_id: string;
  account_id: string;
  session_id: string | null;
  kind: OutboxKind;
  payload: unknown;
  base: Record<string, unknown> | null;
  status: OutboxStatus;
  attempts: number;
  next_retry_at: string | null;
  last_error: string | null;
  /** Server ack: `message_id` / `queue_id` / any 200 receipt. */
  confirmed_ref: string | null;
  /** Set once the server names the message; `reconcile()` matches on it. */
  server_message_id: string | null;
  /** When the user expressed the intent (server-vs-intent arbitration, §7.3). */
  intent_at: string;
  created_at: string;
  updated_at: string;
  rev: number;
  server_seq: number;
  deleted: 0 | 1;
  [extra: string]: unknown;
};

/** Projection row the transcript renders at the tail (§4.4, I8). */
export type PendingWrite = {
  local_key: string;
  session_id: string | null;
  kind: OutboxKind;
  status: OutboxStatus;
  text: string | null;
  payload: unknown;
  server_message_id: string | null;
  created_at_local: string;
};

export interface OutboxOptions {
  storage: HostStorage;
  accountId: string;
  /** Monotonic ms clock, used for `next_retry_at`. */
  now?: () => number;
  /** ULID generator for kinds that may omit a caller-supplied key. */
  newId?: () => string;
  maxAttempts?: number;
}

export interface EnqueueInput {
  kind: OutboxKind;
  payload: unknown;
  session_id?: string | null;
  /** Required for `prompt` / `queue` / `steer` (idempotent retry, F2). */
  client_request_id?: string;
  base?: Record<string, unknown> | null;
}

export type OutboxErrorCode =
  | 'missing-client-request-id'
  | 'client-request-id-too-long'
  | 'unknown-kind'
  | 'unknown-entry'
  | 'attempts-exhausted';

export class OutboxError extends Error {
  readonly code: OutboxErrorCode;

  constructor(code: OutboxErrorCode, message: string) {
    super(message);
    this.name = 'OutboxError';
    this.code = code;
  }
}

export const OUTBOX_DEFAULTS = { maxAttempts: 20 } as const;

let fallbackCounter = 0;

/** Cheap ULID-ish id: time-ordered prefix + counter + entropy. */
function defaultId(): string {
  fallbackCounter = (fallbackCounter + 1) % 1296;
  const time = Date.now().toString(36).padStart(9, '0');
  const seq = fallbackCounter.toString(36).padStart(2, '0');
  const entropy = Math.random().toString(36).slice(2, 10);
  return `${time}${seq}${entropy}`;
}

export class Outbox {
  readonly #view: HostStorage;
  readonly #accountId: string;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #maxAttempts: number;

  constructor(options: OutboxOptions) {
    this.#view = options.storage;
    this.#accountId = options.accountId;
    this.#now = options.now ?? (() => Date.now());
    this.#newId = options.newId ?? defaultId;
    this.#maxAttempts = options.maxAttempts ?? OUTBOX_DEFAULTS.maxAttempts;
  }

  /**
   * §7.2 entry rule: validate → `put('outbox')` (strict) → *then* the caller
   * may send. Re-enqueueing the same key returns the stored row, so a crash
   * between "queued" and "sent" is retried with the identical key.
   */
  async enqueue(input: EnqueueInput): Promise<OutboxEntry> {
    if (!OUTBOX_KINDS.includes(input.kind)) {
      throw new OutboxError('unknown-kind', `outbox: unknown kind "${String(input.kind)}"`);
    }
    const id =
      input.client_request_id ?? (KEY_REQUIRED_KINDS.has(input.kind) ? null : this.#newId());
    if (!id) {
      throw new OutboxError(
        'missing-client-request-id',
        `outbox: ${input.kind} requires client_request_id (a keyless retry would duplicate the message)`,
      );
    }
    if (id.length > MAX_CLIENT_REQUEST_ID_LENGTH) {
      throw new OutboxError(
        'client-request-id-too-long',
        `outbox: client_request_id must be <= ${MAX_CLIENT_REQUEST_ID_LENGTH} chars`,
      );
    }
    const existing = await this.#view.get<OutboxEntry>('outbox', id);
    if (existing) return existing;

    const now = this.#now();
    const at = new Date(now).toISOString();
    const entry: OutboxEntry = {
      client_request_id: id,
      account_id: this.#accountId,
      session_id: input.session_id ?? null,
      kind: input.kind,
      payload: input.payload,
      base: input.base ?? null,
      status: 'pending',
      attempts: 0,
      next_retry_at: null,
      last_error: null,
      confirmed_ref: null,
      server_message_id: null,
      intent_at: at,
      created_at: at,
      updated_at: at,
      rev: 1,
      server_seq: 0,
      deleted: 0,
    };
    // Strict: the row is durable before any network request leaves the client.
    await this.#view.put('outbox', [entry]);
    return entry;
  }

  async get(clientRequestId: string): Promise<OutboxEntry | undefined> {
    return this.#view.get<OutboxEntry>('outbox', clientRequestId);
  }

  /** Every stored entry, newest intent last (storage order, then by id). */
  async list(): Promise<OutboxEntry[]> {
    const rows = await this.#view.scan<OutboxEntry>('outbox');
    return [...rows].sort((a, b) => compare(a.client_request_id, b.client_request_id));
  }

  /** pending → inflight (one request at a time per entry). */
  async markInflight(clientRequestId: string): Promise<OutboxEntry> {
    const entry = await this.#require(clientRequestId);
    if (entry.status === 'confirmed') return entry;
    return this.#write({ ...entry, status: 'inflight', updated_at: this.#iso() });
  }

  /**
   * Server ack. §7.2: record the receipt, **never** create a canonical row.
   *
   * If the canonical message already exists (the event beat the HTTP response)
   * the pending projection is deleted immediately; otherwise the row stays as
   * `confirmed` and is cleaned up by `reconcile(message_id)` when the event
   * arrives, so the transcript never shows the same message twice.
   */
  async confirm(
    clientRequestId: string,
    ref: string,
  ): Promise<{ entry: OutboxEntry; removed: boolean }> {
    const entry = await this.#require(clientRequestId);
    const canonical = ref ? await this.#view.get('messages', ref) : undefined;
    if (canonical) {
      await this.#view.remove('outbox', [clientRequestId]);
      const confirmed: OutboxEntry = {
        ...entry,
        status: 'confirmed',
        confirmed_ref: ref,
        server_message_id: ref,
      };
      return { entry: confirmed, removed: true };
    }
    const next = await this.#write({
      ...entry,
      status: 'confirmed',
      confirmed_ref: ref,
      server_message_id: ref,
      updated_at: this.#iso(),
      rev: entry.rev + 1,
    });
    return { entry: next, removed: false };
  }

  /** Failure only drops the projection; canonical state is untouched (§7.2). */
  async fail(clientRequestId: string, error: unknown): Promise<OutboxEntry> {
    const entry = await this.#require(clientRequestId);
    return this.#write({
      ...entry,
      status: 'failed',
      attempts: entry.attempts + 1,
      last_error: describe(error),
      next_retry_at: null,
      updated_at: this.#iso(),
      rev: entry.rev + 1,
    });
  }

  /**
   * §7.2 retry boundary: only the entry's **own** `client_request_id` may be
   * reused. There is no "generate a new key and hope" path, and a keyless row
   * is refused instead of being replayed into a duplicate message.
   */
  async retry(clientRequestId: string): Promise<OutboxEntry> {
    if (!clientRequestId) {
      throw new OutboxError(
        'missing-client-request-id',
        'outbox: retry requires the original client_request_id',
      );
    }
    const entry = await this.#require(clientRequestId);
    if (entry.status === 'confirmed') return entry;
    if (entry.attempts >= this.#maxAttempts) {
      throw new OutboxError(
        'attempts-exhausted',
        `outbox: ${clientRequestId} already failed ${entry.attempts} times`,
      );
    }
    const attempts = entry.attempts + 1;
    return this.#write({
      ...entry,
      status: 'pending',
      attempts,
      next_retry_at: new Date(this.#now() + backoffMs(attempts)).toISOString(),
      updated_at: this.#iso(),
      rev: entry.rev + 1,
    });
  }

  /**
   * §7.2 reconciliation: `message.created` carries no `client_request_id` (F2),
   * so the projection is merged away **by server id**. Canonical rows are never
   * written or deleted here.
   */
  async reconcile(serverMessageId: string): Promise<{ removed: string[] }> {
    if (!serverMessageId) return { removed: [] };
    const rows = await this.#view.scan<OutboxEntry>('outbox');
    const removed = rows
      .filter(
        (row) => row.server_message_id === serverMessageId || row.confirmed_ref === serverMessageId,
      )
      .map((row) => row.client_request_id);
    if (removed.length > 0) await this.#view.remove('outbox', removed);
    return { removed };
  }

  /**
   * The transcript tail: pending / inflight / confirmed rows, ordered by
   * `local_key` (never by `created_at`, I8). Failed and abandoned rows are
   * excluded — the UI shows them in the outbox panel, not in the transcript.
   */
  async project(sessionId?: string): Promise<PendingWrite[]> {
    const rows = await this.#view.scan<OutboxEntry>(
      'outbox',
      sessionId ? { equals: { session_id: sessionId } } : undefined,
    );
    return projectPendingRows(rows, sessionId);
  }

  async count(): Promise<number> {
    return this.#view.count('outbox');
  }

  /* -------------------------------------------------------------- internals */

  async #require(clientRequestId: string): Promise<OutboxEntry> {
    if (!clientRequestId) {
      throw new OutboxError('missing-client-request-id', 'outbox: client_request_id is required');
    }
    const entry = await this.#view.get<OutboxEntry>('outbox', clientRequestId);
    if (!entry) {
      throw new OutboxError('unknown-entry', `outbox: no entry for "${clientRequestId}"`);
    }
    return entry;
  }

  async #write(entry: OutboxEntry): Promise<OutboxEntry> {
    await this.#view.put('outbox', [entry]);
    return entry;
  }

  #iso(): string {
    return new Date(this.#now()).toISOString();
  }
}

/* ------------------------------------------------------------------ helpers */

/**
 * The pure `pending_writes` projection shared by `Outbox.project()` and
 * `QueryEngine`'s in-memory mirror. Ordered by `local_key` (never by time, I8);
 * failed/abandoned rows belong to the outbox panel, not the transcript.
 */
export function projectPendingRows(
  rows: readonly OutboxEntry[],
  sessionId?: string,
): PendingWrite[] {
  return rows
    .filter(
      (row) =>
        row.status === 'pending' || row.status === 'inflight' || row.status === 'confirmed',
    )
    .filter((row) => (sessionId === undefined ? true : row.session_id === sessionId))
    .sort((a, b) => compare(a.client_request_id, b.client_request_id))
    .map((row) => ({
      local_key: row.client_request_id,
      session_id: row.session_id,
      kind: row.kind,
      status: row.status,
      text: textOf(row.payload),
      payload: row.payload,
      server_message_id: row.server_message_id,
      created_at_local: row.created_at,
    }));
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function textOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const value = (payload as Record<string, unknown>).text;
  return typeof value === 'string' ? value : null;
}

/** §7.2: 0.5s → 1s → 2s → 4s → 8s → 30s cap. */
function backoffMs(attempts: number): number {
  const table = [500, 1000, 2000, 4000, 8000, 16_000, 30_000];
  const index = Math.min(Math.max(attempts - 1, 0), table.length - 1);
  return table[index];
}
