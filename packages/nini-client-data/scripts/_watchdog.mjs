/**
 * `T629` — a test process must never hang forever.
 *
 * Incident (2026-12-10 18:06): a serial `for f in …; do node scripts/$f.test.mjs
 * | grep … | head -6; done` loop sat on `ws-e2e.test.mjs` for **6h 21m** at 0.0%
 * CPU. `lsof` showed two IPv6 LISTEN sockets still bound; `sample` showed the
 * main thread parked in `uv_run → uv__io_poll → kevent` — the event loop was
 * idle but kept alive by an unclosed listening socket, so Node never exited.
 * The pumping pipe (`| grep | head`) also swallowed the exit code, so a red
 * test looked like "no output" instead of a failure.
 *
 * This guard turns that silent hang into a loud, bounded failure. `node:test`
 * has no built-in per-file timeout, macOS has no coreutils `timeout`, and a
 * process wrapper would change argv / signal semantics / stdio hand-off — so
 * the guard is installed *inside each entry file* instead.
 *
 * Threshold: `45_000 ms`. Measured at `d9a50ad`, every one of the 28 test
 * files in this package's `test` chain finishes in 0.5–3.5 s warm (slowest:
 * `migration-drill.test.mjs` at ~3.5 s). 45 s is therefore >10× the slowest
 * warm file — deliberately generous so a cold TypeScript build, a loaded CI
 * runner, or a slow disk can never trip it, while a genuinely leaked handle is
 * caught inside a minute instead of six hours. It is not `1 s`: a guard that
 * kills legitimate work is worse than no guard.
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
