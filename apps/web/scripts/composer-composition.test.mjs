#!/usr/bin/env node
/**
 * IME composition × external-write guard (缺陷 A) + 「继续」在途锁 (缺陷 B).
 *
 *   node apps/web/scripts/composer-composition.test.mjs
 *
 * 两个缺陷都会产生**真实的重复内容**，所以判定被抽成纯函数放在组件文件里：
 *
 *   - `Composer.tsx` 的 `// @pure:composition:start … :end` 之间：
 *     `applyExternalWrite` / `finishComposition`；
 *   - `ChatView.tsx` 的 `// @pure:continue:start … :end` 之间：
 *     `canContinue` / `runContinueOnce`。
 *
 * node 不解析 `.tsx` 的 JSX，所以这里把 marker 之间的源码切出来写成临时 `.ts`，
 * 交给仓库既有的 `lib/compile-ts.mjs` 编译后 import —— 断言的是**组件里真正
 * 运行的那段代码**，不是测试里另抄一份。组件本身只做接线，接线同样在末尾用
 * 源码断言钉住（没有 jsdom / react-testing-library，仓库没有这两个依赖）。
 *
 * 库内铁证（缺陷 A）：`messages.id = msg_001a25dfccaaec88b182b`，
 * `content` = 「仓库是sitin-next仓库是sitin-next」26 字 = 13×2 无分隔，且该消息
 * 只有 1 个 `message.created` + 1 个 `part.updated` —— 发送前输入框里就已经重复。
 * 缺陷 B：`sendTo` 收到 202 排队时 `restoreStatus()` 把 status 退回 idle，按钮复活，
 * 再点一次就是两次不同 `client_request_id` 的「继续」→ 库里两行。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const componentsDir = path.join(webDir, 'src', 'components');

const SAMPLE = '仓库是sitin-next';

/** 截取 `// @pure:<name>:start` 与 `:end` 之间的源码（含两侧 marker 注释）。 */
function slice(file, name) {
  const source = readFileSync(file, 'utf8');
  const start = source.indexOf(`// @pure:${name}:start`);
  const end = source.indexOf(`// @pure:${name}:end`);
  assert.ok(start >= 0, `missing // @pure:${name}:start in ${path.basename(file)}`);
  assert.ok(end > start, `missing // @pure:${name}:end in ${path.basename(file)}`);
  return source.slice(start, end + `// @pure:${name}:end`.length);
}

const composerSrc = readFileSync(path.join(componentsDir, 'Composer.tsx'), 'utf8');
const chatSrc = readFileSync(path.join(componentsDir, 'ChatView.tsx'), 'utf8');

const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'nini-composition-pure-'));
const composerPure = path.join(tmpDir, 'composer-composition-pure.ts');
const chatPure = path.join(tmpDir, 'chat-continue-pure.ts');
writeFileSync(composerPure, `${slice(path.join(componentsDir, 'Composer.tsx'), 'composition')}\n`);
writeFileSync(chatPure, `${slice(path.join(componentsDir, 'ChatView.tsx'), 'continue')}\n`);

const build = await compileForNode([composerPure, chatPure], 'nini-composition-');
const { applyExternalWrite, finishComposition } = await build.load('composer-composition-pure.js');
const { canContinue, runContinueOnce } = await build.load('chat-continue-pure.js');

test.after(() => {
  build.cleanup();
  rmSync(tmpDir, { recursive: true, force: true });
});

/* ------------------------------------------- 缺陷 A：组词期间的写入互斥 */

test('1. 组词中收到外部写入 → 不立刻生效，compositionend 之后才生效', () => {
  const write = applyExternalWrite({
    state: 'abc',
    composing: true,
    pending: null,
    next: 'abc @src/app.ts',
  });
  assert.equal(write.applied, false, '组词期间不许改 value');
  assert.equal(write.text, 'abc', 'state 必须保持旧值');
  assert.equal(write.pending, 'abc @src/app.ts', '排队的写入不能丢');

  const end = finishComposition({ domValue: 'abc', state: write.text, pending: write.pending });
  assert.equal(end.source, 'pending');
  assert.equal(end.text, 'abc @src/app.ts');
  assert.equal(end.pending, null, 'compositionend 一定要清空队列');
});

test('2. 组词中多次外部写入 → 只保留最后一次（后写覆盖先写）', () => {
  let pending = null;
  for (const next of ['abc @a.ts', 'abc @b.ts', 'abc @c.ts']) {
    const write = applyExternalWrite({ state: 'abc', composing: true, pending, next });
    assert.equal(write.applied, false);
    assert.equal(write.text, 'abc');
    pending = write.pending;
  }
  // 草稿只有一份，「最后表达的那次」才是用户意图；叠加会拼成没人要求的 @a @b。
  assert.equal(pending, 'abc @c.ts');
  assert.equal(finishComposition({ domValue: 'abc', state: 'abc', pending }).text, 'abc @c.ts');
});

test('3. compositionend 时 DOM 值 === state → 不回写（不产生重复）', () => {
  const end = finishComposition({ domValue: SAMPLE, state: SAMPLE, pending: null });
  assert.equal(end.text, null, '相同值再 setText 一次就是重复提交的触发点');
  assert.equal(end.source, null);
});

test('4. compositionend 时 DOM 值 !== state → 回写一次', () => {
  const end = finishComposition({ domValue: 'abcd', state: 'abc', pending: null });
  assert.equal(end.source, 'dom');
  assert.equal(end.text, 'abcd');
});

test('5. 组词提交 + 同帧外部写入 → 结果不含重复片段（真实样本）', () => {
  // 现场构造：组词把 SAMPLE 提交进 DOM，同一帧 store 又回填了同样的草稿。
  const state = SAMPLE; // onChange 已经把 IME 中间态同步进 state
  const write = applyExternalWrite({ state, composing: true, pending: null, next: SAMPLE });
  const end = finishComposition({ domValue: SAMPLE, state: write.text, pending: write.pending });

  assert.equal(end.text, SAMPLE, '排队的写入与 DOM 相同：只保留一份');
  assert.notEqual(end.text, SAMPLE + SAMPLE, '26 字 13×2 的双份就是这次事故');
  assert.equal((end.text.match(/仓库是/g) ?? []).length, 1, '「仓库是」只出现一次');
  assert.equal(end.text.length, 13);

  // 幂等：同一份写入再走一次 compositionend 也不会增长。
  const again = finishComposition({ domValue: end.text, state: end.text, pending: null });
  assert.equal(again.text, null);
  assert.equal(end.text.length, 13);
});

test('6. 不在组词时外部写入立即生效（不会因为排队变慢）', () => {
  const write = applyExternalWrite({
    state: 'abc',
    composing: false,
    pending: 'stale @old.ts',
    next: 'abc @new.ts',
  });
  assert.equal(write.applied, true);
  assert.equal(write.text, 'abc @new.ts');
  assert.equal(write.pending, null, '过期队列要被新写入顶掉');
});

/* ------------------------------------- 缺陷 B：「继续」在途锁 */

test('7. canContinue：暂停记录在 + 无在途 + 回合没在跑，才允许发', () => {
  assert.equal(canContinue({ paused: false, inFlight: false, status: 'idle' }), false);
  assert.equal(
    canContinue({ paused: true, inFlight: true, status: 'idle' }),
    false,
    '在途时第二次点击必须被忽略',
  );
  assert.equal(canContinue({ paused: true, inFlight: false, status: 'running' }), false);
  assert.equal(canContinue({ paused: true, inFlight: false, status: 'idle' }), true);
  // 202 排队之后 status 会被 restoreStatus 退回 idle —— 锁不能看 status。
  assert.equal(canContinue({ paused: true, inFlight: true, status: 'idle' }), false);
});

test('8. runContinueOnce：连点只跑一次，异常/早退也释放锁（try/finally）', async () => {
  const lock = { current: false };
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = runContinueOnce(lock, async () => {
    calls += 1;
    await gate;
    return 'sent';
  });
  const second = runContinueOnce(lock, async () => {
    calls += 1;
    return 'leaked';
  });
  assert.equal(await second, undefined, '第二次调用被忽略');
  await Promise.resolve();
  assert.equal(lock.current, true, '在途期间锁是置位的');
  release();
  assert.equal(await first, 'sent');
  assert.equal(calls, 1);
  assert.equal(lock.current, false, '正常结束后释放');

  // 异常路径：发送失败后必须能再点，不能永久锁死。
  const boomLock = { current: false };
  await assert.rejects(
    runContinueOnce(boomLock, async () => {
      throw new Error('send failed');
    }),
    /send failed/,
  );
  assert.equal(boomLock.current, false);
  assert.equal(await runContinueOnce(boomLock, async () => 'retry'), 'retry');
});

/* ------------------------------------------------- 接线（组件只做接线） */

test('9. 组件真的用了这些判定，且没有引入防抖/新依赖', () => {
  // Composer：三处外部写入走 writeExternal，compositionend 走 finishComposition。
  assert.match(composerSrc, /applyExternalWrite\(/);
  assert.match(composerSrc, /const writeExternal = useCallback/);
  assert.match(composerSrc, /writeExternal\(draftRefill\.text\)/);
  assert.match(composerSrc, /const applied = writeExternal\(next\)/);
  assert.match(composerSrc, /writeExternal\(value\)/);
  assert.match(composerSrc, /pendingWriteRef\.current = outcome\.pending/);
  assert.match(composerSrc, /const outcome = finishComposition\(/);
  // onChange 仍更新 state（受控组件跟上 IME 中间态），但不算外部写入。
  assert.match(
    composerSrc,
    /if \(composingRef\.current\) \{\s*\n\s*setTrigger\(null\);\s*\n\s*return;/,
  );
  assert.doesNotMatch(composerSrc, /use-debounce|from 'lodash|lodash\.debounce/);

  // ChatView：ref + state 双锁，禁用态走 canContinue，finally 释放。
  assert.match(chatSrc, /const \[continueInFlight, setContinueInFlight\] = useState\(false\)/);
  assert.match(chatSrc, /const continueLockRef = useRef\(false\)/);
  assert.match(chatSrc, /runContinueOnce\(continueLockRef, async \(\) => \{/);
  assert.match(chatSrc, /inFlight: continueLockRef\.current/);
  assert.match(chatSrc, /inFlight: continueInFlight/);
  assert.match(chatSrc, /finally \{\s*\n\s*\/\/ 202 排队会把 status 退回 idle/);
  assert.doesNotMatch(chatSrc, /disabled=\{session\.status === 'running'\}/);
});
