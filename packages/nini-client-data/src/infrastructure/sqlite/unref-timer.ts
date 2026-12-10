/**
 * `T637` — a background timer must never be the reason a process stays alive.
 *
 * A long-period housekeeping timer (reconcile: 10 min, purge: 15 min, the
 * indexer's debounce) is **not active work**. It is a promise to look again
 * later, and "later" is meaningless once nobody is using the database any more.
 * A timer that holds a libuv handle open turns that promise into a process
 * liveness decision: forget one `close()` and a CLI, a test file or a script
 * waits out the full 15-minute purge interval with **no error, no output and no
 * CPU use** — the event loop is idle but cannot exit.
 *
 * `handle.unref()` tells Node "do not count this handle when deciding whether
 * the loop is empty", which is exactly the lifetime this class of timer wants.
 *
 * What `unref` does **not** change: a timer that is unref'd still fires on
 * schedule while the loop has any other work (an open socket, a pending
 * promise, another timer). It only removes the timer from the *exit decision*.
 * Scheduling semantics — when purge is re-armed, which deadline the indexer
 * keeps, the reconcile period — are untouched.
 *
 * `unref` is optional on purpose: browsers and React Native hand back a numeric
 * or platform handle with no `unref` method, and `?.()` degrades to a plain
 * timer there. There is no environment sniffing here; the call is a no-op where
 * the method does not exist.
 *
 * An injected clock (a test's fake timer) is unaffected: it is the caller's
 * implementation, and this helper is only the *default* clock's body.
 *
 * ## The one-line rule for which timer gets what
 *
 * **A timer that waits for "the next time nobody is waiting on me" is
 * background → `unref`. A timer that is a step inside what the caller is
 * `await`ing right now is foreground → must stay referenced.**
 *
 * The indexer has both, and they used to share one `setTimeout`:
 *
 *   - the debounce ("look again in N ms") is background — `backgroundTimeout`;
 *   - `#sleep(yieldMs)` between segments is *the awaited work itself*: a caller
 *     doing `await indexer.drain()` (or awaiting any promise that resumes after
 *     a segment) is waiting for that sleep to end. Unref'ing it lets Node
 *     conclude "loop empty" **mid-build** and drop the await, silently: no
 *     error, no output, the index half-built. So it is a plain, referenced
 *     `setTimeout` — `foregroundTimeout`.
 */

/**
 * Escape hatch for the negative proof in `scripts/unref-timer.test.mjs`: with
 * `NINI_KEEP_TIMERS_REF=1` the default clock behaves like the old code (a
 * referenced timer), so "an unclosed storage hangs the process" can be
 * demonstrated red on demand. Never set in production; the default is unref'd.
 */
function keepTimersReferenced(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.NINI_KEEP_TIMERS_REF === '1';
}

/**
 * `NINI_UNREF_SLEEP=1` forces the foreground yield timer (below) to be unref'd.
 * It exists only so `scripts/unref-timer.test.mjs` can reproduce the defect the
 * split fixes — a drain that exits mid-build with no output. Never set in
 * production.
 */
function unrefForegroundSleep(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.NINI_UNREF_SLEEP === '1';
}

/**
 * `setTimeout` for a background housekeeping timer, detached from the loop's
 * exit decision. Use it **only** at the default-clock layer: a scheduling site
 * calling `unref` itself would silently override a caller-injected clock.
 *
 * The handle is returned unchanged, so `clearTimeout(handle)` still works — an
 * unref'd timer is cleared exactly like a referenced one.
 */
export function backgroundTimeout(run: () => void, ms: number): unknown {
  const handle = setTimeout(run, ms);
  if (!keepTimersReferenced()) {
    (handle as { unref?: () => void }).unref?.();
  }
  return handle;
}

/**
 * `setTimeout` for a **foreground** yield: a pause that a caller is currently
 * `await`ing as part of work it asked for (the indexer's segment-to-segment
 * sleep). It stays referenced so the process cannot exit between two segments
 * of a build the caller is still waiting on.
 *
 * Deliberately the *plain* timer: there is no `unref` here, because "the caller
 * has nothing else pending" is not a reason to abandon its own await.
 */
export function foregroundTimeout(run: () => void, ms: number): unknown {
  const handle = setTimeout(run, ms);
  if (unrefForegroundSleep()) {
    (handle as { unref?: () => void }).unref?.();
  }
  return handle;
}
