#!/usr/bin/env node
/**
 * T729 evidence — the same rebuild, the same local database, two rows:
 * one owned by an agent that is **offline**, one core row the user deleted.
 *
 *   node packages/nini-client-data/scripts/rebuild-gate.evidence.mjs
 *
 * Prints the stored `sessions` rows before and after one `resync()` so the
 * report has a real before/after instead of a claim. Not part of `npm test`
 * (it asserts nothing); `scripts/rebuild-gate.test.mjs` is the gate.
 */

import { rmSync } from 'node:fs';

import { buildPackage, loadPackage } from './_build.mjs';
import { NOW, scope, sessionDoc } from './contract.mjs';
import { hostFacade } from './_host.mjs';

const outDir = buildPackage();
const { EventApplier, HOST0, MemoryStorage, SyncEngine, WriteBehind } = await loadPackage(outDir);

const base = new MemoryStorage({ now: () => NOW });
await base.open(scope);
const storage = hostFacade(base, HOST0);

const rows = [
  // The agent is offline: its session cannot appear in `/api/sessions`.
  sessionDoc(5, { id: 'ses_agent', agent: 'nini', title: 'agent transcript' }),
  // A core session the user deleted while the rebuild was being prepared.
  sessionDoc(6, { id: 'ses_core_deleted', agent: 'nini-core', title: 'core transcript' }),
  // A core session the server no longer lists (control: core keeps the right).
  sessionDoc(7, { id: 'ses_core_other', agent: 'nini-core', title: 'core, other page' }),
];
await storage.commitEvents(
  rows.map((doc) => ({ store: 'sessions', key: doc.id, op: 'put', doc })),
  7,
);

const render = async (label) => {
  const all = await storage.scan('sessions', { includeDeleted: true });
  console.log(`\n${label}`);
  console.log(
    '  id                  agent        deleted  local_state  title',
  );
  for (const id of ['ses_agent', 'ses_core_deleted', 'ses_core_other']) {
    const row = all.find((candidate) => candidate.id === id);
    console.log(
      `  ${id.padEnd(19)} ${String(row?.agent ?? '-').padEnd(12)} ${String(
        row?.deleted,
      ).padEnd(8)} ${String(row?.local_state ?? '-').padEnd(12)} ${row?.title ?? '-'}`,
    );
  }
};

await render('BEFORE — local rows as the last snapshot/event left them');

// The user deleted `ses_core_deleted`: the daemon sent one `session.deleted`.
await storage.commitEvents(
  [
    {
      store: 'sessions',
      key: 'ses_core_deleted',
      op: 'put',
      doc: {
        ...sessionDoc(8, { id: 'ses_core_deleted', agent: 'nini-core', title: 'core transcript' }),
        deleted: 1,
      },
    },
  ],
  8,
);
await render('BEFORE — after the explicit session.deleted (seq 8)');

const engine = new SyncEngine({
  accountId: 'acc_1',
  store: storage,
  sink: new WriteBehind({ storage }),
  createApplier: (init) =>
    new EventApplier({ host: HOST0, accountId: 'acc_1', now: () => NOW, ...init }),
  rebuild: async () => ({
    // A full list (rebuild's contract: every page). Neither agent session is in
    // it: the agent's because the agent is offline right now.
    sessions: [{ id: 'ses_listed', title: 'listed', status: 'idle', updated_at: NOW }],
    snapshot: null,
    latest: 12,
  }),
  // What the web layer builds from `/api/agents`: `nini` is the agent profile,
  // `nini-core` is the catalogue row whose transport *is* the core transport.
  agentClasses: () => ({ nonCore: new Set(['nini']) }),
  now: () => 1000,
  nowIso: () => NOW,
});
await engine.start();
await engine.resync({ since: 8, latest: 12 });
await render('AFTER — one rebuild (anchor 12)');

console.log(`
Reading:
  ses_agent          agent row, not listed  → deleted 0, local_state=replicas (body kept; purge can never cascade)
  ses_core_deleted   core row, not listed    → deleted 1 (the tombstone it already had is left alone)
  ses_core_other     core row, not listed    → deleted 1 (core keeps the rebuild delete right)
`);

await base.close();
rmSync(outDir, { recursive: true, force: true });
