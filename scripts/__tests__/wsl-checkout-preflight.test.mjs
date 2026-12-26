import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { assertNativeWslCheckout } from '../lib/wsl-task-fleet.mjs';

// The installer cases start a Node process; under a loaded machine that is spawn cost, not computation.
vi.setConfig({ testTimeout: 30_000 });

const mountInfo = ['1 0 0:1 / / rw - ext4 /dev/root rw', '2 1 0:2 / /mnt/c rw - 9p drvfs rw'].join('\n');

const fail = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });

/** A filesystem of `dir`, file contents, `{ link }`, `{ fifo }`, `{ size }` and `{ denied }`. `/mnt/c` is off limits. */
function disk(entries) {
  const reads = [];
  const foreign = [];
  const find = (path) => {
    if (path === '/mnt/c' || path.startsWith('/mnt/c/')) {
      foreign.push(path);
      throw new Error('foreign filesystem accessed');
    }
    const at = posix.normalize(path);
    if (entries[at]?.denied) throw fail('EACCES', path);
    if (Object.hasOwn(entries, at)) return entries[at];
    const parent = entries[posix.dirname(at)];
    throw fail(parent !== undefined && parent !== 'dir' ? 'ENOTDIR' : 'ENOENT', path);
  };
  // A string has a `link` method of its own, so only an object can stand for a link.
  const linkOf = (node) => (typeof node === 'object' ? node.link : undefined);
  const stat = (node) => ({
    isFile: () => (typeof node === 'string' ? node !== 'dir' : node.size !== undefined),
    isDirectory: () => node === 'dir',
    isSymbolicLink: () => linkOf(node) !== undefined,
    size: typeof node === 'string' ? node.length : (node.size ?? 0),
  });
  return {
    reads,
    foreign,
    lstatSync: (path) => stat(find(path)),
    statSync: (path) => {
      const node = find(path);
      return stat(linkOf(node) ? find(linkOf(node)) : node);
    },
    readlinkSync: (path) => find(path).link,
    realpathSync: (path) => path,
    readdirSync: (path) => {
      if (find(path) !== 'dir') throw fail('ENOTDIR', path);
      return Object.keys(entries)
        .filter((key) => posix.dirname(key) === path)
        .map((key) => ({ name: posix.basename(key) }));
    },
    readFileSync: (path) => {
      reads.push(path);
      return find(path);
    },
  };
}

const roster = '/repo/.git/worktrees';
const clone = (siblings = {}) => ({
  '/': 'dir',
  '/repo': 'dir',
  '/repo/.git': 'dir',
  [roster]: 'dir',
  [`${roster}/good`]: 'dir',
  [`${roster}/good/gitdir`]: '/repo/.kilo/worktrees/good/.git\n',
  ...siblings,
});
const sibling = (backlink) => ({ [`${roster}/other`]: 'dir', [`${roster}/other/gitdir`]: backlink });

const check = (entries, { cwd = '/repo', env = {} } = {}) => {
  const io = disk(entries);
  const warn = vi.fn();
  let error = null;
  try {
    assertNativeWslCheckout(cwd, { wsl: true, mountInfo, io, env, warn });
  } catch (caught) {
    error = caught;
  }
  return { io, warn, error };
};

describe('the WSL checkout preflight', () => {
  it('passes a native clone, from its root or below it, and a linked worktree', () => {
    for (const cwd of ['/repo', '/repo/src']) {
      const { error, warn } = check({ ...clone(), '/repo/src': 'dir' }, { cwd });
      expect(error).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    }
    const linked = clone({
      '/task': 'dir',
      '/task/.git': `gitdir: ${roster}/good\n`,
      [`${roster}/good/commondir`]: '../..\n',
    });
    expect(check(linked, { cwd: '/task' }).error).toBeNull();
  });

  it('passes a directory that is not in a checkout, and does nothing outside WSL', () => {
    expect(check({ '/': 'dir', '/tarball': 'dir' }, { cwd: '/tarball' }).error).toBeNull();
    const untouchable = new Proxy(
      {},
      {
        get: () => {
          throw new Error('touched');
        },
      }
    );
    expect(() => assertNativeWslCheckout('/mnt/c/repo', { wsl: false, io: untouchable })).not.toThrow();
  });

  it.each([
    ['a .git file that points at a Windows mount', { '/repo/.git': 'gitdir: /mnt/c/repo/.git\n' }],
    ['a common directory on a Windows mount', { '/repo/.git/commondir': '/mnt/c/common\n' }],
    ['a sibling on a Windows mount', sibling('/mnt/c/old/.git\n')],
    ['a sibling spelled as a Windows path', sibling('C:\\old\\.git\n')],
    [
      'a sibling behind a link into a Windows mount',
      { ...sibling('/alias/old/.git\n'), '/alias': { link: '/mnt/c/w' } },
    ],
    ['a roster entry that links into a Windows mount', { [`${roster}/other`]: { link: '/mnt/c/meta' } }],
    ['a sibling whose first line Git would follow to Windows', sibling('/mnt/c/old/.git\n/repo/x\n')],
    ['a relative backlink Git follows past a newline', sibling('junk\n/../../../../../../mnt/c/old/.git\n')],
    ['a backlink that is a FIFO', sibling({ fifo: true })],
    ['an oversized backlink', sibling({ size: 8193 })],
    ['a sibling HEAD that is a FIFO', { ...sibling('/repo/w/.git\n'), [`${roster}/other/HEAD`]: { fifo: true } }],
    ['a sibling lock that is a FIFO', { ...sibling('/repo/w/.git\n'), [`${roster}/other/locked`]: { fifo: true } }],
    [
      'a sibling HEAD linked into a mount',
      { ...sibling('/repo/w/.git\n'), [`${roster}/other/HEAD`]: { link: '/mnt/c/h' } },
    ],
    [
      'a sibling lock linked into a mount',
      { ...sibling('/repo/w/.git\n'), [`${roster}/other/locked`]: { link: '/mnt/c/l' } },
    ],
  ])('stops at %s, without entering the mount', (_, extra) => {
    const { error, io } = check({ ...clone(), ...extra });

    expect(error?.message).toMatch(/stopped before running Git.*native WSL clone/);
    expect(io.foreign).toEqual([]);
    if (typeof extra[`${roster}/other/gitdir`] === 'object') expect(io.reads).not.toContain(`${roster}/other/gitdir`);
  });

  // What a hook, a `!` alias or `rebase --exec` leaves in the environment of an `npm install` it runs.
  it('follows native Git overrides rather than refusing them', () => {
    const linked = clone({ [`${roster}/good/commondir`]: '../..\n' });
    for (const env of [{ GIT_DIR: '/repo/.git' }, { GIT_DIR: `${roster}/good` }, { GIT_DIR: '.git' }]) {
      expect(check(linked, { env }).error).toBeNull();
    }
  });

  it('follows a GIT_DIR that names the pointer file of a linked worktree, and checks where it leads', () => {
    const linked = clone({
      '/task': 'dir',
      '/task/.git': `gitdir: ${roster}/good\n`,
      [`${roster}/good/commondir`]: '../..\n',
    });
    expect(check(linked, { cwd: '/task', env: { GIT_DIR: '.git' } }).error).toBeNull();
    const astray = check({ ...linked, '/task/.git': 'gitdir: /mnt/c/g\n' }, { cwd: '/task', env: { GIT_DIR: '.git' } });
    expect(astray.error?.message).toMatch(/stopped before running Git/);
    expect(astray.io.foreign).toEqual([]);
  });

  it.each([
    [{ GIT_DIR: '/mnt/c/repo/.git' }],
    [{ GIT_COMMON_DIR: '/mnt/c/common' }],
    [{ GIT_WORK_TREE: '/mnt/c/tree' }],
    [{ GIT_DIR: 'C:\\repo\\.git' }],
  ])('stops at an override that reaches Windows: %j', (env) => {
    const { error, io } = check(clone(), { env });

    expect(error?.message).toMatch(/stopped before running Git/);
    expect(io.foreign).toEqual([]);
  });

  it('checks the roster an override leads to', () => {
    const elsewhere = {
      ...clone(),
      '/other': 'dir',
      '/other/worktrees': 'dir',
      '/other/worktrees/w': 'dir',
      '/other/worktrees/w/gitdir': '/mnt/c/w/.git\n',
    };
    expect(check(elsewhere, { env: { GIT_DIR: '/other' } }).error?.message).toMatch(/stopped before running Git/);
  });

  it.each([
    ['no backlink', { [`${roster}/other`]: 'dir' }],
    ['an empty backlink', sibling('\n')],
    ['a stray file', { [`${roster}/other`]: 'junk' }],
    ['a backlink with trailing junk', sibling('/repo/.kilo/worktrees/other/.git\njunk\n')],
    ['a backlink that is a directory', { [`${roster}/other`]: 'dir', [`${roster}/other/gitdir`]: 'dir' }],
    ['a record it may not read', { [`${roster}/other`]: 'dir', [`${roster}/other/gitdir`]: { denied: true } }],
  ])('only reports a sibling with %s', (_, extra) => {
    const { error, warn } = check({ ...clone(), ...extra });

    expect(error).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('1 linked worktree record(s)'));
  });

  it('passes a roster that is not a directory, as Git lists nothing from it', () => {
    const entries = { '/': 'dir', '/repo': 'dir', '/repo/.git': 'dir', [roster]: 'not a directory' };
    expect(check(entries).error).toBeNull();
  });

  it('gives a system error by its code, and keeps no cause that would print its path', () => {
    const io = disk(clone());
    io.readdirSync = () => {
      throw fail('EIO', '/home/someone/private/.git/worktrees');
    };
    let error;
    try {
      assertNativeWslCheckout('/repo', { wsl: true, mountInfo, io, env: {} });
    } catch (caught) {
      error = caught;
    }

    expect(error.message).toMatch(/Cause: EIO$/);
    expect(error.message).not.toContain('private');
    expect(error.cause).toBeUndefined();
  });
});

describe('the hook installer', () => {
  const made = [];
  afterEach(() => made.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

  // With no `git` on PATH, an installer that called Git first would report "not a git checkout" and exit 0.
  const install = (preflight) => {
    const directory = mkdtempSync(join(tmpdir(), 'wsl-installer-'));
    made.push(directory);
    cpSync(join(import.meta.dirname, '..'), join(directory, 'scripts'), {
      recursive: true,
      filter: (source) => !source.includes('__tests__'),
    });
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(directory, 'scripts', 'lib', 'wsl-task-fleet.mjs'),
      `export function assertNativeWslCheckout() {${preflight}}\nexport function assertNativeWslRoster() {}\n`
    );
    return spawnSync(process.execPath, [join(directory, 'scripts', 'install-git-hooks.js')], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, PATH: join(directory, 'no-bin'), Path: join(directory, 'no-bin') },
    });
  };

  it('runs the preflight before its first Git command', () => {
    const refused = install("throw new Error('preflight-stop')");

    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('preflight-stop');
    expect(refused.stderr).not.toContain('not a git checkout');
  });

  it('still skips quietly outside a checkout once the preflight passes', () => {
    const passed = install('');

    expect(passed.status).toBe(0);
    expect(passed.stderr).toContain('not a git checkout, skipping hook install');
  });
});
