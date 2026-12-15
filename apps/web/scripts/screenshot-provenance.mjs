#!/usr/bin/env node
/**
 * T995 — screenshot provenance and the before/after guard.
 *
 * T985 found that T762's "before / after" evidence was not evidence: one run of
 * `e2e-settings-page.mjs` wrote `t658-web-desktop.png` and
 * `t822-settings-wide.png` from the **same page state** (same code, same DOM,
 * no step between the two calls — `git show c5a1a183 -- apps/web/scripts/
 * e2e-settings-page.mjs` lines 289-290). Both had the same sha1, so "before"
 * was rendered by the post-fix build: the conclusion proved itself.
 *
 * The guard has two halves:
 *
 *   1. **Record provenance when a screenshot lands.** `recordScreenshot(dir,
 *      name)` writes/merges `<dir>/provenance.json` with the git commit,
 *      whether the worktree was dirty, and the capture time. Evidence stored
 *      outside the repo (the default temp dir / report `assets/`) always gets
 *      a manifest; the tracked visual baseline directory does **not** (a
 *      timestamped manifest there would make every baseline run dirty).
 *   2. **Refuse to compare two images from the same commit.**
 *      `assertBeforeAfter(before, after)` throws `same-commit` when both
 *      provenance entries name the same `commit` (and `missing-provenance`
 *      when a side has no provenance at all). Different commits pass.
 *
 * CLI (used for the counter-proof and by reports):
 *
 *   node apps/web/scripts/screenshot-provenance.mjs compare <before.png> <after.png>
 *
 * Exit 0 = both have provenance and the commits differ; exit 1 = refused.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROVENANCE_FILE = 'provenance.json';

export class EvidenceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EvidenceError';
    this.code = code;
  }
}

function defaultGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/** `{ commit, dirty }` for the worktree at `cwd` (git is injectable for tests). */
export function gitProvenance({ cwd = process.cwd(), git = defaultGit } = {}) {
  try {
    const commit = git(cwd, ['rev-parse', 'HEAD']);
    const dirty = git(cwd, ['status', '--porcelain']).length > 0;
    return { commit, dirty };
  } catch {
    return { commit: '', dirty: true };
  }
}

function manifestPath(dir) {
  return path.join(dir, PROVENANCE_FILE);
}

function readManifest(dir) {
  const file = manifestPath(dir);
  if (!existsSync(file)) return { version: 1, shots: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: 1,
      shots: parsed && typeof parsed.shots === 'object' && parsed.shots ? parsed.shots : {},
    };
  } catch {
    return { version: 1, shots: {} };
  }
}

/**
 * Record the provenance of one screenshot `filename` inside `dir` (merging into
 * `dir/provenance.json`). Returns the entry that was written.
 */
export function recordScreenshot(
  dir,
  filename,
  { cwd = process.cwd(), now = new Date(), git = defaultGit } = {},
) {
  const manifest = readManifest(dir);
  const { commit, dirty } = gitProvenance({ cwd, git });
  const entry = {
    file: filename,
    commit,
    dirty,
    takenAt: now.toISOString(),
  };
  manifest.shots[filename] = entry;
  mkdirSync(dir, { recursive: true });
  writeFileSync(manifestPath(dir), `${JSON.stringify(manifest, null, 2)}\n`);
  return entry;
}

/** Provenance for `filePath` (`<dir>/provenance.json` → `shots[basename]`), or null. */
export function readScreenshotProvenance(filePath) {
  const dir = path.dirname(filePath);
  const name = path.basename(filePath);
  const manifest = readManifest(dir);
  const entry = manifest.shots[name];
  return entry && typeof entry === 'object' ? entry : null;
}

/**
 * Guard a before/after pair. `before` / `after` are provenance entries (or
 * `null`). Throws:
 *   - `missing-provenance` — one side has no `{ commit, ... }` entry;
 *   - `same-commit` — both were produced at the same commit, so the "before"
 *     cannot be from different code (the T995 failure mode).
 * Returns `{ ok: true, before, after }` when the commits differ.
 */
export function assertBeforeAfter(before, after) {
  const describe = (entry) =>
    entry?.file ? `${entry.file}@${entry.commit || '?'}` : '(no provenance)';
  if (!before?.commit || !after?.commit) {
    throw new EvidenceError(
      'missing-provenance',
      `缺少截图来源（commit sha）：${describe(before)} / ${describe(after)} — ` +
        '改前/改后图片必须先用 recordScreenshot() 落 provenance.json（T995）',
    );
  }
  if (before.commit === after.commit) {
    throw new EvidenceError(
      'same-commit',
      `同一 commit ${before.commit} 的两张截图不能作为改前/改后证据：` +
        `${describe(before)} 与 ${describe(after)} — 改前图必须来自另一个 commit（T995）`,
    );
  }
  return { ok: true, before, after };
}

/** Compare two screenshot files by their provenance manifests. */
export function compareScreenshotFiles(beforePath, afterPath) {
  return assertBeforeAfter(
    readScreenshotProvenance(beforePath),
    readScreenshotProvenance(afterPath),
  );
}

function main(argv) {
  const [command, beforePath, afterPath] = argv;
  if (command !== 'compare' || !beforePath || !afterPath) {
    process.stdout.write(
      'usage: node apps/web/scripts/screenshot-provenance.mjs compare <before.png> <after.png>\n',
    );
    return 2;
  }
  try {
    const before = readScreenshotProvenance(beforePath);
    const after = readScreenshotProvenance(afterPath);
    const result = assertBeforeAfter(before, after);
    process.stdout.write(
      `✓ before/after provenance ok: ${result.before.file}@${result.before.commit} → ` +
        `${result.after.file}@${result.after.commit} ` +
        `(dirty before=${result.before.dirty} after=${result.after.dirty})\n`,
    );
    return 0;
  } catch (error) {
    if (error instanceof EvidenceError) {
      process.stdout.write(`✖ ${error.code}: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
