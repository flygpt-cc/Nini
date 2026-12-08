#!/usr/bin/env node
/**
 * `/stop` — 输入框里的斜杠命令结束当前回合（Web 控制台，桌面壳同源）。
 *
 *   node apps/web/scripts/slash-stop.test.mjs
 *
 * 2026-12-08：停止按钮早就有了，但 `COMMANDS` 里没有 `/stop` —— 敲 `/stop`
 * 回车只是一句普通 prompt。这里钉住四条契约（第 5 条是 composer 的接线）：
 *
 *   1. 有回合在跑 → 走 store 现有的 `abort()`（真 store + fake transport：只出
 *      一条 `POST …/abort`，**没有任何 `POST …/prompt`**），提示「已停止当前回合」；
 *   2. 空闲 → 中性 info「没有正在进行的回合」，**一条请求都不发**、不弹 error；
 *   3. `/` 面板能搜到 `/stop`：中英描述都能命中（`停止` / `stop`）；
 *   4. 提示文案中英正确，并如实写明 abort 会**同时清空排队消息**；
 *   5. composer 把 `/stop` 拦在 `sendPrompt` 之前（`/` 面板被 Esc 关掉也不外发）。
 *
 * 运行态判定沿用 `turnIsRunning({ pendingTurn, sending, status })`，与停止按钮
 * 完全同一份输入（见 `stop-turn-state.test.mjs`）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-slash-stop-web-'));
const buildDir = path.join(outDir, 'build');

const tsconfigPath = path.join(outDir, 'tsconfig.test.json');
writeFileSync(
  tsconfigPath,
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'commonjs',
        moduleResolution: 'node10',
        outDir: buildDir,
        rootDir: repoRoot,
        baseUrl: repoRoot,
        paths: { '@nini/sdk-ts': ['packages/nini-sdk-ts/src/index.ts'] },
        skipLibCheck: true,
        esModuleInterop: true,
        strict: true,
        ignoreDeprecations: '6.0',
        types: [],
      },
      include: [
        path.join(webDir, 'src/store/useStore.ts'),
        path.join(webDir, 'src/store/events.ts'),
        path.join(webDir, 'src/lib/pendingTurn.ts'),
        path.join(webDir, 'src/lib/slashStop.ts'),
        path.join(webDir, 'src/lib/diff.d.ts'),
      ],
    },
    null,
    2,
  ),
);
execFileSync(tscBin, ['-p', tsconfigPath], { stdio: ['ignore', 'ignore', 'inherit'] });
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(buildDir, 'node_modules'), 'dir');

const sdkOut = path.join(buildDir, 'packages/nini-sdk-ts/src/index.js');
const rewrite = (dir) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      rewrite(full);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const source = readFileSync(full, 'utf8');
    if (!source.includes('@nini/sdk-ts')) continue;
    writeFileSync(full, source.split('"@nini/sdk-ts"').join(JSON.stringify(sdkOut)));
  }
};
rewrite(path.join(buildDir, 'apps'));

const { useStore } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/store/useStore.js')).href
);
const { isStopCommand, runStopCommand, STOP_NOTICE_KEYS } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/slashStop.js')).href
);
const { COMMANDS, commandSearchText, findCommand } = await import(
  pathToFileURL(path.join(webDir, 'src/lib/composerCommands.ts')).href
);
const { fuzzyScore } = await import(
  pathToFileURL(path.join(webDir, 'src/lib/composerTrigger.ts')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(webDir, 'src/lib/i18n.ts')).href);

test.after(() => {
  setLang(null);
  rmSync(outDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ fakes */

const SESSION = {
  id: 'ses_a',
  title: 'A',
  cwd: '/tmp/a',
  status: 'idle',
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:01.000Z',
};

/** Every request the composer path could make is recorded here. */
const requests = [];

function apiError(status, body = {}) {
  const error = new Error(body?.message ?? `http ${status}`);
  error.status = status;
  error.code = body?.code;
  error.body = body;
  return error;
}

const fakeClient = {
  transport: {
    request: async (method, pathName) => {
      requests.push({ method, path: pathName });
      throw apiError(500, { message: 'the /stop path must not call the transport' });
    },
  },
  abort: async (sessionId) => {
    requests.push({ method: 'POST', path: `/api/sessions/${sessionId}/abort` });
    return {};
  },
};

function resetStore({ status = 'idle' } = {}) {
  requests.length = 0;
  useStore.setState({
    lastSeq: 0,
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities: [] },
    sessions: { ses_a: { ...SESSION, status } },
    sessionOrder: ['ses_a'],
    pinnedIds: [],
    activeSessionId: 'ses_a',
    messages: {},
    messageById: {},
    parts: {},
    partById: {},
    permissions: [],
    policyNotices: [],
    turnPermissionCount: {},
    turnKey: {},
    historyLoaded: {},
    history: {},
    queues: {},
    sending: {},
    pendingTurn: {},
    busyNotice: null,
    imageNotice: null,
    fileVersion: 0,
    toasts: [],
    ptyVersion: 0,
    checkpoints: {},
    checkpointExhausted: {},
    steerMeta: {},
    steerRetracted: {},
    breakLines: {},
    evicted: {},
    turnPhase: {},
    jobs: {},
    jobsLoaded: {},
    transport: fakeClient,
    mode: 'live',
    status: 'connected',
  });
}

/** The `notify` the Composer passes: resolve the i18n key, remember the level. */
function collectNotices() {
  const shown = [];
  return {
    shown,
    notify: (notice, key) => shown.push({ notice, key, text: t(key), level: 'info' }),
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 有回合在跑：/stop → store 的 abort，只此一条请求（永不 /prompt）             */
/* -------------------------------------------------------------------------- */

test('/stop 在有回合时调用 abort，只发 POST …/abort，绝不下发 POST …/prompt', async () => {
  resetStore({ status: 'running' });
  const { shown, notify } = collectNotices();

  const outcome = await runStopCommand({
    running: true,
    // 和 Composer 接线一致：silent 只关掉 store 自己的 toast，请求/清队列不变。
    abort: () => useStore.getState().abort({ silent: true }),
    notify,
  });

  assert.equal(outcome, 'stopped');
  assert.deepEqual(
    requests,
    [{ method: 'POST', path: '/api/sessions/ses_a/abort' }],
    '只有一条 abort；任何 /prompt 都会让 fake transport 抛 500 并在这里现形',
  );
  assert.equal(
    requests.some((entry) => entry.path.endsWith('/prompt')),
    false,
    '/stop 永不下发 prompt',
  );
  assert.deepEqual(shown, [
    {
      notice: 'stopped',
      key: 'composer.notice.stopped',
      text: t('composer.notice.stopped'),
      level: 'info',
    },
  ]);
  // silent：store 不再自己叠一条 toast，用户只看到 /stop 的这一条。
  assert.deepEqual(useStore.getState().toasts, [], 'silent 只压制 store 自己的那条');
});

/* -------------------------------------------------------------------------- */
/* 2. 空闲：中性提示，一条请求都不发，不弹 error                                  */
/* -------------------------------------------------------------------------- */

test('/stop 在空闲时给中性 info：不发请求、不弹 error', async () => {
  resetStore({ status: 'idle' });
  // pendingTurn / sending 全空 —— 回合态为假。
  const { shown, notify } = collectNotices();
  let abortCalls = 0;

  const outcome = await runStopCommand({
    running: false,
    abort: async () => {
      abortCalls += 1;
    },
    notify,
  });

  assert.equal(outcome, 'idle');
  assert.equal(abortCalls, 0, '空闲不调 abort');
  assert.deepEqual(requests, [], '空闲一条请求都不发');
  assert.deepEqual(shown, [
    {
      notice: 'idle',
      key: 'composer.notice.noTurn',
      text: t('composer.notice.noTurn'),
      level: 'info',
    },
  ]);
  assert.deepEqual(useStore.getState().toasts, [], '不弹 error');
});

/* -------------------------------------------------------------------------- */
/* 3. `/` 面板能搜到 /stop（中英描述都命中）                                      */
/* -------------------------------------------------------------------------- */

test('/ 面板能搜到 /stop：`stop` 与 `停止` 都命中', () => {
  const ids = (query) =>
    COMMANDS.map((command) => ({
      command,
      score: fuzzyScore(query, commandSearchText(command, t(command.descriptionKey))),
    }))
      .filter((entry) => entry.score !== null)
      .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
      .map((entry) => entry.command.id);

  assert.equal(findCommand('/stop')?.id, 'stop');
  assert.equal(STOP_NOTICE_KEYS.stopped, 'composer.notice.stopped');

  // 目录顺序：`model` 之后、`compact` 之前（三端同一份心智模型）。
  const order = COMMANDS.map((command) => command.id);
  assert.equal(order.indexOf('stop'), order.indexOf('model') + 1);
  assert.equal(order.indexOf('compact'), order.indexOf('stop') + 1);

  setLang('zh');
  assert.equal(ids('stop')[0], 'stop', '英文名可搜');
  assert.equal(ids('停止')[0], 'stop', '中文描述可搜');

  setLang('en');
  assert.equal(ids('stop')[0], 'stop', '英文描述可搜');
  assert.equal(ids('stop')[0], 'stop');
  setLang(null);
});

/* -------------------------------------------------------------------------- */
/* 4. 文案：中英正确，且如实说明 abort 会同时清空排队消息                           */
/* -------------------------------------------------------------------------- */

test('/stop 的提示文案中英正确，并写明排队消息同时清空', () => {
  setLang('zh');
  assert.equal(t('cmd.stop.desc'), '停止当前回合');
  assert.match(t('composer.notice.stopped'), /已停止当前回合/);
  assert.match(t('composer.notice.stopped'), /排队消息.*清空/, '清 FIFO 是 abort 的真实行为');
  assert.equal(t('composer.notice.noTurn'), '没有正在进行的回合');
  assert.match(t('composer.help.body'), /\/stop/, '/help 里能查到 /stop');

  setLang('en');
  assert.equal(t('cmd.stop.desc'), 'Stop the running turn');
  assert.match(t('composer.notice.stopped'), /Stopped the running turn/);
  assert.match(t('composer.notice.stopped'), /queued messages.*cleared/i);
  assert.equal(t('composer.notice.noTurn'), 'No turn is running');
  assert.match(t('composer.help.body'), /\/stop/);

  setLang(null);
});

/* -------------------------------------------------------------------------- */
/* 5. composer 接线：`/stop` 在 sendPrompt 之前被拦下                              */
/* -------------------------------------------------------------------------- */

test('composer 在 submit 里先拦 /stop（面板被 Esc 关掉也不外发 prompt）', () => {
  const source = readFileSync(path.join(webDir, 'src/components/Composer.tsx'), 'utf8');
  const guard = source.indexOf('isStopCommand(text)');
  const prompt = source.indexOf('await sendPrompt(value, images, options)');
  assert.ok(guard > 0, 'submit() 里有 /stop 的本地分支');
  assert.ok(prompt > 0, 'sendPrompt 调用还在');
  assert.ok(guard < prompt, '/stop 的检查必须排在 sendPrompt 之前');

  // 命令分派：stop → runStopCommand（不是 sendPrompt / newSession）。
  const dispatch = source.slice(source.indexOf("case 'stop'"), source.indexOf("case 'files'"));
  assert.match(dispatch, /runStopCommand\(\{/);
  assert.match(dispatch, /abort\(\{ silent: true \}\)/);

  // `/stop` 是纯本地命令：内容不进 prompt 路径。
  assert.equal(isStopCommand('/stop'), true);
  assert.equal(isStopCommand('  /stop  '), true);
  assert.equal(isStopCommand('/stops'), false);
  assert.equal(isStopCommand('/stop now'), false);
});
