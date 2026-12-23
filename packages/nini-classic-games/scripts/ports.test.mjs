#!/usr/bin/env node
/**
 * `classic-ports` tests: storage keys, hostbridge validators (fail-closed).
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { HOSTBRIDGE_PROTOCOL, KEYS, STORAGE_PREFIX } from '../src/ports/index.ts';
import {
  isAllowedOrigin,
  isDifficulty,
  isFinishResult,
  isGameMessage,
  isHostMessage,
  isMode,
  isOutcome,
  isSaveEnvelope,
  parseGameMessage,
  parseHostMessage,
} from '../src/ports/index.ts';

const ORIGIN = 'https://app.nini.test';
const ALLOWED = [ORIGIN];

const envelope = {
  gameId: 'tic-tac-toe',
  version: 1,
  seed: 42,
  mode: 'vs-ai',
  difficulty: 2,
  state: { board: [0, 0, 0, 0, 0, 0, 0, 0, 0] },
  moveCount: 3,
  savedAt: 1_700_000_000_000,
};

const finish = {
  gameId: 'tic-tac-toe',
  outcome: { result: 'win', score: 1 },
  moveCount: 9,
  seed: 42,
  mode: 'vs-ai',
  difficulty: 2,
  idempotencyKey: 'k'.repeat(64),
  finishedAt: 1_700_000_000_000,
};

const launch = (over = {}) => ({
  protocol: HOSTBRIDGE_PROTOCOL,
  type: 'launch',
  gameId: 'tic-tac-toe',
  seed: 42,
  mode: 'vs-ai',
  difficulty: 1,
  ...over,
});

test('storage keys are namespaced and unique', () => {
  assert.equal(STORAGE_PREFIX, 'nini.classic.');
  assert.equal(KEYS.progress, 'nini.classic.progress');
  assert.equal(KEYS.settings, 'nini.classic.settings');
  assert.equal(KEYS.save('gomoku'), 'nini.classic.save.gomoku');
  assert.notEqual(KEYS.save('gomoku'), KEYS.save('sudoku'));
  for (const k of [KEYS.progress, KEYS.settings, KEYS.save('x')]) {
    assert.ok(k.startsWith(STORAGE_PREFIX));
  }
});

test('origin allow-list is exact-match and fail-closed', () => {
  assert.equal(isAllowedOrigin(ORIGIN, ALLOWED), true);
  assert.equal(isAllowedOrigin('https://evil.test', ALLOWED), false);
  assert.equal(isAllowedOrigin('https://app.nini.test.evil.test', ALLOWED), false);
  assert.equal(isAllowedOrigin('', ALLOWED), false);
  assert.equal(isAllowedOrigin(ORIGIN, []), false);
});

test('valid host messages pass (launch / command)', () => {
  assert.equal(isHostMessage(launch()), true);
  assert.equal(isHostMessage(launch({ resume: envelope })), true);
  assert.equal(isHostMessage(launch({ resume: null })), true);
  assert.equal(isHostMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'command', command: 'undo' }), true);
  assert.equal(parseHostMessage(launch(), ORIGIN, ALLOWED)?.type, 'launch');
  assert.equal(parseHostMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'command', command: 'exit' }, ORIGIN, ALLOWED)?.type, 'command');
});

test('host messages fail closed', () => {
  assert.equal(isHostMessage(null), false);
  assert.equal(isHostMessage([]), false);
  assert.equal(isHostMessage('launch'), false);
  assert.equal(isHostMessage(launch({ protocol: 'classic.hostbridge/2' })), false);
  assert.equal(isHostMessage(launch({ type: 'eval' })), false);
  assert.equal(isHostMessage(launch({ gameId: '' })), false);
  assert.equal(isHostMessage(launch({ gameId: 7 })), false);
  assert.equal(isHostMessage(launch({ seed: 1.5 })), false);
  assert.equal(isHostMessage(launch({ seed: '42' })), false);
  assert.equal(isHostMessage(launch({ mode: 'online' })), false);
  assert.equal(isHostMessage(launch({ difficulty: 4 })), false);
  assert.equal(isHostMessage(launch({ difficulty: '1' })), false);
  assert.equal(isHostMessage(launch({ resume: { gameId: 'x' } })), false);
  assert.equal(isHostMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'command', command: 'rm-rf' }), false);
  assert.equal(isHostMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'command' }), false);
  assert.equal(parseHostMessage(launch(), 'https://evil.test', ALLOWED), null);
  assert.equal(parseHostMessage(launch(), '', ALLOWED), null);
});

test('valid game messages pass (hello / save / finish / exit)', () => {
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'hello', gameId: 'gomoku', version: 1 }), true);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'save', envelope }), true);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'finish', result: finish }), true);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'exit' }), true);
  assert.equal(parseGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'finish', result: finish }, ORIGIN, ALLOWED)?.type, 'finish');
});

test('game messages fail closed', () => {
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'hello', gameId: 'x' }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'save', envelope: { ...envelope, seed: 1.5 } }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'save', envelope: { ...envelope, moveCount: -1 } }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'save', envelope: { ...envelope, state: undefined } }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'save', envelope: { ...envelope, ticker: { accMs: 1, tick: 'x' } } }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'finish', result: { ...finish, outcome: { result: 'maybe' } } }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'finish', result: { ...finish, idempotencyKey: '' } }), false);
  assert.equal(isGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'exec', code: '1+1' }), false);
  assert.equal(parseGameMessage({ protocol: HOSTBRIDGE_PROTOCOL, type: 'exit' }, 'https://evil.test', ALLOWED), null);
});

test('primitive validators', () => {
  assert.equal(isMode('solo'), true);
  assert.equal(isMode('online'), false);
  assert.equal(isDifficulty(1), true);
  assert.equal(isDifficulty(3), true);
  assert.equal(isDifficulty(0), false);
  assert.equal(isOutcome({ result: 'draw' }), true);
  assert.equal(isOutcome({ result: 'draw', score: 1.2 }), false);
  assert.equal(isOutcome({ result: 'draw', detail: 'x' }), true);
  assert.equal(isOutcome(null), false);
  assert.equal(isSaveEnvelope(envelope), true);
  assert.equal(isFinishResult(finish), true);
});
