#!/usr/bin/env node
/**
 * T1372 — OpenCode agent live turn stays quiet after the adapter maps tools.
 *
 *   node apps/web/scripts/t1372-opencode-live-noise.test.mjs
 *
 * The Python adapter test (`packages/nini-acp-bridge/tests/
 * test_t1372_opencode_live_noise.py`) pins that `session.tool.*` frames become
 * tool parts / `tool.call` / `tool.result`. This test replays that exact Nini
 * event sequence through the real store reducer and `transcript.group()` and
 * pins the visible outcome (docs/TRANSCRIPT.md):
 *
 *   - R1: N live steps (reasoning + tool, no text) fold into ONE run block;
 *         `summarizeRun(run.partIds).calls === N` (so the row is folded, not
 *         the `.tool-run.is-quiet` body of N `思考` marks);
 *   - R2: no message row / header is emitted for tool-only steps;
 *   - R4/R5: the empty reasoning announcement (`text: ""`) is not body text and
 *         does not create a row of its own;
 *   - a failed tool counts as one failure in the run summary;
 *   - the live tool part id is `<mid>:tool:<call_id>` — the same id `message_of`
 *         builds for history, so reload does not duplicate a card.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [
    path.join(webDir, 'src/lib/transcript.ts'),
    path.join(webDir, 'src/store/events.ts'),
  ],
  'nini-t1372-',
);
const { group, hasBodyText, isRenderablePart, summarizeRun } = await build.load('transcript.js');
const { applyEvents } = await build.load('store/events.js');

test.after(() => build.cleanup());

const SESSION = 'ses_dcaf';
const envelope = (seq, type, data) => ({
  v: 1,
  seq,
  ts: new Date(Date.UTC(2026, 11, 22, 12, 38, seq % 60)).toISOString(),
  type,
  session: SESSION,
  data,
});

const emptyState = () => ({
  lastSeq: 0,
  sessions: {},
  sessionOrder: [],
  activeSessionId: SESSION,
  messages: {},
  messageById: {},
  parts: {},
  partById: {},
  permissions: [],
  historyLoaded: {},
  sending: {},
  fileVersion: 0,
  toasts: [],
});

/** Apply a batch exactly like the store fold does. */
const apply = (state, events) => {
  const { patch, resyncNeeded } = applyEvents(state, events);
  return { state: patch ? { ...state, ...patch } : state, resyncNeeded };
};

/** The slice `ChatView` hands to `group()`. */
const entriesOf = (state) =>
  (state.messages[SESSION] ?? [])
    .map((id) => state.messageById[id])
    .filter(Boolean)
    .map((message) => ({
      id: message.id,
      role: message.role,
      created_at: message.created_at,
      status: message.status,
      error: message.data?.error ?? null,
      notice: message.data?.notice ?? null,
      steer: false,
      parts: (state.parts[message.id] ?? [])
        .map((pid) => state.partById[pid])
        .filter(Boolean),
    }));

/**
 * The event stream the fixed adapter emits for one live OpenCode turn:
 * one `message.created` per step, a reasoning part, then the tool lifecycle.
 */
function liveTurnEvents(steps) {
  const events = [
    envelope(1, 'message.created', {
      message: { id: 'msg_user', session: SESSION, role: 'user' },
    }),
    envelope(2, 'part.updated', {
      message_id: 'msg_user',
      part: { id: 'msg_user:text:0', message_id: 'msg_user', type: 'text', text: '干活' },
    }),
  ];
  let seq = 2;
  for (const step of steps) {
    const reasoningId = `prt_live_${step.index}`;
    const partId = `${step.message}:tool:${step.call}`;
    const push = (type, data) => {
      seq += 1;
      events.push(envelope(seq, type, data));
    };
    push('message.created', {
      message: { id: step.message, session: SESSION, role: 'assistant' },
    });
    push('part.updated', {
      message_id: step.message,
      part: { id: reasoningId, message_id: step.message, type: 'reasoning', text: '' },
    });
    push('part.delta', {
      message_id: step.message,
      part_id: reasoningId,
      delta: `step ${step.index} reasoning`,
    });
    push('part.updated', {
      message_id: step.message,
      part: {
        id: partId,
        message_id: step.message,
        type: 'tool',
        tool: { name: step.name ?? 'shell', call_id: step.call },
        state: { status: 'pending' },
      },
    });
    push('part.updated', {
      message_id: step.message,
      part: {
        id: partId,
        message_id: step.message,
        type: 'tool',
        tool: { name: step.name ?? 'shell', call_id: step.call },
        state: { status: 'running', input: { command: `echo ${step.index}` } },
      },
    });
    push('tool.call', {
      message_id: step.message,
      part_id: partId,
      tool: step.name ?? 'shell',
      input: { command: `echo ${step.index}` },
      call_id: step.call,
    });
    push('part.updated', {
      message_id: step.message,
      part: {
        id: partId,
        message_id: step.message,
        type: 'tool',
        tool: { name: step.name ?? 'shell', call_id: step.call },
        state: {
          status: step.failed ? 'error' : 'completed',
          input: { command: `echo ${step.index}` },
          ...(step.failed ? { error: 'boom' } : { output: [{ type: 'text', text: 'ok' }] }),
        },
      },
    });
    push('tool.result', {
      message_id: step.message,
      part_id: partId,
      status: step.failed ? 'failed' : 'completed',
      output: step.failed ? [] : [{ type: 'text', text: 'ok' }],
      ...(step.failed ? { error: 'boom' } : {}),
    });
  }
  return events;
}

test('T1372 三个 OpenCode 实时步骤（reasoning+tool）折成 1 个工具段，calls=3', () => {
  const steps = [0, 1, 2].map((index) => ({
    index,
    message: `msg_step${index}`,
    call: `call_${index}`,
  }));
  const state = apply(emptyState(), liveTurnEvents(steps)).state;
  const entries = entriesOf(state);

  // R5: the empty reasoning announcement never becomes body text.
  for (const entry of entries.slice(1)) {
    assert.equal(hasBodyText(entry.parts), false, `${entry.id} must stay tool-only`);
    for (const part of entry.parts.filter((item) => item.type === 'reasoning')) {
      assert.equal(isRenderablePart(part), true, 'reasoning delta text is renderable');
    }
  }

  const blocks = group(entries, { showSystem: false });
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['message', 'run'],
    'user row + ONE folded run (no per-step message rows / headers)',
  );
  const run = blocks[1];
  assert.deepEqual(run.ids, ['msg_step0', 'msg_step1', 'msg_step2']);
  const parts = run.partIds.map((id) => state.partById[id]);
  const summary = summarizeRun(parts);
  assert.deepEqual(summary, { calls: 3, failed: 0, denied: 0, active: 0, approved: 0 });
  assert.equal(summary.calls, 3, 'calls > 0 is what makes ToolRunRow fold the run');
  // R4: reasoning marks stay inside the run (rendered collapsed on expand).
  assert.equal(run.partIds.filter((id) => state.partById[id]?.type === 'reasoning').length, 3);
});

test('T1372 实时 tool part id 与历史快照一致（重载不重复卡片）', () => {
  const steps = [{ index: 0, message: 'msg_step0', call: 'call_0' }];
  const state = apply(emptyState(), liveTurnEvents(steps)).state;
  const ids = state.parts.msg_step0 ?? [];
  assert.ok(ids.includes('msg_step0:tool:call_0'), `part ids: ${JSON.stringify(ids)}`);
  const tool = state.partById['msg_step0:tool:call_0'];
  assert.equal(tool.type, 'tool');
  assert.equal(tool.tool, 'shell');
  assert.equal(tool.call_id, 'call_0');
  assert.equal(tool.state.status, 'done');
});

test('T1372 失败的 tool 在工具段摘要里计为 1 失败', () => {
  const steps = [
    { index: 0, message: 'msg_a', call: 'call_a' },
    { index: 1, message: 'msg_b', call: 'call_b', failed: true },
  ];
  const state = apply(emptyState(), liveTurnEvents(steps)).state;
  const blocks = group(entriesOf(state), { showSystem: false });
  const run = blocks.find((block) => block.kind === 'run');
  assert.ok(run, '必须产生一个工具段');
  const summary = summarizeRun(run.partIds.map((id) => state.partById[id]));
  assert.equal(summary.calls, 2);
  assert.equal(summary.failed, 1);
});

test('T1372 旧行为对照：丢掉 tool 事件时同一轮 calls=0（噪音来源）', () => {
  // Reproduces the pre-fix wire shape: only message.created + reasoning, no
  // tool parts. `calls === 0` is exactly the branch ChatView paints unfolded
  // (`.tool-run.is-quiet`), which is the wall of 思考 the user reported.
  const events = [];
  let seq = 0;
  for (const index of [0, 1, 2]) {
    const message = `msg_noise${index}`;
    const reasoningId = `prt_noise${index}`;
    events.push(
      envelope(++seq, 'message.created', {
        message: { id: message, session: SESSION, role: 'assistant' },
      }),
      envelope(++seq, 'part.updated', {
        message_id: message,
        part: { id: reasoningId, message_id: message, type: 'reasoning', text: '' },
      }),
      envelope(++seq, 'part.delta', {
        message_id: message,
        part_id: reasoningId,
        delta: `noise ${index}`,
      }),
    );
  }
  const state = apply(emptyState(), events).state;
  const blocks = group(entriesOf(state), { showSystem: false });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'run');
  const summary = summarizeRun(blocks[0].partIds.map((id) => state.partById[id]));
  assert.equal(summary.calls, 0, 'no tool parts -> calls=0 -> ChatView paints the body unfolded');
});
