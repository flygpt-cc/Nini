/**
 * Connection config persistence (AsyncStorage).
 *
 * One record keeps whatever the user last connected with, so app restarts can
 * auto-reconnect (WS replays from the stored `since`, see ws.ts).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

export type ConnectionConfig =
  | { mode: 'direct'; baseUrl: string; token: string }
  | { mode: 'relay'; relayUrl: string; code: string };

const STORAGE_KEY = 'nini.connection.v1';

function isConfig(value: unknown): value is ConnectionConfig {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.mode === 'direct') {
    return typeof record.baseUrl === 'string' && typeof record.token === 'string';
  }
  if (record.mode === 'relay') {
    return typeof record.relayUrl === 'string' && typeof record.code === 'string';
  }
  return false;
}

export async function loadConnection(): Promise<ConnectionConfig | null> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isConfig(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function saveConnection(config: ConnectionConfig): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Persistence is best-effort; the session still works in memory.
  }
}

export async function clearConnection(): Promise<void> {
  try {
    await AsyncStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/** Human readable summary for the connection header. */
export function describeConfig(config: ConnectionConfig): string {
  if (config.mode === 'direct') return config.baseUrl;
  return `${config.relayUrl} · 配对码 ${config.code}`;
}
