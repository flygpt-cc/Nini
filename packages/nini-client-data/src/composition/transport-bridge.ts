import type { ResyncSignal, TransportPort, TransportState } from '../domain/ports';
import type { ResyncInfo } from '../application/sync-engine';

/**
 * transport-bridge (interface / composition layer, order 3) — §3.2 wiring.
 *
 * The only place a `TransportPort` meets a `SyncEngine`. It exists so the two
 * remaining seams stay honest:
 *
 *   - frames are fed **strictly in arrival order** (one promise chain), so a
 *     reordered burst cannot interleave two `feed()` calls and corrupt the
 *     single global cursor;
 *   - `resync.required { since, latest }` is routed to `SyncEngine.resync()`
 *     (global rebuild, §5.4 B) and **not** fed as a business frame, otherwise
 *     the cursor would advance over a hole the rebuild is about to re-fetch.
 *
 * `apps/web` and `apps/mobile` inject their own transport; tests inject
 * `transport-controllable`.
 */

export interface SyncEngineLike {
  feed(frame: unknown): Promise<unknown>;
  resync(info: ResyncInfo): Promise<unknown>;
}

export interface TransportBridgeOptions {
  transport: TransportPort;
  sync: SyncEngineLike;
  /** Every frame the engine saw (shadow sampler `noteEvent`, metrics). */
  onFrame?: (frame: unknown) => void;
  onState?: (state: TransportState) => void;
  onError?: (error: unknown) => void;
}

export interface TransportBridge {
  start(): Promise<TransportState>;
  stop(): Promise<void>;
  /** Resolves after every queued frame has been handed to the engine. */
  idle(): Promise<void>;
  readonly frames: number;
  readonly resyncs: number;
  readonly state: TransportState;
}

export function attachTransport(options: TransportBridgeOptions): TransportBridge {
  const { transport, sync } = options;
  let unsubscribe: (() => void) | null = null;
  let chain: Promise<void> = Promise.resolve();
  let frames = 0;
  let resyncs = 0;

  function enqueue(task: () => Promise<void>): void {
    chain = chain.then(task).catch((error) => {
      options.onError?.(error);
    });
  }

  function start(): Promise<TransportState> {
    if (!unsubscribe) {
      unsubscribe = transport.subscribe({
        onFrame(frame) {
          if (isResyncFrame(frame)) return; // handled by onResync below
          frames += 1;
          options.onFrame?.(frame);
          enqueue(async () => {
            await sync.feed(frame);
          });
        },
        onResync(signal: ResyncSignal) {
          resyncs += 1;
          enqueue(async () => {
            await sync.resync(signal);
          });
        },
        onState(state) {
          options.onState?.(state);
        },
      });
    }
    return Promise.resolve(transport.connect()).then(() => transport.state);
  }

  async function stop(): Promise<void> {
    unsubscribe?.();
    unsubscribe = null;
    await transport.disconnect();
    await chain;
  }

  return {
    start,
    stop,
    idle: () => chain,
    get frames() {
      return frames;
    },
    get resyncs() {
      return resyncs;
    },
    get state() {
      return transport.state;
    },
  };
}

function isResyncFrame(frame: unknown): boolean {
  return (
    !!frame && typeof frame === 'object' && (frame as { type?: unknown }).type === 'resync.required'
  );
}
