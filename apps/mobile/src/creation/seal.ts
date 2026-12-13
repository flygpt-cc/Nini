/**
 * 导出 = 一个**真·整目录**的 zip（T821），而不是 T774 的「剪贴板全文 + 路径」。
 *
 * Everything in this file is pure: no clock, no filesystem, no SDK import. That
 * is what lets `scripts/creation.test.mjs` pin the five things that would be
 * expensive to discover on a phone:
 *
 *   1. **one safe segment**: the bundle directory is
 *      `Paths.cache/seal/<slug>-<YYYYMMDD>/`, so a slug that contains a slash or
 *      `..` would write outside it. `slugSegment` returns `null` instead;
 *   2. **the date is a filename, not a title**: `20261213`, padded, local time;
 *   3. **10 MiB is the ceiling per file** (§41.4 `413 file_too_large`): a bigger
 *      file is `skipped: too_large` — never silently dropped, never an exception;
 *   4. **`failed` is not a partial success**: a bundle with a failed download must
 *      not be produced, because a zip that is missing a chapter but opens fine is
 *      a lie the user forwards to a client;
 *   5. **degradation is explicit**: no `files.raw`, relay transport, or no share
 *      sheet each fall back to T774's copy + paths, with the reason shown.
 *
 * The wording rule from §8.1/T774 still holds: nothing here says 「已发布 /
 * 已上架 / 审核通过」 — there is no distribution channel to publish to — and the
 * share copy always carries the 「AI 生成内容」 label.
 */

import { safeMediaPath } from '../media/url';

/** `files.raw` refuses anything above 10 MiB (`413 file_too_large`, §41.4). */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Same ceiling `@nini/creative`'s `assertSlug` uses. */
export const MAX_SLUG_LENGTH = 96;

/* ------------------------------------------------------------------- paths */

/**
 * A slug that is safe as **one** path segment of the bundle directory.
 *
 * Deliberately stricter than "not empty": an empty segment, `.`, `..`, a slash in
 * either direction, a control character, or a leading/trailing space all return
 * `null`. Callers must degrade rather than guess a name — inventing `work-2`
 * would make two different works indistinguishable on the share sheet.
 */
export function slugSegment(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const slug = raw;
  if (slug.length === 0 || slug.length > MAX_SLUG_LENGTH) return null;
  if (slug.trim() !== slug) return null;
  if (slug === '.' || slug === '..') return null;
  if (/[/\\]/.test(slug)) return null;
  for (let i = 0; i < slug.length; i += 1) {
    const code = slug.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
    // Zero-width and bidi controls would make the folder name lie about itself.
    if (code >= 0x200b && code <= 0x200f) return null;
    if (code >= 0x202a && code <= 0x202e) return null;
  }
  return slug;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * `YYYYMMDD` in the **device's** local time.
 *
 * Local, not UTC: the user names the export after the day it happened for them.
 * `new Date('2026-12-13T23:30:00Z')` is 2026-12-14 in Shanghai and that is the
 * date on the file they carry away.
 */
export function exportStamp(at: Date): string {
  return `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}`;
}

/** `<slug>-<YYYYMMDD>` — the directory inside `Paths.cache/seal/`. */
export function bundleDirName(slug: string, at: Date): string {
  return `${slug}-${exportStamp(at)}`;
}

/** `<slug>-<YYYYMMDD>.zip` — the archive the share sheet offers. */
export function bundleZipName(slug: string, at: Date): string {
  return `${bundleDirName(slug, at)}.zip`;
}

/* -------------------------------------------------------------------- gate */

/** What pressing 「导出」 can actually do on this device right now. */
export type ExportMode = 'bundle' | 'copy';

export interface ExportGate {
  mode: ExportMode;
  /** The button is not pressable at all (only for an empty work). */
  disabled: boolean;
  /** Why it degraded (or why it is disabled); `null` when a full bundle is possible. */
  reasonKey: string | null;
}

/**
 * Which export this work gets.
 *
 * Order matters: an empty work is disabled before anything else (a zip of
 * nothing looks like a delivered file), then relay (no byte route: §15 rides JSON
 * over the WS bridge), then a missing `files.raw` bit, then a missing share sheet.
 */
export function exportGate(input: {
  /** Files the work directory holds (chapters + `work.json` / `assets/…`). */
  files: number;
  /** The slug is one safe path segment (`slugSegment(slug) !== null`). */
  safeName: boolean;
  /** `files.raw` is advertised **and** the connection can carry bytes. */
  canRaw: boolean;
  /** The REST channel is a relay (`NiniClient.kind === 'relay'`). */
  relay: boolean;
  /** `Sharing.isAvailableAsync()` answered `true`. */
  sharing: boolean;
}): ExportGate {
  if (!Number.isFinite(input.files) || input.files <= 0) {
    return { mode: 'copy', disabled: true, reasonKey: 'creation.export.reason.empty' };
  }
  if (!input.safeName) {
    // No invented folder name: a slug with `/` or `..` degrades to copy instead of
    // writing a bundle somewhere the user did not ask for.
    return { mode: 'copy', disabled: false, reasonKey: 'creation.export.reason.name' };
  }
  if (input.relay) {
    return { mode: 'copy', disabled: false, reasonKey: 'creation.export.reason.relay' };
  }
  if (!input.canRaw) {
    return { mode: 'copy', disabled: false, reasonKey: 'creation.export.reason.raw' };
  }
  if (!input.sharing) {
    return { mode: 'copy', disabled: false, reasonKey: 'creation.export.reason.sharing' };
  }
  return { mode: 'bundle', disabled: false, reasonKey: null };
}

/* -------------------------------------------------------------------- plan */

export type SealState = 'ok' | 'too_large' | 'failed';

/** One work-relative file, as the tree reported it. */
export interface SealFileInput {
  /** Work-relative path (`chapters/ch-01.md`). */
  path: string;
  /** Byte size from `GET /api/files/tree`; `undefined` when the row had none. */
  size?: number;
}

export interface SealPlanRow {
  path: string;
  /** Known size, or `null` when the tree did not report one (probe at download time). */
  size: number | null;
  state: SealState;
}

/**
 * Split the file list into "download it" and "too big for `files.raw`".
 *
 * `>` not `>=`: exactly 10 MiB is allowed by the contract ("刚好 10 MiB 允许").
 * A row without a size is planned as `ok` — the 413 is the authority then.
 */
export function planSeal(
  files: readonly SealFileInput[],
  limitBytes: number = MAX_FILE_BYTES,
): SealPlanRow[] {
  return files.map((file) => {
    const size =
      typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0
        ? Math.round(file.size)
        : null;
    return {
      path: file.path,
      size,
      state: size !== null && size > limitBytes ? 'too_large' : 'ok',
    };
  });
}

/**
 * Work-relative, deduplicated, and never absolute.
 *
 * `workRelativeFiles` already sorts and strips the `nini-works/<slug>/` prefix;
 * this is the second gate, because these strings become both a zip member name and
 * a filesystem path under the cache directory.
 */
export function bundleEntries(entries: readonly SealFileInput[]): SealFileInput[] {
  const seen = new Set<string>();
  const out: SealFileInput[] = [];
  for (const entry of entries) {
    const safe = safeMediaPath(entry.path);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    out.push(safe === entry.path ? entry : { ...entry, path: safe });
  }
  return out;
}

/* ------------------------------------------------------------------ report */

export interface SealReport {
  total: number;
  written: number;
  skipped: number;
  /** Work-relative paths that could not be downloaded. */
  failed: string[];
  /** Every file made it in: nothing skipped, nothing failed. */
  complete: boolean;
}

export function sealReport(rows: readonly { path: string; state: SealState }[]): SealReport {
  let written = 0;
  let skipped = 0;
  const failed: string[] = [];
  for (const row of rows) {
    if (row.state === 'ok') written += 1;
    else if (row.state === 'too_large') skipped += 1;
    else failed.push(row.path);
  }
  return {
    total: rows.length,
    written,
    skipped,
    failed,
    complete: failed.length === 0 && skipped === 0,
  };
}

/**
 * The one line the screen is allowed to draw after an export.
 *
 * `tone: 'failed'` is the only outcome when a download failed, and the copy key is
 * a failure key — the test asserts a failing report can never map to
 * `creation.export.done`, because "导出成功" over a half-empty zip is the exact
 * bug this task exists to prevent.
 */
export interface SealOutcome {
  tone: 'done' | 'partial' | 'failed';
  key: string;
}

export function sealOutcome(report: SealReport): SealOutcome {
  if (report.failed.length > 0) return { tone: 'failed', key: 'creation.export.failed' };
  if (report.written === 0) return { tone: 'partial', key: 'creation.export.partial' };
  if (report.skipped > 0) return { tone: 'partial', key: 'creation.export.partial' };
  return { tone: 'done', key: 'creation.export.done' };
}

/* --------------------------------------------------------------------- url */

/**
 * `GET /api/files/raw?path=…&root=…` for one work file — **no credential**.
 *
 * The daemon bearer used to ride along as `?token=`. That put a machine-wide
 * secret into a string the device does not own: URLs are what proxies log, what
 * the download error message quotes (`UnableToDownloadException("… status: 413")`)
 * and what shows up in a network panel. `expo-file-system` can attach request
 * headers on both platforms — `DownloadOptions.headers` becomes OkHttp
 * `addHeader` on Android and `URLRequest.addValue` on iOS — so the credential
 * now travels in `rawFileHeaders(token)` and this URL carries only what the
 * route needs to find the file.
 *
 * `root` is the work's workspace, exactly like the `files/tree` call that produced
 * the list: a work can live under a registered project, whose root is not the
 * daemon's default workspace, and omitting it would 404 on every file.
 *
 * `safeMediaPath` runs before the URL exists; an unsafe path throws here rather
 * than turning into a request.
 */
export function rawFileUrl(input: {
  baseUrl: string;
  /** Workspace-relative path, `nini-works/<slug>/<file>`. */
  path: string;
  /** Absolute workspace on the daemon (`server.hello.workspace`). */
  root: string;
}): string {
  const safe = safeMediaPath(input.path);
  if (!safe) throw new Error(`unsafe export path: ${input.path}`);
  const base = (input.baseUrl ?? '').replace(/\/+$/, '');
  const query = [`path=${encodeURIComponent(safe)}`, `root=${encodeURIComponent(input.root)}`].join(
    '&',
  );
  return `${base}/api/files/raw?${query}`;
}

/**
 * The header `files.raw` authenticates with: `Authorization: Bearer <token>`.
 *
 * One header for the whole bundle. Unlike `?mt=` (§41.8), which exists because a
 * media element cannot send a header, a bearer has no 300 s budget to outlive —
 * so 30 chapters are 30 requests under the same header, with no minting, no
 * refresh mid-export and no token count to bound.
 *
 * An empty token still produces `Bearer ` (not a missing header), which is the
 * same 401 the old `?token=` produced: the failure stays visible instead of
 * silently turning into an unauthenticated request.
 */
export function rawFileHeaders(token: string | null | undefined): Record<string, string> {
  return { Authorization: `Bearer ${token ?? ''}` };
}

/** 「第 n/总数」 for the progress line; `total` is the planned file count. */
export function sealProgress(done: number, total: number): { done: number; total: number } {
  const size = Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  const at = Number.isFinite(done) && done > 0 ? Math.min(Math.round(done), size) : 0;
  return { done: at, total: size };
}
