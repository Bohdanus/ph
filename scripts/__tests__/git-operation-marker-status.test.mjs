/**
 * `probeOperationMarkers` — the tri-state, read-only Git operation marker probe.
 * ------------------------------------------------------------------------------
 * `readOperations` probes each marker with `existsSync`, which answers `false` for
 * ENOENT, EACCES, EPERM, EIO and everything else alike. A marker that could not be
 * READ therefore reads as "no operation", and a worktree mid-merge looks clean. The
 * probe under test keeps a third answer, UNKNOWN, and these tests pin where each
 * outcome comes from.
 *
 * TWO KINDS OF CASE
 * -----------------
 * 1. Injected `fs`. Permission and I/O failures cannot be produced on demand in a
 *    scratch directory (and EIO cannot be produced at all), so those cases hand the
 *    probe a small fake filesystem that throws exactly the error under test.
 * 2. Disposable real repositories, created ONLY under `os.tmpdir()`, driven by a real
 *    `git` so the marker files are the ones git writes. Each is compared against the
 *    existing `readOperations` for the same git directory: the probe must agree with
 *    it on every state that `existsSync` can see correctly.
 *
 * The probe only reports. Nothing here, and nothing in the module, takes an action on
 * UNKNOWN.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_MARKERS, readOperations } from '../lib/git-operation-state.mjs';
import { probeOperationMarkers, readOperationsForSafety } from '../lib/git-operation-marker-status.mjs';

vi.setConfig({ testTimeout: 30_000 });

const GIT_DIR = '/fake/repo/.git';

/** An error shaped like the ones `node:fs` throws. */
function fsError(code) {
  const error = new Error(`${code}: simulated`);
  error.code = code;
  return error;
}

/**
 * A fake filesystem for one git directory.
 *
 * `markers` maps a marker name to `'file'`, `'dir'`, or an error code string (the
 * stat of that marker throws it). `existsOverride` maps a marker name to the boolean
 * the fake `existsSync` should report instead of the truthful answer, which is how
 * the stat/exists disagreement is produced. `dirError` makes `statSync(gitDir)` or
 * `readdirSync(gitDir)` throw. Every stat of a marker path is recorded in `statted`.
 */
function fakeFs({
  markers = {},
  existsOverride = {},
  statGitDirError = null,
  readdirError = null,
  gitDirIsFile = false,
} = {}) {
  const statted = [];
  // `join` in the probe yields backslashes on Windows; the fake keys on forward slashes, so compare in one form.
  const nameOf = (path) => {
    const normalized = String(path).replaceAll('\\', '/');
    return normalized.startsWith(`${GIT_DIR}/`) ? normalized.slice(GIT_DIR.length + 1) : null;
  };
  const fs = {
    statted,
    statSync(path) {
      const name = nameOf(path);
      if (name === null) {
        if (statGitDirError) throw fsError(statGitDirError);
        return { isDirectory: () => !gitDirIsFile, isFile: () => gitDirIsFile };
      }
      statted.push(name);
      const entry = markers[name];
      if (entry === undefined) throw fsError('ENOENT');
      if (entry !== 'file' && entry !== 'dir') throw fsError(entry);
      return { isDirectory: () => entry === 'dir', isFile: () => entry === 'file' };
    },
    readdirSync(path) {
      if (nameOf(path) !== null) throw fsError('ENOTDIR');
      if (readdirError) throw fsError(readdirError);
      return Object.keys(markers);
    },
    existsSync(path) {
      const name = nameOf(path);
      if (name === null) return !statGitDirError;
      if (name in existsOverride) return existsOverride[name];
      return markers[name] === 'file' || markers[name] === 'dir';
    },
  };
  return fs;
}

const probe = (options, gitDir = GIT_DIR) => probeOperationMarkers(gitDir, { fs: fakeFs(options) });
const names = (result) => result.operations.map((entry) => entry.marker);

describe('probeOperationMarkers with an injected filesystem', () => {
  it('reports absent only when the git dir is readable and every marker is ENOENT', () => {
    const result = probe({});
    expect(result.state).toBe('absent');
    expect(result.gitDirStatus.state).toBe('readable');
    expect(result.operations).toEqual([]);
    expect(result.unknown).toEqual([]);
  });

  it('reports a readable file marker as present, carrying its name, type and operation', () => {
    const result = probe({ markers: { MERGE_HEAD: 'file' } });
    expect(result.state).toBe('present');
    expect(result.operations).toEqual([{ operation: 'merge', marker: 'MERGE_HEAD', type: 'file', state: 'present' }]);
    expect(result.unknown).toEqual([]);
  });

  it('reports a readable directory marker as present with type dir', () => {
    const result = probe({ markers: { 'rebase-merge': 'dir' } });
    expect(result.state).toBe('present');
    expect(result.operations).toEqual([{ operation: 'rebase', marker: 'rebase-merge', type: 'dir', state: 'present' }]);
  });

  it('keeps the first table row when both rebase markers exist, as readOperations does', () => {
    const result = probe({ markers: { 'rebase-apply': 'dir', 'rebase-merge': 'dir' } });
    expect(result.operations).toEqual([{ operation: 'rebase', marker: 'rebase-merge', type: 'dir', state: 'present' }]);
  });

  it.each([
    ['EACCES', 'permission'],
    ['EPERM', 'permission'],
  ])('treats %s on a marker as UNKNOWN (%s), never as absent', (code, reason) => {
    const result = probe({ markers: { MERGE_HEAD: code } });
    expect(result.state).toBe('unknown');
    expect(result.operations).toEqual([]);
    expect(result.unknown).toEqual([
      { operation: 'merge', marker: 'MERGE_HEAD', type: 'file', state: 'unknown', reason, code },
    ]);
  });

  it.each(['EIO', 'ENOTDIR', 'ELOOP', 'EMFILE'])('treats %s on a marker as UNKNOWN with reason io', (code) => {
    const result = probe({ markers: { 'rebase-apply': code } });
    expect(result.state).toBe('unknown');
    expect(result.unknown).toEqual([
      { operation: 'rebase', marker: 'rebase-apply', type: 'dir', state: 'unknown', reason: 'io', code },
    ]);
  });

  it('treats an error with no code as UNKNOWN with a null code', () => {
    const fs = fakeFs();
    const original = fs.statSync;
    fs.statSync = (path) => {
      if (path.endsWith('BISECT_LOG')) throw new Error('mystery');
      return original(path);
    };
    const result = probeOperationMarkers(GIT_DIR, { fs });
    expect(result.state).toBe('unknown');
    expect(result.unknown).toEqual([
      { operation: 'bisect', marker: 'BISECT_LOG', type: 'file', state: 'unknown', reason: 'io', code: null },
    ]);
  });

  it('keeps probing after one unknown marker and reports present ones alongside it', () => {
    const result = probe({ markers: { MERGE_HEAD: 'EACCES', BISECT_LOG: 'file', CHERRY_PICK_HEAD: 'EIO' } });
    expect(result.state).toBe('present');
    expect(names(result)).toEqual(['BISECT_LOG']);
    expect(result.unknown.map((entry) => entry.marker)).toEqual(['MERGE_HEAD', 'CHERRY_PICK_HEAD']);
  });

  it('lets a sibling row prove an operation present when the first row was only unknown', () => {
    const result = probe({ markers: { 'rebase-merge': 'EACCES', 'rebase-apply': 'dir' } });
    expect(result.state).toBe('present');
    expect(result.operations).toEqual([{ operation: 'rebase', marker: 'rebase-apply', type: 'dir', state: 'present' }]);
    expect(result.unknown.map((entry) => entry.marker)).toEqual(['rebase-merge']);
  });

  it('reports UNKNOWN for stat saying ENOENT while existsSync says the marker exists', () => {
    const result = probe({ existsOverride: { MERGE_HEAD: true } });
    expect(result.state).toBe('unknown');
    expect(result.unknown).toEqual([
      { operation: 'merge', marker: 'MERGE_HEAD', type: 'file', state: 'unknown', reason: 'inconsistent', code: null },
    ]);
  });

  it('reports UNKNOWN for stat succeeding while existsSync says the marker is missing', () => {
    const result = probe({ markers: { SQUASH_MSG: 'file' }, existsOverride: { SQUASH_MSG: false } });
    expect(result.state).toBe('unknown');
    expect(result.operations).toEqual([]);
    expect(result.unknown).toEqual([
      { operation: 'squash', marker: 'SQUASH_MSG', type: 'file', state: 'unknown', reason: 'inconsistent', code: null },
    ]);
  });

  describe('when the git dir itself is not confirmed readable', () => {
    it.each([
      ['stat EACCES', { statGitDirError: 'EACCES' }, 'permission', 'EACCES'],
      ['stat EPERM', { statGitDirError: 'EPERM' }, 'permission', 'EPERM'],
      ['stat ENOENT', { statGitDirError: 'ENOENT' }, 'missing', 'ENOENT'],
      ['stat EIO', { statGitDirError: 'EIO' }, 'io', 'EIO'],
      ['not a directory', { gitDirIsFile: true }, 'not-a-directory', null],
    ])('%s makes every answer UNKNOWN, including ENOENT markers', (_label, options, reason, code) => {
      const fs = fakeFs(options);
      const result = probeOperationMarkers(GIT_DIR, { fs });
      expect(result.state).toBe('unknown');
      expect(result.gitDirStatus).toEqual({ state: 'unknown', reason, code });
      expect(result.operations).toEqual([]);
      expect(fs.statted).toEqual([]);
    });

    it('reports UNKNOWN for a missing gitDir argument instead of the legacy empty list', () => {
      for (const gitDir of [undefined, null, '']) {
        const result = probeOperationMarkers(gitDir, { fs: fakeFs() });
        expect(result.state).toBe('unknown');
        expect(result.gitDirStatus).toEqual({ state: 'unknown', reason: 'not-provided', code: null });
      }
    });
  });

  describe('when the git dir is a directory that cannot be listed (mode 0111 / 0311)', () => {
    it.each([
      ['EACCES', 'permission'],
      ['EPERM', 'permission'],
      ['EIO', 'io'],
    ])('keeps a present marker present when readdir fails with %s', (code, reason) => {
      const result = probe({ readdirError: code, markers: { MERGE_HEAD: 'file' } });
      expect(result.gitDirStatus).toEqual({ state: 'unknown', reason, code });
      expect(result.operations).toEqual([{ operation: 'merge', marker: 'MERGE_HEAD', type: 'file', state: 'present' }]);
      expect(result.state).toBe('present');
    });

    it('reports an ENOENT marker as UNKNOWN (git-dir-unreadable), never absent', () => {
      const result = probe({ readdirError: 'EACCES', markers: { MERGE_HEAD: 'file' } });
      const bisect = result.unknown.find((entry) => entry.marker === 'BISECT_LOG');
      expect(bisect).toEqual({
        operation: 'bisect',
        marker: 'BISECT_LOG',
        type: 'file',
        state: 'unknown',
        reason: 'git-dir-unreadable',
        code: 'ENOENT',
      });
      expect(result.unknown.map((entry) => entry.marker)).not.toContain('MERGE_HEAD');
    });

    it('is UNKNOWN, not absent, when nothing is present and the listing failed', () => {
      const result = probe({ readdirError: 'EACCES' });
      expect(result.state).toBe('unknown');
      expect(result.operations).toEqual([]);
      expect(result.unknown.length).toBe(OPERATION_MARKERS.length + 1); // every row plus AUTO_MERGE
      expect(result.unknown.every((entry) => entry.reason === 'git-dir-unreadable')).toBe(true);
    });

    it('still reports a marker whose own stat fails as unknown with that error', () => {
      const result = probe({ readdirError: 'EACCES', markers: { MERGE_HEAD: 'EIO' } });
      expect(result.unknown.find((entry) => entry.marker === 'MERGE_HEAD')).toMatchObject({
        reason: 'io',
        code: 'EIO',
      });
    });

    it('probes AUTO_MERGE as present in a listing gap when no primary marker is present', () => {
      const result = probe({ readdirError: 'EACCES', markers: { AUTO_MERGE: 'file' } });
      expect(names(result)).toEqual(['AUTO_MERGE']);
      expect(result.state).toBe('present');
    });
  });

  describe('malformed filesystems and marker tables never throw out of a probe', () => {
    const unknownReasons = (result) => result.unknown.map((entry) => entry.reason);

    it('turns a missing existsSync into unknown, not a throw', () => {
      const fs = { ...fakeFs({ markers: { MERGE_HEAD: 'file' } }), existsSync: undefined };
      const result = probeOperationMarkers(GIT_DIR, { fs });
      expect(result.state).toBe('unknown');
      expect(result.operations).toEqual([]);
      expect(new Set(unknownReasons(result))).toEqual(new Set(['io']));
    });

    it('turns a throwing existsSync into unknown with its error code', () => {
      const fs = fakeFs({ markers: { MERGE_HEAD: 'file' } });
      fs.existsSync = () => {
        throw fsError('EIO');
      };
      const result = probeOperationMarkers(GIT_DIR, { fs });
      expect(result.state).toBe('unknown');
      expect(result.unknown[0]).toMatchObject({ marker: 'MERGE_HEAD', reason: 'io', code: 'EIO' });
    });

    it('turns a thrown error whose code getter throws into unknown (io, no code) instead of escaping', () => {
      const hostile = () =>
        Object.defineProperty(new Error('hostile'), 'code', {
          get() {
            throw new Error('code getter');
          },
        });
      const fs = fakeFs({ markers: { MERGE_HEAD: 'file' } });
      const stat = fs.statSync;
      fs.statSync = (path) => {
        if (String(path).replaceAll('\\', '/').endsWith('/MERGE_HEAD')) throw hostile();
        return stat(path);
      };
      const result = probeOperationMarkers(GIT_DIR, { fs });
      expect(result.operations).toEqual([]);
      expect(result.unknown[0]).toMatchObject({ marker: 'MERGE_HEAD', reason: 'io', code: null });
      const gitDirFs = {
        ...fakeFs(),
        statSync: () => {
          throw hostile();
        },
      };
      expect(probeOperationMarkers(GIT_DIR, { fs: gitDirFs }).gitDirStatus).toEqual({
        state: 'unknown',
        reason: 'io',
        code: null,
      });
    });

    it('turns a git dir stat whose isDirectory property getter throws into unknown (io)', () => {
      const stat = {};
      Object.defineProperty(stat, 'isDirectory', {
        get() {
          throw fsError('EIO');
        },
      });
      const probed = probeOperationMarkers(GIT_DIR, { fs: { ...fakeFs(), statSync: () => stat } });
      expect(probed.gitDirStatus).toEqual({ state: 'unknown', reason: 'io', code: 'EIO' });
    });

    it('turns a statSync that returns undefined for a marker into unknown (inconsistent)', () => {
      const fs = fakeFs({ markers: { MERGE_HEAD: 'file' } });
      const stat = fs.statSync;
      fs.statSync = (path) => (String(path).replaceAll('\\', '/').endsWith('/MERGE_HEAD') ? undefined : stat(path));
      const result = probeOperationMarkers(GIT_DIR, { fs });
      expect(result.operations).toEqual([]);
      expect(result.unknown[0]).toMatchObject({ marker: 'MERGE_HEAD', reason: 'inconsistent' });
    });

    it.each([
      ['undefined', () => undefined],
      ['null', () => null],
      ['an object without isDirectory', () => ({})],
      ['a string', () => 'directory'],
    ])('turns a git dir statSync returning %s into unknown (inconsistent)', (_label, result) => {
      const fs = { ...fakeFs(), statSync: result };
      const probed = probeOperationMarkers(GIT_DIR, { fs });
      expect(probed.state).toBe('unknown');
      expect(probed.gitDirStatus).toEqual({ state: 'unknown', reason: 'inconsistent', code: null });
      expect(probed.operations).toEqual([]);
    });

    it('turns a throwing isDirectory into unknown (io)', () => {
      const fs = {
        ...fakeFs(),
        statSync: () => ({
          isDirectory: () => {
            throw fsError('EIO');
          },
        }),
      };
      const probed = probeOperationMarkers(GIT_DIR, { fs });
      expect(probed.gitDirStatus).toEqual({ state: 'unknown', reason: 'io', code: 'EIO' });
    });

    it.each([
      ['a non-object fs', 'not-an-fs'],
      ['a null fs', null],
    ])('falls back to the real filesystem for %s', (_label, fs) => {
      const result = probeOperationMarkers('/definitely/not/a/real/git/dir', { fs });
      expect(result.gitDirStatus).toMatchObject({ state: 'unknown', reason: 'missing', code: 'ENOENT' });
    });

    it('accepts null options as no options', () => {
      expect(probeOperationMarkers('/definitely/not/a/real/git/dir', null).state).toBe('unknown');
    });

    it.each([
      ['null', null],
      ['a string', 'MERGE_HEAD'],
      ['an object', { file: 'MERGE_HEAD' }],
      ['a number', 7],
    ])('throws a TypeError for a markers option that is %s', (_label, markers) => {
      expect(() => probeOperationMarkers(GIT_DIR, { fs: fakeFs(), markers })).toThrow(TypeError);
    });

    it.each([
      ['null', null],
      ['a string', 'MERGE_HEAD'],
      ['a row with neither file nor dir', { operation: 'merge' }],
      ['a row with both file and dir', { operation: 'merge', file: 'MERGE_HEAD', dir: 'x' }],
      ['a row with a non-string name', { operation: 'merge', file: 7 }],
      ['a row with an empty name', { operation: 'merge', file: '' }],
    ])('reports %s in the markers table as an unknown row and keeps going', (_label, row) => {
      const markers = [row, { operation: 'bisect', file: 'BISECT_LOG' }];
      const result = probeOperationMarkers(GIT_DIR, { fs: fakeFs({ markers: { BISECT_LOG: 'file' } }), markers });
      expect(result.state).toBe('present');
      expect(names(result)).toEqual(['BISECT_LOG']);
      expect(result.unknown).toEqual([
        {
          operation: typeof row?.operation === 'string' ? row.operation : null,
          marker: null,
          type: null,
          state: 'unknown',
          reason: 'inconsistent',
          code: null,
        },
      ]);
    });

    it('reports a lone malformed row as UNKNOWN overall, never absent', () => {
      const result = probeOperationMarkers(GIT_DIR, { fs: fakeFs(), markers: [{ operation: 'merge' }] });
      expect(result.state).toBe('unknown');
    });
  });

  describe('ordering', () => {
    it('sorts present operations by name exactly as readOperations does', () => {
      const result = probe({
        markers: {
          SQUASH_MSG: 'file',
          'rebase-merge': 'dir',
          MERGE_HEAD: 'file',
          BISECT_LOG: 'file',
          REVERT_HEAD: 'file',
        },
      });
      expect(result.operations.map((entry) => entry.operation)).toEqual([
        'bisect',
        'merge',
        'rebase',
        'revert',
        'squash',
      ]);
    });

    it('lists unknown markers in marker-table order', () => {
      const result = probe({ markers: { BISECT_LOG: 'EIO', MERGE_HEAD: 'EACCES', 'rebase-merge': 'EACCES' } });
      expect(result.unknown.map((entry) => entry.marker)).toEqual(['MERGE_HEAD', 'rebase-merge', 'BISECT_LOG']);
    });

    it('is the same order as the marker table that readOperations walks', () => {
      const everything = Object.fromEntries(OPERATION_MARKERS.map((m) => [m.file ?? m.dir, m.file ? 'file' : 'dir']));
      const result = probe({ markers: everything });
      const expected = [...new Set(OPERATION_MARKERS.map((m) => m.operation))].sort((a, b) => a.localeCompare(b));
      expect(result.operations.map((entry) => entry.operation)).toEqual(expected);
    });
  });

  describe('AUTO_MERGE fallback', () => {
    it('reports AUTO_MERGE alone as present with a null operation', () => {
      const result = probe({ markers: { AUTO_MERGE: 'file' } });
      expect(result.state).toBe('present');
      expect(result.operations).toEqual([{ operation: null, marker: 'AUTO_MERGE', type: 'file', state: 'present' }]);
    });

    it('is not probed when a primary marker is present, as in readOperations', () => {
      const fs = fakeFs({ markers: { MERGE_HEAD: 'file', AUTO_MERGE: 'file' } });
      const result = probeOperationMarkers(GIT_DIR, { fs });
      expect(names(result)).toEqual(['MERGE_HEAD']);
      expect(fs.statted).not.toContain('AUTO_MERGE');
    });

    it('is still probed when a primary marker is only UNKNOWN', () => {
      const result = probe({ markers: { MERGE_HEAD: 'EACCES', AUTO_MERGE: 'file' } });
      expect(names(result)).toEqual(['AUTO_MERGE']);
      expect(result.unknown.map((entry) => entry.marker)).toEqual(['MERGE_HEAD']);
    });

    it('reports an unreadable AUTO_MERGE as UNKNOWN with a null operation', () => {
      const result = probe({ markers: { AUTO_MERGE: 'EACCES' } });
      expect(result.state).toBe('unknown');
      expect(result.unknown).toEqual([
        { operation: null, marker: 'AUTO_MERGE', type: 'file', state: 'unknown', reason: 'permission', code: 'EACCES' },
      ]);
    });
  });
});

describe('probeOperationMarkers against real disposable git repositories', () => {
  const roots = [];
  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true });
  });

  /** Git with no ambient config, hooks, editor or inherited repository variables. */
  function git(cwd, args, { allowFailure = false } = {}) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_EDITOR: 'true',
      GIT_TERMINAL_PROMPT: '0',
    });
    const full = [
      '-c',
      'user.name=Marker Test',
      '-c',
      'user.email=marker@test.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ];
    try {
      return execFileSync('git', full, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      if (allowFailure) return '';
      throw error;
    }
  }

  /** A repo under os.tmpdir() whose `main` and `side` both rewrite one line of `f`. */
  function conflictingRepo() {
    const root = mkdtempSync(join(tmpdir(), 'marker-status-'));
    roots.push(root);
    git(root, ['init', '-q', '-b', 'main']);
    writeFileSync(join(root, 'f'), 'base\n');
    git(root, ['add', 'f']);
    git(root, ['commit', '-q', '-m', 'base']);
    git(root, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(root, 'f'), 'side\n');
    git(root, ['commit', '-q', '-am', 'side']);
    git(root, ['checkout', '-q', 'main']);
    writeFileSync(join(root, 'f'), 'main\n');
    git(root, ['commit', '-q', '-am', 'main']);
    return root;
  }

  const gitDirOf = (root) => join(root, '.git');
  const legacy = (gitDir) => readOperations(gitDir).map(({ operation, marker }) => ({ operation, marker }));
  const strip = (result) => result.operations.map(({ operation, marker }) => ({ operation, marker }));

  function expectParity(root, expectedMarkers) {
    const gitDir = gitDirOf(root);
    const result = probeOperationMarkers(gitDir);
    expect(result.gitDirStatus.state).toBe('readable');
    expect(result.unknown).toEqual([]);
    expect(strip(result)).toEqual(legacy(gitDir));
    expect(names(result)).toEqual(expectedMarkers);
    expect(result.state).toBe(expectedMarkers.length === 0 ? 'absent' : 'present');
    return result;
  }

  it('matches readOperations on a clean repository', () => {
    expectParity(conflictingRepo(), []);
  });

  it('matches readOperations during a conflicting merge (MERGE_HEAD, and AUTO_MERGE is suppressed)', () => {
    const root = conflictingRepo();
    git(root, ['merge', 'side'], { allowFailure: true });
    const result = expectParity(root, ['MERGE_HEAD']);
    expect(result.operations[0]).toMatchObject({ operation: 'merge', type: 'file' });
  });

  it('matches readOperations during a conflicting rebase (rebase-merge)', () => {
    const root = conflictingRepo();
    git(root, ['checkout', '-q', 'side']);
    git(root, ['rebase', 'main'], { allowFailure: true });
    const result = expectParity(root, ['rebase-merge']);
    expect(result.operations[0]).toMatchObject({ operation: 'rebase', type: 'dir' });
  });

  it('matches readOperations during a conflicting apply-backend rebase (rebase-apply)', () => {
    const root = conflictingRepo();
    git(root, ['checkout', '-q', 'side']);
    git(root, ['rebase', '--apply', 'main'], { allowFailure: true });
    expectParity(root, ['rebase-apply']);
  });

  it('matches readOperations for a lone AUTO_MERGE left behind after MERGE_HEAD is gone', () => {
    const root = conflictingRepo();
    git(root, ['merge', 'side'], { allowFailure: true });
    unlinkSync(join(gitDirOf(root), 'MERGE_HEAD'));
    const result = expectParity(root, ['AUTO_MERGE']);
    expect(result.operations[0]).toEqual({ operation: null, marker: 'AUTO_MERGE', type: 'file', state: 'present' });
  });

  /**
   * Permission controls need a user who can actually be denied. Root bypasses mode bits
   * and win32 has no POSIX modes, so those runs return early at RUNTIME instead of
   * using `skipIf(win32)`: the early return is the explicit self-skip.
   */
  const canBeDenied = () => process.platform !== 'win32' && process.getuid?.() !== 0;

  /** Run `fn` with the git directory at `mode`, and ALWAYS put it back before cleanup. */
  function withGitDirMode(gitDir, mode, fn) {
    chmodSync(gitDir, mode);
    try {
      return fn();
    } finally {
      chmodSync(gitDir, 0o700);
    }
  }

  it('chmod 400 on the git dir of a merge in progress makes every marker UNKNOWN (permission)', () => {
    if (!canBeDenied()) return; // self-skip: root or win32 cannot be denied by mode bits
    const root = conflictingRepo();
    git(root, ['merge', 'side'], { allowFailure: true });
    const gitDir = gitDirOf(root);
    withGitDirMode(gitDir, 0o400, () => {
      const result = probeOperationMarkers(gitDir);
      expect(result.gitDirStatus.state).toBe('readable'); // listing needs only read
      expect(result.operations).toEqual([]);
      expect(result.state).toBe('unknown');
      expect(result.unknown.length).toBe(OPERATION_MARKERS.length + 1);
      expect(result.unknown.every((entry) => entry.reason === 'permission' && entry.code === 'EACCES')).toBe(true);
      // The bug being fixed: the legacy probe calls this directory clean.
      expect(readOperations(gitDir)).toEqual([]);
      expect(() => readOperationsForSafety(gitDir)).toThrow(/unreadable: permission/);
    });
  });

  it('chmod 100 on the git dir of a merge in progress still reports MERGE_HEAD present', () => {
    if (!canBeDenied()) return; // self-skip: root or win32 cannot be denied by mode bits
    const root = conflictingRepo();
    git(root, ['merge', 'side'], { allowFailure: true });
    const gitDir = gitDirOf(root);
    withGitDirMode(gitDir, 0o100, () => {
      const result = probeOperationMarkers(gitDir);
      expect(result.gitDirStatus).toEqual({ state: 'unknown', reason: 'permission', code: 'EACCES' });
      expect(strip(result)).toEqual(legacy(gitDir));
      expect(names(result)).toEqual(['MERGE_HEAD']);
      expect(result.state).toBe('present');
      expect(result.unknown.every((entry) => entry.reason === 'git-dir-unreadable')).toBe(true);
    });
  });

  it('refuses unknown or changed marker state before destructive use', () => {
    const unknown = probeOperationMarkers(GIT_DIR, { fs: fakeFs({ markers: { MERGE_HEAD: 'EACCES' } }) });
    expect(() => readOperationsForSafety(GIT_DIR, { probe: () => unknown, read: () => [] })).toThrow(/unreadable/);

    const present = probeOperationMarkers(GIT_DIR, { fs: fakeFs({ markers: { MERGE_HEAD: 'file' } }) });
    expect(() => readOperationsForSafety(GIT_DIR, { probe: () => present, read: () => [] })).toThrow(/changed/);
    const operations = [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'abc' }];
    expect(readOperationsForSafety(GIT_DIR, { probe: () => present, read: () => operations })).toEqual(operations);
  });

  it('reports UNKNOWN, not absent, for a real git dir that does not exist', () => {
    const root = conflictingRepo();
    const result = probeOperationMarkers(join(root, 'no-such-git-dir'));
    expect(result.state).toBe('unknown');
    expect(result.gitDirStatus).toMatchObject({ state: 'unknown', reason: 'missing', code: 'ENOENT' });
  });
});
