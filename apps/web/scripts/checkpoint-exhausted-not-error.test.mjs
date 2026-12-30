#!/usr/bin/env node
/**
 * §34 checkpoint pause is NOT a failure (web).
 *
 *   node apps/web/scripts/checkpoint-exhausted-not-error.test.mjs
 *
 * The engine persists `data.error = "checkpoint_exhausted"` (legacy
 * `max_iterations`) when a turn pauses at the checkpoint ceiling, together with
 * the prose notice and the 「继续」 banner. The console must not render that as a
 * red `✕ 失败 · checkpoint_exhausted` row (`.msg-failed`) or as 「本轮失败」
 * (`.turn-error`) — users read it as a crash. Real failures (`http_error`, …)
 * keep the existing red rows.
 *
 * Pinned here:
 *   1. `isCheckpointPauseCode` only matches the two pause codes (trimmed);
 *   2. `MessageRow` gates the `.msg-failed` row on the filtered code;
 *   3. `TurnErrorRow` branches to the neutral `.turn-paused` row for pause codes
 *      and keeps `.turn-error` for real failures;
 *   4. the zh/en copy exists and never says 失败 / Failed for a pause;
 *   5. the `.turn-paused` CSS uses the amber `--warn` palette, never `--err`.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, '..');
const SRC = path.join(WEB, 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const build = await compileForNode([path.join(SRC, 'lib/checkpoint.ts')], 'nini-ckpt-not-error-');
const { CHECKPOINT_PAUSE_CODES, isCheckpointPauseCode } = await build.load('lib/checkpoint.js');
const { setLang, t } = await build.load('lib/i18n.js');

test.after(() => build.cleanup());

test('isCheckpointPauseCode matches only the §34 pause codes', () => {
  assert.deepEqual([...CHECKPOINT_PAUSE_CODES], ['checkpoint_exhausted', 'max_iterations']);
  assert.equal(isCheckpointPauseCode('checkpoint_exhausted'), true);
  assert.equal(isCheckpointPauseCode('max_iterations'), true);
  assert.equal(isCheckpointPauseCode(' checkpoint_exhausted '), true);
  for (const real of ['http_error', 'rate_limit', 'error', '', null, undefined]) {
    assert.equal(isCheckpointPauseCode(real), false, `${String(real)} is a real failure`);
  }
});

test('MessageRow skips the red msg-failed row for checkpoint pause codes', () => {
  const chatView = read('components/ChatView.tsx');
  assert.ok(
    chatView.includes(
      'message.data?.error && !isCheckpointPauseCode(message.data.error) ? message.data.error : null',
    ),
    'MessageRow filters pause codes out of failedError',
  );
  assert.ok(
    chatView.includes('data-msg-error={failedError}'),
    'msg-failed renders the filtered failedError',
  );
  assert.ok(!chatView.includes('data-msg-error={message.data.error}'));
  assert.ok(chatView.includes('{failedError && ('));
  // Real failures still render the red row with chat.turn.error.afterBody.
  assert.ok(chatView.includes("t('chat.turn.error.afterBody', { code: failedError })"));
});

test('TurnErrorRow renders a neutral paused row, not 本轮失败', () => {
  const chatView = read('components/ChatView.tsx');
  const start = chatView.indexOf('const TurnErrorRow');
  const end = chatView.indexOf('const MessageRow', start);
  assert.ok(start > 0 && end > start, 'TurnErrorRow slice found');
  const row = chatView.slice(start, end);

  const pauseGuard = row.indexOf('if (isCheckpointPauseCode(code))');
  const errorRow = row.indexOf('className="turn-error"');
  assert.ok(pauseGuard > 0, 'TurnErrorRow guards pause codes');
  assert.ok(errorRow > pauseGuard, 'the pause branch comes before the error row');
  const pauseBranch = row.slice(pauseGuard, errorRow);
  assert.ok(pauseBranch.includes('className="turn-paused"'));
  assert.ok(pauseBranch.includes('data-turn-paused={code}'));
  assert.ok(!pauseBranch.includes('data-turn-error'), 'pause row must not carry data-turn-error');
  assert.ok(!pauseBranch.includes('chat.turn.error'), 'pause copy is not failure copy');
  assert.ok(pauseBranch.includes("t('chat.turn.paused.title')"));
  assert.ok(pauseBranch.includes("t('chat.turn.paused.detail')"));
  // The real failure branch keeps its original markup/copy.
  assert.ok(row.includes('data-turn-error={code}'));
  assert.ok(row.includes("t('chat.turn.error.title')"));
  assert.ok(row.includes("t('chat.turn.error.detail', { code, model })"));
});

test('pause copy exists in zh/en and never says failure', () => {
  setLang('zh');
  const zhTitle = t('chat.turn.paused.title');
  const zhDetail = t('chat.turn.paused.detail');
  assert.ok(zhTitle.includes('上限'));
  assert.ok(zhDetail.includes('继续'));
  assert.ok(!zhTitle.includes('失败') && !zhDetail.includes('失败'));

  setLang('en');
  const enTitle = t('chat.turn.paused.title');
  const enDetail = t('chat.turn.paused.detail');
  assert.ok(enTitle.includes('limit'));
  assert.ok(enDetail.includes('Continue'));
  assert.ok(!/fail/i.test(enTitle) && !/fail/i.test(enDetail));
  setLang('zh');

  // Existing failure copy stays intact for real errors.
  assert.equal(t('chat.turn.error.title'), '本轮失败');
});

test('.turn-paused CSS is amber (--warn), never the red --err palette', () => {
  const css = read('index.css');
  const start = css.indexOf('.turn-paused {');
  assert.ok(start >= 0, '.turn-paused rule exists');
  const end = css.indexOf('}', start);
  const rule = css.slice(start, end + 1);
  assert.match(rule, /--warn/);
  assert.doesNotMatch(rule, /--err\b/);
  assert.match(css, /\.turn-paused-title \{[^}]*--warn/);
  assert.doesNotMatch(css, /\.turn-paused-title \{[^}]*--err/);
  // Existing red rules stay for real failures.
  assert.match(css, /\.turn-error \{[^}]*--err/);
  assert.match(css, /\.msg-failed \{[^}]*--err/);
});
