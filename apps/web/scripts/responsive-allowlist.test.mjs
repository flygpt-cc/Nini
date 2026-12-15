#!/usr/bin/env node
/**
 * T1053 — responsive 探针的白名单**守卫**（不需要浏览器）。
 *
 *   node apps/web/scripts/responsive-allowlist.test.mjs
 *
 * 背景：T1045 把探针改成「谁在横向滚就报谁」，但为了不吃掉设计如此的横滚，
 * 写了一句 `closest('pre, code, .code-block, .terminal, .terminal-panel,
 * .diff-view, textarea, .md-table')`。它自己写明：`textarea` / `.code-block` /
 * `.diff-view` / `.md-table` **只是照 class 归纳，没有断言支持** ——
 * 「谁把真 bug 容器加入白名单就能刷绿」。
 *
 * 这个文件把那句话变成三条硬约束：
 *
 *   1. **形状**：每一项必须有 `selector` / `reason` / `proof`，`proof` 必须是
 *      `PROOFS` 里登记过的 id（找不到 → 红），且不许有挂不上的孤儿证明。
 *   2. **存在**：条目里的 class 必须真的在 `src/` 里（组件渲染或 CSS 定义）。
 *      T1045 的 `.md-table` / `.diff-view` 在仓库里**一个都没有** → 死条目。
 *      死条目是**免费的刷绿开关**：哪天有人给 bug 容器加上这个 class，溢出
 *      立刻消失、还不用写一条证明。
 *   3. **反向清单**：页面/布局级容器（`.settings-page` / `.main` / `.shell` …）
 *      横向滚就是 bug 本身，任何 `reason` 都不许把它们洗白。
 *
 * 运行期的那一半（证明在真实 DOM 上必须成立才允许跳过）在
 * `e2e-responsive.mjs` 里；这里保证「证明」这件事不能被删掉或悄悄失效。
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_HORIZONTAL_SCROLLERS,
  NEVER_ALLOWLISTED,
  PROOFS,
  allowlistSelector,
  validateAllowlist,
} from './lib/responsive-allowlist.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const srcDir = path.join(webDir, 'src');
const css = readFileSync(path.join(srcDir, 'index.css'), 'utf8');
const e2e = readFileSync(path.join(here, 'e2e-responsive.mjs'), 'utf8');

/** 递归收集 `src/` 下的源码（供「这个 class 真的存在吗」用）。 */
function sourceFiles(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, acc);
    else if (/\.(tsx?|css)$/.test(name)) acc.push(full);
  }
  return acc;
}
const SOURCES = sourceFiles(srcDir);
const ALL_SOURCE = SOURCES.map((file) => readFileSync(file, 'utf8')).join('\n');

const classTokens = (selector) =>
  selector
    .split(/[\s>+~]+/)
    .filter((part) => part.includes('.'))
    .flatMap((part) =>
      part
        .split('.')
        .filter(Boolean)
        .map((token) => token.replace(/:[a-z-]+/g, '')),
    );

test('白名单形状：每项都有 reason + 一个存在的 proof', () => {
  const problems = validateAllowlist();
  assert.deepEqual(problems, [], `白名单不合法：\n${problems.join('\n')}`);
  assert.ok(ALLOWED_HORIZONTAL_SCROLLERS.length > 0);
});

test('每一项的证明都挂得上：PROOFS 有登记，e2e 里有同 id 的运行期实现', () => {
  for (const entry of ALLOWED_HORIZONTAL_SCROLLERS) {
    assert.ok(
      Object.hasOwn(PROOFS, entry.proof),
      `${entry.selector} 的 proof「${entry.proof}」没有登记在 PROOFS 里`,
    );
    // 运行期实现必须与 id 一一对应（`'id': (anc, scroller) => …`）。
    assert.match(
      e2e,
      new RegExp(`'${entry.proof}':\\s*\\(`),
      `${entry.selector} 的证明「${entry.proof}」在 e2e-responsive.mjs 里没有运行期实现`,
    );
  }
  // 反向：登记的证明也不许没人用（没挂上的证明迟早被顺手借去刷绿）。
  for (const id of Object.keys(PROOFS)) {
    assert.ok(
      ALLOWED_HORIZONTAL_SCROLLERS.some((entry) => entry.proof === id),
      `PROOFS 里的「${id}」没有挂到任何条目上`,
    );
  }
});

test('白名单 selector 只有一份真值：脚本里不许再手写一句 closest(...)', () => {
  assert.match(e2e, /from '\.\/lib\/responsive-allowlist\.mjs'/);
  assert.match(e2e, /ALLOWED_HORIZONTAL_SCROLLERS/, 'e2e 必须从数据里取白名单');
  assert.doesNotMatch(
    e2e,
    /const\s+INTENTIONAL\s*=/,
    "T1045 那句 「const INTENTIONAL = 'pre, code, …'」不许回来：白名单只能来自数据 + 证明",
  );
  // `closest()` 里不许出现硬编码白名单串（否则绕过了 proof 门）。
  assert.doesNotMatch(e2e, /\.closest\(\s*['"]/, 'closest() 不接受手写选择器串');
  assert.equal(
    allowlistSelector(),
    ALLOWED_HORIZONTAL_SCROLLERS.map((entry) => entry.selector).join(', '),
  );
});

test('白名单里的 class 必须真的存在（死条目 = 免费的刷绿开关）', () => {
  for (const entry of ALLOWED_HORIZONTAL_SCROLLERS) {
    const tokens = classTokens(entry.selector);
    if (tokens.length === 0) continue; // 纯元素选择器（pre / textarea）
    for (const token of tokens) {
      assert.ok(
        ALL_SOURCE.includes(token),
        `${entry.selector} 里的 .${token} 在整个 src/ 里都不存在：这条白名单什么都藏不住，只能等一个真 bug 来用`,
      );
    }
  }
  // T1045 的两条死条目：仓库里没有任何组件渲染它们（证据）。
  for (const dead of ['.md-table', '.diff-view']) {
    const token = dead.slice(1);
    assert.ok(
      !ALLOWED_HORIZONTAL_SCROLLERS.some((entry) => entry.selector.includes(dead)),
      `${dead} 不许回到白名单（它不渲染、也就没有能成立的证明）`,
    );
    assert.ok(
      !new RegExp(`["'\`][^"'\`]*\\b${token}\\b`).test(ALL_SOURCE),
      `${dead} 若已在渲染，就需要一条真证明再进白名单（请先写断言）`,
    );
  }
});

test('反向清单：页面/布局容器不许借任何理由进白名单', () => {
  for (const blocked of ['.settings-page', '.main', '.shell', '.chat-col', '.settings-layout']) {
    const problems = validateAllowlist([
      ...ALLOWED_HORIZONTAL_SCROLLERS,
      {
        selector: blocked,
        reason: '这里横滚是设计（假装如此的理由，长度凑够）',
        proof: 'preformatted-scroll',
      },
    ]);
    assert.ok(
      problems.some((problem) => problem.includes(`${blocked} 命中反向清单`)),
      `${blocked} 必须被反向清单拒收，实际：${problems.join(' | ') || '(没有报错)'}`,
    );
  }
  // 反向清单本身要是「页面级」的，不能顺手把设计如此的容器写进去。
  for (const blocked of NEVER_ALLOWLISTED) {
    assert.ok(
      !ALLOWED_HORIZONTAL_SCROLLERS.some((entry) => entry.selector === blocked),
      `${blocked} 同时在白名单和反向清单里`,
    );
  }
});

test('证明 ③④：证明不存在的条目、以及没写理由的条目，一律红', () => {
  const noProof = validateAllowlist([
    ...ALLOWED_HORIZONTAL_SCROLLERS,
    {
      selector: '.some-code-panel',
      reason: '看起来像代码块，横滚是设计（理由够长）',
      proof: 'nope-nope',
    },
  ]);
  assert.ok(
    noProof.some((problem) => problem.includes('在 PROOFS 里找不到')),
    `证明找不到必须红：${noProof.join(' | ')}`,
  );
  const noReason = validateAllowlist([
    ...ALLOWED_HORIZONTAL_SCROLLERS,
    { selector: '.some-code-panel', reason: '代码块', proof: 'preformatted-scroll' },
  ]);
  assert.ok(
    noReason.some((problem) => problem.includes('reason 太短')),
    `没写清理由必须红：${noReason.join(' | ')}`,
  );
  const dup = validateAllowlist([
    ...ALLOWED_HORIZONTAL_SCROLLERS,
    {
      selector: 'pre',
      reason: '重复条目用来说明重复检查（理由够长）',
      proof: 'preformatted-scroll',
    },
  ]);
  assert.ok(dup.some((problem) => problem.includes('selector 重复')));
});

test('结构断言 ①：代码块不折行 + 容器横滚（pre / .code-block）', () => {
  // `.md pre` 是横向滚动容器，内容保持 `white-space: pre`（UA 默认），
  // 两侧都不许改成「折行」——折行之后就没有「内容比容器宽」这回事了。
  assert.match(css, /\.md pre \{[^}]*overflow-x: auto;/, '.md pre 必须 overflow-x: auto');
  assert.doesNotMatch(
    css,
    /\.md pre \{[^}]*white-space: (normal|pre-wrap|break-spaces);/,
    '.md pre 不许改成折行（横滚证据的前提是「不折行」）',
  );
  // 代码块外层只放复制按钮：不许用 overflow 把内部 <pre> 的横滚裁掉。
  assert.match(
    css,
    /\.code-block > pre \{[^}]*padding-right/,
    '.code-block > pre 仍在（复制按钮内缩）',
  );
  assert.doesNotMatch(
    css,
    /\.code-block \{[^}]*overflow(-x)?: (hidden|clip);/,
    '.code-block 不许 overflow:hidden/clip（会把 pre 的横滚裁掉，行尾不可达）',
  );
});

test('结构断言 ②：输入框（textarea）不会被裁成「没滚动条」', () => {
  // textarea 的合法状态是「长 token 折行」；一旦它横滚（`white-space: pre`），
  // 必须靠 scrollLeft 看到行尾。CSS 里不许出现把它裁掉的规则。
  assert.doesNotMatch(
    css,
    /(^|\n)\s*(textarea|\.composer textarea|\.file-textarea)\s*\{[^}]*overflow-x: (hidden|clip);/,
    'textarea 不许 overflow-x: hidden/clip（行尾就再也滚不到了）',
  );
  // 白名单里 textarea 那条必须存在，且它的证明是「行尾可达」。
  const entry = ALLOWED_HORIZONTAL_SCROLLERS.find((item) => item.selector === 'textarea');
  assert.ok(entry, 'textarea 条目还在（T1045 点名的一项）');
  assert.equal(entry.proof, 'textarea-reachable');
  assert.match(PROOFS['textarea-reachable'], /scrollLeft|行尾/);
});

test('结构断言 ③：宽表格在手机宽度是行内滚动块（.md table）', () => {
  assert.match(
    css,
    /\.md table \{[^}]*display: block;[^}]*overflow-x: auto;/,
    '手机宽度的 .md table 必须 display:block + overflow-x:auto',
  );
  assert.match(
    css,
    /@media \(max-width: 767px\) \{(?:(?!@media)[\s\S])*?\.md table \{\s*display: block;[^}]*overflow-x: auto;/,
    '手机宽度（≤767）的 .md table 必须 display:block + overflow-x:auto',
  );
  // 反向：白名单里挂的必须是「真的变成滚动块」的那一层（table 自己），
  // 不是某个叫 .md-table 的包装层。
  assert.ok(ALLOWED_HORIZONTAL_SCROLLERS.some((entry) => entry.selector === '.md table'));
  assert.equal(
    ALLOWED_HORIZONTAL_SCROLLERS.find((entry) => entry.selector === '.md table').proof,
    'table-scroll-on-narrow',
  );
});

test('T1065: 白名单只留运行期会用到的条目 — `.code-block` 空转项已删，`pre` 覆盖代码块', () => {
  // 代码块的滚动元素是 `<pre>`（`pre` 更近），`.code-block` 自身永远不横滚；
  // 留着它 = 一条从不执行的证明（规则见 responsive-allowlist.mjs 文件头）。
  assert.equal(
    ALLOWED_HORIZONTAL_SCROLLERS.some((entry) => entry.selector === '.code-block'),
    false,
    '.code-block 不许回到白名单（运行期永远不会命中它）',
  );
  assert.equal('code-block-wrapper' in PROOFS, false, '空转 proof 一并删除');
  assert.equal(
    e2e.includes("'code-block-wrapper'"),
    false,
    'e2e 里也不许留着永远不会调用的 proof 实现',
  );
  // 真正覆盖代码块的条目还在：`pre` → `preformatted-scroll`（内容是 white-space: pre）。
  const pre = ALLOWED_HORIZONTAL_SCROLLERS.find((entry) => entry.selector === 'pre');
  assert.ok(pre && pre.proof === 'preformatted-scroll');
  assert.match(css, /\.md pre \{[^}]*overflow-x: auto;/);
});

test('结构断言 ④：diff 整行不折行（.git-diff-body）', () => {
  assert.match(
    css,
    /\.git-diff-window \.git-diff-body \{[^}]*overflow: auto;/,
    'diff 容器必须能滚（overflow: auto）',
  );
  assert.match(css, /\.diff-lines \{[^}]*white-space: pre;/, '.diff-lines 必须 white-space: pre');
  assert.ok(ALLOWED_HORIZONTAL_SCROLLERS.some((entry) => entry.selector === '.git-diff-body'));
});

test('e2e 里带着反证：删掉反证就没守卫了', () => {
  // 「旧 CSS 必抓到 / 新 CSS 必为空」
  assert.match(e2e, /t1053-old-css/, '旧 CSS 注入（负向对照）必须留着');
  assert.match(e2e, /旧 CSS 必抓到/);
  assert.match(e2e, /新 CSS 下设置页\(服务段\) 0 个横向滚动容器/);
  // 「把已知 bug 容器塞进白名单 → 红」
  assert.match(e2e, /反证①：白名单里塞 \.settings-page（无证明）仍然红/);
  assert.match(e2e, /反证②：借 textarea 的证明给 \.settings-page 仍然红/);
  assert.match(e2e, /反证③：白名单 selector 打错 → 溢出照旧被报/);
});

test('不许退回「只量 document」：探针必须报页内滚动容器', () => {
  // T1045 的现场：doc=0 而 .settings-page 576/390。只量 document 就是假绿。
  assert.match(e2e, /scrollers/, '探针必须收集页内横向滚动容器');
  assert.match(e2e, /overflowX !== 'auto' && cs\.overflowX !== 'scroll'/);
  assert.match(e2e, /unproven/, '没被证明的滚动容器必须带 unproven 报出来');
  assert.doesNotMatch(
    e2e,
    /const ok =\s*metrics\.doc <= metrics\.inner \+ 1 &&\s*metrics\.body <= metrics\.inner \+ 1;\s*$/m,
    '判定不许只剩 document/body（T1045 已证明那是假绿）',
  );
});
