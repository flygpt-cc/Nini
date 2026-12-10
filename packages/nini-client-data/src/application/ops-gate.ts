import type { ChannelPort, StoragePort } from '../domain/ports';
import type {
  PromotionDecision,
  PromotionVerdict,
  ShadowSoakEvidence,
  ShadowWindowMetric,
} from './shadow-compare';
import { SHADOW_GATE_DEFAULTS, promotionVerdict } from './shadow-compare';

/**
 * ops-gate (application layer, order 2) — §11.2 metrics exit, §11.3 switches,
 * §6.6 purge freeze.
 *
 * Three operational levers, one place:
 *
 *   1. **Shadow metrics exit** — every sampled window is folded into the
 *      counters shipped in §12 (`shadow_compared / shadow_mismatch /
 *      shadow_uncomparable / window_index / verdict`). The verdict comes from
 *      the pure `promotionVerdict()` in `shadow-compare`, so ops and the gate
 *      can never disagree.
 *   2. **Kill switch** — `nini.dataLayer = off` persisted in `meta`, broadcast to
 *      every tab. Killing the shadow does **not** freeze writes: the old store
 *      keeps working (§11.3 "回滚：置 off → 旧 store 仍完整").
 *   3. **Purge freeze** (§6.6 step 1) — `meta.purging = 1`, `rebuild_epoch++`,
 *      broadcast `purge`, and `isWritable()` turns false so `write-gateway`
 *      refuses every new command with 「写入已冻结」. The actual key deletion /
 *      `wipeScope` stays with the composition root (crypto shred is step 2 and
 *      must run before step 3, §6.6).
 *
 * `purge` and `kill-switch` are level-triggered on the channel: a follower that
 * sees the broadcast adopts the same state, so a late command cannot slip past.
 */

export const OPS_DATA_LAYER_MODES = ['off', 'shadow', 'sessions', 'transcript', 'full'] as const;
export type OpsDataLayerMode = (typeof OPS_DATA_LAYER_MODES)[number];

/** `meta` keys (§4.2, §11.3, §6.6). */
export const OPS_META_KEYS = {
  /** `meta.dataLayer` — §11.3 `nini.dataLayer = off | shadow | …`. */
  data_layer: 'nini.dataLayer',
  /** `meta.purging` — 1 while the account is being purged (§6.6 step 1). */
  purging: 'purging',
} as const;

export interface PurgingState {
  purging: true;
  account_key: string;
  rebuild_epoch: number;
}

/** The metrics exit shipped during the shadow phase (§12 "线上度量"). */
export interface ShadowMetricsExit {
  shadow_compared: number;
  shadow_mismatch: number;
  shadow_uncomparable: number;
  /** Convenience aliases, same numbers (ops dashboards use both spellings). */
  mismatch: number;
  uncomparable: number;
  /** 1-based index of the window that produced this exit. */
  window_index: number;
  verdict: PromotionVerdict;
}

export interface OpsGateOptions {
  storage?: StoragePort | null;
  channel?: ChannelPort | null;
  accountKey: string;
  tabId?: string;
  nowIso?: () => string;
  /** Promotion thresholds forwarded to `promotionVerdict()`. */
  requiredWindows?: number;
  minCompared?: number;
  soakHours?: number;
  onMetrics?: (exit: ShadowMetricsExit) => void;
  onPurge?: (state: PurgingState) => void;
  onKillSwitch?: (mode: OpsDataLayerMode) => void;
}

export interface OpsGateStatus {
  mode: OpsDataLayerMode;
  shadow_enabled: boolean;
  purging: boolean;
  writable: boolean;
  rebuild_epoch: number;
}

export class OpsGate {
  readonly #storage: StoragePort | null;
  readonly #channel: ChannelPort | null;
  readonly #accountKey: string;
  readonly #tabId: string;
  readonly #nowIso: () => string;
  readonly #requiredWindows: number;
  readonly #minCompared: number;
  readonly #soakHours: number;
  readonly #onMetrics?: (exit: ShadowMetricsExit) => void;
  readonly #onPurge?: (state: PurgingState) => void;
  readonly #onKillSwitch?: (mode: OpsDataLayerMode) => void;

  readonly #windows: ShadowWindowMetric[] = [];
  #mode: OpsDataLayerMode = 'shadow';
  #purging = false;
  #rebuildEpoch = 0;
  #metrics: ShadowMetricsExit | null = null;
  #evidence = { restart_readback: false, migration_drill: false } as {
    restart_readback: boolean;
    migration_drill: boolean;
    soak?: ShadowSoakEvidence;
  };
  #unsubscribe: (() => void) | null = null;

  constructor(options: OpsGateOptions) {
    this.#storage = options.storage ?? null;
    this.#channel = options.channel ?? null;
    this.#accountKey = options.accountKey;
    this.#tabId = options.tabId ?? 'tab_0';
    this.#nowIso = options.nowIso ?? (() => new Date().toISOString());
    this.#requiredWindows = options.requiredWindows ?? SHADOW_GATE_DEFAULTS.requiredWindows;
    this.#minCompared = options.minCompared ?? SHADOW_GATE_DEFAULTS.minCompared;
    this.#soakHours = options.soakHours ?? SHADOW_GATE_DEFAULTS.soakHours;
    this.#onMetrics = options.onMetrics;
    this.#onPurge = options.onPurge;
    this.#onKillSwitch = options.onKillSwitch;
  }

  get mode(): OpsDataLayerMode {
    return this.#mode;
  }

  /** §11.3 kill switch: `off` means the shadow engine is not running. */
  get shadowEnabled(): boolean {
    return this.#mode !== 'off';
  }

  get purging(): boolean {
    return this.#purging;
  }

  get rebuildEpoch(): number {
    return this.#rebuildEpoch;
  }

  get metrics(): ShadowMetricsExit | null {
    return this.#metrics;
  }

  get windows(): readonly ShadowWindowMetric[] {
    return this.#windows;
  }

  /** `write-gateway` freeze predicate (§6.6 step 1). */
  isWritable(): boolean {
    return !this.#purging;
  }

  /** Read persisted `meta` state and start listening for cross-tab signals. */
  async start(): Promise<OpsGateStatus> {
    this.#subscribe();

    if (this.#storage) {
      const purging = await this.#storage.get<Record<string, unknown>>(
        'meta',
        OPS_META_KEYS.purging,
      );
      if (purging && Number(purging.value) === 1) this.#purging = true;

      const mode = await this.#storage.get<Record<string, unknown>>(
        'meta',
        OPS_META_KEYS.data_layer,
      );
      if (mode && typeof mode.value === 'string' && isMode(mode.value)) this.#mode = mode.value;

      const cursor = await this.#storage.getCursor();
      if (cursor) this.#rebuildEpoch = cursor.rebuild_epoch;
    }
    return this.status();
  }

  status(): OpsGateStatus {
    return {
      mode: this.#mode,
      shadow_enabled: this.shadowEnabled,
      purging: this.#purging,
      writable: this.isWritable(),
      rebuild_epoch: this.#rebuildEpoch,
    };
  }

  /** §11.3 kill switch (and the reverse). Broadcast so every tab agrees. */
  async setMode(mode: OpsDataLayerMode): Promise<OpsGateStatus> {
    if (!isMode(mode)) throw new Error(`ops-gate: unknown dataLayer mode "${String(mode)}"`);
    this.#mode = mode;
    if (this.#storage) {
      await this.#storage.put('meta', [
        {
          id: OPS_META_KEYS.data_layer,
          key: OPS_META_KEYS.data_layer,
          value: mode,
          updated_at: this.#nowIso(),
        },
      ]);
    }
    this.#channel?.post({
      type: 'kill-switch',
      tab_id: this.#tabId,
      enabled: mode !== 'off',
    });
    this.#onKillSwitch?.(mode);
    return this.status();
  }

  /** One-shot kill switch used by the runbook (§11.3 "置 off"). */
  async killShadow(): Promise<OpsGateStatus> {
    return this.setMode('off');
  }

  async resumeShadow(): Promise<OpsGateStatus> {
    return this.setMode('shadow');
  }

  /**
   * §6.6 step 1: freeze writes, bump `rebuild_epoch`, broadcast `purge`.
   * Key deletion (step 2) and `wipeScope` (step 3) are the caller's job.
   */
  async beginPurge(): Promise<PurgingState> {
    this.#purging = true;
    const epoch = (this.#rebuildEpoch || 0) + 1;
    this.#rebuildEpoch = epoch;

    if (this.#storage) {
      await this.#storage.put('meta', [
        {
          id: OPS_META_KEYS.purging,
          key: OPS_META_KEYS.purging,
          value: 1,
          updated_at: this.#nowIso(),
        },
      ]);
      await this.#storage.setCursor({ rebuild_epoch: epoch, mode: 'rebuilding' });
    }

    const state: PurgingState = {
      purging: true,
      account_key: this.#accountKey,
      rebuild_epoch: epoch,
    };
    this.#channel?.post({
      type: 'purge',
      tab_id: this.#tabId,
      account_key: this.#accountKey,
      epoch,
    });
    this.#onPurge?.(state);
    return state;
  }

  /** Clear the freeze flag after the wipe finished (or was abandoned). */
  async endPurge(): Promise<void> {
    this.#purging = false;
    if (this.#storage) {
      await this.#storage.put('meta', [
        {
          id: OPS_META_KEYS.purging,
          key: OPS_META_KEYS.purging,
          value: 0,
          updated_at: this.#nowIso(),
        },
      ]);
    }
  }

  /** Fold one sampled window into the exit counters; emits the metrics exit. */
  recordWindow(window: ShadowWindowMetric): ShadowMetricsExit {
    this.#windows.push(window);
    let compared = 0;
    let mismatch = 0;
    let uncomparable = 0;
    for (const row of this.#windows) {
      compared += row.compared;
      mismatch += row.mismatch;
      uncomparable += row.uncomparable;
    }
    const decision = this.verdict();
    const exit: ShadowMetricsExit = {
      shadow_compared: compared,
      shadow_mismatch: mismatch,
      shadow_uncomparable: uncomparable,
      mismatch,
      uncomparable,
      window_index: window.window_index,
      verdict: decision.verdict,
    };
    this.#metrics = exit;
    this.#onMetrics?.(exit);
    return exit;
  }

  noteRestartReadback(passed: boolean): void {
    this.#evidence = { ...this.#evidence, restart_readback: passed };
  }

  noteMigrationDrill(passed: boolean): void {
    this.#evidence = { ...this.#evidence, migration_drill: passed };
  }

  noteSoak(soak: ShadowSoakEvidence): void {
    this.#evidence = { ...this.#evidence, soak };
  }

  /** Same pure verdict the shadow gate uses; never re-derived here. */
  verdict(): PromotionDecision {
    return promotionVerdict(this.#windows, this.#evidence, {
      requiredWindows: this.#requiredWindows,
      minCompared: this.#minCompared,
      soakHours: this.#soakHours,
    });
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /* -------------------------------------------------------------- internals */

  #subscribe(): void {
    if (!this.#channel || this.#unsubscribe) return;
    this.#unsubscribe = this.#channel.subscribe((raw) => {
      const message = raw as { type?: unknown; tab_id?: unknown } | null;
      if (!message || typeof message !== 'object' || typeof message.type !== 'string') return;
      if (message.tab_id === this.#tabId) return;

      if (message.type === 'purge') {
        const epoch = Number((message as { epoch?: unknown }).epoch ?? this.#rebuildEpoch);
        this.#purging = true;
        this.#rebuildEpoch = Math.max(this.#rebuildEpoch, Number.isFinite(epoch) ? epoch : 0);
        this.#onPurge?.({
          purging: true,
          account_key: this.#accountKey,
          rebuild_epoch: this.#rebuildEpoch,
        });
        return;
      }
      if (message.type === 'kill-switch') {
        const enabled = (message as { enabled?: unknown }).enabled === true;
        this.#mode = enabled ? (this.#mode === 'off' ? 'shadow' : this.#mode) : 'off';
        this.#onKillSwitch?.(this.#mode);
      }
    });
  }
}

function isMode(value: string): value is OpsDataLayerMode {
  return (OPS_DATA_LAYER_MODES as readonly string[]).includes(value);
}
