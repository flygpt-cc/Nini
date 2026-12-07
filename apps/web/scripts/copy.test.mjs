#!/usr/bin/env node
/**
 * Copy affordances (no browser, no bundler) — the cross-surface semantics.
 *
 *   node apps/web/scripts/copy.test.mjs
 *
 * 用户需求（2026-12-07）：「对话消息内容要支持快速复制和自选复制。各端要一致」。
 * Web 侧把三件事钉死：
 *
 *   1. `copyText` 先走 `navigator.clipboard.writeText`；它 reject（局域网 http
 *      不是安全上下文）时回退 `textarea + document.execCommand('copy')`；两条都
 *      失败才返回 `false`（绝不静默成功）。
 *   2. `charCount` 按码点计数（`你好` = 2，`👍` = 1），不按字节、不按 UTF-16 长度。
 *   3. 消息块复制的是该消息 **raw `text` part**（markdown 源文本），不含角色、
 *      时间、usage 芯片、steer 芯片或工具摘要行；没有正文的块返回 `null`，不渲染
 *      按钮。代码块复制 `<pre><code>` 的文本，不含 `language-*` 类名。
 *
 * 成功/失败 toast 文案也在这里断言：成功带字数，失败一定说「复制失败」。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');

const build = await compileForNode(
  [path.join(srcDir, 'lib/clipboard.ts'), path.join(srcDir, 'lib/copySource.ts')],
  'nini-copy-',
);
const { copyText, copyToast, copyWithFeedback, charCount } = await build.load('lib/clipboard.js');
const { codeCopyText, errorCopyText, messageCopyAction, messageCopyText } =
  await build.load('lib/copySource.js');
const i18n = await build.load('lib/i18n.js');

test.after(() => build.cleanup());

/* --------------------------------------------------------------- helpers */

const GLOBALS = ['navigator', 'document'];

/**
 * Install a throwaway `navigator` / `document`.
 *
 * `clipboard: 'ok' | 'reject' | 'absent'` picks the first rung of the ladder;
 * `exec: boolean | 'throw'` the fallback's outcome. `calls` records which rung
 * actually ran, so "prefers the async API" is asserted, not assumed.
 */
function installEnv({ clipboard = 'ok', exec = true } = {}) {
  const saved = new Map(
    GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const calls = { writeText: 0, execCommand: 0 };
  const textareas = [];

  const writeText =
    clipboard === 'ok'
      ? async () => {
          calls.writeText += 1;
        }
      : async () => {
          calls.writeText += 1;
          throw new Error('NotAllowedError: clipboard is only available in secure contexts');
        };

  const navigatorStub = clipboard === 'absent' ? {} : { clipboard: { writeText } };

  const documentStub = {
    body: { appendChild() {}, removeChild() {} },
    execCommand(command) {
      calls.execCommand += 1;
      assert.equal(command, 'copy');
      if (exec === 'throw') throw new Error('execCommand is not supported');
      return exec;
    },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      const area = {
        value: '',
        style: {},
        removed: false,
        attributes: {},
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
        focus() {},
        select() {},
        setSelectionRange() {},
        remove() {
          this.removed = true;
        },
      };
      textareas.push(area);
      return area;
    },
  };

  const define = (key, value) =>
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  define('navigator', navigatorStub);
  define('document', documentStub);

  return {
    calls,
    textareas,
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    },
  };
}

/** A wire `text` part (what `parse.ts` keeps verbatim). */
function textPart(id, text) {
  return { id, message_id: 'msg_1', type: 'text', text };
}

/* ------------------------------------------------------------ 1. ladder */

test('copyText prefers navigator.clipboard, falls back to execCommand, else false', async () => {
  // 1a. Secure context: the async API wins, the legacy path is never touched.
  {
    const env = installEnv({ clipboard: 'ok' });
    try {
      assert.equal(await copyText('hello'), true);
      assert.equal(env.calls.writeText, 1);
      assert.equal(env.calls.execCommand, 0);
    } finally {
      env.restore();
    }
  }

  // 1b. writeText rejects (LAN http): the textarea + execCommand ladder must run
  // — and must actually put the text in the clipboard, not copy an empty box.
  {
    const env = installEnv({ clipboard: 'reject', exec: true });
    try {
      assert.equal(await copyText('你好'), true);
      assert.equal(env.calls.writeText, 1);
      assert.equal(env.calls.execCommand, 1);
      assert.equal(env.textareas.length, 1);
      assert.equal(env.textareas[0].value, '你好');
      assert.equal(env.textareas[0].removed, true, 'the scratch textarea must be cleaned up');
    } finally {
      env.restore();
    }
  }

  // 1c. No clipboard API at all + execCommand returns false → honest failure.
  {
    const env = installEnv({ clipboard: 'absent', exec: false });
    try {
      assert.equal(await copyText('nope'), false);
      assert.equal(env.calls.execCommand, 1);
    } finally {
      env.restore();
    }
  }

  // 1d. execCommand throws (older/headless engines) → still `false`, never a reject.
  {
    const env = installEnv({ clipboard: 'absent', exec: 'throw' });
    try {
      assert.equal(await copyText('nope'), false);
    } finally {
      env.restore();
    }
  }

  // 1e. Empty text is a no-op, not a bogus success.
  assert.equal(await copyText(''), false);
});

/* --------------------------------------------------------- 2. charCount */

test('charCount counts code points (CJK / emoji), not bytes or UTF-16 units', () => {
  assert.equal(charCount('你好'), 2);
  assert.equal(charCount('👍'), 1);
  assert.equal(charCount('a👍b'), 3);
  assert.equal(charCount(''), 0);
  // The two things we are explicitly *not* counting:
  assert.equal(Buffer.byteLength('你好', 'utf8'), 6, 'bytes would say 6');
  assert.equal('👍'.length, 2, 'UTF-16 units would say 2');
});

/* ------------------------------------------------- 3. message body copy */

test('a message copies its raw markdown text, never the chips or timestamps', () => {
  const source = [
    '## 结论',
    '',
    'lint 慢在 **eslint-plugin-import** 的解析上。',
    '',
    '```ts',
    'const graph = buildImportGraph(files);',
    '```',
  ].join('\n');
  const parts = [
    textPart('part_1', source),
    { id: 'part_2', message_id: 'msg_1', type: 'reasoning', text: '内部推理不该被复制' },
    {
      id: 'part_3',
      message_id: 'msg_1',
      type: 'tool',
      tool: 'shell',
      state: { status: 'done' },
    },
  ];

  const copied = messageCopyAction(parts);
  assert.equal(copied, source);
  assert.equal(copied, messageCopyText(parts));
  // Raw markdown survives (a DOM `innerText` read would drop these):
  assert.match(copied, /^## 结论/m);
  assert.match(copied, /\*\*eslint-plugin-import\*\*/);
  assert.match(copied, /```ts/);
  // None of the surroundings are part of the message body:
  for (const noise of ['Nini', '2 分钟前', '2 341 tokens', '⚙', '已按本轮授权', '复制']) {
    assert.ok(!copied.includes(noise), `copied text must not contain ${noise}`);
  }

  // Leading/trailing blanks are cut; multiple text parts join with a blank line.
  const two = [textPart('a', '  第一段  '), textPart('b', '第二段\n')];
  assert.equal(messageCopyText(two), '第一段  \n\n第二段');
});

/* ---------------------------------------------------- 4. code block copy */

test('a code block copies the code itself, without the language label', () => {
  // `react-markdown` renders `<pre><code className="language-ts">…</code></pre>`;
  // `pre` receives the `code` element as `children`.
  const children = [
    {
      type: 'code',
      props: { className: 'language-ts', children: 'const answer = 42;\nreturn answer;' },
    },
  ];
  const copied = codeCopyText(children);
  assert.equal(copied, 'const answer = 42;\nreturn answer;');
  assert.ok(!copied.includes('language-ts'));
  assert.ok(!copied.includes('className'));

  // Nested arrays / numbers / strings all count as content.
  assert.equal(codeCopyText(['line ', 1, ['\nline 2']]), 'line 1\nline 2');
  // An empty / non-text block has nothing to copy (no button).
  assert.equal(codeCopyText([]), null);
  assert.equal(codeCopyText(null), null);
});

/* ------------------------------------------- 5. no body → no copy button */

test('a block with no body has no copy action, so no button renders', () => {
  const toolOnly = [
    { id: 't', message_id: 'm', type: 'tool', tool: 'grep', state: { status: 'done' } },
  ];
  const reasoningOnly = [
    { id: 'r', message_id: 'm', type: 'reasoning', text: '只有思考，没有正文' },
  ];
  const emptyText = [textPart('e', '   \n  ')];

  assert.equal(messageCopyAction(toolOnly), null);
  assert.equal(messageCopyAction(reasoningOnly), null);
  assert.equal(messageCopyAction(emptyText), null);
  assert.equal(messageCopyAction([]), null);
  assert.equal(messageCopyAction(null), null);

  // The error block has its own nullable payload (null when it is not an error).
  assert.equal(errorCopyText(undefined), null);
  assert.equal(errorCopyText({}), null);

  // And the row itself must gate on it — a `null` payload never reaches the
  // button (source guard, the same style as the other component tests).
  const chatView = readFileSync(path.join(srcDir, 'components', 'ChatView.tsx'), 'utf8');
  assert.match(chatView, /\{copyText && <CopyButton text=\{copyText\}/);
});

/* ------------------------------------------------- 6/7. toast feedback */

test('a successful copy toasts the character count in both languages', () => {
  try {
    i18n.setLang('zh');
    assert.deepEqual(copyToast(true, '你好世界'), { kind: 'success', text: '已复制 · 4 字' });
    assert.match(copyToast(true, '你好世界').text, /4/);

    i18n.setLang('en');
    assert.deepEqual(copyToast(true, '你好世界'), { kind: 'success', text: 'Copied · 4 chars' });
    assert.match(copyToast(true, '你好世界').text, /4/);
  } finally {
    i18n.setLang('zh');
  }
});

/* --------------------------------------------- 8. hover vs touch reveal */

test('copy stays hover-revealed on desktop, resident on touch, and the body stays selectable', () => {
  const css = readFileSync(path.join(srcDir, 'index.css'), 'utf8');

  // Desktop: hidden until hover / keyboard focus.
  assert.match(css, /\.msg-copy \{[^}]*opacity: 0;/);
  assert.match(css, /\.msg:hover \.msg-copy/);
  assert.match(css, /\.msg:focus-within \.msg-copy/);

  // Touch (no hover): always visible, or the action is invisible forever.
  const msgNoneAt = css.search(/@media \(hover: none\) \{\s*\.msg-copy/);
  assert.ok(msgNoneAt >= 0, 'missing @media (hover: none) block for the message copy');
  assert.match(css.slice(msgNoneAt, msgNoneAt + 80), /\.msg-copy \{[^}]*opacity: 1;/);
  const codeAt = css.indexOf('.code-copy {');
  const codeNoneAt = css.indexOf('@media (hover: none)', codeAt);
  assert.ok(codeNoneAt > codeAt, 'missing @media (hover: none) block for the code copy');
  assert.match(css.slice(codeNoneAt, codeNoneAt + 80), /\.code-copy \{[^}]*opacity: 1;/);

  // Code blocks own button, pinned outside the scrolling <pre>.
  assert.match(css, /\.code-block \{[^}]*position: relative;/);
  assert.match(css, /\.code-copy \{[^}]*position: absolute;/);

  // 自选复制: the decorative marks keep their `user-select: none`, but no rule
  // for the readable body / markdown / code may lock selection.
  assert.match(css, /\.checkpoint-mark \{[^}]*user-select: none;/);
  assert.match(css, /\.evicted-mark \{[^}]*user-select: none;/);
  for (const selector of ['.msg-body', '.msg-head', '.md', '.md pre', '.md code']) {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = new RegExp(`${escaped} \\{([^}]*)\\}`).exec(css);
    if (rule) assert.ok(!rule[1].includes('user-select: none'), `${selector} must stay selectable`);
  }
});

test('a failed copy says 「复制失败」 instead of failing silently', async () => {
  try {
    i18n.setLang('zh');
    assert.equal(copyToast(false, 'x').kind, 'error');
    assert.match(copyToast(false, 'x').text, /复制失败/);
    assert.notEqual(copyToast(false, 'x').text, 'chat.copy.failed');

    i18n.setLang('en');
    assert.match(copyToast(false, 'x').text, /Copy failed/);

    // End to end through the ladder: both channels fail → an error toast whose
    // text is the readable 「复制失败」, never an empty success.
    i18n.setLang('zh');
    const env = installEnv({ clipboard: 'reject', exec: false });
    try {
      const toast = await copyWithFeedback('无法复制');
      assert.equal(toast.kind, 'error');
      assert.match(toast.text, /复制失败/);
    } finally {
      env.restore();
    }
  } finally {
    i18n.setLang('zh');
  }
});
