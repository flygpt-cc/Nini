/**
 * 媒体令牌（contract §41.8）在浏览器里的那一半：签、存、续、失败降级。
 *
 * 为什么不是 `?token=<bearer>`：`<img>` / `<audio>` / `<video>` 带不了
 * `Authorization`，而把 daemon 的长期 bearer 拼进 URL，等于把它写进 DOM 属性、
 * 浏览器缓存键、新标签页地址栏和服务端访问日志 —— 一次泄漏就是整台 daemon。
 * 媒体令牌是**短命（默认 300 s）、限定路径前缀、只能调 `files.raw`** 的替代品。
 *
 * 这一层是纯逻辑（无 React、无 DOM）：`media-token.test.mjs` 用假时钟直接驱动它，
 * 包括「旧令牌过期后播放器仍能继续」——续签在过期**之前**发生，播放中的元素
 * 不会被换 URL。
 */

import { mockMediaDataUrl } from './mockMedia';
import { safeMediaPath } from './media';

/** 签发路由（只能带 Bearer 调，媒体令牌本身再也签不出一个）。 */
export const MEDIA_TOKEN_PATH = '/api/files/raw/token';

/** 与 daemon 的默认 TTL 对齐（§41.8）；只用于解析缺失 `expires_at` 的响应。 */
export const MEDIA_TOKEN_TTL_MS = 300_000;

/** 提前多久续签：最多 60 s，且不超过剩余寿命的一半（短令牌不会被续签打爆）。 */
export const RENEW_LEAD_MS = 60_000;

/** 一条已签发的授权。`expiresAt` 是**本地**毫秒时间戳。 */
export interface MediaGrant {
  token: string;
  prefix: string;
  expiresAt: number;
}

/** 媒体授权在界面上只有三种可读状态。 */
export type MediaAuthPhase = 'pending' | 'ready' | 'reauthorize';

/**
 * 一个文件该申请哪个前缀：它所在的目录（同一批素材共用一个令牌），
 * 根目录下的文件用它自己。路径不安全（绝对 / 穿越 / URL）时 `null`。
 */
export function tokenScopeFor(path: string): string | null {
  const safe = safeMediaPath(path);
  if (!safe) return null;
  const slash = safe.lastIndexOf('/');
  return slash > 0 ? safe.slice(0, slash) : safe;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * `POST /api/files/raw/token` 的响应 → 授权，或 `null`（任何形状不对的响应都不
 * 当成令牌：缺 token / 缺 prefix 就是一次失败，不是「大概能用」）。
 */
export function parseMediaGrant(value: unknown, now: number): MediaGrant | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const token = text(record.token);
  const scope = record.scope;
  const prefix =
    scope && typeof scope === 'object' && !Array.isArray(scope)
      ? text((scope as Record<string, unknown>).prefix)
      : '';
  if (!token || !prefix) return null;
  const raw = record.expires_at;
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN;
  const expiresAt = Number.isFinite(parsed) ? parsed : now + MEDIA_TOKEN_TTL_MS;
  return { token, prefix, expiresAt };
}

/**
 * 这条授权该在什么时候续：过期前 `min(60 s, 剩余寿命的一半)`。
 *
 * 「不超过剩余寿命的一半」是为了短令牌（服务端最小 30 s）不会一签完就立刻再签，
 * 那样续签本身会把 daemon 打出一串请求。300 s 的默认令牌 → 提前 60 s 续。
 *
 * **算一次就存下来**（`absorb` 里算），不能每次现算：现算会让续签时刻随「现在」
 * 往后滑（剩 40 s → 提前 20 s；剩 21 s → 提前 10 s…），永远到不了。
 */
export function renewAt(grant: MediaGrant, now: number): number {
  const remaining = Math.max(0, grant.expiresAt - now);
  const lead = Math.min(RENEW_LEAD_MS, Math.max(1_000, remaining / 2));
  return grant.expiresAt - lead;
}

/**
 * 一份授权表：按前缀存、按前缀取，续签是**追加**一个新令牌而不是撤销旧的。
 *
 * 「不中断播放」就落在这里：续签时旧令牌仍然有效到它自己的 `expiresAt`，
 * 播放器手里那个 URL 不会因为续签而失效；需要新字节时取到的是新 URL。
 */
export class MediaTokenSession {
  private grants = new Map<string, MediaGrant>();
  /** 每个前缀「该续签的时刻」，在 `absorb` 时按拿到手的寿命算一次。 */
  private renewals = new Map<string, number>();
  private refused = new Set<string>();

  absorb(grant: MediaGrant, now: number = Date.now()): void {
    this.grants.set(grant.prefix, grant);
    this.renewals.set(grant.prefix, renewAt(grant, now));
    this.refused.delete(grant.prefix);
  }

  /** 某个前缀当前可用的令牌（过期即 `null`，不会回退到旧令牌）。 */
  tokenFor(prefix: string, now: number): string | null {
    const grant = this.grants.get(prefix);
    if (!grant) return null;
    return grant.expiresAt > now ? grant.token : null;
  }

  grantFor(prefix: string): MediaGrant | null {
    return this.grants.get(prefix) ?? null;
  }

  /** 需要（重新）签的前缀：没签过、到了续签时刻、或上次失败过。 */
  needsMint(prefix: string, now: number): boolean {
    if (this.refused.has(prefix)) return true;
    const grant = this.grants.get(prefix);
    if (!grant) return true;
    const at = this.renewals.get(prefix);
    return at === undefined ? true : now >= at;
  }

  /** 到期（真正过期）后丢弃，避免用一个死令牌拼 URL。 */
  prune(now: number): void {
    for (const [prefix, grant] of this.grants) {
      if (grant.expiresAt <= now) {
        this.grants.delete(prefix);
        this.renewals.delete(prefix);
      }
    }
  }

  /** 最近一次续签时间：定时器用它决定什么时候醒。 */
  nextRenewalAt(now: number): number | null {
    let next: number | null = null;
    for (const [prefix, grant] of this.grants) {
      if (grant.expiresAt <= now) continue;
      const at = this.renewals.get(prefix) ?? renewAt(grant, now);
      next = next === null ? at : Math.min(next, at);
    }
    return next;
  }

  refuse(prefix: string): void {
    this.refused.add(prefix);
  }

  clearRefusal(prefix: string): void {
    this.refused.delete(prefix);
  }

  isRefused(prefix: string): boolean {
    return this.refused.has(prefix);
  }

  /** `GET {base}/api/files/raw?path=…&mt=…`，没有可用令牌时 `null`。 */
  srcFor(baseUrl: string, path: string, now: number): string | null {
    const scope = tokenScopeFor(path);
    if (!scope) return null;
    const token = this.tokenFor(scope, now);
    if (!token) return null;
    return mediaUrl(baseUrl, path, token);
  }
}

/**
 * 一条媒体 URL：`path` 先过安全校验（坏路径直接抛，不静默编码），
 * 凭证永远是短命的 `mt=`。
 */
export function mediaUrl(baseUrl: string, artifactPath: string, mediaToken: string): string {
  const safe = safeMediaPath(artifactPath);
  if (!safe) throw new Error(`unsafe media path: ${artifactPath}`);
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  const query = `path=${encodeURIComponent(safe)}&mt=${encodeURIComponent(mediaToken ?? '')}`;
  return `${base}/api/files/raw?${query}`;
}

/** 演示模式没有 daemon，也就没有令牌：`data:` URL 照旧。 */
/**
 * 该立刻续签的前缀：续签时刻已过（`needsMint`）、且不是「签不出来」的拒绝态。
 *
 * T1024：后台标签页 / 移动端被冻结时 `setTimeout` 不会跑，`renewAt` 到了也没人
 * 醒；恢复时（`visibilitychange` / `AppState` → active）必须立刻用这把尺子量一次，
 * 而不是等下一次播放器 `error` 才去换 URL。纯函数，假时钟直接测。
 */
export function dueRenewalScopes(
  session: MediaTokenSession,
  scopes: readonly (string | null)[],
  now: number,
): string[] {
  const wanted = [...new Set(scopes.filter((scope): scope is string => Boolean(scope)))];
  return wanted.filter((scope) => !session.isRefused(scope) && session.needsMint(scope, now));
}

export function demoUrlFor(path: string): string | null {
  return safeMediaPath(path) ? mockMediaDataUrl(path) : null;
}

/**
 * 一条路径在界面上该显示什么。
 *
 * `pending` 只在**第一次**签的时候出现（已有一个可用令牌时永远不回到 pending，
 * 否则续签会让播放器闪一下）；`reauthorize` 是「签不出来」的唯一降级，
 * UI 必须画「此文件需要重新授权」，不是白屏、不是坏图。
 */
export function authPhaseFor(
  session: MediaTokenSession,
  path: string,
  now: number,
): MediaAuthPhase {
  const scope = tokenScopeFor(path);
  if (!scope) return 'reauthorize';
  if (session.tokenFor(scope, now)) return 'ready';
  return session.isRefused(scope) ? 'reauthorize' : 'pending';
}

/** 签发失败时只有两类：需要重新授权，或者这个连接没有字节通道。 */
export type MintFailure = 'reauthorize' | 'network';

type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{ ok?: boolean; status: number; json?: () => Promise<unknown> }>;

/**
 * `POST /api/files/raw/token`，Bearer 放在**头**里（这一条请求不是媒体元素发的）。
 *
 * `401` → `reauthorize`（令牌/登录过期，UI 说「此文件需要重新授权」）；
 * 其它失败 → `network`（离线 / CORS），文案不说「授权失败」以免误导。
 */
export async function mintMediaToken(
  fetchImpl: FetchLike,
  baseUrl: string,
  bearer: string,
  path: string,
  now: number,
): Promise<{ grant: MediaGrant } | { failure: MintFailure }> {
  const scope = tokenScopeFor(path);
  if (!scope) return { failure: 'reauthorize' };
  const base = (baseUrl ?? '').replace(/\/+$/, '');
  try {
    const response = await fetchImpl(`${base}${MEDIA_TOKEN_PATH}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer ?? ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: scope }),
    });
    if (response.status === 401 || response.status === 403) return { failure: 'reauthorize' };
    if (response.status < 200 || response.status >= 300) return { failure: 'network' };
    const payload = typeof response.json === 'function' ? await response.json() : null;
    const grant = parseMediaGrant(payload, now);
    return grant ? { grant } : { failure: 'network' };
  } catch {
    return { failure: 'network' };
  }
}
