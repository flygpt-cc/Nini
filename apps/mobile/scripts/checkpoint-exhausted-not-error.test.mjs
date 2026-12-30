#!/usr/bin/env node
/**
 * §34 checkpoint pause is NOT a failure (mobile).
 *
 *   node apps/mobile/scripts/checkpoint-exhausted-not-error.test.mjs
 *
 * A turn that pauses at the checkpoint ceiling persists
 * `data.error = "checkpoint_exhausted"` (legacy `max_iterations`) alongside the
 * prose notice, and the phone already shows the 「继续」 CheckpointBar. The red
 * `失败 · checkpoint_exhausted` bubble line (MessageBubble) and the 「本轮失败」
 * row (ErrorRow) must be skipped in favour of a neutral amber paused row; real
 * failures (`http_error`, …) keep the existing error rendering.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, '..', 'src');
const read = (rel) => readFileSync(path.join(SRC, rel), 'utf8');

const entries = await import(pathToFileURL(path.join(SRC, 'transcript/entries.ts')).href);
const { isCheckpointPauseCode, messageErrorOf } = entries;

test('isCheckpointPauseCode matches only the §34 pause codes', () => {
  assert.deepEqual([...entries.CHECKPOINT_PAUSE_CODES], ['checkpoint_exhausted', 'max_iterations']);
  assert.equal(isCheckpointPauseCode('checkpoint_exhausted'), true);
  assert.equal(isCheckpointPauseCode('max_iterations'), true);
  assert.equal(isCheckpointPauseCode(' checkpoint_exhausted '), true);
  for (const real of ['http_error', 'rate_limit', 'error', '', null, undefined]) {
    assert.equal(isCheckpointPauseCode(real), false, `${String(real)} is a real failure`);
  }
  assert.equal(
    messageErrorOf({ id: 'm', data: { error: 'checkpoint_exhausted' } }),
    'checkpoint_exhausted',
  );
});

test('MessageBubble skips the red failed row for checkpoint pause codes', () => {
  const bubble = read('components/MessageBubble.tsx');
  assert.ok(bubble.includes('isCheckpointPauseCode(rawFailedCode)'));
  assert.ok(
    bubble.includes(
      'const failedCode = rawFailedCode && !isCheckpointPauseCode(rawFailedCode) ? rawFailedCode : null',
    ),
  );
  // Real failures still render the red afterBody row.
  assert.ok(bubble.includes('testID={`message-failed-${message.id}`}'));
  assert.ok(bubble.includes("t('mobile.error.afterBody', { code: failedCode })"));
});

test('ErrorRow renders a neutral paused row, not 本轮失败', () => {
  const row = read('components/ErrorRow.tsx');
  const pauseGuard = row.indexOf('if (isCheckpointPauseCode(block.code))');
  const errorRow = row.indexOf('testID="transcript-error-row"');
  assert.ok(pauseGuard > 0, 'ErrorRow guards pause codes');
  assert.ok(errorRow > pauseGuard, 'the pause branch comes before the error row');
  const pauseBranch = row.slice(pauseGuard, errorRow);
  assert.ok(pauseBranch.includes('testID="transcript-paused-row"'));
  assert.ok(pauseBranch.includes("t('mobile.turn.paused.title')"));
  assert.ok(pauseBranch.includes("t('mobile.turn.paused.detail')"));
  assert.ok(!pauseBranch.includes('mobile.error.turnFailed'), 'pause copy is not failure copy');
  assert.ok(!pauseBranch.includes('colors.error'), 'pause row uses amber, not error red');
  // Real failures keep the red row and its copy.
  assert.ok(row.includes("t('mobile.error.turnFailed')"));
  assert.ok(row.includes('{ color: colors.error }'));
});

test('pause copy exists in zh/en and never says failure', () => {
  const i18n = read('i18n.ts');
  for (const key of ['mobile.turn.paused.title', 'mobile.turn.paused.detail']) {
    assert.ok(i18n.includes(`'${key}'`), `${key} exists`);
  }
  const block = i18n.slice(i18n.indexOf("'mobile.turn.paused.title'"));
  assert.ok(block.includes('已达到本回合上限'));
  assert.ok(block.includes('可点下方「继续」接着做'));
  assert.ok(!/失败|fail/i.test(block.slice(0, block.indexOf('mobile.subagents.tail'))));
  // Existing failure copy stays intact.
  assert.ok(i18n.includes("'mobile.error.turnFailed'"));
  assert.ok(i18n.includes('本轮失败'));
  assert.ok(i18n.includes("'mobile.error.afterBody'"));
});
