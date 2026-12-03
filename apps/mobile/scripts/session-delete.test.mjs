#!/usr/bin/env node
/**
 * Session deletion: confirm copy, "404 is success", and leaving the session.
 *
 *   node apps/mobile/scripts/session-delete.test.mjs
 *
 * The native chrome (`ActionSheetIOS` / `Alert`) cannot run off-device, so the
 * parts that can regress silently are compiled from the real sources and driven
 * here:
 *
 *   1. the confirm copy — idle vs. running (abort + queue warning);
 *   2. `DELETE /api/sessions/{id}` path encoding;
 *   3. 200/204/404 all remove the row, 5xx/offline do not;
 *   4. which session the shell opens once the current one is gone;
 *   5. the reducer drops *every* per-session map (messages, queue, history,
 *      approvals, turn key, policy counts) on the local action and on the
 *      `session.deleted` event.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-delete-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const tsconfigPath = path.join(outDir, 'tsconfig.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        outDir: path.join(outDir, 'build'),
        rootDir: repoRoot,
        module: 'commonjs',
        moduleResolution: 'node',
        target: 'es2022',
        lib: ['es2022', 'dom'],
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        ignoreDeprecations: '6.0',
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
      },
      files: [
        path.join(appRoot, 'src', 'sessions', 'delete.ts'),
        path.join(appRoot, 'src', 'store', 'reducer.ts'),
      ],
    },
    null,
    2,
  ),
);

console.log(`[build] tsc -> ${path.join(outDir, 'build')}`);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build');
// The SDK compiles its crypto helpers too (they import `@noble/*`), so the
// emitted tree must be able to resolve the workspace's installed packages.
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
// `src/api/types.ts` re-exports `PROTOCOL_VERSION` at runtime, so the compiled
// reducer needs to resolve `@nini/sdk-ts` (the app gets this from Metro/tsconfig
// paths; node needs a real module). Point it at the SDK sources `tsc` just
// compiled under the same `rootDir`.
const sdkShim = path.join(buildRoot, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkShim, { recursive: true });
writeFileSync(
  path.join(sdkShim, 'package.json'),
  JSON.stringify({
    name: '@nini/sdk-ts',
    version: '0.0.0-test',
    main: '../../../packages/nini-sdk-ts/src/index.js',
  }),
);

const require = createRequire(import.meta.url);
const {
  deleteFailureMessage,
  deleteSessionCopy,
  deleteSessionOnServer,
  isDeleteAccepted,
  nextSessionIdAfterDelete,
  sessionDeletePath,
} = require(path.join(buildRoot, 'apps/mobile/src/sessions/delete.js'));
const { chatReducer, initialChatState } = require(
  path.join(buildRoot, 'apps/mobile/src/store/reducer.js'),
);
const { setLang } = require(path.join(buildRoot, 'apps/mobile/src/i18n.js'));

/* --------------------------------------------------------------- fixtures */

function session(id, updatedAt, status = 'idle') {
  return {
    id,
    title: `title-${id}`,
    cwd: '~/demo',
    model: 'nini-echo',
    status,
    created_at: '2026-12-03T10:00:00.000Z',
    updated_at: updatedAt,
  };
}

function apiError(status, code) {
  const error = new Error(`${status} ${code}`);
  error.status = status;
  error.code = code;
  return error;
}

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    transport: {
      async request(method, path, body) {
        calls.push({ method, path, body });
        return handler(method, path, body);
      },
    },
  };
}

const stateWith = (sessions, extra = {}) => ({
  ...initialChatState,
  sessions: Object.fromEntries(sessions.map((item) => [item.id, item])),
  ...extra,
});

/* ------------------------------------------------------------------ copy */

test('confirm copy: title names the session, body says permanent, buttons are cancel/delete', () => {
  setLang('zh');
  const copy = deleteSessionCopy('demo: add retry', false);
  assert.equal(copy.title, '删除会话「demo: add retry」？');
  assert.match(copy.message, /永久删除/);
  assert.match(copy.message, /消息/);
  assert.match(copy.message, /工具记录/);
  assert.match(copy.message, /审批/);
  assert.match(copy.message, /无法恢复/);
  assert.equal(copy.cancel, '取消');
  assert.equal(copy.confirm, '永久删除');
  assert.ok(!/正在运行/.test(copy.message), 'an idle session has no running warning');
});

test('confirm copy: a running session warns that the turn is aborted and the queue cleared', () => {
  setLang('zh');
  const copy = deleteSessionCopy('busy', true);
  assert.match(copy.message, /正在运行/);
  assert.match(copy.message, /中止当前回合/);
  assert.match(copy.message, /清空队列/);
  // The permanent-delete sentence is still there — the warning is additive.
  assert.match(copy.message, /无法恢复/);
});

test('confirm copy follows the UI language', () => {
  setLang('en');
  const copy = deleteSessionCopy('demo', true);
  assert.equal(copy.title, 'Delete the session “demo”?');
  assert.match(copy.message, /permanently deletes/);
  assert.match(copy.message, /aborts the current turn/);
  assert.equal(copy.cancel, 'Cancel');
  assert.equal(copy.confirm, 'Delete forever');
  setLang('zh');
});

/* --------------------------------------------------------------- wire path */

test('the delete path encodes the session id exactly once', () => {
  assert.equal(sessionDeletePath('ses_abc'), '/api/sessions/ses_abc');
  assert.equal(sessionDeletePath('a/b c'), '/api/sessions/a%2Fb%20c');
});

test('200 / 204 / 404 all remove the row; 5xx and transport errors do not', () => {
  assert.equal(isDeleteAccepted(200), true);
  assert.equal(isDeleteAccepted(204), true);
  assert.equal(isDeleteAccepted(404), true);
  // Relay errors may carry the code without a numeric status.
  assert.equal(isDeleteAccepted(404, 'not_found'), true);
  assert.equal(isDeleteAccepted(null, 'not_found'), true);
  assert.equal(isDeleteAccepted(500), false);
  assert.equal(isDeleteAccepted(409), false);
  assert.equal(isDeleteAccepted(0), false);
  assert.equal(isDeleteAccepted(null), false);
});

test('deleteSessionOnServer: 200 succeeds, 404 is success (already gone), 500 fails', async () => {
  const ok = fakeClient(async () => ({ ok: true }));
  assert.deepEqual(await deleteSessionOnServer(ok, 'ses_1'), { ok: true, missing: false });
  assert.deepEqual(ok.calls, [{ method: 'DELETE', path: '/api/sessions/ses_1', body: undefined }]);

  const missing = fakeClient(async () => {
    throw apiError(404, 'not_found');
  });
  assert.deepEqual(await deleteSessionOnServer(missing, 'ses_1'), { ok: true, missing: true });

  const broken = fakeClient(async () => {
    throw apiError(500, 'internal');
  });
  const outcome = await deleteSessionOnServer(broken, 'ses_1');
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.status, 500);

  // Offline: no status at all, still a failure (the row must stay).
  const offline = fakeClient(async () => {
    throw new Error('network_error');
  });
  assert.equal((await deleteSessionOnServer(offline, 'ses_1')).ok, false);
  assert.equal(deleteFailureMessage({ message: 'boom' }), 'boom');
});

/* --------------------------------------------------- choosing the next one */

test('deleting the open session moves to the newest remaining one', () => {
  const sessions = [session('a', '2026-12-03T12:00:00Z'), session('b', '2026-12-03T11:00:00Z')];
  assert.equal(nextSessionIdAfterDelete(sessions, 'a', 'a'), 'b');
  // Deleting another row keeps the open conversation.
  assert.equal(nextSessionIdAfterDelete(sessions, 'b', 'a'), 'a');
  // Deleting the last one leaves nothing to open.
  assert.equal(nextSessionIdAfterDelete([session('a', '2026-12-03T12:00:00Z')], 'a', 'a'), null);
  // Nothing open: the newest remaining row is the natural target.
  assert.equal(nextSessionIdAfterDelete(sessions, 'a', null), 'b');
});

/* ------------------------------------------------------------- reducer */

function populated() {
  return {
    ...stateWith([session('a', '2026-12-03T12:00:00Z'), session('b', '2026-12-03T11:00:00Z')]),
    messages: {
      a: [{ id: 'm_a', session: 'a', role: 'user', created_at: '', parts: [] }],
      b: [{ id: 'm_b', session: 'b', role: 'user', created_at: '', parts: [] }],
    },
    queues: {
      a: [{ queue_id: 'q_a', position: 1, text: 'queued', created_at: '' }],
      b: [],
    },
    history: {
      a: { hasMore: true, oldestSeq: 3, loading: false },
      b: { hasMore: false, oldestSeq: null, loading: false },
    },
    permissions: [
      { id: 'p_a', session: 'a', tool: 'write', input: {}, created_at: '' },
      { id: 'p_b', session: 'b', tool: 'write', input: {}, created_at: '' },
    ],
    turnKey: { a: 'm_a', b: 'm_b' },
    policyCounts: { 'a|m_a|write|turn': 2, 'b|m_b|write|turn': 1 },
  };
}

function assertDropped(state, id, survivor) {
  assert.equal(state.sessions[id], undefined, `sessions.${id} removed`);
  assert.equal(state.messages[id], undefined, `messages.${id} removed`);
  assert.equal(state.queues[id], undefined, `queues.${id} removed`);
  assert.equal(state.history[id], undefined, `history.${id} removed`);
  assert.equal(state.turnKey[id], undefined, `turnKey.${id} removed`);
  assert.equal(
    state.permissions.some((item) => item.session === id),
    false,
    'approvals of the deleted session removed',
  );
  assert.equal(
    Object.keys(state.policyCounts).some((key) => key.startsWith(`${id}|`)),
    false,
    'policy counters of the deleted session removed',
  );
  // The other session is untouched.
  assert.ok(state.sessions[survivor]);
  assert.ok(state.messages[survivor]);
  assert.ok(state.permissions.some((item) => item.session === survivor));
  assert.equal(state.policyCounts[`${survivor}|m_${survivor}|write|turn`], 1);
}

test('reducer: the local session-deleted action drops every per-session map', () => {
  const next = chatReducer(populated(), { type: 'session-deleted', sessionId: 'a' });
  assertDropped(next, 'a', 'b');
});

test('reducer: the session.deleted event does the same (other clients / service)', () => {
  const next = chatReducer(populated(), {
    type: 'event',
    event: {
      v: 1,
      seq: 9,
      ts: '2026-12-03T12:00:00Z',
      type: 'session.deleted',
      data: { session_id: 'a' },
    },
  });
  assertDropped(next, 'a', 'b');
});

test('reducer: deleting an unknown session is a no-op (idempotent event + action)', () => {
  const state = populated();
  const once = chatReducer(state, { type: 'session-deleted', sessionId: 'a' });
  assert.equal(chatReducer(once, { type: 'session-deleted', sessionId: 'a' }), once);
  assert.equal(chatReducer(state, { type: 'session-deleted', sessionId: 'nope' }), state);
});
