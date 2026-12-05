#!/usr/bin/env node
/**
 * Tool cards show the real tool, and their argument summary is one short line.
 *
 *   node apps/web/scripts/tool-label.test.mjs
 *
 * `Part.tool` ships in two shapes — a string (`"bash"`) and a full object
 * (`{name: "bash"}`). Reading only the string made every card read 「tool」.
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
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-tool-label-'));

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/lib/parse.ts'),
    path.join(webDir, 'src/lib/format.ts'),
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

const { parsePart, toolNameFrom } = await import(pathToFileURL(path.join(outDir, 'parse.js')).href);
const { toolArgSummary } = await import(pathToFileURL(path.join(outDir, 'format.js')).href);

test.after(() => rmSync(outDir, { recursive: true, force: true }));

test('both wire shapes name the tool', () => {
  assert.equal(toolNameFrom('bash'), 'bash');
  assert.equal(toolNameFrom({ name: 'write' }), 'write');
  assert.equal(toolNameFrom({ tool: 'edit' }), 'edit');
  assert.equal(toolNameFrom({ call: { name: 'grep' } }), 'grep');
  assert.equal(toolNameFrom(undefined), '');
});

test('a tool part carries the name, never the placeholder', () => {
  const fromString = parsePart({
    id: 'p1',
    message_id: 'm1',
    type: 'tool',
    tool: 'bash',
    state: { status: 'done' },
  });
  assert.equal(fromString.tool, 'bash');

  const fromObject = parsePart({
    id: 'p2',
    message_id: 'm1',
    type: 'tool',
    tool: { name: 'write', input: { path: 'a.txt' } },
    state: { status: 'running' },
  });
  assert.equal(fromObject.tool, 'write');
});

test('a refusal stays a refusal, not a failure', () => {
  // A denied call is a *decision* (by the user, or by the system on timeout).
  // Folding it into `error` made the card read 「失败」 for a call the user
  // themselves had turned down.
  const denied = parsePart({
    id: 'p3',
    message_id: 'm1',
    type: 'tool',
    tool: 'bash',
    state: { status: 'denied', reason: 'no_approval_channel', by: 'system' },
  });
  assert.equal(denied.state.status, 'denied');

  const failed = parsePart({
    id: 'p4',
    message_id: 'm1',
    type: 'tool',
    tool: 'bash',
    state: { status: 'error', error: 'exit 1' },
  });
  assert.equal(failed.state.status, 'error');
});

test('the argument summary is a single truncated line', () => {
  assert.equal(toolArgSummary({ command: 'echo hi' }), 'echo hi');
  assert.equal(toolArgSummary({ path: 'src/app.tsx' }), 'src/app.tsx');
  assert.equal(toolArgSummary(undefined), '');
  assert.equal(toolArgSummary({}), '');
  assert.equal(toolArgSummary([]), '');
  const long = 'x'.repeat(200);
  const summary = toolArgSummary({ command: long }, 80);
  assert.equal(summary.length, 80);
  assert.ok(summary.endsWith('…'));
  assert.equal(toolArgSummary('a\nb\tc'), 'a b c');
});
