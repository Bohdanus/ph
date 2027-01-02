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

function pointedGitDir(file, base, mounts, io) {
  const pointer = nativePointer(file, mounts, io);
  if (!pointer?.startsWith('gitdir: ')) throw new Error('invalid native Git directory pointer');
  return pointerPath(base, pointer.slice(8));
}

function commonDirOf(gitDir, mounts, io) {
  assertNativePath(gitDir, mounts, io);
  const common = nativePointer(gitDir + '/commondir', mounts, io);
  if (common === null) return gitDir;
  const commonDir = pointerPath(gitDir, common);
  assertNativePath(commonDir, mounts, io);
  return commonDir;
}

function statNativePath(path, mounts, io) {
  assertNativePath(path, mounts, io);
  try {
    return io.statSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function assertBoundedRosterHead(gitDir, mounts, io) {
  const head = posix.join(gitDir, 'HEAD');
  const stat = statNativePath(head, mounts, io);
  if (!stat?.isFile() || stat.size > 8192) {
    throw new Error(`missing, nonregular or oversized HEAD ${JSON.stringify(head)}`);
  }
}

function isNativeBareDirectory(dir, mounts, io) {
  // Git can discover a bare repository without a .git child, including from
  // a subdirectory. Verify its native metadata before allowing Git discovery.
  const head = statNativePath(posix.join(dir, 'HEAD'), mounts, io);
  if (!head?.isFile()) return false;
  return ['objects', 'refs'].every((name) => statNativePath(posix.join(dir, name), mounts, io)?.isDirectory());
}

export function assertNativeWslCaller(
  cwd,
  { wsl = isWslRuntime(), io = fs, mountInfo = null, env = process.env, requireCheckout = true, allowBare = false } = {}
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
        gitDir = pointedGitDir(dotGit, directory, mounts, io);
      } else if (!stat.isDirectory()) {
        throw new Error('invalid native Git directory');
      }
      if (allowBare) assertBoundedRosterHead(gitDir, mounts, io);
      return { commonDir: commonDirOf(gitDir, mounts, io) };
    }
    if (allowBare && isNativeBareDirectory(directory, mounts, io)) {
      return { commonDir: commonDirOf(directory, mounts, io) };
    }
    const parent = posix.dirname(directory);
    if (parent === directory && !requireCheckout) return null;
    if (parent === directory) throw new Error('cannot identify native Git checkout');
    directory = parent;
  }
}

// Git skips, or fails at once on, what is missing or cannot be read.
const UNREADABLE = ['ENOENT', 'ENOTDIR', 'EACCES'];

function ifReadable(read) {
  try {
    return read();
  } catch (error) {
    if (UNREADABLE.includes(error?.code)) return null;
    throw error;
  }
}

// For each sibling `git worktree list` opens `gitdir`, `HEAD` and `locked`, and looks where the backlink points. Only
// what would take it to a Windows mount, or hold it there (a FIFO or device), stops the caller. An oversized backlink
// is refused too. Anything else wrong with a sibling is reported and left alone.
function checkRoster(commonDir, mounts, io, warn, readBacklink = null) {
  // Inventory and disposal cannot infer absence from an unreadable roster.
  const optional = readBacklink
    ? (read) => {
        try {
          return read();
        } catch (error) {
          if (error?.code === 'ENOENT') return null;
          throw error;
        }
      }
    : ifReadable;
  const roster = posix.join(commonDir, 'worktrees');
  const entries = optional(() => {
    assertNativePath(roster, mounts, io);
    return io.readdirSync(roster, { withFileTypes: true });
  });
  let incomplete = 0;
  for (const entry of entries ?? []) {
    const gitDir = posix.join(roster, entry.name);
    const [backlink, head] = ['gitdir', 'HEAD', 'locked'].map((name) => {
      const path = posix.join(gitDir, name);
      const stat = optional(() => {
        assertNativePath(path, mounts, io);
        return io.statSync(path);
      });
      if (readBacklink && stat?.size > 8192) {
        throw new Error(`oversized worktree record ${JSON.stringify(path)}`);
      }
      if (stat && !stat.isFile() && (readBacklink || !stat.isDirectory())) {
        throw new Error(`worktree record is a FIFO, device or directory: ${JSON.stringify(path)}`);
      }
      return stat;
    });
    if (readBacklink && !head?.isFile()) throw new Error(`missing worktree HEAD ${JSON.stringify(gitDir)}`);
    let target = '';
    if (backlink?.isFile()) {
      if (backlink.size > 8192) throw new Error('invalid native Git path pointer');
      const path = posix.join(gitDir, 'gitdir');
      // Git rtrims ASCII whitespace on its gitdir record. Leading bytes are path data.
      target = readBacklink
        ? (readBacklink(path, io) ?? '').replace(/[ \t\n\r]+$/u, '')
        : (optional(() => io.readFileSync(path, 'utf8'))?.trim() ?? '');
    }
    // Git takes the whole content as the path, newlines included; only a NUL ends it.
    const visited = target.split('\0')[0];
    if (!visited || visited !== target || visited.includes('\n')) {
      if (readBacklink) throw new Error(`unknown worktree backlink ${JSON.stringify(gitDir)}`);
      incomplete++;
    }
    if (!visited) continue;
    if (windowsSpelling(visited)) refuse();
    optional(() => assertNativePath(posix.isAbsolute(visited) ? visited : gitDir + '/' + visited, mounts, io));
  }
  if (incomplete) warn(`gate: ${incomplete} linked worktree record(s) are incomplete; they were left alone.`);
}

const CHECKOUT_REFUSAL =
  'WSL checkout preflight stopped before running Git: this directory or its clone reaches a Windows mount, or ' +
  'holds metadata Git could block on. Work from a native WSL clone';
const DESIGNATION_REFUSAL =
  'WSL preflight stopped before following the saved main worktree registration: it reaches a Windows mount, or ' +
  'holds metadata Git could block on. Preserve it and work from a native WSL clone';

// The refusal carries no `cause`: an uncaught one would print the paths a system error names.
function preflight(check, refusal = CHECKOUT_REFUSAL) {
  try {
    check();
  } catch (error) {
    throw new Error(
      `${refusal} (docs/WSL-SETUP.md, "Native WSL clone and recovery"). Cause: ${error?.code ?? error?.message}`
    );
  }
}

export function assertNativeWslRoster(
  commonDir,
  { wsl = isWslRuntime(), io = fs, mountInfo = null, warn = console.warn } = {}
) {
  if (!wsl) return;
  preflight(() => {
    const mounts = windowsMounts(mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8'));
    checkRoster(commonDir, mounts, io, warn);
  });
}

// Before a command's first Git call: the checkout at `cwd` and, unless `roster` is false, what listing its worktrees
// would reach. A command that never lists them leaves it off, so a broken sibling cannot stop it. A native directory
// that is not in a checkout passes, so a source archive still installs.
export function assertNativeWslCheckout(
  cwd,
  {
    wsl = isWslRuntime(),
    io = fs,
    mountInfo = null,
    env = process.env,
    warn = console.warn,
    roster = true,
    readRosterBacklink = null,
  } = {}
) {
  if (!wsl) return;
  preflight(() => {
    const info = mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8');
    const mounts = windowsMounts(info);
    const base = posix.isAbsolute(cwd) ? cwd : process.cwd() + '/' + cwd;
    assertNativePath(base, mounts, io);
    // Hooks, `!` aliases and `rebase --exec` set these. Git goes where they say, so that is what gets checked.
    const override = (name) => {
      const value = env[name];
      if (!value) return null;
      if (windowsSpelling(value)) refuse();
      const path = posix.isAbsolute(value) ? value : base + '/' + value;
      assertNativePath(path, mounts, io);
      return path;
    };
    override('GIT_WORK_TREE');
    let gitDir = override('GIT_DIR');
    // `GIT_DIR=.git` in a linked worktree names the pointer file, which Git follows.
    if (gitDir && ifReadable(() => io.statSync(gitDir))?.isFile()) {
      gitDir = pointedGitDir(gitDir, posix.dirname(gitDir), mounts, io);
    }
    const found = gitDir
      ? commonDirOf(gitDir, mounts, io)
      : assertNativeWslCaller(base, {
          wsl,
          io,
          mountInfo: info,
          env: {},
          requireCheckout: false,
          allowBare: Boolean(readRosterBacklink),
        })?.commonDir;
    const commonDir = override('GIT_COMMON_DIR') ?? found;
    if (readRosterBacklink) {
      if (!commonDir) throw new Error('cannot identify a native Git roster');
      // Git also reads the primary HEAD, outside the sibling roster.
      assertBoundedRosterHead(commonDir, mounts, io);
      if (gitDir && gitDir !== commonDir) assertBoundedRosterHead(gitDir, mounts, io);
    }
    if (commonDir && roster) checkRoster(commonDir, mounts, io, warn, readRosterBacklink);
  });
}

// Before anything follows the saved main worktree registration: neither saved path, nor what the checkout there points
// to, may reach a Windows mount. A saved path that is gone passes, so the caller's own identity check reports it.
export function assertNativeWslDesignation(
  mainPath,
  mainGitDir,
  { wsl = isWslRuntime(), io = fs, mountInfo = null } = {}
) {
  if (!wsl) return;
  preflight(() => {
    const info = mountInfo ?? io.readFileSync('/proc/self/mountinfo', 'utf8');
    const mounts = windowsMounts(info);
    for (const path of [mainPath, mainGitDir]) {
      if (!path) continue;
      if (windowsSpelling(path)) refuse();
      // A saved path that is gone, even because a parent is now a file, is for the caller's identity check to report.
      ifReadable(() => assertNativePath(path, mounts, io));
    }
    const present = (path) => path && ifReadable(() => io.statSync(path));
    if (present(mainGitDir)) {
      commonDirOf(mainGitDir, mounts, io);
      nativePointer(mainGitDir + '/kilo-main-worktree-identity', mounts, io);
    }
    if (present(mainPath)) {
      assertNativeWslCaller(mainPath, { wsl, io, mountInfo: info, env: {}, requireCheckout: false });
    }
  }, DESIGNATION_REFUSAL);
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
