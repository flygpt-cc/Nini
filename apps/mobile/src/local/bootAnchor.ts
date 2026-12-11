/**
 * The boot anchor: the `server_id` that lets an **offline** cold start open the
 * local library before any network handshake (T700).
 *
 * Why this exists: the database name is derived from `server_id`
 * (`nini-client-<sha256(server_id:mobile).slice(0,16)>`), and the store used to
 * open it only *after* `server.hello` delivered that id. The id was never
 * persisted, so a cold start with no network never received a hello, never
 * opened the database, and landed on the connect screen with no sessions — even
 * though the same process could read the library fine once it was already open.
 *
 * The anchor is deliberately just the `server_id` string: it is the *single*
 * input the naming formula needs, so persisting anything else (a database name,
 * a scope) would be a second source of truth that could drift. The formula
 * itself is untouched — `scope.ts` still owns it and this module never
 * re-implements it.
 *
 * Dependency-free (no AsyncStorage, no React) so `scripts/boot-anchor.test.mjs`
 * compiles it in a Node process and drives it against a fake storage. The
 * AsyncStorage adapter lives in `bootAnchorRuntime.ts`.
 */

/** The AsyncStorage key. Versioned so a future shape change never misreads v1. */
export const LOCAL_BOOT_ANCHOR_KEY = 'nini.local.boot.v1';

/** The slice of AsyncStorage this module needs (injected, so tests stay pure). */
export interface BootAnchorStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * A stored value → the anchor, or `null`.
 *
 * A blank / whitespace-only / non-string value is "no anchor": an empty
 * `server_id` would name a database shared by every machine, which `scope.ts`
 * already refuses at open time. Treating it as absent here means a corrupt
 * write falls back to the hello path instead of booting a wrong library.
 */
export function parseBootAnchor(raw: string | null | undefined): string | null {
  const value = clean(raw);
  return value ? value : null;
}

/**
 * The exact string to persist. Throws on a blank id: writing one would be a
 * silent "no anchor" that the next launch reads as first install.
 */
export function serializeBootAnchor(serverId: string): string {
  const value = clean(serverId);
  if (!value) {
    throw new Error('a blank server_id cannot be persisted as the local boot anchor');
  }
  return value;
}

/** Best-effort read: a storage failure is "no anchor", never a throw. */
export async function readBootAnchor(storage: BootAnchorStorage): Promise<string | null> {
  try {
    return parseBootAnchor(await storage.getItem(LOCAL_BOOT_ANCHOR_KEY));
  } catch {
    return null;
  }
}

/** Best-effort write: a storage failure only means the next launch waits for hello. */
export async function writeBootAnchor(
  storage: BootAnchorStorage,
  serverId: string,
): Promise<void> {
  try {
    await storage.setItem(LOCAL_BOOT_ANCHOR_KEY, serializeBootAnchor(serverId));
  } catch {
    // Persistence is best-effort; the current process still boots from `hello`.
  }
}

/**
 * Which `server_id` to open the local library with (pure decision).
 *
 * `server.hello` is authoritative when it has arrived (it is the machine we are
 * actually talking to now, e.g. after an address-book switch); the persisted
 * anchor is the offline fallback. `null` means "nothing to open yet" — the
 * first-install path, which waits for hello exactly as before.
 *
 * The anchor is **only** ever compared as a whole string, so the database name
 * it derives is byte-identical to the one the hello path derived before T700.
 */
export function resolveLocalBootTarget(input: {
  helloServerId?: string | null;
  anchorServerId?: string | null;
}): string | null {
  const hello = clean(input.helloServerId);
  if (hello) return hello;
  return parseBootAnchor(input.anchorServerId);
}

export type LocalBootPlan =
  | { action: 'wait' }
  | { action: 'boot'; serverId: string; switching: boolean };

/**
 * Decide whether the boot effect must open (or re-open) the library this render.
 *
 * `currentServerId` is the server the currently open runtime belongs to.
 * - nothing to open (`null` target) → `wait` (first install: the hello effect
 *   will supply the id);
 * - the runtime already belongs to the target → `wait` (no reopen per render);
 * - a target and a different/absent runtime → `boot`; `switching` is true when
 *   an existing runtime is being replaced (the address-book machine switch).
 *
 * This is the pure form of "cold start offline still calls boot": with no hello
 * and a stored anchor, `target` is the anchor and `action` is `boot`.
 */
export function planLocalBoot(input: {
  helloServerId?: string | null;
  anchorServerId?: string | null;
  currentServerId?: string | null;
}): LocalBootPlan {
  const target = resolveLocalBootTarget(input);
  if (!target) return { action: 'wait' };
  const current = clean(input.currentServerId);
  if (current === target) return { action: 'wait' };
  return { action: 'boot', serverId: target, switching: current.length > 0 };
}

/**
 * The anchor to keep after a hello, or `null` when nothing should change.
 *
 * Only a **non-blank hello** may move the anchor: it is the machine this phone
 * just authenticated against. The persisted anchor survives a failed/absent
 * handshake (offline), which is what makes the next cold start bootable.
 */
export function nextPersistedAnchor(
  previous: string | null | undefined,
  helloServerId: string | null | undefined,
): string | null {
  const hello = clean(helloServerId);
  if (hello) return hello;
  return parseBootAnchor(previous);
}
