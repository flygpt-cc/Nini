/**
 * Session pinning — the pure part (contract §32).
 *
 * The service owns the truth: `GET /api/sessions` carries a separate `pinned[]`
 * block (`pinned_at DESC, updated_at DESC`, at most 50 rows) and every pin/unpin
 * changes exactly one `Session.pinned_at`. The app only mirrors that:
 *
 *   - the capability `sessions.pin` decides whether the entry exists at all
 *     (an older service simply hides 置顶 / 取消置顶);
 *   - `withPinnedAt` is the optimistic step, and rolling back is the same call
 *     with the previous value — **`updated_at` is never touched**;
 *   - `sessionFromPinResponse` reads the authoritative row from the
 *     `POST/DELETE /pin` acknowledgement so a re-pin keeps the first instant.
 *
 * Dependency-free (no React, no `react-native`) so `scripts/session-pin.test.mjs`
 * can compile it with `tsc` and drive it against fixtures.
 */

/** `/api/info.capabilities` entry that advertises `POST/DELETE /pin`. */
export const PIN_CAPABILITY = 'sessions.pin';

/** The service caps the pin block; older overflow pins stay in `items`. */
export const PINNED_LIMIT = 50;

/** The fields pinning needs; the SDK `Session` is structurally compatible. */
export interface PinSessionLike {
  id: string;
  pinned_at?: string | null;
  [key: string]: unknown;
}

/** `pinned_at` as a non-empty ISO string, or `null` when not pinned. */
export function pinnedAtOf(session: { pinned_at?: unknown } | null | undefined): string | null {
  const value = session?.pinned_at;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Does `/api/info` advertise the pin endpoints? */
export function hasPinCapability(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.some((item) => item === PIN_CAPABILITY);
}

/** `POST` / `DELETE /api/sessions/{id}/pin`, encoded exactly like delete. */
export function sessionPinPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/pin`;
}

/**
 * Which entry the action sheet should show:
 * `'pin'` for an unpinned row, `'unpin'` for a pinned one, `null` (hidden) when
 * the connected service predates `sessions.pin`.
 */
export function pinActionFor(
  session: { pinned_at?: unknown },
  canPin: boolean,
): 'pin' | 'unpin' | null {
  if (!canPin) return null;
  return pinnedAtOf(session) === null ? 'pin' : 'unpin';
}

/**
 * One optimistic transition: stamp the pin instant, or clear it on unpin.
 * Copies the row; `updated_at` and every other field are left alone (the pin is
 * not a timeline edit, so unpinning must return the row to its original day).
 */
export function withPinnedAt<T extends PinSessionLike>(session: T, pinnedAt: string | null): T {
  return { ...session, pinned_at: pinnedAt };
}

/**
 * One `GET /api/sessions` page, narrowed to what the pin fold reads.
 *
 * `pinned` is **optional on purpose**: a pre-§32 service omits the key, and on
 * the phone the block is derived from `pinned_at` anyway — a missing key simply
 * means "no rows to add", never "clear what we hold" (R1).
 */
export interface PinPageInput<T extends PinSessionLike> {
  items?: readonly T[] | null;
  pinned?: readonly T[] | null;
}

/**
 * Keep the local pin state when a page is older than the user's last intent.
 *
 * `requestVersion` is `pinVersion` captured when the request was *sent*;
 * `currentVersion` is the live counter (every optimistic pin/unpin bumps it).
 * When they differ the page was built before the local pin/unpin, so its
 * `pinned_at` (often `null` for a row the user just pinned) must not overwrite
 * the local one (R3). With an equal version the page is authoritative, so an
 * unpin made on another device still lands.
 */
export function protectPinnedRows<T extends PinSessionLike>(
  local: Record<string, T | undefined>,
  rows: readonly T[],
  requestVersion: number | undefined,
  currentVersion: number,
): T[] {
  const stalePins = typeof requestVersion === 'number' && requestVersion !== currentVersion;
  const out: T[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || seen.has(row.id)) continue;
    seen.add(row.id);
    const existing = local[row.id];
    out.push(stalePins && existing ? withPinnedAt(row, pinnedAtOf(existing)) : row);
  }
  return out;
}

/**
 * Fold one list page into the upsert rows the reducer should apply.
 *
 * The phone derives 置顶 from the session rows (`pinnedSessions()`), not from a
 * separate id block, so the whole fix is row-level: a response that started
 * before a local pin intent keeps that row's `pinned_at` (R3), while an
 * up-to-date response still clears it on a real unpin.
 */
export function applyPinPage<T extends PinSessionLike>(
  sessions: Record<string, T | undefined>,
  page: PinPageInput<T>,
  requestVersion: number | undefined,
  currentVersion: number,
): T[] {
  const rows: T[] = [];
  for (const row of Array.isArray(page.items) ? page.items : []) {
    if (row && typeof row.id === 'string') rows.push(row);
  }
  if (Array.isArray(page.pinned)) {
    for (const row of page.pinned) {
      if (row && typeof row.id === 'string') rows.push(row);
    }
  }
  return protectPinnedRows(sessions, rows, requestVersion, currentVersion);
}

/**
 * The authoritative row from a `POST/DELETE /pin` acknowledgement. The service
 * answers `{ ok, session }`; a bare session object is accepted too, and anything
 * without an id is treated as "no row" so the optimistic value stands.
 */
export function sessionFromPinResponse(raw: unknown): PinSessionLike | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const candidate = (record.session ?? raw) as unknown;
  if (!candidate || typeof candidate !== 'object') return null;
  const session = candidate as Record<string, unknown>;
  if (typeof session.id !== 'string' || !session.id) return null;
  return candidate as PinSessionLike;
}

/** The slice of `NiniClient` the pin call needs (easy to fake in tests). */
export interface SessionPinClient {
  transport: {
    request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  };
}

/**
 * `POST` (pin) / `DELETE` (unpin) `/api/sessions/{id}/pin`.
 *
 * Resolves with the acknowledged row, or `null` when the service answered
 * without one (the caller keeps its optimistic `pinned_at`). Transport errors
 * are thrown so the store can roll back and show the toast.
 */
export async function pinSessionOnServer(
  client: SessionPinClient,
  sessionId: string,
  pinned: boolean,
): Promise<PinSessionLike | null> {
  const raw = await client.transport.request<unknown>(
    pinned ? 'POST' : 'DELETE',
    sessionPinPath(sessionId),
    pinned ? {} : undefined,
  );
  return sessionFromPinResponse(raw);
}
