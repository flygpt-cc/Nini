/**
 * The seal pipeline: plan → download each work file → append it to one zip.
 *
 * Kept separate from `seal-native.ts` on purpose. This module talks to a
 * `SealPorts` interface, so the whole run — including the 10 MiB skip, the 413
 * mapping, the "a failed download produces **no** archive" rule and the progress
 * ticks — is exercised in Node with a fake filesystem. The native file is then
 * thin enough to read in one screen: it only knows how to talk to
 * `expo-file-system`.
 *
 * Memory: exactly **one file at a time**. Each member is streamed as
 * `local header + its own bytes`, then the bytes are dropped before the next
 * file is read, and the zip itself is appended to disk instead of assembled in
 * RAM. A 30-chapter novel with 20 assets therefore peaks at ~10 MiB (the §41.4
 * per-file cap), not at the size of the bundle.
 *
 * Failure rule (§ the reason T821 exists): if **any** download fails, the archive
 * is deleted and the run reports `failed`. A zip that is missing chapter 12 but
 * opens without complaint is the worst possible artifact — the user ships it.
 */

import {
  MAX_FILE_BYTES,
  bundleEntries,
  planSeal,
  sealOutcome,
  sealReport,
  type SealFileInput,
  type SealOutcome,
  type SealPlanRow,
  type SealReport,
} from './seal';
import {
  centralHeader,
  crc32,
  endRecord,
  localHeader,
  zipStamp,
  type ZipPlacedMember,
  type ZipStamp,
} from './zip';

/** What one download attempt answered. */
export type SealDownload =
  | { ok: true; size: number }
  | { ok: false; status: number | null; message: string };

/**
 * The filesystem + network surface the pipeline needs.
 *
 * Paths are **work-relative** (`chapters/ch-01.md`): the port owns the base
 * directory, so the pipeline never concatenates a path and cannot escape the
 * cache folder even if a name were hostile.
 */
export interface SealPorts {
  /** Create the bundle directory (and clear a leftover archive). */
  prepare(): Promise<void>;
  download(input: {
    relative: string;
    url: string;
    headers: Record<string, string>;
  }): Promise<SealDownload>;
  /** Bytes of the already-downloaded file (≤ 10 MiB, by the plan). */
  readBytes(relative: string): Promise<Uint8Array>;
  /** Append a chunk to the archive being written. */
  appendZip(bytes: Uint8Array): Promise<void>;
  /** Delete the archive (no-op when it does not exist). */
  removeZip(): Promise<void>;
}

export interface RunSealInput {
  /** Work-relative files, as `readWorkTree` + `workRelativeFiles` reported them. */
  files: readonly SealFileInput[];
  /** Overrides `planSeal(files)` in tests; the real caller lets the port plan. */
  plan?: readonly SealPlanRow[];
  /** Absolute URL for one work-relative path (`rawFileUrl`). */
  urlFor(path: string): string;
  headers?: Record<string, string>;
  /** Clock for the zip's own timestamps. */
  now: Date;
  limitBytes?: number;
  /** Called after **every** file: `第 n/总数`, so a 30-chapter export is never silent. */
  onProgress?(done: number, total: number): void;
  ports: SealPorts;
}

export interface RunSealResult {
  rows: SealPlanRow[];
  report: SealReport;
  /** `.zip` was written and is ready to hand to the share sheet. */
  zipWritten: boolean;
  outcome: SealOutcome;
}

export async function runSeal(input: RunSealInput): Promise<RunSealResult> {
  const entries = bundleEntries(input.files);
  const plan = input.plan ?? planSeal(entries, input.limitBytes ?? MAX_FILE_BYTES);
  const total = plan.length;
  const rows: SealPlanRow[] = [];

  await input.ports.prepare();

  let done = 0;
  for (const row of plan) {
    if (row.state === 'too_large') {
      // Known from the tree size: do not even ask the daemon for a 413.
      rows.push(row);
      done += 1;
      input.onProgress?.(done, total);
      continue;
    }
    let answer: SealDownload;
    try {
      answer = await input.ports.download({
        relative: row.path,
        url: input.urlFor(row.path),
        headers: input.headers ?? {},
      });
    } catch (cause) {
      answer = { ok: false, status: null, message: messageOf(cause) };
    }
    if (answer.ok && answer.size === 0 && (row.size ?? 0) > 0) {
      // A 200 with an empty body is a truncated read, not an empty file: the
      // daemon answers headers before it starts streaming, so a read error
      // after that point looks like a successful zero-byte download. A chapter
      // the tree measured at 109 bytes cannot legitimately be 0.
      rows.push({ ...row, state: 'failed' });
    } else if (answer.ok) {
      rows.push({ ...row, size: row.size ?? answer.size, state: 'ok' });
    } else if (answer.status === 413) {
      // The tree did not know the size and the daemon refused it: same skip.
      rows.push({ ...row, state: 'too_large' });
    } else {
      rows.push({ ...row, state: 'failed' });
    }
    done += 1;
    input.onProgress?.(done, total);
  }

  const firstReport = sealReport(rows);
  if (firstReport.failed.length > 0 || firstReport.written === 0) {
    // Nothing to publish: no archive, so nothing can look complete.
    await safeRemove(input.ports);
    return {
      rows,
      report: firstReport,
      zipWritten: false,
      outcome: sealOutcome(firstReport),
    };
  }

  try {
    await writeArchive(rows, input);
  } catch {
    // A mid-archive failure (a read error, a full disk) is a failure, not a
    // shorter bundle: drop the half-written zip and say which files never made it.
    const failed = new Set(rows.filter((row) => row.state === 'ok').map((row) => row.path));
    const nextRows = rows.map((row) =>
      failed.has(row.path) ? { ...row, state: 'failed' as const } : row,
    );
    const report = sealReport(nextRows);
    await safeRemove(input.ports);
    return {
      rows: nextRows,
      report,
      zipWritten: false,
      outcome: sealOutcome(report),
    };
  }

  const report = sealReport(rows);
  return { rows, report, zipWritten: true, outcome: sealOutcome(report) };
}

async function writeArchive(rows: readonly SealPlanRow[], input: RunSealInput): Promise<void> {
  const stamp: ZipStamp = zipStamp(input.now);
  const placed: ZipPlacedMember[] = [];
  let offset = 0;
  for (const row of rows) {
    if (row.state !== 'ok') continue;
    const bytes = await input.ports.readBytes(row.path);
    const member: ZipPlacedMember = {
      name: row.path,
      size: bytes.length,
      crc: crc32(bytes),
      offset,
    };
    const local = localHeader(member, stamp);
    await input.ports.appendZip(local);
    await input.ports.appendZip(bytes);
    offset += local.length + bytes.length;
    placed.push(member);
  }
  const central = placed.map((member) => centralHeader(member, stamp));
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  for (const part of central) await input.ports.appendZip(part);
  await input.ports.appendZip(endRecord(placed.length, centralSize, offset));
}

async function safeRemove(ports: SealPorts): Promise<void> {
  try {
    await ports.removeZip();
  } catch {
    // A leftover file that cannot be deleted is still not offered to the user:
    // the caller only shares when `zipWritten` is true.
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause ?? 'unknown error');
}
