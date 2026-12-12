#!/usr/bin/env node
/**
 * T728 / C4 — **eviction learns the difference between a cache entry and the
 * only copy** (ADR `20261212-t694-agent-sessions-local-db-adr.md` §9.2 + §14 +
 * §v2.1-4 I2).
 *
 *   node packages/nini-client-data/scripts/replica-retention.test.mjs
 *
 * Four bugs this file pins down (each one observed on the code before T728):
 *
 *   1. **时间豁免** — the age pass used to treat `replicas` like any cache entry,
 *      so a four-month-old copy was deleted although the authority no longer
 *      lists the session and there is nothing to refill from. A `live` row under
 *      the same clock must still age out (the control group — without it the
 *      test could pass by evicting nothing at all).
 *   2. **容量排序** — the size pass used to sort by `touchedAt` alone, so an
 *      older replica went before a newer cache entry. The key is now
 *      `state (live first) → touchedAt → sessionId`, and the test makes the
 *      replica **older**, so a plain age sort takes the copy.
 *   3. **I2** — `removeSessionBody` never touched `sessions`, so evicting a
 *      `replicas` body left a row that still claimed to be a copy with zero
 *      bytes: the third state §8.1 deleted, and one that is exempt from every
 *      later sweep. `evictReplica` retires the row with the body.
 *   4. **I1 regression** — `markReplicas` still refuses a bodyless row, so the
 *      exemption cannot be handed out by accident.
 *
 * Plus two guards the same change needs:
 *
 *   5. **下限** (`SYNC_REPLICAS_FLOOR_RATIO`) — when only copies are left, the
 *      size pass stops before it would eat the tail; the residue is reported
 *      (`retainedBytes > maxBytes`), never silently deleted.
 *   6. **墓碑** — a body may go, but a tombstone row is the durable "deleted"
 *      record and stays for `retention.ts` to sweep; eviction is not purge.
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { installWatchdog } from './_watchdog.mjs';
import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope } from './contract.mjs';

installWatchdog();

const outDir = buildPackage();
const pkg = await loadPackage(outDir);
const {
  HOST0,
  MemoryStorage,
  SYNC_REPLICAS_FLOOR_RATIO,
  createLocalWebLayer,
  planBodyEviction,
  resolveSyncPolicy,
} = pkg;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const MONTH = 30 * DAY;
const NOW_MS = Date.parse(NOW);
const AGENT = 'opencode';

const iso = (ms) => new Date(ms).toISOString();
/** Four months ago: past a 3-month retention, inside a 6-month one. */
const OLD = iso(NOW_MS - 4 * MONTH);
const OLDER = iso(NOW_MS - 3 * MONTH);
const NEWER = iso(NOW_MS - 1 * MONTH);

/** A session row as the list / a previous run leaves it in `doc`. */
function row(id, overrides = {}) {
  return {
    id,
    title: id,
    status: 'idle',
    agent: AGENT,
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
    ...overrides,
  };
}

/** One message + one part for `id`, both stamped `updated` (the retention clock). */
function body(id, { updated = NOW, text = `正文 ${id}` } = {}) {
  return {
    messages: [
      { id: `msg_${id}`, session_id: id, role: 'user', created_at: updated, updated_at: updated },
    ],
    parts: [
      {
        id: `prt_${id}`,
        message_id: `msg_${id}`,
        session_id: id,
        type: 'text',
        text,
        created_at: updated,
        updated_at: updated,
      },
    ],
  };
}

/**
 * A layer over a `MemoryStorage` seeded **before** `open()` — the only way to
 * reproduce a `replicas` row with an old clock, because `writeSession` stamps
 * the access time to "now" and the only public downgrade (`markReplicas`) is a
 * no-op without a body.
 */
async function seededLayer({ rows = [], bodies = [], policy } = {}) {
  const storage = new MemoryStorage();
  await storage.open(scope);
  const view = storage.for(HOST0);
  if (rows.length > 0) await view.put('sessions', rows);
  for (const bundle of bodies) {
    await view.put('messages', bundle.messages);
    await view.put('parts', bundle.parts);
  }
  const layer = createLocalWebLayer({
    scope,
    storage: () => storage,
    nowIso: () => NOW,
    now: () => NOW_MS,
    ...(policy ? { policy } : {}),
  });
  await layer.open();
  return { layer, storage };
}

/** The per-session byte sizes the planner works with, measured on the layer. */
async function bytesOf(layer) {
  const stats = await layer.syncStats();
  return new Map(stats.bodies.map((stat) => [stat.sessionId, stat.bytes]));
}

/* ------------------------------------------------------- 1. age exemption */

test('时间豁免：replicas 正文 4 个月前仍在；同条件 live 正文被回收（对照组）', async () => {
  const { layer } = await seededLayer({
    policy: { retentionMonths: 3 },
    rows: [
      // The copy: authority stopped listing it, the body is all that is left.
      row('ses_copy', { local_state: 'replicas', last_seen_at: OLD, updated_at: OLD, created_at: OLD }),
      row('ses_live', { local_state: 'live', last_seen_at: OLD, updated_at: OLD, created_at: OLD }),
    ],
    bodies: [body('ses_copy', { updated: OLD }), body('ses_live', { updated: OLD })],
  });

  const report = await layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(report.evicted, ['ses_live'], '只有 live 行按 age 被回收');
  assert.equal(report.reasons.ses_live, 'retention');
  assert.equal(report.reasons.ses_copy, undefined, '副本不在 age 计划里');

  const copy = await layer.readSession('ses_copy');
  assert.equal(copy.messages.length, 1, 'replicas 正文仍在（4 个月前，3 个月保留期）');
  assert.equal(copy.parts.length, 1);
  assert.equal(copy.session.local_state, 'replicas', '状态没被淘汰改写');
  assert.equal(copy.session.title, 'ses_copy', 'summary 也还在');

  const live = await layer.readSession('ses_live');
  assert.equal(live.messages.length, 0, '对照组：live 正文被回收（否则上面的断言是空的）');
  assert.equal(live.parts.length, 0);
  assert.equal(live.session.id, 'ses_live', 'live 行保留 summary（既有语义不变）');

  const ids = (await layer.readSessions()).map((entry) => entry.id).sort();
  assert.deepEqual(ids, ['ses_copy', 'ses_live'], '两行都还在：被淘汰的只是正文');

  // How the planner learns the state: `bodyStats()` carries it into the plan
  // (`SessionBodyStat.localState`). Only sessions that still have a body are
  // listed — the evicted `live` one is gone, the exempted copy is still there.
  const bodies = (await layer.syncStats()).bodies;
  assert.equal(bodies.find((stat) => stat.sessionId === 'ses_copy').localState, 'replicas');
  assert.equal(bodies.find((stat) => stat.sessionId === 'ses_live'), undefined);
  assert.ok(bodies.every((stat) => stat.bytes > 0), '淘汰统计只含有正文的会话');
  await layer.close();
});

/* --------------------------------------------- 2. capacity order: live first */

test('容量排序：容量只够 N 条时先淘汰 live，replicas 排最后（比较键 state → touchedAt → id）', async () => {
  // The copy is the **oldest** of the three: a plain `touchedAt` sort evicts it
  // first, which is exactly the bug. 40 bytes each, cap 100 ⇒ exactly one goes.
  const stats = [
    { sessionId: 'ses_copy', bytes: 40, messages: 1, parts: 1, touchedAt: Date.parse(OLD), localState: 'replicas' },
    { sessionId: 'ses_live_old', bytes: 40, messages: 1, parts: 1, touchedAt: Date.parse(OLDER), localState: 'live' },
    { sessionId: 'ses_live_new', bytes: 40, messages: 1, parts: 1, touchedAt: Date.parse(NEWER), localState: 'live' },
  ];
  const policy = resolveSyncPolicy({ retentionMonths: 'permanent', maxBytes: 100 });
  const plan = planBodyEviction(stats, policy, NOW_MS);
  assert.deepEqual(plan.evict, ['ses_live_old'], '越旧的 live 先走；副本即便更旧也不动');
  assert.equal(plan.reasons.ses_live_old, 'bytes');
  assert.equal(plan.retainedBytes, 80, '两条存活（其中一条是副本）');

  // Same input twice: the key is a total order, so the plan cannot drift.
  assert.deepEqual(planBodyEviction([...stats].reverse(), policy, NOW_MS).evict, plan.evict);

  // And the layer deletes exactly that one. Four large copies + one small cache
  // entry keeps the ordering visible at the real byte sizes: the cap equals the
  // copies' total, so only the cache entry can be freed to fit.
  const copies = ['ses_r1', 'ses_r2', 'ses_r3', 'ses_r4'];
  const { layer } = await seededLayer({
    policy: { retentionMonths: 'permanent' },
    rows: [
      ...copies.map((id, at) =>
        row(id, {
          local_state: 'replicas',
          last_seen_at: iso(NOW_MS - (4 - at) * DAY),
          updated_at: iso(NOW_MS - (4 - at) * DAY), // all older than the live row
          created_at: iso(NOW_MS - (4 - at) * DAY),
        }),
      ),
      row('ses_small_live', { local_state: 'live', updated_at: NEWER, created_at: NEWER }),
    ],
    bodies: [
      ...copies.map((id, at) => body(id, { updated: iso(NOW_MS - (4 - at) * DAY), text: 'x'.repeat(300) })),
      body('ses_small_live', { updated: NEWER, text: 'tiny' }),
    ],
  });

  const bytes = await bytesOf(layer);
  const copyBytes = copies.reduce((sum, id) => sum + bytes.get(id), 0);
  const liveBytes = bytes.get('ses_small_live');
  assert.ok(liveBytes < copyBytes / 2, 'the cache entry is the small one (the copies are large)');

  const report = await layer.evictBodies({
    nowMs: NOW_MS,
    policy: { retentionMonths: 'permanent', maxBytes: copyBytes },
  });
  assert.deepEqual(report.evicted, ['ses_small_live'], '容量淘汰只动 live：副本全部保留');
  assert.equal((await layer.readSession('ses_small_live')).messages.length, 0);
  assert.equal((await layer.readSession('ses_small_live')).session.local_state, 'live', 'live 保留 summary');

  for (const id of copies) {
    const kept = await layer.readSession(id);
    assert.equal(kept.messages.length, 1, `${id} 的正文保留`);
    assert.equal(kept.session.local_state, 'replicas');
  }
  await layer.close();
});

/* --------------------------------------------------------- 3. I2: no ghosts */

test('I2：evictReplica 后该行不再存在；全库扫不出 replicas + 零正文的幽灵行', async () => {
  const copies = ['ses_ghost_old', 'ses_ghost_mid', 'ses_ghost_new'];
  const { layer, storage } = await seededLayer({
    policy: { retentionMonths: 'permanent' },
    rows: copies.map((id, at) =>
      row(id, {
        local_state: 'replicas',
        last_seen_at: iso(NOW_MS - (3 - at) * DAY),
        updated_at: iso(NOW_MS - (3 - at) * DAY),
        created_at: iso(NOW_MS - (3 - at) * DAY),
      }),
    ),
    bodies: copies.map((id, at) =>
      body(id, { updated: iso(NOW_MS - (3 - at) * DAY), text: 'y'.repeat(200) }),
    ),
  });

  const bytes = await bytesOf(layer);
  const total = copies.reduce((sum, id) => sum + bytes.get(id), 0);
  // 80% of the copies' total: one eviction fits, and the surviving two are still
  // above the reserve (0.75 × cap), so the plan really removes the oldest.
  const report = await layer.evictBodies({
    nowMs: NOW_MS,
    policy: { retentionMonths: 'permanent', maxBytes: Math.floor(total * 0.8) },
  });
  assert.deepEqual(report.evicted, ['ses_ghost_old'], '最旧的副本先走，且只走一条');

  // (a) the row itself is gone — not downgraded, not left claiming `replicas`.
  assert.equal(
    await storage.for(HOST0).get('sessions', 'ses_ghost_old'),
    undefined,
    'summary 行随正文一起删除（I2）',
  );
  assert.equal(await layer.readSession('ses_ghost_old'), undefined, '没有任何残行可读');
  const ids = (await layer.readSessions()).map((entry) => entry.id).sort();
  assert.deepEqual(ids, ['ses_ghost_mid', 'ses_ghost_new']);

  // (b) the invariant, swept across the whole database: every surviving row that
  // says `replicas` has a body, and every body has a row that is not a ghost.
  const stats = await layer.syncStats();
  const withBody = new Set(stats.bodies.map((stat) => stat.sessionId));
  for (const entry of await layer.readSessions()) {
    if (entry.local_state !== 'replicas') continue;
    assert.ok(withBody.has(entry.id), `幽灵行 ${entry.id}：replicas 且零正文`);
  }
  for (const stat of stats.bodies) {
    assert.ok(stat.bytes > 0, 'planner 只拿到有正文的会话');
    const owner = (await layer.readSessions()).find((entry) => entry.id === stat.sessionId);
    assert.ok(owner, `${stat.sessionId} 的正文仍有 summary 行（否则就是无主残片）`);
  }
  await layer.close();
});

/* ------------------------------- 4. I1 regression: markReplicas needs a body */

test('I1 回归：markReplicas 仍只降级有正文的行，无正文/未知 id 一律跳过', async () => {
  const { layer } = await seededLayer({
    rows: [
      row('ses_has_body'),
      row('ses_no_body'),
      row('ses_dead', { deleted: 1 }),
      row('ses_other_agent', { agent: 'workbuddy' }),
    ],
    bodies: [body('ses_has_body'), body('ses_other_agent')],
  });

  const moved = await layer.markReplicas([
    { id: 'ses_has_body', last_seen_at: NOW },
    { id: 'ses_no_body', last_seen_at: NOW }, // I1 refuses: no transcript
    { id: 'ses_dead', last_seen_at: NOW }, // tombstone
    { id: 'ses_missing', last_seen_at: NOW }, // not in the database
  ]);
  assert.equal(moved, 1, '只有「存在 + 有正文 + 非墓碑」的行能被标记');

  const rows = await layer.readSessions();
  const byId = new Map(rows.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('ses_has_body').local_state, 'replicas');
  assert.equal(byId.get('ses_no_body').local_state, undefined, '无正文的行保持 live（不产生第三态）');
  assert.equal(byId.get('ses_other_agent').local_state, undefined, '未点名的行不被顺手降级');
  const bodies = new Set((await layer.syncStats()).bodies.map((stat) => stat.sessionId));
  assert.ok(bodies.has('ses_no_body') === false, '无正文的行不进淘汰统计（与今日一致）');
  await layer.close();
});

/* ------------------------- 5. only copies left: the reserve stops the pass */
test('下限：全是 replicas 且超容量时，淘汰到 reserve 即停（仓位不再被当成缓存）', async () => {
  const copies = ['ses_floor_a', 'ses_floor_b'];
  const { layer } = await seededLayer({
    policy: { retentionMonths: 'permanent' },
    rows: copies.map((id, at) =>
      row(id, {
        local_state: 'replicas',
        last_seen_at: iso(NOW_MS - (2 - at) * DAY),
        updated_at: iso(NOW_MS - (2 - at) * DAY),
        created_at: iso(NOW_MS - (2 - at) * DAY),
      }),
    ),
    bodies: copies.map((id, at) =>
      body(id, { updated: iso(NOW_MS - (2 - at) * DAY), text: 'z'.repeat(200) }),
    ),
  });

  const bytes = await bytesOf(layer);
  const total = copies.reduce((sum, id) => sum + bytes.get(id), 0);
  // A cap far below one copy: the first eviction is allowed, the second would
  // drop the tail under `0.75 × cap`, so it is skipped and the residue reported.
  const cap = Math.floor(total * 0.45);
  const report = await layer.evictBodies({
    nowMs: NOW_MS,
    policy: { retentionMonths: 'permanent', maxBytes: cap },
  });
  assert.equal(report.evicted.length, 1, '只淘汰一条副本，不把副本清空');
  const survivors = (await layer.readSessions()).filter((entry) => entry.local_state === 'replicas');
  assert.equal(survivors.length, 1, '最后一份副本留下（下限优先于容量）');
  const kept = await layer.readSession(survivors[0].id);
  assert.equal(kept.messages.length, 1, '留下的副本正文完好');

  // The pure plan says it out loud: the pass stopped with bytes still over cap.
  const plan = planBodyEviction(
    [
      { sessionId: 'a', bytes: 100, messages: 1, parts: 1, touchedAt: NOW_MS - 2 * DAY, localState: 'replicas' },
      { sessionId: 'b', bytes: 100, messages: 1, parts: 1, touchedAt: NOW_MS - DAY, localState: 'replicas' },
    ],
    resolveSyncPolicy({ retentionMonths: 'permanent', maxBytes: 90 }),
    NOW_MS,
  );
  assert.deepEqual(plan.evict, ['a'], '先淘汰最旧的副本，然后被下限挡住');
  assert.equal(plan.retainedBytes, 100);
  assert.ok(plan.retainedBytes > 90, '残留超容量是可观测的：retainedBytes > maxBytes');
  assert.ok(
    plan.retainedBytes >= 90 * SYNC_REPLICAS_FLOOR_RATIO,
    `留下的副本不低于 reserve（${plan.retainedBytes} ≥ ${90 * SYNC_REPLICAS_FLOOR_RATIO}）`,
  );
  await layer.close();
});

/* -------------------------------- 6. a tombstone is not the sweep's to delete */

test('墓碑行：正文可以淘汰，但墓碑本身不被物理删除（淘汰不是 purge）', async () => {
  const { layer, storage } = await seededLayer({
    policy: { retentionMonths: 'permanent' },
    rows: [
      row('ses_tomb', {
        local_state: 'replicas',
        deleted: 1,
        updated_at: iso(NOW_MS - 2 * DAY),
        created_at: iso(NOW_MS - 2 * DAY),
      }),
    ],
    bodies: [body('ses_tomb', { updated: iso(NOW_MS - 2 * DAY), text: 'w'.repeat(160) })],
  });

  // A 1-byte cap forces the body out; the dispatch must not take the row with it.
  const report = await layer.evictBodies({
    nowMs: NOW_MS,
    policy: { retentionMonths: 'permanent', maxBytes: 1 },
  });
  assert.deepEqual(report.evicted, ['ses_tomb'], '正文仍按容量淘汰');
  const stored = await storage.for(HOST0).get('sessions', 'ses_tomb');
  assert.ok(stored, '墓碑行还在：物理删除属于 retention 的 purge，不属于淘汰');
  assert.equal(stored.deleted, 1, '删除记录没有被改写');
  assert.equal((await layer.readSession('ses_tomb')), undefined, '正文已走，读路径按需同步');
  await layer.close();
});
