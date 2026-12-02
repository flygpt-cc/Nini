#!/usr/bin/env node
/**
 * Contract §23 (approval scopes) — web-side regression, no browser.
 *
 *   node apps/web/scripts/permission-scope.test.mjs
 *
 * Covers the three things a wrong implementation would silently get wrong:
 *
 *  1. the keyboard map (`y / t / A / n / Esc`) matches the CLI, and a bare `a`
 *     never widens an approval to every tool;
 *  2. `buildPermissionBody` never emits an out-of-contract scope (the service
 *     answers 422) and keeps a `once` allow byte-identical to the v1 body;
 *  3. the reducer treats `permission.resolved{by:"policy"}` as a quiet
 *     transcript line — it removes the request, adds a policy notice and does
 *     *not* raise a toast.
 *
 * `events.ts` uses extensionless relative imports, so it is emitted with the
 * workspace `tsc` first (same trick as `store-reducer.test.mjs`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-scope-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/store/events.ts'),
    path.join(webDir, 'src/lib/permissionScope.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { applyEvents } = await import(pathToFileURL(path.join(outDir, 'store/events.js')).href);
const { buildPermissionBody, permissionKeyAction, policyNoticeText, turnApprovalLabel } =
  await import(pathToFileURL(path.join(outDir, 'lib/permissionScope.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* --------------------------------------------------------------- keyboard */

test('keyboard map matches the CLI (y / t / A / n / Esc)', () => {
  assert.equal(permissionKeyAction('y'), 'allow-once');
  assert.equal(permissionKeyAction('Y'), 'allow-once');
  assert.equal(permissionKeyAction('t'), 'allow-turn');
  assert.equal(permissionKeyAction('T'), 'allow-turn');
  assert.equal(permissionKeyAction('n'), 'deny');
  assert.equal(permissionKeyAction('N'), 'deny');
  assert.equal(permissionKeyAction('Escape'), 'close');
  assert.equal(permissionKeyAction('A'), 'allow-turn-all');
  assert.equal(permissionKeyAction('a', true), 'allow-turn-all');
});

test('a bare `a` never widens the approval, and unrelated keys are ignored', () => {
  assert.equal(permissionKeyAction('a'), null);
  assert.equal(permissionKeyAction('Enter'), null);
  assert.equal(permissionKeyAction(' '), null);
  assert.equal(permissionKeyAction('x'), null);
});

/* ------------------------------------------------------------------ body */

test('allow once keeps the v1 body (no scope field)', () => {
  assert.deepEqual(buildPermissionBody('allow', 'once', 'bash'), {
    decision: 'allow',
    by: 'web',
  });
});

test('scoped allows carry scope + the tool they cover', () => {
  assert.deepEqual(buildPermissionBody('allow', 'turn', 'bash'), {
    decision: 'allow',
    by: 'web',
    scope: 'turn',
    tool: 'bash',
  });
  assert.deepEqual(buildPermissionBody('allow', 'turn', '*'), {
    decision: 'allow',
    by: 'web',
    scope: 'turn',
    tool: '*',
  });
  assert.deepEqual(buildPermissionBody('allow', 'session', 'write'), {
    decision: 'allow',
    by: 'web',
    scope: 'session',
    tool: 'write',
  });
});

test('deny grants nothing, and an invalid scope is never emitted', () => {
  assert.deepEqual(buildPermissionBody('deny', 'turn', 'bash'), {
    decision: 'deny',
    by: 'web',
  });
  // @ts-expect-error — runtime guard for a caller that lost type narrowing.
  const forged = buildPermissionBody('allow', 'forever', 'bash');
  assert.equal(forged.decision, 'allow');
  assert.equal('scope' in forged, false, 'an out-of-contract scope must be dropped');
});

/* ---------------------------------------------------------------- wording */

test('policy notice wording names the scope and the tool', () => {
  assert.equal(policyNoticeText('bash', 'turn'), '已按本轮授权放行 bash');
  assert.equal(policyNoticeText('bash', 'session'), '已按本会话授权放行 bash');
  assert.equal(policyNoticeText('*', 'turn'), '已按本轮授权放行 全部工具');
  assert.equal(policyNoticeText(undefined, 'once'), '已按授权放行 该操作');
});

test('turn label counts from 1 and handles a cold store', () => {
  assert.equal(turnApprovalLabel(1), '本回合第 1 个审批');
  assert.equal(turnApprovalLabel(3), '本回合第 3 个审批');
  assert.equal(turnApprovalLabel(0), '本回合第 1 个审批');
  assert.equal(turnApprovalLabel(Number.NaN), '本回合第 1 个审批');
});

/* --------------------------------------------------------------- reducer */

const emptyState = () => ({
  lastSeq: 0,
  sessions: {},
  sessionOrder: [],
  activeSessionId: undefined,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  policyNotices: [],
  turnPermissionCount: {},
  historyLoaded: {},
  history: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
});

let seq = 0;
const envelope = (type, data, session = 'ses_1') => {
  seq += 1;
  return {
    v: 1,
    seq,
    ts: new Date(2026, 11, 3, 10, 0, seq % 60).toISOString(),
    type,
    session,
    data,
  };
};

const apply = (state, events) => {
  const { patch } = applyEvents(state, events);
  return patch ? { ...state, ...patch } : state;
};

const requested = (id) =>
  envelope('permission.requested', {
    request: {
      id,
      session: 'ses_1',
      message_id: 'msg_a',
      tool: 'bash',
      title: `跑 ${id}`,
      payload: { command: 'ls' },
      created_at: '2026-12-03T10:00:00.000Z',
    },
  });

test('the turn approval counter increments per request and resets on a new user turn', () => {
  let state = emptyState();
  state = apply(state, [requested('req_1'), requested('req_2')]);
  assert.equal(state.turnPermissionCount.ses_1, 2);

  state = apply(state, [
    envelope('message.created', {
      message: {
        id: 'msg_u2',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-03T10:05:00.000Z',
      },
    }),
    requested('req_3'),
  ]);
  assert.equal(state.turnPermissionCount.ses_1, 1);
});

test('by="policy" is a quiet transcript line: no toast, request removed', () => {
  let state = emptyState();
  state = apply(state, [requested('req_policy')]);
  assert.equal(state.permissions.length, 1);

  state = apply(state, [
    envelope('permission.resolved', {
      request_id: 'req_policy',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  ]);

  assert.equal(
    state.permissions.filter((entry) => !entry.decision).length,
    0,
    'the request must leave the pending queue',
  );
  assert.equal(state.permissions[0].scope, 'turn');
  assert.equal(state.permissions[0].tool, 'bash');
  assert.equal(state.policyNotices.length, 1, 'a policy notice is recorded');
  assert.equal(state.policyNotices[0].tool, 'bash');
  assert.equal(state.policyNotices[0].scope, 'turn');
  assert.equal(state.policyNotices[0].session, 'ses_1');
  assert.equal(state.toasts.length, 0, 'a policy approval must not interrupt with a toast');
});

test('a policy grant with a never-requested id still leaves a notice (real §23 shape)', () => {
  // The service announces a policy approval with a *fresh* request id — the
  // request was never shown to anyone, so there is no entry to update.
  const state = apply(emptyState(), [
    envelope('permission.resolved', {
      request_id: 'perm_brand_new',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  ]);
  assert.equal(state.permissions.length, 0);
  assert.equal(state.policyNotices.length, 1);
  assert.equal(state.policyNotices[0].session, 'ses_1');
  assert.equal(state.policyNotices[0].tool, 'bash');
  assert.equal(state.toasts.length, 0);
});

test('a human decision still shows the record toast, never a policy notice', () => {
  let state = emptyState();
  state = apply(state, [requested('req_web')]);
  state = apply(state, [
    envelope('permission.resolved', {
      request_id: 'req_web',
      decision: 'allow',
      by: 'web',
    }),
  ]);
  assert.equal(state.policyNotices.length, 0);
  assert.ok(
    state.toasts.some((toast) => toast.text.includes('web 允许')),
    JSON.stringify(state.toasts),
  );
});
