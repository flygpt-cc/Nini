#!/usr/bin/env node
/**
 * T826 — where a freshly paired phone lands, no device, no store.
 *
 *   node apps/mobile/scripts/pairing-landing.test.mjs
 *
 * The card's sentence, asserted line by line:
 *
 *   1. **A guest opens the most recently active root session** — the echo
 *      area's seeded 「访客区」 row, or whatever the host added there.
 *   2. **An empty area is an empty state, never a created session.** The plan
 *      says `empty`; nothing in this module can create anything.
 *   3. **A subagent is never a landing target** (contract §33: it is folded
 *      into its parent and has no address of its own).
 *   4. **`wait` instead of a lie** — before the first page lands, the answer is
 *      "not yet", not 「主机还没给你开会话区」.
 *   5. **The host is untouched** — a host keeps today's session list.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(appRoot, '.tmp-pairing-landing-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/landing.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src/pairings'),
    '--module',
    'commonjs',
    '--target',
    'es2022',
    '--moduleResolution',
    'node10',
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const landing = await import(pathToFileURL(path.join(outDir, 'landing.js')).href);

/** The shape `build_session` puts on the wire for an echo row: project masked. */
const echoRow = (id, updatedAt, extra = {}) => ({
  id,
  title: '访客区',
  updated_at: updatedAt,
  engine: 'echo',
  agent: null,
  model: null,
  project_id: null,
  ...extra,
});

// ------------------------------------------------------------- picking a row
test('the newest root session wins', () => {
  const rows = [
    echoRow('ses_old', '2026-12-11T10:00:00Z'),
    echoRow('ses_new', '2026-12-13T09:00:00Z'),
    echoRow('ses_mid', '2026-12-12T09:00:00Z'),
  ];
  assert.equal(landing.pickLandingSession(rows), 'ses_new');
});

test('a subagent row is never a landing target, however new it is', () => {
  const rows = [
    echoRow('ses_parent', '2026-12-12T09:00:00Z'),
    echoRow('ses_child', '2026-12-13T23:59:00Z', { kind: 'subagent', parent_id: 'ses_parent' }),
    echoRow('ses_child2', '2026-12-13T23:59:00Z', { parent_id: 'ses_parent' }),
  ];
  assert.equal(landing.pickLandingSession(rows), 'ses_parent');
  assert.equal(landing.isRootSession({ id: 'x', kind: 'subagent' }), false);
  assert.equal(landing.isRootSession({ id: 'x', parent_id: 'p' }), false);
  assert.equal(landing.isRootSession({ id: 'x' }), true, 'a row with no flags is a root');
  assert.equal(landing.isRootSession({ id: 'x', kind: 'root' }), true);
});

test('an unreadable updated_at sorts last instead of winning by NaN', () => {
  const rows = [
    echoRow('ses_bad', 'not-a-date'),
    echoRow('ses_good', '2026-12-01T00:00:00Z'),
  ];
  assert.equal(landing.pickLandingSession(rows), 'ses_good');
});

test('no rows at all is null, not a crash', () => {
  assert.equal(landing.pickLandingSession([]), null);
  assert.equal(landing.pickLandingSession(null), null);
  assert.equal(landing.pickLandingSession(undefined), null);
  assert.equal(landing.pickLandingSession([{ updated_at: '2026-12-13T00:00:00Z' }]), null, 'no id');
});

// ------------------------------------------------------------------- the plan
test('a guest with a session opens it', () => {
  const plan = landing.landingPlan({
    rows: [echoRow('ses_area', '2026-12-13T09:00:00Z')],
    actorRole: 'member',
    hydrated: true,
  });
  assert.deepEqual(plan, { kind: 'open', sessionId: 'ses_area' });
});

test('an elevated guest (admin) lands the same way as a member', () => {
  const plan = landing.landingPlan({
    rows: [echoRow('ses_area', '2026-12-13T09:00:00Z')],
    actorRole: 'admin',
    hydrated: true,
  });
  assert.equal(plan.kind, 'open');
});

test('an empty visitor area is an empty state — never a created session', () => {
  const plan = landing.landingPlan({ rows: [], actorRole: 'member', hydrated: true });
  assert.deepEqual(plan, { kind: 'empty' });
  assert.equal(landing.VISITOR_AREA_EMPTY.titleKey, 'mobile.visitor.empty.title');
  assert.equal(landing.VISITOR_AREA_EMPTY.bodyKey, 'mobile.visitor.empty.body');
});

test('before the first page lands the answer is wait, not empty', () => {
  const plan = landing.landingPlan({ rows: [], actorRole: 'member', hydrated: false });
  assert.deepEqual(plan, { kind: 'wait' });
  const unknownRole = landing.landingPlan({ rows: [], actorRole: null, hydrated: true });
  assert.deepEqual(unknownRole, { kind: 'wait' }, 'role not known yet');
});

test('a host keeps the normal session list', () => {
  const plan = landing.landingPlan({
    rows: [echoRow('ses_area', '2026-12-13T09:00:00Z')],
    actorRole: 'host',
    hydrated: true,
  });
  assert.deepEqual(plan, { kind: 'host' });
});

test('an unrecognised role string is treated as a guest, never as host', () => {
  assert.equal(landing.pairingRole('owner'), 'guest');
  assert.equal(landing.pairingRole(''), null);
  assert.equal(landing.pairingRole(undefined), null);
  assert.equal(landing.pairingRole('HOST'), 'guest', 'exact match only, no fuzzy promotion');
  assert.equal(landing.pairingRole('host'), 'host');
});

test('T1304: a host-level paired guest (effective.source === host) is the host, not a guest', () => {
  // nini pair --host keeps actor_role=admin (so management UI stays hidden) but
  // /api/info.effective.source is "host". The phone must not run T826 landing.
  assert.equal(landing.pairingRole('admin', 'host'), 'host');
  const plan = landing.landingPlan({
    rows: [echoRow('ses_area', '2026-12-13T09:00:00Z')],
    actorRole: 'admin',
    effectiveSource: 'host',
    hydrated: true,
  });
  assert.deepEqual(plan, { kind: 'host' });
  // Any non-host source (or a missing one) keeps the existing guest behaviour.
  assert.equal(landing.pairingRole('admin', 'code'), 'guest');
  assert.equal(landing.pairingRole('admin', 'default'), 'guest');
  assert.equal(landing.pairingRole('admin', null), 'guest');
  assert.deepEqual(
    landing.landingPlan({
      rows: [echoRow('ses_area', '2026-12-13T09:00:00Z')],
      actorRole: 'admin',
      effectiveSource: 'code',
      hydrated: true,
    }),
    { kind: 'open', sessionId: 'ses_area' },
  );
  // Exact match only: no fuzzy promotion, and the role fallback still applies.
  assert.equal(landing.pairingRole('admin', 'HOST'), 'guest');
  assert.equal(landing.pairingRole(null, 'host'), 'host');
});

test('T1304: App.tsx passes effective.source into landingPlan', () => {
  const app = readFileSync(path.join(appRoot, 'App.tsx'), 'utf8');
  assert.match(app, /const plan = landingPlan\(\{/);
  assert.match(app, /effectiveSource: effective\?\.source \?\? null/);
});
