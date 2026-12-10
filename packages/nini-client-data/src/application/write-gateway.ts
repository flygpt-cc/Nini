import type { CoordinatorMessage, TabRole } from './tab-coordinator';
import { foregroundTimeout } from '../kernel/timer-lifetime';

/**
 * write-gateway (application layer, order 2) — §11.3, R8.
 *
 * One job: make "single writer" real for commands, and make every failure
 * **visible** instead of silent.
 *
 *   - **Leader** executes the command locally (writes `outbox` strict, then the
 *     caller's `execute` sends it) and broadcasts an `invalidate` so followers
 *     re-read the rows they just missed.
 *   - **Follower** never touches the DB. It posts the command on
 *     `BroadcastChannel('nini-db')`, waits for the leader's ack, and resolves
 *     with the leader's value.
 *   - **While electing** (leader silent for 2s, §11.3) new commands are
 *     **refused** with 「正在切换写者」 — never queued behind an unknown writer.
 *   - **Un-acked commands are never dropped.** When the ack does not arrive in
 *     `ackTimeoutMs`, or the leader disappears, the submitter gets an explicit
 *     `not-sent` receipt (「未发送」) and the command is handed back through
 *     `requeue` (→ outbox, so the user can retry). `submit()` always resolves;
 *     there is no "fire and forget" path.
 *   - **Purge freeze** (§6.6): while the ops gate reports `purging`, everything
 *     is refused before a single byte is written.
 *
 * The gateway depends on `tab-coordinator` + an executor + an optional requeue
 * hook only. It does not import storage, transport or the ops gate; freeze is a
 * predicate it is given (§10.2: write-gateway → outbox / tab-coordinator /
 * ports).
 */

/** The coordinator surface the gateway needs (structurally `TabCoordinator`). */
export interface GatewayCoordinator {
  readonly tabId: string;
  readonly role: TabRole;
  readonly epoch: number;
  readonly leaderEpoch: number;
  post(message: CoordinatorMessage): void;
  onMessage(handler: (message: CoordinatorMessage) => void): () => void;
  onRoleChange(handler: (role: TabRole, previous: TabRole) => void): () => void;
  broadcastInvalidate?(stores: string[], keys: string[]): void;
}

/** A user intent, as the outbox would store it. */
export interface WriteCommand {
  /** Command id; generated when omitted (never reused across submissions). */
  id?: string;
  kind: string;
  session_id?: string | null;
  client_request_id?: string;
  payload: unknown;
  [extra: string]: unknown;
}

export type WriteReceiptStatus = 'sent' | 'refused' | 'not-sent';

export type WriteRefusalReason =
  | 'handover'
  | 'purging'
  | 'no-leader'
  | 'ack-timeout'
  | 'leader-lost'
  | 'leader-error'
  | 'not-leader';

export interface WriteReceipt {
  status: WriteReceiptStatus;
  command_id: string;
  /** Leader-side value (outbox entry id / confirmed ref). */
  value?: unknown;
  reason?: WriteRefusalReason;
  /** Human string the UI shows verbatim (「正在切换写者」/「未发送」). */
  message?: string;
  /** True when the command was handed back for retry. */
  requeued?: boolean;
}

export const WRITE_GATEWAY_DEFAULTS = {
  /** §11.3: leader-loss window; a command with no ack by then is "not sent". */
  ackTimeoutMs: 2000,
} as const;

/** Minimal timer seam (structurally satisfied by `TimerPort`). */
export interface GatewayTimer {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * The **default** clock — deliberately a **referenced** timer, i.e. foreground
 * (`T638`: verify before batch-unref'ing this one away).
 *
 * The only timer here is `#forward()`'s ack timeout. That timer is not "look
 * again later": it is **the step that answers the caller**. `#forward()` returns
 * the promise `submit()`/`request()` hands to the app, and that promise settles
 * on exactly three paths — the leader's `ack`, a role loss (`#onRoleChange`), or
 * this timeout. On a quiet tab (a follower with no other work) the timeout is
 * the *only remaining handle*; a pending promise is not a handle at all. Unref
 * it and Node finds an empty loop and exits mid-await: `await
 * dataLayer.request(cmd)` never settles, the 「未发送」 receipt this class
 * promises (§11.3 "un-acked commands are never dropped") is never delivered, and
 * nothing is printed — a silent hang that looks like a fast, successful exit.
 * That is why it must stay referenced even though it is a timeout.
 *
 * `NINI_UNREF_FOREGROUND=1` forces it to be unref'd only so the negative proof
 * can reproduce that defect on demand (`src/kernel/timer-lifetime.ts`).
 */
const SYSTEM_TIMER: GatewayTimer = {
  setTimeout: (handler, ms) => foregroundTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface WriteGatewayOptions {
  coordinator: GatewayCoordinator;
  /** Leader-only: persist to outbox (strict) and send. Never called on followers. */
  execute: (command: WriteCommand) => Promise<unknown>;
  /** Called for every command that never reached the write path. */
  requeue?: (command: WriteCommand, reason: WriteRefusalReason) => Promise<unknown> | unknown;
  ackTimeoutMs?: number;
  timer?: GatewayTimer;
  /** Purge freeze owned by the ops gate (§6.6 step 1). */
  isFrozen?: () => boolean;
  /** Follower-side callback after the leader writes (§6.2 invalidate). */
  onInvalidate?: (stores: string[], keys: string[]) => void;
  newId?: () => string;
}

export interface WriteGatewayStats {
  sent: number;
  refused: number;
  not_sent: number;
  forwarded: number;
  executed: number;
  acked: number;
  timed_out: number;
}

interface Inflight {
  command: WriteCommand;
  resolve: (receipt: WriteReceipt) => void;
  timer: unknown;
  leaderEpoch: number;
}

let fallbackCounter = 0;

function defaultId(): string {
  fallbackCounter = (fallbackCounter + 1) % 1296;
  return `${Date.now().toString(36)}-${fallbackCounter.toString(36).padStart(2, '0')}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

export class WriteGateway {
  readonly #coordinator: GatewayCoordinator;
  readonly #execute: (command: WriteCommand) => Promise<unknown>;
  readonly #requeueHook?: WriteGatewayOptions['requeue'];
  readonly #ackTimeoutMs: number;
  readonly #timer: GatewayTimer;
  readonly #isFrozen?: () => boolean;
  readonly #onInvalidate?: WriteGatewayOptions['onInvalidate'];
  readonly #newId: () => string;

  readonly #inflight = new Map<string, Inflight>();
  /** Bounded success cache for a follower retrying the same command id. */
  readonly #results = new Map<string, { ok: boolean; value?: unknown; error?: string }>();
  /** In-flight executions, so a duplicate command joins instead of re-running. */
  readonly #executing = new Map<
    string,
    Promise<{ ok: boolean; value?: unknown; error?: string }>
  >();
  #unsubscribeMessage: (() => void) | null = null;
  #unsubscribeRole: (() => void) | null = null;
  #stats = { sent: 0, refused: 0, not_sent: 0, forwarded: 0, executed: 0, acked: 0, timed_out: 0 };

  constructor(options: WriteGatewayOptions) {
    this.#coordinator = options.coordinator;
    this.#execute = options.execute;
    this.#requeueHook = options.requeue;
    this.#ackTimeoutMs = options.ackTimeoutMs ?? WRITE_GATEWAY_DEFAULTS.ackTimeoutMs;
    this.#timer = options.timer ?? SYSTEM_TIMER;
    this.#isFrozen = options.isFrozen;
    this.#onInvalidate = options.onInvalidate;
    this.#newId = options.newId ?? defaultId;

    this.#unsubscribeMessage = this.#coordinator.onMessage((message) => this.#onMessage(message));
    this.#unsubscribeRole = this.#coordinator.onRoleChange((role) => this.#onRoleChange(role));
  }

  get stats(): WriteGatewayStats {
    return { ...this.#stats };
  }

  get inflight(): number {
    return this.#inflight.size;
  }

  stop(): void {
    this.#unsubscribeMessage?.();
    this.#unsubscribeRole?.();
    this.#unsubscribeMessage = null;
    this.#unsubscribeRole = null;
    for (const [commandId, entry] of [...this.#inflight]) {
      this.#timer.clearTimeout(entry.timer);
      this.#inflight.delete(commandId);
      entry.resolve(this.#notSent(commandId, 'leader-lost', false));
    }
  }

  /**
   * Upper-layer entry point (the composition root exposes this as
   * `dataLayer.request`). Same contract as `submit()`: always resolves, and an
   * un-acked command comes back as `not-sent` (「未发送」), never a hang.
   */
  request(command: WriteCommand): Promise<WriteReceipt> {
    return this.submit(command);
  }

  /** Submit one command. Always resolves with an explicit receipt. */
  async submit(command: WriteCommand): Promise<WriteReceipt> {
    const id = command.id ?? this.#newId();
    const normalized: WriteCommand = { ...command, id };

    if (this.#isFrozen?.()) {
      return this.#refuse(id, 'purging', '写入已冻结：正在退出或清理账号', false);
    }

    const role = this.#coordinator.role;
    if (role === 'leader') {
      try {
        const value = await this.#execute(normalized);
        this.#stats.executed += 1;
        this.#stats.sent += 1;
        this.#coordinator.post({
          type: 'invalidate',
          tab_id: this.#coordinator.tabId,
          stores: ['outbox'],
          keys: [String((value as { client_request_id?: unknown })?.client_request_id ?? id)],
        });
        return { status: 'sent', command_id: id, value };
      } catch (error) {
        // The outbox row (if `execute` wrote one) stays durable; do not requeue
        // a row that already exists — that is how duplicates are born.
        this.#stats.not_sent += 1;
        return {
          status: 'not-sent',
          command_id: id,
          reason: 'leader-error',
          message: `未发送：写入失败（${describe(error)}）`,
          requeued: false,
        };
      }
    }

    if (role === 'follower') {
      if (this.#coordinator.leaderEpoch <= 0) {
        return this.#refuse(id, 'no-leader', '未发送：尚未发现写者', true, normalized);
      }
      return this.#forward(id, normalized);
    }

    // 'electing' / 'idle': a writer is being chosen. Refuse, do not queue
    // behind an unknown writer, and hand the command back so the user can see
    // "not sent".
    return this.#refuse(id, 'handover', '正在切换写者：命令未发送，请稍后重试', true, normalized);
  }

  /* -------------------------------------------------------------- internals */

  #forward(commandId: string, command: WriteCommand): Promise<WriteReceipt> {
    return new Promise<WriteReceipt>((resolve) => {
      const leaderEpoch = this.#coordinator.leaderEpoch;
      const timer = this.#timer.setTimeout(() => {
        if (!this.#inflight.has(commandId)) return;
        this.#inflight.delete(commandId);
        this.#stats.timed_out += 1;
        this.#requeue(command, 'ack-timeout');
        resolve(this.#notSent(commandId, 'ack-timeout', true));
      }, this.#ackTimeoutMs);

      this.#inflight.set(commandId, { command, resolve, timer, leaderEpoch });
      this.#stats.forwarded += 1;
      this.#coordinator.post({
        type: 'command',
        tab_id: this.#coordinator.tabId,
        command_id: commandId,
        leader_epoch: leaderEpoch,
        command,
      });
    });
  }

  #onMessage(message: CoordinatorMessage): void {
    if (message.type === 'ack') {
      const entry = this.#inflight.get(message.command_id);
      if (!entry) return;
      if (
        message.leader_epoch > 0 &&
        entry.leaderEpoch > 0 &&
        message.leader_epoch < entry.leaderEpoch
      ) {
        // Ack from a superseded writer: keep waiting for the current one.
        return;
      }
      this.#inflight.delete(message.command_id);
      this.#timer.clearTimeout(entry.timer);
      this.#stats.acked += 1;
      if (message.ok) {
        this.#stats.sent += 1;
        entry.resolve({
          status: 'sent',
          command_id: message.command_id,
          value: message.value,
        });
      } else {
        this.#stats.not_sent += 1;
        this.#requeue(entry.command, 'leader-error');
        entry.resolve({
          status: 'not-sent',
          command_id: message.command_id,
          reason: 'leader-error',
          message: `未发送：写者执行失败（${message.error ?? 'unknown'}）`,
          requeued: true,
        });
      }
      return;
    }

    if (message.type === 'invalidate') {
      this.#onInvalidate?.(message.stores, message.keys);
      return;
    }

    if (message.type === 'command') {
      void this.#onLeaderCommand(message);
    }
  }

  async #onLeaderCommand(message: Extract<CoordinatorMessage, { type: 'command' }>): Promise<void> {
    if (this.#coordinator.role !== 'leader') {
      // A command raced the handover. Answer explicitly so the follower's
      // submit() resolves "not sent" instead of hanging until the timeout.
      this.#ack(message.command_id, { ok: false, error: 'not-leader' });
      return;
    }
    if (this.#isFrozen?.()) {
      this.#ack(message.command_id, { ok: false, error: 'purging' });
      return;
    }

    const cached = this.#results.get(message.command_id);
    if (cached) {
      this.#ack(message.command_id, cached);
      return;
    }

    // A follower retry (same command id) must join the in-flight execution, not
    // start a second one: `execute` is the only place that writes outbox rows.
    let run = this.#executing.get(message.command_id);
    if (!run) {
      run = this.#executeOnce(message);
      this.#executing.set(message.command_id, run);
      void run.then((result) => {
        if (this.#executing.get(message.command_id) === run) {
          this.#executing.delete(message.command_id);
        }
        if (result.ok) this.#remember(message.command_id, result);
      });
    }

    const result = await run;
    this.#ack(message.command_id, result);
    if (result.ok) {
      const key = String(
        (result.value as { client_request_id?: unknown })?.client_request_id ?? message.command_id,
      );
      this.#coordinator.broadcastInvalidate?.(['outbox'], [key]);
    }
  }

  async #executeOnce(
    message: Extract<CoordinatorMessage, { type: 'command' }>,
  ): Promise<{ ok: boolean; value?: unknown; error?: string }> {
    try {
      const value = await this.#execute(message.command as WriteCommand);
      this.#stats.executed += 1;
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: describe(error) };
    }
  }

  #ack(commandId: string, result: { ok: boolean; value?: unknown; error?: string }): void {
    this.#coordinator.post({
      type: 'ack',
      tab_id: this.#coordinator.tabId,
      command_id: commandId,
      leader_epoch: this.#coordinator.epoch,
      ...result,
    });
  }

  #onRoleChange(role: TabRole): void {
    if (role === 'leader' || role === 'follower') return;
    // We lost the writer (electing / idle): every forwarded command is now
    // un-acked and must be reported, never silently left hanging.
    for (const [commandId, entry] of [...this.#inflight]) {
      this.#inflight.delete(commandId);
      this.#timer.clearTimeout(entry.timer);
      this.#requeue(entry.command, 'leader-lost');
      entry.resolve(this.#notSent(commandId, 'leader-lost', true));
    }
  }

  #remember(commandId: string, result: { ok: boolean; value?: unknown; error?: string }): void {
    this.#results.set(commandId, result);
    if (this.#results.size > 512) {
      const oldest = this.#results.keys().next();
      if (!oldest.done) this.#results.delete(oldest.value);
    }
  }

  #requeue(command: WriteCommand, reason: WriteRefusalReason): void {
    try {
      const result = this.#requeueHook?.(command, reason);
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // The outbox hook is best-effort; the receipt below still says "not sent",
      // so the caller never mistakes a lost command for a delivered one.
    }
  }

  #notSent(commandId: string, reason: WriteRefusalReason, requeued: boolean): WriteReceipt {
    this.#stats.not_sent += 1;
    return {
      status: 'not-sent',
      command_id: commandId,
      reason,
      message: '未发送：写者未确认（命令已回队，可重试）',
      requeued,
    };
  }

  #refuse(
    commandId: string,
    reason: WriteRefusalReason,
    message: string,
    requeue: boolean,
    command?: WriteCommand,
  ): WriteReceipt {
    this.#stats.refused += 1;
    let requeued = false;
    if (requeue && command) {
      this.#requeue(command, reason);
      requeued = true;
    }
    return { status: 'refused', command_id: commandId, reason, message, requeued };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
