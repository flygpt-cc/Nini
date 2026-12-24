/**
 * 媒体（图片 / 音频 / 视频 / 分镜）在 Web 端的语义层 —— 无 React、无 DOM。
 *
 * 两层能力位决定一切（`GET /api/info.capabilities`）：
 *
 *   `files.raw`       daemon 能在 `GET /api/files/raw` 吐字节；只有它才允许挂
 *                     `<img>` / `<audio>` / `<video>`。缺席时卡片列文件名 + 大小
 *                     + 原因，老 daemon 体面降级，而不是一个死播放器。
 *   `media.generate`  daemon 接了生成器；只有它才有「生成」入口。缺席时那句话是
 *                     「未配置生成器」，不是灰按钮、更不是转圈。
 *
 * 另一条硬规则：**拖动只认 `Accept-Ranges: bytes`**。`none`、缺头、探测失败都
 * 不是「可拖」——宁可画一条读进度、写「该服务不支持拖动」，也不画一条假的可拖
 * 进度条。
 *
 * 纯函数（`media.test.mjs` 直接用工作区 tsc 编译），DOM 结构由
 * `media-render.test.mjs` 覆盖，真实像素由 `scripts/capture-media.mjs` 截图。
 */

import { t } from './i18n';

/** `/api/info.capabilities` 里让 `GET /api/files/raw` 有意义的位。 */
export const FILES_RAW_CAPABILITY = 'files.raw';

/** `/api/info.capabilities` 里让「生成」入口有意义的位。 */
export const MEDIA_GENERATE_CAPABILITY = 'media.generate';

/** 生成请求的路由（只有能力位在时才会被调用）。 */
export const MEDIA_GENERATE_PATH = '/api/media/generate';

/** 一切媒体字节都走这一条路由。 */
export const RAW_PATH = '/api/files/raw';

/** ±15 秒。 */
export const SEEK_STEP_SECONDS = 15;

/** 倍速循环的四档。 */
export const PLAYBACK_SPEEDS = [0.5, 1, 1.5, 2] as const;

/** 视口窗口两侧各预取几格（分镜）。 */
export const PANEL_PRELOAD = 1;

/** Web 端能画的四种形态；其它 `kind`（music / segment …）都不预览。 */
export const MEDIA_KINDS = ['image', 'storyboard', 'audio', 'video'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export interface MediaCapabilities {
  /** `files.raw` 在：可以挂预览与播放器。 */
  canPreview: boolean;
  /** `media.generate` 在：可以有「生成」入口。 */
  canGenerate: boolean;
}

/** 精确匹配 —— `files.raw.v2` 是另一个位，不是这一位的升级。 */
export function hasMediaCapability(
  capabilities: readonly string[] | null | undefined,
  bit: string,
): boolean {
  return Array.isArray(capabilities) ? capabilities.includes(bit) : false;
}

export function mediaCaps(capabilities: readonly string[] | null | undefined): MediaCapabilities {
  return {
    canPreview: hasMediaCapability(capabilities, FILES_RAW_CAPABILITY),
    canGenerate: hasMediaCapability(capabilities, MEDIA_GENERATE_CAPABILITY),
  };
}

/* ------------------------------------------------------------------ artifact */

/** 一格分镜。`path` 是工作区相对路径，永远不是绝对路径。 */
export interface MediaPanel {
  id: string;
  path: string;
  /** 这一格的台词 / 说明，用作 `alt` 的后半句。 */
  caption?: string;
  width?: number;
  height?: number;
}

/** 一次媒体产物的描述。字节永远在 `path`，这里不携带 base64。 */
export interface MediaArtifact {
  id: string;
  kind: MediaKind;
  title: string;
  /** 工作区相对路径；字节由 `files.raw` 提供。 */
  path: string;
  mime: string;
  /** 字节数，降级那一行要显示它。 */
  size: number;
  width?: number;
  height?: number;
  /** 音视频长度（毫秒）；播放器以容器的真实时长为准。 */
  durationMs?: number;
  /** 视频封面（工作区相对路径）。 */
  poster?: string;
  /** 明确的替代文本；缺省时用 `title`。 */
  alt?: string;
  /** 分镜的格，按阅读顺序。 */
  panels?: MediaPanel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function isKind(value: unknown): value is MediaKind {
  return typeof value === 'string' && (MEDIA_KINDS as readonly string[]).includes(value);
}

function parsePanel(value: unknown, index: number): MediaPanel | null {
  if (!isRecord(value)) return null;
  const panelPath = text(value.path);
  if (!panelPath) return null;
  // 没写 `id` 的产物也要有稳定 id（`panel-01.png` → `panel-01`），否则重绘时
  // 每一格都会认成新的一格。
  const fallbackId =
    panelPath
      .split('/')
      .pop()
      ?.replace(/\.[^.]+$/, '') || `panel-${index + 1}`;
  const panel: MediaPanel = { id: text(value.id) || fallbackId, path: panelPath };
  const caption = text(value.caption);
  if (caption) panel.caption = caption;
  const width = positiveInt(value.width);
  const height = positiveInt(value.height);
  if (width) panel.width = width;
  if (height) panel.height = height;
  return panel;
}

/**
 * 总解析器：坏行回 `null`，永不抛。可选字段只在线上真的发了才拷贝（与客户端
 * 其它解析器同一条规矩）。
 */
export function parseMediaArtifact(value: unknown): MediaArtifact | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  const artifactPath = text(value.path);
  const size = value.size;
  if (!isKind(kind) || !artifactPath) return null;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return null;

  const artifact: MediaArtifact = {
    id: text(value.id) || artifactPath,
    kind,
    title: text(value.title) || artifactPath.split('/').pop() || artifactPath,
    path: artifactPath,
    mime: text(value.mime) || 'application/octet-stream',
    size: Math.round(size),
  };
  const width = positiveInt(value.width);
  const height = positiveInt(value.height);
  const durationMs = positiveInt(value.duration_ms ?? value.durationMs);
  const poster = text(value.poster);
  const alt = text(value.alt);
  if (width) artifact.width = width;
  if (height) artifact.height = height;
  if (durationMs) artifact.durationMs = durationMs;
  if (poster) artifact.poster = poster;
  if (alt) artifact.alt = alt;
  if (Array.isArray(value.panels)) {
    const parsed = value.panels
      .map((panel, index) => parsePanel(panel, index))
      .filter((panel): panel is MediaPanel => panel !== null);
    if (parsed.length > 0) artifact.panels = parsed;
  }
  return artifact;
}

/** 解析器要看的最小 part 形状（`file` part）。 */
export interface MediaPartLike {
  type?: string;
  path?: string;
  state?: object | null;
}

/**
 * `file` part 里带的产物描述。描述可以在 `state.media`（文档里的槽位），也可以
 * 就是 `state` 本身（另一种写法）；普通图片附件（只有 mime/id）不会被误认成
 * 产物 —— `parseMediaArtifact` 要求 `kind` + `path` + `size`。
 */
export function mediaArtifactOf(part: MediaPartLike | null | undefined): MediaArtifact | null {
  if (!part || part.type !== 'file') return null;
  const state = part.state ?? null;
  if (!isRecord(state)) return null;
  const candidate = 'media' in state ? state.media : state;
  return parseMediaArtifact(candidate);
}

export function isMediaPart(part: MediaPartLike | null | undefined): boolean {
  return mediaArtifactOf(part) !== null;
}

/* ------------------------------------------------------------------ raw url */

/**
 * 安全的工作区相对路径，或 `null`。
 *
 * 拒绝：绝对路径、Windows 盘符、`..`、空段、URL（`data:` / `file:` / `http:`）
 * 与控制字符。校验发生在 URL 存在之前，坏路径根本进不了查询串。
 */
export function safeMediaPath(value: string): string | null {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null; // data:, file:, http:
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  return segments.join('/');
}

/**
 * 媒体字节的 URL 由 `mediaToken.mediaUrl()` 生成：`path` + 短命的 `mt=`。
 *
 * 这里**不再**有 `?token=<daemon bearer>` 的构造函数（T811）：那等于把整机凭证
 * 写进 DOM 属性、缓存键、地址栏与访问日志。`§41.8` 的媒体令牌只在一处拼。
 */

/* ------------------------------------------------------------------ range */

/**
 * `Accept-Ranges` → 可拖？只有 `bytes` 这个 token 算数；`none`、缺头、垃圾值
 * 都让进度条保持不可拖。
 */
export function rangeSupportedFrom(header: string | null | undefined): boolean {
  if (typeof header !== 'string') return false;
  return header
    .toLowerCase()
    .split(',')
    .map((part) => part.trim())
    .includes('bytes');
}

/** 探测的三态：**未知**不是「不支持」，更不是「可拖」。 */
export type MediaRangeSupport = 'unknown' | 'supported' | 'unsupported';

/** 一次探测（`HEAD`）的结论。`status = 0` 说明请求本身就没完成。 */
export function rangeSupportOf(
  status: number,
  acceptRanges: string | null | undefined,
): MediaRangeSupport {
  if (!Number.isFinite(status) || status <= 0) return 'unknown';
  return rangeSupportedFrom(acceptRanges) ? 'supported' : 'unsupported';
}

/** 拖动只在「有时长 + 服务支持 Range + 已经能播」时开放。 */
export function canSeek(input: {
  duration: number;
  range: MediaRangeSupport;
  ready?: boolean;
}): boolean {
  if (input.range !== 'supported') return false;
  if (!(input.duration > 0)) return false;
  return input.ready !== false;
}

/* ------------------------------------------------------------- player math */

/** `target` 夹进 `[0, duration]`；坏时长收成 0。 */
export function clampSeek(target: number, duration: number): number {
  const end = Number.isFinite(duration) && duration > 0 ? duration : 0;
  if (!Number.isFinite(target)) return 0;
  if (target <= 0) return 0;
  return target >= end ? end : target;
}

/** `position ± 15s`，两端都夹住。 */
export function seekBy(position: number, delta: number, duration: number): number {
  const from = Number.isFinite(position) ? position : 0;
  const step = Number.isFinite(delta) ? delta : 0;
  return clampSeek(from + step, duration);
}

/** 倍速循环的下一档；不认识的当前值回到 1。 */
export function nextSpeed(speed: number): number {
  const index = (PLAYBACK_SPEEDS as readonly number[]).indexOf(speed);
  if (index === -1) return 1;
  return PLAYBACK_SPEEDS[(index + 1) % PLAYBACK_SPEEDS.length];
}

/** `m:ss`（分钟不封顶：一小时的播客读作 `60:00`）。 */
export function formatClock(seconds: number): string {
  const value = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const minutes = Math.floor(value / 60);
  return `${minutes}:${String(value % 60).padStart(2, '0')}`;
}

/** 三种可读的失败（外加 `unknown`），UI 不能对三种都说一句「失败了」。 */
export type MediaErrorKind = 'not_found' | 'range_unsupported' | 'decode' | 'unknown';

/**
 * 失败归类。顺序有意义：明确的 HTTP 状态优先于缺失的 `Accept-Ranges`，后者又
 * 优先于看起来像解码错误的消息。
 */
export function classifyMediaError(input: {
  status?: number;
  range?: MediaRangeSupport;
  message?: string | null;
}): MediaErrorKind {
  const status = typeof input.status === 'number' ? input.status : 0;
  if (status === 404 || status === 410) return 'not_found';
  if (status === 416) return 'range_unsupported';
  if (input.range === 'unsupported') return 'range_unsupported';
  const message = (input.message ?? '').toLowerCase();
  if (/decode|unsupported|invalid|corrupt|format/.test(message)) return 'decode';
  return 'unknown';
}

export function mediaErrorKey(kind: MediaErrorKind): string {
  if (kind === 'not_found') return 'media.error.notFound';
  if (kind === 'range_unsupported') return 'media.error.range';
  if (kind === 'decode') return 'media.error.decode';
  return 'media.error.unknown';
}

/* ------------------------------------------------------------- degradation */

/** 预览为什么不能挂。`null` = 可以。 */
export type PreviewBlockReason = 'service' | 'missing_path' | 'unsupported_kind' | 'no_route';

export function previewBlockReason(
  caps: MediaCapabilities,
  artifact: Pick<MediaArtifact, 'kind' | 'path'>,
  hasRoute = true,
): PreviewBlockReason | null {
  if (!isKind(artifact.kind)) return 'unsupported_kind';
  // 「没有路径」和「路径不可用（绝对路径 / 穿越 / URL）」是同一件事：都不能拼
  // 进 `files.raw` 的查询串，也都不该画成坏图。
  if (safeMediaPath(artifact.path) === null) return 'missing_path';
  if (!caps.canPreview) return 'service';
  if (!hasRoute) return 'no_route';
  return null;
}

export function previewBlockCopyKey(reason: PreviewBlockReason): string {
  if (reason === 'missing_path') return 'media.preview.missingPath';
  if (reason === 'unsupported_kind') return 'media.preview.unsupportedKind';
  if (reason === 'no_route') return 'media.preview.noRoute';
  return 'media.preview.unsupported';
}

/* ------------------------------------------------- file-tree media preview */

/**
 * 文件树里点开一张图片 / 一段视频时走媒体预览（用户要求 2026-12-24：
 * 「支持图片和视频预览」）。按扩展名认，绝不按内容嗅探 —— 认不出来的仍走
 * 文本预览（读不出来时显示失败原因），不把任意文件塞进 `<img>`。
 *
 * SVG 不在表里：与上传规则一致，只认栅格格式；`mov` / `m4v` 在浏览器里
 * 多半解不了，但解不了时 `MediaVideo` 会显示解码失败 + 重试，好过二进制乱码。
 */
export type PreviewMediaKind = 'image' | 'video';

const PREVIEW_MEDIA_MIME: Record<string, { kind: PreviewMediaKind; mime: string }> = {
  png: { kind: 'image', mime: 'image/png' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  webp: { kind: 'image', mime: 'image/webp' },
  gif: { kind: 'image', mime: 'image/gif' },
  avif: { kind: 'image', mime: 'image/avif' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  m4v: { kind: 'video', mime: 'video/mp4' },
  webm: { kind: 'video', mime: 'video/webm' },
  mov: { kind: 'video', mime: 'video/quicktime' },
};

/** 扩展名 → `image` / `video`；不是媒体则 `null`。 */
export function previewMediaKind(path: string): PreviewMediaKind | null {
  const entry = previewMediaEntry(path);
  return entry ? entry.kind : null;
}

function previewMediaEntry(path: string): { kind: PreviewMediaKind; mime: string } | null {
  const name = (path ?? '').split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(PREVIEW_MEDIA_MIME, extension)
    ? PREVIEW_MEDIA_MIME[extension]
    : null;
}

/**
 * 给 `MediaArtifact` 渲染器用的一格产物。`size` 来自文件树（不知道就 0，
 * 从不算字节、不读文件）；`path` 原样带过去，安全校验在 `previewBlockReason`
 * 与 `mediaUrl` 里做。
 */
export function previewMediaArtifact(path: string, size = 0): MediaArtifact | null {
  const entry = previewMediaEntry(path);
  if (!entry) return null;
  const name = path.split('/').pop() ?? path;
  return {
    id: path,
    kind: entry.kind,
    title: name,
    path,
    mime: entry.mime,
    size: Number.isFinite(size) && size > 0 ? Math.round(size) : 0,
  };
}

/** 「生成」为什么不能给。`null` = 可以。 */
export function generateBlockReason(caps: MediaCapabilities): 'generator' | null {
  return caps.canGenerate ? null : 'generator';
}

/** `1.2 MB` / `812 KB` —— 降级那一行的大小。 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** 分镜格的 `alt`：格号 + 台词（有台词时）。 */
export function panelAlt(panel: Pick<MediaPanel, 'caption'>, index: number): string {
  const caption = text(panel.caption);
  return caption
    ? t('media.panel.alt', { index: index + 1, caption })
    : t('media.panel.altPlain', { index: index + 1 });
}

/** 单张图的 `alt`：显式的 alt 优先，其次标题。 */
export function mediaAlt(artifact: Pick<MediaArtifact, 'kind' | 'title' | 'alt'>): string {
  return text(artifact.alt) || text(artifact.title) || artifact.kind;
}

/* --------------------------------------------------------------- storyboard */

export type PanelPhase = 'idle' | 'loading' | 'loaded' | 'error';

export interface PanelView {
  phase: PanelPhase;
  /** 失败次数：看得见的重试才有意义，自动循环重试不做。 */
  attempts: number;
}

export type PanelsState = PanelView[];

export type PanelAction =
  | { type: 'load'; index: number }
  | { type: 'loaded'; index: number }
  | { type: 'failed'; index: number }
  | { type: 'retry'; index: number }
  /** 产物描述后到（`panels` 在首次渲染之后才补齐）：把状态数组对齐到新长度。 */
  | { type: 'sync'; count: number };

export function initialPanels(count: number): PanelsState {
  const total = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  return Array.from({ length: total }, () => ({ phase: 'idle' as const, attempts: 0 }));
}

function replaceAt(state: PanelsState, index: number, panel: PanelView): PanelsState {
  if (!Number.isInteger(index) || index < 0 || index >= state.length) return state;
  const next = state.slice();
  next[index] = panel;
  return next;
}

export function panelsReducer(state: PanelsState, action: PanelAction): PanelsState {
  if (action.type === 'sync') return syncPanels(state, action.count);
  const current = state[action.index];
  if (!current) return state;
  switch (action.type) {
    case 'load':
      // 已加载 / 正在加载的格再要一次是 no-op（观察器会重复回调）。
      if (current.phase === 'loaded' || current.phase === 'loading') return state;
      if (current.phase === 'error') return state;
      return replaceAt(state, action.index, { ...current, phase: 'loading' });
    case 'loaded':
      return replaceAt(state, action.index, { phase: 'loaded', attempts: current.attempts });
    case 'failed':
      return replaceAt(state, action.index, {
        phase: 'error',
        attempts: current.attempts + 1,
      });
    case 'retry':
      if (current.phase !== 'error') return state;
      return replaceAt(state, action.index, {
        phase: 'loading',
        attempts: current.attempts + 1,
      });
    default:
      return state;
  }
}

/**
 * 让状态数组的长度跟 `panels` 一致（多出来的补 idle，少的截掉）。
 *
 * 产物描述一般整块到达，但流式写入方可能先给 2 格、再补到 4 格；`useReducer`
 * 的初始值只在挂载时算一次，后面补进来的格子没有状态就不会被观察器请求 ——
 * 所以长度变化时必须显式对齐。
 */
export function syncPanels(state: PanelsState, count: number): PanelsState {
  const total = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (total === state.length) return state;
  if (total < state.length) return state.slice(0, total);
  const next = state.slice();
  while (next.length < total) next.push({ phase: 'idle', attempts: 0 });
  return next;
}

/**
 * 视口该请求哪几格：可见索引左右各扩 `preload`，只留 `idle` 的。
 *
 * 已经 `error` 的格被排除 —— 坏 URL 不能靠滚动无限重试，只有用户点「重试」
 * 才会再发一次。
 */
export function panelLoadPlan(
  state: PanelsState,
  visible: readonly number[],
  preload = PANEL_PRELOAD,
): number[] {
  if (state.length === 0 || visible.length === 0) return [];
  const pad = Number.isFinite(preload) && preload > 0 ? Math.floor(preload) : 0;
  const wanted = new Set<number>();
  for (const index of visible) {
    if (!Number.isInteger(index) || index < 0 || index >= state.length) continue;
    for (let offset = -pad; offset <= pad; offset += 1) {
      const target = index + offset;
      if (target >= 0 && target < state.length) wanted.add(target);
    }
  }
  return [...wanted].sort((a, b) => a - b).filter((index) => state[index].phase === 'idle');
}
