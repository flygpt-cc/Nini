#!/usr/bin/env node
/**
 * `/compact` on the phone — the composer command folds the older transcript.
 *
 *   node apps/mobile/scripts/compact-command.test.mjs
 *
 * `src/composer/slashCompact.ts` is dependency-free TypeScript, so the workspace
 * `tsc` compiles it and node imports the output — the test sees exactly the code
 * the app runs. Pinned here:
 *
 *   1. `/compact` 不发 prompt，只发一次 `POST …/compact`，body `{keep:6}`；
 *   2. `/compact 12` → `{keep:12}`；`/compact x` → 0 次请求 + 格式提示；
 *   3. 回合进行中 → 0 次请求，提示先 `/stop`；
 *   4. 无 `context.compact` 能力位 → 0 次请求；
 *   5. 200 的数字文案（中英）；409 / 400 / 501 三种提示（中英）；
 *   6. 命令面板能搜到 `/compact`，ChatScreen 把拦截排在 `sendPrompt` 之前。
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
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-compact-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  tscBin,
  [
    path.join(appRoot, 'src', 'composer', 'trigger.ts'),
    path.join(appRoot, 'src', 'composer', 'slashCompact.ts'),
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
const {
  COMPACT_CAPABILITY,
  COMPACT_NOTICE_KEYS,
  compactCapable,
  compactFailure,
  compactStats,
  isCompactCommand,
  parseCompactCommand,
  planCompactRequest,
  runCompactCommand,
} = await import(pathToFileURL(path.join(outDir, 'slashCompact.js')).href);
const { setLang, t } = await import(pathToFileURL(path.join(appRoot, 'src', 'i18n.ts')).href);

const chatScreen = readFileSync(path.join(appRoot, 'src', 'screens', 'ChatScreen.tsx'), 'utf8');

test.after(() => setLang(null));

/** A client double that records every request and answers `reply` / `throws`. */
function client(reply = {}, throws = null) {
  const calls = [];
  return {
    calls,
    transport: {
      async request(method, url, body) {
        calls.push({ method, url, body });
        if (throws) throw throws;
        return reply;
      },
    },
  };
}

/** The notice sink the screen passes in (`setComposerNotice`). */
function collect() {
  const shown = [];
  return {
    shown,
    notice: (kind, key, params) => shown.push({ kind, key, text: t(key, params) }),
  };
}

function deps(overrides = {}) {
  return {
    text: '/compact',
    sessionId: 'ses_a',
    running: false,
    capable: true,
    client: client(),
    notice: () => {},
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* 1. 只发一次 POST …/compact，永不发 prompt                                    */
/* -------------------------------------------------------------------------- */

test('/compact 不发 prompt，只发一次 POST …/compact，body {keep:6}', async () => {
  const { shown, notice } = collect();
  const fake = client({
    session: { id: 'ses_a' },
    dropped_messages: 14,
    kept_messages: 6,
    summary_chars: 512,
  });
  const prompts = [];

  const outcome = await runCompactCommand(
    deps({
      client: fake,
      notice,
      // The screen has exactly one prompt path; `/compact` must not reach it.
      prompt: (text) => prompts.push(text),
    }),
  );

  assert.equal(outcome, 'done');
  assert.deepEqual(prompts, [], '压缩不是 prompt');
  assert.equal(fake.calls.length, 1, '恰好一次请求');
  assert.deepEqual(fake.calls[0], {
    method: 'POST',
    url: '/api/sessions/ses_a/compact',
    body: { keep: 6 },
  });
  assert.deepEqual(shown, [
    {
      kind: 'done',
      key: COMPACT_NOTICE_KEYS.done,
      text: t('mobile.compact.done', { dropped: 14, summary: 512 }),
    },
  ]);
});

/* -------------------------------------------------------------------------- */
/* 2. keep 解析：默认 6、/compact 12、非法值 0 请求                              */
/* -------------------------------------------------------------------------- */

test('/compact 12 → {keep:12}；/compact x → 不发请求 + 格式提示', async () => {
  const twelve = client({ dropped_messages: 3, summary_chars: 90 });
  await runCompactCommand(deps({ text: '/compact 12', client: twelve }));
  assert.deepEqual(twelve.calls[0].body, { keep: 12 });

  const bad = client();
  const { shown, notice } = collect();
  const outcome = await runCompactCommand(deps({ text: '/compact x', client: bad, notice }));

  assert.equal(outcome, 'invalid');
  assert.equal(bad.calls.length, 0, '非法参数一条请求都不发');
  assert.deepEqual(shown, [
    { kind: 'invalid', key: COMPACT_NOTICE_KEYS.invalid, text: t('mobile.compact.invalid') },
  ]);

  // Parsing table, including the service-side clamp.
  assert.deepEqual(parseCompactCommand('/compact'), { kind: 'keep', keep: 6 });
  assert.deepEqual(parseCompactCommand('  /compact 12 '), { kind: 'keep', keep: 12 });
  assert.deepEqual(parseCompactCommand('/compact 999'), { kind: 'keep', keep: 40 });
  assert.deepEqual(parseCompactCommand('/compact 1'), { kind: 'keep', keep: 2 });
  assert.deepEqual(parseCompactCommand('/compact 1 2'), { kind: 'invalid' });
  assert.deepEqual(parseCompactCommand('/stop'), { kind: 'not' });
  assert.equal(isCompactCommand('/compact x'), true, 'send() 仍先拦住它再说格式错');
  assert.equal(isCompactCommand('/compactx'), false);
  assert.equal(isCompactCommand('/stop'), false);
});

/* -------------------------------------------------------------------------- */
/* 3. 回合进行中 → 0 请求                                                       */
/* -------------------------------------------------------------------------- */

test('/compact 在回合进行中不发请求，提示先 /stop', async () => {
  const fake = client();
  const { shown, notice } = collect();

  const outcome = await runCompactCommand(deps({ running: true, client: fake, notice }));

  assert.equal(outcome, 'running');
  assert.equal(fake.calls.length, 0, '本地先拦住，不上线路');
  assert.deepEqual(shown, [
    { kind: 'running', key: COMPACT_NOTICE_KEYS.running, text: t('mobile.compact.running') },
  ]);
  assert.match(t('mobile.compact.running'), /\/stop/);
});

/* -------------------------------------------------------------------------- */
/* 4. 无 capability → 0 请求                                                    */
/* -------------------------------------------------------------------------- */

test('/compact 在没有 context.compact 能力位时不发请求', async () => {
  const fake = client();
  const { shown, notice } = collect();

  const outcome = await runCompactCommand(deps({ capable: false, client: fake, notice }));

  assert.equal(outcome, 'unsupported');
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(shown, [
    {
      kind: 'unsupported',
      key: COMPACT_NOTICE_KEYS.unsupported,
      text: t('mobile.compact.unsupported'),
    },
  ]);
  assert.equal(compactCapable(['prompt.steer', COMPACT_CAPABILITY]), true);
  assert.equal(compactCapable(['prompt.steer']), false);
  assert.equal(compactCapable(null), false);
  assert.equal(COMPACT_CAPABILITY, 'context.compact');
});

/* -------------------------------------------------------------------------- */
/* 5. 文案：200 数字、409 / 400 / 501（中英）                                    */
/* -------------------------------------------------------------------------- */

test('200 的数字文案与 409 / 400 / 501 提示中英双语', async () => {
  const stats = compactStats({ dropped_messages: 12, summary_chars: 340, kept_messages: 6 });
  assert.deepEqual(stats, { dropped: 12, summary: 340, kept: 6, count: 0 });

  setLang('zh');
  assert.equal(
    t('mobile.compact.done', { dropped: 12, summary: 340 }),
    '已压缩：折叠 12 条，摘要 340 字',
  );
  assert.equal(t('mobile.compact.unsupported'), '这个 daemon 不支持上下文压缩');
  assert.match(t('mobile.compact.unsupportedAgent'), /该会话的 agent 不支持上下文压缩/);
  assert.match(t('mobile.compact.busy'), /\/stop|稍后/);
  assert.match(t('mobile.compact.nothing'), /没有可压缩/);
  assert.equal(t('mobile.compact.inProgress'), '压缩中…');

  setLang('en');
  assert.equal(
    t('mobile.compact.done', { dropped: 12, summary: 340 }),
    'Compacted: folded 12 messages, 340 chars of summary',
  );
  assert.equal(t('mobile.compact.unsupported'), 'This daemon does not support context compaction');
  assert.match(t('mobile.compact.unsupportedAgent'), /session's agent does not support compaction/);
  assert.match(t('mobile.compact.busy'), /\/stop|retry/i);
  assert.match(t('mobile.compact.nothing'), /Nothing to compact/i);
  assert.equal(t('mobile.compact.inProgress'), 'Compacting…');
  setLang(null);

  // Wire-status classification drives the copy without print of an HTTP code.
  const error = (fields) => Object.assign(new Error('refused'), fields);
  assert.deepEqual(compactFailure(error({ code: 'turn_running' })), {
    kind: 'busy',
    key: COMPACT_NOTICE_KEYS.busy,
  });
  assert.equal(compactFailure(error({ code: 'compact_running' })).kind, 'busy');
  assert.equal(compactFailure(error({ status: 409 })).kind, 'busy');
  assert.deepEqual(compactFailure(error({ body: { code: 'nothing_to_compact' } })), {
    kind: 'nothing',
    key: COMPACT_NOTICE_KEYS.nothing,
  });
  assert.equal(compactFailure(error({ status: 400 })).kind, 'nothing');
  assert.deepEqual(compactFailure(error({ code: 'compact_unsupported' })), {
    kind: 'unsupported',
    key: COMPACT_NOTICE_KEYS.unsupportedAgent,
  });
  // 501 carries the per-session wording: the daemon *can* compact, this
  // session's agent cannot — the two keys must not collapse into one.
  assert.deepEqual(compactFailure(error({ status: 501 })), {
    kind: 'unsupported',
    key: COMPACT_NOTICE_KEYS.unsupportedAgent,
  });
  assert.notEqual(COMPACT_NOTICE_KEYS.unsupportedAgent, COMPACT_NOTICE_KEYS.unsupported);
  assert.equal(compactFailure(error({ status: 500 })).kind, 'failed');

  // A refused call lands on the mapped notice, and the numbers never print.
  const { shown, notice } = collect();
  const refused = client({}, error({ status: 501, code: 'compact_unsupported' }));
  const outcome = await runCompactCommand(deps({ client: refused, notice }));
  assert.equal(outcome, 'unsupported');
  assert.equal(shown[0].text, t('mobile.compact.unsupportedAgent'));
});

/* -------------------------------------------------------------------------- */
/* 6. 命令面板 + ChatScreen 接线                                                 */
/* -------------------------------------------------------------------------- */

test('命令面板能搜到 /compact，ChatScreen 把它拦在 sendPrompt 之前', () => {
  const ids = COMMANDS.map((command) => command.id);
  assert.equal(ids.indexOf('compact'), ids.indexOf('stop') + 1, '排在 stop 之后');
  assert.equal(filterCommands('comp')[0].id, 'compact');
  assert.equal(filterCommands('compact')[0].insert, '/compact');
  assert.equal(
    COMMANDS.find((command) => command.id === 'compact')?.descriptionKey,
    'cmd.compact.desc',
  );

  assert.match(chatScreen, /from '\.\.\/composer\/slashCompact'/, 'screen imports the module');

  const dispatch = chatScreen.slice(
    chatScreen.indexOf("case 'compact'"),
    chatScreen.indexOf("case 'files'"),
  );
  assert.match(dispatch, /await compactCommand\('\/compact'\)/, 'command palette 分派');
  assert.match(chatScreen, /setComposerNotice\(t\('mobile\.compact\.inProgress'\)\)/);
  assert.match(chatScreen, /openSession\(sessionId, \{ fresh: true \}\)/, '成功后刷新快照');

  const send = chatScreen.slice(
    chatScreen.indexOf('const send = useCallback'),
    chatScreen.indexOf('const stop = useCallback'),
  );
  const guard = send.indexOf('isCompactCommand(value)');
  const prompt = send.indexOf('await sendPrompt(sessionId, value');
  assert.ok(guard > 0, 'send() 里有 /compact 的本地分支');
  assert.ok(prompt > 0);
  assert.ok(guard < prompt, '/compact 的检查必须排在 sendPrompt 之前');
  assert.match(send, /if \(compacting\) return false/, '调用中拒绝重复提交');
  assert.equal(planCompactRequest('', 6), null);
});
