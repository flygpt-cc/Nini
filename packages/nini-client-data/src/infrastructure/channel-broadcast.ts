import type { ChannelPort } from '../domain/ports';

/**
 * channel-broadcast (infrastructure, order 0) — `BroadcastChannel('nini-db')`.
 *
 * §6.2 / §11.3: the channel only carries *notifications* (role / heartbeat /
 * command / ack / invalidate / purge / kill-switch). Authority is the Web Locks
 * lease; a message can never make a tab a writer.
 *
 * The adapter exists so `application/*` (coordinator, gateway, ops gate) never
 * touches a platform global, and so the same code runs under Node (tests), a
 * browser tab and a Tauri WebView.
 *
 * Degradation: no `BroadcastChannel` → `null`. The coordinator then runs as the
 * only tab (no heartbeats to send, no peers to hear) without throwing.
 */

/** The subset of `BroadcastChannel` this adapter touches. */
export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener?(type: string, listener: (event: { data: unknown }) => void): void;
  removeEventListener?(type: string, listener: (event: { data: unknown }) => void): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike;

/** The one channel name the whole client shares (§6.2). */
export const BROADCAST_CHANNEL_NAME = 'nini-db';

/** The platform constructor when it exists (`null` under old environments). */
export function defaultBroadcastChannelFactory(): BroadcastChannelFactory | null {
  const ctor = (
    globalThis as unknown as { BroadcastChannel?: new (name: string) => BroadcastChannelLike }
  ).BroadcastChannel;
  if (typeof ctor !== 'function') return null;
  return (name: string) => new ctor(name);
}

/**
 * Adapt `BroadcastChannel` to `ChannelPort`, or `null` when the environment has
 * none. Messages are structured-cloned by the real implementation, so handlers
 * always receive plain data. `subscribe()` supports several handlers (the
 * coordinator, the gateway and the ops gate share one channel) and `close()`
 * detaches them before closing the underlying channel.
 */
export function createBroadcastChannelPort(
  name: string = BROADCAST_CHANNEL_NAME,
  create: BroadcastChannelFactory | null | undefined = defaultBroadcastChannelFactory(),
): ChannelPort | null {
  if (!create) return null;

  let channel: BroadcastChannelLike;
  try {
    channel = create(name);
  } catch {
    // A blocked/unsupported constructor is a degraded environment, not a crash.
    return null;
  }

  const handlers = new Set<(message: unknown) => void>();
  const dispatch = (event: { data: unknown }): void => {
    for (const handler of [...handlers]) handler(event.data);
  };
  let attached: 'events' | 'property' | null = null;

  function attach(): void {
    if (attached !== null) return;
    if (typeof channel.addEventListener === 'function') {
      channel.addEventListener('message', dispatch);
      attached = 'events';
    } else {
      channel.onmessage = dispatch;
      attached = 'property';
    }
  }

  function detach(): void {
    if (attached === 'events' && typeof channel.removeEventListener === 'function') {
      channel.removeEventListener('message', dispatch);
    } else if (attached === 'property') {
      channel.onmessage = null;
    }
    attached = null;
  }

  return {
    post(message: unknown): void {
      channel.postMessage(message);
    },
    subscribe(handler: (message: unknown) => void): () => void {
      handlers.add(handler);
      attach();
      return () => {
        handlers.delete(handler);
        if (handlers.size === 0) detach();
      };
    },
    close(): void {
      handlers.clear();
      detach();
      channel.close();
    },
  };
}
