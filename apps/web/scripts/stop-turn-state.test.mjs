#!/usr/bin/env node
/**
 * 回合态（turn-level）运行判定，Web 层 —— 停止按钮跟回合走，不跟请求走。
 *
 *   node apps/web/scripts/stop-turn-state.test.mjs
 *
 * 用户报告（原话）：
 *   「停止按钮在输入文案触发后就消失了 —— 这个不应该是一次对话的状态管理按钮吗？」
 *
 * 复现（本机真 daemon）：`POST …/prompt` 0.00 s 就返回、`GET …` 在 +0.0 s 仍读
 * `status=idle`，+0.2 s 才变 `running`。客户端此前 `running = sending ||
 * status==='running'`，而请求态一结束 `sending` 就是 false（排队 / 忙时 steer /
 * 失败分支当场置 false，移动端在 `await` 后无条件置 false）—— 这段空窗里停止
 * 按钮消失、消息也还没在跑。
 *
 * 这里把「运行态」从**请求态**改成**回合态**并用真 store 驱动（临时目录编译
 * store + reducer，fake transport 直接喂响应，与 `midturn-delivery.test.mjs`
 * 同一套做法；时钟换成可控的假时钟，16 ms 事件合并与 10 s 兜底都能精确推进）：
 *
 *   1. 提交后、`turn.started` 之前（请求态已结束、+0.0 s 读到 idle）stop 仍可见；
 *   2. `turn.started` 到达后仍可见，且 `pendingTurn` 已清零（不重复触发）；
 *   3. `202` 排队 / 显式 `delivery:"queue"` 的提交**不**置 `pendingTurn`；
 *   4. 请求失败 → `pendingTurn` 清零、按钮回到「发送」；
 *   5. 10 秒兜底（假时钟）→ 清零；
 *   6. 有草稿 + 运行中 → 实心仍是 stop、send 是暗的（设计原则回归）；
 *   7. pending 期间点停止 → 走 abort，404 当已停止、不弹错、按钮回到发送。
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-stop-turn-web-'));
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
        path.join(webDir, 'src/lib/composerState.ts'),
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
const { PENDING_TURN_TIMEOUT_MS, opensTurn, turnIsRunning } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/pendingTurn.js')).href
);
const { composerVisual } = await import(
  pathToFileURL(path.join(buildDir, 'apps/web/src/lib/composerState.js')).href
);

const hereSource = (relative) => readFileSync(path.join(webDir, relative), 'utf8');

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* -------------------------------------------------------------------------- */
/* fakes + helpers                                                            */
/* -------------------------------------------------------------------------- */

const SESSION = {
  id: 'ses_a',
  title: 'A',
  cwd: '/tmp/a',
  status: 'idle',
  created_at: '2026-12-08T00:00:00.000Z',
  updated_at: '2026-12-08T00:00:01.000Z',
};

/** What the fake transport answers on the next `POST …/prompt`. */
let promptReply = { status: 200, body: {} };
/** What `POST …/abort` answers next (status 0 = success). */
let abortReply = { status: 0, body: {} };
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
      if (pathName.endsWith('/prompt')) {
        if (promptReply.status >= 400) throw apiError(promptReply.status, promptReply.body);
        return promptReply.body;
      }
      return {};
    },
  },
  abort: async (sessionId) => {
    requests.push({ method: 'POST', path: `/api/sessions/${sessionId}/abort` });
    if (abortReply.status >= 400) throw apiError(abortReply.status, abortReply.body);
    return abortReply.body;
  },
};

/**
 * 可控假时钟：store 里所有 `setTimeout`（16 ms 事件合并 + 10 s 兜底）都走它，
 * 这样 `tick` 能精确推进到任意毫秒，测试也不会留下 10 s 的真定时器。
 */
function installClock() {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let now = 0;
  let seq = 0;
  /** id → { at, cb } */
  const timers = new Map();
  globalThis.setTimeout = (cb, ms = 0) => {
    const id = (seq += 1);
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), cb });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  const tick = (ms) => {
    const target = now + ms;
    for (;;) {
      const next = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].cb();
    }
    now = target;
  };
  return {
    tick,
    /** Drain everything (flush + fallbacks) so no handle leaks into the next test. */
    drain() {
      tick(60_000);
    },
    restore() {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
      timers.clear();
    },
  };
}

function resetStore({ status = 'idle' } = {}) {
  requests.length = 0;
  promptReply = { status: 200, body: {} };
  abortReply = { status: 0, body: {} };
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

/** The +0.0 s authoritative read: a list/GET lands and says the session is idle. */
function authoritativeIdle(sessionId = 'ses_a') {
  useStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [sessionId]: { ...state.sessions[sessionId], status: 'idle' },
    },
  }));
}

/** 请求态结束（排队 / steer / 失败分支当场置 false；移动端 `await` 后无条件置 false）。 */
function requestStateEnded(sessionId = 'ses_a') {
  useStore.setState((state) => ({ sending: { ...state.sending, [sessionId]: false } }));
}

/** Drive one protocol frame through the real store path, then run the 16 ms flush. */
function feed(clock, event) {
  useStore.getState().handleEvent(event);
  clock.tick(20);
}

const turnStarted = () => ({
  v: 1,
  seq: 5,
  ts: '2026-12-08T00:00:02.000Z',
  type: 'turn.started',
  session: 'ses_a',
  data: {},
});

const turnFinished = () => ({
  v: 1,
  seq: 6,
  ts: '2026-12-08T00:00:03.000Z',
  type: 'turn.finished',
  session: 'ses_a',
  data: {},
});

/** The composed `running` exactly as `Composer` builds it. */
function runningNow() {
  const state = useStore.getState();
  const id = state.activeSessionId;
  return turnIsRunning({
    pendingTurn: id ? state.pendingTurn?.[id] === true : false,
    sending: id ? state.sending?.[id] === true : false,
    status: id ? state.sessions[id]?.status : undefined,
  });
}

function primaryNow() {
  return composerVisual({ running: runningNow(), hasText: false }).primary;
}

/** One fake clock for a whole test; drained + restored afterwards. */
function withClock(run) {
  return async () => {
    const clock = installClock();
    try {
      await run(clock);
    } finally {
      clock.drain();
      clock.restore();
    }
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 提交后、turn.started 之前 stop 可见（+0.0 s 读到 idle 也不丢）              */
/* -------------------------------------------------------------------------- */

test(
  '提交后到 turn.started 之前：POST 已返回、状态被读成 idle，stop 仍然可见',
  withClock(async () => {
    resetStore({ status: 'idle' });
    promptReply = { status: 200, body: { session: 'ses_a', message_id: 'msg_1' } };

    const outcome = await useStore.getState().sendPrompt('写个 README');
    assert.equal(outcome, 'sent');

    // 请求态结束（这就是复现里的「POST 0.00 s 返回」）—— 旧实现此刻丢掉按钮。
    requestStateEnded();
    const state = useStore.getState();
    assert.equal(state.sending.ses_a, false, '请求态已结束');
    assert.equal(state.pendingTurn.ses_a, true, '回合态接手：pendingTurn 置 true');

    // +0.0 s：一次权威读取说会话仍是 idle。
    authoritativeIdle();
    assert.equal(useStore.getState().sessions.ses_a.status, 'idle');
    assert.equal(runningNow(), true, 'status=idle 也不影响：回合态仍为真');
    assert.equal(primaryNow(), 'stop', '停止按钮可见（实心是 stop）');
  }),
);

/* -------------------------------------------------------------------------- */
/* 2. turn.started 到达后仍可见，pendingTurn 已清零                              */
/* -------------------------------------------------------------------------- */

test(
  'turn.started 到达：stop 仍可见，pendingTurn 清零且不重复触发',
  withClock(async (clock) => {
    resetStore({ status: 'idle' });
    promptReply = { status: 200, body: { session: 'ses_a', message_id: 'msg_1' } };
    await useStore.getState().sendPrompt('写个 README');
    requestStateEnded();
    authoritativeIdle();
    assert.equal(runningNow(), true);

    feed(clock, turnStarted());
    const state = useStore.getState();
    assert.equal(state.sessions.ses_a.status, 'running', '服务宣布在跑');
    assert.equal(state.pendingTurn.ses_a, false, 'pendingTurn 已交接清零');
    assert.equal(runningNow(), true, '交接不闪：两个来源重叠一帧');
    assert.equal(primaryNow(), 'stop');

    // 再来一个 turn.started（重放 / 另一客户端）不会把 pending 重新点亮。
    feed(clock, turnStarted());
    assert.equal(useStore.getState().pendingTurn.ses_a, false);
    assert.equal(runningNow(), true);

    // 回合结束 → 三个来源全灭，按钮回到「发送」。
    feed(clock, turnFinished());
    assert.equal(runningNow(), false);
    assert.equal(primaryNow(), 'send');
  }),
);

/* -------------------------------------------------------------------------- */
/* 3. queue 的提交不置 pending                                                  */
/* -------------------------------------------------------------------------- */

test(
  '202 排队 / 显式 queue 的提交不置 pendingTurn（排队不该出现停止按钮）',
  withClock(async () => {
    // 202：进了 FIFO，回合还没开始。
    resetStore({ status: 'running' });
    promptReply = { status: 202, body: { queued: true, queue_id: 'q1', position: 1 } };
    const queuedOutcome = await useStore.getState().sendPrompt('排着');
    assert.equal(queuedOutcome, 'queued');
    assert.notEqual(useStore.getState().pendingTurn.ses_a, true, '排队不置 pendingTurn');

    // 显式 delivery:"queue"（长按队列）：即便服务回 200 也不置。
    resetStore({ status: 'running' });
    promptReply = { status: 200, body: { queued: true, queue_id: 'q2', position: 2 } };
    const explicit = await useStore
      .getState()
      .sendPrompt('再排一个', undefined, { delivery: 'queue' });
    assert.equal(explicit, 'queued');
    assert.notEqual(useStore.getState().pendingTurn.ses_a, true);
    const bodies = requests.filter((item) => item.path.endsWith('/prompt'));
    assert.equal(bodies.length, 1, 'prompt 发出去了');

    // 纯函数口径：opensTurn 对 queue / break / steer 一律为 false。
    assert.equal(opensTurn({}), true, '普通发送开回合');
    assert.equal(opensTurn({ queued: true }), false);
    assert.equal(opensTurn({ broke: true }), false);
    assert.equal(opensTurn({ steered: true }), false);
  }),
);

/* -------------------------------------------------------------------------- */
/* 4. 请求失败 → pending 清零、按钮回到发送                                      */
/* -------------------------------------------------------------------------- */

test(
  '请求失败：pendingTurn 清零、按钮回到「发送」',
  withClock(async () => {
    resetStore({ status: 'idle' });
    promptReply = { status: 400, body: { code: 'bad_request', message: 'nope' } };

    const outcome = await useStore.getState().sendPrompt('坏请求');
    assert.equal(outcome, 'failed');

    const state = useStore.getState();
    assert.equal(state.sending.ses_a, false);
    assert.notEqual(state.pendingTurn.ses_a, true, '失败不会有回合来接，立刻清零');
    assert.equal(runningNow(), false);
    assert.equal(primaryNow(), 'send');
  }),
);

/* -------------------------------------------------------------------------- */
/* 5. 10 秒兜底（假时钟）                                                        */
/* -------------------------------------------------------------------------- */

test(
  '10 秒兜底：agent 永不回包时 pendingTurn 自动清零（假时钟）',
  withClock(async (clock) => {
    resetStore({ status: 'idle' });
    promptReply = { status: 200, body: { session: 'ses_a', message_id: 'msg_1' } };
    await useStore.getState().sendPrompt('会长跑的一轮');
    requestStateEnded();
    authoritativeIdle();
    assert.equal(PENDING_TURN_TIMEOUT_MS, 10_000);
    assert.equal(runningNow(), true);

    clock.tick(PENDING_TURN_TIMEOUT_MS - 1);
    assert.equal(useStore.getState().pendingTurn.ses_a, true, '9.999 s 还在等');
    assert.equal(primaryNow(), 'stop');

    clock.tick(1);
    assert.notEqual(useStore.getState().pendingTurn.ses_a, true, '10 s 到点自动清零');
    assert.equal(runningNow(), false, '按钮不会卡在 stop 上');
    assert.equal(primaryNow(), 'send');
  }),
);

/* -------------------------------------------------------------------------- */
/* 6. 有草稿 + 运行中：实心仍是 stop、send 是暗的（设计原则回归）                 */
/* -------------------------------------------------------------------------- */

test('有草稿 + 运行中：实心仍是 stop、send 是暗的，从不两个实心按钮', () => {
  const visual = composerVisual({ running: true, hasText: true, sendable: true });
  assert.equal(visual.state, 'running');
  assert.equal(visual.primary, 'stop', '运行中整体交给 stop');
  assert.equal(visual.sendTone, 'dim', 'send 退成暗色，不抢实心');

  // 空闲 + 草稿才是 send 实心。
  assert.equal(composerVisual({ running: false, hasText: true }).primary, 'send');
  assert.equal(composerVisual({ running: false, hasText: true }).sendTone, 'filled');

  // 组件确实用回合态合成 running（源码护栏：别退回只读 status）。
  const composer = hereSource('src/components/Composer.tsx');
  assert.match(composer, /turnIsRunning\(\{\s*pendingTurn,\s*sending,\s*status:/);
  assert.doesNotMatch(composer, /const running = sending \|\| session\?\.status === 'running';/);
});

/* -------------------------------------------------------------------------- */
/* 7. pending 期间点停止 → abort；404 当已停止、不弹错                            */
/* -------------------------------------------------------------------------- */

test(
  'pending 期间停止：走 abort，404 当已停止、不弹错，按钮回到发送',
  withClock(async () => {
    resetStore({ status: 'idle' });
    promptReply = { status: 200, body: { session: 'ses_a', message_id: 'msg_1' } };
    await useStore.getState().sendPrompt('马上又反悔');
    requestStateEnded();
    authoritativeIdle();
    assert.equal(primaryNow(), 'stop');
    assert.equal(useStore.getState().pendingTurn.ses_a, true);
    assert.equal(useStore.getState().toasts.length, 0);

    // 后端此刻还没有可中止的回合（404）：用户要的结果已达成，不算失败。
    abortReply = { status: 404, body: { code: 'not_found', message: 'no turn' } };
    await useStore.getState().abort();

    const state = useStore.getState();
    assert.equal(state.pendingTurn.ses_a, false, '本地收尾：pending 清掉');
    assert.equal(state.sending.ses_a, false, '请求态一并收掉');
    assert.equal(state.sessions.ses_a.status, 'idle', '收回 optimistic running');
    assert.equal(runningNow(), false, '按钮回到「发送」');
    assert.equal(
      state.toasts.some((toast) => String(toast.text).includes('中断失败')),
      false,
      '404 不弹「中断失败」',
    );
    assert.ok(
      state.toasts.some((toast) => String(toast.text).includes('已取消本轮请求')),
      '以一个中性提示收尾',
    );
  }),
);
