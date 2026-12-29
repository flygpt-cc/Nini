#!/usr/bin/env node
/**
 * Build the classic-100 game SPA.
 *
 * Source: `packages/nini-classic-games/src/shell/web/` (main.ts + index.html +
 * style.css). Output: `apps/web/public/games/classic/` —
 *   index.html, app.js, app.css, chunks/<game>-<hash>.js (on-demand per game),
 *   manifest.json (per-file raw/gzip sizes, the build report the size test reads).
 *
 * Run: `pnpm -C apps/web run build:classic` (after changing the SPA or a game).
 * The artifact is committed under `public/`, so a plain `vite build` ships it.
 */
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');
const REPO = path.resolve(APP, '../..');
const SPA_SRC = path.join(REPO, 'packages/nini-classic-games/src/shell/web');
const OUT = path.join(APP, 'public/games/classic');

export async function buildClassicGames(outDir = OUT) {
  mkdirSync(outDir, { recursive: true });
  await build({
    configFile: false,
    root: SPA_SRC,
    publicDir: false,
    logLevel: 'warn',
    mode: 'production',
    build: {
      outDir,
      emptyOutDir: true,
      target: ['es2020', 'safari14', 'ios14', 'chrome87', 'firefox78', 'edge88'],
      minify: true,
      cssMinify: true,
      reportCompressedSize: false,
      modulePreload: false,
      rollupOptions: {
        input: { main: path.join(SPA_SRC, 'main.ts') },
        preserveEntrySignatures: false,
        output: {
          format: 'es',
          entryFileNames: 'app.js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: (info) => {
            const name = info.names?.[0] ?? info.name ?? '';
            return name.endsWith('.css') ? 'app.css' : 'assets/[name]-[hash][extname]';
          },
        },
      },
    },
  });
  copyFileSync(path.join(SPA_SRC, 'index.html'), path.join(outDir, 'index.html'));
  const manifest = writeManifest(outDir);
  return manifest;
}

/** Walk the output dir, measure raw + gzip, and tag the per-game chunks. */
export function writeManifest(outDir) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      // manifest.json is the report, not an artifact: listing it would mean
      // measuring the file against its own numbers, and that fixed point can
      // oscillate (same byte count, gzip length flipping between two values).
      if (rel === 'manifest.json') continue;
      if (statSync(abs).isDirectory()) walk(abs, rel);
      else {
        const buf = readFileSync(abs);
        files.push({ file: rel, bytes: buf.length, gzip: gzipSync(buf, { level: 9 }).length });
      }
    }
  };
  walk(outDir, '');
  // Only the loader map's ids are games: Vite also emits shared chunks (e.g.
  // `rng`) that a game imports, and those must not be reported as games.
  const loaderIds = new Set(
    [
      ...readFileSync(path.join(SPA_SRC, 'main.ts'), 'utf8').matchAll(
        /^ {2}(?:'([^']+)'|([a-z0-9-]+)): async \(\) => \{$/gm,
      ),
    ].map((m) => m[1] ?? m[2]),
  );
  const games = {};
  for (const f of files) {
    const m = /^chunks\/([a-z0-9-]+)-[A-Za-z0-9_-]+\.js$/.exec(f.file);
    if (m && loaderIds.has(m[1])) games[m[1]] = { file: f.file, bytes: f.bytes, gzip: f.gzip };
  }
  const manifest = {
    builtBy: 'apps/web/scripts/build-classic-games.mjs',
    entry: 'app.js',
    html: 'index.html',
    css: 'app.css',
    games,
    files,
  };
  const manifestPath = path.join(outDir, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const m = await buildClassicGames();
  const kb = (n) => `${(n / 1024).toFixed(2)} KB`;
  console.log(`classic SPA → ${path.relative(REPO, OUT)}`);
  for (const f of m.files)
    console.log(
      `  ${f.file.padEnd(40)} ${kb(f.bytes).padStart(10)} raw  ${kb(f.gzip).padStart(10)} gzip`,
    );
}
