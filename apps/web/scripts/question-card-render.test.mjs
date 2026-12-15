#!/usr/bin/env node
/**
 * 决策卡（`question`）—— 渲染层回归（react-dom/server，无浏览器）。
 *
 *   node apps/web/scripts/question-card-render.test.mjs
 *
 * `question.test.mjs` 钉语义，这里钉**用户看到的那张卡**：
 *
 *   1. 内联卡片（不是模态）：`.question-card` 在，`.modal-backdrop` 不在；
 *   2. 每题的选项都带数字键提示，header 是小标题；
 *   3. 多题请求有「提交全部」；单题单选**没有**确认按钮（点击即提交）；
 *   4. 队头位置显示 `第 1/2 个问题`；
 *   5. 已答只读：选中项打勾 + 「已回答」；别人答的是「已在其它设备回答（CLI）」；
 *      超时是「已过期」，未答的题写「未回答」；
 *   6. 「自己输入」的手打答案是答案的一项（只读态里也画出来）；
 *   7. 提交中禁用选项并显示「提交中…」；失败显示可读文案 + 重试按钮；
 *   8. 「N 个问题待回答」重开入口：计数与文案（单条也显示）。
 *
 * 组件被编译成 CommonJS 放进临时目录，再把工作区的 `node_modules` 软链进去
 * （`react` / `clsx`），与 `tool-card-render.test.mjs` 同一个套路。
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-question-render-'));
writeFileSync(path.join(outDir, 'package.json'), '{"type":"commonjs"}\n');

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/components/QuestionCard.tsx'),
    path.join(webDir, 'src/components/QuestionReopen.tsx'),
    path.join(webDir, 'src/lib/question.ts'),
    path.join(webDir, 'src/lib/parse.ts'),
    path.join(webDir, 'src/lib/i18n.ts'),
    path.join(webDir, 'src/lib/useLang.ts'),
    '--outDir',
    outDir,
    '--jsx',
    'react-jsx',
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--esModuleInterop',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { cwd: webDir, stdio: ['ignore', 'ignore', 'inherit'] },
);
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

const { QuestionCard } = await import(
  pathToFileURL(path.join(outDir, 'components/QuestionCard.js')).href
);
const { QuestionReopenEntry } = await import(
  pathToFileURL(path.join(outDir, 'components/QuestionReopen.js')).href
);
const { setLang } = await import(pathToFileURL(path.join(outDir, 'lib/i18n.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

setLang('zh');

const option = (label, description = `${label} 的说明`) => ({ label, description });

const SINGLE = {
  id: 'qst_a',
  session: 'ses_1',
  tool_call_id: 'call_1',
  created_at: '2026-12-13T00:00:00.000Z',
  expires_at: null,
  questions: [
    {
      question: '路由分发改成哪种写法？',
      header: '实现方式',
      options: [option('表驱动'), option('模块自注册'), option('保持现状')],
      multiple: false,
    },
  ],
};

const MULTI = {
  id: 'qst_b',
  session: 'ses_1',
  tool_call_id: 'call_2',
  created_at: '2026-12-13T00:01:00.000Z',
  expires_at: null,
  questions: [
    {
      question: '要动哪些目录？',
      header: '范围',
      options: [option('src'), option('scripts')],
      multiple: true,
    },
    {
      question: '什么时候提交？',
      header: '时机',
      options: [option('今天'), option('明天')],
      multiple: false,
    },
  ],
};

function render(props) {
  return renderToStaticMarkup(
    createElement(QuestionCard, {
      position: null,
      onSubmit: () => {},
      ...props,
    }),
  );
}

const entry = (request, extra = {}) => ({ request, ...extra });

/* ------------------------------------------------------------------ 1. card */

test('the pending card is inline: no dialog, no backdrop, one section', () => {
  const html = render({ entry: entry(SINGLE), position: { index: 1, total: 2 } });
  assert.match(html, /^<section class="question-card"/, 'the card is a section in the transcript');
  assert.doesNotMatch(html, /modal-backdrop/);
  assert.doesNotMatch(html, /aria-modal="true"/);
  assert.match(html, /data-question-state="pending"/);
  assert.match(html, /路由分发改成哪种写法？/);
  assert.match(html, /实现方式/, 'the header is the small tag');
  // 每个选项都带 1/2/3 的键位提示。
  for (const hint of ['1', '2', '3']) {
    assert.match(html, new RegExp(`class="question-key"[^>]*>${hint}<`));
  }
  assert.match(html, /第 1\/2 个问题/, 'the queue counter is visible when several are pending');
});

test('single-choice has no confirm button; multi-question asks to submit all', () => {
  const single = render({ entry: entry(SINGLE) });
  assert.doesNotMatch(single, /question-submit/, 'clicking an option submits — no confirm step');
  assert.doesNotMatch(single, /提交全部/);

  const multi = render({ entry: entry(MULTI) });
  assert.match(multi, /class="btn primary question-submit"/);
  assert.match(multi, /提交全部/);
  assert.match(multi, /可多选/, 'the multi-select question says it takes several');
  assert.match(multi, /data-question-index="0"[\s\S]*data-question-index="1"/, '纵向逐题');
});

test('each question offers 「自己输入」', () => {
  const html = render({ entry: entry(SINGLE) });
  assert.match(html, /class="question-own"/);
  assert.match(html, /自己输入/);
});

test('submitting disables the options and says 「提交中…」', () => {
  const html = render({ entry: entry(SINGLE, { submitting: true }) });
  assert.match(html, /data-question-submitting="1"/);
  assert.match(html, /提交中…/);
  assert.match(html, /<button[^>]*class="question-option[^"]*"[^>]*disabled/);
});

test('a failed submit shows readable copy plus a retry button', () => {
  const unknown = render({
    entry: entry(SINGLE, {
      error: { kind: 'unknown', code: 'unknown_question', message: 'unknown question' },
    }),
  });
  assert.match(unknown, /role="alert"/);
  assert.match(unknown, /这个问题已经不在等待了/);
  assert.match(unknown, /class="btn question-retry"/);
  assert.match(unknown, /重试/);

  const network = render({
    entry: entry(SINGLE, {
      error: { kind: 'network', code: '', message: 'Failed to fetch' },
    }),
  });
  assert.match(network, /连不上服务/);
  assert.match(network, /Failed to fetch/, 'the raw cause stays visible');
  assert.match(network, /选择已保留/, 'the copy promises the choices are kept');
});

/* ------------------------------------------------------------- 2. read-only */

test('answered by this console: chosen row is ticked, status says 已回答', () => {
  const html = render({
    entry: entry(SINGLE, {
      resolution: { answers: [['模块自注册']], by: 'web', status: 'resolved' },
    }),
  });
  assert.match(html, /data-question-state="resolved"/);
  assert.match(html, /data-chosen="1"[^>]*>[\s\S]*?模块自注册/);
  assert.match(html, /已回答/);
  assert.doesNotMatch(html, /question-submit/);
  assert.doesNotMatch(html, /question-own-input/);
});

test('answered on another device names who answered', () => {
  const html = render({
    entry: entry(SINGLE, {
      resolution: { answers: [['表驱动']], by: 'cli', status: 'resolved' },
    }),
  });
  assert.match(html, /已在其它设备回答（CLI）/);
  assert.match(html, /data-chosen="1"/);
});

test('expired cards read 「已过期」 and unanswered questions say so', () => {
  const expired = render({
    entry: entry(SINGLE, {
      resolution: { answers: [[]], by: 'system', status: 'expired', reason: 'timeout' },
    }),
  });
  assert.match(expired, /已过期/);
  assert.match(expired, /自动跳过/, 'the timeout reason is spelled out');
  assert.match(expired, /未回答/);
  assert.match(expired, /is-unanswered/);
});

test('the typed answer is rendered as one of the answers', () => {
  const html = render({
    entry: entry(SINGLE, {
      resolution: {
        answers: [['表驱动', '用一张表，key 是 method+path']],
        by: 'web',
        status: 'resolved',
      },
    }),
  });
  assert.match(html, /用一张表，key 是 method\+path/);
  assert.match(html, /is-own/);
  assert.match(html, /自己输入/);
});

/* ----------------------------------------------------------- 3. reopen entry */

test('the reopen entry shows the pending count (a single one included)', () => {
  const one = renderToStaticMarkup(
    createElement(QuestionReopenEntry, { count: 1, onExpand: () => {} }),
  );
  assert.match(one, /class="question-reopen"/);
  assert.match(one, /data-question-reopen="1"/);
  assert.match(one, /1 个问题待回答/);

  const two = renderToStaticMarkup(
    createElement(QuestionReopenEntry, { count: 2, onExpand: () => {} }),
  );
  assert.match(two, /2 个问题待回答/);
});

test('the reopen entry speaks English when the console is English', () => {
  setLang('en');
  try {
    const html = renderToStaticMarkup(
      createElement(QuestionReopenEntry, { count: 2, onExpand: () => {} }),
    );
    assert.match(html, /2 question\(s\) waiting/);
  } finally {
    setLang('zh');
  }
});
