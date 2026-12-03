/**
 * Default relay for every client surface (web console, desktop shell, mobile app).
 *
 * Direct `http://127.0.0.1:4096` stays the default *mode*: the relay URL here is
 * only the initial value of the relay field. A stored self-hosted address always
 * wins, and an empty field stays empty (the placeholder still names the default,
 * and submit asks for a URL instead of dialling one that was cleared).
 *
 * Dependency-free on purpose so the node tests can pin the defaults without the
 * SDK or a bundler.
 */

/** Canonical relay endpoint shared by all three clients. */
export const DEFAULT_RELAY_URL = 'wss://relay.flygpt.cc';

/** Display form (no scheme) for the input placeholder. */
export const DEFAULT_RELAY_HOST = 'relay.flygpt.cc';

/**
 * Initial value of the relay field: a stored URL is kept verbatim, otherwise the
 * shared default is seeded. Returns the default for a blank/absent history only;
 * it is never applied again after the user edits the field (a cleared field
 * stays cleared until submit validates it).
 */
export function initialRelayUrl(stored: string | null | undefined): string {
  const value = (stored ?? '').trim();
  return value || DEFAULT_RELAY_URL;
}
