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

function checkoutTree({ cwd, env, indexBase = 'HEAD', additionalPaths = [] }) {
  const temporary = mkdtempSync(join(tmpdir(), 'ph-main-archive-'));
  const index = join(temporary, 'index');
  const archiveEnv = { ...env, GIT_INDEX_FILE: index };
  try {
    gitText(['read-tree', indexBase], { cwd, env: archiveEnv });
    gitText(['add', '-A', '--', '.'], { cwd, env: archiveEnv });
    if (additionalPaths.length > 0) {
      gitText(['add', '-f', '-A', '--', ...additionalPaths.map((filePath) => `:(literal)${filePath}`)], {
        cwd,
        env: archiveEnv,
      });
    }
    return gitText(['write-tree'], { cwd, env: archiveEnv });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function archiveDirtyCheckout({ cwd, env, indexBase, cleanTree, additionalPaths = [] }) {
  const tree = checkoutTree({ cwd, env, indexBase, additionalPaths });
  if (additionalPaths.length === 0) {
    if (tree === cleanTree) return { archiveRef: null, tree };

    const headTree = gitText(['rev-parse', 'HEAD^{tree}'], { cwd, env });
    const dirty = gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd, env });
    if (!dirty && tree === headTree) return { archiveRef: null, tree };
  }

  const date = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', 'Z');
  const parents = ['-p', 'HEAD'];
  if (indexBase && indexBase !== tree) {
    // Keep the staged tree reachable through the same durable ref as the working files.
    const staged = gitText(['commit-tree', indexBase, '-p', 'HEAD', '-m', 'Archive main index ' + date], { cwd, env });
    parents.push('-p', staged);
  }
  const commit = gitText(
    ['commit-tree', tree, ...parents, '-m', 'Archive main checkout before converge recovery ' + date],
    { cwd, env }
  );
  const ref = 'refs/archive/main-checkout/' + date + '-' + randomBytes(4).toString('hex');
  gitText(['update-ref', ref, commit, ''], { cwd, env });
  return { archiveRef: ref, tree };
}

function treeWithoutPaths({ cwd, env, tree, paths }) {
  const temporary = mkdtempSync(join(tmpdir(), 'ph-main-checkout-'));
  const index = join(temporary, 'index');
  const indexEnv = { ...env, GIT_INDEX_FILE: index };
  try {
    gitText(['read-tree', tree], { cwd, env: indexEnv });
    if (paths.length > 0) {
      gitText(['update-index', '--force-remove', '-z', '--stdin'], {
        cwd,
        env: indexEnv,
        input: paths.join('\0') + '\0',
      });
    }
    return gitText(['write-tree'], { cwd, env: indexEnv });
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function blobAtPath({ cwd, env, tree, filePath, physicalPath = filePath }) {
  const result = gitResult(['ls-tree', '-r', '-z', tree], { cwd, env });
  if (result.status !== 0)
    throw new Error((result.stderr || result.stdout || 'could not inspect archived path').trim());
  const entries = result.stdout
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const separator = entry.indexOf('\t');
      const [mode, type, oid] = entry.slice(0, separator).split(' ');
      return { mode, type, oid, path: entry.slice(separator + 1) };
    });
  const entry =
    entries.find((candidate) => candidate.path === filePath) ??
    entries.find((candidate) => sameExistingCheckoutPath(cwd, physicalPath, candidate.path));
  if (!entry) throw new Error('recovery archive is missing ignored collision: ' + filePath);
  if (entry.type !== 'blob' || !entry.oid) {
    throw new Error('recovery archive has an invalid ignored collision entry: ' + filePath);
  }
  return { mode: entry.mode, oid: entry.oid, path: entry.path };
}

function preserveArchivedCollision({ cwd, env, tree, filePath, backupPath, archivePath, archiveOid }) {
  const original = gitPath(cwd, filePath);
  const backup = gitPath(cwd, backupPath);
  const originalExists = existsSync(original);
  const backupExists = existsSync(backup);
  if (originalExists && backupExists) {
    throw new Error('both original and recovery backup exist for ignored collision: ' + filePath);
  }
  if (!originalExists && !backupExists) return;
  const archived = blobAtPath({ cwd, env, tree, filePath: archivePath });
  if (archived.oid !== archiveOid) {
    throw new Error('recovery archive entry changed for ignored collision: ' + filePath);
  }
  if (originalExists) renameSync(original, backup);

  const actual = gitText(['hash-object', `--path=${filePath}`, '--', backup], { cwd, env });
  if (actual !== archived.oid) {
    if (!existsSync(original)) renameSync(backup, original);
    throw new Error('ignored collision changed after its recovery archive was created; preserve it before converge');
  }
  rmSync(backup);
}

function removeArchivedCollisionBackups({ cwd, env, tree, target, moves }) {
  for (const move of moves) {
    const backup = gitPath(cwd, move.backup);
    if (!existsSync(backup)) continue;

    const archived = blobAtPath({ cwd, env, tree, filePath: move.archivePath });
    const targetBlob = blobAtPath({ cwd, env, tree: target, filePath: move.path });
    const backupOid = gitText(['hash-object', `--path=${move.path}`, '--', backup], { cwd, env });
    const originalOid = gitText(['hash-object', `--path=${move.path}`, '--', gitPath(cwd, move.path)], { cwd, env });
    if (archived.oid !== move.archiveOid || backupOid !== move.archiveOid || originalOid !== targetBlob.oid) {
      throw new Error('cannot verify archived collision and restored target before cleanup: ' + move.path);
    }
    rmSync(backup);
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
      const archiveRef = archiveDirtyCheckout({ cwd: root, env }).archiveRef ?? marker.archiveRef ?? null;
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
    const newArchiveRef = archiveDirtyCheckout({ cwd: root, env }).archiveRef;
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
  const chain = gitResult(
    ['log', '--first-parent', '-n', String(LAGGING_MIRROR_SCAN_LIMIT), '--format=%H %T', target],
    {
      cwd,
      env,
    }
  );
  if (chain.status !== 0) return null;
  const lines = chain.stdout.split('\n').filter(Boolean);

  if (oldSha) {
    const named = gitResult(['rev-parse', '--verify', '--quiet', oldSha + '^{commit}'], { cwd, env });
    if (named.status === 0) {
      const commit = named.stdout.trim();
      const behind = lines.findIndex((line) => {
        const [sha, tree] = line.split(' ');
        return sha === commit && tree === indexTree;
      });
      if (behind >= 0) return { sha: commit, behind };
    }
  }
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

function checkoutMatchesTree({ cwd, env, tree }) {
  return (
    gitText(['write-tree'], { cwd, env }) === tree &&
    !gitText(['status', '--porcelain=v1', '--untracked-files=all'], { cwd, env })
  );
}

function healCheckout({
  cwd,
  gitDir,
  env,
  markerPath,
  target,
  marker = null,
  attached = false,
  old = null,
  plainStale = false,
  landingsBehind = null,
}) {
  thawCheckout({ cwd, gitDir, env });
  faultPoint('converge-after-thaw');
  if (marker?.new && marker.new !== target) {
    throw new Error('refs/heads/main moved during safe converge; preserve it before recovery');
  }
  if (gitText(['rev-parse', 'refs/heads/main^{commit}'], { cwd, env }) !== target) {
    throw new Error('refs/heads/main moved during safe converge; preserve it before recovery');
  }

  const targetTree = gitText(['rev-parse', target + '^{tree}'], { cwd, env });
  // An attached HEAD advances with main. For old journals without a phase, require the
  // index and working files to match before treating that HEAD as a completed checkout.
  if (
    marker?.method === 'safe-checkout' &&
    gitText(['rev-parse', 'HEAD^{commit}'], { cwd, env }) === target &&
    (marker.phase === 'checking-out' ||
      (marker.phase === undefined && checkoutMatchesTree({ cwd, env, tree: targetTree })))
  ) {
    const archiveTree = marker.archiveRef
      ? gitText(['rev-parse', marker.archiveRef + '^{tree}'], { cwd, env })
      : gitText(['rev-parse', `${marker.safeCommit}^{tree}`], { cwd, env });
    removeArchivedCollisionBackups({
      cwd,
      env,
      tree: archiveTree,
      target: targetTree,
      moves: marker.collisionMoves,
    });
    if (!checkoutMatchesTree({ cwd, env, tree: targetTree })) {
      throw new Error('main checkout changed after safe converge checkout; preserve it before recovery');
    }
    if (marker.attached && gitResult(['symbolic-ref', '-q', 'HEAD'], { cwd, env }).status !== 0) {
      gitText(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd, env });
    }
    freezeCheckout({ cwd, gitDir, env });
    rmSync(markerPath, { force: true });
    return { ok: true, recovered: true, archiveRef: marker.archiveRef ?? null };
  }

  let state = marker;
  if (!state?.safeCommit) {
    const sourceHead = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd, env });
    // The local index still knows which paths were tracked before main advanced,
    // including files in ignored locations that the new tree deletes.
    const indexBase = gitText(['write-tree'], { cwd, env });
    const previous = marker?.old ?? old;
    const cleanTree = previous && worktreeHasOnlyExpectedBase({ cwd, env, oldSha: previous }) ? indexBase : undefined;
    const ignoredCollisions = ignoredCheckoutConflicts({ cwd, target, env });
    const archive = archiveDirtyCheckout({ cwd, env, indexBase, cleanTree, additionalPaths: ignoredCollisions });
    const currentIgnoredCollisions = ignoredCheckoutConflicts({ cwd, target, env });
    if (
      gitText(['write-tree'], { cwd, env }) !== indexBase ||
      currentIgnoredCollisions.join('\0') !== ignoredCollisions.join('\0') ||
      checkoutTree({ cwd, env, indexBase, additionalPaths: currentIgnoredCollisions }) !== archive.tree
    ) {
      throw new Error('main checkout changed after its recovery archive was created; preserve it before converge');
    }

    const collisionMoves = ignoredCollisions.map((filePath) => {
      const archived = blobAtPath({ cwd, env, tree: archive.tree, filePath, physicalPath: filePath });
      return {
        path: filePath,
        backup: filePath + '.ph-converge-' + randomBytes(8).toString('hex'),
        archivePath: archived.path,
        archiveOid: archived.oid,
      };
    });
    const safeTree = treeWithoutPaths({
      cwd,
      env,
      tree: archive.tree,
      paths: collisionMoves.map((move) => move.archivePath),
    });
    const safeCommit = gitText(
      ['commit-tree', safeTree, '-p', sourceHead, '-m', 'Prepare main checkout for safe converge'],
      { cwd, env }
    );
    state = {
      old: marker?.old ?? old,
      new: target,
      method: 'safe-checkout',
      phase: 'prepared',
      sourceHead,
      indexBase,
      safeCommit,
      archiveRef: archive.archiveRef,
      attached: marker?.attached ?? attached,
      collisionMoves,
    };
    writeConvergeMarker(markerPath, state);
    faultPoint('converge-after-safe-marker');
  }

  if (
    state.method !== 'safe-checkout' ||
    typeof state.sourceHead !== 'string' ||
    typeof state.safeCommit !== 'string' ||
    !Array.isArray(state.collisionMoves) ||
    state.collisionMoves.some(
      (move) =>
        !move ||
        typeof move.path !== 'string' ||
        typeof move.backup !== 'string' ||
        typeof move.archivePath !== 'string' ||
        typeof move.archiveOid !== 'string'
    )
  ) {
    throw new Error('safe converge marker is invalid; preserve it for inspection');
  }
  if (gitText(['rev-parse', 'refs/heads/main^{commit}'], { cwd, env }) !== target) {
    throw new Error('refs/heads/main moved during safe converge; preserve it before recovery');
  }
  const knownCollisions = new Set(state.collisionMoves.map((move) => move.path));
  const unarchivedCollisions = ignoredCheckoutConflicts({ cwd, target, env }).filter(
    (filePath) => !knownCollisions.has(filePath)
  );
  if (unarchivedCollisions.length > 0) {
    throw new Error(
      'new ignored collision appeared during safe converge; preserve it before retry: ' + unarchivedCollisions[0]
    );
  }

  const archiveTree = state.archiveRef
    ? gitText(['rev-parse', state.archiveRef + '^{tree}'], { cwd, env })
    : gitText(['rev-parse', `${state.safeCommit}^{tree}`], { cwd, env });
  for (const move of state.collisionMoves ?? []) {
    preserveArchivedCollision({
      cwd,
      env,
      tree: archiveTree,
      filePath: move.path,
      backupPath: move.backup,
      archivePath: move.archivePath,
      archiveOid: move.archiveOid,
    });
  }

  const currentHead = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd, env });
  if (currentHead === state.sourceHead) {
    gitText(['update-ref', '--no-deref', 'HEAD', state.safeCommit, state.sourceHead], { cwd, env });
  } else if (currentHead !== state.safeCommit) {
    throw new Error('main checkout HEAD changed during safe converge; preserve it before recovery');
  }
  const currentIndex = gitText(['write-tree'], { cwd, env });
  const safeTree = gitText(['rev-parse', `${state.safeCommit}^{tree}`], { cwd, env });
  if (currentIndex !== safeTree) {
    if (state.indexBase && currentIndex !== state.indexBase) {
      throw new Error('main index changed after its recovery archive was created; preserve it before converge');
    }
    // A previous implementation only archived the worktree. If such a journal
    // resumes with an index that belongs to neither tree nor main history, preserve it now.
    if (!state.indexBase && !findCheckoutBase({ cwd, env, target, oldSha: state.old })) {
      archiveDirtyCheckout({ cwd, env, indexBase: currentIndex });
      if (gitText(['write-tree'], { cwd, env }) !== currentIndex) {
        throw new Error('main index changed after its recovery archive was created; preserve it before converge');
      }
    }
  }
  gitText(['read-tree', '--reset', state.safeCommit], { cwd, env });
  faultPoint('converge-after-read-tree');
  if (state.phase !== 'checking-out') {
    state = { ...state, phase: 'checking-out' };
    writeConvergeMarker(markerPath, state);
  }
  gitText(['checkout', '--no-overwrite-ignore', '--detach', target], { cwd, env });
  if (state.attached) gitText(['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd, env });

  if (
    gitText(['rev-parse', 'HEAD^{commit}'], { cwd, env }) !== target ||
    !checkoutMatchesTree({ cwd, env, tree: targetTree })
  ) {
    throw new Error('main checkout did not converge to a clean target tree');
  }
  freezeCheckout({ cwd, gitDir, env });
  faultPoint('converge-after-freeze');
  rmSync(markerPath, { force: true });
  return {
    ok: true,
    recovered: !plainStale || (state.collisionMoves?.length ?? 0) > 0,
    archiveRef: state.archiveRef ?? null,
    ...(plainStale && landingsBehind !== null ? { landingsBehind } : {}),
  };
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
      archiveRef: residue.archiveRef,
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

  const head = gitText(['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, env });
  const attached = gitResult(['symbolic-ref', '-q', 'HEAD'], { cwd: root, env });
  if (attached.status === 0 && attached.stdout.trim() !== 'refs/heads/main') {
    return { ok: false, reason: 'designated main checkout is attached to a different branch' };
  }
  const markerExists = existsSync(markerPath);
  let marker = null;
  if (markerExists) {
    try {
      marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    } catch {
      return { ok: false, reason: 'converge marker is unreadable; preserve it for inspection' };
    }
    if (
      !marker ||
      marker.schema !== 1 ||
      typeof marker.new !== 'string' ||
      (marker.method === 'safe-checkout' &&
        ((marker.phase !== undefined && marker.phase !== 'prepared' && marker.phase !== 'checking-out') ||
          typeof marker.sourceHead !== 'string' ||
          (marker.indexBase !== undefined && typeof marker.indexBase !== 'string') ||
          typeof marker.safeCommit !== 'string' ||
          !Array.isArray(marker.collisionMoves) ||
          marker.collisionMoves.some(
            (move) =>
              !move ||
              typeof move.path !== 'string' ||
              typeof move.backup !== 'string' ||
              !move.backup.startsWith(move.path + '.ph-converge-') ||
              !/^[a-f0-9]{16}$/.test(move.backup.slice((move.path + '.ph-converge-').length)) ||
              typeof move.archivePath !== 'string' ||
              typeof move.archiveOid !== 'string'
          )))
    ) {
      return { ok: false, reason: 'converge marker is invalid; preserve it for inspection' };
    }
  }
  if (marker?.method === 'safe-checkout' && marker.new !== target) {
    return { ok: false, reason: 'refs/heads/main moved during safe converge; preserve it before recovery' };
  }
  const safeMarkerHead = marker?.method === 'safe-checkout' && [marker.sourceHead, marker.safeCommit].includes(head);
  if (attached.status !== 0 && head !== target && !safeMarkerHead) {
    const reachable = gitResult(['merge-base', '--is-ancestor', head, target], { cwd: root, env });
    if (reachable.status !== 0) {
      return {
        ok: false,
        reason: 'detached main checkout HEAD is not reachable from refs/heads/main; preserve it before converge',
      };
    }
  }

  if (markerExists) {
    try {
      return decorate(
        healCheckout({
          cwd: root,
          gitDir,
          env,
          markerPath,
          target,
          marker,
          attached: attached.status === 0,
        })
      );
    } catch (error) {
      try {
        freezeCheckout({ cwd: root, gitDir, env });
      } catch {}
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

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

  const base = findCheckoutBase({ cwd: root, target, oldSha, env });
  let plainStale = false;
  try {
    plainStale = Boolean(base && worktreeHasOnlyExpectedBase({ cwd: root, oldSha: base.sha, env }));
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  writeConvergeMarker(markerPath, {
    old: base?.sha ?? null,
    new: target,
    attached: attached.status === 0,
  });
  try {
    const result = healCheckout({
      cwd: root,
      gitDir,
      env,
      markerPath,
      target,
      marker: JSON.parse(readFileSync(markerPath, 'utf8')),
      attached: attached.status === 0,
      old: base?.sha ?? null,
      plainStale,
      landingsBehind: base?.behind ?? null,
    });
    return decorate(result);
  } catch (error) {
    try {
      freezeCheckout({ cwd: root, gitDir, env });
    } catch {}
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
