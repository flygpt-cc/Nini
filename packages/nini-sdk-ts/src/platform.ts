/** Injectable platform primitives (tests, React Native polyfills). */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type WebSocketCtor = new (url: string, protocols?: string | string[]) => WebSocket;

export function defaultWebSocket(): WebSocketCtor | undefined {
  return typeof WebSocket === 'function' ? (WebSocket as unknown as WebSocketCtor) : undefined;
}

export function globalLocation(): { protocol: string; host: string } | undefined {
  const location = (globalThis as { location?: { protocol: string; host: string } }).location;
  return location && location.host ? location : undefined;
}
