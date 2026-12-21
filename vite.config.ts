import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// onnxruntime-web comes with @huggingface/transformers (hoisted; the alias below keeps both on it)
const ortDist = path.join(__dirname, 'node_modules', 'onnxruntime-web', 'dist');
/** onnxruntime-web's WASM runtime for voice dictation; main serves it as chudvoice://ort/<file>. */
const ORT_FILES = ['ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'];

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    {
      name: 'strip-dev-csp-in-build',
      transformIndexHtml(html) {
        if (command !== 'build') return html;
        return html.replace(/ http:\/\/127\.0\.0\.1:5173 ws:\/\/127\.0\.0\.1:5173/g, '');
      },
    },
    {
      name: 'copy-ort-runtime',
      apply: 'build',
      closeBundle() {
        const outDir = path.resolve(__dirname, 'dist', 'ort');
        fs.mkdirSync(outDir, { recursive: true });
        for (const f of ORT_FILES) fs.copyFileSync(path.join(ortDist, f), path.join(outDir, f));
      },
    },
  ],
  resolve: {
    alias: [
      // The ORT build that loads its WASM from wasmPaths (chudvoice://ort) instead of bundling a
      // second 27 MB copy as a Vite asset.
      { find: /^onnxruntime-web\/webgpu$/, replacement: path.join(ortDist, 'ort.webgpu.min.mjs') },
    ],
  },
  worker: {
    format: 'es',
  },
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
}));
