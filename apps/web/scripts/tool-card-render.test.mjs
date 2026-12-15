#!/usr/bin/env node
/**
 * What the tool card actually renders (DOM assertion, no browser).
 *
 *   node apps/web/scripts/tool-card-render.test.mjs
 *
 * `tool-label.test.mjs` pins the parsing/formatting helpers. This one renders
 * the real `ToolCard` component with `react-dom/server` and reads the markup a
 * user would see, so a regression in the header (name / summary) fails here even
 * if the helpers still return the right strings.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..');
const repoRoot = path.resolve(webDir, '../..');

// Same convention as the other node-only harnesses: emit under the system temp
// dir, then link `node_modules` in so the compiled CommonJS can resolve
// `react` / `clsx` (a bare /tmp dir has no way back up to the repo's copy).
const outDir = mkdtempSync(path.join(os.tmpdir(), 'nini-web-tool-card-render-'));

// The emit is CommonJS; an explicit package.json keeps that true regardless of
// whatever package.json sits above the temp dir.
writeFileSync(path.join(outDir, 'package.json'), '{"type":"commonjs"}\n');

execFileSync(
  path.join(repoRoot, 'node_modules', '.bin', 'tsc'),
  [
    path.join(webDir, 'src/components/ToolCard.tsx'),
    path.join(webDir, 'src/lib/parse.ts'),
    '--outDir',
    outDir,
    '--jsx',
    'react-jsx',
    '--module',
    'commonjs',
    '--moduleResolution',
    'node10',
    '--target',
    'es2022',
    '--skipLibCheck',
    '--noCheck',
    '--esModuleInterop',
    '--ignoreDeprecations',
    '6.0',
    '--ignoreConfig',
  ],
  { cwd: webDir, stdio: ['ignore', 'ignore', 'inherit'] },
);
symlinkSync(path.join(repoRoot, 'node_modules'), path.join(outDir, 'node_modules'), 'dir');

const requireFromWeb = createRequire(path.join(webDir, 'package.json'));
const React = requireFromWeb('react');
const { renderToStaticMarkup } = requireFromWeb('react-dom/server');
const { ToolCard } = requireFromWeb(path.join(outDir, 'components/ToolCard.js'));
const { parsePart } = requireFromWeb(path.join(outDir, 'lib/parse.js'));

test.after(() => rmSync(outDir, { recursive: true, force: true }));

function decode(text) {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/** Render a tool part and read the two header fields the card is about. */
function render(part) {
  const html = renderToStaticMarkup(React.createElement(ToolCard, { part }));
  const name = html.match(/class="tool-name">([^<]*)</);
  const summary = html.match(/class="tool-summary" title="([^"]*)"/);
  return {
    html,
    name: decode(name?.[1] ?? ''),
    summary: decode(summary?.[1] ?? ''),
  };
}

function toolPart(tool, input, status = 'done') {
  return { id: 'p1', message_id: 'm1', type: 'tool', tool, state: { status, input } };
}

test('a real fixture part renders its tool name and one-line arguments', () => {
  // The `normal-tools.json` fixture part, exactly as it ships on the wire.
  const view = render(toolPart('shell', { command: 'pnpm test' }));
  assert.equal(view.name, 'shell');
  assert.equal(view.summary, 'pnpm test');
  assert.ok(view.html.includes('tool-summary'), '摘要行必须真的渲染出来');
});

test('an object-form part with only `tool.input` still renders a summary', () => {
  // History import shape: `tool: {name, input}` and no `state.input`.
  const part = parsePart({
    id: 'p2',
    message_id: 'm1',
    type: 'tool',
    tool: { name: 'bash', input: { command: 'ls -la' } },
    state: { status: 'completed', output: 'total 0' },
  });
  assert.ok(part);
  const view = render(part);
  assert.equal(view.name, 'bash');
  assert.equal(view.summary, 'ls -la');
});

test('a part with no name falls back to copy, never the literal `tool`', () => {
  const placeholder = render(toolPart('tool', { command: 'ls' }));
  assert.equal(placeholder.name, '工具调用');
  assert.ok(!placeholder.html.includes('>tool<'));

  const blank = render(toolPart('', { command: 'ls' }));
  assert.equal(blank.name, '工具调用');
});

test('every real argument shape reads as one line, not a JSON dump', () => {
  const cases = [
    {
      tool: 'subagent',
      input: { agent: 'dev', description: '修工具卡', prompt: '…' },
      want: '修工具卡',
    },
    {
      tool: 'question',
      input: { questions: [{ question: '要不要继续？' }] },
      want: '要不要继续？',
    },
    { tool: 'skill', input: { id: 'task-management' }, want: 'task-management' },
    { tool: 'websearch', input: { query: 'iOS 开发者模式' }, want: 'iOS 开发者模式' },
  ];
  for (const { tool, input, want } of cases) {
    const view = render(toolPart(tool, input));
    assert.equal(view.summary, want, `${tool} 摘要`);
    assert.ok(!view.summary.includes('{'), `${tool} 摘要不许是 JSON`);
    assert.ok(!view.summary.includes('\n'), `${tool} 摘要必须是一行`);
  }
});
