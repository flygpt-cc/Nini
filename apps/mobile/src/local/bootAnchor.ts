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

/**
 * T1298 — the connection target the anchor was recorded for (a secret-free
 * fingerprint: mode + relay URL + pairing code, or direct base URL).
 *
 * The anchor alone (`server_id`) cannot tell whether a dial goes to the same
 * machine: a host switch reuses the persisted anchor before the new hello
 * arrives. Storing the target next to it lets the store stop booting the old
 * database while dialling a different host, yet keep offline cold start and
 * same-host reconnect working. Old installs have no target key (`null`) and
 * keep the original trust behaviour.
 */
export const LOCAL_BOOT_TARGET_KEY = 'nini.local.boot.target.v1';

/** The minimal connection shape `ConnectionTarget` compares (no credentials). */
export interface ConnectionTarget {
  mode?: string | null;
  baseUrl?: string | null;
  relayUrl?: string | null;
  code?: string | null;
}

/** The slice of AsyncStorage this module needs (injected, so tests stay pure). */
export interface BootAnchorStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeUrl(value: unknown): string {
  return clean(value).toLowerCase().replace(/\/+$/, '');
}

function normalizeCode(value: unknown): string {
  // Crockford codes are compared without the display dash or case.
  return clean(value).toUpperCase().replace(/[^0-9A-Z]/g, '');
}

function targetKey(target: ConnectionTarget | null | undefined): string | null {
  if (!target) return null;
  const mode = clean(target.mode);
  if (mode === 'direct') {
    const url = normalizeUrl(target.baseUrl);
    return url ? `direct|${url}` : null;
  }
  if (mode === 'relay') {
    const url = normalizeUrl(target.relayUrl);
    const code = normalizeCode(target.code);
    return url && code ? `relay|${url}|${code}` : null;
  }
  return mode === 'demo' ? 'demo' : null;
}

/**
 * Whether two dial targets name the same machine (pure).
 *
 * Tokens are deliberately ignored: a rotated token is still the same host.
 * A relay row is `relayUrl + code` — two machines behind one relay differ in
 * the code, so the pair is the identity. An unparseable target never proves
 * "same".
 */
export function sameConnectionTarget(
  a: ConnectionTarget | null | undefined,
  b: ConnectionTarget | null | undefined,
): boolean {
  const left = targetKey(a);
  const right = targetKey(b);
  return left !== null && right !== null && left === right;
}

/** JSON string for the persisted target key, or `null` when unparseable. */
export function serializeConnectionTarget(
  target: ConnectionTarget | null | undefined,
): string | null {
  if (!target) return null;
  const mode = clean(target.mode);
  if (mode === 'direct') {
    const baseUrl = clean(target.baseUrl);
    return baseUrl ? JSON.stringify({ mode, baseUrl }) : null;
  }
  if (mode === 'relay') {
    const relayUrl = clean(target.relayUrl);
    const code = clean(target.code);
    return relayUrl && code ? JSON.stringify({ mode, relayUrl, code }) : null;
  }
  return mode === 'demo' ? JSON.stringify({ mode }) : null;
}

/** Parse the persisted target; a corrupt value reads as `null` (legacy). */
export function parseConnectionTarget(raw: string | null | undefined): ConnectionTarget | null {
  const value = clean(raw);
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    const mode = clean(parsed.mode);
    if (mode === 'direct') {
      const baseUrl = clean(parsed.baseUrl);
      return baseUrl ? { mode, baseUrl } : null;
    }
    if (mode === 'relay') {
      const relayUrl = clean(parsed.relayUrl);
      const code = clean(parsed.code);
      return relayUrl && code ? { mode, relayUrl, code } : null;
    }
    return mode === 'demo' ? { mode } : null;
  } catch {
    return null;
  }
}

/** Best-effort read of the persisted target; storage failure ⇒ legacy `null`. */
export async function readBootAnchorTarget(
  storage: BootAnchorStorage,
): Promise<ConnectionTarget | null> {
  try {
    return parseConnectionTarget(await storage.getItem(LOCAL_BOOT_TARGET_KEY));
  } catch {
    return null;
  }
}

/** Best-effort write of the persisted target (never carries credentials). */
export async function writeBootAnchorTarget(
  storage: BootAnchorStorage,
  target: ConnectionTarget | null | undefined,
): Promise<void> {
  const raw = serializeConnectionTarget(target);
  if (!raw) return;
  try {
    await storage.setItem(LOCAL_BOOT_TARGET_KEY, raw);
  } catch {
    // Best-effort like the anchor itself; the current process still knows it.
  }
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
  /**
   * T1298 — `false` when this dial's target is known to differ from the target
   * the anchor was recorded for (an address-book host switch): the old anchor
   * must not open the previous host's database before `hello` names the new
   * one. Defaults to `true` (offline cold start / same-host reconnect).
   */
  anchorTrusted?: boolean;
}): string | null {
  const hello = clean(input.helloServerId);
  if (hello) return hello;
  if (input.anchorTrusted === false) return null;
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
  anchorTrusted?: boolean;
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

/**
 * T1298 — must the rows already on screen be dropped because the list now
 * belongs to another machine?
 *
 * The reducer's `sessions` action merges by id, so a page from host B can
 * never remove a row seeded from host A. Calling this when an authoritative
 * `server_id` arrives (`/api/info` or `server.hello`) yields the one reset
 * needed before B's first page / local seed; a first paint (`listServerId`
 * null) and a same-host resync return `false` (no 「内容 → 空」 flash).
 */
export function shouldResetSessionListForServer(input: {
  listServerId?: string | null;
  nextServerId?: string | null;
}): boolean {
  const next = clean(input.nextServerId);
  if (!next) return false;
  const current = clean(input.listServerId);
  if (!current) return false;
  return current !== next;
}

/**
 * T1298 — may a local seed read started for one runtime paint into the list?
 *
 * A local read is async; the host can switch while it is in flight. The seed
 * must be dropped unless (a) `seededServerId` is a real id, (b) the runtime
 * that started the read is still the open one, (c) no authoritative
 * hello/info named another server, and (d) the list is not already owned by
 * another server. `listServerId` / `knownServerId` may be null before the first
 * host signal (offline cold start), which allows the seed.
 */
export function localSeedAllowed(input: {
  seededServerId?: string | null;
  runtimeServerId?: string | null;
  listServerId?: string | null;
  knownServerId?: string | null;
}): boolean {
  const seeded = clean(input.seededServerId);
  if (!seeded) return false;
  if (clean(input.runtimeServerId) !== seeded) return false;
  const known = clean(input.knownServerId);
  if (known && known !== seeded) return false;
  const list = clean(input.listServerId);
  if (list && list !== seeded) return false;
  return true;
}

/**
 * T1409 — the connection phases where the service's first page is **not
 * coming**: the link failed or is down.
 *
 * `connecting` / `reconnecting` are deliberately excluded: a dial is in
 * flight, the scoped first page is still on its way, and seeding the
 * unfiltered local rows under a project filter would flash rows from every
 * project before the service's answer replaces them.
 */
export function offlinePhaseAllowsUnfilteredSeed(phase?: string | null): boolean {
  return phase === 'offline' || phase === 'error';
}

/**
 * T1409 — may the local seed effect run **while a project filter is picked**?
 *
 * Local rows carry no `project_id` (the schema has none), so while online a
 * project-filtered list is the service's answer and local rows must not stand
 * in for it. Offline that answer never lands (first page would stay empty for
 * good), so the only useful list is the local library — unfiltered — with the
 * screen saying so ({@link localSeedIgnoresProjectFilter}). Without a project
 * filter the seed is allowed exactly as before.
 */
export function projectFilterAllowsLocalSeed(input: {
  phase?: string | null;
  selectedProjectId?: string | null;
}): boolean {
  if (!clean(input.selectedProjectId)) return true;
  return offlinePhaseAllowsUnfilteredSeed(input.phase);
}

/**
 * T1409 — is the list showing locally cached rows that ignore the picked
 * project? Drives the one-line notice above the rows. Requires an open local
 * library: with no local read there is nothing to explain.
 */
export function localSeedIgnoresProjectFilter(input: {
  phase?: string | null;
  selectedProjectId?: string | null;
  localOpen?: boolean;
}): boolean {
  if (input.localOpen !== true) return false;
  if (!clean(input.selectedProjectId)) return false;
  return offlinePhaseAllowsUnfilteredSeed(input.phase);
}
