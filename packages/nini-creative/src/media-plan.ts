/**
 * Pure planning for the five media forms: parse the agent-authored sources
 * (`storyboard.json` / `script.json`), turn them into one `MediaSlot` per job,
 * and derive the idempotency key. No I/O, no clock, no transport in here.
 */
import { CreativeError } from './errors';
import {
  ASSET_DIR,
  DEFAULT_PANEL_MS,
  MEDIA_FORMS,
  type MediaForm,
  type MediaGenerator,
  type MediaSlot,
  type MediaWorkContext,
} from './media-types';
import type { WorkForm } from './types';

/**
 * Required output extension per slot. The generator must match it — a backend
 * that only writes `.webp` cannot fill a `.png` slot, and that is an error worth
 * surfacing instead of a silent rename.
 */
export const COVER_EXT = '.png';
export const PANEL_EXT = '.png';
export const SEGMENT_EXT = '.m4a';
export const EPISODE_EXT = '.m4a';
export const VIDEO_EXT = '.mp4';

/** One panel of `storyboard.json`. */
export interface StoryboardPanel {
  index: number;
  prompt: string;
  caption: string | null;
  duration_ms: number;
}

/** One segment of `script.json`. */
export interface ScriptSegment {
  index: number;
  speaker: string;
  tone: string;
  text: string;
  duration_ms: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function pad2(index: number): string {
  return String(index).padStart(2, '0');
}

export function assetFile(name: string): string {
  return `${ASSET_DIR}/${name}`;
}

export function assertMediaForm(value: string): MediaForm {
  const form = (MEDIA_FORMS as readonly string[]).includes(value) ? (value as MediaForm) : null;
  if (form === null) {
    throw new CreativeError(
      'invalid_field',
      `unknown media form "${value}" (expected one of ${MEDIA_FORMS.join(', ')})`,
    );
  }
  return form;
}

// ── idempotency ─────────────────────────────────────────────────────────────

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1a(text: string, offset: number): number {
  let hash = offset >>> 0;
  for (let position = 0; position < text.length; position += 1) {
    hash ^= text.charCodeAt(position);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/**
 * `hash(prompt + seed)`, 16 hex chars. Deliberately local and dependency-free:
 * the client and the daemon must agree on the key without a shared crypto lib.
 */
export function hashJob(input: { prompt: string; seed: number }): string {
  const payload = `${input.seed}\u0000${input.prompt}`;
  const head = fnv1a(payload, FNV_OFFSET).toString(16).padStart(8, '0');
  const tail = fnv1a(payload, (FNV_OFFSET ^ 0x5bf03635) >>> 0)
    .toString(16)
    .padStart(8, '0');
  return `${head}${tail}`;
}

export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

// ── source parsing ──────────────────────────────────────────────────────────

function listField(input: unknown, field: string, path: string): unknown[] {
  if (Array.isArray(input)) return input;
  if (isRecord(input)) {
    const value = input[field];
    if (Array.isArray(value)) return value;
    throw new CreativeError(
      'media_plan_invalid',
      `${path}: expected { ${field}: [...] } (got ${value === undefined ? 'nothing' : typeof value})`,
      { path },
    );
  }
  throw new CreativeError('media_plan_invalid', `${path}: expected an object or an array`, {
    path,
  });
}

function requireText(value: unknown, label: string, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CreativeError('media_plan_invalid', `${path}: ${label} must be a non-empty string`, {
      path,
    });
  }
  return value;
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function ordinal(value: unknown, position: number): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value;
  return position + 1;
}

function durationMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  return fallback;
}

/**
 * `storyboard.json` — `{ panels: [{ index?, prompt, caption?, duration_ms? }] }`.
 * A bare array is accepted too, so an agent that writes only the list still works.
 */
export function parseStoryboard(input: unknown, path = 'storyboard.json'): StoryboardPanel[] {
  const raw = listField(input, 'panels', path);
  const seen = new Set<number>();
  return raw.map((entry, position) => {
    if (!isRecord(entry)) {
      throw new CreativeError(
        'media_plan_invalid',
        `${path}: panels[${position}] must be an object`,
        {
          path,
        },
      );
    }
    const index = ordinal(entry.index, position);
    if (seen.has(index)) {
      throw new CreativeError(
        'media_plan_invalid',
        `${path}: panel index ${index} appears more than once`,
        { path, details: { index } },
      );
    }
    seen.add(index);
    return {
      index,
      prompt: requireText(entry.prompt, `panels[${position}].prompt`, path),
      caption: optionalText(entry.caption),
      duration_ms: durationMs(entry.duration_ms, DEFAULT_PANEL_MS),
    };
  });
}

/**
 * `script.json` — `{ segments: [{ index?, speaker, tone?, text, duration_ms? }] }`.
 * `lines` is accepted as an alias for `segments`.
 */
export function parseScript(input: unknown, path = 'script.json'): ScriptSegment[] {
  const raw =
    isRecord(input) && Array.isArray(input.lines) && !Array.isArray(input.segments)
      ? input.lines
      : listField(input, 'segments', path);
  const seen = new Set<number>();
  return raw.map((entry, position) => {
    if (!isRecord(entry)) {
      throw new CreativeError(
        'media_plan_invalid',
        `${path}: segments[${position}] must be an object`,
        { path },
      );
    }
    const index = ordinal(entry.index, position);
    if (seen.has(index)) {
      throw new CreativeError(
        'media_plan_invalid',
        `${path}: segment index ${index} appears more than once`,
        { path, details: { index } },
      );
    }
    seen.add(index);
    const text = requireText(entry.text, `segments[${position}].text`, path);
    return {
      index,
      speaker: optionalText(entry.speaker) ?? '旁白',
      tone: optionalText(entry.tone) ?? '自然',
      text,
      // Rough read-aloud length: ~4.5 CJK chars per second.
      duration_ms: durationMs(
        entry.duration_ms,
        Math.max(1000, Math.round((text.length / 4.5) * 1000)),
      ),
    };
  });
}

export interface SubtitleCue {
  caption: string | null;
  duration_ms: number;
}

/**
 * SRT from panel captions. A panel without a caption produces no cue — inventing
 * one from the image prompt would put a paragraph of art direction on screen.
 * Durations stay cumulative so cue timing matches the video timeline.
 */
export function buildSubtitle(panels: SubtitleCue[]): string {
  const cues: string[] = [];
  let cursor = 0;
  for (const panel of panels) {
    const start = cursor;
    cursor += panel.duration_ms;
    const text = (panel.caption ?? '').replace(/\s+/g, ' ').trim();
    if (text.length === 0) continue;
    cues.push(`${cues.length + 1}\n${srtTime(start)} --> ${srtTime(cursor)}\n${text}\n`);
  }
  return cues.join('\n');
}

export function srtTime(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${String(millis).padStart(3, '0')}`;
}

// ── slot builders ───────────────────────────────────────────────────────────

function seconds(ms: number): number {
  return Math.round((ms / 1000) * 10) / 10;
}

export function coverSlot(
  context: MediaWorkContext,
  generator: MediaGenerator,
  seed: number,
): MediaSlot {
  const theme = context.outline.find((beat) => beat.trim().length > 0) ?? context.title;
  return {
    form: 'cover',
    artifact: 'cover',
    index: null,
    out: assetFile(`cover${COVER_EXT}`),
    ext: COVER_EXT,
    jobKind: 'image',
    generator,
    requires: [],
    inputs: [],
    params: { size: '1024x1536', seed },
    prompt: [
      `为《${context.title}》生成封面（形态：${context.form}）。`,
      `主题：${theme}。`,
      '画面里不要出现文字；主体居中，四周留白，适合方形缩略图裁切。',
    ].join(''),
  };
}

export function storyboardSlots(
  panels: StoryboardPanel[],
  generator: MediaGenerator,
  seed: number,
): MediaSlot[] {
  return panels.map((panel) => ({
    form: 'storyboard',
    artifact: 'panel',
    index: panel.index,
    out: assetFile(`panel-${pad2(panel.index)}${PANEL_EXT}`),
    ext: PANEL_EXT,
    jobKind: 'image',
    generator,
    requires: [],
    inputs: [],
    params: { size: '1024x1024', seed: seed + panel.index },
    duration_ms: panel.duration_ms,
    caption: panel.caption,
    prompt: [
      `分镜第 ${panel.index} 格：${panel.prompt}`,
      ...(panel.caption ? [`画面内对白/旁白：「${panel.caption}」`] : []),
      '黑白线稿优先，镜头清晰，不要拼图。',
    ].join('\n'),
  }));
}

export function podcastSlots(
  segments: ScriptSegment[],
  audio: MediaGenerator,
  concat: MediaGenerator | null,
  seed: number,
): MediaSlot[] {
  const slots: MediaSlot[] = segments.map((segment) => ({
    form: 'podcast',
    artifact: 'segment',
    index: segment.index,
    out: assetFile(`seg-${pad2(segment.index)}${SEGMENT_EXT}`),
    ext: SEGMENT_EXT,
    jobKind: 'audio',
    generator: audio,
    requires: [],
    inputs: [],
    params: { duration: seconds(segment.duration_ms), seed: seed + segment.index },
    duration_ms: segment.duration_ms,
    prompt: [
      `[${segment.speaker} · ${segment.tone}]`,
      segment.text,
      '只读这一段，不要加背景音乐，结尾不要留长静音。',
    ].join('\n'),
  }));
  if (concat === null) return slots;

  const built = slots.map((slot) => slot.out);
  slots.push({
    form: 'podcast',
    artifact: 'episode',
    index: null,
    out: assetFile(`episode${EPISODE_EXT}`),
    ext: EPISODE_EXT,
    jobKind: 'concat',
    generator: concat,
    requires: built,
    inputs: built,
    params: { seed },
    prompt: [
      `把 ${built.length} 段按顺序拼成整集，段间静音不超过 200ms，保留每段原始音量。`,
      ...built.map((path, position) => `${position + 1}. ${path}`),
    ].join('\n'),
  });
  return slots;
}

export function videoSlot(
  panels: ReadonlyArray<{ index: number; duration_ms: number }>,
  generator: MediaGenerator,
  options: { seed: number; subtitle: string | null },
): MediaSlot {
  const total = panels.reduce((sum, panel) => sum + panel.duration_ms, 0);
  const inputs = panels.map((panel) => assetFile(`panel-${pad2(panel.index)}${PANEL_EXT}`));
  return {
    form: 'video',
    artifact: 'video',
    index: null,
    out: assetFile(`episode${VIDEO_EXT}`),
    ext: VIDEO_EXT,
    jobKind: 'video',
    generator,
    requires: inputs,
    inputs,
    params: { duration: seconds(total), seed: options.seed },
    duration_ms: total,
    prompt: [
      `按 ${panels.length} 格分镜合成 ${seconds(total)} 秒视频，每格按标注时长停留，切换用硬切。`,
      ...panels.map(
        (panel, position) =>
          `${position + 1}. ${inputs[position]} —— ${seconds(panel.duration_ms)}s`,
      ),
      ...(options.subtitle === null ? [] : [`字幕烧入：${options.subtitle}`]),
    ].join('\n'),
  };
}

export function musicSlot(
  context: MediaWorkContext,
  generator: MediaGenerator,
  options: { seed: number; durationMs: number },
): MediaSlot {
  return {
    form: 'music',
    artifact: 'bgm',
    index: null,
    out: assetFile(`bgm${generator.output_ext}`),
    ext: generator.output_ext,
    jobKind: 'music',
    generator,
    requires: [],
    inputs: [],
    params: { duration: seconds(options.durationMs), seed: options.seed },
    prompt: `为《${context.title}》生成 ${seconds(options.durationMs)} 秒纯音乐垫乐：无歌词、无人声，情绪克制，结尾自然收。`,
  };
}

export function formArtifactKind(form: MediaForm): MediaSlot['artifact'] {
  switch (form) {
    case 'cover':
      return 'cover';
    case 'storyboard':
      return 'panel';
    case 'podcast':
      return 'episode';
    case 'video':
      return 'video';
    case 'music':
      return 'bgm';
  }
}

export function workForm(value: unknown, fallback: WorkForm = 'novel'): WorkForm {
  return value === 'novel' ||
    value === 'storyboard' ||
    value === 'podcast-script' ||
    value === 'template-pack'
    ? value
    : fallback;
}
