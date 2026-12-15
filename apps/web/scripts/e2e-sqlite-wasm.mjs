#!/usr/bin/env node
/**
 * T652 — the browser smoke test for the OPFS `SqlExecutor`.
 *
 *   node apps/web/scripts/e2e-sqlite-wasm.mjs
 *
 * Real Chrome, real OPFS, real SQLite WASM, no mocked anything. The page is
 * `scripts/sqlite-wasm-smoke/`, built with the **app's own** `vite.config.ts`, so
 * what is exercised is the worker chunk + `.wasm` asset pipeline the console will
 * use once T653 wires the executor in (the app itself does not import it yet, so
 * `pnpm -C apps/web build` alone proves nothing here).
 *
 * Four phases, in order:
 *
 *   A. **no COOP/COEP** — the page is not cross-origin isolated. Since T653 the
 *      executor **runs** here (only a missing Worker/OPFS is unsupported) and the
 *      missing isolation is reported in `environment.diagnostics`; the run must
 *      write a row and make an FTS5 `MATCH` hit, and must never blank the page.
 *   B. **isolated** — COOP: same-origin + COEP: require-corp, i.e. the deployment
 *      requirement. Expect: `sqlite_version`, a plain row round-trip, an FTS5
 *      `MATCH` hit, `PRAGMA cipher_version` empty, `journal_mode` ≠ `wal`, and the
 *      database visible in OPFS.
 *   C. **reload** — a second document, same origin: reopen and read the row *and*
 *      the FTS5 hit back. This is the evidence that the bytes live in OPFS.
 *   D. **the real store** — `SqliteStorage` (the package's class, what
 *      `localBoot` hands the executor) opened on the wasm executor on a
 *      non-isolated page: schema, FTS DDL and `searchCapability` all real.
 *
 * Exit code 0 only when every check passes.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  captureFailure,
  connectCdp,
  createRunner,
  freePort,
  log,
  openPage,
  sleep,
  startChrome,
  startStaticServer,
  stopChrome,
} from './lib/e2e-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, '..');
const SMOKE_DIR = path.join(HERE, 'sqlite-wasm-smoke');

/* --------------------------------------------------------------- fixture build */

/**
 * Build the smoke page with the app's config. `outDir` is a temp directory on
 * purpose: `apps/web/dist` is the console, and this fixture must not be able to
 * leak into it (nor into the Tauri bundle).
 */
async function buildSmoke(outDir) {
  const { build } = await import('vite');
  log('· vite build scripts/sqlite-wasm-smoke (apps/web/vite.config.ts)');
  await build({
    configFile: path.join(WEB_DIR, 'vite.config.ts'),
    root: SMOKE_DIR,
    logLevel: 'warn',
    build: { outDir, emptyOutDir: true },
  });
}

/* ---------------------------------------------------------------------- server */

/**
 * `dist` + the COOP/COEP headers `crossOriginIsolated` needs. `state.isolated` is
 * switched at runtime so one server can serve both A and B.
 */
async function startServer({ distDir }) {
  const state = { isolated: true };
  const port = await freePort();
  const server = await startStaticServer({
    port,
    distDir,
    handleRequest: (req, res) => {
      if (state.isolated) {
        // The pair that makes `SharedArrayBuffer` legal on the page.
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      }
      return false; // never claims the request: `dist` serving continues as usual
    },
  });
  return { server, base: `http://127.0.0.1:${port}`, state };
}

/* ------------------------------------------------------------------- page runs */

/** Navigate, wait for `window.__sqliteWasmSmoke`, and hand back the report. */
async function runPage(page, url, timeout = 60000) {
  await page.send('Page.navigate', { url });
  // The predicate must not be satisfiable by "the element is not in the DOM yet":
  // `document.querySelector('#out')?.textContent !== 'booting…'` is **true** while
  // the document is still empty (`undefined !== 'booting…'`), so a slower first
  // paint (a cold CI runner) made the wait resolve immediately and the script read
  // `#out` before the page had even parsed — reported as
  // 「只留下了：booting…」 in 2.7 s (GitHub run 49144715813). Wait for the
  // result, or for `#out` to *exist* and have moved off the boot placeholder.
  const ready = await page.waitFor(
    `(() => {
      if (window.__sqliteWasmSmoke) return true;
      const out = document.querySelector('#out');
      return Boolean(out) && out.textContent !== 'booting…';
    })()`,
    timeout,
  );
  if (!ready) throw new Error(`页面在 ${timeout}ms 内没有给出结果：${url}`);
  const result = await page.evaluate(`window.__sqliteWasmSmoke ?? null`);
  if (!result) {
    const text = await page.evaluate(`document.querySelector('#out')?.textContent ?? ''`);
    throw new Error(`页面没有发布结果，只留下了：${String(text).slice(0, 400)}`);
  }
  return result;
}

/* ---------------------------------------------------------------------- checks */

/** Every file under `dir`, relative and sorted (the build output, verbatim). */
async function listFiles(dir) {
  const { readdir } = await import('node:fs/promises');
  const out = [];
  const walk = async (current, prefix) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, `${prefix}${entry.name}/`);
      else out.push(`${prefix}${entry.name}`);
    }
  };
  await walk(dir, '');
  return out.sort();
}

/**
 * The card's "构建产物必须自包含（不能依赖 dev server 路径）": the worker chunk and
 * the wasm binary must be emitted as real files, and the HTML must point at
 * relative/root paths that a `tauri://localhost` origin can also resolve.
 */
function checkArtifacts(runner, files) {
  runner.check(
    '构建产物：worker chunk 被单独打包',
    files.some((file) => /^assets\/worker-.*\.js$/.test(file)),
    JSON.stringify(files),
  );
  runner.check(
    '构建产物：sqlite3.wasm 作为资源一起产出',
    files.some((file) => /^assets\/sqlite3-.*\.wasm$/.test(file)),
    JSON.stringify(files),
  );
  runner.check(
    '构建产物：没有 node_modules / dev server 路径',
    files.every((file) => !/node_modules|127\.0\.0\.1|localhost:5173/.test(file)),
    JSON.stringify(files),
  );
  log(`· dist: ${files.join(', ')}`);
}

function checkEnvironment(runner, report, { isolated }) {
  const environment = report.environment ?? {};
  runner.check(
    `${isolated ? 'B' : 'A'} 页面 crossOriginIsolated = ${isolated}`,
    report.crossOriginIsolated === isolated && environment.crossOriginIsolated === isolated,
    JSON.stringify({
      page: report.crossOriginIsolated,
      environment: environment.crossOriginIsolated,
    }),
  );
}

/**
 * Phase A after T653: the gate no longer refuses a non-isolated page. What must
 * hold is (1) `supported` is true because Worker + OPFS exist, (2) the missing
 * isolation is *reported* — in `diagnostics`, not `reasons`, (3) the store really
 * runs, because a relaxed gate that still fails would be worthless evidence.
 */
function checkRelaxedGate(runner, report) {
  const environment = report.environment ?? {};
  runner.check(
    'A 非隔离页面 → supported=true（硬闸门只剩 Worker/OPFS）',
    environment.supported === true && (environment.reasons ?? []).length === 0,
    JSON.stringify({ supported: environment.supported, reasons: environment.reasons }),
  );
  runner.check(
    'A 跨源隔离降级为 diagnostics（reasons 里不再有它）',
    Array.isArray(environment.diagnostics) &&
      environment.diagnostics.includes('not-cross-origin-isolated') &&
      !(environment.reasons ?? []).includes('not-cross-origin-isolated'),
    JSON.stringify({ reasons: environment.reasons, diagnostics: environment.diagnostics }),
  );
  runner.check(
    'A 非隔离页面真的跑起来了（写入 + FTS5 MATCH，不靠隔离）',
    report.failure == null &&
      report.inserted === 1 &&
      report.probe?.sqliteVersion != null &&
      report.probe?.fts5Match === true,
    JSON.stringify(
      report.failure ?? { inserted: report.inserted, fts5Match: report.probe?.fts5Match },
    ),
  );
}

function checkWrite(runner, report) {
  const probe = report.probe ?? {};
  const opened = report.opened ?? {};

  runner.check(
    'B sqlite_version 有值（真 SQLite 引擎）',
    typeof probe.sqliteVersion === 'string' && /^\d+\.\d+\.\d+/.test(probe.sqliteVersion),
    probe.sqliteVersion,
  );
  runner.check(
    'B PRAGMA cipher_version 为空（Web 不加密）',
    probe.cipherVersion === null && probe.encrypted === false,
    JSON.stringify({ cipherVersion: probe.cipherVersion, encrypted: probe.encrypted }),
  );
  runner.check(
    'B VFS 是 opfs-sahpool，journal_mode 不是 WAL',
    /opfs-sahpool/.test(opened.vfs ?? '') && (report.journalMode ?? '') !== 'wal',
    JSON.stringify({
      vfs: opened.vfs,
      journalMode: report.journalMode,
      opened: opened.journalMode,
    }),
  );
  runner.check(
    'B 普通表写入并读回',
    report.inserted === 1 &&
      Array.isArray(report.rows) &&
      report.rows.length === 1 &&
      report.rows[0].body === 'hello from opfs',
    JSON.stringify({ inserted: report.inserted, rows: report.rows }),
  );
  runner.check(
    'B FTS5 虚表建成功',
    probe.fts5 === true,
    JSON.stringify({ fts5: probe.fts5, errors: probe.errors }),
  );
  runner.check(
    'B FTS5 MATCH 命中插入的行',
    probe.fts5Match === true &&
      Array.isArray(report.hits) &&
      report.hits.length === 1 &&
      report.hits[0].body === 'alpha beta gamma delta',
    JSON.stringify({ fts5Match: probe.fts5Match, hits: report.hits, errors: probe.errors }),
  );
  runner.check(
    'B probe.ok 为真（版本 + fts5 + MATCH 全过）',
    probe.ok === true && (probe.errors ?? []).length === 0,
    JSON.stringify({ ok: probe.ok, errors: probe.errors }),
  );

  const opfs = Array.isArray(report.opfs) ? report.opfs : [];
  const poolFiles = opfs.filter((entry) => String(entry.path).includes('nini-opfs-sahpool'));
  runner.check(
    'B OPFS 里能看到 sahpool 目录与文件（不是内存库）',
    poolFiles.length > 0 && poolFiles.some((entry) => entry.size > 0),
    JSON.stringify(opfs),
  );
}

function checkPersistence(runner, writeReport, verifyReport) {
  runner.check(
    'C 重载后普通表的数据还在（OPFS 持久化）',
    Array.isArray(verifyReport.rows) &&
      verifyReport.rows.length === 1 &&
      verifyReport.rows[0].body === 'hello from opfs',
    JSON.stringify(verifyReport.rows),
  );
  runner.check(
    'C 重载后 FTS5 索引仍可 MATCH',
    Array.isArray(verifyReport.hits) &&
      verifyReport.hits.length === 1 &&
      verifyReport.hits[0].body === 'alpha beta gamma delta',
    JSON.stringify(verifyReport.hits),
  );
  runner.check(
    'C 重载后 sqlite_version 一致',
    verifyReport.probe?.sqliteVersion === writeReport.probe?.sqliteVersion,
    JSON.stringify({
      write: writeReport.probe?.sqliteVersion,
      verify: verifyReport.probe?.sqliteVersion,
    }),
  );
}

/* ------------------------------------------------------------------------ main */

async function main() {
  const distDir = await mkdtemp(path.join(os.tmpdir(), 'nini-sqlite-wasm-dist-'));
  /** T1181: assertions this script prints on a clean pass; summary() fails on drift. */
  const EXPECTED_CHECKS = 21;
  const runner = createRunner().expect(EXPECTED_CHECKS);
  let chrome;
  let cdp;
  let page;
  let server;
  let state;

  try {
    await buildSmoke(distDir);
    checkArtifacts(runner, await listFiles(distDir));
    const started = await startServer({ distDir });
    server = started.server;
    state = started.state;
    const { base } = started;

    chrome = await startChrome();
    cdp = await connectCdp(chrome.wsUrl);

    // --- A. no COOP/COEP: the relaxed gate (T653) -----------------------------
    state.isolated = false;
    page = await openPage(cdp, 'about:blank');
    const unisolated = await runPage(
      page,
      `${base}/?phase=write&database=nini-client-smoke-unisolated`,
    );
    checkEnvironment(runner, unisolated, { isolated: false });
    checkRelaxedGate(runner, unisolated);
    const bodyText = await page.evaluate(`document.body.innerText.trim().length`);
    runner.check('A 页面上仍有可见内容（不是白屏）', bodyText > 0, `innerText ${bodyText} chars`);
    await cdp.send('Target.closeTarget', { targetId: page.targetId });

    // --- D. the real store: `SqliteStorage` over the wasm executor ------------
    // Still non-isolated (state.isolated is false since A). This is the exact
    // chain `localBoot` builds at boot: the package's storage class over the OPFS
    // executor — schema created, FTS DDL applied, capability reported.
    state.isolated = false;
    page = await openPage(cdp, 'about:blank');
    const store = await runPage(page, `${base}/?phase=store&database=nini-client-smoke-store`);
    runner.check(
      'D SqliteStorage（包里的实现）在 wasm 执行器上开库 + 建 FTS 索引 + 报 fts5',
      store.failure == null &&
        store.capability === 'fts5' &&
        store.ftsTable === 'parts_fts' &&
        Number(store.userVersion ?? 0) > 0,
      JSON.stringify(
        store.failure ?? {
          capability: store.capability,
          ftsTable: store.ftsTable,
          userVersion: store.userVersion,
        },
      ),
    );
    await cdp.send('Target.closeTarget', { targetId: page.targetId });

    // --- B. isolated: the real thing -----------------------------------------
    state.isolated = true;
    page = await openPage(cdp, 'about:blank');
    const write = await runPage(page, `${base}/?phase=write`);
    if (write.failure) {
      throw new Error(`隔离页面也失败了：${write.failure.name}: ${write.failure.message}`);
    }
    checkEnvironment(runner, write, { isolated: true });
    checkWrite(runner, write);

    // --- C. reload the same origin: bytes came from OPFS ---------------------
    const verify = await runPage(page, `${base}/?phase=verify`);
    if (verify.failure) {
      throw new Error(`重载后读取失败：${verify.failure.name}: ${verify.failure.message}`);
    }
    checkPersistence(runner, write, verify);

    // The numbers the card asks for, printed so the run is self-describing.
    log('');
    log(`· sqlite_version : ${write.probe.sqliteVersion}`);
    log(`· vfs / journal  : ${write.opened.vfs} / ${write.journalMode}`);
    log(`· FTS5 MATCH     : ${write.hits.length} hit(s) → ${JSON.stringify(write.hits)}`);
    log(`· cipher_version : ${JSON.stringify(write.probe.cipherVersion)}`);
    log(`· OPFS (write)   : ${JSON.stringify(write.opfs)}`);
    log(`· OPFS (verify)  : ${JSON.stringify(verify.opfs)}`);
    log(`· 用时           : write ${write.elapsedMs}ms, verify ${verify.elapsedMs}ms`);
  } catch (error) {
    log(`· 场景中断：${error.message}`);
    if (cdp && page) await captureFailure(cdp, page.sessionId);
    runner.check('场景完整执行', false, error.message);
  } finally {
    if (cdp) cdp.close();
    if (chrome) await stopChrome(chrome);
    if (server) server.close();
    await sleep(100);
    await rm(distDir, { recursive: true, force: true });
  }

  const failed = runner.summary('sqlite-wasm e2e');
  process.exit(failed > 0 ? 1 : 0);
}

await main();
