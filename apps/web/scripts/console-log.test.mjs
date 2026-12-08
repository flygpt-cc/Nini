#!/usr/bin/env node
/**
 * `/consolelog` regression (no browser, no bundler).
 *
 *   node apps/web/scripts/console-log.test.mjs
 *
 * `src/lib/consoleLog.ts` is dependency-free TypeScript, so node's type
 * stripping imports it directly. Pinned here:
 *
 *   1. `/consolelog` is a local command: it opens the window and never POSTs;
 *   2. the cache-hit badge (72.9 % / — / tone bands) and token formatting;
 *   3. drag/resize math changes the position and clamps it into the viewport;
 *   4. closing and re-opening restores the saved position;
 *   5. `console.call.started` inserts a running card with model + request;
 *   6. `console.call.finished` completes the same card (no duplicate);
 *   7. a repeated `finished` is idempotent;
 *   8. `part.delta` only grows the running card's 200-char stream;
 *   9. a user scrolled up is not forced back to the bottom;
 *  10. a reconnect reseeds history without duplicating a call;
 *  11. the reason filter and the session summary (hit rate / low count / top);
 *  12. the response text is joined from the transcript by `turn`, and a deleted
 *      message is reported as missing (never invented);
 *  13. a parsed record carries no `preview` and no content string.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const {
  CONSOLE_LOG_EVENT,
  EMPTY_CONSOLE_LOG,
  applyDelta,
  applyFinished,
  applyStarted,
  cacheTone,
  clampConsoleLogBox,
  consoleSummary,
  filterCalls,
  formatCacheHit,
  formatTokens,
  handleConsoleLogSubmit,
  isConsoleLogCommand,
  loadConsoleLogBox,
  mergeItems,
  moveConsoleLogBox,
  parseConsoleLogPage,
  reconnectRefetch,
  saveConsoleLogBox,
  scrollAfterPrepend,
  shouldFollowScroll,
  transcriptTextByTurn,
} = await import(pathToFileURL(path.join(libDir, 'consoleLog.ts')).href);

const START = {
  call_id: 'call_1',
  session: 'ses_1',
  turn: 'turn_abcdef123456',
  model: 'deepseek-mainland/deepseek-flash',
  request: { messages: 12, chars: 34567, tools: 9, roles: { system: 1, user: 5 } },
  prefix: {
    system_hash: 'a1b2c3d4e5f6',
    tools_hash: 'f6e5d4c3b2a1',
    common_prefix: null,
    diverged_at: null,
    reason: 'first_call',
  },
  started_at: '2026-12-08T10:00:00.000Z',
};

const FINISH = {
  call_id: 'call_1',
  usage: { input: 12345, output: 678, cached: 9000, reasoning: 0 },
  cache_hit_rate: 9000 / 12345,
  duration_ms: 1234,
  response: { text_chars: 1234, tool_calls: 2 },
  error: null,
  prefix: {
    system_hash: 'a1b2c3d4e5f6',
    tools_hash: 'f6e5d4c3b2a1',
    common_prefix: 2,
    diverged_at: 2,
    reason: 'history_trimmed',
  },
};

test('/consolelog is local: it opens the window and never POSTs', () => {
  assert.equal(isConsoleLogCommand('/consolelog'), true);
  assert.equal(isConsoleLogCommand('  /consolelog  '), true);
  assert.equal(isConsoleLogCommand('/consolelogs'), false);
  assert.equal(isConsoleLogCommand('hello /consolelog'), false);

  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('must not send');
  };
  const sent = [];
  const host = {
    dispatchEvent(event) {
      sent.push(event.type);
      return true;
    },
  };
  try {
    assert.equal(handleConsoleLogSubmit('/consolelog', host), true);
    assert.equal(handleConsoleLogSubmit('a normal question', host), false);
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(sent, [CONSOLE_LOG_EVENT]);
  assert.equal(calls, 0, 'no request of any kind is made by the command');
});

test('cache-hit copy: 72.9%, —, and the 40/80 tone bands', () => {
  assert.deepEqual(formatCacheHit(0.729), { text: '72.9%', tone: 'warn' });
  assert.deepEqual(formatCacheHit(0.8), { text: '80.0%', tone: 'good' });
  assert.deepEqual(formatCacheHit(0.799), { text: '79.9%', tone: 'warn' });
  assert.deepEqual(formatCacheHit(0.4), { text: '40.0%', tone: 'warn' });
  assert.deepEqual(formatCacheHit(0.399), { text: '39.9%', tone: 'bad' });
  assert.deepEqual(formatCacheHit(null), { text: '—', tone: 'none' });
  assert.deepEqual(formatCacheHit(undefined), { text: '—', tone: 'none' });
  assert.equal(cacheTone(1), 'good');
  assert.equal(formatTokens(12345), '12.3k');
  assert.equal(formatTokens(9000), '9.0k');
  assert.equal(formatTokens(678), '678');
});

test('drag moves the window and clamps it into the viewport', () => {
  const viewport = { width: 1000, height: 700 };
  const origin = clampConsoleLogBox({ x: 40, y: 60, w: 520, h: 380 }, viewport);
  const moved = moveConsoleLogBox(origin, { x: 120, y: 100 }, { x: 220, y: 160 }, viewport);
  assert.equal(moved.x, origin.x + 100);
  assert.equal(moved.y, origin.y + 60);
  assert.equal(moved.w, origin.w);

  const clamped = moveConsoleLogBox(origin, { x: 0, y: 0 }, { x: 9999, y: -9999 }, viewport);
  assert.ok(clamped.x >= 0 && clamped.y >= 0);
  assert.ok(clamped.x + clamped.w <= viewport.width);
  assert.ok(clamped.y + clamped.h <= viewport.height);
});

test('closing and re-opening remembers the position', () => {
  const memory = new Map();
  const storage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value),
  };
  assert.equal(loadConsoleLogBox(storage), null);
  const box = { x: 111, y: 222, w: 500, h: 400 };
  saveConsoleLogBox(storage, box);
  assert.deepEqual(loadConsoleLogBox(storage), box);
  // Corrupt storage degrades to the default instead of throwing.
  storage.setItem('nini.consolelog.box', '{not json');
  assert.equal(loadConsoleLogBox(storage), null);
});

test('console.call.started inserts a running card with model and request', () => {
  const state = applyStarted(EMPTY_CONSOLE_LOG, START);
  assert.equal(state.order.length, 1);
  const card = state.calls.call_1;
  assert.equal(card.status, 'running');
  assert.equal(card.model, 'deepseek-mainland/deepseek-flash');
  assert.equal(card.request.messages, 12);
  assert.equal(card.live, '');
});

test('console.call.finished completes the same card, no new card', () => {
  let state = applyStarted(EMPTY_CONSOLE_LOG, START);
  state = applyFinished(state, FINISH);
  assert.equal(state.order.length, 1, 'same call_id updates in place');
  const card = state.calls.call_1;
  assert.equal(card.status, 'done');
  assert.equal(card.usage.cached, 9000);
  assert.equal(card.response.tool_calls, 2);
  assert.equal(card.prefix.reason, 'history_trimmed');
});

test('a repeated finished frame is idempotent', () => {
  let state = applyStarted(EMPTY_CONSOLE_LOG, START);
  state = applyFinished(state, FINISH);
  state = applyFinished(state, { ...FINISH, usage: { ...FINISH.usage, output: 999 } });
  assert.equal(state.order.length, 1);
  assert.equal(state.calls.call_1.usage.output, 999);
});

test('part.delta appends only to the running card and keeps 200 chars', () => {
  let state = applyStarted(EMPTY_CONSOLE_LOG, START);
  state = applyDelta(state, 'ses_1', 'x'.repeat(250));
  assert.equal(state.calls.call_1.live.length, 200);
  state = applyDelta(state, 'other-session', 'not mine');
  assert.equal(state.calls.call_1.live.endsWith('not mine'), false);
  state = applyFinished(state, FINISH);
  state = applyDelta(state, 'ses_1', 'after finish');
  assert.equal(state.calls.call_1.live.includes('after finish'), false);
});

test('a user scrolled up is not pulled back to the bottom', () => {
  assert.equal(
    shouldFollowScroll({ scrollTop: 400, clientHeight: 300, scrollHeight: 700 }),
    true,
    'at the bottom: follow',
  );
  assert.equal(
    shouldFollowScroll({ scrollTop: 120, clientHeight: 300, scrollHeight: 700 }),
    false,
    'scrolled up: stay',
  );
});

test('loading an older page keeps the reading position', () => {
  assert.equal(scrollAfterPrepend({ height: 800, top: 120 }, 1200), 520);
  assert.equal(scrollAfterPrepend({ height: 800, top: 0 }, 800), 0);
  // Content shrank (a rare reload): never scroll above the old offset.
  assert.equal(scrollAfterPrepend({ height: 900, top: 40 }, 800), 40);
});

test('reconnect reseeds history without duplicating a call', () => {
  assert.equal(reconnectRefetch('reconnecting', 'connected'), true);
  assert.equal(reconnectRefetch('connected', 'connected'), false);
  assert.equal(reconnectRefetch('disconnected', 'connecting'), false);

  const record = {
    id: 'call_1',
    at: START.started_at,
    started_at: START.started_at,
    turn: START.turn,
    model: START.model,
    request: START.request,
    prefix: START.prefix,
    response: { text_chars: 1, tool_calls: 0 },
    usage: FINISH.usage,
    cache_hit_rate: FINISH.cache_hit_rate,
    duration_ms: 10,
    source: 'db',
  };
  let state = mergeItems(EMPTY_CONSOLE_LOG, [record], 'ses_1');
  state = mergeItems(state, [record], 'ses_1');
  assert.equal(state.order.length, 1);
});

test('reason filter and the session summary (hit rate / low count / top)', () => {
  const base = (id, reason, rate) => ({
    id,
    at: '2026-12-08T10:00:00.000Z',
    started_at: `2026-12-08T10:00:0${id.slice(-1)}.000Z`,
    turn: 'turn_x',
    model: 'echo',
    request: { messages: 1, chars: 2, tools: 0, roles: {} },
    prefix: { system_hash: 'a', tools_hash: 'b', common_prefix: 0, diverged_at: 0, reason },
    response: { text_chars: 1, tool_calls: 0 },
    usage: { input: 100, output: 1, cached: Math.round(rate * 100), reasoning: 0 },
    cache_hit_rate: rate,
    duration_ms: 1,
    source: 'db',
  });
  const state = mergeItems(
    EMPTY_CONSOLE_LOG,
    [
      base('call_3', 'history_trimmed', 0.2),
      base('call_2', 'system_changed', 0.9),
      base('call_1', 'first_call', 0.9),
    ],
    'ses_1',
  );
  assert.equal(filterCalls(state, 'history_trimmed').length, 1);
  assert.equal(filterCalls(state, 'all').length, 3);
  const summary = consoleSummary(state);
  assert.equal(summary.total, 3);
  assert.equal(summary.low, 1);
  assert.equal(summary.topReason.reason, 'history_trimmed');
  assert.ok(Math.abs(summary.hitRate - (0.2 + 0.9 + 0.9) / 3) < 1e-9);
});

test('response text is joined from the transcript by turn', () => {
  const turns = transcriptTextByTurn({
    messages: [
      { id: 'm1', role: 'assistant', data: { turn: 'turn_a' } },
      { id: 'm2', role: 'assistant', data: { turn: 'turn_b' } },
      { id: 'm3', role: 'user', data: { turn: 'turn_c' } },
    ],
    parts: [
      { id: 'p1', message_id: 'm1', type: 'text', text: 'hello from the transcript' },
      { id: 'p2', message_id: 'm2', type: 'text', text: 'will be deleted' },
    ],
  });
  assert.equal(turns.turn_a, 'hello from the transcript');
  assert.equal(turns.turn_b, 'will be deleted');
  assert.equal(turns.turn_c, undefined, 'a user message is not the call response');
  // Deleted message: no entry, so the UI says "no longer in the transcript".
  const afterDelete = transcriptTextByTurn({
    messages: [{ id: 'm1', role: 'assistant', data: { turn: 'turn_a' } }],
    parts: [],
  });
  assert.equal(afterDelete.turn_b, undefined);
});

test('a parsed record has no preview and no content string', () => {
  const page = parseConsoleLogPage({
    items: [
      {
        id: 'call_1',
        model: 'echo',
        request: { messages: 1, chars: 5, tools: 0, roles: {} },
        response: { text_chars: 500, tool_calls: 0, preview: 'SECRET BODY' },
        usage: { input: 10, output: 5, cached: 0, reasoning: 0 },
        cache_hit_rate: 0,
        duration_ms: 1,
        source: 'memory',
        prefix: { reason: 'none', system_hash: 'a', tools_hash: 'b' },
      },
    ],
    has_more: false,
    next_before: null,
    source: 'memory',
  });
  assert.equal(page.source, 'memory');
  const record = page.items[0];
  assert.equal('preview' in record.response, false);
  assert.equal(JSON.stringify(record).includes('SECRET BODY'), false);
  assert.equal(record.response.text_chars, 500);
});
