#!/usr/bin/env node
/**
 * 决策卡（`question` 工具）—— 契约 v1 的纯逻辑回归（无浏览器）。
 *
 *   node apps/web/scripts/question.test.mjs
 *
 * 这一层钉住的是「语义」：解析、队列顺序、1/2 计数、键盘映射，以及那张卡片
 * 的整台状态机。DOM 结构由 `question-card-render.test.mjs`（SSR）覆盖，HTTP
 * 与 store 的落地由 `question-store.test.mjs` 覆盖。
 *
 * 每条断言都是契约里的一句话：
 *
 *   1. 单题单选 = 点击即提交；多题 / 多选 = 记录 + 确认；
 *   2. 多选要确认（toggle 不产生提交）；
 *   3. 「自己输入」的文本原样 append 成该题的最后一项；
 *   4. Esc 只收起，**永不提交**（卡片和输入框两条路径都是）；
 *   5. 待答按到达顺序排队、按 id 去重，只有队头画卡片，显示 1/2；
 *   6. 已答保留只读一行；别人答的与过期的是两句话；
 *   7. 能力位缺席时任何决策卡 UI 都不出现；
 *   8. 数字键 1–9 选选项，越界不动作（不环绕），输入框里的数字是正文。
 *
 * `lib/question.ts` 用无扩展名相对 import（`./parse`），node 的类型剥离解析
 * 不了，所以先用工作区 `tsc` 转成 CommonJS（同 `store-reducer.test.mjs`）。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-question-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/lib/question.ts'),
    path.join(webDir, 'src/lib/parse.ts'),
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

const q = await import(pathToFileURL(path.join(outDir, 'question.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

/* ------------------------------------------------------------------ fixtures */

const option = (label, description = `${label} 的说明`) => ({ label, description });

/** One single-choice request (`qst_a`) and one multi-question request (`qst_b`). */
function singleRequest(overrides = {}) {
  return {
    id: 'qst_a',
    session: 'ses_1',
    tool_call_id: 'call_1',
    created_at: '2026-12-13T00:00:00.000Z',
    expires_at: '2026-12-13T00:30:00.000Z',
    questions: [
      {
        question: '路由分发改成哪种写法？',
        header: '实现方式',
        options: [option('表驱动'), option('模块自注册'), option('保持现状')],
        multiple: false,
      },
    ],
    ...overrides,
  };
}

/** One multi-select question (`multiple: true`), same session/queue rules. */
function multipleRequest(overrides = {}) {
  return {
    id: 'qst_m',
    session: 'ses_1',
    tool_call_id: 'call_m',
    created_at: '2026-12-13T00:03:00.000Z',
    expires_at: null,
    questions: [
      {
        question: '要动哪些目录？',
        header: '范围',
        options: [option('src'), option('scripts'), option('docs')],
        multiple: true,
      },
    ],
    ...overrides,
  };
}

function multiQuestionRequest(overrides = {}) {
  return {
    id: 'qst_b',
    session: 'ses_1',
    tool_call_id: 'call_2',
    created_at: '2026-12-13T00:01:00.000Z',
    expires_at: null,
    questions: [
      {
        question: '要动哪些目录？',
        header: '范围',
        options: [option('src'), option('scripts'), option('docs')],
        multiple: true,
      },
      {
        question: '什么时候提交？',
        header: '时机',
        options: [option('今天'), option('明天')],
        multiple: false,
      },
    ],
    ...overrides,
  };
}

/* --------------------------------------------------------------- 1. parsing */

test('parseQuestionRequest is tolerant and drops unusable questions', () => {
  const request = q.parseQuestionRequest(singleRequest());
  assert.equal(request.id, 'qst_a');
  assert.equal(request.tool_call_id, 'call_1');
  assert.equal(request.questions.length, 1);
  assert.equal(request.questions[0].options.length, 3);
  assert.equal(request.questions[0].multiple, false);

  // Nullable fields per contract: missing `tool_call_id` / `expires_at`.
  const bare = q.parseQuestionRequest({
    id: 'qst_c',
    session: 'ses_1',
    questions: [{ question: 'q', header: 'h', options: [option('only')] }],
  });
  assert.equal(bare.tool_call_id, null, 'tool_call_id is nullable');
  assert.equal(bare.expires_at, null, 'expires_at is nullable');

  // No id / no usable question → not a card at all.
  assert.equal(q.parseQuestionRequest({ questions: [] }), null);
  assert.equal(q.parseQuestionRequest({ id: 'qst_d', questions: [] }), null);
  assert.equal(
    q.parseQuestionRequest({ id: 'qst_e', questions: [{ question: 'q', options: [] }] }),
    null,
    'a question with no options cannot be answered',
  );
});

test('parseQuestionList reads GET /api/questions and skips broken rows', () => {
  const list = q.parseQuestionList({
    questions: [singleRequest(), { id: 'qst_broken' }, multiQuestionRequest()],
  });
  assert.deepEqual(
    list.map((request) => request.id),
    ['qst_a', 'qst_b'],
  );
  assert.deepEqual(q.parseQuestionList(undefined), []);
});

test('parseQuestionAnswers only accepts string[][]', () => {
  assert.deepEqual(q.parseQuestionAnswers([['a'], [], ['b', 'c']]), [['a'], [], ['b', 'c']]);
  assert.equal(q.parseQuestionAnswers(undefined), null);
  assert.equal(q.parseQuestionAnswers(['a']), null);
  assert.equal(q.parseQuestionAnswers([[1]]), null);
});

test('parseQuestionResolved reads reason / by / answers from the frame', () => {
  const resolved = q.parseQuestionResolved({
    request_id: 'qst_a',
    answers: [['表驱动']],
    by: 'cli',
    tool_call_id: 'call_1',
    reason: null,
  });
  assert.deepEqual(resolved, {
    requestId: 'qst_a',
    answers: [['表驱动']],
    by: 'cli',
    reason: undefined,
  });

  const timedOut = q.parseQuestionResolved({
    request_id: 'qst_a',
    answers: [[], []],
    by: 'system',
    reason: 'timeout',
  });
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.by, 'system');

  // An unknown `by` degrades to `system` (never to `cli`).
  assert.equal(q.parseQuestionResolved({ request_id: 'x', by: 'toaster' }).by, 'system');
  assert.equal(q.parseQuestionResolved({ answers: [] }), null, 'request_id is required');
});

test('parseQuestionSubmit trusts the echoed id and never an empty body', () => {
  const ok = q.parseQuestionSubmit(
    {
      ok: true,
      request_id: 'qst_a',
      status: 'resolved',
      answers: [['模块自注册']],
      by: 'cli',
      tool_call_id: 'call_1',
    },
    'qst_a',
  );
  assert.deepEqual(ok, {
    answers: [['模块自注册']],
    by: 'cli',
    status: 'resolved',
    reason: undefined,
  });

  assert.equal(q.parseQuestionSubmit({}, 'qst_a'), null, 'empty body is not a resolution');
  assert.equal(q.parseQuestionSubmit({ ok: false }, 'qst_a'), null, 'ok:false is a refusal');
  assert.equal(
    q.parseQuestionSubmit({ ok: true, request_id: 'qst_other', answers: [[]] }, 'qst_a'),
    null,
    'a response for another id must never land on this card',
  );
});

test('classifyQuestionError maps the three contract codes and the network case', () => {
  assert.equal(q.classifyQuestionError({ status: 404, code: 'unknown_question' }).kind, 'unknown');
  assert.equal(q.classifyQuestionError({ status: 404 }).kind, 'unknown');
  assert.equal(q.classifyQuestionError({ status: 400, code: 'bad_answers' }).kind, 'bad_answers');
  assert.equal(q.classifyQuestionError(new Error('Failed to fetch')).kind, 'network');
  assert.equal(q.classifyQuestionError({ status: 503, code: 'unavailable' }).kind, 'other');
});

/* ----------------------------------------------------------------- 2. queue */

test('questions queue in arrival order, de-duplicated by id', () => {
  let list = [];
  list = q.insertQuestion(list, singleRequest());
  list = q.insertQuestion(list, multiQuestionRequest());
  assert.deepEqual(
    list.map((entry) => entry.request.id),
    ['qst_a', 'qst_b'],
    'arrival order, not created_at',
  );

  const replayed = q.insertQuestion(list, singleRequest());
  assert.equal(replayed, list, 'a replayed frame must not clone or move the card');
  assert.equal(replayed.length, 2);

  assert.deepEqual(
    q.pendingQuestions(list).map((entry) => entry.request.id),
    ['qst_a', 'qst_b'],
  );
  assert.equal(q.headQuestion(list).request.id, 'qst_a', 'the earliest arrival answers first');
  assert.deepEqual(q.questionPosition(list, 'qst_b'), { index: 2, total: 2 });
  assert.equal(q.questionPosition(list, 'qst_a').index, 1);
});

test('the queue is per session; another session never shows up in the dock count', () => {
  const list = [
    { request: singleRequest() },
    { request: multiQuestionRequest({ id: 'qst_other', session: 'ses_2' }) },
  ];
  assert.equal(q.pendingQuestions(list, 'ses_1').length, 1);
  assert.equal(q.questionPosition(list, 'qst_other', 'ses_1'), null);
  assert.equal(q.headQuestion(list, 'ses_2').request.id, 'qst_other');
});

test('resolving keeps one read-only row; unknown ids are a no-op', () => {
  const list = [{ request: singleRequest() }, { request: multiQuestionRequest() }];
  const resolved = q.resolveQuestion(list, 'qst_a', {
    answers: [['表驱动']],
    by: 'web',
    status: 'resolved',
  });
  assert.equal(resolved.length, 2, 'the answered card stays as one read-only row');
  assert.equal(resolved[0].resolution.by, 'web');
  assert.deepEqual(resolved[0].resolution.answers, [['表驱动']]);
  assert.equal(q.headQuestion(resolved).request.id, 'qst_b', 'the queue advanced');

  // Idempotent: the POST response + the `question.resolved` frame both land.
  const twice = q.resolveQuestion(resolved, 'qst_a', {
    answers: [['模块自注册']],
    by: 'cli',
    status: 'resolved',
  });
  assert.equal(twice, resolved);
  assert.deepEqual(twice[0].resolution.answers, [['表驱动']], 'first resolution wins');

  assert.equal(
    q.resolveQuestion(list, 'qst_missing', { answers: [], by: 'cli', status: 'resolved' }),
    list,
  );
});

test('only the last 20 answered cards are kept (pending ones are never dropped)', () => {
  let list = [];
  for (let i = 0; i < 30; i += 1) {
    list = q.insertQuestion(list, singleRequest({ id: `qst_${i}`, tool_call_id: `call_${i}` }));
    list = q.resolveQuestion(list, `qst_${i}`, { answers: [[]], by: 'web', status: 'resolved' });
  }
  assert.equal(list.length, q.MAX_RESOLVED_QUESTIONS);

  // A pending card survives the prune no matter how many answered ones exist.
  let mixed = q.insertQuestion(list, singleRequest({ id: 'qst_pending' }));
  mixed = q.resolveQuestion(mixed, 'qst_none', { answers: [], by: 'web', status: 'resolved' });
  assert.equal(mixed.length, q.MAX_RESOLVED_QUESTIONS + 1);
  assert.equal(q.pendingQuestions(mixed).length, 1);
});

test('GET merge: server owns the pending set, known cards keep their identity', () => {
  const first = { request: singleRequest(), submitting: true };
  const answered = {
    request: multiQuestionRequest({ id: 'qst_old' }),
    resolution: { answers: [[]], by: 'web', status: 'resolved' },
  };
  const merged = q.mergePendingQuestions([first, answered], [singleRequest()]);
  assert.equal(merged.length, 2, 'the answered row is kept, the vanished pending one is dropped');
  assert.equal(merged[0].request.id, 'qst_a');
  assert.equal(merged[0].submitting, true, 'a known card keeps its in-flight state');
  assert.equal(merged[1].request.id, 'qst_old');
});

test('a question tool part claims its request by tool_call_id', () => {
  const list = [{ request: singleRequest() }, { request: multiQuestionRequest() }];
  assert.equal(q.questionForPart(list, 'call_2', 'ses_1').request.id, 'qst_b');
  assert.equal(q.questionForPart(list, 'call_zzz', 'ses_1'), undefined);

  // Daemon without call ids: a pending request in the same session may claim it.
  const legacy = [{ request: singleRequest({ tool_call_id: null }) }];
  assert.equal(q.questionForPart(legacy, 'prt_9', 'ses_1').request.id, 'qst_a');
  assert.equal(q.questionForPart(legacy, 'prt_9', 'ses_2'), undefined, 'never cross sessions');
});

test('real daemon ids: the part id and the model call id are separate namespaces', () => {
  // T789 / EVAL-20261215-030: snapshot part id `part_…`, question tool_call_id
  // and part.tool.call_id are `call_…`. The part id alone must never match.
  const partId = 'part_001a279a37d3d55d6cebe';
  const callId = 'call_web_single';
  const list = [{ request: singleRequest({ tool_call_id: callId }) }];
  assert.equal(q.questionForPart(list, partId, 'ses_1'), undefined);
  assert.equal(q.questionForPart(list, partId, 'ses_1', callId).request.id, 'qst_a');
  assert.equal(q.questionForPart(list, partId, 'ses_1', 'call_other'), undefined);
});

test('call id matching is limited to the part session (OBS-1)', () => {
  // T1294 / T789 r2 OBS-1: a provider may reuse the same call_id in a second
  // session. The old session's read-only Answered card must not shadow the new
  // session's pending card.
  const old = q.resolveQuestion(
    [{ request: singleRequest({ id: 'qst_old', session: 'ses_1', tool_call_id: 'call_reused' }) }],
    'qst_old',
    { answers: [['表驱动']], by: 'web', status: 'resolved' },
  );
  const list = [
    ...old,
    { request: singleRequest({ id: 'qst_new', session: 'ses_2', tool_call_id: 'call_reused' }) },
  ];
  const matched = q.questionForPart(list, 'part_new', 'ses_2', 'call_reused');
  assert.equal(matched.request.id, 'qst_new', 'new session gets its pending card');
  assert.equal(matched.resolution, undefined, 'not the old read-only card');
  assert.equal(
    q.questionForPart(list, 'part_old', 'ses_1', 'call_reused').request.id,
    'qst_old',
    'old session still maps to its own card',
  );

  // Legacy `tool_call_id === partId` compatibility path is session-scoped too.
  const legacy = [
    { request: singleRequest({ id: 'qst_legacy', session: 'ses_1', tool_call_id: 'part_shared' }) },
  ];
  assert.equal(
    q.questionForPart(legacy, 'part_shared', 'ses_2'),
    undefined,
    'never cross sessions',
  );
  assert.equal(q.questionForPart(legacy, 'part_shared', 'ses_1').request.id, 'qst_legacy');
});

test('card mode: only the queue head is interactive, answered cards are read-only', () => {
  const list = [{ request: singleRequest() }, { request: multiQuestionRequest() }];
  assert.equal(q.questionCardMode(list[0], list, 'ses_1'), 'interactive');
  assert.equal(q.questionCardMode(list[1], list, 'ses_1'), 'queued');
  assert.equal(q.questionCardMode(undefined, list, 'ses_1'), null);

  const answered = q.resolveQuestion(list, 'qst_a', {
    answers: [[]],
    by: 'cli',
    status: 'resolved',
  });
  assert.equal(q.questionCardMode(answered[0], answered, 'ses_1'), 'readonly');
  assert.equal(q.questionCardMode(answered[1], answered, 'ses_1'), 'interactive');
});

/* ------------------------------------------------------ 3. capability gating */

test('the capability bit gates every decision-card surface', () => {
  assert.equal(q.hasQuestionCapability(['permissions', 'questions']), true);
  assert.equal(q.hasQuestionCapability(['permissions']), false);
  assert.equal(q.hasQuestionCapability(undefined), false);

  const pending = [{ request: singleRequest() }, { request: multiQuestionRequest() }];
  assert.equal(
    q.questionDockView({ capabilities: ['files'], sessionId: 'ses_1', pending }),
    null,
    'an old daemon renders no reopen entry at all',
  );
  assert.equal(
    q.questionDockView({ capabilities: ['questions'], sessionId: undefined, pending }),
    null,
    'no session, no entry',
  );
  assert.equal(
    q.questionDockView({ capabilities: ['questions'], sessionId: 'ses_1', pending: [] }),
    null,
    'nothing pending, no entry (a single one still shows)',
  );
  assert.deepEqual(
    q.questionDockView({ capabilities: ['questions'], sessionId: 'ses_1', pending }),
    { count: 2, headId: 'qst_a' },
  );
  assert.deepEqual(
    q.questionDockView({
      capabilities: ['questions'],
      sessionId: 'ses_1',
      pending: [{ request: singleRequest() }],
    }),
    { count: 1, headId: 'qst_a' },
    'a single pending card still shows the entry',
  );
});

/* --------------------------------------------------------------- 4. keyboard */

test('number keys 1–9 pick options and never wrap around', () => {
  assert.equal(q.optionKeyIndex('1', 3), 0);
  assert.equal(q.optionKeyIndex('3', 3), 2);
  assert.equal(q.optionKeyIndex('4', 3), null, 'past the last option does nothing');
  assert.equal(q.optionKeyIndex('9', 20), 8);
  assert.equal(q.optionKeyIndex('0', 20), null);
  assert.equal(q.optionKeyIndex('a', 3), null);
  assert.equal(q.optionKeyIndex('Enter', 3), null);
  assert.equal(q.initialDraftState(singleRequest()).active, 0);
});

test('own-input keys: Enter submits, Shift+Enter is a newline, Esc closes', () => {
  assert.equal(q.ownInputKeyAction('Enter', false), 'submit');
  assert.equal(q.ownInputKeyAction('Enter', true), null, 'Shift+Enter must reach the textarea');
  assert.equal(q.ownInputKeyAction('Escape', false), 'close');
  assert.equal(q.ownInputKeyAction('1', false), null, 'digits are text in the box');
});

/* --------------------------------------------------------- 5. draft machine */

function machine(request = singleRequest()) {
  let state = q.initialDraftState(request);
  const send = (event) => {
    const result = q.reduceQuestionDraft(state, event, request);
    state = result.state;
    return result;
  };
  return { send, state: () => state };
}

test('single-choice: a click submits, a second click on the same row does not', () => {
  const card = machine();
  const first = card.send({ type: 'pick', question: 0, label: '表驱动' });
  assert.deepEqual(first.effect, { type: 'submit', answers: [['表驱动']] });
  assert.equal(first.handled, true);
  assert.deepEqual(card.state().chosen, [['表驱动']]);

  const again = card.send({ type: 'pick', question: 0, label: '表驱动' });
  assert.equal(again.effect, null, 're-clicking the chosen row must not re-submit');

  const other = card.send({ type: 'pick', question: 0, label: '保持现状' });
  assert.deepEqual(other.effect, { type: 'submit', answers: [['保持现状']] });
});

test('a number key is the same as clicking that option (auto-submit included)', () => {
  const card = machine();
  const result = card.send({ type: 'key', key: '2', shift: false, typing: false });
  assert.deepEqual(result.effect, { type: 'submit', answers: [['模块自注册']] });
  assert.equal(result.handled, true);

  const stray = card.send({ type: 'key', key: '9', shift: false, typing: false });
  assert.equal(stray.effect, null);
  assert.equal(stray.handled, false, 'a digit past the options is not consumed');
});

test('multi-select toggles and never submits before the confirm button', () => {
  const card = machine(multipleRequest());
  const on = card.send({ type: 'pick', question: 0, label: 'src' });
  assert.equal(on.effect, null, 'checkbox toggling is not an answer yet');
  card.send({ type: 'pick', question: 0, label: 'scripts' });
  assert.deepEqual(card.state().chosen[0], ['src', 'scripts']);

  card.send({ type: 'pick', question: 0, label: 'src' });
  assert.deepEqual(card.state().chosen[0], ['scripts'], 'clicking again unticks it');

  const confirmed = card.send({ type: 'confirm' });
  assert.deepEqual(confirmed.effect, { type: 'submit', answers: [['scripts']] });

  // 多选题但一题没选：提交空数组（契约 §2：服务端据此写 Unanswered）。
  const blank = machine(multipleRequest());
  assert.deepEqual(blank.send({ type: 'confirm' }).effect.answers, [[]]);
});

test('multi-question requests do not auto-submit on the first click', () => {
  const card = machine(multiQuestionRequest());
  const pick = card.send({ type: 'pick', question: 1, label: '明天' });
  assert.equal(pick.effect, null, 'several questions → answer them all, then submit');
  assert.deepEqual(card.state().chosen, [[], ['明天']]);
  assert.equal(card.state().active, 1, 'the picked question becomes the number-key target');

  const submit = card.send({ type: 'confirm' });
  assert.deepEqual(submit.effect.answers, [[], ['明天']]);
});

test('own input text is appended as the last item of that question', () => {
  const card = machine();
  card.send({ type: 'own-open', question: 0 });
  assert.equal(card.state().typing, 0);
  card.send({ type: 'text', question: 0, value: '  用一张表，key 是 method+path  ' });
  card.send({ type: 'pick', question: 0, label: '表驱动' });
  const submit = card.send({ type: 'confirm' });
  assert.deepEqual(submit.effect.answers, [['表驱动', '用一张表，key 是 method+path']]);

  // Text alone (no label) is a legal answer per contract §2.
  const typedOnly = machine();
  typedOnly.send({ type: 'text', question: 0, value: '自定义方案' });
  assert.deepEqual(q.answersFromDraft(singleRequest(), typedOnly.state()), [['自定义方案']]);
});

test('Esc in the own input closes the box and submits nothing', () => {
  const card = machine();
  card.send({ type: 'own-open', question: 0 });
  card.send({ type: 'text', question: 0, value: '写了一半' });
  const closed = card.send({ type: 'key', key: 'Escape', shift: false, typing: true });
  assert.equal(closed.effect, null, 'Esc never submits');
  assert.equal(card.state().typing, null, 'it only closes the input');
  assert.equal(card.state().collapsed, false, 'the card itself stays open');
  assert.deepEqual(card.state().text, ['写了一半'], 'the draft is kept');
});

test('Esc on the card collapses it and submits nothing', () => {
  const card = machine();
  card.send({ type: 'pick', question: 0, label: '表驱动' });
  // (the pick above auto-submitted for a single-choice request; the point here is
  //  that Esc produces no effect of its own.)
  const collapsed = card.send({ type: 'key', key: 'Escape', shift: false, typing: false });
  assert.equal(collapsed.effect, null, 'collapsing is not answering');
  assert.equal(collapsed.handled, true);
  assert.equal(card.state().collapsed, true);
  assert.deepEqual(card.state().chosen, [['表驱动']], 'the choice survives the collapse');

  const expanded = card.send({ type: 'expand' });
  assert.equal(expanded.effect, null);
  assert.equal(card.state().collapsed, false);
});

test('Enter in the own input submits with the typed text; an empty Enter does not', () => {
  const card = machine();
  card.send({ type: 'own-open', question: 0 });
  // Nothing typed yet: Enter must not send 「未回答」 and race the user's typing.
  const empty = card.send({ type: 'key', key: 'Enter', shift: false, typing: true });
  assert.equal(empty.effect, null);
  assert.equal(card.state().typing, null, 'it just closes the box');

  card.send({ type: 'own-open', question: 0 });
  card.send({ type: 'text', question: 0, value: '先改 dispatch' });
  const submitted = card.send({ type: 'key', key: 'Enter', shift: false, typing: true });
  assert.deepEqual(submitted.effect, { type: 'submit', answers: [['先改 dispatch']] });

  const newline = machine();
  newline.send({ type: 'own-open', question: 0 });
  const shiftEnter = newline.send({ type: 'key', key: 'Enter', shift: true, typing: true });
  assert.equal(shiftEnter.handled, false, 'Shift+Enter belongs to the textarea (newline)');
  assert.equal(newline.state().typing, 0);
});

test('a collapsed card ignores the keyboard (no invisible answers)', () => {
  const request = singleRequest();
  let state = q.initialDraftState(request);
  state = q.reduceQuestionDraft(state, { type: 'collapse' }, request).state;

  const pressed = q.reduceQuestionDraft(
    state,
    { type: 'key', key: '1', shift: false, typing: false },
    request,
  );
  assert.equal(pressed.effect, null, 'a hidden card must not submit on a digit');
  assert.deepEqual(pressed.state.chosen, [[]]);

  const confirm = q.reduceQuestionDraft(state, { type: 'confirm' }, request);
  assert.equal(confirm.effect, null);

  // Only its own expand (or the reopen entry) brings it back.
  const expanded = q.reduceQuestionDraft(state, { type: 'expand' }, request);
  assert.equal(expanded.state.collapsed, false);
});

test('while a submit is in flight the keyboard cannot send a second answer', () => {
  const request = singleRequest();
  const state = q.initialDraftState(request);

  const pick = q.reduceQuestionDraft(
    state,
    { type: 'pick', question: 0, label: '表驱动' },
    request,
    true,
  );
  assert.equal(pick.effect, null, 'options are disabled; the keyboard path must agree');
  assert.deepEqual(pick.state.chosen, [[]]);

  const digit = q.reduceQuestionDraft(
    state,
    { type: 'key', key: '1', shift: false, typing: false },
    request,
    true,
  );
  assert.equal(digit.effect, null);

  const enter = q.reduceQuestionDraft(
    { ...state, typing: 0 },
    { type: 'key', key: 'Enter', shift: false, typing: true },
    request,
    true,
  );
  assert.equal(enter.effect, null, 'Enter cannot double-submit either');

  const escape = q.reduceQuestionDraft(
    state,
    { type: 'key', key: 'Escape', shift: false, typing: false },
    request,
    true,
  );
  assert.equal(escape.state.collapsed, true, 'Esc stays a pure collapse, submitting or not');
});

test('a failed submit keeps the choices (the machine never resets on a submit effect)', () => {
  const card = machine(multiQuestionRequest());
  card.send({ type: 'pick', question: 0, label: 'src' });
  card.send({ type: 'pick', question: 0, label: 'docs' });
  const before = card.state();
  const submitted = card.send({ type: 'confirm' });
  assert.deepEqual(submitted.effect.answers, [['src', 'docs'], []]);
  assert.equal(card.state(), before, 'state is untouched by submitting — draft retained for retry');
});
