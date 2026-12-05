#!/usr/bin/env node
/**
 * Contract §23 (approval scopes) — mobile reducer regression, no device.
 *
 *   node apps/mobile/scripts/permission-policy.test.mjs
 *
 * The phone must treat `permission.resolved{by:"policy"}` as "already granted",
 * not as a pending request and not as a rejection:
 *
 *   - the approval bar for that id is removed (nothing left for the user to tap);
 *   - a one-line notice says which scope was honoured;
 *   - a human approval (`by:"web"`) still leaves no notice, and a §21 timeout
 *     still reads as a system denial.
 *
 * `reducer.ts` uses extensionless relative imports and a package alias, so it is
 * emitted with `tsc` into a temp dir and the `@nini/sdk-ts` value import is
 * stubbed there (the test only needs PROTOCOL_VERSION).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const repoRoot = path.resolve(mobileDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-policy-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(mobileDir, 'src/store/reducer.ts'),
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

// Hermetic stub: the emitted reducer only reads PROTOCOL_VERSION from the alias.
const stubDir = path.join(outDir, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(stubDir, { recursive: true });
writeFileSync(
  path.join(stubDir, 'package.json'),
  JSON.stringify({ name: '@nini/sdk-ts', version: '0.0.0-test', main: 'index.js' }),
);
writeFileSync(
  path.join(stubDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

const { applyEvent, initialChatState } = await import(
  pathToFileURL(path.join(outDir, 'store/reducer.js')).href
);
const { policyPermissionText } = await import(
  pathToFileURL(path.join(outDir, 'store/permission.js')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

const REQUEST = {
  id: 'req_policy',
  session: 'ses_1',
  message_id: 'msg_a',
  tool: 'bash',
  title: '跑 ls',
  payload: { command: 'ls' },
  created_at: '2026-12-03T10:00:00.000Z',
};

const withRequest = () => ({ ...initialChatState, permissions: [REQUEST] });

const resolved = (data) => ({
  v: 1,
  seq: 2,
  ts: '2026-12-03T10:00:01.000Z',
  type: 'permission.resolved',
  session: 'ses_1',
  data,
});

test('policy wording names the scope, tool and count', () => {
  assert.equal(policyPermissionText('bash', 'turn'), '已按「本回合」授权自动放行 bash ×1');
  assert.equal(policyPermissionText('bash', 'session', 12), '已按「本会话」授权自动放行 bash ×12');
  assert.equal(policyPermissionText('*', 'turn', 2), '已按「本轮全部」授权自动放行 全部工具 ×2');
});

test('by="policy" removes the approval bar and leaves a quiet notice', () => {
  const state = applyEvent(
    withRequest(),
    resolved({
      request_id: 'req_policy',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  );
  assert.equal(state.permissions.length, 0, 'no approval bar may remain');
  assert.ok(state.lastNotice, 'a notice is shown');
  assert.equal(state.lastNotice.text, '已按「本回合」授权自动放行 bash ×1');
  assert.equal(state.lastNotice.reason, 'policy');
});

test('repeated policy approvals of one tool fold into a count, not new lines', () => {
  let state = withRequest();
  for (let index = 0; index < 5; index += 1) {
    state = applyEvent(state, {
      ...resolved({
        request_id: index === 0 ? 'req_policy' : `req_auto_${index}`,
        decision: 'allow',
        by: 'policy',
        scope: 'session',
        tool: 'bash',
      }),
      seq: 2 + index,
    });
  }
  assert.equal(state.lastNotice.text, '已按「本会话」授权自动放行 bash ×5');
  assert.equal(
    Object.values(state.policyCounts).reduce((a, b) => a + b, 0),
    5,
  );
});

test('a new user turn restarts the count', () => {
  let state = applyEvent(
    withRequest(),
    resolved({
      request_id: 'req_policy',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
  );
  state = applyEvent(state, {
    v: 1,
    seq: 3,
    ts: '2026-12-03T10:00:02.000Z',
    type: 'message.created',
    session: 'ses_1',
    data: {
      message: {
        id: 'msg_turn2',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-03T10:00:02.000Z',
      },
    },
  });
  state = applyEvent(state, {
    ...resolved({
      request_id: 'req_next',
      decision: 'allow',
      by: 'policy',
      scope: 'turn',
      tool: 'bash',
    }),
    seq: 4,
  });
  assert.equal(state.lastNotice.text, '已按「本回合」授权自动放行 bash ×1');
});

test('a human approval drops the bar without any policy notice', () => {
  const state = applyEvent(
    withRequest(),
    resolved({ request_id: 'req_policy', decision: 'allow', by: 'web' }),
  );
  assert.equal(state.permissions.length, 0);
  assert.equal(state.lastNotice, null);
});

test('§21 timeouts still read as a system denial, not a policy grant', () => {
  const state = applyEvent(
    withRequest(),
    resolved({ request_id: 'req_policy', decision: 'deny', by: 'system', reason: 'timeout' }),
  );
  assert.equal(state.permissions.length, 0);
  assert.equal(state.lastNotice.text, '系统超时，已自动拒绝该操作');
});
