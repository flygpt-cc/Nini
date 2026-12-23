/**
 * `classic.hostbridge/1` — the message protocol between a game SPA (iframe /
 * WebView) and its host page (web shell / RN shell).
 *
 * Validation is fail-closed: an unknown protocol, an origin outside the
 * allow-list, an unknown `type` or a wrongly-typed field returns `null` and
 * the caller drops the message. There is no `eval` and no code field.
 */
import type { Difficulty, Mode, Outcome } from '../kernel/types.ts';
import type { FinishResult, SaveEnvelope } from './types.ts';

export const HOSTBRIDGE_PROTOCOL = 'classic.hostbridge/1';

export const HOST_COMMAND_NAMES = ['pause', 'resume', 'restart', 'undo', 'hint', 'share', 'exit'] as const;
export type HostCommandName = (typeof HOST_COMMAND_NAMES)[number];

export interface LaunchMessage {
  protocol: typeof HOSTBRIDGE_PROTOCOL;
  type: 'launch';
  gameId: string;
  seed: number;
  mode: Mode;
  difficulty: Difficulty;
  resume?: SaveEnvelope | null;
}

export interface CommandMessage {
  protocol: typeof HOSTBRIDGE_PROTOCOL;
  type: 'command';
  command: HostCommandName;
}

export type HostMessage = LaunchMessage | CommandMessage;

export interface HelloMessage {
  protocol: typeof HOSTBRIDGE_PROTOCOL;
  type: 'hello';
  gameId: string;
  version: number;
}

export interface SaveMessage {
  protocol: typeof HOSTBRIDGE_PROTOCOL;
  type: 'save';
  envelope: SaveEnvelope;
}

export interface FinishMessage {
  protocol: typeof HOSTBRIDGE_PROTOCOL;
  type: 'finish';
  result: FinishResult;
}

export interface ExitMessage {
  protocol: typeof HOSTBRIDGE_PROTOCOL;
  type: 'exit';
}

export type GameMessage = HelloMessage | SaveMessage | FinishMessage | ExitMessage;

// ------------------------------------------------------------- validators

const MODES: readonly Mode[] = ['solo', 'hotseat', 'vs-ai'];

export function isAllowedOrigin(origin: string, allowed: readonly string[]): boolean {
  return typeof origin === 'string' && allowed.includes(origin);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

export function isMode(value: unknown): value is Mode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

export function isDifficulty(value: unknown): value is Difficulty {
  return value === 1 || value === 2 || value === 3;
}

export function isOutcome(value: unknown): value is Outcome {
  if (!isRecord(value)) return false;
  if (value.result !== 'win' && value.result !== 'lose' && value.result !== 'draw') return false;
  if (value.score !== undefined && !isFiniteInt(value.score)) return false;
  if (value.detail !== undefined && typeof value.detail !== 'string') return false;
  return true;
}

export function isSaveEnvelope(value: unknown): value is SaveEnvelope {
  if (!isRecord(value)) return false;
  if (typeof value.gameId !== 'string' || value.gameId.length === 0) return false;
  if (!isFiniteInt(value.version) || value.version < 1) return false;
  if (!isFiniteInt(value.seed)) return false;
  if (!isMode(value.mode) || !isDifficulty(value.difficulty)) return false;
  if (!isFiniteInt(value.moveCount) || value.moveCount < 0) return false;
  if (!isFiniteInt(value.savedAt)) return false;
  if (value.state === undefined) return false;
  if (value.ticker !== undefined) {
    if (!isRecord(value.ticker)) return false;
    if (typeof value.ticker.accMs !== 'number' || !isFiniteInt(value.ticker.tick)) return false;
  }
  return true;
}

export function isFinishResult(value: unknown): value is FinishResult {
  if (!isRecord(value)) return false;
  if (typeof value.gameId !== 'string' || value.gameId.length === 0) return false;
  if (!isOutcome(value.outcome)) return false;
  if (!isFiniteInt(value.moveCount) || value.moveCount < 0) return false;
  if (!isFiniteInt(value.seed)) return false;
  if (!isMode(value.mode) || !isDifficulty(value.difficulty)) return false;
  if (typeof value.idempotencyKey !== 'string' || value.idempotencyKey.length === 0) return false;
  if (!isFiniteInt(value.finishedAt)) return false;
  return true;
}

// --------------------------------------------------------------- parsers

export function isHostMessage(value: unknown): value is HostMessage {
  if (!isRecord(value)) return false;
  if (value.protocol !== HOSTBRIDGE_PROTOCOL) return false;
  if (value.type === 'launch') {
    if (typeof value.gameId !== 'string' || value.gameId.length === 0) return false;
    if (!isFiniteInt(value.seed)) return false;
    if (!isMode(value.mode) || !isDifficulty(value.difficulty)) return false;
    if (value.resume !== undefined && value.resume !== null && !isSaveEnvelope(value.resume)) return false;
    return true;
  }
  if (value.type === 'command') {
    return (
      typeof value.command === 'string' &&
      (HOST_COMMAND_NAMES as readonly string[]).includes(value.command)
    );
  }
  return false;
}

export function isGameMessage(value: unknown): value is GameMessage {
  if (!isRecord(value)) return false;
  if (value.protocol !== HOSTBRIDGE_PROTOCOL) return false;
  switch (value.type) {
    case 'hello':
      return typeof value.gameId === 'string' && value.gameId.length > 0 && isFiniteInt(value.version);
    case 'save':
      return isSaveEnvelope(value.envelope);
    case 'finish':
      return isFinishResult(value.result);
    case 'exit':
      return true;
    default:
      return false;
  }
}

export function parseHostMessage(
  raw: unknown,
  origin: string,
  allowedOrigins: readonly string[],
): HostMessage | null {
  if (!isAllowedOrigin(origin, allowedOrigins)) return null;
  return isHostMessage(raw) ? raw : null;
}

export function parseGameMessage(
  raw: unknown,
  origin: string,
  allowedOrigins: readonly string[],
): GameMessage | null {
  if (!isAllowedOrigin(origin, allowedOrigins)) return null;
  return isGameMessage(raw) ? raw : null;
}
