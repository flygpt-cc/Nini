import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const SERVICE = 'http://127.0.0.1:4096';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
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
