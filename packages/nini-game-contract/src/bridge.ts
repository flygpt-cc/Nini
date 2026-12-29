/**
 * HostBridge protocol (`nini.hostbridge/1`) — the IPC/FFI/postMessage model
 * shared by the desktop/mobile/web/PICO hosts and the NGE runtime (design §3.1,
 * manifest `bridge.protocol`).
 *
 * Version + capability bits are negotiated in a single `host.hello` /
 * `runtime.hello` exchange; every later frame is validated against the closed
 * message set below. Unknown versions/capability bits are rejected, not ignored.
 */

import { isJsonValue, utf8ByteLength } from './canonical';
import { DSL, ID_PATTERN, PLATFORMS, VERSION_PATTERN, type Platform } from './limits';
import { issue, isPlainObject, type Issue, type ValidationResult } from './result';

export const BRIDGE_VERSION = DSL.bridge;

export const BRIDGE_CAPABILITIES = {
  packDelivery: 1 << 0,
  save: 1 << 1,
  room: 1 << 2,
  xr: 1 << 3,
  liveConfig: 1 << 4,
  perfHud: 1 << 5,
} as const;

export const BRIDGE_CAPABILITY_NAMES = Object.keys(BRIDGE_CAPABILITIES) as Array<
  keyof typeof BRIDGE_CAPABILITIES
>;

export const BRIDGE_ALL_CAPABILITIES = Object.values(BRIDGE_CAPABILITIES).reduce(
  (mask, bit) => mask | bit,
  0,
);

export const BRIDGE_MAX_FRAME_BYTES = 256 * 1024;

export const HOST_KINDS = ['web', 'mobile', 'desktop', 'pico'] as const;
export type HostKind = (typeof HOST_KINDS)[number];

export interface HostHelloMessage {
  t: 'host.hello';
  protocol: typeof BRIDGE_VERSION;
  host: HostKind;
  platform: Platform;
  capabilities: number;
  appVersion?: string;
}

export interface RuntimeHelloMessage {
  t: 'runtime.hello';
  protocol: typeof BRIDGE_VERSION;
  runtime: 'godot';
  engineVersion: string;
  capabilities: number;
}

export interface HostLaunchMessage {
  t: 'host.launch';
  packId: string;
  mode: 'play' | 'room' | 'spectate';
  roomCode?: string;
  platform?: Platform;
}

export interface HostControlMessage {
  t: 'host.pause' | 'host.resume' | 'host.stop';
}

export interface HostPingMessage {
  t: 'host.ping';
  ts: number;
}

export interface RuntimePongMessage {
  t: 'runtime.pong';
  ts: number;
}

export interface GameStateMessage {
  t: 'game.state';
  tick: number;
  state: unknown;
}

export interface GameEventMessage {
  t: 'game.event';
  name: string;
  payload?: unknown;
}

export interface GameExitMessage {
  t: 'game.exit';
  reason: string;
  outcome?: string | null;
}

export interface PerfSampleMessage {
  t: 'perf.sample';
  fps: number;
  frameMs: number;
  dropped: number;
  refreshHz: number;
}

export type BridgeMessage =
  | HostHelloMessage
  | RuntimeHelloMessage
  | HostLaunchMessage
  | HostControlMessage
  | HostPingMessage
  | RuntimePongMessage
  | GameStateMessage
  | GameEventMessage
  | GameExitMessage
  | PerfSampleMessage;

export const HOST_TO_RUNTIME_TYPES = [
  'host.hello',
  'host.launch',
  'host.pause',
  'host.resume',
  'host.stop',
  'host.ping',
] as const;
export const RUNTIME_TO_HOST_TYPES = [
  'runtime.hello',
  'runtime.pong',
  'game.state',
  'game.event',
  'game.exit',
  'perf.sample',
] as const;

export type BridgeDirection = 'host-to-runtime' | 'runtime-to-host' | 'any';

function validCapabilities(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    (value & ~BRIDGE_ALL_CAPABILITIES) === 0
  );
}

export function hasCapability(capabilities: number, bit: number): boolean {
  return (capabilities & bit) === bit;
}

export function capabilitiesFromNames(names: ReadonlyArray<keyof typeof BRIDGE_CAPABILITIES>): number {
  let mask = 0;
  for (const name of names) mask |= BRIDGE_CAPABILITIES[name] ?? 0;
  return mask;
}

export function capabilityNames(mask: number): Array<keyof typeof BRIDGE_CAPABILITIES> {
  return BRIDGE_CAPABILITY_NAMES.filter((name) => (mask & BRIDGE_CAPABILITIES[name]) !== 0);
}

export function validateBridgeMessage(
  raw: unknown,
  direction: BridgeDirection = 'any',
): ValidationResult<BridgeMessage> {
  const issues: Issue[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [issue('message', 'bridge message must be an object')] };
  }
  const type = raw.t;
  if (typeof type !== 'string') {
    return { ok: false, issues: [issue('t', 'message type is required', 'bad_message')] };
  }
  if (direction === 'host-to-runtime' && !(HOST_TO_RUNTIME_TYPES as readonly string[]).includes(type)) {
    issues.push(issue('t', `${type} is not a host→runtime message`, 'bad_direction'));
  }
  if (direction === 'runtime-to-host' && !(RUNTIME_TO_HOST_TYPES as readonly string[]).includes(type)) {
    issues.push(issue('t', `${type} is not a runtime→host message`, 'bad_direction'));
  }
  const protocolField = (value: unknown, path: string) => {
    if (value !== BRIDGE_VERSION) {
      issues.push(issue(path, `expected ${BRIDGE_VERSION}`, 'bad_protocol'));
    }
  };
  const capsField = (value: unknown, path: string) => {
    if (!validCapabilities(value)) {
      issues.push(issue(path, 'capabilities must be a known capability bitmask', 'bad_capabilities'));
    }
  };
  const jsonField = (value: unknown, path: string, maxBytes: number) => {
    if (!isJsonValue(value)) {
      issues.push(issue(path, 'must be JSON-serialisable', 'bad_value'));
      return;
    }
    let size: number;
    try {
      size = utf8ByteLength(JSON.stringify(value));
    } catch {
      size = Number.POSITIVE_INFINITY;
    }
    if (size > maxBytes) {
      issues.push(issue(path, `frame payload ${size} bytes exceeds ${maxBytes}`, 'too_big'));
    }
  };

  switch (type) {
    case 'host.hello': {
      protocolField(raw.protocol, 'protocol');
      if (!HOST_KINDS.includes(raw.host as HostKind)) {
        issues.push(issue('host', `host must be one of ${HOST_KINDS.join('|')}`));
      }
      if (!PLATFORMS.includes(raw.platform as Platform)) {
        issues.push(issue('platform', `platform must be one of ${PLATFORMS.join('|')}`));
      }
      capsField(raw.capabilities, 'capabilities');
      if (
        raw.appVersion !== undefined &&
        (typeof raw.appVersion !== 'string' || !VERSION_PATTERN.test(raw.appVersion))
      ) {
        issues.push(issue('appVersion', 'appVersion must be semver x.y.z'));
      }
      break;
    }
    case 'runtime.hello': {
      protocolField(raw.protocol, 'protocol');
      if (raw.runtime !== 'godot') issues.push(issue('runtime', 'runtime must be godot'));
      if (typeof raw.engineVersion !== 'string' || !VERSION_PATTERN.test(raw.engineVersion)) {
        issues.push(issue('engineVersion', 'engineVersion must be semver x.y.z'));
      }
      capsField(raw.capabilities, 'capabilities');
      break;
    }
    case 'host.launch': {
      if (typeof raw.packId !== 'string' || !ID_PATTERN.test(raw.packId) || raw.packId.length > 64) {
        issues.push(issue('packId', 'packId must be a valid pack id'));
      }
      if (!['play', 'room', 'spectate'].includes(raw.mode as string)) {
        issues.push(issue('mode', 'mode must be play|room|spectate'));
      }
      if (raw.roomCode !== undefined && (typeof raw.roomCode !== 'string' || !/^\d{6}$/.test(raw.roomCode))) {
        issues.push(issue('roomCode', 'roomCode must be 6 digits'));
      }
      if (raw.platform !== undefined && !PLATFORMS.includes(raw.platform as Platform)) {
        issues.push(issue('platform', `platform must be one of ${PLATFORMS.join('|')}`));
      }
      if (raw.mode === 'room' && raw.roomCode === undefined) {
        issues.push(issue('roomCode', 'room mode needs a roomCode (or join by code later)'));
      }
      break;
    }
    case 'host.pause':
    case 'host.resume':
    case 'host.stop':
      break;
    case 'host.ping':
    case 'runtime.pong': {
      if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts)) {
        issues.push(issue('ts', 'ts must be a finite number'));
      }
      break;
    }
    case 'game.state': {
      if (typeof raw.tick !== 'number' || !Number.isInteger(raw.tick) || raw.tick < 0) {
        issues.push(issue('tick', 'tick must be a non-negative integer'));
      }
      if (!('state' in raw)) issues.push(issue('state', 'state is required'));
      else jsonField(raw.state, 'state', BRIDGE_MAX_FRAME_BYTES - 1024);
      break;
    }
    case 'game.event': {
      if (typeof raw.name !== 'string' || raw.name.length === 0 || raw.name.length > 64) {
        issues.push(issue('name', 'name must be 1–64 chars'));
      }
      if (raw.payload !== undefined) jsonField(raw.payload, 'payload', 16 * 1024);
      break;
    }
    case 'game.exit': {
      if (typeof raw.reason !== 'string' || raw.reason.length === 0 || raw.reason.length > 128) {
        issues.push(issue('reason', 'reason must be 1–128 chars'));
      }
      if (raw.outcome !== undefined && raw.outcome !== null && typeof raw.outcome !== 'string') {
        issues.push(issue('outcome', 'outcome must be a string or null'));
      }
      break;
    }
    case 'perf.sample': {
      for (const field of ['fps', 'frameMs', 'dropped', 'refreshHz'] as const) {
        if (typeof raw[field] !== 'number' || !Number.isFinite(raw[field])) {
          issues.push(issue(field, `${field} must be a finite number`));
        }
      }
      if (typeof raw.dropped === 'number' && raw.dropped < 0) {
        issues.push(issue('dropped', 'dropped must be >= 0'));
      }
      break;
    }
    default:
      issues.push(issue('t', `unknown bridge message type: ${type}`, 'bad_message'));
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], value: raw as unknown as BridgeMessage };
}

export interface BridgeNegotiation {
  ok: boolean;
  version?: typeof BRIDGE_VERSION;
  capabilities?: number;
  reason?: string;
}

export function negotiateBridge(host: unknown, runtime: unknown): BridgeNegotiation {
  const hostChecked = validateBridgeMessage(host, 'host-to-runtime');
  if (!hostChecked.ok || !hostChecked.value || hostChecked.value.t !== 'host.hello') {
    return { ok: false, reason: hostChecked.issues[0]?.message ?? 'invalid host.hello' };
  }
  const runtimeChecked = validateBridgeMessage(runtime, 'runtime-to-host');
  if (!runtimeChecked.ok || !runtimeChecked.value || runtimeChecked.value.t !== 'runtime.hello') {
    return { ok: false, reason: runtimeChecked.issues[0]?.message ?? 'invalid runtime.hello' };
  }
  const hostHello = hostChecked.value;
  const runtimeHello = runtimeChecked.value;
  if (hostHello.protocol !== runtimeHello.protocol) {
    return { ok: false, reason: 'protocol version mismatch' };
  }
  return {
    ok: true,
    version: BRIDGE_VERSION,
    capabilities: hostHello.capabilities & runtimeHello.capabilities,
  };
}
