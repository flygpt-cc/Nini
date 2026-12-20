#!/usr/bin/env node
/** Room protocol validation + atomic install/rollback/LKG/crash/GC state machine. */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test from 'node:test';

import { contract, hex, issueText } from './_fixtures.mjs';

test.after(() => rmSync(contract.__outDir, { recursive: true, force: true }));

const {
  DSL,
  validateRoomClientMessage,
  validateRoomServerMessage,
  validateRoomView,
  normalizeRoomCode,
  isValidRoomCode,
  isValidToken,
  relayPayloadBytes,
  relayTarget,
  ROOM_LIMITS,
  InstallManager,
  createMemoryInstallStorage,
} = contract;

/* ------------------------------------------------------------------ room */

const CLIENT_TOK = 'seat_token_abcdefghijklmnop1234';

test('room codes normalise and reject non-6-digit input', () => {
  assert.equal(normalizeRoomCode('123 456'), '123456');
  assert.equal(normalizeRoomCode('123-456'), '123456');
  assert.equal(normalizeRoomCode('12345'), null);
  assert.equal(normalizeRoomCode('abcdef'), null);
  assert.equal(isValidRoomCode('654321'), true);
  assert.equal(isValidRoomCode('65432a'), false);
  assert.equal(isValidToken(CLIENT_TOK), true);
  assert.equal(isValidToken('short'), false);
});

test('room.create / join / reconnect / leave / start / ping validate', () => {
  const create = validateRoomClientMessage({
    t: 'room.create',
    protocol: DSL.room,
    packId: 'com.nini.demo.blocks',
    packVersion: '1.0.0',
    mode: 'realtime',
    maxPlayers: 4,
    name: '房主',
  });
  assert.equal(create.ok, true, issueText(create));
  assert.equal(create.value.name, '房主');

  for (const mutate of [
    (m) => (m.protocol = 'nge.room/2'),
    (m) => delete m.protocol,
    (m) => (m.maxPlayers = 1),
    (m) => (m.maxPlayers = 9),
    (m) => (m.mode = 'turbo'),
    (m) => (m.packVersion = '1.0'),
    (m) => (m.name = ''),
  ]) {
    const msg = {
      t: 'room.create',
      protocol: DSL.room,
      packId: 'com.nini.demo.blocks',
      packVersion: '1.0.0',
      mode: 'turn',
      maxPlayers: 2,
      name: 'p1',
    };
    mutate(msg);
    assert.equal(validateRoomClientMessage(msg).ok, false, `expected rejection for ${mutate}`);
  }

  assert.equal(validateRoomClientMessage({ t: 'room.join', protocol: DSL.room, code: '123456' }).ok, true);
  assert.equal(validateRoomClientMessage({ t: 'room.join', protocol: DSL.room, code: '12' }).ok, false);
  assert.equal(
    validateRoomClientMessage({ t: 'room.reconnect', protocol: DSL.room, code: '123456', seatToken: CLIENT_TOK }).ok,
    true,
  );
  assert.equal(
    validateRoomClientMessage({ t: 'room.reconnect', protocol: DSL.room, code: '123456', seatToken: 'bad' }).ok,
    false,
  );
  assert.equal(validateRoomClientMessage({ t: 'room.leave' }).ok, true);
  assert.equal(validateRoomClientMessage({ t: 'room.start' }).ok, true);
  assert.equal(validateRoomClientMessage({ t: 'room.ping', ts: 12345 }).ok, true);
  assert.equal(validateRoomClientMessage({ t: 'room.ping', ts: 'x' }).ok, false);
  assert.equal(validateRoomClientMessage({ t: 'room.nope' }).ok, false);
});

test('room.relay validates kinds, seq/tick and payload byte limit', () => {
  const good = validateRoomClientMessage({
    t: 'room.relay',
    kind: 'snapshot',
    seq: 1,
    tick: 10,
    payload: { players: [] },
  });
  assert.equal(good.ok, true, issueText(good));

  const tooBig = validateRoomClientMessage({
    t: 'room.relay',
    kind: 'input',
    seq: 1,
    tick: 1,
    payload: { blob: 'x'.repeat(ROOM_LIMITS.maxRelayPayloadBytes) },
  });
  assert.equal(tooBig.ok, false);
  assert.ok(tooBig.issues.some((item) => item.code === 'too_big'));
  assert.ok(relayPayloadBytes({ a: 1 }) > 0);

  for (const mutate of [
    (m) => (m.kind = 'video'),
    (m) => (m.seq = -1),
    (m) => (m.tick = 1.5),
    (m) => delete m.payload,
  ]) {
    const msg = { t: 'room.relay', kind: 'input', seq: 0, tick: 0, payload: {} };
    mutate(msg);
    assert.equal(validateRoomClientMessage(msg).ok, false, `expected rejection for ${mutate}`);
  }
});

test('host-authoritative relay routing is enforced in the shared rule', () => {
  assert.equal(relayTarget('input', false), 'host');
  assert.equal(relayTarget('input', true), 'clients');
  assert.equal(relayTarget('snapshot', true), 'clients');
  assert.equal(relayTarget('state', true), 'clients');
  assert.equal(relayTarget('hash', true), 'clients');
  assert.equal(relayTarget('event', true), 'clients');
  assert.equal(relayTarget('snapshot', false), 'rejected');
  assert.equal(relayTarget('state', false), 'rejected');
  assert.equal(relayTarget('hash', false), 'rejected');
  assert.equal(relayTarget('event', false), 'rejected');
});

test('server messages and room view validate', () => {
  const view = {
    code: '123456',
    status: 'active',
    mode: 'turn',
    packId: 'com.nini.demo.blocks',
    packVersion: '1.0.0',
    maxPlayers: 4,
    hostSeat: 0,
    players: [
      { seat: 0, name: 'host', connected: true, isHost: true },
      { seat: 1, name: 'guest', connected: true, isHost: false },
    ],
  };
  assert.equal(validateRoomView(view).ok, true);
  assert.equal(validateRoomView({ ...view, status: 'weird' }).ok, false);

  const created = validateRoomServerMessage({
    t: 'room.created',
    code: '123456',
    seat: 0,
    hostToken: 'host_token_abcdefghijklmnop',
    seatToken: CLIENT_TOK,
    room: view,
  });
  assert.equal(created.ok, true, issueText(created));
  assert.equal(
    validateRoomServerMessage({
      t: 'room.created',
      code: 'abc',
      seat: 1,
      hostToken: 'bad',
      seatToken: CLIENT_TOK,
      room: view,
    }).ok,
    false,
  );

  const relay = validateRoomServerMessage({
    t: 'room.relay',
    from: 1,
    kind: 'input',
    seq: 1,
    tick: 2,
    payload: { move: [1, 2] },
  });
  assert.equal(relay.ok, true, issueText(relay));

  assert.equal(validateRoomServerMessage({ t: 'room.paused', reason: 'host_offline', graceSeconds: 10 }).ok, true);
  assert.equal(validateRoomServerMessage({ t: 'room.error', code: 'room_full', message: 'full' }).ok, true);
  assert.equal(validateRoomServerMessage({ t: 'room.error', code: 'nope', message: 'x' }).ok, false);
  assert.equal(validateRoomServerMessage({ t: 'room.closed', reason: 'host_left' }).ok, true);
});

/* --------------------------------------------------------------- install */

const V1_HASH = hex('a');
const V2_HASH = hex('b');
const V3_HASH = hex('c');
const V4_HASH = hex('d');

function clock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

test('install switches active atomically and keeps previous + LKG', () => {
  const time = clock();
  const port = createMemoryInstallStorage();
  const mgr = new InstallManager(port, { now: time.now, maxCrashBeforeRollback: 2 });

  const r1 = mgr.install({ packId: 'com.p', version: '1.0.0', hash: V1_HASH, sizeBytes: 100 });
  assert.equal(r1.status, 'installed');
  assert.equal(r1.active, `1.0.0/${V1_HASH}`);
  assert.ok(port.read(`packs/com.p/1.0.0/${V1_HASH}.json`));
  mgr.markHealthy('com.p');
  assert.equal(mgr.loadState().packs['com.p'].lastKnownGood, `1.0.0/${V1_HASH}`);

  time.advance(1000);
  const r2 = mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 200 });
  assert.equal(r2.previous, `1.0.0/${V1_HASH}`);
  const slot = mgr.loadState().packs['com.p'];
  assert.equal(slot.active, `2.0.0/${V2_HASH}`);
  assert.equal(slot.previous, `1.0.0/${V1_HASH}`);
  assert.equal(slot.lastKnownGood, `1.0.0/${V1_HASH}`, 'LKG must not advance before markHealthy');
  assert.equal(slot.pending, `2.0.0/${V2_HASH}`);

  const again = mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 200 });
  assert.equal(again.status, 'already-installed');
  assert.equal(mgr.usageBytes(), 300);
});

test('crash counting auto-rolls back a not-yet-healthy version', () => {
  const time = clock();
  const port = createMemoryInstallStorage();
  const mgr = new InstallManager(port, { now: time.now, maxCrashBeforeRollback: 2 });
  mgr.install({ packId: 'com.p', version: '1.0.0', hash: V1_HASH, sizeBytes: 100 });
  mgr.markHealthy('com.p');
  mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 200 });

  const c1 = mgr.noteCrash('com.p');
  assert.equal(c1.rolledBack, false);
  assert.equal(c1.crashCount, 1);
  const c2 = mgr.noteCrash('com.p');
  assert.equal(c2.rolledBack, true);
  assert.equal(c2.active, `1.0.0/${V1_HASH}`);
  assert.equal(c2.restoredFrom, `1.0.0/${V1_HASH}`);
  const slot = mgr.loadState().packs['com.p'];
  assert.equal(slot.crashCount, 0);
  assert.equal(slot.pending, undefined);

  // a healthy version is never rolled back by crashes
  const c3 = mgr.noteCrash('com.p');
  assert.equal(c3.rolledBack, false);
  assert.equal(c3.active, `1.0.0/${V1_HASH}`);
});

test('markHealthy promotes the new active to LKG; onLaunch touches LRU and can rollback', () => {
  const time = clock();
  const port = createMemoryInstallStorage();
  const mgr = new InstallManager(port, { now: time.now, maxCrashBeforeRollback: 2 });
  mgr.install({ packId: 'com.p', version: '1.0.0', hash: V1_HASH, sizeBytes: 10 });
  mgr.markHealthy('com.p');
  time.advance(500);
  mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 10 });
  mgr.markHealthy('com.p');
  assert.equal(mgr.loadState().packs['com.p'].lastKnownGood, `2.0.0/${V2_HASH}`);

  const before = mgr.loadState().packs['com.p'].versions[`2.0.0/${V2_HASH}`].lastUsedAt;
  time.advance(500);
  const launched = mgr.onLaunch('com.p');
  assert.equal(launched.rolledBack, false);
  assert.equal(launched.active, `2.0.0/${V2_HASH}`);
  const after = mgr.loadState().packs['com.p'].versions[`2.0.0/${V2_HASH}`].lastUsedAt;
  assert.notEqual(before, after);

  const manual = mgr.rollback('com.p');
  assert.equal(manual.rolledBack, true);
  assert.equal(manual.active, `1.0.0/${V1_HASH}`);
  assert.equal(mgr.resolveActive('com.p').version, '1.0.0');
});

test('failed blob move leaves old active intact and state unchanged', () => {
  const base = createMemoryInstallStorage();
  let failNextMoveTo = null;
  const port = {
    ...base,
    move(from, to) {
      if (failNextMoveTo && to === failNextMoveTo) {
        failNextMoveTo = null;
        throw new Error('disk full');
      }
      return base.move(from, to);
    },
  };
  const mgr = new InstallManager(port);
  mgr.install({ packId: 'com.p', version: '1.0.0', hash: V1_HASH, sizeBytes: 100 });
  mgr.markHealthy('com.p');
  const stateBefore = base.read('state.json');

  failNextMoveTo = `packs/com.p/2.0.0/${V2_HASH}.json`;
  assert.throws(
    () => mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 100 }),
    /disk full/,
  );
  assert.equal(base.read('state.json'), stateBefore);
  assert.equal(mgr.resolveActive('com.p').version, '1.0.0');
  assert.equal(base.read(`packs/com.p/2.0.0/${V2_HASH}.json`), null);
  assert.equal(base.read(`staging/com.p-2.0.0-${V2_HASH}.tmp`), null);

  // failing the state commit also keeps the old active (payload blob is orphaned, GC cleans it)
  failNextMoveTo = 'state.json';
  assert.throws(
    () => mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 100 }),
    /disk full/,
  );
  assert.equal(mgr.resolveActive('com.p').version, '1.0.0');
});

test('invalid install input is rejected before touching storage', () => {
  const port = createMemoryInstallStorage();
  const mgr = new InstallManager(port);
  assert.throws(() => mgr.install({ packId: 'Bad Id', version: '1.0.0', hash: V1_HASH, sizeBytes: 1 }));
  assert.throws(() => mgr.install({ packId: 'com.p', version: '1.0', hash: V1_HASH, sizeBytes: 1 }));
  assert.throws(() => mgr.install({ packId: 'com.p', version: '1.0.0', hash: 'zz', sizeBytes: 1 }));
  assert.equal(port.dump()['state.json'], undefined);
});

test('GC evicts LRU inactive versions only and protects active/previous/LKG', () => {
  const time = clock();
  const port = createMemoryInstallStorage();
  const mgr = new InstallManager(port, { now: time.now });

  // v1 active+healthy (LKG), v2 active (previous v1), v3/v4 installed inactive
  mgr.install({ packId: 'com.p', version: '1.0.0', hash: V1_HASH, sizeBytes: 100 });
  mgr.markHealthy('com.p');
  time.advance(100);
  mgr.install({ packId: 'com.p', version: '2.0.0', hash: V2_HASH, sizeBytes: 100 });
  time.advance(100);
  mgr.install({ packId: 'com.p', version: '3.0.0', hash: V3_HASH, sizeBytes: 100 }, { makeActive: false });
  time.advance(100);
  mgr.install({ packId: 'com.p', version: '4.0.0', hash: V4_HASH, sizeBytes: 100 }, { makeActive: false });
  // touch v3 so v4 is the LRU candidate
  time.advance(100);
  mgr.install({ packId: 'com.p', version: '3.0.0', hash: V3_HASH, sizeBytes: 100 }, { makeActive: false });

  assert.equal(mgr.usageBytes(), 400);
  const result = mgr.gc({ maxBytes: 250 });
  assert.equal(result.removed.length, 2);
  assert.deepEqual(
    result.removed.map((item) => item.version),
    ['4.0.0', '3.0.0'],
  );
  assert.equal(result.freedBytes, 200);
  assert.equal(result.totalBytes, 200);
  assert.equal(port.read(`packs/com.p/4.0.0/${V4_HASH}.json`), null);
  assert.ok(port.read(`packs/com.p/1.0.0/${V1_HASH}.json`));
  assert.ok(port.read(`packs/com.p/2.0.0/${V2_HASH}.json`));
  const slot = mgr.loadState().packs['com.p'];
  assert.equal(slot.active, `2.0.0/${V2_HASH}`);
  assert.equal(slot.previous, `1.0.0/${V1_HASH}`);
  assert.equal(slot.lastKnownGood, `1.0.0/${V1_HASH}`);

  // budget already satisfied → no removals
  assert.equal(mgr.gc({ maxBytes: 1000 }).removed.length, 0);
});
