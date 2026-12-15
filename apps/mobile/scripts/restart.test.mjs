#!/usr/bin/env node
/**
 * 「重启服务」 from the phone (pure, no device, no Expo).
 *
 *   node apps/mobile/scripts/restart.test.mjs
 *
 * `POST /api/service/restart` answers 202 and the daemon stops ~400 ms later,
 * so the app has to ask, wait, and be honest about what it saw. This test pins
 * the seven behaviours that are easy to regress without a simulator:
 *
 *   1. capability missing → no entry, and no request can even be started;
 *   2. the confirm dialog's cancel button carries no handler (never POSTs);
 *   3. confirm → exactly one POST, even if start() is called twice;
 *   4. after the 202, `/api/info` is polled every 1000 ms (fake clock: count);
 *   5. recovery prints 「已重启 · 版本 X」 from the polled `/api/info`;
 *   6. 30 s of silence → the timeout copy + `nini serve --detach --port N`,
 *      and no "restarted" claim;
 *   7. 409 → 「另一个重启正在进行」; `/api/info.restart.last_error` → warning +
 *      recovery command; a dropped socket during the restart does not raise
 *      the 「连接已断开」 banner (and the same error outside a restart does).
 *
 * The module under test is `src/service/restart.ts` — compiled with the app's
 * own `tsc` flags (same trick as `disconnect.test.mjs`), then imported.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-restart-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src/service/restart.ts'),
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
    '--strict',
    '--skipLibCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const {
  RESTART_CAPABILITY,
  RESTART_DEADLINE_MS,
  RESTART_POLL_INTERVAL_MS,
  canStartRestart,
  createRestartFlow,
  hasRestartCapability,
  isConnectionError,
  isRestartAccepted,
  isRestartInProgress,
  recoveryCommand,
  restartAlertButtons,
  restartCopy,
  restartInfoOf,
  restartStatus,
  restartSuppressesError,
  restartWarning,
  servicePortFrom,
} = await import(pathToFileURL(path.join(outDir, 'service', 'restart.js')).href);
const { setLang } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/** A flow whose clock never waits: `sleep` records the cadence instead. */
function fakeFlow(overrides = {}) {
  const states = [];
  const sleeps = [];
  let posts = 0;
  const deps = {
    post: async () => {
      posts += 1;
      return { restarting: true, pid: 4242, version: '0.4.11', wait: false };
    },
    info: async () => ({ version: '0.4.12', capabilities: [RESTART_CAPABILITY] }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onState: (state) => states.push(state),
    port: 4096,
    ...overrides,
  };
  const flow = createRestartFlow(deps);
  return { flow, states, sleeps, posts: () => posts };
}

/** An error shaped like the SDK's `NiniApiError`. */
function apiError(status, code) {
  return Object.assign(new Error(code), { status, code, retryable: false });
}

/* ------------------------------------------------- 1. the capability gate */

test('capability missing → no entry, and no request can be started', () => {
  assert.equal(RESTART_CAPABILITY, 'service.restart');
  assert.equal(hasRestartCapability(null), false);
  assert.equal(hasRestartCapability([]), false);
  assert.equal(hasRestartCapability(['sessions.pin', 'prompt.steer']), false);
  assert.equal(hasRestartCapability(['sessions.pin', RESTART_CAPABILITY]), true);

  // The row's gate: without the bit there is no start, so no POST.
  assert.equal(canStartRestart(null, 'idle'), false);
  assert.equal(canStartRestart([], 'idle'), false);

  // DetailsSheet renders the row only behind `canRestart`, and the provider
  // refuses to start without the capability bit.
  const sheet = source('src/components/DetailsSheet.tsx');
  assert.match(sheet, /\{canRestart && onRestart \?/);
  assert.match(sheet, /testID="details-restart"/);
  const provider = source('src/store/StoreProvider.tsx');
  assert.match(provider, /canStartRestart\(capabilitiesRef\.current, restartRef\.current\.phase\)/);
  assert.match(
    provider,
    /canRestart: hasRestartCapability\(capabilities\) && isSuperAdminRole\(actorRole\)/,
  );
  // T1301: a member never sees the DetailsSheet row or can start the flow.
  assert.match(provider, /isSuperAdminRole\(actorRoleRef\.current\)/);
  assert.match(provider, /from '\.\.\/pairings\/admin'/);

  // An old daemon also means the flow is never constructed; `start` is what
  // posts, so "no request" is structural.
  const { flow, posts } = fakeFlow();
  assert.equal(flow.state.phase, 'idle');
  assert.equal(posts(), 0);
});

/* --------------------------------------------- 2. cancel never posts */

test('confirm-cancel sends no request and carries no handler', () => {
  let confirmed = 0;
  const buttons = restartAlertButtons(() => {
    confirmed += 1;
  });
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].style, 'cancel');
  assert.equal(buttons[0].onPress, undefined, 'cancel must not have a handler');
  assert.equal(buttons[1].style, 'destructive');
  assert.equal(typeof buttons[1].onPress, 'function');

  const { flow, posts } = fakeFlow();
  // "Tap cancel": nothing is invoked because there is nothing to invoke.
  buttons[0].onPress?.();
  assert.equal(confirmed, 0);
  assert.equal(posts(), 0);
  assert.equal(flow.state.phase, 'idle');
});

test('confirm copy says the link drops and comes back in 2–5 seconds', () => {
  setLang('zh');
  const zh = restartCopy();
  assert.equal(zh.action, '重启服务');
  assert.match(zh.title, /重启服务/);
  assert.match(zh.message, /2–5 秒/);
  assert.match(zh.hint, /2–5 秒/);
  assert.equal(zh.cancel, '取消');
  assert.equal(zh.confirm, '重启');

  setLang('en');
  const en = restartCopy();
  assert.equal(en.action, 'Restart service');
  assert.match(en.message, /2–5 seconds/);
  assert.equal(en.cancel, 'Cancel');
  assert.equal(en.confirm, 'Restart');
  setLang('zh');
});

/* ------------------------------------------ 3. confirm → exactly one POST */

test('confirm posts exactly once, even if start() is re-entered', async () => {
  const { flow, posts, states } = fakeFlow();
  const buttons = restartAlertButtons(() => void flow.start());
  buttons[1].onPress();
  buttons[1].onPress(); // a double-tap on the native button
  await flow.start(); // the store's own re-entry guard, same tick
  await flow.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts(), 1, 'a restart window must never see two POSTs');
  assert.equal(states[0].phase, 'posting');
  assert.equal(flow.state.phase, 'done');
});

/* ------------------------------------------------ 4. 1 s poll cadence */

test('after the 202, /api/info is polled every second', async () => {
  let infoCalls = 0;
  const { flow, sleeps, states } = fakeFlow({
    info: async () => {
      infoCalls += 1;
      if (infoCalls < 3) throw apiError(0, 'network_error'); // still restarting
      return { version: '0.4.12' };
    },
  });
  await flow.start();
  assert.equal(infoCalls, 3);
  assert.deepEqual(sleeps, [
    RESTART_POLL_INTERVAL_MS,
    RESTART_POLL_INTERVAL_MS,
    RESTART_POLL_INTERVAL_MS,
  ]);
  assert.equal(RESTART_POLL_INTERVAL_MS, 1000);
  assert.equal(states.map((state) => state.phase).join('>'), 'posting>polling>done');
});

/* ------------------------------------------------- 5. the recovery copy */

test('recovery reads 「已重启 · 版本 X」 from the polled /api/info', async () => {
  const { flow } = fakeFlow({ info: async () => ({ version: '0.4.12-dev' }) });
  setLang('zh');
  await flow.start();
  const status = restartStatus(flow.state);
  assert.equal(status.text, '已重启 · 版本 0.4.12-dev');
  assert.equal(status.tone, 'ok');

  setLang('en');
  assert.equal(restartStatus(flow.state).text, 'Restarted · version 0.4.12-dev');
  setLang('zh');
  assert.equal(restartStatus({ phase: 'idle' }), null);
});

/* ---------------------------------------------- 6. 30 s timeout, no lie */

test('30 s of silence → timeout copy + recovery command, no false promise', async () => {
  let infoCalls = 0;
  const { flow, sleeps } = fakeFlow({
    info: async () => {
      infoCalls += 1;
      throw apiError(0, 'network_error');
    },
  });
  await flow.start();
  assert.equal(RESTART_DEADLINE_MS, 30_000);
  assert.equal(sleeps.length, 30, 'one poll per second for 30 s');
  assert.equal(infoCalls, 30);
  assert.ok(sleeps.every((ms) => ms === 1000));
  assert.equal(flow.state.phase, 'timeout');

  setLang('zh');
  const status = restartStatus(flow.state, 4096);
  assert.equal(status.text, '服务没有在 30 秒内恢复');
  assert.equal(status.command, 'nini serve --detach --port 4096');
  assert.doesNotMatch(status.text, /已重启/, 'a timeout must not claim success');
  assert.equal(status.tone, 'error');

  setLang('en');
  assert.equal(
    restartStatus(flow.state, 4096).text,
    'The service did not come back within 30 seconds',
  );
  setLang('zh');

  // Known-port parsing: direct URL → its port; relay/unknown → 4096 default.
  assert.equal(recoveryCommand(null), 'nini serve --detach --port 4096');
  assert.equal(recoveryCommand(7788), 'nini serve --detach --port 7788');
  assert.equal(servicePortFrom('http://127.0.0.1:7788'), 7788);
  assert.equal(servicePortFrom('http://mac.local'), null);
  assert.equal(servicePortFrom('wss://relay.example/ws'), null);
});

/* ------------------------------------- 7. 409, last_error, and the banner */

test('409 and last_error are states, not failures; the drop is not a banner', async () => {
  // 409 → 「另一个重启正在进行」, no polling.
  let infoCalls = 0;
  const busy = fakeFlow({
    post: async () => {
      throw apiError(409, 'restart_in_progress');
    },
    info: async () => {
      infoCalls += 1;
      return { version: '0.4.12' };
    },
  });
  assert.equal(isRestartInProgress(apiError(409, 'restart_in_progress')), true);
  assert.equal(isRestartInProgress(apiError(500, 'restart_helper_failed')), false);
  await busy.flow.start();
  assert.equal(busy.flow.state.phase, 'in_progress');
  assert.equal(infoCalls, 0);
  setLang('zh');
  assert.equal(restartStatus(busy.flow.state).text, '另一个重启正在进行');
  setLang('en');
  assert.equal(restartStatus(busy.flow.state).text, 'Another restart is already in progress');
  setLang('zh');

  // `/api/info.restart.last_error` → warning + recovery command.
  const info = {
    version: '0.4.12',
    restart: { requested_at: 1790000000, last_error: 'port 4096 still in use' },
  };
  assert.deepEqual(restartInfoOf(info), {
    requestedAt: 1790000000,
    lastError: 'port 4096 still in use',
  });
  assert.deepEqual(restartInfoOf({ version: '0.4.12' }), { requestedAt: null, lastError: null });
  assert.equal(restartWarning(null), null);
  const warning = restartWarning(restartInfoOf(info).lastError, 4096);
  assert.match(warning.text, /上次重启没有成功/);
  assert.match(warning.text, /port 4096 still in use/);
  assert.equal(warning.command, 'nini serve --detach --port 4096');

  // The accepted body gate (a 202 without `restarting:true` is not an ack).
  assert.equal(isRestartAccepted({ restarting: true }), true);
  assert.equal(isRestartAccepted({}), false);
  assert.equal(isRestartAccepted(null), false);

  // The one banner rule that matters: a socket/network error while the restart
  // is in flight is expected and suppressed; the same error outside it is not,
  // and a real rejection during the restart still shows.
  const drop = { code: 'socket', message: '连接断开，正在从 seq 12 重连：' };
  assert.equal(isConnectionError(drop), true);
  assert.equal(restartSuppressesError('polling', drop), true);
  assert.equal(
    restartSuppressesError('posting', { code: 'network_error', message: 'Network request failed' }),
    true,
  );
  assert.equal(restartSuppressesError('idle', drop), false, 'outside a restart the drop must show');
  assert.equal(restartSuppressesError('done', drop), false);
  assert.equal(restartSuppressesError('polling', apiError(409, 'session_busy')), false);

  // The provider consults exactly that rule before dispatching an error, and
  // the reconnect itself stays the SDK transport's existing backoff loop.
  const provider = source('src/store/StoreProvider.tsx');
  assert.match(provider, /restartSuppressesError\(restartRef\.current\.phase/);
  assert.match(provider, /client\.info\(\{ cache: false \}\)/, 'polling must bypass the 5 s cache');
  const moduleSource = source('src/service/restart.ts');
  assert.doesNotMatch(moduleSource, /new WebSocket|reconnectTimer|setInterval/);
});


/* ------------------------------------- 8. T1235: known error code → copy */

test('T1235: a failed restart maps known server error codes to localized copy', async () => {
  setLang('zh');
  const helper = fakeFlow({
    post: async () => {
      throw apiError(500, 'restart_helper_failed');
    },
  });
  await helper.flow.start();
  assert.equal(helper.flow.state.phase, 'failed');
  const zh = restartStatus(helper.flow.state);
  assert.equal(zh.tone, 'error');
  assert.match(zh.text, /重启助手启动失败/);
  assert.match(zh.text, /手动重启/);
  assert.notEqual(zh.text, '重启请求没有成功，请检查连接后重试');

  setLang('en');
  assert.equal(
    restartStatus(helper.flow.state).text,
    'Restart helper failed · The restart helper could not start; restart the service on the host manually.',
  );
  setLang('zh');

  // The code may sit inside the error body instead of on the error itself.
  const nested = fakeFlow({
    post: async () => {
      throw { status: 500, body: { code: 'restart_helper_failed' } };
    },
  });
  await nested.flow.start();
  assert.match(restartStatus(nested.flow.state).text, /重启助手启动失败/);

  // Unknown codes keep the old path: never 「未知错误」 or a raw English code.
  const unknown = fakeFlow({
    post: async () => {
      throw apiError(500, 'mystery_failure');
    },
  });
  await unknown.flow.start();
  assert.equal(unknown.flow.state.phase, 'failed');
  assert.equal(restartStatus(unknown.flow.state).text, '重启请求没有成功，请检查连接后重试');
  assert.equal(restartStatus(unknown.flow.state).tone, 'error');

  // A POST that resolves without `restarting:true` is the same generic failure.
  const unaccepted = fakeFlow({ post: async () => ({ ok: true }) });
  await unaccepted.flow.start();
  assert.equal(restartStatus(unaccepted.flow.state).text, '重启请求没有成功，请检查连接后重试');

  // 409 is a state, never classified as the failed copy.
  const busy = fakeFlow({
    post: async () => {
      throw apiError(409, 'restart_in_progress');
    },
  });
  await busy.flow.start();
  assert.equal(busy.flow.state.phase, 'in_progress');
  assert.equal(restartStatus(busy.flow.state).text, '另一个重启正在进行');

  assert.match(source('src/service/restart.ts'), /serviceErrorCopy\(/);
});
