#!/usr/bin/env node
/**
 * T821 — App 真·整目录导出（`expo-file-system` + `expo-sharing`）。
 *
 *   node apps/mobile/scripts/export.test.mjs
 *
 * No device, no daemon, no model. Everything under test is plain TypeScript
 * compiled with the workspace `tsc`, then driven through a fake filesystem:
 *
 *   apps/mobile/src/creation/zip.ts         the STORE-only zip writer
 *   apps/mobile/src/creation/seal.ts        naming, gate, plan, report, URLs
 *   apps/mobile/src/creation/seal-run.ts    plan → download → append → zip
 *   apps/mobile/src/media/url.ts            `safeMediaPath`, reused for entries
 *   apps/mobile/src/i18n.ts                 every line the screen may show
 *
 * The contract this file pins (each one is a way the feature could lie):
 *
 *   1. the archive is a **real zip**: the system `unzip` lists it, extracts it,
 *      and a Chinese member name survives (Hermes has no `TextEncoder`);
 *   2. a slug is **one** safe path segment, and a date is `YYYYMMDD` in local
 *      time — both end up as filesystem names under `Paths.cache/seal/`;
 *   3. 10 MiB per file is the ceiling: bigger is `too_large`, exactly 10 MiB is
 *      fine, an unknown size is probed and a `413` becomes the same skip;
 *   4. a **failed download writes no archive** and the outcome is `failed`; the
 *      UI key for that state is not the success key (the whole point of T821);
 *   5. every degradation (empty work / unsafe name / relay / no `files.raw` /
 *      no share sheet) is decided by `exportGate` **with a reason**, and only the
 *      empty work disables the button;
 *   6. progress is reported after every file, so 30 chapters are never silent;
 *   7. the copy is clean: no 「已发布 / 已上架 / 审核通过」, and the share copy
 *      always carries the 「AI 生成内容」 label.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const repoRoot = path.resolve(appRoot, '..', '..');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
const outDir = mkdtempSync(path.join(tmpdir(), 'nini-mobile-export-'));
test.after(() => rmSync(outDir, { recursive: true, force: true }));

const read = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');

const entries = [
  'apps/mobile/src/i18n.ts',
  'apps/mobile/src/media/capabilities.ts',
  'apps/mobile/src/media/url.ts',
  'apps/mobile/src/creation/zip.ts',
  'apps/mobile/src/creation/seal.ts',
  'apps/mobile/src/creation/seal-run.ts',
];
writeFileSync(
  path.join(outDir, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      lib: ['es2022', 'dom'],
      types: [],
      module: 'commonjs',
      moduleResolution: 'node10',
      ignoreDeprecations: '6.0',
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      isolatedModules: true,
      outDir,
      rootDir: repoRoot,
      baseUrl: repoRoot,
    },
    files: entries.map((entry) => path.join(repoRoot, entry)),
  }),
);
execFileSync(tscBin, ['-p', path.join(outDir, 'tsconfig.json')], { stdio: 'inherit' });

const importOut = (relative) => import(pathToFileURL(path.join(outDir, relative)).href);

const zip = await importOut('apps/mobile/src/creation/zip.js');
const seal = await importOut('apps/mobile/src/creation/seal.js');
const runner = await importOut('apps/mobile/src/creation/seal-run.js');
const i18n = await importOut('apps/mobile/src/i18n.js');

const NOW = new Date(2026, 11, 13, 9, 30, 0); // local 2026-12-13 09:30
const STAMP = '20261213';

/**
 * Write the bytes to a temp file so the real tools can judge the archive.
 *
 * Three independent extractors look at every archive:
 *
 *   - `unzip` (Info-ZIP 6.0) validates the structure and every CRC (`-t`) and
 *     extracts stored members (`-p`), but it prints non-ASCII names in whatever
 *     charset its build assumes, so it is only asked about ASCII members.
 *   - `python3`'s `zipfile` is the portable **UTF-8-aware** reader: it decodes a
 *     name as UTF-8 when bit 11 of the general-purpose flags is set — which
 *     `zipStore` always sets — so a Chinese member name must survive it, and it
 *     writes that exact name. This is the assertion that runs everywhere,
 *     `ubuntu-latest` included.
 *   - `ditto -x -k` is the extractor Apple ships, i.e. the path macOS / iOS
 *     actually use. It is kept as a **supplementary** check on darwin only: the
 *     main assertions never depend on it, and it is skipped when the binary is
 *     absent or not working. T960: the skip is **never silent** — the test
 *     prints `[export.test] darwin ditto 补充检查已跳过（原因：…）` (and
 *     `t.diagnostic`) whenever it does not run, because a guard whose evidence
 *     silently disappears is the same failure shape as an unrun suite.
 *
 * 排障（T960 · T947 自曝）：zip 成员名断言失败时，**先看 UTF-8 位（general
 * purpose flag 的 bit 11）是否被置上**，再怀疑 `zipStore`。未置该位的中文名
 * 会被老/非常规 `zipfile` 按 cp437 解码成乱码（这是我们要的语义，不是导出器
 * 坏了）；`zipStore` 固定置位，`python3` 的 `zipfile` 也只在 bit 11 为 1 时
 * 按 UTF-8 解码。先查位，再查导出器，能少绕一大圈。
 */
function writeZip(zipBytes) {
  const file = path.join(outDir, `bundle-${(writeZip.count = (writeZip.count ?? 0) + 1)}.zip`);
  writeFileSync(file, zipBytes);
  return file;
}

function unzip(zipBytes, flags, members = [], { binary = false } = {}) {
  const file = writeZip(zipBytes);
  return execFileSync('unzip', [...flags, file, ...members], {
    encoding: binary ? 'buffer' : 'utf8',
  });
}

/**
 * Extract every member into `target` with `python3`'s `zipfile`.
 *
 * `zipfile` reads the UTF-8 flag (bit 11) that `zipStore` sets, decodes the name
 * accordingly and writes exactly that name; extracting also runs each member's
 * CRC. It ships with every Linux CI image and with macOS, so the same assertion
 * means the same thing on both.
 */
function extractWithPython(zipBytes, target) {
  execFileSync(
    'python3',
    [
      '-c',
      [
        'import sys, zipfile',
        'zip_path, target = sys.argv[1], sys.argv[2]',
        'with zipfile.ZipFile(zip_path) as archive:',
        '    for info in archive.infolist():',
        '        archive.extract(info, target)',
      ].join('\n'),
      writeZip(zipBytes),
      target,
    ],
    { stdio: 'ignore' },
  );
}

/** Every member path under `target`, walked as plain relative names. */
function walkNames(target) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(target, '');
  return out.sort();
}

/** One member's raw bytes, read back through a UTF-8-aware extraction. */
function readMember(zipBytes, member) {
  const target = mkdtempSync(path.join(tmpdir(), 'nini-member-'));
  try {
    extractWithPython(zipBytes, target);
    return readFileSync(path.join(target, member));
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}

/** Every member path, decoded as UTF-8 by `python3`'s `zipfile`. */
function memberNames(zipBytes) {
  const target = mkdtempSync(path.join(tmpdir(), 'nini-unzip-'));
  try {
    extractWithPython(zipBytes, target);
    return walkNames(target);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}

let dittoStatusCache;
/**
 * Whether `ditto` can extract at all — probed once, with an archive that must
 * work. A missing `ditto` (every Linux box) or a broken one is simply "no extra
 * check"; it never decides whether the suite passes. T960: the cache also
 * carries the **reason**, so a skipped supplementary check is printed with its
 * cause instead of vanishing.
 */
function dittoStatus() {
  if (dittoStatusCache !== undefined) return dittoStatusCache;
  let usable = false;
  let reason = null;
  if (process.platform !== 'darwin') {
    reason = `platform ${process.platform}（ditto 只随 macOS 提供）`;
  } else {
    const target = mkdtempSync(path.join(tmpdir(), 'nini-ditto-probe-'));
    try {
      const probe = writeZip(
        zip.zipStore([{ name: 'probe.txt', bytes: new Uint8Array([0x2e]) }], NOW),
      );
      execFileSync('ditto', ['-x', '-k', probe, target], { stdio: 'ignore' });
      if (existsSync(path.join(target, 'probe.txt'))) usable = true;
      else reason = 'ditto 探测未解出 probe.txt';
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0] : String(error);
      reason = `ditto 探测失败：${message}`;
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  }
  dittoStatusCache = { usable, reason };
  return dittoStatusCache;
}

function dittoWorks() {
  return dittoStatus().usable;
}

/** T960 — the one-line notice printed when the supplementary check is skipped. */
function dittoSkipNotice(reason) {
  return `[export.test] darwin ditto 补充检查已跳过（原因：${reason ?? '未知'}）`;
}

/** Supplementary darwin-only view: what Apple's own extractor makes of it. */
function dittoMemberNames(zipBytes) {
  const target = mkdtempSync(path.join(tmpdir(), 'nini-ditto-'));
  try {
    execFileSync('ditto', ['-x', '-k', writeZip(zipBytes), target], { stdio: 'ignore' });
    return walkNames(target);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}

/* ---------------------------------------------------------------------- zip */

test('the archive is a real zip: unzip lists it, extracts it, keeps CJK names', (t) => {
  const chapter = Buffer.from('# 第 1 章\n\n雨声落在旧书脊上。\n', 'utf8');
  const work = Buffer.from('{"title":"雨夜书店"}\n', 'utf8');
  const bytes = zip.zipStore(
    [
      { name: 'work.json', bytes: new Uint8Array(work) },
      { name: 'chapters/ch-01.md', bytes: new Uint8Array(chapter) },
      { name: 'assets/封面.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    ],
    NOW,
  );

  assert.deepEqual(memberNames(bytes), ['assets/封面.png', 'chapters/ch-01.md', 'work.json']);

  const extracted = unzip(bytes, ['-p'], ['chapters/ch-01.md']);
  assert.equal(extracted, chapter.toString('utf8'), 'the stored bytes come back verbatim');

  // `unzip` 6.0 cannot address a non-ASCII member by name, so the binary member
  // is read back through the same UTF-8-aware extraction that proved the name.
  assert.deepEqual([...readMember(bytes, 'assets/封面.png')], [0x89, 0x50, 0x4e, 0x47]);

  // Supplementary, darwin only: Apple's own extractor must agree about the
  // names. The assertions above do not depend on it — `python3`'s `zipfile`
  // already proved them, and that is what runs on Linux CI. T960: a skip is
  // never silent — print why (platform / missing / broken ditto).
  const ditto = dittoStatus();
  if (ditto.usable) {
    assert.deepEqual(dittoMemberNames(bytes), [
      'assets/封面.png',
      'chapters/ch-01.md',
      'work.json',
    ]);
  } else {
    const notice = dittoSkipNotice(ditto.reason);
    console.log(notice);
    t.diagnostic(notice);
  }

  // `unzip -t` runs the CRC of every member: the header CRC must be right.
  assert.match(unzip(bytes, ['-t']), /No errors detected/);
  // A pre-1980 stamp must still produce a valid archive.
  assert.match(
    unzip(zip.zipStore([{ name: 'a.txt', bytes: new Uint8Array([65]) }], new Date(1970, 0, 1)), [
      '-t',
    ]),
    /No errors detected/,
  );
});

test('utf8Bytes covers 1/2/3/4-byte characters (Hermes has no TextEncoder)', () => {
  assert.deepEqual([...zip.utf8Bytes('A')], [0x41]);
  assert.deepEqual([...zip.utf8Bytes('é')], [0xc3, 0xa9]);
  assert.deepEqual([...zip.utf8Bytes('雨')], [0xe9, 0x9b, 0xa8]);
  assert.deepEqual([...zip.utf8Bytes('😀')], [0xf0, 0x9f, 0x98, 0x80]);
  assert.deepEqual([...zip.utf8Bytes('\ud800')], [0xef, 0xbf, 0xbd], 'a lone surrogate is U+FFFD');
});

test('crc32 matches the published vectors', () => {
  assert.equal(zip.crc32(new Uint8Array()), 0);
  assert.equal(zip.crc32(Buffer.from('hello')), 0x3610a686);
  assert.equal(zip.crc32(Buffer.from('123456789')), 0xcbf43926);
});

test('zipStamp clamps pre-1980 and stays inside the DOS fields', () => {
  const stamp = zip.zipStamp(new Date(1970, 0, 1, 0, 0, 0));
  assert.equal(stamp.date >> 9, 0, '1980 is the floor');
  assert.ok(stamp.time >= 0 && stamp.time <= 0xffff);
  const later = zip.zipStamp(NOW);
  assert.equal(later.date >> 9, 2026 - 1980);
  assert.equal((later.date >> 5) & 0x0f, 12, 'December');
  assert.equal(later.date & 0x1f, 13);
});

/* -------------------------------------------------------------------- paths */

test('a slug is exactly one safe path segment', () => {
  assert.equal(seal.slugSegment('book'), 'book');
  assert.equal(seal.slugSegment('my-book_2'), 'my-book_2');
  assert.equal(seal.slugSegment('雨夜书店'), '雨夜书店');

  for (const bad of ['', '..', '.', 'a/b', 'a\\b', '/abs', '../x', 'x/../y', '  pad', '\u0000nul']) {
    assert.equal(seal.slugSegment(bad), null, `slug ${JSON.stringify(bad)} must be refused`);
  }
  assert.equal(seal.slugSegment('x'.repeat(97)), null, '96 is the ceiling');
  assert.equal(seal.slugSegment(undefined), null);
  assert.equal(seal.slugSegment('a\u200bb'), null, 'a zero-width space would make the name lie');
});

test('business names are <slug>-<YYYYMMDD>, padded, in local time', () => {
  assert.equal(seal.exportStamp(NOW), STAMP);
  assert.equal(seal.exportStamp(new Date(2025, 0, 5, 12, 0, 0)), '20250105');
  assert.equal(seal.bundleDirName('book', NOW), `book-${STAMP}`);
  assert.equal(seal.bundleZipName('book', NOW), `book-${STAMP}.zip`);

  const name = seal.bundleZipName('雨夜书店', NOW);
  for (const banned of ['已发布', '已上架', '审核通过', 'published']) {
    assert.ok(!name.includes(banned), `the file name must not claim ${banned}`);
  }
});

/* --------------------------------------------------------------------- gate */

test('the gate degrades with a reason, and only an empty work is disabled', () => {
  const base = { files: 5, safeName: true, canRaw: true, relay: false, sharing: true };

  assert.deepEqual(seal.exportGate(base), { mode: 'bundle', disabled: false, reasonKey: null });

  const empty = seal.exportGate({ ...base, files: 0 });
  assert.equal(empty.mode, 'copy');
  assert.equal(empty.disabled, true, 'an empty work cannot export — a zip of nothing looks delivered');
  assert.equal(empty.reasonKey, 'creation.export.reason.empty');

  const unsafe = seal.exportGate({ ...base, safeName: false });
  assert.equal(unsafe.mode, 'copy');
  assert.equal(unsafe.disabled, false, 'a bad name degrades, it does not block the user');
  assert.equal(unsafe.reasonKey, 'creation.export.reason.name');

  assert.equal(seal.exportGate({ ...base, relay: true }).reasonKey, 'creation.export.reason.relay');
  assert.equal(seal.exportGate({ ...base, canRaw: false }).reasonKey, 'creation.export.reason.raw');
  assert.equal(
    seal.exportGate({ ...base, sharing: false }).reasonKey,
    'creation.export.reason.sharing',
  );

  // Reason order: relay beats a missing bit (it explains *why* the bytes are gone).
  assert.equal(
    seal.exportGate({ ...base, relay: true, canRaw: false }).reasonKey,
    'creation.export.reason.relay',
  );

  for (const key of [
    'creation.export.reason.empty',
    'creation.export.reason.name',
    'creation.export.reason.raw',
    'creation.export.reason.relay',
    'creation.export.reason.sharing',
  ]) {
    assert.ok(i18n.t(key).length > 20, `${key} needs a readable sentence`);
  }
});

/* --------------------------------------------------------------------- plan */

test('10 MiB is the ceiling: above skips, exactly 10 MiB fits, unknown sizes probe', () => {
  const limit = 10 * 1024 * 1024;
  const plan = seal.planSeal([
    { path: 'work.json', size: 120 },
    { path: 'assets/big.mp4', size: limit + 1 },
    { path: 'assets/exact.mp4', size: limit },
    { path: 'assets/unknown.bin' },
  ]);
  assert.deepEqual(
    plan.map((row) => [row.path, row.state]),
    [
      ['work.json', 'ok'],
      ['assets/big.mp4', 'too_large'],
      ['assets/exact.mp4', 'ok'],
      // No size ⇒ plan it, let the daemon answer 413 if it really is too big.
      ['assets/unknown.bin', 'ok'],
    ],
  );
  assert.equal(plan[3].size, null);
});

test('entries are deduplicated and can never point outside the work directory', () => {
  const entries = seal.bundleEntries([
    { path: 'work.json', size: 1 },
    { path: 'work.json', size: 1 },
    { path: '../escape.md', size: 1 },
    { path: '/etc/passwd', size: 1 },
    { path: 'a//b.md', size: 1 },
    { path: 'chapters/ch-01.md', size: 2 },
  ]);
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ['work.json', 'chapters/ch-01.md'],
  );
});

/* ------------------------------------------------------------------- report */

test('failed is not partial: the failure state never maps to the success copy', () => {
  const done = seal.sealReport([
    { path: 'a', state: 'ok' },
    { path: 'b', state: 'ok' },
  ]);
  assert.deepEqual(done, { total: 2, written: 2, skipped: 0, failed: [], complete: true });
  assert.deepEqual(seal.sealOutcome(done), { tone: 'done', key: 'creation.export.done' });

  const partial = seal.sealReport([
    { path: 'a', state: 'ok' },
    { path: 'b', state: 'too_large' },
  ]);
  assert.equal(partial.complete, false, 'a skipped file means the bundle is not "all"');
  assert.deepEqual(seal.sealOutcome(partial), { tone: 'partial', key: 'creation.export.partial' });

  const failed = seal.sealReport([
    { path: 'a', state: 'ok' },
    { path: 'chapters/ch-02.md', state: 'failed' },
  ]);
  const outcome = seal.sealOutcome(failed);
  assert.deepEqual(outcome, { tone: 'failed', key: 'creation.export.failed' });
  assert.deepEqual(failed.failed, ['chapters/ch-02.md']);

  // The whole point of T821: a failed run cannot borrow the success sentence.
  assert.notEqual(outcome.key, 'creation.export.done');
  assert.doesNotMatch(i18n.t(outcome.key), /已生成|完成|成功/);
  assert.match(i18n.t(outcome.key), /失败/);

  // Nothing written (every file skipped) is a partial, never a "done".
  const nothing = seal.sealReport([{ path: 'a', state: 'too_large' }]);
  assert.equal(seal.sealOutcome(nothing).tone, 'partial');
});

/* ---------------------------------------------------------------------- url */

test('files.raw URLs carry path + root, never the bearer, and refuse traversal', () => {
  const url = seal.rawFileUrl({
    baseUrl: 'http://192.168.1.10:4096/',
    path: 'nini-works/book/chapters/ch-01.md',
    root: '/Users/me/作品 目录',
  });
  assert.equal(
    url,
    'http://192.168.1.10:4096/api/files/raw?path=nini-works%2Fbook%2Fchapters%2Fch-01.md&root=%2FUsers%2Fme%2F%E4%BD%9C%E5%93%81%20%E7%9B%AE%E5%BD%95',
  );
  // T1052: the old expectation pinned `&token=abc123` into this string — the
  // exact thing that must never appear in a URL again. Asserting absence is what
  // makes this test guard the hole instead of hardening it.
  assert.doesNotMatch(url, /[?&]token=/, 'the daemon bearer must never enter a URL');
  assert.doesNotMatch(url, /%3Ftoken|token%3D/i, 'not even percent-encoded in the query');

  // …because it travels in a header instead.
  assert.deepEqual(seal.rawFileHeaders('abc123'), { Authorization: 'Bearer abc123' });
  assert.deepEqual(seal.rawFileHeaders(''), { Authorization: 'Bearer ' });
  assert.throws(
    () => seal.rawFileUrl({ baseUrl: 'http://x', path: '../etc/passwd', root: '/w' }),
    /unsafe export path/,
  );
});

/* ---------------------------------------------------------------- run (fake) */

/**
 * A filesystem + network double.
 *
 * `download` decides per file: `{ ok: true }` stores the fixture bytes,
 * `{ ok: false, status }` is a failure, and a missing fixture throws (which is the
 * "the port exploded" branch).
 */
function memoryPorts(options = {}) {
  const fixtures = options.fixtures ?? new Map();
  const stored = new Map();
  const zipChunks = [];
  const calls = [];
  const progress = [];
  const auths = [];
  let zipDeleted = false;

  return {
    calls,
    progress,
    auths,
    zipBytes: () => Buffer.concat(zipChunks),
    zipDeleted: () => zipDeleted,
    ports: {
      async prepare() {
        calls.push('prepare');
      },
      async download({ relative, url, headers }) {
        calls.push(`download:${relative}`);
        assert.match(url, /^http:\/\/daemon\/api\/files\/raw\?/, 'every byte goes through files.raw');
        assert.doesNotMatch(url, /[?&]token=/, 'no credential in the export URL');
        auths.push(headers?.Authorization);
        if (options.download) {
          const answer = options.download(relative);
          if (answer) return answer;
        }
        const fixture = fixtures.get(relative);
        if (!fixture) return { ok: false, status: 404, message: 'not_found' };
        stored.set(relative, fixture);
        return { ok: true, size: fixture.length };
      },
      async readBytes(relative) {
        if (options.readFails?.includes(relative)) throw new Error(`read ${relative} failed`);
        const bytes = stored.get(relative);
        assert.ok(bytes, `${relative} must be downloaded before it is read`);
        return bytes;
      },
      async appendZip(bytes) {
        zipChunks.push(Buffer.from(bytes));
      },
      async removeZip() {
        zipDeleted = true;
        zipChunks.length = 0;
      },
    },
  };
}

function fixtureSet() {
  return new Map([
    ['work.json', Buffer.from('{"title":"雨夜书店"}\n', 'utf8')],
    ['chapters/ch-01.md', Buffer.from('# 第 1 章\n\n雨声。\n', 'utf8')],
    ['assets/cover.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])],
  ]);
}

const runInput = (ports, overrides = {}) => ({
  files: [...fixtureSet().keys()].map((p) => ({ path: p })),
  urlFor: (relative) => `http://daemon/api/files/raw?path=nini-works/book/${relative}`,
  now: NOW,
  ports,
  ...overrides,
});

test('a full run downloads every file, ticks progress, and writes one readable zip', async () => {
  const fake = memoryPorts({ fixtures: fixtureSet() });
  const progress = [];
  const result = await runner.runSeal(
    runInput(fake.ports, { onProgress: (done, total) => progress.push(`${done}/${total}`) }),
  );

  assert.equal(result.zipWritten, true);
  assert.equal(result.rows.length, 3);
  assert.deepEqual(result.report, {
    total: 3,
    written: 3,
    skipped: 0,
    failed: [],
    complete: true,
  });
  assert.deepEqual(result.outcome, { tone: 'done', key: 'creation.export.done' });
  assert.deepEqual(progress, ['1/3', '2/3', '3/3'], '第 n/总数 after every file');
  assert.equal(fake.zipDeleted(), false);

  const bytes = fake.zipBytes();
  assert.deepEqual(memberNames(bytes), ['assets/cover.png', 'chapters/ch-01.md', 'work.json']);
  assert.equal(unzip(bytes, ['-p'], ['chapters/ch-01.md']), '# 第 1 章\n\n雨声。\n');
  assert.match(unzip(bytes, ['-t']), /No errors detected/);
});

test('every download in a bundle authenticates with a header, not a URL', async () => {
  const fake = memoryPorts({ fixtures: fixtureSet() });
  const result = await runner.runSeal(
    runInput(fake.ports, { headers: seal.rawFileHeaders('s3cret') }),
  );

  assert.equal(result.zipWritten, true);
  assert.equal(result.report.written, 3);
  // One header value, reused for every file: no per-file signing, no TTL budget.
  assert.deepEqual(fake.auths, ['Bearer s3cret', 'Bearer s3cret', 'Bearer s3cret']);
  for (const call of fake.calls.filter((c) => c.startsWith('download:'))) {
    assert.doesNotMatch(call, /token=/, 'a download step never names a credential');
  }
});

test('a file above the cap is skipped without crashing, and the rest still ships', async () => {
  const fake = memoryPorts({
    fixtures: fixtureSet(),
    // The tree knew the size: the runner must not even ask for the bytes.
    download: (relative) =>
      relative === 'assets/huge.bin' ? { ok: false, status: 413, message: 'file_too_large' } : null,
  });
  const result = await runner.runSeal(
    runInput(fake.ports, {
      files: [
        { path: 'work.json', size: 21 },
        { path: 'assets/huge.bin', size: 11 * 1024 * 1024 },
        { path: 'chapters/ch-01.md', size: 20 },
      ],
    }),
  );

  assert.equal(result.zipWritten, true);
  assert.equal(result.report.written, 2);
  assert.equal(result.report.skipped, 1);
  assert.equal(result.report.complete, false);
  assert.equal(result.outcome.tone, 'partial');
  assert.ok(
    !fake.calls.includes('download:assets/huge.bin'),
    'a size over the cap is skipped before any request',
  );
  assert.ok(!memberNames(fake.zipBytes()).includes('assets/huge.bin'));
});

test('an unknown size answered with 413 is the same skip, not a failure', async () => {
  const fake = memoryPorts({
    fixtures: fixtureSet(),
    download: (relative) =>
      relative === 'assets/unknown.bin' ? { ok: false, status: 413, message: 'response has status: 413' } : null,
  });
  const result = await runner.runSeal(
    runInput(fake.ports, {
      files: [
        { path: 'work.json' },
        { path: 'assets/unknown.bin' },
        { path: 'chapters/ch-01.md' },
      ],
    }),
  );
  assert.equal(result.rows.find((row) => row.path === 'assets/unknown.bin').state, 'too_large');
  assert.equal(result.report.failed.length, 0);
  assert.equal(result.zipWritten, true, 'a too-large file does not poison the bundle');
});

test('a failed download writes NO archive and reports failed', async () => {
  const fake = memoryPorts({
    fixtures: fixtureSet(),
    download: (relative) =>
      relative === 'chapters/ch-01.md'
        ? { ok: false, status: 500, message: 'response has status: 500' }
        : null,
  });
  const result = await runner.runSeal(runInput(fake.ports));

  assert.equal(result.zipWritten, false, 'nothing may be shared after a failure');
  assert.equal(result.rows.find((row) => row.path === 'chapters/ch-01.md').state, 'failed');
  assert.deepEqual(result.report.failed, ['chapters/ch-01.md']);
  assert.deepEqual(result.outcome, { tone: 'failed', key: 'creation.export.failed' });
  assert.equal(fake.zipDeleted(), true, 'the half-written zip is removed');
  assert.equal(fake.zipBytes().length, 0);
});

test('a 200 with zero bytes where the tree said 109 is a truncated read, not a file', async () => {
  // The daemon writes the headers before it streams the body, so a read error
  // after that point reaches the client as `200` + empty. That must be a failure
  // — otherwise the bundle silently ships an empty chapter.
  const fake = memoryPorts({ fixtures: fixtureSet() });
  const download = fake.ports.download;
  fake.ports.download = async (input) => {
    if (input.relative === 'chapters/ch-01.md') {
      fake.calls.push(`download:${input.relative}`);
      return { ok: true, size: 0 };
    }
    return await download(input);
  };
  const result = await runner.runSeal(
    runInput(fake.ports, {
      files: [
        { path: 'work.json', size: 21 },
        { path: 'chapters/ch-01.md', size: 109 },
      ],
    }),
  );
  assert.equal(result.zipWritten, false);
  assert.deepEqual(result.report.failed, ['chapters/ch-01.md']);
  assert.equal(result.outcome.tone, 'failed');
});

test('a network error (no status at all) is still a failure', async () => {
  const fake = memoryPorts({
    fixtures: fixtureSet(),
    download: (relative) =>
      relative === 'assets/cover.png'
        ? { ok: false, status: null, message: 'The network connection was lost.' }
        : null,
  });
  const result = await runner.runSeal(runInput(fake.ports));
  assert.equal(result.zipWritten, false);
  assert.equal(result.outcome.tone, 'failed');
});

test('a read error while appending drops the archive instead of shipping a stub', async () => {
  const fake = memoryPorts({
    fixtures: fixtureSet(),
    readFails: ['assets/cover.png'],
  });
  const result = await runner.runSeal(runInput(fake.ports));

  assert.equal(result.zipWritten, false);
  assert.equal(result.outcome.tone, 'failed');
  assert.ok(result.report.failed.includes('assets/cover.png'));
  assert.equal(fake.zipDeleted(), true);
});

test('30 chapters: progress reaches 30/30, and the zip holds all 30 files', async () => {
  const chapters = new Map();
  for (let index = 1; index <= 30; index += 1) {
    chapters.set(
      `chapters/ch-${String(index).padStart(2, '0')}.md`,
      Buffer.from(`# 第 ${index} 章\n\n正文 ${index}\n`, 'utf8'),
    );
  }
  const fake = memoryPorts({ fixtures: chapters });
  const progress = [];
  const result = await runner.runSeal(
    runInput(fake.ports, {
      files: [...chapters.keys()].map((p) => ({ path: p, size: chapters.get(p).length })),
      onProgress: (done, total) => progress.push(`${done}/${total}`),
    }),
  );

  assert.equal(progress[0], '1/30');
  assert.equal(progress.at(-1), '30/30');
  assert.equal(result.report.written, 30);
  assert.equal(result.zipWritten, true);
  assert.equal(memberNames(fake.zipBytes()).length, 30);
  assert.equal(unzip(fake.zipBytes(), ['-p'], ['chapters/ch-30.md']), '# 第 30 章\n\n正文 30\n');
  assert.match(unzip(fake.zipBytes(), ['-t']), /No errors detected/);
});

test('nothing to write (all files skipped) produces no archive at all', async () => {
  const fake = memoryPorts({ fixtures: new Map() });
  const result = await runner.runSeal(
    runInput(fake.ports, {
      files: [{ path: 'assets/a.bin', size: 20 * 1024 * 1024 }],
    }),
  );
  assert.equal(result.zipWritten, false);
  assert.equal(result.report.written, 0);
  assert.equal(result.report.skipped, 1);
  assert.deepEqual(result.outcome, { tone: 'partial', key: 'creation.export.partial' });
});

/* ------------------------------------------------------------------ wiring */

test('the screen drives the gate / progress / outcome, and never lies about success', () => {
  const screen = read('src/screens/CreationWorkScreen.tsx');
  const native = read('src/creation/seal-native.ts');

  assert.match(screen, /exportGate\(/);
  assert.match(screen, /sealWork\(/);
  assert.match(screen, /shareZip\(/);
  assert.match(screen, /sharingAvailable\(/);
  assert.match(screen, /testID="creation-export-progress"/, 'progress must be visible');
  assert.match(screen, /testID="creation-export-reason"/, 'the degradation reason must be visible');
  assert.match(screen, /testID="creation-export-outcome"/);
  assert.match(
    screen,
    /disabled=\{gate\.disabled \|\| sealing !== null\}/,
    'an empty work (or a run in flight) cannot be pressed',
  );
  // A failed outcome is drawn in the failure style, and the success key is not
  // computed on this screen at all — it comes from `sealOutcome`.
  assert.match(screen, /outcome\.tone === 'failed'/);
  assert.doesNotMatch(screen, /creation\.export\.done'/, 'the screen cannot hard-code success');
  assert.match(screen, /creation\.export\.shareDialog/, 'the share copy carries the AI label');

  // Only the adapter imports the native modules.
  assert.doesNotMatch(screen, /from 'expo-(file-system|sharing)'/);
  assert.match(native, /from 'expo-file-system'/);
  assert.match(native, /from 'expo-sharing'/);
  assert.match(native, /File\.downloadFileAsync/, 'bytes stream to disk, never base64 in memory');
  assert.match(
    native,
    /downloadFileAsync\(url, target, \{\s*headers,/,
    'the header reaches the SDK download call (DownloadOptions.headers)',
  );
  assert.match(native, /headers: rawFileHeaders\(input\.token\)/, 'the bearer travels in a header');
  assert.doesNotMatch(
    native,
    /token:\s*input\.token/,
    'the bearer is never handed to rawFileUrl (no ?token= on files.raw)',
  );
  assert.match(native, /target\.exists/, 'a partial Android download is deleted on failure');
});

test('export copy: no distribution claims, and the AI label is mandatory', () => {
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
  const keys = Object.keys(i18n.MESSAGES).filter((key) => key.startsWith('creation.export.'));
  assert.ok(keys.length >= 15, `expected the export copy set, got ${keys.length}`);

  for (const key of keys) {
    const entry = i18n.MESSAGES[key];
    assert.ok(entry.zh?.trim(), `${key} needs Chinese`);
    assert.ok(entry.en?.trim(), `${key} needs English`);
    assert.doesNotMatch(entry.en, CJK, `${key} has Chinese in its English value`);
    for (const banned of ['已发布', '已上架', '审核通过', 'published', '¥']) {
      assert.ok(!entry.zh.includes(banned), `${key} (zh) must not contain ${banned}`);
      assert.ok(!entry.en.toLowerCase().includes(banned), `${key} (en) must not contain ${banned}`);
    }
  }

  assert.match(i18n.t('creation.export.aiLabel'), /AI 生成内容/);
  assert.match(i18n.t('creation.export.shareDialog', { name: 'book-20261213.zip' }), /AI 生成内容/);
  assert.match(i18n.t('creation.export.shareDialog', { name: 'x.zip' }), /x\.zip/);

  i18n.setLang('en');
  assert.match(i18n.t('creation.export.shareDialog', { name: 'x.zip' }), /AI-generated content/);
  i18n.setLang('zh');
});

test('app.json registers expo-sharing and keeps expo.version pinned', () => {
  const app = JSON.parse(read('app.json'));
  assert.equal(app.expo.version, '1.0.0', 'expo.version is PINNED — the 软著 filing depends on it');
  assert.ok(
    app.expo.plugins.some((plugin) => plugin === 'expo-sharing' || plugin?.[0] === 'expo-sharing'),
    'the config plugin must be registered',
  );
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.dependencies['expo-sharing'], /^~58\./);
  assert.match(pkg.dependencies['expo-file-system'], /^~58\./);
});

test('no leftover state: the bundle lives under Paths.cache/seal', () => {
  const native = read('src/creation/seal-native.ts');
  assert.match(native, /new Directory\(Paths\.cache, SEAL_ROOT\)/);
  assert.match(native, /SEAL_ROOT = 'seal'/);
  assert.ok(!existsSync(path.join(appRoot, 'seal')), 'nothing may be written into the repo');
});


/* ------------------------------------------------------------------ T960 */

test('T960: ditto 跳过时给出可见的原因（不再静默），并把 cp437 陷阱写进排障注释', () => {
  // The notice names the skip explicitly and carries the reason.
  assert.equal(dittoWorks(), dittoStatus().usable);
  const notice = dittoSkipNotice('ditto 探测失败：boom');
  assert.match(notice, /已跳过/);
  assert.match(notice, /ditto 探测失败：boom/);
  assert.match(dittoSkipNotice(null), /未知/);

  // The source carries the troubleshooting note: read bit 11 first, then
  // suspect the exporter; never turn the supplementary check into an assert.
  const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.match(source, /先看 UTF-8 位（general[\s\S]{0,60}bit 11/);
  assert.match(source, /cp437/);
  assert.match(source, /const notice = dittoSkipNotice\(ditto\.reason\);/);
  assert.match(source, /t\.diagnostic\(notice\)/);
});
