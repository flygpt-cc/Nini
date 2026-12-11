/**
 * Favorites: conversation turns the user kept, and their Markdown export.
 *
 * 用户要求（2026-12-09）：「每个回合会话文本结果的收藏和 md 下载」。一条收藏 =
 * 该回合的**原文** + 会话标题 + 模型 + 时间，因此即使会话被删除或换了机器，导出
 * 仍然完整。写入是幂等的（同一消息 id 只会有一条），并限制总数（200），避免无限
 * 增长。
 *
 * T711（契约 §38）之后这个模块有两种角色：
 *
 *   1. **老 daemon（没有 `favorites` 能力位）** —— 仍然是数据源，行为与之前逐字
 *      相同：`localStorage['nini.web.favorites']`、200 条上限、幂等 toggle。
 *   2. **有能力的 daemon** —— 列表住在守护进程（`favoritesApi.ts` 负责线上形状、
 *      迁移与事件）；这里的 `saveFavorites` 只是**离线可读的缓存**，读它的人
 *      （`loadFavorites`）不区分来源。权威顺序见 `favoritesApi.ts#mergeFavorites`。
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

/**
 * One row from either source (the §38 wire or the old `localStorage` array).
 * Exported because `favoritesApi.ts#parseFavoritesList` must accept exactly the
 * rows this module writes — two parsers would drift.
 */
export function parseFavoriteTurn(raw: unknown): FavoriteTurn | null {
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
      .map(parseFavoriteTurn)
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
