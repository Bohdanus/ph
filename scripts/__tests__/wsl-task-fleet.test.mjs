import { describe, expect, it } from 'vitest';
import { assertNativeWslCaller, assertNativeWslFleet, windowsMounts } from '../lib/wsl-task-fleet.mjs';

const mountInfo = [
  '1 0 0:1 / / rw - ext4 /dev/root rw',
  '2 1 0:2 / /mnt/c rw - 9p drvfs rw',
  '3 1 0:3 / /windows\\040share rw - drvfs drvfs rw',
].join('\n');

function fixture({ links = {}, backlinks = {} } = {}) {
  const accesses = [];
  const guard = (path) => {
    accesses.push(path);
    if (path === '/mnt/c' || path.startsWith('/mnt/c/') || path.startsWith('/windows share')) {
      throw new Error('foreign filesystem accessed: ' + path);
    }
  };
  return {
    accesses,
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
      const name = Object.keys(backlinks).find((key) => path === '/repo/.git/worktrees/' + key + '/gitdir');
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

  it('leaves non-WSL runtimes unchanged', () => {
    expect(() => assertNativeWslFleet({}, { wsl: false, io: {} })).not.toThrow();
  });
});
