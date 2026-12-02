/**
 * App lifecycle bridge — "background = silent, foreground = resume from cursor".
 *
 * iOS/Android freeze a backgrounded app's JS at will. Keeping the event socket
 * open (and its 25 s heartbeat, and any timers) costs battery for a screen
 * nobody is looking at, so the app does the same thing the web console does on
 * `visibilitychange`:
 *
 *   background / inactive → abort the event stream, `transport.suspend()` (closes
 *                           the WS), stop timers; no new request is started
 *   active (from background) → `resume(cursor)` → the SDK reconnects with
 *                           `?since=<last applied seq>`, so only missed events
 *                           are replayed; then refresh the visible tail once
 *
 * The bridge is a pure module (no React, no `react-native` import) so
 * `apps/mobile/scripts/appstate-lifecycle.test.mjs` can drive it with a mocked
 * `AppState`.
 *
 * Contract §21 exception: `permission.requested` needs the user. V1 has no APNs,
 * so the degradation is "highlight on foreground (+ a local notification when
 * expo-notifications is installed and authorised)". That is why we never keep the
 * socket alive just for a permission: `onForeground` is enough.
 */

export type AppStateStatus = 'active' | 'background' | 'inactive' | 'unknown' | 'extension';

/** The slice of `AppState` we use (injectable for tests). */
export interface AppStateLike {
  currentState: string | null | undefined;
  addEventListener(
    type: 'change',
    listener: (state: AppStateStatus) => void,
  ): { remove?: () => void } | undefined;
}

export interface LifecycleDeps {
  /** Last applied event seq (the resume cursor). */
  cursor(): number;
  /** Background: abort the stream, close sockets, stop timers. */
  pause(): void;
  /** Foreground: re-attach the event stream starting at `since`. */
  resume(since: number): void;
  /** One refresh of the visible tail (the open conversation), after resume. */
  refreshTail(): Promise<void>;
  /** Called once per background→active transition (permission highlight, log). */
  onForeground?(): void;
  /** Dev-only line (AppState transition + request counters). */
  log?(message: string, detail?: unknown): void;
}

export interface LifecycleBridge {
  /** Current (tracked) state; exposed for tests/diagnostics. */
  readonly state: AppStateStatus;
  /** Detach the listener (provider unmount). */
  dispose(): void;
}

const BACKGROUND: ReadonlySet<AppStateStatus> = new Set(['background', 'inactive']);

export function createLifecycleBridge(
  deps: LifecycleDeps,
  appState: AppStateLike,
): LifecycleBridge {
  let current: AppStateStatus = (appState.currentState ?? 'active') as AppStateStatus;
  let disposed = false;

  const subscription = appState.addEventListener('change', (next) => {
    if (disposed) return;
    const previous = current;
    current = next;
    deps.log?.(`appstate ${previous} -> ${next}`);

    if (next === 'active' && BACKGROUND.has(previous)) {
      const since = deps.cursor();
      deps.resume(since);
      deps.log?.(`resume from seq ${since}`);
      void deps.refreshTail();
      deps.onForeground?.();
      return;
    }

    // `inactive` fires on the way to background (control centre, incoming call,
    // iOS permission sheet): treat it as background so nothing keeps running.
    if (BACKGROUND.has(next) && previous === 'active') {
      deps.pause();
      deps.log?.('pause (background)');
    }
  });

  return {
    get state() {
      return current;
    },
    dispose() {
      disposed = true;
      subscription?.remove?.();
    },
  };
}
