/**
 * `/stop` on the phone — end the running turn from the composer.
 *
 * Same contract as the web console (`apps/web/src/lib/slashStop.ts`), kept
 * dependency-free so the mobile test compiles it with the workspace `tsc`:
 *
 *   - a running turn (pending / sending / `status === 'running'`) → the store's
 *     existing `abort(sessionId)` (which also clears the §28 queue on the
 *     service side and reports what it dropped);
 *   - an idle session → one neutral notice, **no request at all**;
 *   - `/stop` is never a prompt: `send()` routes it here before the POST.
 */

/** What the composer matches: `/stop` exactly, nothing else. */
export const STOP_COMMAND = '/stop';

/** Which line a `/stop` leaves behind; the caller resolves the i18n key. */
export type StopNotice = 'stopped' | 'idle';

/** i18n keys, one per notice — copy lives in `src/i18n.ts`, never inline here. */
export const STOP_NOTICE_KEYS: Record<StopNotice, string> = {
  stopped: 'mobile.stop.stopped',
  idle: 'mobile.stop.noTurn',
};

export interface StopCommandDeps {
  /** `turnIsRunning({ pendingTurn, sending, status })` — the same input as the ■. */
  running: boolean;
  /** The existing store action (`POST …/abort` + queue clear); never a prompt send. */
  abort: () => Promise<unknown>;
  /** Show one notice for the outcome. */
  notice: (notice: StopNotice, i18nKey: string) => void;
}

/** True for the one local command this module owns: `/stop` (trim-tolerant). */
export function isStopCommand(text: string): boolean {
  return text.trim() === STOP_COMMAND;
}

/** Run `/stop`; returns the branch it took so the caller/test can assert it. */
export async function runStopCommand(deps: StopCommandDeps): Promise<StopNotice> {
  if (!deps.running) {
    deps.notice('idle', STOP_NOTICE_KEYS.idle);
    return 'idle';
  }
  await deps.abort();
  deps.notice('stopped', STOP_NOTICE_KEYS.stopped);
  return 'stopped';
}
