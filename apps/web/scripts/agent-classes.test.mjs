#!/usr/bin/env node
/**
 * T729 — `toAgentClasses` (ADR `20261212-t694-agent-sessions-local-db-adr.md`
 * §v2.1-1): the `/api/agents` catalogue → `AgentClassMap` mapping the rebuild
 * gate reads.
 *
 *   node apps/web/scripts/agent-classes.test.mjs
 *
 * Three answers are pinned here, because they are the difference between "an
 * offline agent keeps its transcripts" and "the local database tombstones
 * everything it cannot classify":
 *
 *   1. no catalogue / no rows / every row without a transport ⇒ `null`
 *      (= **unknown**; the package refuses the rebuild);
 *   2. the row whose transport *is* the core transport is excluded (that id is
 *      the core profile id — never the transport string — which is exactly the
 *      comparison §v2.1-1 forbids doing against `doc.agent`);
 *   3. a row with `transport: null` (an older daemon) stays on the **protected**
 *      side: missing a purge is recoverable, losing a body is not.
 *
 * Wired into `apps/web`'s `test` chain (appended after `hosts.test.mjs`).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/agentClasses.ts')],
  'nini-web-agent-classes-',
);
test.after(() => build.cleanup());
const { toAgentClasses } = await build.load('lib/agentClasses.js');

const catalogue = (items) => ({ items, default: items[0]?.id ?? '' });
const row = (id, transport) => ({ id, name: id, transport, default: false, running: true });

test('no catalogue, no rows, or no transports at all ⇒ unknown (null), never "everything is core"', () => {
  assert.equal(toAgentClasses(null), null);
  assert.equal(toAgentClasses(undefined), null);
  assert.equal(toAgentClasses(catalogue([])), null);
  assert.equal(toAgentClasses(catalogue([row('nini', null), row('old', null)])), null);
});

test('the core transport row is excluded, agent transports are included', () => {
  const classes = toAgentClasses(
    catalogue([row('nini', 'core'), row('workbuddy', 'stdio'), row('legacy', null)]),
  );
  assert.ok(classes, 'a usable catalogue never answers null');
  assert.equal(classes.nonCore.has('nini'), false, 'the core profile id is not protected');
  assert.equal(classes.nonCore.has('workbuddy'), true);
});

test('transport: null is protected (older daemon ⇒ miss a purge, never lose a body)', () => {
  const classes = toAgentClasses(catalogue([row('nini', 'core'), row('legacy', null)]));
  assert.equal(classes.nonCore.has('legacy'), true, 'null transport ⇒ non-core side');
});
