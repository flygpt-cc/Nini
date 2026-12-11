#!/usr/bin/env node
/**
 * 手机端：点会话进对话页，首帧画什么 + 离线也要先读本地（T698，ADR v2）。
 *
 *   node apps/mobile/scripts/chat-enter-first-frame.test.mjs
 *
 * 用户原话：「各端点击进入对话页进入后把加载逻辑去掉」——进对话页不能再先闪
 * 一屏「空白 → 内容」。T698 把它收成两件事：
 *
 *   1. **离线也要能首帧读到正文**：本地读（`Store#primeSession`）不能被
 *      `phase !== 'online'` / `!http` 挡住；Shell 导航（`App#openSession`）要
 *      先 prime 再 `setScreen`，子会话 crumb 分支同理。
 *   2. **骨架只在本地确实没有正文时出现**，且按真实消息布局画（§8.3）。
 *
 * 判据（ADR §7.1 / §9.2，缺一条都不能算修好）：
 *
 *   A. `placeholder.ts` 六态全序：
 *      messageCount>0 → null；!ready → wait-ready；historyKnown → empty；
 *      failed → failed；stalled → stalled；其余 → skeleton。
 *   B. `ChatScreen` 的 `ListEmptyComponent` 按六态分支：skeleton 带
 *      `testID="chat-skeleton"`/`chat-skeleton-row`，`failed`/`stalled` 带重试，
 *      重试走 `openSession(id, { fresh: true })`。
 *   C. 骨架结构贴合 §8.3：4 块 A/U 交替、助手 92%、用户气泡
 *      `surface`+`lineStrong`+r16(右上 8)、容器竖直 padding 0、标签条 24×8
 *      opacity .6、文本条 10/5、无动画、装饰性隐藏无障碍。
 *   D. 源码顺序守卫：`App#openSession` 的 `await primeSession` 在 `setScreen`
 *      之前（两条 crumb 分支也覆盖）；`Store#primeSession` 的本地读不在
 *      `!http || !canRequest()` 之后；`ChatScreen` 的 effect 不再对
 *      `phase !== 'online'` 直接 return 掉 prime。
 *
 * 怎么证明能红：把 `placeholder` 的 `'stalled'`/`'failed'` 分支删掉、把
 * `ChatScreen` effect 改回 `if (phase !== 'online') return;` 再 void openSession、
 * 把 `App#openSession` 的 `await primeSession` 移到 `setScreen` 之后 —— 对应
 * 断言立刻红。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const screenSource = read('src/screens/ChatScreen.tsx');
const appSource = read('App.tsx');
const storeSource = read('src/store/StoreProvider.tsx');
const placeholderSource = read('src/transcript/placeholder.ts');
const bubbleSource = read('src/layout/bubble.ts');

const { emptyTranscriptKind } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/placeholder.ts')).href
);

/* ------------------------------------------------- A. the six placeholder states */

test('六态：内容 > 空 > 连接态 > 失败 > 超时 > 骨架（ADR §7.1 手机口径）', () => {
  const base = { ready: true, messageCount: 0, historyKnown: false };
  // 有正文永远赢，失败/超时/离线都不能把它盖掉。
  assert.equal(emptyTranscriptKind({ ...base, messageCount: 4 }), null);
  assert.equal(
    emptyTranscriptKind({ ...base, messageCount: 4, historyKnown: true, failed: true, stalled: true }),
    null,
    'content wins over every empty state',
  );
  // 读完了确实为空：真实空态优先于失败/超时（不会同时成立，但顺序必须钉住）。
  assert.equal(emptyTranscriptKind({ ...base, historyKnown: true }), 'empty');
  // 连接态：保留原来的 waitReady 语义（未连接时先别谈历史）。
  assert.equal(emptyTranscriptKind({ ...base, ready: false }), 'wait-ready');
  assert.equal(
    emptyTranscriptKind({ ...base, ready: false, failed: true }),
    'wait-ready',
    'offline (the connection gate) wins over a failure: nothing to retry without a link',
  );
  // 在线但这次读失败 → failed（有明确错因，不假装在等）。
  assert.equal(emptyTranscriptKind({ ...base, failed: true }), 'failed');
  // 在线、没失败、但等到 4s 仍未落地 → stalled。
  assert.equal(emptyTranscriptKind({ ...base, stalled: true }), 'stalled');
  assert.equal(emptyTranscriptKind({ ...base, failed: false, stalled: false }), 'skeleton');
  // 六态互斥且齐全。
  const kinds = new Set([
    emptyTranscriptKind({ ...base, messageCount: 1 }),
    emptyTranscriptKind({ ...base, historyKnown: true }),
    emptyTranscriptKind({ ...base, ready: false }),
    emptyTranscriptKind({ ...base, failed: true }),
    emptyTranscriptKind({ ...base, stalled: true }),
    emptyTranscriptKind(base),
  ]);
  assert.deepEqual(
    [...kinds].sort(),
    [null, 'empty', 'failed', 'skeleton', 'stalled', 'wait-ready'].sort(),
  );
});

test('placeholder 类型与入参：失败/超时是显式字段，组件不自造 if', () => {
  assert.match(
    placeholderSource,
    /export type EmptyTranscript =\s*'wait-ready'\s*\|\s*'failed'\s*\|\s*'stalled'\s*\|\s*'skeleton'\s*\|\s*'empty'\s*\|\s*null/,
    'the exported union must carry all six states',
  );
  assert.match(placeholderSource, /failed\?: boolean/, 'failed is an input');
  assert.match(placeholderSource, /stalled\?: boolean/, 'stalled is an input');
});

/* ------------------------------------------------------- B. the screen branches */

/** The `ListEmptyComponent={...}` block (it is the last prop before the list closes). */
function listEmptyBlock(source) {
  const start = source.indexOf('ListEmptyComponent={');
  assert.ok(start > 0, 'ChatScreen must render a ListEmptyComponent');
  const end = source.indexOf('\n        />', start);
  assert.ok(end > start, 'the ListEmptyComponent block must be findable');
  return source.slice(start, end);
}

test('ListEmptyComponent 六态分支：skeleton / empty / wait-ready / failed / stalled', () => {
  const block = listEmptyBlock(screenSource);
  assert.doesNotMatch(
    block,
    /ready \? t\('empty\.messages'\) : t\('mobile\.chat\.waitReady'\)/,
    'the old two-state ternary is what showed "还没有消息" before the page read',
  );
  assert.match(block, /emptyKind === 'skeleton' \? \(/, 'skeleton branch must exist');
  assert.match(block, /testID="chat-skeleton"/, 'the skeleton container needs its testID');
  assert.match(block, /testID="chat-skeleton-row"/, 'the skeleton text bars need their testID');
  assert.match(block, /emptyKind === 'empty' \? \(/, 'the real empty branch stays');
  assert.match(block, /t\('empty\.messages'\)/, 'empty.messages copy stays for a real empty session');
  assert.match(block, /emptyKind === 'wait-ready' \? \(/, 'waitReady keeps its own branch');
  assert.match(block, /t\('mobile\.chat\.waitReady'\)/, 'the offline copy stays');
  // 失败 / 超时：文案 + 重试（ADR §7.4：不再画骨架条）。
  assert.match(block, /emptyKind === 'failed' \? \(/, 'failed branch must exist');
  assert.match(block, /t\('mobile\.chat\.firstFrame\.failed'\)/, 'failed copy');
  assert.match(block, /emptyKind === 'stalled' \? \(/, 'stalled branch must exist');
  assert.match(block, /t\('mobile\.chat\.firstFrame\.stalled'\)/, 'stalled copy');
  assert.match(
    block,
    /onPress=\{\(\) => void openSession\(sessionId, \{ fresh: true \}\)\}/,
    'retry re-opens the session freshly (clears the stall, then one request)',
  );
});

test('emptyKind 由共享 helper 决定，historyKnown 与首帧错误态一起传参', () => {
  assert.match(
    screenSource,
    /const emptyKind = emptyTranscriptKind\(\{/,
    'the decision must come from the shared helper',
  );
  assert.match(screenSource, /historyKnown: history !== undefined/, 'historyKnown reads the snapshot landing');
  assert.match(screenSource, /const ready = canUseRest && phase === 'online/, 'ready stays the connection gate');
  assert.match(screenSource, /failed: firstFrameState\?\.error != null/, 'failed comes from the store timer/error map');
  assert.match(screenSource, /stalled: firstFrameState\?\.stalled === true/, 'stalled comes from the store timer');
  assert.match(screenSource, /history\?\.loading \? \(/, 'the paging spinner stays');
  assert.match(screenSource, /t\('empty\.history\.loading'\)/, 'paging copy stays');
  assert.match(screenSource, /onEndReached=\{onEndReached\}/, 'paging trigger stays');
});

/* ---------------------------------------------------------- C. the skeleton look */

test('骨架结构：4 块 A/U 交替、无头像、助手 92%、用户气泡 r16 右上 8', () => {
  const blocks = /const CHAT_SKELETON_BLOCKS = \[([\s\S]*?)\] as const;/.exec(screenSource);
  assert.ok(blocks, 'CHAT_SKELETON_BLOCKS must be a module constant');
  const body = blocks[1];
  const roles = [...body.matchAll(/role: '(assistant|user)'/g)].map((match) => match[1]);
  assert.deepEqual(roles, ['assistant', 'user', 'assistant', 'user'], '4 blocks, A/U alternating (§8.1)');
  assert.doesNotMatch(body, /avatar/i, '真实布局没有头像 → 骨架也不画 (§8 设计原则 3)');
  // 助手节奏 100/92/64 + 100/94/88/48；用户 100/70 + 100。
  assert.match(body, /'64%'/, 'assistant third line is the short 64% tail');
  assert.match(body, /'48%'/, 'second assistant block ends short (48%)');
  assert.match(body, /'70%'/, 'user bubble line 70%');

  // 宽度与真实气泡同一个真相（`layout/bubble.ts` 的 0.92 / 0.88 / 0.78）。
  assert.match(screenSource, /bubbleMaxWidth\('assistant', windowWidth\)/, 'assistant width comes from bubble.ts');
  assert.match(screenSource, /bubbleMaxWidth\('user', windowWidth\)/, 'user width comes from bubble.ts');
  assert.match(bubbleSource, /ASSISTANT_BUBBLE_WIDTH = 0\.92/);
  assert.match(bubbleSource, /USER_BUBBLE_WIDTH = 0\.78/);
  assert.match(bubbleSource, /USER_BUBBLE_WIDTH_NARROW = 0\.88/);
});

test('骨架样式：容器竖直 padding 0 + 水平 spacing.lg，色块与用户气泡贴真实值', () => {
  const styles = /chatSkeleton: \{([\s\S]*?)\n    \},/.exec(screenSource);
  assert.ok(styles, 'chatSkeleton style must exist');
  assert.match(styles[1], /paddingHorizontal: spacing\.lg/, 'horizontal padding follows the message row');
  assert.match(styles[1], /paddingVertical: 0/, 'P2：真实 row 只有 paddingHorizontal + marginBottom，竖直内边距为 0');
  assert.match(styles[1], /gap: spacing\.md/, 'block spacing = row marginBottom (12)');

  const label = /chatSkeletonLabel: \{([\s\S]*?)\n    \},/.exec(screenSource);
  assert.ok(label, 'the 8px role label bar exists');
  assert.match(label[1], /width: 24/, 'label bar 24 wide (11px role text)');
  assert.match(label[1], /height: 8/, 'label bar 8 tall');
  assert.match(label[1], /opacity: 0\.6/, 'same colour, 60% opacity (§8.2 机制)');

  const line = /chatSkeletonLine: \{([\s\S]*?)\n    \},/.exec(screenSource);
  assert.ok(line, 'text bars exist');
  assert.match(line[1], /height: 10/, 'text bar 10 tall');
  assert.match(line[1], /borderRadius: 5/, 'text bar r5');

  const bubble = /chatSkeletonUserBubble: \{([\s\S]*?)\n    \},/.exec(screenSource);
  assert.ok(bubble, 'the user skeleton bubble exists');
  assert.match(bubble[1], /backgroundColor: colors\.surface/, 'user bubble surface');
  assert.match(bubble[1], /borderColor: colors\.lineStrong/, 'user bubble lineStrong');
  assert.match(bubble[1], /borderRadius: radius\.lg/, 'r16');
  assert.match(bubble[1], /borderTopRightRadius: radius\.sm/, 'top-right 8');
  assert.match(bubble[1], /paddingHorizontal: spacing\.md/, '12 horizontal');
  assert.match(bubble[1], /paddingVertical: spacing\.sm/, '8 vertical');
  assert.match(bubble[1], /gap: 12/, 'text bars inside the bubble are 12 apart');

  const skeletonBlock = listEmptyBlock(screenSource);
  assert.doesNotMatch(skeletonBlock, /Animated|animation|shimmer/i, 'no animation / shimmer: screenshots must be stable');
  // 装饰性占位：iOS + Android 都要对读屏隐藏。
  assert.match(skeletonBlock, /accessibilityElementsHidden/, 'iOS hides the placeholder');
  assert.match(skeletonBlock, /importantForAccessibility="no-hide-descendants"/, 'Android hides the placeholder');
});

/* ------------------------------------------------- D. source-order guards (P1-4) */

test('Shell：App#openSession 先 await primeSession 再 setScreen，crumb 分支也覆盖', () => {
  const start = appSource.indexOf('const openSession = useCallback(');
  assert.ok(start > 0, 'App#openSession must exist');
  const end = appSource.indexOf('[state.sessions, primeSession]', start);
  assert.ok(end > start, 'App#openSession must depend on primeSession');
  const block = appSource.slice(start, end);
  const primeIndex = block.indexOf('await primeSession(sessionId)');
  assert.ok(primeIndex > 0, 'App#openSession must await primeSession(sessionId)');
  const firstScreen = block.indexOf('setScreen(');
  assert.ok(firstScreen > primeIndex, 'prime must come BEFORE the first setScreen (offline content first)');
  assert.equal(
    [...block.matchAll(/setScreen\(/g)].length,
    3,
    'all three navigation branches (crumb / parent crumb / plain chat) stay',
  );
});

test('Store：primeSession 的本地读在 !http / canRequest 门之前，openSession 复用它', () => {
  const start = storeSource.indexOf('const primeSession = useCallback(');
  assert.ok(start > 0, 'Store#primeSession must exist');
  const end = storeSource.indexOf('[localWarn]', start);
  assert.ok(end > start, 'primeSession must depend on localWarn');
  const block = storeSource.slice(start, end);
  assert.match(block, /readLocalSession\(/, 'prime reads the local body');
  assert.doesNotMatch(block, /!http|canRequest\(/, 'prime must not wait for a transport / foreground gate');
  assert.match(block, /primedRef\.current\.has\(sessionId\)/, 'single-flight: one read per session');
  assert.match(block, /dispatch\(\{ type: 'messages'/, 'a hit paints messages');
  assert.match(block, /dispatch\(\{ type: 'history'/, 'a hit claims "history known" in the same tick');

  const openStart = storeSource.indexOf('const openSession = useCallback(');
  const openEnd = storeSource.indexOf('\n  );\n', openStart);
  assert.ok(openEnd > openStart, 'openSession must be findable');
  const openBlock = storeSource.slice(openStart, openEnd);
  assert.match(openBlock, /primeSession/, 'openSession must depend on primeSession');
  const primeIndex = openBlock.indexOf('await primeSession(sessionId)');
  assert.ok(primeIndex > 0, 'openSession reuses the prime result');
  const guard = openBlock.indexOf('if (!http || !canRequest()) return primed');
  assert.ok(guard > 0, 'the transport / background guard stays');
  assert.ok(primeIndex < guard, 'the local read must happen before the transport guard (offline content)');
});

test('ChatScreen 生效门：phase 只挡网络补读，不挡 prime', () => {
  const start = screenSource.indexOf('void primeSession(sessionId)');
  assert.ok(start > 0, 'the first-frame effect must call primeSession');
  const window = screenSource.slice(Math.max(0, start - 400), start + 400);
  assert.match(window, /if \(phase !== 'online'\) return;/, 'the online gate stays, but only around the network read');
  const gate = window.indexOf("if (phase !== 'online') return;");
  const prime = window.lastIndexOf('void primeSession(sessionId)');
  assert.ok(gate > prime, 'prime happens BEFORE the phase gate returns (offline still paints local body)');
  assert.match(screenSource, /const \{([\s\S]*?)primeSession,([\s\S]*?)\} = useStore\(\)/, 'ChatScreen takes primeSession from the store');
});
