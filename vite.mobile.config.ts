import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'mobile'),
  plugins: [react()],
  base: '/',
  publicDir: path.resolve(__dirname, 'mobile', 'public'),
  build: {
    outDir: path.resolve(__dirname, 'dist-mobile'),
    emptyOutDir: true,
  },
});
