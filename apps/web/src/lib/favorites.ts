/**
 * Favorites: conversation turns the user kept, and their Markdown export.
 *
 * 用户要求（2026-12-09）：「每个回合会话文本结果的收藏和 md 下载」。
 *
 * 收藏存在本机（`localStorage`），桌面端先落地：一条收藏 = 该回合的**原文** +
 * 会话标题 + 模型 + 时间，因此即使会话被删除或换了机器，导出仍然完整。写入是
 * 幂等的（同一消息 id 只会有一条），并限制总数，避免无限增长。
 */

export interface FavoriteTurn {
  /** Message id — the identity of one turn. */
  id: string;
  sessionId: string | null;
  sessionTitle: string | null;
  role: string;
  text: string;
  model: string | null;
  /** ISO timestamp of the message. */
  at: string;
  /** When it was favorited (ISO). */
  savedAt: string;
}

export const FAVORITES_KEY = 'nini.web.favorites';
export const FAVORITES_LIMIT = 200;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parseFavorite(raw: unknown): FavoriteTurn | null {
  const data = asRecord(raw);
  const id = text(data.id);
  const body = text(data.text);
  if (!id || !body.trim()) return null;
  return {
    id,
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
    sessionTitle: typeof data.sessionTitle === 'string' ? data.sessionTitle : null,
    role: text(data.role, 'assistant'),
    text: body,
    model: typeof data.model === 'string' ? data.model : null,
    at: text(data.at),
    savedAt: text(data.savedAt),
  };
}

export function parseFavorites(raw: string | null): FavoriteTurn[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseFavorite)
      .filter((item): item is FavoriteTurn => item !== null)
      .sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
  } catch {
    return [];
  }
}

export function loadFavorites(storage: Pick<Storage, 'getItem'> | null): FavoriteTurn[] {
  if (!storage) return [];
  try {
    return parseFavorites(storage.getItem(FAVORITES_KEY));
  } catch {
    return [];
  }
}

export function saveFavorites(
  storage: Pick<Storage, 'setItem'> | null,
  items: readonly FavoriteTurn[],
): void {
  if (!storage) return;
  try {
    storage.setItem(FAVORITES_KEY, JSON.stringify(items.slice(0, FAVORITES_LIMIT)));
  } catch {
    /* a full quota must not break the click */
  }
}

/** Add (or replace) one favorite; the newest sits first. */
export function toggleFavorite(
  items: readonly FavoriteTurn[],
  turn: Omit<FavoriteTurn, 'savedAt'>,
  now: string,
): { items: FavoriteTurn[]; added: boolean } {
  const existing = items.find((item) => item.id === turn.id);
  if (existing) return { items: items.filter((item) => item.id !== turn.id), added: false };
  return {
    items: [{ ...turn, savedAt: now }, ...items].slice(0, FAVORITES_LIMIT),
    added: true,
  };
}

export function isFavorite(items: readonly FavoriteTurn[], id: string): boolean {
  return items.some((item) => item.id === id);
}
