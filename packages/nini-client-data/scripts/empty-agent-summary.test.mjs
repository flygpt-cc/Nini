#!/usr/bin/env node
/**
 * T694 / C4 (the other half) — **empty agent summary rows get a way out**
 * (ADR `20261212-t694-agent-sessions-local-db-adr.md` §v2.1-4, "bodyless 且从完整
 * 列表消失的 agent 行").
 *
 *   node packages/nini-client-data/scripts/empty-agent-summary.test.mjs
 *
 * The gap this file pins down: T728 taught eviction the difference between a
 * cache entry and the only copy, but `planBodyEviction` only ever receives
 * sessions with `bytes > 0`. A session the list wrote and nobody ever opened has
 * **no** eviction path at all — and once its agent stops listing it, nothing
 * writes it again either, so it stays in `sessions` forever. Every new session
 * therefore makes the table one row bigger, monotonically (T728 report, risk ⑥).
 *
 * The rule (ADR §v2.1-4): a row that is (a) an agent row, (b) not a tombstone,
 * (c) **without** a body, and (d) older than `retentionMonths` — six months by
 * default, the **same** number the body rule uses — has its summary row deleted.
 *
 * Five claims:
 *
 *   1. **参与条件** — only empty + non-tombstone + non-core-agent rows inside the
 *      age window are deleted; a 3-month-old one, a core row, a tombstone and an
 *      unknown-agent row all stay. No directory (`classes === null`) ⇒ **zero**
 *      deletions (conservative: core and agent rows are indistinguishable).
 *   2. **时间口径** — `last_seen_at` first, `updated_at` as the documented
 *      fallback for rows written before T727; no clock at all ⇒ never deleted.
 *   3. **顺序不变量** — a row **with** a body is never this list's victim, even
 *      when it is a `replicas` copy seven months old (T728 exempts it from the
 *      age rule precisely because there is nothing to refill it from). And a
 *      `live` agent row whose body T728 evicted in the same pass keeps its
 *      summary: the two plans never fight over one session.
 *   4. **无幽灵** — after the deletion the session has no `sessions` /
 *      `messages` / `parts` document left anywhere (the mirror of I2: here the
 *      row goes because there is no body, never the other way round).
 *   5. **证据** — N rounds of list refresh stop growing `sessions`.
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
  createLocalWebLayer,
  planBodyEviction,
  planSummaryEviction,
  resolveSyncPolicy,
  summaryClockMs,
} = pkg;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const MONTH = 30 * DAY;
const NOW_MS = Date.parse(NOW);
/** A non-core agent profile id (`doc.agent`), never the transport name. */
const AGENT = 'opencode';
/** A **core** profile id — an id, so `isNonCoreAgentRow` answers false. */
const CORE_AGENT = 'nini';

const iso = (ms) => new Date(ms).toISOString();
/** Seven months ago: past the 6-month default retention. */
const SEVEN_MONTHS = iso(NOW_MS - 7 * MONTH);
/** Three months ago: inside it (the control group). */
const THREE_MONTHS = iso(NOW_MS - 3 * MONTH);

/** A session row as a list refresh / an older build leaves it in `doc`. */
function row(id, overrides = {}) {
  return {
    id,
    title: id,
    status: 'idle',
    agent: AGENT,
    created_at: SEVEN_MONTHS,
    updated_at: SEVEN_MONTHS,
    last_seen_at: SEVEN_MONTHS,
    pinned_at: null,
    ...overrides,
  };
}

/** One message + one part for `id` (what makes a row "have a body"). */
function body(id, { updated = SEVEN_MONTHS, text = `正文 ${id}` } = {}) {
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
 * A layer over a `MemoryStorage` seeded **before** `open()`. Seeding first is the
 * only way to hand the layer a row whose clock is seven months old: every write
 * path stamps `last_seen_at` to "now".
 */
async function seededLayer({ rows = [], bodies = [], policy, classes, clock } = {}) {
  const nowIso = () => iso(typeof clock === 'function' ? clock() : (clock ?? NOW_MS));
  const now = () => (typeof clock === 'function' ? clock() : (clock ?? NOW_MS));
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
    nowIso,
    now,
    // Default: a real directory with `AGENT` in it (the production shape).
    ...(classes === null ? {} : { agentClasses: classes ?? (() => ({ nonCore: new Set([AGENT]) })) }),
    ...(policy ? { policy } : {}),
  });
  await layer.open();
  return { layer, storage, view };
}

/** Every stored document for one session, across the three stores. */
async function documentsOf(view, sessionId) {
  const sessions = (await view.scan('sessions')).filter((doc) => doc.id === sessionId);
  const messages = (await view.scan('messages')).filter((doc) => doc.session_id === sessionId);
  const parts = (await view.scan('parts')).filter((doc) => doc.session_id === sessionId);
  return { sessions: sessions.length, messages: messages.length, parts: parts.length };
}

/* --------------------------------------------------- 1. who participates */

test('参与条件：只有「无正文 + 非墓碑 + agent 行 + 超 6 个月」删 summary；core / 新行 / 墓碑 / 未知 agent 保留', async () => {
  const { layer, storage } = await seededLayer({
    rows: [
      row('ses_empty_old'), // the victim
      row('ses_empty_new', { last_seen_at: THREE_MONTHS, updated_at: THREE_MONTHS, created_at: THREE_MONTHS }),
      row('ses_core_old', { agent: CORE_AGENT }), // core row: not this list's
      row('ses_tomb_old', { deleted: 1 }), // tombstone: retention's, not eviction's
      row('ses_other_agent', { agent: 'workbuddy' }), // not in `nonCore`
    ],
  });

  const report = await layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(report.summaries, ['ses_empty_old'], '只有一条无人打开过的 agent 行超龄');
  assert.deepEqual(report.evicted, ['ses_empty_old']);
  assert.equal(report.reasons.ses_empty_old, 'empty-agent-summary', '理由码与正文淘汰分开');
  assert.equal(report.bytesFreed, 0, '没有正文可回收：这里删的是行，不是字节');

  const ids = (await layer.readSessions()).map((entry) => entry.id).sort();
  assert.deepEqual(ids, ['ses_core_old', 'ses_empty_new', 'ses_other_agent']);
  assert.equal(await storage.for(HOST0).get('sessions', 'ses_empty_old'), undefined, 'summary 行已删');

  // The tombstone is invisible to `readSessions` but must still be on disk.
  const tomb = await storage.for(HOST0).get('sessions', 'ses_tomb_old');
  assert.ok(tomb, '墓碑行不被淘汰删除（物理清理由 retention 负责）');
  assert.equal(tomb.deleted, 1);

  // Second pass: nothing left to delete (the plan is stable, not "delete what the
  // last pass just freed").
  const again = await layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(again.summaries, [], '同一份数据第二轮不再删任何行');
  await layer.close();
});

test('未知目录：没有 agentClasses 时第二份清单一条都不删（core 与 agent 不可区分）', async () => {
  const { layer, storage } = await seededLayer({
    classes: null,
    rows: [row('ses_empty_old'), row('ses_empty_old_2', { agent: 'workbuddy' })],
  });
  const report = await layer.evictBodies({ nowMs: NOW_MS });
  // `?? []` on purpose: this one is a **guard** (the old code deletes nothing
  // either), so it stays green on both sides of the change. It exists to catch a
  // future predicate that starts deleting core rows when the directory is gone.
  assert.deepEqual(report.summaries ?? [], [], 'classes === null ⇒ 保守：不删');
  assert.deepEqual(report.evicted, []);
  assert.equal((await layer.readSessions()).length, 2);
  assert.ok(await storage.for(HOST0).get('sessions', 'ses_empty_old'));
  await layer.close();
});

/* ------------------------------------------------------------- 2. clocks */

test('时间口径：last_seen_at 优先；缺失回退 updated_at；两者皆无则不删', async () => {
  const classes = { nonCore: new Set([AGENT]) };
  const policy = resolveSyncPolicy(); // 6 months
  const plan = planSummaryEviction(
    [
      // Listed recently, transcript-less for seven months: a list refresh is the
      // authority saying "this row still exists" — it must not be aged out.
      {
        sessionId: 'ses_seen_recent',
        doc: row('ses_seen_recent', { last_seen_at: iso(NOW_MS - DAY) }),
        hasBody: false,
      },
      // Written before T727: no `last_seen_at` at all, only the fallback.
      {
        sessionId: 'ses_b',
        doc: (() => {
          const doc = row('ses_b');
          delete doc.last_seen_at;
          return doc;
        })(),
        hasBody: false,
      },
      // No usable clock anywhere: an unknown age is not an old age.
      {
        sessionId: 'ses_no_clock',
        doc: (() => {
          const doc = row('ses_no_clock');
          delete doc.last_seen_at;
          delete doc.updated_at;
          return doc;
        })(),
        hasBody: false,
      },
      // A body: T728's row, whatever the clock says.
      { sessionId: 'ses_with_body', doc: row('ses_with_body'), hasBody: true },
      // An unparseable `last_seen_at` degrades to the fallback, never to `NaN`.
      {
        sessionId: 'ses_e',
        doc: row('ses_e', { last_seen_at: 'not-a-date' }),
        hasBody: false,
      },
    ],
    classes,
    policy,
    NOW_MS,
  );

  assert.deepEqual(plan.evict, ['ses_b', 'ses_e'], 'last_seen_at 优先；缺失/坏值回退 updated_at');
  assert.deepEqual(Object.keys(plan).sort(), ['evict', 'reasons'], '与 planBodyEviction 同形状');
  assert.equal(plan.reasons.ses_b, 'empty-agent-summary');
  assert.equal(plan.reasons.ses_seen_recent, undefined, '最近被列表刷新的行不删');
  assert.equal(plan.reasons.ses_no_clock, undefined, '没有时钟就不判超龄');
  assert.equal(plan.reasons.ses_with_body, undefined, '有正文的行不在这份清单里');

  // The fallback rule is stated once, so the plan and the delete-time re-check
  // cannot disagree.
  assert.deepEqual(summaryClockMs(row('x')), { ms: Date.parse(SEVEN_MONTHS), from: 'last_seen_at' });
  const fallback = row('y');
  delete fallback.last_seen_at;
  assert.deepEqual(summaryClockMs(fallback), { ms: Date.parse(SEVEN_MONTHS), from: 'updated_at' });
  assert.deepEqual(summaryClockMs({}), { ms: null, from: null });

  // `permanent` switches the rule off, exactly like the body rule.
  const off = planSummaryEviction(
    [{ sessionId: 'ses_b', doc: fallback, hasBody: false }],
    classes,
    resolveSyncPolicy({ retentionMonths: 'permanent' }),
    NOW_MS,
  );
  assert.deepEqual(off.evict, [], 'retention = permanent ⇒ 不按时长删');
});

/* -------------------------------------- 3. order with T728: bodies are T728's */

test('顺序不变量：有正文但 7 个月没动的 replicas 行不被第二份清单删（T728 的豁免优先）', async () => {
  const { layer, view } = await seededLayer({
    rows: [
      row('ses_copy', {
        local_state: 'replicas',
        last_seen_at: SEVEN_MONTHS,
        updated_at: SEVEN_MONTHS,
        created_at: SEVEN_MONTHS,
      }),
    ],
    bodies: [body('ses_copy')],
  });

  const report = await layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(report.evicted, [], 'T728 的 age 规则豁免 replicas；第二份清单也不许动它');
  // A **guard** (`?? []`): the old code passes it too — that is the point, the
  // ordering invariant must hold before *and* after the second list exists.
  assert.deepEqual(report.summaries ?? [], [], '它有正文，不进第二份清单');
  assert.equal(report.reasons.ses_copy, undefined, '没有任何理由把它记成淘汰');

  const kept = await layer.readSession('ses_copy');
  assert.equal(kept.messages.length, 1, '唯一副本的正文还在');
  assert.equal(kept.parts.length, 1);
  assert.equal(kept.session.local_state, 'replicas');
  assert.equal(kept.session.title, 'ses_copy');
  await layer.close();
});

test('顺序不变量：live 正文行被 T728 按 age 回收正文后，summary 仍在（同一轮不被第二份清单接手）', async () => {
  const { layer } = await seededLayer({
    // A `live` agent row with a body, untouched for seven months.
    rows: [row('ses_live_old')],
    bodies: [body('ses_live_old')],
  });

  const report = await layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(report.evicted, ['ses_live_old'], '正文按既有 age 规则回收');
  assert.equal(report.reasons.ses_live_old, 'retention', '理由是正文淘汰，不是 summary 淘汰');
  assert.deepEqual(report.summaries ?? [], [], 'summary 行不在这一轮被删');

  const after = await layer.readSession('ses_live_old');
  assert.equal(after.messages.length, 0, '正文已回收');
  assert.equal(after.session.id, 'ses_live_old', 'live 行保留 summary（列表仍能渲染，重开可重取）');
  await layer.close();

  // Next pass (new layer, row now bodyless and old): it *does* qualify, and that
  // is correct — nothing else would ever remove it.
  const next = await seededLayer({
    rows: [row('ses_live_old', { updated_at: SEVEN_MONTHS })],
  });
  const second = await next.layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(second.summaries, ['ses_live_old'], '没有正文之后，下一轮按 6 个月规则退场');
  await next.layer.close();
});

/* ------------------------------------------------------------- 4. no ghosts */

test('无幽灵：删 summary 后全库无该会话的 sessions / messages / parts 任何残留', async () => {
  const { layer, view } = await seededLayer({
    rows: [
      row('ses_gone'),
      row('ses_kept_new', { last_seen_at: THREE_MONTHS, updated_at: THREE_MONTHS }),
    ],
    // A decoy with a body: it must be untouched by the summary list.
    bodies: [body('ses_kept_new', { updated: THREE_MONTHS })],
  });

  const report = await layer.evictBodies({ nowMs: NOW_MS });
  assert.deepEqual(report.summaries, ['ses_gone']);

  const gone = await documentsOf(view, 'ses_gone');
  assert.deepEqual(gone, { sessions: 0, messages: 0, parts: 0 }, '三张表都没有残留');
  assert.equal(await layer.readSession('ses_gone'), undefined, '读路径按需同步（不是空会话）');

  const kept = await documentsOf(view, 'ses_kept_new');
  assert.deepEqual(kept, { sessions: 1, messages: 1, parts: 1 }, '别的会话的正文不受影响');

  // The whole-database invariant, swept: every surviving agent row either has a
  // body or is not old enough to have been deleted.
  const bodies = new Set((await layer.syncStats()).bodies.map((stat) => stat.sessionId));
  for (const entry of await layer.readSessions()) {
    if (bodies.has(entry.id)) continue;
    const clock = summaryClockMs(entry);
    assert.ok(clock.ms !== null && clock.ms >= NOW_MS - 6 * MONTH, `${entry.id} 无正文却超龄留了下来`);
  }
  await layer.close();
});

/* ------------------------------------------------------------ 5. evidence */

test('证据：列表刷新 12 轮后 sessions 行数不再单调增长（6 个月窗口封顶）', async () => {
  let clock = NOW_MS;
  const storage = new MemoryStorage();
  await storage.open(scope);
  const layer = createLocalWebLayer({
    scope,
    storage: () => storage,
    nowIso: () => iso(clock),
    now: () => clock,
    agentClasses: () => ({ nonCore: new Set([AGENT]) }),
  });
  await layer.open();

  const ROUNDS = 12;
  const PER_ROUND = 3;
  const counts = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    clock = NOW_MS + round * MONTH;
    // One list page per round: rows the user listed but never opened. Without the
    // second list each of them stays forever (the old behaviour).
    const page = [0, 1, 2].map((n) =>
      row(`ses_r${String(round).padStart(2, '0')}_${n}`, {
        created_at: iso(clock),
        updated_at: iso(clock),
      }),
    );
    await layer.writeSummaries(page);
    await layer.evictBodies({ nowMs: clock });
    counts.push((await layer.readSessions()).length);
  }
  await layer.close();

  const noEviction = Array.from({ length: ROUNDS }, (_, round) => (round + 1) * PER_ROUND);
  console.log(
    [
      '轮次        本方案(行)  不删任何行(行)',
      ...counts.map(
        (count, round) =>
          `${String(round + 1).padStart(2, ' ')}          ${String(count).padStart(2, ' ')}         ${String(noEviction[round]).padStart(2, ' ')}`,
      ),
    ].join('\n'),
  );

  // First six rounds cannot age out anything (the window is six months): the two
  // columns agree, which is what makes the later divergence meaningful.
  assert.deepEqual(counts.slice(0, 6), noEviction.slice(0, 6), '前 6 轮窗口内没有任何行超龄');
  // From then on the old code keeps growing; this one is capped by the window
  // (strict `<` on the cutoff ⇒ rows exactly six months old survive one more
  // round, so the plateau is seven rounds' worth).
  assert.deepEqual(counts.slice(6), Array(6).fill(7 * PER_ROUND), '第 7 轮起封顶，不再随刷新增长');
  assert.ok(Math.max(...counts) < noEviction.at(-1), `${Math.max(...counts)} < ${noEviction.at(-1)}`);
});
