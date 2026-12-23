#!/usr/bin/env node
/**
 * Turn-level running states on the phone (2026-12-07).
 *
 *   node apps/mobile/scripts/turn-status.test.mjs
 *
 * 用户要求原话：
 *   「不需要单步的进行状态、要有回合进行中的状态、模型对话流进行中的状态，
 *    明确的状态标识动效且醒目」
 *
 * So the header owns exactly two live states, and nothing prints per-step
 * progress any more:
 *
 *   streaming  任意消息 `status === 'streaming'`          → 模型输出中 · 双点
 *   running    session `status === 'running'`，无流式消息  → 回合进行中 · 旋转环
 *   idle       idle / done / error                        → 沿用现有状态文案
 *
 * Seven acceptance checks (plus placement / typography pins), same contract as
 * the web console: pure functions import directly, JSX is asserted from source
 * because node has no RN renderer.
 *
 *   1. 「第 N 步」 is gone from reasoning + steer copy;
 *   2. streaming → 模型输出中 + two breathing dots, second offset 300 ms;
 *   3. running without a streaming message → 回合进行中 + the ring;
 *   4. the two states are mutually exclusive (`streaming` wins);
 *   5. reduce motion: no loop, colour + word stay;
 *   6. the phase switch cross-fades for 150 ms;
 *   7. subagent / background tail rows keep the plain dot;
 *   8. the state lives in the header, never in the composer context bar;
 *   9. 12 pt / 600 / indigoText + 8 pt marks / 6 pt gap.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const MARK = 'src/components/RunningMark.tsx';
const STATUS = 'src/components/TurnStatus.tsx';
const CHAT = 'src/screens/ChatScreen.tsx';
const STEER = 'src/composer/steer-chip.ts';
const SUBAGENT = 'src/components/SubagentRow.tsx';
const BACKGROUND = 'src/components/BackgroundRow.tsx';
const CONTEXT_BAR = 'src/components/ContextBar.tsx';

const {
  RUNNING_RING_SPIN_MS,
  STREAMING_DOT_OFFSET_MS,
  TURN_STATUS_FONT_SIZE,
  TURN_STATUS_FONT_WEIGHT,
  TURN_STATUS_MARK_GAP,
  TURN_STATUS_MARK_SIZE,
  TURN_STATUS_TRANSITION_MS,
  turnPhase,
  turnStatusLabelKey,
} = await import(pathToFileURL(path.join(appRoot, 'src/transcript/turn-status.ts')).href);

const { reasoningMarkerLabel } = await import(
  pathToFileURL(path.join(appRoot, 'src/transcript/reasoning.ts')).href
);

const { MESSAGES, setLang, t } = await import(
  pathToFileURL(path.join(appRoot, 'src/i18n.ts')).href
);

/* ------------------------------------------------- 1. no per-step status */

test('no step counter: reasoning / steer copy never prints 第 N 步', () => {
  // The marker is the word and nothing else, whatever the step is.
  assert.equal(reasoningMarkerLabel({ word: '推理', step: 3 }), '推理');
  assert.equal(reasoningMarkerLabel({ word: 'reasoning' }), 'reasoning');

  // The steer chip no longer names a step either.
  assert.equal(MESSAGES['mobile.steer.consumed'].zh, '已插话');
  assert.equal(MESSAGES['mobile.steer.consumed'].en, 'Steered');
  assert.equal(MESSAGES['mobile.steer.pendingTools'], undefined);
  assert.equal(MESSAGES['mobile.reasoning.step'], undefined);

  // No remaining copy template paints a per-step line.
  for (const [key, entry] of Object.entries(MESSAGES)) {
    assert.doesNotMatch(entry.zh, /第 \{n\} 步|第 \{step\} 步/, key);
    assert.doesNotMatch(entry.en, /step \{n\}|step \{step\}/, key);
  }

  const steer = source(STEER);
  assert.doesNotMatch(steer, /mobile\.steer\.pendingTools/);
  assert.doesNotMatch(steer, /mobile\.steer\.consumed'[^\n]*step/);
});

/* --------------------------------------------- 2. streaming → 模型输出中 */

test('streaming: 模型输出中 with two breathing dots, second offset 300 ms', () => {
  setLang('zh');
  assert.equal(turnPhase([{ status: 'streaming' }], null), 'streaming');
  assert.equal(turnStatusLabelKey('streaming'), 'mobile.turn.streaming');
  assert.equal(t('mobile.turn.streaming'), '模型输出中');
  setLang('en');
  assert.equal(t('mobile.turn.streaming'), 'Streaming');
  setLang('zh');

  assert.equal(STREAMING_DOT_OFFSET_MS, 300);
  const status = source(STATUS);
  const branch = status.match(/shown === 'streaming' \? \(([\s\S]*?)\) : \(/);
  assert.ok(branch, 'the streaming branch must exist');
  assert.equal((branch[1].match(/<RunningMark/g) ?? []).length, 2, 'two dots');
  assert.match(branch[1], /delayMs=\{STREAMING_DOT_OFFSET_MS\}/);

  // The pair reuses the shared mark: 1.2 s breath = two 600 ms halves.
  const mark = source(MARK);
  assert.match(mark, /RUNNING_BREATH_MS = 600/);
  assert.match(mark, /RUNNING_BREATH_TROUGH = 0\.45/);
  assert.match(mark, /Animated\.loop/);
});

/* ------------------------------------------- 3. running → 回合进行中 + 环 */

test('running without a streaming message: 回合进行中 with the ring', () => {
  setLang('zh');
  assert.equal(turnPhase([{ status: 'completed' }], 'running'), 'running');
  assert.equal(turnStatusLabelKey('running'), 'mobile.turn.running');
  assert.equal(t('mobile.turn.running'), '回合进行中');
  setLang('en');
  assert.equal(t('mobile.turn.running'), 'Turn running');
  setLang('zh');

  assert.equal(RUNNING_RING_SPIN_MS, 1000);
  const status = source(STATUS);
  assert.match(status, /variant="ring"/);
  const mark = source(MARK);
  // One linear turn per second, on the shared component (no second spinner).
  assert.match(mark, /RUNNING_RING_SPIN_MS/);
  assert.match(mark, /easing: Easing\.linear/);
  assert.match(mark, /outputRange: \['0deg', '360deg'\]/);
  assert.match(mark, /borderTopColor: 'transparent'/);
});

/* ------------------------------------------------ 4. the states are exclusive */

test('mutually exclusive: streaming wins, running is the fallback', () => {
  const live = [{ status: 'streaming' }, { status: 'completed' }];
  // A streaming message beats the session row …
  assert.equal(turnPhase(live, 'running'), 'streaming');
  assert.equal(turnPhase(live, 'idle'), 'streaming');
  // … and without one, only a running session is a live turn.
  assert.equal(turnPhase([{ status: 'completed' }], 'running'), 'running');
  assert.equal(turnPhase([], 'running'), 'running');
  assert.equal(turnPhase([], 'idle'), 'idle');
  assert.equal(turnPhase([], 'error'), 'idle');
  assert.equal(turnPhase([], null), 'idle');

  // T1382: the header no longer renders TurnStatus at all (the floating pill
  // is the only live-turn mark); the phase functions above stay as logic.
  const chat = source(CHAT);
  assert.equal((chat.match(/<TurnStatus /g) ?? []).length, 0);
  assert.doesNotMatch(chat, /<TurnStatus\b/);
});

/* --------------------------------------- 5. reduce motion keeps colour + word */

test('reduce motion: both marks freeze, the colour and the word stay', () => {
  const mark = source(MARK);
  // The OS setting is read and followed live.
  assert.match(mark, /AccessibilityInfo\.isReduceMotionEnabled\(\)/);
  assert.match(mark, /'reduceMotionChanged'/);
  // Dot: frozen at the reduced-motion opacity, no loop.
  assert.match(
    mark,
    /if \(reduceMotion\) \{[\s\S]{0,200}opacity\.setValue\(REDUCED_MOTION_OPACITY\);/,
  );
  // Ring: parked at 0°, no loop.
  assert.match(mark, /if \(reduceMotion\) \{[\s\S]{0,120}spin\.setValue\(0\);/);
  // Colour is applied outside the motion branch, in both variants.
  assert.match(mark, /color: color \?\? colors\.indigo/);
  assert.match(mark, /borderColor: color \?\? colors\.indigo/);

  const status = source(STATUS);
  assert.match(
    status,
    /if \(reduceMotion\) \{\s*setShown\(phase\);\s*opacity\.setValue\(1\);\s*return;\s*\}/,
  );
  assert.match(status, /color: colors\.indigoText/);
});

/* ------------------------------------------------ 6. 150 ms cross-fade */

test('the phase switch cross-fades for 150 ms', () => {
  assert.equal(TURN_STATUS_TRANSITION_MS, 150);
  const status = source(STATUS);
  // Fade out half, swap, fade in half — one constant, two uses.
  assert.equal(
    (status.match(/duration: TURN_STATUS_TRANSITION_MS \/ 2/g) ?? []).length,
    2,
    '150 ms is split across fade out / fade in',
  );
  assert.match(status, /toValue: 0/);
  assert.match(status, /toValue: 1/);
});

/* ------------------------- 7. subagent / background tail rows unchanged */

test('subagent and background tail rows keep the plain breathing dot', () => {
  for (const file of [SUBAGENT, BACKGROUND]) {
    const src = source(file);
    assert.match(src, /block\.running > 0 \? <RunningMark \/> : null/);
    const marks = src.match(/<RunningMark\b[^>]*\/>/g) ?? [];
    assert.equal(marks.length, 1, `${file}: one mark, behind the guard`);
    assert.doesNotMatch(src, /variant=/, `${file}: the ring is header-only`);
  }
  // Default variant is the dot, so older call sites cannot drift.
  assert.match(source(MARK), /variant = 'dot'/);
  // T1382: the header Stop slot is gone; the bottom-left RunningPill carries
  // the live-turn mark instead (`running` comes from turnIsRunning).
  const chat = source(CHAT);
  assert.doesNotMatch(chat, /styles\.stopLabel|<RunningMark|import \{ RunningMark \}/);
  const pill = source('src/components/RunningPill.tsx');
  assert.match(pill, /import \{ RunningMark, useReduceMotion \} from '\.\/RunningMark';/);
  assert.match(pill, /running \? \([\s\S]{0,160}<RunningMark \/>/);
});

/* -------------------------------------- 8. header status area, not composer */

test('T1382: no header turn slogan; idle keeps the session label, running hides it', () => {
  const chat = source(CHAT);
  // The one phase rule is kept (it decides whether the idle label shows).
  assert.match(chat, /const liveTurn = useMemo\(\(\) => turnPhase\(messages, session\?\.status\)/);
  assert.match(chat, /liveTurn === 'idle' \? \(/);
  assert.match(chat, /\{liveTurn === 'idle' \? \(\s*\n\s*<Text style=\{styles\.subtitle\}/);
  // No TurnStatus (模型输出中 / 回合进行中) and no header Stop in the header.
  assert.doesNotMatch(chat, /<TurnStatus|TurnStatus phase=|回合进行中|模型输出中/);
  assert.doesNotMatch(chat, /running && !readOnly \? \(/);
  // The idle branch still shows the existing session label.
  assert.match(chat, /sessionStatusLabel\(session\.status\)/);

  const contextBar = source(CONTEXT_BAR);
  assert.doesNotMatch(contextBar, /TurnStatus|turn-status|模型输出中|回合进行中/);

  // T1382: the session list row loses its status dot (and the whole status
  // pill, which painted 「运行中」 in the list for running sessions).
  const row = source('src/components/SessionRow.tsx');
  assert.doesNotMatch(row, /statusDot|statusPill|sessionStatusLabel/);
});

/* ------------------------------------------ 9. the look the user asked for */

test('12 pt / 600 / indigoText, 8 pt marks, 6 pt gap', () => {
  assert.equal(TURN_STATUS_FONT_SIZE, 12);
  assert.equal(TURN_STATUS_FONT_WEIGHT, '600');
  assert.equal(TURN_STATUS_MARK_SIZE, 8);
  assert.equal(TURN_STATUS_MARK_GAP, 6);

  const status = source(STATUS);
  assert.match(status, /fontSize: TURN_STATUS_FONT_SIZE/);
  assert.match(status, /fontWeight: TURN_STATUS_FONT_WEIGHT/);
  assert.match(status, /gap: TURN_STATUS_MARK_GAP/);
  assert.match(status, /size=\{TURN_STATUS_MARK_SIZE\}/);
});
