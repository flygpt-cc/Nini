#!/usr/bin/env node
/**
 * Deterministic 50k-row dataset for the `nini-client-data` read-path benchmark.
 *
 * The S0 acceptance criterion "50k rows, `loadSession` p95 ≤ 50ms" was never
 * measured, so the dataset has to be *reproducible* and *shaped like the real
 * daemon database*, not like a list of `"x"`:
 *
 *   - 1 account, 1 host (`HOST0`), 200 sessions, 50,000 messages,
 *     120,000 parts and 2,000 outbox rows;
 *   - `part.text` follows the observed daemon distribution (mean ≈ 4 KB, max
 *     ≈ 700 KB), scaled **down** to the mix the bench was asked for: mean ≈
 *     1 KB, p99 ≈ 8 KB, a handful of ≈ 200 KB rows. Short-only text would make
 *     every result look better than the product really is;
 *   - parts are shaped so that **`parts.identity_key` never collides** (slice
 *     2c / ADR-0037): one `text` part per message, a `reasoning` part on 2 of 5
 *     messages, and two `tool` parts (distinct `call_id`) on every even
 *     message. 50k + 20k + 50k = 120,000 rows, ≈ 600 per session;
 *   - everything is written through `storage.for(HOST0).put(...)` in batches of
 *     2,000 rows, then `commitEvents([], seq)` lands the cursor — the same
 *     write path the product uses.
 *
 * Determinism: two independent `mulberry32` streams, one for lengths (also
 * used by `describeDataset()`) and one for text content. Same seed → same
 * rows, same byte counts, same percentile table.
 */

export const HOST = 'host0';

export const DATASET = Object.freeze({
  sessions: 200,
  messages: 50_000,
  outbox: 2_000,
  batchSize: 2_000,
  seed: 0x5eed_1e55,
});

/**
 * Part text length rings for `text` / `reasoning` parts: ~1 KB mean, p99 ≈
 * 8 KB, max ≈ 250 KB, over the 70k rows that actually carry prose.
 */
export const TEXT_MIX = Object.freeze([
  Object.freeze({ upTo: 0.82, min: 180, max: 420, label: '<1 KB' }),
  Object.freeze({ upTo: 0.982, min: 2_000, max: 4_500, label: '1–8 KB' }),
  // 1.7% of the prose rows: that is what puts the **whole dataset's** p99 at
  // ≈8 KB once the 50k tool rows are counted in (70k prose vs 120k parts).
  Object.freeze({ upTo: 0.9997, min: 7_000, max: 9_000, label: '8–64 KB' }),
  Object.freeze({ upTo: 1, min: 150_000, max: 250_000, label: '>64 KB' }),
]);

/** Tool output is one line of JSON-ish text much more often than prose. */
const TOOL_TEXT = Object.freeze({ min: 400, max: 1_500 });

const FILLER =
  'The quick brown fox jumps over the lazy dog; streamed deltas land in seq order. ';
const BASE_TS = Date.UTC(2026, 0, 1);

/* ------------------------------------------------------------------ prng */

/** Small deterministic PRNG (mulberry32). Same seed → same stream. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b_79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function textStream(seed = DATASET.seed) {
  return mulberry32(seed);
}

export function contentStream(seed = DATASET.seed) {
  return mulberry32((seed ^ 0x9e37_79b9) >>> 0);
}

/** Draw the length of one prose part from {@link TEXT_MIX}. */
export function drawProseLength(rng) {
  const r = rng();
  for (const ring of TEXT_MIX) {
    if (r < ring.upTo) return ring.min + Math.floor(rng() * (ring.max - ring.min + 1));
  }
  const last = TEXT_MIX[TEXT_MIX.length - 1];
  return last.min + Math.floor(rng() * (last.max - last.min + 1));
}

/** Length of one part's `text`, by part type (same order in seed + describe). */
export function drawLength(rng, type) {
  if (type === 'tool') return TOOL_TEXT.min + Math.floor(rng() * (TOOL_TEXT.max - TOOL_TEXT.min + 1));
  return drawProseLength(rng);
}

/** ~`length` bytes of distinct, ASCII text (deltas are real strings). */
export function buildText(rng, length) {
  const offset = Math.floor(rng() * FILLER.length);
  const head = FILLER.slice(offset) + FILLER.repeat(Math.ceil(length / FILLER.length) + 1);
  return head.slice(0, length);
}

/* -------------------------------------------------------------- planning */

export function sessionId(index) {
  return `ses_${String(index).padStart(3, '0')}`;
}

export function messageId(index) {
  return `msg_${String(index).padStart(6, '0')}`;
}

/**
 * The parts of one message, as `{ suffix, type, callId }`.
 *
 * Invariants that make the write path behave like production:
 *   - at most one `text` and one `reasoning` per message → their identity is
 *     `message+type`, so a second one would be merged away;
 *   - every `tool` part carries a **distinct** `call_id` → distinct identity
 *     (an empty call_id would be "degraded" and would not exercise the index).
 */
export function partsForMessage(index) {
  const parts = [{ suffix: 0, type: 'text' }];
  if (index % 5 < 2) parts.push({ suffix: 1, type: 'reasoning' });
  if (index % 2 === 0) {
    parts.push({ suffix: 2, type: 'tool', callId: `call_${index}_a` });
    parts.push({ suffix: 3, type: 'tool', callId: `call_${index}_b` });
  }
  return parts;
}

function isoAt(ms) {
  return new Date(BASE_TS + ms).toISOString();
}

/**
 * Row counts + the **actual** `part.text` byte distribution of the dataset.
 * Cheap: draws lengths only, no strings are materialised. Deterministic, so
 * this describes exactly what `seedStorage()` will write.
 */
export function describeDataset(options = {}) {
  const opts = { ...DATASET, ...options };
  const rng = textStream(opts.seed);
  const lengths = [];
  const byType = new Map();
  for (let i = 0; i < opts.messages; i += 1) {
    for (const part of partsForMessage(i)) {
      const length = drawLength(rng, part.type);
      lengths.push(length);
      const bucket = byType.get(part.type) ?? { rows: 0, bytes: 0 };
      bucket.rows += 1;
      bucket.bytes += length;
      byType.set(part.type, bucket);
    }
  }
  lengths.sort((a, b) => a - b);
  const bytes = lengths.reduce((sum, n) => sum + n, 0);
  const at = (p) => lengths[Math.min(lengths.length - 1, Math.max(0, Math.ceil(p * lengths.length) - 1))];

  // Rings do not tile [0, ∞) — they are disjoint draw ranges — so a bucket is
  // exactly `[ring.min, ring.max]`, not "everything below the next ring's min".
  const buckets = TEXT_MIX.map((ring) => {
    let count = 0;
    let bucketBytes = 0;
    for (const n of lengths) {
      if (n >= ring.min && n <= ring.max) {
        count += 1;
        bucketBytes += n;
      }
    }
    return { label: ring.label, count, bytes: bucketBytes, share: count / lengths.length };
  });

  return {
    rows: {
      sessions: opts.sessions,
      messages: opts.messages,
      parts: lengths.length,
      outbox: opts.outbox,
    },
    partsByType: [...byType.entries()].map(([type, info]) => ({ type, ...info })),
    text: {
      count: lengths.length,
      bytes,
      mean: bytes / lengths.length,
      p50: at(0.5),
      p95: at(0.95),
      p99: at(0.99),
      max: lengths[lengths.length - 1],
      buckets,
    },
  };
}

/* ------------------------------------------------------------- generators */

function* sessionDocs(opts, seq) {
  for (let s = 0; s < opts.sessions; s += 1) {
    const created = isoAt(s * 60_000);
    yield {
      id: sessionId(s),
      title: `session ${s}`,
      status: 'idle',
      agent_id: `agent_${s % 5}`,
      parent_id: null,
      pinned_at: s % 17 === 0 ? created : null,
      created_at: created,
      updated_at: isoAt(s * 60_000 + 59_000),
      account_id: 'acc_bench',
      rev: seq(),
      server_seq: seq(),
      deleted: 0,
    };
  }
}

function* messageDocs(opts, seq) {
  const perSession = opts.messages / opts.sessions;
  for (let i = 0; i < opts.messages; i += 1) {
    const created = isoAt(i * 1_000);
    yield {
      id: messageId(i),
      session_id: sessionId(Math.floor(i / perSession)),
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `message ${i} body `.padEnd(80, '.'),
      created_at: created,
      updated_at: created,
      completed_seq: i % 2 === 0 ? null : i + 1,
      account_id: 'acc_bench',
      rev: seq(),
      server_seq: seq(),
      deleted: 0,
    };
  }
}

function* partDocs(opts, seq, rngLen, rngText) {
  const perSession = opts.messages / opts.sessions;
  for (let i = 0; i < opts.messages; i += 1) {
    const mid = messageId(i);
    const sid = sessionId(Math.floor(i / perSession));
    const created = isoAt(i * 1_000);
    for (const part of partsForMessage(i)) {
      const length = drawLength(rngLen, part.type);
      yield {
        id: `${mid}:${part.suffix}`,
        message_id: mid,
        session_id: sid,
        type: part.type,
        text: buildText(rngText, length),
        ...(part.type === 'tool'
          ? {
              tool: { call_id: part.callId, name: part.suffix === 2 ? 'bash' : 'read_file' },
              state: { status: 'ok' },
            }
          : {}),
        created_at: created,
        updated_at: created,
        last_delta_seq: 0,
        account_id: 'acc_bench',
        rev: seq(),
        server_seq: seq(),
        deleted: 0,
      };
    }
  }
}

function* outboxDocs(opts, seq) {
  for (let i = 0; i < opts.outbox; i += 1) {
    const created = isoAt(i * 500);
    yield {
      client_request_id: `req_${String(i).padStart(5, '0')}`,
      account_id: 'acc_bench',
      session_id: sessionId(i % opts.sessions),
      kind: 'prompt',
      payload: { text: `pending prompt ${i}` },
      base: null,
      // One live pending row per session; the rest are terminal failures, so a
      // transcript page shows a realistic 0–1 pending rows.
      status: i < 30 ? 'pending' : 'failed',
      attempts: i < 30 ? 0 : 3,
      next_retry_at: null,
      last_error: i < 30 ? null : 'daemon unreachable',
      confirmed_ref: null,
      server_message_id: null,
      intent_at: created,
      created_at: created,
      updated_at: created,
      rev: seq(),
      server_seq: seq(),
      deleted: 0,
    };
  }
}

/* ------------------------------------------------------------------ seal */

async function putBatched(view, store, docs, batchSize) {
  let batch = [];
  let rows = 0;
  let batches = 0;
  for (const doc of docs) {
    batch.push(doc);
    if (batch.length >= batchSize) {
      await view.put(store, batch);
      rows += batch.length;
      batches += 1;
      batch = [];
    }
  }
  if (batch.length > 0) {
    await view.put(store, batch);
    rows += batch.length;
    batches += 1;
  }
  return { rows, batches };
}

/**
 * Write the whole dataset through `base.for(host)`.
 *
 * @param {object} base        a `StoragePort` already `open()`ed
 * @param {object} [options]   `{ host, batchSize, seed, messages, sessions, outbox }`
 * @returns {Promise<{elapsedMs:number, stores:Record<string,{rows:number,batches:number,ms:number}>, upToSeq:number}>}
 */
export async function seedStorage(base, options = {}) {
  const opts = { ...DATASET, ...options };
  const host = options.host ?? HOST;
  const view = base.for(host);
  let counter = 0;
  const seq = () => {
    counter += 1;
    return counter;
  };
  const rngLen = textStream(opts.seed);
  const rngText = contentStream(opts.seed);

  const stores = {};
  const t0 = performance.now();
  const runStore = async (name, docs) => {
    const started = performance.now();
    const result = await putBatched(view, name, docs, opts.batchSize);
    stores[name] = { ...result, ms: performance.now() - started };
    options.onStore?.(name, stores[name]);
  };

  await runStore('sessions', sessionDocs(opts, seq));
  await runStore('messages', messageDocs(opts, seq));
  await runStore('parts', partDocs(opts, seq, rngLen, rngText));
  await runStore('outbox', outboxDocs(opts, seq));

  // Land the cursor the way the sync engine does: data first, cursor in one
  // atomic commit. `loadSession` never reads it, but a dataset without a cursor
  // is not a database the app would ever open.
  await view.commitEvents([], counter);

  return { elapsedMs: performance.now() - t0, stores, upToSeq: counter };
}
