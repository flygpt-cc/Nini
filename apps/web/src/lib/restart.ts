/**
 * Remote restart, client side: the capability gate, the state machine, the
 * `/api/info` poll and the copy the panel renders.
 *
 * The daemon answers `POST /api/service/restart` with **202** and then stops
 * itself (see `apps/nini-service/nini_service/restart_api.py`), so the console
 * cannot learn the outcome from that response: it has to watch `GET /api/info`
 * until the new process answers again. Everything here is dependency-free and
 * timer-injected so the node tests can pin the cadence with a fake clock.
 *
 * Contract:
 *   POST /api/service/restart  → 202 {restarting,pid,version,wait}
 *                              → 409 {code:"restart_in_progress"}
 *   GET  /api/info             → 200 {version,…}            (recovered)
 *   GET  /api/info.restart     → {requested_at,last_error}  (omitted when quiet)
 *   capability                 → "service.restart"
 */

/** `/api/info.capabilities` entry that advertises the restart route. */
export const RESTART_CAPABILITY = 'service.restart';
/** The console probes `/api/info` once a second … */
export const RESTART_POLL_INTERVAL_MS = 1000;
/** … and gives up (honestly) after 30 s. */
export const RESTART_TIMEOUT_MS = 30_000;
/** `nini serve` default; used when the console cannot read the direct URL. */
export const DEFAULT_SERVICE_PORT = 4096;

/** True when the daemon advertises `POST /api/service/restart`. */
export function hasRestartCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.some((item) => item === RESTART_CAPABILITY);
}

/**
 * The panel is rendered only when the daemon advertises the route **and** the
 * caller is a super admin (host / admin guest, T1301). An older daemon or a
 * member must not see a button whose click would be refused; a missing
 * `actor_role` fails closed like every other role gate.
 */
export function restartPanelVisible(capabilities: unknown, actorRole?: unknown): boolean {
  // Same predicate as `settingsSections.isSuperAdminRole` (kept inline so this
  // module stays import-free for the node test that loads the TS file directly).
  const superAdmin = actorRole === 'host' || actorRole === 'admin';
  return hasRestartCapability(capabilities) && superAdmin;
}

/** `{requested_at,last_error}` of `/api/info.restart`, tolerant of any shape. */
export function restartNotice(raw: unknown): { lastError: string | null } {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const block =
    record.restart && typeof record.restart === 'object'
      ? (record.restart as Record<string, unknown>)
      : {};
  const error = block.last_error;
  const lastError = typeof error === 'string' && error.trim() ? error.trim() : null;
  return { lastError };
}

/** The `version` a live `/api/info` answers with; `null` while it is down. */
export function probeVersion(raw: unknown): string | null {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const version = record.version;
  return typeof version === 'string' && version.trim() ? version.trim() : null;
}

/** Port of a direct base URL (`http://127.0.0.1:4096`), defaulting to 4096. */
export function servicePort(baseUrl: string | null | undefined): number {
  if (typeof baseUrl !== 'string' || !baseUrl) return DEFAULT_SERVICE_PORT;
  try {
    const url = new URL(baseUrl);
    if (url.port) return Number(url.port);
    return url.protocol === 'https:' ? 443 : 80;
  } catch {
    return DEFAULT_SERVICE_PORT;
  }
}

/**
 * The command a person runs over SSH when the console cannot see the service
 * come back. Deliberately concrete — the panel must never promise "it will
 * recover on its own".
 */
export function recoveryCommand(port: number = DEFAULT_SERVICE_PORT): string {
  return `nini serve --detach --port ${port}`;
}

/** `409 restart_in_progress` surfaces as a `NiniApiError` (status + code). */
export function isRestartConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; code?: unknown; body?: unknown };
  if (record.status === 409) return true;
  if (record.code === 'restart_in_progress' || record.code === 'conflict') return true;
  const body = record.body as { code?: unknown } | undefined;
  return Boolean(body && body.code === 'restart_in_progress');
}

/* ------------------------------------------------------------- the machine */

export type RestartState =
  | { phase: 'idle' }
  | { phase: 'confirm' }
  | { phase: 'restarting'; alreadyRunning: boolean }
  | { phase: 'recovered'; version: string; alreadyRunning: boolean }
  | { phase: 'timeout'; alreadyRunning: boolean }
  | { phase: 'failed'; message: string; copy?: string };

export type RestartResult =
  | { kind: 'recovered'; version: string; alreadyRunning: boolean }
  | { kind: 'timeout'; alreadyRunning: boolean }
  | { kind: 'cancelled'; alreadyRunning: boolean }
  /** `copy` — T1235: the localized sentence for a known server error code. */
  | { kind: 'failed'; message: string; copy?: string };

export const INITIAL_RESTART_STATE: RestartState = { phase: 'idle' };

export type RestartEvent =
  | { type: 'open' }
  | { type: 'cancel' }
  /** The confirm dialog was accepted; the POST is on the wire. */
  | { type: 'submit' }
  /** The POST answered 409: another client is already restarting. */
  | { type: 'busy' }
  | { type: 'settled'; result: RestartResult };

/** Transitions that the component dispatches; kept pure for the node tests. */
export function restartReducer(state: RestartState, event: RestartEvent): RestartState {
  switch (event.type) {
    case 'open':
      // Only the resting states open the confirm dialog: a restart in flight
      // must not be asked twice.
      return state.phase === 'confirm' || state.phase === 'restarting'
        ? state
        : { phase: 'confirm' };
    case 'cancel':
      return state.phase === 'confirm' ? INITIAL_RESTART_STATE : state;
    case 'submit':
      return state.phase === 'confirm' ? { phase: 'restarting', alreadyRunning: false } : state;
    case 'busy':
      return state.phase === 'restarting' ? { phase: 'restarting', alreadyRunning: true } : state;
    case 'settled': {
      if (state.phase !== 'restarting') return state;
      const result = event.result;
      switch (result.kind) {
        case 'recovered':
          return {
            phase: 'recovered',
            version: result.version,
            alreadyRunning: result.alreadyRunning,
          };
        case 'timeout':
          return { phase: 'timeout', alreadyRunning: result.alreadyRunning };
        case 'cancelled':
          return INITIAL_RESTART_STATE;
        case 'failed':
          return { phase: 'failed', message: result.message, ...(result.copy ? { copy: result.copy } : {}) };
      }
    }
  }
}

/** What the panel renders for one state — copy keys, never glued strings. */
export interface RestartView {
  /** The 重启服务 button: false only in the states where it may fire again. */
  buttonDisabled: boolean;
  confirmOpen: boolean;
  statusKey: string | null;
  statusParams: Record<string, string | number> | null;
  /** T1235 — a fully localized line (known server error code); wins over statusKey. */
  statusText: string | null;
  /** Only set after a timeout: the exact SSH command, never "it will recover". */
  recoveryCommand: string | null;
  tone: 'muted' | 'ok' | 'warn' | 'error';
}

export function restartView(state: RestartState, port: number): RestartView {
  switch (state.phase) {
    case 'idle':
      return base({ buttonDisabled: false });
    case 'confirm':
      return base({ buttonDisabled: true, confirmOpen: true });
    case 'restarting':
      return base({
        buttonDisabled: true,
        statusKey: state.alreadyRunning ? 'restart.state.busy' : 'restart.state.restarting',
        tone: 'muted',
      });
    case 'recovered':
      return base({
        statusKey: 'restart.state.recovered',
        statusParams: { version: state.version },
        tone: 'ok',
      });
    case 'timeout':
      return base({
        statusKey: 'restart.state.timeout',
        recoveryCommand: recoveryCommand(port),
        tone: 'warn',
      });
    case 'failed':
      return base({
        statusKey: state.copy ? null : 'restart.state.failed',
        statusParams: state.copy ? null : { message: state.message },
        statusText: state.copy ?? null,
        tone: 'error',
      });
  }
}

function base(patch: Partial<RestartView>): RestartView {
  return {
    buttonDisabled: false,
    confirmOpen: false,
    statusKey: null,
    statusParams: null,
    statusText: null,
    recoveryCommand: null,
    tone: 'muted',
    ...patch,
  };
}

/* ---------------------------------------------------------------- the poll */

export interface RestartTimers {
  now(): number;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realRestartTimers: RestartTimers = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type WatchResult =
  { kind: 'recovered'; version: string } | { kind: 'timeout' } | { kind: 'cancelled' };

export interface WatchOptions {
  probe: () => Promise<unknown>;
  timers?: RestartTimers;
  intervalMs?: number;
  timeoutMs?: number;
}

/**
 * Poll `GET /api/info` every second until it answers a version, or give up at
 * the deadline. A probe that rejects is the normal case while the daemon is
 * down — it never ends the watch early.
 */
export function watchRestart(options: WatchOptions): {
  done: Promise<WatchResult>;
  cancel: () => void;
} {
  const timers = options.timers ?? realRestartTimers;
  const interval = options.intervalMs ?? RESTART_POLL_INTERVAL_MS;
  const timeout = options.timeoutMs ?? RESTART_TIMEOUT_MS;
  const start = timers.now();
  let handle: unknown = null;
  let settled = false;
  let resolveDone!: (value: WatchResult) => void;
  const done = new Promise<WatchResult>((resolve) => {
    resolveDone = resolve;
  });

  const settle = (result: WatchResult) => {
    if (settled) return;
    settled = true;
    if (handle !== null) timers.clearTimeout(handle);
    handle = null;
    resolveDone(result);
  };

  const tick = async () => {
    if (settled) return;
    handle = null;
    if (timers.now() - start >= timeout) {
      settle({ kind: 'timeout' });
      return;
    }
    let version: string | null;
    try {
      version = probeVersion(await options.probe());
    } catch {
      version = null;
    }
    if (settled) return;
    if (version) {
      settle({ kind: 'recovered', version });
      return;
    }
    if (timers.now() - start >= timeout) {
      settle({ kind: 'timeout' });
      return;
    }
    handle = timers.setTimeout(tick, interval);
  };

  handle = timers.setTimeout(tick, interval);
  return { done, cancel: () => settle({ kind: 'cancelled' }) };
}

export interface PerformRestartOptions extends WatchOptions {
  /** `POST /api/service/restart`; resolves the 202 body, rejects `NiniApiError`. */
  post: () => Promise<unknown>;
  /** Called once the POST settled, with the phase to show while watching. */
  onPhase?: (phase: 'restarting' | 'busy') => void;
  /** T1235 — turn a POST failure into `{message, copy?}`; default keeps message. */
  describeError?: (error: unknown) => { message: string; copy?: string };
  signal?: AbortSignal;
}

/**
 * POST once, then watch `/api/info`. The 409 path does **not** post again: it
 * reports "another restart is in progress" and still watches, because that
 * other restart is the one this console is now waiting for.
 */
export async function performRestart(options: PerformRestartOptions): Promise<RestartResult> {
  const timers = options.timers ?? realRestartTimers;
  let alreadyRunning = false;
  try {
    await options.post();
  } catch (error) {
    if (!isRestartConflict(error)) {
      const described = options.describeError
        ? options.describeError(error)
        : { message: error instanceof Error ? error.message : String(error) };
      return { kind: 'failed', message: described.message, ...(described.copy ? { copy: described.copy } : {}) };
    }
    alreadyRunning = true;
  }
  if (options.signal?.aborted) return { kind: 'cancelled', alreadyRunning };
  options.onPhase?.(alreadyRunning ? 'busy' : 'restarting');

  const watch = watchRestart({
    probe: options.probe,
    timers,
    intervalMs: options.intervalMs,
    timeoutMs: options.timeoutMs,
  });
  const onAbort = () => watch.cancel();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await watch.done;
    if (result.kind === 'recovered') {
      return { kind: 'recovered', version: result.version, alreadyRunning };
    }
    if (result.kind === 'timeout') return { kind: 'timeout', alreadyRunning };
    return { kind: 'cancelled', alreadyRunning };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}
