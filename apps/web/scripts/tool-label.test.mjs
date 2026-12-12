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

test('the summary picks the readable argument, never a JSON blob', () => {
  // `task`/`subagent`: no command — the delegated job's description is the line.
  assert.equal(
    toolArgSummary({ agent: 'fullstack-dev', description: '修工具卡', prompt: '执行任务卡…' }),
    '修工具卡',
  );
  // `question`: the first question, not `{"questions":[…]}`.
  assert.equal(
    toolArgSummary({ questions: [{ header: '形态', question: '你要的页面指什么？' }] }),
    '你要的页面指什么？',
  );
  // `skill`: the id is the whole readable payload.
  assert.equal(toolArgSummary({ id: 'task-management' }), 'task-management');
  // `execute`: a multi-line code block collapses to its first readable line.
  assert.equal(toolArgSummary({ code: 'const a=1;\nconst b=2;' }), 'const a=1; const b=2;');
  // An MCP tool's own arguments: `k: v` pairs, still one line.
  assert.equal(toolArgSummary({ owner: 'jerry', repo: 'nini' }), 'owner: jerry · repo: nini');
  for (const input of [
    { questions: [{ question: 'q' }] },
    { id: 'skill' },
    { owner: 'x', repo: 'y' },
  ]) {
    assert.ok(!toolArgSummary(input).includes('{'), 'summary 不许显示 JSON');
  }
});

test('object-form parts recover arguments from `tool.input`', () => {
  // History import writes `tool: {name, input}` and some rows omit
  // `state.input`; the card then showed a name with no summary and no body.
  const part = parsePart({
    id: 'p5',
    message_id: 'm1',
    type: 'tool',
    tool: { name: 'bash', input: { command: 'ls -la' } },
    state: { status: 'completed', output: 'total 0' },
  });
  assert.equal(part.tool, 'bash');
  assert.deepEqual(part.state.input, { command: 'ls -la' });

  // An explicit `state.input` still wins over the tool object's copy.
  const both = parsePart({
    id: 'p6',
    message_id: 'm1',
    type: 'tool',
    tool: { name: 'bash', input: { command: 'from-tool' } },
    state: { status: 'done', input: { command: 'from-state' } },
  });
  assert.deepEqual(both.state.input, { command: 'from-state' });
});

