#!/usr/bin/env node
/**
 * `README.md` 的快速上手代码块，真的能跑吗？
 *
 * README 是第二个事实源，而且是唯一一个没人测的事实源：`src/` 改了、
 * `exports` 改了，代码块可以一年都还是老的。所以这里把它变成测试：
 *
 *   1. 从 `README.md` 里取**第一个** ```js 代码块
 *   2. `npm pack`（`prepack` → `npm run build`）→ 真 tarball
 *   3. `npm init` + `npm i` → 装进一个空项目
 *   4. 把代码块原样写成 `snippet.mjs`，用 `node` 执行
 *   5. 退出码 0 才算过；失败时保留临时目录并打印真实 stderr
 *
 * 额外两条护栏，都是为了让它长期可信：
 *   - 代码块必须短（≤ 14 行非空行）。它叫"快速上手"，长过一屏就没人抄了。
 *   - 代码块里出现的每个 `@nini/client-data/<sub>` 必须在 `package.json`
 *     的 `exports` 里真实存在。`./sqlite` 还没导出时，README 不能先把它
 *     写进示例——这正是"文档不许谎称已可用"的机器版。
 *
 * 用法：`node scripts/readme-smoke.mjs`（CI 的 client-data workflow 直接调这个文件）
 * 保留临时目录：`KEEP=1 node scripts/readme-smoke.mjs`
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, '..');
const PKG = '@nini/client-data';
const MAX_SNIPPET_LINES = 14;

const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nini-client-data-readme-')));
let step = 'init';

function fail(message, detail) {
  console.error(`\nreadme-smoke: FAILED at "${step}": ${message}`);
  if (detail) console.error(String(detail).trimEnd());
  console.error(`\nreadme-smoke: artifacts kept at ${tmpRoot}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false' },
    });
  } catch (error) {
    fail(
      `${command} ${args.join(' ')} exited ${error.status ?? '?'}`,
      `${error.stdout ?? ''}${error.stderr ?? ''}`,
    );
  }
}

/* ------------------------------------------------------- 1. extract the block */
step = 'extract';
const readmePath = path.join(packageDir, 'README.md');
if (!existsSync(readmePath)) fail(`${readmePath} does not exist`);

const readme = readFileSync(readmePath, 'utf8');
const block = readme.match(/```(?:js|javascript)\r?\n([\s\S]*?)```/);
if (!block) fail('README.md has no ```js code block');

const snippet = block[1].replace(/\s+$/, '');
if (snippet.trim().length === 0) fail('the first ```js block is empty');

const codeLines = snippet.split('\n').filter((line) => line.trim().length > 0);
if (codeLines.length > MAX_SNIPPET_LINES) {
  fail(
    `the quick-start block is ${codeLines.length} non-blank lines, limit is ${MAX_SNIPPET_LINES}`,
    'Keep it copy-pasteable: move the longer example elsewhere.',
  );
}
console.log(`readme-smoke: snippet   ${codeLines.length} non-blank lines from README.md`);

/* ------------------------------------- 2. every sub-path must really exist */
const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
const exported = new Set(Object.keys(manifest.exports ?? {}));
const usedSubPaths = [...snippet.matchAll(new RegExp(`${PKG.replace('/', '\\/')}(/[a-z0-9-]+)`, 'g'))].map(
  (match) => `.${match[1]}`,
);
for (const sub of usedSubPaths) {
  if (!exported.has(sub)) {
    fail(
      `the snippet imports "${PKG}${sub.slice(1)}" but package.json exports does not have "${sub}"`,
      `exported today: ${[...exported].join(', ')}`,
    );
  }
}
if (/(from|require\()\s*['"]node:sqlite['"]/.test(snippet)) {
  fail('the quick-start block must not reach for the driver directly; use the package entry');
}

/* ---------------------------------------------------------------- 3. pack it */
step = 'npm pack';
const packDir = path.join(tmpRoot, 'pack');
run('mkdir', ['-p', packDir]);
run('npm', ['pack', '--pack-destination', packDir], { cwd: packageDir });
const tgz = readdirSync(packDir).find((file) => file.endsWith('.tgz'));
if (!tgz) fail(`no .tgz produced in ${packDir}`);
const tarball = path.join(packDir, tgz);

/* ------------------------------------------------------------- 4. install it */
step = 'npm install';
const consumerDir = path.join(tmpRoot, 'consumer');
run('mkdir', ['-p', consumerDir]);
// An empty ESM project: the snippet uses top-level `await`, exactly like a real
// consumer following the README would.
writeFileSync(
  path.join(consumerDir, 'package.json'),
  `${JSON.stringify({ name: 'readme-smoke-consumer', private: true, type: 'module' }, null, 2)}\n`,
);
run('npm', ['install', tarball, '--no-audit', '--no-fund'], { cwd: consumerDir });

if (!existsSync(path.join(consumerDir, 'node_modules', PKG))) {
  fail(`npm install did not link ${PKG}`);
}

/* --------------------------------------------------------------- 5. run it */
step = 'node snippet.mjs';
const snippetPath = path.join(consumerDir, 'snippet.mjs');
writeFileSync(snippetPath, `${snippet}\n`);

const stdout = run(process.execPath, ['snippet.mjs'], { cwd: consumerDir });
if (stdout.trim().length === 0) {
  fail('the snippet printed nothing — the quick start should show its result');
}

console.log('--- snippet as it appears in README.md ---');
console.log(snippet);
console.log('--- snippet stdout ---');
console.log(stdout.trimEnd());
console.log(`\nreadme-smoke: PASS — README quick start ran on ${process.version} from ${tgz}`);

/* ----------------------------------------------------------------- cleanup */
if (process.env.KEEP === '1') {
  console.log(`readme-smoke: kept ${tmpRoot}`);
} else {
  rmSync(tmpRoot, { recursive: true, force: true });
}
