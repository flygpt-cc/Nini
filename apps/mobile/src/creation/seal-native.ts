/**
 * The only file in the app that touches `expo-file-system` / `expo-sharing`.
 *
 * Two native modules arrived with T821:
 *
 *   `expo-file-system`  already a dependency (58.0.x), bumped to the SDK 58
 *                       pairing floor by `expo install`; the new `File` API is
 *                       what streams `files.raw` bytes straight to disk — no
 *                       base64 in JS memory, and no `<Image>`-style blob URL;
 *   `expo-sharing`      **new**. `shareAsync` is the only way to hand a zip to
 *                       the system sheet (AirDrop / Files / WeChat / mail).
 *
 * Neither can be delivered over the air: an OTA update carries JS, not native
 * modules. A binary built before this change must therefore *degrade* (the screen
 * asks `Sharing.isAvailableAsync()` first and falls back to copy + paths) rather
 * than crash on a missing native module.
 *
 * Everything the pipeline itself decides lives in `seal-run.ts`; this file is the
 * thin adapter that maps port calls onto `Directory` / `File` / `shareAsync`.
 */

import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import {
  bundleDirName,
  bundleEntries,
  bundleZipName,
  planSeal,
  rawFileHeaders,
  rawFileUrl,
  sealOutcome,
  type SealFileInput,
  type SealOutcome,
  type SealPlanRow,
  type SealReport,
} from './seal';
import { runSeal, type SealDownload, type SealPorts } from './seal-run';

/** Folder under `Paths.cache` that holds every bundle (safe to be evicted). */
export const SEAL_ROOT = 'seal';

/** What the share sheet is told (Android also accepts it as the intent type). */
export const ZIP_MIME = 'application/zip';

export interface NativeSealOptions {
  /** Work slug — must already have passed `slugSegment`. */
  slug: string;
  /** Absolute workspace on the daemon (for `root=` on `files.raw`). */
  root: string;
  /** `<baseUrl>` of a direct connection; relay has no byte route. */
  baseUrl: string;
  /**
   * Daemon bearer — sent as `Authorization: Bearer …` on every download and
   * **never** put in a URL (see `rawFileUrl` / `rawFileHeaders`).
   */
  token: string;
  files: readonly SealFileInput[];
  now: Date;
  onProgress?(done: number, total: number): void;
}

export interface NativeSealResult {
  rows: SealPlanRow[];
  report: SealReport;
  outcome: SealOutcome;
  /** Absolute `file://` URI of the archive, or `null` when nothing was written. */
  uri: string | null;
  /** Name offered to the share sheet (`<slug>-<YYYYMMDD>.zip`). */
  fileName: string;
}

/**
 * Is there a share sheet on this device?
 *
 * `false` is a normal answer (web, some Android builds without a resolver), not
 * an error: the caller degrades to copy + paths and shows the reason.
 */
export async function sharingAvailable(): Promise<boolean> {
  try {
    return await Sharing.isAvailableAsync();
  } catch {
    return false;
  }
}

/** Hand one local archive to the system sheet. */
export async function shareZip(input: {
  uri: string;
  /** Android's chooser title; iOS shows the file name instead. */
  dialogTitle: string;
}): Promise<void> {
  await Sharing.shareAsync(input.uri, {
    mimeType: ZIP_MIME,
    dialogTitle: input.dialogTitle,
    UTI: 'public.zip-archive',
  });
}

/**
 * Download the work, build the zip, and (optionally) open the share sheet.
 *
 * Returns `uri: null` and `outcome.tone === 'failed'` when any file could not be
 * fetched — the caller must render that as a failure, never as 「导出成功」.
 */
export async function sealWork(input: NativeSealOptions): Promise<NativeSealResult> {
  const dirName = bundleDirName(input.slug, input.now);
  const fileName = bundleZipName(input.slug, input.now);
  const ports = createFileSystemPorts(dirName, fileName);
  const files = bundleEntries(input.files);
  const plan = planSeal(files);

  const result = await runSeal({
    files,
    plan,
    now: input.now,
    urlFor: (relative) =>
      rawFileUrl({
        baseUrl: input.baseUrl,
        path: `${WORK_DIR_PREFIX}${input.slug}/${relative}`,
        root: input.root,
      }),
    // The bearer goes in a header on every request; the URL stays credential-free.
    headers: rawFileHeaders(input.token),
    onProgress: input.onProgress,
    ports,
  });

  if (!result.zipWritten) {
    return {
      rows: result.rows,
      report: result.report,
      outcome: sealOutcome(result.report),
      uri: null,
      fileName,
    };
  }
  return {
    rows: result.rows,
    report: result.report,
    outcome: result.outcome,
    uri: ports.zipUri(),
    fileName,
  };
}

/** `nini-works` — the creative runtime's root inside the workspace (§ `@nini/creative`). */
const WORK_DIR_PREFIX = 'nini-works/';

/**
 * `SealPorts` on top of the SDK 58 `File` / `Directory` API.
 *
 * Two platform details are load-bearing:
 *
 *   - **nested directories**: `File.downloadFileAsync` does not create parents, so
 *     `chapters/` and `assets/` are created up front from the plan;
 *   - **Android partial files**: the Android implementation streams into the
 *     destination, so a failed request can leave a truncated file behind (iOS
 *     downloads to a temp path and only moves on success). The failure branch
 *     deletes it, which is what keeps a later `readBytes` from zipping a stub.
 */
export function createFileSystemPorts(dirName: string, zipName: string): SealPorts & {
  zipUri(): string;
} {
  const root = new Directory(Paths.cache, SEAL_ROOT);
  const bundle = new Directory(root, dirName);
  const zip = new File(root, zipName);

  const parentOf = (relative: string): Directory | null => {
    const parts = relative.split('/').slice(0, -1);
    return parts.length === 0 ? null : new Directory(bundle, ...parts);
  };

  return {
    zipUri() {
      return zip.uri;
    },

    async prepare() {
      root.create({ intermediates: true, idempotent: true });
      bundle.create({ intermediates: true, idempotent: true });
      if (zip.exists) zip.delete();
    },

    async download({ relative, url, headers }) {
      const target = new File(bundle, relative);
      const parent = parentOf(relative);
      if (parent) parent.create({ intermediates: true, idempotent: true });
      try {
        const file = await File.downloadFileAsync(url, target, {
          headers,
          idempotent: true,
        });
        return { ok: true, size: file.size ?? 0 };
      } catch (cause) {
        if (target.exists) {
          try {
            target.delete();
          } catch {
            // A file we cannot delete is still not counted as downloaded.
          }
        }
        return failureOf(cause);
      }
    },

    async readBytes(relative) {
      const file = new File(bundle, relative);
      return await file.bytes();
    },

    async appendZip(bytes) {
      // Appending one member at a time is what keeps peak memory at one file.
      if (!zip.exists) zip.create();
      await zip.write(bytes, { append: true });
    },

    async removeZip() {
      if (zip.exists) zip.delete();
    },
  };
}

/**
 * `UnableToDownloadException("… response has status: 413")` on both platforms —
 * the status is only in the message, so it is parsed, and `null` means "we do not
 * know what happened" (timeout, DNS, TLS) rather than a guessed 500.
 */
export function failureOf(cause: unknown): SealDownload {
  const message = cause instanceof Error ? cause.message : String(cause ?? 'download failed');
  const match = /\b([45]\d{2})\b/.exec(message);
  return {
    ok: false,
    status: match ? Number(match[1]) : null,
    message,
  };
}
