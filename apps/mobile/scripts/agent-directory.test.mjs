#!/usr/bin/env node
/**
 * T840 — the App's half of the single-agent directory contract.
 *
 *   node apps/mobile/scripts/agent-directory.test.mjs
 *
 * Same fixture as the console (`fixtures/agents/single-agent-directory.json`),
 * same numbers. The App has no store harness (the store is a React context with
 * Expo imports), so this pins the two pure halves the store calls:
 *
 *   1. `needsAgentCatalogue(info)` — `agents.multi` **or** `/api/info.runtime ===
 *      "adapter"`. The old gate (`agents.multi` only) is what left a
 *      single-profile daemon's external agent unreachable: the daemon derives
 *      that bit from `/api/info.agents`, and only a router has one.
 *   2. `newSessionAgentChoices` / `newSessionView` — with the catalogue read, the
 *      external row is a real choice; without one (404 / empty / old daemon) the
 *      synthesised 「Nini 主引擎」 row is still the whole selector.
 *
 * Cases match the fixture's `expected` table one for one: `single_external`
 * (1 read, 2 rows) and `builtin_only` (0 reads, 1 synthesised row).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-agent-dir-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/agents/agents.ts'),
    path.join(appRoot, 'src/sessions/new-session.ts'),
    path.join(appRoot, 'src/sessions/engine.ts'),
    path.join(appRoot, 'src/sessions/policy.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { needsAgentCatalogue, parseAgents } = await import(
  pathToFileURL(path.join(outDir, 'agents', 'agents.js')).href
);
const { newSessionAgentChoices, newSessionView } = await import(
  pathToFileURL(path.join(outDir, 'sessions', 'new-session.js')).href
);

const FIXTURE = JSON.parse(
  readFileSync(path.join(repoRoot, 'fixtures/agents/single-agent-directory.json'), 'utf8'),
);
const CASES = FIXTURE.cases;

/** The store's own view of one daemon, built only from the fixture. */
function viewOf(selectedAgent) {
  return newSessionView({
    catalogue: null,
    selectedAgent,
    capabilities: [],
    transport: 'direct',
    connected: true,
    projects: [],
    model: null,
  });
}

test('single external agent: the catalogue is worth one read, both rows are offered', () => {
  const { info, agents, expected } = CASES.single_external;

  // a) the decision the store makes before it touches the wire.
  assert.equal(needsAgentCatalogue(info), expected.needs_catalogue);

  const catalogue = parseAgents(agents);
  const rows = newSessionAgentChoices(catalogue);
  assert.deepEqual(
    rows.map((row) => row.id),
    expected.picker_rows,
    'built-in first, then the external agent',
  );
  assert.equal(rows[0].synthesized, expected.picker_first_synthesized);

  // The sheet opens on the daemon's declared default — the external agent.
  const view = newSessionView({
    catalogue,
    selectedAgent: catalogue.default,
    capabilities: info.capabilities,
    transport: 'direct',
    connected: true,
    projects: [],
    model: info.model,
  });
  assert.equal(view.selectedAgent, expected.new_session_engine);
  assert.equal(view.primarySelected, false, 'the external row owns the model line');
});

test('built-in only: no read, and the selector is one synthesised row', () => {
  const { info, expected } = CASES.builtin_only;

  // b) the cost proof on the App side: the store sends nothing for a catalogue
  // this daemon cannot have.
  assert.equal(needsAgentCatalogue(info), expected.needs_catalogue);

  // Whatever the daemon would answer is never fetched; the client paints its own
  // row, exactly as it does on a pre-T812 daemon.
  const view = viewOf(null);
  assert.deepEqual(
    view.agents.map((row) => row.id),
    expected.picker_rows,
  );
  view.agents.forEach((row) => assert.equal(row.synthesized, expected.picker_first_synthesized));
  assert.equal(view.selectedAgent, expected.new_session_engine);
});

test('a 404 / an empty catalogue still leaves the synthesised Nini row usable', () => {
  // c) both failure shapes land on the same `null` the old gate produced.
  for (const catalogue of [null, { items: [], default: '' }]) {
    const rows = newSessionAgentChoices(catalogue);
    assert.deepEqual(
      rows.map((row) => row.id),
      ['nini'],
    );
    assert.equal(rows[0].synthesized, true);
    const view = newSessionView({
      catalogue,
      selectedAgent: null,
      capabilities: [],
      transport: 'direct',
      connected: true,
      projects: [],
      model: null,
    });
    assert.equal(view.selectedAgent, 'nini');
    assert.equal(view.create.enabled, true, 'the sheet can still create a session');
  }
});

test('the console replays the same fixture numbers (d)', () => {
  // Mirror of `apps/web/scripts/agent-directory.test.mjs`'s last test: one
  // fixture, one set of numbers, two clients.
  assert.deepEqual(CASES.single_external.expected.picker_rows, ['nini', 'opencode']);
  assert.equal(CASES.single_external.expected.catalogue_requests, 1);
  assert.equal(CASES.single_external.expected.total_requests, 4);
  assert.deepEqual(CASES.builtin_only.expected.picker_rows, ['nini']);
  assert.equal(CASES.builtin_only.expected.catalogue_requests, 0);
  assert.equal(CASES.builtin_only.expected.total_requests, 3);
});
