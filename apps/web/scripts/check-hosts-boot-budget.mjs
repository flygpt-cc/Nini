#!/usr/bin/env node
/**
 * T688 / R-2 — boot 预算门禁（ADR §6.2 #7，复审 P2-7）。
 *
 *   node apps/web/scripts/check-hosts-boot-budget.mjs
 *
 * 判据（**manifest 为主判据**）：
 *
 *   1. 入口 chunk 的 `imports`（静态依赖）**不含** `hosts` 模块；
 *   2. `dynamicImports` **含** `hosts`（§10.5 的 `?e2e=1` 接缝与页面按需加载
 *      就靠它；断言里把这两个字段混用，要么假红要么漏检）；
 *   3. 入口 chunk 正文里出现 `nini.web.hosts` 只 **warn** 不 fail（打包器把
 *      字面量提进共享 chunk 时会假红）。
 *
 * 这个脚本自己跑一次 `vite build --manifest`（不改 vite.config），所以它既
 * 是门禁，也是「单台零变化」里「模块不入 boot」那一条的可执行证据。
 * 退出码 0 当且仅当 1 + 2 成立。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const DIST = path.join(WEB_DIR, 'dist');
const MANIFEST = path.join(DIST, '.vite', 'manifest.json');

const log = (message) => process.stdout.write(`${message}\n`);
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed += 1;
  log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return ok;
};

log('· vite build --manifest');
execFileSync(path.join(REPO_ROOT, 'node_modules', '.bin', 'vite'), ['build', '--manifest'], {
  cwd: WEB_DIR,
  stdio: ['ignore', 'ignore', 'inherit'],
});

if (!existsSync(MANIFEST)) {
  check('manifest 存在（vite build --manifest）', false, MANIFEST);
  process.exitCode = 1;
  process.exit();
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const entries = Object.entries(manifest).filter(([, chunk]) => chunk.isEntry);
if (entries.length === 0) {
  check('manifest 里有入口 chunk', false, Object.keys(manifest).join(', '));
  process.exitCode = 1;
  process.exit();
}

const hostsKeys = Object.keys(manifest).filter((key) => /(^|[/\\])hosts(\.[^/\\]+)?$/.test(key));
check(
  'manifest 里 hosts 是独立 chunk（动态 import 才会这样）',
  hostsKeys.length > 0,
  hostsKeys.join(', '),
);

for (const [key, entry] of entries) {
  const imports = Array.isArray(entry.imports) ? entry.imports : [];
  const dynamic = Array.isArray(entry.dynamicImports) ? entry.dynamicImports : [];
  const staticHosts = imports.filter((item) => /(^|[/\\])hosts(\.[^/\\]+)?$/.test(item));
  const dynamicHosts = dynamic.filter((item) => /(^|[/\\])hosts(\.[^/\\]+)?$/.test(item));

  log(`  入口 ${key}`);
  log(`    imports(${imports.length}): ${JSON.stringify(imports)}`);
  log(`    dynamicImports(${dynamic.length}): ${JSON.stringify(dynamic)}`);

  check(
    `#7a 入口 ${key} 的 imports 不含 hosts`,
    staticHosts.length === 0,
    JSON.stringify(staticHosts),
  );
  check(
    `#7b 入口 ${key} 的 dynamicImports 含 hosts`,
    dynamicHosts.length > 0,
    JSON.stringify(dynamicHosts),
  );

  const file = path.join(DIST, entry.file);
  if (existsSync(file)) {
    const source = readFileSync(file, 'utf8');
    if (source.includes('nini.web.hosts')) {
      // 降级为告警（ADR §6.2 #7）：打包器可能把字面量提进共享 chunk。
      log(`  WARN 入口正文出现 nini.web.hosts 字面量（不判失败）：${entry.file}`);
    } else {
      log('  · 入口正文没有 nini.web.hosts 字面量');
    }
  }
}

log('');
log(`boot budget: ${failed === 0 ? 'ok' : `${failed} failed`}`);
process.exitCode = failed === 0 ? 0 : 1;
