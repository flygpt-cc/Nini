#!/usr/bin/env node
/**
 * composition-local-web — the local **read** wiring (slice 1 of the read path).
 *
 *   node scripts/local-web.test.mjs
 *
 * This is the smoke test for `src/composition/local-web.ts`, the mirror image of
 * `composition-web.test.mjs`:
 *
 *   name isolation   the layer opens `nini-client-<accountKey>` and the storage
 *                    factory is *never* handed a `nini-shadow-*` name
 *   read-only        the surface has no `request()`/outbox — a second writer is
 *                    unrepresentable, not merely discouraged
 *   empty ≠ miss     an unknown session reads `undefined` (需同步), never
 *                    `{ messages: [], parts: [] }`
 *   feed → read      frames land in the read model; tombstones (deleted
 *                    sessions) are filtered from both reads
 *   persistence      a cold reopen reads back exactly what was fed
 *   back-fill        `writeSession()` materialises a network bundle and the
 *                    next `readSession()` sees it without a reopen
 *   anchor           a fresh database seeded at the console's attach position
 *                    treats the next frame as applied, not as a gap
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { createFakeIndexedDB } from './fake-indexeddb.mjs';
import { NOW, scope } from './contract.mjs';

installWatchdog();

const outDir = buildPackage();
const pkg = await loadPackage(outDir);
const { createLocalWebLayer, localDatabaseName, isLocalWritableStore, IndexedDbStorage } = pkg;
const { MemoryStorage, planBodyEviction, resolveSyncPolicy } = pkg;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const SESSION = 'ses_local_1';
const GONE = 'ses_local_gone';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The frames the console receives for one tiny conversation (plus a delete). */
function frames({ deleteOther = false } = {}) {
  const list = [
    {
      v: 1,
      seq: 1,
      ts: NOW,
      type: 'session.created',
      session: null,
      data: {
        session: {
          id: SESSION,
          title: '本地库里的会话',
          status: 'idle',
          created_at: NOW,
          updated_at: NOW,
          pinned_at: null,
        },
      },
    },
    {
      v: 1,
      seq: 2,
      ts: NOW,
      type: 'message.created',
      session: SESSION,
      data: { message: { id: 'msg_1', session: SESSION, role: 'user', created_at: NOW } },
    },
    {
      v: 1,
      seq: 3,
      ts: NOW,
      type: 'part.updated',
      session: SESSION,
      data: { message_id: 'msg_1', part: { id: 'prt_1', type: 'text', text: '来自本地库' } },
    },
    {
      v: 1,
      seq: 4,
      ts: NOW,
      type: 'message.created',
      session: SESSION,
      data: { message: { id: 'msg_2', session: SESSION, role: 'assistant', created_at: NOW } },
    },
    {
      v: 1,
      seq: 5,
      ts: NOW,
      type: 'part.updated',
      session: SESSION,
      data: {
        message_id: 'msg_2',
        part: { id: 'prt_2', type: 'text', text: '零 snapshot 也能渲染' },
      },
    },
  ];
  if (deleteOther) {
    list.push(
      {
        v: 1,
        seq: 6,
        ts: NOW,
        type: 'session.created',
        session: null,
        data: {
          session: {
            id: GONE,
            title: '将被删除',
            status: 'idle',
            created_at: NOW,
            updated_at: NOW,
          },
        },
      },
      {
        v: 1,
        seq: 7,
        ts: NOW,
        type: 'session.deleted',
        session: null,
        data: { session_id: GONE },
      },
    );
  }
  return list;
}

/**
 * A storage factory that records every database name it was asked for.
 *
 * Backed by the fake IndexedDB (not `MemoryStorage`) because a reopen must find
 * the rows the previous handle wrote — that is the persistence claim, and an
 * in-memory double is closed for good after `close()`.
 */
function recordingStorage() {
  const opened = [];
  const factory = createFakeIndexedDB();
  return {
    opened,
    factory: (databaseName) => {
      opened.push(databaseName);
      return new IndexedDbStorage({ factory, databaseName });
    },
  };
}

function layerWith(opts, recorder) {
  return createLocalWebLayer({
    scope,
    nowIso: () => NOW,
    ...opts,
    ...(recorder ? { storage: recorder.factory } : {}),
  });
}

/* ------------------------------------------------------------------- names */

test('数据库名：只开 nini-client-<accountKey>，从不碰影子库', async () => {
  const recorder = recordingStorage();
  const layer = layerWith({}, recorder);
  await layer.open();

  assert.equal(localDatabaseName(scope), `nini-client-${scope.account_key}`);
  assert.deepEqual(recorder.opened, [`nini-client-${scope.account_key}`]);
  assert.equal(layer.databaseName, `nini-client-${scope.account_key}`);
  assert.ok(
    !recorder.opened.some((name) => name.startsWith('nini-shadow-')),
    'the local layer must never open the shadow database',
  );
  await layer.close();
});

test('写入面：没有 request/outbox 暴露，写路径只经五方法 + 同一 outbox store', async () => {
  const layer = layerWith({}, recordingStorage());
  await layer.open();

  assert.equal(typeof layer.request, 'undefined', 'no write gateway on the local layer');
  assert.equal(typeof layer.outbox, 'undefined', 'the outbox is an implementation detail');
  assert.equal(typeof layer.readSessions, 'function');
  assert.equal(typeof layer.readSession, 'function');
  assert.equal(typeof layer.writeSession, 'function');
  // Slice 2: the write path is explicit and goes through the package's own
  // outbox (same store/key as the shadow layer), not a second journal.
  assert.equal(typeof layer.enqueueWrite, 'function');
  assert.equal(typeof layer.pendingWrites, 'function');
  assert.equal(typeof layer.ackWrite, 'function');
  assert.equal(typeof layer.rejectWrite, 'function');
  assert.equal(typeof layer.settleWrite, 'function');
  assert.equal(typeof layer.replayPending, 'function');
  assert.equal(isLocalWritableStore('sessions'), true);
  assert.equal(isLocalWritableStore('messages'), true);
  assert.equal(isLocalWritableStore('parts'), true);
  assert.equal(isLocalWritableStore('outbox'), false, 'writeSession never writes the outbox');
  assert.equal(isLocalWritableStore('queue_items'), false);
  await layer.close();
});

/* --------------------------------------------------------------- feed/read */

test('空库：readSession 返回 undefined（需同步），不是空成功', async () => {
  const layer = layerWith({}, recordingStorage());
  await layer.open();

  assert.deepEqual(await layer.readSessions(), []);
  assert.equal(await layer.readSession('ses_never_seen'), undefined);
  assert.deepEqual(
    await layer.readSession('ses_never_seen'),
    undefined,
    'an empty bundle would be "fake success"',
  );
  await layer.close();
});

test('喂帧后能读到会话与消息；删除的会话被过滤', async () => {
  const layer = layerWith({}, recordingStorage());
  await layer.open();

  for (const frame of frames({ deleteOther: true })) {
    const outcome = await layer.feed(frame);
    assert.notEqual(outcome, 'buffered', `seq ${frame.seq} must be contiguous, not a gap`);
  }

  const sessions = await layer.readSessions();
  assert.deepEqual(
    sessions.map((row) => row.id),
    [SESSION],
    'a deleted session must not come back from the local database',
  );
  assert.equal(sessions[0].title, '本地库里的会话');

  const bundle = await layer.readSession(SESSION);
  assert.ok(bundle, 'the fed session must read back');
  assert.deepEqual(
    bundle.messages.map((row) => row.id),
    ['msg_1', 'msg_2'],
  );
  assert.deepEqual(bundle.parts.map((row) => row.id).sort(), ['prt_1', 'prt_2']);
  assert.equal(await layer.readSession(GONE), undefined, 'a session tombstone reads as missing');

  // `feed` before `open()` is a silent skip, never a throw into the caller.
  await layer.close();
  assert.equal(await layer.feed(frames()[0]), 'skipped');
  assert.deepEqual(await layer.readSessions(), [], 'a closed layer answers empty, not stale rows');
});

test('持久化：冷重开同一个库逐行读回', async () => {
  const recorder = recordingStorage();
  const first = layerWith({}, recorder);
  await first.open();
  for (const frame of frames()) await first.feed(frame);
  const before = await first.readSession(SESSION);
  assert.ok(before);
  // Write-behind batches at 200ms (`WRITE_BEHIND_DEFAULTS.intervalMs`).
  await sleep(320);
  await first.close();

  const second = layerWith({}, recorder);
  await second.open();
  const after = await second.readSession(SESSION);
  await second.close();

  assert.deepEqual(
    after.messages.map((row) => row.id),
    before.messages.map((row) => row.id),
    'a cold reopen reads the same messages',
  );
  assert.deepEqual(
    after.parts.map((row) => `${row.id}:${row.text ?? ''}`),
    before.parts.map((row) => `${row.id}:${row.text ?? ''}`),
    'a cold reopen reads the same parts',
  );
  assert.equal(after.session?.title, before.session?.title);
  assert.equal(recorder.opened.length, 2, 'both opens used the injected factory');
  assert.deepEqual(
    [...new Set(recorder.opened)],
    [`nini-client-${scope.account_key}`],
    'both opens named the production database',
  );
});

/* ---------------------------------------------------------------- back-fill */

test('回填：网络读到的 bundle 写进本地库后立刻可读', async () => {
  const layer = layerWith({}, recordingStorage());
  await layer.open();

  const written = await layer.writeSession({
    session: {
      id: SESSION,
      title: '服务端的标题',
      status: 'idle',
      created_at: NOW,
      updated_at: NOW,
    },
    messages: [
      { id: 'msg_b1', session_id: SESSION, role: 'user', created_at: NOW },
      { id: 'msg_b2', session_id: SESSION, role: 'assistant', created_at: NOW },
    ],
    parts: [
      {
        id: 'prt_b1',
        message_id: 'msg_b1',
        session_id: SESSION,
        type: 'text',
        text: '从服务端取回',
      },
      {
        id: 'prt_b2',
        message_id: 'msg_b2',
        session_id: SESSION,
        type: 'tool',
        tool: 'bash',
        state: { status: 'ok' },
      },
    ],
  });
  assert.equal(written, 5);

  const bundle = await layer.readSession(SESSION);
  assert.ok(bundle);
  assert.equal(bundle.session.title, '服务端的标题');
  assert.deepEqual(
    bundle.messages.map((row) => row.id),
    ['msg_b1', 'msg_b2'],
  );
  assert.ok(
    bundle.parts.some((row) => row.id === 'prt_b2'),
    'tool parts survive the back-fill',
  );
  await layer.close();
});

/* -------------------------------------------------------- local-DB startup */

test('P0 本地库分页：readSession 默认只回最近 100 条及其 parts（IndexedDB fallback）', async () => {
  const layer = layerWith({}, recordingStorage());
  await layer.open();
  const iso = (n) => new Date(Date.parse(NOW) + n * 1000).toISOString();
  const messages = Array.from({ length: 120 }, (_, i) => ({
    id: `m_${String(i + 1).padStart(3, '0')}`,
    session_id: SESSION,
    role: 'user',
    created_at: iso(i + 1),
    updated_at: iso(i + 1),
  }));
  const parts = messages.map((row, i) => ({
    id: `${row.id}:1`,
    message_id: row.id,
    session_id: SESSION,
    type: 'text',
    text: `text ${i + 1}`,
    created_at: iso(i + 1),
    updated_at: iso(i + 1),
  }));
  await layer.writeSession({
    session: { id: SESSION, title: '长会话', status: 'idle', created_at: NOW, updated_at: NOW },
    messages,
    parts,
  });

  const page = await layer.readSession(SESSION);
  assert.equal(page.limit, 100);
  assert.equal(page.messages.length, 100);
  assert.equal(page.has_more, true, '120 > 100: 旧消息在页外');
  assert.equal(page.messages[0].id, 'm_021');
  assert.equal(page.messages[99].id, 'm_120');
  assert.equal(page.parts.length, 100);
  assert.equal(
    page.parts.every((row) => page.messages.some((msg) => msg.id === row.message_id)),
    true,
    'parts 只属于返回的这页消息，不含旧页',
  );

  const ten = await layer.readSession(SESSION, { limit: 10 });
  assert.equal(ten.messages.length, 10);
  assert.equal(ten.messages[0].id, 'm_111');
  assert.equal(ten.has_more, true);
  assert.equal(ten.parts.length, 10);

  const stats = await layer.syncStats();
  assert.equal(stats.sessions, 1);
  assert.ok(stats.bytes > 0);
  await layer.close();
});

/* ------------------------------------------------------------------- anchor */

test('锚点：新库从接入位置开始覆盖，第一帧是 applied 而不是空洞', async () => {
  const recorder = recordingStorage();
  const anchored = layerWith({ anchorSeq: 42 }, recorder);
  const status = await anchored.open();
  assert.equal(status.mode, 'local');
  assert.equal(status.persisted_seq, 42, 'a fresh database is anchored at attach position');
  const outcome = await anchored.feed({
    v: 1,
    seq: 43,
    ts: NOW,
    type: 'session.created',
    session: null,
    data: { session: { id: SESSION, title: '锚点之后', created_at: NOW, updated_at: NOW } },
  });
  assert.equal(outcome, 'applied', 'seq = anchor + 1 is contiguous, not a gap');
  await sleep(320);
  await anchored.close();

  // Reopening keeps the advanced cursor: the anchor must not re-seed over it.
  const reopened = layerWith({ anchorSeq: 42 }, recorder);
  const again = await reopened.open();
  assert.equal(again.persisted_seq, 43, 'a database that advanced keeps its cursor');
  await reopened.close();
});

test('锚点：落后于接入位置的库被前进到接入位置（覆盖率标记，不是重放）', async () => {
  const recorder = recordingStorage();
  const first = layerWith({ anchorSeq: 10 }, recorder);
  const initial = await first.open();
  assert.equal(initial.persisted_seq, 10);
  await first.feed({
    v: 1,
    seq: 11,
    ts: NOW,
    type: 'session.created',
    session: null,
    data: { session: { id: SESSION, title: '旧库', created_at: NOW, updated_at: NOW } },
  });
  await sleep(320);
  await first.close();

  // The console was closed, then reopened much further along the stream.
  const second = layerWith({ anchorSeq: 100 }, recorder);
  const status = await second.open();
  assert.equal(
    status.persisted_seq,
    100,
    'a lagging database is skipped forward to the attach point',
  );
  const outcome = await second.feed({
    v: 1,
    seq: 101,
    ts: NOW,
    type: 'session.updated',
    session: null,
    data: { session: { id: SESSION, title: '新标题', created_at: NOW, updated_at: NOW } },
  });
  assert.equal(outcome, 'applied', 'the first frame after the attach point is contiguous');
  // The rows written before the console closed are still readable (this is a
  // cursor marker, not a wipe).
  const bundle = await second.readSession(SESSION);
  assert.equal(bundle?.session?.title, '新标题');
  await second.close();
});

/* ------------------------------------------------- T654: sync / eviction */

test('T654 策略：默认 open-only / 1 页 / 6 个月 / 1GiB，越界落到文档值', () => {
  const policy = resolveSyncPolicy();
  assert.equal(policy.scope, 'open-only');
  assert.equal(policy.prefetchPages, 1, 'a scroll pulls one adjacent page at most');
  assert.equal(policy.retentionMonths, 6);
  assert.equal(policy.maxBytes, 1024 * 1024 * 1024);
  assert.equal(resolveSyncPolicy({ prefetchPages: 5 }).prefetchPages, 1, 'clamped to one page');
  assert.equal(resolveSyncPolicy({ prefetchPages: -1 }).prefetchPages, 0);
  assert.equal(resolveSyncPolicy({ retentionMonths: 1 }).retentionMonths, 3, 'minimum 3 months');
  assert.equal(resolveSyncPolicy({ retentionMonths: 'permanent' }).retentionMonths, 'permanent');
  assert.equal(resolveSyncPolicy({ maxBytes: 0 }).maxBytes, 1024 * 1024 * 1024, 'a bad cap is not 0');
});

test('T654 计划：先按保留期，再按体积淘汰整会话（最旧优先）', () => {
  const now = Date.parse(NOW);
  const month = 30 * 24 * 60 * 60 * 1000;
  const policy = resolveSyncPolicy({ retentionMonths: 3, maxBytes: 100 });
  const stats = [
    { sessionId: 'old', bytes: 40, messages: 1, parts: 0, touchedAt: now - 4 * month },
    { sessionId: 'keep', bytes: 60, messages: 1, parts: 0, touchedAt: now - month },
    { sessionId: 'big', bytes: 60, messages: 1, parts: 0, touchedAt: now - 2 * month },
  ];
  const plan = planBodyEviction(stats, policy, now);
  assert.deepEqual(plan.evict, ['old', 'big'], 'expired first, then the oldest survivor');
  assert.equal(plan.reasons.old, 'retention');
  assert.equal(plan.reasons.big, 'bytes');
  assert.equal(plan.retainedBytes, 60);

  const permanent = planBodyEviction(
    stats,
    resolveSyncPolicy({ retentionMonths: 'permanent', maxBytes: 1024 }),
    now,
  );
  assert.deepEqual(permanent.evict, [], 'permanent turns the age rule off (size cap still applies)');
});

test('T654 淘汰：整会话删除、计数正确、重开重新回填且只有一份', async () => {
  const storage = new MemoryStorage();
  let clock = Date.parse(NOW);
  const layer = createLocalWebLayer({
    scope,
    storage: () => storage,
    nowIso: () => new Date(clock).toISOString(),
    now: () => clock,
    policy: { retentionMonths: 3 },
  });
  await layer.open();

  const bundle = (id, text) => ({
    session: { id, title: id, status: 'idle', created_at: NOW, updated_at: NOW },
    messages: [{ id: `msg_${id}`, session_id: id, session: id, role: 'user', created_at: NOW }],
    parts: [
      {
        id: `prt_${id}`,
        message_id: `msg_${id}`,
        session_id: id,
        type: 'text',
        text,
      },
    ],
  });
  await layer.writeSession(bundle('ses_a', 'A 的正文'));
  await layer.writeSession(bundle('ses_b', 'B 的正文'));

  let stats = await layer.syncStats();
  assert.equal(stats.sessions, 2, '两个会话的正文都在本地');
  assert.ok(stats.bytes > 0, '体积按序列化字节计数');
  assert.equal((await layer.readSession('ses_a')).messages.length, 1);

  // 四个月后再跑淘汰：两个会话都过了 3 个月的保留期。
  clock += 4 * 30 * 24 * 60 * 60 * 1000;
  const report = await layer.evictBodies({ nowMs: clock });
  assert.deepEqual([...report.evicted].sort(), ['ses_a', 'ses_b']);
  assert.equal(report.interrupted, false);

  stats = await layer.syncStats();
  assert.equal(stats.sessions, 0, '正文全部淘汰');
  const afterEvict = await layer.readSession('ses_a');
  assert.equal(afterEvict.messages.length, 0, '会话行还在（列表仍显示），正文已删');
  assert.equal(afterEvict.parts.length, 0);

  // 重新打开 → 网络回填 → 本地只有一份（同 id 覆盖写，不产生重复行）。
  clock += 1000;
  await layer.writeSession(bundle('ses_a', 'A 的正文'));
  await layer.writeSession(bundle('ses_a', 'A 的正文'));
  const refilled = await layer.readSession('ses_a');
  assert.equal(refilled.messages.length, 1, 'no duplicate message row');
  assert.equal(refilled.parts.length, 1, 'no duplicate part row');
  assert.equal((await layer.syncStats()).sessions, 1);
  await layer.close();
});

test('T654 中断：abort 后停在会话边界，已完成的会话是完整的', async () => {
  const storage = new MemoryStorage();
  // A 1-byte cap makes every session eligible, so the abort lands on a boundary
  // that actually has work behind it.
  const layer = createLocalWebLayer({ scope, storage: () => storage, policy: { maxBytes: 1 } });
  await layer.open();
  for (const id of ['ses_a', 'ses_b']) {
    await layer.writeSession({
      session: { id, title: id, status: 'idle', created_at: NOW, updated_at: NOW },
      messages: [{ id: `msg_${id}`, session_id: id, role: 'user', created_at: NOW }],
      parts: [{ id: `prt_${id}`, message_id: `msg_${id}`, session_id: id, type: 'text', text: id }],
    });
  }
  const controller = new AbortController();
  controller.abort();
  const report = await layer.evictBodies({ signal: controller.signal, nowMs: Date.parse(NOW) });
  assert.equal(report.evicted.length, 0, 'aborted before the first session');
  assert.equal(report.interrupted, true);
  assert.equal((await layer.syncStats()).sessions, 2, 'nothing half-deleted');
  await layer.close();
});

test('T655 单次淘汰可覆盖保留期：已打开的库不改写，maxBytes 仍沿用', async () => {
  const storage = new MemoryStorage();
  let clock = Date.parse(NOW);
  const month = 30 * 24 * 60 * 60 * 1000;
  const layer = createLocalWebLayer({
    scope,
    storage: () => storage,
    nowIso: () => new Date(clock).toISOString(),
    now: () => clock,
    policy: { retentionMonths: 6, maxBytes: 4096 },
  });
  await layer.open();
  await layer.writeSession({
    session: { id: 'ses_old', title: '旧会话', status: 'idle', created_at: NOW, updated_at: NOW },
    messages: [{ id: 'msg_old', session_id: 'ses_old', role: 'user', created_at: NOW }],
    parts: [{ id: 'prt_old', message_id: 'msg_old', session_id: 'ses_old', type: 'text', text: 'hi' }],
  });

  clock += 4 * month;
  const kept = await layer.evictBodies({ nowMs: clock });
  assert.deepEqual(kept.evicted, [], '开库策略 6 个月：4 个月前的正文留下');

  const report = await layer.evictBodies({ nowMs: clock, policy: { retentionMonths: 3 } });
  assert.deepEqual(report.evicted, ['ses_old'], '单次覆盖 3 个月：同一库立即生效');
  assert.equal(report.policy.retentionMonths, 3);
  assert.equal(report.policy.maxBytes, 4096, '部分覆盖不会把 maxBytes 重置成默认值');
  assert.equal(layer.syncPolicy.retentionMonths, 6, '开库策略本身没有被改写（无需重开库）');
  await layer.close();
});
