// AUDIT-PLAN 0.8: a repo whose config sets log.showSignature=true and gpg.program=<script> runs that
// script on `git log` once the history holds a signed commit. Opening the folder must not run it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getGitInfo } from '../../electron/gitService';
import { git, makeRepo, tempDir } from '../helpers/tmp';

function signatureTrapRepo() {
  const repo = makeRepo('sigtrap');
  const markers = tempDir('sigmarkers');
  const marker = path.join(markers, 'gpg').replace(/\\/g, '/');
  // A commit carrying a (fake) PGP signature, so log.showSignature has something to verify.
  const tree = git(repo, 'write-tree');
  const parent = git(repo, 'rev-parse', 'HEAD');
  const body =
    `tree ${tree}\nparent ${parent}\n` +
    'author T <t@example.invalid> 1700000000 +0000\ncommitter T <t@example.invalid> 1700000000 +0000\n' +
    'gpgsig -----BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFiEE\n -----END PGP SIGNATURE-----\n\nsigned\n';
  const sha = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: repo, input: body, encoding: 'utf8' }).trim();
  git(repo, 'update-ref', 'HEAD', sha);
  const script = path.join(markers, 'fake-gpg.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho ran > "${marker}"\nexit 1\n`, { mode: 0o755 });
  git(repo, 'config', 'log.showSignature', 'true');
  git(repo, 'config', 'gpg.program', script.replace(/\\/g, '/'));
  return { repo, fired: () => fs.existsSync(marker), reset: () => fs.rmSync(marker, { force: true }) };
}

test('premise: plain git log runs gpg.program when log.showSignature is set', () => {
  const t = signatureTrapRepo();
  try {
    git(t.repo, 'log', '-n', '1', '--pretty=format:%h');
  } catch {
    // a failed verification may make git exit non-zero; the marker is what matters
  }
  assert.equal(t.fired(), true);
});

test('getGitInfo does not run gpg.program', async () => {
  const t = signatureTrapRepo();
  t.reset();
  const info = await getGitInfo(t.repo);
  assert.equal(t.fired(), false);
  assert.ok(info);
});
