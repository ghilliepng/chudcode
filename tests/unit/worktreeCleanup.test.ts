import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getWorktreeTrashDir,
  normalizePathForCompare,
  removeWorktreeSafely,
  runSafeWorktreeGit,
  sweepParkedWorktreeTrash,
  type WorktreeCleanupFsOps,
} from '../../electron/worktreeCleanup';

const GIT_AUTHOR = ['-c', 'user.name=Test User', '-c', 'user.email=test@example.org'];

function normalizeRealPathForCompare(p: string): string {
  try {
    return normalizePathForCompare(fs.realpathSync.native(p));
  } catch {
    return normalizePathForCompare(p);
  }
}

function makeSandbox(prefix: string): string {
  const base = process.env.CHUD_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

async function initTestRepo(root: string): Promise<string> {
  fs.mkdirSync(root, { recursive: true });
  await runSafeWorktreeGit(root, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(root, '.gitignore'), 'ignored-nested/\nignored-link/\n.venv/\n', 'utf8');
  fs.writeFileSync(path.join(root, 'README.md'), '# test repo\n', 'utf8');
  await runSafeWorktreeGit(root, ['add', '.']);
  await runSafeWorktreeGit(root, [...GIT_AUTHOR, 'commit', '-m', 'initial commit']);
  return runSafeWorktreeGit(root, ['rev-parse', 'HEAD']);
}

async function addLinkedWorktree(repoRoot: string, wtPath: string, branch: string): Promise<void> {
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  await runSafeWorktreeGit(repoRoot, ['worktree', 'add', '-b', branch, wtPath, 'main']);
}

function cleanupDirForce(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const makeWritable = (p: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore
      }
      return;
    }
    if (st.isDirectory()) {
      try {
        fs.chmodSync(p, 0o777);
      } catch {
        // ignore
      }
      for (const name of fs.readdirSync(p)) makeWritable(path.join(p, name));
    } else {
      try {
        fs.chmodSync(p, 0o666);
      } catch {
        // ignore
      }
    }
  };
  try {
    makeWritable(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // sandbox is cleaned by test runner
  }
}

describe('worktreeCleanup', () => {
  it('refuses to delete the main repository checkout, its parent, or non-worktree directories', async () => {
    const sandbox = makeSandbox('wt-main-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const randomDir = path.join(sandbox, 'unrelated');
      await initTestRepo(repoRoot);
      fs.mkdirSync(randomDir, { recursive: true });
      fs.writeFileSync(path.join(randomDir, 'keep.txt'), 'keep', 'utf8');

      // 1. Direct main checkout
      const mainRes = await removeWorktreeSafely({
        repoRoot,
        worktreePath: repoRoot,
        allowDirty: true,
      });
      assert.equal(mainRes.ok, false);
      assert.equal(mainRes.removed, false);
      assert.equal(mainRes.skippedReason, 'main-checkout');
      assert.equal(fs.existsSync(path.join(repoRoot, 'README.md')), true);

      // 2. Parent directory of main checkout
      const parentRes = await removeWorktreeSafely({
        repoRoot,
        worktreePath: sandbox,
        allowDirty: true,
      });
      assert.equal(parentRes.ok, false);
      assert.equal(parentRes.skippedReason, 'main-checkout');
      assert.equal(fs.existsSync(repoRoot), true);

      // 3. Unrelated directory (not a worktree)
      const unrelatedRes = await removeWorktreeSafely({
        repoRoot,
        worktreePath: randomDir,
        allowDirty: true,
      });
      assert.equal(unrelatedRes.ok, false);
      assert.equal(unrelatedRes.skippedReason, 'not-a-worktree');
      assert.equal(fs.existsSync(path.join(randomDir, 'keep.txt')), true);

      // 4. Non-existent path
      const missingRes = await removeWorktreeSafely({
        repoRoot,
        worktreePath: path.join(sandbox, 'does-not-exist'),
      });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.skippedReason, 'not-found');
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('refuses to delete a worktree in use by an active session cwd (including nested and differently-cased Windows paths)', async () => {
    const sandbox = makeSandbox('wt-active-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const wtPath = path.join(repoRoot, '.claude', 'worktrees', 'active-wt');
      await initTestRepo(repoRoot);
      await addLinkedWorktree(repoRoot, wtPath, 'feat/active');
      const nestedDir = path.join(wtPath, 'packages', 'app');
      fs.mkdirSync(nestedDir, { recursive: true });

      // Direct match with inverted case & forward slashes on Windows
      const activeMatch =
        process.platform === 'win32'
          ? wtPath.toUpperCase().replace(/\\/g, '/')
          : wtPath;

      const resDirect = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
        activeCwds: [activeMatch],
      });
      assert.equal(resDirect.ok, false);
      assert.equal(resDirect.removed, false);
      assert.equal(resDirect.skippedReason, 'active-cwd');
      assert.equal(fs.existsSync(wtPath), true);

      // Nested subdir inside the worktree
      const resNested = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
        activeCwds: [nestedDir],
      });
      assert.equal(resNested.ok, false);
      assert.equal(resNested.skippedReason, 'active-cwd');
      assert.equal(fs.existsSync(wtPath), true);
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('refuses to delete worktrees with uncommitted edits, untracked files, unmerged commits, or HEAD mismatch', async () => {
    const sandbox = makeSandbox('wt-guards-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const wtPath = path.join(repoRoot, '.claude', 'worktrees', 'guard-wt');
      const baseHead = await initTestRepo(repoRoot);
      await addLinkedWorktree(repoRoot, wtPath, 'feat/guards');

      // 1. Untracked unique file
      const untrackedFile = path.join(wtPath, 'unique-notes.txt');
      fs.writeFileSync(untrackedFile, 'important work\n', 'utf8');
      const resUntracked = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
      });
      assert.equal(resUntracked.ok, false);
      assert.equal(resUntracked.skippedReason, 'dirty');
      assert.equal(fs.existsSync(untrackedFile), true);
      fs.unlinkSync(untrackedFile);

      // 2. Modified tracked file (uncommitted change)
      fs.writeFileSync(path.join(wtPath, 'README.md'), '# modified\n', 'utf8');
      const resModified = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
      });
      assert.equal(resModified.ok, false);
      assert.equal(resModified.skippedReason, 'dirty');
      assert.equal(fs.existsSync(wtPath), true);

      // 3. Committed but UNMERGED commit
      await runSafeWorktreeGit(wtPath, ['add', 'README.md']);
      await runSafeWorktreeGit(wtPath, [...GIT_AUTHOR, 'commit', '-m', 'unmerged work']);
      const unmergedHead = await runSafeWorktreeGit(wtPath, ['rev-parse', 'HEAD']);
      assert.notEqual(unmergedHead, baseHead);

      const resUnmerged = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
      });
      assert.equal(resUnmerged.ok, false);
      assert.equal(resUnmerged.skippedReason, 'unmerged');
      assert.equal(fs.existsSync(wtPath), true);

      // 4. HEAD mismatch even after merging
      await runSafeWorktreeGit(repoRoot, [...GIT_AUTHOR, 'merge', '--ff-only', 'feat/guards']);
      const resMismatch = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        expectedHead: baseHead,
        requireMergedInto: 'refs/heads/main',
      });
      assert.equal(resMismatch.ok, false);
      assert.equal(resMismatch.skippedReason, 'head-mismatch');
      assert.equal(fs.existsSync(wtPath), true);

      // 5. Now with matching HEAD + merged + clean -> succeeds
      const resOk = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        expectedHead: unmergedHead,
        requireMergedInto: 'refs/heads/main',
      });
      assert.equal(resOk.ok, true);
      assert.equal(resOk.removed, true);
      assert.equal(fs.existsSync(wtPath), false);
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('removes a merged worktree with read-only files, nested git repo pack objects, and hard-linked cache files without mutating external originals', async () => {
    const sandbox = makeSandbox('wt-readonly-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const wtPath = path.join(repoRoot, '.claude', 'worktrees', 'readonly-wt');
      const externalCache = path.join(sandbox, 'pkg-cache');
      await initTestRepo(repoRoot);
      await addLinkedWorktree(repoRoot, wtPath, 'feat/readonly');

      // Add a tracked read-only file, commit it, and merge into main.
      const trackedRo = path.join(wtPath, 'locked-doc.txt');
      fs.writeFileSync(trackedRo, 'read-only tracked content\n', 'utf8');
      await runSafeWorktreeGit(wtPath, ['add', 'locked-doc.txt']);
      await runSafeWorktreeGit(wtPath, [...GIT_AUTHOR, 'commit', '-m', 'add tracked file']);
      await runSafeWorktreeGit(repoRoot, [...GIT_AUTHOR, 'merge', '--ff-only', 'feat/readonly']);
      fs.chmodSync(trackedRo, 0o444);

      // Create an ignored nested git repository with real packed .git/objects marked read-only.
      const nestedRepo = path.join(wtPath, 'ignored-nested', 'subrepo');
      fs.mkdirSync(nestedRepo, { recursive: true });
      await runSafeWorktreeGit(nestedRepo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(nestedRepo, 'lib.txt'), 'nested library\n', 'utf8');
      await runSafeWorktreeGit(nestedRepo, ['add', '.']);
      await runSafeWorktreeGit(nestedRepo, [...GIT_AUTHOR, 'commit', '-m', 'nested commit']);
      // Pack objects so .git/objects/pack/*.pack & *.idx exist (read-only on Windows).
      await runSafeWorktreeGit(nestedRepo, ['repack', '-a', '-d']);
      const packDir = path.join(nestedRepo, '.git', 'objects', 'pack');
      for (const f of fs.readdirSync(packDir)) {
        fs.chmodSync(path.join(packDir, f), 0o444);
      }
      fs.chmodSync(packDir, 0o555);

      // Create an external read-only cached library hard-linked into the worktree (PR #67274 / #67834).
      fs.mkdirSync(externalCache, { recursive: true });
      const cachedLib = path.join(externalCache, 'lib.pyd');
      fs.writeFileSync(cachedLib, 'binary-library\n', 'utf8');
      fs.chmodSync(cachedLib, 0o444);
      const venvDir = path.join(wtPath, '.venv');
      fs.mkdirSync(venvDir, { recursive: true });
      fs.linkSync(cachedLib, path.join(venvDir, 'lib.pyd'));

      // Simulate Electron's Windows rmSync throwing EPERM on read-only / hard-linked files
      // AND git worktree remove failing with permission denied, forcing our resilient fallback.
      let fallbackUsed = false;
      const res = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
        gitRunner: async (cwd, args) => {
          if (args[0] === 'worktree' && args[1] === 'remove') {
            throw new Error('fatal: failed to delete worktree: Permission denied');
          }
          return runSafeWorktreeGit(cwd, args);
        },
        fsOps: {
          rmSync: () => {
            fallbackUsed = true;
            const err = Object.assign(new Error('EPERM: operation not permitted, rm'), {
              code: 'EPERM',
            });
            throw err;
          },
        },
      });

      assert.equal(fallbackUsed, true);
      assert.equal(res.ok, true);
      assert.equal(res.removed, true);
      assert.equal(res.parkedPath, undefined);
      assert.equal(fs.existsSync(wtPath), false);

      // Git worktree metadata must be pruned.
      const wtList = await runSafeWorktreeGit(repoRoot, ['worktree', 'list', '--porcelain']);
      assert.equal(
        wtList.toLowerCase().includes(normalizePathForCompare(wtPath).replace(/\\/g, '/')),
        false
      );

      // External hard-linked cache file must still exist AND retain its read-only mode.
      assert.equal(fs.existsSync(cachedLib), true);
      assert.equal(fs.readFileSync(cachedLib, 'utf8'), 'binary-library\n');
      assert.equal(Boolean(fs.lstatSync(cachedLib).mode & 0o200), false);
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('safely unlinks a symlink/junction inside a worktree WITHOUT deleting or modifying files in the external target', async () => {
    const sandbox = makeSandbox('wt-junction-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const wtPath = path.join(repoRoot, '.claude', 'worktrees', 'junction-wt');
      const externalTarget = path.join(sandbox, 'external-target');
      await initTestRepo(repoRoot);
      await addLinkedWorktree(repoRoot, wtPath, 'feat/junction');

      fs.mkdirSync(externalTarget, { recursive: true });
      const preciousFile = path.join(externalTarget, 'precious.txt');
      const preciousRoFile = path.join(externalTarget, 'precious-ro.txt');
      fs.writeFileSync(preciousFile, 'must survive intact\n', 'utf8');
      fs.writeFileSync(preciousRoFile, 'must stay read-only\n', 'utf8');
      fs.chmodSync(preciousRoFile, 0o444);

      // Create an NTFS directory junction on Windows (or dir symlink on POSIX) inside the worktree.
      const linkPath = path.join(wtPath, 'ignored-link');
      fs.symlinkSync(externalTarget, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);

      // Force the recursive fallback (tryRemoveNode) so symlink/junction guard is directly exercised.
      const res = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
        gitRunner: async (cwd, args) => {
          if (args[0] === 'worktree' && args[1] === 'remove') {
            throw new Error('EPERM: simulated git remove failure');
          }
          return runSafeWorktreeGit(cwd, args);
        },
        fsOps: {
          rmSync: () => {
            throw Object.assign(new Error('EPERM: simulated Electron rmSync failure'), {
              code: 'EPERM',
            });
          },
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.removed, true);
      assert.equal(fs.existsSync(wtPath), false);

      // External target and all its files + read-only attributes must be 100% untouched.
      assert.equal(fs.existsSync(externalTarget), true);
      assert.equal(fs.readFileSync(preciousFile, 'utf8'), 'must survive intact\n');
      assert.equal(fs.readFileSync(preciousRoFile, 'utf8'), 'must stay read-only\n');
      assert.equal(Boolean(fs.lstatSync(preciousRoFile).mode & 0o200), false);
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('parks locked DLL/file remnants into .trash, frees the worktree path & prunes git metadata, then sweeps once unlocked', async () => {
    const sandbox = makeSandbox('wt-locked-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const wtPath = path.join(repoRoot, '.claude', 'worktrees', 'locked-wt');
      await initTestRepo(repoRoot);
      await addLinkedWorktree(repoRoot, wtPath, 'feat/locked');

      // Put a simulated loaded native addon/DLL inside the ignored .venv folder.
      const dllDir = path.join(wtPath, '.venv');
      fs.mkdirSync(dllDir, { recursive: true });
      const dllFile = path.join(dllDir, 'native-addon.node');
      fs.writeFileSync(dllFile, 'simulated-loaded-dll', 'utf8');

      // Lock flag simulates a Windows process holding the DLL loaded (unlink/rm fail with EBUSY,
      // while same-volume rename succeeds — exact Windows loader semantics).
      let dllLocked = true;
      const isLockedTarget = (p: string): boolean =>
        dllLocked && path.basename(p).toLowerCase() === 'native-addon.node';

      const lockedFsOps: Partial<WorktreeCleanupFsOps> = {
        rmSync: (p, opts) => {
          if (dllLocked) {
            throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${p}'`), {
              code: 'EBUSY',
            });
          }
          fs.rmSync(p, opts);
        },
        unlinkSync: (p) => {
          if (isLockedTarget(p)) {
            throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${p}'`), {
              code: 'EBUSY',
            });
          }
          fs.unlinkSync(p);
        },
      };

      const res = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        requireMergedInto: 'refs/heads/main',
        gitRunner: async (cwd, args) => {
          if (args[0] === 'worktree' && args[1] === 'remove') {
            throw new Error('fatal: failed to delete worktree: Device or resource busy');
          }
          return runSafeWorktreeGit(cwd, args);
        },
        fsOps: lockedFsOps,
      });

      // Worktree path must be immediately freed and reusable; locked remnant parked in .trash.
      assert.equal(res.ok, true);
      assert.equal(res.removed, false);
      assert.ok(res.parkedPath, 'expected parkedPath to be returned');
      assert.ok(res.warning && res.warning.includes('parked remnants'), 'expected diagnostic warning');
      assert.equal(fs.existsSync(wtPath), false, 'original worktree path should be gone');
      assert.equal(fs.existsSync(res.parkedPath!), true, 'parked directory should exist in .trash');
      assert.equal(
        normalizeRealPathForCompare(path.dirname(res.parkedPath!)),
        normalizeRealPathForCompare(getWorktreeTrashDir(repoRoot))
      );

      // Git worktree registration must be pruned so the path/branch can be reused cleanly.
      const wtList = await runSafeWorktreeGit(repoRoot, ['worktree', 'list', '--porcelain']);
      assert.equal(
        wtList.toLowerCase().includes(normalizeRealPathForCompare(wtPath).replace(/\\/g, '/')),
        false
      );

      // While the DLL is still locked, sweeping trash leaves it parked without throwing.
      const sweepWhileLocked = sweepParkedWorktreeTrash(repoRoot, { fsOps: lockedFsOps });
      assert.equal(sweepWhileLocked.removed, 0);
      assert.equal(sweepWhileLocked.remaining, 1);
      assert.equal(fs.existsSync(res.parkedPath!), true);

      // Once the external process exits and releases the lock, deferred sweep deletes everything.
      dllLocked = false;
      const sweepUnlocked = sweepParkedWorktreeTrash(repoRoot);
      assert.equal(sweepUnlocked.removed, 1);
      assert.equal(sweepUnlocked.remaining, 0);
      assert.equal(sweepUnlocked.warnings.length, 0);
      assert.equal(fs.existsSync(res.parkedPath!), false);
      assert.equal(fs.existsSync(getWorktreeTrashDir(repoRoot)), false);
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('sweepParkedWorktreeTrash never traverses a symlinked .trash directory and never throws', () => {
    const sandbox = makeSandbox('wt-sweep-link-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      const externalTarget = path.join(sandbox, 'outside');
      fs.mkdirSync(path.join(repoRoot, '.claude', 'worktrees'), { recursive: true });
      fs.mkdirSync(externalTarget, { recursive: true });
      fs.writeFileSync(path.join(externalTarget, 'keep.txt'), 'safe', 'utf8');

      const trashDir = getWorktreeTrashDir(repoRoot);
      fs.symlinkSync(externalTarget, trashDir, process.platform === 'win32' ? 'junction' : 'dir');

      const res = sweepParkedWorktreeTrash(repoRoot);
      assert.equal(res.removed, 0);
      assert.equal(res.warnings.length, 1);
      assert.equal(fs.readFileSync(path.join(externalTarget, 'keep.txt'), 'utf8'), 'safe');
    } finally {
      cleanupDirForce(sandbox);
    }
  });

  it('cleans up empty staging directory in .trash when fallback file parking cannot rename any locked file', async () => {
    const sandbox = makeSandbox('wt-park-fail-');
    try {
      const repoRoot = path.join(sandbox, 'repo');
      await initTestRepo(repoRoot);
      const wtPath = path.join(repoRoot, '.claude', 'worktrees', 'unrenamable');
      await addLinkedWorktree(repoRoot, wtPath, 'feat/unrenamable');
      const lockedFile = path.join(wtPath, 'exclusive.dat');
      fs.writeFileSync(lockedFile, 'locked', 'utf8');

      const isInsideWt = (p: string): boolean => {
        const normP = normalizePathForCompare(p);
        const normWt = normalizePathForCompare(wtPath);
        return normP === normWt || normP.startsWith(normWt + path.sep);
      };
      const lockedFsOps: Partial<WorktreeCleanupFsOps> = {
        rmSync(p, opts) {
          if (isInsideWt(p)) {
            throw Object.assign(new Error(`EBUSY: rm '${p}'`), { code: 'EBUSY' });
          }
          fs.rmSync(p, opts);
        },
        unlinkSync(p) {
          if (normalizePathForCompare(p) === normalizePathForCompare(lockedFile)) {
            throw Object.assign(new Error(`EBUSY: unlink '${p}'`), { code: 'EBUSY' });
          }
          fs.unlinkSync(p);
        },
        renameSync(oldPath, _newPath) {
          throw Object.assign(new Error(`EPERM: rename '${oldPath}'`), { code: 'EPERM' });
        },
      };

      const res = await removeWorktreeSafely({
        repoRoot,
        worktreePath: wtPath,
        allowDirty: true,
        gitRunner: async (cwd, args) => {
          if (args[0] === 'worktree' && args[1] === 'remove') {
            throw new Error('fatal: failed to delete worktree: Device or resource busy');
          }
          return runSafeWorktreeGit(cwd, args);
        },
        fsOps: lockedFsOps,
      });

      assert.equal(res.ok, false);
      assert.equal(res.parkedPath, undefined);
      const trashDir = getWorktreeTrashDir(repoRoot);
      const remaining = fs.existsSync(trashDir) ? fs.readdirSync(trashDir) : [];
      assert.deepEqual(remaining, [], 'must not leave empty orphan staging directories in .trash');
    } finally {
      cleanupDirForce(sandbox);
    }
  });
});
