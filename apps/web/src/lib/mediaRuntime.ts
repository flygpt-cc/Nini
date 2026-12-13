/**
 * 媒体在浏览器里的「前半段」：字节地址从哪来、能不能拖、生成怎么发。
 *
 * 三条来源，各不相同，**不互相冒充**：
 *
 *   direct   `uploadBaseUrl` 在（直连）→ 字节 URL 由 `mediaToken` 签发（§41.8）：
 *            `GET /api/files/raw?path=…&mt=…`，`mt` 是短命、限定目录的媒体令牌，
 *            **不是** daemon 的长期 bearer（那条 URL 会被缓存、进日志、留在地址栏）。
 *            一切播放器 / `<img>` 都走这条；
 *   demo     `?mock=1` 没有 HTTP 服务 → 字节装成 `data:` URL（`mockMediaDataUrl`），
 *            Range 结论来自 mock 声明的 `Accept-Ranges`（`?range=off` 可以把
 *            它关掉，用来演示「不支持拖动」）；
 *   relay    没有字节通道 → `null`，卡片直接降级成「这个连接没有字节通道」。
 *
 * 探测永远是一次 `HEAD`，只记 ETag 与 `Accept-Ranges` —— 不把字节读进 JS。
 */

import { MEDIA_GENERATE_PATH, rangeSupportOf, type MediaRangeSupport } from './media';
import { mockMediaDataUrl, mockMediaMeta } from './mockMedia';

/** 已解析的字节来源。`null`（不在这个类型里）表示这个连接根本没有字节通道。 */
export type MediaOrigin =
  | { mode: 'direct'; baseUrl: string; token: string }
  | { mode: 'demo' };

/** store 里决定字节来源的那几个字段。 */
export interface MediaConnectionState {
  mode: 'live' | 'mock' | null;
  uploadBaseUrl: string | null;
  uploadToken: string | null;
}

/**
 * 直连优先（有 HTTP 路由就用它）；演示次之；中继没有字节通道。
 */
export function mediaOriginFor(state: MediaConnectionState): MediaOrigin | null {
  if (state.uploadBaseUrl) {
    return { mode: 'direct', baseUrl: state.uploadBaseUrl, token: state.uploadToken ?? '' };
  }
  if (state.mode === 'mock') return { mode: 'demo' };
  return null;
}

/** 一条产物的字节 URL；路径不安全或没有来源时 `null`。 */
export function demoSourceFor(origin: MediaOrigin | null, path: string): string | null {
  if (!origin || origin.mode !== 'demo') return null;
  return mockMediaDataUrl(path);
}

/* ------------------------------------------------------------------- probe */

export interface MediaProbe {
  /** HTTP 状态；0 = 请求本身没完成（离线 / CORS / 中止）。 */
  status: number;
  range: MediaRangeSupport;
  etag: string | null;
}

type FetchLike = (
  input: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

/** 一次 `HEAD`：网络失败不是异常，回 `status: 0`（UI 画成「不确定」）。 */
export async function probeMedia(
  fetchImpl: FetchLike,
  uri: string,
  headers: Record<string, string> = {},
): Promise<MediaProbe> {
  try {
    const response = await fetchImpl(uri, { method: 'HEAD', headers });
    const acceptRanges = response.headers.get('accept-ranges');
    return {
      status: response.status,
      range: rangeSupportOf(response.status, acceptRanges),
      etag: response.headers.get('etag'),
    };
  } catch {
    return { status: 0, range: 'unknown', etag: null };
  }
}

/**
 * 演示层的范围能力：mock 的 `/api/files/raw` **真的**支持 Range（206 / 416），
 * 所以默认是 `supported`；`?range=off` 用来演示「服务端不支持拖动」那条降级。
 */
export function demoRangeSupport(search: string): MediaRangeSupport {
  const params = new URLSearchParams(search);
  return params.get('range') === 'off' ? 'unsupported' : 'supported';
}

/** 一条产物的探测；演示层在本地回答，直连拿 `src`（媒体令牌 URL）走 `HEAD`。 */
export async function probeArtifact(
  origin: MediaOrigin,
  path: string,
  src: string | null,
  fetchImpl: FetchLike | null = typeof fetch === 'function' ? fetch : null,
  search: string = typeof location === 'object' ? location.search : '',
): Promise<MediaProbe> {
  if (origin.mode === 'demo') {
    const meta = mockMediaMeta(path);
    if (!meta) return { status: 404, range: 'unsupported', etag: null };
    return { status: 200, range: demoRangeSupport(search), etag: meta.etag };
  }
  if (!src || !fetchImpl) return { status: 0, range: 'unknown', etag: null };
  return probeMedia(fetchImpl, src);
}

/* ---------------------------------------------------------------- generate */

/** 这个模块只需要 `Transport` 的 request 面。 */
export interface MediaTransportLike {
  request<T>(method: string, path: string, body?: unknown): Promise<T>;
}

export interface GenerateInput {
  sessionId: string;
}

export interface GenerateResult {
  ok: boolean;
  /** `ok: false` 时的原因（原样展示，不加工）。 */
  error?: string;
}

/**
 * `POST /api/media/generate` with `{ session_id }`。
 *
 * 响应体在线上是可选的（`{ ok }` 或 `{}`）：只有请求**抛出**才算失败，
 * 缺 `ok` 但请求成功视为已受理（与 App 端同一条判据）。
 */
export async function requestMediaGenerate(
  transport: MediaTransportLike | null,
  input: GenerateInput,
): Promise<GenerateResult> {
  if (!transport) return { ok: false, error: 'no_transport' };
  try {
    const body = await transport.request<unknown>('POST', MEDIA_GENERATE_PATH, {
      session_id: input.sessionId,
    });
    if (body && typeof body === 'object' && (body as { ok?: unknown }).ok === false) {
      const reason = (body as { error?: unknown }).error;
      return { ok: false, error: typeof reason === 'string' && reason ? reason : undefined };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'transport_error' };
  }
}
