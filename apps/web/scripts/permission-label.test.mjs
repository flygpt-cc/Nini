#!/usr/bin/env node
/**
 * Contract §21 wording regression for the web console.
 *
 *   node apps/web/scripts/permission-label.test.mjs
 *
 * `lib/permission.ts` only depends on `lib/i18n.ts`, both dependency-free
 * TypeScript — but their relative imports are extensionless, so both entries are
 * emitted with the workspace `tsc` first (see `lib/compile-ts.mjs`). The full
 * reducer path is asserted separately in the browser by `e2e-direct-web.mjs`
 * (a fake service emits a real `permission.resolved` with
 * `by:"system", reason:"timeout"` and the toast is checked).
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
void here;

const build = await compileForNode(
  [path.join(webDir, 'src/lib/permission.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-label-',
);
const { decidedByLabel, permissionRecordText, permissionToolLabel, permissionVerdict } =
  await build.load('lib/permission.js');
const { setLang } = await build.load('lib/i18n.js');

test.after(() => build.cleanup());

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
  assert.equal(
    permissionVerdict('system', 'deny', 'no_approval_channel'),
    '未询问（无人值守，无客户端可应答）',
  );
  // unknown/absent reason must still not pretend a client decided
  assert.ok(!permissionVerdict('system', 'deny').includes('cli'));
});

test('missing by falls back to 未知审批方 instead of inventing cli', () => {
  assert.equal(decidedByLabel(undefined), '未知审批方');
  assert.equal(permissionVerdict(undefined, 'deny'), '未知审批方 拒绝');
});

test('the same verdicts read in English after a language switch', () => {
  setLang('en');
  assert.equal(
    permissionVerdict('system', 'deny', 'timeout'),
    'Timed out and denied by the system',
  );
  assert.equal(permissionVerdict('web', 'allow'), 'web allowed');
  assert.equal(
    permissionRecordText('删除 tmp', 'web', 'allow'),
    'Permission “删除 tmp” web allowed',
  );
  assert.equal(
    permissionVerdict('system', 'deny', 'no_approval_channel'),
    'Not asked (unattended: no client to answer)',
  );
  setLang('zh');
});

test('the external_path pseudo-tool gets a real label, not its wire name', () => {
  // Contract §21.1: the service asks under `tool:"external_path"` before a tool
  // leaves the workspace. The dialog read 「本会话对 external_path 允许」, which
  // explains nothing; only the *label* is translated.
  assert.equal(permissionToolLabel('external_path'), '工作区外路径');
  // Real tools are already known names and must pass through untouched.
  assert.equal(permissionToolLabel('bash'), 'bash');
  assert.equal(permissionToolLabel('write'), 'write');
  // A missing tool must never render as an empty tag.
  assert.equal(permissionToolLabel(undefined), 'tool');

  setLang('en');
  assert.equal(permissionToolLabel('external_path'), 'Path outside workspace');
  setLang('zh');
});
