#!/usr/bin/env node
/**
 * Agent mode stage two (mobile) — a history row opens the session directly.
 *
 *   node apps/mobile/scripts/agent-history-open.test.mjs
 *
 * `src/agents/history.ts` is dependency-free, so node's type stripping loads it
 * as-is. The screen now hands the tap to {@link openHistorySession}, which must
 * never adopt: the id already is the session id `openSession(id)` takes. Pinned:
 *
 *   1. a tap issues **no** request of its own (in particular no POST to an
 *      adopt endpoint — the module no longer even exposes one);
 *   2. the row opens directly whether or not `state.sessions` already has it;
 *   3. a gone session (snapshot `false`) reports 「不在当前列表里」, never a copy;
 *   4. `adopting` / `adopted` / `adoptFailed` are gone from both languages.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const history = await import(pathToFileURL(path.join(srcDir, 'agents', 'history.ts')).href);
const { openHistorySession } = history;
const { MESSAGES } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

/** The screen's deps with a request recorder, so "no adopt" is provable. */
function plan({ known = new Set(), opens = [] } = {}) {
  const requests = [];
  return {
    requests,
    opens,
    deps: {
      isKnown: (id) => known.has(id),
      open: async (id) => {
        // The phone's `openSession(id)`: one snapshot read, no adopt.
        requests.push({ method: 'GET', path: `/api/sessions/${id}/snapshot` });
        opens.push(id);
        return true;
      },
    },
  };
}

test('a tap sends no adopt request — the row is the session', async () => {
  const { requests, opens, deps } = plan({ known: new Set(['ses_known']) });
  const outcome = await openHistorySession('ses_known', deps);

  assert.deepEqual(outcome, { kind: 'opened', known: true });
  assert.deepEqual(opens, ['ses_known']);
  assert.equal(
    requests.filter((request) => request.method === 'POST').length,
    0,
    'no POST at all',
  );
  assert.equal(
    requests.filter((request) => /\/sessions\/(adopt|import)$/.test(request.path)).length,
    0,
    'no …/sessions/adopt request',
  );
  // And the module cannot issue one: the adopt helpers are gone.
  assert.equal(history.historyAdoptPath, undefined);
  assert.equal(history.parseAdoptResult, undefined);
  assert.equal(history.planHistoryOpen, undefined);
});

test('a row missing from state.sessions still opens directly', async () => {
  const { requests, opens, deps } = plan();
  const outcome = await openHistorySession('ses_from_other_project', deps);

  assert.deepEqual(outcome, { kind: 'opened', known: false });
  assert.deepEqual(opens, ['ses_from_other_project'], 'one direct snapshot read');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/api/sessions/ses_from_other_project/snapshot');
});

test('a session the agent deleted reports the "not in the current list" copy', async () => {
  const outcome = await openHistorySession('ses_gone', {
    isKnown: () => false,
    open: () => false,
  });
  assert.deepEqual(outcome, { kind: 'missing', known: false });
  assert.match(MESSAGES['agents.history.missing'].zh, /会话不在当前列表里/);
  assert.match(MESSAGES['agents.history.missing'].zh, /可能已被 agent 删除/);
  assert.match(MESSAGES['agents.history.missing'].en, /not in the current list/i);
  assert.match(MESSAGES['agents.history.missing'].en, /deleted/i);
  // An empty id never opens anything.
  assert.deepEqual(await openHistorySession('', { isKnown: () => true, open: () => true }), {
    kind: 'missing',
    known: false,
  });
});

test('the three adopt copy keys are dead in both languages', () => {
  for (const key of ['agents.history.adopting', 'agents.history.adoptFailed', 'agents.history.adopted']) {
    assert.equal(MESSAGES[key], undefined, `${key} is a dead key`);
  }
  const keys = Object.keys(MESSAGES).filter((key) => key.startsWith('agents.history.'));
  assert.equal(
    keys.filter((key) => /adopt/i.test(key)).length,
    0,
    'no agents.history.* key still mentions adopt',
  );
  assert.match(MESSAGES['agents.history.title'].zh, /直接打开/);
  assert.match(MESSAGES['agents.history.title'].en, /opened directly/i);
});
