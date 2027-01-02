import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { assertNativeWslCheckout, assertNativeWslDesignation } from '../lib/wsl-task-fleet.mjs';
import { dispose, readGitState } from '../dispose-worktree.mjs';
import { collectWorktrees, listWorktrees, WorktreeRosterRefusal } from '../lib/worktree-inventory/git.mjs';
import { resolveRepositoryRoot } from '../lib/worktree-inventory/location.mjs';

// The installer cases start a Node process; under a loaded machine that is spawn cost, not computation.
vi.setConfig({ testTimeout: 30_000 });

const mountInfo = ['1 0 0:1 / / rw - ext4 /dev/root rw', '2 1 0:2 / /mnt/c rw - 9p drvfs rw'].join('\n');

const fail = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });

/** A filesystem of `dir`, file contents, `{ link }`, `{ fifo }`, `{ size }` and `{ denied }`. `/mnt/c` is off limits. */
function disk(entries) {
  const reads = [];
  const foreign = [];
  const accesses = [];
  let readOffset = 0;
  const find = (path) => {
    accesses.push(path);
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
    accesses,
    openSync(path) {
      reads.push(path);
      find(path);
      readOffset = 0;
      return path;
    },
    fstatSync: (path) => stat(find(path)),
    readSync(path, buffer, offset, length) {
      const bytes = Buffer.from(find(path));
      const count = bytes.copy(buffer, offset, readOffset, readOffset + length);
      readOffset += count;
      return count;
    },
    closeSync() {},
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

describe('the saved main worktree registration', () => {
  const gitDir = `${roster}/main`;
  const registered = (extra = {}) => ({
    ...clone(),
    '/main': 'dir',
    '/main/.git': `gitdir: ${gitDir}\n`,
    [gitDir]: 'dir',
    [`${gitDir}/commondir`]: '../..\n',
    [`${gitDir}/kilo-main-worktree-identity`]: 'id\n',
    ...extra,
  });
  const designate = (entries, mainPath = '/main', mainGitDir = gitDir) => {
    const io = disk(entries);
    let error = null;
    try {
      assertNativeWslDesignation(mainPath, mainGitDir, { wsl: true, mountInfo, io });
    } catch (caught) {
      error = caught;
    }
    return { io, error };
  };

  it('passes a native registration, one that is gone, and one not saved at all', () => {
    expect(designate(registered()).error).toBeNull();
    expect(designate(clone()).error).toBeNull();
    expect(designate(clone(), null, null).error).toBeNull();
    // An unrelated sibling on a Windows mount is not part of the selected worktree.
    expect(designate(registered(sibling('/mnt/c/old/.git\n'))).error).toBeNull();
  });

  it.each([
    ['a saved path on a Windows mount', {}, '/mnt/c/main', gitDir],
    ['a saved path spelled for Windows', {}, 'C:\\main', gitDir],
    ['a saved Git directory on a Windows mount', {}, '/main', '/mnt/c/repo/.git/worktrees/main'],
    ['a saved path that links into a mount', { '/alias': { link: '/mnt/c/w' } }, '/alias/main', gitDir],
    ['a .git file there that points at a mount', { '/main/.git': 'gitdir: /mnt/c/g\n' }, '/main', gitDir],
    [
      'a saved Git directory whose common directory is on a mount',
      { [`${gitDir}/commondir`]: '/mnt/c/common\n' },
      '/main',
      gitDir,
    ],
    [
      'a saved Git directory that points at a mount while the saved path is gone',
      { [`${gitDir}/commondir`]: '/mnt/c/common\n' },
      '/gone',
      gitDir,
    ],
    [
      'an identity marker linked into a mount',
      { [`${gitDir}/kilo-main-worktree-identity`]: { link: '/mnt/c/id' } },
      '/main',
      gitDir,
    ],
    [
      'an identity marker that is a FIFO',
      { [`${gitDir}/kilo-main-worktree-identity`]: { fifo: true } },
      '/main',
      gitDir,
    ],
  ])('stops at %s, without entering the mount', (_, extra, mainPath, mainGitDir) => {
    const { error, io } = designate(registered(extra), mainPath, mainGitDir);

    expect(error?.message).toMatch(/saved main worktree registration.*native WSL clone/);
    expect(error?.cause).toBeUndefined();
    expect(io.foreign).toEqual([]);
  });

  it('leaves a saved path that is gone because its parent became a file to the identity check', () => {
    expect(designate({ ...registered(), '/was-a-directory': 'junk' }, '/was-a-directory/main').error).toBeNull();
  });

  it('leaves siblings alone when asked for the checkout without its roster', () => {
    const entries = { ...clone(), ...sibling('/mnt/c/old/.git\n') };
    expect(check(entries).error).not.toBeNull();
    const io = disk(entries);
    expect(() => assertNativeWslCheckout('/repo', { wsl: true, mountInfo, io, env: {}, roster: false })).not.toThrow();
    expect(io.reads.filter((path) => path.startsWith(roster))).toEqual([]);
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
      `export function assertNativeWslCheckout() {${preflight}}\nexport function assertNativeWslRoster() {}\nexport function assertNativeWslDesignation() {}\n`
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

  it('refreshes only the dispatchers for a landing when a sibling is unsafe, and refuses otherwise', () => {
    const run = (env) => {
      const directory = mkdtempSync(join(tmpdir(), 'wsl-refresh-'));
      made.push(directory);
      cpSync(join(import.meta.dirname, '..'), join(directory, 'scripts'), {
        recursive: true,
        filter: (source) => !source.includes('__tests__'),
      });
      writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
      const lib = join(directory, 'scripts', 'lib');
      cpSync(join(lib, 'wsl-task-fleet.mjs'), join(lib, 'wsl-real.mjs'));
      // What an unsafe sibling does to both checks: the checkout one only while it looks at the roster.
      writeFileSync(
        join(lib, 'wsl-task-fleet.mjs'),
        [
          "export * from './wsl-real.mjs';",
          "const unsafe = () => { throw new Error('unsafe-sibling') };",
          'export function assertNativeWslCheckout(cwd, { roster = true } = {}) { if (roster) unsafe() }',
          'export function assertNativeWslRoster() { unsafe() }',
        ].join('\n')
      );
      const options = {
        cwd: directory,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', ...env },
      };
      spawnSync('git', ['init', '-b', 'main'], options);
      const installed = spawnSync(process.execPath, [join(directory, 'scripts', 'install-git-hooks.js')], options);
      return {
        ...installed,
        hook: existsSync(join(directory, '.git', 'hooks-gate', 'pre-commit')),
        registered: spawnSync('git', ['config', '--get', 'ph.mainWorktreePath'], options).status === 0,
      };
    };

    const refused = run({ KILO_MAIN_LANDING_HOOK_REFRESH: '' });
    expect(refused.status).not.toBe(0);
    expect(refused.hook).toBe(false);

    const refreshed = run({ KILO_MAIN_LANDING_HOOK_REFRESH: '1' });
    expect(refreshed.stderr).toContain('unsafe-sibling Refreshing the hook dispatchers only.');
    expect(refreshed).toMatchObject({ status: 0, hook: true, registered: false });
    // The landing is what asks for this.
    expect(readFileSync(join(import.meta.dirname, '..', 'main-landing.mjs'), 'utf8')).toContain(
      "KILO_MAIN_LANDING_HOOK_REFRESH: '1'"
    );
  });

  it('still skips quietly outside a checkout once the preflight passes', () => {
    const passed = install('');

    expect(passed.status).toBe(0);
    expect(passed.stderr).toContain('not a git checkout, skipping hook install');
  });
});

describe('strict WSL inventory and disposal preflight', () => {
  const valid = () => ({
    ...clone(),
    '/repo/.git/HEAD': 'ref: refs/heads/main\n',
    [`${roster}/good/HEAD`]: 'ref: refs/heads/task\n',
  });
  const primary = 'worktree /repo\0HEAD aaaaaaaa\0branch refs/heads/main\0\0';
  const gitEntry = (path) => `worktree ${path}\0HEAD bbbbbbbb\0branch refs/heads/task\0\0`;
  const options = (io) => ({ io, wsl: true, mountInfo, env: {} });

  it.each([
    ['foreign caller', '/mnt/c/editor', {}],
    ['foreign primary HEAD', '/repo', { '/repo/.git/HEAD': { link: '/mnt/c/HEAD' } }],
    ['foreign sibling record', '/repo', { [`${roster}/good/locked`]: { link: '/mnt/c/lock' } }],
    ['foreign backlink', '/repo', { [`${roster}/good/gitdir`]: '/mnt/c/project/.git\n' }],
    ['FIFO record', '/repo', { [`${roster}/good/HEAD`]: { fifo: true } }],
    ['oversized primary HEAD', '/repo', { '/repo/.git/HEAD': { size: 8193 } }],
    ['oversized sibling HEAD', '/repo', { [`${roster}/good/HEAD`]: { size: 8193 } }],
    ['oversized sibling lock', '/repo', { [`${roster}/good/locked`]: { size: 8193 } }],
    ['oversized backlink', '/repo', { [`${roster}/good/gitdir`]: { size: 8193 } }],
    ['unreadable roster', '/repo', { [roster]: { denied: true } }],
    ['malformed pointer', '/repo', { [`${roster}/good/gitdir`]: '/safe/.git\nfoo\n' }],
    ['unreadable sibling HEAD', '/repo', { [`${roster}/good/HEAD`]: { denied: true } }],
  ])('refuses %s before the inventory or location command launches Git', (_, cwd, extra) => {
    const io = disk({ ...valid(), ...extra });
    const run = vi.fn();
    const realpath = vi.fn();
    const wslOptions = options(io);
    expect(() => listWorktrees(cwd, { run, wslOptions })).toThrow(WorktreeRosterRefusal);
    expect(() => resolveRepositoryRoot(cwd, { run, realpath, wslOptions })).toThrow(WorktreeRosterRefusal);
    expect(run).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    expect(io.foreign).toEqual([]);
  });

  it('preserves leading native backlink bytes while trimming Git trailing whitespace', () => {
    const io = disk({ ...valid(), [`${roster}/good/gitdir`]: ' /mnt/c/is-relative/.git \t\n' });
    expect(listWorktrees('/repo', { run: () => primary, wslOptions: options(io) })).toHaveLength(1);
    expect(io.foreign).toEqual([]);
  });

  it('accepts a native bare primary without a .git child', () => {
    const io = disk({
      '/': 'dir',
      '/bare': 'dir',
      '/bare/HEAD': 'ref: refs/heads/main\n',
      '/bare/objects': 'dir',
      '/bare/refs': 'dir',
    });
    const output = 'worktree /bare\0bare\0\0';
    const wslOptions = options(io);
    expect(listWorktrees('/bare', { run: () => output, wslOptions })).toMatchObject([{ path: '/bare', bare: true }]);
    expect(
      resolveRepositoryRoot('/bare', { run: () => ({ stdout: output }), realpath: (path) => path, wslOptions })
    ).toBe('/bare');
    expect(io.foreign).toEqual([]);
  });

  it('parses literal NUL-delimited output without splitting an entry at newlines', () => {
    const io = disk(valid());
    const run = vi.fn(() => primary + gitEntry('/repo/task\nwith a newline'));
    const wslOptions = options(io);
    expect(listWorktrees('/repo', { run, wslOptions }).map((entry) => entry.path)).toEqual([
      '/repo',
      '/repo/task\nwith a newline',
    ]);
    expect(run).toHaveBeenCalledWith('/repo', ['worktree', 'list', '--porcelain', '-z']);
    expect(io.foreign).toEqual([]);
  });

  it.each(['', 'worktree /repo\0', primary + gitEntry('/mnt/c/new')])(
    'reports incomplete rather than exposing a missing or newly foreign roster',
    (output) => {
      const io = disk(valid());
      expect(() => listWorktrees('/repo', { run: () => output, wslOptions: options(io) })).toThrow(
        WorktreeRosterRefusal
      );
      expect(io.foreign).toEqual([]);
    }
  );

  it.each(['/mnt/c/not-in-roster', '/repo/alias', '../mnt/c/not-in-roster', 'C:\\editor'])(
    'refuses explicit disposal path %s before listing, realpath or status',
    (target) => {
      const io = disk({ ...valid(), '/repo/alias': { link: '/mnt/c/editor' } });
      const run = vi.fn();
      const list = vi.fn();
      const realpath = vi.fn();
      expect(readGitState('/repo', target, { run, list, realpath, wslOptions: options(io) })).toMatchObject({
        found: false,
        listErrorCode: 'WSL_WORKTREE_TARGET_UNSAFE',
      });
      expect(list).not.toHaveBeenCalled();
      expect(realpath).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(io.foreign).toEqual([]);
    }
  );

  it('refuses an explicit target that changes during enumeration before using realpath', () => {
    const entries = { ...valid(), '/repo/alias': { link: '/repo/native' } };
    const io = disk(entries);
    const run = vi.fn();
    const realpath = vi.fn();
    const list = () => {
      entries['/repo/alias'] = { link: '/mnt/c/editor' };
      return [{ path: '/repo/native' }];
    };
    expect(readGitState('/repo', './alias', { run, list, realpath, wslOptions: options(io) })).toMatchObject({
      found: false,
      listErrorCode: 'WSL_WORKTREE_TARGET_UNSAFE',
    });
    expect(run).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    expect(io.foreign).toEqual([]);
  });

  it('does not probe cwd/name for basename lookup and preserves duplicate-name refusal', () => {
    const io = disk({ ...valid(), '/repo/task': { link: '/mnt/c/editor' } });
    const run = vi.fn();
    const realpath = vi.fn();
    const list = () => [{ path: '/repo/first/task' }, { path: '/repo/second/task' }];
    expect(readGitState('/repo', 'task', { run, list, realpath, wslOptions: options(io) })).toMatchObject({
      found: false,
      ambiguous: true,
      candidates: ['/repo/first/task', '/repo/second/task'],
    });
    expect(io.accesses).not.toContain('/repo/task');
    expect(io.foreign).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
  });

  it('refuses per-checkout Git after a captured native checkout changes its forward pointer', async () => {
    const io = disk({
      ...valid(),
      '/repo/task': 'dir',
      '/repo/task/.git': 'gitdir: /mnt/c/editor/.git\n',
    });
    const worktreeRoster = [{ path: '/repo/task' }];
    await expect(collectWorktrees('/repo', { worktreeRoster, wslOptions: options(io) })).rejects.toThrow(
      WorktreeRosterRefusal
    );
    expect(io.foreign).toEqual([]);
  });

  it('rejects a foreign path returned by the roster before disposal probes it', () => {
    const io = disk(valid());
    const run = vi.fn();
    const realpath = vi.fn();
    const list = () => [{ path: '/mnt/c/task' }];
    expect(readGitState('/repo', 'task', { run, list, realpath, wslOptions: options(io) })).toMatchObject({
      found: false,
      listErrorCode: 'WSL_WORKTREE_ROSTER_UNSAFE',
    });
    expect(io.foreign).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
  });

  it('rechecks the roster before any anchor, salvage or removal from a previously accepted snapshot', () => {
    const io = disk({ ...valid(), [`${roster}/good/gitdir`]: '/mnt/c/editor/.git\n' });
    const run = vi.fn();
    expect(() =>
      dispose(
        '/repo',
        { absolutePath: '/repo/task', commonDir: '/repo/.git', mainWorktreePath: '/repo' },
        { run, wslOptions: options(io) }
      )
    ).toThrow(WorktreeRosterRefusal);
    expect(run).not.toHaveBeenCalled();
    expect(io.foreign).toEqual([]);
  });
});
