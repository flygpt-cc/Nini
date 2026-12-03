#!/usr/bin/env node
/**
 * `409 session_busy` on the phone: copy inputs + the one-retry recovery.
 *
 *   node apps/mobile/scripts/session-busy.test.mjs
 *
 * What must hold:
 *   1. the service body becomes "running for N s" copy, never `HTTP 409`;
 *   2. `running_ms` 0/missing means a *stale* row → `force-idle` then retry once;
 *   3. a live turn is never force-idled and never retried;
 *   4. any other failure is left to the generic error path.
 *
 * `src/api/session-busy.ts` has no imports, so node's type stripping runs it.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '..', 'src');

const { sessionBusyFrom, promptWithRecovery } = await import(
  pathToFileURL(path.join(srcDir, 'api', 'session-busy.ts')).href
);

function busyError(runningMs) {
  return {
    status: 409,
    code: 'session_busy',
    message: 'a turn is still running for this session',
    body: { code: 'session_busy', message: 'a turn is still running', running_ms: runningMs },
  };
}

function fakeClient(attempts) {
  const calls = [];
  let index = 0;
  const client = {
    transport: {
      async request(method, url) {
        calls.push({ kind: 'request', method, url });
      },
    },
    async prompt(sessionId, text) {
      calls.push({ kind: 'prompt', sessionId, text });
      const outcome = attempts[index++];
      if (outcome instanceof Error) throw outcome;
      if (outcome) throw outcome.error;
      return 'msg_1';
    },
  };
  return { client, calls };
}

test('a busy body reports seconds and is not flagged stale while a turn is live', () => {
  const info = sessionBusyFrom(busyError(12500));
  assert.equal(info.seconds, 13); // rounded
  assert.equal(info.stale, false);
});

test('a busy body without running_ms is stale (status row nobody reset)', () => {
  assert.equal(sessionBusyFrom(busyError(undefined)).stale, true);
  assert.equal(sessionBusyFrom(busyError(0)).stale, true);
});

test('other failures are not classified as busy', () => {
  assert.equal(sessionBusyFrom({ status: 409, code: 'prompt_key_conflict' }), null);
  assert.equal(sessionBusyFrom({ status: 500, code: 'agent_error' }), null);
  assert.equal(sessionBusyFrom(new Error('boom')), null);
  assert.equal(sessionBusyFrom(null), null);
});

test('a stale busy row is force-idled and the prompt is retried exactly once', async () => {
  const { client, calls } = fakeClient([{ error: busyError(0) }, null]);
  await promptWithRecovery(client, 'ses_1', 'hello');
  assert.deepEqual(
    calls.map((call) => call.kind),
    ['prompt', 'request', 'prompt'],
  );
  assert.equal(calls[1].url, '/api/sessions/ses_1/force-idle');
  assert.equal(calls[2].text, 'hello');
});

test('a live turn is reported, not force-idled and not retried', async () => {
  const { client, calls } = fakeClient([{ error: busyError(4200) }]);
  await assert.rejects(
    () => promptWithRecovery(client, 'ses_1', 'hello'),
    (error) => {
      assert.equal(sessionBusyFrom(error).seconds, 4);
      return true;
    },
  );
  assert.deepEqual(
    calls.map((call) => call.kind),
    ['prompt'],
  );
});

test('force-idle itself failing (a live turn) does not hide the retry outcome', async () => {
  const { client, calls } = fakeClient([{ error: busyError(0) }, null]);
  client.transport.request = async (method, url) => {
    calls.push({ kind: 'request', method, url });
    throw new Error('409 still busy');
  };
  await promptWithRecovery(client, 'ses_1', 'hello');
  assert.deepEqual(
    calls.map((call) => call.kind),
    ['prompt', 'request', 'prompt'],
  );
});
