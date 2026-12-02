#!/usr/bin/env node
/**
 * Contract §21 wording check for the mobile app.
 *
 *   node apps/mobile/scripts/permission-timeout.test.mjs
 *
 * The helper is dependency-free TypeScript, imported through node's built-in
 * type stripping; the reducer wires it to `lastNotice` and is covered by
 * `tsc --noEmit` + the expo export smoke build.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const storeDir = path.resolve(here, '..', 'src', 'store');

const { isSystemDecision, systemPermissionText } = await import(
  pathToFileURL(path.join(storeDir, 'permission.ts')).href
);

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
  assert.equal(systemPermissionText(undefined), '系统已处理该审批');
});
