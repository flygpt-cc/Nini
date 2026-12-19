/**
 * A's "让别人连这台" card — the state a one-time code lives in (T826).
 *
 * `POST /api/relay/pair {ttl: 600, single_use: true}` answers with the plaintext
 * code plus `expires_at` / `relay_url` / `machine_id`. Everything the screen
 * needs is derived here, and **nothing here persists**: all three functions are
 * pure, the card's state lives in the screen's `useState`, and the lifespan of
 * that state is the tab's (see `SettingsScreen`, which drops it on unmount).
 * The test that compiles this file is also the proof — an import of storage or
 * a logger would make `scripts/pairing-present.test.mjs` fail to load it.
 *
 * Dependency-free on purpose (no React, no `admin.ts`, no storage) so the node
 * test needs nothing but `tsc` and this one file.
 */

/** What the pair response is reduced to before the screen paints it. */
export interface ShownPairCode {
  code: string;
  relayUrl: string | null;
  machineId: string | null;
  expiresAt: string | null;
}

/** `ttl` the card asks for: ten minutes is one coffee, and short enough to be a secret. */
export const SHOWN_CODE_TTL_SECONDS = 600;

/** What `POST /api/relay/pair` is called with. One use, ten minutes. */
export const SHOWN_CODE_REQUEST = { ttl: SHOWN_CODE_TTL_SECONDS, single_use: true } as const;

/**
 * T1331 — only the real local host (`/api/info.actor_role === 'host'`) asks
 * for a host-level code (`role="host"` guest, T1303), which is what carries
 * `projects.list` / `projects.select`; the member body (the default) has no
 * `projects.select`, so a phone guest lands in the visitor area without the
 * project list (「连接看不到项目列表」). A host-level guest answers
 * `actor_role: "admin"` and the daemon refuses `host: true` with 403
 * `guest_forbidden` — never derive this from `effective.source`.
 */
export function shownCodeRequest(host = false): {
  ttl: number;
  single_use: boolean;
  host?: true;
} {
  const base = { ttl: SHOWN_CODE_TTL_SECONDS, single_use: true };
  return host ? { ...base, host: true } : base;
}

/**
 * T1331 — the general roster code body: `{}` for everyone except the local
 * host, who adds `host: true` for the same reason as `shownCodeRequest`.
 */
export function pairCodeRequest(host = false): { host?: true } {
  return host ? { host: true } : {};
}

/**
 * Seconds until `expiresAt`, floored at 0.
 *
 * `null` (no expiry on the wire) is reported as `null` — «未知» is not «永久»:
 * the card shows no countdown rather than an invented one.
 */
export function secondsLeft(expiresAt: string | null, nowMs: number): number | null {
  const raw = (expiresAt ?? '').trim();
  if (!raw) return null;
  const deadline = Date.parse(raw);
  if (!Number.isFinite(deadline)) return null;
  return Math.max(0, Math.ceil((deadline - nowMs) / 1000));
}

/** `600` → `10:00`; `59` → `0:59`. Minutes are not padded, seconds are. */
export function countdownText(seconds: number | null): string {
  if (seconds === null) return '';
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * Is the code useless now? At zero it is: the display stops and the screen
 * offers a fresh one instead of leaving a dead QR on screen.
 */
export function codeExpired(seconds: number | null): boolean {
  return seconds !== null && seconds <= 0;
}

/**
 * T1333 — the QR carries the relay **base** URL, not the daemon's agent URL.
 *
 * `POST /api/relay/pair` answers `relay_url: wss://relay.host/v1/agent`; a
 * scanner that puts that into `connect({mode:'relay', relayUrl})` used to dial
 * `…/v1/agent/v1/client` and time out waiting for a route. Strip a trailing
 * `/v1/agent` or `/v1/client` (and any slash after it) so every QR points at
 * the relay root. Pure string work: this file must stay import-free.
 */
function relayBaseUrl(value: string): string {
  return value.replace(/\/v1\/(?:agent|client)\/*$/i, '');
}

/**
 * Everything the card can paint, or `null` when the code cannot be shown as a
 * QR at all.
 *
 * A QR needs the relay and the machine id; a response that lost either (an old
 * daemon) still shows the plaintext code, which is the fallback the card
 * promises — see `pairingQrInput` for that case.
 */
export function shownPairQrInput(pair: ShownPairCode): {
  relayUrl: string;
  code: string;
  machineId: string;
} | null {
  const relayUrl = relayBaseUrl((pair.relayUrl ?? '').trim());
  const machineId = (pair.machineId ?? '').trim();
  const code = (pair.code ?? '').trim();
  if (!relayUrl || !machineId || !code) return null;
  return { relayUrl, code, machineId };
}

/**
 * The two lines under the QR when it cannot be built.
 *
 * Returning a key (not a sentence) keeps this file i18n-free; the screen calls
 * `t()`.
 */
export function missingQrReason(pair: ShownPairCode): 'relay' | 'machine' | 'code' | null {
  if (!(pair.code ?? '').trim()) return 'code';
  if (!(pair.relayUrl ?? '').trim()) return 'relay';
  if (!(pair.machineId ?? '').trim()) return 'machine';
  return null;
}
