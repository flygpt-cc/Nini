import path from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const SERVICE = 'http://127.0.0.1:4096';
const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../..');

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // The SDK is a workspace package; the lockfile is frozen, so resolve the
      // source directly (tsconfig `paths` mirrors this for `tsc --noEmit`).
      '@nini/sdk-ts': path.join(REPO_ROOT, 'packages/nini-sdk-ts/src/index.ts'),
      // Shadow data layer (§11 slice 6). Imported dynamically, so it stays a
      // separate chunk that never loads while the switch is off.
      '@nini/client-data': path.join(REPO_ROOT, 'packages/nini-client-data/src/index.ts'),
    },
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
