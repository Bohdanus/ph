// TRIPWIRE for a regression found by the independent review of PEWORK-1395 (0b6f305a9), as an `it.fails`: it passes while the
// defect is present and starts failing the day it is fixed; then delete `.fails` and keep the assertions.
//
// The defect: when the current worktree has a DETACHED HEAD at a commit the base does not contain, `git branch --no-merged
// <base> --format=...` prints one extra pseudo-row such as `(HEAD detached at <name>)` before the real branches. The strict
// parseRoster rejects it, so the whole scan exits 1 with "could not read this repository - Malformed branch roster", while
// the version before 0b6f305a9 skipped rows that do not start with `refs/heads/` and listed the branches (reproduced on a
// throwaway repository for both versions; the same happens in any detached worktree). It fails closed, so no wrong data is
// reported, but the tool is unusable from the detached worktrees this project uses. Suggested fix: enumerate with
// `git for-each-ref --no-merged=<oid> refs/heads`, or skip rows whose refname does not start with `refs/heads/` before
// validating the rest. Injected runner only: no git, no filesystem.
import { describe, expect, it } from 'vitest';

import { scanOrphanBranches } from '../orphan-branches.mjs';

const oid = (n) => String(n).padStart(40, 'a');
const ok = (out) => ({ status: 0, stdout: Buffer.from(out) });

describe('open defect: a detached HEAD pseudo-row makes the roster "malformed"', () => {
  it.fails('ignores the "(HEAD detached at ...)" row that git branch prints', () => {
    const roster =
      '(HEAD detached at 206a7bc6e)\t' +
      oid(5) +
      '\t2026-12-24T18:58:34+01:00\n' +
      'refs/heads/a\t' +
      oid(2) +
      '\t2026-01-02T03:04:05+00:00\n';
    const run = (_command, args) => {
      if (args[0] === 'show-ref') return ok('');
      if (args[0] === 'rev-parse') return ok(oid(1) + '\n');
      if (args[0] === 'worktree') return ok('worktree /repo\0HEAD ' + oid(1) + '\0branch refs/heads/main\0\0');
      if (args[0] === 'branch') return ok(roster);
      if (args[0] === 'rev-list') return ok('1\n');
      return ok(oid(9) + '\0');
    };
    const scan = scanOrphanBranches({ run, now: () => 0 }); // throws 'Malformed branch roster' today
    expect(scan.count).toBe(1);
    expect(scan.branches.map((row) => row.name)).toEqual(['a']);
  });
});
