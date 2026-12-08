#!/usr/bin/env node
/**
 * 移动会话到「还没登记为可写根」的项目 — 先登记，再移动。
 *
 *   node apps/web/scripts/move-to-root.test.mjs
 *
 * 用户实际撞到的问题（2026-12-08）：
 *
 *   GET /api/projects    19 条（历史回填生成，路径散落在旧会话 cwd）
 *   GET /api/workspaces  roots 只有 1 条
 *
 * 那 18 个项目从来不是 daemon 的可写根，于是「把会话移过去」= `PATCH … {cwd}`
 * → `403 root_not_allowed` → 前端只有一句死路文案。修复后 `runProjectMove`
 * 先判断目标是否在「workspace ∪ 已登记 roots」内，不在就先 `POST /api/workspaces`
 * 登记，再 `PATCH`；登记与移动之间权限变化时登记后重试一次。
 *
 * 这里用纯函数 + 假 transport 驱动的 daemon，钉住：
 *
 *   1. 目标在已登记根之下 → 直接 PATCH，不碰 /api/workspaces；
 *   2. 目标等于根 → 同样直接 PATCH；
 *   3. 目标不在任何根 → 确认文案含「还不是可写项目根」，取消则零请求；
 *   4. 确认 → 先 POST /api/workspaces {path,name}，成功后 PATCH（断言顺序）；
 *   5. 登记失败 → 不发 PATCH，显示登记失败原因；
 *   6. 登记成功、PATCH 仍 root_not_allowed → 重试一次 PATCH，仍失败则
 *      「已登记…但移动失败」；
 *   7. 远程连接（relay / 无 workspaces 能力位）→ 不提供登记路径，保持原 403 文案；
 *   8. 目标为空路径（项目无根）→ 保持 noRoot，零请求。
 *   +  已登记根的缓存过期（PATCH 仍 403）→ 登记 + 重试一次。
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const SRC = path.join(webDir, 'src');

const build = await compileForNode([path.join(SRC, 'lib', 'contextBar.ts')], 'nini-move-to-root-');
const { isWritableRoot, parseWorkspaceRoots, runProjectMove } =
  await build.load('lib/contextBar.js');
const { setLang, t } = await build.load('i18n.js');

test.after(() => build.cleanup());

/* -------------------------------------------------------------------------- */
/* fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CAPS = ['files', 'projects.list', 'workspaces', 'sessions.model'];

const SESSION = {
  id: 'ses_a',
  project_id: 'prj_cur',
  path: 'src',
  cwd: '/w/cur',
};

const target = (p, extra = {}) => ({ id: 'prj_target', name: 'target', path: p, ...extra });

/**
 * A tiny fake daemon. `patch` is what `PATCH … {cwd}` answers:
 *   'ok' | 'root_not_allowed'   (the latter throws like the SDK transport)
 * `post` is what `POST /api/workspaces` answers: 'ok' | 'fail'.
 * `roots` seeds `GET /api/workspaces`; a successful POST adds the path.
 */
function fakeDaemon({ roots = [], workspace = '/w/ws', patch = 'ok', post = 'ok' } = {}) {
  const calls = [];
  const registered = new Set(roots);
  const transport = {
    async request(method, requestPath, body) {
      calls.push({ method, path: requestPath, body });
      if (method === 'GET' && requestPath === '/api/workspaces') {
        return { workspace, roots: [...registered].map((p) => ({ path: p })) };
      }
      if (method === 'POST' && requestPath === '/api/workspaces') {
        if (post === 'fail') {
          throw Object.assign(new Error('HTTP 422'), {
            status: 422,
            code: 'unprocessable',
            body: {
              code: 'unprocessable',
              message: "path '/nowhere' is not an existing directory",
            },
          });
        }
        registered.add(body.path);
        return { root: { id: 'prj_target', path: body.path, name: body.name } };
      }
      if (method === 'PATCH' && requestPath.startsWith('/api/sessions/')) {
        if (patch === 'root_not_allowed') {
          throw Object.assign(new Error('HTTP 403'), {
            status: 403,
            code: 'root_not_allowed',
            body: { code: 'root_not_allowed' },
          });
        }
        return { session: { ...SESSION, cwd: body.cwd, project_id: 'prj_target', path: '' } };
      }
      throw Object.assign(new Error('unexpected ' + method + ' ' + requestPath), {
        status: 500,
        code: 'unexpected',
      });
    },
  };

  const move = async (sessionId, cwd) => {
    try {
      await transport.request('PATCH', `/api/sessions/${sessionId}`, { cwd });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: error.code,
        message:
          error.code === 'root_not_allowed'
            ? t('context.project.rootNotAllowed')
            : t('context.project.moveFailedFallback'),
      };
    }
  };

  const register = async ({ path: p, name }) => {
    try {
      await transport.request('POST', '/api/workspaces', name ? { path: p, name } : { path: p });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.body?.message || t('project.add.failed') };
    }
  };

  const loadRoots = async () =>
    parseWorkspaceRoots(await transport.request('GET', '/api/workspaces'));

  return { calls, transport, move, register, loadRoots };
}

const where = (calls, method, p) => calls.filter((c) => c.method === method && c.path === p);
const postRoots = (calls) => where(calls, 'POST', '/api/workspaces');
const patches = (calls) => calls.filter((c) => c.method === 'PATCH');

/* -------------------------------------------------------------------------- */
/* 1 + 2. writable root ⇒ direct PATCH, never /api/workspaces                 */
/* -------------------------------------------------------------------------- */

test('1. 目标在已登记根之下 → 直接 PATCH，不调 /api/workspaces', async () => {
  setLang('zh');
  const daemon = fakeDaemon({ roots: ['/w/nini'] });
  // The project root lives *under* the registered root.
  const project = target('/w/nini/apps/web');
  const asked = [];
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project,
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: ['/w/nini'] },
    confirm: async (q) => {
      asked.push(q);
      return true;
    },
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'moved');
  assert.equal(patches(daemon.calls).length, 1, '恰好一次 PATCH');
  assert.equal(patches(daemon.calls)[0].body.cwd, '/w/nini/apps/web');
  assert.deepEqual(postRoots(daemon.calls), [], '已登记根不登记');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /移动到「target」/, '沿用普通移动文案');
  assert.doesNotMatch(asked[0], /还不是可写项目根/);
});

test('2. 目标等于根 → 同样直接 PATCH', async () => {
  setLang('zh');
  const daemon = fakeDaemon();
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/other'),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: ['/w/other'] },
    confirm: async () => true,
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'moved');
  assert.equal(patches(daemon.calls).length, 1);
  assert.deepEqual(postRoots(daemon.calls), []);
  // Pure containment: the root itself counts as writable.
  assert.equal(isWritableRoot({ workspace: '/w/ws', roots: ['/w/other'] }, '/w/other'), true);
  assert.equal(isWritableRoot({ workspace: '/w/ws', roots: ['/w/other'] }, '/w/other/x'), true);
  assert.equal(isWritableRoot({ workspace: '/w/ws', roots: ['/w/other'] }, '/w/otherly'), false);
});

/* -------------------------------------------------------------------------- */
/* 3 + 4. unregistered ⇒ register-then-move; cancel sends nothing             */
/* -------------------------------------------------------------------------- */

test('3. 目标不在任何根 → 确认文案含「还不是可写项目根」；取消零请求', async () => {
  setLang('zh');
  const daemon = fakeDaemon();
  const asked = [];
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/presence/xbot'),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: ['/w/nini'] },
    confirm: async (q) => {
      asked.push(q);
      return false; // the user says "not now"
    },
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'cancelled');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /还不是可写项目根/);
  assert.match(asked[0], /先登记/);
  assert.deepEqual(daemon.calls, [], '取消不发任何请求（不读 roots、不 POST、不 PATCH）');
});

test('4. 确认 → 先 POST /api/workspaces {path,name}，成功后才 PATCH', async () => {
  setLang('zh');
  const daemon = fakeDaemon();
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/presence/xbot'),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'moved');
  const post = postRoots(daemon.calls);
  const patch = patches(daemon.calls);
  assert.equal(post.length, 1, '登记恰好一次');
  assert.deepEqual(post[0].body, { path: '/w/presence/xbot', name: 'target' });
  assert.equal(patch.length, 1, '登记后 PATCH 恰好一次');
  assert.deepEqual(patch[0].body, { cwd: '/w/presence/xbot' });
  // Order: the POST is earlier in the recorded log than the PATCH.
  assert.ok(daemon.calls.indexOf(post[0]) < daemon.calls.indexOf(patch[0]), '先登记、后移动');
});

/* -------------------------------------------------------------------------- */
/* 5. registration fails ⇒ no PATCH, the refusal is shown                     */
/* -------------------------------------------------------------------------- */

test('5. 登记失败 → 不发 PATCH，显示登记失败原因', async () => {
  setLang('zh');
  const daemon = fakeDaemon({ post: 'fail' });
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/nowhere'),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'failed');
  assert.match(result.message, /not an existing directory/, '显示登记失败原因');
  assert.equal(postRoots(daemon.calls).length, 1);
  assert.deepEqual(patches(daemon.calls), [], '登记失败绝不 PATCH');
});

/* -------------------------------------------------------------------------- */
/* 6. registered but the PATCH still 403 ⇒ retry once, then explain           */
/* -------------------------------------------------------------------------- */

test('6. 登记成功、PATCH 仍 root_not_allowed → 重试一次，仍失败提示「已登记…但移动失败」', async () => {
  setLang('zh');
  const daemon = fakeDaemon({ patch: 'root_not_allowed' });
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/presence/xbot'),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'failed');
  assert.equal(postRoots(daemon.calls).length, 1, '只登记一次');
  assert.equal(patches(daemon.calls).length, 2, '首次失败 + 重试一次，共 2 次 PATCH');
  assert.match(result.message, /已登记为项目根/, '说明根已登记');
  assert.match(result.message, /移动失败/);
});

/* -------------------------------------------------------------------------- */
/* 7. relay / no capability ⇒ no registration path, the old 403 copy stands    */
/* -------------------------------------------------------------------------- */

test('7. 远程连接（relay / 无 workspaces 能力位）→ 不提供登记路径，保持原 403 文案', async () => {
  setLang('zh');

  // (a) relay: capability is present, but a relay peer is never loopback.
  const relay = fakeDaemon({ patch: 'root_not_allowed' });
  const relayResult = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/presence/xbot'),
    capabilities: CAPS,
    connectionMode: 'relay',
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: relay.move,
    register: relay.register,
  });
  assert.equal(relayResult.status, 'failed');
  assert.equal(relayResult.message, t('context.project.rootNotAllowed'), '保留原 403 文案');
  assert.deepEqual(postRoots(relay.calls), [], 'relay 不登记');
  assert.equal(
    relay.calls.filter((c) => c.path === '/api/workspaces').length,
    0,
    'relay 连 roots 都不读',
  );

  // (b) an old daemon: no `workspaces` bit at all.
  const old = fakeDaemon({ patch: 'root_not_allowed' });
  const oldResult = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/presence/xbot'),
    capabilities: ['files', 'projects.list'],
    connectionMode: 'direct',
    confirm: async () => true,
    move: old.move,
    register: old.register,
  });
  assert.equal(oldResult.status, 'failed');
  assert.equal(oldResult.message, t('context.project.rootNotAllowed'));
  assert.deepEqual(postRoots(old.calls), []);
  assert.equal(old.calls.filter((c) => c.path === '/api/workspaces').length, 0);
});

/* -------------------------------------------------------------------------- */
/* 8. rootless project ⇒ noRoot, zero requests                                */
/* -------------------------------------------------------------------------- */

test('8. 目标为空路径（项目无根）→ 保持 existing noRoot，不发请求', async () => {
  setLang('zh');
  const daemon = fakeDaemon();
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('   '),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: [] },
    confirm: async () => true,
    move: daemon.move,
    register: daemon.register,
  });

  assert.equal(result.status, 'blocked');
  assert.match(result.message, /没有可用的根目录/);
  assert.deepEqual(daemon.calls, [], '无根不发任何请求');
});

/* -------------------------------------------------------------------------- */
/* 9. a stale cached root ⇒ the same register-then-retry recovery             */
/* -------------------------------------------------------------------------- */

test('9. 已登记根缓存过期（PATCH 仍 403）→ 登记并重试一次', async () => {
  setLang('zh');
  const daemon = fakeDaemon({ patch: 'ok' });
  // The cached roots say writable, but the first PATCH fails; the fake is
  // switched to 403 for that first call only, then back to 200 for the retry.
  let firstPatch = true;
  const flaky = {
    calls: daemon.calls,
    transport: daemon.transport,
    move: async (id, cwd) => {
      if (firstPatch) {
        firstPatch = false;
        daemon.calls.push({ method: 'PATCH', path: `/api/sessions/${id}`, body: { cwd } });
        return {
          ok: false,
          code: 'root_not_allowed',
          message: t('context.project.rootNotAllowed'),
        };
      }
      return daemon.move(id, cwd);
    },
    register: daemon.register,
  };
  const result = await runProjectMove({
    sessionId: 'ses_a',
    session: SESSION,
    project: target('/w/nini'),
    capabilities: CAPS,
    connectionMode: 'direct',
    roots: { workspace: '/w/ws', roots: ['/w/nini'] },
    confirm: async () => true,
    move: flaky.move,
    register: flaky.register,
  });

  assert.equal(result.status, 'moved');
  assert.equal(postRoots(daemon.calls).length, 1, '缓存过期时登记一次');
  assert.equal(patches(daemon.calls).length, 2, '首次 403 + 重试一次');
});
