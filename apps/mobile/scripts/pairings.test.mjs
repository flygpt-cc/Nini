#!/usr/bin/env node
/**
 * Relay address book (pure, no device, no Jest).
 *
 *   node apps/mobile/scripts/pairings.test.mjs
 *
 * These are the rules that broke in the field, so they are pinned here:
 *
 *   1. identity is `machineId + relayUrl`; two machines behind one relay are
 *      two rows and never overwrite each other;
 *   2. the same machine paired again updates token + timestamps in place;
 *   3. a rename only changes the display name — the key never moves;
 *   4. records without a real `machineId` (the old relay-domain keys) are
 *      discarded, not migrated;
 *   5. expiry is local (token TTL = 7 days), deletion, sorting and masking;
 *   6. every new copy key exists in zh and en, and en contains no CJK.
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-pairings-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/pairings/store.ts'),
    // T953 — the typed-code + address-book decisions, compiled by the same pass
    // (it imports nothing, so no extra resolution flags are needed).
    path.join(appRoot, 'src/pairings/manual-entry.ts'),
    // T971/T972 — connection credential cleanup + boot dial planning.
    path.join(appRoot, 'src/pairings/credentials.ts'),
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

const {
  createPairingStore,
  isPairingExpired,
  isPairingRevoked,
  maskClientToken,
  pairingKey,
  pairingIdFor,
  parsePairings,
  removeRevokedPairings,
  revokePairing,
  relayKey,
  serializePairings,
  sortPairings,
  upsertPairing,
  NEVER_EXPIRES,
} = await import(pathToFileURL(path.join(outDir, 'pairings', 'store.js')).href);
const manual = await import(pathToFileURL(path.join(outDir, 'pairings', 'manual-entry.js')).href);
const credentials = await import(
  pathToFileURL(path.join(outDir, 'pairings', 'credentials.js')).href
);
const { MESSAGES, setLang, t } = await import(
  pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href
);

const BASE = Date.UTC(2026, 11, 3, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Deterministic store over an in-memory pair of strings. */
function harness(seed = {}) {
  let raw = seed.raw ?? null;
  let active = seed.active ?? null;
  let clock = seed.clock ?? BASE;
  const ids = seed.ids ?? ['0000a001', '0000a002', '0000a003', '0000a004', '0000a005'];
  const store = createPairingStore({
    readPairings: async () => raw,
    readActive: async () => active,
    writePairings: (value) => {
      raw = value;
    },
    writeActive: (value) => {
      active = value;
    },
    now: () => iso(clock),
    newId: () => `pair_${ids.shift() ?? 'ffffffff'}`,
  });
  return {
    store,
    hydrate: () => store.hydrate(),
    // Default code so most tests do not repeat it; a test may override it.
    remember: (input) => store.remember({ code: 'H0B4H3B17Z', ...input }),
    touch: (input) => store.touch(input),
    setClock: (ms) => {
      clock = ms;
    },
    now: () => iso(clock),
    get raw() {
      return raw;
    },
    get active() {
      return active;
    },
  };
}

const A = 'mac-mini-home-ab12cd';
const B = 'macbook-air-5-bevv44';

function pairA(h, overrides = {}) {
  return h.remember({
    machineId: A,
    machine: A,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-aaaa-1111',
    ...overrides,
  });
}

/* ------------------------------------------------------------- seed / shape */

test('pairing ids are stable pair_ + 8 hex from relay + machineId (desktop rule)', () => {
  const id = pairingIdFor('wss://relay.flygpt.cc', A);
  assert.match(id, /^pair_[0-9a-f]{8}$/);
  // Fixed vector: the desktop shell's 64-bit FNV-1a low half.
  assert.equal(id, 'pair_04281f98');
  // Same pair on another device/restart → same id (future sync can merge).
  assert.equal(id, pairingIdFor(' wss://relay.flygpt.cc ', A));
  // Different machine or different relay → different id.
  assert.notEqual(id, pairingIdFor('wss://relay.flygpt.cc', B));
  assert.notEqual(id, pairingIdFor('wss://relay.selfhosted.example', A));
});

test('hydrate with nothing seeds an empty address book (no record until pairing)', async () => {
  const h = harness();
  await h.hydrate();
  assert.deepEqual(h.store.getState().pairings, []);
  assert.equal(h.store.getState().activeId, '');
  assert.equal(h.raw, '[]');
});

test('one successful pairing records a machine, token, no expiry and active id', async () => {
  const h = harness();
  await h.hydrate();
  const result = pairA(h);
  assert.equal(result.ok, true);
  const pairing = result.pairing;
  assert.match(pairing.id, /^pair_[0-9a-f]{8}$/);
  assert.equal(pairing.machineId, A);
  assert.equal(pairing.machine, A, 'display name defaults to the machine id');
  assert.equal(pairing.clientToken, 'token-aaaa-1111');
  assert.equal(pairing.code, 'H0B4H3B17Z', 'the §17 E2E code is kept with the token');
  assert.equal(pairing.pairedAt, h.now());
  assert.equal(pairing.expiresAt, NEVER_EXPIRES);
  assert.equal(h.store.getState().activeId, pairing.id);
  assert.equal(h.active, pairing.id);
});

/* ----------------------------------------------- identity: machines vs relay */

test('two different machines behind the SAME relay are two rows', async () => {
  const h = harness();
  await h.hydrate();
  h.setClock(BASE + MINUTE);
  pairA(h);
  h.setClock(BASE + 2 * MINUTE);
  h.remember({
    machineId: B,
    machine: B,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-bbbb-2222',
  });

  const { pairings } = h.store.getState();
  assert.equal(pairings.length, 2, 'same relay must not merge distinct machines');
  const byId = Object.fromEntries(pairings.map((item) => [item.machineId, item]));
  assert.equal(byId[A].clientToken, 'token-aaaa-1111');
  assert.equal(byId[B].clientToken, 'token-bbbb-2222');
  // Newest used first.
  assert.deepEqual(
    pairings.map((item) => item.machineId),
    [B, A],
  );
});

test('the same machine paired again updates its row (token + times), never duplicates', async () => {
  const h = harness();
  await h.hydrate();
  h.setClock(BASE + MINUTE);
  const first = pairA(h).pairing;
  h.setClock(BASE + 3 * DAY);
  const again = pairA(h, { clientToken: 'token-aaaa-9999' }).pairing;

  const { pairings } = h.store.getState();
  assert.equal(pairings.length, 1);
  assert.equal(again.id, first.id, 'same id: upsert, not insert');
  assert.equal(again.clientToken, 'token-aaaa-9999');
  assert.equal(again.pairedAt, first.pairedAt, 'first pairing instant is kept');
  assert.equal(again.lastUsedAt, iso(BASE + 3 * DAY));
  assert.equal(again.expiresAt, NEVER_EXPIRES);
  assert.equal(again.machine, first.machine);
});

test('the same machine on a different relay is a separate row', async () => {
  const h = harness();
  await h.hydrate();
  pairA(h);
  h.remember({
    machineId: A,
    relayUrl: 'wss://relay.selfhosted.example',
    clientToken: 'token-selfhost',
  });
  assert.equal(h.store.getState().pairings.length, 2);
});

test('a missing machineId is refused — the relay domain is never a key', async () => {
  const h = harness();
  await h.hydrate();
  const before = h.raw;
  const result = h.remember({
    machineId: '',
    machine: 'relay.flygpt.cc',
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'missing-machine-id');
  assert.equal(h.raw, before, 'nothing is written without a real machine id');
});

test('a missing client token is refused', async () => {
  const h = harness();
  await h.hydrate();
  const result = h.remember({
    machineId: A,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: '   ',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'missing-token');
});

test('an explicit pairingId never lets another machine overwrite a row', async () => {
  const h = harness();
  await h.hydrate();
  const a = pairA(h).pairing;
  h.setClock(BASE + MINUTE);
  const b = h.remember({
    machineId: B,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-b',
  }).pairing;

  // A code for machine A arrives while the UI thinks it is updating B.
  h.setClock(BASE + 2 * MINUTE);
  h.remember({
    pairingId: b.id,
    machineId: A,
    machine: A,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-a-new',
  });
  const { pairings } = h.store.getState();
  assert.equal(pairings.length, 2);
  const byId = Object.fromEntries(pairings.map((item) => [item.machineId, item]));
  assert.equal(byId[A].id, a.id, 'A updates its own row');
  assert.equal(byId[A].clientToken, 'token-a-new');
  assert.equal(byId[B].id, b.id, 'B is untouched');
  assert.equal(byId[B].clientToken, 'token-b');
});

test('touch with a mismatched pairingId follows the machine, not the id', async () => {
  const h = harness();
  await h.hydrate();
  const a = pairA(h).pairing;
  h.setClock(BASE + MINUTE);
  const b = h.remember({
    machineId: B,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-b',
  }).pairing;

  h.setClock(BASE + 2 * MINUTE);
  h.touch({ pairingId: b.id, machineId: A, relayUrl: 'wss://relay.flygpt.cc' });
  const byId = Object.fromEntries(
    h.store.getState().pairings.map((item) => [item.machineId, item]),
  );
  assert.equal(byId[A].lastUsedAt, iso(BASE + 2 * MINUTE));
  assert.equal(byId[B].lastUsedAt, iso(BASE + MINUTE));
  assert.equal(h.store.getState().activeId, a.id);
});

/* ---------------------------------------------------------------- rename */

test('rename changes only the display name; the identity key stays put', async () => {
  const h = harness();
  await h.hydrate();
  const first = pairA(h).pairing;
  const keyBefore = pairingKey(first);

  h.store.rename(first.id, '皮皮虾 Mac mini');
  const renamed = h.store.getState().pairings[0];
  assert.equal(renamed.machine, '皮皮虾 Mac mini');
  assert.equal(renamed.machineId, A);
  assert.equal(pairingKey(renamed), keyBefore);

  // A later pairing must not resurrect the machine id as the display name.
  h.setClock(BASE + DAY);
  pairA(h, { clientToken: 'token-aaaa-2222', machine: A });
  assert.equal(h.store.getState().pairings.length, 1);
  assert.equal(h.store.getState().pairings[0].machine, '皮皮虾 Mac mini');
});

test('an empty rename falls back to the machine id', async () => {
  const h = harness();
  await h.hydrate();
  const first = pairA(h).pairing;
  h.store.rename(first.id, 'custom');
  h.store.rename(first.id, '   ');
  assert.equal(h.store.getState().pairings[0].machine, A);
});

/* -------------------------------------------------------- touch / sorting */

test('touch refreshes lastUsedAt only and reorders by last use', async () => {
  const h = harness();
  await h.hydrate();
  h.setClock(BASE);
  const first = pairA(h).pairing;
  h.setClock(BASE + MINUTE);
  h.remember({
    machineId: B,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-b',
  });
  assert.deepEqual(
    h.store.getState().pairings.map((item) => item.machineId),
    [B, A],
  );

  h.setClock(BASE + 2 * MINUTE);
  h.touch({ machineId: A, relayUrl: 'wss://relay.flygpt.cc' });
  const { pairings, activeId } = h.store.getState();
  assert.deepEqual(
    pairings.map((item) => item.machineId),
    [A, B],
  );
  assert.equal(pairings[0].lastUsedAt, iso(BASE + 2 * MINUTE));
  assert.equal(pairings[0].clientToken, first.clientToken, 'touch never changes the token');
  assert.equal(activeId, first.id, 'touching makes it the last used row');
});

test('touch on an unknown machine writes nothing new', async () => {
  const h = harness();
  await h.hydrate();
  pairA(h);
  const before = h.raw;
  const count = h.store.getState().pairings.length;
  h.touch({ machineId: 'never-paired', relayUrl: 'wss://relay.flygpt.cc' });
  assert.equal(h.store.getState().pairings.length, count);
  assert.equal(h.raw, before, 'no write for an unknown machine');
});

test('sort is lastUsedAt DESC with a stable tie-break', () => {
  const at = (id, last) => ({
    id,
    machineId: id,
    machine: id,
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'H0B4H3B17Z',
    clientToken: 't',
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt: iso(last),
  });
  const sorted = sortPairings([at('pair_a', BASE), at('pair_c', BASE + DAY), at('pair_b', BASE)]);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ['pair_c', 'pair_a', 'pair_b'],
  );
});

/* ----------------------------------------------------------------- delete */

test('delete removes only the target row and moves the active id', async () => {
  const h = harness();
  await h.hydrate();
  const a = pairA(h).pairing;
  h.setClock(BASE + MINUTE);
  const b = h.remember({
    machineId: B,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-b',
  }).pairing;
  assert.equal(h.store.getState().activeId, b.id);

  h.store.remove(b.id);
  const state = h.store.getState();
  assert.deepEqual(
    state.pairings.map((item) => item.id),
    [a.id],
  );
  assert.equal(state.activeId, a.id, 'active falls back to the remaining newest row');

  h.store.remove(a.id);
  assert.deepEqual(h.store.getState().pairings, []);
  assert.equal(h.store.getState().activeId, '');
});

/* ---------------------------------------------------------------- expiry */

test('a pairing with no expiry never reads as expired; a legacy date still does', () => {
  // New records store no date at all: they stay valid forever.
  assert.equal(isPairingExpired({ expiresAt: NEVER_EXPIRES }, BASE), false);
  assert.equal(isPairingExpired({ expiresAt: '' }, BASE + 365 * DAY), false);
  // A legacy 7-day record is still honoured (inclusive at the deadline).
  const legacy = { expiresAt: iso(BASE + DAY) };
  assert.equal(isPairingExpired(legacy, BASE + DAY - 1), false);
  assert.equal(isPairingExpired(legacy, BASE + DAY), true);
  assert.equal(isPairingExpired({ expiresAt: 'not-a-date' }), true);
});

test('an expired row is kept, not deleted by hydration', async () => {
  const h = harness();
  await h.hydrate();
  const first = pairA(h).pairing;
  const revived = harness({ raw: h.raw, active: h.active });
  await revived.hydrate();
  assert.equal(revived.store.getState().pairings[0].id, first.id);
  assert.equal(revived.store.getState().pairings[0].expiresAt, first.expiresAt);
});

/* ------------------------------------------------------------------ mask */

test('tokens render as •••• plus the last four characters only', () => {
  assert.equal(maskClientToken('abcdefghijklmnop'), '\u2022\u2022\u2022\u2022mnop');
  assert.equal(maskClientToken('12345678'), '\u2022\u2022\u2022\u2022' + '5678');
  assert.equal(maskClientToken('abc'), '\u2022\u2022\u2022\u2022abc');
  assert.equal(maskClientToken(''), '\u2022\u2022\u2022\u2022');
  // The full token must never be a substring of the masked form.
  const token = 'super-secret-token-value';
  assert.equal(maskClientToken(token).includes(token), false);
});

/* -------------------------------------------------------- persistence / old */

test('persistence round-trip: raw storage hydrates to the same list and active id', async () => {
  const h = harness();
  await h.hydrate();
  h.setClock(BASE);
  pairA(h);
  h.setClock(BASE + MINUTE);
  h.remember({
    machineId: B,
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-b',
  });
  const before = h.store.getState();

  const restored = harness({ raw: h.raw, active: h.active });
  await restored.hydrate();
  const after = restored.store.getState();
  assert.deepEqual(after.pairings, before.pairings);
  assert.equal(after.activeId, before.activeId);
  // The persisted JSON carries the full schema, including machineId.
  const persisted = JSON.parse(h.raw);
  assert.deepEqual(
    Object.keys(persisted[0]).sort(),
    [
      'clientToken',
      'code',
      'expiresAt',
      'id',
      'lastUsedAt',
      'machine',
      'machineId',
      'pairedAt',
      'relayUrl',
    ].sort(),
  );
});

test('legacy rows keyed by the relay domain are discarded, not migrated', async () => {
  const legacy = JSON.stringify([
    {
      id: 'pair_old00001',
      machine: 'relay.flygpt.cc',
      relayUrl: 'wss://relay.flygpt.cc',
      clientToken: 'legacy-token',
      pairedAt: iso(BASE),
      expiresAt: NEVER_EXPIRES,
      lastUsedAt: iso(BASE),
    },
  ]);
  const h = harness({ raw: legacy, active: 'pair_old00001' });
  await h.hydrate();
  assert.deepEqual(h.store.getState().pairings, []);
  assert.equal(h.store.getState().activeId, '');
  assert.equal(h.raw, '[]', 'the untrusted legacy rows are removed from storage');
});

test('records without a pairing code cannot do §17 E2E and are discarded', async () => {
  const noCode = JSON.stringify([
    {
      id: 'pair_nocode1',
      machineId: A,
      machine: A,
      relayUrl: 'wss://relay.flygpt.cc',
      clientToken: 'token',
      pairedAt: iso(BASE),
      expiresAt: NEVER_EXPIRES,
      lastUsedAt: iso(BASE),
    },
  ]);
  const h = harness({ raw: noCode, active: 'pair_nocode1' });
  await h.hydrate();
  assert.deepEqual(h.store.getState().pairings, []);
  assert.equal(h.raw, '[]');
});

test('persisted duplicates on the same identity collapse to the newest', () => {
  const row = (id, lastUsedAt, clientToken) => ({
    id,
    machineId: A,
    machine: A,
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'H0B4H3B17Z',
    clientToken,
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt,
  });
  const parsed = parsePairings(
    JSON.stringify([
      row('pair_old00001', iso(BASE), 'old'),
      row('pair_new00002', iso(BASE + DAY), 'new'),
    ]),
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].clientToken, 'new');
  assert.equal(serializePairings(parsed).includes('old'), false);
});

test('T1333: relayKey folds /v1/agent and /v1/client into the base relay', () => {
  const base = relayKey('wss://relay.flygpt.cc');
  assert.equal(relayKey('wss://relay.flygpt.cc/v1/agent'), base);
  assert.equal(relayKey('wss://relay.flygpt.cc/v1/agent/'), base);
  assert.equal(relayKey('wss://relay.flygpt.cc/v1/client'), base);
  assert.equal(relayKey('WSS://Relay.FlyGPT.cc/V1/Agent/'), base);
  assert.equal(
    relayKey('wss://relay.flygpt.cc/prefix/v1/agent'),
    relayKey('wss://relay.flygpt.cc/prefix'),
  );
  // Only an exact /v1/agent or /v1/client suffix is stripped.
  assert.equal(relayKey('wss://relay.flygpt.cc/v1/agentfoo'), 'wss://relay.flygpt.cc/v1/agentfoo');
});

test('T1333: re-pairing with a base URL updates the row stored with /v1/agent in place', async () => {
  const h = harness();
  await h.hydrate();
  const first = pairA(h, { relayUrl: 'wss://relay.flygpt.cc/v1/agent' });
  assert.equal(first.ok, true);
  assert.equal(first.pairing.relayUrl, 'wss://relay.flygpt.cc');
  h.setClock(BASE + MINUTE);
  const second = pairA(h, {
    relayUrl: 'wss://relay.flygpt.cc',
    code: 'NEWCODE234',
    clientToken: 'token-aaaa-2222',
  });
  assert.equal(second.ok, true);
  assert.equal(second.pairing.id, first.pairing.id, 'same machine + relay stays one row');
  assert.equal(second.pairings.length, 1);
  const state = h.store.getState();
  assert.equal(state.pairings.length, 1);
  assert.equal(state.pairings[0].relayUrl, 'wss://relay.flygpt.cc');
  assert.equal(state.pairings[0].clientToken, 'token-aaaa-2222');
});

test('T1333: legacy /v1/agent rows hydrate as base and dedupe against base rows', () => {
  const row = (id, relayUrl, lastUsedAt, clientToken) => ({
    id,
    machineId: A,
    machine: A,
    relayUrl,
    code: 'H0B4H3B17Z',
    clientToken,
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt,
  });
  const parsed = parsePairings(
    JSON.stringify([
      row('pair_oldagent', 'wss://relay.flygpt.cc/v1/agent', iso(BASE), 'old'),
      row('pair_newbase1', 'wss://relay.flygpt.cc', iso(BASE + MINUTE), 'new'),
    ]),
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].relayUrl, 'wss://relay.flygpt.cc');
  assert.equal(parsed[0].clientToken, 'new');

  const single = parsePairings(
    JSON.stringify([row('pair_onlyagent', 'wss://relay.flygpt.cc/v1/agent/', iso(BASE), 'tok')]),
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].relayUrl, 'wss://relay.flygpt.cc');
});

test('T1333: a legacy /v1/agent row is revoked by a base relay dial', async () => {
  const legacy = JSON.stringify([
    {
      id: 'pair_legacyag',
      machineId: A,
      machine: A,
      relayUrl: 'wss://relay.flygpt.cc/v1/agent',
      code: 'H0B4H3B17Z',
      clientToken: 'token-aaaa-1111',
      pairedAt: iso(BASE),
      expiresAt: NEVER_EXPIRES,
      lastUsedAt: iso(BASE),
    },
  ]);
  const h = harness({ raw: legacy, active: 'pair_legacyag' });
  await h.hydrate();
  const refused = h.store.revoke({
    relayUrl: 'wss://relay.flygpt.cc',
    clientToken: 'token-aaaa-1111',
  });
  assert.equal(refused.ok, true);
  assert.equal(refused.changed, true);
  assert.equal(isPairingRevoked(refused.pairing), true);
});

/* -------------------------------------------------------------- i18n copy */

const PAIRING_KEYS = [
  'mobile.pairings.title',
  'mobile.pairings.empty',
  'mobile.pairings.emptyHint',
  'mobile.pairings.current',
  'mobile.pairings.expired',
  'mobile.pairings.lastUsed',
  'mobile.pairings.manage',
  'mobile.pairings.manageTitle',
  'mobile.pairings.machineId',
  'mobile.pairings.token',
  'mobile.pairings.validUntil',
  'mobile.pairings.nameLabel',
  'mobile.pairings.namePlaceholder',
  'mobile.pairings.saveName',
  'mobile.pairings.updateCode',
  'mobile.pairings.updateHint',
  'mobile.pairings.delete',
  'mobile.pairings.deleteTitle',
  'mobile.pairings.deleteMessage',
  'mobile.pairings.deleteConfirm',
  'mobile.pairings.expiredTitle',
  'mobile.pairings.expiredMessage',
  'mobile.pairings.enterCode',
  'mobile.pairings.updating',
  'mobile.pairings.cancelUpdate',
  'mobile.pairings.manualTitle',
  'mobile.pairings.manualHint',
  // T953 — the "connected, but not saved" alert.
  'mobile.pairings.notRememberedTitle',
  'mobile.pairings.notRememberedBody',
  // T961 — the revoked-token row ("needs a new code").
  'mobile.pairings.revokedChip',
  'mobile.pairings.revokedHint',
  'mobile.pairings.revokedTitle',
  'mobile.pairings.revokedMessage',
];

test('every new copy key is present in zh and en, and en has no CJK', () => {
  const cjk = /[\u4e00-\u9fff]/;
  for (const key of PAIRING_KEYS) {
    const entry = MESSAGES[key];
    assert.ok(entry, `missing copy key: ${key}`);
    assert.ok(entry.zh.trim().length > 0, `${key}.zh is empty`);
    assert.ok(entry.en.trim().length > 0, `${key}.en is empty`);
    assert.equal(cjk.test(entry.en), false, `${key}.en contains CJK: ${entry.en}`);
  }
});

test('upsert keeps the old id when only the token changes', () => {
  const first = upsertPairing(
    [],
    {
      machineId: A,
      relayUrl: 'wss://relay.flygpt.cc',
      code: 'H0B4H3B17Z',
      clientToken: 'one',
      now: iso(BASE),
    },
    () => 'pair_00000001',
  );
  const second = upsertPairing(
    first.pairings,
    {
      machineId: A,
      relayUrl: 'wss://relay.flygpt.cc/',
      code: 'NEWCODE234',
      clientToken: 'two',
      now: iso(BASE + MINUTE),
    },
    () => 'pair_00000002',
  );
  assert.equal(second.pairing.id, first.pairing.id);
  assert.equal(second.pairing.clientToken, 'two');
  assert.equal(second.pairing.code, 'NEWCODE234');
  assert.equal(second.pairings.length, 1);
});

/* ------------------------------------------------------------------------- *
 * T953 — a typed single-use code reaches the address book, and the reconnect
 * dial hands the relay the token instead of the spent code.
 *
 * T940 made the confirm dial present the probe's `client_token` (`?ct=`), and a
 * token route mints nothing — so `StoreProvider.syncPairing`, which records a
 * row only for a token *its own* dial received, sees `issuedToken = null` and
 * merely `touch`es. The screen therefore owes the write, and it used to decide
 * that with an inline `plan.recordsPairing && memoToken` inside a React
 * component: no node test could reach it, and `planConnect` changing its mind
 * would silently drop the machine (for a one-use code, the only way back).
 * The decision is now `planAddressBookWrite` in `pairings/manual-entry.ts`;
 * these tests drive it against the **real** store and a fake relay that spends
 * a code exactly like `nini_relay/registry.py::consume_code` and mints a
 * `client_token` on the same code route, exactly like `nini_relay/app.py`.
 * ------------------------------------------------------------------------- */

const MT = 'wss://relay.flygpt.cc';
const MT_CODE = 'GH7K2M9PQR';
const MT_MACHINE = 'mac-mini-t953-0a1b';

/** `/v1/client` reduced to the two credentials and the code they may spend. */
function fakeRelay({ singleUse = true, mintToken = true } = {}) {
  const state = { spent: false, codeDials: 0, tokenDials: 0 };
  const dial = (payload) => {
    if ((payload.clientToken ?? '').trim()) {
      state.tokenDials += 1;
      // `?ct=` is resolved against the token table; the code registry is never
      // consulted, so a spent code cannot be refused here.
      return { ok: true, machine: MT_MACHINE };
    }
    state.codeDials += 1;
    if (state.spent) return { ok: false, code: 'invalid_code' };
    if (singleUse) state.spent = true;
    return { ok: true, machine: MT_MACHINE, clientToken: mintToken ? `ct_${state.codeDials}` : '' };
  };
  return { state, dial };
}

/**
 * `ConnectScreen`'s typed entry with the renderer removed: submit → probe →
 * confirm card → `confirmAndConnect`. `dropMemoToken` is the worst case the
 * screen has to survive: the probe connected but the memo came back empty
 * (relay too old to mint, or the token frame lost in a weak network).
 */
function typedConnect(
  relay,
  h,
  { code = MT_CODE, relayUrl = MT, machineId = MT_MACHINE, dropMemoToken = false } = {},
) {
  const probe = manual.planBeforeProbe({ relayUrl, code });
  assert.equal(probe.kind, 'probe');
  const probed = relay.dial(probe.dial);
  assert.equal(probed.ok, true, 'the probe opens the machine');
  const memo = {
    relayUrl,
    code,
    clientToken: dropMemoToken ? '' : (probed.clientToken ?? ''),
  };

  const memoToken = manual.usableMemo(memo, relayUrl, code)?.clientToken ?? '';
  const plan = manual.planConnect({ relayUrl, code, clientToken: memoToken });
  assert.equal(plan.afterConfirm, true);
  const connected = relay.dial(plan.dial);
  assert.equal(connected.ok, true, 'the confirm dial must not re-present a spent code');

  // T963 — the fact the dial produced (the relay's `client_token` or `null`,
  // returned by `connect()`), injected here instead of being inferred from
  // "a code dial will surely mint one".
  const issuedToken = connected.clientToken ?? null;
  const write = manual.planAddressBookWrite({ dial: plan.dial, machineId, issuedToken });
  if (write.kind === 'remember') {
    const result = h.store.remember(write);
    assert.equal(result.ok, true, JSON.stringify(result));
  } else if (write.kind === 'store') {
    // The branch `StoreProvider.syncPairing` takes for a code dial:
    // `issuedToken ? remember(code, token) : touch`. Pinned here so "the store
    // owns this write" is a checked claim, not a comment.
    assert.equal(write.issuedToken, issuedToken, 'the store writes the observed token');
    h.store.remember({
      machineId,
      machine: machineId,
      relayUrl,
      code,
      clientToken: write.issuedToken,
    });
  }
  return { plan, write, connected, probed };
}

test('T953: a typed single-use code is in the address book afterwards', () => {
  const h = harness();
  const relay = fakeRelay({ singleUse: true });
  const { write } = typedConnect(relay, h);

  // The dial carried the token, so the *caller* owes the row.
  assert.equal(write.kind, 'remember');
  assert.equal(write.machineId, MT_MACHINE);
  assert.equal(write.clientToken, 'ct_1');
  // The typed code is kept: §17 derives the E2E key from it on every handshake.
  assert.equal(write.code, MT_CODE);

  const state = h.store.getState();
  assert.equal(state.pairings.length, 1, 'one row for one machine');
  const row = state.pairings[0];
  assert.equal(row.machineId, MT_MACHINE);
  assert.equal(row.relayUrl, MT);
  assert.equal(row.clientToken, 'ct_1');
  assert.equal(row.code, MT_CODE);
  assert.equal(state.activeId, row.id, 'the fresh row is the active one');
  // …and it reached storage, not just memory.
  assert.equal(JSON.parse(h.raw).length, 1);
});

test('T953: reconnecting dials the token, never the spent code', () => {
  const h = harness();
  const relay = fakeRelay({ singleUse: true });
  typedConnect(relay, h);
  assert.equal(relay.state.spent, true, 'the one-use code is spent by the probe');

  const row = h.store.getState().pairings[0];
  const plan = manual.planSavedReconnect(row);
  assert.equal(plan.kind, 'dial');
  // The code travels on the dial (KDF input) but is **not presented**:
  // `relayClientUrl` builds `?ct=` and drops `h=` whenever a token exists.
  assert.equal(plan.dial.code, MT_CODE);
  assert.equal(plan.dial.clientToken, 'ct_1');
  assert.equal(manual.codeDials([plan.dial]), 0, 'a spent code must never be presented');
  assert.equal(manual.tokenDials([plan.dial]), 1);

  // And the relay agrees: the reconnect succeeds although the code is gone.
  const reconnect = relay.dial(plan.dial);
  assert.equal(reconnect.ok, true);
  assert.equal(relay.state.codeDials, 1, 'still only the probe ever presented the code');
  assert.equal(relay.state.tokenDials, 2);
});

test('T953: the row must keep its code — a token alone cannot decrypt', () => {
  // This is why the token path writes `code: <typed>` and not `code: null`:
  // §17 derives the E2E key from the code, so a code-less row is refused before
  // dialling instead of failing inside the handshake.
  assert.deepEqual(manual.planSavedReconnect({ relayUrl: MT, code: '', clientToken: 'ct_1' }), {
    kind: 'blocked',
    reason: 'missing-code',
  });
  assert.deepEqual(manual.planSavedReconnect({ relayUrl: MT, code: '   ', clientToken: 'ct_1' }), {
    kind: 'blocked',
    reason: 'missing-code',
  });
});

test('T953: no memo token → the store records it (a code dial mints its own)', () => {
  const h = harness();
  // Multi-use code, but the probe's token never reached the memo: the confirm
  // dial presents the code and the route mints a fresh token instead.
  const relay = fakeRelay({ singleUse: false });
  const { plan, write, connected } = typedConnect(relay, h, { dropMemoToken: true });

  assert.equal(plan.recordsPairing, false);
  assert.equal('clientToken' in plan.dial, false, 'the dial carries the code');
  assert.equal(write.kind, 'store', 'the store owns this write, it is not skipped');
  assert.equal(write.issuedToken, 'ct_2', 'carries the fact observed on this dial');
  assert.equal(connected.clientToken, 'ct_2', 'the confirm dial got its own token');

  const state = h.store.getState();
  assert.equal(state.pairings.length, 1, 'the machine still reaches the book');
  assert.equal(state.pairings[0].clientToken, 'ct_2');
  assert.equal(state.pairings[0].code, MT_CODE);
});

test('T953: a relay that mints no token leaves the code as the way back', () => {
  const h = harness();
  // §22-less relay: no token on the probe, none on the dial. There is nothing
  // to store (a row needs a token), but the code was never spent either, so
  // re-typing it is the reconnect path — not a silent dead end.
  const relay = fakeRelay({ singleUse: false, mintToken: false });
  const { write, connected } = typedConnect(relay, h, { dropMemoToken: true });

  // T963 — the observed fact is empty, so this is the "no row, code not spent"
  // branch. It used to be mislabelled 'store' (the relay-mints assumption).
  assert.equal(write.kind, 'none');
  assert.equal(write.reason, 'no-token-minted');
  assert.equal(connected.clientToken, '');
  assert.equal(h.store.getState().pairings.length, 0);
  // The same code still opens the machine a second time (it is not single-use).
  assert.equal(relay.dial({ mode: 'relay', relayUrl: MT, code: MT_CODE }).ok, true);
  assert.equal(relay.state.codeDials, 3);
});

test('T953: no machine identity is reported, not swallowed', () => {
  // A token dial plus an empty `relay.machine_id` is the one case where the
  // row cannot exist at all. The screen must say so (an alert, not a silent
  // no-op): "connected now, gone tomorrow" is the worst outcome here.
  const tokenDial = manual.planConnect({ relayUrl: MT, code: MT_CODE, clientToken: 'ct_1' }).dial;
  assert.deepEqual(
    manual.planAddressBookWrite({ dial: tokenDial, machineId: '  ', issuedToken: null }),
    {
      kind: 'unavailable',
      reason: 'missing-machine-id',
    },
  );
  // A code dial with a token observed on its route is the store's write.
  const codeDial = manual.planConnect({ relayUrl: MT, code: MT_CODE }).dial;
  assert.deepEqual(
    manual.planAddressBookWrite({ dial: codeDial, machineId: '', issuedToken: 'ct_2' }),
    {
      kind: 'store',
      reason: 'code-dial',
      issuedToken: 'ct_2',
    },
  );
});

test('T953: the address-book write follows the dial, not a second flag', () => {
  // A single source of truth: whatever credential the dial ends up carrying is
  // what the decision reads. Anything else is the drift this task fixed.
  const token = manual.planConnect({ relayUrl: MT, code: MT_CODE, clientToken: 'ct_9' });
  assert.equal(token.recordsPairing, true);
  assert.equal(
    manual.planAddressBookWrite({ dial: token.dial, machineId: MT_MACHINE, issuedToken: null }).kind,
    'remember',
  );

  // T963: a code dial is decided by the token the relay actually minted on
  // *this* dial (observed), never by the assumption that a code route mints.
  const code = manual.planConnect({ relayUrl: MT, code: MT_CODE, clientToken: '   ' });
  assert.equal(code.recordsPairing, false);
  assert.equal(
    manual.planAddressBookWrite({ dial: code.dial, machineId: MT_MACHINE, issuedToken: 'ct_2' }).kind,
    'store',
  );
  assert.deepEqual(
    manual.planAddressBookWrite({ dial: code.dial, machineId: MT_MACHINE, issuedToken: null }),
    { kind: 'none', reason: 'no-token-minted' },
  );
});

test('T963: 模拟 relay 不铸令牌 → 不写行、码没被花，且是注入的事实而不是推断', () => {
  const h = harness();
  const relay = fakeRelay({ singleUse: false, mintToken: false });
  const { write, plan, connected } = typedConnect(relay, h, { dropMemoToken: true });
  // The dial is a code dial; the relay minted nothing; the old code called this
  // 'store' (silently writing no row). Now the observed fact yields 'none'.
  assert.equal('clientToken' in plan.dial, false);
  assert.equal(connected.clientToken, '');
  assert.deepEqual(write, { kind: 'none', reason: 'no-token-minted' });
  assert.equal(h.store.getState().pairings.length, 0, 'no row invented');
  // …and the code is still good for a second dial (it was not single-use).
  assert.equal(relay.dial({ mode: 'relay', relayUrl: MT, code: MT_CODE }).ok, true);
});

test('T963: 接线——connect() 回传观测到的 issuedToken，屏幕不再从拨号形状推断', () => {
  const connectScreen = readFileSync(
    path.join(appRoot, 'src', 'screens', 'ConnectScreen.tsx'),
    'utf8',
  );
  const store = readFileSync(
    path.join(appRoot, 'src', 'store', 'StoreProvider.tsx'),
    'utf8',
  );
  // The result carries the fact; a code dial no longer assumes the relay minted.
  assert.match(connectScreen, /const connected = await connect\(plan\.dial/);
  assert.match(connectScreen, /issuedToken: connected\.issuedToken/);
  assert.match(connectScreen, /planAddressBookWrite\(\{[\s\S]{0,240}issuedToken: connected\.issuedToken/);
  // The store returns it from `connect()` (declared in the context interface too).
  assert.match(store, /connect\(config: ConnectionConfig, options\?: ConnectOptions\): Promise<ConnectResult>/);
  assert.match(store, /export interface ConnectResult \{/);
  assert.match(store, /issuedToken: string \| null;/);
  assert.match(store, /const result: ConnectResult = \{ ok: true, issuedToken: issued \};/);

  // T963 follow-up: waiting for the fact must be bounded — an offline relay
  // cannot hold `connect()` (and the connect screen's busy state) for the SDK's
  // 20s ready budget. `null` means "no fact observed yet"; the store's own
  // syncPairing still writes the row when a late route mints a token.
  assert.match(store, /const CONNECT_FACT_TIMEOUT_MS = 5_000;/);
  assert.match(store, /const timeoutFact = new Promise<string \| null>\(\(resolve\) => \{/);
  assert.match(store, /const issued = await Promise\.race\(\[issuedTokenFact, timeoutFact\]\);/);
  assert.match(store, /if \(factTimer\) clearTimeout\(factTimer\);/);
  assert.match(store, /connectFactRef\.current\?\.onFailure\(\);\s*\n\s*connectFactRef\.current = null;/);
});

/* ------------------------------------------------------------------------- *
 * T961 — a refused token must not leave a row that fails forever.
 *
 * Field report (T953 §5 risk 2): the relay revoked the token → close 4405 →
 * `onInvalidToken` cleared the *persisted* connection config only. The
 * address-book row kept the same dead `clientToken`, so tapping it replayed
 * the refusal forever with nothing but "invalid token" on screen, and the only
 * way out ("pair again with a new code") was not offered by the row.
 *
 * What is pinned here: the store stamps the exact row the relay refused (and
 * keeps everything the user owns: name, machineId, relay, masked token), a
 * stamped row is never dialled again (`planSavedReconnect`), and a new code
 * clears the stamp. The StoreProvider wiring itself is React; `tsc` + the
 * report cover it, the decisions below are what a node test can prove.
 * ------------------------------------------------------------------------- */

const RELAY = 'wss://relay.flygpt.cc';

/** Two rows on one relay — the shape that made "which row?" the hard part. */
function twoRows(h) {
  pairA(h);
  h.setClock(BASE + MINUTE);
  h.remember({
    machineId: B,
    relayUrl: RELAY,
    clientToken: 'token-bbbb-2222',
    code: 'CDEFG-23456',
  });
  const rowA = h.store.getState().pairings.find((pairing) => pairing.machineId === A);
  h.store.rename(rowA.id, 'MacBook Pro');
  return h.store.getState().pairings.find((pairing) => pairing.machineId === A);
}

test('T961: the refused token stamps that row and keeps the user record', () => {
  const h = harness();
  const userRow = twoRows(h);
  h.setClock(BASE + 2 * MINUTE);

  const result = h.store.revoke({
    // The relay the dial pointed at, and the token it refused. `relayUrl` is
    // normalised, so a trailing slash from the persisted config still matches.
    relayUrl: `${RELAY}/`,
    clientToken: 'token-aaaa-1111',
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);

  const row = h.store.getState().pairings.find((pairing) => pairing.machineId === A);
  assert.equal(isPairingRevoked(row), true);
  assert.equal(row.tokenRevokedAt, iso(BASE + 2 * MINUTE));
  // Everything the user owns survives — that is why this is not a delete.
  assert.equal(row.id, userRow.id);
  assert.equal(row.machine, 'MacBook Pro', 'the renamed display name survives');
  assert.equal(row.machineId, A);
  assert.equal(row.relayUrl, RELAY);
  assert.equal(row.code, 'H0B4H3B17Z');
  assert.equal(row.clientToken, 'token-aaaa-1111');
  // The other machine on the same relay is untouched.
  const other = h.store.getState().pairings.find((pairing) => pairing.machineId === B);
  assert.equal(isPairingRevoked(other), false);

  // It reached storage, not just memory: a restart keeps the "needs a code".
  const persisted = JSON.parse(h.raw).find((pairing) => pairing.machineId === A);
  assert.equal(persisted.tokenRevokedAt, iso(BASE + 2 * MINUTE));
});

test('T961: an unknown token falls back to the machine id on that relay', () => {
  // A reconnect that minted a fresh token before the refusal: the row's stored
  // token and the refused one differ, but `/api/info` answered, so the machine
  // identity still resolves the row.
  const h = harness();
  twoRows(h);
  const result = h.store.revoke({ relayUrl: RELAY, machineId: B, clientToken: 'ct_minted_9999' });
  assert.equal(result.ok, true);
  const row = h.store.getState().pairings.find((pairing) => pairing.machineId === B);
  assert.equal(isPairingRevoked(row), true);
  assert.equal(
    isPairingRevoked(h.store.getState().pairings.find((pairing) => pairing.machineId === A)),
    false,
  );
});

test('T961: the row the tap came from wins when both keys are present', () => {
  // "Pair again with a new code" aims `ConnectOptions.pairingId` at the row the
  // user tapped; a stale token from another row must not steal the stamp.
  const h = harness();
  const userRow = twoRows(h);
  const result = h.store.revoke({
    pairingId: userRow.id,
    relayUrl: RELAY,
    clientToken: 'token-bbbb-2222',
  });
  assert.equal(result.ok, true);
  assert.equal(
    isPairingRevoked(h.store.getState().pairings.find((pairing) => pairing.machineId === B)),
    false,
    'the explicit row id is authoritative',
  );
  assert.equal(
    isPairingRevoked(h.store.getState().pairings.find((pairing) => pairing.machineId === A)),
    true,
  );
});

test('T961: a refusal with no matching row writes nothing (first pairing)', () => {
  // A code dial that was refused before any row existed has nothing to stamp,
  // and must not invent one or clear the book.
  const h = harness();
  pairA(h);
  const before = h.raw;
  const result = h.store.revoke({ relayUrl: RELAY, clientToken: 'ct_never_seen' });
  assert.deepEqual(result, { ok: false, error: 'not-found' });
  assert.equal(h.raw, before, 'storage is untouched');
  assert.equal(h.store.getState().pairings.length, 1);
});

test('T961: a second refusal keeps the first stamp and writes nothing', () => {
  const h = harness();
  twoRows(h);
  h.setClock(BASE + 2 * MINUTE);
  h.store.revoke({ relayUrl: RELAY, clientToken: 'token-aaaa-1111' });
  const first = JSON.parse(h.raw).find((pairing) => pairing.machineId === A).tokenRevokedAt;

  h.setClock(BASE + 3 * MINUTE);
  const again = h.store.revoke({ relayUrl: RELAY, clientToken: 'token-aaaa-1111' });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false, 'no write, no re-render');
  assert.equal(
    h.store.getState().pairings.find((pairing) => pairing.machineId === A).tokenRevokedAt,
    first,
  );
});

test('T961: a new code clears the stamp — the row works again', () => {
  const h = harness();
  twoRows(h);
  h.store.revoke({ relayUrl: RELAY, clientToken: 'token-aaaa-1111' });
  assert.equal(
    isPairingRevoked(h.store.getState().pairings.find((pairing) => pairing.machineId === A)),
    true,
  );

  h.setClock(BASE + 5 * MINUTE);
  const again = h.store.remember({
    machineId: A,
    relayUrl: RELAY,
    code: 'JKLMN-34567',
    clientToken: 'token-aaaa-3333',
  });
  assert.equal(again.ok, true);
  assert.equal(isPairingRevoked(again.pairing), false);
  assert.equal('tokenRevokedAt' in again.pairing, false, 'the stamp key is gone, not undefined');
  assert.equal(again.pairing.machine, 'MacBook Pro', 'a re-pair keeps the renamed row');
  const persisted = JSON.parse(h.raw).find((pairing) => pairing.machineId === A);
  assert.equal('tokenRevokedAt' in persisted, false);
});

test('T961: isPairingRevoked reads the raw stamp (absent / empty = usable)', () => {
  assert.equal(isPairingRevoked({}), false);
  assert.equal(isPairingRevoked({ tokenRevokedAt: undefined }), false);
  assert.equal(isPairingRevoked({ tokenRevokedAt: '' }), false);
  assert.equal(isPairingRevoked({ tokenRevokedAt: '   ' }), false);
  assert.equal(isPairingRevoked({ tokenRevokedAt: iso(BASE) }), true);
  assert.equal(revokePairing([], { relayUrl: RELAY, now: iso(BASE) }).ok, false);
});

test('T961: a row written before this field existed still hydrates', () => {
  // Upgrade path: every installed phone has rows without `tokenRevokedAt`.
  // They must not be dropped (that would delete the address book).
  const legacyRow = {
    id: 'pair_legacy01',
    machineId: A,
    machine: 'MacBook Pro',
    relayUrl: RELAY,
    code: 'H0B4H3B17Z',
    clientToken: 'token-aaaa-1111',
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt: iso(BASE),
  };
  const parsed = parsePairings(JSON.stringify([legacyRow]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].machine, 'MacBook Pro');
  assert.equal(isPairingRevoked(parsed[0]), false);
  // …and an un-revoked row keeps the exact persisted key set it always had.
  assert.deepEqual(Object.keys(JSON.parse(serializePairings(parsed))[0]).sort(), [
    'clientToken',
    'code',
    'expiresAt',
    'id',
    'lastUsedAt',
    'machine',
    'machineId',
    'pairedAt',
    'relayUrl',
  ]);
  // A revoked row carries the extra key — the stamped state survives a restart.
  const revoked = revokePairing(parsed, {
    relayUrl: RELAY,
    clientToken: 'token-aaaa-1111',
    now: iso(BASE + MINUTE),
  });
  assert.equal(revoked.ok, true);
  const roundTrip = parsePairings(serializePairings(revoked.pairings));
  assert.equal(roundTrip[0].tokenRevokedAt, iso(BASE + MINUTE));
  assert.equal(isPairingRevoked(roundTrip[0]), true);
});

test('T961: a revoked row is never dialled — the tap becomes "enter a code"', () => {
  const h = harness();
  const userRow = twoRows(h);
  const dial = manual.planSavedReconnect(userRow);
  assert.equal(dial.kind, 'dial', 'before the refusal the row reconnects');

  h.store.revoke({ relayUrl: RELAY, clientToken: 'token-aaaa-1111' });
  const revoked = h.store.getState().pairings.find((pairing) => pairing.machineId === A);

  // The exact object the row surfaces hand to the plan (the row itself).
  assert.deepEqual(manual.planSavedReconnect(revoked), {
    kind: 'blocked',
    reason: 'revoked',
  });
  // …and the row keeps its code: the way out is a *new* code, not this one.
  assert.equal(revoked.code, 'H0B4H3B17Z');

  // The relay would have refused the replay (this is what the user used to
  // see, over and over): the blocked path is why the token never leaves the
  // phone again.
  const relay = {
    dial(payload) {
      if ((payload.clientToken ?? '').trim() === 'token-aaaa-1111') {
        return { ok: false, code: 'invalid_token' };
      }
      return { ok: true, machine: A, clientToken: 'ct_fresh' };
    },
  };
  assert.deepEqual(
    relay.dial({
      mode: 'relay',
      relayUrl: RELAY,
      code: revoked.code,
      clientToken: revoked.clientToken,
    }),
    {
      ok: false,
      code: 'invalid_token',
    },
  );
});

test('T961: the revoked row copy is pinned word for word', () => {
  // The user has to learn three things from one failed tap: which machine,
  // what happened, and that a new code is the way out. Verbatim so a reworded
  // string cannot quietly drop the way out again.
  setLang('zh');
  assert.equal(t('mobile.pairings.revokedChip'), '需要新码');
  assert.equal(t('mobile.pairings.revokedHint'), '重连凭据已失效，需要新的配对码');
  assert.equal(t('mobile.pairings.revokedTitle'), '这台机器需要新的配对码');
  assert.equal(
    t('mobile.pairings.revokedMessage', { name: 'MacBook Pro' }),
    'MacBook Pro 的重连凭据已失效（令牌过期或被吊销，或这台机器重新配对过）。请在这台机器上运行 `nini pair` 取一个新码，再用下面的配对码连回来。',
  );

  setLang('en');
  assert.equal(t('mobile.pairings.revokedChip'), 'Needs code');
  assert.equal(
    t('mobile.pairings.revokedHint'),
    'Reconnect credential refused — a new code is needed',
  );
  assert.equal(t('mobile.pairings.revokedTitle'), 'This machine needs a new pairing code');
  assert.equal(
    t('mobile.pairings.revokedMessage', { name: 'MacBook Pro' }),
    'The reconnect credential for MacBook Pro no longer works (the token expired or was revoked, or the machine was paired again). Run `nini pair` on that machine for a new code, then connect with it below.',
  );
  setLang('zh');
});


/* ------------------------------------------------------------------------- *
 * T971 — onInvalidToken must clean the dead credential from BOTH copies, and
 * a cold start must never dial a code whose liveness the phone cannot prove.
 * ------------------------------------------------------------------------- */

test('T971: a refused token is stripped from memory and stays non-null', () => {
  const refused = {
    mode: 'relay',
    relayUrl: RELAY,
    code: 'H0B4H3B17Z',
    clientToken: 'dead-token-aaaa',
  };
  const plan = credentials.planAfterInvalidToken(refused);
  assert.ok(plan.memory, 'config stays non-null so App does not bounce to connect');
  assert.equal(plan.memory.mode, 'relay');
  assert.equal(plan.memory.relayUrl, RELAY);
  assert.equal(plan.memory.code, 'H0B4H3B17Z');
  assert.equal('clientToken' in plan.memory, false, 'the dead token is gone from memory');
  assert.equal(plan.persisted, null, 'no code-only record survives a refused token');
  // The input object is untouched (React state may still hold it this tick).
  assert.equal(refused.clientToken, 'dead-token-aaaa');
});

test('T971: reconnect after fatal no longer replays the refused ct= token', () => {
  const refused = {
    mode: 'relay',
    relayUrl: RELAY,
    code: 'H0B4H3B17Z',
    clientToken: 'dead-token-aaaa',
  };
  // `relayClientUrl` (SDK §16/§22) puts `?ct=` whenever a token is present and
  // only falls back to `?h=` when it is absent. The old memory config kept the
  // dead token, so a reconnect after fatal presented ct=dead and hit 4405 again.
  const presented = (config) => ((config.clientToken ?? '').trim() ? 'token' : 'code');
  assert.equal(presented(refused), 'token', 'red: the old memory config replays ct=');
  const cleaned = credentials.planAfterInvalidToken(refused).memory;
  assert.equal(presented(cleaned), 'code', 'the next dial presents no refused token');
});

test('T971: cold start never falls back to a spent code from a revoked row', () => {
  const spent = { mode: 'relay', relayUrl: RELAY, code: 'H0B4H3B17Z' };
  const revokedRow = {
    id: 'pair_revoked1',
    machineId: A,
    machine: A,
    relayUrl: RELAY,
    code: 'H0B4H3B17Z',
    clientToken: 'dead-token-aaaa',
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt: iso(BASE),
    tokenRevokedAt: iso(BASE + MINUTE),
  };
  assert.deepEqual(credentials.planBootConnection(spent, [revokedRow], revokedRow.id), {
    kind: 'skip',
    reason: 'revoked-row',
  });
  assert.deepEqual(credentials.planBootConnection(null, [revokedRow], revokedRow.id), {
    kind: 'none',
  });
});

test('T972: boot dials the address-book token, not a stale persisted token', () => {
  const stored = {
    mode: 'relay',
    relayUrl: RELAY,
    code: 'H0B4H3B17Z',
    clientToken: 'stale-persisted-token',
  };
  const row = {
    id: 'pair_fresh001',
    machineId: A,
    machine: 'MacBook Pro',
    relayUrl: RELAY,
    code: 'NEWCO-DE234',
    clientToken: 'fresh-addressbook-token',
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt: iso(BASE),
  };
  const plan = credentials.planBootConnection(stored, [row], row.id);
  assert.equal(plan.kind, 'dial');
  assert.equal(plan.config.clientToken, 'fresh-addressbook-token');
  assert.equal(plan.config.code, 'NEWCO-DE234');
  assert.equal(plan.config.relayUrl, RELAY);

  // No matching row: keep the persisted record (first-run / legacy path).
  const noRow = credentials.planBootConnection(stored, [], '');
  assert.equal(noRow.kind, 'dial');
  assert.equal(noRow.config.clientToken, 'stale-persisted-token');

  // A direct connection has no address book involved.
  const direct = { mode: 'direct', baseUrl: 'http://127.0.0.1:4096', token: 't' };
  assert.deepEqual(credentials.planBootConnection(direct, [row], row.id), {
    kind: 'dial',
    config: direct,
  });
});

test('T972: removeRevokedPairings removes only tokenRevokedAt rows and counts them', () => {
  const active = {
    id: 'pair_active01',
    machineId: A,
    machine: 'Active',
    relayUrl: RELAY,
    code: 'H0B4H3B17Z',
    clientToken: 'tok_active',
    pairedAt: iso(BASE),
    expiresAt: NEVER_EXPIRES,
    lastUsedAt: iso(BASE),
  };
  const expired = {
    ...active,
    id: 'pair_expire01',
    machineId: 'machine-expired',
    expiresAt: iso(BASE - 1000),
  };
  const revokedA = {
    ...active,
    id: 'pair_revoke01',
    machineId: 'machine-revoked-a',
    tokenRevokedAt: iso(BASE + 1000),
  };
  const revokedB = {
    ...active,
    id: 'pair_revoke02',
    machineId: 'machine-revoked-b',
    tokenRevokedAt: iso(BASE + 2000),
  };
  const out = removeRevokedPairings([active, expired, revokedA, revokedB]);
  assert.equal(out.removed, 2);
  assert.deepEqual(
    out.pairings.map((row) => row.id),
    [active.id, expired.id],
  );
  assert.equal(removeRevokedPairings([active, expired]).removed, 0);
});

test('T972: store.clearRevoked returns the real count and moves activeId off a removed row', () => {
  const h = harness();
  pairA(h);
  h.setClock(BASE + MINUTE);
  h.remember({
    machineId: B,
    relayUrl: RELAY,
    clientToken: 'token-bbbb-2222',
    code: 'CDEFG-23456',
  });
  const rowB = h.store.getState().pairings.find((pairing) => pairing.machineId === B);
  assert.equal(h.store.getState().activeId, rowB.id, 'B was the last used row');
  h.store.revoke({ relayUrl: RELAY, clientToken: 'token-bbbb-2222' });

  const removed = h.store.clearRevoked();
  assert.equal(removed, 1, 'the real number removed, not a hardcoded 0');
  const state = h.store.getState();
  assert.equal(state.pairings.length, 1);
  assert.equal(state.pairings[0].machineId, A);
  assert.equal(state.activeId, state.pairings[0].id, 'active moved to the remaining row');
  assert.equal(JSON.parse(h.raw).length, 1);

  // Second call: nothing revoked left → real 0 and storage untouched.
  const afterRaw = h.raw;
  assert.equal(h.store.clearRevoked(), 0);
  assert.equal(h.raw, afterRaw);
});
