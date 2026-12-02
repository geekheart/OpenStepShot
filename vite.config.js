import { defineConfig } from 'vite';

export default defineConfig({
  root: 'src',
  base: './',
  publicDir: '../public',
  // The offline HTML starts the worker from a self-contained Blob.
  worker: {
    format: 'iife',
    rolldownOptions: { external: ['node:module'], output: { codeSplitting: false } },
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
});
