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
import { readFileSync } from 'node:fs';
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
const {
  decidedByLabel,
  isGuestConnection,
  permissionRecordText,
  permissionToolLabel,
  permissionVerdict,
  retryApprovalText,
} = await build.load('lib/permission.js');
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
  // T950: a restart leaves no question of "why" — the approval was swept.
  assert.equal(
    permissionVerdict('system', 'deny', 'restart'),
    '系统拒绝（守护进程重启，审批已作废）',
  );
  assert.equal(
    permissionRecordText('删除 tmp/build.log', 'system', 'deny', 'restart'),
    '权限「删除 tmp/build.log」系统拒绝（守护进程重启，审批已作废）',
  );
  // T950: unknown reasons still fall back (never crash, never a blank line).
  assert.equal(permissionVerdict('system', 'deny', 'some_future_reason'), '系统拒绝');
  assert.equal(permissionVerdict('system', 'allow', 'some_future_reason'), '系统允许');
  // unknown/absent reason must still not pretend a client decided
  assert.ok(!permissionVerdict('system', 'deny').includes('cli'));
});

test('T1242: an external TUI reply reads as 外部 TUI, never as the system', () => {
  assert.equal(decidedByLabel('external'), '外部 TUI');
  assert.equal(permissionVerdict('external', 'allow'), '外部 TUI 允许');
  assert.equal(permissionVerdict('external', 'deny'), '外部 TUI 拒绝');
  assert.ok(!permissionVerdict('external', 'allow').includes('系统'));
  setLang('en');
  assert.equal(decidedByLabel('external'), 'External TUI');
  assert.equal(permissionVerdict('external', 'deny'), 'External TUI denied');
  setLang('zh');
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
  assert.equal(
    permissionVerdict('system', 'deny', 'restart'),
    'Denied by the system (daemon restarted, approval void)',
  );
  assert.equal(permissionVerdict('system', 'deny', 'some_future_reason'), 'Denied by the system');
  setLang('zh');
});

test('T1029 retry wording matches the service message/message_en (zh + en)', () => {
  assert.equal(retryApprovalText(), '已批准，可重试');
  setLang('en');
  assert.equal(retryApprovalText(), 'Approved — retry the action');
  setLang('zh');
});

test('T1143 guest connection matches the echo-notice role rule', () => {
  assert.equal(isGuestConnection('member', 'relay'), true);
  assert.equal(isGuestConnection('admin', 'relay'), true);
  assert.equal(isGuestConnection('host', 'direct'), false);
  // A pre-§49 daemon omits actor_role; a relay connection is still a visitor.
  assert.equal(isGuestConnection(undefined, 'relay'), true);
  assert.equal(isGuestConnection(null, 'relay'), true);
  assert.equal(isGuestConnection(undefined, 'direct'), false);
  assert.equal(isGuestConnection(null, null), false);
});

test('T1304: a host-level paired guest (effective.source === host) is not a guest', () => {
  // nini pair --host keeps actor_role=admin; effective.source=host is the signal.
  assert.equal(isGuestConnection('admin', 'relay', 'host'), false);
  assert.equal(isGuestConnection('member', 'relay', 'host'), false);
  // Non-host sources keep the existing guest classification.
  assert.equal(isGuestConnection('admin', 'relay', 'code'), true);
  assert.equal(isGuestConnection('admin', 'relay', null), true);
  assert.equal(isGuestConnection('admin', 'relay', 'HOST'), true);
});

test('T1143: the permission dialog shows a waiting state instead of guest buttons', () => {
  const modal = readFileSync(path.join(webDir, 'src/components/PermissionModal.tsx'), 'utf8');
  assert.match(modal, /entry\?\.hostOnly === true && isGuestConnection/);
  assert.match(modal, /state\.server\?\.effective\?\.source/);
  assert.match(modal, /isGuestConnection\(actorRole, connectionMode, effectiveSource\)/);
  assert.match(modal, /approval\.hostOnly\.waiting/);
  assert.match(modal, /waitingHost \?/);
  assert.match(modal, /if \(waitingHost && action !== 'close'\) return;/);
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
