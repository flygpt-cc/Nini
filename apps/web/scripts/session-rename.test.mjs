#!/usr/bin/env node
/**
 * Session rename (contract §35) — pure logic + the wiring the console needs.
 *
 *   node apps/web/scripts/session-rename.test.mjs
 *
 * Pinned here (no browser: `src/lib/sessionRename.ts` and `src/lib/i18n.ts` are
 * emitted with the workspace tsc first):
 *
 *   1. the title rule is shared: strip → 1..200, so a blank / whitespace-only /
 *      oversized title can never be submitted (`canSubmitSessionTitle`);
 *   2. `PATCH /api/sessions/{id}` carries `{title}` and the acknowledged row is
 *      the authoritative one (a success keeps `updated_at` — the timeline slot);
 *   3. a failure rolls back to the previous row byte-for-byte (old title kept);
 *   4. `sessions.rename` gates the entries — no capability, no button (and an
 *      old service would 501 if we asked anyway);
 *   5. the dialog disables 保存 for an empty title and Enter submits;
 *   6. both list row and chat header render the same dialog, and the store does
 *      the optimistic change + rollback + toast.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(import.meta.dirname, '..', 'src', 'lib', 'sessionRename.ts')],
  'nini-session-rename-',
);
const {
  RENAME_CAPABILITY,
  SESSION_TITLE_MAX,
  canSubmitSessionTitle,
  hasRenameCapability,
  normalizeSessionTitle,
  renameFailureMessage,
  renameSessionOnServer,
  sessionFromRenameResponse,
  sessionRenamePath,
  withSessionTitle,
} = await build.load('sessionRename.js');
const { setLang } = await import(
  new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href
);

test.after(() => build.cleanup());

const SRC = path.resolve(import.meta.dirname, '..', 'src');

const row = (extra = {}) => ({
  id: 'ses_1',
  title: '旧标题',
  status: 'idle',
  created_at: '2026-12-01T09:00:00.000Z',
  updated_at: '2026-12-03T10:00:00.000Z',
  pinned_at: '2026-12-02T08:00:00.000Z',
  queue_len: 0,
  ...extra,
});

/* --------------------------------------------------- 1. the title rule */

test('normalizeSessionTitle trims and enforces 1..200', () => {
  assert.equal(SESSION_TITLE_MAX, 200);
  assert.equal(normalizeSessionTitle('  修复登录  '), '修复登录');
  assert.equal(normalizeSessionTitle(''), null);
  assert.equal(normalizeSessionTitle('   \n\t '), null, '纯空白不可提交');
  assert.equal(normalizeSessionTitle(undefined), null);
  assert.equal(normalizeSessionTitle(42), null);
  assert.equal(normalizeSessionTitle('x'.repeat(200)), 'x'.repeat(200));
  assert.equal(normalizeSessionTitle('x'.repeat(201)), null);

  assert.equal(canSubmitSessionTitle('新标题'), true);
  assert.equal(canSubmitSessionTitle('  '), false);
});

test('the capability name and the wire path match the service', () => {
  assert.equal(RENAME_CAPABILITY, 'sessions.rename');
  assert.equal(hasRenameCapability(['sessions.pin', 'sessions.rename']), true);
  assert.equal(hasRenameCapability(['sessions.pin']), false, '老服务没有能力位');
  assert.equal(hasRenameCapability(null), false);
  assert.equal(sessionRenamePath('ses_a/b'), '/api/sessions/ses_a%2Fb');
});

/* --------------------------------------------- 2. success updates the title */

test('PATCH 带 {title}，成功时用服务返回的行（updated_at 不变）', async () => {
  const calls = [];
  const acked = row({ title: '新标题' });
  const client = {
    transport: {
      async request(method, url, body) {
        calls.push({ method, url, body });
        return { session: acked };
      },
    },
  };
  const confirmed = await renameSessionOnServer(client, 'ses_1', '  新标题 ');
  assert.deepEqual(calls, [
    { method: 'PATCH', url: '/api/sessions/ses_1', body: { title: '新标题' } },
  ]);
  assert.equal(confirmed.title, '新标题');

  const before = row();
  const optimistic = withSessionTitle(before, '新标题');
  assert.equal(optimistic.title, '新标题');
  assert.equal(optimistic.updated_at, before.updated_at, '重命名不移动时间线');
  assert.equal(optimistic.pinned_at, before.pinned_at, '重命名不移动置顶块');
  assert.notEqual(optimistic, before, 'reducer/乐观更新不改入参');
  assert.equal(before.title, '旧标题');
});

test('a bare session object is accepted; garbage is "no row"', () => {
  assert.equal(sessionFromRenameResponse(row()).id, 'ses_1');
  assert.equal(sessionFromRenameResponse({ session: row({ id: 'ses_2' }) }).id, 'ses_2');
  assert.equal(sessionFromRenameResponse({ ok: true }), null);
  assert.equal(sessionFromRenameResponse(null), null);
});

/* -------------------------------------- 3. failure rolls back, keeps the title */

test('失败回滚到旧标题（行完全一致），并给出可读文案', async () => {
  setLang('zh');
  const client = {
    transport: {
      async request() {
        throw Object.assign(new Error('title must be 1..200 characters'), {
          status: 422,
          code: 'invalid_title',
        });
      },
    },
  };
  await assert.rejects(() => renameSessionOnServer(client, 'ses_1', '坏标题'));
  assert.equal(
    renameFailureMessage({ status: 422, code: 'invalid_title' }),
    '标题需为 1–200 个字符',
  );
  assert.equal(renameFailureMessage({ status: 404, code: 'not_found' }), '会话已不存在');
  assert.equal(
    renameFailureMessage({ status: 501, code: 'rename_unsupported' }),
    '该服务版本不支持重命名，请升级',
  );
  assert.equal(renameFailureMessage({ code: 'boom', message: '网络断了' }), '网络断了');

  const before = row();
  const optimistic = withSessionTitle(before, '坏标题');
  // The store's rollback is exactly this call with the previous title.
  const rolledBack = withSessionTitle(optimistic, before.title);
  assert.deepEqual(rolledBack, before, '回滚后保留旧标题与旧 updated_at');
  setLang('zh');
});

test('空白标题永远不上线', async () => {
  let calls = 0;
  const client = {
    transport: {
      async request() {
        calls += 1;
        return null;
      },
    },
  };
  assert.equal(await renameSessionOnServer(client, 'ses_1', '   '), null);
  assert.equal(await renameSessionOnServer(client, 'ses_1', ''), null);
  assert.equal(calls, 0, '空标题不发 PATCH');
});

/* ------------------------------------- 4/5/6. wiring (source-level checks) */

test('无能力位时两个入口都不渲染', () => {
  const list = readFileSync(path.join(SRC, 'components/SessionList.tsx'), 'utf8');
  const chat = readFileSync(path.join(SRC, 'components/ChatView.tsx'), 'utf8');

  assert.match(
    list,
    /const canRename = connected && Boolean\(server\?\.capabilities\?\.includes\('sessions\.rename'\)\)/,
  );
  assert.match(list, /\{rowRename && \(/, '列表行的重命名按钮受能力位门控');
  assert.match(list, /data-testid=\{`session-rename-\$\{session\.id\}`\}/);

  assert.match(chat, /state\.server\?\.capabilities\?\.includes\('sessions\.rename'\)/);
  assert.match(chat, /\{sessionCanRename && \(/, '会话头部的重命名按钮受能力位门控');
  assert.match(chat, /data-testid="chat-rename"/);
  // Both entries open the same dialog.
  assert.match(list, /<SessionRenameDialog/);
  assert.match(chat, /<SessionRenameDialog/);
});

test('对话框：空标题禁用保存，Enter 提交，失败原地显示', () => {
  const dialog = readFileSync(path.join(SRC, 'components/SessionRenameDialog.tsx'), 'utf8');
  assert.match(dialog, /const canSave = canSubmitSessionTitle\(value\);/);
  assert.match(dialog, /disabled=\{!canSave \|\| saving\}/, '空标题时确认按钮禁用');
  assert.match(dialog, /data-testid="session-rename-empty"/);
  assert.match(dialog, /if \(event\.key === 'Enter'\)/);
  assert.match(dialog, /if \(clean === null\) return;/, 'Enter 也走同一个校验');
  assert.match(dialog, /data-testid="session-rename-error"/);
  assert.match(dialog, /maxLength=\{200\}/);
});

test('store：乐观更新 + 失败回滚 + toast', () => {
  const store = readFileSync(path.join(SRC, 'store/useStore.ts'), 'utf8');
  const body = store.slice(
    store.indexOf('    renameSession: async (id, title) => {'),
    store.indexOf('    loadQueue: async (sessionId) => {'),
  );
  assert.ok(body.length > 0, '必须实现 renameSession');
  assert.match(body, /normalizeSessionTitle\(title\)/);
  assert.match(body, /withSessionTitle\(previousSession, clean\)/, '乐观更新只改标题');
  assert.match(body, /sessions: \{ \.\.\.state\.sessions, \[id\]: previousSession \}/, '失败回滚');
  assert.match(body, /session\.renameFailed/, '失败要 toast');
  assert.match(body, /renameSessionOnServer\(transport, id, clean\)/, 'PATCH 走纯模块');
});

test('中英文案齐全（键与 session.pin 同族）', async () => {
  const { MESSAGES } = await import(
    new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href
  );
  const keys = [
    'session.rename',
    'session.renameTitle',
    'session.renameAria',
    'session.renameLabel',
    'session.renamePlaceholder',
    'session.renameEmpty',
    'session.renameHint',
    'session.renameSave',
    'session.renameSaving',
    'session.renameDone',
    'session.renameFailed',
    'session.renameInvalid',
    'session.renameMissing',
    'session.renameUnsupported',
  ];
  for (const key of keys) {
    assert.ok(MESSAGES[key]?.zh?.trim(), `${key} 缺中文`);
    assert.ok(MESSAGES[key]?.en?.trim(), `${key} 缺英文`);
  }
  setLang('zh');
  const { t } = await import(
    new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href
  );
  assert.equal(t('session.rename'), '重命名');
  setLang('en');
  assert.equal(t('session.rename'), 'Rename');
  setLang('zh');
});
