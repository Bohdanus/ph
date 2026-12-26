import { describe, expect, it } from 'vitest';
import {
  assertNativeWslAdopt,
  assertNativeWslCaller,
  assertNativeWslFleet,
  windowsMounts,
} from '../lib/wsl-task-fleet.mjs';

const mountInfo = [
  '1 0 0:1 / / rw - ext4 /dev/root rw',
  '2 1 0:2 / /mnt/c rw - 9p drvfs rw',
  '3 1 0:3 / /windows\\040share rw - drvfs drvfs rw',
].join('\n');

// kinds: how a roster backlink looks to stat: 'file' (default), 'fifo' (not a regular file), 'big' (over the size
// bound) or 'missing' (listed in the roster but gone).
function fixture({ links = {}, backlinks = {}, kinds = {} } = {}) {
  const accesses = [];
  const reads = [];
  const nameOf = (path) => Object.keys(backlinks).find((key) => path === '/repo/.git/worktrees/' + key + '/gitdir');
  const guard = (path) => {
    accesses.push(path);
    if (path === '/mnt/c' || path.startsWith('/mnt/c/') || path.startsWith('/windows share')) {
      throw new Error('foreign filesystem accessed: ' + path);
    }
  };
  return {
    accesses,
    reads,
    statSync(path) {
      guard(path);
      const name = nameOf(path);
      const kind = name === undefined ? 'missing' : (kinds[name] ?? 'file');
      if (kind === 'missing') throw Object.assign(new Error('no such file: ' + path), { code: 'ENOENT' });
      return { isFile: () => kind !== 'fifo', size: kind === 'big' ? 8193 : backlinks[name].length };
    },
    lstatSync(path) {
      guard(path);
      return { isSymbolicLink: () => Object.hasOwn(links, path) };
    },
    readlinkSync(path) {
      guard(path);
      return links[path];
    },
    readdirSync(path) {
      guard(path);
      return Object.keys(backlinks).map((name) => ({
        name,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      }));
    },
    readFileSync(path) {
      guard(path);
      reads.push(path);
      const name = nameOf(path);
      if (!name) throw new Error('unexpected read: ' + path);
      return backlinks[name];
    },
  };
}

const native = { repoRoot: '/repo', commonDir: '/repo/.git', mainPath: '/repo', mainGitDir: '/repo/.git' };
const options = (io) => ({ wsl: true, mountInfo, io });

describe('WSL task fleet preflight', () => {
  it('recognizes escaped Windows mounts and accepts a native fleet', () => {
    expect(windowsMounts(mountInfo)).toEqual(['/mnt/c', '/windows share']);
    const io = fixture({ backlinks: { task: '/repo/task/.git\n' } });
    expect(() => assertNativeWslFleet(native, options(io))).not.toThrow();
  });

  it('rejects a foreign designation before any foreign filesystem access', () => {
    const io = fixture();
    expect(() => assertNativeWslFleet({ ...native, mainPath: '/mnt/c/repo' }, options(io))).toThrow(/PEWORK-325/);
    expect(io.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
  });

  it('rejects old linked worktree backlinks even with a native designation', () => {
    const io = fixture({ backlinks: { old: '/mnt/c/old/.git\n' } });
    expect(() => assertNativeWslFleet(native, options(io))).toThrow(/Windows-mounted/);
    expect(io.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
  });

  it('rejects a native symlink alias before entering the foreign mount', () => {
    const io = fixture({ links: { '/alias': '/mnt/c/old' } });
    expect(() => assertNativeWslFleet(native, options(fixture({})))).not.toThrow();
    expect(() => assertNativeWslFleet({ ...native, mainPath: '/alias/repo' }, options(io))).toThrow(/Windows-mounted/);
    expect(io.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
  });

  it('rejects a relative symlink that climbs into a foreign mount', () => {
    const io = fixture({ links: { '/repo/link': '../mnt/c/old' } });
    expect(() => assertNativeWslFleet({ ...native, mainPath: '/repo/link' }, options(io))).toThrow(/Windows-mounted/);
    expect(io.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
  });

  it('rejects a foreign managed container before accessing it', () => {
    const io = fixture({ links: { '/repo/.kilo': '/mnt/c/container' } });
    expect(() => assertNativeWslFleet(native, options(io))).toThrow(/Windows-mounted/);
    expect(io.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
  });

  it('checks caller Git indirection before invoking Git', () => {
    const accesses = [];
    const pointers = {
      '/repo/.git': 'gitdir: /repo/.git-private',
      '/repo/.git-private/commondir': '/mnt/c/common',
    };
    const io = {
      lstatSync(path) {
        accesses.push(path);
        if (path.startsWith('/mnt/c')) throw new Error('foreign access');
        return { isSymbolicLink: () => false };
      },
      realpathSync: (path) => path,
      statSync(path) {
        accesses.push(path);
        if (path.startsWith('/mnt/c')) throw new Error('foreign access');
        if (Object.hasOwn(pointers, path)) return { isFile: () => true, isDirectory: () => false, size: 40 };
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      readFileSync: (path) => pointers[path],
    };
    expect(() => assertNativeWslCaller('/repo', { wsl: true, mountInfo, io, env: {} })).toThrow(/Windows-mounted/);
    expect(accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
    pointers['/repo/.git-private/commondir'] = '../native-common';
    expect(() => assertNativeWslCaller('/repo', { wsl: true, mountInfo, io, env: {} })).not.toThrow();
    pointers['/repo/.git'] = 'gitdir: /mnt/c/private';
    expect(() => assertNativeWslCaller('/repo', { wsl: true, mountInfo, io, env: {} })).toThrow(/Windows-mounted/);
    expect(() =>
      assertNativeWslCaller('/repo', { wsl: true, mountInfo, io, env: { GIT_DIR: '/mnt/c/private' } })
    ).toThrow(/overrides/);
  });

  it('checks relative Git backlinks and refuses malformed metadata', () => {
    const io = fixture({ backlinks: { task: '../../../task/.git\n' } });
    expect(() => assertNativeWslFleet(native, options(io))).not.toThrow();
    expect(() => assertNativeWslFleet(native, options(fixture({ backlinks: { bad: '\n' } })))).toThrow(/backlink/);
    expect(() => assertNativeWslFleet(native, options(fixture({ backlinks: { old: 'C:\\repo\\.git' } })))).toThrow(
      /Windows-mounted/
    );
  });

  it('reads a roster backlink only when it is a small regular file', () => {
    for (const kind of ['fifo', 'big']) {
      const io = fixture({ backlinks: { task: '/repo/task/.git\n' }, kinds: { task: kind } });
      expect(() => assertNativeWslFleet(native, options(io))).toThrow(/invalid native Git path pointer/);
      // Nothing was read from it: a FIFO or a device left in the roster would block the read.
      expect(io.reads).toEqual([]);
    }
    // A roster entry whose backlink file is gone is malformed metadata, not a raw ENOENT from a read.
    const gone = fixture({ backlinks: { task: '/repo/task/.git\n' }, kinds: { task: 'missing' } });
    expect(() => assertNativeWslFleet(native, options(gone))).toThrow(/invalid native worktree backlink/);
    expect(gone.reads).toEqual([]);
    // A backlink that is itself a link into a Windows mount is refused before it is statted or read.
    const linked = fixture({
      backlinks: { task: '/repo/task/.git\n' },
      links: { '/repo/.git/worktrees/task/gitdir': '/mnt/c/old' },
    });
    expect(() => assertNativeWslFleet(native, options(linked))).toThrow(/Windows-mounted/);
    expect(linked.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
    expect(linked.reads).toEqual([]);
    const fine = fixture({ backlinks: { task: '/repo/task/.git\n' } });
    expect(() => assertNativeWslFleet(native, options(fine))).not.toThrow();
    expect(fine.reads).toEqual(['/repo/.git/worktrees/task/gitdir']);
  });

  it('checks explicit adoption without probing foreign paths', () => {
    const io = fixture({ links: { '/repo/link': '../mnt/c/old', '/repo/foreign': '/mnt/c/old' } });
    for (const adopt of ['/mnt/c/old', 'link', 'unused/../foreign', 'C:\\old\\.git']) {
      expect(() => assertNativeWslAdopt('/repo', adopt, options(io))).toThrow(/Windows-mounted/);
    }
    expect(io.accesses.some((path) => path.startsWith('/mnt/c'))).toBe(false);
    expect(() => assertNativeWslAdopt('/repo', 'native/task', options(io))).not.toThrow();
    expect(() => assertNativeWslAdopt('/repo', '/mnt/c/old', { wsl: false, io })).not.toThrow();
  });

  it('leaves non-WSL runtimes unchanged', () => {
    expect(() => assertNativeWslFleet({}, { wsl: false, io: {} })).not.toThrow();
  });
});
