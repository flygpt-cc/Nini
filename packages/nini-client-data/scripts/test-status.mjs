#!/usr/bin/env node
/**
 * `T629` — make a failing test *visible*.
 *
 *   node scripts/test-status.mjs scripts/ws-e2e.test.mjs scripts/storage-sqlite.test.mjs …
 *
 * Why this exists: the incident's pump was
 *
 *   node scripts/$f.test.mjs | grep … | head -6
 *
 * and a shell pipeline's exit status is the **last** command's (`head`), not
 * `node`'s. A red test therefore looked like "the loop produced no output" and
 * the failure — plus the fact that every following file was skipped — vanished.
 *
 * This wrapper runs each file as its own process (so the guard/watcher timing
 * and exit codes are per-file, and a crash cannot masquerade through a pipe),
 * prints `✔/✖ <file> <elapsed>`, and exits non-zero if **any** file did. It
 * never pipes, so a non-zero status always propagates to the caller / CI.
 *
 * It runs every file even after one fails, so a single report shows the whole
 * picture instead of stopping at the first red. Pass the same relative paths
 * you would give to `node` directly; they are resolved from the current cwd.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const files = process.argv.slice(2);
if (files.length === 0) {
  process.stderr.write('usage: node scripts/test-status.mjs <file...>\n');
  process.exit(64);
}

let failed = 0;

for (const file of files) {
  if (!existsSync(file)) {
    process.stdout.write(`✖ ${file} (missing)\n`);
    failed += 1;
    continue;
  }

  const started = process.hrtime.bigint();
  // stdio: 'inherit' hands the child the real stdout/stderr, so `node:test`'s
  // own per-test output streams through untouched — no buffering, no pipe.
  const result = spawnSync(process.execPath, [path.resolve(file)], { stdio: 'inherit' });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;

  const code = result.status ?? 1;
  if (code === 0) {
    process.stdout.write(`✔ ${file} (${ms.toFixed(0)} ms)\n`);
  } else {
    failed += 1;
    process.stdout.write(`✖ ${file} (${ms.toFixed(0)} ms, exit ${code})\n`);
  }
}

const total = files.length;
if (failed > 0) {
  process.stdout.write(`\n✖ ${failed}/${total} file(s) failed\n`);
  // Non-zero regardless of which file failed; this is the whole point.
  process.exitCode = 1;
} else {
  process.stdout.write(`\n✔ ${total}/${total} file(s) passed\n`);
}
