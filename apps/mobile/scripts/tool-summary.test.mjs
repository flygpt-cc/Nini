#!/usr/bin/env node
/**
 * 工具卡摘要（手机侧）—— 与 Web 同一语义，且参数能从 `tool.input` 回收。
 *
 *   node apps/mobile/scripts/tool-summary.test.mjs
 *
 * 背景：`apps/web` 在 commit `a46990b1`（「a tool card shows what the call did,
 * not a JSON blob」）修了两件事，手机当时逐字复制了**修复前**的实现：
 *
 *   1. 摘要遇到不认识的参数形状就 `JSON.stringify`，于是 `subagent` / `question` /
 *      `execute` / `skill` / MCP 调用的标题是 `{"agent":"fullstack-dev",…`；
 *   2. 手机没有 parse 层（store 直接存 wire part），参数只在 `tool.input` 的行
 *      「有名字、没摘要、展开为空」。
 *
 * 这里锁三件事：
 *
 *   A. `src/lib/tool-summary.ts` 的输出与 Web **逐字符串相同**。期望值不是从本实现
 *      复制来的，而是用 Web 的 `format.ts#toolArgSummary` / `parse.ts#parsePart`
 *      在 commit `a46990b1` 上对同一组输入实测得到的（见每条用例上方的 want）。
 *   B. 真实 fixture（`packages/nini-protocol/fixtures/transcript/*.json`）里的每个
 *      tool part 都读得出 Web 实测的那一行。
 *   C. 任何摘要都不含 `{`——JSON 回退一旦回来就红。
 *
 * 纯函数，零依赖：直接 import `.ts`（node 类型擦除），不经 bundler、不要 RN 渲染器。
 * 组件层只做静态断言（它把摘要与入参区都接到同一个解析结果上）。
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

const { toolArgSummary, toolInputFrom, toolInputOf } = await import(
  pathToFileURL(path.join(appRoot, 'src/lib/tool-summary.ts')).href
);

/* --------------------------------------------------------------- helpers */

/** `state.input` 缺失、参数只在 `tool.input` 的 wire part（历史导入的形状）。 */
function toolOnlyPart(name, input) {
  return {
    id: 'p_tool_only',
    message_id: 'm1',
    type: 'tool',
    tool: { name, input },
    state: { status: 'completed', output: 'ok' },
  };
}

/** Web 实测值，来源见文件头。任何一条变化都必须先在 Web 侧确认同语义。 */
const SHAPES = [
  {
    shape: 'subagent',
    input: { agent: 'fullstack-dev', description: 'T348 报告页', prompt: '做一个报告页' },
    want: 'T348 报告页',
  },
  {
    shape: 'question',
    input: { questions: [{ question: '要不要继续？', header: '继续' }] },
    want: '要不要继续？',
  },
  {
    shape: 'execute',
    input: { code: 'const a=1;\nconst b=2;' },
    want: 'const a=1; const b=2;',
  },
  { shape: 'skill', input: { id: 'task-management' }, want: 'task-management' },
  { shape: 'mcp', input: { owner: 'jerry', repo: 'nini' }, want: 'owner: jerry · repo: nini' },
];

/* ------------------------------------------- A. Web 同一语义（形状对拍） */

test('each real argument shape reads as Web does — one line, never JSON', () => {
  for (const { shape, input, want } of SHAPES) {
    const summary = toolArgSummary(toolInputOf({ state: { input } }));
    assert.equal(summary, want, `${shape} 摘要必须与 Web 一致`);
    assert.ok(!summary.includes('{'), `${shape} 摘要不许是 JSON`);
    assert.ok(!summary.includes('\n'), `${shape} 摘要必须是一行`);
  }
});

test("the key table keeps Web's order: command before description", () => {
  // `bash` carries both; the command is what the user scans for.
  assert.equal(toolArgSummary({ description: '跑测试', command: 'pnpm test' }), 'pnpm test');
  // A delegated job has no command — its description is the line.
  assert.equal(toolArgSummary({ description: 'T348 报告页', prompt: '…' }), 'T348 报告页');
  // `question` is reached through `questions` → first question.
  assert.equal(toolArgSummary({ questions: [{ question: '继续吗？' }, { question: '第二个' }] }), '继续吗？');
});

test('only the top level may fall back to `k: v · k: v`', () => {
  assert.equal(toolArgSummary({ owner: 'jerry', repo: 'nini' }), 'owner: jerry · repo: nini');
  // A nested unknown object cannot smuggle a blob back into the header.
  assert.equal(toolArgSummary({ args: { command: 'ls -la' } }), '');
});

test('the summary is still one truncated line of ≤ 80 characters', () => {
  const command =
    'pnpm --filter @nini/web exec vitest run --reporter=verbose --coverage --runInBand apps/web';
  // Web 实测（commit a46990b1）：前 79 字符 + `…`。
  assert.equal(
    toolArgSummary({ command }),
    'pnpm --filter @nini/web exec vitest run --reporter=verbose --coverage --runInBa…',
  );
  assert.equal(toolArgSummary({ command }).length, 80);
  assert.ok(toolArgSummary({ command }).endsWith('…'));
  assert.equal(toolArgSummary('a\nb\tc'), 'a b c');
});

test('empty-ish arguments render no summary at all', () => {
  for (const value of [undefined, null, {}, [], '', '   ']) {
    assert.equal(toolArgSummary(value), '', `${JSON.stringify(value)} ⇒ ''`);
  }
  assert.equal(toolArgSummary(7), '7');
  assert.equal(toolArgSummary(true), 'true');
});

/* ------------------------------------------------- B. fixture 真实 part 对拍 */

/**
 * Web 实测值（commit `a46990b1`）：对每个 fixture 的 tool part 跑
 * `parsePart(part)` → `toolArgSummary(state.input)` 得到的字符串。
 */
const FIXTURE_WANT = {
  'approved-tool:p2': 'rm -rf /tmp/nini-scratch',
  'failed-turn:p2': 'gh auth status',
  'failed-turn:p3': 'gh auth login',
  'normal-tools:p2': 'pnpm test',
  'normal-tools:p3': 'pnpm build',
  'steer-breaks-run:p2': 'pnpm test',
  'steer-breaks-run:p4': 'pnpm lint',
  'subagent-background:p2': 'pnpm dev',
};

test('every tool part in the shared transcript fixtures matches Web', () => {
  let seen = 0;
  for (const file of readdirSync(FIXTURES).filter((name) => name.endsWith('.json'))) {
    const fixture = JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8'));
    for (const message of fixture.messages ?? []) {
      for (const part of message.parts ?? []) {
        if (part.type !== 'tool') continue;
        const key = `${file.replace(/\.json$/, '')}:${part.id}`;
        assert.ok(key in FIXTURE_WANT, `fixture 新增了 tool part ${key}，先取 Web 实测值`);
        const summary = toolArgSummary(toolInputOf(part));
        assert.equal(summary, FIXTURE_WANT[key], `${key} 摘要`);
        assert.ok(!summary.includes('{'), `${key} 摘要不许是 JSON`);
        seen += 1;
      }
    }
  }
  assert.equal(seen, Object.keys(FIXTURE_WANT).length, 'fixture 覆盖面必须逐条对拍');
});

/* --------------------------------------------- C. `tool.input` 参数回收 */

test('an object-form part with only `tool.input` recovers its arguments', () => {
  // 历史导入：`tool: {name, input}` 且没有 `state.input`。旧卡片没有摘要、展开为空。
  const part = toolOnlyPart('bash', { command: 'ls -la' });
  assert.deepEqual(toolInputOf(part), { command: 'ls -la' });
  assert.equal(toolArgSummary(toolInputOf(part)), 'ls -la');
});

test('`tool.arguments` and `call.input` / `call.arguments` are read too', () => {
  assert.deepEqual(toolInputOf({ tool: { arguments: { command: 'a' } } }), { command: 'a' });
  assert.deepEqual(toolInputOf({ call: { input: { command: 'b' } } }), { command: 'b' });
  assert.deepEqual(toolInputOf({ call: { arguments: { command: 'c' } } }), { command: 'c' });
});

test("an explicit `state.input` still wins over the tool object's copy", () => {
  const part = {
    tool: { name: 'bash', input: { command: 'from-tool' } },
    state: { status: 'done', input: { command: 'from-state' } },
  };
  assert.deepEqual(toolInputOf(part), { command: 'from-state' });
});

test("a `null` state blob is 「missing」, same as Web's parsePart", () => {
  const part = { tool: { name: 'bash', input: { command: 'ls' } }, state: { input: null } };
  assert.deepEqual(toolInputOf(part), { command: 'ls' });
});

test('no arguments anywhere ⇒ undefined (the card keeps its empty body)', () => {
  for (const part of [{}, { state: {} }, { tool: 'bash', state: { status: 'done' } }]) {
    assert.equal(toolInputOf(part), undefined);
  }
  // `toolInputFrom` matches Web: primitives / null carry no argument object.
  for (const raw of [undefined, null, 'bash', { name: 'bash' }]) {
    assert.equal(toolInputFrom(raw), undefined);
  }
  assert.deepEqual(toolInputFrom({ input: { a: 1 } }), { a: 1 });
  assert.deepEqual(toolInputFrom({ arguments: { a: 2 } }), { a: 2 });
});

/* --------------------------------------------------- D. 组件接线（静态） */

test('ToolCard reads summary and body from the same recovered arguments', () => {
  const card = readFileSync(path.join(appRoot, 'src/components/ToolCard.tsx'), 'utf8');
  assert.ok(
    card.includes("from '../lib/tool-summary'"),
    'ToolCard 必须复用共享的摘要/入参解析',
  );
  assert.equal(card.includes('function argSummary'), false, '旧的本地摘要（JSON 回退）必须删掉');
  assert.ok(card.includes('toolArgSummary(args)'), '摘要读解析后的参数');
  assert.ok(card.includes('pretty(args)'), '入参区读同一个解析结果');
  // 回退语义不变：真名原样、无名才回退到既有文案。
  assert.ok(card.includes('toolName(part.tool)'), '工具名仍由 toolName 解析，原样展示');
  assert.ok(card.includes("t('tool.fallback')"), '无名时回退仍是「工具调用」');
});
