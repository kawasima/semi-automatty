import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
  server: {
    port: 5173,
    proxy: {
      '/ws/terminal': {
        target: 'http://localhost:3000',
        ws: true,
      },
      '/ws/control': {
        target: 'http://localhost:3000',
        ws: true,
      },
      '/api': {
        target: 'http://localhost:3000',
      },
    },
  },
  optimizeDeps: {
    exclude: ['ghostty-web'],
  },
  build: {
    outDir: 'dist',
  },
});
