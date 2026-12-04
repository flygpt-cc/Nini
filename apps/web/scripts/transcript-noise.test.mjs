#!/usr/bin/env node
/**
 * Transcript noise (no browser, no bundler).
 *
 *   node apps/web/scripts/transcript-noise.test.mjs
 *
 * 用户反馈（2026-12-04）：「会话页面里充斥很多无效信息」。真实库（`~/.nini/nini.db`）
 * 里 105,380 条 assistant 消息有 91,830 条（87%）只有 `reasoning` + `tool`，旧视图
 * 却给每条都画消息头（`Nini · 2 分钟前 · 812 tokens`）和一张工具卡。
 *
 * `src/lib/transcript.ts` is pure (type-only imports), so `compileForNode` emits
 * it and node imports the result. Pinned:
 *
 *   1. 连续 3 条 tool-only → 1 个工具段，计数 3、失败数正确、耗时为跨度；
 *   2. tool-only 与有正文混排 → 只有 tool-only 进段，正文消息各自成行；
 *   3. 空 text part / 空白 reasoning 既不渲染，也不会让消息「变成有正文」；
 *   4. system 默认隐藏（开关默认 false），打开后才出现；
 *   5. 消息头只属于有正文的消息 —— 工具段没有 `msg-head`，只有 MessageRow 有；
 *   6. 流式中的 assistant 保留自己的行（光标/「思考中」不能被折掉）。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');

const build = await compileForNode(
  [path.join(webDir, 'src/lib/transcript.ts')],
  'nini-transcript-noise-',
);
const {
  SHOW_SYSTEM_KEY,
  compactTokens,
  formatToolDuration,
  groupTranscript,
  hasBodyText,
  isRenderablePart,
  parseSummaryKey,
  readShowSystem,
  summarizeRun,
  summaryKey,
  writeShowSystem,
} = await build.load('transcript.js');

test.after(() => build.cleanup());

/* ------------------------------------------------------------------ helpers */

let partSeq = 0;
const nextPartId = () => `prt_${(partSeq += 1)}`;

const text = (value) => {
  const id = nextPartId();
  return { id, message_id: 'unset', type: 'text', text: value };
};
const reasoning = (value) => {
  const id = nextPartId();
  return { id, message_id: 'unset', type: 'reasoning', text: value };
};
const tool = (status = 'done', name = 'shell') => {
  const id = nextPartId();
  return { id, message_id: 'unset', type: 'tool', tool: name, state: { status } };
};

/** Bind the parts to their message, the way the store does. */
function message(id, role, parts, extra = {}) {
  return {
    id,
    role,
    created_at: '2026-12-04T10:00:00.000Z',
    parts: parts.map((part) => ({ ...part, message_id: id })),
    ...extra,
  };
}

const at = (seconds) => new Date(Date.UTC(2026, 11, 4, 10, 0, seconds)).toISOString();

/* ------------------------------------------------------- 1. tool-only run */

test('连续 3 条 tool-only → 1 个工具段，计数 3、失败 1、耗时是首末跨度', () => {
  const messages = [
    message('m1', 'user', [text('跑一下测试')]),
    message('m2', 'assistant', [reasoning('先看一眼'), tool('done'), tool('error')], {
      created_at: at(0),
    }),
    message('m3', 'assistant', [tool('done')], { created_at: at(20) }),
    message('m4', 'assistant', [reasoning('再跑一次'), tool('running')], {
      created_at: at(41),
    }),
  ];

  const blocks = groupTranscript(messages, { showSystem: false });
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['message', 'run'],
    '用户行 + 一个工具段',
  );

  const run = blocks[1];
  assert.equal(run.kind, 'run');
  assert.deepEqual(run.ids, ['m2', 'm3', 'm4'], '三条消息按原顺序进同一个段');
  assert.equal(run.partIds.length, 6, '段的 part 顺序保留（含 reasoning）');
  assert.equal(run.durationMs, 41_000, '首末消息时间差');
  assert.equal(formatToolDuration(run.durationMs), '41s');

  const summary = summarizeRun(
    run.partIds.map((id) => messages.flatMap((m) => m.parts).find((p) => p.id === id)),
  );
  assert.deepEqual(summary, { calls: 4, failed: 1 });
  assert.equal(summaryKey(summary), '4:1');
  assert.deepEqual(parseSummaryKey('4:1'), { calls: 4, failed: 1 });
});

test('单条 tool-only 也成段，但没有跨度就不显示耗时', () => {
  const blocks = groupTranscript([message('m1', 'assistant', [tool()])]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, 'run');
  assert.equal(blocks[0].durationMs, null);
  assert.equal(formatToolDuration(blocks[0].durationMs), '');
});

/* --------------------------------------------- 2. mixed tool-only + prose */

test('tool-only 与有正文混排：只有 tool-only 进段，正文各自成行', () => {
  const messages = [
    message('u1', 'user', [text('重构路由')]),
    message('a1', 'assistant', [reasoning('看看现状'), tool('done')]),
    message('a2', 'assistant', [text('先看一下现有实现。')]),
    message('a3', 'assistant', [tool('done'), tool('error')]),
    message('a4', 'assistant', [text('改完了。')]),
  ];

  const blocks = groupTranscript(messages);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['message', 'run', 'message', 'run', 'message'],
  );
  assert.deepEqual(blocks[1].ids, ['a1'], '正文消息把段隔开');
  assert.deepEqual(blocks[3].ids, ['a3']);
  assert.deepEqual(blocks[0].id, 'u1');
  assert.deepEqual(blocks[2].id, 'a2');
  assert.deepEqual(blocks[4].id, 'a4');
});

test('流式中的 assistant 不被折进工具段（光标和「思考中」要看得见）', () => {
  const messages = [
    message('a1', 'assistant', [tool('running')]),
    message('a2', 'assistant', [], { status: 'streaming' }),
  ];
  const blocks = groupTranscript(messages);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ['run', 'message'],
  );
});

/* ------------------------------------------------------- 3. empty parts */

test('空 text part 被跳过', () => {
  assert.equal(isRenderablePart(text('')), false);
  assert.equal(isRenderablePart(text('   \n ')), false);
  assert.equal(isRenderablePart(reasoning('')), false);
  assert.equal(isRenderablePart(tool('done')), true);

  // 只有空 part 的消息一行都不占（旧视图会留下一个空消息头）。
  assert.deepEqual(groupTranscript([message('a1', 'assistant', [text('')])]), []);

  // 空 text 不会让消息「变成有正文」：只有工具的邻居仍然和它同段。
  const messages = [
    message('a1', 'assistant', [tool('done')]),
    message('a2', 'assistant', [text('  '), tool('done')]),
  ];
  const blocks = groupTranscript(messages);
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0].ids, ['a1', 'a2'], '空 text 非正文，段不断开');
  assert.equal(hasBodyText(messages[1].parts), false);
});

/* ------------------------------------------------ 4. system hidden by default */

test('system 开关默认 false，system 消息默认不渲染', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  // 没有 localStorage（node）→ 默认关。
  delete globalThis.localStorage;
  assert.equal(readShowSystem(), false);

  // 写/读走同一个 key；`0`/缺省都算关。
  const memory = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => (memory.has(key) ? memory.get(key) : null),
      setItem: (key, value) => memory.set(key, String(value)),
      removeItem: (key) => memory.delete(key),
    },
  });
  assert.equal(SHOW_SYSTEM_KEY, 'nini.web.showSystem');
  assert.equal(readShowSystem(), false);
  writeShowSystem(true);
  assert.equal(memory.get('nini.web.showSystem'), '1');
  assert.equal(readShowSystem(), true);
  writeShowSystem(false);
  assert.equal(memory.has('nini.web.showSystem'), false);
  assert.equal(readShowSystem(), false);

  if (saved) Object.defineProperty(globalThis, 'localStorage', saved);
  else delete globalThis.localStorage;

  const messages = [
    message('u1', 'user', [text('继续')]),
    message('s1', 'system', [text('New skills are available: ai-daily-digest')]),
    message('a1', 'assistant', [text('好的。')]),
  ];
  assert.deepEqual(
    groupTranscript(messages).map((block) => block.kind),
    ['message', 'message'],
    '默认视图里没有 system 行',
  );
  assert.deepEqual(
    groupTranscript(messages, { showSystem: true }).map((block) => block.kind),
    ['message', 'system', 'message'],
  );

  // 隐藏的 system 不切断工具段（它不在页面上）。
  const loop = [
    message('a1', 'assistant', [tool('done')]),
    message('s1', 'system', [text('date bump')]),
    message('a2', 'assistant', [tool('done')]),
  ];
  assert.deepEqual(groupTranscript(loop)[0].ids, ['a1', 'a2']);
});

/* -------------------------------------------------- 5. header placement */

test('消息头只出现在有正文的消息上（工具段不渲染 msg-head）', () => {
  const chatView = readFileSync(path.join(SRC, 'components/ChatView.tsx'), 'utf8');
  const heads = chatView.match(/className="msg-head"/g) ?? [];
  assert.equal(heads.length, 1, 'msg-head 只在 MessageRow 里出现一次');
  assert.match(chatView, /data-tool-run=\{calls\}/);
  assert.match(chatView, /data-testid="chat-system-toggle"/);
  // 工具段的按钮只带计数/失败/耗时，不带角色与时间。
  assert.doesNotMatch(chatView, /tool-run-[\w-]*role/);
});

test('折叠段里的每张卡保留自己的时间（段头只给总跨度）', () => {
  const chatView = readFileSync(path.join(SRC, 'components/ChatView.tsx'), 'utf8');
  const toolCard = readFileSync(path.join(SRC, 'components/ToolCard.tsx'), 'utf8');
  // 段内 part 走 RunPart，把所属消息的时间交给卡片…
  assert.match(chatView, /const RunPart = memo/);
  assert.match(chatView, /<ToolCard part=\{part\} time=\{time\} \/>/);
  // …卡片用它渲染 `HH:MM`（hover 是相对时间）。
  assert.match(toolCard, /className="tool-time"/);
});

/* ------------------------------------------------- 6. copy helpers */

test('耗时与 token 的文案：拿不到就不显示', () => {
  assert.equal(formatToolDuration(null), '');
  assert.equal(formatToolDuration(0), '');
  assert.equal(formatToolDuration(Number.NaN), '');
  assert.equal(formatToolDuration(820), '820ms');
  assert.equal(formatToolDuration(3_400), '3.4s');
  assert.equal(formatToolDuration(41_000), '41s');
  assert.equal(formatToolDuration(125_000), '2m 05s');
  assert.equal(formatToolDuration(3_720_000), '1h 02m');

  assert.equal(compactTokens(0), '');
  assert.equal(compactTokens(undefined), '');
  assert.equal(compactTokens(812), '812');
  assert.equal(compactTokens(1_200), '1.2k');
  assert.equal(compactTokens(12_000), '12k');
  assert.equal(compactTokens(1_200_000), '1.2M');
});

/* ------------------------------------------- 7. zero-usage token label */

test('零用量的消息不渲染 token 标签（`0 → 0 tokens` 是噪音）', () => {
  const chatView = readFileSync(path.join(SRC, 'components/ChatView.tsx'), 'utf8');

  // 用户截图（2026-12-04）：回合头部写着 `0 → 0 tokens`。引擎的收尾行
  // （checkpoint / empty / tool-only notice）落库时 usage 可能是全零，旧守卫
  // `output_tokens !== undefined` 照样渲染，于是屏幕上多了一行假数据。
  // 新守卫按 input+output 的和判断：没有用量就没有标签。
  assert.ok(
    chatView.includes(
      'const usageTotal = (message.usage?.input_tokens ?? 0) + (message.usage?.output_tokens ?? 0);',
    ),
    'msg-head 的 token 标签必须按 input+output 的和做守卫',
  );
  assert.ok(chatView.includes('{usageTotal > 0 && ('), 'usageTotal 为 0 时不渲染');
  assert.ok(
    !chatView.includes('message.usage?.output_tokens !== undefined'),
    '旧守卫会把全零 usage 渲染成 0 → 0 tokens',
  );
  // 标签本体仍打印 input → output，并有 reasoning 的括号（口径不变）。
  assert.ok(chatView.includes('{message.usage?.input_tokens ?? 0} → {message.usage?.output_tokens}'));
});
