#!/usr/bin/env node
/**
 * Per-message derived values behind a structural key (2026-12-24).
 *
 *   node apps/web/scripts/message-derived.test.mjs
 *
 * 背景：1447 条消息的会话里，每次 store 写入都会让每个 `MessageRow` 的
 * `copyText` / `hasMedia` selector 重新扫描该消息的全部 part（并且
 * `sessionHasGuest` 在每行 selector 里扫全部消息 → O(N²)）。
 *
 * 这里钉住：
 *   1. `messagePartsKey` 只随 part id / type / 当前 part 对象身份变化；
 *   2. 同一个 key 下 `deriveMessageParts` 的结果稳定（copyText / hasMedia 正确）；
 *   3. ChatView 只算一次 `sessionHasGuest` 并以 prop 下传，行内不再扫 session；
 *   4. MessageRow 用 key + ref 缓存，不再在 selector 里直接调 messageCopyAction。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const build = await compileForNode(
  [path.join(webDir, 'src/lib/messageDerived.ts')],
  'nini-message-derived-',
);
test.after(() => build.cleanup());

const derived = await build.load('messageDerived.js');
const chatView = readFileSync(path.join(webDir, 'src/components/ChatView.tsx'), 'utf8');

const textPart = (id, text) => ({ id, message_id: 'm1', type: 'text', text });
const mediaPart = (id) => ({
  id,
  message_id: 'm1',
  type: 'file',
  state: { media: { kind: 'image', path: 'a.png', size: 1 } },
});

test('1. messagePartsKey is structural: unchanged parts keep the key, replaced objects bump it', () => {
  const p1 = textPart('p1', 'hello');
  const partById = { p1 };
  const key1 = derived.messagePartsKey('m1', ['p1'], partById);
  assert.equal(derived.messagePartsKey('m1', ['p1'], partById), key1, 'stable for same objects');
  // A new object for the same part id (store delta) changes the key.
  const key2 = derived.messagePartsKey('m1', ['p1'], { p1: textPart('p1', 'hello world') });
  assert.notEqual(key2, key1);
  // Different message / extra part also changes the key.
  assert.notEqual(derived.messagePartsKey('m2', ['p1'], partById), key1);
  const p2 = textPart('p2', 'x');
  assert.notEqual(derived.messagePartsKey('m1', ['p1', 'p2'], { p1, p2 }), key1);
  // Missing parts are tolerated and stable.
  assert.equal(
    derived.messagePartsKey('m1', ['p1'], partById),
    derived.messagePartsKey('m1', ['p1'], partById),
  );
});

test('2. deriveMessageParts: copy text only from text parts; hasMedia from artifacts', () => {
  const parts = {
    t1: textPart('t1', '第一段'),
    r1: { id: 'r1', message_id: 'm1', type: 'reasoning', text: '思考' },
    tool: { id: 'tool', message_id: 'm1', type: 'tool', tool: 'grep', state: { status: 'done' } },
  };
  assert.deepEqual(derived.deriveMessageParts(['t1', 'r1', 'tool'], parts), {
    copyText: '第一段',
    hasMedia: false,
  });
  // Tool / reasoning-only rows have no copy payload (null → no copy button).
  assert.deepEqual(derived.deriveMessageParts(['r1', 'tool'], parts), {
    copyText: null,
    hasMedia: false,
  });
  const media = mediaPart('f1');
  assert.deepEqual(derived.deriveMessageParts(['t1', 'f1'], { ...parts, f1: media }), {
    copyText: '第一段',
    hasMedia: true,
  });
  // Repeated calls with the same key return the same values (memo contract).
  const key = derived.messagePartsKey('m1', ['t1', 'f1'], { ...parts, f1: media });
  assert.equal(key, derived.messagePartsKey('m1', ['t1', 'f1'], { ...parts, f1: media }));
});

test('3. ChatView computes sessionHasGuest once and passes it to MessageRow', () => {
  // The O(N²) per-row selector is gone; ChatView memoizes one scan.
  assert.match(chatView, /const sessionHasGuest = useMemo\(\(\) => \{/);
  assert.match(
    chatView,
    /for \(const mid of messageIds\) \{\s*\n\s*const row = messageById\[mid\];\s*\n\s*if \(row\?\.role === 'user' && row\.author\?\.kind === 'guest'\) return true;/,
  );
  assert.match(chatView, /sessionHasGuest=\{sessionHasGuest\}/);
  const row = chatView.slice(chatView.indexOf('const MessageRow = memo('));
  assert.match(row, /sessionHasGuest: boolean;/);
  assert.doesNotMatch(
    row.slice(0, row.indexOf('const capabilities = useStore')),
    /useStore\(\(state\) => \{[\s\S]*?state\.messages\[sid\]/,
    'MessageRow must not scan the whole session messages map',
  );
});

test('4. copyText / hasMedia use the memoized structural key instead of per-store scans', () => {
  assert.match(
    chatView,
    /messagePartsKey\(id, state\.parts\[id\] \?\? EMPTY_IDS, state\.partById\)/,
  );
  assert.match(chatView, /derivedRef\.current\.key !== partsKey/);
  assert.match(
    chatView,
    /deriveMessageParts\(state\.parts\[id\] \?\? EMPTY_IDS, state\.partById\)/,
  );
  const row = chatView.slice(chatView.indexOf('const MessageRow = memo('));
  assert.doesNotMatch(row, /messageCopyAction\(/, 'row selector no longer scans parts for copy');
  assert.doesNotMatch(
    row,
    /ids\.some\(\(partId\) => isMediaPart/,
    'row selector no longer scans parts for media',
  );
});
