/**
 * 「重启服务」 as data (pure, unit-tested).
 *
 * The daemon can restart itself from any paired client: `POST
 * /api/service/restart` answers **202** `{restarting, pid, version}` and then
 * stops, a detached helper starts it again. The phone cannot ride that out on
 * one socket — the ack and the death are 400 ms apart — so the flow is:
 *
 *   1. a native confirm (the socket *will* drop, a running turn is interrupted);
 *   2. exactly one POST; a second request inside the window is **409
 *      `restart_in_progress`**, which is a state, not a failure;
 *   3. poll `GET /api/info` every second (`cache:false` — a cached answer would
 *      "recover" before the daemon did), up to 30 s;
 *   4. succeed when `/api/info` answers (the new version is the receipt),
 *      otherwise say plainly that it did not come back and print the command
 *      that brings it back by hand.
 *
 * Two more things this module owns because they are decisions, not layout:
 *
 *   - **the capability gate** (`service.restart`): an older daemon hides the
 *     row and never sees a request;
 *   - **error suppression** while a restart is in flight: the socket drop is
 *     expected, so its `socket`/`network_error` banner must not be painted —
 *     the user would read "connection lost" as "the restart broke something".
 *     The reconnect itself is the SDK transport's existing backoff loop; we do
 *     not write a second one.
 *
 * Dependency-free apart from `t()` (same shape as `connection/disconnect.ts`),
 * so `scripts/restart.test.mjs` compiles and imports it without a renderer.
 */

import { t } from '../i18n';
import { serviceErrorCopy } from '../lib/error-banner';

/** `/api/info.capabilities` entry that makes the restart entry meaningful. */
export const RESTART_CAPABILITY = 'service.restart';

/** Poll cadence and the hard ceiling the copy promises. */
export const RESTART_POLL_INTERVAL_MS = 1000;
export const RESTART_DEADLINE_MS = 30_000;

/** The port a bare `http://host` daemon listens on (`nini serve` default). */
export const DEFAULT_SERVICE_PORT = 4096;

/** 409 body code: a restart was already requested inside the window. */
export const RESTART_IN_PROGRESS = 'restart_in_progress';

/* ------------------------------------------------------------------- phases */

export type RestartPhase =
  /** Nothing asked yet (or a settled state the user may retry from). */
  | 'idle'
  /** The 202 is not back yet; the row is already disabled. */
  | 'posting'
  /** Waiting for `/api/info` to answer again. */
  | 'polling'
  /** `/api/info` answered: the daemon is up (version is the receipt). */
  | 'done'
  /** 30 s of silence: the copy stops promising and prints the way back. */
  | 'timeout'
  /** 409: someone (this phone twice, or another client) is already restarting. */
  | 'in_progress'
  /** The POST itself failed; nothing is known about the daemon. */
  | 'failed';

/** Everything the row needs; data only, the copy is derived per language. */
export interface RestartState {
  phase: RestartPhase;
  /** Version reported by the polling `/api/info` after recovery. */
  version?: string | null;
  /** `/api/info.restart.last_error` from the latest read (old failure). */
  lastError?: string | null;
  /**
   * T1235 — the POST failure that ended in `failed`, kept whole so the copy
   * layer can name a known server code (`restart_helper_failed`, …) instead of
   * a fixed “failed” line. Unknown errors keep the old line.
   */
  error?: unknown;
}

/** The state before anything was asked. */
export const IDLE_RESTART: RestartState = { phase: 'idle' };

/** The two phases in which the socket is expected to be down. */
export function isRestartActive(phase: RestartPhase): boolean {
  return phase === 'posting' || phase === 'polling';
}

/** Does `/api/info` advertise the remote restart endpoint? */
export function hasRestartCapability(capabilities: readonly string[] | null | undefined): boolean {
  return Array.isArray(capabilities) && capabilities.includes(RESTART_CAPABILITY);
}

/**
 * The row is only tappable when the daemon advertises the endpoint **and** no
 * restart is already running (the double-tap / re-entrancy guard, so the second
 * tap cannot become a second POST).
 */
export function canStartRestart(
  capabilities: readonly string[] | null | undefined,
  phase: RestartPhase,
): boolean {
  return hasRestartCapability(capabilities) && !isRestartActive(phase);
}

/* --------------------------------------------------------------------- copy */

export interface RestartCopy {
  /** Row label: 「重启服务」. */
  action: string;
  /** One-line hint under the label. */
  hint: string;
  /** Native confirm: title / body / buttons. */
  title: string;
  message: string;
  cancel: string;
  confirm: string;
}

export function restartCopy(): RestartCopy {
  return {
    action: t('mobile.restart.action'),
    hint: t('mobile.restart.hint'),
    title: t('mobile.restart.title'),
    message: t('mobile.restart.body'),
    cancel: t('action.cancel'),
    confirm: t('mobile.restart.confirm'),
  };
}

/** Only the subset of `AlertButton` this flow needs (RN's type is structural). */
export interface RestartAlertButton {
  text: string;
  style: 'cancel' | 'destructive';
  onPress?: () => void;
}

/**
 * `Alert.alert` buttons for the restart confirmation. Cancel carries **no**
 * handler — dismissing the dialog can never POST. Confirm runs the callback.
 */
export function restartAlertButtons(onConfirm: () => void): RestartAlertButton[] {
  const copy = restartCopy();
  return [
    { text: copy.cancel, style: 'cancel' },
    { text: copy.confirm, style: 'destructive', onPress: onConfirm },
  ];
}

/* ------------------------------------------------------------- the command */

/**
 * The port the phone knows: the explicit one in a direct base URL, otherwise
 * `null` (relay mode does not expose it; `nini serve` then defaults to 4096,
 * which is also what `nini restart` falls back to).
 */
export function servicePortFrom(baseUrl: string | null | undefined): number | null {
  if (!baseUrl) return null;
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/:]+(?::(\d+))?/i.exec(baseUrl.trim());
  const port = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

/** 「nini serve --detach --port <port>」 — copy-pasteable, no promise attached. */
export function recoveryCommand(port?: number | null): string {
  const known = typeof port === 'number' && Number.isInteger(port) && port > 0 ? port : null;
  return `nini serve --detach --port ${known ?? DEFAULT_SERVICE_PORT}`;
}

/* --------------------------------------------------------- /api/info.restart */

/** What `GET /api/info.restart` carries (both keys may be absent). */
export interface RestartInfo {
  requestedAt: number | null;
  lastError: string | null;
}

export function restartInfoOf(info: unknown): RestartInfo {
  const block = (info as { restart?: unknown } | null | undefined)?.restart;
  if (!block || typeof block !== 'object') return { requestedAt: null, lastError: null };
  const record = block as Record<string, unknown>;
  const requestedAt = typeof record.requested_at === 'number' ? record.requested_at : null;
  const lastError =
    typeof record.last_error === 'string' && record.last_error.trim()
      ? record.last_error.trim()
      : null;
  return { requestedAt, lastError };
}

/** Warning line + recovery command for a `last_error` the daemon kept. */
export interface RestartWarning {
  text: string;
  command: string;
}

export function restartWarning(
  lastError: string | null | undefined,
  port?: number | null,
): RestartWarning | null {
  const reason = typeof lastError === 'string' ? lastError.trim() : '';
  if (!reason) return null;
  return {
    text: t('mobile.restart.lastErrorWarning', { reason }),
    command: recoveryCommand(port),
  };
}

/* ----------------------------------------------------------------- the row */

export type RestartTone = 'busy' | 'ok' | 'warn' | 'error';

export interface RestartStatus {
  text: string;
  tone: RestartTone;
  /** Present on timeout / last_error: the way back, verbatim. */
  command?: string;
}

/** Under the row: null while idle, otherwise the one line that explains it. */
export function restartStatus(state: RestartState, port?: number | null): RestartStatus | null {
  switch (state.phase) {
    case 'posting':
    case 'polling':
      return { text: t('mobile.restart.running'), tone: 'busy' };
    case 'in_progress':
      return { text: t('mobile.restart.busy'), tone: 'warn' };
    case 'done': {
      const version = typeof state.version === 'string' ? state.version.trim() : '';
      return {
        text: version ? t('mobile.restart.done', { version }) : t('mobile.restart.doneNoVersion'),
        tone: 'ok',
      };
    }
    case 'timeout':
      return {
        text: t('mobile.restart.timeout'),
        tone: 'error',
        command: recoveryCommand(port),
      };
    case 'failed': {
      // T1235 — a known server code gets its localized sentence (title · body),
      // exactly like the web RestartPanel; unknown failures keep the old line.
      const copy = serviceErrorCopy(state.error);
      return {
        text: copy ? `${copy.title} · ${copy.hint}` : t('mobile.restart.failed'),
        tone: 'error',
      };
    }
    case 'idle':
    default:
      return null;
  }
}

/* --------------------------------------------------- expected socket errors */

/** Codes a dropped/restarting socket produces (HTTP status `0`, relay RPC). */
const CONNECTION_ERROR_CODES = new Set([
  'socket',
  'stream',
  'relay',
  'offline',
  'network_error',
  'timeout',
  'websocket_unavailable',
  'rpc_timeout',
  'rpc_offline',
  'rpc_disconnected',
  'http_0',
]);

const CONNECTION_ERROR_TEXT =
  /connection (?:lost|closed|dropped)|连接(?:已)?断开|连接中断|failed to fetch|network request failed|websocket/i;

/** Does this error describe the link, as opposed to a rejected action? */
export function isConnectionError(
  error: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  if (!error) return false;
  const code = typeof error.code === 'string' ? error.code : '';
  if (CONNECTION_ERROR_CODES.has(code)) return true;
  const message = typeof error.message === 'string' ? error.message : '';
  return CONNECTION_ERROR_TEXT.test(message);
}

/**
 * Drop the connection banner while the restart is expected to have killed the
 * socket. Any other error (a real 4xx/5xx) is still shown: suppression is
 * scoped to the link, not to "hide everything".
 */
export function restartSuppressesError(
  phase: RestartPhase,
  error: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  return isRestartActive(phase) && isConnectionError(error);
}

/* -------------------------------------------------------------- error parse */

/** 409 `restart_in_progress` (HTTP or relay RPC) → true. */
export function isRestartInProgress(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; code?: unknown; body?: unknown };
  if (record.status === 409) return true;
  if (record.code === RESTART_IN_PROGRESS) return true;
  const body = record.body;
  return (
    !!body && typeof body === 'object' && (body as { code?: unknown }).code === RESTART_IN_PROGRESS
  );
}

/** The 202 body: `{restarting:true,…}`. Anything else is not an accepted restart. */
export function isRestartAccepted(body: unknown): boolean {
  return (
    !!body && typeof body === 'object' && (body as { restarting?: unknown }).restarting === true
  );
}

/* ----------------------------------------------------------------- the flow */

export interface RestartFlowDeps {
  /** `POST /api/service/restart` (resolves with the 202 body). */
  post(): Promise<unknown>;
  /** `GET /api/info` with `cache:false`. Rejections mean "still down". */
  info(): Promise<unknown>;
  /** Injected so tests can run 30 fake seconds without waiting. */
  sleep(ms: number): Promise<void>;
  /** Every state change, including the settled one. */
  onState(state: RestartState): void;
  /** Port the recovery command names (`null` → default). */
  port?: number | null;
}

export interface RestartFlow {
  readonly state: RestartState;
  /** Begin the restart; a second call while active is a no-op. */
  start(): Promise<RestartState>;
}

/**
 * The restart as a small state machine:
 * posting → (409 ⇒ in_progress | error ⇒ failed) → polling
 *         → (info answers ⇒ done | 30 polls ⇒ timeout).
 *
 * A second `start()` while posting/polling returns the same promise-less state
 * and cannot send a second POST.
 */
export function createRestartFlow(deps: RestartFlowDeps): RestartFlow {
  let state: RestartState = IDLE_RESTART;
  const commit = (next: RestartState): RestartState => {
    state = next;
    deps.onState(state);
    return state;
  };

  const start = async (): Promise<RestartState> => {
    if (isRestartActive(state.phase)) return state;

    commit({ phase: 'posting', lastError: state.lastError ?? null });

    let body: unknown;
    try {
      body = await deps.post();
    } catch (error) {
      if (isRestartInProgress(error)) {
        return commit({ phase: 'in_progress', lastError: state.lastError ?? null });
      }
      return commit({ phase: 'failed', lastError: state.lastError ?? null, error });
    }
    if (!isRestartAccepted(body)) {
      return commit({ phase: 'failed', lastError: state.lastError ?? null });
    }

    commit({ phase: 'polling', lastError: state.lastError ?? null });

    let elapsed = 0;
    while (elapsed < RESTART_DEADLINE_MS) {
      await deps.sleep(RESTART_POLL_INTERVAL_MS);
      elapsed += RESTART_POLL_INTERVAL_MS;
      let info: unknown;
      try {
        info = await deps.info();
      } catch {
        continue; // still restarting: keep polling until the deadline
      }
      if (!info || typeof info !== 'object') continue;
      return commit({
        phase: 'done',
        version:
          typeof (info as { version?: unknown }).version === 'string'
            ? (info as { version: string }).version
            : null,
        lastError: restartInfoOf(info).lastError,
      });
    }

    return commit({ phase: 'timeout', lastError: state.lastError ?? null });
  };

  return {
    get state() {
      return state;
    },
    start,
  };
}
