#!/usr/bin/env node
/**
 * Transcript contract, phone side (no bundler, no device) — the **cross-surface**
 * truth for `apps/mobile/src/transcript/blocks.ts`.
 *
 *   node apps/mobile/scripts/transcript-contract.test.mjs
 *
 * 这四份 fixture 是三端（Web/桌面、手机、TUI）共用的契约
 * （`packages/nini-protocol/fixtures/transcript/README.md`）。手机侧要证明：
 *
 *   1. `group(messages, { events, subagents, jobs, showSystem, hasOlder })` 对 A–D
 *      四个样例产出的**投影**与 `expect.blocks` deepEqual，且与 Web 的投影逐字段
 *      相同（同一份 fixture、同一套派生规则）；
 *   2. `run.summary` 由 `block.partIds` 拼 fixture parts 后调 `summarizeRun(parts)`
 *      派生（同时测 partIds 与摘要函数，而不是从 messages 直算）；
 *   3. `expect.states`（allOf）里每个 token 都能由投影 + parts 机械推导出来；
 *   4. 手机独有的两件：`reverseBlocks()` 是 newest-first 且不改原数组（FlatList
 *      `inverted` 的 `data`），以及 §8-7 的块 key 稳定性（`run:first` /
 *      `run:before-window` / `run:after:<id>`）。
 *
 * 投影字段与 Web 测试一致：`kind, id|ids, partIds, role, summary, durationMs,
 * code|total|running|descendants, collapsed, inline?, notice?`，不看文案/像素。
 *
 * `src/transcript/blocks.ts` 只有 `import type`，node 的类型擦除会整段抹掉，
 * 所以这里直接 import 源码（与 `scripts/subagents.test.mjs` 同样的前提）。
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const FIXTURES = path.join(repoRoot, 'packages/nini-protocol/fixtures/transcript');

const { group, reverseBlocks, summarizeRun, summarySegments } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/blocks.ts')).href
);

/* --------------------------------------------------------------- helpers */

/** A wire message → the slice `group()` needs (ChatScreen does this today). */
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

/** Blocks → §6.1 projection. Copied from the Web harness field for field. */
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

/** The exact argument set the Web harness builds (kept in lockstep on purpose). */
function optionsFor(fixture) {
  const capabilities = fixture.session?.capabilities ?? [];
  return {
    events: fixture.events ?? [],
    subagents: fixture.session?.subagent_summary ?? null,
    jobs: capabilities.includes('shell.background') ? (fixture.jobs ?? []) : [],
    // Verbatim from the Web harness. `group()` only treats a literal `true` as
    // "on"; A–D carry no system messages, so this is inert for the contract.
    showSystem: fixture.options?.showSystem === false,
    hasOlder: false,
  };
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

/* ------------------------------------------------------------------ tests */

test('七个样例的投影与 expect.blocks 完全一致', () => {
  const fixtures = loadFixtures();
  assert.equal(fixtures.length, 7, 'A–G 七个 fixture 都要在');
  for (const { file, fixture } of fixtures) {
    const blocks = group(fixture.messages.map(toEntry), optionsFor(fixture));
    const projected = blocks.map((block) => projectBlock(block, fixture));
    assert.deepStrictEqual(projected, fixture.expect.blocks, `${file} 投影不一致`);
    assert.equal(blocks.length, fixture.expect.blocks.length, `${file} 块数不一致`);
  }
});

test('expect.states（allOf）全部能由投影 + parts 推导出来', () => {
  for (const { file, fixture } of loadFixtures()) {
    const blocks = group(fixture.messages.map(toEntry), optionsFor(fixture));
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

/* --------------------------- prose+error / steer / approved（三端同名同义） */

test('有正文 + error：正文留在 message 块，code 挂在同一行', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'prose-and-error.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsFor(fixture));
  const kinds = blocks.map((block) => block.kind);
  assert.deepStrictEqual(kinds, ['message', 'message'], '不许用 error 块顶掉正文');
  const failed = blocks.find((block) => block.id === 'm2');
  assert.ok(failed && failed.kind === 'message', '失败的那一轮仍是一个 message 块');
  assert.equal(failed.code, 'http_error', '失败信息跟着这一行走（气泡里画出失败行）');
  assert.ok(
    fixture.messages.find((item) => item.id === 'm2').parts.some((part) => part.type === 'text'),
    '正文 part 没有被删掉',
  );
});

test('steer 不占行、但断开 run：前后两段工具是 run×2，不是一个', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'steer-breaks-run.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsFor(fixture));
  assert.deepStrictEqual(
    blocks.map((block) => block.kind),
    ['message', 'run', 'run', 'message'],
    'steer 行自己不产出块，但把工具段切成两段',
  );
  assert.ok(
    !blocks.some((block) => block.id === 'm3'),
    'steer 行（m3）绝不能变成 message 块 / 气泡',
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

test('approved 不进 summary；live 计数仍然可读（ToolRunRow 画在摘要行末）', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'approved-tool.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsFor(fixture));
  const run = blocks.find((block) => block.kind === 'run');
  assert.ok(run);
  const parts = run.partIds.map((id) => partsById(fixture).get(id));
  const summary = summarizeRun(parts);
  assert.deepStrictEqual(
    summarySegments(summary),
    [{ key: 'chat.tools.summary', n: 1 }],
    'approved 不许出现在 summary 段里',
  );
  assert.equal(summary.approved, 1, 'live 覆盖层仍能读出批准数（单条工具卡的 ✓）');
  assert.equal(parts[0].state.approved, 'once', '批准标记仍挂在 tool part 上');
});

/* --------------------------------------------- inverted list (phone only) */
test('reverseBlocks 是 newest-first 的副本，不改原数组（§8-2）', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'normal-tools.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), optionsFor(fixture));
  const before = blocks.map((block) => block.key);
  const newestFirst = reverseBlocks(blocks);
  assert.deepStrictEqual(
    newestFirst.map((block) => projectBlock(block, fixture)),
    fixture.expect.blocks.map((_, index) =>
      projectBlock(blocks[blocks.length - 1 - index], fixture),
    ),
    '反转后的块序列必须与正序逐项镜像',
  );
  assert.deepStrictEqual(
    newestFirst.map((block) => block.key),
    [...before].reverse(),
    '反转只换顺序，key 一个都不能改',
  );
  assert.deepStrictEqual(
    blocks.map((block) => block.key),
    before,
    'reverseBlocks 不得原地反转（FlatList 的 data 必须是副本）',
  );
});

/* ------------------------------------------------ block keys (§8-7 / N5) */

test('run 的 key：run:first / run:before-window / run:after:<id>（§8-7）', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'normal-tools.json'), 'utf8'));
  const entries = fixture.messages.map(toEntry);

  // (a) 真会话开头（窗口顶就是工具回合）：`run:first`，追加一条 tool-only 消息后不变。
  const topRun = [
    { ...entries[1], id: 'm2', created_at: '2026-12-07T02:00:01.000Z' },
    { ...entries[2], id: 'm3' },
  ];
  assert.equal(group(topRun, { hasOlder: false })[0].key, 'run:first');
  const appended = [...topRun, { ...entries[1], id: 'm5', created_at: '2026-12-07T02:00:40.000Z' }];
  assert.equal(group(appended, { hasOlder: false })[0].key, 'run:first', '追加不换 key');
  assert.equal(group(appended, { hasOlder: false })[0].ids.length, 3);

  // (b) `hasOlder === true`：窗口首 run 是 `run:before-window`，其后的 run 仍按锚点命名。
  const windowed = group(topRun, { hasOlder: true });
  assert.equal(windowed[0].key, 'run:before-window', '窗口顶部的 run 不知道自己在哪');

  // (c) 前面有非 run 消息（m1 user）⇒ `run:after:m1`，且翻 hasOlder 不改它。
  const afterUser = group(entries, { hasOlder: false }).find((block) => block.kind === 'run');
  assert.equal(afterUser.key, 'run:after:m1');
  const olderPage = group(entries, { hasOlder: true }).find((block) => block.kind === 'run');
  assert.equal(olderPage.key, 'run:after:m1', '有锚点时 hasOlder 不影响 key');
});

test('手机与 Web 的 group() 同参同序：缺省 options 不读任何全局', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'normal-tools.json'), 'utf8'));
  // 只给 messages：system 不可见、没有 tail 块、没有分页标志。
  const blocks = group(fixture.messages.map(toEntry));
  assert.deepStrictEqual(
    blocks.map((block) => block.kind),
    ['message', 'run', 'message'],
  );
});
