#!/usr/bin/env node
/**
 * 决策卡（`question` 工具，契约 §40）—— 手机端语义回归。
 *
 *   node apps/mobile/scripts/questions.test.mjs
 *
 * `src/store/questions.ts` 是无 React / 无网络的纯模块，只是通过未带扩展名的
 * import 读 `src/i18n.ts` 的文案，所以两个文件先用工作区 `tsc` 编出来再 import
 * （与 `permission-timeout.test.mjs` 同一个手法）。
 *
 * 这套用例钉住任务书里的每一条：单选取值 / 多选切换 + 确认 / 自己输入作为额外
 * 一项 / 44pt 可点区域 / 吸底条计数与滚动 / 能力位缺失不渲染 / 失败重试保留选择 /
 * 其它端已答只读 / Esc 收起不提交；再补几条 parse / 队列 / 错误分类与接线守卫。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcDir = path.join(appRoot, 'src');
const repoRoot = path.resolve(appRoot, '..', '..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-questions-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(srcDir, 'store/questions.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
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

const {
  QUESTION_CAPABILITY,
  QUESTION_HIT_SIZE,
  answersFromDraft,
  classifyQuestionError,
  hasQuestionCapability,
  headQuestion,
  initialDraftState,
  insertQuestion,
  mergePendingQuestions,
  parseQuestionList,
  parseQuestionRequest,
  parseQuestionResolved,
  parseQuestionSubmit,
  pendingQuestions,
  partCallId,
  ownSubmitVisible,
  pickSubmits,
  questionCardMode,
  questionDockView,
  questionFailureText,
  questionForPart,
  questionPosition,
  questionResolutionView,
  questionRowIndex,
  reduceQuestionDraft,
  resolveQuestion,
} = await import(pathToFileURL(path.join(outDir, 'store/questions.js')).href);

const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

const source = (relative) => readFileSync(path.join(srcDir, relative), 'utf8');

/* ------------------------------------------------------------------ fixtures */

const request = (overrides = {}) => ({
  id: 'qst_1',
  session: 'ses_1',
  tool_call_id: 'part_q1',
  created_at: '2026-12-12T10:00:00.000Z',
  expires_at: null,
  questions: [
    {
      question: 'Which upload strategy?',
      header: 'Upload',
      multiple: false,
      options: [
        { label: 'Retry-After (Recommended)', description: 'Honour the header' },
        { label: 'Fixed 250 ms', description: 'Always the same delay' },
      ],
    },
  ],
  ...overrides,
});

const multiRequest = () =>
  request({
    id: 'qst_multi',
    questions: [
      {
        question: 'Which checks?',
        header: 'Checks',
        multiple: true,
        options: [
          { label: 'lint', description: 'eslint' },
          { label: 'test', description: 'node --test' },
          { label: 'typecheck', description: 'tsc' },
        ],
      },
    ],
  });

const twoQuestions = () =>
  request({
    id: 'qst_two',
    questions: [
      {
        question: 'Name?',
        header: 'Name',
        multiple: false,
        options: [
          { label: 'nini', description: 'short' },
          { label: 'nini-app', description: 'explicit' },
        ],
      },
      {
        question: 'Which platforms?',
        header: 'Platforms',
        multiple: true,
        options: [
          { label: 'iOS', description: '' },
          { label: 'Android', description: '' },
        ],
      },
    ],
  });

const pick = (state, req, question, label, locked = false) =>
  reduceQuestionDraft(state, { type: 'pick', question, label }, req, locked);

/* -------------------------------------------------------------- parse / wire */

test('a request is parsed tolerantly: null call id / expiry survive', () => {
  const parsed = parseQuestionRequest({
    id: 'qst_1',
    session: 'ses_1',
    tool_call_id: null,
    created_at: '2026-12-12T10:00:00.000Z',
    expires_at: null,
    questions: [
      {
        question: 'Q?',
        header: 'H',
        options: [{ label: 'A', description: '' }],
      },
    ],
  });
  assert.equal(parsed.tool_call_id, null);
  assert.equal(parsed.expires_at, null);
  assert.equal(parsed.questions[0].multiple, false);
  // An empty question (no text / no options) is dropped, not rendered.
  assert.equal(parseQuestionRequest({ id: 'x', questions: [{ question: '', options: [] }] }), null);
  assert.equal(parseQuestionRequest({ questions: [] }), null);
});

test('GET /api/questions rows parse into requests and bad rows are dropped', () => {
  const rows = parseQuestionList({
    questions: [request(), { id: '', questions: [] }, null],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'qst_1');
});

test('question.resolved parses answers / by / reason', () => {
  const resolved = parseQuestionResolved({
    request_id: 'qst_1',
    answers: [['Retry-After (Recommended)']],
    by: 'web',
    reason: null,
  });
  assert.deepEqual(resolved, {
    requestId: 'qst_1',
    answers: [['Retry-After (Recommended)']],
    by: 'web',
    reason: undefined,
  });
});

test('POST response: the service answers win and a mismatched id never lands', () => {
  const ok = parseQuestionSubmit(
    {
      ok: true,
      request_id: 'qst_1',
      status: 'resolved',
      answers: [['Someone else']],
      by: 'web',
    },
    'qst_1',
  );
  assert.deepEqual(ok.answers, [['Someone else']]);
  assert.equal(ok.by, 'web');
  assert.equal(parseQuestionSubmit({ ok: false }, 'qst_1'), null);
  assert.equal(parseQuestionSubmit({ ok: true, request_id: 'other', answers: [] }, 'qst_1'), null);
  const expired = parseQuestionSubmit(
    { request_id: 'qst_1', status: 'expired', answers: [], by: 'system' },
    'qst_1',
  );
  assert.equal(expired.status, 'expired');
});

test('failures classify into unknown / bad_answers / network / other', () => {
  assert.equal(classifyQuestionError({ code: 'unknown_question', status: 404 }).kind, 'unknown');
  assert.equal(classifyQuestionError({ code: 'bad_answers', status: 400 }).kind, 'bad_answers');
  assert.equal(classifyQuestionError(new Error('offline')).kind, 'network');
  assert.equal(classifyQuestionError({ status: 500 }).kind, 'other');
});

/* ---------------------------------------------------------------- queue */

test('requests queue in arrival order and de-duplicate by id', () => {
  let entries = [];
  entries = insertQuestion(entries, request({ id: 'qst_2' }));
  entries = insertQuestion(entries, request({ id: 'qst_1' }));
  entries = insertQuestion(entries, request({ id: 'qst_2', tool_call_id: 'part_other' }));
  assert.deepEqual(
    entries.map((entry) => entry.request.id),
    ['qst_2', 'qst_1'],
  );
  assert.equal(entries[0].request.tool_call_id, 'part_q1');
});

test('resolved keeps a read-only row and is idempotent (first answer wins)', () => {
  let entries = insertQuestion([], request());
  entries = resolveQuestion(entries, 'qst_1', {
    answers: [['Fixed 250 ms']],
    by: 'web',
    status: 'resolved',
  });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].resolution.answers, [['Fixed 250 ms']]);
  // The second frame (or POST echo) must not rewrite the stored answer.
  entries = resolveQuestion(entries, 'qst_1', {
    answers: [['other']],
    by: 'cli',
    status: 'resolved',
  });
  assert.deepEqual(entries[0].resolution.answers, [['Fixed 250 ms']]);
  // Unknown id is a no-op, never a new row.
  assert.equal(
    resolveQuestion(entries, 'qst_never', { answers: [], by: 'web', status: 'resolved' }),
    entries,
  );
});

test('GET merge keeps identity for known pending rows and drops server-gone ones', () => {
  const known = { request: request({ id: 'qst_1' }), submitting: true };
  const gone = { request: request({ id: 'qst_gone', tool_call_id: 'part_gone' }) };
  const merged = mergePendingQuestions([known, gone], [request({ id: 'qst_1' })]);
  assert.deepEqual(
    merged.map((entry) => entry.request.id),
    ['qst_1'],
  );
  assert.equal(merged[0].submitting, true, 'in-flight submit state survives the merge');
});

test('head is the earliest pending row; position is 1-based among pending', () => {
  const entries = [
    resolveQuestion(insertQuestion([], request({ id: 'qst_done' })), 'qst_done', {
      answers: [],
      by: 'system',
      status: 'expired',
    })[0],
    insertQuestion([], request({ id: 'qst_2' }))[0],
    insertQuestion([], request({ id: 'qst_3' }))[0],
  ];
  assert.equal(headQuestion(entries, 'ses_1').request.id, 'qst_2');
  assert.deepEqual(questionPosition(entries, 'qst_3', 'ses_1'), { index: 2, total: 2 });
  assert.equal(questionPosition(entries, 'qst_done', 'ses_1'), null);
  assert.deepEqual(
    pendingQuestions(entries, 'ses_1').map((entry) => entry.request.id),
    ['qst_2', 'qst_3'],
  );
});

test('progressive: first answer makes the next card interactive', () => {
  const entries = insertQuestion(
    insertQuestion([], request({ id: 'qst_a' })),
    request({ id: 'qst_b' }),
  );
  assert.equal(questionCardMode(entries[0], entries, 'ses_1'), 'interactive');
  assert.equal(questionCardMode(entries[1], entries, 'ses_1'), 'queued');
  assert.equal(questionCardMode(undefined, entries, 'ses_1'), null);
});

/* --------------------------------------------------------- capability gate */

test('capability missing: no card mode, no dock, no answer UI at all', () => {
  assert.equal(hasQuestionCapability(undefined), false);
  assert.equal(hasQuestionCapability(['favorites']), false);
  assert.equal(hasQuestionCapability([QUESTION_CAPABILITY]), true);
  const entries = insertQuestion([], request());
  assert.equal(questionDockView({ capabilities: [], sessionId: 'ses_1', pending: entries }), null);
});

test('dock counts the session pending queue and points at its head', () => {
  const entries = insertQuestion(
    insertQuestion([], request({ id: 'qst_1' })),
    request({ id: 'qst_2' }),
  );
  const view = questionDockView({
    capabilities: [QUESTION_CAPABILITY],
    sessionId: 'ses_1',
    pending: entries,
  });
  assert.deepEqual(view, { count: 2, headId: 'qst_1' });
  // No open session / nothing pending ⇒ no bar.
  assert.equal(
    questionDockView({
      capabilities: [QUESTION_CAPABILITY],
      sessionId: undefined,
      pending: entries,
    }),
    null,
  );
  assert.equal(
    questionDockView({ capabilities: [QUESTION_CAPABILITY], sessionId: 'ses_1', pending: [] }),
    null,
  );
});

/* ------------------------------------------------------------- part ↔ row */

test('tool part ↔ card: exact call id, then null-call-id fallback', () => {
  const entries = insertQuestion([], request());
  assert.equal(questionForPart(entries, 'part_q1', 'ses_1').request.id, 'qst_1');
  assert.equal(questionForPart(entries, 'part_unknown', 'ses_1'), undefined);

  const nullCall = insertQuestion([], request({ id: 'qst_null', tool_call_id: null }));
  assert.equal(questionForPart(nullCall, 'part_any', 'ses_1').request.id, 'qst_null');
  assert.equal(questionForPart(nullCall, 'part_any', 'ses_other'), undefined);
});

test('real daemon ids: the part id and the model call id are separate namespaces', () => {
  // T789 / EVAL-20261215-031: snapshot part id `part_…` carries the model
  // call id under `tool.call_id`; the request names the same call id.
  const partId = 'part_001a279adea3a1aedf479';
  const callId = 'call_app_single';
  const part = {
    id: partId,
    message_id: 'msg_1',
    type: 'tool',
    tool: { name: 'question', input: {}, call_id: callId },
    state: { status: 'pending' },
  };
  assert.equal(partCallId(part), callId);
  assert.equal(partCallId({ id: partId, call_id: callId }), callId);
  assert.equal(partCallId({ id: partId, tool: 'question' }), null);

  const entries = insertQuestion([], request({ id: 'qst_real', tool_call_id: callId }));
  assert.equal(questionForPart(entries, partId, 'ses_1'), undefined);
  assert.equal(questionForPart(entries, partId, 'ses_1', partCallId(part)).request.id, 'qst_real');
  assert.equal(questionForPart(entries, partId, 'ses_1', 'call_other'), undefined);
});

test('call id matching is limited to the part session (OBS-1)', () => {
  // T1294 / T789 r2 OBS-1: same call_id reused in a second session must map to
  // that session's pending card, not the old session's read-only card.
  const old = resolveQuestion(
    insertQuestion([], request({ id: 'qst_old', session: 'ses_1', tool_call_id: 'call_reused' })),
    'qst_old',
    { answers: [['Fixed 250 ms']], by: 'mobile', status: 'resolved' },
  );
  const entries = insertQuestion(
    old,
    request({ id: 'qst_new', session: 'ses_2', tool_call_id: 'call_reused' }),
  );
  const matched = questionForPart(entries, 'part_new', 'ses_2', 'call_reused');
  assert.equal(matched.request.id, 'qst_new', 'new session gets its pending card');
  assert.equal(matched.resolution, undefined, 'not the old read-only card');
  assert.equal(
    questionForPart(entries, 'part_old', 'ses_1', 'call_reused').request.id,
    'qst_old',
    'old session still maps to its own card',
  );

  // Legacy `tool_call_id === partId` compatibility path is session-scoped too.
  const legacy = insertQuestion(
    [],
    request({ id: 'qst_legacy', session: 'ses_1', tool_call_id: 'part_shared' }),
  );
  assert.equal(questionForPart(legacy, 'part_shared', 'ses_2'), undefined, 'never cross sessions');
  assert.equal(questionForPart(legacy, 'part_shared', 'ses_1').request.id, 'qst_legacy');
});

test('own-input submit button only submits when the card has no other confirm (OBS-2)', () => {
  // Single-question single-choice: tapping an option submits, so the own-input
  // text needs its own trigger.
  assert.equal(ownSubmitVisible(request()), true);
  // Multi-select and multi-question cards already have Confirm / Submit all;
  // the own input is a draft and must not prematurely submit the whole card.
  assert.equal(ownSubmitVisible(multiRequest()), false);
  assert.equal(ownSubmitVisible(twoQuestions()), false);

  const card = source('components/QuestionCard.tsx');
  assert.match(card, /ownSubmitVisible\(request\)/, 'the card guards the button with it');
});

test('dock / input focus resolves the FlatList row of that card', () => {
  const entry = insertQuestion([], request())[0];
  const rows = new Map([['part_q1', 7]]);
  assert.equal(
    questionRowIndex(entry, (partId) => rows.get(partId), []),
    7,
  );
  // T1293: real shape — request names `call_…`, the FlatList row holds `part_…`.
  const realEntry = insertQuestion(
    [],
    request({ id: 'qst_real', tool_call_id: 'call_app_single' }),
  )[0];
  const partRows = new Map([['part_real', 9]]);
  const callRows = new Map([['call_app_single', 9]]);
  assert.equal(
    questionRowIndex(
      realEntry,
      (partId) => partRows.get(partId),
      [],
      (callId) => callRows.get(callId),
    ),
    9,
  );
  assert.equal(
    questionRowIndex(
      realEntry,
      (partId) => partRows.get(partId),
      [],
      () => undefined,
    ),
    null,
  );
  const noCall = insertQuestion([], request({ id: 'qst_null', tool_call_id: null }))[0];
  assert.equal(
    questionRowIndex(noCall, (partId) => (partId === 'part_question' ? 3 : undefined), [
      'part_question',
    ]),
    3,
  );
  assert.equal(
    questionRowIndex(entry, () => undefined, []),
    null,
  );
});

/* ------------------------------------------------------------ draft machine */

test('single select submits on tap with exactly that label', () => {
  const req = request();
  const state = initialDraftState(req);
  const result = pick(state, req, 0, 'Fixed 250 ms');
  assert.equal(result.handled, true);
  assert.deepEqual(result.effect, { type: 'submit', answers: [['Fixed 250 ms']] });
  assert.deepEqual(result.state.chosen, [['Fixed 250 ms']]);
});

test('tapping the same single option twice does not submit again', () => {
  const req = request();
  const first = pick(initialDraftState(req), req, 0, 'Fixed 250 ms');
  const second = pick(first.state, req, 0, 'Fixed 250 ms');
  assert.equal(second.effect, null);
});

test('multi select toggles without submitting; confirm sends the selection', () => {
  const req = multiRequest();
  let state = initialDraftState(req);
  let result = pick(state, req, 0, 'lint');
  assert.equal(result.effect, null, 'a multi pick never submits on its own');
  state = pick(result.state, req, 0, 'test').state;
  result = pick(state, req, 0, 'lint'); // toggle off
  assert.deepEqual(result.state.chosen, [['test']]);
  result = reduceQuestionDraft(result.state, { type: 'confirm' }, req);
  assert.deepEqual(result.effect, { type: 'submit', answers: [['test']] });
});

test('typed text is appended after the picked labels as an extra answer', () => {
  const req = multiRequest();
  let state = pick(initialDraftState(req), req, 0, 'lint').state;
  state = reduceQuestionDraft(
    state,
    { type: 'text', question: 0, value: '  also e2e  ' },
    req,
  ).state;
  assert.deepEqual(answersFromDraft(req, state), [['lint', 'also e2e']]);
  // Pure typed answer (nothing picked) is still one answer on that question.
  const typedOnly = reduceQuestionDraft(
    initialDraftState(req),
    {
      type: 'text',
      question: 0,
      value: 'only text',
    },
    req,
  ).state;
  assert.deepEqual(answersFromDraft(req, typedOnly), [['only text']]);
});

test('multi-question requests: single picks only record, submit-all sends empty rows', () => {
  const req = twoQuestions();
  assert.equal(pickSubmits(req), false);
  let state = initialDraftState(req);
  state = pick(state, req, 0, 'nini').state;
  assert.deepEqual(state.chosen, [['nini'], []]);
  const result = reduceQuestionDraft(state, { type: 'confirm' }, req);
  // The unanswered second question travels as an empty array (server: Unanswered).
  assert.deepEqual(result.effect, { type: 'submit', answers: [['nini'], []] });
});

test('Esc / collapse only collapses — it never submits', () => {
  const req = request();
  const collapsed = reduceQuestionDraft(
    initialDraftState(req),
    {
      type: 'key',
      key: 'Escape',
      shift: false,
      typing: false,
    },
    req,
  );
  assert.equal(collapsed.effect, null);
  assert.equal(collapsed.state.collapsed, true);
  // A collapsed card ignores every event except expand.
  const ignored = pick(collapsed.state, req, 0, 'Fixed 250 ms');
  assert.equal(ignored.effect, null);
  assert.equal(ignored.state, collapsed.state);
  // Esc inside own input only closes the input.
  const typing = reduceQuestionDraft(
    { ...initialDraftState(req), typing: 0 },
    {
      type: 'key',
      key: 'Escape',
      shift: false,
      typing: true,
    },
    req,
  );
  assert.equal(typing.effect, null);
  assert.equal(typing.state.typing, null);
});

test('while submitting, picks and confirm are ignored (Esc still collapses)', () => {
  const req = request();
  const state = initialDraftState(req);
  assert.equal(pick(state, req, 0, 'Fixed 250 ms', true).effect, null);
  assert.equal(reduceQuestionDraft(state, { type: 'confirm' }, req, true).effect, null);
  const esc = reduceQuestionDraft(
    state,
    {
      type: 'key',
      key: 'Escape',
      shift: false,
      typing: false,
    },
    req,
    true,
  );
  assert.equal(esc.effect, null);
  assert.equal(esc.state.collapsed, true);
});

test('a failed submit keeps the draft, so retry sends the same answers', () => {
  const req = multiRequest();
  let state = pick(initialDraftState(req), req, 0, 'lint').state;
  state = pick(state, req, 0, 'typecheck').state;
  const first = reduceQuestionDraft(state, { type: 'confirm' }, req);
  assert.deepEqual(first.effect.answers, [['lint', 'typecheck']]);
  // The failure path lives in the store (error on the entry); the draft state is
  // untouched, so the same confirm (the 重试 button) sends the same selection.
  const retry = reduceQuestionDraft(first.state, { type: 'confirm' }, req);
  assert.deepEqual(retry.effect.answers, [['lint', 'typecheck']]);
});

/* ------------------------------------------------------------- readonly */

test('read-only: own answer, another device, and expiry read differently', () => {
  setLang('zh');
  const own = {
    request: request(),
    resolution: { answers: [['Fixed 250 ms']], by: 'mobile', status: 'resolved' },
  };
  assert.equal(questionResolutionView(own).text, '已回答');

  const other = {
    request: request(),
    resolution: { answers: [['Fixed 250 ms']], by: 'web', status: 'resolved' },
  };
  assert.equal(questionResolutionView(other).text, '已在其它设备回答（网页）');
  assert.equal(questionResolutionView(other).tone, 'other');

  const cli = {
    request: request(),
    resolution: { answers: [], by: 'cli', status: 'resolved' },
  };
  assert.equal(questionResolutionView(cli).text, '已在其它设备回答（CLI）');

  const expired = {
    request: request(),
    resolution: { answers: [], by: 'system', status: 'expired', reason: 'timeout' },
  };
  assert.equal(questionResolutionView(expired).text, '已过期');
  assert.equal(questionResolutionView(expired).detail, '超过等待时间，自动跳过');
  assert.equal(questionResolutionView(expired).tone, 'expired');
});

test('a resolved card renders as read-only, not as a question', () => {
  const entries = resolveQuestion(insertQuestion([], request()), 'qst_1', {
    answers: [['Fixed 250 ms']],
    by: 'web',
    status: 'resolved',
  });
  assert.equal(questionCardMode(entries[0], entries, 'ses_1'), 'readonly');
});

test('failure copy is readable in both languages and never silent', () => {
  setLang('zh');
  const unknown = questionFailureText({ kind: 'unknown', code: '', message: '' });
  assert.ok(unknown.includes('已经不在等待'));
  const bad = questionFailureText({ kind: 'bad_answers', code: '', message: '' });
  assert.ok(bad.includes('格式'));
  const network = questionFailureText({ kind: 'network', code: '', message: 'offline' });
  assert.ok(network.includes('连不上服务') && network.includes('offline'));
  const other = questionFailureText({ kind: 'other', code: '', message: 'boom' });
  assert.ok(other.includes('boom'));
  setLang('en');
  assert.ok(
    questionFailureText({ kind: 'unknown', code: '', message: '' }).includes('no longer pending'),
  );
  setLang('zh');
});

/* ----------------------------------------------------------------- wiring */

test('every decision-card i18n key exists in Chinese and English', () => {
  const keys = [
    'question.aria',
    'question.eyebrow',
    'question.queue',
    'question.multiple',
    'question.own.add',
    'question.own.placeholder',
    'question.own.value',
    'question.own.submit',
    'question.confirm',
    'question.submitAll',
    'question.submitting',
    'question.retry',
    'question.unanswered',
    'question.answered',
    'question.answeredBy',
    'question.expired',
    'question.by.cli',
    'question.by.web',
    'question.by.mobile',
    'question.by.system',
    'question.reopen',
    'question.reopen.hint',
    'question.collapse',
    'question.collapsed',
    'question.hint',
    'question.error.unknown',
    'question.error.badAnswers',
    'question.error.network',
    'question.error.other',
    'question.reason.timeout',
    'question.reason.restart',
    'question.reason.aborted',
    'question.reason.noChannel',
    'question.reason.loop',
  ];
  const messages = source('i18n.ts');
  for (const key of keys) {
    const pattern = new RegExp(`'${key.replace(/\./g, '\\.')}':\\s*\\{\\s*zh:[\\s\\S]*?en:`);
    assert.match(messages, pattern, `missing zh/en pair for ${key}`);
  }
  setLang('en');
  assert.equal(t('question.answered').length > 0, true);
  assert.equal(t('question.reopen', { n: 2 }), '2 question(s) waiting');
  setLang('zh');
});

test('all tappable areas on the card and the dock are at least 44pt', () => {
  const card = source('components/QuestionCard.tsx');
  const dock = source('components/QuestionDock.tsx');
  assert.equal(QUESTION_HIT_SIZE >= 44, true);
  // option / own toggle / own input / own submit / confirm / retry / collapse /
  // collapsed row / header — every Pressable style carries the constant.
  const cardUses = card.match(/minHeight: QUESTION_HIT_SIZE/g) ?? [];
  assert.ok(cardUses.length >= 7, `expected ≥7 44pt rules, got ${cardUses.length}`);
  assert.match(dock, /minHeight: QUESTION_HIT_SIZE/);
  // No literal smaller value sneaks in on a Pressable.
  assert.doesNotMatch(card, /minHeight: (?:[1-3]?\d)\b/);
  assert.doesNotMatch(card, /eslint-disable/, 'no eslint-disable allowed');
});

test('one card implementation, wired at the tool part, the dock and the screen', () => {
  const part = source('components/PartRow.tsx');
  assert.match(part, /from '\.\/QuestionTool'/);
  assert.match(part, /part\.type === 'tool'\) return <QuestionTool/);

  const tool = source('components/QuestionTool.tsx');
  assert.match(tool, /partCallId/);
  assert.match(tool, /questionForPart/);
  assert.match(tool, /questionCardMode/);
  assert.match(tool, /<QuestionCard/);

  const dock = source('components/QuestionDock.tsx');
  assert.match(dock, /questionDockView/);
  assert.match(dock, /focusQuestion/);
  assert.match(dock, /testID="question-dock"/);

  const run = source('components/ToolRunRow.tsx');
  assert.match(run, /forceOpen\?: boolean/);
  assert.match(run, /const shown = open \|\| forceOpen/);

  const chat = source('screens/ChatScreen.tsx');
  assert.match(chat, /QuestionHostContext\.Provider/);
  assert.match(chat, /scrollToIndex\(\{ index, animated: true, viewPosition: 0\.5 \}\)/);
  assert.match(chat, /onScrollToIndexFailed/);
  assert.match(chat, /<QuestionDock \/>/);
  assert.match(chat, /forceOpen=\{holdsHead\}/);
  assert.match(chat, /hasQuestionCapability\(capabilities\)/);

  // A recycled cell must not lose the draft: the card mirrors it into a module
  // cache keyed by question id and reads it back on remount.
  const card = source('components/QuestionCard.tsx');
  assert.match(card, /const draftCache = new Map<string, QuestionDraftState>\(\)/);
  assert.match(card, /draftCache\.get\(request\.id\)/);
  assert.match(card, /draftCache\.set\(request\.id, next\)/);
});

test('store: question events have their own slice; submit posts by:"mobile"', () => {
  const reducer = source('store/reducer.ts');
  assert.match(reducer, /questions: QuestionEntry\[\]/);
  assert.match(reducer, /case 'question\.requested'/);
  assert.match(reducer, /case 'question\.resolved'/);
  assert.match(reducer, /case 'question-submitting'/);
  assert.match(reducer, /case 'question-failed'/);
  assert.match(reducer, /case 'questions-merged'/);

  const store = source('store/StoreProvider.tsx');
  assert.match(store, /'POST',\s*`\/api\/questions\/\$\{encodeURIComponent\(requestId\)\}`/);
  assert.match(store, /\{ answers, by: 'mobile' \}/);
  assert.match(store, /parseQuestionSubmit\(raw, requestId\)/);
  assert.match(store, /hasQuestionCapability\(capabilitiesRef\.current\)/);
  assert.match(store, /'GET',\s*`\/api\/questions\?session=/);
});
