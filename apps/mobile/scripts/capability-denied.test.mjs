#!/usr/bin/env node
/**
 * T1217 — mobile contract §43 capability refusals.
 *
 *   node apps/mobile/scripts/capability-denied.test.mjs
 *
 * Before this the phone showed:
 *   - REST 403 `agent_tools_denied`: the server's Chinese sentence on an English
 *     phone (capability never read);
 *   - REST 403 `guest_forbidden` with a `capability` and no message: 「会话不存在」
 *     (the `/api/sessions/…` path matched the gone-session heuristic);
 *   - WS `{"type":"error","code":"agent_tools_denied","capability":"agents.tools"}`:
 *     「未知错误」.
 *
 * Now: `agent_tools_denied` names the sentence + `agents.tools` guidance (A);
 * any 403 with `capability` renders 「缺少权限：<capability>」 (B); both followed
 * through the real reducer for the socket frame.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-capability-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

// The reducer imports PROTOCOL_VERSION / SEQ_SHARED_FRAMES from the SDK at
// runtime; with `--ignoreConfig` those paths are gone, so stub that module.
const sdkDir = path.join(outDir, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkDir, { recursive: true });
writeFileSync(
  path.join(sdkDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/store/reducer.ts'),
    path.join(appRoot, 'src/lib/error-banner.ts'),
    path.join(appRoot, 'src/i18n.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    path.join(appRoot, 'src'),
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

const { errorApprovalId, errorBannerCopy, errorCapability, errorRefusalReason } = await import(
  pathToFileURL(path.join(outDir, 'lib/error-banner.js')).href
);
const { applyEvent, initialChatState } = await import(
  pathToFileURL(path.join(outDir, 'store/reducer.js')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const SERVER_MESSAGE = '访客默认不能驱动会执行主机工具的 agent，请主机在访客权限里开启';
const DETAIL = `code: agent_tools_denied\nNiniApiError: ${SERVER_MESSAGE}`;

const frame = (seq, data) => ({
  v: 1,
  seq,
  ts: '2026-12-14T00:00:00Z',
  type: 'error',
  data,
});

/** What the banner receives from `lastError` (the screens pass capability too). */
const bannerOf = (err) =>
  errorBannerCopy({
    message: err.message,
    code: err.code,
    detail: err.detail,
    capability: err.capability,
    reason: err.reason,
    approvalId: err.approvalId,
  });

test('A — agent_tools_denied names the host-tools sentence and agents.tools', () => {
  setLang('zh');
  const copy = errorBannerCopy({
    message: SERVER_MESSAGE,
    code: 'agent_tools_denied',
    detail: DETAIL,
    capability: 'agents.tools',
    status: 403,
  });
  assert.equal(copy.family, 'permission');
  assert.equal(copy.title, '这台机器没有允许你驱动会执行工具的会话');
  assert.equal(copy.hint, '请主机在访客权限里开启 agents.tools');
  assert.match(copy.hint, /agents\.tools/);
  assert.match(copy.detail, /agent_tools_denied/, 'raw code stays available in 详情');
});

test('A — a WS error frame without a message no longer folds to 「未知错误」', () => {
  setLang('zh');
  const state = applyEvent(
    { ...initialChatState },
    frame(1, { code: 'agent_tools_denied', capability: 'agents.tools' }),
  );
  assert.equal(state.lastError.capability, 'agents.tools');
  assert.match(state.lastError.detail ?? '', /capability: agents\.tools/);
  const copy = bannerOf(state.lastError);
  assert.equal(copy.family, 'permission');
  assert.equal(copy.title, '这台机器没有允许你驱动会执行工具的会话');
  assert.doesNotMatch(copy.title, /未知错误/);
});

test('B — any 403 with a capability renders 「缺少权限：<capability>」', () => {
  setLang('zh');
  for (const capability of ['sessions.prompt', 'sessions.create', 'files.write', 'a.new.bit']) {
    const copy = errorBannerCopy({
      message: '403 Forbidden',
      code: 'guest_forbidden',
      capability,
      status: 403,
    });
    assert.equal(copy.family, 'permission', capability);
    assert.equal(copy.title, `缺少权限：${capability}`);
    assert.equal(copy.hint, '这个操作需要主机的授权');
  }
  // The 403 guest_forbidden refusal used to render 「会话不存在」 because its
  // message names the `/api/sessions/…` route.
  const promptCopy = errorBannerCopy({
    message: 'POST /api/sessions/ses_x/prompt 失败（RPC 403）',
    code: 'guest_forbidden',
    detail: 'code: guest_forbidden',
    capability: 'sessions.prompt',
    status: 403,
  });
  assert.equal(promptCopy.title, '缺少权限：sessions.prompt');
  assert.notEqual(promptCopy.family, 'sessionGone');

  // An unknown code on a 403 is covered by the capability field alone.
  const future = errorBannerCopy({
    message: 'HTTP 403',
    code: 'future_gate_denied',
    capability: 'files.write',
    status: 403,
  });
  assert.equal(future.title, '缺少权限：files.write');
});

test('B on the socket — a guest_forbidden frame with capability names it', () => {
  setLang('zh');
  const state = applyEvent(
    { ...initialChatState },
    frame(2, { code: 'guest_forbidden', capability: 'sessions.prompt' }),
  );
  const copy = bannerOf(state.lastError);
  assert.equal(copy.title, '缺少权限：sessions.prompt');
  assert.doesNotMatch(copy.title, /未知错误/);
});

test('reportError keeps capability from a 403 refusal error', () => {
  const thrown = {
    status: 403,
    code: 'guest_forbidden',
    message: '403 Forbidden',
    body: { code: 'guest_forbidden', capability: 'sessions.prompt', reason: 'deny' },
  };
  assert.equal(errorCapability(thrown), 'sessions.prompt');
  assert.equal(errorCapability({ code: 'x', body: {} }), '');
  assert.equal(errorCapability(new Error('boom')), '');
  const store = readFileSync(path.join(appRoot, 'src/store/StoreProvider.tsx'), 'utf8');
  assert.match(store, /status === 403/, 'only a 403 / §43 code carries capability');
  assert.match(store, /denied \? errorCapability\(error\) : ''/);
});

test('not misclassified — 403 without capability, non-403 capability, ordinary errors', () => {
  setLang('zh');
  assert.equal(
    errorBannerCopy({ message: '403 Forbidden', code: 'guest_forbidden', status: 403 }).family,
    'server',
  );
  assert.equal(
    errorBannerCopy({ message: 'ok', code: 'ok', capability: 'agents.tools', status: 200 }).family,
    'unknown',
  );
  assert.equal(errorBannerCopy(new Error('boom')).family, 'unknown');
});

test('both languages — no hardcoded Chinese on an English phone', () => {
  setLang('en');
  const agent = errorBannerCopy({
    message: SERVER_MESSAGE,
    code: 'agent_tools_denied',
    detail: DETAIL,
    capability: 'agents.tools',
    status: 403,
  });
  assert.equal(agent.title, t('error.agentToolsDenied.title'));
  assert.equal(agent.title, 'This machine does not let you drive a session that runs host tools');
  assert.equal(agent.hint, 'Ask the host to enable agents.tools in guest permissions');
  const generic = errorBannerCopy({
    message: '403 Forbidden',
    code: 'guest_forbidden',
    capability: 'sessions.prompt',
    status: 403,
  });
  assert.equal(generic.title, 'Missing permission: sessions.prompt');
  assert.equal(generic.hint, "This action needs the host's permission");
  setLang('zh');
});

test('the screens thread capability into the banner', () => {
  const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
  for (const file of [
    'src/screens/ChatScreen.tsx',
    'src/screens/SessionsScreen.tsx',
    'src/components/SessionsSidebar.tsx',
  ]) {
    const text = read(file);
    assert.match(text, /capability=\{state\.lastError\.capability\}/, file);
    assert.match(text, /reason=\{state\.lastError\.reason\}/, file);
    assert.match(text, /approvalId=\{state\.lastError\.approvalId\}/, file);
    assert.doesNotMatch(text, /status=\{state\.lastError/, 'status stays out of the banner input');
  }
  const store = read('src/store/StoreProvider.tsx');
  assert.match(store, /errorCapability\(error\)/);
  assert.match(store, /capability: nextCapability|\.\.\.\(capability \? \{ capability \} : \{\}\)/);
});


/* ------------------------------------------------------- T1226 ask / host-only */

test('T1226 — host_only_approval says only the host can approve, with or without capability', () => {
  setLang('zh');
  const copy = errorBannerCopy({
    code: 'host_only_approval',
    message: 'only the host may resolve a host-only approval',
    status: 403,
    capability: 'sessions.prompt',
  });
  assert.equal(copy.family, 'permission');
  assert.equal(copy.title, '只有主机能批准这个操作');
  assert.match(copy.hint ?? '', /主机专属/);
  const bare = errorBannerCopy({ code: 'host_only_approval', status: 403 });
  assert.equal(bare.title, '只有主机能批准这个操作');
  setLang('en');
  assert.equal(
    errorBannerCopy({ code: 'host_only_approval', status: 403 }).title,
    'Only the host can approve this action',
  );
  setLang('zh');
});

test('T1226 — reason:ask + approval_id says the request is waiting for the host', () => {
  setLang('zh');
  const refused = Object.assign(new Error('403 Forbidden'), {
    status: 403,
    code: 'guest_forbidden',
    body: {
      code: 'guest_forbidden',
      capability: 'sessions.prompt',
      reason: 'ask',
      approval_id: 'perm_ask_m1',
    },
  });
  assert.equal(errorApprovalId(refused), 'perm_ask_m1');
  assert.equal(errorRefusalReason(refused), 'ask');
  const copy = errorBannerCopy({
    message: refused.message,
    code: refused.code,
    body: refused.body,
  });
  assert.equal(copy.family, 'permission');
  assert.equal(copy.title, '已发送给主机审批（等待批准）');
  assert.match(copy.hint ?? '', /sessions\.prompt/);
  assert.match(copy.hint ?? '', /perm_ask_m1/);
  assert.doesNotMatch(copy.title, /缺少权限/);

  // The WS frame reducer threads reason + approval_id into lastError.
  const state = applyEvent(
    { ...initialChatState },
    frame(3, {
      code: 'guest_forbidden',
      capability: 'sessions.prompt',
      reason: 'ask',
      approval_id: 'perm_ask_m1',
    }),
  );
  assert.equal(state.lastError.reason, 'ask');
  assert.equal(state.lastError.approvalId, 'perm_ask_m1');
  assert.match(state.lastError.detail ?? '', /approval_id: perm_ask_m1/);
  const banner = bannerOf(state.lastError);
  assert.equal(banner.title, '已发送给主机审批（等待批准）');
  assert.match(banner.hint ?? '', /perm_ask_m1/);

  // No approval id → cannot promise a pending row; keep the capability line.
  const noId = errorBannerCopy({
    code: 'guest_forbidden',
    capability: 'sessions.prompt',
    reason: 'ask',
    status: 403,
  });
  assert.equal(noId.title, '缺少权限：sessions.prompt');

  setLang('en');
  const en = errorBannerCopy({
    code: 'guest_forbidden',
    capability: 'sessions.prompt',
    reason: 'ask',
    approvalId: 'perm_ask_m1',
    status: 403,
  });
  assert.match(en.title, /Sent to the host for approval/);
  assert.match(en.hint ?? '', /perm_ask_m1/);
  assert.doesNotMatch(`${en.title} ${en.hint ?? ''}`, /[\u4e00-\u9fff]/);
  setLang('zh');
});

test('T1226 — reportError keeps reason and approval_id from a 403 refusal', () => {
  const store = readFileSync(path.join(appRoot, 'src/store/StoreProvider.tsx'), 'utf8');
  assert.match(store, /errorApprovalId\(error\)/);
  assert.match(store, /errorRefusalReason\(error\)/);
  assert.match(store, /\.\.\.\(reason \? \{ reason \} : \{\}\)/);
  assert.match(store, /\.\.\.\(approvalId \? \{ approvalId \} : \{\}\)/);
});
