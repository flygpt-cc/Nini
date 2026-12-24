#!/usr/bin/env node
/**
 * Runs every `scripts/specs/*.spec.mjs` file through `node --test` in one child.
 *
 * Why a wrapper instead of `node --test scripts/specs/*.spec.mjs` in the `test`
 * script: `scripts/test-all.mjs` (the repo's package runner) reads the script as
 * a chain of `node <file>` steps and counts `.test.mjs` files; a `node --test`
 * step makes `--test` the file argument, so the specs never ran and the
 * file-coverage check saw fewer files executed than on disk. A plain
 * `node scripts/run-specs.mjs` step keeps that accounting honest.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SPEC_DIR = join(HERE, 'specs');
const specs = readdirSync(SPEC_DIR)
  .filter((name) => name.endsWith('.spec.mjs'))
  .sort()
  .map((name) => join('scripts', 'specs', name));

if (specs.length === 0) {
  console.error('run-specs: no scripts/specs/*.spec.mjs files found');
  process.exit(1);
}

const run = spawnSync(process.execPath, ['--test', ...specs], { stdio: 'inherit' });
process.exit(run.status ?? 1);
