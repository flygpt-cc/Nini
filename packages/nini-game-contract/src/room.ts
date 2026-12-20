/**
 * Room protocol (`nge.room/1`) — shared wire model for the game-room gateway
 * (`apps/nini-game-room`) and TS clients (Godot GDScript mirror lives in
 * `apps/nini-game-runtime/src/core/nge_room_client.gd`).
 *
 * Private rooms: 2–8 players, 6-digit code, host seat + per-seat tokens.
 * Host-authoritative relay semantics:
 *   - `room.relay` with `kind: "input"` may be sent by any seated player; the
 *     gateway forwards it to the host (or to everyone when the host sent it).
 *   - `snapshot` / `state` / `hash` / `event` are host-only and forwarded to
 *     every other seated player. The gateway never parses game rules.
 */

import { utf8ByteLength } from './canonical';
import {
  DSL,
  ID_PATTERN,
  RELAY_KINDS,
  ROOM_CODE_PATTERN,
  ROOM_LIMITS,
  TOKEN_PATTERN,
  VERSION_PATTERN,
  type RelayKind,
} from './limits';
import { issue, isPlainObject, type Issue, type ValidationResult } from './result';

export type RoomMode = 'turn' | 'realtime';
export type RoomStatus = 'lobby' | 'active' | 'paused';

export const ROOM_ERROR_CODES = [
  'bad_message',
  'bad_protocol',
  'invalid_room',
  'room_full',
  'not_found',
  'not_host',
  'not_started',
  'not_seated',
  'rate_limited',
  'too_big',
  'closed',
  'seat_gone',
  'bad_token',
  'internal',
] as const;
export type RoomErrorCode = (typeof ROOM_ERROR_CODES)[number];

export interface RoomPlayerView {
  seat: number;
  name: string;
  connected: boolean;
  isHost: boolean;
}

export interface RoomView {
  code: string;
  status: RoomStatus;
  mode: RoomMode;
  packId: string;
  packVersion: string;
  maxPlayers: number;
  hostSeat: number;
  players: RoomPlayerView[];
  ttlSecondsRemaining?: number;
}

export interface RoomCreateMessage {
  t: 'room.create';
  protocol: typeof DSL.room;
  packId: string;
  packVersion: string;
  mode: RoomMode;
  maxPlayers: number;
  name?: string;
}

export interface RoomJoinMessage {
  t: 'room.join';
  protocol: typeof DSL.room;
  code: string;
  name?: string;
}

export interface RoomReconnectMessage {
  t: 'room.reconnect';
  protocol: typeof DSL.room;
  code: string;
  seatToken: string;
}

export interface RoomLeaveMessage {
  t: 'room.leave';
}

export interface RoomStartMessage {
  t: 'room.start';
}

export interface RoomRelayMessage {
  t: 'room.relay';
  kind: RelayKind;
  seq: number;
  tick: number;
  payload: unknown;
}

export interface RoomPingMessage {
  t: 'room.ping';
  ts: number;
}

export type RoomClientMessage =
  | RoomCreateMessage
  | RoomJoinMessage
  | RoomReconnectMessage
  | RoomLeaveMessage
  | RoomStartMessage
  | RoomRelayMessage
  | RoomPingMessage;

export interface RoomCreatedMessage {
  t: 'room.created';
  code: string;
  seat: number;
  hostToken: string;
  seatToken: string;
  room: RoomView;
}

export interface RoomJoinedMessage {
  t: 'room.joined';
  code: string;
  seat: number;
  seatToken: string;
  room: RoomView;
}

export interface RoomReconnectedMessage {
  t: 'room.reconnected';
  code: string;
  seat: number;
  seatToken: string;
  hostToken?: string;
  room: RoomView;
}

export interface RoomStateMessage {
  t: 'room.state';
  room: RoomView;
}

export interface RoomRelayOutMessage {
  t: 'room.relay';
  from: number;
  kind: RelayKind;
  seq: number;
  tick: number;
  payload: unknown;
}

export interface RoomLeftMessage {
  t: 'room.left';
  seat: number;
  reason: string;
}

export interface RoomPausedMessage {
  t: 'room.paused';
  reason: string;
  graceSeconds: number;
}

export interface RoomResumedMessage {
  t: 'room.resumed';
}

export interface RoomClosedMessage {
  t: 'room.closed';
  reason: string;
}

export interface RoomPongMessage {
  t: 'room.pong';
  ts: number;
}

export interface RoomErrorMessage {
  t: 'room.error';
  code: RoomErrorCode;
  message: string;
}

export type RoomServerMessage =
  | RoomCreatedMessage
  | RoomJoinedMessage
  | RoomReconnectedMessage
  | RoomStateMessage
  | RoomRelayOutMessage
  | RoomLeftMessage
  | RoomPausedMessage
  | RoomResumedMessage
  | RoomClosedMessage
  | RoomPongMessage
  | RoomErrorMessage;

export const ROOM_CLIENT_TYPES = [
  'room.create',
  'room.join',
  'room.reconnect',
  'room.leave',
  'room.start',
  'room.relay',
  'room.ping',
] as const;
export const ROOM_SERVER_TYPES = [
  'room.created',
  'room.joined',
  'room.reconnected',
  'room.state',
  'room.relay',
  'room.left',
  'room.paused',
  'room.resumed',
  'room.closed',
  'room.pong',
  'room.error',
] as const;

export function isValidRoomCode(code: unknown): code is string {
  return typeof code === 'string' && ROOM_CODE_PATTERN.test(code);
}

/** Accepts `123 456`, `123-456`, `123456`; returns canonical 6 digits or null. */
export function normalizeRoomCode(input: string): string | null {
  const digits = input.replace(/[\s-]/g, '');
  return isValidRoomCode(digits) ? digits : null;
}

export function isValidToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function validateName(raw: unknown, path: string, issues: Issue[]): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    issues.push(issue(path, 'name must be a non-empty string'));
    return undefined;
  }
  const name = raw.trim();
  if (name.length > ROOM_LIMITS.nameMaxLength) {
    issues.push(issue(path, `name must be ≤${ROOM_LIMITS.nameMaxLength} chars`));
    return undefined;
  }
  return name;
}

export function relayPayloadBytes(payload: unknown): number | null {
  try {
    return utf8ByteLength(JSON.stringify(payload));
  } catch {
    return null;
  }
}

export function validateRoomClientMessage(raw: unknown): ValidationResult<RoomClientMessage> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [issue('message', 'message must be an object')] };
  }
  if (raw.protocol !== undefined && raw.protocol !== DSL.room) {
    issues.push(issue('protocol', `expected ${DSL.room}`, 'bad_protocol'));
  }
  const type = raw.t;
  switch (type) {
    case 'room.create': {
      if (raw.protocol === undefined) issues.push(issue('protocol', 'protocol is required', 'bad_protocol'));
      if (typeof raw.packId !== 'string' || !ID_PATTERN.test(raw.packId) || raw.packId.length > 64) {
        issues.push(issue('packId', 'packId must be a valid pack id'));
      }
      if (typeof raw.packVersion !== 'string' || !VERSION_PATTERN.test(raw.packVersion)) {
        issues.push(issue('packVersion', 'packVersion must be semver x.y.z'));
      }
      if (raw.mode !== 'turn' && raw.mode !== 'realtime') {
        issues.push(issue('mode', 'mode must be turn|realtime'));
      }
      if (
        typeof raw.maxPlayers !== 'number' ||
        !Number.isInteger(raw.maxPlayers) ||
        raw.maxPlayers < ROOM_LIMITS.minPlayers ||
        raw.maxPlayers > ROOM_LIMITS.maxPlayers
      ) {
        issues.push(
          issue('maxPlayers', `maxPlayers must be ${ROOM_LIMITS.minPlayers}–${ROOM_LIMITS.maxPlayers}`),
        );
      }
      const name = validateName(raw.name, 'name', issues);
      if (issues.length > 0) return { ok: false, issues };
      return {
        ok: true,
        issues: [],
        value: {
          t: 'room.create',
          protocol: DSL.room,
          packId: raw.packId as string,
          packVersion: raw.packVersion as string,
          mode: raw.mode as RoomMode,
          maxPlayers: raw.maxPlayers as number,
          ...(name !== undefined ? { name } : {}),
        },
      };
    }
    case 'room.join': {
      if (raw.protocol === undefined) issues.push(issue('protocol', 'protocol is required', 'bad_protocol'));
      if (!isValidRoomCode(raw.code)) issues.push(issue('code', 'code must be 6 digits', 'invalid_room'));
      const name = validateName(raw.name, 'name', issues);
      if (issues.length > 0) return { ok: false, issues };
      return {
        ok: true,
        issues: [],
        value: {
          t: 'room.join',
          protocol: DSL.room,
          code: raw.code as string,
          ...(name !== undefined ? { name } : {}),
        },
      };
    }
    case 'room.reconnect': {
      if (raw.protocol === undefined) issues.push(issue('protocol', 'protocol is required', 'bad_protocol'));
      if (!isValidRoomCode(raw.code)) issues.push(issue('code', 'code must be 6 digits', 'invalid_room'));
      if (!isValidToken(raw.seatToken)) {
        issues.push(issue('seatToken', 'seatToken has invalid format', 'bad_token'));
      }
      if (issues.length > 0) return { ok: false, issues };
      return {
        ok: true,
        issues: [],
        value: {
          t: 'room.reconnect',
          protocol: DSL.room,
          code: raw.code as string,
          seatToken: raw.seatToken as string,
        },
      };
    }
    case 'room.leave':
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, issues: [], value: { t: 'room.leave' } };
    case 'room.start':
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, issues: [], value: { t: 'room.start' } };
    case 'room.relay': {
      if (!RELAY_KINDS.includes(raw.kind as RelayKind)) {
        issues.push(issue('kind', `kind must be one of ${RELAY_KINDS.join('|')}`));
      }
      if (
        typeof raw.seq !== 'number' ||
        !Number.isInteger(raw.seq) ||
        raw.seq < 0 ||
        raw.seq > ROOM_LIMITS.maxRelaySequence
      ) {
        issues.push(issue('seq', 'seq must be a non-negative 31-bit integer'));
      }
      if (
        typeof raw.tick !== 'number' ||
        !Number.isInteger(raw.tick) ||
        raw.tick < 0 ||
        raw.tick > 2 ** 31 - 1
      ) {
        issues.push(issue('tick', 'tick must be a non-negative 31-bit integer'));
      }
      if (!('payload' in raw)) {
        issues.push(issue('payload', 'payload is required'));
      } else {
        const bytes = relayPayloadBytes(raw.payload);
        if (bytes === null) {
          issues.push(issue('payload', 'payload must be JSON-serialisable', 'bad_payload'));
        } else if (bytes > ROOM_LIMITS.maxRelayPayloadBytes) {
          issues.push(
            issue(
              'payload',
              `relay payload ${bytes} bytes exceeds ${ROOM_LIMITS.maxRelayPayloadBytes}`,
              'too_big',
            ),
          );
        }
      }
      if (issues.length > 0) return { ok: false, issues };
      return {
        ok: true,
        issues: [],
        value: {
          t: 'room.relay',
          kind: raw.kind as RelayKind,
          seq: raw.seq as number,
          tick: raw.tick as number,
          payload: raw.payload,
        },
      };
    }
    case 'room.ping': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts)) {
        issues.push(issue('ts', 'ts must be a finite number'));
      }
      if (issues.length > 0) return { ok: false, issues };
      return { ok: true, issues: [], value: { t: 'room.ping', ts: raw.ts as number } };
    }
    default:
      return { ok: false, issues: [issue('t', `unknown client message type: ${String(type)}`, 'bad_message')] };
  }
}

function validatePlayerView(raw: unknown, at: string, issues: Issue[]): void {
  if (!isPlainObject(raw)) {
    issues.push(issue(at, 'player must be an object'));
    return;
  }
  if (typeof raw.seat !== 'number' || !Number.isInteger(raw.seat) || raw.seat < 0 || raw.seat > 7) {
    issues.push(issue(`${at}.seat`, 'seat must be 0–7'));
  }
  if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > ROOM_LIMITS.nameMaxLength) {
    issues.push(issue(`${at}.name`, 'name must be 1–24 chars'));
  }
  if (typeof raw.connected !== 'boolean') issues.push(issue(`${at}.connected`, 'connected must be boolean'));
  if (typeof raw.isHost !== 'boolean') issues.push(issue(`${at}.isHost`, 'isHost must be boolean'));
}

export function validateRoomView(raw: unknown): ValidationResult<RoomView> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) return { ok: false, issues: [issue('room', 'room must be an object')] };
  if (!isValidRoomCode(raw.code)) issues.push(issue('room.code', 'code must be 6 digits'));
  if (!['lobby', 'active', 'paused'].includes(raw.status as string)) {
    issues.push(issue('room.status', 'status must be lobby|active|paused'));
  }
  if (raw.mode !== 'turn' && raw.mode !== 'realtime') issues.push(issue('room.mode', 'mode must be turn|realtime'));
  if (typeof raw.packId !== 'string' || !ID_PATTERN.test(raw.packId)) issues.push(issue('room.packId', 'bad packId'));
  if (typeof raw.packVersion !== 'string' || !VERSION_PATTERN.test(raw.packVersion)) {
    issues.push(issue('room.packVersion', 'bad packVersion'));
  }
  if (
    typeof raw.maxPlayers !== 'number' ||
    !Number.isInteger(raw.maxPlayers) ||
    raw.maxPlayers < ROOM_LIMITS.minPlayers ||
    raw.maxPlayers > ROOM_LIMITS.maxPlayers
  ) {
    issues.push(issue('room.maxPlayers', 'bad maxPlayers'));
  }
  if (typeof raw.hostSeat !== 'number' || !Number.isInteger(raw.hostSeat)) {
    issues.push(issue('room.hostSeat', 'bad hostSeat'));
  }
  if (!Array.isArray(raw.players) || raw.players.length > ROOM_LIMITS.maxPlayers) {
    issues.push(issue('room.players', 'players must be an array ≤8'));
  } else {
    raw.players.forEach((player, index) => validatePlayerView(player, `room.players[${index}]`, issues));
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], value: raw as unknown as RoomView };
}

export function validateRoomServerMessage(raw: unknown): ValidationResult<RoomServerMessage> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) return { ok: false, issues: [issue('message', 'message must be an object')] };
  if (!ROOM_SERVER_TYPES.includes(raw.t as (typeof ROOM_SERVER_TYPES)[number])) {
    return { ok: false, issues: [issue('t', `unknown server message type: ${String(raw.t)}`, 'bad_message')] };
  }
  switch (raw.t) {
    case 'room.created': {
      if (!isValidRoomCode(raw.code)) issues.push(issue('code', 'code must be 6 digits'));
      if (typeof raw.seat !== 'number' || raw.seat !== 0) issues.push(issue('seat', 'creator is seat 0'));
      if (!isValidToken(raw.hostToken)) issues.push(issue('hostToken', 'bad hostToken'));
      if (!isValidToken(raw.seatToken)) issues.push(issue('seatToken', 'bad seatToken'));
      const view = validateRoomView(raw.room);
      if (!view.ok) issues.push(...view.issues);
      break;
    }
    case 'room.joined': {
      if (!isValidRoomCode(raw.code)) issues.push(issue('code', 'code must be 6 digits'));
      if (typeof raw.seat !== 'number' || !Number.isInteger(raw.seat)) issues.push(issue('seat', 'bad seat'));
      if (!isValidToken(raw.seatToken)) issues.push(issue('seatToken', 'bad seatToken'));
      const view = validateRoomView(raw.room);
      if (!view.ok) issues.push(...view.issues);
      break;
    }
    case 'room.reconnected': {
      if (!isValidRoomCode(raw.code)) issues.push(issue('code', 'code must be 6 digits'));
      if (typeof raw.seat !== 'number' || !Number.isInteger(raw.seat)) issues.push(issue('seat', 'bad seat'));
      if (!isValidToken(raw.seatToken)) issues.push(issue('seatToken', 'bad seatToken'));
      if (raw.hostToken !== undefined && !isValidToken(raw.hostToken)) {
        issues.push(issue('hostToken', 'bad hostToken'));
      }
      const view = validateRoomView(raw.room);
      if (!view.ok) issues.push(...view.issues);
      break;
    }
    case 'room.state': {
      const view = validateRoomView(raw.room);
      if (!view.ok) issues.push(...view.issues);
      break;
    }
    case 'room.relay': {
      if (typeof raw.from !== 'number' || !Number.isInteger(raw.from)) issues.push(issue('from', 'bad seat'));
      const relayCheck = validateRoomClientMessage({
        t: 'room.relay',
        kind: raw.kind,
        seq: raw.seq,
        tick: raw.tick,
        payload: raw.payload,
      });
      if (!relayCheck.ok) issues.push(...relayCheck.issues);
      break;
    }
    case 'room.left': {
      if (typeof raw.seat !== 'number' || !Number.isInteger(raw.seat)) issues.push(issue('seat', 'bad seat'));
      if (typeof raw.reason !== 'string') issues.push(issue('reason', 'reason must be a string'));
      break;
    }
    case 'room.paused': {
      if (typeof raw.reason !== 'string') issues.push(issue('reason', 'reason must be a string'));
      if (typeof raw.graceSeconds !== 'number' || raw.graceSeconds < 0) {
        issues.push(issue('graceSeconds', 'graceSeconds must be ≥0'));
      }
      break;
    }
    case 'room.resumed':
      break;
    case 'room.closed': {
      if (typeof raw.reason !== 'string') issues.push(issue('reason', 'reason must be a string'));
      break;
    }
    case 'room.pong': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts)) issues.push(issue('ts', 'bad ts'));
      break;
    }
    case 'room.error': {
      if (!ROOM_ERROR_CODES.includes(raw.code as RoomErrorCode)) issues.push(issue('code', 'unknown error code'));
      if (typeof raw.message !== 'string') issues.push(issue('message', 'message must be a string'));
      break;
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], value: raw as unknown as RoomServerMessage };
}

/**
 * Where a `room.relay` frame goes:
 *   'host'     – client input forwarded to the host seat only
 *   'clients'  – host-authoritative frame broadcast to every other player
 *   'rejected' – this kind may not be sent by a non-host seat
 */
export function relayTarget(kind: RelayKind, senderIsHost: boolean): 'host' | 'clients' | 'rejected' {
  if (kind === 'input') return senderIsHost ? 'clients' : 'host';
  return senderIsHost ? 'clients' : 'rejected';
}
