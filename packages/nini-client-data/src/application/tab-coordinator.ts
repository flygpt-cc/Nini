import type { ChannelPort, LeaderLockPort } from '../domain/ports';
import { backgroundTimeout } from '../kernel/timer-lifetime';

/**
 * tab-coordinator (application layer, order 2) — §11.3, P1-4.
 *
 * One job: decide **which tab is the single writer**, and carry the small
 * control plane the other tabs need.
 *
 *   - Leader election uses `Web Locks` through `LeaderLockPort`. The lock is the
 *     source of truth: a tab is leader iff its `request()` callback ran, and it
 *     stays leader until it calls the `release` it was handed. `BroadcastChannel
 *     ('nini-db')` only carries notifications — never authority.
 *   - The leader announces itself (`leader`) and then heartbeats every
 *     `heartbeatMs` (500ms). A follower that sees no heartbeat for
 *     `leaderLostMs` (2000ms) enters `electing`: the gateway refuses new
 *     commands ("正在切换写者") until either a heartbeat returns or the lock is
 *     granted. Reads are never blocked.
 *   - Without Web Locks (`lock: null`, e.g. SSR / old WebView) the coordinator
 *     degrades to **single writer = itself** and says so via `degraded`.
 *   - `purge` / `invalidate` / `kill-switch` fan out to every tab; a follower
 *     never writes the DB on its own (§11.3, §6.6).
 *
 * Only control messages live here. Commands and acks are wrapped by
 * `write-gateway`, which owns the "not sent" semantics (§11.3).
 */

export type TabRole = 'idle' | 'electing' | 'follower' | 'leader';

/** `BroadcastChannel('nini-db')` payloads. `tab_id` always names the sender. */
export type CoordinatorMessage =
  | { type: 'leader'; tab_id: string; epoch: number }
  | { type: 'heartbeat'; tab_id: string; epoch: number; at: number }
  | { type: 'command'; tab_id: string; command_id: string; leader_epoch: number; command: unknown }
  | {
      type: 'ack';
      tab_id: string;
      command_id: string;
      leader_epoch: number;
      ok: boolean;
      value?: unknown;
      error?: string;
    }
  | { type: 'invalidate'; tab_id: string; stores: string[]; keys: string[] }
  | { type: 'purge'; tab_id: string; account_key: string; epoch: number }
  | { type: 'kill-switch'; tab_id: string; enabled: boolean };

/** Minimal timer seam (structurally satisfied by `TimerPort`). */
export interface CoordinatorTimer {
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * The **default** clock: both timers it arms are background (`T638`).
 *
 *   - heartbeat (`#startHeartbeat`) — "tell the other tabs I am still here, 500 ms
 *     from now". Nothing awaits it: `start()` resolves after two microtasks, and
 *     `post()` is synchronous. A leader whose process has no other work is a tab
 *     that does not exist; exiting is the honest answer, and the peers notice the
 *     silence and elect a new writer (§11.3).
 *   - watchdog (`#startWatchdog`) — "check again in 500 ms whether the leader
 *     went silent". Same shape: a `setTimeout` callback that re-arms itself.
 *
 * Neither is a step inside a caller's `await`, so neither may pin a CLI / test /
 * script open (`src/kernel/timer-lifetime.ts` has the rule). An injected
 * `timer` is the caller's own clock and is never unref'd here.
 */
const SYSTEM_TIMER: CoordinatorTimer = {
  setTimeout: (handler, ms) => backgroundTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const TAB_COORDINATOR_DEFAULTS = {
  lockName: 'nini-db-writer',
  heartbeatMs: 500,
  /** §11.3: 2s without a leader heartbeat → re-election, writes refused. */
  leaderLostMs: 2000,
} as const;

export interface TabCoordinatorOptions {
  tabId: string;
  /** `null` when the environment has no Web Locks → degraded single writer. */
  lock: LeaderLockPort | null;
  /** `BroadcastChannel('nini-db')`; `null` runs the degraded single-tab mode. */
  channel: ChannelPort | null;
  lockName?: string;
  heartbeatMs?: number;
  leaderLostMs?: number;
  timer?: CoordinatorTimer;
  now?: () => number;
}

export interface CoordinatorStats {
  role_changes: number;
  heartbeats_sent: number;
  heartbeats_seen: number;
  elections: number;
  messages_posted: number;
  messages_seen: number;
}

export class TabCoordinator {
  readonly tabId: string;
  readonly lockName: string;

  readonly #lock: LeaderLockPort | null;
  readonly #channel: ChannelPort | null;
  readonly #heartbeatMs: number;
  readonly #leaderLostMs: number;
  readonly #timer: CoordinatorTimer;
  readonly #now: () => number;

  readonly #messageHandlers = new Set<(message: CoordinatorMessage) => void>();
  readonly #roleHandlers = new Set<(role: TabRole, previous: TabRole) => void>();

  #role: TabRole = 'idle';
  #epoch = 0;
  #leaderEpoch = 0;
  #release: (() => void) | null = null;
  #degraded = false;
  #unsubscribe: (() => void) | null = null;
  #heartbeatHandle: unknown = null;
  #watchdogHandle: unknown = null;
  #lastHeartbeatAt = 0;
  #stats = {
    role_changes: 0,
    heartbeats_sent: 0,
    heartbeats_seen: 0,
    elections: 0,
    messages_posted: 0,
    messages_seen: 0,
  };

  constructor(options: TabCoordinatorOptions) {
    this.tabId = options.tabId;
    this.lockName = options.lockName ?? TAB_COORDINATOR_DEFAULTS.lockName;
    this.#lock = options.lock;
    this.#channel = options.channel;
    this.#heartbeatMs = options.heartbeatMs ?? TAB_COORDINATOR_DEFAULTS.heartbeatMs;
    this.#leaderLostMs = options.leaderLostMs ?? TAB_COORDINATOR_DEFAULTS.leaderLostMs;
    this.#timer = options.timer ?? SYSTEM_TIMER;
    this.#now = options.now ?? (() => Date.now());
  }

  get role(): TabRole {
    return this.#role;
  }

  /** Leadership generation; bumps on every takeover (stamps commands/acks). */
  get epoch(): number {
    return this.#epoch;
  }

  /** Last epoch advertised by a leader (0 when none has been seen). */
  get leaderEpoch(): number {
    return this.#leaderEpoch;
  }

  /** True when there is no Web Locks and this tab is the only writer. */
  get degraded(): boolean {
    return this.#degraded;
  }

  get stats(): CoordinatorStats {
    return { ...this.#stats };
  }

  /** True while the tab may write: leader, or degraded single-writer. */
  get writable(): boolean {
    return this.#role === 'leader';
  }

  /** Start election. Resolves once the initial role is known (§11.4 step 4). */
  async start(): Promise<TabRole> {
    if (this.#role !== 'idle') return this.#role;
    this.#lastHeartbeatAt = this.#now();
    this.#subscribeChannel();

    if (!this.#lock) {
      // No Web Locks: one process, one writer. Be explicit, not silent.
      this.#becomeLeader(null, true);
      return this.#role;
    }

    this.#setRole('electing');
    const lock = this.#lock;
    lock.request(this.lockName, (release) => this.#grantLock(release));
    this.#startWatchdog();
    // Give a free lock one microtask to be granted so callers see the truth.
    await Promise.resolve();
    await Promise.resolve();
    return this.#role;
  }

  stop(): void {
    this.#clearHeartbeat();
    this.#clearWatchdog();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    const release = this.#release;
    this.#release = null;
    if (release) {
      try {
        release();
      } catch {
        // Lease already gone: stopping is still complete.
      }
    }
    this.#setRole('idle');
  }

  /** Post a control message to every other tab. */
  post(message: CoordinatorMessage): void {
    this.#stats.messages_posted += 1;
    this.#channel?.post(message);
  }

  onMessage(handler: (message: CoordinatorMessage) => void): () => void {
    this.#messageHandlers.add(handler);
    return () => {
      this.#messageHandlers.delete(handler);
    };
  }

  onRoleChange(handler: (role: TabRole, previous: TabRole) => void): () => void {
    this.#roleHandlers.add(handler);
    return () => {
      this.#roleHandlers.delete(handler);
    };
  }

  /** Leader → followers: these rows changed, re-read them (§6.2). */
  broadcastInvalidate(stores: string[], keys: string[]): void {
    this.post({ type: 'invalidate', tab_id: this.tabId, stores, keys });
  }

  /* -------------------------------------------------------------- internals */

  #subscribeChannel(): void {
    if (!this.#channel || this.#unsubscribe) return;
    this.#unsubscribe = this.#channel.subscribe((raw) => this.#onChannelMessage(raw));
  }

  #onChannelMessage(raw: unknown): void {
    const message = raw as CoordinatorMessage | null;
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
    if (message.tab_id === this.tabId) return;
    this.#stats.messages_seen += 1;

    switch (message.type) {
      case 'leader': {
        this.#leaderEpoch = Math.max(this.#leaderEpoch, message.epoch);
        this.#lastHeartbeatAt = this.#now();
        if (this.#role === 'leader' && message.epoch > this.#epoch) {
          // Two leaders cannot both be right; the higher generation wins and
          // this tab steps down without touching storage.
          this.#stepDown();
        } else if (this.#role !== 'leader') {
          this.#setRole('follower');
        }
        break;
      }
      case 'heartbeat': {
        this.#leaderEpoch = Math.max(this.#leaderEpoch, message.epoch);
        this.#lastHeartbeatAt = this.#now();
        this.#stats.heartbeats_seen += 1;
        if (this.#role === 'electing') this.#setRole('follower');
        break;
      }
      default:
        break;
    }

    for (const handler of [...this.#messageHandlers]) handler(message);
  }

  #grantLock(release: () => void): void {
    if (this.#role === 'leader' || this.#role === 'idle') {
      // A duplicate wait entry resolved while already the writer, or a tab that
      // called `stop()` while queued was granted the lease afterwards. Either
      // way it must not hold the lock as a ghost writer: hand it straight on.
      release();
      return;
    }
    this.#release = release;
    this.#becomeLeader(() => {
      release();
      if (this.#release === release) this.#release = null;
    }, false);
  }

  #becomeLeader(release: (() => void) | null, degraded: boolean): void {
    this.#release = release;
    this.#degraded = degraded;
    // Generations are monotonic across tabs: a takeover must exceed the epoch
    // of the leader it replaces, otherwise a stale ack could be accepted.
    this.#epoch = Math.max(this.#epoch, this.#leaderEpoch) + 1;
    this.#leaderEpoch = this.#epoch;
    this.#clearWatchdog();
    this.#setRole('leader');
    this.post({ type: 'leader', tab_id: this.tabId, epoch: this.#epoch });
    this.#startHeartbeat();
  }

  #stepDown(): void {
    const release = this.#release;
    this.#release = null;
    if (release) {
      try {
        release();
      } catch {
        // Already released.
      }
    }
    this.#clearHeartbeat();
    this.#setRole('follower');
    this.#startWatchdog();
  }

  /** 2s without a heartbeat: stop promising writes, wait for the lock/grant. */
  #beginElection(): void {
    if (this.#role === 'leader' || this.#role === 'electing') return;
    this.#stats.elections += 1;
    this.#setRole('electing');
    if (!this.#lock) this.#becomeLeader(null, true);
  }

  #startWatchdog(): void {
    if (!this.#lock || !this.#channel) return;
    this.#clearWatchdog();
    const tick = (): void => {
      if (this.#role === 'follower' || this.#role === 'electing') {
        if (this.#now() - this.#lastHeartbeatAt >= this.#leaderLostMs) this.#beginElection();
      }
      if (this.#role !== 'idle') {
        this.#watchdogHandle = this.#timer.setTimeout(tick, this.#heartbeatMs);
      }
    };
    this.#watchdogHandle = this.#timer.setTimeout(tick, this.#heartbeatMs);
  }

  #startHeartbeat(): void {
    this.#clearHeartbeat();
    // No channel → nobody can hear a heartbeat; do not keep a timer alive.
    if (!this.#channel) return;
    const tick = (): void => {
      if (this.#role !== 'leader') return;
      this.#stats.heartbeats_sent += 1;
      this.post({ type: 'heartbeat', tab_id: this.tabId, epoch: this.#epoch, at: this.#now() });
      this.#heartbeatHandle = this.#timer.setTimeout(tick, this.#heartbeatMs);
    };
    this.#heartbeatHandle = this.#timer.setTimeout(tick, this.#heartbeatMs);
  }

  #clearHeartbeat(): void {
    if (this.#heartbeatHandle === null) return;
    this.#timer.clearTimeout(this.#heartbeatHandle);
    this.#heartbeatHandle = null;
  }

  #clearWatchdog(): void {
    if (this.#watchdogHandle === null) return;
    this.#timer.clearTimeout(this.#watchdogHandle);
    this.#watchdogHandle = null;
  }

  #setRole(role: TabRole): void {
    if (this.#role === role) return;
    const previous = this.#role;
    this.#role = role;
    this.#stats.role_changes += 1;
    for (const handler of [...this.#roleHandlers]) handler(role, previous);
  }
}
