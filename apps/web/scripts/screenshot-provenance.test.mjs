#!/usr/bin/env node
/**
 * T995 — screenshot provenance guard tests (no browser).
 *
 *   node apps/web/scripts/screenshot-provenance.test.mjs
 *
 * Counter-proof: two screenshots made at the same commit are refused
 * (`same-commit`); the same pair with different commits passes. Also proves a
 * missing manifest is refused instead of silently treated as evidence.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EvidenceError,
  PROVENANCE_FILE,
  assertBeforeAfter,
  compareScreenshotFiles,
  gitProvenance,
  readScreenshotProvenance,
  recordScreenshot,
} from './screenshot-provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'screenshot-provenance.mjs');

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 't995-provenance-'));
}

/** A git double so the test does not depend on the repo state. */
function fakeGit(commit, dirty) {
  return (_cwd, args) => {
    if (args[0] === 'rev-parse') return commit;
    if (args[0] === 'status') return dirty ? ' M apps/web/src/index.css' : '';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
}

test('gitProvenance records commit + dirty and survives a git failure', () => {
  assert.deepEqual(gitProvenance({ cwd: '/tmp', git: fakeGit('aaaa1111', true) }), {
    commit: 'aaaa1111',
    dirty: true,
  });
  assert.deepEqual(gitProvenance({ cwd: '/tmp', git: fakeGit('bbbb2222', false) }), {
    commit: 'bbbb2222',
    dirty: false,
  });
  const broken = () => {
    throw new Error('not a git repository');
  };
  assert.deepEqual(gitProvenance({ cwd: '/tmp', git: broken }), { commit: '', dirty: true });
});

test('recordScreenshot writes commit/dirty/takenAt into provenance.json and reads back', () => {
  const dir = tempDir();
  try {
    const time = new Date('2026-12-18T05:00:00.000Z');
    const entry = recordScreenshot(dir, 'before.png', {
      cwd: '/tmp',
      now: time,
      git: fakeGit('aaaa1111', true),
    });
    recordScreenshot(dir, 'after.png', {
      cwd: '/tmp',
      now: new Date('2026-12-18T05:01:00.000Z'),
      git: fakeGit('bbbb2222', false),
    });
    assert.deepEqual(entry, {
      file: 'before.png',
      commit: 'aaaa1111',
      dirty: true,
      takenAt: time.toISOString(),
    });
    assert.equal(readScreenshotProvenance(path.join(dir, 'before.png')).commit, 'aaaa1111');
    assert.equal(readScreenshotProvenance(path.join(dir, 'after.png')).commit, 'bbbb2222');
    assert.equal(PROVENANCE_FILE, 'provenance.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('same commit before/after is refused (T995 failure mode); different commits pass', () => {
  const before = { file: 'before.png', commit: 'c5a1a183', dirty: false, takenAt: '' };
  const afterSame = { file: 'after.png', commit: 'c5a1a183', dirty: true, takenAt: '' };
  const afterOther = { file: 'after.png', commit: 'b8a2ee14', dirty: true, takenAt: '' };

  assert.throws(
    () => assertBeforeAfter(before, afterSame),
    (error) =>
      error instanceof EvidenceError &&
      error.code === 'same-commit' &&
      /同一 commit c5a1a183/.test(error.message) &&
      /before\.png/.test(error.message) &&
      /after\.png/.test(error.message),
  );
  const ok = assertBeforeAfter(before, afterOther);
  assert.equal(ok.ok, true);
  assert.equal(ok.before.commit, 'c5a1a183');
  assert.equal(ok.after.commit, 'b8a2ee14');

  assert.throws(
    () => assertBeforeAfter(before, null),
    (error) => error instanceof EvidenceError && error.code === 'missing-provenance',
  );
});

test('temp-dir evidence: compareScreenshotFiles refuses same-commit pair, accepts two commits', () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'before.png'), 'png');
    writeFileSync(path.join(dir, 'after.png'), 'png');
    const base = { cwd: '/tmp' };
    recordScreenshot(dir, 'before.png', { ...base, git: fakeGit('c5a1a183', true) });
    recordScreenshot(dir, 'after.png', { ...base, git: fakeGit('c5a1a183', true) });
    assert.throws(
      () => compareScreenshotFiles(path.join(dir, 'before.png'), path.join(dir, 'after.png')),
      (error) => error instanceof EvidenceError && error.code === 'same-commit',
    );

    // The real counter-proof: produce the pair at two different commits.
    recordScreenshot(dir, 'before.png', { ...base, git: fakeGit('c5a1a183', true) });
    recordScreenshot(dir, 'after.png', { ...base, git: fakeGit('b8a2ee14', false) });
    const ok = compareScreenshotFiles(path.join(dir, 'before.png'), path.join(dir, 'after.png'));
    assert.equal(ok.ok, true);
    assert.equal(ok.before.commit, 'c5a1a183');
    assert.equal(ok.after.commit, 'b8a2ee14');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: same commit exits 1 with same-commit; different commits exits 0', () => {
  const dir = tempDir();
  try {
    writeFileSync(path.join(dir, 'before.png'), 'png');
    writeFileSync(path.join(dir, 'after.png'), 'png');
    const base = { cwd: '/tmp' };
    recordScreenshot(dir, 'before.png', { ...base, git: fakeGit('1111aaaa', true) });
    recordScreenshot(dir, 'after.png', { ...base, git: fakeGit('1111aaaa', true) });
    const bad = spawnSync(
      process.execPath,
      [CLI, 'compare', path.join(dir, 'before.png'), path.join(dir, 'after.png')],
      { encoding: 'utf8' },
    );
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /same-commit/);
    assert.match(bad.stdout, /1111aaaa/);

    recordScreenshot(dir, 'after.png', { ...base, git: fakeGit('2222bbbb', false) });
    const good = spawnSync(
      process.execPath,
      [CLI, 'compare', path.join(dir, 'before.png'), path.join(dir, 'after.png')],
      { encoding: 'utf8' },
    );
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /before\/after provenance ok/);
    assert.match(good.stdout, /1111aaaa/);
    assert.match(good.stdout, /2222bbbb/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
