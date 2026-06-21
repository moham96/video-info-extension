import { defineConfig } from 'vite';
import { crx } from '@crxjs/vite-plugin';
import manifest from './src/manifest';

export default defineConfig(({ mode }) => ({
  plugins: [crx({ manifest })],
  build: {
    target: 'esnext',
    // No source maps in production: they bloat the published package, expose
    // source, and trigger "missing sourcemap" warnings in users' devtools.
    sourcemap: mode !== 'production',
    rollupOptions: {
      output: {
        chunkFileNames: 'assets/[name]-[hash].js',
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    hmr: { port: 5173 },
  },
}));
