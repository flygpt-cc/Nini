import path from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const SERVICE = 'http://127.0.0.1:4096';
const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Array form with anchored regexes: `@nini/client-data` must not swallow the
    // `…/storage-sqlite` and `…/sqlite` subpaths (an object alias is a plain
    // prefix replacement and turned the subpath import into `index.ts/storage-sqlite`).
    alias: [
      // T648: the desktop store. `storage-sqlite` is the platform-neutral half
      // (`SqliteStorage` only knows `SqlExecutor`), so the webview bundle can
      // include it; the package's `./sqlite` entry is Node-only (`node:sqlite`)
      // and is aliased too, but only ever imported as a *type*.
      {
        find: /^@nini\/client-data\/storage-sqlite$/,
        replacement: path.join(
          REPO_ROOT,
          'packages/nini-client-data/src/infrastructure/storage-sqlite.ts',
        ),
      },
      {
        find: /^@nini\/client-data\/sqlite$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-client-data/src/entries/sqlite-node.ts'),
      },
      // T652: the `SqlExecutor` *seam* (`sqlite/executor.ts`) on its own — the
      // OPFS executor implements it, and the module has no imports of its own,
      // so a web bundle may hold it. `…/sqlite` above is the Node entry and must
      // stay type-only.
      {
        find: /^@nini\/client-data\/sqlite\/executor$/,
        replacement: path.join(
          REPO_ROOT,
          'packages/nini-client-data/src/infrastructure/sqlite/executor.ts',
        ),
      },
      // The SDK is a workspace package; the lockfile is frozen, so resolve the
      // source directly (tsconfig `paths` mirrors this for `tsc --noEmit`).
      {
        find: /^@nini\/sdk-ts$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-sdk-ts/src/index.ts'),
      },
      // Shadow data layer (§11 slice 6). Imported dynamically, so it stays a
      // separate chunk that never loads while the switch is off.
      {
        find: /^@nini\/client-data$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-client-data/src/index.ts'),
      },
    ],
  },
  // T652: SQLite WASM loads its `.wasm` (and, for the `opfs` VFS, a proxy
  // script) through `new URL(…, import.meta.url)`. esbuild's dep pre-bundling
  // rewrites those URLs into paths that only exist inside `node_modules`, so the
  // dev server must leave the package alone; the production build handles it
  // through Vite's own asset pipeline.
  optimizeDeps: {
    exclude: ['@sqlite.org/sqlite-wasm'],
  },
  worker: {
    // `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`:
    // the SQLite worker is a module worker, and the emitted chunk must stay one.
    format: 'es',
  },
  server: {
    port: 5173,
    strictPort: true,
    // The console imports the SDK from outside apps/web.
    fs: { allow: [REPO_ROOT] },
    // Same-origin dev: leave the service address empty in the connect form and
    // the console will talk to the service through these proxies.
    proxy: {
      '/health': { target: SERVICE, changeOrigin: true },
      '/api': { target: SERVICE, changeOrigin: true, ws: true },
      '/ws': { target: SERVICE, changeOrigin: true, ws: true },
    },
  },
  preview: {
    port: 5173,
    strictPort: true,
  },
});
