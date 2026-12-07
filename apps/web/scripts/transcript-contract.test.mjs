#!/usr/bin/env node
/**
 * Transcript contract (no browser, no bundler) — the **cross-surface** truth.
 *
 *   node apps/web/scripts/transcript-contract.test.mjs
 *
 * 这四份 fixture 是三端（Web/桌面、手机、TUI）共用的契约（见
 * `packages/nini-protocol/fixtures/transcript/README.md`）。Web 侧要证明：
 *
 *   1. `group(messages, { events, subagents, jobs, showSystem })` 对 A–D 四个样例
 *      产出的**投影**与 `expect.blocks` deepEqual；
 *   2. `run.summary` 由 `block.partIds` 拼 fixture parts 后调 `summarizeRun(parts)`
 *      派生（同时测 partIds 与摘要函数）；
 *   3. `expect.states`（allOf）里每个 token 都能由投影 + parts 机械推导出来。
 *
 * 投影字段：`kind, id|ids, partIds, role, summary, durationMs, code|total|running|
 * descendants, collapsed, inline?, notice?`——与设计 §6.1 一致，不看文案/像素。
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { compileForNode, repoRoot } from './lib/compile-ts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(repoRoot, 'packages/nini-protocol/fixtures/transcript');

const build = await compileForNode(
  [path.join(here, '..', 'src/lib/transcript.ts')],
  'nini-transcript-contract-',
);
const { group, summarizeRun, summarySegments } = await build.load('transcript.js');

test.after(() => build.cleanup());

/* --------------------------------------------------------------- helpers */

/** A wire message → the slice `group()` needs (the store does this in ChatView). */
function toEntry(message) {
  const data = message.data ?? {};
  return {
    id: message.id,
    role: message.role,
    created_at: message.created_at,
    status: message.status,
    error: data.error ?? null,
    notice: data.notice ?? null,
    parts: message.parts ?? [],
  };
}

/** Every part in the fixture, keyed by id, for run-summary derivation. */
function partsById(fixture) {
  const map = new Map();
  for (const message of fixture.messages) {
    for (const part of message.parts ?? []) map.set(part.id, part);
  }
  for (const part of fixture.parts ?? []) map.set(part.id, part);
  return map;
}

/** `message.data.notice` / `phase` → the `collapsed` projection default. */
function projectBlock(block, fixture) {
  switch (block.kind) {
    case 'message': {
      const message = fixture.messages.find((item) => item.id === block.id);
      const out = { kind: 'message', id: block.id, role: block.role, collapsed: false };
      if (block.notice) out.notice = block.notice;
      const tools = (message?.parts ?? []).filter((part) => part.type === 'tool');
      if (tools.length > 0) {
        out.inline = {
          calls: tools.length,
          failed: tools.filter((part) => part.state?.status === 'error').length,
        };
      }
      return out;
    }
    case 'run': {
      const parts = block.partIds.map((id) => partsById(fixture).get(id));
      const summary = summarySegments(summarizeRun(parts));
      return {
        kind: 'run',
        ids: block.ids,
        partIds: block.partIds,
        role: 'assistant',
        summary,
        durationMs: block.durationMs,
        collapsed: summary.some((segment) => segment.key === 'chat.tools.summary'),
      };
    }
    case 'error':
      return { kind: 'error', id: block.id, role: block.role, code: block.code };
    case 'system':
      return { kind: 'system', id: block.id, role: 'system' };
    case 'subagent':
      return {
        kind: 'subagent',
        role: 'system',
        total: block.total,
        running: block.running,
        descendants: block.descendants,
      };
    case 'background':
      return {
        kind: 'background',
        role: 'system',
        total: block.total,
        running: block.running,
      };
    default:
      throw new Error(`unknown block kind: ${block.kind}`);
  }
}

/** §6.1 `states` derivation (allOf), mechanically from the projection + parts. */
function deriveStates(projected, fixture) {
  const states = new Set();
  const summaryKeys = new Set();
  for (const block of projected) {
    if (block.kind === 'error') states.add('failed');
    if (block.kind === 'subagent' && block.running > 0) states.add('subagent_running');
    if (block.kind === 'background' && block.running > 0) states.add('background_running');
    if (block.kind === 'run') for (const segment of block.summary) summaryKeys.add(segment.key);
    if (block.kind === 'message' && block.notice === 'empty') states.add('empty_response');
    if (block.kind === 'message' && block.inline?.failed > 0) states.add('failed');
  }
  if (summaryKeys.has('chat.tools.failed')) states.add('failed');
  if (summaryKeys.has('chat.tools.denied')) states.add('denied');
  if (summaryKeys.has('chat.tools.active')) states.add('running');
  if (summaryKeys.has('chat.tools.approved')) states.add('approved');
  for (const message of fixture.messages) {
    if (message.status === 'streaming') states.add('running');
    for (const part of message.parts ?? []) {
      if (part.type !== 'tool') continue;
      const status = part.state?.status;
      if (status === 'error' || status === 'failed' || status === 'failure') states.add('failed');
      else if (status === 'denied') states.add('denied');
      else if (status === 'pending' || status === 'running') states.add('waiting');
      else if (status === 'done' || status === 'completed' || status === 'success')
        states.add('done');
    }
  }
  return states;
}

function loadFixtures() {
  return readdirSync(FIXTURES)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => ({
      file,
      fixture: JSON.parse(readFileSync(path.join(FIXTURES, file), 'utf8')),
    }));
}

/* ------------------------------------------------------------------ tests */

test('四个样例的投影与 expect.blocks 完全一致', () => {
  const fixtures = loadFixtures();
  assert.equal(fixtures.length, 4, 'A/B/C/D 四个 fixture 都要在');
  for (const { file, fixture } of fixtures) {
    const entries = fixture.messages.map(toEntry);
    const capabilities = fixture.session?.capabilities ?? [];
    const jobs = capabilities.includes('shell.background') ? (fixture.jobs ?? []) : [];
    const blocks = group(entries, {
      events: fixture.events ?? [],
      subagents: fixture.session?.subagent_summary ?? null,
      jobs,
      showSystem: fixture.options?.showSystem === false,
      hasOlder: false,
    });
    const projected = blocks.map((block) => projectBlock(block, fixture));
    assert.deepStrictEqual(projected, fixture.expect.blocks, `${file} 投影不一致`);
    assert.equal(blocks.length, fixture.expect.blocks.length, `${file} 块数不一致`);
  }
});

test('expect.states（allOf）全部能由投影 + parts 推导出来', () => {
  for (const { file, fixture } of loadFixtures()) {
    const entries = fixture.messages.map(toEntry);
    const capabilities = fixture.session?.capabilities ?? [];
    const jobs = capabilities.includes('shell.background') ? (fixture.jobs ?? []) : [];
    const blocks = group(entries, {
      events: fixture.events ?? [],
      subagents: fixture.session?.subagent_summary ?? null,
      jobs,
      showSystem: false,
      hasOlder: false,
    });
    const projected = blocks.map((block) => projectBlock(block, fixture));
    const derived = deriveStates(projected, fixture);
    for (const token of fixture.expect.states) {
      assert.ok(derived.has(token), `${file} 缺少状态 token: ${token}（推导集：${[...derived]}）`);
    }
  }
});

test('run 摘要由 block.partIds 派生（calls==0 时为 []，collapsed=false）', () => {
  const fixture = JSON.parse(readFileSync(path.join(FIXTURES, 'reasoning-only.json'), 'utf8'));
  const blocks = group(fixture.messages.map(toEntry), { showSystem: false });
  const run = blocks.find((block) => block.kind === 'run');
  assert.ok(run, 'reasoning-only 必须产生一个 run 块');
  const projected = projectBlock(run, fixture);
  assert.deepStrictEqual(projected.summary, []);
  assert.equal(projected.collapsed, false);
  assert.deepStrictEqual(projected.partIds, ['p2']);
});
