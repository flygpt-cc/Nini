#!/usr/bin/env node
/**
 * T842 — web/mobile policy decision parity (contract §48.4).
 *
 *   node apps/web/scripts/effective-policy-parity.test.mjs
 *
 * Both clients compile the same shared module
 * (`apps/mobile/src/sessions/effective-policy.ts`) through their thin wrappers:
 *
 *   - `apps/web/src/lib/sessionCreate.ts`  → `canCreateSession(caps, effective, transport)`
 *   - `apps/web/src/lib/projects.ts`       → `canSelectProject(caps, effective, transport)`
 *   - `apps/mobile/src/sessions/policy.ts` → `canCreateSession(caps, transport, effective)`
 *     / `canSelectProject(caps, transport, effective)`
 *
 * What is pinned:
 *
 *   1. with `/api/info.effective` present, every (capabilities × transport ×
 *      granted/denied bit) case returns the **same** answer on both clients —
 *      `effective` wins whether the transport is direct or relay;
 *   2. without `effective`, the legacy table agrees for `sessions.create`
 *      (including the §43.3 relayed-guest defaults) and for `projects.select`
 *      wherever the old daemons already agreed;
 *   3. the one intentional pre-T842 difference is named: a pre-policy daemon
 *      with no `projects.select` bit — the console was strict (T818), the phone
 *      assumed access once `projects.list` existed. Both stay byte-identical to
 *      today, and never differ once `effective` is present.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');

const pure = await compileForNode(
  [
    path.join(webDir, 'src/lib/sessionCreate.ts'),
    path.join(webDir, 'src/lib/projects.ts'),
    path.join(repoRoot, 'apps/mobile/src/sessions/policy.ts'),
  ],
  'nini-effective-policy-parity-',
);
test.after(() => pure.cleanup());

const webCreate = await pure.load('lib/sessionCreate.js');
const webProjects = await pure.load('lib/projects.js');
const mobilePolicy = await import(
  pathToFileURL(path.join(pure.outDir, 'apps/mobile/src/sessions/policy.js')).href
);

const CAPS_LEGACY = ['sessions.list', 'projects.list', 'agents.multi'];
const CAPS_SENTINEL = ['info.read', 'sessions.list', 'projects.list'];
const CAPS_GUEST = ['guest.policy', 'sessions.list', 'projects.list'];

const ASSERT_CASES = [
  ['legacy features', CAPS_LEGACY],
  ['policy sentinel (info.read)', CAPS_SENTINEL],
  ['relayed §43 guest', CAPS_GUEST],
  ['undefined (unhandshaked)', undefined],
];
const TRANSPORTS = [undefined, 'direct', 'relay'];
const EFFECTIVES = [
  undefined,
  null,
  {
    capabilities: ['sessions.list', 'projects.list', 'sessions.create', 'projects.select'],
    source: 'code',
  },
  { capabilities: ['sessions.list', 'projects.list'], source: 'default' },
  { capabilities: ['sessions.list', 'projects.list'], source: 'user' },
  { capabilities: ['sessions.list', 'projects.list', 'sessions.create'], source: 'host' },
];

test('T842 — with effective present, web and mobile agree on create/select for every input', () => {
  for (const effective of EFFECTIVES.filter(
    (value) => value && Array.isArray(value.capabilities),
  )) {
    for (const [label, caps] of ASSERT_CASES) {
      for (const transport of TRANSPORTS) {
        const webC = webCreate.canCreateSession(caps, effective, transport);
        const mobileC = mobilePolicy.canCreateSession(caps, transport, effective);
        assert.equal(
          webC,
          mobileC,
          `create mismatch: ${label} / ${transport} / ${JSON.stringify(effective)}`,
        );

        const webS = webProjects.canSelectProject(caps, effective, transport);
        const mobileS = mobilePolicy.canSelectProject(caps, transport, effective);
        assert.equal(
          webS,
          mobileS,
          `select mismatch: ${label} / ${transport} / ${JSON.stringify(effective)}`,
        );
      }
    }
  }
});

test('T842 — effective decides even when capabilities/transport would say otherwise', () => {
  const grant = {
    capabilities: ['sessions.list', 'projects.list', 'sessions.create', 'projects.select'],
    source: 'code',
  };
  const deny = { capabilities: ['sessions.list', 'projects.list'], source: 'default' };
  for (const transport of ['direct', 'relay']) {
    for (const [label, caps] of ASSERT_CASES) {
      assert.equal(
        webCreate.canCreateSession(caps, grant, transport),
        true,
        `web grant create ${label}`,
      );
      assert.equal(
        mobilePolicy.canCreateSession(caps, transport, grant),
        true,
        `mobile grant create ${label}`,
      );
      assert.equal(
        webCreate.canCreateSession(caps, deny, transport),
        false,
        `web deny create ${label}`,
      );
      assert.equal(
        mobilePolicy.canCreateSession(caps, transport, deny),
        false,
        `mobile deny create ${label}`,
      );
      assert.equal(
        webProjects.canSelectProject(caps, grant, transport),
        true,
        `web grant select ${label}`,
      );
      assert.equal(
        mobilePolicy.canSelectProject(caps, transport, grant),
        true,
        `mobile grant select ${label}`,
      );
    }
  }
});

test('T842 — without effective, sessions.create matches today on both clients', () => {
  for (const [label, caps] of ASSERT_CASES) {
    for (const transport of TRANSPORTS) {
      const webC = webCreate.canCreateSession(caps, undefined, transport);
      const mobileC = mobilePolicy.canCreateSession(caps, transport, undefined);
      assert.equal(webC, mobileC, `legacy create mismatch: ${label} / ${transport}`);
    }
  }
  // The legacy table itself, in one place.
  const expected = [
    [CAPS_LEGACY, 'direct', true],
    [CAPS_LEGACY, 'relay', true],
    [CAPS_SENTINEL, 'direct', false],
    [CAPS_SENTINEL, 'relay', false],
    [CAPS_GUEST, 'direct', true],
    [CAPS_GUEST, 'relay', false],
    [[...CAPS_GUEST, 'sessions.create'], 'relay', true],
    [undefined, 'relay', true],
  ];
  for (const [caps, transport, want] of expected) {
    assert.equal(webCreate.canCreateSession(caps, undefined, transport), want, `web ${caps}`);
    assert.equal(mobilePolicy.canCreateSession(caps, transport, undefined), want, `mobile ${caps}`);
  }
});

test('T842 — without effective, projects.select matches today (one named legacy difference)', () => {
  // Where the old clients already agreed: the policy-snapshot sentinel denies,
  // an unknown capability list denies on the phone (no `projects.list`) and on
  // the console (strict bit); a relayed §43 guest is denied by both.
  for (const caps of [CAPS_SENTINEL, undefined]) {
    for (const transport of TRANSPORTS) {
      assert.equal(
        webProjects.canSelectProject(caps, undefined, transport),
        mobilePolicy.canSelectProject(caps, transport, undefined),
        `legacy select mismatch: ${caps} / ${transport}`,
      );
    }
  }
  for (const transport of TRANSPORTS) {
    assert.equal(webProjects.canSelectProject(CAPS_GUEST, undefined, transport), false);
    if (transport === 'relay') {
      assert.equal(mobilePolicy.canSelectProject(CAPS_GUEST, 'relay', undefined), false);
    }
  }
  // Explicit bit wins on both.
  for (const transport of TRANSPORTS) {
    assert.equal(
      webProjects.canSelectProject([...CAPS_LEGACY, 'projects.select'], undefined, transport),
      true,
    );
    assert.equal(
      mobilePolicy.canSelectProject([...CAPS_LEGACY, 'projects.select'], transport, undefined),
      true,
    );
  }
  // The one pre-T842 quirk, kept byte-identical: a non-relay / pre-§43 peer
  // with `projects.list` but no `projects.select` bit. The console was strict
  // (T818), the phone allowed once list existed.
  for (const caps of [CAPS_LEGACY, CAPS_GUEST]) {
    for (const transport of [undefined, 'direct']) {
      assert.equal(webProjects.canSelectProject(caps, undefined, transport), false, `web ${caps}`);
      assert.equal(
        mobilePolicy.canSelectProject(caps, transport, undefined),
        true,
        `mobile ${caps}`,
      );
    }
  }
  // A relayed §43 guest (`guest.policy`) is denied on both (default matrix).
  assert.equal(webProjects.canSelectProject(CAPS_GUEST, undefined, 'relay'), false);
  assert.equal(mobilePolicy.canSelectProject(CAPS_GUEST, 'relay', undefined), false);
});
