/**
 * `T633` — a test process must never hang forever (mobile mirror of `T629`).
 *
 * T629 installed this guard in `packages/nini-client-data/scripts/_watchdog.mjs`
 * after a serial `for f in …; do node scripts/$f.test.mjs | grep … | head -6; done`
 * loop sat on `ws-e2e.test.mjs` for **6h 21m** at 0.0% CPU: two IPv6 LISTEN
 * sockets were still bound, the main thread was parked in
 * `uv_run → uv__io_poll → kevent`, the event loop was idle but kept alive, and
 * the pumping pipe swallowed the exit code so the red test looked like "no
 * output". The same failure shape exists in this package: `relay-rpc.test.mjs`
 * starts a real `http` server and a `ws` server (`listen(0)`), and any future
 * entry that opens a socket / interval / child process would hang the serial
 * `test` chain in `apps/mobile/package.json` with no message at all.
 *
 * Deliberately a **private copy**, not an import of the `nini-client-data`
 * module: a cross-package relative path
 * (`../../../packages/nini-client-data/scripts/_watchdog.mjs`) couples two
 * independently-versioned packages and silently breaks the first time either
 * directory layout or pack boundary moves. 38 lines of duplication is cheaper
 * than that coupling; the two copies are kept byte-compatible in behaviour
 * (same 45 s budget, same unref'd timer, same exit code, same escape hatch).
 *
 * Threshold: `45_000 ms`, identical to client-data. Warm, every file in this
 * package's `test` chain finishes in 0.6–4 s; the slowest test here
 * (`relay-rpc.test.mjs`) is ~2.9 s wall / ~2.1 s of tests. 45 s is >10× that,
 * so a cold `tsc` build or a loaded CI runner can never trip it, while a real
 * leaked handle is caught inside a minute instead of six hours. It is not `1 s`:
 * a guard that kills legitimate work is worse than no guard.
 */

import path from 'node:path';

const DEFAULT_MS = 45_000;

/**
 * Arm a one-shot watchdog for the current test process.
 *
 * The timer is `.unref()`ed: while the event loop has real work it keeps
 * ticking; once the loop would otherwise drain (normal exit) the unref'd timer
 * is discarded and does not delay shutdown by a single millisecond. It only
 * fires when the loop is still alive *because something leaked a handle* — a
 * listening socket, an interval, a child process — which is exactly the
 * incident's shape.
 *
 * @param {number} [ms] inactivity budget before the process is declared hung.
 * @returns {() => void} disposer that clears the timer (optional to call).
 */
export function installWatchdog(ms = DEFAULT_MS) {
  // Escape hatch for debugging a genuinely long-running investigation.
  if (process.env.NINI_TEST_WATCHDOG === 'off') return () => {};

  const budget = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_MS;
  const name = path.basename(process.argv[1] ?? 'test-process');

  const timer = setTimeout(() => {
    process.stderr.write(
      `${name}: still running after ${budget} ms — leaked handle? ` +
        `(listening socket / interval / child process)\n`,
    );
    // Exit 2 so the failure is distinguishable from an assertion (exit 1).
    process.exit(2);
  }, budget);

  // Do not let the watchdog itself keep the process alive.
  timer.unref?.();

  return () => clearTimeout(timer);
}
