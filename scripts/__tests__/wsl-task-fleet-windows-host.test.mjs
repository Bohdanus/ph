import { describe, expect, it, vi } from 'vitest';

// A Windows host: the host's own path functions are the Windows ones, so a WSL path run through them comes out with
// backslashes and no leading slash that a POSIX check recognises. `posix` stays the real POSIX implementation.
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal();
  const host = actual.win32;
  return {
    ...actual,
    default: { ...actual, ...host, posix: actual.posix, win32: actual.win32 },
    ...host,
    posix: actual.posix,
    win32: actual.win32,
  };
});

const { assertNativeWslAdopt, assertNativeWslFleet } = await import('../lib/wsl-task-fleet.mjs');

const mountInfo = ['1 0 0:1 / / rw - ext4 /dev/root rw', '2 1 0:2 / /mnt/c rw - 9p drvfs rw'].join('\n');

function fixture(backlinks = {}) {
  const guard = (path) => {
    if (path === '/mnt/c' || path.startsWith('/mnt/c/')) throw new Error('foreign filesystem accessed: ' + path);
    if (path.includes('\\')) throw new Error('not a POSIX path: ' + path);
  };
  const nameOf = (path) => Object.keys(backlinks).find((key) => path === '/repo/.git/worktrees/' + key + '/gitdir');
  return {
    lstatSync(path) {
      guard(path);
      return { isSymbolicLink: () => false };
    },
    readlinkSync: (path) => path,
    statSync(path) {
      guard(path);
      const name = nameOf(path);
      if (!name) throw Object.assign(new Error('no such file: ' + path), { code: 'ENOENT' });
      return { isFile: () => true, size: backlinks[name].length };
    },
    readdirSync(path) {
      guard(path);
      return Object.keys(backlinks).map((name) => ({ name, isDirectory: () => true, isSymbolicLink: () => false }));
    },
    readFileSync(path) {
      guard(path);
      const name = nameOf(path);
      if (!name) throw new Error('unexpected read: ' + path);
      return backlinks[name];
    },
  };
}

const native = { repoRoot: '/repo', commonDir: '/repo/.git', mainPath: '/repo', mainGitDir: '/repo/.git' };
const options = (io) => ({ wsl: true, mountInfo, io });

describe('WSL task fleet preflight on a Windows host (PEWORK-1187)', () => {
  it('treats the fleet as WSL paths even when the host path functions are the Windows ones', async () => {
    const path = await import('node:path');
    // The simulation itself: the host's join turns a WSL path into a Windows one.
    expect(path.join('/repo/.git', 'worktrees')).toBe('\\repo\\.git\\worktrees');
    expect(path.posix.join('/repo/.git', 'worktrees')).toBe('/repo/.git/worktrees');
  });

  it('accepts a native fleet with an absolute and with a relative backlink', () => {
    expect(() => assertNativeWslFleet(native, options(fixture({ task: '/repo/task/.git\n' })))).not.toThrow();
    expect(() => assertNativeWslFleet(native, options(fixture({ task: '../../../task/.git\n' })))).not.toThrow();
    expect(() => assertNativeWslFleet(native, options(fixture()))).not.toThrow();
  });

  it('still refuses a Windows-mounted backlink before entering the mount, and malformed metadata', () => {
    expect(() => assertNativeWslFleet(native, options(fixture({ old: '/mnt/c/old/.git\n' })))).toThrow(
      /Windows-mounted/
    );
    expect(() => assertNativeWslFleet(native, options(fixture({ old: 'C:\\old\\.git\n' })))).toThrow(/Windows-mounted/);
    expect(() => assertNativeWslFleet(native, options(fixture({ bad: '\n' })))).toThrow(/backlink/);
  });

  it('checks explicit adoption with POSIX resolution too', () => {
    expect(() => assertNativeWslAdopt('/repo', 'native/task', options(fixture()))).not.toThrow();
    expect(() => assertNativeWslAdopt('/repo', '/mnt/c/old', options(fixture()))).toThrow(/Windows-mounted/);
  });
});
