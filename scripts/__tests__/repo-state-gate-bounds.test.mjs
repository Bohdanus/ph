/**
 * Pins that the repository-state reader's bounds and refusals do not loosen unnoticed.
 *
 * The neighbouring gate suite proves the roster and metadata checks against real
 * repositories and an injected metadata reader. What it cannot reach is:
 *
 * - the Git diagnostics that have no injection seam (`resolveGitDir`, `resolveCommonDir`,
 *   `unmergedPaths`), which must carry the same timeout and hard kill as the roster read;
 * - the open flags of the bounded metadata read, and the descriptor checks that only differ
 *   by device or size;
 * - a bad record in the middle of an otherwise whole roster, an object id of the longer
 *   format, and the exact words each metadata refusal prints;
 * - everything that depends on running under WSL, which is a host property: the runtime
 *   probe is replaced here, and a spy on the file system proves a foreign path is named but
 *   never opened.
 *
 * No test here starts a real Git. Fixtures are unique OS temporary directories removed
 * afterwards; every answer Git would give is injected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { constants as fsConstants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  GIT_DIAGNOSTIC_TIMEOUT_MS,
  GIT_METADATA_MAX_BYTES,
  findings,
  readBoundedGitMetadata,
  readOperations,
  resolveAdminDirFor,
  resolveCommonDir,
  resolveGitDir,
  scanRepository,
  unmergedPaths,
} from '../lib/git-operation-state.mjs';

const hooks = vi.hoisted(() => ({ wsl: false, git: null, openFailure: null, touched: [] }));

vi.mock('../lib/wsl-task-fleet.mjs', () => ({ isWslRuntime: () => hooks.wsl }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  const real = actual.execFileSync;
  return {
    ...actual,
    execFileSync: (command, args, options) => {
      const answer = hooks.git ? hooks.git(args, options) : undefined;
      return answer === undefined ? real(command, args, options) : answer;
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  const watched = (name) =>
    Object.assign((...args) => {
      hooks.touched.push(`${name} ${String(args[0])}`);
      return actual[name](...args);
    }, actual[name]);
  return {
    ...actual,
    existsSync: watched('existsSync'),
    realpathSync: watched('realpathSync'),
    openSync: (...args) => {
      const failure = hooks.openFailure?.(String(args[0]));
      if (failure) throw failure;
      return actual.openSync(...args);
    },
  };
});

const OID = 'a'.repeat(40);
const timeoutError = (message = 'spawnSync git ETIMEDOUT') => Object.assign(new Error(message), { code: 'ETIMEDOUT' });
const gitFailure = () => Object.assign(new Error('fatal: not a git repository'), { status: 128 });

/** One `git worktree list --porcelain -z` record: the path, its lines, and the empty line that ends it. */
const record = (path, ...lines) => `worktree ${path}\0${lines.map((line) => `${line}\0`).join('')}\0`;
const detached = (path, oid = OID) => record(path, `HEAD ${oid}`, 'detached');

const made = [];
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'rsg-bounds-'));
  made.push(dir);
  return dir;
}

/** A common directory whose `worktrees/<name>/gitdir` files hold the given contents (null: no file). */
function commonDirWith(gitdirs) {
  const common = scratch();
  mkdirSync(join(common, 'worktrees'));
  for (const [name, content] of Object.entries(gitdirs)) {
    mkdirSync(join(common, 'worktrees', name));
    if (content !== null) writeFileSync(join(common, 'worktrees', name, 'gitdir'), content);
  }
  return common;
}

/** Answers Git with a fixed roster and common directory; every per-worktree question fails like a damaged one. */
function gitAnswers({ listing, common = null, perWorktree = () => gitFailure() }) {
  hooks.git = (args) => {
    if (args.includes('worktree')) return listing;
    if (args.includes('--git-common-dir')) {
      if (common) return `${common}\n`;
      throw gitFailure();
    }
    throw perWorktree(args);
  };
}

afterEach(() => {
  hooks.wsl = false;
  hooks.git = null;
  hooks.openFailure = null;
  hooks.touched.length = 0;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const touchedMentioning = (token) => hooks.touched.filter((entry) => entry.includes(token));

describe('the diagnostics without an injection seam carry the roster read bound', () => {
  it('pins the magnitude of both bounds, not only that the code uses the constants', () => {
    expect(GIT_DIAGNOSTIC_TIMEOUT_MS).toBeGreaterThan(0);
    expect(GIT_DIAGNOSTIC_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
    expect(GIT_METADATA_MAX_BYTES).toBeGreaterThanOrEqual(4096);
    expect(GIT_METADATA_MAX_BYTES).toBeLessThanOrEqual(65_536);
  });

  it('gives gitdir, common-dir and unmerged reads the timeout and a hard kill', () => {
    const seen = [];
    hooks.git = (args, options) => {
      seen.push({ args, options });
      return args[0] === 'ls-files' ? '' : '/synthetic/.git\n';
    };
    resolveGitDir('/synthetic');
    resolveCommonDir('/synthetic');
    unmergedPaths('/synthetic');
    expect(seen.map(({ args }) => args[0])).toEqual(['rev-parse', 'rev-parse', 'ls-files']);
    for (const { options } of seen) {
      expect(options).toMatchObject({ timeout: GIT_DIAGNOSTIC_TIMEOUT_MS, killSignal: 'SIGKILL' });
    }
  });

  it('turns a timed-out read into null or a throw, never into an empty answer', () => {
    hooks.git = () => {
      throw timeoutError();
    };
    expect(resolveGitDir('/synthetic')).toBeNull();
    expect(resolveCommonDir('/synthetic')).toBeNull();
    expect(() => unmergedPaths('/synthetic')).toThrow(/ETIMEDOUT/);
  });

  it('reports every worktree whose diagnostics all time out, and says the administrative directories were not read', () => {
    const dir = scratch();
    gitAnswers({ listing: detached(dir), perWorktree: () => timeoutError() });
    const scanned = scanRepository(dir);
    expect(scanned.ok).toBe(true);
    const found = findings(scanned.worktrees);
    expect(found.find((finding) => finding.path === dir).readError).toBe('git rev-parse --absolute-git-dir failed');
    expect(found.some((finding) => /git-common-dir failed/.test(finding.readError ?? ''))).toBe(true);
  });

  it('keeps a timed-out unmerged read on that worktree as its reason, not as a clean index', () => {
    const dir = scratch();
    hooks.git = (args) => {
      if (args.includes('worktree')) return detached(dir);
      if (args.includes('--git-common-dir')) return `${join(dir, '.git')}\n`;
      if (args.includes('--absolute-git-dir')) return `${join(dir, '.git')}\n`;
      throw timeoutError();
    };
    const only = findings(scanRepository(dir).worktrees).filter((finding) => finding.path === dir);
    expect(only).toHaveLength(1);
    expect(only[0].readError).toMatch(/ETIMEDOUT/);
    expect(only[0].unmerged).toEqual([]);
  });

  it('carries the timeout error text on a timed-out roster read', () => {
    hooks.git = () => {
      throw timeoutError('injected roster timeout');
    };
    const result = scanRepository('/synthetic');
    expect(result).toMatchObject({ ok: false, reason: 'git worktree list timed out' });
    expect(result.detail).toContain('injected roster timeout');
  });
});

describe('the bounded metadata read keeps its descriptor checks and its open flags', () => {
  function fakeIo(bytes, { lstat = {}, fstat = {} } = {}) {
    const opened = [];
    const base = { isFile: () => true, isDirectory: () => false, size: bytes.length, dev: 1, ino: 7 };
    let offset = 0;
    const io = {
      lstatSync: () => ({ ...base, ...lstat }),
      openSync: (path, flags) => {
        opened.push(flags);
        return 9;
      },
      fstatSync: () => ({ ...base, ...fstat }),
      readSync: (fd, target, start, length) => {
        const count = Math.min(bytes.length - offset, length);
        bytes.copy(target, start, offset, offset + count);
        offset += count;
        return count;
      },
      closeSync: () => {},
    };
    return { io, opened };
  }

  it('opens read-only, without following a link and without blocking on a pipe', () => {
    const { io, opened } = fakeIo(Buffer.from('/x/.git\n'));
    expect(readBoundedGitMetadata('synthetic', io)).toBe('/x/.git');
    expect(opened).toHaveLength(1);
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fsConstants;
    expect(opened[0] & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)).toBe(0);
    expect(opened[0] & O_NOFOLLOW).toBe(O_NOFOLLOW);
    expect(opened[0] & O_NONBLOCK).toBe(O_NONBLOCK);
  });

  it('refuses a descriptor on another device even when the inode number matches', () => {
    const { io } = fakeIo(Buffer.from('x'), { fstat: { dev: 2 } });
    expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/changed before open/);
  });

  it('refuses a file that grew past the bound between the path check and the open, and says it changed', () => {
    const { io } = fakeIo(Buffer.alloc(GIT_METADATA_MAX_BYTES + 1, 65), {
      lstat: { size: 12 },
      fstat: { size: GIT_METADATA_MAX_BYTES + 1 },
    });
    expect(() => readBoundedGitMetadata('synthetic', io)).toThrow(/changed before open/);
  });

  it('keeps the directory code a plain read would report and gives every other refusal the module code', () => {
    const directory = fakeIo(Buffer.alloc(0), { lstat: { isFile: () => false, isDirectory: () => true } });
    expect(() => readBoundedGitMetadata('synthetic', directory.io)).toThrow(
      expect.objectContaining({ code: 'EISDIR' })
    );
    const pipe = fakeIo(Buffer.alloc(0), { lstat: { isFile: () => false } });
    expect(() => readBoundedGitMetadata('synthetic', pipe.io)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
  });

  it('reports an empty MERGE_HEAD as an operation with no target, not with an empty one', () => {
    const gitDir = scratch();
    writeFileSync(join(gitDir, 'MERGE_HEAD'), '\n');
    expect(readOperations(gitDir)).toEqual([{ operation: 'merge', marker: 'MERGE_HEAD', value: null }]);
  });
});

describe('a roster is judged record by record', () => {
  const refused = (listing) => scanRepository('/synthetic', { gitExec: () => listing });
  const good = (path) => detached(path);

  it('names a bad record in the middle of whole ones', () => {
    for (const bad of [
      record('/MIDDLE', `HEAD ${OID}`, 'branch'),
      record('/MIDDLE', `HEAD ${OID}`, 'detached', 'branch refs/heads/x'),
      record('/MIDDLE', `HEAD ${OID}junk`, 'detached'),
      record('/MIDDLE'),
    ]) {
      const result = refused(good('/first') + bad + good('/last'));
      expect(result, JSON.stringify(bad)).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
      expect(result.detail).toContain('/MIDDLE');
    }
  });

  it('refuses a record that has no path and a bare line', () => {
    const result = refused('worktree\0bare\0\0');
    expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/malformed/) });
  });

  it('accepts the 64 digit object ids of a SHA-256 repository', () => {
    const dir = scratch();
    gitAnswers({ listing: detached(dir, 'b'.repeat(64)) });
    expect(scanRepository(dir).ok).toBe(true);
  });
});

describe('administrative directory files say exactly why they were not read', () => {
  function orphansFor(content, { name = 'one' } = {}) {
    const common = commonDirWith({ [name]: content });
    const main = scratch();
    gitAnswers({ listing: detached(main), common });
    const scanned = scanRepository(main, { unmergedOf: () => [] });
    expect(scanned.ok).toBe(true);
    return scanned.worktrees.filter((worktree) => worktree.gitDir === join(common, 'worktrees', name));
  }

  it('prints this module’s own sentence for text that is not a clean path', () => {
    expect(orphansFor(Buffer.from('/a/\0/b\n'))[0].readError).toBe(
      'its gitdir file could not be read (EINVAL: NUL in Git metadata)'
    );
    expect(orphansFor(Buffer.from([0xc3, 0x28, 0x0a]))[0].readError).toBe(
      'its gitdir file could not be read (EINVAL: invalid UTF-8 in Git metadata)'
    );
    expect(orphansFor(Buffer.alloc(GIT_METADATA_MAX_BYTES + 1, 65))[0].readError).toBe(
      'its gitdir file could not be read (EINVAL: not a bounded regular Git metadata file)'
    );
  });

  it('does not report a directory without a gitdir file, but does report one that vanished after it was seen', () => {
    expect(orphansFor(null)).toEqual([]);
    const common = commonDirWith({ gone: '/not/used\n' });
    const main = scratch();
    gitAnswers({ listing: detached(main), common });
    hooks.openFailure = (path) =>
      path.endsWith('gitdir') ? Object.assign(new Error('vanished'), { code: 'ENOENT' }) : null;
    const found = scanRepository(main, { unmergedOf: () => [] }).worktrees.filter((worktree) =>
      String(worktree.gitDir).endsWith('gone')
    );
    expect(found).toHaveLength(1);
    expect(found[0].readError).toBe('its gitdir file could not be read (ENOENT)');
  });
});

describe('under WSL a Windows or drive-mounted path is named and never opened', () => {
  const FOREIGN = [
    'C:\\FOREIGN-A\\repo',
    'c:/FOREIGN-B/repo',
    '\\\\server\\share\\FOREIGN-C',
    '/mnt/c/FOREIGN-D/repo',
    '/mnt/D/FOREIGN-E/repo',
  ];
  const NATIVE = ['/mnt/wsl/NATIVE-A', '/mnt/cd/NATIVE-B', '/mnt/c2/NATIVE-C', '/home/me/mnt/c/NATIVE-D'];

  it('reports each foreign roster entry as not traversed, with what to use instead, and touches nothing of it', () => {
    hooks.wsl = true;
    const main = scratch();
    gitAnswers({ listing: detached(main) + FOREIGN.map((path) => detached(path)).join('') });
    const scanned = scanRepository(main, { unmergedOf: () => [] });
    expect(scanned.ok).toBe(true);
    for (const path of FOREIGN) {
      const entry = scanned.worktrees.find((worktree) => worktree.path === path);
      expect(entry, path).toBeDefined();
      expect(entry.present).toBe(false);
      expect(entry.operations).toEqual([]);
      expect(entry.readError).toBe(
        'worktree names a foreign WSL path; not traversed (check a Windows checkout with Windows Git and Node, docs/WINDOWS-GOTCHAS.md)'
      );
    }
    expect(touchedMentioning('FOREIGN-')).toEqual([]);
  });

  it('still opens a native path that only looks similar', () => {
    hooks.wsl = true;
    const main = scratch();
    gitAnswers({ listing: detached(main) + NATIVE.map((path) => detached(path)).join('') });
    const scanned = scanRepository(main, { unmergedOf: () => [] });
    for (const path of NATIVE) {
      const entry = scanned.worktrees.find((worktree) => worktree.path === path);
      expect(entry.readError, path).not.toMatch(/foreign WSL path/);
      expect(touchedMentioning(path.split('/').at(-1)).length, path).toBeGreaterThan(0);
    }
  });

  it('treats the same /mnt/<drive> spelling as an ordinary path when the host is not WSL', () => {
    hooks.wsl = false;
    const main = scratch();
    gitAnswers({ listing: detached(main) + detached('/mnt/c/FOREIGN-F/repo') });
    const entry = scanRepository(main, { unmergedOf: () => [] }).worktrees.find(
      (worktree) => worktree.path === '/mnt/c/FOREIGN-F/repo'
    );
    expect(entry.readError).not.toMatch(/foreign WSL path/);
    expect(touchedMentioning('FOREIGN-F').length).toBeGreaterThan(0);
  });

  it('names a foreign bare roster and does not compare it with the working directory', () => {
    hooks.wsl = true;
    const main = scratch();
    gitAnswers({ listing: record('/mnt/c/FOREIGN-G/repo.git', 'bare') });
    const scanned = scanRepository(main);
    expect(scanned.ok).toBe(true);
    expect(scanned.worktrees.find((worktree) => worktree.path === '/mnt/c/FOREIGN-G/repo.git').readError).toMatch(
      /foreign WSL path/
    );
    expect(touchedMentioning('FOREIGN-G')).toEqual([]);
  });

  it('reports a foreign gitdir as not traversed and opens neither it nor its owner', () => {
    hooks.wsl = true;
    for (const content of ['C:\\FOREIGN-H\\wt\\.git\n', '/mnt/c/FOREIGN-I/wt/.git\n']) {
      const common = commonDirWith({ one: content });
      const main = scratch();
      gitAnswers({ listing: detached(main), common });
      const found = scanRepository(main, { unmergedOf: () => [] }).worktrees.filter(
        (worktree) => worktree.gitDir === join(common, 'worktrees', 'one')
      );
      expect(found, content).toHaveLength(1);
      expect(found[0].readError).toBe('its gitdir file names a foreign WSL path; not traversed');
    }
    expect(touchedMentioning('FOREIGN-')).toEqual([]);
  });

  it('does not match a foreign roster entry against an administrative directory and does not look one up', () => {
    hooks.wsl = true;
    const owner = scratch();
    const common = commonDirWith({ one: `${join(owner, '.git')}\n` });
    gitAnswers({ listing: detached('/mnt/c/FOREIGN-J/repo') + detached(owner), common });
    scanRepository(owner, { unmergedOf: () => [] });
    expect(resolveAdminDirFor(common, '/mnt/c/FOREIGN-K/repo')).toBeNull();
    expect(touchedMentioning('FOREIGN-')).toEqual([]);
  });
});
