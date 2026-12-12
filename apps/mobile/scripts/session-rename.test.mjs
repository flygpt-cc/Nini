#!/usr/bin/env node
/**
 * Session rename (contract §35) — pure rules + reducer + wiring.
 *
 *   node apps/mobile/scripts/session-rename.test.mjs
 *
 * The native chrome (`ActionSheetIOS` / `Alert`) cannot run off-device, so the
 * parts that can regress silently are compiled from the real sources:
 *
 *   1. the title rule is shared (strip → 1..200), so a blank title cannot be
 *      submitted and never reaches the wire;
 *   2. `PATCH /api/sessions/{id}` carries `{title}` and the acknowledgement is
 *      the authoritative row (`updated_at` untouched = list order untouched);
 *   3. a failure rolls back to the previous row byte-for-byte (old title kept);
 *   4. the reducer's `session-renamed` action changes the title and nothing
 *      else (no `updated_at` bump, no order change);
 *   5. `sessions.rename` gates the action-sheet entry; the sheet disables 保存
 *      while the field trims empty.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-rename-'));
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
      files: [path.join(srcDir, 'sessions', 'rename.ts'), path.join(srcDir, 'store', 'reducer.ts')],
    },
    null,
    2,
  ),
);

console.log(`[build] tsc -> ${path.join(outDir, 'build')}`);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: 'inherit' });

const buildRoot = path.join(outDir, 'build');
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');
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
} = require(path.join(buildRoot, 'apps/mobile/src/sessions/rename.js'));
const { chatReducer, initialChatState } = require(
  path.join(buildRoot, 'apps/mobile/src/store/reducer.js'),
);
const { setLang } = require(path.join(buildRoot, 'apps/mobile/src/i18n.js'));

/* --------------------------------------------------------------- fixtures */

function session(id, extra = {}) {
  return {
    id,
    title: `title-${id}`,
    cwd: '~/demo',
    model: 'nini-echo',
    status: 'idle',
    created_at: '2026-12-03T10:00:00.000Z',
    updated_at: '2026-12-03T12:00:00.000Z',
    pinned_at: '2026-12-03T11:00:00.000Z',
    ...extra,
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
      async request(method, url, body) {
        calls.push({ method, url, body });
        return handler(method, url, body);
      },
    },
  };
}

const stateWith = (sessions) => ({
  ...initialChatState,
  sessions: Object.fromEntries(sessions.map((item) => [item.id, item])),
});

/* ------------------------------------------------------------ 1. the rule */

test('normalizeSessionTitle trims and enforces 1..200', () => {
  assert.equal(SESSION_TITLE_MAX, 200);
  assert.equal(normalizeSessionTitle('  修复登录  '), '修复登录');
  assert.equal(normalizeSessionTitle(''), null);
  assert.equal(normalizeSessionTitle('   \n '), null, '纯空白不可提交');
  assert.equal(normalizeSessionTitle(undefined), null);
  assert.equal(normalizeSessionTitle(7), null);
  assert.equal(normalizeSessionTitle('x'.repeat(200)), 'x'.repeat(200));
  assert.equal(normalizeSessionTitle('x'.repeat(201)), null);
  assert.equal(canSubmitSessionTitle('新标题'), true);
  assert.equal(canSubmitSessionTitle('   '), false);
});

test('capability + wire path match the service', () => {
  assert.equal(RENAME_CAPABILITY, 'sessions.rename');
  assert.equal(hasRenameCapability(['sessions.pin', 'sessions.rename']), true);
  assert.equal(hasRenameCapability(['sessions.pin']), false, '老服务没有能力位');
  assert.equal(hasRenameCapability(null), false);
  assert.equal(sessionRenamePath('ses_a/b'), '/api/sessions/ses_a%2Fb');
});

/* -------------------------------------------- 2. success / 3. rollback */

test('PATCH 带规范化后的 title，成功时用服务返回的行', async () => {
  const acked = session('ses_1', { title: '新标题' });
  const client = fakeClient(() => ({ session: acked }));
  const confirmed = await renameSessionOnServer(client, 'ses_1', '  新标题 ');
  assert.deepEqual(client.calls, [
    { method: 'PATCH', url: '/api/sessions/ses_1', body: { title: '新标题' } },
  ]);
  assert.equal(confirmed.title, '新标题');
  assert.equal(sessionFromRenameResponse({ session: acked }).id, 'ses_1');
  assert.equal(sessionFromRenameResponse({ ok: true }), null);
  assert.equal(sessionFromRenameResponse(null), null);
});

test('空白标题永远不上线', async () => {
  const client = fakeClient(() => null);
  assert.equal(await renameSessionOnServer(client, 'ses_1', '   '), null);
  assert.equal(await renameSessionOnServer(client, 'ses_1', ''), null);
  assert.equal(client.calls.length, 0, '空标题不发 PATCH');
});

test('失败回滚到旧标题，并给出可读文案', async () => {
  setLang('zh');
  const client = fakeClient(() => {
    throw apiError(422, 'invalid_title');
  });
  await assert.rejects(() => renameSessionOnServer(client, 'ses_1', '坏标题'));
  assert.equal(renameFailureMessage(apiError(422, 'invalid_title')), '标题需为 1–200 个字符');
  assert.equal(renameFailureMessage(apiError(404, 'not_found')), '会话已不存在');
  assert.equal(
    renameFailureMessage(apiError(501, 'rename_unsupported')),
    '该服务版本不支持重命名，请升级',
  );
  assert.equal(renameFailureMessage({ code: 'boom', message: '网络断了' }), '网络断了');
});

test('乐观更新只改 title：updated_at / pinned_at 原样，回滚完全一致', () => {
  const before = session('ses_1');
  const optimistic = withSessionTitle(before, '新标题');
  assert.equal(optimistic.title, '新标题');
  assert.equal(optimistic.updated_at, before.updated_at, '重命名不移动列表时间线');
  assert.equal(optimistic.pinned_at, before.pinned_at, '重命名不移动置顶块');
  assert.notEqual(optimistic, before);
  assert.equal(before.title, 'title-ses_1', '不改入参');
  // The store's rollback is this same call with the previous title.
  assert.deepEqual(withSessionTitle(optimistic, before.title), before);
});

/* ---------------------------------------------------------- 4. reducer */

test('reducer: session-renamed 只改 title，不动 updated_at 与列表顺序', () => {
  const state = {
    ...stateWith([session('a'), session('b', { updated_at: '2026-12-03T11:00:00.000Z' })]),
    sessionOrder: ['a', 'b'],
  };
  const next = chatReducer(state, { type: 'session-renamed', sessionId: 'a', title: '改过的标题' });
  assert.equal(next.sessions.a.title, '改过的标题');
  assert.equal(next.sessions.a.updated_at, state.sessions.a.updated_at);
  assert.equal(next.sessions.a.pinned_at, state.sessions.a.pinned_at);
  assert.deepEqual(next.sessionOrder, ['a', 'b'], '顺序不变');
  assert.equal(next.sessions.b.title, 'title-b', '别的会话不受影响');
  assert.equal(next.sessions.b, state.sessions.b, '别的行不重建');
  // Idempotent + unknown id is a no-op.
  assert.equal(chatReducer(next, { type: 'session-renamed', sessionId: 'zzz', title: 'x' }), next);
});

/* ----------------------------------------------- 5. wiring (source-level) */

test('无能力位时动作表不出现「重命名」', () => {
  const hook = readFileSync(path.join(srcDir, 'sessions', 'useSessionActions.ts'), 'utf8');
  assert.match(
    hook,
    /const \{ deleteSession, setPinned, renameSession, canPin, canRename, agents \} = useStore\(\);/,
  );
  // T702：动作表移出 hook（`sessions/actions.ts`），两个平台的菜单都读那一份，
  // 所以这里断言的是「重命名 由能力位决定」而不是某个平台的按钮数组。
  const actions = readFileSync(path.join(srcDir, 'sessions', 'actions.ts'), 'utf8');
  assert.match(
    actions,
    /if \(canRename && hasAgentCap\(agents, agent, 'sessions\.rename'\)\)/,
    '入口由能力位决定',
  );
  assert.match(actions, /actions\.push\(row\('delete'\)\);/, '删除 不受能力位约束（T702）');
  assert.doesNotMatch(actions, /actions\.slice\(/, '动作表不允许截断');
  assert.match(hook, /ActionSheetIOS\.showActionSheetWithOptions/, 'iOS 仍是系统 sheet');
  assert.match(hook, /setActionSheet\(\{ session, actions \}\)/, 'Android 走可滚动菜单');
});

test('改名弹层：空标题禁用保存、失败原地显示、两个布局都渲染', () => {
  const sheet = readFileSync(path.join(srcDir, 'components', 'RenameSessionSheet.tsx'), 'utf8');
  assert.match(sheet, /const canSave = canSubmitSessionTitle\(value\) && !saving;/);
  assert.match(sheet, /disabled=\{!canSave\}/, '空标题时保存按钮禁用');
  assert.match(sheet, /testID="session-rename-empty"/);
  assert.match(sheet, /testID="session-rename-error"/);
  assert.match(sheet, /maxLength=\{200\}/);
  assert.match(sheet, /const clean = normalizeSessionTitle\(value\);/, '保存前再校验一次');

  for (const file of ['screens/SessionsScreen.tsx', 'components/SessionsSidebar.tsx']) {
    const source = readFileSync(path.join(srcDir, file), 'utf8');
    assert.match(source, /<RenameSessionSheet/, `${file} 必须渲染改名弹层`);
    assert.match(source, /onSubmit=\{\(title\) => void submitRename\(title\)\}/);
  }
});

test('store：乐观 dispatch + 失败回滚 + 不碰 updated_at', () => {
  const provider = readFileSync(path.join(srcDir, 'store', 'StoreProvider.tsx'), 'utf8');
  const body = provider.slice(
    provider.indexOf('const renameSession = useCallback('),
    provider.indexOf('/** Re-read the waiting prompts'),
  );
  assert.ok(body.length > 0, '必须实现 renameSession');
  assert.match(body, /normalizeSessionTitle\(title\)/);
  assert.match(body, /dispatch\(\{ type: 'session-renamed', sessionId, title: clean \}\)/);
  assert.match(
    body,
    /dispatch\(\{ type: 'session-renamed', sessionId, title: previous \}\)/,
    '失败回滚到旧标题',
  );
  assert.match(body, /renameFailureMessage\(error\)/);
  assert.match(provider, /canRename: hasRenameCapability\(capabilities\)/);
  assert.doesNotMatch(body, /updated_at/, '重命名不写 updated_at');
});

test('文案中英齐全（键与 session.pin 同族）', () => {
  const i18n = readFileSync(path.join(srcDir, 'i18n.ts'), 'utf8');
  for (const key of [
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
  ]) {
    assert.match(i18n, new RegExp(`'${key.replace('.', '\\.')}': \\{\\n\\s+zh:`), `${key} 缺条目`);
  }
});
