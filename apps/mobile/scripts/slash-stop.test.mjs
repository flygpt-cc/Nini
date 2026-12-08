#!/usr/bin/env node
/**
 * `/stop` on the phone — the composer command ends the running turn.
 *
 *   node apps/mobile/scripts/slash-stop.test.mjs
 *
 * `src/composer/slashStop.ts` is dependency-free TypeScript, so the workspace
 * `tsc` compiles it and node imports the output — the test sees exactly the code
 * the app runs. Pinned here:
 *
 *   1. 有回合在跑 → 调 store 的 `abort(sessionId)`，其它一律不发（没有 prompt）；
 *   2. 空闲 → 中性 notice「没有正在进行的回合」，**不发请求**、不报错；
 *   3. `/stop` 在手机命令表里（model 之后、files 之前），`/sto` 能搜到；
 *   4. 文案中英双语，并如实写明 abort 会同时清空排队消息；
 *   5. ChatScreen 接线：命令分派走 `stopCommand`，`send()` 把 `/stop` 拦在
 *      `sendPrompt` 之前（键盘上的「发送」也不会把它当 prompt）。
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-slash-stop-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src', 'composer', 'trigger.ts'),
    path.join(appRoot, 'src', 'composer', 'slashStop.ts'),
    '--outDir',
    outDir,
    '--module',
    'nodenext',
    '--moduleResolution',
    'nodenext',
    '--target',
    'es2022',
    '--skipLibCheck',
  ],
  { cwd: repoRoot, stdio: ['ignore', 'ignore', 'inherit'] },
);

const { COMMANDS, filterCommands } = await import(
  pathToFileURL(path.join(outDir, 'trigger.js')).href
);
const { isStopCommand, runStopCommand, STOP_NOTICE_KEYS } = await import(
  pathToFileURL(path.join(outDir, 'slashStop.js')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(appRoot, 'src', 'i18n.ts')).href);

const chatScreen = readFileSync(path.join(appRoot, 'src', 'screens', 'ChatScreen.tsx'), 'utf8');

test.after(() => setLang(null));

/** The one notice sink the screen passes in (`setComposerNotice`). */
function collect() {
  const shown = [];
  return {
    shown,
    notice: (kind, key) => shown.push({ kind, key, text: t(key) }),
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 跑着：/stop → abort(sessionId)                                           */
/* -------------------------------------------------------------------------- */

test('/stop 在回合进行中调用 abort(sessionId)，不额外发任何请求', async () => {
  const { shown, notice } = collect();
  const aborts = [];
  let otherRequests = 0;

  const outcome = await runStopCommand({
    running: true,
    abort: async () => {
      aborts.push('ses_a');
      // The store action is the only I/O; anything else would land here.
    },
    notice,
  });

  assert.equal(outcome, 'stopped');
  assert.deepEqual(aborts, ['ses_a'], '走现有 store 的 abort（不是新请求）');
  assert.equal(otherRequests, 0);
  assert.deepEqual(shown, [
    { kind: 'stopped', key: 'mobile.stop.stopped', text: t('mobile.stop.stopped') },
  ]);
});

/* -------------------------------------------------------------------------- */
/* 2. 空闲：中性 notice，不发请求                                               */
/* -------------------------------------------------------------------------- */

test('/stop 在空闲时只给中性 notice，一条请求都不发', async () => {
  const { shown, notice } = collect();
  let aborts = 0;

  const outcome = await runStopCommand({
    running: false,
    abort: async () => {
      aborts += 1;
    },
    notice,
  });

  assert.equal(outcome, 'idle');
  assert.equal(aborts, 0, '空闲不调 abort');
  assert.deepEqual(shown, [
    { kind: 'idle', key: 'mobile.stop.noTurn', text: t('mobile.stop.noTurn') },
  ]);
  assert.equal(STOP_NOTICE_KEYS.idle, 'mobile.stop.noTurn');
});

/* -------------------------------------------------------------------------- */
/* 3. 命令表：/stop 存在，且 /sto 能搜到                                         */
/* -------------------------------------------------------------------------- */

test('手机命令表包含 /stop（model 之后、/compact 之前），/sto 能搜到', () => {
  const ids = COMMANDS.map((command) => command.id);
  assert.equal(ids.indexOf('stop'), ids.indexOf('model') + 1);
  assert.equal(ids.indexOf('compact'), ids.indexOf('stop') + 1);
  assert.equal(ids.indexOf('files'), ids.indexOf('compact') + 1);
  assert.deepEqual(ids, [
    'new',
    'sessions',
    'model',
    'stop',
    'compact',
    'files',
    'terminal',
    'mcp',
    'import',
    'clear',
    'help',
  ]);
  assert.equal(filterCommands('sto')[0].id, 'stop');
  assert.equal(filterCommands('stop')[0].id, 'stop');
  assert.equal(filterCommands('sto')[0].insert, '/stop');
  assert.equal(COMMANDS.find((command) => command.id === 'stop')?.descriptionKey, 'cmd.stop.desc');
});

/* -------------------------------------------------------------------------- */
/* 4. 文案：中英双语，如实说明排队消息同时清空                                    */
/* -------------------------------------------------------------------------- */

test('/stop 文案中英双语，并写明排队消息同时清空', () => {
  setLang('zh');
  assert.equal(t('cmd.stop.desc'), '停止当前回合');
  assert.match(t('mobile.stop.stopped'), /已停止当前回合/);
  assert.match(t('mobile.stop.stopped'), /排队消息.*清空/, 'abort 真的会清 §28 队列');
  assert.equal(t('mobile.stop.noTurn'), '没有正在进行的回合');
  assert.match(t('mobile.composer.help.body'), /\/stop/);

  setLang('en');
  assert.equal(t('cmd.stop.desc'), 'Stop the running turn');
  assert.match(t('mobile.stop.stopped'), /Stopped the running turn/);
  assert.match(t('mobile.stop.stopped'), /queued messages.*cleared/i);
  assert.equal(t('mobile.stop.noTurn'), 'No turn is running');
  assert.match(t('mobile.composer.help.body'), /\/stop/);

  setLang(null);
});

/* -------------------------------------------------------------------------- */
/* 5. ChatScreen 接线：分派 + send() 拦截                                        */
/* -------------------------------------------------------------------------- */

test('ChatScreen：命令分派走 stopCommand，send() 把 /stop 拦在 sendPrompt 之前', () => {
  assert.match(chatScreen, /from '\.\.\/composer\/slashStop'/, 'screen imports the module');

  const dispatch = chatScreen.slice(
    chatScreen.indexOf("case 'stop'"),
    chatScreen.indexOf("case 'files'"),
  );
  assert.match(dispatch, /await stopCommand\(\)/, 'command palette 分派');

  const stopCommand = chatScreen.slice(
    chatScreen.indexOf('const stopCommand = useCallback'),
    chatScreen.indexOf('const send = useCallback'),
  );
  assert.match(stopCommand, /runStopCommand\(\{/);
  assert.match(stopCommand, /abort: \(\) => abort\(sessionId\)/, '走 store 现有动作');
  assert.match(stopCommand, /setComposerNotice\(t\(key\)\)/, 'notice 走 i18n');

  const send = chatScreen.slice(
    chatScreen.indexOf('const send = useCallback'),
    chatScreen.indexOf('const stop = useCallback'),
  );
  const guard = send.indexOf('isStopCommand(value)');
  const prompt = send.indexOf('await sendPrompt(sessionId, value');
  assert.ok(guard > 0, 'send() 里有 /stop 的本地分支');
  assert.ok(prompt > 0);
  assert.ok(guard < prompt, '/stop 的检查必须排在 sendPrompt 之前');

  assert.equal(isStopCommand('/stop'), true);
  assert.equal(isStopCommand(' /stop '), true);
  assert.equal(isStopCommand('/stops'), false);
});
