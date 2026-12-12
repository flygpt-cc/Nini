/**
 * Bound every test process: a leaked handle (interval, socket, pending timer)
 * turns into a loud failure instead of a hung `npm test`.
 */
import path from 'node:path';

const DEFAULT_MS = 45_000;

export function installWatchdog(ms = DEFAULT_MS) {
  if (process.env.NINI_TEST_WATCHDOG === 'off') return () => {};

  const budget = Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_MS;
  const name = path.basename(process.argv[1] ?? 'test-process');

  const timer = setTimeout(() => {
    process.stderr.write(
      `${name}: still running after ${budget} ms — leaked handle? ` +
        `(listening socket / interval / child process)\n`,
    );
    process.exit(2);
  }, budget);
  timer.unref?.();

  return () => clearTimeout(timer);
}
