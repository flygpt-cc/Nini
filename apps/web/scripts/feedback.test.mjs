#!/usr/bin/env node
/**
 * Success paths never toast; failures always do.
 *
 *   node apps/web/scripts/feedback.test.mjs
 *
 * The console's rule: a successful send / run / retry / import already shows
 * its result on screen (message row, refreshed panel), so a floating toast is
 * duplicate chrome. A failure leaves the screen unchanged, so it *does* toast.
 *
 * `src/lib/feedback.ts` is dependency-free (plain TS, no alias), emitted with
 * the workspace `tsc` first like the other node tests.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-feedback-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/lib/feedback.ts'),
    '--outDir',
    outDir,
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

const { failureToast } = await import(pathToFileURL(path.join(outDir, 'feedback.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

test('a successful send produces no toast (the message row is the feedback)', () => {
  assert.equal(failureToast({ ok: true }, '发送失败：'), null);
});

test('a failed send keeps its error toast with the detail', () => {
  assert.deepEqual(failureToast({ ok: false, message: 'network down' }, '发送失败：'), {
    kind: 'error',
    text: '发送失败：network down',
  });
});

test('a failure without a message still surfaces the action', () => {
  assert.deepEqual(failureToast({ ok: false }, '发送失败：'), {
    kind: 'error',
    text: '发送失败：',
  });
  assert.deepEqual(failureToast({ ok: false, message: '   ' }, '运行失败：'), {
    kind: 'error',
    text: '运行失败：',
  });
});
