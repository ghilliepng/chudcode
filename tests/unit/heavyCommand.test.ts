// Gaming Mode: which shell commands are heavy, and the wrapped command a chat is told to run instead.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findHeavyCommand, heavyLabel, sanitizeHeavyNames } from '../../shared/heavyJobs';

const B = 'chud-heavy run --kind build -- ';
const T = 'chud-heavy run --kind test -- ';
const BL = 'chud-heavy run --kind build --label Build.ps1 -- ';
const WHOLE = 'powershell -NoProfile -ExecutionPolicy Bypass -Command ';
const PS = 'powershell -NoProfile -ExecutionPolicy Bypass -File ';

/** command -> what it must be replaced with */
const wraps = (shell: 'bash' | 'powershell', cases: [string, string][], extra: string[] = []) => {
  for (const [command, expected] of cases) {
    const hit = findHeavyCommand(command, shell, extra);
    assert.ok(hit, `should be heavy (${shell}): ${command}`);
    assert.equal(hit.wrapped, expected);
    assert.equal(findHeavyCommand(hit.wrapped, shell, extra), null, `wrapped command is still heavy: ${hit.wrapped}`);
  }
};
const free = (shell: 'bash' | 'powershell', commands: string[], extra: string[] = []) => {
  for (const c of commands) assert.equal(findHeavyCommand(c, shell, extra), null, `should not be heavy (${shell}): ${c}`);
};

describe('heavy commands', () => {
  it('wraps builds and tests run from Git Bash', () => {
    wraps('bash', [
      ['powershell -File Tools/Build.ps1', `${B}powershell -File Tools/Build.ps1`],
      ['powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\My Games\\Tools\\Build.ps1" -Config "Dev x"', `${B}powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\\My Games\\Tools\\Build.ps1" -Config "Dev x"`],
      ['cd /c/game && powershell -File Tools/RunHidden.ps1 -Lane 2 2>&1 | tail -20', `cd /c/game && ${T}powershell -File Tools/RunHidden.ps1 -Lane 2 2>&1 | tail -20`],
      ['pwsh Tools/RunLanes.ps1', `${T}pwsh Tools/RunLanes.ps1`],
      ['powershell -Command "& ./Tools/Build.ps1 -Fast"', `${B}powershell -Command "& ./Tools/Build.ps1 -Fast"`],
      ['cmd //c "cd game && Tools\\RunUAT.bat BuildCookRun -project=x"', `${B}cmd //c "cd game && Tools\\RunUAT.bat BuildCookRun -project=x"`],
      ['bash -c "powershell -File Build.ps1"', `${B}bash -c "powershell -File Build.ps1"`],
      ['"/c/Program Files/Unity/Hub/Editor/6000.1/Editor/Unity.exe" -batchmode -quit -projectPath .', `${B}"/c/Program Files/Unity/Hub/Editor/6000.1/Editor/Unity.exe" -batchmode -quit -projectPath .`],
      ['Unity.exe -batchmode -runTests -projectPath .', `${T}Unity.exe -batchmode -runTests -projectPath .`],
      ['UNITY="/c/Unity/Unity.exe"; "$UNITY" -batchmode -quit', `UNITY="/c/Unity/Unity.exe"; ${B}"$UNITY" -batchmode -quit`],
      ['"$UNITY_EDITOR" -batchmode', `${B}"$UNITY_EDITOR" -batchmode`],
      ['FOO=1 BAR="a b" timeout 600 powershell -File Build.ps1 &', `FOO=1 BAR="a b" ${B}timeout 600 powershell -File Build.ps1 &`],
      ['if [ -f x ]; then powershell -File Tools/Build.ps1; fi', `if [ -f x ]; then ${B}powershell -File Tools/Build.ps1; fi`],
      ['(cd game; time powershell -File Tools/Build.ps1) > log.txt', `(cd game; time ${B}powershell -File Tools/Build.ps1) > log.txt`],
      ['out="$(powershell -File Tools/Build.ps1 | tail -1)"; echo "$out"', `out="$(${B}powershell -File Tools/Build.ps1 | tail -1)"; echo "$out"`],
      ['"C:/UE/Engine/Binaries/Win64/UnrealEditor-Cmd.exe" p.uproject -run=cook', `${B}"C:/UE/Engine/Binaries/Win64/UnrealEditor-Cmd.exe" p.uproject -run=cook`],
      ['/c/UE/Engine/Build/BatchFiles/Build.bat MyGame Win64 Development', `${B}/c/UE/Engine/Build/BatchFiles/Build.bat MyGame Win64 Development`],
      ['./Build.bat MyGame Win64 Development', `${B}./Build.bat MyGame Win64 Development`],
      ['./RunUAT.sh BuildCookRun', `${B}./RunUAT.sh BuildCookRun`],
      // every heavy part takes its own turn
      ['powershell -File Build.ps1 && powershell -File RunHidden.ps1', `${B}powershell -File Build.ps1 && ${T}powershell -File RunHidden.ps1`],
      ['cat <<EOF > notes\nnot this: powershell -File Build.ps1\nEOF\npowershell -File Build.ps1', `cat <<EOF > notes\nnot this: powershell -File Build.ps1\nEOF\n${B}powershell -File Build.ps1`],
      ["eval 'powershell -File Build.ps1'", `${BL}bash -c 'eval '\\''powershell -File Build.ps1'\\'''`],
      // argument lists built first
      ['ARGS=(-batchmode -quit); "$UNITY" "${ARGS[@]}"', `ARGS=(-batchmode -quit); ${B}"$UNITY" "\${ARGS[@]}"`],
      ['A="-batchmode -quit"; ./Unity.exe $A', `A="-batchmode -quit"; ${B}./Unity.exe $A`],
      // a script fed to a shell
      ["powershell -NoProfile - <<'EOF'\n./Tools/Build.ps1\nEOF", `${B}powershell -NoProfile - <<'EOF'\n./Tools/Build.ps1\nEOF`],
      // both at once: one turn
      ['powershell -File Build.ps1 | powershell -File RunHidden.ps1', `${BL}bash -c 'powershell -File Build.ps1 | powershell -File RunHidden.ps1'`],
      ['[[ -f a &&\n  -f b\n]] && powershell -File Build.ps1', `[[ -f a &&\n  -f b\n]] && ${B}powershell -File Build.ps1`],
      ['build() { powershell -File Build.ps1; }; build', `build() { ${B}powershell -File Build.ps1; }; build`],
      ['build () { powershell -File Build.ps1; }; build', `build () { ${B}powershell -File Build.ps1; }; build`],
      ['case $1 in (a|b) powershell -File Build.ps1;; esac', `case $1 in (a|b) ${B}powershell -File Build.ps1;; esac`],
      ['case $x in\n  a|b) powershell -File Build.ps1;;\nesac', `case $x in\n  a|b) ${B}powershell -File Build.ps1;;\nesac`],
    ]);
  });

  it('wraps builds and tests run from PowerShell', () => {
    wraps('powershell', [
      ['./Tools/Build.ps1 -Config Dev', `${B}${PS}./Tools/Build.ps1 -Config Dev`],
      ['..\\Tools\\Build.ps1', `${B}${PS}..\\Tools\\Build.ps1`],
      ['& "C:\\My Games\\Tools\\Build.ps1" -Fast', `${B}${PS}"C:\\My Games\\Tools\\Build.ps1" -Fast`],
      ['. ./RunHidden.ps1', `${T}${PS}./RunHidden.ps1`],
      ['powershell -ExecutionPolicy Bypass -File Tools\\RunHidden.ps1 | Tee-Object log.txt', `${T}powershell -ExecutionPolicy Bypass -File Tools\\RunHidden.ps1 | Tee-Object log.txt`],
      ['$log = & ./Tools/Build.ps1 2>&1; $LASTEXITCODE', `$log = ${B}${PS}./Tools/Build.ps1 2>&1; $LASTEXITCODE`],
      ["$u = 'C:\\Unity\\Unity.exe'\n& $u -batchmode -quit", `$u = 'C:\\Unity\\Unity.exe'\n${B}$u -batchmode -quit`],
      ['try { ./Build.ps1 } catch { throw }', `try { ${B}${PS}./Build.ps1 } catch { throw }`],
      ['if (Test-Path x) { & ./Build.ps1 }', `if (Test-Path x) { ${B}${PS}./Build.ps1 }`],
      ['cmd /c Tools\\RunUAT.bat BuildCookRun', `${B}cmd /c Tools\\RunUAT.bat BuildCookRun`],
      ['& "C:\\game\\Game.exe" -batchmode -nographics', `${T}"C:\\game\\Game.exe" -batchmode -nographics`],
      ["Start-Process powershell -ArgumentList '-File','Tools/Build.ps1' -Wait", `${BL}${WHOLE}'Start-Process powershell -ArgumentList ''-File'',''Tools/Build.ps1'' -Wait; exit $LASTEXITCODE'`],
      // -File would turn 1,2 into 12: PowerShell itself has to read these
      ['./Build.ps1 -Lanes 1,2', `${BL}${WHOLE}'./Build.ps1 -Lanes 1,2; exit $LASTEXITCODE'`],
      ["./Build.ps1 -Names 'a','b'", `${BL}${WHOLE}'./Build.ps1 -Names ''a'',''b''; exit $LASTEXITCODE'`],
      ['./Build.ps1 -Fast:$false', `${BL}${WHOLE}'./Build.ps1 -Fast:$false; exit $LASTEXITCODE'`],
      ['$p = @{ A = 1 }; ./Build.ps1 @p', `${BL}${WHOLE}'$p = @{ A = 1 }; ./Build.ps1 @p; exit $LASTEXITCODE'`],
      ['./Build.ps1 -Name "a, $b"', `${B}${PS}./Build.ps1 -Name "a, $b"`],
      ["$a = @(\n  '-batchmode',\n  '-quit'\n)\n& $unity @a", `$a = @(\n  '-batchmode',\n  '-quit'\n)\n${B}$unity @a`],
      ['$a = [string[]]@("-batchmode", "-logFile", (Join-Path $pwd "a.log"), "-quit"); & $unity @a', `$a = [string[]]@("-batchmode", "-logFile", (Join-Path $pwd "a.log"), "-quit"); ${B}$unity @a`],
      ["$a = '-batchmode','-quit'; & $unity $a", `$a = '-batchmode','-quit'; ${B}$unity $a`],
      ['Set-Location game; pwsh -c "./Build.ps1"', `Set-Location game; ${B}pwsh -c "./Build.ps1"`],
      [`powershell -EncodedCommand ${Buffer.from('./Build.ps1', 'utf16le').toString('base64')}`, `${B}powershell -EncodedCommand ${Buffer.from('./Build.ps1', 'utf16le').toString('base64')}`],
    ]);
  });

  it('leaves reading, searching, editing and diffing alone', () => {
    free('bash', [
      '',
      'cat Tools/Build.ps1',
      'grep -n "param" Tools/Build.ps1',
      'rg -- -batchmode Tools',
      'rg.exe -n -batchmode .',
      'sed -i s/a/b/ Tools/RunHidden.ps1',
      'git diff HEAD~1 -- Tools/Build.ps1',
      'git add Tools/Build.ps1 && git commit -m "Build.ps1: run Unity -batchmode; powershell -File Build.ps1"',
      'git commit -m "$(cat <<\'EOF\'\nUse Tools/Build.ps1\n\npowershell -File Tools/Build.ps1\nEOF\n)"',
      "cat > run.sh <<'EOF'\npowershell -File Tools/Build.ps1\nEOF",
      'for f in Tools/Build.ps1 Tools/RunHidden.ps1; do wc -l "$f"; done',
      'files=(Tools/Build.ps1 Tools/RunHidden.ps1); echo "${files[@]}"',
      'echo powershell -File Build.ps1',
      '# powershell -File Build.ps1\nls',
      '[ -f Tools/Build.ps1 ] && echo yes',
      'powershell -Command "Get-Content Tools/Build.ps1"',
      "powershell -NoProfile -Command \"[System.Management.Automation.Language.Parser]::ParseFile('Tools/Build.ps1', [ref]$null, [ref]$null)\"",
      'cp Tools/Build.ps1 /tmp/ > Build.ps1',
      'npm run build && npm test',
      'node scripts/build.mjs',
      'cat Unity.log | grep batchmode',
      './build.sh',
      'Build.bat --help',
      'wc -l < Tools/Build.ps1',
      'case "$f" in\n  Build.ps1|RunHidden.ps1) echo script;;\n  RunLanes.ps1) echo lanes;;\nesac',
      '[[ $f =~ (Build.ps1|RunHidden.ps1) ]] && echo yes',
      '[[ a == x || Build.ps1 == $a ]]',
      'case $f in (Build.ps1|RunHidden.ps1) echo b;; (RunLanes.ps1) echo c;; esac',
      'node.exe x.js -batchmode',
      'ARGS=(-batchmode); echo "${ARGS[@]}"',
    ]);
    free('powershell', [
      'Get-Content Tools/Build.ps1 | Select-Object -First 20',
      'Select-String -Path Tools\\*.ps1 -Pattern "-batchmode"',
      "'Tools/Build.ps1', 'Tools/RunHidden.ps1' | ForEach-Object { Get-Item $_ }",
      '$x = "Tools/Build.ps1"; Test-Path $x',
      "if ($log -match '-batchmode') { 'found' }",
      'Get-Command ./Tools/Build.ps1',
      'Get-Item a.ps1,\n  Tools/Build.ps1',
      '<# ./Build.ps1 #> Get-Date',
      "@'\n./Build.ps1\n'@ | Set-Content x.ps1",
      'git diff -- Tools/Build.ps1',
      'Copy-Item Tools/Build.ps1 `\n  C:/tmp',
      "@{ Script = 'Build.ps1' }",
      "switch ($f) { Build.ps1 { 'build' } 'RunHidden.ps1' { 'test' } }",
    ]);
  });

  it('leaves commands alone that take a turn already', () => {
    free('bash', [`${B}powershell -File Tools/Build.ps1`, `cd x && ${T}powershell -File RunHidden.ps1 | tail`, `C:/x/chud-heavy.cmd run --kind build -- Unity.exe -batchmode`]);
    free('powershell', [`${B}${PS}./Build.ps1`, `& chud-heavy.ps1 run --kind build -- ./Build.ps1`]);
  });

  it('counts the names from Settings, as names and not patterns', () => {
    wraps('bash', [
      ['python tools/soak.py --hours 1', `${T}python tools/soak.py --hours 1`],
      ['./MakeAll.bat x', `${B}./MakeAll.bat x`],
      ['powershell -File x/Pack.ps1', `${B}powershell -File x/Pack.ps1`],
    ], ['soak.py', 'makeall', 'Pack.ps1']);
    free('bash', ['cat tools/soak.py', 'powershell -File xPackyps1', 'python other.py'], ['soak.py', 'makeall', 'Pack.ps1']);
    assert.deepEqual(sanitizeHeavyNames([' Soak.ps1 ', 'soak.PS1', 'a/b.ps1', '.*', '', 3, 'My Tool']), ['Soak.ps1', 'My Tool']);
    assert.equal(sanitizeHeavyNames('x'), null);
  });

  it('survives odd input', () => {
    for (const c of ['"', "'", '$(', '`', '((((', 'a <<', '@"', '${', 'x | & ; &&', '$('.repeat(3000), 'powershell -File', 'cmd /c', 'bash -c']) {
      findHeavyCommand(c, 'bash');
      findHeavyCommand(c, 'powershell');
    }
  });

  it('names a job after its script', () => {
    assert.equal(heavyLabel(['powershell', '-File', 'C:\\x\\Tools\\Build.ps1', '-Fast']), 'Build.ps1');
    assert.equal(heavyLabel(['C:/Unity/Unity.exe', '-batchmode']), 'Unity.exe');
  });
});
