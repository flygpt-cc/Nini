#!/usr/bin/env node
/**
 * Turn checkpoints (contract §34) — reducer + copy + affordances.
 *
 *   node apps/mobile/scripts/checkpoint.test.mjs
 *
 * What must hold:
 *
 *   1. `turn.checkpoint` is stored per session and trimmed to the newest 20;
 *      a replayed frame (same message + attempt) never double-counts;
 *   2. the marker copy is `↳ 已自动继续 ×N` (en: `↳ auto-continued ×N`) and the
 *      exhausted bar names the budget that fired (token / time / step cap) and
 *      never reads 「已自动继续 0 次」;
 *   3. the `继续` button sends the prompt through `sendPrompt` — it is never
 *      fired automatically;
 *   4. an older service (no `turn.checkpoint`, `turn.finished{completed}`)
 *      leaves no marker and no bar, and does not throw;
 *   5. `dropSession` drops the traces with the transcript.
 *
 * `src/store/checkpoints.ts` is dependency-free apart from `t()`, but the
 * reducer imports `src/api/types.ts` which *re-exports* `PROTOCOL_VERSION` from
 * `@nini/sdk-ts` at runtime — so both are emitted with the workspace `tsc`
 * first and the SDK's one constant is stubbed inside the temp dir (same trick
 * as `permission-policy.test.mjs`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileDir = path.resolve(here, '..');
const repoRoot = path.resolve(mobileDir, '../..');
const srcDir = path.join(mobileDir, 'src');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-mobile-checkpoint-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(srcDir, 'store/checkpoints.ts'),
    path.join(srcDir, 'store/reducer.ts'),
    path.join(srcDir, 'i18n.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

// The reducer only reads `PROTOCOL_VERSION` from the SDK at runtime.
const sdkDir = path.join(outDir, 'node_modules', '@nini', 'sdk-ts');
mkdirSync(sdkDir, { recursive: true });
writeFileSync(
  path.join(sdkDir, 'index.js'),
  'exports.PROTOCOL_VERSION = 1;\n' +
    'exports.SEQ_SHARED_FRAMES = new Set(["server.hello", "server.heartbeat", "ack", "error", "resync.required"]);\n',
);

const checkpoints = await import(
  pathToFileURL(path.join(outDir, 'store/checkpoints.js')).href
);
const { applyEvent, dropSession, initialChatState } = await import(
  pathToFileURL(path.join(outDir, 'store/reducer.js')).href
);
const { setLang, t } = await import(pathToFileURL(path.join(outDir, 'i18n.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

const {
  CHECKPOINT_LIMIT,
  appendCheckpoint,
  checkpointContinuePrompt,
  checkpointCountFor,
  checkpointExhaustedText,
  checkpointMarkerText,
  parseCheckpoint,
  parseExhausted,
} = checkpoints;

let seq = 0;
function event(type, data, session = 'ses_1') {
  seq += 1;
  return { v: 1, seq, ts: '2026-12-04T10:00:00.000Z', type, session, data };
}

const checkpoint = (messageId, attempt, extra = {}) => ({
  message_id: messageId,
  step: 32 * attempt,
  attempt,
  max_auto_continues: 3,
  auto: true,
  tokens_used: 82000,
  elapsed_ms: 540000,
  ...extra,
});

/* ------------------------------------------------------- 1. write + trim */

test('checkpoints are appended per (message, attempt) and trimmed to 20', () => {
  assert.equal(CHECKPOINT_LIMIT, 20);
  let list = [];
  for (let attempt = 1; attempt <= 25; attempt += 1) {
    list = appendCheckpoint(list, parseCheckpoint(checkpoint('msg_a', attempt)));
  }
  assert.equal(list.length, CHECKPOINT_LIMIT);
  // Oldest five fell off the front, newest attempt is the last row.
  assert.equal(list[0].attempt, 6);
  assert.equal(list[list.length - 1].attempt, 25);

  // A `since=` replay of the same frame replaces, never duplicates.
  const replayed = appendCheckpoint(list, parseCheckpoint(checkpoint('msg_a', 25)));
  assert.equal(replayed.length, list.length);
  assert.equal(checkpointCountFor(replayed, 'msg_a'), 25);
  assert.equal(checkpointCountFor(replayed, 'msg_other'), 0);
});

test('parseCheckpoint rejects rows the UI cannot place', () => {
  assert.equal(parseCheckpoint(null), null);
  assert.equal(parseCheckpoint({ attempt: 2 }), null); // no message id
  assert.equal(parseCheckpoint({ message_id: 'm', attempt: 0 }), null);
  assert.equal(parseCheckpoint({ message_id: 'm', attempt: 'two' }), null);
  const parsed = parseCheckpoint({ message_id: 'm', attempt: 2, step: 64, junk: true });
  assert.deepEqual(parsed, { message_id: 'm', attempt: 2, step: 64 });
});

/* ------------------------------------------------------------- 2. copy */

test('marker and bar copy are paired zh/en', () => {
  setLang('zh');
  assert.equal(checkpointMarkerText(2), '↳ 已自动继续 ×2');
  assert.equal(checkpointContinuePrompt(), '继续');
  setLang('en');
  assert.equal(checkpointMarkerText(2), '↳ auto-continued ×2');
  assert.equal(checkpointContinuePrompt(), 'Continue');
});

/* ------------------------------------------- 2b. the four budget branches */

const pause = (fields = {}) => ({
  message_id: 'msg_a',
  checkpoints: 0,
  steps: 18,
  budget_hit: null,
  tokens_used: 402113,
  budget: 400000,
  ...fields,
});

test('token budget (attempt 0) names used/budget with thousands separators', () => {
  setLang('zh');
  assert.equal(
    checkpointExhaustedText(pause({ budget_hit: 'tokens' })),
    '本回合共 18 步，达到 token 预算（402,113/400,000）。发送「继续」会重置预算，或把任务拆小。',
  );
  setLang('en');
  assert.equal(
    checkpointExhaustedText(pause({ budget_hit: 'tokens' })),
    'This turn ran 18 steps and hit the token budget (402,113/400,000). Send “continue” to reset the budget, or split the task.',
  );
});

test('time budget (attempt 0) renders whole minutes from seconds', () => {
  setLang('zh');
  assert.equal(
    checkpointExhaustedText(pause({ budget_hit: 'seconds', budget: 1800 })),
    '本回合共 18 步，达到单回合时间预算（30 分钟）。发送「继续」会重置预算，或把任务拆小。',
  );
  setLang('en');
  assert.equal(
    checkpointExhaustedText(pause({ budget_hit: 'seconds', budget: 1800 })),
    'This turn ran 18 steps and hit the single-turn time budget (30 min). Send “continue” to reset the budget, or split the task.',
  );
});

test('no budget (attempt 0) reads 达到上限 and never says 已自动继续 0 次', () => {
  setLang('zh');
  const zh = checkpointExhaustedText(pause({ budget_hit: null }));
  assert.equal(zh, '本回合共 18 步，达到上限。发送「继续」可以接着做，或把任务拆小。');
  assert.doesNotMatch(zh, /自动继续 0 次/);
  setLang('en');
  const en = checkpointExhaustedText(pause({ budget_hit: null }));
  assert.equal(
    en,
    'This turn ran 18 steps and hit the limit. Send “continue” to keep going, or split the task.',
  );
  assert.doesNotMatch(en, /0 time/);
});

test('attempt > 0 states the auto-continues and the step total', () => {
  setLang('zh');
  assert.equal(
    checkpointExhaustedText(pause({ checkpoints: 2 })),
    '本回合已自动继续 2 次（共 18 步），达到上限。发送「继续」可以接着做，或把任务拆小。',
  );
  setLang('en');
  assert.equal(
    checkpointExhaustedText(pause({ checkpoints: 2 })),
    'This turn auto-continued 2 time(s) over 18 steps and hit the limit. Send “continue” to keep going, or split the task.',
  );
  setLang(null);
});

test('an older service without steps/budget degrades to 达到上限', () => {
  setLang('zh');
  // What a pre-0.3.1 `turn.finished{reason:"checkpoint_exhausted"}` narrows to.
  const legacy = parseExhausted({ reason: 'checkpoint_exhausted', message_id: 'm' });
  assert.deepEqual(legacy, {
    message_id: 'm',
    checkpoints: 0,
    steps: 0,
    budget_hit: null,
    tokens_used: 0,
    budget: null,
  });
  assert.equal(
    checkpointExhaustedText(legacy),
    '达到上限。发送「继续」可以接着做，或把任务拆小。',
  );
  // Nothing to render before a pause exists.
  assert.equal(checkpointExhaustedText(null), '');
  setLang(null);
});

test('parseExhausted folds the 0.3.1 fields and tolerates attempt/iterations', () => {
  assert.deepEqual(
    parseExhausted({
      reason: 'checkpoint_exhausted',
      message_id: 'm',
      steps: 18,
      iterations: 32,
      budget_hit: 'tokens',
      tokens_used: 402113,
      budget: 400000,
    }),
    {
      message_id: 'm',
      checkpoints: 0,
      steps: 18,
      budget_hit: 'tokens',
      tokens_used: 402113,
      budget: 400000,
    },
  );
  // A service that only sends `attempt` (no `checkpoints`) still counts them.
  assert.equal(parseExhausted({ reason: 'checkpoint_exhausted', attempt: 3 }).checkpoints, 3);
  // An unknown budget value is not mistaken for a budget hit.
  assert.equal(parseExhausted({ reason: 'checkpoint_exhausted', budget_hit: 'cpu' }).budget_hit, null);
});

/* --------------------------------------------------------- 3. reducer */

test('the reducer records checkpoints and the exhausted end per session', () => {
  let state = initialChatState;
  state = applyEvent(
    state,
    event('message.created', {
      message: {
        id: 'msg_assistant',
        session: 'ses_1',
        role: 'assistant',
        created_at: '2026-12-04T10:00:01.000Z',
      },
    }),
  );
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    state = applyEvent(state, event('turn.checkpoint', checkpoint('msg_assistant', attempt)));
  }
  assert.equal(state.checkpoints.ses_1.length, 2);
  // The envelope's session names the row even before the message is known.
  state = applyEvent(
    state,
    event(
      'turn.checkpoint',
      checkpoint('msg_unknown', 1),
      'ses_2',
    ),
  );
  assert.equal(state.checkpoints.ses_2.length, 1);

  state = applyEvent(
    state,
    event('turn.finished', {
      message_id: 'msg_assistant',
      reason: 'checkpoint_exhausted',
      checkpoints: 2,
      steps: 48,
      budget_hit: 'tokens',
      tokens_used: 402113,
      budget: 400000,
    }),
  );
  const pause = state.checkpointExhausted.ses_1;
  assert.equal(pause.message_id, 'msg_assistant');
  assert.equal(pause.checkpoints, 2);
  assert.equal(pause.steps, 48);
  assert.equal(pause.budget_hit, 'tokens');
  assert.equal(pause.tokens_used, 402113);
  assert.equal(pause.budget, 400000);

  // A new user message resumes the turn: the bar is stale from here on.
  state = applyEvent(
    state,
    event('message.created', {
      message: {
        id: 'msg_user_2',
        session: 'ses_1',
        role: 'user',
        created_at: '2026-12-04T10:05:00.000Z',
      },
    }),
  );
  assert.equal(state.checkpointExhausted.ses_1, undefined);
  // …and the marker under the old message survives (it is history).
  assert.equal(state.checkpoints.ses_1.length, 2);

  // Dropping the session drops its traces too.
  state = dropSession(state, 'ses_1');
  assert.equal(state.checkpoints.ses_1, undefined);
  assert.equal(state.checkpointExhausted.ses_1, undefined);
});

test('an old service renders nothing: no marker, no bar, no throw', () => {
  let state = initialChatState;
  state = applyEvent(
    state,
    event('message.created', {
      message: {
        id: 'msg_assistant',
        session: 'ses_1',
        role: 'assistant',
        created_at: '2026-12-04T10:00:01.000Z',
      },
    }),
  );
  state = applyEvent(
    state,
    event('turn.finished', { message_id: 'msg_assistant', reason: 'completed', steps: 4 }),
  );
  assert.deepEqual(state.checkpoints, {});
  assert.deepEqual(state.checkpointExhausted, {});
  assert.equal(checkpointCountFor([], 'msg_assistant'), 0);
  assert.equal(parseExhausted({ reason: 'completed' }), null);
  // Unknown payloads never become an "exhausted" bar.
  assert.equal(parseExhausted({ reason: 'checkpoint_exhausted' })?.checkpoints, 0);
});

/* ------------------------------------------- 4. affordances (source) */

test('继续 is offered by a button that calls sendPrompt — never auto-sent', () => {
  const chat = readFileSync(path.join(srcDir, 'screens', 'ChatScreen.tsx'), 'utf8');
  // The handler is a user gesture on the bar…
  assert.match(chat, /onContinue=\{\(\) => void continueStoppedTurn\(\)\}/);
  // …and it reuses the standard send path with the localized prompt.
  assert.match(chat, /await sendPrompt\(sessionId, checkpointContinuePrompt\(\)\);/);
  assert.ok(t('mobile.checkpoint.continueAria').length > 0);
  // The marker is painted from the per-session traces (0 → component no-ops).
  assert.match(chat, /<CheckpointMarker count=\{checkpointCounts\.get\(item\.id\) \?\? 0\} \/>/);
  // A checkpoint event changes no message, so the virtualised list needs the
  // count signature in `extraData` or the cached row never repaints.
  assert.match(chat, /const checkpointSignature = useMemo/);
  // ADR-0007 appends the steer-chip signature (and its one-second tick) after
  // the checkpoint one: a `turn.steered` touches no message either, so its chip
  // needs the same repaint hook. The checkpoint part stays first and unchanged.
  assert.match(
    chat,
    /extraData=\{`\$\{lang\}\|\$\{checkpointSignature\}\|\$\{steerSignature\}\|\$\{steerTick\}\|\$\{loopState\?\.round \?\? 0\}/,
  );

  const bar = readFileSync(path.join(srcDir, 'components', 'CheckpointBar.tsx'), 'utf8');
  assert.match(bar, /onPress=\{onContinue\}/);
  assert.doesNotMatch(bar, /sendPrompt|useEffect/);
  // `attempt == 0` (a budget stopped the turn before any auto-continue) still
  // renders the bar: the old `count <= 0 → null` guard is what hid the truth.
  assert.doesNotMatch(bar, /count\s*<=\s*0/, 'the bar must not be hidden on attempt 0');
  assert.match(bar, /if \(!exhausted\) return null;/);
  assert.match(chat, /exhausted=\{checkpointStopped\}/);

  const marker = readFileSync(path.join(srcDir, 'components', 'CheckpointMarker.tsx'), 'utf8');
  assert.match(marker, /if \(!Number\.isFinite\(count\) \|\| count < 1\) return null;/);
});
