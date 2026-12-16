import { defineConfig } from 'vite';

// The dev server proxies to the API server started by `npm run dev`. Both read
// PORT, so changing it moves the server and the proxy together. The server
// listens on 127.0.0.1 only; "localhost" may resolve to ::1 and miss it.
const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? '3000'}`;

export default defineConfig({
  root: '.',
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws/terminal': { target: serverOrigin, ws: true },
      '/ws/control': { target: serverOrigin, ws: true },
      '/api': { target: serverOrigin },
    },
  },
  optimizeDeps: {
    exclude: ['ghostty-web'],
  },
  build: {
    outDir: 'dist',
    // Supported browsers, stated here instead of inherited from Vite's
    // default (which changes between major versions). Keep in sync with
    // "Supported browsers" in README.md.
    target: ['chrome111', 'edge111', 'firefox114', 'safari16.4'],
  },
});
