/**
 * T701 — the reconnect side of the outbox: what an unconfirmed intent becomes
 * when the link comes back.
 *
 * T666 built this loop for **deletions** only, because that was the one
 * operation that stayed queued while offline. T701 makes rename and pin behave
 * the same way ("local first, durable, replayed"), so the loop is now the loop
 * it always described: *every* `rename` / `pin` / `delete` intent, in queue
 * order, one attempt each.
 *
 * The rules it enforces:
 *
 *   - **one queue, in order.** `pendingWrites()` is sorted by the seam's
 *     `local_seq`, so "rename, then pin, then delete" is sent in that order —
 *     which is the only ordering a user can observe (per session).
 *   - **sequential, not parallel.** Two requests racing would make the report
 *     per-intent meaningless and would let a delete overtake the rename before
 *     it. The queue is a handful of intents; order is worth the latency.
 *   - **bounded retry, never a busy loop.** A transient failure costs one
 *     attempt and the package's backoff (`deferWrite` → 0.5 s … 30 s, 20
 *     attempts). An intent whose stamp is still in the future is not sent. A
 *     paused link (background, teardown) is **not** a failure and costs nothing.
 *   - **terminal answers settle, they do not retry**: 404 = already achieved,
 *     409 = another writer won, other 4xx = this request can never land.
 *   - **a failed replay does not roll back.** The user asked for the change
 *     while offline; a flaky reconnect must not undo it. Only the *interactive*
 *     path rolls back (see `local/intent.ts::classifyWriteFailure`).
 *   - **no transport.** `send` and `settle` are injected: the caller owns
 *     `PATCH/POST/DELETE /api/sessions/{id}`, its 404-is-success rule and the
 *     store dispatch that follows a settle.
 */

import {
  authoritativeRowFrom,
  classifyWriteFailure,
  type WriteFailureVerdict,
} from './intent';
import type { LocalPendingWrite, LocalWriteKind, MobileLocalSeam } from './seam';

/** The seam calls a replay needs: the queue, the attempt recorder, the parker. */
export type LocalReplayLayer = Pick<
  MobileLocalSeam,
  'pendingWrites' | 'deferWrite' | 'parkWrite'
>;

export interface LocalReplayRequest {
  client_request_id: string;
  local_id: string;
  session_id: string;
  kind: string;
  payload: Record<string, unknown>;
}

/** What a landed request tells the local layer (the service's row, if any). */
export interface LocalReplaySendResult {
  row?: Record<string, unknown> | null;
}

export type LocalReplayResult =
  /** Landed; the caller settled the intent. */
  | 'confirmed'
  /** 404: nothing left to do (a delete's goal, or a session deleted elsewhere). */
  | 'absent'
  /** 409: the service's row won; the caller adopts it. */
  | 'conflict'
  /** Permanent refusal: the intent will never land as written. */
  | 'rejected'
  /**
   * This connection's attempt budget is spent. The intent — and the change on
   * screen — is kept; the next connection re-arms it. NOT a failure to roll back.
   */
  | 'parked'
  /** Not sent this round (backoff, or a paused link). Still queued. */
  | 'deferred'
  /** Not this loop's kind / unreadable target. */
  | 'skipped';

export interface LocalReplayOutcome {
  kind: LocalWriteKind;
  session_id: string;
  local_id: string;
  client_request_id: string;
  result: LocalReplayResult;
  /** The service's row, when one came with the answer. */
  row?: Record<string, unknown> | null;
  error?: unknown;
}

export interface LocalReplayDeps {
  layer: LocalReplayLayer | null;
  /** Perform the request; throw when it did not land (an SDK error is fine). */
  send: (request: LocalReplayRequest) => Promise<LocalReplaySendResult | void>;
  /** Confirm it locally (tombstone + body cascade, ack + overlay, a rollback…). */
  settle: (sessionId: string, outcome: LocalReplayOutcome) => Promise<unknown>;
  warn?: (message: string, detail?: unknown) => void;
  /** Default: every session intent (`rename`, `pin`, `delete`). */
  kinds?: readonly LocalWriteKind[];
  /** Clock for the backoff stamp (injectable so a test never sleeps). */
  now?: () => number;
  /** Attempt budget per intent; the package's own default is 20. */
  maxAttempts?: number;
}

export interface LocalReplayReport {
  /** Intents this round was responsible for (excludes other kinds). */
  attempted: number;
  /** Sent and settled. */
  confirmed: number;
  /** Sent, not landed — still queued (transient) or parked for the next link. */
  failed: number;
  /** Other kinds, or an intent with no target. */
  skipped: number;
  /** Not sent: backoff stamp in the future, or the link is paused. */
  deferred: number;
  /** 404 — already achieved. */
  absent: number;
  /** 409 — the service's row adopted. */
  conflict: number;
  /** Permanent refusal, settled locally. */
  rejected: number;
  /** Attempt budget spent for this connection; kept and re-armed next time. */
  parked: number;
  /** One row per intent handled, in queue order — the caller dispatches these. */
  outcomes: LocalReplayOutcome[];
}

/** The four numbers T666's caller/tests contract on (kept byte-identical). */
export interface LocalReplayDeletesReport {
  attempted: number;
  confirmed: number;
  failed: number;
  skipped: number;
}

const DEFAULT_KINDS: readonly LocalWriteKind[] = ['rename', 'pin', 'delete'];
const DEFAULT_MAX_ATTEMPTS = 20;

function sessionIdOf(write: LocalPendingWrite): string | null {
  if (write.session_id) return write.session_id;
  const value = write.payload.session_id;
  return typeof value === 'string' && value ? value : null;
}

function dueAt(write: LocalPendingWrite, now: number): boolean {
  if (!write.next_retry_at) return true;
  const stamp = Date.parse(write.next_retry_at);
  return Number.isNaN(stamp) ? true : stamp <= now;
}

/**
 * Send every pending intent once, in queue order.
 *
 * The caller sees one outcome per intent, so the UI consequences (adopt the
 * server's row, drop a session that is gone, roll back a refusal) are decided
 * by the store, not guessed here.
 */
export async function replayPendingWrites(deps: LocalReplayDeps): Promise<LocalReplayReport> {
  const report: LocalReplayReport = {
    attempted: 0,
    confirmed: 0,
    failed: 0,
    skipped: 0,
    deferred: 0,
    absent: 0,
    conflict: 0,
    rejected: 0,
    parked: 0,
    outcomes: [],
  };
  if (!deps.layer) return report;
  const kinds = deps.kinds ?? DEFAULT_KINDS;
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const now = deps.now ?? (() => Date.now());

  let writes: LocalPendingWrite[];
  try {
    writes = await deps.layer.pendingWrites();
  } catch (error) {
    deps.warn?.('[nini-local] could not read pending writes; replay skipped', error);
    return report;
  }

  const settle = async (outcome: LocalReplayOutcome): Promise<boolean> => {
    report.outcomes.push(outcome);
    try {
      await deps.settle(outcome.session_id, outcome);
      return true;
    } catch (error) {
      // The service already applied it; the local half is retried by the next
      // event/replay. Count it as failed so the caller can log honestly.
      report.failed += 1;
      deps.warn?.('[nini-local] the intent landed but the local settle failed', error);
      return false;
    }
  };

  for (const write of writes) {
    if (!kinds.includes(write.kind)) {
      report.skipped += 1;
      continue;
    }
    const sessionId = sessionIdOf(write);
    if (!sessionId) {
      // An intent without a target is unrecoverable: fail it loudly rather than
      // replaying a request nobody can name.
      report.skipped += 1;
      deps.warn?.('[nini-local] an intent has no session id', {
        client_request_id: write.client_request_id,
      });
      continue;
    }
    const outcome: LocalReplayOutcome = {
      kind: write.kind,
      session_id: sessionId,
      local_id: write.local_id,
      client_request_id: write.client_request_id,
      result: 'skipped',
      error: undefined,
    };

    // A budget already spent by an earlier round on this connection: park, do
    // not touch the row. (A new connection calls `rearmWrites`, which resets it.)
    if (write.attempts >= maxAttempts) {
      report.attempted += 1;
      report.parked += 1;
      outcome.result = 'parked';
      await deps.layer.parkWrite(write.local_id, 'attempt budget spent').catch(() => undefined);
      report.outcomes.push(outcome);
      continue;
    }
    if (!dueAt(write, now())) {
      report.deferred += 1;
      continue;
    }

    report.attempted += 1;
    let landed: LocalReplaySendResult | void;
    try {
      landed = await deps.send({
        client_request_id: write.client_request_id,
        local_id: write.local_id,
        session_id: sessionId,
        kind: write.kind,
        payload: write.payload,
      });
    } catch (error) {
      const verdict: WriteFailureVerdict = classifyWriteFailure(error);
      outcome.error = error;
      if (verdict === 'pause') {
        // Background / teardown: keep the intent and its budget for the next
        // connection. Burning an attempt here would exhaust a phone that was
        // simply asleep.
        report.deferred += 1;
        outcome.result = 'deferred';
        report.outcomes.push(outcome);
        continue;
      }
      if (verdict === 'retry') {
        let deferred: { attempts: number; exhausted: boolean } | null = null;
        try {
          deferred = await deps.layer.deferWrite(write.local_id, error);
        } catch (deferError) {
          deps.warn?.('[nini-local] could not record a failed attempt', deferError);
        }
        // The caller may hand in a smaller budget than the package's default.
        // When it is spent the intent is **parked**, never rolled back: a phone
        // that has simply been offline for a while must not lose the change.
        const spent = deferred?.exhausted === true || (deferred?.attempts ?? 0) >= maxAttempts;
        if (spent) {
          report.failed += 1;
          report.parked += 1;
          outcome.result = 'parked';
          await deps.layer.parkWrite(write.local_id, error).catch(() => undefined);
          report.outcomes.push(outcome);
        } else {
          report.failed += 1;
          report.deferred += 1;
          outcome.result = 'deferred';
          report.outcomes.push(outcome);
          deps.warn?.('[nini-local] an intent did not land; it stays queued', error);
        }
        continue;
      }
      // Terminal answers: settle instead of retrying for ever.
      if (verdict === 'gone') {
        report.absent += 1;
        outcome.result = 'absent';
      } else if (verdict === 'conflict') {
        report.conflict += 1;
        outcome.result = 'conflict';
        outcome.row = authoritativeRowFrom(error);
      } else {
        report.rejected += 1;
        outcome.result = 'rejected';
      }
      await settle(outcome);
      continue;
    }

    report.confirmed += 1;
    outcome.result = 'confirmed';
    outcome.row = landed?.row ?? null;
    await settle(outcome);
  }

  return report;
}

/**
 * T666's entry point, unchanged: only deletions, and only the four numbers its
 * caller and tests contract on. The queue is shared (one `Outbox`), so this is
 * a filter over the same loop rather than a second replay.
 */
export async function replayPendingDeletes(
  deps: Omit<LocalReplayDeps, 'kinds'>,
): Promise<LocalReplayDeletesReport> {
  const report = await replayPendingWrites({ ...deps, kinds: ['delete'] });
  return {
    attempted: report.attempted,
    confirmed: report.confirmed,
    failed: report.failed,
    skipped: report.skipped,
  };
}
