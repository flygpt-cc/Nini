/**
 * Favorites on the phone — the pure half (contract §38).
 *
 * 收藏的对象是**一个回合**：正文 + 会话标题 + 模型 + 两个时间戳。§38 之前它
 * 只存在于 web 的 `localStorage`，App 没有这个功能；现在列表住在守护进程
 * （`<NINI_HOME>/favorites.db`），四个端点 + 一条 `favorites.changed` 事件让
 * 同一台 daemon 的所有客户端看到同一份。
 *
 * This module owns everything about the feature that can be reasoned about
 * without React Native:
 *
 *   1. the wire shape (`FavoriteTurn`) and a total parser — a malformed row is
 *      dropped, never thrown over;
 *   2. the request body: the contract's **camelCase** `FavoriteTurn` minus
 *      `savedAt` (the service writes that one, a client value would be ignored);
 *   3. `favorites.changed` applied **incrementally** — `removed` / `cleared`
 *      need no fetch at all, and an `added` for an id we already hold (our own
 *      POST echoed back, or a replay) is a no-op;
 *   4. the capability gate (`favorites`) and the 404 degradation an older
 *      daemon earns;
 *   5. the offline read/write seam: a cached snapshot is what lets the panel
 *      paint on a dead network, and a failed write must surface as a readable
 *      line, not silence.
 *
 * Dependency-free on purpose (no React, no `react-native`, no SDK import), so
 * `apps/mobile/scripts/favorites.test.mjs` imports this file directly through
 * node's type stripping.
 */

/** `/api/info.capabilities` bit that makes the four routes meaningful. */
export const FAVORITES_CAPABILITY = 'favorites';

/** Contract §38.2: the service keeps at most 200 rows and silently evicts. */
export const FAVORITES_LIMIT = 200;

/** Contract §38.1: `text` is capped at 64 KiB of UTF-8, rejected not truncated. */
export const FAVORITE_TEXT_LIMIT_BYTES = 64 * 1024;

/** Contract §38.1: `id` (the message id) is capped at 256 characters. */
export const FAVORITE_ID_LIMIT = 256;

/** `GET` / `POST /api/favorites`, `DELETE /api/favorites` (everything). */
export const FAVORITES_PATH = '/api/favorites';

/** One favorite as the wire and the UI carry it (camelCase, contract §38.1). */
export interface FavoriteTurn {
  /** Message id — the identity, and the idempotency key. */
  id: string;
  sessionId: string | null;
  sessionTitle: string | null;
  /** `assistant` unless the user saved their own turn. */
  role: string;
  /** The original text — markdown source for an assistant turn. */
  text: string;
  model: string | null;
  /** ISO timestamp of the message (optional on the wire). */
  at: string | null;
  /** ISO timestamp of the save — **always** written by the service. */
  savedAt: string;
}

/** What a caller hands the store to save one turn. */
export interface FavoriteInput {
  id: string;
  text: string;
  role?: string | null;
  sessionId?: string | null;
  sessionTitle?: string | null;
  model?: string | null;
  at?: string | null;
}

/* ------------------------------------------------------------------ parsing */

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** A trimmed non-blank string, or `null` (the wire uses null, not ''). */
function optionalText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** One `FavoriteTurn`, or `null` when the row cannot be drawn at all. */
export function parseFavoriteTurn(raw: unknown): FavoriteTurn | null {
  const data = asRecord(raw);
  const id = optionalText(data.id);
  const text = typeof data.text === 'string' ? data.text : '';
  if (id === null || text.trim().length === 0) return null;
  return {
    id,
    sessionId: optionalText(data.sessionId),
    sessionTitle: optionalText(data.sessionTitle),
    role: optionalText(data.role) ?? 'assistant',
    text,
    model: optionalText(data.model),
    at: optionalText(data.at),
    savedAt: optionalText(data.savedAt) ?? '',
  };
}

/** `savedAt` DESC, ties by `id` DESC — the same order `GET` promises. */
function newerFirst(a: FavoriteTurn, b: FavoriteTurn): number {
  if (a.savedAt !== b.savedAt) return a.savedAt < b.savedAt ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

/**
 * `GET /api/favorites` → the rows worth drawing.
 *
 * Total on purpose: `{}`, a bare array, `{items: null}`, a string — every one
 * of them is "no favorites", never a throw. Duplicate ids (a replay, a
 * half-applied cache) collapse on the first occurrence, which is the newest
 * because the list is sorted after parsing.
 */
export function parseFavorites(raw: unknown): FavoriteTurn[] {
  const items = Array.isArray(raw) ? raw : asRecord(raw).items;
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const rows: FavoriteTurn[] = [];
  for (const item of items) {
    const row = parseFavoriteTurn(item);
    if (row === null || seen.has(row.id)) continue;
    seen.add(row.id);
    rows.push(row);
  }
  return rows.sort(newerFirst);
}

/**
 * The `favorite` row out of a `POST /api/favorites` answer.
 *
 * The documented envelope is `{ok, favorite, created, total}`; a bare row is
 * accepted too because the parser has no business rejecting an otherwise valid
 * `FavoriteTurn` over its wrapper. `null` = the answer carries no row (the
 * optimistic copy stays).
 */
export function favoriteFromPostResponse(raw: unknown): FavoriteTurn | null {
  const data = asRecord(raw);
  return parseFavoriteTurn(data.favorite ?? data);
}

/** True when `/api/info` advertises the favorites routes. */
export function hasFavoritesCapability(
  capabilities: readonly string[] | null | undefined,
): boolean {
  return Array.isArray(capabilities) && capabilities.includes(FAVORITES_CAPABILITY);
}

/**
 * An older daemon has no `/api/favorites` (404). That is a *feature* answer,
 * not a failure: the entry hides and nothing is retried.
 */
export function isUnsupportedFavoritesError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { status?: unknown }).status;
  return status === 404;
}

/* ------------------------------------------------------------- request body */

/** UTF-8 byte length without TextEncoder/Buffer (both are React-Native-hostile). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** Why a `FavoriteInput` cannot be sent (mirrors §38.4, so we never POST junk). */
export type FavoriteInputProblem = 'missing_id' | 'id_too_long' | 'missing_text' | 'too_large';

export type FavoriteBodyResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; problem: FavoriteInputProblem };

/**
 * The `POST /api/favorites` body, contract §38.1/§38.2.
 *
 * - camelCase, exactly the wire names (`sessionId`, `sessionTitle`, …);
 * - **`savedAt` is never sent** — the service writes it and ignores ours;
 * - `role` defaults to `assistant`; the other optional strings go out as `null`
 *   rather than `''`, which is the shape the service stores anyway;
 * - validation matches §38.4 so an oversized turn earns one readable line
 *   locally instead of a 422 round-trip.
 */
export function favoriteBody(input: FavoriteInput): FavoriteBodyResult {
  const id = (input.id ?? '').trim();
  if (id.length === 0) return { ok: false, problem: 'missing_id' };
  if (id.length > FAVORITE_ID_LIMIT) return { ok: false, problem: 'id_too_long' };
  const text = input.text ?? '';
  if (text.trim().length === 0) return { ok: false, problem: 'missing_text' };
  if (utf8Length(text) > FAVORITE_TEXT_LIMIT_BYTES) return { ok: false, problem: 'too_large' };
  return {
    ok: true,
    body: {
      id,
      sessionId: optionalText(input.sessionId),
      sessionTitle: optionalText(input.sessionTitle),
      role: optionalText(input.role) ?? 'assistant',
      text,
      model: optionalText(input.model),
      at: optionalText(input.at),
    },
  };
}

/** `DELETE /api/favorites/{id}` — the id encoded exactly once. */
export function favoriteDeletePath(id: string): string {
  return `${FAVORITES_PATH}/${encodeURIComponent(id)}`;
}

/* --------------------------------------------------------- list maintenance */

/**
 * Insert `turn`, keyed by id: an existing row is **replaced in place** (the
 * service's authoritative row wins after a POST), the result is ordered
 * newest-first. The 200-row cap is the service's rule; the client keeps what
 * the service sent so a silent eviction on another client still reconciles on
 * the next `GET` / event count.
 */
export function withFavorite(
  items: readonly FavoriteTurn[],
  turn: FavoriteTurn,
): FavoriteTurn[] {
  return [...items.filter((item) => item.id !== turn.id), turn].sort(newerFirst);
}

/** `removed` — idempotent: removing an unknown id returns the same content. */
export function withoutFavorite(
  items: readonly FavoriteTurn[],
  id: string,
): FavoriteTurn[] {
  return items.filter((item) => item.id !== id);
}

/** Does this list already hold the message id? */
export function isFavorited(items: readonly FavoriteTurn[], id: string): boolean {
  return items.some((item) => item.id === id);
}

/* ------------------------------------------------------- favorites.changed */

/** The `data` block of `favorites.changed` (§38.3). */
export interface FavoritesChangedData {
  action: 'added' | 'removed' | 'cleared';
  id: string | null;
  count: number | null;
}

export interface FavoritesEventPlan {
  /** The list after the event (unchanged content ⇒ the same array instance). */
  items: FavoriteTurn[];
  /** The service's post-change total, when the frame carried one. */
  count: number | null;
  /**
   * An `added` for an id we do not hold. The frame carries only the id, so the
   * *content* can only come from a `GET` — the store fires one (coalesced).
   * Every other action is pure local bookkeeping, which is what keeps the
   * feature from re-pulling the whole list on each change.
   */
  reload: boolean;
  /** Unknown / malformed action: no state change at all. */
  ignored: boolean;
}

/** Narrow the frame's `data`; `null` for anything that is not §38.3. */
export function favoritesChangedData(raw: unknown): FavoritesChangedData | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const data = raw as Record<string, unknown>;
  const action = data.action;
  if (action !== 'added' && action !== 'removed' && action !== 'cleared') return null;
  const id = typeof data.id === 'string' && data.id.length > 0 ? data.id : null;
  const count = typeof data.count === 'number' && Number.isFinite(data.count) ? data.count : null;
  return { action, id, count };
}

/**
 * Apply one `favorites.changed` frame **incrementally**:
 *
 * | action    | effect                                                        |
 * | --------- | ------------------------------------------------------------- |
 * | `added`   | known id ⇒ nothing (dedupe); unknown id ⇒ one reload          |
 * | `removed` | drop that id (unknown id is a no-op)                          |
 * | `cleared` | empty list                                                    |
 * | anything  | ignored (unchanged content)                                   |
 */
export function applyFavoritesEvent(
  items: readonly FavoriteTurn[],
  raw: unknown,
): FavoritesEventPlan {
  const data = favoritesChangedData(raw);
  if (data === null) return { items: items as FavoriteTurn[], count: null, reload: false, ignored: true };
  if (data.action === 'cleared') return { items: [], count: 0, reload: false, ignored: false };
  if (data.id === null) return { items: items as FavoriteTurn[], count: data.count, reload: false, ignored: true };
  if (data.action === 'removed') {
    const next = withoutFavorite(items, data.id);
    return {
      items: next.length === items.length ? (items as FavoriteTurn[]) : next,
      count: data.count,
      reload: false,
      ignored: false,
    };
  }
  // `added`
  if (isFavorited(items, data.id)) {
    return { items: items as FavoriteTurn[], count: data.count, reload: false, ignored: false };
  }
  return { items: items as FavoriteTurn[], count: data.count, reload: true, ignored: false };
}

/* ------------------------------------------------------------ offline cache */

/** AsyncStorage key family — mobile-scoped like the theme and retention keys. */
export const FAVORITES_CACHE_PREFIX = 'nini.favorites.mobile.v1';

/**
 * One cache key per daemon address.
 *
 * The list lives on the daemon: two machines have two unrelated lists (§38.6).
 * Keying the snapshot by the connection scope keeps a phone that switches
 * between a laptop and a workstation from painting one machine's favorites
 * while dialling the other.
 */
export function favoritesCacheKey(scope: string | null | undefined): string {
  const value = (scope ?? '').trim();
  return value.length > 0 ? `${FAVORITES_CACHE_PREFIX}:${value}` : FAVORITES_CACHE_PREFIX;
}

/** The two AsyncStorage methods this module needs (a test fake is one object). */
export interface FavoritesCacheStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
}

/** Best-effort read: no storage, no key, bad JSON or a throw all mean `[]`. */
export async function readFavoritesCache(
  storage: FavoritesCacheStorage | null | undefined,
  scope: string | null | undefined,
): Promise<FavoriteTurn[]> {
  if (!storage) return [];
  try {
    const raw = await storage.getItem(favoritesCacheKey(scope));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return parseFavorites(Array.isArray(parsed) ? parsed : asRecord(parsed).items);
  } catch {
    return [];
  }
}

/**
 * Best-effort write. Returns `false` when the snapshot did not land (storage
 * full, unavailable) — the caller may warn, but an unsaved *cache* must never
 * turn a successful server write into an error.
 */
export async function writeFavoritesCache(
  storage: FavoritesCacheStorage | null | undefined,
  scope: string | null | undefined,
  items: readonly FavoriteTurn[],
): Promise<boolean> {
  if (!storage) return false;
  try {
    await storage.setItem(favoritesCacheKey(scope), JSON.stringify(items.slice(0, FAVORITES_LIMIT)));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ errors */

/**
 * One i18n key per failure the UI can explain.
 *
 * The store shows `t(key)`; keeping the mapping here (instead of in the
 * provider) means the wording contract is testable without React Native.
 */
export function favoriteErrorKey(error: unknown): string {
  const status =
    typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : null;
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : null;
  if (status === 404) return 'mobile.favorites.error.unsupported';
  if (code === 'favorite_too_large') return 'mobile.favorites.error.tooLarge';
  if (status === 422) return 'mobile.favorites.error.invalid';
  if (status === 401 || status === 403) return 'mobile.favorites.error.unauthorized';
  if (status === undefined || status === null) return 'mobile.favorites.error.offline';
  return 'mobile.favorites.error.failed';
}

/** A local validation problem (`favoriteBody` refused) → the same wording keys. */
export function favoriteProblemKey(problem: FavoriteInputProblem): string {
  switch (problem) {
    case 'too_large':
      return 'mobile.favorites.error.tooLarge';
    case 'missing_text':
      return 'mobile.favorites.error.invalid';
    case 'missing_id':
    case 'id_too_long':
      return 'mobile.favorites.error.invalid';
  }
}

/* ------------------------------------------------------------------ export */

/**
 * One favorite as Markdown — what 「复制 Markdown」 writes to the clipboard.
 *
 * The turn is self-contained by design (§38.1), so this never needs the
 * session: title + model + time are metadata lines, the body is the original
 * source (markdown stays markdown, same rule as copying a message).
 */
export function favoriteMarkdown(turn: FavoriteTurn, untitled = 'Untitled'): string {
  const title = turn.sessionTitle ?? untitled;
  const meta = [turn.model, turn.at ?? turn.savedAt].filter((item): item is string => !!item);
  const head = `## ${title}`;
  const lines = meta.length > 0 ? [`_${meta.join(' · ')}_`, ''] : [''];
  return [head, ...lines, turn.text.trim(), ''].join('\n');
}

/** Several favorites, separated by a blank line and a rule. */
export function favoritesMarkdown(
  items: readonly FavoriteTurn[],
  untitled = 'Untitled',
): string {
  return items.map((item) => favoriteMarkdown(item, untitled)).join('\n---\n\n');
}
