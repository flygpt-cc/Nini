/**
 * `T637` / `T638` — a background timer must never be the reason a process stays
 * alive; a foreground timer must never be the reason it dies mid-await.
 *
 * A long-period housekeeping timer (reconcile: 10 min, purge: 15 min, the
 * indexer's debounce, a heartbeat, a reconnect backoff) is **not active work**.
 * It is a promise to look again later, and "later" is meaningless once nobody is
 * using the database any more. A timer that holds a libuv handle open turns that
 * promise into a process liveness decision: forget one `close()` and a CLI, a
 * test file or a script waits out the full 15-minute purge interval with **no
 * error, no output and no CPU use** — the event loop is idle but cannot exit.
 *
 * `handle.unref()` tells Node "do not count this handle when deciding whether
 * the loop is empty", which is exactly the lifetime this class of timer wants.
 *
 * What `unref` does **not** change: a timer that is unref'd still fires on
 * schedule while the loop has any other work (an open socket, a pending
 * promise, another timer). It only removes the timer from the *exit decision*.
 * Scheduling semantics — when purge is re-armed, which deadline the indexer
 * keeps, the reconcile period, the heartbeat period, the backoff ladder — are
 * untouched.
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
 * Two places have both roles, and their timers used to be one `setTimeout`:
 *
 *   - the search indexer: the debounce ("look again in N ms") is background —
 *     `backgroundTimeout`; `#sleep(yieldMs)` between segments is *the awaited
 *     work itself*: a caller doing `await indexer.drain()` (or awaiting any
 *     promise that resumes after a segment) is waiting for that sleep to end.
 *     Unref'ing it lets Node conclude "loop empty" **mid-build** and drop the
 *     await, silently: no error, no output, the index half-built. So it is a
 *     plain, referenced `setTimeout` — `foregroundTimeout`.
 *   - the write gateway (T638): the ack-timeout timer is the *only* thing that
 *     settles `submit()` / `request()` when the leader never answers. A caller
 *     `await`ing a receipt has nothing else pending on a quiet tab, so an
 *     unref'd timeout lets the process exit with the await unresolved and the
 *     promised 「未发送」 receipt never delivered. Foreground.
 *
 * Test doubles are background too: `ControllableTransport.delayNext()` hands a
 * frame back "a bit later" and returns `void`; whoever cares keeps the loop
 * alive with their own `await`, and the delay itself settles nothing.
 *
 * ## Where this lives
 *
 * In `kernel` (the innermost layer) and not next to the SQLite adapter, because
 * `application` timers (`tab-coordinator`, `write-behind`, `shadow-compare`,
 * `write-gateway`) need the same two functions and the arrow only points
 * downward — `application` must not import `infrastructure`. The SQLite side
 * re-exports these from `infrastructure/sqlite/unref-timer.ts` so `T637`'s call
 * sites keep their import.
 */

/**
 * Escape hatches for the negative proofs in `scripts/timer-lifetime.test.mjs`
 * (and `scripts/unref-timer.test.mjs`). Never set in production.
 *
 *   - `NINI_KEEP_TIMERS_REF=1` — the default clock behaves like the old code
 *     (referenced timers), so "an unclosed handle hangs the process" can be
 *     demonstrated red on demand.
 *   - `NINI_UNREF_FOREGROUND=1` / `NINI_UNREF_SLEEP=1` — force the foreground
 *     timer to be unref'd, so "a caller's await never settles / the process
 *     exits mid-write" can be demonstrated red on demand. `NINI_UNREF_SLEEP`
 *     is the older, indexer-specific spelling; both are accepted.
 */
function envFlag(name: string): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.[name] === '1';
}

function keepTimersReferenced(): boolean {
  return envFlag('NINI_KEEP_TIMERS_REF');
}

function unrefForegroundTimers(): boolean {
  return envFlag('NINI_UNREF_FOREGROUND') || envFlag('NINI_UNREF_SLEEP');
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
 * `setTimeout` for a **foreground** pause: a timer that is a step inside work a
 * caller is currently `await`ing (the indexer's segment-to-segment sleep; the
 * write gateway's ack timeout, which is what resolves the caller's receipt when
 * the leader stays silent). It stays referenced so the process cannot exit
 * between two segments of a build — or out of an unresolved `await` — with the
 * caller still waiting on a promise that will now never settle.
 *
 * Deliberately the *plain* timer: there is no `unref` here, because "the caller
 * has nothing else pending" is not a reason to abandon its own await.
 */
export function foregroundTimeout(run: () => void, ms: number): unknown {
  const handle = setTimeout(run, ms);
  if (unrefForegroundTimers()) {
    (handle as { unref?: () => void }).unref?.();
  }
  return handle;
}
