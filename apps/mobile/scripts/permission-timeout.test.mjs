#!/usr/bin/env node
/**
 * Contract §21 wording check for the mobile app.
 *
 *   node apps/mobile/scripts/permission-timeout.test.mjs
 *
 * `src/store/permission.ts` is dependency-free TypeScript, but it reads its
 * wording from `src/i18n.ts` through an extensionless import — which node's type
 * stripping cannot resolve — so both are emitted with the workspace `tsc` first
 * (same trick as `permission-policy.test.mjs`). The reducer wires the helper to
 * `lastNotice` and is covered by `tsc --noEmit` + the expo export smoke build.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const repoRoot = path.resolve(mobileDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-timeout-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(mobileDir, 'src/store/permission.ts'),
    path.join(mobileDir, 'src/i18n.ts'),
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

const { isExternalDecision, isSystemDecision, permissionToolLabel, systemPermissionText } = await import(
  pathToFileURL(path.join(outDir, 'store/permission.js')).href
);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

test('timeout is announced as a system decision, never as a client approval', () => {
  assert.equal(isSystemDecision('system'), true);
  assert.equal(isSystemDecision('cli'), false);

  const text = systemPermissionText('timeout');
  assert.equal(text, '系统超时，已自动拒绝该操作');
  assert.ok(text.includes('系统超时'));
  assert.ok(!text.includes('cli'));
});

test('other system reasons stay distinguishable', () => {
  assert.equal(systemPermissionText('client_lost'), '审批端已断开，系统已拒绝该操作');
  assert.equal(systemPermissionText('policy'), '策略不允许，系统已拒绝该操作');
  // An unattended session was never asked: saying "the system denied it" would
  // read like a considered refusal rather than "nobody was there to ask".
  assert.equal(
    systemPermissionText('no_approval_channel'),
    '无人值守，没有客户端可以应答，已直接拒绝',
  );
  assert.equal(systemPermissionText(undefined), '系统已处理该审批');
});

test('T950: a restart sweep says why the approval vanished', () => {
  assert.equal(systemPermissionText('restart'), '系统拒绝（守护进程重启，审批已作废）');
  // Unknown reasons still fall back instead of crashing or blanking out.
  assert.equal(systemPermissionText('some_future_reason'), '系统已处理该审批');
});

test('T1242: external TUI replies are not treated as system decisions', () => {
  assert.equal(isExternalDecision('external'), true);
  assert.equal(isExternalDecision('system'), false);
  assert.equal(isSystemDecision('external'), false);
});

test('the external_path pseudo-tool reads as a sentence, not an identifier', () => {
  // Contract §21.1: the request arrives with `tool:"external_path"`, and the bar
  // printed it verbatim (「本轮对 external_path 允许」). The wire value is still
  // what `scope` grants send back; only the label is translated.
  assert.equal(permissionToolLabel('external_path'), '工作区外路径');
  assert.equal(permissionToolLabel('bash'), 'bash');
  assert.equal(permissionToolLabel(''), 'tool');
  assert.equal(permissionToolLabel(undefined), 'tool');
});
