import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '..', 'dist-mobile');
const dstDir = path.resolve(__dirname, 'public');

if (!fs.existsSync(path.join(srcDir, 'index.html'))) {
  console.error('dist-mobile/index.html not found. Run `npm run build:mobile` in the repo root first.');
  process.exit(1);
}

fs.rmSync(dstDir, { recursive: true, force: true });
fs.cpSync(srcDir, dstDir, { recursive: true });
console.log(`Synced mobile PWA from ${srcDir} -> ${dstDir}`);
