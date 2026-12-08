import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { fileURLToPath, URL } from 'node:url';

/**
 * The console is served by the loopback Admin app (3334) in production, so the
 * build output stays at `web/dist` with a root base path. During `npm run dev`
 * every Admin API call is proxied to 3334 — the Gateway port (3333) never sees
 * a single management request.
 */
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5334,
    strictPort: false,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3334',
        changeOrigin: false,
      },
      '/review': {
        target: 'http://127.0.0.1:3334',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
});