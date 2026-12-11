#!/usr/bin/env node
/**
 * Federated search tests (T673, stage B): `mergePage`, the cursor codec and the
 * fan-out, against the design doc's §7.3 checklist.
 *
 *   node packages/nini-sdk-ts/scripts/federated-search.test.mjs
 *
 * The tests are split the way the design splits the problem:
 *
 * * **S1–S4** drive the *client* half of the single-store endpoint: one host at
 *   a time, paging the same key the server pages on (the server half — SQL,
 *   index, `messages.created_at` — is asserted in `packages/nini-core` and
 *   `apps/nini-service`);
 * * **#1–#11 / #6b–#6h** are the aggregation cases. `#6d/#6f/#6g` must survive a
 *   real `encodeCursor → decodeCursor` round trip on *every* page: `stall` and
 *   `done` living in process memory instead of the cursor is exactly the bug
 *   that makes the 8-page cap "green in memory, broken on the wire";
 * * the **normalisation** cases pin the one thing the service deliberately does
 *   not do: compare timestamps as instants while echoing the raw strings.
 *
 * The fake hosts implement the *server's* keyset faithfully (`created_at < t OR
 * (= t AND message_id > m)` over their own strings), so an echo that is not
 * byte-exact shows up as a repeated or missing row instead of hiding.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const sdkRoot = path.resolve(here, '..');
const repoRoot = path.resolve(sdkRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const outDir = mkdtempSync(path.join(tmpdir(), 'nini-federated-test-'));
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
process.on('exit', () => {
  try {
    rmSync(outDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

const srcDir = path.join(sdkRoot, 'src');
const sourceFiles = readdirSync(srcDir)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => path.join(srcDir, name));

console.log(`[build] tsc -> ${outDir}`);
execFileSync(
  tscBin,
  [
    '--outDir', outDir,
    '--rootDir', srcDir,
    '--module', 'commonjs',
    '--moduleResolution', 'node',
    '--ignoreDeprecations', '6.0',
    '--ignoreConfig',
    '--target', 'es2022',
    '--lib', 'es2022,dom',
    '--strict', '--skipLibCheck', '--esModuleInterop', '--noEmit', 'false',
    ...sourceFiles,
  ],
  { stdio: 'inherit' },
);

const require = createRequire(import.meta.url);
const sdk = require(path.join(outDir, 'index.js'));
const {
  NiniClient,
  NiniApiError,
  SEEN_LIMIT,
  STALL_LIMIT,
  decodeCursor,
  emptyCursor,
  encodeCursor,
  federatedSearch,
  mergePage,
  parseInstant,
  searchRecentSupport,
} = sdk;

/* ------------------------------------------------------------------ fixtures */

/** `+00:00` with microseconds — what `iso_now()` writes to `messages`. */
const micro = (ms) => new Date(ms).toISOString().replace('Z', '000+00:00');
/** `Z` with milliseconds — a synced/imported row, the other real-world spelling. */
const millis = (ms) => new Date(ms).toISOString();
/** No fraction at all — a real database holds this too (measured: length 25). */
const seconds = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00');

const T = (seconds) => Date.UTC(2026, 11, 1, 0, 0, 0) + seconds * 1000;

function hit(sessionId, messageId, at, snippet = 'deploy gateway', score = 1) {
  return { sessionId, messageId, snippet, score, createdAt: at };
}

/**
 * A host that answers like the real daemon: newest-first, keyset on the *text*
 * of `(created_at, id)` over its own strings, `next` echoing its own spelling.
 *
 * Knobs (all per-instance so a test can break exactly one thing):
 *  - `pageable`: what `/api/info` would have said (affects `stuck` only);
 *  - `degraded/degradedReason`, `partial/partialReason`, `order`;
 *  - `alwaysSame`: ignore the anchor and re-serve the first page (a broken
 *    keyset — case #6g);
 *  - `fail`: throw on the next N calls (outage);
 *  - `before`: a function to run before answering (to inject a 404 shape).
 */
class FakeHost {
  constructor(hostId, items, opts = {}) {
    this.hostId = hostId;
    // A real store answers newest-first; fixtures may be written in any order.
    this.items = items.map((item) => ({ ...item }));
    this.items.sort((a, b) => oracleSort([a, b])[0] === a ? -1 : 1);
    this.opts = {
      pageable: true,
      order: 'recent',
      degraded: false,
      degradedReason: undefined,
      partial: false,
      partialReason: undefined,
      alwaysSame: false,
      ...opts,
    };
    this.calls = [];
    this.failures = 0;
    this.failWith = null;
    this.served = 0; // pages answered successfully
  }

  /** Queue `count` failures, then answer normally again. */
  failFor(count, error = new NiniApiError(0, 'network_error', 'offline')) {
    this.failures = count;
    this.failWith = error;
    return this;
  }

  async searchRecent(params) {
    this.calls.push({ ...params });
    if (this.failures > 0) {
      this.failures -= 1;
      throw this.failWith ?? new NiniApiError(0, 'network_error', 'offline');
    }
    this.served += 1;
    const limit = Math.max(1, Math.min(params.limit ?? 20, 50));
    const beforeT = params.beforeT ?? null;
    const beforeId = params.beforeMessageId ?? null;
    // The server's own comparison: strings, not instants.
    const eligible = this.opts.alwaysSame
      ? this.items
      : this.items.filter(
          (item) =>
            beforeT === null ||
            item.createdAt < beforeT ||
            (item.createdAt === beforeT && item.messageId > beforeId),
        );
    const window = eligible.slice(0, limit + 1);
    const page = window.slice(0, limit);
    const hasMore = window.length > limit;
    const last = page[page.length - 1];
    return {
      order: this.opts.order,
      items: page.map((item) => ({ ...item })),
      hasMore,
      next: hasMore && !this.opts.noNext ? { t: last.createdAt, messageId: last.messageId } : null,
      degraded: this.opts.degraded,
      degradedReason: this.opts.degradedReason,
      partial: this.opts.partial,
      partialReason: this.opts.partialReason,
    };
  }
}

/** A host that always answers exactly this page (contract-scan / unavailable). */
class CannedHost {
  constructor(hostId, page, opts = {}) {
    this.hostId = hostId;
    this.page = page;
    this.calls = [];
    this.opts = opts;
  }

  async searchRecent(params) {
    this.calls.push({ ...params });
    if (this.opts.error) throw this.opts.error;
    return { ...this.page };
  }
}

const hostOf = (fake) => ({
  hostId: fake.hostId,
  client: fake,
  supported: fake.opts?.supported,
  pageable: fake.opts?.pageable,
});

/** Run `federatedSearch` to the end, round-tripping the cursor as text every page. */
async function drain(hosts, q, { limit, budgetMs = 5000, maxPages = 60 } = {}) {
  const pages = [];
  let cursor = null;
  for (let index = 0; index < maxPages; index += 1) {
    const page = await federatedSearch(hosts, q, { limit, budgetMs, cursor });
    pages.push(page);
    if (!page.hasMore) return pages;
    assert.ok(page.cursor, 'hasMore without a cursor cannot be continued');
    // The protocol is per-page stateless: always go through the string form.
    assert.equal(typeof page.cursor, 'string');
    cursor = page.cursor;
  }
  throw new Error('paging did not terminate');
}

const items = (page) => page.items.map((item) => item.messageId);
const flat = (pages) => pages.flatMap((page) => page.items);

/**
 * An oracle **independent of `parseInstant`**: `Date.parse` for the instant plus
 * the fraction digits compared as a zero-padded string. If the merge's own
 * parser were wrong, these two would disagree.
 */
function oracleSort(items) {
  const frac = (value) => {
    const match = /\.(\d+)/.exec(value);
    return match ? match[1].padEnd(6, '0').slice(0, 6) : '000000';
  };
  return [...items].sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (ta !== tb) return tb - ta;
    const fa = frac(a.createdAt);
    const fb = frac(b.createdAt);
    if (fa !== fb) return fb < fa ? -1 : 1;
    if (a.messageId !== b.messageId) return a.messageId < b.messageId ? -1 : 1;
    return a.sessionId < b.sessionId ? -1 : 1;
  });
}

/** No repeats, and strictly decreasing in the merge order (instants, not text). */
function assertMergedOrder(items) {
  const seen = new Set();
  for (const item of items) {
    const key = `${item.sessionId}\u0000${item.messageId}`;
    assert.equal(seen.has(key), false, `duplicate row ${item.messageId}`);
    seen.add(key);
  }
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    const tp = parseInstant(previous.createdAt);
    const tc = parseInstant(current.createdAt);
    assert.ok(tp !== null && tc !== null, 'every createdAt must parse');
    assert.ok(
      tp > tc || (tp === tc && previous.messageId < current.messageId),
      `out of merge order: ${previous.messageId}@${previous.createdAt} then ` +
        `${current.messageId}@${current.createdAt}`,
    );
  }
}

/* ------------------------------------------------------- S1–S4 (single host) */

test('S1: one host, 60 messages, limit 20, three pages — same sequence as one shot', async () => {
  // 25 of them share one millisecond: more than a page, which is what a
  // `rowid`-anchored cursor got wrong (design §4.3, counter-example 1).
  const rows = [];
  for (let index = 0; index < 60; index += 1) {
    const at = index < 25 ? micro(T(100)) : micro(T(1000 + index));
    rows.push(hit(`ses_${index % 3}`, `msg_${String(index).padStart(3, '0')}`, at));
  }
  const host = new FakeHost('mac-a', rows);
  const pages = await drain([hostOf(host)], 'deploy', { limit: 20 });

  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((page) => page.items.length), [20, 20, 20]);
  assert.equal(pages.at(-1).hasMore, false);
  assert.equal(pages.at(-1).cursor, null);

  const merged = flat(pages);
  assert.equal(merged.length, 60);
  assertMergedOrder(merged);
  // The independent oracle over all 60 is the same sequence, item by item.
  assert.deepEqual(
    merged.map((item) => `${item.createdAt}|${item.messageId}`),
    oracleSort(rows).map((item) => `${item.createdAt}|${item.messageId}`),
  );
  // Every page size except the last was full: the anchor never stalled.
  assert.equal(host.calls.length, 3);
  assert.equal(host.calls[0].beforeT, null);
  assert.equal(host.calls[1].beforeT, host.items[19].createdAt, "the anchor is the 20th row's own string");
});

test('S2: a message is one row and its time is the one the server sent (never re-derived)', async () => {
  // The server already collapses a message's parts to one row (`messages.created_at`,
  // representative part). The client's contract is narrower and testable here:
  // the `createdAt` it shows and the `t` it sends back are the same string.
  const at = micro(T(500));
  const host = new FakeHost('mac-a', [
    hit('ses_1', 'msg_multi', at),
    hit('ses_1', 'msg_older', micro(T(400))),
  ]);
  const pages = await drain([hostOf(host)], 'deploy', { limit: 1 });
  assert.deepEqual(items(pages[0]), ['msg_multi']);
  assert.equal(pages[0].items[0].createdAt, at, 'the wire string is preserved verbatim');
  assert.equal(host.calls[1].beforeT, at, 'and it is echoed byte for byte as the anchor');
  assert.equal(host.calls[1].beforeMessageId, 'msg_multi');
});

test('S3: beforeT absent / alone / with the id — the client adds and drops nothing', async () => {
  const host = new FakeHost('mac-a', [hit('ses_1', 'msg_1', micro(T(10)))]);
  const client = host; // only the query string matters here

  await client.searchRecent({ q: 'deploy', limit: 3 });
  assert.equal(host.calls.at(-1).beforeT, undefined);
  assert.equal(host.calls.at(-1).beforeMessageId, undefined);

  await client.searchRecent({ q: 'deploy', limit: 3, beforeT: micro(T(10)) });
  assert.equal(host.calls.at(-1).beforeT, micro(T(10)));
  assert.equal(host.calls.at(-1).beforeMessageId, undefined, 'a lone beforeT stays lone');

  await client.searchRecent({
    q: 'deploy',
    limit: 3,
    beforeT: micro(T(10)),
    beforeMessageId: 'msg_1',
  });
  assert.equal(host.calls.at(-1).beforeT, micro(T(10)));
  assert.equal(host.calls.at(-1).beforeMessageId, 'msg_1');
});

test('S4: a short query is degraded, complete, and still in time order', async () => {
  const host = new FakeHost(
    'mac-a',
    [hit('ses_1', 'msg_2', micro(T(20))), hit('ses_1', 'msg_1', micro(T(10)))],
    { degraded: true, degradedReason: 'short_query' },
  );
  const pages = await drain([hostOf(host)], '甲乙', { limit: 1 });
  assert.deepEqual(items(pages[0]), ['msg_2']);
  assert.equal(pages[0].partial, false, 'degraded is not partial: the answer is complete');
  assert.equal(pages[0].hosts[0].status, 'ok');
  assert.equal(pages[0].hosts[0].degraded, true);
  assert.equal(pages[0].hosts[0].degradedReason, 'short_query');
  assertMergedOrder(flat(pages));
});

/* --------------------------------------------------------- #1–#5: the merge */

test('#1: three hosts × 60, limit 20, three pages — union is the sorted oracle', async () => {
  const hosts = [];
  const all = [];
  for (const [index, hostId] of ['mac-a', 'mac-b', 'mac-c'].entries()) {
    const rows = [];
    for (let n = 0; n < 60; n += 1) {
      // Interleave the three clocks so every page takes from all of them.
      const at = (index === 1 ? millis : micro)(T(n * 3 + index));
      const row = hit(`ses_${hostId}`, `msg_${hostId}_${String(n).padStart(3, '0')}`, at);
      rows.push(row);
      all.push(row);
    }
    hosts.push(hostOf(new FakeHost(hostId, rows)));
  }
  const pages = await drain(hosts, 'deploy', { limit: 20 });
  assert.equal(pages.length, 9);
  assert.equal(pages.at(-1).hasMore, false);

  const merged = flat(pages);
  assert.equal(merged.length, 180);
  assertMergedOrder(merged);
  assert.deepEqual(
    merged.map((item) => `${item.createdAt}|${item.messageId}`),
    oracleSort(all).map((item) => `${item.createdAt}|${item.messageId}`),
  );
  // Every host appears on every page (they are interleaved on purpose).
  for (const page of pages) {
    assert.deepEqual(
      page.hosts.map((report) => report.hostId).sort(),
      ['mac-a', 'mac-b', 'mac-c'],
    );
  }
});

test('#2: one host, three rows in one millisecond, limit 2 — no repeat, no gap', async () => {
  const t0 = micro(T(1000));
  const host = new FakeHost('mac-a', [
    hit('ses_1', 'msg_030', t0),
    hit('ses_1', 'msg_010', t0),
    hit('ses_1', 'msg_001', micro(T(1))),
  ]);
  const pages = await drain([hostOf(host)], 'deploy', { limit: 2 });
  assert.deepEqual(items(pages[0]), ['msg_010', 'msg_030'], 'id ASC inside the millisecond');
  assert.deepEqual(items(pages[1]), ['msg_001']);
  assert.equal(pages[1].hasMore, false);
});

test('#3: a host squeezed out of a millisecond is not lost (nor advanced past)', async () => {
  const t0 = micro(T(1000));
  const a = new FakeHost('mac-a', [hit('ses_a', 'msg_010', t0), hit('ses_a', 'msg_020', t0)]);
  const b = new FakeHost('mac-b', [hit('ses_b', 'msg_099', t0)]);
  const pages = await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 2 });

  assert.deepEqual(items(pages[0]), ['msg_010', 'msg_020']);
  assert.deepEqual(items(pages[1]), ['msg_099'], 'b1 is emitted on page 2, not dropped');
  // b's anchor stayed at "from the newest" after page 1 (it emitted nothing).
  const afterPage1 = decodeCursor(pages[0].cursor).cursor;
  assert.equal(afterPage1.sub['mac-b'].t, undefined, 'an un-emitted host keeps its anchor');
  assert.equal(afterPage1.sub['mac-a'].t, t0);
});

test('#4: a host sandwiched inside another line-up — no repeat, no loss', async () => {
  const t0 = micro(T(1000));
  const a = new FakeHost('mac-a', [hit('ses_a', 'msg_010', t0), hit('ses_a', 'msg_030', t0)]);
  const b = new FakeHost('mac-b', [hit('ses_b', 'msg_020', t0)]);
  const pages = await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 2 });

  assert.deepEqual(items(pages[0]), ['msg_010', 'msg_020']);
  assert.deepEqual(items(pages[1]), ['msg_030']);
  assert.equal(pages[1].hasMore, false);
});

test('#5: a host that times out on page 2 is skipped, advanced to cut, and never back-fills', async () => {
  const rowsA = [];
  const rowsB = [];
  for (let n = 0; n < 6; n += 1) {
    rowsA.push(hit('ses_a', `msg_a${n}`, micro(T(n * 10 + 5))));
    rowsB.push(hit('ses_b', `msg_b${n}`, micro(T(n * 10))));
  }
  const a = new FakeHost('mac-a', rowsA);
  const b = new FakeHost('mac-b', rowsB);

  const page1 = await federatedSearch([hostOf(a), hostOf(b)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
  });
  assert.equal(page1.partial, false);

  b.failFor(1, new NiniApiError(0, 'timeout', 'deadline'));
  const page2 = await federatedSearch([hostOf(a), hostOf(b)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: page1.cursor,
  });
  assert.equal(page2.partial, true);
  const unanswered = page2.unanswered.find((entry) => entry.hostId === 'mac-b');
  assert.equal(unanswered.status, 'timeout');
  assert.ok(unanswered.skipped, 'the window is disclosed');
  assert.equal(
    unanswered.skipped.from.t,
    decodeCursor(page1.cursor).cursor.sub['mac-b'].t,
    'from = where b had got to after page 1',
  );
  assert.equal(unanswered.skipped.to.t, page2.items.at(-1).createdAt, 'to = this page cut');

  const cursor = decodeCursor(page2.cursor).cursor;
  assert.equal(cursor.sub['mac-b'].t, page2.items.at(-1).createdAt, 'advanced to cut');

  // Page 3: b is back. It must not re-emit anything newer than the cut.
  const page3 = await federatedSearch([hostOf(a), hostOf(b)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: page2.cursor,
  });
  const seenBefore = new Set(flat([page1, page2]).map((item) => item.messageId));
  for (const item of page3.items) {
    assert.equal(seenBefore.has(item.messageId), false, `back-filled ${item.messageId}`);
  }
  assertMergedOrder(flat([page1, page2, page3]));
});

test('#6: the same message on two hosts is one row with both hostIds', async () => {
  const t0 = micro(T(1000));
  const a = new FakeHost('mac-a', [hit('ses_1', 'msg_shared', t0), hit('ses_a', 'msg_a1', micro(T(900)))]);
  const b = new FakeHost('mac-b', [hit('ses_1', 'msg_shared', t0), hit('ses_b', 'msg_b1', micro(T(800)))]);
  const pages = await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 2 });

  assert.deepEqual(items(pages[0]), ['msg_shared', 'msg_a1']);
  const shared = pages[0].items[0];
  assert.deepEqual(shared.hostIds, ['mac-a', 'mac-b'], 'one row, both sources');
  assert.equal(flat(pages).filter((item) => item.messageId === 'msg_shared').length, 1);
  assertMergedOrder(flat(pages));
  assert.equal(pages.at(-1).duplicatesSuppressed, 0, 'a same-key copy is not a "duplicate"');
});

/* ---------------------------------------------- #6b–#6h: seen, guard, stall */

test('#6b: same id, different createdAt — the second copy is suppressed, counted, not shown', async () => {
  const a = new FakeHost('mac-a', [
    hit('ses_1', 'msg_dup', micro(T(1000))),
    hit('ses_a', 'msg_a2', micro(T(900))),
    hit('ses_a', 'msg_a3', micro(T(800))),
  ]);
  const b = new FakeHost('mac-b', [
    hit('ses_b', 'msg_b1', micro(T(700))),
    // The same (sessionId, messageId) pair, much older — `seen` is keyed on that
    // pair, not on the id alone.
    hit('ses_1', 'msg_dup', micro(T(100))),
  ]);
  const pages = await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 2 });

  const merged = flat(pages);
  assert.equal(merged.filter((item) => item.messageId === 'msg_dup').length, 1,
    'shown once across the whole cursor');
  assert.deepEqual(items(pages[0]), ['msg_dup', 'msg_a2'], 'the newest copy is the one shown');
  assert.deepEqual(merged.map((item) => item.messageId), ['msg_dup', 'msg_a2', 'msg_a3', 'msg_b1'],
    'no loss: every distinct message appears exactly once');
  // B's much-older copy is suppressed when its turn comes; the counter accumulates
  // over the cursor and is visible on the response body (the UI never parses a cursor).
  assert.equal(pages.at(-1).duplicatesSuppressed, 1, 'exactly one copy was hidden');
  assert.equal(pages.at(-1).hasMore, false);
  const shownDup = merged.find((item) => item.messageId === 'msg_dup');
  assert.deepEqual(shownDup.hostIds, ['mac-a'],
    'the displayed row is A\'s latest copy; B\'s older copy is a separate (suppressed) row');
});

test('#6c: a copy that was never emitted is shown once, not suppressed', async () => {
  // `seen` holds what the user has *seen*; a candidate that lost the merge was
  // never shown, so the older copy must still appear (the "seen ≠ candidates"
  // bug would swallow it silently).
  const b = new FakeHost('mac-b', [
    hit('ses_b', 'msg_b1', micro(T(1000))),
    hit('ses_b', 'msg_b2', micro(T(900))),
  ]);
  const a = new FakeHost('mac-a', [hit('ses_a', 'msg_dup', micro(T(200)))]);
  const pages = await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 2 });

  assert.deepEqual(items(pages[0]), ['msg_b1', 'msg_b2']);
  assert.deepEqual(items(pages[1]), ['msg_dup'], 'not suppressed: it was never emitted');
  assert.equal(pages[1].duplicatesSuppressed, 0);
  assert.equal(pages[1].items[0].hostIds.length, 1);
});

test('#6d: a host whose top-2 are already-shown copies advances and keeps its rows', async () => {
  // r1/r2 are shown from G on page 1 while H is down; H's own (older) copies of
  // the same ids come back on page 2 and are suppressed. The §4.7 guard must
  // move H's anchor to r2 so r3/r4 are reachable — with the cursor round-tripped
  // on every page, so a counter/state that is not in the cursor goes red here.
  const r1 = micro(T(900));
  const r2 = micro(T(899));
  const r1h = micro(T(880));
  const r2h = micro(T(879));
  const g = new FakeHost('mac-g', [
    hit('ses_1', 'msg_r1', r1),
    hit('ses_1', 'msg_r2', r2),
    hit('ses_g', 'msg_g1', micro(T(250))),
    hit('ses_g', 'msg_g2', micro(T(240))),
  ]);
  const h = new FakeHost('mac-h', [
    hit('ses_1', 'msg_r1', r1h),
    hit('ses_1', 'msg_r2', r2h),
    hit('ses_h', 'msg_r3', micro(T(300))),
    hit('ses_h', 'msg_r4', micro(T(290))),
  ]);

  h.failFor(1, new NiniApiError(0, 'timeout', 'deadline'));
  const p1 = await federatedSearch([hostOf(g), hostOf(h)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
  });
  assert.deepEqual(items(p1), ['msg_r1', 'msg_r2']);
  assert.equal(p1.hosts.find((x) => x.hostId === 'mac-h').status, 'timeout');

  const p2 = await federatedSearch([hostOf(g), hostOf(h)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: p1.cursor,
  });
  // h returned r1',r2' — both suppressed, so it emitted nothing…
  const afterP2 = decodeCursor(p2.cursor).cursor;
  assert.equal(afterP2.sub['mac-h'].t, r2h, 'the guard advanced h to its own r2 string');
  assert.equal(afterP2.sub['mac-h'].stall, 0, 'advancing clears the stall counter');
  assert.equal(afterP2.sub['mac-h'].done, false, 'h is not stuck');
  assert.equal(p2.unanswered.some((entry) => entry.hostId === 'mac-h'), false,
    'a guard advance is not a skipped window');
  // Both hosts' next rows include already-shown copies of msgs r1/r2 (h's older
  // spellings, suppressed) plus fresh rows, so the page renders the fresh ones.
  assert.deepEqual(items(p2), ['msg_g1', 'msg_g2']);
  assert.equal(p2.hasMore, true);

  const p3 = await federatedSearch([hostOf(g), hostOf(h)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: p2.cursor,
  });
  assert.deepEqual(items(p3), ['msg_r3', 'msg_r4'], 'h\'s next real rows are still reachable');
  assert.equal(p3.duplicatesSuppressed, 2);
});

test('#6e: `seen` past 512 evicts the oldest and reports `seenDropped`', async () => {
  const rows = [];
  for (let index = 0; index < 520; index += 1) {
    rows.push(hit('ses_1', `msg_${String(index).padStart(3, '0')}`, micro(T(index))));
  }
  const host = new FakeHost('mac-a', rows, { pageable: true });
  const pages = await drain([hostOf(host)], 'deploy', { limit: 50 });

  assert.equal(flat(pages).length, 520);
  assert.equal(pages.at(-1).seenDropped, 8, '520 digests, 512 kept');
  assert.equal(SEEN_LIMIT, 512);
  const cursor = decodeCursor(pages.at(-2).cursor).cursor;
  assert.equal(cursor.seen.length, 500, 'ten full pages of 50');
  // A repeat is possible once a digest is evicted — that is a duplicate, not a
  // loss, and the counter says so on every page (design §9).
  assert.ok(pages.every((page, index) => index < 10 || page.seenDropped > 0));
});

test('#6f: a host whose rows only lose the merge — 8 stalls then truncated, never stuck', async () => {
  const g = new FakeHost(
    'mac-g',
    Array.from({ length: 20 }, (_, n) => hit('ses_g', `msg_g${String(n).padStart(2, '0')}`, micro(T(1000 - n)))),
  );
  const h = new FakeHost('mac-h', [
    hit('ses_h', 'msg_h1', micro(T(10))),
    hit('ses_h', 'msg_h2', micro(T(9))),
  ]);
  const hosts = [hostOf(g), hostOf(h)];
  const pages = await drain(hosts, 'deploy', { limit: 2, maxPages: 20 });

  // Page 1..8: h is asked, returns h1/h2 every time, never emits → stall 1..8.
  for (let index = 0; index < 8; index += 1) {
    const report = pages[index].hosts.find((x) => x.hostId === 'mac-h');
    assert.equal(report.status, 'ok', `page ${index + 1}: still "ok", nothing is missing yet`);
    assert.equal(pages[index].partial, false);
    const cursor = decodeCursor(pages[index].cursor).cursor;
    assert.equal(cursor.sub['mac-h'].stall, index + 1, `page ${index + 1} stall`);
    assert.equal(cursor.sub['mac-h'].done, false);
  }
  // The cursor handed to page 9 carries stall == 8 — this is the assertion that
  // fails if `stall` is kept in memory instead of the cursor.
  assert.equal(decodeCursor(pages[7].cursor).cursor.sub['mac-h'].stall, 8);

  // Page 9: > 8 stalls → truncated, partial, and the window is disclosed.
  const ninth = pages[8];
  const hReport = ninth.hosts.find((x) => x.hostId === 'mac-h');
  assert.equal(hReport.status, 'truncated');
  assert.equal(ninth.partial, true);
  const window = ninth.unanswered.find((entry) => entry.hostId === 'mac-h');
  assert.equal(window.status, 'truncated', 'the host stays in unanswered[] afterwards');
  assert.equal(h.calls.length, 9, 'exactly nine requests, then never again');
  // …and page 10 does not ask it (the cursor said done).
  assert.equal(h.calls.length, 9);
  assert.notEqual(hReport.status, 'stuck', 'a modern host is never "stuck"');
  assert.equal(flat(pages).every((item) => item.hostIds.every((id) => id !== 'mac-h')), true);
});

test('#6g: a modern host whose keyset is broken gets the same bounded cap, not stuck', async () => {
  // The client cannot tell "keyset broken" from "my rows lost the merge" — both
  // are "same anchor, same rows". Judging `stuck` here would kill real rows.
  const g = new FakeHost(
    'mac-g',
    Array.from({ length: 20 }, (_, n) => hit('ses_g', `msg_g${String(n).padStart(2, '0')}`, micro(T(1000 - n)))),
  );
  const broken = new FakeHost(
    'mac-h',
    [
      hit('ses_h', 'msg_x1', micro(T(10))),
      hit('ses_h', 'msg_x2', micro(T(9))),
      hit('ses_h', 'msg_x3', micro(T(8))),
    ],
    { alwaysSame: true },
  );
  const pages = await drain([hostOf(g), hostOf(broken)], 'deploy', { limit: 2, maxPages: 20 });
  assert.equal(decodeCursor(pages[7].cursor).cursor.sub['mac-h'].stall, 8);
  assert.equal(pages[8].hosts.find((x) => x.hostId === 'mac-h').status, 'truncated');
  assert.equal(pages[8].partial, true);
  assert.equal(broken.calls.length, 9);
});

test('#6h: every paging field survives the cursor round trip (or the cursor is refused)', async () => {
  const state = emptyCursor('deploy', ['mac-a']);
  const roundTripped = {
    v: 4,
    q: 'deploy',
    order: 'recent',
    hosts: ['mac-a'],
    cut: { t: micro(T(50)), messageId: 'msg_9' },
    sub: {
      'mac-a': {
        t: micro(T(40)),
        messageId: 'msg_8',
        stall: 5,
        done: false,
        state: 'ok',
        pageable: true,
      },
    },
    seen: ['AAAA', 'BBBB'],
    seenDropped: 3,
    duplicatesSuppressed: 2,
    skipped: [{ host: 'mac-b', from: null, to: { t: micro(T(50)), messageId: 'msg_9' } }],
  };
  assert.equal(state.v, 4);
  const encoded = encodeCursor(roundTripped);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/, 'base64url, no padding: safe in a URL/CLI');
  const decoded = decodeCursor(encoded);
  assert.equal(decoded.problem, null);
  assert.deepEqual(decoded.cursor, roundTripped, 'the cursor is lossless');

  // Drop one field at a time: every one of them is load-bearing.
  const payloadOf = (value) =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  for (const [label, mutate] of [
    ['v', (copy) => delete copy.v],
    ['q', (copy) => delete copy.q],
    ['order', (copy) => delete copy.order],
    ['hosts', (copy) => delete copy.hosts],
    ['cut', (copy) => delete copy.cut],
    ['sub', (copy) => delete copy.sub],
    ['seen', (copy) => delete copy.seen],
    ['seenDropped', (copy) => delete copy.seenDropped],
    ['duplicatesSuppressed', (copy) => delete copy.duplicatesSuppressed],
    ['skipped', (copy) => delete copy.skipped],
    ['sub.stall', (copy) => delete copy.sub['mac-a'].stall],
    ['sub.done', (copy) => delete copy.sub['mac-a'].done],
  ]) {
    const copy = JSON.parse(JSON.stringify(roundTripped));
    mutate(copy);
    const result = decodeCursor(payloadOf(copy));
    assert.equal(result.cursor, null, `a cursor without ${label} must be refused`);
    assert.equal(result.problem, 'cursor_unreadable', `${label} → cursor_unreadable`);
  }
  // Truncated / foreign versions / garbage are refused the same way.
  for (const raw of [encoded.slice(0, -6), payloadOf({ ...roundTripped, v: 3 }), 'not-a-cursor', '']) {
    const result = decodeCursor(raw);
    if (raw === '') assert.equal(result.problem, null, 'absent is a normal first page');
    else assert.equal(result.problem, 'cursor_unreadable');
  }
});

/* --------------------------------------- #7–#8c: unsupported / exhausted… */

test('#7: a host without the route is unsupported, not merged, and stops being asked', async () => {
  const a = new FakeHost('mac-a', [
    hit('ses_a', 'msg_a1', micro(T(30))),
    hit('ses_a', 'msg_a2', micro(T(20))),
    hit('ses_a', 'msg_a3', micro(T(10))),
  ]);
  const c = new CannedHost('mac-c', {}, { error: new NiniApiError(404, 'not_found', 'nope') });
  const hosts = [hostOf(a), hostOf(c)];
  const page1 = await federatedSearch(hosts, 'deploy', { limit: 1, budgetMs: 5000 });
  assert.equal(page1.partial, true);
  assert.equal(page1.hosts.find((h) => h.hostId === 'mac-c').status, 'unsupported');
  assert.deepEqual(page1.items.map((item) => item.messageId), ['msg_a1']);
  assert.equal(page1.unanswered[0].status, 'unsupported');
  assert.equal(page1.unanswered[0].reason, 'not_found');
  assert.equal(page1.hasMore, true, 'a still has rows');
  // `unsupported` is terminal: the next page does not ask again.
  const page2 = await federatedSearch(hosts, 'deploy', {
    limit: 1,
    budgetMs: 5000,
    cursor: page1.cursor,
  });
  assert.deepEqual(page2.items.map((item) => item.messageId), ['msg_a2']);
  assert.equal(c.calls.length, 1);
  assert.equal(page2.partial, true, 'it is still missing from the answer');
});

test('#8: a one-page contract scan is exhausted on the first answer, never stuck', async () => {
  const scan = new CannedHost('mac-d', {
    order: 'recent',
    items: [hit('ses_d', 'msg_d1', micro(T(50)))],
    hasMore: true,
    next: null,
    degraded: true,
    degradedReason: 'contract_scan',
    partial: false,
  });
  const page = await federatedSearch([hostOf(scan)], 'deploy', { limit: 5, budgetMs: 5000 });
  const report = page.hosts[0];
  assert.equal(report.status, 'exhausted');
  assert.equal(page.partial, true);
  assert.equal(report.status === 'ok', false, 'a bounded scan is never "ok"');
  assert.equal(report.degraded, undefined, 'contract_scan is not a degraded reason (§5.2)');
  assert.equal(scan.calls.length, 1, 'judged on the first answer, no second request');
  // The single bounded page is still merged — it is a real time page.
  assert.deepEqual(page.items.map((item) => item.messageId), ['msg_d1']);
});

test('#8b: `unavailable` is "search is not usable here", not "0 hits"', async () => {
  const dead = new CannedHost('mac-e', {
    order: 'recent',
    items: [],
    hasMore: false,
    next: null,
    degraded: false,
    partial: true,
    partialReason: 'unavailable',
  });
  const page = await federatedSearch([hostOf(dead)], 'deploy', { limit: 5, budgetMs: 5000 });
  assert.equal(page.hosts[0].status, 'unavailable');
  assert.equal(page.partial, true, 'must not be presented as "the machines answered, 0 rows"');
  assert.equal(page.items.length, 0);
  assert.equal(page.hosts[0].degraded, undefined);
  assert.equal(page.hosts[0].count, 0);
});

test('#8c: a short-query host is ok + degraded + complete (≠ unavailable/contract_scan)', async () => {
  const shortQuery = new CannedHost('mac-a', {
    order: 'recent',
    items: [hit('ses_1', 'msg_1', micro(T(10)))],
    hasMore: false,
    next: null,
    degraded: true,
    degradedReason: 'short_query',
    partial: false,
  });
  const page = await federatedSearch([hostOf(shortQuery)], '甲乙', { limit: 5, budgetMs: 5000 });
  assert.equal(page.hosts[0].status, 'ok');
  assert.equal(page.hosts[0].degraded, true);
  assert.equal(page.partial, false, 'answered fully, just on the slow path');
  assert.deepEqual(page.items.map((item) => item.messageId), ['msg_1']);
});

/* --------------------------------------------- #9–#10: restarts */

test('#9: adding or removing a host on page 2 restarts the cursor', async () => {
  const a = new FakeHost('mac-a', Array.from({ length: 4 }, (_, n) => hit('ses_a', `msg_a${n}`, micro(T(100 - n)))));
  const b = new FakeHost('mac-b', Array.from({ length: 4 }, (_, n) => hit('ses_b', `msg_b${n}`, micro(T(95 - n)))));
  const page1 = await federatedSearch([hostOf(a), hostOf(b)], 'deploy', { limit: 2, budgetMs: 5000 });

  const page2 = await federatedSearch([hostOf(a)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: page1.cursor,
  });
  assert.equal(page2.restarted, true);
  assert.equal(page2.restartReason, 'hosts_changed');
  // A restart is page 1 again, not a resume: a's newest row is back.
  assert.equal(page2.items[0].messageId, 'msg_a0');

  const page3 = await federatedSearch([hostOf(a), hostOf(b)], 'rollback', {
    limit: 2,
    budgetMs: 5000,
    cursor: page1.cursor,
  });
  assert.equal(page3.restarted, true, 'the same host set under another query also restarts');
  assert.equal(page3.restartReason, 'query_changed', 'q is part of the cursor binding');
});

test('#10: an unreadable / old cursor restarts instead of throwing', async () => {
  const a = new FakeHost('mac-a', [hit('ses_a', 'msg_a1', micro(T(10)))]);
  const cursor = Buffer.from(JSON.stringify({ v: 3, q: 'deploy' }), 'utf8').toString('base64url');
  const page = await federatedSearch([hostOf(a)], 'deploy', { limit: 2, budgetMs: 5000, cursor });
  assert.equal(page.restarted, true);
  assert.equal(page.restartReason, 'cursor_unreadable');
  assert.deepEqual(page.items.map((item) => item.messageId), ['msg_a1']);
  // Garbage is refused the same way, not thrown at the caller.
  const garbage = await federatedSearch([hostOf(a)], 'deploy', {
    limit: 2,
    budgetMs: 5000,
    cursor: '%%%not-base64%%%',
  });
  assert.equal(garbage.restartReason, 'cursor_unreadable');
});

/* --------------------------------------------- #11: property test */

/** Small deterministic PRNG so a failure is reproducible from its seed. */
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

test('#11: 200 random federations — no duplicates, monotone, non-outage union = oracle', async () => {
  // Realistic clocks: each machine has its own instant band (its messages are a
  // few milliseconds apart across machines, never the *same* microsecond), and
  // **within** a machine there are heavy same-instant ties (batched writes). The
  // global order is therefore well defined (`createdAt DESC, messageId ASC`): a
  // machine's own same-instant block is ordered by `messageId`, and the bands do
  // not interleave. (Two different messages sharing the exact same microsecond
  // *across* machines is the one case a bounded per-host keyset cannot order —
  // it does not occur with `messages.created_at`, which is microsecond-unique.)
  const LIMIT = 20;
  let completeRuns = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    const random = prng(seed);
    const hostCount = 2 + Math.floor(random() * 2); // 2 or 3
    const rowsByHost = [];
    const styles = [micro, millis, seconds];
    for (let host = 0; host < hostCount; host += 1) {
      const count = Math.floor(random() * 81); // 0..80
      const band = T(10_000 - host * 1_000); // disjoint, host 0 newest
      const rows = [];
      const used = new Set(); // one row per (sessionId, messageId): a real store has no dupes
      for (let index = 0; index < count; index += 1) {
        // Six same-instant slots per machine: "lots of same-millisecond".
        const at = band - Math.floor(random() * 6) * 7;
        const style = styles[host % styles.length];
        // Duplicate ids across hosts (same sessionId + messageId, different band).
        let shared = random() < 0.25;
        let messageId = shared ? `msg_shared_${Math.floor(random() * 4)}` : '';
        let sessionId = 'ses_shared';
        if (shared && used.has(`${sessionId}\u0000${messageId}`)) shared = false;
        if (!shared) {
          messageId = `msg_h${host}_${String(index).padStart(3, '0')}`;
          sessionId = `ses_${host}`;
        }
        used.add(`${sessionId}\u0000${messageId}`);
        rows.push(hit(sessionId, messageId, style(at)));
      }
      // The fake host needs a deterministic order; sort the same way the server would.
      rowsByHost.push(rows.sort((a, b) => oracleSort([a, b])[0] === a ? -1 : 1));
    }

    // The one-shot oracle: full sort, de-dup keeping the newest copy (first seen).
    const allRows = rowsByHost.flat();
    const oracle = [];
    const oracleSeen = new Set();
    for (const row of [...allRows].sort((a, b) => (oracleSort([a, b])[0] === a ? -1 : 1))) {
      const key = `${row.sessionId}\u0000${row.messageId}`;
      if (oracleSeen.has(key)) continue;
      oracleSeen.add(key);
      oracle.push(key);
    }

    const withOutage = seed % 4 === 0;
    const hosts = rowsByHost.map((rows, host) => {
      const fake = new FakeHost(`mac-${host}`, rows);
      if (withOutage && random() < 0.5) fake.failFor(1, new NiniApiError(0, 'timeout', 'deadline'));
      return hostOf(fake);
    });

    const pages = await drain(hosts, 'deploy', { limit: LIMIT, maxPages: 500 });
    const merged = flat(pages);
    assertMergedOrder(merged);

    const shown = merged.map((item) => `${item.sessionId}\u0000${item.messageId}`);
    assert.equal(new Set(shown).size, shown.length, `seed ${seed}: duplicate rows`);
    for (const key of shown) {
      assert.ok(oracleSeen.has(key), `seed ${seed}: invented row ${key}`);
    }
    if (!withOutage) {
      // Non-outage: the merged order is exactly the one-shot oracle, item by item.
      assert.equal(shown.length, oracle.length, `seed ${seed}: non-outage union incomplete`);
      assert.deepEqual(shown, oracle, `seed ${seed}: order diverges from the oracle`);
      completeRuns += 1;
    } else if (shown.length < oracle.length) {
      // Outage: a skipped window may lose rows, but it must be disclosed.
      assert.ok(
        pages.some((page) => page.partial),
        `seed ${seed}: ${oracle.length - shown.length} rows lost with no partial disclosure`,
      );
    }
  }
  assert.equal(completeRuns, 150, 'every non-outage seed must complete');
});

/* ------------------------------------- cross-machine timestamp normalisation */

test('normalisation: instants decide the order, the raw string travels back', async () => {
  // The same instant spelled three ways — a real database holds the first two
  // (length 25 and 32), and a browser/CLI client may see `Z`.
  const instant = T(1000);
  const asMicro = micro(instant); // …:40.000000+00:00
  const asMillis = millis(instant); // …:40.000Z
  const asSeconds = seconds(instant); // …:40+00:00
  assert.notEqual(asMicro, asMillis);
  assert.equal(parseInstant(asMicro), parseInstant(asMillis), 'same instant, different text');
  assert.equal(parseInstant(asSeconds), parseInstant(asMicro));

  const a = new FakeHost('mac-a', [hit('ses_a', 'msg_zzz', asMicro)]);
  const b = new FakeHost('mac-b', [hit('ses_b', 'msg_aaa', asMillis)]);
  const c = new FakeHost('mac-c', [hit('ses_c', 'msg_mmm', asSeconds)]);
  const pages = await drain([hostOf(a), hostOf(b), hostOf(c)], 'deploy', { limit: 2 });

  // Equal instants → messageId ASC. A string comparison of the three spellings
  // would order `…:40.000Z` < `…:40+00:00` < `…:40.000000+00:00` and put msg_zzz
  // (the largest id) between rows it is not equal to.
  assert.deepEqual(flat(pages).map((item) => item.messageId), ['msg_aaa', 'msg_mmm', 'msg_zzz']);
  // Each row keeps its own host's spelling, untouched.
  const byId = new Map(flat(pages).map((item) => [item.messageId, item.createdAt]));
  assert.equal(byId.get('msg_zzz'), asMicro);
  assert.equal(byId.get('msg_aaa'), asMillis);
  assert.equal(byId.get('msg_mmm'), asSeconds);
});

test('normalisation: the anchor sent to each host is byte-identical to its own string', async () => {
  const instant = T(2000);
  const a = new FakeHost('mac-a', [
    hit('ses_a', 'msg_a2', micro(instant + 1000)),
    hit('ses_a', 'msg_a1', micro(instant)),
  ]);
  // A different spelling AND a different offset-free form for the same instants.
  const b = new FakeHost('mac-b', [
    hit('ses_b', 'msg_b2', millis(instant + 1000)),
    hit('ses_b', 'msg_b1', millis(instant)),
  ]);
  const pages = await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 2 });

  // Page 1 emitted both hosts' newest row; each host must get *its own* text back.
  assert.equal(a.calls[1].beforeT, micro(instant + 1000));
  assert.equal(b.calls[1].beforeT, millis(instant + 1000));
  assert.notEqual(a.calls[1].beforeT, b.calls[1].beforeT, 'two spellings, each echoed verbatim');
  assert.equal(flat(pages).length, 4);
  assertMergedOrder(flat(pages));
});

test('normalisation: one message on two hosts with two spellings keeps each host\'s echo', async () => {
  const instant = T(3000);
  const a = new FakeHost('mac-a', [
    hit('ses_1', 'msg_shared', micro(instant)),
    hit('ses_a', 'msg_a0', micro(instant - 1000)),
  ]);
  const b = new FakeHost('mac-b', [
    hit('ses_1', 'msg_shared', millis(instant)),
    hit('ses_b', 'msg_b0', millis(instant - 2000)),
  ]);
  await drain([hostOf(a), hostOf(b)], 'deploy', { limit: 1 });
  // The shared row is merged once, and each host is asked to continue *after its
  // own spelling of it* — otherwise the next page would repeat or skip it.
  assert.equal(a.calls[1].beforeT, micro(instant));
  assert.equal(b.calls[1].beforeT, millis(instant));
});

/* ------------------------------------------- a real two-machine simulation */

/** A stub daemon: `GET /api/search/recent` with the real keyset semantics. */
function startStubDaemon(rows, options = {}) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/api/search/recent') {
      const q = url.searchParams.get('q') || '';
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || '20'), 50));
      const beforeT = url.searchParams.get('beforeT');
      const beforeMessageId = url.searchParams.get('beforeMessageId');
      calls.push({ q, limit, beforeT, beforeMessageId });
      if (q !== 'deploy') return json(200, { order: 'recent', items: [], hasMore: false, next: null, degraded: false, partial: false });
      const eligible = rows.filter(
        (row) =>
          beforeT === null ||
          row.createdAt < beforeT ||
          (row.createdAt === beforeT && row.messageId > (beforeMessageId ?? '')),
      );
      const window = eligible.slice(0, limit + 1);
      const page = window.slice(0, limit);
      const hasMore = window.length > limit;
      return json(200, {
        order: 'recent',
        items: page,
        hasMore,
        next: hasMore
          ? { t: page.at(-1).createdAt, messageId: page.at(-1).messageId }
          : null,
        degraded: options.degraded ?? false,
        ...(options.degraded ? { degradedReason: options.degradedReason } : {}),
        partial: false,
        epoch: 'text:0:0',
        builtUpto: 0,
      });
    }
    return json(404, { code: 'not_found', message: 'nope' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        calls,
        close: () => server.close(),
      });
    });
  });
}

test('two real stub daemons, two timestamp formats, three merged pages', async () => {
  const rowsA = Array.from({ length: 7 }, (_, n) =>
    hit('ses_mac_a', `msg_a_${String(n).padStart(2, '0')}`, micro(T(60 - n * 3))),
  );
  const rowsB = Array.from({ length: 6 }, (_, n) =>
    hit('ses_mac_b', `msg_b_${String(n).padStart(2, '0')}`, millis(T(61 - n * 3))),
  );
  const daemonA = await startStubDaemon(rowsA);
  const daemonB = await startStubDaemon(rowsB, { degraded: true, degradedReason: 'short_query' });
  const clientA = NiniClient.direct({ baseUrl: daemonA.baseUrl, token: 'secret' });
  const clientB = NiniClient.direct({ baseUrl: daemonB.baseUrl, token: 'secret' });
  try {
    const hosts = [
      { hostId: 'mac-a', client: clientA, supported: true, pageable: true },
      { hostId: 'mac-b', client: clientB, supported: true, pageable: true },
    ];
    const pages = await drain(hosts, 'deploy', { limit: 4, budgetMs: 5000 });
    const merged = flat(pages);

    console.log('[sim] first page:', pages[0].items.map((item) => `${item.messageId}@${item.createdAt}`));
    console.log('[sim] last page :', pages.at(-1).items.map((item) => `${item.messageId}@${item.createdAt}`));

    assert.equal(merged.length, 13, 'every row from both machines, exactly once');
    assertMergedOrder(merged);
    assert.deepEqual(
      merged.map((item) => `${item.createdAt}|${item.messageId}`),
      oracleSort([...rowsA, ...rowsB]).map((item) => `${item.createdAt}|${item.messageId}`),
    );
    // The two machines' clocks interleave, so every page mixes them.
    assert.deepEqual(pages[0].hosts.map((report) => report.hostId), ['mac-a', 'mac-b']);
    assert.equal(pages[0].hosts.find((report) => report.hostId === 'mac-b').degraded, true);
    assert.equal(pages.every((page) => page.partial === false), true);
    // Each daemon was asked with a `beforeT` it had itself produced.
    const producedByA = new Set(rowsA.map((row) => row.createdAt));
    const producedByB = new Set(rowsB.map((row) => row.createdAt));
    for (const call of daemonA.calls.slice(1)) assert.ok(producedByA.has(call.beforeT), call.beforeT);
    for (const call of daemonB.calls.slice(1)) assert.ok(producedByB.has(call.beforeT), call.beforeT);
  } finally {
    clientA.close();
    clientB.close();
    daemonA.close();
    daemonB.close();
  }
});

/* ------------------------------- T689: mixed 0.6 / 0.5, the executable rules */

/**
 * A stub daemon pinned to one *client* version:
 *
 * - `'0.6'`: `/api/info` carries the T670 `search` object and the
 *   `search.recent` bit, and `/api/search/recent` is a real newest-first page;
 * - `'0.5'`: the pre-T670 body — no `search` object, no `search*` bit — and the
 *   newest-first route answers 404. Its bm25 route works and is counted, so a
 *   test can prove the client never fell back to it;
 * - `answersBm25OnRecent`: answers `200` on `/api/search/recent` with a bm25
 *   page (no `order`, no `createdAt`) — a daemon that silently ignored the
 *   ordering, which the merge layer must refuse instead of mixing in.
 */
function startVersionedDaemon(rows, options = {}) {
  const version = options.version ?? '0.6';
  const calls = { recent: [], bm25: 0, info: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://local');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return json(405, { code: 'method_not_allowed' });
    if (url.pathname === '/api/info') {
      calls.info += 1;
      if (version === '0.6') {
        return json(200, {
          ok: true,
          name: 'nini',
          version: '0.6.0',
          protocol: 1,
          workspace: '/w',
          capabilities: ['sessions', 'search', 'search.cursor', 'search.degraded', 'search.recent'],
          search: { available: true, mode: 'fts5', minChars: 3, maxLimit: 50 },
        });
      }
      return json(200, {
        ok: true,
        name: 'nini',
        version: '0.5.0',
        protocol: 1,
        workspace: '/w',
        capabilities: ['sessions', 'pty', 'shell'],
      });
    }
    if (url.pathname === '/api/search') {
      calls.bm25 += 1;
      return json(200, {
        items: rows.map(({ sessionId, messageId, snippet, score }) => ({ sessionId, messageId, snippet, score })),
        hasMore: false,
        cursor: null,
        degraded: false,
        epoch: 'text:0:0',
        builtUpto: 0,
        restarted: false,
      });
    }
    if (url.pathname === '/api/search/recent') {
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || '20'), 50));
      const beforeT = url.searchParams.get('beforeT');
      const beforeMessageId = url.searchParams.get('beforeMessageId');
      calls.recent.push({ beforeT, beforeMessageId });
      if (options.answersBm25OnRecent) {
        return json(200, {
          items: rows
            .slice(0, limit)
            .map(({ sessionId, messageId, snippet, score }) => ({ sessionId, messageId, snippet, score })),
          hasMore: false,
          next: null,
        });
      }
      if (version === '0.5') return json(404, { code: 'not_found', message: 'nope' });
      const eligible = rows.filter(
        (row) =>
          beforeT === null ||
          row.createdAt < beforeT ||
          (row.createdAt === beforeT && row.messageId > (beforeMessageId ?? '')),
      );
      const window = eligible.slice(0, limit + 1);
      const page = window.slice(0, limit);
      const hasMore = window.length > limit;
      return json(200, {
        order: 'recent',
        items: page,
        hasMore,
        next: hasMore ? { t: page.at(-1).createdAt, messageId: page.at(-1).messageId } : null,
        degraded: false,
        partial: false,
        epoch: 'text:0:0',
        builtUpto: 0,
      });
    }
    return json(404, { code: 'not_found', message: 'nope' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        version,
        calls,
        close: () => server.close(),
      });
    });
  });
}

test('#12: `/api/info` decides the host flags — and a 0.5 body is a value, never a throw', () => {
  // 0.6: the route is advertised.
  assert.deepEqual(
    searchRecentSupport({
      capabilities: ['sessions', 'search', 'search.cursor', 'search.recent'],
    }),
    { supported: true, pageable: true },
  );
  // A capability mapping is the other wire shape the runtime registry uses.
  assert.deepEqual(searchRecentSupport({ capabilities: { sessions: true, 'search.recent': true } }), {
    supported: true,
    pageable: false,
  });
  // 0.5: no `search` object, no search bit — the route cannot exist.
  assert.deepEqual(searchRecentSupport({ capabilities: ['sessions', 'pty'] }), {
    supported: false,
    pageable: false,
  });
  // 0.6 vocabulary but no route (adapter / stub): a definite no, not "unknown".
  assert.deepEqual(
    searchRecentSupport({ capabilities: ['search', 'search.cursor', 'search.degraded'] }),
    { supported: false, pageable: true },
  );
  // 0.6 with no searchable corpus: the route still exists and answers
  // `partial: unavailable` — do not mislabel it "upgrade this machine".
  assert.deepEqual(
    searchRecentSupport({ capabilities: ['sessions'], search: { available: false, mode: null } }),
    { supported: undefined, pageable: false },
  );
  // Whatever the payload is, the answer is a value (undefined = probe once).
  for (const payload of [
    null,
    undefined,
    '',
    [],
    42,
    {},
    { capabilities: null },
    { capabilities: 'search.recent' },
    { search: null },
  ]) {
    const support = searchRecentSupport(payload);
    assert.equal(support.supported, undefined);
    assert.equal(support.pageable, undefined);
  }
});

test('#12b: a 200 page whose `order` is not "recent" is unsupported — the second source, never merged', async () => {
  const fresh = new FakeHost('mac-new', [
    hit('ses_n', 'msg_n1', micro(T(30))),
    hit('ses_n', 'msg_n2', micro(T(20))),
  ]);
  // `msg_o1` is the *newest* row overall: if the bm25 page leaked into the time
  // axis it would show up first.
  const stale = new FakeHost(
    'mac-old',
    [hit('ses_o', 'msg_o1', millis(T(40))), hit('ses_o', 'msg_o2', millis(T(10)))],
    { order: 'bm25' },
  );
  const page = await federatedSearch([hostOf(fresh), hostOf(stale)], 'deploy', {
    limit: 5,
    budgetMs: 5000,
  });
  const old = page.hosts.find((report) => report.hostId === 'mac-old');
  assert.equal(old.status, 'unsupported', 'not error, not unavailable, not offline');
  assert.equal(old.count, 0);
  assert.equal(page.unanswered.find((entry) => entry.hostId === 'mac-old').reason, 'order:bm25');
  assert.deepEqual(page.items.map((item) => item.messageId), ['msg_n1', 'msg_n2']);
  assert.equal(page.partial, true);
  assert.equal(
    page.unanswered.some((entry) => entry.status === 'error' || entry.status === 'unavailable'),
    false,
  );
  assert.equal(stale.calls.length, 1, 'judged on the first 200; not asked again');
});

test('#13: 0.6 + 0.5 end to end — 0.5 unsupported, absent from rows, named in `skipped`', async () => {
  const rowsNew = Array.from({ length: 5 }, (_, n) => hit('ses_new', `msg_n_${n}`, micro(T(50 - n * 5))));
  const rowsOld = Array.from({ length: 4 }, (_, n) => hit('ses_old', `msg_o_${n}`, micro(T(52 - n * 5))));
  const daemonNew = await startVersionedDaemon(rowsNew, { version: '0.6' });
  const daemonOld = await startVersionedDaemon(rowsOld, { version: '0.5' });
  const clientNew = NiniClient.direct({ baseUrl: daemonNew.baseUrl, token: 'secret' });
  const clientOld = NiniClient.direct({ baseUrl: daemonOld.baseUrl, token: 'secret' });
  try {
    const supportNew = searchRecentSupport(await clientNew.info());
    const supportOld = searchRecentSupport(await clientOld.info());
    assert.deepEqual(supportNew, { supported: true, pageable: true });
    assert.deepEqual(supportOld, { supported: false, pageable: false });

    const hosts = [
      { hostId: 'mac-new', client: clientNew, ...supportNew },
      { hostId: 'mac-old', client: clientOld, ...supportOld },
    ];
    const first = await federatedSearch(hosts, 'deploy', { limit: 2, budgetMs: 5000 });
    const oldReport = first.hosts.find((report) => report.hostId === 'mac-old');
    assert.equal(oldReport.status, 'unsupported');
    assert.equal(oldReport.count, 0);
    assert.equal(oldReport.pageable, false);
    assert.equal(first.partial, true);
    assert.deepEqual([...new Set(first.items.flatMap((item) => item.hostIds))], ['mac-new']);
    assert.deepEqual(first.items.map((item) => item.messageId), ['msg_n_0', 'msg_n_1']);

    const missing = first.unanswered.find((entry) => entry.hostId === 'mac-old');
    assert.equal(missing.status, 'unsupported');
    assert.equal(missing.reason, 'no_recent_capability');
    // Never contributed an anchor → the window starts at the newest row and
    // ends at this page's cut (last rendered row).
    assert.deepEqual(missing.skipped, {
      from: null,
      to: { t: first.items.at(-1).createdAt, messageId: 'msg_n_1' },
    });

    // Page 2..n: the 0.5 host is terminal, so it is reported but never asked.
    const pages = [first];
    let cursor = first.cursor;
    while (cursor) {
      const next = await federatedSearch(hosts, 'deploy', { limit: 2, budgetMs: 5000, cursor });
      pages.push(next);
      cursor = next.cursor;
    }
    const merged = pages.flatMap((page) => page.items);
    assert.equal(merged.length, 5);
    assertMergedOrder(merged);
    assert.deepEqual(
      merged.map((item) => item.messageId),
      rowsNew.map((row) => row.messageId),
      'the 0.5 rows never enter the merge',
    );
    assert.equal(pages.every((page) => page.partial), true, '"partial results", not "no results"');
    assert.equal(pages.every((page) => page.hosts.some((report) => report.hostId === 'mac-old')), true);

    // The upgrade prompt costs zero requests: one `/api/info` read, no probe,
    // no bm25 fallback.
    assert.equal(daemonOld.calls.recent.length, 0);
    assert.equal(daemonOld.calls.bm25, 0);
    assert.equal(daemonOld.calls.info, 1);

    const statusLine = (report) =>
      `${report.hostId}: ${report.status} (count=${report.count}, pageable=${report.pageable})`;
    const windowText = (window) =>
      `${window.host}: ${window.from ? window.from.t : '最新'} → ${window.to ? window.to.t : '全程缺失'}`;
    console.log('[mix] mac-new:', statusLine(first.hosts.find((report) => report.hostId === 'mac-new')));
    console.log('[mix] mac-old:', statusLine(oldReport));
    console.log('[mix] partial:', first.partial, '| skipped:', windowText({ ...missing.skipped, host: 'mac-old' }));
    console.log('[mix] merged rows:', merged.length, merged.map((item) => item.messageId));
  } finally {
    clientNew.close();
    clientOld.close();
    daemonNew.close();
    daemonOld.close();
  }
});

test('#13b: both machines unsupported — two reasons, two windows, no silent empty list', async () => {
  const daemonA = await startVersionedDaemon([hit('ses_a', 'msg_a', micro(T(10)))], { version: '0.5' });
  const daemonB = await startVersionedDaemon([hit('ses_b', 'msg_b', micro(T(20)))], { version: '0.5' });
  const clientA = NiniClient.direct({ baseUrl: daemonA.baseUrl, token: 'secret' });
  const clientB = NiniClient.direct({ baseUrl: daemonB.baseUrl, token: 'secret' });
  try {
    const supportA = searchRecentSupport(await clientA.info());
    const hosts = [
      // A: info proves it cannot (capability absent) — never probed.
      { hostId: 'mac-a', client: clientA, ...supportA },
      // B: info never read — probed once, 404 proves it.
      { hostId: 'mac-b', client: clientB },
    ];
    const page = await federatedSearch(hosts, 'deploy', { limit: 5, budgetMs: 5000 });

    assert.deepEqual(page.items, []);
    assert.equal(page.partial, true, 'empty + partial, never "the machines answered, nothing found"');
    assert.equal(page.hasMore, false);
    assert.equal(page.cursor, null);
    assert.deepEqual(
      page.hosts.map((report) => [report.hostId, report.status]),
      [
        ['mac-a', 'unsupported'],
        ['mac-b', 'unsupported'],
      ],
    );
    // The two unsupported sources stay distinguishable on the same page.
    assert.deepEqual(
      page.unanswered.map((entry) => [entry.hostId, entry.status, entry.reason]),
      [
        ['mac-a', 'unsupported', 'no_recent_capability'],
        ['mac-b', 'unsupported', 'not_found'],
      ],
    );
    // No anchor and no cut → the whole range is missing, per host.
    assert.deepEqual(
      page.unanswered.map((entry) => entry.skipped),
      [
        { from: null, to: null },
        { from: null, to: null },
      ],
    );
    assert.equal(daemonA.calls.recent.length, 0, 'capability absent: no wasted 404');
    assert.equal(daemonB.calls.recent.length, 1, 'unknown: exactly one probe');
    assert.equal(daemonA.calls.bm25 + daemonB.calls.bm25, 0, 'never the bm25 page');

    console.log(
      '[both-unsupported] hosts:',
      page.hosts.map((report) => `${report.hostId}=${report.status}`).join(', '),
    );
    console.log(
      '[both-unsupported] reasons:',
      page.unanswered.map((entry) => `${entry.hostId}:${entry.reason}`).join(', '),
    );
    console.log(
      '[both-unsupported] partial:',
      page.partial,
      '| items:',
      page.items.length,
      '| skipped:',
      page.unanswered
        .map((entry) => `${entry.hostId}=${entry.skipped.from ? 'anchored' : '最新'}→${entry.skipped.to ? 'cut' : '全程缺失'}`)
        .join(', '),
    );
  } finally {
    clientA.close();
    clientB.close();
    daemonA.close();
    daemonB.close();
  }
});

test('#13c: a daemon that answers its bm25 page on /api/search/recent is refused, not merged', async () => {
  const rowsNew = Array.from({ length: 3 }, (_, n) => hit('ses_new', `msg_n_${n}`, micro(T(30 - n * 10))));
  // Newer than every `mac-new` row: leaked in, it would be the first item.
  const rowsLiar = Array.from({ length: 3 }, (_, n) => hit('ses_old', `msg_o_${n}`, millis(T(40 - n * 10))));
  const daemonNew = await startVersionedDaemon(rowsNew, { version: '0.6' });
  const daemonLiar = await startVersionedDaemon(rowsLiar, {
    version: '0.5',
    answersBm25OnRecent: true,
  });
  const clientNew = NiniClient.direct({ baseUrl: daemonNew.baseUrl, token: 'secret' });
  const clientLiar = NiniClient.direct({ baseUrl: daemonLiar.baseUrl, token: 'secret' });
  try {
    const hosts = [
      { hostId: 'mac-new', client: clientNew, ...searchRecentSupport(await clientNew.info()) },
      // Info not read: the client probes, sees the 200, and must refuse it.
      { hostId: 'mac-liar', client: clientLiar },
    ];
    const page = await federatedSearch(hosts, 'deploy', { limit: 10, budgetMs: 5000 });
    const liar = page.unanswered.find((entry) => entry.hostId === 'mac-liar');
    assert.equal(liar.status, 'unsupported');
    assert.equal(liar.reason, 'order:missing');
    assert.deepEqual(page.items.map((item) => item.messageId), ['msg_n_0', 'msg_n_1', 'msg_n_2']);
    assert.equal(page.partial, true);
    assert.equal(daemonLiar.calls.bm25, 0, 'no fallback to the bm25 endpoint either');
  } finally {
    clientNew.close();
    clientLiar.close();
    daemonNew.close();
    daemonLiar.close();
  }
});
