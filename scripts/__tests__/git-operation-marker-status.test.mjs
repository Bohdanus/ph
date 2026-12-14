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
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_MARKERS, readOperations } from '../lib/git-operation-state.mjs';
import { probeOperationMarkers } from '../lib/git-operation-marker-status.mjs';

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
  const nameOf = (path) => (path.startsWith(`${GIT_DIR}/`) ? path.slice(GIT_DIR.length + 1) : null);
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
      ['readdir EACCES', { readdirError: 'EACCES' }, 'permission', 'EACCES'],
      ['readdir EIO', { readdirError: 'EIO' }, 'io', 'EIO'],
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

  it('reports UNKNOWN, not absent, for a real git dir that does not exist', () => {
    const root = conflictingRepo();
    const result = probeOperationMarkers(join(root, 'no-such-git-dir'));
    expect(result.state).toBe('unknown');
    expect(result.gitDirStatus).toMatchObject({ state: 'unknown', reason: 'missing', code: 'ENOENT' });
  });
});
