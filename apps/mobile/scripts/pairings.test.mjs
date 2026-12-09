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
import { mkdtempSync, rmSync } from 'node:fs';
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
  maskClientToken,
  pairingKey,
  pairingIdFor,
  parsePairings,
  serializePairings,
  sortPairings,
  upsertPairing,
  NEVER_EXPIRES,
} = await import(pathToFileURL(path.join(outDir, 'pairings', 'store.js')).href);
const { MESSAGES } = await import(pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href);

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
