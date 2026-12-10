/**
 * `T637` — a background timer must never be the reason a process stays alive.
 *
 * **The one-line rule for which timer gets what**
 *
 * **A timer that waits for "the next time nobody is waiting on me" is
 * background → `unref`. A timer that is a step inside what the caller is
 * `await`ing right now is foreground → must stay referenced.**
 *
 * `T638` moved the implementation to `src/kernel/timer-lifetime.ts` (same two
 * functions, same rule) because the **application** layer needs them too —
 * `tab-coordinator`, `write-behind`, `shadow-compare` and `write-gateway` own
 * background/foreground timers of their own, and `application` must not import
 * `infrastructure` (the arrow only points downward). This file stays as the
 * SQLite subtree's entry point so `search-indexer` / `storage-sqlite` keep their
 * imports; read `kernel/timer-lifetime.ts` for the full reasoning, the
 * foreground counter-examples and the escape hatches used by the negative
 * proofs.
 *
 * Scheduling semantics are untouched by either commit: `unref` only removes a
 * timer from the loop's *exit* decision — it still fires on schedule while any
 * other work keeps the loop alive.
 */

export { backgroundTimeout, foregroundTimeout } from '../../kernel/timer-lifetime';
