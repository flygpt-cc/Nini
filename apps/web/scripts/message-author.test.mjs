#!/usr/bin/env node
/**
 * Message author badge (T817) — web side, no browser.
 *
 *   node apps/web/scripts/message-author.test.mjs
 *
 * Contract §44 (T816): a shared session can carry `message.author` from the
 * host, from one or more paired guests, or `unknown` (pre-v14 / unattributable).
 * The UI rule is deliberately narrow:
 *
 *   1. `guest` renders 「label · 发送人」 above the bubble;
 *   2. `host` and `unknown` never render — *except* an explicit `unknown` on a
 *      user row in a session that really has guest messages (then 「未知 · 发送人」,
 *      so the unknown speaker is not silently mistaken for the host);
 *   3. a legacy daemon that omits `author` renders nothing at all (no unknown
 *      badge), even if some other row has a guest;
 *   4. an assistant row never gets a badge;
 *   5. a pairing id hashes to a fixed hue palette (stable across renders, never
 *      random), so two pairings in one session get different colours;
 *   6. labels over 12 characters truncate with an ellipsis; the full label
 *      survives in the title / aria-label 「由 X 发送」;
 *   7. the prompt body never carries `author` / `label` — identity is for
 *      humans, never for the model.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { compileForNode, webDir } from './lib/compile-ts.mjs';

const srcDir = path.join(webDir, 'src');

const build = await compileForNode(
  [
    path.join(srcDir, 'lib/messageAuthor.ts'),
    path.join(srcDir, 'lib/parse.ts'),
    path.join(srcDir, 'lib/steer.ts'),
  ],
  'nini-web-message-author-',
);
test.after(() => build.cleanup());

const {
  AUTHOR_HUES,
  AUTHOR_LABEL_MAX,
  authorBadgeOf,
  authorHue,
  parseMessageAuthor,
  sessionHasGuestAuthor,
  truncateAuthorLabel,
} = await build.load('lib/messageAuthor.js');
const { parseMessage } = await build.load('lib/parse.js');
const { buildPromptBody } = await build.load('lib/steer.js');
const { setLang, t } = await import(pathToFileURL(path.join(srcDir, 'lib/i18n.ts')).href);

/* --------------------------------------------- 1. parsing `message.author` */

test('parseMessage keeps guest/host/unknown and treats an absent author as legacy', () => {
  const base = {
    id: 'msg_1',
    session: 'ses_1',
    role: 'user',
    created_at: '2026-12-14T00:00:00.000Z',
  };
  const guest = parseMessage({
    ...base,
    author: { kind: 'guest', id: 'pair_a', label: 'Jerry 的 iPhone' },
  });
  assert.deepEqual(guest.author, {
    kind: 'guest',
    id: 'pair_a',
    label: 'Jerry 的 iPhone',
  });

  const host = parseMessage({ ...base, author: { kind: 'host', id: 'ignored', label: 'x' } });
  assert.deepEqual(host.author, { kind: 'host' }, 'host carries no id/label');

  const unknown = parseMessage({ ...base, author: { kind: 'unknown' } });
  assert.deepEqual(unknown.author, { kind: 'unknown' });

  const legacy = parseMessage(base);
  assert.equal(legacy.author, undefined, 'old daemon omits author → undefined, not unknown');

  const bogusKind = parseMessage({ ...base, author: { kind: 'robot', id: 'x' } });
  assert.equal(bogusKind.author, undefined, 'an unknown kind is dropped, not guessed');
  const bogusShape = parseMessage({ ...base, author: 'guest' });
  assert.equal(bogusShape.author, undefined, 'a non-object author is ignored');

  assert.equal(parseMessageAuthor({ kind: 'guest' }).kind, 'guest');
  assert.equal(parseMessageAuthor(null), undefined);
});

test('null id/label on author are tolerated: parse drops nulls, no crash, no false badge', () => {
  const base = {
    id: 'msg_1',
    session: 'ses_1',
    role: 'user',
    created_at: '2026-12-14T00:00:00.000Z',
  };
  const guestNulls = parseMessage({ ...base, author: { kind: 'guest', id: null, label: null } });
  assert.deepEqual(guestNulls.author, { kind: 'guest' });
  const guestIdOnly = parseMessage({
    ...base,
    author: { kind: 'guest', id: null, label: '访客 A' },
  });
  assert.deepEqual(guestIdOnly.author, { kind: 'guest', label: '访客 A' });
  const hostNulls = parseMessage({ ...base, author: { kind: 'host', id: null, label: null } });
  assert.deepEqual(hostNulls.author, { kind: 'host' });

  const badgeNulls = authorBadgeOf({
    role: 'user',
    author: { kind: 'guest', id: null, label: null },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  assert.equal(badgeNulls.kind, 'guest');
  assert.equal(badgeNulls.fullLabel, '访客');
  assert.equal(badgeNulls.hue, authorHue(''), 'a null key hashes the empty string, never throws');
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: { kind: 'host', id: null, label: null },
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
    'host with null id/label never renders a badge',
  );
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: { kind: 'unknown', id: null, label: null },
      sessionHasGuest: false,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
    'unknown with null id/label stays bare when the session has no guests',
  );
});

/* --------------------------------------------------- 2. badge visibility */

test('only guest rows show a badge; host, assistant and legacy stay bare', () => {
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: { kind: 'guest', id: 'pair_a', label: '访客 A' },
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }).kind,
    'guest',
  );
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: { kind: 'host' },
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
  );
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: { kind: 'unknown' },
      sessionHasGuest: false,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
    'unknown without any guest in the session is not a badge',
  );
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: undefined,
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
    'legacy daemon (no author) never renders even if the session has guests',
  );
  assert.equal(
    authorBadgeOf({
      role: 'user',
      author: { kind: 'robot' },
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
    'an unknown/malformed author kind is dropped, never drawn as guest',
  );
  assert.equal(
    authorBadgeOf({
      role: 'assistant',
      author: { kind: 'guest', id: 'pair_a', label: '访客 A' },
      sessionHasGuest: true,
      fallbackGuest: '访客',
      fallbackUnknown: '未知',
    }),
    null,
    'assistant rows never carry a sender badge',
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
    'unknown fallback must not leak onto assistant rows',
  );
});

test('unknown is shown only when a user row is unknown AND the session has guests', () => {
  const unknown = authorBadgeOf({
    role: 'user',
    author: { kind: 'unknown' },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  assert.deepEqual(
    { kind: unknown.kind, fullLabel: unknown.fullLabel, hue: unknown.hue },
    { kind: 'unknown', fullLabel: '未知', hue: null },
  );

  assert.equal(
    sessionHasGuestAuthor([
      { role: 'assistant', author: { kind: 'guest', id: 'p', label: 'x' } },
      { role: 'user', author: { kind: 'host' } },
      { role: 'user', author: { kind: 'unknown' } },
    ]),
    false,
    'only user guest messages count',
  );
  assert.equal(
    sessionHasGuestAuthor([
      { role: 'assistant', author: { kind: 'unknown' } },
      { role: 'user', author: { kind: 'guest', id: 'p', label: 'x' } },
    ]),
    true,
  );
});

test('a guest with no label falls back to the localized guest word', () => {
  const badge = authorBadgeOf({
    role: 'user',
    author: { kind: 'guest', id: 'pair_x' },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  assert.equal(badge.fullLabel, '访客');
  assert.equal(badge.shortLabel, '访客');
});

/* ------------------------------------------------------ 3. stable hue */

test('pairing hue is a pure hash into the fixed palette — stable, never random', () => {
  assert.ok(Array.isArray(AUTHOR_HUES) && AUTHOR_HUES.length >= 4, 'fixed palette required');
  const first = authorHue('pair_a');
  assert.equal(authorHue('pair_a'), first, 'same pairing id always maps to the same hue');
  assert.ok(AUTHOR_HUES.includes(first), 'hue comes from the fixed palette');
  const hues = new Set(['pair_a', 'pair_b', 'pair_c', 'pair_d'].map((id) => authorHue(id)));
  assert.ok(hues.size >= 2, 'distinct pairings spread over the palette');

  const badgeA = authorBadgeOf({
    role: 'user',
    author: { kind: 'guest', id: 'pair_a', label: 'A' },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  const badgeB = authorBadgeOf({
    role: 'user',
    author: { kind: 'guest', id: 'pair_b', label: 'B' },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  assert.equal(badgeA.hue, authorHue('pair_a'));
  assert.equal(badgeB.hue, authorHue('pair_b'));

  const source = readFileSync(path.join(srcDir, 'lib/messageAuthor.ts'), 'utf8');
  assert.doesNotMatch(source, /Math\.random/, 'hue must never be random');
});

/* ----------------------------------------------------- 4. label truncation */

test('labels over 12 characters truncate with an ellipsis; full label stays intact', () => {
  assert.equal(AUTHOR_LABEL_MAX, 12);
  const twelve = '一二三四五六七八九十一二';
  assert.equal([...twelve].length, 12);
  assert.equal(truncateAuthorLabel(twelve), twelve);
  assert.equal(truncateAuthorLabel(`${twelve}三`), `${twelve}…`);
  assert.equal(truncateAuthorLabel('  trimmed  '), 'trimmed');

  const longLabel = '海外合作方东京办公室访客甲';
  assert.ok([...longLabel].length > 12);
  const badge = authorBadgeOf({
    role: 'user',
    author: { kind: 'guest', id: 'pair_long', label: longLabel },
    sessionHasGuest: true,
    fallbackGuest: '访客',
    fallbackUnknown: '未知',
  });
  assert.equal(badge.fullLabel, longLabel);
  assert.equal(badge.shortLabel, `${longLabel.slice(0, 12)}…`);
  assert.equal([...badge.shortLabel].length, 13);
});

/* -------------------------------------- 5. prompt body carries no author */

test('the prompt body never puts author / label / pairing identity on the wire', () => {
  const body = buildPromptBody({
    text: '帮我看下这个报错',
    attachments: [{ name: 'a.png', id: 'att_1' }],
    priority: true,
    delivery: 'steer',
    clientRequestId: 'req_1',
  });
  assert.deepEqual(Object.keys(body).sort(), [
    'attachments',
    'client_request_id',
    'delivery',
    'priority',
    'queue',
    'text',
  ]);
  const serialized = JSON.stringify(body);
  for (const forbidden of ['author', 'label', 'pairing', 'actor_kind', 'message_authors']) {
    assert.ok(!serialized.includes(forbidden), `prompt body must not contain ${forbidden}`);
  }
  // Even a message that *has* an author only contributes its text to the body.
  const parsed = parseMessage({
    id: 'msg_guest',
    session: 'ses_1',
    role: 'user',
    created_at: '2026-12-14T00:00:00.000Z',
    author: { kind: 'guest', id: 'pair_a', label: '访客 A' },
  });
  const fromParsed = buildPromptBody({
    text: 'hi',
    clientRequestId: 'req_2',
  });
  assert.ok(parsed.author && parsed.author.kind === 'guest');
  assert.ok(!JSON.stringify(fromParsed).includes('author'));
  assert.ok(!JSON.stringify(fromParsed).includes('访客 A'));
});

/* --------------------------------------------- 6. UI wiring + copy keys */

test('the chat header renders the badge with title/aria label and keeps it inert', () => {
  const chatView = readFileSync(path.join(srcDir, 'components/ChatView.tsx'), 'utf8');
  const css = readFileSync(path.join(srcDir, 'index.css'), 'utf8');
  assert.match(chatView, /authorBadgeOf\(/);
  assert.match(chatView, /className="msg-author"/);
  assert.match(chatView, /title=\{badgeTitle\}/);
  assert.match(chatView, /aria-label=\{badgeTitle\}/);
  assert.match(chatView, /data-author-kind=\{authorBadge\.kind\}/);
  // The badge is a plain span, not a button — tap targets for copy stay intact.
  const badgeLine = chatView.slice(
    chatView.indexOf('className="msg-author"'),
    chatView.indexOf('className="msg-author"') + 900,
  );
  assert.match(
    chatView.slice(
      chatView.lastIndexOf('<', chatView.indexOf('className="msg-author"')),
      chatView.indexOf('className="msg-author"') + 2,
    ),
    /<span/,
  );
  assert.doesNotMatch(
    badgeLine.slice(0, badgeLine.indexOf('>') + 1),
    /onClick|role="button"|tabIndex/,
  );
  assert.match(css, /\.msg-author\s*\{/);
  assert.match(css, /--author-hue/);
});

test('the two new copy keys exist in both languages', () => {
  setLang('zh');
  assert.equal(t('chat.author.badge', { label: '小明' }), '小明 · 发送人');
  assert.equal(t('chat.author.by', { label: '小明' }), '由 小明 发送');
  assert.equal(t('chat.author.guest'), '访客');
  assert.equal(t('chat.author.unknown'), '未知');
  setLang('en');
  assert.equal(t('chat.author.badge', { label: 'Ming' }), 'Ming · Sender');
  assert.equal(t('chat.author.by', { label: 'Ming' }), 'Sent by Ming');
  assert.equal(t('chat.author.guest'), 'Guest');
  assert.equal(t('chat.author.unknown'), 'Unknown');
  setLang('zh');
});
