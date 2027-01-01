// Gaps in orphan-branches.test.mjs that an independent review of PEWORK-1395 found by mutating scripts/orphan-branches.mjs:
// 38 mutants survived the landed tests and all 38 are killed by these 28 tests. They pin the defaults (scan limit 100, 30 s
// budget, 16 MiB buffer), roster and worktree validation (empty name, control characters, terminator, ambiguous state,
// duplicate ref, unknown field, field count), the scan-limit and timeout boundaries, kill signal and windowsHide, the git
// status checks, the base commit and count checks, the last-commit slice, behind and ahead not being swapped (the old
// fixture was symmetric), unknown rows sorting first, the sort direction, the incomplete-scan line and the CLI guards.
// Injected runner and frozen clock only: no git, no filesystem, no real time. None of the budget, write-boundary or Windows
// registrations apply.
import { describe, expect, it } from 'vitest';
import { collectOrphanBranches, main, report, scanOrphanBranches } from '../orphan-branches.mjs';

const oid = (n) => String(n).padStart(40, 'a');
const ok = (out) => ({ status: 0, stdout: Buffer.from(out) });
const CLEAN_TREE = () => ok(oid(9) + '\0');
// A frozen clock: the 30 s default budget can never run out mid-test, whatever the machine load.
const FROZEN = { now: () => 0 };

/** A deterministic fake `git`. `names` is the roster in the order git printed it. */
function runner({ names = ['c', 'a', 'b'], worktree, show = ok(''), override = () => null, tick = () => {} } = {}) {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    tick(args);
    const forced = override(args);
    if (forced) return forced;
    if (args[0] === 'show-ref') return show;
    if (args[0] === 'rev-parse') return ok(oid(1) + '\n');
    if (args[0] === 'worktree')
      return worktree ?? ok('worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/main\0\0');
    if (args[0] === 'for-each-ref')
      return ok(names.map((n, i) => 'refs/heads/' + n + '\t' + oid(i + 2) + '\t2026-01-02T03:04:05+00:00\n').join(''));
    if (args[0] === 'rev-list') return ok('2\n');
    if (args[0] === 'merge-tree') return CLEAN_TREE();
    throw new Error('Unexpected Git command ' + args[0]);
  };
  return { run, calls };
}

const wt = (...records) => ok(records.map((r) => r + '\0\0').join(''));
const MAIN_WT = 'worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/main';
const manyNames = (n) => Array.from({ length: n }, (_, i) => 'b' + String(i).padStart(3, '0'));

describe('bounded orphan inspection: review gaps (PEWORK-1395)', () => {
  describe('defaults and the subprocess contract', () => {
    it('inspects the first 100 names in lexical order by default and reports the budget it used', () => {
      const names = manyNames(130).reverse(); // git printed them in an arbitrary order
      const { run, calls } = runner({ names });
      const scan = scanOrphanBranches({ cwd: '/repo-dir', run, ...FROZEN });

      expect(scan).toMatchObject({
        count: 130,
        total: 130,
        inspected: 100,
        scanLimit: 100,
        timeoutMs: 30_000,
        incomplete: true,
        stopReason: 'scan-limit',
        ranking: 'inspected-only',
      });
      // 4 enumeration commands + 3 detail commands for each of the 100 inspected branches, nothing for the other 30.
      expect(calls).toHaveLength(4 + 100 * 3);
      expect(scan.branches.map((r) => r.name)).toEqual(manyNames(100));
    });

    it('gives every git call the same hardened options', () => {
      const { run, calls } = runner();
      scanOrphanBranches({ cwd: '/repo-dir', run, ...FROZEN });

      expect(calls.length).toBeGreaterThan(4);
      for (const { command, options } of calls) {
        expect(command).toBe('git');
        expect(options).toMatchObject({
          cwd: '/repo-dir',
          encoding: 'buffer',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
          killSignal: 'SIGKILL',
          windowsHide: true,
        });
        expect(options.timeout).toBe(5000); // far from the 30 s deadline, so the per-command cap is the binding one
      }
    });

    it('uses merge-tree and rev-list with pinned object ids and the documented flags', () => {
      const { run, calls } = runner({ names: ['x'] });
      scanOrphanBranches({ ...FROZEN, run });

      const detail = calls.slice(-3).map((c) => c.args);
      expect(detail).toEqual([
        ['rev-list', '--count', oid(2) + '..' + oid(1)], // behind: what the base has that the tip lacks
        ['rev-list', '--count', oid(1) + '..' + oid(2)], // ahead
        ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', oid(1), oid(2)],
      ]);
    });

    it('reports behind and ahead from the right ranges and keeps the commit date', () => {
      const { run } = runner({
        names: ['x'],
        override: (args) => {
          if (args[0] !== 'rev-list') return null;
          return args[2] === oid(2) + '..' + oid(1) ? ok('7\n') : ok('3\n');
        },
      });
      const [row] = scanOrphanBranches({ ...FROZEN, run }).branches;

      expect(row).toMatchObject({
        name: 'x',
        tip: oid(2),
        behind: 7,
        ahead: 3,
        conflicts: 0,
        lastCommit: '2026-01-02',
      });
    });
  });

  describe('limits', () => {
    it('accepts the documented boundaries and rejects one step beyond them', () => {
      const { run } = runner();
      for (const ok_ of [
        { scanLimit: 0 },
        { scanLimit: 1000 },
        { timeoutMs: 1 },
        { timeoutMs: 120_000 },
        { limit: 0 },
        { limit: 10_000 },
      ]) {
        expect(() => scanOrphanBranches({ ...FROZEN, run, ...ok_ })).not.toThrow();
      }
      for (const bad of [
        { scanLimit: -1 },
        { scanLimit: 1001 },
        { scanLimit: 1.5 },
        { timeoutMs: 0 },
        { timeoutMs: 120_001 },
        { timeoutMs: Number.NaN },
        { limit: -1 },
        { limit: 10_001 },
        { limit: 0.5 },
      ]) {
        expect(() => scanOrphanBranches({ ...FROZEN, run, ...bad })).toThrow('Invalid scan limits');
      }
    });

    it('accepts the same boundaries on the command line before reading any repository', () => {
      // `/nonexistent` makes the first git call fail, so reaching that failure proves the option was accepted.
      const accepted = [
        ['--limit', '10000'],
        ['--scan-limit', '0'],
        ['--scan-limit', '1000'],
        ['--timeout-ms', '1'],
        ['--timeout-ms', '120000'],
      ];
      for (const argv of accepted) {
        expect(() => main(argv, { cwd: '/nonexistent' }), argv.join(' ')).toThrow(
          'Could not inspect local base reference'
        );
      }
      for (const argv of [
        ['--limit', '10001'],
        ['--scan-limit', '1001'],
        ['--timeout-ms', '120001'],
        ['--timeout-ms', '0'],
      ]) {
        expect(() => main(argv, { cwd: '/nonexistent' }), argv.join(' ')).toThrow(/must be an integer from/);
      }
      expect(() => main(['--base'], { cwd: '/nonexistent' })).toThrow('--base requires a reference');
      expect(() => main(['--base', '--json'], { cwd: '/nonexistent' })).toThrow('--base requires a reference');
    });

    it('refuses a legacy array result for more than the default scan limit unless the caller raises it', () => {
      const { run } = runner({ names: manyNames(101) });
      expect(() => collectOrphanBranches({ ...FROZEN, run })).toThrow(/incomplete/i);
      expect(collectOrphanBranches({ ...FROZEN, run, scanLimit: 101 })).toHaveLength(101);
    });
  });

  describe('base resolution', () => {
    it('prefers a local branch of that name and passes anything else through to rev-parse', () => {
      const local = runner({ show: ok('') });
      scanOrphanBranches({ run: local.run, base: 'main', ...FROZEN });
      expect(local.calls.find((c) => c.args[0] === 'rev-parse').args.at(-1)).toBe('refs/heads/main^{commit}');

      const remote = runner({ show: { status: 1, stdout: Buffer.alloc(0) } });
      scanOrphanBranches({ run: remote.run, base: 'origin/main', ...FROZEN });
      expect(remote.calls.find((c) => c.args[0] === 'rev-parse').args.at(-1)).toBe('origin/main^{commit}');

      const full = runner();
      scanOrphanBranches({ run: full.run, base: 'refs/remotes/origin/main', ...FROZEN });
      expect(full.calls.map((c) => c.args[0])).not.toContain('show-ref');
      expect(full.calls.find((c) => c.args[0] === 'rev-parse').args.at(-1)).toBe('refs/remotes/origin/main^{commit}');
    });

    it('fails closed when the local-branch lookup itself fails or the base is not an object id', () => {
      expect(() =>
        scanOrphanBranches({ ...FROZEN, ...runner({ show: { status: 2, stdout: Buffer.alloc(0) } }) })
      ).toThrow('Could not inspect local base reference');
      const { run } = runner({ override: (args) => (args[0] === 'rev-parse' ? ok('not-an-oid\n') : null) });
      expect(() => scanOrphanBranches({ ...FROZEN, run })).toThrow('Malformed base commit');
    });
  });

  describe('detail results are unknown unless every check passes', () => {
    const only = (command, result) => (args) => (args[0] === command ? result : null);
    const enoBufs = Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' });

    it.each([
      ['a failing exit code with plausible output', { status: 128, stdout: Buffer.from('7\n') }],
      ['maxBuffer exceeded after exit 0', { status: 0, stdout: Buffer.from('7\n'), error: enoBufs }],
      ['a kill signal after exit 0', { status: 0, stdout: Buffer.from('7\n'), signal: 'SIGKILL' }],
      ['a leading zero', ok('007\n')],
      ['a number beyond the safe range', ok('9007199254740993\n')],
      ['a negative number', ok('-1\n')],
      ['empty output', ok('')],
    ])('rev-list: %s', (_label, result) => {
      const { run } = runner({ names: ['x'], override: only('rev-list', result) });
      const scan = scanOrphanBranches({ ...FROZEN, run });
      expect(scan.branches[0]).toMatchObject({ behind: -1, ahead: -1 });
      expect(scan).toMatchObject({ unknown: 1, incomplete: true, stopReason: 'unknown-results' });
    });

    it.each([
      ['maxBuffer exceeded after exit 0', { status: 0, stdout: Buffer.from(oid(9) + '\0'), error: enoBufs }],
      ['a kill signal after exit 0', { status: 0, stdout: Buffer.from(oid(9) + '\0'), signal: 'SIGKILL' }],
      [
        'stderr output on a clean result',
        { status: 0, stdout: Buffer.from(oid(9) + '\0'), stderr: Buffer.from('warning: x') },
      ],
      ['a spawn error', { status: null, error: new Error('spawn git ENOENT') }],
    ])('merge-tree: %s', (_label, result) => {
      const { run } = runner({ names: ['x'], override: only('merge-tree', result) });
      expect(scanOrphanBranches({ ...FROZEN, run }).branches[0]).toMatchObject({ conflicts: -1, behind: 2, ahead: 2 });
    });

    it('counts a branch as unknown when only ONE of its three details is unknown, and ranks it first', () => {
      for (const failing of ['behind', 'ahead', 'conflicts']) {
        const { run } = runner({
          names: ['a', 'b', 'c'],
          override: (args) => {
            const tip = args.at(-1);
            if (failing === 'conflicts' && args[0] === 'merge-tree' && tip === oid(4))
              return { status: 1, stdout: Buffer.from('x') };
            if (failing === 'behind' && args[0] === 'rev-list' && args[2] === oid(4) + '..' + oid(1))
              return { status: 128, stdout: Buffer.alloc(0) };
            if (failing === 'ahead' && args[0] === 'rev-list' && args[2] === oid(1) + '..' + oid(4))
              return { status: 128, stdout: Buffer.alloc(0) };
            // a different branch ('a', oid 2) has a known conflict, which would outrank an unknown one if unknowns were not first
            if (args[0] === 'merge-tree' && tip === oid(2))
              return { status: 1, stdout: Buffer.from(oid(9) + '\0f\0g\0') };
            return null;
          },
        });
        const scan = scanOrphanBranches({ ...FROZEN, run });
        expect(scan, failing).toMatchObject({
          unknown: 1,
          incomplete: true,
          stopReason: 'unknown-results',
          ranking: 'unknown-first',
        });
        expect(
          scan.branches.map((r) => r.name),
          failing
        ).toEqual(['c', 'a', 'b']);
      }
    });

    it('ranks equal-conflict branches by how far behind they are, then by name', () => {
      const behind = { [oid(2)]: 5, [oid(3)]: 9, [oid(4)]: 9 }; // c=5, a=9, b=9
      const { run } = runner({
        override: (args) =>
          args[0] === 'rev-list' && args[2].endsWith('..' + oid(1)) ? ok(behind[args[2].split('..')[0]] + '\n') : null,
      });
      expect(scanOrphanBranches({ ...FROZEN, run }).branches.map((r) => r.name)).toEqual(['a', 'b', 'c']);
    });
  });

  describe('enumeration fails closed', () => {
    it('refuses a non-zero exit with a plausible roster instead of reporting it', () => {
      for (const command of ['worktree', 'for-each-ref', 'rev-parse']) {
        const { run } = runner({
          override: (args) => (args[0] === command ? { status: 128, stdout: Buffer.from('') } : null),
        });
        expect(() => scanOrphanBranches({ ...FROZEN, run }), command).toThrow(/repository roster or base/);
      }
    });

    it('spends the budget on enumeration, then reports every branch as unexamined with the true count', () => {
      let clock = 0;
      const { run, calls } = runner({ tick: (args) => (clock += args[0] === 'for-each-ref' ? 100 : 1) });
      const scan = scanOrphanBranches({ run, now: () => clock, timeoutMs: 50 });

      expect(scan).toMatchObject({
        count: 3,
        inspected: 0,
        unknown: 0,
        incomplete: true,
        stopReason: 'deadline',
        branches: [],
      });
      expect(calls.map((c) => c.args[0])).toEqual(['show-ref', 'rev-parse', 'worktree', 'for-each-ref']);
      expect(report(scan.branches, { total: scan.count, scan })).toContain(
        'Incomplete scan: 0/3 inspected, 0 unknown (deadline).'
      );
    });
  });

  describe('roster parsing', () => {
    const rosterFails = (worktree, message) => {
      const { run } = runner({ worktree });
      expect(() => scanOrphanBranches({ ...FROZEN, run })).toThrow(message);
    };

    it('rejects malformed worktree rosters', () => {
      rosterFails(ok('worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/main\0'), 'Malformed worktree roster'); // one NUL short
      rosterFails(wt('worktree \0HEAD ' + oid(1) + '\0branch refs/heads/main'), 'Malformed worktree roster'); // empty path
      rosterFails(wt(MAIN_WT + '\0unexpected-field'), 'Malformed worktree roster');
      rosterFails(wt('worktree /repo\0HEAD ' + oid(1)), 'Ambiguous worktree roster'); // neither branch, detached nor bare
      rosterFails(wt(MAIN_WT + '\0branch refs/heads/other'), 'Ambiguous worktree roster'); // two branches
      rosterFails(wt(MAIN_WT + '\0detached'), 'Ambiguous worktree roster'); // branch and detached
      rosterFails(wt('worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/'), 'Malformed worktree branch');
      rosterFails(
        {
          status: 0,
          stdout: Buffer.concat([
            Buffer.from('worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/'),
            Buffer.from([0xff]),
            Buffer.from('\0\0'),
          ]),
        },
        'Malformed worktree branch'
      );
    });

    it('accepts locked and prunable records with free-text reasons and bare repositories', () => {
      const { run } = runner({
        worktree: wt(
          MAIN_WT,
          'worktree /x\0HEAD ' + oid(2) + '\0detached\0locked a reason with spaces\0prunable gitdir gone',
          'worktree /bare\0bare'
        ),
      });
      expect(scanOrphanBranches({ ...FROZEN, run }).count).toBe(3);
    });

    it('rejects malformed branch rosters', () => {
      const bad = [
        'refs/heads/\t' + oid(2) + '\t2026-01-02T03:04:05+00:00\n', // empty branch name
        'refs/heads/a b\t' + oid(2) + '\t2026-01-02T03:04:05+00:00\n', // space in the name
        'refs/heads/a\t' + oid(2) + '\t2026-01-02T03:04:05+00:00\textra\n', // four fields
        'refs/heads/a\t' + oid(2) + '\tyesterday\n', // date is not iso-strict
        'refs/heads/a\t' +
          oid(2) +
          '\t2026-01-02T03:04:05+00:00\nrefs/heads/a\t' +
          oid(3) +
          '\t2026-01-02T03:04:05+00:00\n', // duplicate
        'refs/tags/a\t' + oid(2) + '\t2026-01-02T03:04:05+00:00\n', // not a branch
      ];
      for (const roster of bad) {
        const { run } = runner({ override: (args) => (args[0] === 'for-each-ref' ? ok(roster) : null) });
        expect(() => scanOrphanBranches({ ...FROZEN, run }), JSON.stringify(roster)).toThrow('Malformed branch roster');
      }
    });
  });

  describe('report', () => {
    it('prints the inspected count for a partial scan and nothing for a complete one', () => {
      const { run } = runner();
      const partial = scanOrphanBranches({ ...FROZEN, run, scanLimit: 2 });
      expect(report(partial.branches, { total: partial.count, scan: partial })).toContain(
        'Incomplete scan: 2/3 inspected, 0 unknown (scan-limit). Ranking covers inspected branches only.'
      );
      const complete = scanOrphanBranches({ ...FROZEN, run });
      expect(report(complete.branches, { total: complete.count, scan: complete })).not.toContain('Incomplete scan');
    });
  });
});
