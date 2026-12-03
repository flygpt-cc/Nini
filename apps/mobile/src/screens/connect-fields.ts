/**
 * Connect-screen field prefill (pure, unit-tested).
 *
 * After a manual disconnect the connection screen should not start from blank:
 * the last dialled address / relay URL and pairing code are filled in, so the
 * user can hit "reconnect" or just re-submit. The store keeps that config only
 * in memory (`lastConfig`); persisted storage is still cleared on disconnect so
 * a restart does not silently reattach.
 *
 * Kept as a pure function so the node tests can pin the prefill rules without a
 * renderer.
 */

export type ConnectMode = 'direct' | 'relay';

/**
 * Structural copy of `ConnectionConfig` so this pure module (and its node
 * test) does not pull in AsyncStorage / the SDK just for a type.
 */
export type ConnectConfigLike =
  | { mode: 'direct'; baseUrl: string; token: string }
  | { mode: 'relay'; relayUrl: string; code: string; clientToken?: string }
  | { mode: 'demo' };

/** Fallback dialled by the direct form when nothing was used before. */
export const DEFAULT_BASE_URL = 'http://127.0.0.1:4096';

export interface ConnectFields {
  mode: ConnectMode;
  baseUrl: string;
  token: string;
  relayUrl: string;
  code: string;
}

const EMPTY: ConnectFields = {
  mode: 'direct',
  baseUrl: DEFAULT_BASE_URL,
  token: '',
  relayUrl: '',
  code: '',
};

/** `config` wins over the defaults field-by-field; `demo`/`null` start blank. */
export function connectFieldsFrom(config: ConnectConfigLike | null | undefined): ConnectFields {
  if (config?.mode === 'direct') {
    return {
      ...EMPTY,
      mode: 'direct',
      baseUrl: config.baseUrl || DEFAULT_BASE_URL,
      token: config.token,
    };
  }
  if (config?.mode === 'relay') {
    return {
      ...EMPTY,
      mode: 'relay',
      relayUrl: config.relayUrl,
      code: config.code,
    };
  }
  return { ...EMPTY };
}

/** A config is worth offering a "reconnect" shortcut for (demo is not dialled). */
export function canReconnectWith(
  config: ConnectConfigLike | null | undefined,
): config is Exclude<ConnectConfigLike, { mode: 'demo' }> {
  return config?.mode === 'direct' || config?.mode === 'relay';
}
