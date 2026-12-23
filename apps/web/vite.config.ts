import path from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const SERVICE = 'http://127.0.0.1:4096';
const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');

export default defineConfig({
  plugins: [react()],
  build: {
    // T1341: Vite 8's default target is `baseline-widely-available`
    // (`safari16.4` + `chrome111` + …). Intel Macs still on older macOS ship an
    // older WKWebView; the module bundle then fails to parse and the window is
    // a silent white screen. Pin the build to Safari 14 / ES2020 (macOS 11 is
    // the bundle's minimum system version) so the JS is lowered instead of
    // relying on syntax newer than the webview. CSS target is pinned the same
    // way; runtime APIs missing from Safari 14 are filled by `src/lib/polyfills.ts`.
    target: ['es2020', 'safari14', 'ios14', 'chrome87', 'firefox78', 'edge88'],
    cssTarget: ['safari14', 'ios14', 'chrome87', 'firefox78', 'edge88'],
  },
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
      // T772：游戏运行时与 8 个内置包（App 与 Web 共用同一份源码）。`/packs`
      // 必须先匹配，否则会被根别名吞掉。
      {
        find: /^@nini\/game-runtime\/packs$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-game-runtime/src/packs/index.ts'),
      },
      {
        find: /^@nini\/game-runtime$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-game-runtime/src/index.ts'),
      },
      // T775：创作产线（作品契约 / prompt / 估算 / 媒体编排）App 与 Web 共用同一份
      // 源码；锁文件是冻结的，所以按源入口解析（tsconfig `paths` 镜像这一条）。
      {
        find: /^@nini\/creative$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-creative/src/index.ts'),
      },
      // C100-010：经典 100（内核 + 目录 + 存储 + hostbridge）与 Web 壳共用同一份
      // 源码；同 @nini/creative，按源入口解析（tsconfig `paths` 镜像这一条）。
      {
        find: /^@nini\/classic-games$/,
        replacement: path.join(REPO_ROOT, 'packages/nini-classic-games/src/index.ts'),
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
