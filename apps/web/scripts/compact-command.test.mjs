#!/usr/bin/env node
/**
 * `/compact` — 输入框里的斜杠命令把更早的对话折成摘要（Web 控制台，桌面壳同源）。
 *
 *   node apps/web/scripts/compact-command.test.mjs
 *
 * 2026-12-08：服务端已支持 `POST /api/sessions/{id}/compact`（`docs/API.md` §24）。
 * 这里钉住的契约：
 *
 *   1. `/compact` 只发一次 `POST …/compact`（body `{keep:6}`），**绝不** `POST …/prompt`；
 *   2. `/compact 12` → `{keep:12}`；`/compact abc` → 不发请求、给用法；
 *   3. 回合进行中 → 不发请求，提示先 `/stop`；
 *   4. 能力位缺失（旧 daemon）→ 不发请求，提示不支持；
 *   5. 200 → toast 用 `dropped_messages` / `summary_chars`，并刷新一次会话快照；
 *   6. 409 `compact_running` / 400 `nothing_to_compact` / 501 `compact_unsupported`
 *      三种文案（中英各一次）；
 *   7. `/` 面板能搜到 `/compact`（中英），命令排在 `stop` 之后；
 *   8. 回归：`/stop` 与 `/consolelog` 仍不在 prompt 路径里；
 *   9. 转录分隔线：`floor` 定位得到就锚在它所在的块，定位不到就不画；数字只来自
 *      `dropped_messages`，绝不用 `count`（压缩次数）冒充。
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-compact-web-'));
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
        path.join(webDir, 'src/lib/compact.ts'),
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
const {
  COMPACT_CAPABILITY,
  COMPACT_NOTICE_KEYS,
  compactionAnchorKey,
  compactionDivider,
  isCompactCommand,
  parseCompactCommand,
  parseCompaction,
  runCompactCommand,
} = await import(pathToFileURL(path.join(webDir, 'src/lib/compact.ts')).href);
const { COMMANDS, commandSearchText, findCommand } = await import(
  pathToFileURL(path.join(webDir, 'src/lib/composerCommands.ts')).href
);
const { fuzzyScore } = await import(
  pathToFileURL(path.join(webDir, 'src/lib/composerTrigger.ts')).href
);
const { isStopCommand, STOP_NOTICE_KEYS, runStopCommand } = await import(
  pathToFileURL(path.join(webDir, 'src/lib/slashStop.ts')).href
);
const { CONSOLE_LOG_EVENT, handleConsoleLogSubmit, isConsoleLogCommand } = await import(
  pathToFileURL(path.join(webDir, 'src/lib/consoleLog.ts')).href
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

/** The 200 body `POST …/compact` answers (docs/API.md §24.1). */
const COMPACT_OK = {
  session: 'ses_a',
  floor: 'msg_5',
  count: 1,
  summary_chars: 120,
  dropped_messages: 4,
  kept_messages: 6,
  before_chars: 900,
  after_chars: 300,
  usage: { input: 800, output: 120, cached: 0, reasoning: 0 },
};

/** Everything the store's transport saw: `{method, path, body}`. */
const requests = [];
/** What the fake route answers for `POST …/compact` (raw body or Error). */
let compactReply = COMPACT_OK;
/** What `GET …/snapshot` answers (the session row carries `compaction`). */
let snapshotReply = null;

function apiError(status, code, message = `http ${status}`) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.body = { code, message };
  return error;
}

const fakeClient = {
  transport: {
    request: async (method, pathName, body) => {
      requests.push({ method, path: pathName, body });
      if (method === 'POST' && pathName.endsWith('/compact')) {
        if (compactReply instanceof Error) throw compactReply;
        return compactReply;
      }
      if (method === 'GET' && pathName.includes('/snapshot')) {
        if (snapshotReply instanceof Error) throw snapshotReply;
        return snapshotReply ?? { session: SESSION, messages: [], parts: [], last_seq: 10 };
      }
      throw apiError(500, 'unexpected', `unexpected ${method} ${pathName}`);
    },
  },
};

function seedSnapshot(compaction) {
  snapshotReply = {
    session: { ...SESSION, compaction },
    messages: [
      {
        id: 'msg_5',
        session: 'ses_a',
        role: 'user',
        content: 'hi',
        data: {},
        created_at: '2026-12-08T00:00:02.000Z',
      },
      {
        id: 'msg_6',
        session: 'ses_a',
        role: 'assistant',
        content: 'yo',
        data: {},
        created_at: '2026-12-08T00:00:03.000Z',
      },
    ],
    parts: [],
    last_seq: 10,
  };
}

function resetStore({ status = 'idle', capabilities = [COMPACT_CAPABILITY] } = {}) {
  requests.length = 0;
  compactReply = COMPACT_OK;
  snapshotReply = null;
  useStore.setState({
    lastSeq: 0,
    server: { server_id: 'srv', version: '0', protocol: 1, capabilities },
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
    notify: ({ notice, key, params, level }) =>
      shown.push({ notice, key, params, level, text: t(key, params) }),
  };
}

/**
 * The exact wiring the Composer uses (see `submitCompact` in Composer.tsx):
 * the store owns the request, nothing here can reach `POST /prompt`.
 */
async function runCompact({ text = '/compact', running = false, supported = true } = {}) {
  const { shown, notify } = collectNotices();
  const outcome = await runCompactCommand({
    text,
    sessionId: 'ses_a',
    running,
    supported,
    compact: (id, keep) => useStore.getState().compactSession(id, keep),
    notify,
    refresh: (result) =>
      useStore
        .getState()
        .refreshSessionSnapshot('ses_a', { droppedMessages: result.dropped_messages }),
  });
  return { outcome, shown };
}

/* -------------------------------------------------------------------------- */
/* 1. `/compact` → 只一次 POST …/compact，绝不下发 POST …/prompt                  */
/* -------------------------------------------------------------------------- */

test('/compact 只发一次 POST …/compact（body {keep:6}），绝不下发 POST …/prompt', async () => {
  resetStore();
  const { outcome, shown } = await runCompact({ text: '/compact  ' });

  assert.equal(outcome.kind, 'compacted');
  assert.deepEqual(requests[0], {
    method: 'POST',
    path: '/api/sessions/ses_a/compact',
    body: { keep: 6 },
  });
  assert.equal(
    requests.some((entry) => entry.path.endsWith('/prompt')),
    false,
    '/compact 永不下发 prompt',
  );
  assert.equal(requests.filter((entry) => entry.path.endsWith('/compact')).length, 1);
  assert.equal(shown.at(-1).notice, 'compacted');
});

/* -------------------------------------------------------------------------- */
/* 2. `/compact 12` → {keep:12}；`/compact abc` → 不发请求 + 用法                 */
/* -------------------------------------------------------------------------- */

test('/compact 12 发 {keep:12}；/compact abc 一条请求都不发，只给用法', async () => {
  resetStore();
  await runCompact({ text: '/compact 12' });
  assert.deepEqual(requests[0].body, { keep: 12 });

  resetStore();
  const { outcome, shown } = await runCompact({ text: '/compact abc' });
  assert.equal(outcome.kind, 'bad-arg');
  assert.deepEqual(requests, [], '参数非法时一条请求都不发');
  assert.equal(shown.at(-1).notice, 'badArg');
  assert.match(shown.at(-1).text, /用法：\/compact/);
  assert.match(shown.at(-1).text, /\/compact 10/);
  // 1 2 这样的多余参数、`/compaction` 都不是这条命令。
  assert.equal(parseCompactCommand('/compact 1 2').kind, 'invalid');
  assert.equal(parseCompactCommand('/compaction').kind, 'none');
  assert.equal(parseCompactCommand('/compactx').kind, 'none');
  assert.equal(isCompactCommand('/compact'), true);
  assert.equal(isCompactCommand('/compact 40'), true);
  assert.equal(isCompactCommand('please /compact'), false);
});

/* -------------------------------------------------------------------------- */
/* 3. 回合进行中 → 不发请求，提示先 /stop                                        */
/* -------------------------------------------------------------------------- */

test('回合进行中：不发请求，提示先 /stop', async () => {
  resetStore({ status: 'running' });
  const { outcome, shown } = await runCompact({ running: true });
  assert.equal(outcome.kind, 'turn-running');
  assert.deepEqual(requests, [], '有回合在跑时一条请求都不发');
  assert.equal(shown.at(-1).notice, 'turnRunning');
  assert.match(shown.at(-1).text, /\/stop/);
  assert.equal(shown.at(-1).level, 'info');
});

/* -------------------------------------------------------------------------- */
/* 4. 能力位缺失（旧 daemon）→ 不发请求，提示不支持                               */
/* -------------------------------------------------------------------------- */

test('能力位缺失：不发请求，提示这个 daemon 不支持上下文压缩', async () => {
  resetStore({ capabilities: [] });
  const { outcome, shown } = await runCompact({ supported: false });
  assert.equal(outcome.kind, 'unsupported');
  assert.deepEqual(requests, []);
  assert.equal(shown.at(-1).notice, 'unsupported');
  assert.match(shown.at(-1).text, /不支持上下文压缩/);
  assert.equal(shown.at(-1).level, 'error');
});

/* -------------------------------------------------------------------------- */
/* 5. 200 → toast 数字正确，且刷新一次快照                                        */
/* -------------------------------------------------------------------------- */

test('200：toast 用 dropped_messages / summary_chars，并刷新一次会话快照', async () => {
  resetStore();
  seedSnapshot({ count: 1, at: '2026-12-08T00:00:05.000Z', floor: 'msg_5', summary_chars: 120 });
  const { outcome, shown } = await runCompact({ text: '/compact' });

  assert.equal(outcome.kind, 'compacted');
  assert.equal(shown.at(-1).text, '已压缩：折叠 4 条，摘要 120 字');
  assert.deepEqual(shown.at(-1).params, { n: 4, m: 120 });

  const snapshots = requests.filter((entry) => entry.path.includes('/snapshot'));
  assert.equal(snapshots.length, 1, '成功后正好刷新一次快照');
  assert.match(snapshots[0].path, /^\/api\/sessions\/ses_a\/snapshot\?limit=\d+$/);

  // 刷新后的会话行带 compaction，且 live 的 dropped_messages 留在上面（分隔线用）。
  const session = useStore.getState().sessions.ses_a;
  assert.equal(session.compaction.floor, 'msg_5');
  assert.equal(session.compaction.dropped_messages, 4);
});

/* -------------------------------------------------------------------------- */
/* 6. 409 / 400 / 501 三种文案（中英各一次）                                      */
/* -------------------------------------------------------------------------- */

test('409 compact_running / 400 nothing_to_compact / 501 compact_unsupported 三种文案', async () => {
  const cases = [
    { error: apiError(409, 'compact_running'), notice: 'compactRunning', kind: 'compact-running' },
    { error: apiError(400, 'nothing_to_compact'), notice: 'nothing', kind: 'nothing' },
    { error: apiError(501, 'compact_unsupported'), notice: 'acp', kind: 'acp' },
  ];

  setLang('zh');
  for (const item of cases) {
    resetStore();
    compactReply = item.error;
    const { outcome, shown } = await runCompact();
    assert.equal(outcome.kind, item.kind, `${item.notice} 的 outcome`);
    assert.equal(shown.at(-1).notice, item.notice);
    assert.equal(shown.at(-1).key, COMPACT_NOTICE_KEYS[item.notice]);
    // 失败时不刷新快照（会话没被改）。
    assert.equal(requests.filter((entry) => entry.path.includes('/snapshot')).length, 0);
  }

  assert.equal(t('composer.compact.compactRunning'), '已有一个压缩在跑');
  assert.equal(t('composer.compact.nothing'), '对话太短，不需要压缩');
  assert.equal(t('composer.compact.acp'), '这个 agent 的上下文不归我们管（ACP）');

  setLang('en');
  assert.equal(t('composer.compact.compactRunning'), 'A compaction is already running');
  assert.equal(t('composer.compact.nothing'), 'The conversation is too short to compact');
  assert.equal(t('composer.compact.acp'), 'This agent manages its own context (ACP)');
  assert.equal(
    t('compact.divider', { n: 4 }),
    'Context compacted · 4 earlier messages folded into a summary',
  );
  assert.equal(
    t('compact.dividerPlain'),
    'Context compacted · earlier messages folded into a summary',
  );
  setLang(null);
});

/* -------------------------------------------------------------------------- */
/* 7. `/` 面板：中英都能搜到 /compact，顺序在 stop 之后                            */
/* -------------------------------------------------------------------------- */

test('/ 面板能搜到 /compact（中英），命令顺序在 stop 之后', () => {
  const ids = (query) =>
    COMMANDS.map((command) => ({
      command,
      score: fuzzyScore(query, commandSearchText(command, t(command.descriptionKey))),
    }))
      .filter((entry) => entry.score !== null)
      .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
      .map((entry) => entry.command.id);

  assert.equal(findCommand('/compact')?.id, 'compact');

  const order = COMMANDS.map((command) => command.id);
  assert.equal(order.indexOf('compact'), order.indexOf('stop') + 1, '紧跟在 stop 之后');
  assert.equal(order.indexOf('files'), order.indexOf('compact') + 1);

  setLang('zh');
  assert.equal(ids('compact')[0], 'compact', '英文名可搜');
  assert.equal(ids('压缩')[0], 'compact', '中文描述可搜');
  assert.equal(t('cmd.compact.desc'), '压缩上下文（把更早的对话折成摘要）');
  assert.match(t('composer.help.body'), /\/compact/);

  setLang('en');
  assert.equal(ids('compact')[0], 'compact');
  assert.equal(t('cmd.compact.desc'), 'Compact the context (fold older turns into a summary)');
  assert.match(t('composer.help.body'), /\/compact/);
  setLang(null);
});

/* -------------------------------------------------------------------------- */
/* 8. 回归：/stop 与 /consolelog 仍不在 prompt 路径里                             */
/* -------------------------------------------------------------------------- */

test('回归：/stop 与 /consolelog 仍是纯本地命令（不发任何请求）', async () => {
  resetStore({ status: 'idle' });
  const { shown } = collectNotices();
  await runStopCommand({
    running: false,
    abort: async () => {
      throw new Error('idle /stop must not abort');
    },
    notify: (_notice, key) => shown.push({ key, text: t(key) }),
  });
  assert.equal(shown.at(-1).key, STOP_NOTICE_KEYS.idle);
  assert.deepEqual(requests, [], '/stop 空闲时不发请求');

  assert.equal(isStopCommand('/stop'), true);
  assert.equal(isStopCommand('/compact'), false);
  const dispatched = [];
  const host = {
    dispatchEvent(event) {
      dispatched.push(event.type);
      return true;
    },
  };
  assert.equal(isConsoleLogCommand('/consolelog'), true);
  assert.equal(handleConsoleLogSubmit('/consolelog', host), true);
  assert.equal(handleConsoleLogSubmit('say /consolelog', host), false);
  assert.deepEqual(dispatched, [CONSOLE_LOG_EVENT]);
  assert.deepEqual(requests, [], '/consolelog 只派发本地事件');

  // 源码接线：/compact 的拦截与 /stop、/consolelog 同一层，且都排在 sendPrompt 之前。
  const source = readFileSync(path.join(webDir, 'src/components/Composer.tsx'), 'utf8');
  const submitAt = source.indexOf('const submit = async');
  const compactGuard = source.indexOf('isCompactCommand(text)', submitAt);
  const consoleGuard = source.indexOf('handleConsoleLogSubmit(text, window)', submitAt);
  const prompt = source.indexOf('await sendPrompt(value, images, options)', submitAt);
  assert.ok(compactGuard > submitAt, 'submit() 里有 /compact 的本地分支');
  assert.ok(consoleGuard > submitAt, '/consolelog 的本地分支还在');
  assert.ok(compactGuard < prompt, '/compact 必须排在 sendPrompt 之前');
  assert.ok(consoleGuard < prompt, '/consolelog 也必须排在 sendPrompt 之前');
  // 命令分派里 palette 点选 /compact 走同一条路（不是 sendPrompt）。
  assert.match(source.slice(source.indexOf("case 'compact'")), /submitCompact\(/);
  assert.match(source, /data-compacting=/);
});

/* -------------------------------------------------------------------------- */
/* 9. 转录分隔线：floor 定位得到才画，数字只来自 dropped_messages                  */
/* -------------------------------------------------------------------------- */

test('分隔线锚在 floor 所在的块；定位不到不画；数字不用 count 冒充', () => {
  const blocks = [
    { kind: 'message', key: 'msg_1', id: 'msg_1' },
    { kind: 'run', key: 'run:after:msg_1', ids: ['msg_2', 'msg_3', 'msg_5'] },
    { kind: 'message', key: 'msg_6', id: 'msg_6' },
  ];

  // floor 落在 run 块里 → 分隔线画在该块之前（那条消息没有自己的行）。
  assert.equal(compactionAnchorKey(blocks, 'msg_5'), 'run:after:msg_1');
  assert.equal(compactionAnchorKey(blocks, 'msg_6'), 'msg_6');
  // floor 比已加载窗口更早（或已被删）→ 不画，绝不猜位置。
  assert.equal(compactionAnchorKey(blocks, 'msg_0'), null);
  assert.equal(compactionAnchorKey(blocks, null), null);

  const parsed = parseCompaction({
    count: 1,
    at: '2026-12-08T10:00:03.412Z',
    floor: 'msg_5',
    summary_chars: 1234,
  });
  assert.deepEqual(parsed, {
    count: 1,
    at: '2026-12-08T10:00:03.412Z',
    floor: 'msg_5',
    summary_chars: 1234,
  });
  // 只有 count（压缩次数）而没有 dropped_messages：用无数字文案，不拿 count 充数。
  assert.deepEqual(compactionDivider(parsed), {
    key: 'compact.dividerPlain',
    params: {},
  });
  // live 的 dropped_messages 才是「折叠 N 条」。
  assert.deepEqual(compactionDivider({ ...parsed, dropped_messages: 4 }), {
    key: 'compact.divider',
    params: { n: 4 },
  });
  // 老会话（没有 compaction 键）不渲染任何东西。
  assert.equal(parseCompaction(undefined), null);
  assert.equal(parseCompaction(null), null);
  setLang('zh');
  assert.equal(t('compact.divider', { n: 4 }), '上下文已压缩 · 更早的 4 条折叠为摘要');
  assert.equal(t('compact.dividerPlain'), '上下文已压缩 · 更早的对话折叠为摘要');
  setLang(null);
});

/* -------------------------------------------------------------------------- */
/* 10. 快照不带 compaction 时保留会话行上已知的 compaction（真实服务的形状）        */
/* -------------------------------------------------------------------------- */

test('快照行没有 compaction 时，刷新不擦掉已知的 compaction（分隔线不丢）', async () => {
  resetStore();
  // 真实 `GET …/snapshot` 的 session 行**不带** compaction（列表/详情才带）。
  seedSnapshot(undefined);
  useStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      ses_a: {
        ...state.sessions.ses_a,
        compaction: {
          count: 1,
          at: '2026-12-08T00:00:05.000Z',
          floor: 'msg_5',
          summary_chars: 120,
        },
      },
    },
  }));

  await useStore.getState().refreshSessionSnapshot('ses_a', { droppedMessages: 4 });
  const session = useStore.getState().sessions.ses_a;
  assert.equal(session.compaction.floor, 'msg_5', '快照没有 compaction，不擦掉已知的那份');
  assert.equal(session.compaction.dropped_messages, 4);
});
