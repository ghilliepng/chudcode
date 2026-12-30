import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'electron', 'native', 'win32RestoreCloak.c');
const OUT = path.join(ROOT, 'electron', 'native', 'win32RestoreCloak.node');
const TMP_DIR = path.join(ROOT, 'node_modules', '.cache', 'win32-cloak');

function findVcvars64() {
  const roots = [
    'C:\\Program Files\\Microsoft Visual Studio',
    'C:\\Program Files (x86)\\Microsoft Visual Studio',
  ];
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    for (const ver of fs.readdirSync(r).sort().reverse()) {
      for (const ed of ['Community', 'Professional', 'Enterprise', 'BuildTools']) {
        const p = path.join(r, ver, ed, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return null;
}

const vcvars = findVcvars64();
if (!vcvars) {
  console.error('Could not find Visual Studio vcvars64.bat');
  process.exit(1);
}

fs.mkdirSync(TMP_DIR, { recursive: true });
const obj = path.join(TMP_DIR, 'win32RestoreCloak.obj');
const lib = path.join(TMP_DIR, 'win32RestoreCloak.lib');
const exp = path.join(TMP_DIR, 'win32RestoreCloak.exp');

const bat = path.join(TMP_DIR, 'build.cmd');
fs.writeFileSync(
  bat,
  `@echo off\r\ncall "${vcvars}"\r\ncl.exe /nologo /O2 /W4 /LD "${SRC}" /Fe:"${OUT}" /Fo:"${obj}" /link /IMPLIB:"${lib}"\r\n`,
  'utf8'
);
execFileSync('cmd.exe', ['/c', bat], { stdio: 'inherit' });
for (const f of [bat, obj, lib, exp]) {
  try { fs.rmSync(f, { force: true }); } catch {}
}
console.log(`Built ${OUT} (${fs.statSync(OUT).size} bytes)`);
