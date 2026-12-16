import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// The dev server proxies to the API server started by `npm run dev`. Both read
// PORT, so changing it moves the server and the proxy together. The server
// listens on 127.0.0.1 only; "localhost" may resolve to ::1 and miss it.
const serverOrigin = `http://127.0.0.1:${process.env.PORT ?? '3000'}`;

/**
 * The build redistributes code of these packages (MediaPipe's JS and Wasm,
 * ghostty-web's JS and Wasm), so it carries their LICENSE and NOTICE files
 * along, under licenses/. MediaPipe's NOTICE lists the third-party code
 * compiled into its Wasm.
 */
function bundledLicenses(): Plugin {
  const require = createRequire(import.meta.url);
  const packages = ['@mediapipe/tasks-vision', 'ghostty-web'];
  return {
    name: 'bundled-licenses',
    apply: 'build',
    generateBundle() {
      for (const name of packages) {
        // Some packages do not export package.json; find the package root
        // from its main entry instead.
        let dir = path.dirname(require.resolve(name));
        while (!fs.existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
        for (const file of ['LICENSE', 'NOTICE']) {
          const source = path.join(dir, file);
          if (!fs.existsSync(source)) continue;
          this.emitFile({ type: 'asset', fileName: `licenses/${name}/${file}`, source: fs.readFileSync(source) });
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [bundledLicenses()],
  root: '.',
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws/session': { target: serverOrigin, ws: true },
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
