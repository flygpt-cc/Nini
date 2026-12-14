#!/usr/bin/env node
/**
 * Message author badge (T817) — mobile side, no device / Metro.
 *
 *   node apps/mobile/scripts/message-author.test.mjs
 *
 * Same rules as web (`apps/web/scripts/message-author.test.mjs`), compiled
 * against the app's own modules:
 *
 *   1. a guest user message shows 「label · 发送人」; host/assistant never do;
 *   2. an explicit `unknown` user row shows 「未知 · 发送人」 only when the
 *      session really contains guest messages — a legacy daemon (no author
 *      field at all) renders nothing;
 *   3. the pairing id hashes into a fixed hue palette (never random);
 *   4. labels over 12 characters truncate with an ellipsis, and the full name
 *      rides in the accessibility label / long-press toast 「由 X 发送」;
 *   5. the badge is not a tap target (Text with long-press; no Pressable/onPress);
 *   6. the prompt body sent by the app never carries author / label.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const srcDir = path.join(appRoot, 'src');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');

const {
  AUTHOR_HUES,
  AUTHOR_LABEL_MAX,
  authorBadgeOf,
  authorHue,
  parseMessageAuthor,
  sessionHasGuestAuthor,
  truncateAuthorLabel,
} = await import(pathToFileURL(path.join(srcDir, 'lib/messageAuthor.ts')).href);
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'i18n.ts')).href);

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

/* ------------------------------------------------ 1. parsing / visibility */

test('parseMessageAuthor accepts host/guest/unknown and drops malformed values', () => {
  assert.deepEqual(parseMessageAuthor({ kind: 'host', id: 'x', label: 'y' }), { kind: 'host' });
  assert.deepEqual(parseMessageAuthor({ kind: 'unknown' }), { kind: 'unknown' });
  assert.deepEqual(parseMessageAuthor({ kind: 'guest', id: 'pair_a', label: '访客 A' }), {
    kind: 'guest',
    id: 'pair_a',
    label: '访客 A',
  });
  assert.equal(parseMessageAuthor({ kind: 'robot' }), undefined);
  assert.equal(parseMessageAuthor('guest'), undefined);
  assert.equal(parseMessageAuthor(undefined), undefined);
});

test('null id/label from the wire are tolerated without crashing or false badges', () => {
  assert.deepEqual(parseMessageAuthor({ kind: 'guest', id: null, label: null }), {
    kind: 'guest',
  });
  assert.deepEqual(parseMessageAuthor({ kind: 'guest', id: null, label: '访客 A' }), {
    kind: 'guest',
    label: '访客 A',
  });
  assert.deepEqual(parseMessageAuthor({ kind: 'host', id: null, label: null }), { kind: 'host' });
  assert.deepEqual(parseMessageAuthor({ kind: 'unknown', id: null, label: null }), {
    kind: 'unknown',
  });

  const base = {
    role: 'user',
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  };
  const guest = authorBadgeOf({ ...base, author: { kind: 'guest', id: null, label: null } });
  assert.equal(guest.kind, 'guest');
  assert.equal(guest.fullLabel, '访客');
  assert.equal(guest.hue, authorHue(''), 'a null key hashes the empty string, never throws');
  assert.equal(
    authorBadgeOf({ ...base, author: { kind: 'host', id: null, label: null } }),
    null,
    'host with null id/label never renders a badge',
  );
  assert.equal(
    authorBadgeOf({
      ...base,
      sessionHasGuest: false,
      author: { kind: 'unknown', id: null, label: null },
    }),
    null,
    'unknown with null id/label stays bare when the session has no guests',
  );
});

test('guest shows; host, assistant and legacy daemon stay bare', () => {
  const base = {
    role: 'user',
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  };
  assert.equal(
    authorBadgeOf({ ...base, author: { kind: 'guest', id: 'pair_a', label: '访客 A' } }).kind,
    'guest',
  );
  assert.equal(authorBadgeOf({ ...base, author: { kind: 'host' } }), null);
  assert.equal(authorBadgeOf({ ...base, author: undefined }), null, 'legacy daemon = no badge');
  assert.equal(
    authorBadgeOf({ ...base, author: { kind: 'robot' } }),
    null,
    'malformed author kind is dropped, never drawn as guest',
  );
  assert.equal(
    authorBadgeOf({ ...base, role: 'assistant', author: { kind: 'guest', id: 'p', label: 'x' } }),
    null,
  );
  assert.equal(
    authorBadgeOf({
      role: 'assistant',
      author: { kind: 'unknown' },
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
  );
  assert.equal(
    authorBadgeOf({
      ...base,
      sessionHasGuest: false,
      author: { kind: 'unknown' },
    }),
    null,
    'unknown without guests in the session is not a badge',
  );
  const unknown = authorBadgeOf({
    ...base,
    author: { kind: 'unknown' },
  });
  assert.deepEqual(
    { kind: unknown.kind, fullLabel: unknown.fullLabel, hue: unknown.hue },
    { kind: 'unknown', fullLabel: '未知', hue: null },
  );

  assert.equal(
    sessionHasGuestAuthor([
      { role: 'assistant', author: { kind: 'guest', id: 'p', label: 'x' } },
      { role: 'user', author: { kind: 'host' } },
    ]),
    false,
  );
  assert.equal(
    sessionHasGuestAuthor([{ role: 'user', author: { kind: 'guest', id: 'p', label: 'x' } }]),
    true,
  );
});

/* ------------------------------------------------- hue / truncation rules */

test('pairing hue is stable and drawn from the fixed palette (no randomness)', () => {
  assert.ok(AUTHOR_HUES.length >= 4);
  assert.equal(authorHue('pair_a'), authorHue('pair_a'));
  assert.ok(AUTHOR_HUES.includes(authorHue('pair_a')));
  assert.ok(new Set(['pair_a', 'pair_b', 'pair_c', 'pair_d'].map(authorHue)).size >= 2);
  assert.doesNotMatch(source('src/lib/messageAuthor.ts'), /Math\.random/);
});

test('labels over 12 chars truncate; the full label stays in the badge model', () => {
  assert.equal(AUTHOR_LABEL_MAX, 12);
  const twelve = '一二三四五六七八九十一二';
  assert.equal(truncateAuthorLabel(twelve), twelve);
  assert.equal(truncateAuthorLabel(`${twelve}三`), `${twelve}…`);
  const longLabel = '海外合作方东京办公室访客甲';
  const badge = authorBadgeOf({
    role: 'user',
    author: { kind: 'guest', id: 'pair_long', label: longLabel },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  assert.equal(badge.fullLabel, longLabel);
  assert.equal(badge.shortLabel, `${longLabel.slice(0, 12)}…`);
});

/* ------------------------------------------ 2. UI wiring (source-level) */

test('MessageBubble renders AuthorBadge for user rows only and keeps its one onLongPress', () => {
  const bubble = source('src/components/MessageBubble.tsx');
  assert.match(bubble, /import \{ AuthorBadge \} from '\.\/AuthorBadge';/);
  assert.match(bubble, /\{isUser \? \(\s*\n\s*<AuthorBadge/);
  assert.match(bubble, /sessionHasGuest=\{sessionHasGuest\}/);
  assert.match(bubble, /isUser \? null : <Text style=\{styles\.role\}>\{t\('mobile\.chat\.assistant'\)\}<\/Text>/);
  // Existing copy test pins exactly one onLongPress in MessageBubble (chip row);
  // the badge's long-press lives in AuthorBadge, never on the bubble.
  assert.equal(bubble.match(/onLongPress/g)?.length, 1);
  assert.match(bubble, /onLongPress=\{onSteerLongPress\}/);
});

test('AuthorBadge is non-tappable, shows full name on long-press, uses no hex colours', () => {
  const badge = source('src/components/AuthorBadge.tsx');
  assert.match(badge, /<Text/);
  assert.doesNotMatch(badge, /<Pressable|<Touchable/);
  assert.doesNotMatch(badge, /onPress=/);
  assert.doesNotMatch(badge, /hitSlop/);
  assert.match(badge, /onLongPress=\{\(\) => showToast\(/);
  assert.match(badge, /accessibilityLabel=\{/);
  assert.match(badge, /t\('mobile\.chat\.authorBadge', \{ label: badge\.shortLabel \}\)/);
  assert.match(badge, /t\('mobile\.chat\.authorBy', \{ label: badge\.fullLabel \}\)/);
  assert.doesNotMatch(badge, /#[0-9a-fA-F]{3,8}\b/, 'colours come from tokens / hsl, no hex');
});

test('ChatScreen computes sessionHasGuest and passes it to MessageBubble', () => {
  const screen = source('src/screens/ChatScreen.tsx');
  assert.match(screen, /import \{ sessionHasGuestAuthor \} from '\.\.\/lib\/messageAuthor';/);
  assert.match(screen, /const sessionHasGuest = useMemo\(\(\) => sessionHasGuestAuthor\(messages\), \[messages\]\);/);
  assert.match(screen, /sessionHasGuest=\{sessionHasGuest\}/);
});

test('mobile Message type carries author?: MessageAuthor', () => {
  const types = source('src/api/types.ts');
  assert.match(types, /export type Message = WireMessage & \{ author\?: MessageAuthor \};/);
});

/* -------------------------------------------------- 3. prompt body purity */

test('mobile prompt body never carries author / label', async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-author-'));
  test.after(() => rmSync(outDir, { recursive: true, force: true }));
  execFileSync(
    tscBin,
    [
      path.join(srcDir, 'api/prompt-queue.ts'),
      path.join(srcDir, 'api/session-busy.ts'),
      path.join(srcDir, 'queue/state.ts'),
      '--outDir',
      outDir,
      '--rootDir',
      srcDir,
      '--module',
      'commonjs',
      '--moduleResolution',
      'node10',
      '--target',
      'es2022',
      '--strict',
      '--skipLibCheck',
      '--ignoreDeprecations',
      '6.0',
      '--ignoreConfig',
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const require = createRequire(import.meta.url);
  const { sendPromptWithQueue } = require(path.join(outDir, 'api', 'prompt-queue.js'));

  const calls = [];
  const client = {
    transport: {
      request: async (method, url, body) => {
        calls.push({ method, url, body });
        return { message_id: 'msg_1' };
      },
    },
  };
  const outcome = await sendPromptWithQueue(client, 'ses_1', '帮我看下这个报错', {
    clientRequestId: 'req_1',
    attachments: [{ name: 'a.png', id: 'att_1' }],
    delivery: 'steer',
  });
  assert.equal(outcome.kind, 'sent');
  assert.equal(calls.length, 1);
  const body = calls[0].body;
  assert.deepEqual(Object.keys(body).sort(), [
    'attachments',
    'client_request_id',
    'delivery',
    'text',
  ]);
  const serialized = JSON.stringify(body);
  for (const forbidden of ['author', 'label', 'pairing', 'actor_kind', 'message_authors']) {
    assert.ok(!serialized.includes(forbidden), `prompt body must not contain ${forbidden}`);
  }
});

/* --------------------------------------------------- 4. localized copy */

test('mobile copy keys exist in both languages', () => {
  setLang('zh');
  assert.equal(t('mobile.chat.authorBadge', { label: '小明' }), '小明 · 发送人');
  assert.equal(t('mobile.chat.authorBy', { label: '小明' }), '由 小明 发送');
  assert.equal(t('mobile.chat.authorGuest'), '访客');
  assert.equal(t('mobile.chat.authorUnknown'), '未知');
  setLang('en');
  assert.equal(t('mobile.chat.authorBadge', { label: 'Ming' }), 'Ming · Sender');
  assert.equal(t('mobile.chat.authorBy', { label: 'Ming' }), 'Sent by Ming');
  assert.equal(t('mobile.chat.authorGuest'), 'Guest');
  assert.equal(t('mobile.chat.authorUnknown'), 'Unknown');
  setLang('zh');
});
