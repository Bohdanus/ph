/**
 * A disposable, independent clone for review work that must MUTATE (apply a mutant, run a command that
 * writes), and the proof that it is one (PEWORK-355, incident 1538).
 *
 * A reviewer's scratch setup failed, its next command still ran, and the command ran in the real
 * repository: three designation keys and a marker changed. A temp-directory prefix does not prevent that,
 * and neither does a `cd`. What does is a fixture that is VERIFIED before any mutating child starts, and
 * re-verified before every one:
 *
 *  - the scratch root is created here, owned by this process, and every path in the fixture resolves
 *    (canonical realpath) strictly inside it: a sibling that merely shares the prefix, a symlink or a
 *    junction out of it, or a root inside a repository is refused;
 *  - the clone has its OWN common Git directory: `.git` is a real directory (a linked worktree has a
 *    `.git` FILE), there is no `commondir`, no object alternates, and its identity (realpath and
 *    device/inode) differs from every production common directory it is told about;
 *  - inherited `GIT_*` variables are removed, then only restrictive Git controls are set (an inherited
 *    `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, object-store path or `GIT_CONFIG_*`
 *    could route Git to another repository); system and global config are off, and prompts are disabled;
 *  - hooks are disabled (an empty hooks directory inside the root), no remote exists, and no local config
 *    key can start another program or reach outside (`core.worktree`, `core.fsmonitor`, `core.sshCommand`,
 *    `include`, aliases, filter drivers, credential helpers);
 *  - Linux/WSL bubblewrap isolates the source, network and host filesystem; unsupported hosts fail closed;
 *  - every child gets an explicit absolute `cwd` inside the clone and an argv array, never a shell string.
 *
 * If ANY of that cannot be established the function throws `FixtureRefusal` and starts nothing that
 * mutates: no fallback directory, no retry in the caller's working directory. The one child started before
 * verification is the `git clone` itself, which reads the source and writes only into the freshly created
 * root. This module is the verifier and a guarded launcher, not a review runner: it dispatches no model and
 * posts nothing.
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { devNull, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { superviseTestSync } from './supervised-test.mjs';

export const FIXTURE_DIRECTORY_PREFIX = 'mutation-fixture-';
/** The tree walk gives up (and refuses) past this many entries rather than trust what it did not see. */
export const MAX_WALKED_ENTRIES = 500_000;

/** Why a fixture was refused: `code` is stable, `message` is for a person. */
export class FixtureRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FixtureRefusal';
    this.code = code;
  }
}

const refuse = (code, message) => {
  throw new FixtureRefusal(code, message);
};

const canonical = (path) => realpathSync.native(path);

/** Whether `child` is strictly below `parent`: `/a/b-evil` is not inside `/a/b`, and a path is not inside itself. */
export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * The environment a fixture child gets: the caller's, minus EVERY inherited `GIT_*` variable (none of them is
 * needed and each one that names a directory, a config or an object store can aim Git at another repository),
 * then explicit restrictive controls for Git config, prompts and lock writes. `home` gives tools a safe place.
 */
export function scrubbedGitEnvironment(environment = process.env, { home } = {}) {
  const scrubbed = {};
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value !== 'string' || /^GIT_/i.test(key)) continue;
    scrubbed[key] = value;
  }
  Object.assign(scrubbed, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? '' : devNull,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  });
  if (home) Object.assign(scrubbed, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'xdg') });
  return scrubbed;
}

const OWNER_FILE = '.ph-fixture-owner';
const MAX_CHILD_TIMEOUT_MS = 15 * 60_000;
const LINUX_RUNTIME = [
  '/bin',
  '/lib',
  '/lib64',
  '/sbin',
  '/usr/bin',
  '/usr/lib',
  '/usr/lib64',
  '/usr/libexec',
  '/usr/sbin',
  '/usr/share',
];
const LINUX_RUNTIME_FILES = ['/etc/ld.so.cache', '/etc/localtime', '/etc/passwd', '/etc/group', '/etc/nsswitch.conf'];

function sourceDirectories(source) {
  try {
    const path = canonical(source);
    if (!statSync(path).isDirectory()) throw new Error('source is not a directory');
    const dotGit = join(path, '.git');
    let gitDir = path;
    let linked = false;
    if (existsSync(dotGit)) {
      const entry = lstatSync(dotGit);
      if (entry.isDirectory()) gitDir = canonical(dotGit);
      else if (entry.isFile()) {
        const match = /^gitdir: (.+)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'));
        if (!match) throw new Error('invalid gitdir file');
        gitDir = canonical(resolve(path, match[1]));
        linked = true;
      } else throw new Error('invalid .git entry');
    }
    const commonFile = join(gitDir, 'commondir');
    const common = existsSync(commonFile)
      ? canonical(resolve(gitDir, readFileSync(commonFile, 'utf8').trim()))
      : gitDir;
    if (
      !statSync(common).isDirectory() ||
      !existsSync(join(common, 'HEAD')) ||
      !statSync(join(common, 'objects')).isDirectory() ||
      !statSync(join(common, 'refs')).isDirectory()
    )
      throw new Error('invalid common directory');
    if (!linked && common !== gitDir) throw new Error('unexpected common directory');
    if (
      linked &&
      (dirname(gitDir) !== canonical(join(common, 'worktrees')) ||
        canonical(resolve(gitDir, readFileSync(join(gitDir, 'gitdir'), 'utf8').trim())) !== canonical(dotGit))
    )
      throw new Error('gitdir does not belong to this worktree');
    return { path, common };
  } catch (error) {
    return refuse('clone-failed', 'cannot resolve the source repository (' + error.message + ')');
  }
}

function overlaps(a, b) {
  return a === b || isInside(a, b) || isInside(b, a);
}

/** Reject mount aliases of production paths before allocating writable scratch space on Linux. */
export function assertMountTopology(mountInfo, scratchBase, protectedPaths, runtimePaths) {
  const decode = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  const mounts = mountInfo
    .trim()
    .split('\n')
    .map((line) => {
      const fields = line.split(' ');
      if (fields.length < 6 || !/^\d+:\d+$/.test(fields[2]) || !fields[3].startsWith('/') || !fields[4].startsWith('/'))
        return refuse('mount-topology', 'cannot verify Linux mount topology');
      return { device: fields[2], root: decode(fields[3]), point: decode(fields[4]) };
    });
  const covering = (path) =>
    mounts
      .filter((m) => m.point === path || isInside(m.point, path))
      .sort((a, b) => b.point.length - a.point.length || mounts.lastIndexOf(b) - mounts.lastIndexOf(a))[0];
  const physical = (path, mount) => ({ device: mount.device, path: resolve(mount.root, relative(mount.point, path)) });
  const sameDevice = (a, b) => a.device === b.device;
  if (!mounts.some((m) => m.point === '/')) refuse('mount-topology', 'Linux root mount is missing');
  const protectedLocations = [];
  for (const path of protectedPaths) {
    const mount = covering(path);
    if (!mount) refuse('mount-topology', 'cannot locate the production mount');
    protectedLocations.push(physical(path, mount));
    if (mounts.some((m) => isInside(path, m.point)))
      refuse('mount-alias', 'a production repository contains a nested mount');
  }
  const scratch = covering(scratchBase);
  if (!scratch) refuse('mount-topology', 'cannot locate the scratch mount');
  const scratchLocation = physical(scratchBase, scratch);
  if (
    protectedLocations.some(
      (p) =>
        sameDevice(p, scratchLocation) && (p.path === scratchLocation.path || isInside(p.path, scratchLocation.path))
    )
  )
    refuse('mount-alias', 'scratch base may be a mount alias of a production repository');
  for (const path of runtimePaths) {
    const mount = covering(path);
    if (!mount) refuse('mount-topology', 'cannot locate the runtime mount');
    const locations = [
      physical(path, mount),
      ...mounts.filter((m) => isInside(path, m.point)).map((m) => physical(m.point, m)),
    ];
    if (locations.some((r) => protectedLocations.some((p) => sameDevice(p, r) && overlaps(p.path, r.path))))
      refuse('mount-alias', 'a readable runtime mount may expose a production repository');
  }
}

/** Refuse to traverse or remove a fixture containing a host mount. */
export function assertNoFixtureMounts(mountInfo, root) {
  const decode = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  const lines = mountInfo.trim().split('\n');
  if (!lines.length || !lines.every((line) => /^\d+ \d+ \d+:\d+ \/[^ ]* \/[^ ]* /.test(line)))
    refuse('mount-topology', 'cannot verify Linux mount topology');
  for (const line of lines) {
    const point = decode(line.split(' ')[4]);
    if (point === root || isInside(root, point)) refuse('fixture-mount', 'a host mount is present inside the fixture');
  }
}

function checkFixtureMounts(fixture) {
  if (process.platform !== 'linux') refuse('sandbox-unavailable', 'mutation isolation requires Linux/WSL');
  const readMountInfo = fixture.deps?.readMountInfo ?? (() => readFileSync('/proc/self/mountinfo', 'utf8'));
  assertNoFixtureMounts(readMountInfo(), fixture.root);
}

function sandboxRuntime(sourcePaths, scratchBase) {
  if (process.platform !== 'linux') refuse('sandbox-unavailable', 'mutation isolation requires Linux/WSL');
  const launcher = '/usr/bin/bwrap';
  if (!existsSync(launcher)) refuse('sandbox-unavailable', 'the required OS sandbox is unavailable: ' + launcher);
  const node = canonical(process.execPath);
  const nodeBin = dirname(node);
  const nodeModules = join(dirname(nodeBin), 'lib', 'node_modules');
  const roots = [...new Set([...LINUX_RUNTIME, nodeBin, nodeModules].filter(existsSync))];
  for (const root of roots) {
    const actual = canonical(root);
    if (sourcePaths.some((path) => overlaps(actual, path)))
      refuse('runtime-overlap', 'a readable runtime path overlaps a production repository');
  }
  const protectedPaths = sourcePaths.flatMap((path) => (basename(path) === '.git' ? [path, dirname(path)] : [path]));
  assertMountTopology(
    readFileSync('/proc/self/mountinfo', 'utf8'),
    scratchBase,
    protectedPaths,
    [...roots, ...LINUX_RUNTIME_FILES.filter(existsSync)].map(canonical)
  );
  return { launcher, roots, nodeBin };
}

function fixtureEnvironment(environment, home, runtime) {
  const clean = {};
  for (const key of ['LANG', 'LC_ALL']) {
    if (typeof environment[key] === 'string') clean[key] = environment[key];
  }
  const env = scrubbedGitEnvironment(clean, { home });
  env.PATH = [runtime.nodeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter);
  env.TMPDIR = join(home, 'tmp');
  env.TMP = env.TMPDIR;
  env.TEMP = env.TMPDIR;
  env.GIT_ALLOW_PROTOCOL = '';
  return Object.freeze(env);
}

function executableFor(command, cwd, fixture) {
  const candidates = isAbsolute(command)
    ? [command]
    : command.includes('/')
      ? [resolve(cwd, command)]
      : fixture.env.PATH.split(delimiter).map((dir) => join(dir, command));
  for (const candidate of candidates) {
    let path;
    try {
      path = canonical(candidate);
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }
    const allowed = [fixture.repo, ...fixture.runtime.roots].some((root) => {
      try {
        const real = canonical(root);
        return path === real || isInside(real, path);
      } catch {
        return false;
      }
    });
    if (allowed) return path;
  }
  return refuse('executable-outside', 'the executable must be in the fixture or an allowed runtime path');
}

function sandboxInvocation(fixture, command, args, cwd) {
  const executable = executableFor(command, cwd, fixture);
  const setup = fixture.preparing === true;
  const sourcePaths = setup ? [fixture.sourcePath, fixture.sourceCommonDir] : [];
  const roots = sourcePaths.filter(
    (path, index) =>
      sourcePaths.indexOf(path) === index && !sourcePaths.some((other) => other !== path && isInside(other, path))
  );
  const argv = ['--die-with-parent', '--new-session', '--unshare-net', '--unshare-pid', '--as-pid-1'];
  for (const root of fixture.runtime.roots) argv.push('--ro-bind', root, root);
  argv.push('--dir', '/etc');
  for (const file of LINUX_RUNTIME_FILES.filter(existsSync)) argv.push('--ro-bind', file, file);
  argv.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp');
  if (setup) argv.push('--bind', fixture.root, fixture.root);
  else
    argv.push(
      '--ro-bind',
      fixture.root,
      fixture.root,
      '--bind',
      fixture.repo,
      fixture.repo,
      '--bind',
      fixture.home,
      fixture.home
    );
  for (const path of roots) argv.push('--ro-bind', path, path);
  argv.push('--chdir', cwd, '--', executable, ...args);
  return { command: fixture.runtime.launcher, args: argv };
}

function sandboxSpawn(deps, fixture, command, args, cwd, options = {}) {
  checkFixtureMounts(fixture);
  const invocation = sandboxInvocation(fixture, command, args, cwd);
  if (options.supervise)
    invocation.args = invocation.args.filter((arg, index) => index !== 1 || arg !== '--new-session');
  const env = fixture.preparing ? { ...fixture.env, GIT_ALLOW_PROTOCOL: 'file' } : fixture.env;
  options.onStart?.();
  if (options.supervise) {
    const result = superviseTestSync([invocation.command, ...invocation.args], {
      cwd,
      env,
      input: options.input,
      timeoutMs: options.timeout ?? 120_000,
      runSync: deps.spawnSync,
    });
    if (result.timedOut) result.error = Object.assign(new Error('fixture command timed out'), { code: 'ETIMEDOUT' });
    return result;
  }
  return deps.spawnSync(invocation.command, invocation.args, {
    cwd,
    env,
    shell: false,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout ?? 120_000,
    killSignal: 'SIGKILL',
    maxBuffer: 1_048_576,
    input: options.input,
  });
}

function removeNewEmptyRoot(root, base) {
  if (!root || dirname(root) !== base || !basename(root).startsWith(FIXTURE_DIRECTORY_PREFIX)) return;
  try {
    const stat = lstatSync(root);
    if (stat.isDirectory() && !stat.isSymbolicLink()) rmdirSync(root);
  } catch {
    // An unexpected entry is preserved for inspection.
  }
}

function assertOwner(fixture) {
  const marker = join(fixture.root, OWNER_FILE);
  try {
    const stat = lstatSync(marker);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      !fixture.ownerToken ||
      readFileSync(marker, 'utf8').trim() !== fixture.ownerToken
    )
      throw new Error('invalid owner record');
  } catch {
    refuse('owner-marker', 'the fixture ownership record is missing or changed');
  }
}

const FULL_SHA = /^[0-9a-f]{40}$/;
/** Local config keys that can start another program or reach outside the clone. */
const DANGEROUS_CONFIG_KEY =
  /^(?:core\.(?:worktree|fsmonitor|sshcommand|gitproxy|askpass|editor|pager|hookspath)|credential\.|include\.|includeif\.|alias\.|filter\.|diff\..+\.(?:command|textconv)|merge\..+\.driver|protocol\.ext\.|url\..+\.insteadof|remote\.)/i;

function git(deps, fixture, args, cwd) {
  const result = sandboxSpawn(deps, fixture, 'git', args, cwd);
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error,
  };
}

function gitOrRefuse(deps, fixture, args, cwd, code, what) {
  const result = git(deps, fixture, args, cwd);
  if (result.error || result.status !== 0) {
    refuse(
      code,
      `${what}: git ${args.join(' ')} ${result.error ? `could not start (${result.error.message})` : `exited ${result.status}`}`
    );
  }
  return result.stdout.trim();
}

// Check every writable entry before starting Git or a mutation, including the object store and home.
function assertNoEscapingLinks(root, directory, budget = { left: MAX_WALKED_ENTRIES }) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    refuse('unverifiable', `cannot list ${directory} (${error.message})`);
  }
  for (const entry of entries) {
    if (--budget.left < 0)
      refuse('unverifiable', `more than ${MAX_WALKED_ENTRIES} entries: the clone cannot be verified`);
    const path = join(directory, entry.name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      refuse('unverifiable', 'cannot inspect ' + path);
    }
    if (!stat.isDirectory() && stat.nlink !== 1) refuse('hardlink-escape', path + ' has more than one filesystem link');
    if (stat.isSymbolicLink()) {
      let target;
      try {
        target = canonical(path);
      } catch {
        refuse('symlink-escape', `${path} is a link that does not resolve`);
      }
      if (target !== root && !isInside(root, target))
        refuse('symlink-escape', `${path} resolves outside the scratch root (${target})`);
    } else if (stat.isDirectory()) {
      assertNoEscapingLinks(root, path, budget);
    } else if (!stat.isFile()) {
      refuse('unverifiable', path + ' is not a regular file');
    }
  }
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
}

/**
 * Throws `FixtureRefusal` unless `fixture` is, right now, an isolated independent clone. Reads only:
 * file metadata and sandboxed read-only Git queries. All writable files are checked on every start.
 */
export function verifyIsolation(fixture) {
  const deps = fixture.deps ?? { spawnSync: nodeSpawnSync };
  let root;
  let scratchBase;
  try {
    root = canonical(fixture.root);
    scratchBase = canonical(fixture.scratchBase);
  } catch (error) {
    return refuse('scratch-missing', `the scratch root is gone (${error.message})`);
  }
  if (root !== fixture.root || !isInside(scratchBase, root) || !basename(root).startsWith(FIXTURE_DIRECTORY_PREFIX)) {
    refuse('outside-root', `${fixture.root} is not a fixture root directly under ${fixture.scratchBase}`);
  }

  // Production identity first: a fixture that is, contains or sits inside a production checkout is never mutated.
  const production = [];
  for (const path of fixture.productionCommonDirs) {
    try {
      production.push({ path: canonical(path), stat: (deps.statSync ?? statSync)(path) });
    } catch {
      // A production directory that cannot be read cannot be compared; it is not evidence either way.
    }
  }
  for (const { path } of production) {
    // A `.git` directory belongs to the work tree above it; a bare repository is only itself.
    const holder = basename(path) === '.git' ? dirname(path) : path;
    if (root === path || isInside(path, root) || isInside(root, path) || root === holder || isInside(holder, root)) {
      refuse(
        'production-identity',
        `the scratch root ${root} is, holds or sits inside the production repository ${path}`
      );
    }
  }

  // The repo: a real directory directly below the root, reached through no link.
  let repo;
  try {
    repo = canonical(fixture.repo);
  } catch {
    return refuse('repo-missing', `the clone ${fixture.repo} does not exist`);
  }
  if (repo !== fixture.repo || !isInside(root, repo))
    refuse('outside-root', `${fixture.repo} does not resolve inside ${root}`);
  for (let current = repo; current !== root; current = dirname(current)) {
    if (lstatSync(current).isSymbolicLink()) refuse('symlink-escape', `${current} is a link`);
  }

  const gitDirectory = join(repo, '.git');
  let gitStat;
  try {
    gitStat = lstatSync(gitDirectory);
  } catch {
    return refuse('not-a-clone', `${repo} has no .git`);
  }
  if (gitStat.isSymbolicLink()) refuse('symlink-escape', `${gitDirectory} is a link`);
  if (!gitStat.isDirectory())
    refuse(
      'linked-worktree',
      `${gitDirectory} is a file: this is a linked worktree that shares another repository's metadata`
    );
  if (existsSync(join(gitDirectory, 'commondir')) || existsSync(join(gitDirectory, 'gitdir'))) {
    refuse('linked-worktree', `${gitDirectory} carries linked-worktree markers`);
  }
  for (const name of ['alternates', 'http-alternates']) {
    if (existsSync(join(gitDirectory, 'objects', 'info', name))) {
      refuse('alternates', `${gitDirectory}/objects/info/${name} shares another object store`);
    }
  }
  assertOwner(fixture);
  checkFixtureMounts(fixture);
  assertNoEscapingLinks(root, root);
  // Same path, or the same directory under another name (a bind mount, a subst drive): device and inode decide.
  const identityOf = deps.statSync ?? statSync;
  for (const { path, stat } of production) {
    const own = canonical(gitDirectory);
    if (own === path || sameIdentity(identityOf(gitDirectory), stat)) {
      refuse('production-identity', `${gitDirectory} is the production common directory ${path}`);
    }
  }

  // Git's own answer about where it would read and write.
  const answers = gitOrRefuse(
    deps,
    fixture,
    ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir', '--show-toplevel'],
    repo,
    'git-unreadable',
    'the clone does not answer'
  ).split(/\r?\n/);
  const [gitDir, commonDir, topLevel] = answers.map((line) => {
    try {
      return canonical(line);
    } catch {
      return line;
    }
  });
  const ownGit = canonical(gitDirectory);
  if (gitDir !== ownGit || commonDir !== ownGit || topLevel !== repo) {
    refuse(
      'git-routing',
      `git resolves ${JSON.stringify({ gitDir, commonDir, topLevel })} instead of the clone itself (${ownGit})`
    );
  }

  // No remote to push to or fetch from, hooks off, no config that can start a program.
  if (gitOrRefuse(deps, fixture, ['remote'], repo, 'git-unreadable', 'cannot list remotes') !== '') {
    refuse('remote-present', 'the clone still has a remote');
  }
  const hooksPath = git(deps, fixture, ['config', '--local', '--get', 'core.hooksPath'], repo).stdout.trim();
  let hooks;
  try {
    hooks = canonical(isAbsolute(hooksPath) ? hooksPath : join(repo, hooksPath));
  } catch {
    hooks = null;
  }
  if (hooksPath === '' || hooks === null || !isInside(root, hooks) || readdirSync(hooks).length > 0) {
    refuse('hooks-enabled', 'core.hooksPath must name an empty directory inside the scratch root');
  }
  const keys = git(deps, fixture, ['config', '--local', '--name-only', '--list'], repo)
    .stdout.split(/\r?\n/)
    .filter((key) => key !== '' && key.toLowerCase() !== 'core.hookspath');
  const dangerous = keys.filter((key) => DANGEROUS_CONFIG_KEY.test(key));
  if (dangerous.length > 0)
    refuse('config-routing', `local git config can start a program or reach outside: ${dangerous.join(', ')}`);

  return { root, repo };
}

/**
 * Creates the fixture: a newly created scratch root, an independent clone of `source` at the full commit
 * `revision`, hooks and remotes removed, then `verifyIsolation(..., { full: true })`. Throws before returning
 * anything, and removes what it made, if any step fails.
 */
export function prepareFixture({
  source,
  revision,
  scratchBase = tmpdir(),
  productionCommonDirs = [],
  environment = process.env,
  deps = { spawnSync: nodeSpawnSync },
}) {
  if (typeof source !== 'string' || !isAbsolute(source)) refuse('bad-input', 'source must be an absolute path');
  if (typeof revision !== 'string' || !FULL_SHA.test(revision))
    refuse('bad-input', 'revision must be a full 40-character commit id');

  let base;
  try {
    base = canonical(scratchBase);
    if (!statSync(base).isDirectory()) throw new Error('not a directory');
  } catch (error) {
    return refuse('scratch-base', `the scratch base ${scratchBase} is unusable (${error.message})`);
  }
  for (let current = base; ; current = dirname(current)) {
    if (existsSync(join(current, '.git')))
      refuse('scratch-inside-repository', `${base} is inside a repository (${current})`);
    if (dirname(current) === current) break;
  }

  const sourceDirs = sourceDirectories(source);
  const productionPaths = [sourceDirs.path, sourceDirs.common];
  for (const path of productionCommonDirs) {
    try {
      productionPaths.push(canonical(path));
    } catch {
      /* An absent production path cannot be mounted. */
    }
  }
  if (productionPaths.some((path) => path === base || isInside(path, base)))
    refuse('scratch-inside-repository', 'the scratch base is inside the source or a production repository');
  const runtime = sandboxRuntime(productionPaths, base);

  let root;
  try {
    root = mkdtempSync(join(base, FIXTURE_DIRECTORY_PREFIX));
    if (process.platform !== 'win32') chmodSync(root, 0o700);
    root = canonical(root);
  } catch (error) {
    removeNewEmptyRoot(root, base);
    return refuse('scratch-create', `cannot create the scratch root under ${base} (${error.message})`);
  }

  const fixture = {
    root,
    scratchBase: base,
    repo: join(root, 'repo'),
    hooksDirectory: join(root, 'hooks'),
    home: join(root, 'home'),
    productionCommonDirs: [...new Set([...productionCommonDirs, sourceDirs.common])],
    sourcePath: sourceDirs.path,
    sourceCommonDir: sourceDirs.common,
    runtime,
    ownerToken: randomBytes(16).toString('hex'),
    preparing: true,
    env: undefined,
    deps,
    starts: 0,
  };
  let marked = false;
  try {
    writeFileSync(join(root, OWNER_FILE), fixture.ownerToken + '\n', { flag: 'wx', mode: 0o400 });
    marked = true;
    const template = join(root, 'template');
    for (const directory of [fixture.hooksDirectory, fixture.home, template]) mkdirSync(directory, { mode: 0o700 });
    mkdirSync(join(fixture.home, 'tmp'), { mode: 0o700 });
    fixture.env = fixtureEnvironment(environment, fixture.home, runtime);
    gitOrRefuse(
      deps,
      fixture,
      [
        'clone',
        '--quiet',
        '--no-hardlinks',
        '--no-local',
        '--no-checkout',
        `--template=${template}`,
        '--',
        source,
        fixture.repo,
      ],
      root,
      'clone-failed',
      'the independent clone could not be made'
    );
    gitOrRefuse(
      deps,
      fixture,
      ['remote', 'remove', 'origin'],
      fixture.repo,
      'clone-failed',
      'cannot detach the clone from its source'
    );
    gitOrRefuse(
      deps,
      fixture,
      ['config', '--local', 'core.hooksPath', fixture.hooksDirectory],
      fixture.repo,
      'clone-failed',
      'cannot disable hooks'
    );
    gitOrRefuse(
      deps,
      fixture,
      ['checkout', '--quiet', '--detach', revision],
      fixture.repo,
      'revision-missing',
      `the clone has no commit ${revision}`
    );
    fixture.preparing = false;
    verifyIsolation(fixture, { full: true });
  } catch (error) {
    if (marked) disposeFixture(fixture);
    else removeNewEmptyRoot(root, base);
    throw error;
  }
  return fixture;
}

/**
 * Runs `argv` (an array: no shell, no string chains) in the clone. The isolation is verified again first, `cwd`
 * must be absolute and inside the clone, and a refusal starts nothing.
 */
export function runInFixture(fixture, argv, { cwd = fixture.repo, input, timeout = 120_000 } = {}) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((part) => typeof part !== 'string' || part === '')) {
    refuse('bad-input', 'argv must be a non-empty array of non-empty strings; shell strings are never run');
  }
  if (typeof cwd !== 'string' || !isAbsolute(cwd))
    refuse('cwd-outside', 'cwd must be an absolute path inside the clone');
  verifyIsolation(fixture);
  let directory;
  try {
    directory = canonical(cwd);
  } catch {
    return refuse('cwd-outside', `${cwd} does not exist`);
  }
  if (directory !== fixture.repo && !isInside(fixture.repo, directory))
    refuse('cwd-outside', `${cwd} is not inside the clone`);
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_CHILD_TIMEOUT_MS)
    refuse('bad-input', 'timeout must be a positive integer no greater than 15 minutes');
  const result = sandboxSpawn(fixture.deps, fixture, argv[0], argv.slice(1), directory, {
    input,
    timeout,
    supervise: true,
    onStart: () => {
      fixture.starts += 1;
    },
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
    timedOut: result.timedOut,
    drained: result.drained,
    cleanupError: result.cleanupError,
    outputTruncated: result.outputTruncated,
  };
}

/** Removes the fixture's own root, and only that: the path must still be a fixture root under its scratch base. */
export function disposeFixture(fixture) {
  try {
    const root = canonical(fixture.root);
    const base = canonical(fixture.scratchBase);
    if (root === fixture.root && dirname(root) === base && basename(root).startsWith(FIXTURE_DIRECTORY_PREFIX)) {
      assertOwner(fixture);
      checkFixtureMounts(fixture);
      rmSync(root, { recursive: true, force: true });
    }
  } catch {
    // Already gone, or no longer ours to remove.
  }
}

/** The whole life of one fixture. `body` is not called, and nothing mutating starts, unless the fixture verified. */
export async function withMutationFixture(options, body) {
  const fixture = prepareFixture(options);
  try {
    return await body(fixture);
  } finally {
    disposeFixture(fixture);
  }
}
