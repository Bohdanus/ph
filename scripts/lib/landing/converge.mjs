import { faultPoint } from '../fault-injection.mjs';
import { abortCommand, readOperations } from '../git-operation-state.mjs';
import { processStartToken, recordedProcessIsAlive } from '../process-identity.mjs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function gitResult(args, { cwd, env = process.env, input, timeout = 60_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    input,
    timeout,
    windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error('git ' + args.join(' ') + ': ' + result.error.message);
  return { status: result.status ?? 1, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

function gitText(args, options) {
  const result = gitResult(args, options);
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  }
  return result.stdout.trim();
}

function gitPaths(args, options) {
  const result = gitResult(args, options);
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || 'git ' + args.join(' ') + ' failed').trim());
  }
  return result.stdout.split('\0').filter(Boolean);
}

function gitPath(cwd, filePath) {
  if (filePath === '.') return cwd;
  if (typeof filePath !== 'string' || !filePath) throw new Error('freeze manifest path is invalid');
  const nativePath = sep === '\\' ? filePath.replaceAll('/', sep) : filePath;
  if (isAbsolute(nativePath) || nativePath.split(sep).includes('..')) {
    throw new Error('checkout path escapes the checkout: ' + filePath);
  }
  const absolute = resolve(cwd, nativePath);
  const relativePath = relative(cwd, absolute);
  if (relativePath === '..' || relativePath.startsWith('..' + sep) || isAbsolute(relativePath)) {
    throw new Error('checkout path escapes the checkout: ' + filePath);
  }

  let parent = cwd;
  const components = relativePath.split(sep).filter(Boolean);
  for (const component of components.slice(0, -1)) {
    parent = join(parent, component);
    let info;
    try {
      info = lstatSync(parent);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') break;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error('checkout path traverses a symbolic-link parent: ' + filePath);
    if (!info.isDirectory()) throw new Error('checkout path has a non-directory parent: ' + filePath);
  }
  return absolute;
}

function identifiesCheckout(recordedPath, root) {
  if (typeof recordedPath !== 'string' || !recordedPath || !isAbsolute(recordedPath)) return false;
  try {
    return realpathSync(recordedPath) === root;
  } catch {
    return false;
  }
}

function isExcluded(path) {
  const first = path.split('/')[0];
  if (first === '.git' || first === 'node_modules') return true;
  // Keep only the task-worktree container writable. Other tracked .kilo content
  // is part of the checkout and must be frozen even if an ignore rule matches it.
  return first === '.kilo' && (path === '.kilo' || path === '.kilo/worktrees' || path.startsWith('.kilo/worktrees/'));
}

function trackedEntries(cwd, env) {
  const tracked = gitText(['ls-files', '-z'], { cwd, env }).split('\0').filter(Boolean);
  const entries = new Map([['.', 0]]);
  for (const file of tracked) {
    if (isExcluded(file)) continue;
    entries.set(file, 0);
    let parent = dirname(file);
    while (parent && parent !== '.') {
      if (!isExcluded(parent)) entries.set(parent, 0);
      parent = dirname(parent);
    }
  }
  return [...entries.keys()].sort((a, b) => b.length - a.length);
}

function atomicJson(file, value) {
  const temporary = file + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temporary, file);
}

function ensureDirectory(directory) {
  let info;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory, { mode: 0o700 });
    info = lstatSync(directory);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('task worktree container is not a real directory: ' + directory);
  }
  accessSync(directory, fsConstants.W_OK | fsConstants.X_OK);
}
export function ensureTaskWorktreeContainer(root) {
  const kilo = join(root, '.kilo');
  ensureDirectory(kilo);
  ensureDirectory(join(kilo, 'worktrees'));
}
function freezeFilePath(cwd, filePath) {
  const absolute = gitPath(cwd, filePath);
  let info;
  try {
    info = lstatSync(absolute);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  // chmod follows symbolic links on POSIX. A tracked symlink may point outside
  // the checkout, so changing it here would mutate a caller-owned target.
  if (info.isSymbolicLink()) return null;
  const current = info.mode & 0o7777;
  const writeBits = current & 0o222;
  // chmod on a tracked hard link would also change the mode of every outside link.
  // Break that alias first, while the checkout is still writable; preserve the
  // checked-out bytes and mode on the repository side.
  if (info.isFile() && info.nlink > 1) {
    const temporary = absolute + '.ph-freeze-' + randomBytes(8).toString('hex');
    copyFileSync(absolute, temporary);
    try {
      chmodSync(temporary, current);
      renameSync(temporary, absolute);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      throw error;
    }
    info = lstatSync(absolute);
  }
  if (writeBits !== 0) chmodSync(absolute, current & ~0o222);
  return writeBits;
}

function planFreezeEntries(root, env) {
  const entries = [];
  for (const filePath of trackedEntries(root, env)) {
    let info;
    try {
      info = lstatSync(gitPath(root, filePath));
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (info.isSymbolicLink()) continue;
    entries.push({ path: filePath, writeBits: info.mode & 0o222 });
  }
  return entries;
}

export function freezeCheckout({ cwd, gitDir, env = process.env } = {}) {
  // The manifest identifies a physical checkout. Git worktree resolution can
  // canonicalize a caller path such as /var/... to /private/var/..., so store
  // and validate the canonical root consistently across freeze operations.
  const root = realpathSync(cwd);
  const manifestPath = join(gitDir, 'ph-freeze.json');
  ensureTaskWorktreeContainer(root);
  if (!existsSync(manifestPath) && freezeStatus({ cwd: root, gitDir, env }) === 'partial') {
    throw new Error('main has an unjournaled partial freeze; inspect and restore its original modes before freezing');
  }

  const entries = planFreezeEntries(root, env);
  if (existsSync(manifestPath)) {
    const previous = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (
      !previous ||
      previous.schema !== 1 ||
      !identifiesCheckout(previous.worktreePath, root) ||
      !Array.isArray(previous.entries) ||
      previous.entries.some((entry) => typeof entry.path !== 'string' || !Number.isInteger(entry.writeBits))
    ) {
      throw new Error('freeze manifest is invalid or belongs to another worktree; preserve it for inspection');
    }
    const originalBits = new Map(previous.entries.map((entry) => [entry.path, entry.writeBits]));
    for (const entry of entries) {
      if (originalBits.has(entry.path)) entry.writeBits = originalBits.get(entry.path);
    }
  }

  // Commit the complete original-mode plan before the first chmod. An existing
  // manifest remains in force, so retrying a partial freeze never opens the mirror.
  const manifest = {
    schema: 1,
    worktreePath: root,
    frozenAt: new Date().toISOString(),
    phase: 'freezing',
    entries,
  };
  atomicJson(manifestPath, manifest);
  faultPoint('freeze-after-plan');
  for (const entry of manifest.entries) {
    freezeFilePath(root, entry.path);
    faultPoint('freeze-after-entry');
  }
  if (freezeStatus({ cwd: root, gitDir, env }) !== 'frozen') {
    throw new Error('main checkout did not become fully frozen');
  }
  atomicJson(manifestPath, { ...manifest, phase: 'frozen' });
  return { status: 'frozen', count: manifest.entries.length };
}

export function thawCheckout({ cwd, gitDir, env = process.env } = {}) {
  const root = realpathSync(cwd);
  const manifestPath = join(gitDir, 'ph-freeze.json');
  if (!existsSync(manifestPath)) return { status: 'thawed', restored: 0 };
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (
    !manifest ||
    manifest.schema !== 1 ||
    !identifiesCheckout(manifest.worktreePath, root) ||
    !Array.isArray(manifest.entries)
  ) {
    throw new Error('freeze manifest is invalid or belongs to another worktree; preserve it for inspection');
  }
  let restored = 0;
  for (const entry of manifest.entries) {
    if (typeof entry.path !== 'string' || !Number.isInteger(entry.writeBits)) {
      throw new Error('freeze manifest contains an invalid path or permission mask');
    }
    const absolute = gitPath(root, entry.path);
    let info;
    try {
      info = lstatSync(absolute);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (info.isSymbolicLink()) continue;
    const current = info.mode & 0o7777;
    const restoreBits = entry.writeBits & 0o222;
    if (info.isFile() && info.nlink > 1 && (restoreBits & ~current) !== 0) {
      throw new Error('refusing to thaw hard-linked file without changing an outside alias: ' + entry.path);
    }
    chmodSync(absolute, current | restoreBits);
    restored += 1;
  }
  rmSync(manifestPath);
  return { status: 'thawed', restored };
}

export function freezeStatus({ cwd, gitDir, env = process.env } = {}) {
  const root = realpathSync(cwd);
  const manifestPath = join(gitDir, 'ph-freeze.json');
  if (!existsSync(manifestPath)) {
    try {
      for (const filePath of trackedEntries(root, env)) {
        const info = lstatSync(gitPath(root, filePath));
        if (!info.isSymbolicLink() && !(info.mode & 0o222)) return 'partial';
      }
      return 'thawed';
    } catch {
      return 'partial';
    }
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.schema !== 1 || !identifiesCheckout(manifest.worktreePath, root) || !Array.isArray(manifest.entries))
      return 'partial';
    let writable = 0;
    let checked = 0;
    for (const entry of manifest.entries) {
      try {
        const info = lstatSync(gitPath(root, entry.path));
        checked += 1;
        if (!info.isSymbolicLink() && info.mode & 0o222) writable += 1;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (checked === 0 || writable > 0) return 'partial';
    return 'frozen';
  } catch {
    return 'partial';
  }
}

function archiveDirtyCheckout({ cwd, env, additionalPaths = [] }) {
  const dirty = gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd, env });
  if (!dirty && additionalPaths.length === 0) return null;

  const temporary = mkdtempSync(join(tmpdir(), 'ph-main-archive-'));
  const index = join(temporary, 'index');
  const archiveEnv = { ...env, GIT_INDEX_FILE: index };
  try {
    gitText(['read-tree', 'HEAD'], { cwd, env: archiveEnv });
    gitText(['add', '-A', '--', '.'], { cwd, env: archiveEnv });
    if (additionalPaths.length > 0) {
      gitText(['add', '-f', '-A', '--', ...additionalPaths.map((filePath) => `:(literal)${filePath}`)], {
        cwd,
        env: archiveEnv,
      });
    }
    const tree = gitText(['write-tree'], { cwd, env: archiveEnv });
    const date = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', 'Z');
    const commit = gitText(
      ['commit-tree', tree, '-p', 'HEAD', '-m', 'Archive main checkout before converge recovery ' + date],
      { cwd, env: archiveEnv }
    );
    const ref = 'refs/archive/main-checkout/' + date + '-' + randomBytes(4).toString('hex');
    gitText(['update-ref', ref, commit, ''], { cwd, env });
    return ref;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function recoveryOwnerIsDead(gitDir) {
  let found = false;
  for (const name of ['ph-converge.json', 'ph-residue-recovery.json']) {
    const markerPath = join(gitDir, name);
    if (!existsSync(markerPath)) continue;
    found = true;
    try {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
      const alive = recordedProcessIsAlive(Number(marker.pid), marker.processStartToken);
      if (alive !== false) return false;
    } catch {
      return false;
    }
  }
  return found;
}

function lsofHasLiveWriter(lockPath) {
  const result = spawnSync('lsof', ['-t', '--', lockPath], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  if (result.error || String(result.stderr ?? '').trim()) return null;
  if (result.status === 0) return Boolean(String(result.stdout ?? '').trim()) || null;
  if (result.status === 1) return false;
  return null;
}

function indexLockHasLiveWriter(lockPath) {
  let target;
  try {
    target = statSync(lockPath);
  } catch {
    return null;
  }
  if (process.platform === 'linux') {
    let processEntries;
    let ownUid;
    try {
      processEntries = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
      ownUid = readFileSync('/proc/self/status', 'utf8').match(/^Uid:\s+(\d+)/m)?.[1];
    } catch {
      return null;
    }
    if (!ownUid) return null;
    let uncertain = false;
    for (const pid of processEntries) {
      let status;
      try {
        status = readFileSync(join('/proc', pid, 'status'), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') uncertain = true;
        continue;
      }
      const uid = status.match(/^Uid:\s+(\d+)/m)?.[1];
      if (!uid) {
        uncertain = true;
        continue;
      }
      if (uid !== ownUid) continue;
      let descriptors;
      try {
        descriptors = readdirSync(join('/proc', pid, 'fd'));
      } catch (error) {
        if (error.code !== 'ENOENT') uncertain = true;
        continue;
      }
      for (const descriptor of descriptors) {
        try {
          const info = statSync(join('/proc', pid, 'fd', descriptor));
          if (info.dev === target.dev && info.ino === target.ino) return true;
        } catch (error) {
          if (error.code !== 'ENOENT') uncertain = true;
        }
      }
    }
    // Some sandboxed Linux/WSL hosts deny /proc/<pid>/fd access even for
    // same-uid processes. Do not mistake that host limitation for a live writer:
    // use lsof only as a fail-closed fallback, and preserve the lock if its
    // result is unavailable or reports diagnostics.
    return uncertain ? lsofHasLiveWriter(lockPath) : false;
  }
  if (process.platform === 'darwin') return lsofHasLiveWriter(lockPath);
  return null;
}

function removeStaleIndexLock(gitDir, now = Date.now()) {
  const lockPath = join(gitDir, 'index.lock');
  let info;
  try {
    info = lstatSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return { ok: true, removed: false };
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    return { ok: false, removed: false, reason: 'main index.lock is not a regular file; preserve it for inspection' };
  }
  const ageMs = now - info.mtimeMs;
  if (ageMs < 10_000) {
    return {
      ok: false,
      removed: false,
      reason: 'main index.lock is younger than 10 seconds; preserve it and retry converge later',
    };
  }
  if (!recoveryOwnerIsDead(gitDir)) {
    return {
      ok: false,
      removed: false,
      reason:
        'main index.lock is old but no dead orchestration recovery owner proves it stale; preserve it for inspection',
    };
  }
  const liveWriter = indexLockHasLiveWriter(lockPath);
  if (liveWriter !== false) {
    return {
      ok: false,
      removed: false,
      reason:
        liveWriter === true
          ? 'main index.lock still has a live writer; preserve it and retry converge later'
          : 'main index.lock has no verifiable liveness state; preserve it for inspection',
    };
  }
  rmSync(lockPath);
  return { ok: true, removed: true };
}

function operationKey(entry) {
  return entry.marker + ':' + (entry.operation ?? 'unknown');
}

function writeResidueMarker(markerPath, value) {
  atomicJson(markerPath, {
    schema: 1,
    ...value,
    pid: process.pid,
    processStartToken: processStartToken(process.pid),
    updatedAt: new Date().toISOString(),
  });
}

function refreezePreservedMain({ cwd, gitDir, env }) {
  const manifestPath = join(gitDir, 'ph-freeze.json');
  const state = freezeStatus({ cwd, gitDir, env });
  // An old, unjournaled partial freeze has lost the original modes. Do not guess
  // which files an interrupted pre-journal freeze made read-only.
  if (state === 'partial' && !existsSync(manifestPath)) return false;
  if (state !== 'frozen') freezeCheckout({ cwd, gitDir, env });
  return freezeStatus({ cwd, gitDir, env }) === 'frozen';
}

export function recoverMainResidue({ cwd, gitDir, env = process.env } = {}) {
  const root = realpathSync(cwd);
  const markerPath = join(gitDir, 'ph-residue-recovery.json');
  const lock = removeStaleIndexLock(gitDir);
  if (!lock.ok) return { ok: false, reason: lock.reason };

  let marker = null;
  if (existsSync(markerPath)) {
    try {
      marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    } catch {
      try {
        refreezePreservedMain({ cwd: root, gitDir, env });
      } catch {}
      return { ok: false, reason: 'residue recovery marker is unreadable; preserve it for inspection' };
    }
    if (
      marker.schema !== 1 ||
      typeof marker.mainSha !== 'string' ||
      !Array.isArray(marker.operations) ||
      typeof marker.phase !== 'string'
    ) {
      try {
        refreezePreservedMain({ cwd: root, gitDir, env });
      } catch {}
      return { ok: false, reason: 'residue recovery marker is invalid; preserve it for inspection' };
    }
    if (marker.phase === 'blocked') {
      try {
        refreezePreservedMain({ cwd: root, gitDir, env });
      } catch {}
      return {
        ok: false,
        reason:
          'previous residue recovery preserved an ambiguous Git operation; inspect the archive and Git state, then remove ph-residue-recovery.json to retry',
        archiveRef: marker.archiveRef ?? null,
      };
    }
  }

  const operations = readOperations(gitDir);
  if (!marker && operations.length === 0) {
    return { ok: true, recovered: false, staleIndexLockRemoved: lock.removed };
  }

  const branchResult = gitResult(['symbolic-ref', '-q', 'HEAD'], { cwd: root, env });
  if (branchResult.status !== 0 && branchResult.status !== 1) {
    return { ok: false, reason: (branchResult.stderr || branchResult.stdout || 'could not inspect main HEAD').trim() };
  }
  if (branchResult.status === 0 && branchResult.stdout.trim() !== 'refs/heads/main') {
    return { ok: false, reason: 'designated main is attached to another branch; preserve its Git operation state' };
  }
  const head = gitText(['rev-parse', 'HEAD^{commit}'], { cwd: root, env });
  const main = gitText(['rev-parse', 'refs/heads/main^{commit}'], { cwd: root, env });
  if (marker && marker.mainSha !== main) {
    try {
      refreezePreservedMain({ cwd: root, gitDir, env });
    } catch {}
    return {
      ok: false,
      reason: 'main ref moved since residue recovery started; preserve the checkout and inspect the recovery marker',
    };
  }
  if (!marker && head !== main) {
    return { ok: false, reason: 'main HEAD differs from refs/heads/main; preserve its Git operation state' };
  }

  const keys = operations.map(operationKey);
  if (marker && keys.some((key) => !marker.operations.includes(key))) {
    try {
      refreezePreservedMain({ cwd: root, gitDir, env });
    } catch {}
    return {
      ok: false,
      reason: 'main Git operation state changed during residue recovery; preserve it and inspect the recovery marker',
    };
  }
  const manifestPath = join(gitDir, 'ph-freeze.json');
  const freezeState = freezeStatus({ cwd: root, gitDir, env });
  if (freezeState === 'partial' && !existsSync(manifestPath)) {
    return { ok: false, reason: 'main has an unjournaled partial freeze; preserve it for inspection' };
  }

  if (!marker) {
    marker = {
      schema: 1,
      mainSha: main,
      headSha: head,
      operations: keys,
      phase: 'started',
      archiveRef: null,
      startedAt: new Date().toISOString(),
    };
    writeResidueMarker(markerPath, marker);
    faultPoint('residue-after-journal');
  }

  try {
    const unsafeOperation =
      operations.length > 1 ||
      operations.some((operation) => typeof operation.operation !== 'string' || abortCommand(operation) === null);
    if (unsafeOperation) {
      const archiveRef = archiveDirtyCheckout({ cwd: root, env }) ?? marker.archiveRef ?? null;
      marker = { ...marker, phase: 'blocked', archiveRef };
      writeResidueMarker(markerPath, marker);
      const frozen = refreezePreservedMain({ cwd: root, gitDir, env });
      return {
        ok: false,
        reason: frozen
          ? 'main has an ambiguous or non-abortable Git operation; its checkout was archived and preserved frozen for inspection'
          : 'main has an ambiguous or non-abortable Git operation; its checkout was archived but could not be safely refrozen',
        archiveRef,
      };
    }

    let archiveRef = marker.archiveRef ?? null;
    const newArchiveRef = archiveDirtyCheckout({ cwd: root, env });
    if (newArchiveRef) archiveRef = newArchiveRef;
    marker = { ...marker, phase: 'archived', archiveRef };
    writeResidueMarker(markerPath, marker);
    faultPoint('residue-after-archive');

    thawCheckout({ cwd: root, gitDir, env });
    marker = { ...marker, phase: 'thawed' };
    writeResidueMarker(markerPath, marker);
    faultPoint('residue-after-thaw');

    if (operations.length === 1) {
      const command = abortCommand(operations[0]);
      const result = spawnSync('git', command.slice(4).trim().split(/\s+/), {
        cwd: root,
        env,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (result.error || result.status !== 0) {
        throw new Error(
          (result.stderr || result.stdout || result.error?.message || 'Git operation abort failed').trim()
        );
      }
      marker = { ...marker, phase: 'aborted' };
      writeResidueMarker(markerPath, marker);
      faultPoint('residue-after-abort');
    }

    const currentMain = gitText(['rev-parse', 'refs/heads/main^{commit}'], { cwd: root, env });
    if (currentMain !== marker.mainSha)
      throw new Error('refs/heads/main moved during residue recovery; preserve the checkout');
    gitText(['reset', '--hard', 'refs/heads/main'], { cwd: root, env });
    gitText(['clean', '-fd'], { cwd: root, env });

    const remaining = readOperations(gitDir);
    if (remaining.length > 0) {
      throw new Error(
        'Git operation markers remain after abort and reset: ' + remaining.map((entry) => entry.marker).join(', ')
      );
    }
    if (gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: root, env })) {
      throw new Error('main is not clean after operation-state recovery');
    }
    marker = { ...marker, phase: 'reset' };
    writeResidueMarker(markerPath, marker);
    faultPoint('residue-before-freeze');
    freezeCheckout({ cwd: root, gitDir, env });
    marker = { ...marker, phase: 'frozen' };
    writeResidueMarker(markerPath, marker);
    faultPoint('residue-after-freeze');
    rmSync(markerPath);
    const recoveredOperations = marker.operations.map((key) => {
      const separator = key.indexOf(':');
      const operation = key.slice(separator + 1);
      return operation === 'unknown' ? key.slice(0, separator) : operation;
    });
    return {
      ok: true,
      recovered: true,
      archiveRef,
      staleIndexLockRemoved: lock.removed,
      // The operation marker may already be gone after a crash at
      // residue-after-abort. Report the journaled operation that recovery cleared,
      // not only the markers still present on this retry.
      abortedRefusedMerge: marker.operations.includes('MERGE_HEAD:merge'),
      operations: recoveredOperations,
    };
  } catch (error) {
    try {
      refreezePreservedMain({ cwd: root, gitDir, env });
    } catch {}
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      archiveRef: marker.archiveRef ?? null,
    };
  }
}

function writeConvergeMarker(markerPath, value) {
  mkdirSync(dirname(markerPath), { recursive: true });
  atomicJson(markerPath, {
    schema: 1,
    ...value,
    pid: process.pid,
    processStartToken: processStartToken(process.pid),
    startedAt: new Date().toISOString(),
  });
}

function worktreeHasOnlyExpectedBase({ cwd, oldSha, env }) {
  const oldTree = gitText(['rev-parse', oldSha + '^{tree}'], { cwd, env });
  const indexTree = gitText(['write-tree'], { cwd, env });
  if (indexTree !== oldTree) return false;
  if (gitResult(['diff', '--quiet', oldSha, '--'], { cwd, env }).status !== 0) return false;
  return gitText(['ls-files', '--others', '--exclude-standard', '-z'], { cwd, env }) === '';
}

// How far back along main's first-parent chain a lagging mirror is looked up
// before it is treated as unrecognisable and archived and reset instead.
const LAGGING_MIRROR_SCAN_LIMIT = 500;

// The mirror is a plain stale copy when its index holds the tree of a commit
// the caller named or of a commit on main's first-parent chain. That lookup
// needs no recorded position, so a mirror any number of landings behind (for
// example after a lander died between the ref update and its converge) is
// found the same way as one that is a single landing behind.
function findCheckoutBase({ cwd, target, oldSha, env }) {
  const indexTree = gitText(['write-tree'], { cwd, env });
  if (oldSha) {
    const named = gitResult(['rev-parse', '--verify', '--quiet', oldSha + '^{tree}'], { cwd, env });
    if (named.status === 0 && named.stdout.trim() === indexTree) return { sha: oldSha, behind: null };
  }
  const chain = gitResult(
    ['log', '--first-parent', '-n', String(LAGGING_MIRROR_SCAN_LIMIT), '--format=%H %T', target],
    {
      cwd,
      env,
    }
  );
  if (chain.status !== 0) return null;
  const lines = chain.stdout.split('\n').filter(Boolean);
  for (let behind = 0; behind < lines.length; behind += 1) {
    const [sha, tree] = lines[behind].split(' ');
    if (tree === indexTree) return { sha, behind };
  }
  return null;
}

function checkoutPathKey(filePath) {
  return filePath.normalize('NFD').toUpperCase().toLowerCase().normalize('NFD');
}

function sameExistingCheckoutPath(cwd, leftPath, rightPath) {
  const left = gitPath(cwd, leftPath);
  const right = gitPath(cwd, rightPath);

  let leftInfo;
  let rightInfo;
  try {
    leftInfo = lstatSync(left);
    rightInfo = lstatSync(right);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
  if (leftInfo.isSymbolicLink() || rightInfo.isSymbolicLink()) {
    throw new Error('cannot safely compare filesystem-equivalent ignored paths through symbolic links');
  }
  if (left === right) return true;

  const leftStats = lstatSync(left, { bigint: true });
  const rightStats = lstatSync(right, { bigint: true });
  if (leftStats.dev === 0n || leftStats.ino === 0n || rightStats.dev === 0n || rightStats.ino === 0n) {
    throw new Error('cannot verify filesystem identity for ignored path collision: ' + leftPath);
  }
  if (leftStats.dev !== rightStats.dev || leftStats.ino !== rightStats.ino) return false;

  const leftParent = dirname(left);
  const rightParent = dirname(right);
  const leftParentStats = statSync(leftParent, { bigint: true });
  const rightParentStats = statSync(rightParent, { bigint: true });
  if (!leftParentStats.isDirectory() || !rightParentStats.isDirectory()) return false;
  if (leftParentStats.dev === 0n || leftParentStats.ino === 0n) {
    throw new Error('cannot verify parent filesystem identity for ignored path collision: ' + leftPath);
  }
  if (leftParentStats.dev !== rightParentStats.dev || leftParentStats.ino !== rightParentStats.ino) return false;
  if (checkoutPathKey(basename(left)) !== checkoutPathKey(basename(right))) return false;

  const matchingEntries = readdirSync(leftParent).filter(
    (entry) => checkoutPathKey(entry) === checkoutPathKey(basename(left))
  );
  if (matchingEntries.length > 1) return false;
  if (matchingEntries.length === 0) {
    throw new Error('cannot resolve filesystem entry for ignored path collision: ' + leftPath);
  }
  const entryStats = lstatSync(join(leftParent, matchingEntries[0]), { bigint: true });
  if (entryStats.dev !== leftStats.dev || entryStats.ino !== leftStats.ino) {
    throw new Error('filesystem entry identity is ambiguous for ignored path collision: ' + leftPath);
  }
  return true;
}

export function findIgnoredCheckoutConflicts({ cwd, ignoredPaths, trackedPaths }) {
  return ignoredPaths.filter((ignoredPath) => {
    const filePath = ignoredPath.replace(/\/+$/, '');
    const ignoredParts = filePath.split('/');
    const ignoredKeys = ignoredParts.map(checkoutPathKey);
    return trackedPaths.some((trackedPath) => {
      const trackedParts = trackedPath.split('/');
      const sharedDepth = Math.min(ignoredParts.length, trackedParts.length);
      for (let index = 0; index < sharedDepth; index += 1) {
        if (ignoredKeys[index] !== checkoutPathKey(trackedParts[index])) return false;
      }

      if (ignoredParts.length <= trackedParts.length) {
        return sameExistingCheckoutPath(cwd, filePath, trackedParts.slice(0, ignoredParts.length).join('/'));
      }
      return sameExistingCheckoutPath(cwd, ignoredParts.slice(0, trackedParts.length).join('/'), trackedPath);
    });
  });
}

function ignoredCheckoutConflicts({ cwd, target, env }) {
  const ignoredPaths = gitPaths(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
    cwd,
    env,
  });
  if (ignoredPaths.length === 0) return [];

  const trackedPaths = gitPaths(['ls-tree', '-r', '--name-only', '-z', target], { cwd, env });
  const ignoredFiles = [];
  for (const ignoredPath of ignoredPaths) {
    if (!ignoredPath.endsWith('/')) {
      ignoredFiles.push(ignoredPath);
      continue;
    }

    const directoryPath = ignoredPath.replace(/\/+$/, '');
    const directoryParts = directoryPath.split('/');
    const directoryKeys = directoryParts.map(checkoutPathKey);
    const trackedAncestor = trackedPaths.find((trackedPath) => {
      const trackedParts = trackedPath.split('/');
      if (trackedParts.length > directoryParts.length) return false;
      for (let index = 0; index < trackedParts.length; index += 1) {
        if (checkoutPathKey(trackedParts[index]) !== directoryKeys[index]) return false;
      }
      return sameExistingCheckoutPath(cwd, trackedPath, directoryParts.slice(0, trackedParts.length).join('/'));
    });
    if (trackedAncestor) {
      throw new Error('target file would replace ignored directory data during mirror converge: ' + directoryPath);
    }

    const trackedDescendants = trackedPaths.filter((trackedPath) => {
      const trackedParts = trackedPath.split('/');
      if (trackedParts.length <= directoryParts.length) return false;
      for (let index = 0; index < directoryParts.length; index += 1) {
        if (directoryKeys[index] !== checkoutPathKey(trackedParts[index])) return false;
      }
      return sameExistingCheckoutPath(cwd, directoryPath, trackedParts.slice(0, directoryParts.length).join('/'));
    });
    if (trackedDescendants.length > 0) {
      for (const trackedPath of trackedDescendants) {
        try {
          lstatSync(resolve(cwd, trackedPath));
        } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
          throw error;
        }

        const ignoreResult = gitResult(['check-ignore', '--quiet', '--', trackedPath], { cwd, env });
        if (ignoreResult.status === 0) ignoredFiles.push(trackedPath);
        else if (ignoreResult.status !== 1) {
          throw new Error((ignoreResult.stderr || 'git check-ignore failed for ' + trackedPath).trim());
        }
      }
    }
  }
  return findIgnoredCheckoutConflicts({ cwd, ignoredPaths: ignoredFiles, trackedPaths });
}

// Preserve whatever the mirror holds under refs/archive/main-checkout/, then make
// it equal main. Used when the checkout is not a plain stale copy, and by the
// resume path for an interrupted converge.
function healCheckout({ cwd, gitDir, env, markerPath }) {
  thawCheckout({ cwd, gitDir, env });
  const ignoredCollisions = ignoredCheckoutConflicts({ cwd, target: 'refs/heads/main', env });
  const archiveRef = archiveDirtyCheckout({ cwd, env, additionalPaths: ignoredCollisions });
  gitText(['reset', '--hard', 'refs/heads/main'], { cwd, env });
  gitText(['clean', '-fd'], { cwd, env });
  freezeCheckout({ cwd, gitDir, env });
  rmSync(markerPath, { force: true });
  return { ok: true, recovered: true, archiveRef };
}

export function convergeCheckout({ cwd, gitDir, commonDir, oldSha, newSha, env = process.env } = {}) {
  const root = realpathSync(cwd);
  const residue = recoverMainResidue({ cwd: root, gitDir, env });
  if (!residue.ok) {
    return {
      ok: false,
      reason: residue.reason,
      ...(residue.archiveRef ? { archiveRef: residue.archiveRef } : {}),
    };
  }
  const decorate = (result) => {
    if (!residue.recovered) return result;
    return {
      ...result,
      // recovered covers both interrupted checkout convergence and operation
      // residue recovery. Keep the specific flag too, so callers can distinguish
      // which recovery path changed the checkout.
      recovered: result.recovered === true || residue.recovered === true,
      residueRecovered: true,
      abortedRefusedMerge: residue.abortedRefusedMerge,
      archiveRef: residue.archiveRef ?? null,
      operations: residue.operations,
    };
  };
  const markerPath = join(gitDir, 'ph-converge.json');
  const target = gitText(['rev-parse', '--verify', 'refs/heads/main^{commit}'], { cwd: root, env });

  if (newSha && newSha !== target) {
    const isAncestor = gitResult(['merge-base', '--is-ancestor', newSha, target], { cwd: root, env });
    if (isAncestor.status !== 0) {
      return { ok: false, reason: 'refs/heads/main moved outside the expected landing lineage' };
    }
  }

  const markerExists = existsSync(markerPath);
  if (markerExists) {
    const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    if (marker.schema !== 1 || typeof marker.new !== 'string') {
      return { ok: false, reason: 'converge marker is invalid; preserve it for inspection' };
    }
    try {
      return decorate(healCheckout({ cwd: root, gitDir, env, markerPath }));
    } catch (error) {
      try {
        freezeCheckout({ cwd: root, gitDir, env });
      } catch {}
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  const head = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, env });
  const headTree = gitText(['rev-parse', target + '^{tree}'], { cwd: root, env });
  const indexTree = gitText(['write-tree'], { cwd: root, env });
  const status = gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: root, env });
  if (head === target && indexTree === headTree && !status) {
    try {
      freezeCheckout({ cwd: root, gitDir, env });
      return decorate({ ok: true, recovered: false });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  const attached = gitResult(['symbolic-ref', '-q', 'HEAD'], { cwd: root, env });
  if (attached.status === 0 && attached.stdout.trim() !== 'refs/heads/main') {
    return { ok: false, reason: 'designated main checkout is attached to a different branch' };
  }

  // A plain stale mirror, however many landings behind, is converged in place.
  // Anything else (a local edit, a staged file no commit contains, a base older
  // than the scan limit) is archived first and then reset to main. The marker
  // is written before the first change so an interrupted heal resumes.
  const base = findCheckoutBase({ cwd: root, target, oldSha, env });
  let ignoredCollisions;
  try {
    ignoredCollisions = ignoredCheckoutConflicts({ cwd: root, target, env });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (!base || !worktreeHasOnlyExpectedBase({ cwd: root, oldSha: base.sha, env }) || ignoredCollisions.length > 0) {
    writeConvergeMarker(markerPath, { old: null, new: target });
    try {
      return decorate(healCheckout({ cwd: root, gitDir, env, markerPath }));
    } catch (error) {
      try {
        freezeCheckout({ cwd: root, gitDir, env });
      } catch {}
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const previous = base.sha;

  writeConvergeMarker(markerPath, { old: previous, new: target });
  try {
    thawCheckout({ cwd: root, gitDir, env });
    faultPoint('converge-after-thaw');
    // Chmod during freeze/thaw invalidates Git's cached stat data. Refresh it
    // while the expected base is still on disk so read-tree does not mistake
    // unchanged mode-only entries for worktree edits. Recheck the tree too,
    // because an external edit during the thaw window must stop convergence.
    if (!worktreeHasOnlyExpectedBase({ cwd: root, oldSha: previous, env })) {
      throw new Error('main checkout changed while it was being thawed; preserve it before converge');
    }
    gitText(['update-index', '--refresh'], { cwd: root, env });
    if (attached.status !== 0 && head !== target) {
      gitText(['update-ref', '--no-deref', 'HEAD', target, head], { cwd: root, env });
    }
    gitText(['read-tree', '-m', '-u', previous, target], { cwd: root, env });
    faultPoint('converge-after-read-tree');
    if (
      gitText(['rev-parse', 'HEAD^{tree}'], { cwd: root, env }) !== gitText(['write-tree'], { cwd: root, env }) ||
      gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: root, env })
    ) {
      throw new Error('main checkout did not converge to a clean target tree');
    }
    freezeCheckout({ cwd: root, gitDir, env });
    rmSync(markerPath);
    return decorate({ ok: true, recovered: false, ...(base.behind === null ? {} : { landingsBehind: base.behind }) });
  } catch (error) {
    try {
      freezeCheckout({ cwd: root, gitDir, env });
    } catch {}
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
