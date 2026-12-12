#!/usr/bin/env node
/**
 * T729 / C5 — **rebuild has no delete authority over agent rows**
 * (ADR `20261212-t694-agent-sessions-local-db-adr.md` §9.3 + §v2.1-1).
 *
 *   node packages/nini-client-data/scripts/rebuild-gate.test.mjs
 *
 * The bug this gate closes: `#rebuildMutations` reads "a local session the
 * server list does not contain" as deleted. An agent that is **offline** does
 * not list its sessions, so the very first rebuild would tombstone every one of
 * them — and `retention.purgeDeletedRows` cascades the tombstone into
 * `messages`/`parts`, i.e. the transcript is physically gone seven days later.
 *
 * What is pinned here, one test per rule:
 *
 *   1. an agent row (directory id in `nonCore`) missing from the list is
 *      **never** written as `{deleted: 1}` — it is downgraded to
 *      `local_state: 'replicas'` and keeps its body;
 *   2. a **core** row (`agent` = the catalogue's core profile id — an id, *not*
 *      the transport name) missing from the list is still tombstoned. This is
 *      the reverse case: an implementation that protects every row with an
 *      `agent` field is caught here;
 *   3. **no directory ⇒ no rebuild**: without `agentClasses` the rebuild throws
 *      before any state moves, and not one `deleted: 1` mutation is produced;
 *   4. a row whose agent id the catalogue reports with `transport: null` (an
 *      older daemon) lands in `nonCore` — i.e. it is protected;
 *   5. §9.3 precedence: a live frame beats an explicit `session.deleted` beats
 *      the rebuild inference — after a rebuild *and* after an explicit
 *      tombstone, a later live frame brings the row back to `deleted: 0`.
 *
 * Plus the source-grep half of §9.3's gate: `#rebuildMutations` still contains
 * the predicate (before the tombstone line), and none of the four files the ADR
 * names may use the transport name as an id literal.
 */

import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope, sessionDoc } from './contract.mjs';
import { hostFacade } from './_host.mjs';
import { installWatchdog } from './_watchdog.mjs';

installWatchdog();

const outDir = buildPackage();
const { EventApplier, HOST0, MemoryStorage, SyncEngine, WriteBehind, isNonCoreAgentRow } =
  await loadPackage(outDir);
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const now = () => NOW;

/**
 * The fixture directory. Both are **profile ids**, and the point is that the
 * predicate never looks at their spelling:
 *
 *   - `nini`      → the agent we treat as a non-core agent here (protected);
 *   - `nini-core` → the catalogue row whose transport *is* the core transport.
 */
const AGENT_ROW_AGENT = 'nini';
const CORE_ROW_AGENT = 'nini-core';
const classes = () => ({ nonCore: new Set([AGENT_ROW_AGENT]) });

async function openStorage() {
  const base = new MemoryStorage({ now });
  await base.open(scope);
  return hostFacade(base, HOST0);
}

/** A `WriteSink` that records every mutation before handing it to `WriteBehind`. */
function recordingSink(storage) {
  const writeBehind = new WriteBehind({ storage });
  const enqueued = [];
  return {
    enqueued,
    writeBehind,
    sink: {
      enqueue: (mutations, seq) => {
        enqueued.push(...mutations);
        writeBehind.enqueue(mutations, seq);
      },
      enqueueLocal: (mutations) => {
        enqueued.push(...mutations);
        writeBehind.enqueueLocal(mutations);
      },
      advance: (seq) => writeBehind.advance(seq),
      flushNow: () => writeBehind.flushNow(),
    },
  };
}

/**
 * `agentClasses: 'omit'` builds the engine **without** the option at all, which
 * is what a caller that forgot to wire the directory looks like.
 */
async function makeEngine({ storage, rebuild, agentClasses = 'default' }) {
  const { enqueued, sink, writeBehind } = recordingSink(storage);
  const engine = new SyncEngine({
    accountId: 'acc_1',
    store: storage,
    sink,
    createApplier: (init) =>
      new EventApplier({ host: HOST0, accountId: 'acc_1', now, ...init }),
    rebuild: async () => rebuild ?? { sessions: [], snapshot: null, latest: 12 },
    now: () => 1000,
    nowIso: () => NOW,
    ...(agentClasses === 'omit'
      ? {}
      : { agentClasses: agentClasses === 'default' ? classes : agentClasses }),
  });
  await engine.start();
  return { engine, enqueued, writeBehind };
}

const sessionRow = (id, overrides = {}) => ({
  id,
  title: `title-${id}`,
  status: 'idle',
  updated_at: NOW,
  ...overrides,
});

const tombstones = (enqueued) =>
  enqueued.filter(
    (mutation) => mutation.store === 'sessions' && mutation.doc?.deleted === 1,
  );

/* --------------------------------------------------- 1. agent row is safe */

test('an agent row missing from the list is downgraded to replicas, never tombstoned', async () => {
  const storage = await openStorage();
  await storage.commitEvents(
    [
      {
        store: 'sessions',
        key: 'ses_agent',
        op: 'put',
        doc: sessionDoc(5, {
          id: 'ses_agent',
          agent: AGENT_ROW_AGENT,
          title: 'agent transcript',
        }),
      },
      {
        // Explicitly deleted by the user *before* the agent went offline: the
        // rebuild inference must not resurrect it, nor dress it as a copy.
        store: 'sessions',
        key: 'ses_agent_deleted',
        op: 'put',
        doc: { ...sessionDoc(4, { id: 'ses_agent_deleted', agent: AGENT_ROW_AGENT }), deleted: 1 },
      },
    ],
    5,
  );
  const { engine, enqueued } = await makeEngine({ storage });

  // The agent is offline: its session is not in the server's list.
  await engine.resync({ since: 5, latest: 12 });

  assert.deepEqual(tombstones(enqueued), [], 'not one {deleted: 1} for an agent row');
  const rows = await storage.scan('sessions', { includeDeleted: true });
  const agent = rows.find((row) => row.id === 'ses_agent');
  assert.equal(rows.length, 2, 'both rows are still there');
  assert.equal(agent.deleted, 0, 'deleted stays 0');
  assert.equal(agent.local_state, 'replicas', 'it is marked as a local-only copy');
  assert.equal(agent.agent, AGENT_ROW_AGENT, 'the agent stamp survives the downgrade');
  assert.equal(agent.title, 'agent transcript', 'and so does the rest of the row');
  // §9.3: explicit delete > rebuild inference — the inference leaves it alone.
  const deleted = rows.find((row) => row.id === 'ses_agent_deleted');
  assert.equal(deleted.deleted, 1, 'a user-deleted agent session stays deleted');
  assert.equal(deleted.local_state, undefined, 'and is not dressed up as a replicas copy');
});

/* ------------------------------------------------------ 2. core row is not */

test('a core row missing from the list is still tombstoned (reverse case)', async () => {
  const storage = await openStorage();
  await storage.commitEvents(
    [
      {
        store: 'sessions',
        key: 'ses_core',
        op: 'put',
        doc: sessionDoc(5, { id: 'ses_core', agent: CORE_ROW_AGENT }),
      },
    ],
    5,
  );
  const { engine, enqueued } = await makeEngine({ storage });

  await engine.resync({ since: 5, latest: 12 });

  assert.equal(tombstones(enqueued).length, 1, 'a core row keeps the rebuild delete right');
  const rows = await storage.scan('sessions', { includeDeleted: true });
  assert.equal(rows.find((row) => row.id === 'ses_core').deleted, 1);
});

/* ------------------------------------------------ 3. no directory, no rebuild */

test('without an agent catalogue the rebuild is refused and writes nothing', async () => {
  const storage = await openStorage();
  await storage.commitEvents(
    [
      {
        store: 'sessions',
        key: 'ses_agent',
        op: 'put',
        doc: sessionDoc(5, { id: 'ses_agent', agent: AGENT_ROW_AGENT }),
      },
    ],
    5,
  );
  const { engine, enqueued } = await makeEngine({ storage, agentClasses: 'omit' });

  await assert.rejects(
    () => engine.resync({ since: 5, latest: 12 }),
    /refusing to rebuild without an agent catalogue/,
  );

  assert.deepEqual(enqueued, [], 'a refused rebuild enqueues nothing at all');
  assert.deepEqual(tombstones(enqueued), [], 'and certainly no tombstone');
  // Refused *before* `startRebuild()`: the applier is not left paused, the
  // epoch did not move, and the cursor is where it was.
  assert.equal(engine.mode, 'live');
  assert.equal(engine.applier.cursor.rebuild_epoch, 0);
  assert.equal(engine.applier.cursor.applied_seq, 5);
  const rows = await storage.scan('sessions', { includeDeleted: true });
  assert.equal(rows.find((row) => row.id === 'ses_agent').deleted, 0);
  assert.match(engine.stats.last_error ?? '', /refusing to rebuild/);
});

/* ------------------------------------------- 4. transport: null is non-core */

test('an agent whose catalogue row has transport: null is protected as non-core', async () => {
  // `toAgentClasses` (apps/web/src/lib/agentClasses.ts) puts every id whose
  // transport is not the core transport — **including `null`** — into
  // `nonCore`. This is the map it returns for `[{ id: 'nini', transport: null }]`.
  const unknownTransport = { nonCore: new Set([AGENT_ROW_AGENT]) };
  const storage = await openStorage();
  await storage.commitEvents(
    [
      {
        store: 'sessions',
        key: 'ses_agent',
        op: 'put',
        doc: sessionDoc(5, { id: 'ses_agent', agent: AGENT_ROW_AGENT }),
      },
    ],
    5,
  );
  const { engine, enqueued } = await makeEngine({ storage, agentClasses: () => unknownTransport });

  await engine.resync({ since: 5, latest: 12 });

  assert.deepEqual(tombstones(enqueued), [], 'unknown transport ⇒ miss a purge, never lose a body');
  const rows = await storage.scan('sessions', { includeDeleted: true });
  assert.equal(rows.find((row) => row.id === 'ses_agent').deleted, 0);

  // The predicate itself (ADR §v2.1-1 acceptance 1-3): an id is only protected
  // when the directory names it; an unknown directory answers `false` and it is
  // the engine that refuses to run at all.
  assert.equal(isNonCoreAgentRow({ agent: AGENT_ROW_AGENT }, unknownTransport), true);
  assert.equal(isNonCoreAgentRow({ agent: CORE_ROW_AGENT }, unknownTransport), false);
  assert.equal(isNonCoreAgentRow({ agent: AGENT_ROW_AGENT }, null), false);
  assert.equal(isNonCoreAgentRow({ agent: '   ' }, unknownTransport), false);
  assert.equal(isNonCoreAgentRow({}, unknownTransport), false);
});

/* ------------------------------------------------------- 5. §9.3 precedence */

test('a later live frame wins: rebuild→replicas and session.deleted both end at deleted 0', async () => {
  /* (a) rebuild wrote `replicas` — a live frame after it still reads live. */
  const storage = await openStorage();
  await storage.commitEvents(
    [
      {
        store: 'sessions',
        key: 'ses_agent',
        op: 'put',
        doc: sessionDoc(5, { id: 'ses_agent', agent: AGENT_ROW_AGENT }),
      },
      {
        store: 'sessions',
        key: 'ses_gone',
        op: 'put',
        doc: sessionDoc(5, { id: 'ses_gone', agent: AGENT_ROW_AGENT }),
      },
    ],
    5,
  );
  const { engine, writeBehind } = await makeEngine({ storage });
  await engine.resync({ since: 5, latest: 12 });
  assert.equal(
    (await storage.scan('sessions', { includeDeleted: true })).find((r) => r.id === 'ses_gone')
      .deleted,
    0,
  );

  // §9.3: "live frame (higher server_seq) > explicit session.deleted > rebuild".
  await engine.feed({
    v: 1,
    seq: 13,
    ts: NOW,
    type: 'session.updated',
    session: 'ses_agent',
    data: { session: sessionRow('ses_agent', { agent: AGENT_ROW_AGENT, title: 'back online' }) },
  });
  await writeBehind.flushNow();
  const live = (await storage.scan('sessions', { includeDeleted: true })).find(
    (row) => row.id === 'ses_agent',
  );
  assert.equal(live.deleted, 0, 'a live frame never resurrects from a tombstone by accident…');
  assert.equal(live.title, 'back online', '…it simply wins');

  /* (b) an explicit delete, then the agent replays the session: it comes back. */
  await engine.feed({
    v: 1,
    seq: 14,
    ts: NOW,
    type: 'session.deleted',
    session: 'ses_agent',
    data: { session_id: 'ses_agent' },
  });
  await writeBehind.flushNow();
  const explicitlyDeleted = (await storage.scan('sessions', { includeDeleted: true })).find(
    (r) => r.id === 'ses_agent',
  );
  assert.equal(explicitlyDeleted.deleted, 1, 'the explicit delete is a tombstone');
  assert.equal(
    explicitlyDeleted.local_state,
    undefined,
    'and the replicas mark is gone — the delete must not be re-read as a protected copy',
  );

  await engine.feed({
    v: 1,
    seq: 15,
    ts: NOW,
    type: 'session.updated',
    session: 'ses_agent',
    data: { session: sessionRow('ses_agent', { agent: AGENT_ROW_AGENT, title: 'replayed' }) },
  });
  await writeBehind.flushNow();
  assert.equal(
    (await storage.scan('sessions', { includeDeleted: true })).find((r) => r.id === 'ses_agent')
      .deleted,
    0,
    'and a higher live seq brings it back — a rebuild tombstone could never be undone like this',
  );
});

/* ------------------------------------------------------------ source-grep */

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');
const read = (relative) => readFileSync(path.join(srcDir, relative), 'utf8');

test('source-grep: #rebuildMutations keeps the predicate, and no file uses the transport name as an id', () => {
  const engineSource = read('application/sync-engine.ts');
  const start = engineSource.indexOf('async #rebuildMutations');
  assert.ok(start > 0, '#rebuildMutations must still exist');
  const body = engineSource.slice(start, engineSource.indexOf('\n  #doc(', start));
  const guard = body.indexOf('isNonCoreAgentRow(');
  const tombstone = body.indexOf('deleted: 1');
  assert.ok(guard > 0, 'the rebuild sweep must consult the agent directory');
  assert.ok(tombstone > 0, 'core rows are still tombstoned');
  assert.ok(guard < tombstone, 'the predicate must come before the tombstone line');

  // The transport name is a transport, not a profile id: a literal here would
  // silently protect every core session (ADR §v2.1-1, "禁止事项").
  for (const file of [
    'application/sync-engine.ts',
    'application/event-apply.ts',
    'domain/agent-class.ts',
    'composition/local-web.ts',
  ]) {
    assert.equal(
      /['"`]core['"`]/.test(read(file)),
      false,
      `${file} must not compare against the transport name as a literal`,
    );
  }
});
