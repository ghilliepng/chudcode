import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { syncDistPreservingRecentAssets } from './syncDistAssets.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const OUT_DIR = path.join(ROOT, 'release', 'Chud Code');
const BUILD_DIR = path.join(ROOT, 'build');
const ICO_PATH = path.join(BUILD_DIR, 'icon.ico');
const LOGO_PNG = path.join(ROOT, 'public', 'logo.png');

/**
 * Generates a multi-resolution Windows .ico (16, 32, 48, 64, 128, 256) from public/logo.png
 * using built-in Windows .NET System.Drawing — zero extra native dependencies.
 */
function buildIcoFromPng(pngPath, icoOutPath) {
  fs.mkdirSync(path.dirname(icoOutPath), { recursive: true });
  const psScript = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile('${pngPath.replace(/'/g, "''")}')
$sizes = @(16, 32, 48, 64, 128, 256)
$pngBuffers = @()
foreach ($sz in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($sz, $sz)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  # Fit aspect-preserving centered
  $scale = [Math]::Min($sz / $src.Width, $sz / $src.Height)
  $w = [int][Math]::Round($src.Width * $scale)
  $h = [int][Math]::Round($src.Height * $scale)
  $x = [int][Math]::Floor(($sz - $w) / 2)
  $y = [int][Math]::Floor(($sz - $h) / 2)
  $g.DrawImage($src, $x, $y, $w, $h)
  $g.Dispose()
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngBuffers += ,$ms.ToArray()
  $ms.Dispose()
  $bmp.Dispose()
}
$src.Dispose()

$out = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($out)
$bw.Write([UInt16]0) # reserved
$bw.Write([UInt16]1) # type = ICO
$bw.Write([UInt16]$sizes.Length)
$offset = 6 + ($sizes.Length * 16)
for ($i = 0; $i -lt $sizes.Length; $i++) {
  $sz = $sizes[$i]
  $buf = $pngBuffers[$i]
  $b = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
  $bw.Write($b)
  $bw.Write($b)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]32)
  $bw.Write([UInt32]$buf.Length)
  $bw.Write([UInt32]$offset)
  $offset += $buf.Length
}
for ($i = 0; $i -lt $sizes.Length; $i++) {
  $bw.Write($pngBuffers[$i])
}
$bw.Flush()
[System.IO.File]::WriteAllBytes('${icoOutPath.replace(/'/g, "''")}', $out.ToArray())
$bw.Dispose()
$out.Dispose()
`;
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
    stdio: 'inherit',
  });
}

async function main() {
  if (!fs.existsSync(ELECTRON_DIST)) {
    console.error('Missing node_modules/electron/dist. Run npm install first.');
    process.exit(1);
  }
  const fullRebuild = process.argv.includes('--full');
  const newExe = path.join(OUT_DIR, 'Chud Code.exe');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  if (fullRebuild || !fs.existsSync(newExe)) {
    console.log('1/4 Generating multi-size Windows icon (build/icon.ico)...');
    buildIcoFromPng(LOGO_PNG, ICO_PATH);

    console.log('2/4 Copying Electron runtime to release/Chud Code/...');
    fs.rmSync(OUT_DIR, { recursive: true, force: true });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.cpSync(ELECTRON_DIST, OUT_DIR, {
      recursive: true,
      filter: (src) => !src.toLowerCase().endsWith('default_app.asar'),
    });

    const oldExe = path.join(OUT_DIR, 'electron.exe');
    fs.renameSync(oldExe, newExe);

    console.log('3/4 Embedding Chud Code icon & Windows app metadata into Chud Code.exe...');
    try {
      const rceditMod = require('rcedit');
      const rceditFn = typeof rceditMod === 'function' ? rceditMod : rceditMod.rcedit;
      await rceditFn(newExe, {
        icon: ICO_PATH,
        'file-version': pkg.version || '1.0.0',
        'product-version': pkg.version || '1.0.0',
        'version-string': {
          ProductName: 'Chud Code',
          FileDescription: 'Chud Code',
          InternalName: 'Chud Code',
          OriginalFilename: 'Chud Code.exe',
          CompanyName: 'Chud Code',
        },
      });
    } catch (err) {
      console.warn('rcedit failed (exe still works, using default icon):', err?.message || err);
    }
  } else {
    console.log('Reusing existing release/Chud Code/Chud Code.exe (pass --full to rebuild runtime)...');
  }

  console.log('Packaging app bundle into release/Chud Code/resources/app/...');
  const appDir = path.join(OUT_DIR, 'resources', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'raiden-ctl.mjs'), path.join(appDir, 'scripts', 'raiden-ctl.mjs'));

  const runtimePkg = {
    name: pkg.name,
    productName: 'Chud Code',
    version: pkg.version,
    main: pkg.main,
    private: true,
  };
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify(runtimePkg, null, 2), 'utf8');
  let gitCommit = '';
  try {
    gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    // ignore if built outside git
  }
  let electronVersion = '';
  try {
    electronVersion = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')
    ).version || '';
  } catch {
    // ignore
  }
  const buildInfo = {
    version: pkg.version || '1.0.0',
    commit: gitCommit,
    shortCommit: gitCommit.slice(0, 7),
    builtAt: new Date().toISOString(),
    electronVersion,
    channel: 'rolling',
  };
  fs.writeFileSync(path.join(appDir, 'build-info.json'), JSON.stringify(buildInfo, null, 2), 'utf8');
  syncDistPreservingRecentAssets(path.join(ROOT, 'dist'), path.join(appDir, 'dist'));
  fs.rmSync(path.join(appDir, 'dist-electron'), { recursive: true, force: true });
  fs.rmSync(path.join(appDir, 'dist-mobile'), { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, 'dist-electron'), path.join(appDir, 'dist-electron'), { recursive: true });
  if (fs.existsSync(path.join(ROOT, 'dist-mobile'))) {
    fs.cpSync(path.join(ROOT, 'dist-mobile'), path.join(appDir, 'dist-mobile'), { recursive: true });
  }
  // Copy the optional Windows restore-cloak native addon into resources/app/native/ only when
  // missing or changed, so rebuilding while Chud Code is running never hits a DLL file lock.
  const cloakSrc = path.join(ROOT, 'electron', 'native', 'win32RestoreCloak.node');
  if (fs.existsSync(cloakSrc)) {
    const nativeDir = path.join(appDir, 'native');
    const cloakDst = path.join(nativeDir, 'win32RestoreCloak.node');
    fs.mkdirSync(nativeDir, { recursive: true });
    let same = false;
    if (fs.existsSync(cloakDst)) {
      try {
        same = fs.readFileSync(cloakSrc).equals(fs.readFileSync(cloakDst));
      } catch {
        same = false;
      }
    }
    if (!same) {
      try {
        fs.copyFileSync(cloakSrc, cloakDst);
      } catch (err) {
        console.warn('Skipped updating native/win32RestoreCloak.node (in use by running app):', err?.message || err);
      }
    }
  }

  // Keep only the en-US Chromium locale pak; Electron ships ~55 others we never use.
  const localesDir = path.join(OUT_DIR, 'locales');
  if (fs.existsSync(localesDir)) {
    let freedBytes = 0;
    let removed = 0;
    for (const name of fs.readdirSync(localesDir)) {
      if (!name.endsWith('.pak') || name === 'en-US.pak') continue;
      const file = path.join(localesDir, name);
      freedBytes += fs.statSync(file).size;
      fs.unlinkSync(file);
      removed++;
    }
    console.log(`Removed ${removed} unused Chromium locale packs (freed ${(freedBytes / 1048576).toFixed(1)} MB).`);
  }

  // Create/refresh root-level shortcut "Chud Code.lnk"
  const lnkPath = path.join(ROOT, 'Chud Code.lnk');
  if (fullRebuild || !fs.existsSync(lnkPath)) {
    const mkLnk = `
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut('${lnkPath.replace(/'/g, "''")}')
$sc.TargetPath = '${newExe.replace(/'/g, "''")}'
$sc.WorkingDirectory = '${OUT_DIR.replace(/'/g, "''")}'
$sc.IconLocation = '${ICO_PATH.replace(/'/g, "''")},0'
$sc.Description = 'Chud Code'
$sc.Save()
`;
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', mkLnk], {
      stdio: 'inherit',
    });
  }

  console.log(`\nDone! Updated standalone app at:\n  ${newExe}`);
}

const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
