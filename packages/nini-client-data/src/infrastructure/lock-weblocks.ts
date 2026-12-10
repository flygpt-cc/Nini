import type { LeaderLockPort } from '../domain/ports';

/**
 * lock-weblocks (infrastructure, order 0) — the `Web Locks` half of §11.3.
 *
 * `LeaderLockPort.request(name, onGranted)` is a *faithful subset* of
 * `navigator.locks.request(name, callback)`: the callback runs only once the
 * exclusive lock is held and it stays held until the tab calls the `release`
 * it was handed. This file is the only place that knows about
 * `navigator.locks`; the coordinator only ever sees the port (domain).
 *
 * Degradation is explicit, never an exception: an environment without Web
 * Locks (SSR, old WebView, a test) gets `null`, and `TabCoordinator` turns that
 * into the single-writer mode (`degraded: true`).
 *
 * A rejected lease is *not* degraded into "pretend I hold the lock": the
 * coordinator keeps saying 「正在切换写者」 (writes refused), which is the honest
 * state — two tabs must never both believe they are the writer.
 */

/** The subset of `LockManager` this adapter touches. */
export interface WebLocksLike {
  request<T>(name: string, callback: (lock: unknown) => Promise<T> | T): Promise<T>;
}

/** `navigator.locks` when the environment has it, otherwise `null`. */
export function defaultWebLocks(): WebLocksLike | null {
  const navigatorLike = (globalThis as unknown as { navigator?: { locks?: WebLocksLike } })
    .navigator;
  const locks = navigatorLike?.locks;
  return locks && typeof locks.request === 'function' ? locks : null;
}

/**
 * Adapt `navigator.locks` to `LeaderLockPort`, or return `null` when the
 * environment has no Web Locks. Pass an explicit `locks` (including `null`) in
 * tests; omit it to use the platform.
 */
export function createWebLocksLeaderLock(
  locks: WebLocksLike | null | undefined = defaultWebLocks(),
): LeaderLockPort | null {
  if (!locks || typeof locks.request !== 'function') return null;
  const manager = locks;

  return {
    request(lockName: string, onGranted: (release: () => void) => void): void {
      let settle: () => void = () => undefined;
      // The Web Locks callback must stay pending while the tab holds the lease;
      // resolving it *is* releasing the lock.
      const held = new Promise<void>((resolve) => {
        settle = resolve;
      });
      let granted = false;

      const run = manager.request(lockName, async (): Promise<void> => {
        granted = true;
        try {
          onGranted(() => settle());
        } finally {
          await held;
        }
      });

      void Promise.resolve(run).catch(() => {
        // Never granted → nothing to release, and no unhandled rejection. The
        // coordinator keeps refusing writes until a real lease exists.
        if (!granted) settle();
      });
    },
  };
}
