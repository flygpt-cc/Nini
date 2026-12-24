#!/usr/bin/env node
/**
 * Crawler / AI-assistant surface — static checks on the three root-static files
 * served next to the landing page:
 *
 *   apps/web/public/robots.txt    (crawl policy + sitemap pointer)
 *   apps/web/public/sitemap.xml   (the one public URL: `/`)
 *   apps/web/public/llms.txt      (llmstxt.org-style plain-text brief)
 *
 *   node apps/web/scripts/seo-files.test.mjs
 *
 * Served by the production Caddyfile through the tail fallback
 * (`try_files {path} /home.html`) — a real file wins, so these are reachable
 * at https://nini.flygpt.cc/{robots.txt,sitemap.xml,llms.txt} with no extra
 * route. What has to hold:
 *
 *   - robots.txt: parseable groups, `Allow: /`, `/console` and `/s/` closed
 *     (the console is an empty SPA shell; share pages already send
 *     `X-Robots-Tag: noindex, nofollow`), sitemap pointer is absolute https;
 *   - sitemap.xml: well-formed, exactly the landing page, no trailing-slash
 *     variants or console URLs;
 *   - llms.txt: markdown H1 + blockquote summary first (llmstxt.org spec),
 *     carries the current positioning sentence, the "不是" boundaries and the
 *     security boundaries, and never the banned ranking/hype words;
 *   - the three files never leak credentials or internal hostnames.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '..', 'public');
const read = (name) => {
  const file = path.join(publicDir, name);
  assert.ok(existsSync(file), `apps/web/public/${name} must exist`);
  return readFileSync(file, 'utf8');
};
const robots = read('robots.txt');
const sitemap = read('sitemap.xml');
const llms = read('llms.txt');
const home = readFileSync(path.join(publicDir, 'home.html'), 'utf8');

test('robots.txt: standard groups, open landing page, closed console and share paths', () => {
  const groups = [];
  let current = null;
  for (const rawLine of robots.split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [field, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    const key = field.trim().toLowerCase();
    if (key === 'user-agent') {
      current = { agent: value, rules: [] };
      groups.push(current);
    } else if (key === 'allow' || key === 'disallow') {
      assert.ok(current, `robots rule before any User-agent: ${line}`);
      current.rules.push([key, value]);
    } else if (key === 'sitemap') {
      assert.match(value, /^https:\/\/nini\.flygpt\.cc\/sitemap\.xml$/, 'sitemap pointer');
    } else {
      assert.fail(`unexpected robots.txt directive: ${line}`);
    }
  }
  assert.ok(groups.length > 1, 'wildcard group + named AI crawler groups');
  assert.equal(groups[0].agent, '*', 'wildcard group comes first');
  for (const group of groups) {
    assert.ok(
      group.rules.some(([k, v]) => k === 'allow' && v === '/'),
      `${group.agent}: landing page open`,
    );
    for (const closed of ['/console', '/s/']) {
      assert.ok(
        group.rules.some(([k, v]) => k === 'disallow' && v === closed),
        `${group.agent}: ${closed} closed`,
      );
    }
    // No rule may re-open the console or share pages.
    for (const [key, value] of group.rules) {
      if (key !== 'allow') continue;
      assert.ok(
        !value.startsWith('/console') && !value.startsWith('/s/'),
        `${group.agent}: Allow ${value} re-opens a closed path`,
      );
    }
  }
  const named = groups.slice(1).map((g) => g.agent);
  for (const bot of ['GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended']) {
    assert.ok(named.includes(bot), `named group for ${bot}`);
  }
});

test('robots.txt does not block the assets or the llms.txt brief', () => {
  for (const open of ['/brand/', '/llms.txt', '/sitemap.xml']) {
    assert.ok(
      !new RegExp(`^Disallow:\\s*${open.replace(/[/.]/g, '\\$&')}`, 'm').test(robots),
      `${open} must stay crawlable`,
    );
  }
});

test('sitemap.xml: one URL, the landing page only, https, no console or share entries', () => {
  assert.match(sitemap, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(sitemap, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.deepEqual(locs, ['https://nini.flygpt.cc/']);
  assert.match(sitemap, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  assert.ok(!/console|\/s\//.test(sitemap), 'sitemap must not list the console or share pages');
  assert.ok(!sitemap.includes('www.flygpt.cc'), 'canonical host is nini.flygpt.cc');
  // Every <url> block is closed and the document ends with </urlset>.
  assert.equal(locs.length, (sitemap.match(/<url>/g) ?? []).length, '<url> / <loc> counts match');
  assert.match(sitemap, /<\/urlset>\s*$/);
});

test('llms.txt follows the llmstxt.org shape: H1, blockquote summary, H2 sections, links', () => {
  const lines = llms.split('\n');
  assert.equal(lines[0], '# Nini', 'first line is the H1 product name');
  const firstBlockquote = lines.findIndex((l) => l.startsWith('>'));
  assert.ok(firstBlockquote > 0 && firstBlockquote < 6, 'blockquote summary right after the H1');
  const summaryBlock = [];
  for (let i = firstBlockquote; i < lines.length && lines[i].startsWith('>'); i += 1) {
    summaryBlock.push(lines[i]);
  }
  const summary = summaryBlock.join('\n');
  assert.ok(summary.includes('Agent 留在你的机器上，会话跟着你走。'), 'Chinese positioning sentence');
  assert.ok(
    summary.includes('Your agent stays on your machine. The session goes with you.'),
    'English positioning sentence',
  );
  const h2 = lines.filter((l) => l.startsWith('## ')).map((l) => l.slice(3).trim());
  assert.ok(h2.length >= 6, 'sections: what it is not, pillars, clients, quick start, security, docs');
  for (const expected of ['不是什么', '快速开始', '安全口径与边界', '文档']) {
    assert.ok(
      h2.some((title) => title.includes(expected)),
      `missing section: ${expected}`,
    );
  }
  assert.ok(/^## Optional$/m.test(llms), 'Optional section as llmstxt.org defines it');
  // Links are absolute https so an assistant can fetch them directly.
  const links = [...llms.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 10, 'doc links present');
  for (const link of links) {
    assert.match(link, /^https:\/\//, `llms.txt link must be absolute https: ${link}`);
  }
});

test('llms.txt states the boundaries and never the banned hype words', () => {
  for (const phrase of [
    '远程控制面',
    '不提供模型',
    '不托管执行',
    '没有 PFS 轮换',
    '**不是**操作系统级沙箱',
    '零信任',
    '绝对安全',
  ]) {
    assert.ok(llms.includes(phrase), `llms.txt must state: ${phrase}`);
  }
  // `零信任` / `绝对安全` may only appear inside a "do not write this" sentence.
  for (const line of llms.split('\n')) {
    if (!/零信任|绝对安全/.test(line)) continue;
    assert.ok(/不要写/.test(line), `banned word outside a negation: ${line.trim()}`);
  }
  for (const word of ['最好', '最强', '无缝', '革命', '颠覆', 'game-changer', 'seamless', 'best-in-class']) {
    assert.ok(!new RegExp(word, 'i').test(llms), `banned marketing word in llms.txt: ${word}`);
  }
});

test('llms.txt and the landing page agree on the one-line pitch', () => {
  // The pitch is the single source in docs/brand/POSITIONING-v2.md; both files
  // repeat it verbatim — a divergence means one of them was edited alone.
  const pitchZh = 'Agent 留在你的机器上，会话跟着你走。';
  assert.ok(llms.includes(pitchZh), 'llms.txt pitch');
  // The hero splits the pitch across two lines/spans, so compare whitespace-free.
  const squash = (s) => s.replace(/\s+/g, '');
  assert.ok(
    squash(home.replace(/<[^>]+>/g, '')).includes(squash(pitchZh)),
    'home.html pitch',
  );
});

test('none of the three files leak credentials or internal hostnames', () => {
  const haystack = `${robots}\n${sitemap}\n${llms}`;
  for (const pattern of [
    /sk-[A-Za-z0-9]{16,}/,
    /token["'=: ]+[A-Za-z0-9_-]{20,}/i,
    /\.internal\b/,
    /tos-cn-beijing/i,
  ]) {
    assert.ok(!pattern.test(haystack), `leak pattern in SEO files: ${pattern}`);
  }
});
