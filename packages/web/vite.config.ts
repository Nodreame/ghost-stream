import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { bytesPlugin } from './build/bytes-plugin';

// Fully static build: no backend, no API key, no runtime network (Requirements 20.1, 30.7).
export default defineConfig({
  // Relative base so `dist/` works from any static host path.
  base: './',
  plugins: [bytesPlugin(), react(), tailwindcss()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    // Always emit assets as same-origin files instead of data: URIs.
    assetsInlineLimit: 0,
    // The pinned hls.js runtimes are ~0.6 MB each; they are lazy chunks.
    chunkSizeWarningLimit: 1500,
  },
  server: { port: 5180, strictPort: false },
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
