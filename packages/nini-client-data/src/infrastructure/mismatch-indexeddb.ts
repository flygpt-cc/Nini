import type { HostStorage } from '../domain/ports';

/**
 * mismatch-indexeddb (infrastructure, order 0) — the production
 * `writeMismatch` writer (§11.2 "差异只记录，不自动采纳").
 *
 * Without it the shadow gate produces divergence in memory and nothing survives
 * a tab close: `ShadowCompareGate` only calls `writeMismatch` when a writer was
 * supplied. This writer lands every sample in the account-scoped shadow
 * database's `mismatches` store, so an operator can read the evidence back
 * after a reopen.
 *
 * The evidence is *already desensitised* by the gate (entity id, field, window,
 * value digests). This module adds no field that could carry transcript text:
 *
 *   entity_id / field / sample_point / kind / digest16  + the two value digests
 *
 * `kind` is the record discriminator (`'mismatch'`) so the store can later hold
 * other shadow diagnostics without a schema change.
 *
 * Writes go through a `HostStorage` view (domain port) on purpose: `IndexedDbStorage`
 * in production, `MemoryStorage` in tests, and the plain-old-data shape below
 * is a `BaseDoc`, so `put`/`scan` work on both. A failed write (closed storage,
 * quota) is reported to `onError` and counted, never thrown into the sampling
 * loop — a diagnostics sink must not break the thing it observes.
 */

/** Store name inside the account's shadow database. */
export const MISMATCH_STORE = 'mismatches';

/** The subset of `MismatchEvidence` this writer consumes (structurally identical). */
export interface MismatchSample {
  entity_id: string;
  field: string;
  sample_point: string;
  left_kind: string;
  right_kind: string;
  left_digest: string;
  right_digest: string;
}

/** One persisted evidence row (`BaseDoc` shape so `put`/`scan` agree). */
export interface MismatchDoc {
  id: string;
  account_id: string;
  kind: 'mismatch';
  entity_id: string;
  field: string;
  sample_point: string;
  left_kind: string;
  right_kind: string;
  left_digest: string;
  right_digest: string;
  /** `fnv1a64(left_digest + ':' + right_digest)` as 16 hex chars. */
  digest16: string;
  created_at: string;
  updated_at: string;
  rev: number;
  server_seq: number;
  deleted: 0;
}

export interface MismatchWriterOptions {
  storage: HostStorage;
  /** `account_id`/namespace stamped on each row (the shadow DB's account). */
  accountId: string;
  /** Wall clock for `created_at`; defaults to `new Date().toISOString()`. */
  now?: () => string;
  /** Diagnostics hook for a failed write (never rethrown). */
  onError?: (error: unknown) => void;
  /** Rows kept before the oldest are dropped. Default 1000. */
  maxRows?: number;
}

export interface MismatchStoreWriter {
  /** `MismatchWriter`-compatible: `void | Promise<void>`, never rejects. */
  write(sample: MismatchSample): Promise<void>;
  /** Every persisted row, oldest first (insertion order, then id). */
  readAll(): Promise<MismatchDoc[]>;
  count(): Promise<number>;
  readonly stats: { written: number; failed: number };
  readonly lastError: string | null;
}

/** Deterministic 16-hex correlation digest (FNV-1a 64-bit, not a security hash). */
export function digest16(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Stable key: the same sample in the same window overwrites, never duplicates. */
export function mismatchId(sample: MismatchSample): string {
  return `m_${digest16(
    `${sample.sample_point}\u0000${sample.entity_id}\u0000${sample.field}\u0000${
      sample.left_digest
    }\u0000${sample.right_digest}`,
  )}`;
}

export function createIndexedDbMismatchWriter(options: MismatchWriterOptions): MismatchStoreWriter {
  // A host view: no `host` argument, no base port (slice 0+).
  const view = options.storage;
  const { accountId } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const onError = options.onError ?? (() => undefined);
  const maxRows = options.maxRows ?? 1000;
  const stats = { written: 0, failed: 0 };
  let lastError: string | null = null;

  function toDoc(sample: MismatchSample): MismatchDoc {
    const at = now();
    return {
      id: mismatchId(sample),
      account_id: accountId,
      kind: 'mismatch',
      entity_id: sample.entity_id,
      field: sample.field,
      sample_point: sample.sample_point,
      left_kind: sample.left_kind,
      right_kind: sample.right_kind,
      left_digest: sample.left_digest,
      right_digest: sample.right_digest,
      digest16: digest16(`${sample.left_digest}:${sample.right_digest}`),
      created_at: at,
      updated_at: at,
      rev: 1,
      server_seq: 0,
      deleted: 0,
    };
  }

  async function prune(): Promise<void> {
    const rows = await view.scan<MismatchDoc>(MISMATCH_STORE);
    if (rows.length <= maxRows) return;
    const doomed = rows
      .sort((a, b) => compare(a.created_at, b.created_at) || compare(a.id, b.id))
      .slice(0, rows.length - maxRows)
      .map((row) => row.id);
    await view.remove(MISMATCH_STORE, doomed);
  }

  return {
    write: async (sample: MismatchSample): Promise<void> => {
      try {
        // `put` takes a plain document; the typed shape is a `BaseDoc` too, so
        // this is a representation widening, not a lossy cast.
        await view.put(MISMATCH_STORE, [{ ...toDoc(sample) }]);
        stats.written += 1;
        if (stats.written % 64 === 0) await prune();
      } catch (error) {
        stats.failed += 1;
        lastError = describe(error);
        onError(error);
      }
    },
    readAll: async (): Promise<MismatchDoc[]> => {
      const rows = await view.scan<MismatchDoc>(MISMATCH_STORE);
      return [...rows].sort((a, b) => compare(a.created_at, b.created_at) || compare(a.id, b.id));
    },
    count: () => view.count(MISMATCH_STORE),
    get stats() {
      return { ...stats };
    },
    get lastError() {
      return lastError;
    },
  };
}

function compare(a: unknown, b: unknown): number {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
