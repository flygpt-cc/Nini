#!/usr/bin/env node
/**
 * Transcript contract (no browser, no bundler) — the **cross-surface** truth.
 *
 *   node apps/web/scripts/transcript-contract.test.mjs
 *
 * 这四份 fixture 是三端（Web/桌面、手机、TUI）共用的契约（见
 * `packages/nini-protocol/fixtures/transcript/README.md`）。Web 侧要证明：
 *
 *   1. `group(messages, { events, subagents, jobs, showSystem })` 对 A–D 四个样例
 *      产出的**投影**与 `expect.blocks` deepEqual；
 *   2. `run.summary` 由 `block.partIds` 拼 fixture parts 后调 `summarizeRun(parts)`
 *      派生（同时测 partIds 与摘要函数）；
 *   3. `expect.states`（allOf）里每个 token 都能由投影 + parts 机械推导出来。
 *
 * 投影字段：`kind, id|ids, partIds, role, summary, durationMs, code|total|running|
 * descendants, collapsed, inline?, notice?`——与设计 §6.1 一致，不看文案/像素。
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode, repoRoot } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(repoRoot, 'packages/nini-protocol/fixtures/transcript');

const build = await compileForNode(
  [path.join(here, '..', 'src/lib/transcript.ts')],
  'nini-transcript-contract-',
);
const { group, summarizeRun, summarySegments } = await build.load('transcript.js');

test.after(() => build.cleanup());

/* --------------------------------------------------------------- helpers */

/** A wire message → the slice `group()` needs (the store does this in ChatView). */
function toEntry(message) {
  const data = message.data ?? {};
  return {
    id: message.id,
    role: message.role,
    created_at: message.created_at,
    status: message.status,
    error: data.error ?? null,
    notice: data.notice ?? null,
    // ADR-0007: a steer / break row is not a turn (see `group()`).
    steer: message.role === 'user' && Boolean(data.steer_of || data.steer_state),
    parts: message.parts ?? [],
  };
}

/** Every part in the fixture, keyed by id, for run-summary derivation. */
function partsById(fixture) {
  const map = new Map();
  for (const message of fixture.messages) {
    for (const part of message.parts ?? []) map.set(part.id, part);
  }
  for (const part of fixture.parts ?? []) map.set(part.id, part);
  return map;
}

/** `message.data.notice` / `phase` → the `collapsed` projection default. */
function projectBlock(block, fixture) {
  switch (block.kind) {
    case 'message': {
      const message = fixture.messages.find((item) => item.id === block.id);
      const out = { kind: 'message', id: block.id, role: block.role, collapsed: false };
      // A prose turn that failed keeps its body; the code rides on the row so
      // the failure is still visible (fixture E).
      if (block.code) out.code = block.code;
      if (block.notice) out.notice = block.notice;
      const tools = (message?.parts ?? []).filter((part) => part.type === 'tool');
      if (tools.length > 0) {
        out.inline = {
          calls: tools.length,
          failed: tools.filter((part) => part.state?.status === 'error').length,
        };
      }
      return out;
    }
    case 'run': {
      const parts = block.partIds.map((id) => partsById(fixture).get(id));
      const summary = summarySegments(summarizeRun(parts));
      return {
        kind: 'run',
        ids: block.ids,
        partIds: block.partIds,
        role: 'assistant',
        summary,
        durationMs: block.durationMs,
        collapsed: summary.some((segment) => segment.key === 'chat.tools.summary'),
      };
    }
    case 'error':
      return { kind: 'error', id: block.id, role: block.role, code: block.code };
    case 'system':
      return { kind: 'system', id: block.id, role: 'system' };
    case 'subagent':
      return {
        kind: 'subagent',
        role: 'system',
        total: block.total,
        running: block.running,
        descendants: block.descendants,
      };
    case 'background':
      return {
        kind: 'background',
        role: 'system',
        total: block.total,
        running: block.running,
      };
    default:
      throw new Error(`unknown block kind: ${block.kind}`);
  }
}

/** §6.1 `states` derivation (allOf), mechanically from the projection + parts. */
function deriveStates(projected, fixture) {
  const states = new Set();
  const summaryKeys = new Set();
  for (const block of projected) {
    if (block.kind === 'error') states.add('failed');
    if (block.kind === 'subagent' && block.running > 0) states.add('subagent_running');
    if (block.kind === 'background' && block.running > 0) states.add('background_running');
    if (block.kind === 'run') for (const segment of block.summary) summaryKeys.add(segment.key);
    if (block.kind === 'message' && block.code) states.add('failed');
    if (block.kind === 'message' && block.notice === 'empty') states.add('empty_response');
    if (block.kind === 'message' && block.inline?.failed > 0) states.add('failed');
  }
  if (summaryKeys.has('chat.tools.failed')) states.add('failed');
  if (summaryKeys.has('chat.tools.denied')) states.add('denied');
  if (summaryKeys.has('chat.tools.active')) states.add('running');
  if (summaryKeys.has('chat.tools.approved')) states.add('approved');
  for (const message of fixture.messages) {
    if (message.status === 'streaming') states.add('running');
    for (const part of message.parts ?? []) {
      if (part.type !== 'tool') continue;
      const status = part.state?.status;
      if (status === 'error' || status === 'failed' || status === 'failure') states.add('failed');
      else if (status === 'denied') states.add('denied');
      else if (status === 'pending' || status === 'running') states.add('waiting');
      else if (status === 'done' || status === 'completed' || status === 'success')
        states.add('done');
    }
  }
  return states;
}

function loadFixtures() {
  return readdirSync(FIXTURES)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => ({
      file,
      fixture: JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8')),
    }));
}

/** The one argument set every test uses (kept identical to the phone harness). */
function optionsForFixture(fixture) {
  const capabilities = fixture.session?.capabilities ?? [];
  return {
    events: fixture.events ?? [],
    subagents: fixture.session?.subagent_summary ?? null,
    jobs: capabilities.includes('shell.background') ? (fixture.jobs ?? []) : [],
    showSystem: fixture.options?.showSystem === false,
    hasOlder: false,
  };
}

/* ------------------------------------------------------------------ tests */

test('七个样例的投影与 expect.blocks 完全一致', () => {
  const fixtures = loadFixtures();
  assert.equal(fixtures.length, 7, 'A–G 七个 fixture 都要在');
  for (const { file, fixture } of fixtures) {
    const entries = fixture.messages.map(toEntry);
    const capabilities = fixture.session?.capabilities ?? [];
    const jobs = capabilities.includes('shell.background') ? (fixture.jobs ?? []) : [];
    const blocks = group(entries, {
      events: fixture.events ?? [],
      subagents: fixture.session?.subagent_summary ?? null,
      jobs,
      showSystem: fixture.options?.showSystem === false,
      hasOlder: false,
    });
    const projected = blocks.map((block) => projectBlock(block, fixture));
    assert.deepStrictEqual(projected, fixture.expect.blocks, `${file} 投影不一致`);
    assert.equal(blocks.length, fixture.expect.blocks.length, `${file} 块数不一致`);
  }
});

test('expect.states（allOf）全部能由投影 + parts 推导出来', () => {
  for (const { file, fixture } of loadFixtures()) {
    const entries = fixture.messages.map(toEntry);
    const capabilities = fixture.session?.capabilities ?? [];
    const jobs = capabilities.includes('shell.background') ? (fixture.jobs ?? []) : [];
    const blocks = group(entries, {
      events: fixture.events ?? [],
      subagents: fixture.session?.subagent_summary ?? null,
      jobs,
      showSystem: false,
      hasOlder: false,
    });
    const projected = blocks.map((block) => projectBlock(block, fixture));
    const derived = deriveStates(projected, fixture);
    for (const token of fixture.expect.states) {
      assert.ok(derived.has(token), `${file} 缺少状态 token: ${token}（推导集：${[...derived]}）`);
    }
  }
});

test('run 摘要由 block.partIds 派生（calls==0 时为 []，collapsed=false）', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'reasoning-only.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), { showSystem: false });
  const run = blocks.find((block) => block.kind === 'run');
  assert.ok(run, 'reasoning-only 必须产生一个 run 块');
  const projected = projectBlock(run, fixture);
  assert.deepStrictEqual(projected.summary, []);
  assert.equal(projected.collapsed, false);
  assert.deepStrictEqual(projected.partIds, ['p2']);
});

test('失败的一轮（无 part）渲染为 error 块，而不是消失', () => {
  // 用户反馈（2026-12-09）：「会话中历史消息丢失」。provider connect_error 的那一轮
  // 没有任何 part，错误只在 `message.data.error` 上；分组必须把它变成一个
  // kind=error 的块（ChatView 用 `.turn-error` 渲染），否则页面只剩空回复。
  const blocks = group(
    [
      toEntry({ id: 'u1', role: 'user', parts: [{ id: 'p1', type: 'text', text: '分析工程' }] }),
      toEntry({
        id: 'a1',
        role: 'assistant',
        parts: [],
        data: {
          error: 'connect_error',
          provider_id: 'deepseek-mainland',
          model: 'deepseek-flash',
        },
      }),
    ],
    { showSystem: false },
  );
  const err = blocks.find((block) => block.kind === 'error');
  assert.ok(err, '失败的一轮必须保留为 error 块');
  assert.equal(err.code, 'connect_error');
  assert.equal(err.role, 'assistant');

  // 已经流出了正文再失败的一轮保留正文，不被 error 行顶掉。
  const withText = group(
    [
      toEntry({ id: 'u2', role: 'user', parts: [{ id: 'p2', type: 'text', text: '问题' }] }),
      toEntry({
        id: 'a2',
        role: 'assistant',
        parts: [{ id: 'p3', type: 'text', text: '部分回答' }],
        data: { error: 'http_error' },
      }),
    ],
    { showSystem: false },
  );
  assert.equal(withText.filter((block) => block.kind === 'error').length, 0);
  assert.ok(withText.some((block) => block.kind === 'message' && block.id === 'a2'));
});

/* ------------------------------------- prose + error（fixture E，三端同名同义） */

test('有正文 + error：正文留在 message 块，code 挂在同一行', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'prose-and-error.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsForFixture(fixture));
  const kinds = blocks.map((block) => block.kind);
  assert.deepStrictEqual(kinds, ['message', 'message'], '不许用 error 块顶掉正文');
  const failed = blocks.find((block) => block.id === 'm2');
  assert.ok(failed && failed.kind === 'message', '失败的那一轮仍是一个 message 块');
  assert.equal(failed.code, 'http_error', '失败信息跟着这一行走（渲染层画出失败行）');
  // 正文 part 仍然在块里 —— 渲染层据 partIds/parts 画正文。
  assert.ok(
    fixture.messages.find((item) => item.id === 'm2').parts.some((part) => part.type === 'text'),
    '正文 part 没有被删掉',
  );
});

/* ------------------------------------------- steer 断 run（fixture F） */

test('steer 不占行、但断开 run：前后两段工具是 run×2，不是一个', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'steer-breaks-run.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsForFixture(fixture));
  assert.deepStrictEqual(
    blocks.map((block) => block.kind),
    ['message', 'run', 'run', 'message'],
    'steer 行自己不产出块，但把工具段切成两段',
  );
  assert.ok(
    !blocks.some((block) => block.id === 'm3'),
    'steer 行（m3）绝不能变成 message 块 / user 气泡',
  );
  const runs = blocks.filter((block) => block.kind === 'run');
  assert.deepStrictEqual(
    runs.map((run) => run.ids),
    [['m2'], ['m4']],
    '两个 run，前后各一条工具，不是合并成一个 run',
  );
  assert.deepStrictEqual(
    runs.map((run) => run.key),
    ['run:after:m1', 'run:after:m3'],
    'steer 行是下一段 run 的锚点（§8-7）',
  );
});

/* ---------------------------------- approved 不进摘要（fixture G） */

test('approved 不进 summary；live 计数仍然可读（渲染层画在摘要行末）', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'approved-tool.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsForFixture(fixture));
  const run = blocks.find((block) => block.kind === 'run');
  assert.ok(run);
  const parts = run.partIds.map((id) => partsById(fixture).get(id));
  const summary = summarizeRun(parts);
  assert.deepStrictEqual(
    summarySegments(summary),
    [{ key: 'chat.tools.summary', n: 1 }],
    'approved 不许出现在 summary 段里',
  );
  assert.equal(summary.approved, 1, 'live 覆盖层仍能读出批准数（单条工具行的 ✓）');
  assert.equal(parts[0].state.approved, 'once', '批准标记仍挂在 tool part 上');
});
