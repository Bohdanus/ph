import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  statfsSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ACTIVE_WINDOW_MS,
  PRESERVE_REASONS,
  buildFleetReport,
  canonicalPath,
  classifyWorktree,
  inferFleetRoot,
  isSameOrInside,
  parseIgnoredTopLevel,
  parseIndexFlags,
  parseLsofCwd,
  parsePorcelainStatus,
  readVolume,
  summarizeFleet,
} from '../lib/fleet-capacity.mjs';
import { formatReport, parseArgs } from '../fleet-capacity-report.mjs';

// Each fleet report below runs real Git over about sixteen throwaway worktrees (about two seconds when the machine is
// quiet), and the suite spawns Git, so its budget is declared rather than left on the five-second default.
vi.setConfig({ testTimeout: 30_000 });

/** Facts for a worktree that is provably safe to dispose; each test perturbs one. */
function clearFacts(overrides = {}) {
  return {
    primary: false,
    foreign: false,
    dangling: false,
    detached: false,
    locked: false,
    operations: 'absent',
    status: { staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0, unmerged: 0 },
    hiddenFlags: 0,
    ignoredUnrecognised: [],
    publicContained: true,
    privateContained: true,
    process: 'clear',
    idleMs: ACTIVE_WINDOW_MS + 1,
    ...overrides,
  };
}

describe('classifyWorktree', () => {
  it('calls a fully proven worktree disposable', () => {
    expect(classifyWorktree(clearFacts())).toEqual({ class: 'disposable', reasons: [] });
  });

  const single = [
    [{ primary: true }, 'main-checkout'],
    [{ foreign: true }, 'foreign-root'],
    [{ dangling: true }, 'dangling-gitdir'],
    [{ detached: true }, 'detached-head'],
    [{ locked: true }, 'locked'],
    [{ operations: 'present' }, 'operation-in-progress'],
    [{ operations: 'unknown' }, 'operation-unknown'],
    [{ status: { staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0, unmerged: 1 } }, 'unmerged-paths'],
    [{ status: { staged: 2, stagedOnly: 2, unstaged: 0, untracked: 0, unmerged: 0 } }, 'staged-changes'],
    [{ status: { staged: 0, stagedOnly: 0, unstaged: 1, untracked: 0, unmerged: 0 } }, 'unstaged-changes'],
    [{ status: { staged: 0, stagedOnly: 0, unstaged: 0, untracked: 1, unmerged: 0 } }, 'untracked-files'],
    [{ status: null }, 'status-unreadable'],
    [{ hiddenFlags: 1 }, 'hidden-index-flags'],
    [{ hiddenFlags: null }, 'status-unreadable'],
    [{ ignoredUnrecognised: ['.env'] }, 'ignored-unrecognised'],
    [{ ignoredUnrecognised: null }, 'status-unreadable'],
    [{ status: {} }, 'status-unreadable'],
    [{ status: { staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0 } }, 'status-unreadable'],
    [{ status: { staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0, unmerged: '0' } }, 'status-unreadable'],
    [{ publicContained: false, privateContained: false }, 'not-in-public-main'],
    [{ publicContained: false, privateContained: null }, 'not-in-public-main'],
    [{ publicContained: false, privateContained: true }, 'landed-local-main-only'],
    [{ publicContained: null }, 'public-containment-unknown'],
    [{ process: 'active' }, 'active-process'],
    [{ process: 'unknown' }, 'process-unknown'],
    [{ idleMs: ACTIVE_WINDOW_MS - 1 }, 'recent-activity'],
    [{ idleMs: null }, 'activity-unknown'],
    [{ idleMs: Number.NaN }, 'activity-unknown'],
  ];
  it.each(single)('preserves on %j with %s', (overrides, reason) => {
    const result = classifyWorktree(clearFacts(overrides));
    expect(result.class).toBe('preserve');
    expect(result.reasons).toEqual([reason]);
  });

  it('reports only the main checkout for the main checkout, whatever else is true of it', () => {
    expect(classifyWorktree({ primary: true, status: null })).toEqual({
      class: 'preserve',
      reasons: ['main-checkout'],
    });
  });

  it('treats every unestablished fact as a reason, never as safe', () => {
    const result = classifyWorktree({});
    expect(result.class).toBe('preserve');
    for (const reason of [
      'foreign-root',
      'dangling-gitdir',
      'detached-head',
      'locked',
      'operation-unknown',
      'status-unreadable',
      'public-containment-unknown',
      'process-unknown',
      'activity-unknown',
    ]) {
      expect(result.reasons).toContain(reason);
    }
    expect(classifyWorktree(undefined).class).toBe('preserve');
    expect(classifyWorktree(null).class).toBe('preserve');
  });

  it('accepts a worktree that is idle for exactly the window', () => {
    expect(classifyWorktree(clearFacts({ idleMs: ACTIVE_WINDOW_MS })).class).toBe('disposable');
  });

  it('lists each reason once and only from the published set', () => {
    const result = classifyWorktree({});
    expect(new Set(result.reasons).size).toBe(result.reasons.length);
    for (const reason of result.reasons) expect(PRESERVE_REASONS).toContain(reason);
  });
});

describe('parsers', () => {
  it('counts porcelain entries, including a rename that carries its source path', () => {
    const text = [
      'M  staged.txt',
      ' M unstaged.txt',
      'MM both.txt',
      '?? new.txt',
      '!! ignored.log',
      'R  new-name.txt',
      'old-name.txt',
      'UU conflict.txt',
      '',
    ].join('\0');
    expect(parsePorcelainStatus(text)).toEqual({ staged: 3, stagedOnly: 2, unstaged: 2, untracked: 1, unmerged: 1 });
  });

  it('refuses a malformed porcelain stream instead of reading it as clean', () => {
    expect(parsePorcelainStatus('M')).toBeNull();
    expect(parsePorcelainStatus('MMx.txt\0')).toBeNull();
    expect(parsePorcelainStatus(undefined)).toBeNull();
    expect(parsePorcelainStatus('')).toEqual({ staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0, unmerged: 0 });
  });

  it('counts assume-unchanged and skip-worktree index entries as hidden', () => {
    expect(parseIndexFlags(['H a.txt', 'S b.txt', 'h c.txt', 'H d.txt', ''].join('\0'))).toBe(2);
    expect(parseIndexFlags('')).toBe(0);
    expect(parseIndexFlags('Hx.txt\0')).toBeNull();
    expect(parseIndexFlags(null)).toBeNull();
  });

  it('reduces ignored paths to their top-level names', () => {
    expect(parseIgnoredTopLevel(['node_modules/', 'src/cache/', '.env', ''].join('\0'))).toEqual([
      '.env',
      'node_modules',
      'src',
    ]);
    expect(parseIgnoredTopLevel(undefined)).toBeNull();
  });

  it('reads only working directories from lsof output', () => {
    const text = 'p1\nfcwd\nn/work/a\nftxt\nn/usr/bin/node\np2\nfcwd\nn/work/b\n';
    expect(parseLsofCwd(text)).toEqual(['/work/a', '/work/b']);
    expect(parseLsofCwd(undefined)).toBeNull();
  });

  it('picks the busiest parent directory as the fleet root', () => {
    expect(inferFleetRoot(['/f/a', '/f/b', '/elsewhere/c'])).toBe('/f');
    expect(inferFleetRoot([])).toBeNull();
  });
});

describe('path comparison', () => {
  const expandShortName = (p) => p.replace('RUNNER~1', 'runneradmin');

  it('gives a Git path and a short-name path on Windows the same spelling', () => {
    const options = { realpath: expandShortName, pathApi: win32 };
    const fromGit = canonicalPath('C:/Users/runneradmin/fleet/a', options);
    expect(fromGit).toBe('C:\\Users\\runneradmin\\fleet\\a');
    expect(canonicalPath('C:\\Users\\RUNNER~1\\fleet\\a', options)).toBe(fromGit);
  });

  it('reports a path it cannot resolve instead of guessing its spelling', () => {
    const realpath = () => {
      throw new Error('ENOENT');
    };
    expect(canonicalPath('/gone', { realpath, pathApi: posix })).toBeNull();
  });

  it.each([
    [posix, '/f/a', '/f/a-sibling', '/f/a/sub'],
    [win32, 'C:\\f\\a', 'C:\\f\\a-sibling', 'C:\\f\\a\\sub'],
  ])('does not accept a name prefix as containment (%#)', (pathApi, root, sibling, child) => {
    expect(isSameOrInside(root, root, pathApi)).toBe(true);
    expect(isSameOrInside(child, root, pathApi)).toBe(true);
    expect(isSameOrInside(sibling, root, pathApi)).toBe(false);
  });
});

describe('volume and summary', () => {
  it('derives bytes and inodes from statfs and records a failure instead of throwing', () => {
    const volume = readVolume('/x', () => ({ bsize: 4096, blocks: 1000, bavail: 10, files: 500, ffree: 7 }));
    expect(volume).toEqual({ path: '/x', totalBytes: 4096000, freeBytes: 40960, files: 500, filesFree: 7 });
    expect(
      readVolume('/x', () => {
        throw new Error('boom\nstack');
      })
    ).toEqual({ path: '/x', error: 'boom' });
  });

  it('reads a volume that reports no inodes at all as unavailable, not as exhausted', () => {
    const volume = readVolume('/x', () => ({ bsize: 4096, blocks: 1000, bavail: 10, files: 0, ffree: 0 }));
    expect(volume).toEqual({ path: '/x', totalBytes: 4096000, freeBytes: 40960, files: null, filesFree: null });
    const summary = { ...summarizeFleet([], { volume }), registered: 0, inspected: 0 };
    expect(formatReport({ summary, records: [] })).toMatch(/inode counts unavailable/);
  });

  it('aggregates classes, reasons and scratch producers', () => {
    const records = [
      {
        class: 'disposable',
        reasons: [],
        scratch: { measured: true, bytes: 300, byName: { node_modules: 200, dist: 100 }, linked: [] },
      },
      {
        class: 'preserve',
        reasons: ['untracked-files', 'locked'],
        scratch: { measured: true, bytes: 50, byName: { node_modules: 50 }, linked: [] },
      },
      { class: 'preserve', reasons: ['locked'], scratch: { measured: false, bytes: 0, byName: {}, linked: [] } },
      { class: 'preserve', reasons: ['dangling-gitdir'], scratch: null },
    ];
    const summary = summarizeFleet(records, { generatedAt: 'now' });
    expect(summary.byClass).toEqual({ disposable: { count: 1, bytes: 300 }, preserve: { count: 3, bytes: 50 } });
    expect(summary.reasonCounts).toEqual({ 'untracked-files': 1, locked: 2, 'dangling-gitdir': 1 });
    expect(summary.unmeasured).toBe(2);
    expect(summary.topProducers).toEqual([
      { name: 'node_modules', worktrees: 2, bytes: 250 },
      { name: 'dist', worktrees: 1, bytes: 100 },
    ]);
    expect(summary.uncertainty.join(' ')).toMatch(/upper bound/);
    expect(summary.uncertainty.join(' ')).toMatch(/removes nothing/);
  });
});

describe('command line', () => {
  it('parses options and rejects bad ones', () => {
    expect(
      parseArgs(['--json', '--budget-ms=500', '--concurrency', '2', '--limit', '9', '--root', '/r'])
    ).toMatchObject({
      json: true,
      budgetMs: 500,
      concurrency: 2,
      limit: 9,
      roots: ['/r'],
    });
    expect(() => parseArgs(['--budget-ms', '0'])).toThrow(/at least 1/);
    expect(() => parseArgs(['--limit', 'x'])).toThrow(/integer/);
    expect(() => parseArgs(['--root'])).toThrow(/directory/);
    expect(() => parseArgs(['--delete'])).toThrow(/unknown argument/);
  });
});

describe('fleet fixture', () => {
  let base;
  let fleet;
  let main;
  const heads = {};
  let report;
  let byName;
  let reportAfter;

  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const put = (path, text = 'x\n') => writeFileSync(path, text);
  const addWorktree = (name, ...extra) => {
    const dir = join(fleet, name);
    if (extra[0] === '--detach') git(main, 'worktree', 'add', '--detach', dir, extra[1]);
    else git(main, 'worktree', 'add', '-b', `b-${name}`, dir, extra[0] ?? 'refs/remotes/origin/main');
    return dir;
  };

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'fleet-capacity-'));
    fleet = join(base, 'fleet');
    main = join(base, 'main');
    mkdirSync(fleet);
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.email', 'fleet@example.invalid');
    git(main, 'config', 'user.name', 'fleet');
    git(main, 'config', 'commit.gpgsign', 'false');
    put(join(main, 'README.md'), 'readme\n');
    put(join(main, '.gitignore'), 'node_modules\nsecret.env\ntmp\ndist\n');
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'one');
    git(main, 'update-ref', 'refs/remotes/origin/main', 'HEAD');

    addWorktree('clean-published');
    const dirty = addWorktree('dirty');
    put(join(dirty, 'README.md'), 'changed\n');
    const stagedOnly = addWorktree('staged-only');
    put(join(stagedOnly, 'README.md'), 'staged\n');
    git(stagedOnly, 'add', 'README.md');
    put(join(addWorktree('untracked'), 'new.txt'));
    const localCommit = addWorktree('local-commit');
    put(join(localCommit, 'extra.txt'));
    git(localCommit, 'add', 'extra.txt');
    git(localCommit, 'commit', '-q', '-m', 'only here');
    const merging = addWorktree('merging');
    put(join(git(merging, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'), `${git(merging, 'rev-parse', 'HEAD')}\n`);
    const hidden = addWorktree('hidden');
    git(hidden, 'update-index', '--skip-worktree', 'README.md');
    put(join(hidden, 'README.md'), 'hidden change\n');
    put(join(addWorktree('ignored-unknown'), 'secret.env'), 'TOKEN=redacted\n');
    const ignoredTmp = addWorktree('ignored-tmp');
    mkdirSync(join(ignoredTmp, 'tmp'));
    put(join(ignoredTmp, 'tmp', 'keys.pem'), 'not a real key\n');
    put(join(addWorktree('ignored-dist-file'), 'dist'), 'a file, not a build directory\n');
    const scratch = addWorktree('scratch');
    mkdirSync(join(scratch, 'node_modules'));
    put(join(scratch, 'node_modules', 'blob.bin'), 'z'.repeat(200 * 1024));
    const linked = addWorktree('linked');
    symlinkSync(join(scratch, 'node_modules'), join(linked, 'node_modules'));
    const active = addWorktree('active');
    mkdirSync(join(active, 'sub'));
    addWorktree('locked');
    git(main, 'worktree', 'lock', join(fleet, 'locked'));
    addWorktree('detached', '--detach', 'refs/remotes/origin/main');
    const gone = addWorktree('gone');
    rmSync(gone, { recursive: true, force: true });

    put(join(main, 'two.txt'));
    git(main, 'add', 'two.txt');
    git(main, 'commit', '-q', '-m', 'two (local main only)');
    addWorktree('local-main-only', 'refs/heads/main');

    const foreignDir = join(base, 'foreign');
    git(main, 'worktree', 'add', '-b', 'b-foreign', foreignDir, 'refs/remotes/origin/main');

    const later = () => Date.now() + 5 * 60 * 60 * 1000;
    const snapshot = (dir) => statSync(join(git(dir, 'rev-parse', '--absolute-git-dir'), 'index')).mtimeMs;
    // Touch a tracked file without changing it: a plain `git status` would now rewrite the index to refresh its
    // stat data, which is exactly what a read-only report must not do.
    const stale = new Date(Date.now() - 60_000);
    utimesSync(join(fleet, 'clean-published', 'README.md'), stale, stale);
    const probeIndex = () => snapshot(join(fleet, 'clean-published'));
    const before = probeIndex();
    report = await buildFleetReport({
      cwd: main,
      roots: [fleet],
      // lsof reports real paths; the temp directory sits behind a symlink on macOS.
      cwdPaths: [realpathSync(join(active, 'sub')), '/somewhere/else'],
      now: later,
    });
    reportAfter = probeIndex() === before;
    byName = Object.fromEntries(report.records.map((r) => [r.name, r]));
  }, 120_000);

  afterAll(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it('classifies every registered worktree, the main checkout included', () => {
    expect(report.summary.registered).toBe(Object.keys(byName).length);
    expect(byName.main.reasons).toContain('main-checkout');
    expect(byName.main.class).toBe('preserve');
  });

  it('finds the published clean worktree disposable and nothing else', () => {
    expect(byName['clean-published']).toMatchObject({ class: 'disposable', reasons: [] });
    const others = report.records.filter((r) => r.class === 'disposable').map((r) => r.name);
    expect(others.sort()).toEqual(['clean-published', 'linked', 'scratch']);
  });

  it.each([
    ['dirty', 'unstaged-changes'],
    ['staged-only', 'staged-changes'],
    ['untracked', 'untracked-files'],
    ['local-commit', 'not-in-public-main'],
    ['local-main-only', 'landed-local-main-only'],
    ['merging', 'operation-in-progress'],
    ['hidden', 'hidden-index-flags'],
    ['ignored-unknown', 'ignored-unrecognised'],
    ['ignored-tmp', 'ignored-unrecognised'],
    ['ignored-dist-file', 'ignored-unrecognised'],
    ['active', 'active-process'],
    ['locked', 'locked'],
    ['detached', 'detached-head'],
    ['gone', 'dangling-gitdir'],
    ['foreign', 'foreign-root'],
  ])('preserves %s because %s', (name, reason) => {
    expect(byName[name].class).toBe('preserve');
    expect(byName[name].reasons).toContain(reason);
  });

  it('examines a detached worktree like any other instead of skipping its checks', () => {
    expect(byName.detached.status).toEqual({ staged: 0, stagedOnly: 0, unstaged: 0, untracked: 0, unmerged: 0 });
    expect(byName.detached.reasons).toEqual(['detached-head']);
  });

  it('names where the worktrees outside the fleet root live', () => {
    // The main checkout and the foreign worktree sit beside the fleet; the removed one cannot be resolved, so it counts as outside.
    expect(report.summary.otherRoots).toEqual([
      { dir: realpathSync.native(base), count: 2 },
      { dir: realpathSync.native(fleet), count: 1 },
    ]);
  });

  it('keeps a staged-only change and a local commit visible with their counts', () => {
    expect(byName['staged-only'].status).toMatchObject({ staged: 1, stagedOnly: 1, unstaged: 0 });
    expect(byName['local-commit'].aheadOfPublic).toBe(1);
  });

  it('measures real scratch bytes and never follows a link', () => {
    expect(byName.scratch.scratch.measured).toBe(true);
    expect(byName.scratch.scratch.byName.node_modules).toBeGreaterThanOrEqual(200 * 1024);
    expect(byName.linked.scratch.linked).toEqual(['node_modules']);
    expect(byName.linked.scratch.bytes).toBe(0);
    expect(report.summary.topProducers[0].name).toBe('node_modules');
    expect(report.summary.byClass.disposable.bytes).toBeGreaterThanOrEqual(200 * 1024);
  });

  it('reads the volume and states its uncertainty', () => {
    expect(report.summary.volume.freeBytes).toBeGreaterThan(0);
    // Some file systems (Windows) count no inodes; that must read as unavailable.
    if (statfsSync(main).files > 0) expect(report.summary.volume.filesFree).toBeGreaterThan(0);
    else expect(report.summary.volume.filesFree).toBeNull();
    expect(formatReport(report)).toMatch(/preserved because:/);
    expect(formatReport(report)).toMatch(/upper bound/);
  });

  it('leaves the index of a worktree with stale stat data untouched', () => {
    expect(reportAfter).toBe(true);
  });

  it('never calls anything disposable when processes cannot be listed', async () => {
    const result = await buildFleetReport({
      cwd: main,
      roots: [fleet],
      cwdPaths: null,
      now: () => Date.now() + 5 * 3600_000,
    });
    expect(result.records.filter((r) => r.class === 'disposable')).toEqual([]);
    expect(byName['clean-published'].reasons).not.toContain('process-unknown');
    expect(result.records.find((r) => r.name === 'clean-published').reasons).toContain('process-unknown');
  }, 60_000);

  it('does not call a worktree disposable while it is recently active', async () => {
    const result = await buildFleetReport({ cwd: main, roots: [fleet], cwdPaths: [] });
    expect(result.records.find((r) => r.name === 'clean-published').reasons).toContain('recent-activity');
  }, 60_000);

  it('matches a process to its own worktree by path, not by string prefix', async () => {
    const real = realpathSync(join(fleet, 'clean-published'));
    const result = await buildFleetReport({
      cwd: main,
      roots: [fleet],
      cwdPaths: [`${real}-sibling`, `${real}x/sub`],
      now: () => Date.now() + 5 * 3600_000,
    });
    expect(result.records.find((r) => r.name === 'clean-published').class).toBe('disposable');
  }, 60_000);

  it('recognises a checkout with its own .git directory as primary wherever the roster lists it', async () => {
    const result = await buildFleetReport({
      cwd: main,
      roots: [fleet, main],
      worktrees: [
        { path: join(fleet, 'clean-published'), branch: 'b-clean-published' },
        { path: main, branch: 'main' },
      ],
      cwdPaths: [],
      now: () => Date.now() + 5 * 3600_000,
    });
    expect(result.records.find((r) => r.name === 'main').reasons).toContain('main-checkout');
  }, 60_000);

  it('treats a process whose working directory is the worktree root itself as active', async () => {
    const result = await buildFleetReport({
      cwd: main,
      roots: [fleet],
      cwdPaths: [realpathSync(join(fleet, 'clean-published'))],
      now: () => Date.now() + 5 * 3600_000,
    });
    expect(result.records.find((r) => r.name === 'clean-published').reasons).toEqual(['active-process']);
  }, 60_000);

  it('matches roots and working directories spelled differently from the paths Git reports', async () => {
    // Stands in for a Windows 8.3 name: another spelling of the fixture directory that only `realpath` expands.
    const alias = `${base}~1`;
    const result = await buildFleetReport({
      cwd: main,
      roots: [join(alias, 'fleet')],
      cwdPaths: [join(alias, 'fleet', 'active', 'sub')],
      realpath: (p) => realpathSync.native(p.replace(alias, base)),
      now: () => Date.now() + 5 * 3600_000,
    });
    const reasons = Object.fromEntries(result.records.map((r) => [r.name, r.reasons]));
    expect(reasons['clean-published']).toEqual([]);
    expect(reasons.active).toEqual(['active-process']);
    expect(reasons.foreign).toEqual(['foreign-root']);
  }, 60_000);

  it('keeps a link inside the fleet that leads outside it foreign', async () => {
    const escape = join(fleet, 'escape');
    symlinkSync(join(base, 'foreign'), escape);
    try {
      const result = await buildFleetReport({
        cwd: main,
        roots: [fleet],
        worktrees: [
          { path: main, branch: 'main' },
          { path: escape, branch: 'b-foreign', head: git(main, 'rev-parse', 'b-foreign') },
        ],
        cwdPaths: [],
        now: () => Date.now() + 5 * 3600_000,
      });
      expect(result.records.find((r) => r.name === 'escape').reasons).toEqual(['foreign-root']);
    } finally {
      rmSync(escape, { force: true });
    }
  }, 60_000);

  describe('a process listing that may be incomplete', () => {
    const later = () => Date.now() + 5 * 3600_000;
    const listing = `p1\nfcwd\n${'n/somewhere/else'}\n`;
    const runWith = (lsof) => async (file) =>
      file === 'lsof' ? lsof : { ok: false, code: 1, stdout: '', stderr: '', timedOut: false };
    const publishedReasons = async (lsof) => {
      const result = await buildFleetReport({ cwd: main, roots: [fleet], run: runWith(lsof), now: later });
      return result.records.find((r) => r.name === 'clean-published').reasons;
    };

    it.each([
      ['a timeout', { ok: false, code: null, stdout: listing, stderr: '', timedOut: true }],
      ['a kill', { ok: false, code: null, stdout: listing, stderr: '', timedOut: false }],
      ['an unexpected exit status', { ok: false, code: 2, stdout: listing, stderr: '', timedOut: false }],
      ['no output at all', { ok: false, code: 1, stdout: '', stderr: '', timedOut: false }],
    ])('does not trust the partial listing after %s', async (_name, lsof) => {
      expect(await publishedReasons(lsof)).toEqual(['process-unknown']);
    });

    it('accepts a listing that lsof ended with status 1 because it could not read other users processes', async () => {
      expect(
        await publishedReasons({ ok: false, code: 1, stdout: listing, stderr: 'warning', timedOut: false })
      ).toEqual([]);
    });

    it('accepts a clean listing', async () => {
      expect(await publishedReasons({ ok: true, code: 0, stdout: listing, stderr: '', timedOut: false })).toEqual([]);
    });
  });

  it('ignores Git redirection variables in its own environment', async () => {
    const saved = process.env.GIT_INDEX_FILE;
    // The main checkout's index lists a file the published worktree does not have, so reading it by mistake
    // would show the published worktree as having staged changes.
    process.env.GIT_INDEX_FILE = join(git(main, 'rev-parse', '--absolute-git-dir'), 'index');
    try {
      const result = await buildFleetReport({
        cwd: main,
        roots: [fleet],
        cwdPaths: [],
        now: () => Date.now() + 5 * 3600_000,
      });
      expect(result.records.find((r) => r.name === 'clean-published')).toMatchObject({
        class: 'disposable',
        reasons: [],
      });
    } finally {
      if (saved === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = saved;
    }
  }, 60_000);

  it('stops measuring bytes when the budget is spent and says so', async () => {
    const result = await buildFleetReport({ cwd: main, roots: [fleet], cwdPaths: [], budgetMs: -1 });
    expect(result.summary.budget.exhausted).toBe(true);
    expect(result.records.find((r) => r.name === 'scratch').scratch.measured).toBe(false);
    expect(result.summary.unmeasured).toBeGreaterThan(0);
  }, 60_000);
});
