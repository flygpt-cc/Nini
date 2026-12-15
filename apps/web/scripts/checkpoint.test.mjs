#!/usr/bin/env node
/**
 * Contract §34 — turn checkpoints, auto-continue markers, 继续 action.
 *
 *   node apps/web/scripts/checkpoint.test.mjs
 *
 * A checkpoint is **not** a turn boundary. The engine keeps the same turn, emits
 * `turn.checkpoint`, and continues on its own; the console must only leave a
 * quiet `↳ 已自动继续 ×N` line after the message it names. When the budget is
 * spent the turn ends with `reason:"checkpoint_exhausted"` and the transcript
 * offers a 继续 action (never auto-sent).
 *
 * Pinned here (no browser, no bundler — `src/store/events.ts` and
 * `src/lib/checkpoint.ts` are emitted with the workspace tsc first):
 *
 *   1. `turn.checkpoint` lands in `checkpoints[session]` with every field the
 *      marker needs, and writes *nothing else* (no request, no message, no part);
 *   2. only the last 20 checkpoints per session are kept, in arrival order;
 *   3. a marker is keyed by `message_id` (drawn after that row), several
 *      checkpoints on one message collapse into one line with the highest
 *      attempt, and the copy is zh/en;
 *   4. `turn.finished{reason:"checkpoint_exhausted"}` records the pause with the
 *      reported count; the next `turn.started` clears it;
 *   5. an old service (no §34 events) leaves both maps empty → nothing renders;
 *   6. `ChatView` draws the marker *after* the message row inside the blocks
 *      map, and the banner's click calls `sendPrompt('继续', …, {continuation})`;
 *      `continuation` is a UI tag and never reaches the prompt body;
 *   7. the stylesheet keeps the marker light (11.5px, muted) and the banner on
 *      the transcript column.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');

const build = await compileForNode(
  [path.join(SRC, 'store/events.ts'), path.join(SRC, 'lib/checkpoint.ts')],
  'nini-checkpoint-',
);
const { applyEvents } = await build.load('store/events.js');
const {
  MAX_CHECKPOINTS_PER_SESSION,
  appendCheckpoint,
  checkpointMarkers,
  continueLabel,
  continuationSend,
  CONTINUATION_PROMPT,
  markerText,
  markerTitle,
  pauseText,
} = await build.load('lib/checkpoint.js');
const { setLang } = await import(
  new URL(`file://${path.join(build.outDir, 'apps/web/src/lib/i18n.js')}`).href
);

test.after(() => build.cleanup());

/* ------------------------------------------------------------------ helpers */

const SESSION = 'ses_ckpt';

const emptyState = () => ({
  lastSeq: 0,
  sessions: {
    [SESSION]: { id: SESSION, title: 't', cwd: '/tmp', model: 'm', status: 'running' },
  },
  sessionOrder: [SESSION],
  activeSessionId: SESSION,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  historyLoaded: {},
  history: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
  checkpoints: {},
  checkpointExhausted: {},
});

const envelope = (seq, type, data, session = SESSION) => ({
  v: 1,
  seq,
  ts: new Date(Date.UTC(2026, 11, 4, 10, 0, seq)).toISOString(),
  type,
  session,
  data,
});

const apply = (state, events) => {
  const { patch } = applyEvents(state, events);
  return { state: patch ? { ...state, ...patch } : state, patch };
};

const checkpoint = (messageId, attempt, extra = {}) => ({
  message_id: messageId,
  step: 32 * attempt,
  attempt,
  max_auto_continues: 3,
  auto: true,
  tokens_used: 82_000 * attempt,
  elapsed_ms: 540_000 * attempt,
  ...extra,
});

/* ------------------------------------------------- 1. event → store entry */

test('turn.checkpoint 只写 checkpoints（不新增请求、不新增消息/part）', () => {
  const base = emptyState();
  const { state, patch } = apply(base, [envelope(1, 'turn.checkpoint', checkpoint('msg_a1', 1))]);

  const list = state.checkpoints[SESSION];
  assert.ok(Array.isArray(list), '会话下必须有 checkpoints 数组');
  assert.equal(list.length, 1);

  const entry = list[0];
  assert.equal(entry.messageId, 'msg_a1', '标记挂在事件写的 message_id 上');
  assert.equal(entry.attempt, 1);
  assert.equal(entry.step, 32);
  assert.equal(entry.auto, true);
  assert.equal(entry.maxAutoContinues, 3);
  assert.equal(entry.tokensUsed, 82_000);
  assert.equal(entry.elapsedMs, 540_000);
  assert.equal(entry.turnId, undefined, '没有 turn_id 时不编造');
  assert.equal(entry.at, Date.parse('2026-12-04T10:00:01.000Z'), 'at 取事件 ts（重放落在同一行）');

  // The whole patch is the trace + the seq cursor. Anything else would mean the
  // event grew a side effect (a message, a part, a toast …).
  assert.deepEqual(Object.keys(patch).sort(), ['checkpoints', 'lastSeq']);
  assert.deepEqual(state.messages, base.messages);
  assert.deepEqual(state.parts, base.parts);
  assert.deepEqual(state.toasts, base.toasts);
});

test('turn.checkpoint 带上回合键（turnKey = 打开本回合的用户消息）', () => {
  const base = {
    ...emptyState(),
    turnKey: { [SESSION]: 'msg_user1' },
  };
  const { state } = apply(base, [envelope(1, 'turn.checkpoint', checkpoint('msg_a1', 2))]);
  assert.equal(state.checkpoints[SESSION][0].turnId, 'msg_user1');
});

/* --------------------------------------------- 2. only the last 20 are kept */

test('每个会话只保留最近 20 条，顺序按到达', () => {
  const events = Array.from({ length: 25 }, (_, index) =>
    envelope(index + 1, 'turn.checkpoint', checkpoint(`msg_${index + 1}`, index + 1)),
  );
  const { state } = apply(emptyState(), events);
  const list = state.checkpoints[SESSION];
  assert.equal(list.length, MAX_CHECKPOINTS_PER_SESSION);
  assert.equal(MAX_CHECKPOINTS_PER_SESSION, 20);
  assert.equal(list[0].attempt, 6, '最早的 5 条被裁掉');
  assert.equal(list.at(-1).attempt, 25);
  assert.deepEqual(
    list.map((entry) => entry.messageId),
    Array.from({ length: 20 }, (_, index) => `msg_${index + 6}`),
  );
});

test('appendCheckpoint 不修改入参（reducer 不就地改 state）', () => {
  const first = appendCheckpoint(undefined, {
    messageId: 'm1',
    attempt: 1,
    step: 32,
    at: 0,
    auto: true,
  });
  const second = appendCheckpoint(first, {
    messageId: 'm2',
    attempt: 2,
    step: 64,
    at: 1,
    auto: true,
  });
  assert.equal(first.length, 1);
  assert.equal(second.length, 2);
  assert.notEqual(first, second);
});

/* ------------------------------------------------ 3. marker placement + copy */

test('标记按 message_id 分组：同一消息多次只画一行，n 取最大 attempt', () => {
  const { state } = apply(
    emptyState(),
    Array.from({ length: 4 }, (_, index) =>
      envelope(
        index + 1,
        'turn.checkpoint',
        checkpoint(index < 2 ? 'msg_a1' : 'msg_a2', index + 1),
      ),
    ),
  );
  const marks = checkpointMarkers(state.checkpoints[SESSION]);
  assert.deepEqual([...marks.keys()], ['msg_a1', 'msg_a2'], '按消息归并');

  const first = marks.get('msg_a1');
  assert.equal(first.count, 2, '两条 checkpoint 落在同一条消息上');
  assert.equal(first.n, 2, '一行显示累计次数（取最大 attempt）');
  assert.equal(first.latest.attempt, 2);

  assert.equal(marks.get('msg_a2').n, 4, 'attempt 是回合内累计数');
  assert.equal(checkpointMarkers(undefined).size, 0);
});

test('marker 文案中英都齐（含 ×N；步骤号不再进文案）', () => {
  setLang('zh');
  assert.equal(markerText(2), '已自动继续 ×2');
  // 2026-12-07: tooltip 只保留第几次自动继续，「第 N 步」已从界面移除。
  assert.equal(
    markerTitle({ messageId: 'm', attempt: 2, step: 64, at: 0, auto: true }),
    '第 2 次自动继续',
  );
  setLang('en');
  assert.equal(markerText(2), 'Auto-continued ×2');
  assert.equal(
    markerTitle({ messageId: 'm', attempt: 2, step: 64, at: 0, auto: true }),
    'Auto-continue 2',
  );
  setLang('zh');
});

/* -------------------------------------------- 4. checkpoint_exhausted → pause */

test('checkpoint_exhausted 记录暂停次数，并结束回合（不写消息）', () => {
  const base = {
    ...emptyState(),
    sending: { [SESSION]: true },
  };
  const { state } = apply(base, [
    envelope(9, 'turn.finished', {
      message_id: 'msg_a9',
      reason: 'checkpoint_exhausted',
      duration_ms: 540_000,
      steps: 96,
      iterations: 96,
      checkpoints: 3,
      budget_hit: 'tokens',
      tokens_used: 402_113,
      budget: 400_000,
    }),
  ]);

  const pause = state.checkpointExhausted[SESSION];
  assert.ok(pause, '必须记录这次暂停');
  assert.equal(pause.exhausted, true);
  assert.equal(pause.checkpoints, 3, '数字来自 turn.finished.checkpoints');
  assert.equal(pause.steps, 96, 'steps 供四路文案使用');
  assert.equal(pause.budgetHit, 'tokens');
  assert.equal(pause.tokensUsed, 402_113);
  assert.equal(pause.budget, 400_000);
  assert.equal(state.sessions[SESSION].status, 'idle');
  assert.equal(state.sending[SESSION], false);
  assert.deepEqual(state.messages, base.messages, '提示条不是一条消息');
});

test('四路文案：token / 时间 / 上限（attempt 0）/ 已自动继续 N 次', () => {
  const pauseOf = (fields) => ({
    exhausted: true,
    checkpoints: 0,
    steps: 18,
    budgetHit: null,
    tokensUsed: 0,
    budget: null,
    at: 0,
    ...fields,
  });

  setLang('zh');
  assert.equal(
    pauseText(pauseOf({ budgetHit: 'tokens', tokensUsed: 402_113, budget: 400_000 })),
    '本回合共 18 步，达到 token 预算（402,113/400,000）。发送「继续」会重置预算，或把任务拆小。',
  );
  assert.equal(
    pauseText(pauseOf({ budgetHit: 'seconds', budget: 1800 })),
    '本回合共 18 步，达到单回合时间预算（30 分钟）。发送「继续」会重置预算，或把任务拆小。',
  );
  const plain = pauseText(pauseOf({}));
  assert.equal(plain, '本回合共 18 步，达到上限。发送「继续」可以接着做，或把任务拆小。');
  assert.doesNotMatch(plain, /自动继续 0 次/, 'attempt 0 不得出现「已自动继续 0 次」');
  assert.equal(
    pauseText(pauseOf({ checkpoints: 2 })),
    '本回合已自动继续 2 次（共 18 步），达到上限。发送「继续」可以接着做，或把任务拆小。',
  );

  setLang('en');
  assert.equal(
    pauseText(pauseOf({ budgetHit: 'tokens', tokensUsed: 402_113, budget: 400_000 })),
    'This turn ran 18 steps and hit the token budget (402,113/400,000). Send “continue” to reset the budget, or split the task.',
  );
  assert.equal(
    pauseText(pauseOf({ budgetHit: 'seconds', budget: 1800 })),
    'This turn ran 18 steps and hit the single-turn time budget (30 min). Send “continue” to reset the budget, or split the task.',
  );
  assert.equal(
    pauseText(pauseOf({})),
    'This turn ran 18 steps and hit the limit. Send “continue” to keep going, or split the task.',
  );
  assert.equal(
    pauseText(pauseOf({ checkpoints: 2 })),
    'This turn auto-continued 2 time(s) over 18 steps and hit the limit. Send “continue” to keep going, or split the task.',
  );
  setLang('zh');
});

test('老服务（没有 0.3.1 字段）退化为「达到上限」，不编造预算', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'turn.finished', {
      message_id: 'msg_a9',
      reason: 'checkpoint_exhausted',
      checkpoints: 3,
      // no steps / budget_hit / tokens_used / budget
    }),
  ]);
  const pause = state.checkpointExhausted[SESSION];
  assert.equal(pause.steps, 0);
  assert.equal(pause.budgetHit, null);
  assert.equal(pause.tokensUsed, 0);
  assert.equal(pause.budget, null);
  assert.equal(
    pauseText(pause),
    '本回合已自动继续 3 次，达到上限。发送「继续」可以接着做，或把任务拆小。',
  );
  // A bare pause record (nothing but the reason) still says 达到上限.
  assert.equal(
    pauseText({
      exhausted: true,
      checkpoints: 0,
      steps: 0,
      budgetHit: null,
      tokensUsed: 0,
      budget: null,
      at: 0,
    }),
    '达到上限。发送「继续」可以接着做，或把任务拆小。',
  );
});

test('服务没报 checkpoints 时退回本地记录数', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'turn.checkpoint', checkpoint('msg_a1', 1)),
    envelope(2, 'turn.checkpoint', checkpoint('msg_a2', 2)),
  ]);
  ({ state } = apply(state, [
    envelope(3, 'turn.finished', { message_id: 'msg_a2', reason: 'checkpoint_exhausted' }),
  ]));
  assert.equal(state.checkpointExhausted[SESSION].checkpoints, 2);
});

test('服务明确报 0 时以 0 为准（预算先停，本地记录不得抬成 N 次）', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'turn.checkpoint', checkpoint('msg_a1', 1)),
    envelope(2, 'turn.checkpoint', checkpoint('msg_a2', 2)),
  ]);
  ({ state } = apply(state, [
    envelope(3, 'turn.finished', {
      message_id: 'msg_a2',
      reason: 'checkpoint_exhausted',
      checkpoints: 0,
      steps: 18,
      budget_hit: 'tokens',
      tokens_used: 402_113,
      budget: 400_000,
    }),
  ]));
  const pause = state.checkpointExhausted[SESSION];
  assert.equal(pause.checkpoints, 0, '显式 0 是权威值');
  assert.equal(
    pauseText(pause),
    '本回合共 18 步，达到 token 预算（402,113/400,000）。发送「继续」会重置预算，或把任务拆小。',
  );
});

test('新回合开始（turn.started）清掉上一条暂停提示', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'turn.finished', {
      message_id: 'msg_a9',
      reason: 'checkpoint_exhausted',
      checkpoints: 3,
    }),
  ]);
  assert.ok(state.checkpointExhausted[SESSION]);

  ({ state } = apply(state, [
    envelope(2, 'turn.started', {
      message_id: 'msg_user2',
      started_at: '2026-12-04T10:05:00.000Z',
    }),
  ]));
  assert.equal(state.checkpointExhausted[SESSION], undefined);
  assert.equal(state.sessions[SESSION].status, 'running');
});

test('删除会话时清掉 checkpoints / 暂停记录', () => {
  let { state } = apply(emptyState(), [
    envelope(1, 'turn.checkpoint', checkpoint('msg_a1', 1)),
    envelope(2, 'turn.finished', {
      message_id: 'msg_a1',
      reason: 'checkpoint_exhausted',
      checkpoints: 1,
    }),
  ]);
  ({ state } = apply(state, [envelope(3, 'session.deleted', { session_id: SESSION })]));
  assert.equal(state.checkpoints[SESSION], undefined);
  assert.equal(state.checkpointExhausted[SESSION], undefined);
});

/* ------------------------------------------------- 5. old service = silence */

test('老服务（没有 §34 事件）不产生任何可渲染的东西', () => {
  const { state } = apply(emptyState(), [
    envelope(1, 'turn.started', { message_id: 'msg_user1' }),
    envelope(2, 'turn.finished', {
      message_id: 'msg_a1',
      reason: 'completed',
      duration_ms: 1200,
      steps: 3,
    }),
  ]);
  assert.deepEqual(state.checkpoints, {}, '没有 checkpoint 事件就没有标记');
  assert.equal(state.checkpointExhausted[SESSION], undefined, 'completed 不是暂停');
  assert.equal(checkpointMarkers(state.checkpoints[SESSION]).size, 0);
});

/* ----------------------------------------- 6. ChatView wiring (source-level) */

const chatView = readFileSync(path.join(SRC, 'components/ChatView.tsx'), 'utf8');
const useStoreSrc = readFileSync(path.join(SRC, 'store/useStore.ts'), 'utf8');
const steerSrc = readFileSync(path.join(SRC, 'lib/steer.ts'), 'utf8');
const css = readFileSync(path.join(SRC, 'index.css'), 'utf8');

/** Body of one CSS rule, matched literally (no CSS parser in the repo). */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(match, `missing rule: ${selector}`);
  return match[1];
}

test('标记渲染在消息行之后（同一 block 内，紧接 <MessageRow>）', () => {
  // The row call grew a `steerIds` prop (ADR-0007: chips hang under the message
  // the steer belongs to) — match the component, not the old one-line literal.
  const row = chatView.indexOf('<MessageRow');
  const run = chatView.indexOf('<ToolRunRow block={block} steps={reasoningSteps} />');
  const marks = chatView.indexOf('{marks.map((mark, index) => (');
  const policy = chatView.indexOf('{turn && <PolicySummary');

  assert.ok(row > 0 && run > row, '行/工具段的渲染顺序保持不变');
  assert.ok(marks > run, '标记在行（或工具段）之后插入');
  assert.ok(policy > marks, '回合策略摘要仍在标记之后');
  assert.match(chatView, /className="checkpoint-mark"/, '标记是独立的一行，不是消息');
  assert.match(chatView, /data-checkpoint-mark=\{marker.count\}/);
});

test('提示条渲染在转录底部、转录区之外，且带「继续」按钮', () => {
  const scrollClose = chatView.indexOf('      <QueueBar />');
  const banner = chatView.indexOf('className="checkpoint-turn"');
  assert.ok(banner > 0);
  assert.ok(banner < scrollClose, '提示条在队列条/输入框之前（转录底部）');
  assert.match(chatView, /data-checkpoint-exhausted="1"/);
  assert.match(chatView, /data-checkpoint-continue="1"/);
  assert.match(chatView, /\{pauseText\(pauseRecord\)\}/, '文案用服务报的次数/预算');
});

test('点击「继续」走 sendPrompt(继续) 且带 continuation 标记', () => {
  const handler = chatView.slice(
    chatView.indexOf('const continuePaused = useCallback'),
    chatView.indexOf('if (!session) {'),
  );
  assert.match(handler, /continuationSend\(\)/, '文案+标记来自同一个纯函数');
  assert.match(handler, /sendPrompt\(text, undefined, options\)/, '复用现有 sendPrompt');
  assert.match(
    handler,
    /if \(outcome === 'failed'\) setDismissedPauseAt\(null\)/,
    '失败要把提示条放回',
  );
  // No automatic send: nothing may call continuePaused outside the button.
  const calls = chatView.match(/continuePaused\(\)/g) ?? [];
  assert.equal(calls.length, 1, '只由按钮触发，不自动发送');
});

test('continuation 只是 UI 标记，prompt 体不变（不改协议）', () => {
  // Since §36 the body builder lives in `lib/steer.ts` and is shared by every
  // delivery; the prompt body must still carry `queue:true` and the request id,
  // and `continuation` must stay a UI-only tag.
  const body = steerSrc.slice(
    steerSrc.indexOf('export function buildPromptBody'),
    steerSrc.indexOf('return body;'),
  );
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /continuation/, 'continuation 不上线路');
  assert.match(body, /queue: true/);
  assert.match(body, /client_request_id/);
  // The store delegates to that builder (one source for every delivery).
  assert.match(useStoreSrc, /buildPromptBody\(/);
  // The option is accepted (and ignored) by sendPrompt, not by the wire body.
  assert.match(
    useStoreSrc,
    /options\?: \{ priority\?: boolean; continuation\?: boolean; delivery\?: Delivery \}/,
  );
  assert.deepEqual(continuationSend(), {
    text: CONTINUATION_PROMPT,
    options: { continuation: true },
  });
  assert.equal(CONTINUATION_PROMPT, '继续');
  setLang('zh');
  assert.equal(continueLabel(), '继续');
  setLang('en');
  assert.equal(continueLabel(), 'Continue');
  setLang('zh');
});

/* ------------------------------------------------------- 7. visual weight */

test('标记很轻：11.5px、muted 色、等宽字体、缩进对齐正文', () => {
  const mark = rule('.checkpoint-mark');
  assert.match(mark, /font-size:\s*11\.5px/);
  assert.match(mark, /color:\s*var\(--muted\)/);
  assert.match(mark, /font-family:\s*var\(--mono\)/);
  assert.match(mark, /max-width:\s*880px/, '与消息列同宽');
  assert.match(mark, /margin:\s*-8px auto 12px/, '贴近上一条消息（负外边距收紧）');
  // Not a card: no border, no background, no padding box.
  assert.doesNotMatch(mark, /border|background|box-shadow/);

  const turn = rule('.checkpoint-turn');
  assert.match(turn, /max-width:\s*880px/);
  assert.match(turn, /border-radius:\s*8px/);
  assert.match(turn, /background:\s*var\(--bg-raised-2\)/, '中性底色，不是报错卡');
});
