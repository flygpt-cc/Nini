#!/usr/bin/env node
/**
 * Contract §21 wording regression for the web console.
 *
 *   node apps/web/scripts/permission-label.test.mjs
 *
 * The label helpers are dependency-free TypeScript, so node's built-in type
 * stripping can import them directly (no build step / no bundler). The full
 * reducer path is asserted separately in the browser by
 * `e2e-direct-web.mjs` (a fake service emits a real `permission.resolved`
 * with `by:"system", reason:"timeout"` and the toast is checked).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const libDir = path.resolve(here, '..', 'src', 'lib');

const { decidedByLabel, permissionRecordText, permissionVerdict } = await import(
  pathToFileURL(path.join(libDir, 'permission.ts')).href
);

test('system timeout reads as 系统超时拒绝 and never as a cli approval', () => {
  const verdict = permissionVerdict('system', 'deny', 'timeout');
  assert.equal(verdict, '系统超时拒绝');
  assert.ok(!verdict.includes('cli'), 'a timeout must not be attributed to the cli');

  const record = permissionRecordText('删除 tmp/build.log', 'system', 'deny', 'timeout');
  assert.equal(record, '权限「删除 tmp/build.log」系统超时拒绝');
  assert.ok(!record.includes('已由 cli'));
});

test('human decisions keep their existing wording', () => {
  assert.equal(permissionVerdict('web', 'allow'), 'web 允许');
  assert.equal(permissionVerdict('mobile', 'deny'), 'mobile 拒绝');
  assert.equal(permissionVerdict('cli', 'deny'), 'cli 拒绝');
  assert.equal(decidedByLabel('web'), 'web');
});

test('other system reasons stay distinguishable', () => {
  assert.equal(permissionVerdict('system', 'deny', 'client_lost'), '系统拒绝（客户端已断开）');
  assert.equal(permissionVerdict('system', 'deny', 'policy'), '系统拒绝（策略）');
  // unknown/absent reason must still not pretend a client decided
  assert.ok(!permissionVerdict('system', 'deny').includes('cli'));
});

test('missing by falls back to 未知审批方 instead of inventing cli', () => {
  assert.equal(decidedByLabel(undefined), '未知审批方');
  assert.equal(permissionVerdict(undefined, 'deny'), '未知审批方 拒绝');
});
