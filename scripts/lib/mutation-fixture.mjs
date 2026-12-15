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
 *  - the child environment carries no `GIT_*` variable at all (an inherited `GIT_DIR`, `GIT_WORK_TREE`,
 *    `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`,
 *    `GIT_CONFIG_*` would route Git to another repository), no system or global config, and no prompt;
 *  - hooks are disabled (an empty hooks directory inside the root), no remote exists, and no local config
 *    key can start another program or reach outside (`core.worktree`, `core.fsmonitor`, `core.sshCommand`,
 *    `include`, aliases, filter drivers, credential helpers);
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
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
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
 * The environment a fixture child gets: the caller's, minus EVERY `GIT_*` variable (none of them is needed and
 * each one that names a directory, a config or an object store can aim Git at another repository), with system
 * and global Git config switched off and prompts disabled. `home` gives a place for tools that insist on one.
 */
export function scrubbedGitEnvironment(environment = process.env, { home } = {}) {
  const scrubbed = {};
  for (const [key, value] of Object.entries(environment)) {
    if (typeof value !== 'string' || /^GIT_/i.test(key)) continue;
    scrubbed[key] = value;
  }
  Object.assign(scrubbed, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
  });
  if (home) Object.assign(scrubbed, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'xdg') });
  return scrubbed;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
/** Local config keys that can start another program or reach outside the clone. */
const DANGEROUS_CONFIG_KEY =
  /^(?:core\.(?:worktree|fsmonitor|sshcommand|gitproxy|askpass|editor|pager|hookspath)|credential\.|include\.|includeif\.|alias\.|filter\.|diff\..+\.(?:command|textconv)|merge\..+\.driver|protocol\.ext\.|url\..+\.insteadof|remote\.)/i;

function git(deps, fixture, args, cwd) {
  const result = deps.spawnSync('git', args, {
    cwd,
    env: fixture.env,
    shell: false,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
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

/** Every symlink or junction under `directory` must resolve inside `root`; nothing is followed while walking. */
function assertNoEscapingLinks(root, directory, { skip = () => false, budget = { left: MAX_WALKED_ENTRIES } } = {}) {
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
    if (entry.isSymbolicLink()) {
      let target;
      try {
        target = canonical(path);
      } catch {
        refuse('symlink-escape', `${path} is a link that does not resolve`);
      }
      if (target !== root && !isInside(root, target))
        refuse('symlink-escape', `${path} resolves outside the scratch root (${target})`);
    } else if (entry.isDirectory() && !skip(path)) {
      assertNoEscapingLinks(root, path, { skip, budget });
    }
  }
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0;
}

/**
 * Throws `FixtureRefusal` unless `fixture` is, right now, an isolated independent clone. Reads only:
 * file metadata and read-only Git queries. `full` also walks the object store for escaping links
 * (done once at preparation; the per-start check skips the immutable object files).
 */
export function verifyIsolation(fixture, { full = false } = {}) {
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

  // No link anywhere in the clone leads outside it.
  const objects = join(gitDirectory, 'objects');
  assertNoEscapingLinks(root, repo, { skip: (path) => !full && path === objects });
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

  let root;
  try {
    root = mkdtempSync(join(base, FIXTURE_DIRECTORY_PREFIX));
    if (process.platform !== 'win32') chmodSync(root, 0o700);
    root = canonical(root);
  } catch (error) {
    return refuse('scratch-create', `cannot create the scratch root under ${base} (${error.message})`);
  }

  const fixture = {
    root,
    scratchBase: base,
    repo: join(root, 'repo'),
    hooksDirectory: join(root, 'hooks'),
    home: join(root, 'home'),
    productionCommonDirs: [...productionCommonDirs],
    env: undefined,
    deps,
    starts: 0,
  };
  try {
    const template = join(root, 'template');
    for (const directory of [fixture.hooksDirectory, fixture.home, template]) mkdirSync(directory, { mode: 0o700 });
    fixture.env = scrubbedGitEnvironment(environment, { home: fixture.home });
    gitOrRefuse(
      deps,
      fixture,
      ['clone', '--quiet', '--no-hardlinks', '--no-checkout', `--template=${template}`, '--', source, fixture.repo],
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
    verifyIsolation(fixture, { full: true });
  } catch (error) {
    disposeFixture(fixture);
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
  fixture.starts += 1;
  const result = superviseTestSync(argv, {
    cwd: directory,
    env: fixture.env,
    input,
    timeoutMs: timeout,
    runSync: fixture.deps.spawnSync,
  });
  return {
    status: result.status,
    signal: result.signal ?? null,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
    timedOut: result.timedOut,
    drained: result.drained,
  };
}

/** Removes the fixture's own root, and only that: the path must still be a fixture root under its scratch base. */
export function disposeFixture(fixture) {
  try {
    const root = canonical(fixture.root);
    const base = canonical(fixture.scratchBase);
    if (root === fixture.root && isInside(base, root) && basename(root).startsWith(FIXTURE_DIRECTORY_PREFIX)) {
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
