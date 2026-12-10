#!/usr/bin/env node
/**
 * Search slice 1 — pure functions + optional port + a contract that bites.
 *
 *   node packages/nini-client-data/scripts/search-contract.test.mjs
 *
 * Two jobs, in this order:
 *
 *   1. **Unit-test `kernel/search-text`** — normalization (full-width /
 *      half-width, runs of spaces, zero-width characters), `minCharsFor`, and
 *      the 1/2/3-character length boundary, `classifyQuery` (quotes / trailing
 *      star), and `shouldUseIndex`. These are the only string functions the
 *      indexer and the reconciler will share, so they are pinned here before
 *      any index exists.
 *
 *   2. **Prove the contract has teeth.** We run the §13.2 C-checks against
 *      deliberately-wrong implementations and assert each one goes **red as a
 *      contract assertion** (`err.code === 'ERR_ASSERTION'`), not as a crash.
 *      A check that "passes by throwing a TypeError" would be worthless; the
 *      whole point of C5/C7/C8 is that they *judge* the implementation.
 *
 * Design: `docs/arch-design/architecture/20261210-client-search-design.md`
 * §4 / §13.1 / §13.2, ADR-0052. Slice 1 ships **no FTS**; the teeth here are
 * what later slices run against the real trigram index.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installWatchdog } from './_watchdog.mjs';
import { pathToFileURL } from 'node:url';

import { packageDir, repoRoot } from './_build.mjs';
import { runSearchContract, searchChecks, SEARCH_MIN_CHARS } from './contract.mjs';

// T629: bound every test run — a leaked listener (or any open handle) would
// otherwise keep the event loop alive and hang the serial batch forever.
installWatchdog();

/* ------------------------------------------------------------------------- *
 * Compile just `src/kernel/search-text.ts` (it has no imports, so it builds
 * on its own). Building the single file keeps this suite independent of the
 * barrel and of whether the other agent's SQLite v4 work is mid-flight.
 * ------------------------------------------------------------------------- */
const tsc = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
function buildKernel() {
  const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-search-kernel-'));
  execFileSync(
    tsc,
    [
      path.join(packageDir, 'src/kernel/search-text.ts'),
      '--outDir',
      outDir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--lib',
      'es2022,dom',
      '--skipLibCheck',
      '--noCheck',
      '--ignoreDeprecations',
      '6.0',
      // TS >= 6 refuses to mix a discovered tsconfig.json with explicit files.
      '--ignoreConfig',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  return outDir;
}

const kernelOut = buildKernel();
test.after(() => rmSync(kernelOut, { recursive: true, force: true }));
const {
  normalizeSearchText,
  minCharsFor,
  classifyQuery,
  shouldUseIndex,
} = await import(pathToFileURL(path.join(kernelOut, 'search-text.js')).href);

/* ========================================================================= *
 * 1. kernel/search-text — pure functions
 * ========================================================================= */

test('normalize: NFKC folds full-width to half-width and keeps case', () => {
  assert.equal(normalizeSearchText('ＡＢＣ'), 'ABC');
  assert.equal(normalizeSearchText('ａｂｃ１２３'), 'abc123');
  // The design forbids case folding: trigram and LIKE only fold ASCII case, and
  // the query side must stay in lockstep with the index side.
  assert.equal(normalizeSearchText('AbC'), 'AbC');
});

test('normalize: full-width space (U+3000) collapses to one regular space', () => {
  assert.equal(normalizeSearchText('\u3000登\u3000录\u3000'), '登 录');
});

test('normalize: runs of whitespace collapse and the ends are trimmed', () => {
  assert.equal(normalizeSearchText('  登录   流程  '), '登录 流程');
  assert.equal(normalizeSearchText('a\t\tb\n\nc'), 'a b c');
});

test('normalize: zero-width / formatting characters are stripped', () => {
  // ZWSP (200B), ZWNJ (200C), ZWJ (200D), WORD JOINER (2060), BOM (FEFF),
  // SOFT HYPHEN (00AD) — all must not count toward length nor glue a trigram.
  assert.equal(normalizeSearchText('攻\u200B克\u200D登\uFEFF录'), '攻克登录');
  assert.equal(normalizeSearchText('a\u2060b\u00ADc'), 'abc');
  // After stripping, the length is what the user typed, not what the editor added.
  assert.equal(Array.from(normalizeSearchText('\u200B攻克登\u200B')).length, 3);
});

test('minCharsFor: fts5+trigram=3, fts5+unicode61=∞, linear=1, none=∞', () => {
  assert.equal(minCharsFor('fts5', 'trigram'), 3);
  assert.equal(minCharsFor('fts5'), 3, 'trigram is the default');
  assert.equal(minCharsFor('fts5', 'unicode61'), Number.POSITIVE_INFINITY);
  assert.equal(minCharsFor('linear'), 1);
  assert.equal(minCharsFor('linear', 'trigram'), 1);
  assert.equal(minCharsFor('none'), Number.POSITIVE_INFINITY);
});

test('classifyQuery: quotes → phrase, trailing star → prefix, bare multi-token → all', () => {
  assert.equal(classifyQuery('登录'), 'phrase', 'a single bare token is a phrase');
  assert.equal(classifyQuery('攻克登'), 'phrase', 'a short CJK string is still a phrase');
  assert.equal(classifyQuery('"登录 流程"'), 'phrase', 'an explicit quote is a phrase');
  assert.equal(classifyQuery('登录*'), 'prefix', 'a trailing star is a prefix query');
  assert.equal(classifyQuery('  登录 *  '), 'prefix', 'trim before testing the star');
  assert.equal(classifyQuery('登录 流程'), 'all', 'bare multi-token is implicit AND');
  assert.equal(classifyQuery(''), 'phrase', 'empty is a (vacuous) phrase');
});

test('shouldUseIndex: the 1/2/3-character boundary decides the route', () => {
  // fts5 needs 3 characters.
  assert.equal(shouldUseIndex('攻克登', 'fts5'), 'index');
  assert.equal(shouldUseIndex('攻克', 'fts5'), 'within-session-only');
  assert.equal(shouldUseIndex('攻', 'fts5'), 'within-session-only');
  // linear serves a single character cross-session.
  assert.equal(shouldUseIndex('攻', 'linear'), 'index');
  // empty / whitespace-only / none → unsupported.
  assert.equal(shouldUseIndex('', 'linear'), 'unsupported');
  assert.equal(shouldUseIndex('   ', 'fts5'), 'unsupported');
  assert.equal(shouldUseIndex('登录', 'none'), 'unsupported');
  // normalization runs before length is measured: full-width counts as 3.
  assert.equal(shouldUseIndex('ＡＢＣ', 'fts5'), 'index');
  // zero-width does not inflate the count below the threshold.
  assert.equal(shouldUseIndex('攻\u200B克', 'fts5'), 'within-session-only');
});

/* ========================================================================= *
 * 2. A harness + a correct reference implementation (the green baseline)
 * ========================================================================= */

/**
 * Build a tiny in-memory search harness. `select` decides *what the search
 * does*; `seed`/`close` are shared. Every implementation below self-reports
 * `capability: 'linear'` — the contract must accept the correct one and reject
 * the wrong ones purely on behaviour, never on the self-report.
 */
function makeHarness(select, { capability = 'linear' } = {}) {
  const rows = new Map(); // host -> row[]
  return {
    capability,
    minChars: () => SEARCH_MIN_CHARS[capability],
    async seed(host, parts) {
      const list = rows.get(host) ?? [];
      for (const part of parts) {
        list.push({
          host,
          partId: part.id,
          messageId: part.messageId,
          sessionId: part.sessionId ?? 'ses_default',
          text: part.text,
        });
      }
      rows.set(host, list);
    },
    async search(host, query) {
      return select({ host, query, rows });
    },
    async close() {
      rows.clear();
    },
    // exposed for a test to inspect what got seeded
    _rows: rows,
  };
}

/** The correct linear search: a real substring match, host- and session-scoped. */
function linearSearch({ host, query, rows }) {
  const needle = normalizeSearchText(query.text);
  if (Array.from(needle).length < SEARCH_MIN_CHARS.linear) {
    return { status: 'need_more_chars', minChars: SEARCH_MIN_CHARS.linear };
  }
  let list = rows.get(host) ?? [];
  if (query.sessionId !== undefined) {
    list = list.filter((row) => row.sessionId === query.sessionId);
  }
  const hits = list
    .filter((row) => normalizeSearchText(row.text).includes(needle))
    .map((row) => ({
      host: row.host,
      sessionId: row.sessionId,
      messageId: row.messageId,
      partId: row.partId,
      score: 1,
      snippet: row.text.slice(0, 160),
    }))
    // The cursor needs a stable order; `partId` is the one a scan can promise.
    .sort((a, b) => (a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0));
  // Pagination is part of the shared contract (C8), so the reference impl has to
  // have it too — otherwise the reference would pass C8 by returning everything.
  const after =
    query.cursor === undefined || query.cursor === ''
      ? null
      : decodeURIComponent(query.cursor.slice('v1.'.length));
  const from = after === null ? 0 : hits.findIndex((hit) => hit.partId > after);
  const start = from === -1 ? hits.length : from;
  const limit = query.limit ?? 20;
  const items = hits.slice(start, start + limit);
  const next = start + items.length < hits.length ? `v1.${encodeURIComponent(items[items.length - 1].partId)}` : undefined;
  return { status: 'ok', items, ...(next === undefined ? {} : { cursor: next }) };
}

/* ========================================================================= *
 * 3. The correct linear implementation passes the whole positive contract
 * ========================================================================= */

// This registers one node:test case per C-check; for a correct linear impl the
// applicable ones must all be GREEN (skips only fire for the documented TODOs).
runSearchContract('search:linear-reference', () => makeHarness(linearSearch));

test('search:none-reference runs only C1/C2 and stays green', () => {
  // A `none` implementation offers no `search` at all — the normal storage case
  // for a Web end before the wasm executor lands (memory / IndexedDB). C2 must
  // accept that (an absent `search` is conformant), and only C1/C2 may apply.
  const cases = searchChecks();
  const ran = cases
    .filter((c) => !c.coveredBy && c.appliesTo('none'))
    .map((c) => c.id);
  assert.deepEqual(ran, ['C1', 'C2'], 'only C1 and C2 apply to a none implementation');
});

/* ========================================================================= *
 * 4. The teeth: wrong implementations must go RED as contract assertions
 * ========================================================================= */

/** Run one check against one harness; assert it fails as an AssertionError. */
async function expectRed(checkId, harness) {
  const check = searchChecks().find((c) => c.id === checkId);
  assert.ok(check, `no such check ${checkId}`);
  assert.equal(typeof check.run, 'function', `${checkId} must have a runnable assertion`);

  let error;
  try {
    await check.run(harness);
  } catch (caught) {
    error = caught;
  } finally {
    if (typeof harness.close === 'function') await harness.close();
  }

  assert.ok(error, `${checkId}: expected the contract to reject this implementation, but it passed`);
  // The whole point: the failure is an *assertion*, not an incidental crash
  // (a TypeError from e.g. reading `.items` off undefined would be a false
  // positive — the check would look like it bites but only because it broke).
  assert.equal(
    error.code,
    'ERR_ASSERTION',
    `${checkId}: must fail as a contract assertion (ERR_ASSERTION), got ${error.name}: ${error.message}`,
  );
  return error;
}

// --- PrefixOnlySearch: self-reports linear, only matches prefixes -----------
function prefixOnly({ host, query, rows }) {
  const needle = normalizeSearchText(query.text);
  if (Array.from(needle).length < SEARCH_MIN_CHARS.linear) {
    return { status: 'need_more_chars', minChars: SEARCH_MIN_CHARS.linear };
  }
  const list = rows.get(host) ?? [];
  const items = list
    .filter((row) => normalizeSearchText(row.text).startsWith(needle))
    .map((row) => ({
      host: row.host,
      sessionId: row.sessionId,
      messageId: row.messageId,
      partId: row.partId,
    }));
  return { status: 'ok', items };
}

test('teeth C5: PrefixOnlySearch is rejected (middle substring does not hit)', async () => {
  const error = await expectRed('C5', makeHarness(prefixOnly));
  // Sanity: it is the "hit count" assertion that fires, not a crash.
  assert.match(error.message, /C5/, 'the C5 assertion (not some other line) must fire');
  console.log(`  [red] C5 PrefixOnlySearch → ${error.message}`);
});

// --- EmptyOnShort: self-reports linear, returns ok/[] for a too-short query --
function emptyOnShort({ host, query, rows }) {
  const needle = normalizeSearchText(query.text);
  if (Array.from(needle).length < SEARCH_MIN_CHARS.linear) {
    // WRONG: hides "you typed too little" behind an empty success.
    return { status: 'ok', items: [] };
  }
  const list = rows.get(host) ?? [];
  const items = list
    .filter((row) => normalizeSearchText(row.text).includes(needle))
    .map((row) => ({
      host: row.host,
      sessionId: row.sessionId,
      messageId: row.messageId,
      partId: row.partId,
    }));
  return { status: 'ok', items };
}

test('teeth C4: EmptyOnShort is rejected (short query must be need_more_chars)', async () => {
  const error = await expectRed('C4', makeHarness(emptyOnShort));
  assert.match(error.message, /C4/, 'the C4 assertion must fire');
  console.log(`  [red] C4 EmptyOnShort → ${error.message}`);
});

// --- LeakySearch: self-reports linear, ignores the host boundary ------------
// `host` is deliberately **not** destructured: this fixture is wrong precisely
// because it never looks at the host it was asked about.
function leaky({ query, rows }) {
  const needle = normalizeSearchText(query.text);
  if (Array.from(needle).length < SEARCH_MIN_CHARS.linear) {
    return { status: 'need_more_chars', minChars: SEARCH_MIN_CHARS.linear };
  }
  // WRONG: searches every host's rows, then (only) filters by session.
  let list = [...rows.values()].flat();
  if (query.sessionId !== undefined) {
    list = list.filter((row) => row.sessionId === query.sessionId);
  }
  const items = list
    .filter((row) => normalizeSearchText(row.text).includes(needle))
    .map((row) => ({
      host: row.host,
      sessionId: row.sessionId,
      messageId: row.messageId,
      partId: row.partId,
    }));
  return { status: 'ok', items };
}

test('teeth C7: LeakySearch is rejected (hostB row leaks into a hostA query)', async () => {
  const error = await expectRed('C7', makeHarness(leaky));
  assert.match(error.message, /C7/, 'the C7 assertion must fire');
  console.log(`  [red] C7 LeakySearch → ${error.message}`);
});

// --- C14 teeth: a shortfall page must be labelled, never a bare empty ------
// A harness that can inject the "window eaten by orphans" page via a
// `shortfallProbe` hook — this is what a real FTS impl exposes in a later slice.
function shortfallHarness(probeResult) {
  const harness = makeHarness(linearSearch);
  harness.shortfallProbe = async () => probeResult;
  return harness;
}

test('teeth C14: a bare {status:"ok", items:[]} page is rejected', async () => {
  const error = await expectRed('C14', shortfallHarness({ status: 'ok', items: [] }));
  assert.match(error.message, /C14/, 'the C14 assertion must fire');
  console.log(`  [red] C14 bare-empty page → ${error.message}`);
});

test('teeth C14: a bare empty with shortfall:false is rejected', async () => {
  const error = await expectRed(
    'C14',
    shortfallHarness({ status: 'ok', items: [], shortfall: false }),
  );
  assert.match(error.message, /C14/, 'the C14 assertion must fire');
});

test('control: a properly-labelled shortfall page passes C14 (green)', async () => {
  const harness = shortfallHarness({
    status: 'ok',
    items: [],
    shortfall: true,
    reason: 'page window exhausted by orphan rowids',
  });
  const check = searchChecks().find((c) => c.id === 'C14');
  try {
    await check.run(harness); // must NOT throw
  } finally {
    await harness.close();
  }
});

// --- Positive control: the same checks are GREEN on the correct impl --------
test('control: the correct linear impl passes C1/C3/C4/C5/C6/C7/C8/C11/C13', async () => {
  const ids = ['C1', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C11', 'C13'];
  const cases = searchChecks();
  for (const id of ids) {
    const check = cases.find((c) => c.id === id);
    assert.ok(check && typeof check.run === 'function', `${id} must be runnable`);
    const harness = makeHarness(linearSearch);
    try {
      await check.run(harness); // must NOT throw
    } finally {
      await harness.close();
    }
  }
});
