import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NATIVE = path.join(ROOT, 'electron', 'native');
const TMP_DIR = path.join(os.tmpdir(), 'chud-native-build');

// node scripts/build-native.mjs [heavyGate|win32RestoreCloak]: compiles electron/native/<name>.c to the
// .node beside it, which is committed (updates are built on Linux). Without a name: all of them.
const known = fs.readdirSync(NATIVE).filter((f) => f.endsWith('.c')).map((f) => f.slice(0, -2));
const names = process.argv.length > 2 ? process.argv.slice(2) : known;
for (const n of names) {
  if (known.includes(n)) continue;
  console.error(`No electron/native/${n}.c`);
  process.exit(1);
}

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
for (const name of names) {
  const src = path.join(NATIVE, `${name}.c`);
  const out = path.join(NATIVE, `${name}.node`);
  const temp = (ext) => path.join(TMP_DIR, `${name}.${ext}`);
  const bat = temp('cmd');
  // /Brepro: the same source gives the same file, so a rebuild shows whether the committed one is current.
  fs.writeFileSync(
    bat,
    `@echo off
call "${vcvars}"
cl.exe /nologo /O2 /W4 /Brepro /LD "${src}" /Fe:"${out}" /Fo:"${temp('obj')}" /link /Brepro /IMPLIB:"${temp('lib')}"
`,
    'utf8'
  );
  execFileSync('cmd.exe', ['/c', bat], { stdio: 'inherit' });
  for (const ext of ['cmd', 'obj', 'lib', 'exp']) fs.rmSync(temp(ext), { force: true });
  console.log(`Built ${out} (${fs.statSync(out).size} bytes)`);
}
