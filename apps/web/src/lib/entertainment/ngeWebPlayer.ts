/**
 * Host-side logic for the NGE Web runtime iframe (T1342).
 *
 * Pure TypeScript (no React, no DOM globals): URL construction, `postMessage`
 * trust checks, `nini.hostbridge/1` message validation and the handshake state
 * machine. `VisualGamePlayer.tsx` wires it to a real `<iframe>`; the Node tests
 * (`scripts/nge-web-player.test.mjs`) pin it without a browser.
 *
 * Protocol (mirrored from `packages/nini-game-contract/src/bridge.ts` and
 * `apps/nini-game-runtime/src/nge/bridge.gd`):
 *   runtime -> host (iframe boots):  runtime.hello
 *   host -> runtime (once):          host.hello, host.launch { packId, mode }
 *   runtime -> host (steady):        game.event started/paused/resumed/error,
 *                                    game.state, game.exit, perf.sample,
 *                                    runtime.pong
 * The runtime answers every `host.hello` with another `runtime.hello`, so the
 * host must not answer a second `runtime.hello` with another `host.hello` —
 * that would loop forever. The reducer sends hello+launch only on the first
 * `runtime.hello` while the player is still `loading`.
 */

export const NGE_HOSTBRIDGE_PROTOCOL = 'nini.hostbridge/1';
export const NGE_WEB_BASE_DEFAULT = '/games/nge/web/index.html';
export const NGE_LOAD_TIMEOUT_MS = 20_000;
export const NGE_PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Static H5 share pages (T1353): `/game/<slug>.html` carries the Open Graph
 * card (title / description / image) and embeds the runtime iframe. Only the
 * two web-runnable packs have one; anything else falls back to the runtime URL.
 */
export const NGE_SHARE_PAGE_PATHS: Readonly<Record<string, string>> = {
  'com.nini.demo.blocks': 'blocks.html',
  'com.nini.game.zhaoyun-rescue': 'zhaoyun.html',
  'com.nini.game.copper-bay': 'tank.html',
};
const NGE_SHARE_FALLBACK_ORIGIN = 'https://nini.flygpt.cc';

/** Capability bits the web host offers: packDelivery|save|liveConfig|perfHud. */
export const WEB_HOST_CAPABILITIES = 1 | 2 | 16 | 32;
/** Mirrors `BRIDGE_ALL_CAPABILITIES` in `@nini/game-contract`. */
export const BRIDGE_ALL_CAPABILITIES = 63;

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

export type HostToRuntimeType = (typeof HOST_TO_RUNTIME_TYPES)[number];
export type RuntimeToHostType = (typeof RUNTIME_TO_HOST_TYPES)[number];

export interface HostHelloMessage {
  t: 'host.hello';
  protocol: typeof NGE_HOSTBRIDGE_PROTOCOL;
  host: 'web';
  platform: 'web';
  capabilities: number;
}

export interface HostLaunchMessage {
  t: 'host.launch';
  packId: string;
  mode: 'play' | 'room' | 'spectate';
}

export interface HostStopMessage {
  t: 'host.stop';
}

export type HostToRuntimeMessage = HostHelloMessage | HostLaunchMessage | HostStopMessage;

export interface RuntimeHelloMessage {
  t: 'runtime.hello';
  protocol: string;
  runtime: 'godot';
  engineVersion?: string;
  capabilities: number;
}

export interface RuntimePongMessage {
  t: 'runtime.pong';
  ts: number;
}

export interface GameStateMessage {
  t: 'game.state';
  tick: number;
  state?: unknown;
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

export type RuntimeToHostMessage =
  | RuntimeHelloMessage
  | RuntimePongMessage
  | GameStateMessage
  | GameEventMessage
  | GameExitMessage
  | PerfSampleMessage;

export type NgeErrorKind = 'timeout' | 'load' | 'runtime' | 'invalid';
export type NgePlayerPhase =
  | 'loading'
  | 'launching'
  | 'running'
  | 'paused'
  | 'exited'
  | 'error';

export interface NgePlayerState {
  phase: NgePlayerPhase;
  packId: string;
  hello?: { engineVersion: string; capabilities: number };
  tick?: number;
  score?: number;
  lastEvent?: string;
  exitReason?: string;
  outcome?: string | null;
  errorKind?: NgeErrorKind;
  errorDetail?: string;
}

export type NgePlayerAction =
  | { kind: 'message'; data: unknown; trusted: boolean }
  | { kind: 'timeout' }
  | { kind: 'load-error'; detail?: string }
  | { kind: 'error'; errorKind: NgeErrorKind; detail?: string };

/* ------------------------------------------------------------------ URL */

/** Trim an env-provided base, falling back to the deployed same-origin path. */
export function ngeWebBase(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return value.length > 0 ? value : NGE_WEB_BASE_DEFAULT;
}

export function isValidPackId(packId: unknown): packId is string {
  return typeof packId === 'string' && NGE_PACK_ID_RE.test(packId);
}

/**
 * Build the iframe URL: `<base>?pack=<id>&mode=play&bridge=web[&origin=<parent>]`
 * preserving any query already on the base. Relative bases stay relative (the
 * console's same-origin `/games/nge/web/index.html`); absolute bases stay
 * absolute (a separately hosted/CDN runtime during local development).
 */
export function buildNgeWebUrl(
  base: string,
  options: { packId: string; mode?: 'play' | 'room' | 'spectate'; parentOrigin?: string },
): string {
  if (!isValidPackId(options.packId)) {
    throw new Error('invalid pack id');
  }
  const rawBase = base.trim().length > 0 ? base.trim() : NGE_WEB_BASE_DEFAULT;
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(rawBase) || rawBase.startsWith('//');
  const url = new URL(rawBase, 'http://nini.invalid');
  url.searchParams.set('pack', options.packId);
  url.searchParams.set('mode', options.mode ?? 'play');
  url.searchParams.set('bridge', 'web');
  if (options.parentOrigin) url.searchParams.set('origin', options.parentOrigin);
  url.hash = '';
  if (absolute) {
    if (rawBase.startsWith('//')) {
      return `//${url.host}${url.pathname}${url.search}`;
    }
    return url.toString();
  }
  return `${url.pathname}${url.search}`;
}

/**
 * Build the shareable standalone H5 URL (T1351 / T1353):
 *
 *   - Known web-runnable games (`blocks`, `zhaoyun-rescue`) return their static
 *     share page, `<pageOrigin>/game/<slug>.html`, whose Open Graph tags make
 *     the link a full title / description / image card and whose iframe starts
 *     the pack itself. `pageOrigin` (e.g. `https://nini.flygpt.cc`, or the dev
 *     origin) wins; an absolute base falls back to its own origin; otherwise
 *     the deployed origin is used.
 *   - Any other pack id keeps the T1351 runtime link: `<base>?pack=&mode=`
 *     with `bridge=web`, `origin` and the hash removed. Relative bases are
 *     resolved against `pageOrigin` (a relative base without `pageOrigin` is
 *     rejected instead of emitting an unusable `http://nini.invalid/...` link).
 */
export function buildNgeShareUrl(
  base: string,
  options: { packId: string; mode?: 'play' | 'room' | 'spectate'; pageOrigin?: string },
): string {
  if (!isValidPackId(options.packId)) {
    throw new Error('invalid pack id');
  }
  const rawBase = base.trim().length > 0 ? base.trim() : NGE_WEB_BASE_DEFAULT;
  const origin = typeof options.pageOrigin === 'string' ? options.pageOrigin.trim() : '';
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(rawBase);
  const slug = NGE_SHARE_PAGE_PATHS[options.packId];
  if (slug) {
    let shareOrigin = origin;
    if (shareOrigin.length === 0 && absolute) {
      try {
        shareOrigin = new URL(rawBase).origin;
      } catch {
        shareOrigin = '';
      }
    }
    if (shareOrigin.length === 0) shareOrigin = NGE_SHARE_FALLBACK_ORIGIN;
    return new URL(`/game/${slug}`, shareOrigin).toString();
  }
  if (!absolute && origin.length === 0) {
    throw new Error('relative base requires pageOrigin');
  }
  const url = new URL(rawBase, origin.length > 0 ? origin : undefined);
  url.searchParams.set('pack', options.packId);
  url.searchParams.set('mode', options.mode ?? 'play');
  url.searchParams.delete('bridge');
  url.searchParams.delete('origin');
  url.hash = '';
  return url.toString();
}

/** Origin expected on `MessageEvent`s coming from the runtime iframe. */
export function resolveNgeWebOrigin(base: string, pageOrigin: string): string {
  const rawBase = base.trim().length > 0 ? base.trim() : NGE_WEB_BASE_DEFAULT;
  return new URL(rawBase, pageOrigin).origin;
}

/** `postMessage` targetOrigin: the resolved iframe origin, `*` only if unknown. */
export function postTargetOrigin(expectedOrigin: string): string {
  return /^https?:\/\/[^/\s]+$/i.test(expectedOrigin) ? expectedOrigin : '*';
}

/**
 * Source + origin check for a `MessageEvent` from the iframe. Both must match:
 * `event.source` is the iframe's contentWindow and `event.origin` is the
 * expected runtime origin. Anything else (self, sibling frames, other origins)
 * is rejected before the payload is even looked at.
 */
export function isTrustedFrameMessage(
  event: { origin?: unknown; source?: unknown } | null | undefined,
  expected: { expectedOrigin: string; frameWindow: unknown },
): boolean {
  if (!event) return false;
  if (!expected.frameWindow || event.source !== expected.frameWindow) return false;
  if (typeof event.origin !== 'string' || event.origin !== expected.expectedOrigin) return false;
  return true;
}

/* ------------------------------------------------------------- messages */

function isIntegral(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.floor(value) === value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validCapabilities(value: unknown): value is number {
  return (
    isIntegral(value) &&
    value >= 0 &&
    (value & ~BRIDGE_ALL_CAPABILITIES) === 0
  );
}

export interface RuntimeMessageCheck {
  ok: boolean;
  issues: string[];
  message?: RuntimeToHostMessage;
}

/**
 * Validate one runtime->host frame against `nini.hostbridge/1`
 * (mirror of `NgeBridge.validate_message(..., "runtime-to-host")`).
 */
export function validateRuntimeMessage(raw: unknown): RuntimeMessageCheck {
  if (!isPlainObject(raw)) return { ok: false, issues: ['message must be an object'] };
  const type = raw.t;
  if (typeof type !== 'string') return { ok: false, issues: ['t is required'] };
  if (!(RUNTIME_TO_HOST_TYPES as readonly string[]).includes(type)) {
    return { ok: false, issues: [`${type} is not a runtime->host message`] };
  }
  const issues: string[] = [];
  switch (type) {
    case 'runtime.hello':
      if (raw.protocol !== NGE_HOSTBRIDGE_PROTOCOL) {
        issues.push(`protocol must be ${NGE_HOSTBRIDGE_PROTOCOL}`);
      }
      if (raw.runtime !== 'godot') issues.push('runtime must be godot');
      if (!validCapabilities(raw.capabilities)) {
        issues.push('capabilities must be a known capability bitmask');
      }
      if (raw.engineVersion !== undefined && typeof raw.engineVersion !== 'string') {
        issues.push('engineVersion must be a string');
      }
      break;
    case 'runtime.pong':
      if (!isIntegral(raw.ts)) issues.push('ts must be a number');
      break;
    case 'game.state':
      if (!isIntegral(raw.tick)) issues.push('tick must be an integer');
      break;
    case 'game.event':
      if (typeof raw.name !== 'string' || raw.name.length === 0) issues.push('name is required');
      break;
    case 'game.exit':
      if (typeof raw.reason !== 'string') issues.push('reason is required');
      break;
    case 'perf.sample':
      for (const key of ['fps', 'frameMs', 'dropped', 'refreshHz']) {
        if (typeof raw[key] !== 'number') issues.push(`${key} must be a number`);
      }
      break;
    default:
      break;
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, issues: [], message: raw as unknown as RuntimeToHostMessage };
}

export function createHostHello(): HostHelloMessage {
  return {
    t: 'host.hello',
    protocol: NGE_HOSTBRIDGE_PROTOCOL,
    host: 'web',
    platform: 'web',
    capabilities: WEB_HOST_CAPABILITIES,
  };
}

export function createHostLaunch(
  packId: string,
  mode: 'play' | 'room' | 'spectate' = 'play',
): HostLaunchMessage | null {
  if (!isValidPackId(packId)) return null;
  return { t: 'host.launch', packId, mode };
}

export function createHostStop(): HostStopMessage {
  return { t: 'host.stop' };
}

/* ---------------------------------------------------------- state machine */

export function initialNgePlayerState(packId: string): NgePlayerState {
  return { phase: 'loading', packId };
}

export interface NgePlayerReduction {
  state: NgePlayerState;
  /** Frames to post to the iframe, in order. */
  effects: HostToRuntimeMessage[];
}

function settle(state: NgePlayerState, next: Partial<NgePlayerState>): NgePlayerReduction {
  return { state: { ...state, ...next }, effects: [] };
}

export function reduceNgePlayer(state: NgePlayerState, action: NgePlayerAction): NgePlayerReduction {
  switch (action.kind) {
    case 'message': {
      // Untrusted frames (wrong source / origin) are dropped before parsing.
      if (!action.trusted) return { state, effects: [] };
      const checked = validateRuntimeMessage(action.data);
      if (!checked.ok || !checked.message) return { state, effects: [] };
      const message = checked.message;
      switch (message.t) {
        case 'runtime.hello': {
          // Answer once: the runtime replies to host.hello with runtime.hello.
          if (state.phase !== 'loading') return { state, effects: [] };
          const launch = createHostLaunch(state.packId);
          if (!launch) {
            return settle(state, { phase: 'error', errorKind: 'invalid', errorDetail: state.packId });
          }
          return {
            state: {
              ...state,
              phase: 'launching',
              hello: {
                engineVersion: message.engineVersion ?? '',
                capabilities: message.capabilities,
              },
            },
            effects: [createHostHello(), launch],
          };
        }
        case 'game.event': {
          if (message.name === 'started') {
            return settle(state, { phase: 'running', lastEvent: message.name });
          }
          if (message.name === 'paused') {
            return settle(state, { phase: 'paused', lastEvent: message.name });
          }
          if (message.name === 'resumed') {
            return settle(state, { phase: 'running', lastEvent: message.name });
          }
          if (message.name === 'error') {
            const payload = isPlainObject(message.payload) ? message.payload : {};
            const reason = typeof payload.reason === 'string' ? payload.reason : 'unknown';
            return settle(state, {
              phase: 'error',
              errorKind: 'runtime',
              errorDetail: reason,
              lastEvent: message.name,
            });
          }
          return { state: { ...state, lastEvent: message.name }, effects: [] };
        }
        case 'game.state': {
          const snapshot = isPlainObject(message.state) ? message.state : {};
          const score = typeof snapshot.score === 'number' ? snapshot.score : state.score;
          const phase = state.phase === 'loading' || state.phase === 'launching' ? 'running' : state.phase;
          return settle(state, { tick: message.tick, score, phase });
        }
        case 'game.exit':
          return settle(state, {
            phase: 'exited',
            exitReason: message.reason,
            outcome: message.outcome ?? null,
          });
        default:
          // runtime.pong / perf.sample are valid but do not change the UI phase.
          return { state, effects: [] };
      }
    }
    case 'timeout': {
      if (['running', 'paused', 'exited', 'error'].includes(state.phase)) {
        return { state, effects: [] };
      }
      return settle(state, { phase: 'error', errorKind: 'timeout' });
    }
    case 'load-error':
      return settle(state, {
        phase: 'error',
        errorKind: 'load',
        errorDetail: action.detail,
      });
    case 'error':
      return settle(state, {
        phase: 'error',
        errorKind: action.errorKind,
        errorDetail: action.detail,
      });
    default:
      return { state, effects: [] };
  }
}

/** i18n key for the visible status line (zh/en added alongside T772 keys). */
export function ngePlayerStatusKey(state: NgePlayerState): string {
  if (state.phase === 'error') {
    switch (state.errorKind) {
      case 'timeout':
        return 'entertainment.visual.error.timeout';
      case 'runtime':
        return 'entertainment.visual.error.runtime';
      default:
        return 'entertainment.visual.error.load';
    }
  }
  switch (state.phase) {
    case 'running':
      return 'entertainment.visual.running';
    case 'paused':
      return 'entertainment.visual.paused';
    case 'exited':
      return 'entertainment.visual.exited';
    default:
      return 'entertainment.visual.loading';
  }
}

/** Whether the player still waits for the runtime (keep the timeout armed). */
export function ngePlayerPending(state: NgePlayerState): boolean {
  return state.phase === 'loading' || state.phase === 'launching';
}
