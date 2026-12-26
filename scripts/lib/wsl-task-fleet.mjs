import * as fs from 'node:fs';
import { release } from 'node:os';
import { posix } from 'node:path';

export function isWslRuntime() {
  return process.platform === 'linux' && /microsoft|wsl/i.test(release());
}

const unescapeMount = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
const windowsSpelling = (path) => /^[a-z]:[\\/]|^\\\\/i.test(path);
const driveMount = (path) => /^\/mnt\/[a-z](?:\/|$)/i.test(path);

export function windowsMounts(mountInfo) {
  return mountInfo.split('\n').flatMap((line) => {
    const [left, right] = line.split(' - ');
    if (!left || !right) return [];
    const mount = left.split(' ')[4];
    const type = right.split(' ')[0];
    return mount && /^(9p|drvfs|v9fs)$/i.test(type) ? [unescapeMount(mount)] : [];
  });
}

function foreign(path, mounts) {
  return (
    windowsSpelling(path) ||
    driveMount(path) ||
    mounts.some((mount) => path === mount || path.startsWith(mount === '/' ? '/' : mount + '/'))
  );
}

function refuse() {
  throw new Error(
    'WSL task:start refuses a Windows-mounted worktree fleet; no task will be provisioned. ' +
      'Preserve existing worktrees; use the documented native WSL clone/main recovery procedure (PEWORK-325).'
  );
}

// Walk native path components only. Check each mount before lstat, and expand
// symlinks one component at a time so an alias cannot enter a known foreign mount.
// This is a preflight for visible mounts and links, not a race-proof filesystem
// security boundary against concurrent mount or symlink replacement.
export function assertNativePath(path, mounts, io = fs) {
  if (typeof path !== 'string' || !path || path.includes('\0')) throw new Error('invalid worktree fleet path');
  if (windowsSpelling(path)) refuse();
  if (!posix.isAbsolute(path)) throw new Error('worktree fleet path must be absolute');
  let pending = path.split('/');
  let current = '/';
  let links = 0;
  while (pending.length) {
    const part = pending.shift();
    if (!part || part === '.') continue;
    if (part === '..') {
      current = posix.dirname(current);
      continue;
    }
    const next = posix.join(current, part);
    if (foreign(next, mounts)) refuse();
    let stat;
    try {
      stat = io.lstatSync(next);
    } catch (error) {
      // A missing native path is still subject to the existing Git identity
      // checks. No filesystem access is needed for the remaining components.
      if (error?.code !== 'ENOENT') throw error;
      current = next;
      continue;
    }
    if (stat.isSymbolicLink()) {
      if (++links > 40) throw new Error('too many symlinks in worktree fleet path');
      const target = io.readlinkSync(next);
      if (windowsSpelling(target)) refuse();
      if (posix.isAbsolute(target)) current = '/';
      pending = target.split('/').concat(pending);
    } else {
      current = next;
    }
  }
}

function nativePointer(path, mounts, io) {
  assertNativePath(path, mounts, io);
  let stat;
  try {
    stat = io.statSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile() || stat.size > 8192) throw new Error('invalid native Git path pointer');
  return io.readFileSync(path, 'utf8').trim();
}

function pointerPath(base, value) {
  if (!value || value.includes('\n') || value.includes('\0')) throw new Error('invalid native Git path pointer');
  if (windowsSpelling(value)) refuse();
  return posix.isAbsolute(value) ? value : base + '/' + value;
}

export function assertNativeWslCaller(
  cwd,
  { wsl = isWslRuntime(), io = fs, mountInfo = null, env = process.env, requireCheckout = true } = {}
) {
  if (!wsl) return null;
  const mounts = windowsMounts(mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8'));
  // Git environment overrides can redirect discovery before the repository
  // configuration is available. Require an unambiguous checkout for this command.
  if (['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE'].some((key) => env[key])) {
    throw new Error('WSL task:start requires Git discovery without GIT_DIR, GIT_COMMON_DIR or GIT_WORK_TREE overrides');
  }
  const absoluteCwd = posix.isAbsolute(cwd) ? cwd : process.cwd() + '/' + cwd;
  assertNativePath(absoluteCwd, mounts, io);
  let directory = io.realpathSync(absoluteCwd);
  while (true) {
    const dotGit = directory + '/.git';
    assertNativePath(dotGit, mounts, io);
    let stat;
    try {
      stat = io.statSync(dotGit);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) {
      let gitDir = dotGit;
      if (stat.isFile()) {
        const pointer = nativePointer(dotGit, mounts, io);
        if (!pointer?.startsWith('gitdir: ')) throw new Error('invalid native Git directory pointer');
        gitDir = pointerPath(directory, pointer.slice(8));
      } else if (!stat.isDirectory()) {
        throw new Error('invalid native Git directory');
      }
      assertNativePath(gitDir, mounts, io);
      const common = nativePointer(gitDir + '/commondir', mounts, io);
      const commonDir = common === null ? gitDir : pointerPath(gitDir, common);
      if (common !== null) assertNativePath(commonDir, mounts, io);
      return { commonDir };
    }
    const parent = posix.dirname(directory);
    if (parent === directory && !requireCheckout) return null;
    if (parent === directory) throw new Error('cannot identify native Git checkout');
    directory = parent;
  }
}

// `git worktree list` reads each sibling's backlink and looks where it points. Only what would take that to a Windows
// mount, or block it, stops the caller; anything else wrong with a sibling is reported and left alone.
export function assertNativeWslRoster(
  commonDir,
  { wsl = isWslRuntime(), io = fs, mountInfo = null, warn = console.warn } = {}
) {
  if (!wsl) return;
  const mounts = windowsMounts(mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8'));
  const roster = posix.join(commonDir, 'worktrees');
  assertNativePath(roster, mounts, io);
  let entries;
  try {
    entries = io.readdirSync(roster, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  let incomplete = 0;
  for (const entry of entries) {
    const gitDir = posix.join(roster, entry.name);
    let target;
    try {
      target = nativePointer(posix.join(gitDir, 'gitdir'), mounts, io);
    } catch (error) {
      // A stray file in the roster has no backlink to follow.
      if (error?.code !== 'ENOTDIR') throw error;
      target = null;
    }
    // Git reads a C string, so the part before a NUL or newline is what it could visit.
    const visited = target?.split(/[\0\n]/)[0];
    if (!visited) {
      incomplete++;
      continue;
    }
    if (visited !== target) incomplete++;
    if (windowsSpelling(visited)) refuse();
    assertNativePath(posix.isAbsolute(visited) ? visited : gitDir + '/' + visited, mounts, io);
  }
  if (incomplete) warn(`gate: ${incomplete} linked worktree record(s) are incomplete; this checkout is not affected.`);
}

// Before a command's first Git call: the checkout at `cwd` and what listing its worktrees would reach. A directory that
// is not in a checkout at all passes, so a source archive still installs.
export function assertNativeWslCheckout(cwd, options = {}) {
  const { wsl = isWslRuntime(), io = fs } = options;
  if (!wsl) return;
  try {
    const mountInfo = options.mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8');
    const checkout = assertNativeWslCaller(cwd, { ...options, wsl, io, mountInfo, requireCheckout: false });
    if (checkout) assertNativeWslRoster(checkout.commonDir, { ...options, wsl, io, mountInfo });
  } catch (error) {
    // A system error's message carries paths; its code says enough.
    throw new Error(
      'WSL checkout preflight stopped before running Git: this clone reaches a Windows mount or holds metadata Git ' +
        'could block on. Work from a native WSL clone (docs/WSL-SETUP.md, "Native WSL clone and recovery"). Cause: ' +
        (error?.code ?? error?.message),
      { cause: error }
    );
  }
}

// Check an explicit adoption path before any existence or realpath probe.
// Match task:start's relative-path resolution before following native symlinks.
export function assertNativeWslAdopt(repoRoot, adopt, { wsl = isWslRuntime(), io = fs, mountInfo = null } = {}) {
  if (!wsl || adopt === null) return;
  if (typeof adopt !== 'string' || !adopt || adopt.includes('\0')) throw new Error('invalid native adoption path');
  if (windowsSpelling(adopt)) refuse();
  const mounts = windowsMounts(mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8'));
  const absolute = posix.isAbsolute(adopt) ? adopt : posix.resolve(repoRoot, adopt);
  assertNativePath(absolute, mounts, io);
}

export function assertNativeWslFleet(
  { repoRoot, commonDir, mainPath, mainGitDir },
  { wsl = isWslRuntime(), io = fs, mountInfo = null } = {}
) {
  if (!wsl) return;
  const mounts = windowsMounts(mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8'));
  for (const path of [repoRoot, commonDir, mainPath, mainGitDir, mainPath + '/.kilo/worktrees']) {
    assertNativePath(path, mounts, io);
  }
  // These are WSL paths on any host that runs this code: only the POSIX path functions apply, never the host's own.
  const roster = posix.join(commonDir, 'worktrees');
  assertNativePath(roster, mounts, io);
  let entries;
  try {
    entries = io.readdirSync(roster, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('ambiguous native worktree metadata');
    const gitDir = posix.join(roster, entry.name);
    const backlink = posix.join(gitDir, 'gitdir');
    // Only a regular file of bounded size is read, so a FIFO or device left in the roster cannot block the preflight.
    const target = nativePointer(backlink, mounts, io);
    if (!target || target.includes('\n') || target.includes('\0')) throw new Error('invalid native worktree backlink');
    if (windowsSpelling(target)) refuse();
    // Git permits a backlink relative to its private worktree Git directory.
    const absolute = posix.isAbsolute(target) ? target : gitDir + '/' + target;
    assertNativePath(absolute, mounts, io);
  }
}
