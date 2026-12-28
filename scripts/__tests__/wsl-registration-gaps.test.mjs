// Review follow-up for the WSL landing and registration preflight (PEWORK-1501).
//
// The existing cases mock the whole helper module and check that the checks run; these add what they leave open:
//   - the helper's saved-registration check on its edges (a custom automount root, a plain directory, Git environment
//     overrides in the caller's own environment);
//   - the text-only comparison of an unsafe saved path where the existing cases leave it open, including that a safe
//     saved path is still compared by identity and not by its spelling;
//   - that registration asks about the checkout before Git runs anything;
//   - the checks around the identity token that the same hunk touches;
//   - the sibling check before orphan recovery adds a worktree, run instead of read from source text.
//
// Review mutant ids killed: R5 R7b R8a M07 M08 M10 M27 M28 M31 M35 M36 M37.
// Everything is deterministic: fixed fixtures, no clock, no randomness. Real Git runs only inside unique OS temporary
// directories that are removed afterwards. The cases that need symbolic links or a real repository are skipped on
// Windows, where this check never runs.

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { assertNativeWslCheckout, assertNativeWslDesignation, assertNativeWslRoster } from '../lib/wsl-task-fleet.mjs';
import { createReplacementMainWorktree } from '../main-landing.mjs';
import { registerMainWorktree, resolveWorktree } from '../main-worktree-guard.mjs';

// Most cases run Git; under a loaded machine that is spawn cost, not computation.
vi.setConfig({ testTimeout: 30_000 });

vi.mock('../lib/wsl-task-fleet.mjs', () => ({
  assertNativeWslCheckout: vi.fn(),
  assertNativeWslDesignation: vi.fn(),
  assertNativeWslRoster: vi.fn(),
}));
// Passes every call through, and counts them.
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, execFileSync: vi.fn((...args) => original.execFileSync(...args)) };
});
const real = await vi.importActual('../lib/wsl-task-fleet.mjs');

const refuse = () => {
  throw new Error('preflight-stop');
};

// ---------------------------------------------------------------------------------------------------------------------
// The helper, on its edges. `foreignRoot` is the only place the double refuses to be touched.

const fail = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });

function disk(entries, foreignRoot = '/mnt/c') {
  const foreign = [];
  const find = (path) => {
    if (path === foreignRoot || path.startsWith(`${foreignRoot}/`)) {
      foreign.push(path);
      throw new Error('foreign filesystem accessed');
    }
    const at = posix.normalize(path);
    if (Object.hasOwn(entries, at)) return entries[at];
    const parent = entries[posix.dirname(at)];
    throw fail(parent !== undefined && parent !== 'dir' ? 'ENOTDIR' : 'ENOENT', path);
  };
  const linkOf = (node) => (typeof node === 'object' ? node.link : undefined);
  const stat = (node) => ({
    isFile: () => (typeof node === 'string' ? node !== 'dir' : node.size !== undefined),
    isDirectory: () => node === 'dir',
    isSymbolicLink: () => linkOf(node) !== undefined,
    size: typeof node === 'string' ? node.length : (node.size ?? 0),
  });
  return {
    foreign,
    lstatSync: (path) => stat(find(path)),
    statSync: (path) => {
      const node = find(path);
      return stat(linkOf(node) ? find(linkOf(node)) : node);
    },
    readlinkSync: (path) => find(path).link,
    realpathSync: (path) => path,
    readdirSync: () => [],
    readFileSync: (path) => find(path),
  };
}

const cleanMountInfo = ['1 0 0:1 / / rw - ext4 /dev/root rw', '2 1 0:2 / /mnt/c rw - 9p drvfs rw'].join('\n');
const movedMountInfo = ['1 0 0:1 / / rw - ext4 /dev/root rw', '2 1 0:2 / /windir/c rw - 9p drvfs rw'].join('\n');
const natively = (entries = {}) => ({ '/': 'dir', '/plain': 'dir', '/mnt': 'dir', ...entries });

const designate = (entries, mainPath, mainGitDir = null, { mountInfo = cleanMountInfo, foreignRoot } = {}) => {
  const io = disk(entries, foreignRoot);
  let error = null;
  try {
    real.assertNativeWslDesignation(mainPath, mainGitDir, { wsl: true, mountInfo, io });
  } catch (caught) {
    error = caught;
  }
  return { io, error };
};

describe('the saved main worktree registration check, on its edges', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('passes a saved path that exists but holds no checkout', () => {
    // Only the caller's own identity check may say that a directory is not the main checkout.
    expect(designate(natively(), '/plain').error).toBeNull();
  });

  it('ignores Git environment overrides of the calling process while it looks at the saved checkout', () => {
    const entries = natively({ '/main': 'dir', '/main/.git': 'dir' });
    vi.stubEnv('GIT_DIR', '/somewhere/else');
    vi.stubEnv('GIT_WORK_TREE', '/somewhere/else');
    expect(designate(entries, '/main').error).toBeNull();
  });

  it('refuses a saved path under an automount root that /etc/wsl.conf moved, from the mount table alone', () => {
    const { error, io } = designate(natively({ '/windir': 'dir' }), '/windir/c/main', null, {
      mountInfo: movedMountInfo,
      foreignRoot: '/windir/c',
    });
    expect(error?.message).toMatch(/native WSL clone/);
    expect(io.foreign).toEqual([]);
  });

  it('refuses a saved Git directory under the moved automount root as well', () => {
    const { error, io } = designate(natively({ '/windir': 'dir', '/main': 'dir' }), '/main', '/windir/c/g', {
      mountInfo: movedMountInfo,
      foreignRoot: '/windir/c',
    });
    expect(error?.message).toMatch(/native WSL clone/);
    expect(io.foreign).toEqual([]);
  });

  it.each([
    ['a trailing slash', '/mnt/c/'],
    ['a dot component', '/mnt/./c/x'],
    ['a doubled slash', '/mnt//c/x'],
    ['a parent component out of a native directory', '/plain/../mnt/c/x'],
    ['an upper-case drive letter', '/mnt/C/x'],
  ])('refuses a saved path spelled with %s, without touching the mount', (_, saved) => {
    const { error, io } = designate(natively(), saved);
    expect(error?.message).toMatch(/native WSL clone/);
    expect(io.foreign).toEqual([]);
  });

  it.each([
    ['/mnt/cx/main', 'a longer name that starts like a drive'],
    ['/mnt/wsl/main', 'the WSL runtime directory'],
    ['/mntc/main', 'a sibling of the mount root'],
  ])('passes %s, %s', (saved) => {
    expect(designate(natively({ '/mnt/cx': 'dir', '/mnt/wsl': 'dir', '/mntc': 'dir' }), saved).error).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The guard and the landing, on a real repository, with the helper replaced.

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'CI']) delete env[name];

let root;
let counter = 0;
const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
const configured = (repo, key) => {
  try {
    return git(repo, 'config', '--local', '--get', key);
  } catch {
    return null;
  }
};

let detachedTemplate;
let mainTemplate;
// Copying a prepared repository is a file copy; building one is several Git runs.
const copyOf = (template) => {
  const repo = join(root, `repo-${++counter}`);
  cpSync(template, repo, { recursive: true });
  return repo;
};
/** A repository with one commit and HEAD detached, so that it is not main by branch. */
const detachedRepo = () => copyOf(detachedTemplate);
/** A repository with one commit and main checked out. */
const mainRepo = () => copyOf(mainTemplate);

const save = (repo, { path, gitDir, identity }) => {
  if (path) git(repo, 'config', '--local', 'ph.mainWorktreePath', path);
  if (gitDir) git(repo, 'config', '--local', 'ph.mainWorktreeGitDir', gitDir);
  if (identity) git(repo, 'config', '--local', 'ph.mainWorktreeIdentity', identity);
};

const marker = (repo) => join(repo, '.git', 'kilo-main-worktree-identity');

// A saved value that reaches Windows is refused whenever the helper is asked about it; the others pass.
const refusePath = (path) => {
  if (path) throw new Error('preflight-stop');
};
const refuseGitDir = (path, gitDir) => {
  if (gitDir) throw new Error('preflight-stop');
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wsl-gaps-')));
  mainTemplate = join(root, 'template-main');
  execFileSync('git', ['init', '-b', 'main', mainTemplate], { env });
  git(mainTemplate, 'commit', '--allow-empty', '-m', 'initial');
  detachedTemplate = join(root, 'template-detached');
  cpSync(mainTemplate, detachedTemplate, { recursive: true });
  git(detachedTemplate, 'checkout', '--detach');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.mocked(assertNativeWslCheckout).mockReset();
  vi.mocked(assertNativeWslDesignation).mockReset();
  vi.mocked(assertNativeWslRoster).mockReset();
});

describe.skipIf(process.platform === 'win32')('registering the designated main worktree on WSL', () => {
  it('asks the helper about the checkout before Git runs anything, and again for nothing else', () => {
    const repo = mainRepo();
    let before = -1;
    vi.mocked(assertNativeWslCheckout).mockImplementation(() => {
      before = vi.mocked(execFileSync).mock.calls.length;
      throw new Error('preflight-stop');
    });
    vi.mocked(execFileSync).mockClear();

    expect(registerMainWorktree(repo)).toBe(false);
    expect(before).toBe(0);
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform === 'win32')('a saved path that the helper refuses', () => {
  it('is compared as text when a detached checkout asks to be registered, and an alias of it does not match', () => {
    const repo = detachedRepo();
    const alias = join(root, `alias-${counter}`);
    symlinkSync(repo, alias);
    save(repo, { path: alias, gitDir: join(repo, '.git'), identity: 'stale' });
    vi.mocked(assertNativeWslDesignation).mockImplementation(refusePath);

    // Followed, the alias is this checkout and would be accepted on the strength of a spelling nobody verified.
    expect(registerMainWorktree(repo, { allowDetached: true })).toBe(false);
    expect(configured(repo, 'ph.mainWorktreePath')).toBe(alias);
  });

  it('still protects the checkout when the saved spelling is the same text', () => {
    const repo = detachedRepo();
    save(repo, { path: repo, gitDir: join(repo, '.git'), identity: 'stale' });
    vi.mocked(assertNativeWslDesignation).mockImplementation(refusePath);

    expect(registerMainWorktree(repo, { allowDetached: true })).toBe(true);
  });

  it('is compared as text when the commit guard looks for a registered Git directory, so an alias is not the main checkout', () => {
    const repo = detachedRepo();
    const alias = join(root, `gitdir-alias-${counter}`);
    symlinkSync(join(repo, '.git'), alias);
    writeFileSync(marker(repo), 'token\n');
    save(repo, { gitDir: alias, identity: 'token' });
    vi.mocked(assertNativeWslDesignation).mockImplementation(refuseGitDir);

    expect(resolveWorktree(repo)).toMatchObject({ isMainWorktree: false, isDesignatedMainWorktree: false });

    save(repo, { gitDir: join(repo, '.git') });
    expect(resolveWorktree(repo)).toMatchObject({ isDesignatedMainWorktree: true });
  });
});

describe.skipIf(process.platform === 'win32')('a saved path that the helper passes', () => {
  it('is still compared by identity, so an alias of the main checkout is the main checkout', () => {
    const repo = detachedRepo();
    const pathAlias = join(root, `path-alias-${counter}`);
    const gitDirAlias = join(root, `gitdir-alias-${counter}`);
    symlinkSync(repo, pathAlias);
    symlinkSync(join(repo, '.git'), gitDirAlias);

    save(repo, { path: pathAlias });
    expect(resolveWorktree(repo)).toMatchObject({ isDesignatedMainWorktree: true });

    git(repo, 'config', '--local', '--unset', 'ph.mainWorktreePath');
    writeFileSync(marker(repo), 'token\n');
    save(repo, { gitDir: gitDirAlias, identity: 'token' });
    expect(resolveWorktree(repo)).toMatchObject({ isDesignatedMainWorktree: true });
  });
});

describe.skipIf(process.platform === 'win32')('registering the designated main worktree on a detached checkout', () => {
  it('does not take a checkout whose saved Git directory is another one', () => {
    const repo = detachedRepo();
    const elsewhere = join(root, `elsewhere-${counter}`, '.git');
    save(repo, { path: repo, gitDir: elsewhere, identity: 'token' });
    writeFileSync(marker(repo), 'token\n');

    expect(registerMainWorktree(repo, { allowDetached: true })).toBe(false);
    expect(configured(repo, 'ph.mainWorktreeGitDir')).toBe(elsewhere);
    expect(readFileSync(marker(repo), 'utf8')).toBe('token\n');
  });
});

describe.skipIf(process.platform === 'win32')('the identity token of the designated main worktree', () => {
  it('is created once and kept by every later registration from the same Git directory', () => {
    const repo = mainRepo();

    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    const token = configured(repo, 'ph.mainWorktreeIdentity');
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(readFileSync(marker(repo), 'utf8').trim()).toBe(token);

    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    expect(configured(repo, 'ph.mainWorktreeIdentity')).toBe(token);
  });

  it('is replaced when the saved Git directory is not this one, and the saved Git directory follows', () => {
    const repo = mainRepo();
    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    const token = configured(repo, 'ph.mainWorktreeIdentity');
    git(repo, 'config', '--local', 'ph.mainWorktreeGitDir', join(root, `moved-${counter}`, '.git'));

    expect(registerMainWorktree(repo, { required: true })).toBe(true);
    const replaced = configured(repo, 'ph.mainWorktreeIdentity');
    expect(replaced).not.toBe(token);
    expect(readFileSync(marker(repo), 'utf8').trim()).toBe(replaced);
    expect(configured(repo, 'ph.mainWorktreeGitDir')).toBe(realpathSync(join(repo, '.git')));
  });
});

describe.skipIf(process.platform === 'win32')('creating the replacement main worktree on WSL', () => {
  const paths = (repo) => ({
    cwd: repo,
    mainPath: repo,
    mainGitDir: join(repo, '.git'),
    commonDir: join(repo, '.git'),
  });
  const prepared = () => {
    const repo = mainRepo();
    mkdirSync(join(repo, '.kilo', 'worktrees'), { recursive: true });
    return repo;
  };

  it('checks every sibling worktree before Git is asked to add one, and records nothing when one is unsafe', async () => {
    const repo = prepared();
    const owner = {};
    const run = vi.fn(async () => ({ code: 1, stderr: '' }));
    vi.mocked(assertNativeWslRoster).mockImplementation(refuse);

    await expect(createReplacementMainWorktree(paths(repo), owner, { run, verifyOldState: () => {} })).rejects.toThrow(
      'preflight-stop'
    );
    expect(assertNativeWslRoster).toHaveBeenCalledExactlyOnceWith(join(repo, '.git'));
    expect(run).not.toHaveBeenCalled();
    expect(owner).toEqual({});
  });

  it('goes on to Git once the siblings are safe', async () => {
    const repo = prepared();
    const run = vi.fn(async () => ({ code: 1, stderr: '' }));

    await expect(createReplacementMainWorktree(paths(repo), {}, { run, verifyOldState: () => {} })).rejects.toThrow(
      /replacement main worktree creation failed/
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toEqual(expect.arrayContaining(['worktree', 'add', '--force']));
  });
});
