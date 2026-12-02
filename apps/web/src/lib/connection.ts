/**
 * Connection persistence + console-side constants.
 *
 * The wire itself lives in `@nini/sdk-ts`; this module only keeps the
 * `localStorage` record used by the connect form and the browser-side guards
 * (a multi-MiB text pane is useless and wastes a relay frame).
 */

import { NiniClient } from '@nini/sdk-ts';

export interface DirectConfig {
  mode: 'direct';
  baseUrl: string;
  token: string;
}

export interface RelayConfig {
  mode: 'relay';
  relayUrl: string;
  code: string;
}

export type ConnectionConfig = DirectConfig | RelayConfig;
export type ConnectionMode = ConnectionConfig['mode'];

export const DEFAULT_BASE_URL = 'http://127.0.0.1:4096';
export const DEFAULT_RELAY_URL = '';
export const RELAY_CODE_LENGTH = 6;

/** The console refuses to render files above this size (relay frames allow 8 MiB). */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const FILE_TOO_LARGE_HINT = '文件过大，请用 CLI 查看';

const STORAGE_KEY = 'nini.web.connection';

export function createClient(config: ConnectionConfig): NiniClient {
  return config.mode === 'relay'
    ? NiniClient.relay({
        relayUrl: config.relayUrl,
        code: config.code,
        clientKind: 'web',
      })
    : NiniClient.direct({
        baseUrl: config.baseUrl,
        token: config.token,
        clientKind: 'web',
      });
}

export function isRelayCode(value: string): boolean {
  return value.length === RELAY_CODE_LENGTH && /^[0-9]+$/.test(value);
}

function readStored(): Record<string, unknown> | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * What the connect form should pre-fill. Unlike `loadConnection` this tolerates
 * an expired pairing code — the relay URL is still worth remembering.
 */
export function loadConnectionForm(): ConnectionConfig | null {
  const parsed = readStored();
  if (!parsed) return null;
  if (parsed.mode === 'relay') {
    if (typeof parsed.relayUrl !== 'string' || !parsed.relayUrl) return null;
    return {
      mode: 'relay',
      relayUrl: parsed.relayUrl,
      code: typeof parsed.code === 'string' ? parsed.code : '',
    };
  }
  if (typeof parsed.mode === 'string' && parsed.mode !== 'direct') return null;
  // Legacy (pre-relay) record: `{ baseUrl, token }` with no `mode`.
  if (typeof parsed.baseUrl !== 'string') return null;
  return {
    mode: 'direct',
    baseUrl: parsed.baseUrl,
    token: typeof parsed.token === 'string' ? parsed.token : '',
  };
}

/**
 * What the app may auto-connect with on load. A relay pairing code lives 300s,
 * so re-using a remembered one would just produce an error page; ask again.
 */
export function loadConnection(): ConnectionConfig | null {
  const config = loadConnectionForm();
  if (!config) return null;
  if (config.mode === 'relay' && !isRelayCode(config.code)) return null;
  return config;
}

export function saveConnection(config: ConnectionConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* storage disabled — connection simply won't be remembered */
  }
}

export function clearConnection(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
