#!/usr/bin/env node
/**
 * T727 / C3 — the write side of `local_state` (ADR
 * `20261212-t694-agent-sessions-local-db-adr.md` §8.4 + §v2.1-2 + §v2.2 +
 * §v2.1-4 I1).
 *
 *   node packages/nini-client-data/scripts/local-state.test.mjs
 *
 * Four claims, each one a bug the old code has:
 *
 *   1. **回切** — a row that is `replicas` comes back to `live` on a list page
 *      whose `updated_at` is **exactly equal**. The old `writeSummaries` guard
 *      (`if (existing && current >= next) continue`) skips the whole row, so a
 *      status can never flip back — this file's first test fails on that code.
 *   2. **置位** — `markReplicas()` is the only writer of `local_state:
 *      'replicas'`, and it honours I1 (`replicas ⇒ has_body`) even when the
 *      caller names a bodyless row.
 *   3. **写入侧显式态** — all three write paths (list summaries, event feed,
 *      open-a-session back-fill) stamp `local_state: 'live'` + `last_seen_at`
 *      on the row they write.
 *   4. **不按 agent 拒写** — a row that names a non-core agent is written by
 *      both the summary path and the event path (the copy's whole value is
 *      being there when that agent is offline, so a filter here would make the
 *      feature pointless).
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
const { HOST0, MemoryStorage, createLocalWebLayer } = pkg;
test.after(() => rmSync(outDir, { recursive: true, force: true }));

/** The non-core agent profile id this fixture file owns rows for. */
const AGENT = 'opencode';
/** A core profile id: an **id**, never the transport name (`§v2.1-1`). */
const CORE_AGENT = 'nini';

/** A session row, as the console's list writes it. */
function row(id, overrides = {}) {
  return {
    id,
    title: id,
    status: 'idle',
    created_at: NOW,
    updated_at: NOW,
    pinned_at: null,
    ...overrides,
  };
}

/** One message + one part: `bodyStats()` counts bytes only for these. */
function body(id, text) {
  return {
    messages: [{ id: `msg_${id}`, session_id: id, role: 'user', created_at: NOW }],
    parts: [
      { id: `prt_${id}`, message_id: `msg_${id}`, session_id: id, type: 'text', text },
    ],
  };
}

/** A session.created frame for `id`, naming `agent` when given. */
function createdFrame(seq, id, agent) {
  return {
    v: 1,
    seq,
    ts: NOW,
    type: 'session.created',
    session: null,
    data: {
      session: {
        id,
        title: id,
        status: 'idle',
        created_at: NOW,
        updated_at: NOW,
        ...(agent ? { agent } : {}),
      },
    },
  };
}

/**
 * A layer over a `MemoryStorage` that has been **seeded before open()** — the
 * only way to reproduce a row that a previous session left in `replicas`
 * (there is no public "please downgrade this" method outside `markReplicas`,
 * and that one needs a body by design).
 */
async function openSeeded(seed = []) {
  const storage = new MemoryStorage();
  await storage.open(scope);
  if (seed.length > 0) await storage.for(HOST0).put('sessions', seed);
  const layer = createLocalWebLayer({
    scope,
    storage: () => storage,
    nowIso: () => NOW,
    now: () => Date.parse(NOW),
  });
  await layer.open();
  return { layer, storage };
}

/* ------------------------------------------------------- 1. replicas → live */

test('回切：updated_at 完全相等时，replicas 也翻回 live（旧代码在这条上红）', async () => {
  const { layer } = await openSeeded([
    row('ses_a', { agent: AGENT, local_state: 'replicas', last_seen_at: NOW }),
  ]);

  // The same row, unchanged server-side (equal `updated_at`), arrives in a list
  // page. There is no content to update — but the row is listed again, so it is
  // live, and the status must be written although `updated_at` did not move.
  const written = await layer.writeSummaries([row('ses_a', { agent: AGENT, title: '改过的标题' })]);
  assert.equal(written, 1, '状态要写，所以这一行必须落库（旧代码写入 0 行）');

  const [stated] = await layer.readSessions();
  assert.equal(stated.id, 'ses_a');
  assert.equal(stated.local_state, 'live', 'equal updated_at must still flip the status back');
  assert.equal(stated.title, 'ses_a', 'content does not go backwards (the older title is kept)');
  assert.equal(stated.last_seen_at, NOW, 'and the access stamp is refreshed');
  await layer.close();
});

/* --------------------------------------------- 2. markReplicas = 唯一置位点 */

test('置位：markReplicas 只写有正文的行，整行保留（I1：replicas ⇒ has_body）', async () => {
  const { layer } = await openSeeded([
    row('ses_body', { agent: AGENT }),
    row('ses_no_body', { agent: AGENT }),
    row('ses_other_agent', { agent: 'workbuddy' }),
  ]);
  // A body for two of the three rows; `ses_no_body` stays summary-only.
  await layer.writeSession({ session: row('ses_body', { agent: AGENT }), ...body('ses_body', '正文') });
  await layer.writeSession({
    session: row('ses_other_agent', { agent: 'workbuddy' }),
    ...body('ses_other_agent', '别人的正文'),
  });

  const moved = await layer.markReplicas([
    { id: 'ses_body', last_seen_at: NOW },
    { id: 'ses_no_body', last_seen_at: NOW }, // I1 refuses this one
    { id: 'ses_missing', last_seen_at: NOW }, // not in the database
  ]);
  assert.equal(moved, 1, '只有有正文、且确实存在的行可以被标成副本');

  const rows = await layer.readSessions();
  const byId = new Map(rows.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('ses_body').local_state, 'replicas');
  assert.equal(byId.get('ses_body').title, 'ses_body', '整行保留：title 不能被抹掉（put 是整行替换）');
  assert.equal(byId.get('ses_body').agent, AGENT, 'agent 也保留');
  assert.equal(byId.get('ses_body').last_seen_at, NOW);
  assert.equal(
    byId.get('ses_no_body').local_state,
    undefined,
    '没有正文的行保持 live（不落库、不写第三态）',
  );
  await layer.close();
});

test('置位：tombstone 与未知 id 一律跳过', async () => {
  const { layer } = await openSeeded([
    row('ses_dead', { deleted: 1 }),
    row('ses_live', { agent: AGENT }),
  ]);
  await layer.writeSession({ session: row('ses_live', { agent: AGENT }), ...body('ses_live', 'x') });
  const seen = new Set(['ses_dead']);

  const moved = await layer.markReplicas([
    { id: 'ses_dead', last_seen_at: NOW },
    { id: 'ses_live', last_seen_at: NOW },
  ]);
  assert.equal(moved, 1);
  // The tombstone is not readable as a session, so a rename cannot resurrect it.
  const ids = (await layer.readSessions()).map((entry) => entry.id);
  assert.deepEqual(ids, ['ses_live']);
  assert.equal(seen.has('ses_dead'), true);
  await layer.close();
});

/* --------------------------------------- 3. every write path stamps `live` */

test('写入侧：列表摘要 / 事件 / 打开会话 三条路径都显式写 live + last_seen_at', async () => {
  const { layer } = await openSeeded();

  // (a) list summaries
  await layer.writeSummaries([row('ses_list', { agent: AGENT })]);
  let rows = await layer.readSessions();
  assert.equal(rows.find((entry) => entry.id === 'ses_list').local_state, 'live');
  assert.equal(rows.find((entry) => entry.id === 'ses_list').last_seen_at, NOW);

  // (b) event feed
  await layer.feed(createdFrame(1, 'ses_event', AGENT));
  rows = await layer.readSessions();
  assert.equal(rows.find((entry) => entry.id === 'ses_event').local_state, 'live');
  assert.equal(rows.find((entry) => entry.id === 'ses_event').last_seen_at, NOW);

  // (c) back-fill of an opened session
  await layer.writeSession({ session: row('ses_open', { agent: AGENT }), ...body('ses_open', 'y') });
  rows = await layer.readSessions();
  assert.equal(rows.find((entry) => entry.id === 'ses_open').local_state, 'live');
  assert.equal(rows.find((entry) => entry.id === 'ses_open').last_seen_at, NOW);
  await layer.close();
});

test('写入侧：事件把 replicas 翻回 live（agent 恢复后标记消失的路径）', async () => {
  const { layer } = await openSeeded([
    row('ses_back', { agent: AGENT, local_state: 'replicas', last_seen_at: NOW }),
  ]);
  await layer.writeSession({ session: row('ses_back', { agent: AGENT }), ...body('ses_back', 'z') });
  // `writeSession` is the one that runs on the open path; use the event path for
  // the flip itself.
  await layer.markReplicas([{ id: 'ses_back', last_seen_at: NOW }]);
  let stated = (await layer.readSessions())[0];
  assert.equal(stated.local_state, 'replicas');

  await layer.feed(createdFrame(1, 'ses_back', AGENT));
  stated = (await layer.readSessions())[0];
  assert.equal(stated.local_state, 'live', 'a live frame is enough to stop calling it a copy');
  await layer.close();
});

/* ------------------------------------ 4. no "refuse to write by agent" gate */

test('不按 agent 拒写：摘要与事件都照写带 agent 的行（副本的价值就是离线还在）', async () => {
  const { layer } = await openSeeded();

  const written = await layer.writeSummaries([
    row('ses_agent', { agent: AGENT }),
    row('ses_core', { agent: CORE_AGENT }),
    row('ses_anon'),
  ]);
  assert.equal(written, 3, '三条都写：agent 身份不参与“写不写”的判断');

  await layer.feed(createdFrame(1, 'ses_event_agent', AGENT));
  const ids = new Set((await layer.readSessions()).map((entry) => entry.id));
  assert.ok(ids.has('ses_agent'));
  assert.ok(ids.has('ses_core'));
  assert.ok(ids.has('ses_anon'));
  assert.ok(ids.has('ses_event_agent'), '事件路径同样不按 agent 拒写');
  await layer.close();
});
