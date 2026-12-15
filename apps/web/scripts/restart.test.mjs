#!/usr/bin/env node
/**
 * Remote restart: the capability gate, the confirm gate, the `/api/info` poll
 * cadence and the honest timeout copy (no browser, no bundler).
 *
 *   node apps/web/scripts/restart.test.mjs
 *
 * `src/lib/restart.ts` is dependency-free and timer-injected, so the poll runs
 * on a hand-driven clock. Pinned here:
 *
 *   1. a daemon without `service.restart` renders no button and receives no request;
 *   2. 「重启服务」 opens the confirm box; cancel returns to idle, no POST;
 *   3. the confirm sends exactly one `POST /api/service/restart`;
 *   4. `GET /api/info` is polled every 1000 ms and the watch stops at 30 s;
 *   5. a live `/api/info` becomes 「已重启 · 版本 X」 and the button comes back;
 *   6. 30 s without a version → the SSH recovery command, never "auto-recovers";
 *   7. 409 → 「另一个重启正在进行中」 with one POST only, and `last_error` warns.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');
const libDir = path.join(SRC, 'lib');

const restart = await import(pathToFileURL(path.join(libDir, 'restart.ts')).href);
const { MESSAGES, t } = await import(pathToFileURL(path.join(libDir, 'i18n.ts')).href);

const PANEL = readFileSync(path.join(SRC, 'components', 'RestartPanel.tsx'), 'utf8');
const INSIGHTS = readFileSync(path.join(SRC, 'components', 'InsightsPage.tsx'), 'utf8');

/* --------------------------------------------------------------- fake clock */

/** Hand-driven clock: `advance(ms)` fires due timers at their own timestamps. */
function fakeClock() {
  let time = 0;
  const queue = [];
  return {
    now: () => time,
    setTimeout(handler, ms) {
      const handle = { at: time + ms, handler, cancelled: false };
      queue.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cancelled = true;
    },
    advance(ms) {
      const end = time + ms;
      for (;;) {
        const due = queue.filter((handle) => !handle.cancelled && handle.at <= end);
        if (due.length === 0) break;
        due.sort((a, b) => a.at - b.at);
        const [next] = due;
        queue.splice(queue.indexOf(next), 1);
        time = next.at;
        next.handler();
      }
      time = end;
    },
  };
}

/** Let the async tick's promises settle; fake timers never resolve by themselves. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/* --------------------------------------------------------------------- tests */

test('1. no `service.restart` capability → no panel, no request', () => {
  for (const caps of [undefined, null, [], ['sessions', 'relay'], {}]) {
    assert.equal(restart.hasRestartCapability(caps), false);
    assert.equal(restart.restartPanelVisible(caps, 'host'), false);
  }
  assert.equal(restart.restartPanelVisible(['service.restart'], 'host'), true);

  // T1301: super-admin only (host or admin guest) — a member never sees it,
  // and a role-less old daemon fails closed like every other role gate.
  assert.equal(restart.restartPanelVisible(['service.restart'], 'admin'), true);
  assert.equal(restart.restartPanelVisible(['service.restart'], 'member'), false);
  assert.equal(restart.restartPanelVisible(['service.restart'], undefined), false);
  assert.equal(restart.restartPanelVisible(['service.restart'], null), false);
  assert.equal(restart.restartPanelVisible(['service.restart'], 'owner'), false);
  assert.match(PANEL, /useStore\(\(state\) => state\.server\?\.actor_role\)/);
  assert.match(PANEL, /restartPanelVisible\(capabilities, actorRole\)/);

  // The component gates before it renders and before the notice request runs.
  assert.match(PANEL, /if \(!supported \|\| !transport\) return null;/);
  assert.match(PANEL, /if \(!supported \|\| !transport\) return;/);
  // Exactly one POST path exists in the panel.
  assert.equal(PANEL.match(/'\/api\/service\/restart'/g)?.length, 1);
  assert.equal(PANEL.match(/performRestart\(/g)?.length, 1);
  // And the diagnostics page is where it lives.
  assert.match(INSIGHTS, /<RestartPanel \/>/);
});

test('2. 「重启服务」 opens the confirm box; cancel sends nothing', () => {
  let state = restart.restartReducer(restart.INITIAL_RESTART_STATE, { type: 'open' });
  assert.equal(state.phase, 'confirm');
  const view = restart.restartView(state, 4096);
  assert.equal(view.confirmOpen, true);
  assert.equal(view.buttonDisabled, true, 'the primary button waits behind the dialog');
  assert.equal(MESSAGES['restart.confirm.body'].zh.includes('2–5'), true);

  state = restart.restartReducer(state, { type: 'cancel' });
  assert.deepEqual(state, restart.INITIAL_RESTART_STATE);
  assert.equal(restart.restartView(state, 4096).confirmOpen, false);

  // The POST lives behind the confirm button only: cancel dispatches `cancel`.
  assert.match(PANEL, /onClick=\{\(\) => dispatch\(\{ type: 'cancel' \}\)\}/);
  assert.equal(PANEL.match(/void submit\(\)/g)?.length, 1);
  assert.ok(
    PANEL.indexOf('restart-confirm-go') < PANEL.indexOf('void submit()'),
    'submit() is wired to the confirm button, not the trigger',
  );
});

test('3. confirming sends `POST /api/service/restart` exactly once', async () => {
  const clock = fakeClock();
  let posts = 0;
  let probes = 0;
  const finished = restart.performRestart({
    post: async () => {
      posts += 1;
      return { restarting: true, pid: 4242, version: '0.4.11', wait: false };
    },
    probe: async () => {
      probes += 1;
      return { version: '0.4.11' };
    },
    timers: clock,
  });
  await flush();
  assert.equal(posts, 1, 'the POST goes out before any poll');
  assert.equal(probes, 0, 'no probe before the first interval');
  clock.advance(1000);
  await flush();
  const result = await finished;

  assert.equal(posts, 1);
  assert.deepEqual(result, { kind: 'recovered', version: '0.4.11', alreadyRunning: false });
  // `/api/info` carries a 5 s transport cache; the watch must read through it.
  assert.match(PANEL, /cache: false/);
});

test('4. `/api/info` is polled every 1000 ms, and the watch stops at 30 s', async () => {
  const clock = fakeClock();
  const stamps = [];
  const watch = restart.watchRestart({
    probe: async () => {
      stamps.push(clock.now());
      throw new Error('connection refused');
    },
    timers: clock,
  });

  for (let second = 1; second <= 5; second += 1) {
    clock.advance(1000);
    await flush();
  }
  assert.deepEqual(stamps, [1000, 2000, 3000, 4000, 5000], 'first probe at +1 s, then +1 s each');

  for (let second = 6; second <= 29; second += 1) {
    clock.advance(1000);
    await flush();
  }
  assert.equal(stamps.length, 29);
  assert.deepEqual(
    stamps.map((stamp, index) => stamp - (index === 0 ? 0 : stamps[index - 1])),
    Array.from({ length: 29 }, () => 1000),
    'every gap is 1000 ms, none drifts',
  );

  clock.advance(1000);
  await flush();
  assert.deepEqual(await watch.done, { kind: 'timeout' });
  assert.equal(stamps.length, 29, 'no probe at the 30 s deadline');

  clock.advance(5000);
  await flush();
  assert.equal(stamps.length, 29, 'nothing is scheduled after the timeout');
});

test('5. a live `/api/info` reads 「已重启 · 版本 X」 and re-enables the button', async () => {
  const clock = fakeClock();
  let probes = 0;
  const finished = restart.performRestart({
    post: async () => ({ restarting: true }),
    probe: async () => {
      probes += 1;
      // Two dead answers (the process is still stopping), then the new one.
      return probes < 3 ? {} : { version: '0.4.11' };
    },
    timers: clock,
  });

  await flush();
  clock.advance(1000);
  await flush();
  clock.advance(1000);
  await flush();
  clock.advance(1000);
  await flush();
  const result = await finished;

  assert.deepEqual(result, { kind: 'recovered', version: '0.4.11', alreadyRunning: false });
  const state = restart.restartReducer(
    { phase: 'restarting', alreadyRunning: false },
    { type: 'settled', result },
  );
  const view = restart.restartView(state, 4096);
  assert.equal(view.statusKey, 'restart.state.recovered');
  assert.equal(view.buttonDisabled, false, 'the button comes back after recovery');
  assert.equal(t('restart.state.recovered', view.statusParams), '已重启 · 版本 0.4.11');
});

test('6. 30 s without a version → the SSH command, never "it recovers on its own"', async () => {
  const result = { kind: 'timeout', alreadyRunning: false };
  const state = restart.restartReducer(
    { phase: 'restarting', alreadyRunning: false },
    { type: 'settled', result },
  );
  const view = restart.restartView(state, 4096);
  assert.equal(view.statusKey, 'restart.state.timeout');
  assert.equal(view.recoveryCommand, 'nini serve --detach --port 4096');
  assert.equal(view.buttonDisabled, false, 'a watchdog deadline is retryable');
  assert.notEqual(view.tone, 'ok');

  // The direct URL owns the port; a relay pairing does not, so it defaults.
  assert.equal(restart.servicePort('http://127.0.0.1:4317'), 4317);
  assert.equal(restart.servicePort(undefined), 4096);
  assert.equal(
    restart.recoveryCommand(restart.servicePort('http://host:4317/')),
    'nini serve --detach --port 4317',
  );

  // No copy in the panel may promise a silent comeback.
  for (const key of Object.keys(MESSAGES).filter((name) => name.startsWith('restart.'))) {
    for (const lang of ['zh', 'en']) {
      assert.equal(
        /自动恢复|will recover (on its own|automatically)/i.test(MESSAGES[key][lang]),
        false,
        key,
      );
    }
  }
  assert.match(PANEL, /restart\.state\.timeoutHint/);
  assert.match(PANEL, /data-testid="restart-command"/);
});

test('7. 409 → busy copy, one POST only; `last_error` warns with the command', async () => {
  const clock = fakeClock();
  let posts = 0;
  const phases = [];
  const finished = restart.performRestart({
    post: async () => {
      posts += 1;
      throw Object.assign(new Error('a restart was already requested'), {
        status: 409,
        code: 'restart_in_progress',
        body: { code: 'restart_in_progress' },
      });
    },
    probe: async () => ({}),
    onPhase: (phase) => phases.push(phase),
    timers: clock,
  });

  await flush();
  for (let second = 1; second <= 30; second += 1) {
    clock.advance(1000);
    await flush();
  }
  const result = await finished;

  assert.equal(posts, 1, '409 never re-posts');
  assert.deepEqual(phases, ['busy']);
  assert.equal(result.kind, 'timeout');
  assert.equal(result.alreadyRunning, true);

  let state = restart.restartReducer(restart.INITIAL_RESTART_STATE, { type: 'open' });
  state = restart.restartReducer(state, { type: 'submit' });
  state = restart.restartReducer(state, { type: 'busy' });
  const busyView = restart.restartView(state, 4096);
  assert.equal(busyView.statusKey, 'restart.state.busy');
  assert.equal(busyView.buttonDisabled, true, 'no second trigger while another restart runs');
  assert.match(t('restart.state.busy'), /另一个重启正在进行中/);

  // A recorded failure is surfaced with the same recovery command.
  assert.deepEqual(restart.restartNotice({ version: '0.4.11' }), { lastError: null });
  assert.deepEqual(restart.restartNotice({ restart: { requested_at: 1, last_error: null } }), {
    lastError: null,
  });
  const notice = restart.restartNotice({ restart: { requested_at: 1, last_error: 'helper died' } });
  assert.deepEqual(notice, { lastError: 'helper died' });
  assert.equal(t('restart.lastError', { error: notice.lastError }), '上次重启失败：helper died');
  assert.match(PANEL, /data-testid="restart-last-error"/);
  assert.match(PANEL, /recoveryCommand\(port\)/);
});

/* ------------------------------------------------------------------ T1235 */

const errCopyBuild = await compileForNode(
  [path.join(webDir, 'src/lib/errorCopy.ts'), path.join(webDir, 'src/lib/i18n.ts')],
  'nini-restart-errcopy-',
);
const errCopy = await errCopyBuild.load('lib/errorCopy.js');
const errI18n = await errCopyBuild.load('lib/i18n.js');
test.after(() => errCopyBuild.cleanup());

test('8. T1235: `restart_helper_failed` renders the new localized sentence, not a fixed 「重启失败」', async () => {
  errI18n.setLang('zh');
  const error = Object.assign(new Error('cannot spawn the helper: ENOENT'), {
    status: 500,
    code: 'restart_helper_failed',
  });
  const finished = restart.performRestart({
    post: async () => {
      throw error;
    },
    probe: async () => ({ version: '0.4.11' }),
    describeError: (caught) => {
      const message = caught instanceof Error ? caught.message : String(caught);
      const copy = errCopy.serviceErrorCopyFromError(caught);
      return copy ? { message, copy: `${copy.title} · ${copy.body}` } : { message };
    },
  });
  const result = await finished;
  assert.equal(result.kind, 'failed');
  assert.match(result.copy, /重启助手启动失败/, 'known code gets its localized title');
  assert.match(result.copy, /手动重启/, 'and the actionable body');
  assert.doesNotMatch(result.copy, /cannot spawn/, 'raw English detail is not the headline');

  const state = restart.restartReducer(
    { phase: 'restarting', alreadyRunning: false },
    { type: 'settled', result },
  );
  const view = restart.restartView(state, 4096);
  assert.equal(view.statusKey, null, 'no fixed 「重启请求失败：…」 line over the new copy');
  assert.equal(view.statusText, result.copy);
  assert.equal(view.tone, 'error');

  // Wiring: the panel must pass the real classifier (known code -> copy).
  assert.match(PANEL, /serviceErrorCopyFromError/);
  assert.match(PANEL, /describeError:/);
  assert.match(PANEL, /\{!statusKey && view\.statusText && \(/);

  // Unknown failures keep the old raw-message path (never swallowed).
  const unknown = restart.performRestart({
    post: async () => {
      throw new Error('boom');
    },
    probe: async () => ({}),
  });
  const unknownResult = await unknown;
  assert.equal(unknownResult.kind, 'failed');
  assert.equal(unknownResult.message, 'boom');
  assert.equal(unknownResult.copy, undefined);
  const unknownView = restart.restartView({ phase: 'failed', message: 'boom' }, 4096);
  assert.equal(unknownView.statusKey, 'restart.state.failed');
  assert.match(t('restart.state.failed', unknownView.statusParams), /重启请求失败：boom/);
});

/* ------------------------------------------------------------------ contract */

test('the wire contract literals match the daemon', () => {
  assert.equal(restart.RESTART_CAPABILITY, 'service.restart');
  assert.equal(restart.RESTART_POLL_INTERVAL_MS, 1000);
  assert.equal(restart.RESTART_TIMEOUT_MS, 30000);
  for (const key of ['restart.state.restartingHint', 'restart.state.timeout']) {
    for (const lang of ['zh', 'en']) {
      assert.ok(MESSAGES[key][lang], `${key}.${lang}`);
    }
  }
  assert.match(MESSAGES['restart.state.timeout'].zh, /30 秒/);
  assert.equal(restart.probeVersion({ version: '0.4.11' }), '0.4.11');
  assert.equal(restart.probeVersion({}), null);
  assert.equal(restart.probeVersion(null), null);
  assert.equal(restart.isRestartConflict({ status: 409, code: 'restart_in_progress' }), true);
  assert.equal(restart.isRestartConflict({ status: 500 }), false);
});
