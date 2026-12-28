// Open defect found in the review of PEWORK-1501 (finding F4, still open after PEWORK-1603): the helper refuses every path
// under /mnt/<letter> by its spelling alone, before it looks at the mount table. A native directory with such a name is
// therefore refused when the Windows drives are mounted somewhere else (an automount root moved in /etc/wsl.conf), although
// nothing there reaches Windows.
//
// The first two cases are tripwires: each passes while the defect is open (the helper refuses the native directory) and
// starts failing when the helper decides from the mount table alone, at which point the wrapper should be removed and the
// assertions kept as ordinary cases. The controls below them pass today and must keep passing.
//
// Review mutant ids: none; this is a defect, not a mutant.
// Deterministic: an in-memory file system and fixed mount tables; nothing on disk, no process, no clock.

import { describe, expect, it } from 'vitest';

import { assertNativeWslCheckout, assertNativeWslDesignation } from '../lib/wsl-task-fleet.mjs';

const fail = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code });

function disk(entries) {
  const find = (path) => {
    if (Object.hasOwn(entries, path)) return entries[path];
    throw fail('ENOENT', path);
  };
  const stat = (node) => ({
    isFile: () => node !== 'dir',
    isDirectory: () => node === 'dir',
    isSymbolicLink: () => false,
    size: node === 'dir' ? 0 : node.length,
  });
  return {
    lstatSync: (path) => stat(find(path)),
    statSync: (path) => stat(find(path)),
    readlinkSync: (path) => find(path),
    realpathSync: (path) => path,
    readdirSync: () => [],
    readFileSync: (path) => find(path),
  };
}

const root = '1 0 0:1 / / rw - ext4 /dev/root rw';
// The drives are mounted under /windir, so /mnt/c is an ordinary directory of the root file system.
const movedAutomount = [root, '2 1 0:2 / /windir/c rw - 9p drvfs rw'].join('\n');
const defaultAutomount = [root, '2 1 0:2 / /mnt/c rw - 9p drvfs rw'].join('\n');
const native = {
  '/': 'dir',
  '/mnt': 'dir',
  '/mnt/c': 'dir',
  '/mnt/c/proj': 'dir',
  '/mnt/c/proj/.git': 'dir',
  '/windir': 'dir',
  '/windir/c': 'dir',
  '/windir/c/proj': 'dir',
};

const checkout = (path, mountInfo) => () =>
  assertNativeWslCheckout(path, { wsl: true, mountInfo, io: disk(native), env: {} });
const designation = (path, mountInfo) => () =>
  assertNativeWslDesignation(path, `${path}/.git`, { wsl: true, mountInfo, io: disk(native) });

describe('a native directory spelled /mnt/c when the drives are mounted elsewhere', () => {
  it.fails('is a checkout the helper accepts', () => {
    expect(checkout('/mnt/c/proj', movedAutomount)).not.toThrow();
  });

  it.fails('is a saved main worktree registration the helper accepts', () => {
    expect(designation('/mnt/c/proj', movedAutomount)).not.toThrow();
  });
});

describe('what the helper must keep refusing, whichever way the drives are mounted', () => {
  it('refuses the drive at its default place', () => {
    expect(checkout('/mnt/c/proj', defaultAutomount)).toThrow(/native WSL clone/);
    expect(designation('/mnt/c/proj', defaultAutomount)).toThrow(/native WSL clone/);
  });

  it('refuses the drive at the moved automount root', () => {
    expect(checkout('/windir/c/proj', movedAutomount)).toThrow(/native WSL clone/);
    expect(designation('/windir/c/proj', movedAutomount)).toThrow(/native WSL clone/);
  });
});
