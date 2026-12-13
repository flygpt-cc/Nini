#!/usr/bin/env node
/**
 * `scripts/test-all.mjs` — run every workspace package's `test` script so that
 * one red package (or one red file) cannot hide the next one.
 *
 *     node scripts/test-all.mjs            # what CI runs (via `pnpm test`)
 *     node scripts/test-all.mjs --verbose  # + one line per test file
 *     node scripts/test-all.mjs --filter web --concurrency 1
 *     node scripts/test-all.mjs --filter web --filter mobile   # union
 *
 * Why not the one-line fix?
 * -------------------------
 * `pnpm -r --if-present run test` bails at the first failing *package*
 * (`ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`) and, worse, kills the packages that were
 * already in flight: measured on 325f6a3d, one run executed 4 of 7 packages and
 * `apps/web` / `apps/mobile` were terminated at 51/126 and 94/105 files. Fixing
 * that costs one flag — `pnpm --no-bail -r --if-present run test` (documented:
 * "Continue running the remaining matched scripts even if one of them fails.
 * The command still exits with a non-zero exit code if any script failed." and
 * measured: 8/8 packages ran, both failing packages named, exit 1).
 *
 * `--no-bail` is still not enough for this repo, because every package's `test`
 * script is a `&&` chain of `node scripts/*.test.mjs`: one red file inside
 * `@nini/client-data` stops the remaining 6 files of that same package, so the
 * *second* red file costs another push → CI → wait round trip, exactly the
 * bandwidth this ticket is about. It also cannot answer "did every test file on
 * disk actually run?" — and two files (`apps/web/scripts/copy.test.mjs`,
 * `apps/mobile/scripts/boot-anchor.test.mjs`) are on disk yet wired into no
 * script at all today, which is precisely the "all green but something did not
 * run" shape.
 *
 * So this runner does the per-file layer itself, and nothing else:
 *
 *   * the package list and each package's step list come from
 *     `pnpm-workspace.yaml` + that package's own `test` script — the runner
 *     never hard-codes a file list, and an unrecognised step is a hard failure
 *     rather than a silent skip;
 *   * every step is invoked exactly as the chain would invoke it (`node
 *     <file>` with cwd = package dir, `tsc …` for the type check), just one
 *     process per file, so a red file costs one line instead of the rest of the
 *     package;
 *   * each package reports `ran/disk` for its `.test.mjs` files and the runner
 *     fails when those differ — a green run that executed fewer files than the
 *     disk holds is not green;
 *   * the summary is a table of package → typecheck / files / cases / time, so
 *     "which packages are red and how many in each" is one glance.
 *
 * Deliberately not done here: no workspace graph (no package depends on another
 * `@nini/*` package for its tests — verified, so pnpm's topological order buys
 * nothing), no output filtering of passing files' logs (`--verbose` keeps
 * them), no retries. Failures print their captured output, because that is the
 * only thing a red file is useful for.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const DEFAULT_CONCURRENCY = 4; // pnpm's own default for `-r`
const DEFAULT_FILE_TIMEOUT_MS = 300_000; // a hung file must not eat the whole job
const FAILURE_OUTPUT_LINES = 80;

// ---------------------------------------------------------------- cli options

function parseArgs(argv) {
  const opts = {
    concurrency: DEFAULT_CONCURRENCY,
    verbose: false,
    filters: [],
    fileTimeoutMs: DEFAULT_FILE_TIMEOUT_MS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verbose' || arg === '-v') opts.verbose = true;
    else if (arg === '--concurrency' || arg === '-c') opts.concurrency = Number(argv[++i]);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.split('=')[1]);
    else if (arg === '--filter' || arg === '-f') opts.filters.push(argv[++i]);
    else if (arg.startsWith('--filter=')) opts.filters.push(arg.split('=')[1]);
    else if (arg === '--file-timeout') opts.fileTimeoutMs = Number(argv[++i]) * 1000;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'usage: node scripts/test-all.mjs [--verbose] [--concurrency N] [--filter text]...\n',
      );
      process.exit(0);
    } else throw new Error(`unknown option: ${arg}`);
  }
  if (!Number.isFinite(opts.concurrency) || opts.concurrency < 1) opts.concurrency = 1;
  return opts;
}

// ------------------------------------------------------------ workspace scan

/** Minimal `pnpm-workspace.yaml` reader: only the `packages:` list is needed. */
function workspacePatterns(root) {
  const file = join(root, 'pnpm-workspace.yaml');
  const lines = readFileSync(file, 'utf8').split('\n');
  const patterns = [];
  let inPackages = false;
  for (const line of lines) {
    if (/^packages\s*:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      const match = /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(?:#.*)?$/.exec(line);
      if (match) patterns.push(match[1]);
      else if (!/^\s*(?:#.*)?$/.test(line)) inPackages = false;
    }
  }
  return patterns;
}

/** Expand `apps/*` style patterns into directories that hold a package.json. */
function workspaceDirs(root, patterns) {
  const positive = patterns.filter((p) => !p.startsWith('!'));
  const negative = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  const dirs = new Set();
  for (const pattern of positive) {
    if (!pattern.includes('*')) {
      if (existsSync(join(root, pattern, 'package.json'))) dirs.add(pattern);
      continue;
    }
    const [head, tail] = pattern.split('*');
    const parent = join(root, head);
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent)) {
      const rel = `${head}${entry}${tail}`;
      if (existsSync(join(root, rel, 'package.json'))) dirs.add(rel);
    }
  }
  for (const pattern of negative) {
    const re = new RegExp(
      `^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')}$`,
    );
    for (const dir of [...dirs]) if (re.test(dir)) dirs.delete(dir);
  }
  return [...dirs].sort();
}

// ------------------------------------------------------------- script parsing

/** Split `a && b && c` on `&&`, but not inside quotes. */
function splitSteps(script) {
  const steps = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '&' && script[i + 1] === '&') {
      steps.push(current);
      current = '';
      i += 1;
    } else current += ch;
  }
  steps.push(current);
  return steps.map((s) => s.trim()).filter(Boolean);
}

/** Split one step into argv, honouring quotes (the scripts only use plain paths). */
function tokenize(step) {
  const tokens = [];
  let current = '';
  let quote = null;
  let has = false;
  for (const ch of step) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || current) tokens.push(current);
      current = '';
      has = false;
    } else current += ch;
  }
  if (has || current) tokens.push(current);
  return tokens;
}

/**
 * Classify a package's `test` script into the type check and the test entries.
 * Anything that is neither `tsc …` nor `node …` is reported as unsupported: a
 * runner that silently skips a step would recreate the bug it exists to fix.
 */
function parseTestScript(script) {
  const typechecks = [];
  const entries = [];
  const unsupported = [];
  for (const step of splitSteps(script)) {
    const tokens = tokenize(step);
    if (tokens[0] === 'tsc') typechecks.push(tokens);
    else if (tokens[0] === 'node') entries.push({ command: tokens[0], args: tokens.slice(1) });
    else unsupported.push(step);
  }
  return { typechecks, entries, unsupported };
}

const isTestFile = (entry) => entry.args.some((a) => a.endsWith('.test.mjs'));

function testFilesOnDisk(dir) {
  const scriptsDir = join(dir, 'scripts');
  if (!existsSync(scriptsDir)) return [];
  const found = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.test.mjs')) found.push(relative(dir, full).split(sep).join('/'));
    }
  };
  walk(scriptsDir);
  return found.sort();
}

// ------------------------------------------------------------------ execution

function resolveBin(root, dir, name) {
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  for (const base of [dir, root]) {
    const candidate = join(base, 'node_modules', '.bin', `${name}${suffix}`);
    if (existsSync(candidate)) return candidate;
  }
  return `${name}${suffix}`;
}

function runOne({ command, args, cwd, env, timeoutMs }) {
  return new Promise((resolveRun) => {
    const started = process.hrtime.bigint();
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, timeoutMs)
        : null;
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      resolveRun({
        code: 1,
        output: `${stdout}${stderr}${error.message}`,
        timedOut,
        ms: Number(process.hrtime.bigint() - started) / 1e6,
      });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolveRun({
        code: code === null ? 1 : code,
        output: `${stdout}${stderr}`,
        timedOut,
        ms: Number(process.hrtime.bigint() - started) / 1e6,
      });
    });
  });
}

// Built from a code point so the source carries no literal control character.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** node:test prints one `ℹ tests/pass/fail` block per file; sum them per package. */
function caseCounts(output) {
  const plain = output.replace(ANSI, '');
  const pick = (label) => {
    const matches = [...plain.matchAll(new RegExp(`ℹ ${label} (\\d+)`, 'g'))];
    return matches.length ? matches.reduce((sum, m) => sum + Number(m[1]), 0) : null;
  };
  const passed = pick('pass');
  const failed = pick('fail');
  if (passed === null && failed === null) return null;
  return { passed: passed ?? 0, failed: failed ?? 0 };
}

function failureDetail(output) {
  const plain = output.replace(ANSI, '').trimEnd();
  const lines = plain.split('\n');
  const tail = lines.length > FAILURE_OUTPUT_LINES ? lines.slice(-FAILURE_OUTPUT_LINES) : lines;
  return tail.map((line) => `      ${line}`).join('\n');
}

// --------------------------------------------------------------------- main

async function runPackage(pkg, opts) {
  const started = Date.now();
  const dir = join(ROOT, pkg.rel);
  const parsed = parseTestScript(pkg.script);
  const disk = testFilesOnDisk(dir);
  const wiredEntries = parsed.entries.filter(isTestFile);
  const extraEntries = parsed.entries.filter((e) => !isTestFile(e));
  const wiredFiles = new Set(
    wiredEntries.flatMap((e) => e.args.filter((a) => a.endsWith('.test.mjs'))),
  );
  const orphans = disk.filter((file) => !wiredFiles.has(file));
  const dangling = [...wiredFiles].filter((file) => !existsSync(join(dir, file)));

  const env = {
    ...process.env,
    PATH: [
      join(dir, 'node_modules', '.bin'),
      join(ROOT, 'node_modules', '.bin'),
      process.env.PATH,
    ].join(delimiter),
    npm_lifecycle_event: 'test',
    npm_lifecycle_script: pkg.script,
    npm_package_name: pkg.name,
    npm_package_version: pkg.version,
  };

  const result = {
    name: pkg.name,
    rel: pkg.rel,
    typecheck: parsed.typechecks.length > 0 ? 'ok' : '—',
    files: { ran: 0, disk: disk.length, extra: extraEntries.length },
    cases: { passed: 0, failed: 0, known: 0 },
    failedFiles: [],
    orphans,
    dangling,
    unsupported: parsed.unsupported,
    ms: 0,
  };

  for (const tokens of parsed.typechecks) {
    const run = await runOne({
      command: resolveBin(ROOT, dir, tokens[0]),
      args: tokens.slice(1),
      cwd: dir,
      env,
      timeoutMs: opts.fileTimeoutMs,
    });
    if (run.code !== 0) {
      result.typecheck = 'FAIL';
      result.failedFiles.push({ label: `tsc (${tokens.slice(1).join(' ')})`, output: run.output });
      if (opts.verbose) process.stdout.write(`  ✖ ${pkg.name} typecheck\n`);
    } else if (opts.verbose) {
      process.stdout.write(`  ✔ ${pkg.name} typecheck (${(run.ms / 1000).toFixed(1)}s)\n`);
    }
  }

  // Script order first (that is the order a human reads it in), orphans last.
  const queue = [
    ...wiredEntries.map((entry) => entry.args[0]),
    ...extraEntries.map((entry) => entry.args[0]),
    ...orphans,
  ];
  for (const file of queue) {
    const run = await runOne({
      command: process.execPath,
      args: [file],
      cwd: dir,
      env,
      timeoutMs: opts.fileTimeoutMs,
    });
    const isTestMjs = file.endsWith('.test.mjs');
    if (isTestMjs) result.files.ran += 1;
    const counts = caseCounts(run.output);
    if (counts) {
      result.cases.passed += counts.passed;
      result.cases.failed += counts.failed;
      result.cases.known += 1;
    }
    const failed = run.code !== 0;
    if (!failed && opts.verbose) {
      process.stdout.write(`  ✔ ${file} (${(run.ms / 1000).toFixed(1)}s)\n`);
    }
    if (failed) {
      result.failedFiles.push({
        label: `${file}${run.timedOut ? ' (timed out)' : ''}`,
        output: run.output,
      });
      process.stdout.write(`  ✖ ${pkg.name} :: ${file}\n`);
    }
  }

  result.ms = Date.now() - started;
  const countMismatch = result.files.ran !== result.files.disk || dangling.length > 0;
  result.ok =
    result.typecheck !== 'FAIL' &&
    result.failedFiles.length === 0 &&
    result.unsupported.length === 0 &&
    !countMismatch;
  return result;
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: size }, async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

function pad(text, width) {
  const value = String(text);
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function padLeft(text, width) {
  const value = String(text);
  return value.length >= width ? value : ' '.repeat(width - value.length) + value;
}

function printTable(results) {
  const width = Math.max(12, ...results.map((r) => r.name.length));
  process.stdout.write('\n');
  process.stdout.write(
    `${pad('package', width)}  ${pad('typecheck', 9)}  ${padLeft('files', 11)}  ` +
      `${padLeft('cases', 13)}  ${padLeft('time', 8)}  result\n`,
  );
  process.stdout.write(
    `${'-'.repeat(width)}  ${'-'.repeat(9)}  ${'-'.repeat(11)}  ${'-'.repeat(13)}  ${'-'.repeat(8)}  ------\n`,
  );
  for (const r of results) {
    const files = `${r.files.ran}/${r.files.disk}${r.files.extra ? `+${r.files.extra}` : ''}`;
    const cases = r.cases.known
      ? `${r.cases.passed}/${r.cases.passed + r.cases.failed}`
      : `${r.failedFiles.length ? '?' : '—'}`;
    const status = r.ok ? 'PASS' : 'FAIL';
    process.stdout.write(
      `${pad(r.name, width)}  ${pad(r.typecheck, 9)}  ${padLeft(files, 11)}  ` +
        `${padLeft(cases, 13)}  ${padLeft(`${(r.ms / 1000).toFixed(1)}s`, 8)}  ${status}\n`,
    );
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dirs = workspaceDirs(ROOT, workspacePatterns(ROOT));
  const packages = [];
  for (const rel of dirs) {
    const manifest = JSON.parse(readFileSync(join(ROOT, rel, 'package.json'), 'utf8'));
    if (!manifest.scripts?.test) continue; // --if-present semantics
    const haystack = `${manifest.name} ${rel}`;
    if (opts.filters.length > 0 && !opts.filters.some((f) => haystack.includes(f))) continue;
    packages.push({
      rel,
      name: manifest.name,
      version: manifest.version,
      script: manifest.scripts.test,
    });
  }
  if (packages.length === 0) {
    process.stdout.write('no workspace package has a `test` script\n');
    process.exit(1);
  }

  const wallStart = Date.now();
  process.stdout.write(
    `workspace tests: ${packages.length} package(s), concurrency ${opts.concurrency}\n`,
  );
  const results = await pool(packages, opts.concurrency, (pkg) => runPackage(pkg, opts));

  printTable(results);

  const failures = results.filter((r) => !r.ok);
  for (const r of failures) {
    process.stdout.write(
      `\n${r.name} (${r.rel}) — ${r.failedFiles.length} failing step(s)` +
        `${r.unsupported.length > 0 ? `, ${r.unsupported.length} unsupported step(s)` : ''}\n`,
    );
    if (r.unsupported.length > 0) {
      process.stdout.write(
        `  unsupported step(s) in the test script, cannot verify coverage:\n${r.unsupported
          .map((s) => `    ${s}`)
          .join('\n')}\n`,
      );
    }
    if (r.dangling.length > 0) {
      process.stdout.write(
        `  referenced but missing on disk:\n${r.dangling.map((f) => `    ${f}`).join('\n')}\n`,
      );
    }
    if (r.files.ran !== r.files.disk) {
      process.stdout.write(
        `  coverage: ${r.files.ran} .test.mjs file(s) executed against ${r.files.disk} on disk ` +
          '- the green part of this package does not cover the disk\n',
      );
    }
    for (const failure of r.failedFiles) {
      process.stdout.write(`\n  ✖ ${failure.label}\n${failureDetail(failure.output)}\n`);
    }
  }

  const orphans = results.flatMap((r) => r.orphans.map((file) => `${r.rel}/${file}`));
  if (orphans.length > 0) {
    process.stdout.write(
      `\nnote: ${orphans.length} test file(s) are not referenced by any package.json ` +
        `\`test\` script and were run anyway (wire them in, or they only run here):\n` +
        `${orphans.map((f) => `  ${f}`).join('\n')}\n`,
    );
  }

  const ran = results.reduce((sum, r) => sum + r.files.ran, 0);
  const disk = results.reduce((sum, r) => sum + r.files.disk, 0);
  const passed = results.reduce((sum, r) => sum + r.cases.passed, 0);
  const failed = results.reduce((sum, r) => sum + r.cases.failed, 0);
  const wall = ((Date.now() - wallStart) / 1000).toFixed(1);

  process.stdout.write(
    `\n${results.length - failures.length}/${results.length} packages passed · ` +
      `${ran}/${disk} .test.mjs files executed · cases pass ${passed} fail ${failed} · ` +
      `${wall}s\n`,
  );
  if (failures.length > 0) {
    process.stdout.write(
      `FAILED packages (${failures.length}): ${failures.map((r) => `${r.name} (${r.failedFiles.length})`).join(', ')}\n`,
    );
    process.exit(1);
  }
}

await main();
