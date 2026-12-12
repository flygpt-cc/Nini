/**
 * Media on the phone — which parts may render, and what an artifact is.
 *
 * Two capability bits decide everything here, and both come from
 * `GET /api/info.capabilities`:
 *
 *   `files.raw`       the daemon can serve bytes at `GET /api/files/raw`; only
 *                     then may a player or an `<Image>` be mounted. Without it
 *                     the surface lists the artifacts and the reason, so an
 *                     older daemon degrades honestly instead of showing a dead
 *                     player (or a spinner that never resolves).
 *   `media.generate`  the daemon has a generator wired; only then does a
 *                     「生成」 entry exist. Without it the button is replaced by
 *                     「未配置生成器」 — never a fake progress state.
 *
 * An artifact is a plain description of one output. The bytes always live at
 * `artifact.path` inside the service workspace and are fetched through
 * `files.raw` (see `media/url.ts`); nothing here carries base64.
 *
 * Dependency-free (no React, no react-native, no SDK import) so
 * `apps/mobile/scripts/media.test.mjs` compiles it with the workspace `tsc` and
 * imports it directly — the same module the screen and the players use.
 */

/** `/api/info.capabilities` bit that makes `GET /api/files/raw` meaningful. */
export const FILES_RAW_CAPABILITY = 'files.raw';

/** `/api/info.capabilities` bit that makes a 「生成」 entry meaningful. */
export const MEDIA_GENERATE_CAPABILITY = 'media.generate';

/** The route a generate request posts to (only meaningful with the bit above). */
export const MEDIA_GENERATE_PATH = '/api/media/generate';

/** Kinds the phone can paint today. Anything else lists as unsupported. */
export const MEDIA_KINDS = ['image', 'storyboard', 'audio', 'video'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export interface MediaCapabilities {
  /** `files.raw` is advertised: previews and players may render. */
  canPreview: boolean;
  /** `media.generate` is advertised: the generate entry may exist. */
  canGenerate: boolean;
}

/** Exact bit match — `files.raw.v2` is a different bit, not an upgrade of this one. */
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

/* ------------------------------------------------------------------ artifacts */

/** One storyboard cell. `path` is workspace-relative, never absolute. */
export interface MediaPanel {
  id: string;
  path: string;
  width?: number;
  height?: number;
}

/** One output of a media turn, as the wire and the screen carry it. */
export interface MediaArtifact {
  id: string;
  kind: MediaKind;
  title: string;
  /** Workspace-relative path; the bytes are served by `files.raw`. */
  path: string;
  mime: string;
  /** Byte size, used by the "no preview" degradation line. */
  size: number;
  width?: number;
  height?: number;
  /** Audio / video length in milliseconds. */
  durationMs?: number;
  /** Storyboard cells, in reading order. */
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
  // A writer that omits `id` still gets a stable one derived from the file
  // name (`media/p2.png` → `p2`), so the cell keeps its identity across renders.
  const fallbackId =
    panelPath
      .split('/')
      .pop()
      ?.replace(/\.[^.]+$/, '') || `panel-${index + 1}`;
  const panel: MediaPanel = {
    id: text(value.id) || fallbackId,
    path: panelPath,
  };
  const width = positiveInt(value.width);
  const height = positiveInt(value.height);
  if (width) panel.width = width;
  if (height) panel.height = height;
  return panel;
}

/**
 * Total parser: a malformed row becomes `null`, never a throw. Optional fields
 * are only copied when the wire actually sent them (the same rule as the rest
 * of the client's parsers).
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
  if (width) artifact.width = width;
  if (height) artifact.height = height;
  if (durationMs) artifact.durationMs = durationMs;
  if (Array.isArray(value.panels)) {
    const parsed = value.panels
      .map((panel, index) => parsePanel(panel, index))
      .filter((panel): panel is MediaPanel => panel !== null);
    if (parsed.length > 0) artifact.panels = parsed;
  }
  return artifact;
}

/** Just the fields the extractor needs from a message part. */
export interface MediaPartLike {
  id?: string;
  type?: string;
  state?: Record<string, unknown> | null;
}

export interface MediaMessageLike {
  parts?: readonly MediaPartLike[] | null;
}

/**
 * Artifacts carried by `file` parts. The descriptor may sit under `state.media`
 * (the documented slot) or be the `state` itself (a direct writer). Duplicates
 * are dropped by id, first occurrence wins, order is transcript order.
 */
export function mediaArtifactsFromMessages(messages: readonly MediaMessageLike[]): MediaArtifact[] {
  const seen = new Set<string>();
  const out: MediaArtifact[] = [];
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type !== 'file') continue;
      const state = part.state ?? null;
      const candidate = isRecord(state) && 'media' in state ? state.media : state;
      const artifact = parseMediaArtifact(candidate);
      if (!artifact || seen.has(artifact.id)) continue;
      seen.add(artifact.id);
      out.push(artifact);
    }
  }
  return out;
}

/* --------------------------------------------------------------- degradation */

/** Why a preview must not render. `null` = it may. */
export type PreviewBlockReason = 'service' | 'missing_path' | 'unsupported_kind';

export function previewBlockReason(
  capabilities: MediaCapabilities,
  artifact: Pick<MediaArtifact, 'kind' | 'path'>,
): PreviewBlockReason | null {
  if (!isKind(artifact.kind)) return 'unsupported_kind';
  if (!text(artifact.path)) return 'missing_path';
  if (!capabilities.canPreview) return 'service';
  return null;
}

/** Why the generate entry must not be offered. `null` = it may. */
export function generateBlockReason(capabilities: MediaCapabilities): 'generator' | null {
  return capabilities.canGenerate ? null : 'generator';
}

/** Copy key for a block reason (both languages live in `i18n.ts`). */
export function previewBlockCopyKey(reason: PreviewBlockReason): string {
  if (reason === 'missing_path') return 'mobile.media.reason.missingPath';
  if (reason === 'unsupported_kind') return 'mobile.media.reason.unsupportedKind';
  return 'mobile.media.serviceUnsupported';
}

/** `1.2 MB` / `812 KB` — the size line on the no-preview degradation. */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
