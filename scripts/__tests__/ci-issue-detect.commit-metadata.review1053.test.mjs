/**
 * WHERE: scripts/__tests__/ci-issue-detect.commit-metadata.review1053.test.mjs (new file).
 * TOUCHES: git, and the filesystem, ONLY inside one fresh mkdtemp directory created by the existing fixture helper
 * (`makeRepo`, os.tmpdir()); the `getCommitRangeMetadata` cases need a real five-commit repository for
 * `assertBisectRange` (which runs real git and is not injectable) and inject a stub for the one `rev-list` call whose
 * output is under test. The `getCommitHistory` cases are pure stubs. No hooks, no network.
 *
 * PEWORK-1053 independent review. The six `getCommitRange` tests (and every other test in ci-issue-detect.test.mjs,
 * ci-bisect.test.mjs and ci-bisect-hardening.test.mjs) leave these mutants of `scripts/ci-issue-detect.mjs` alive, so the
 * bounded-metadata checks have no test anywhere in the repository (grep: the three functions are referenced only by
 * ci-issue-detect.test.mjs):
 *   T04  `String(MAX_PUSH_RANGE_COMMITS + 1)` -> `String(MAX_PUSH_RANGE_COMMITS)`   (range cap sentinel)
 *   T05  `if (result.status !== 0) throw` after the range rev-list removed
 *   T06  `records.length > MAX_PUSH_RANGE_COMMITS` -> `>=`                          (range cap off by one)
 *   T12  the 'Git returned malformed commit metadata' refusal removed
 *   T16  `String(MAX_COMMIT_GRAPH_ROWS + 1)` -> `String(MAX_COMMIT_GRAPH_ROWS)`     (truncation can never be seen)
 *   T09  the `commits.length === 0` refusal removed (reachable only through an injected rev-list answer)
 *   T18  the full-object-id shape check in getCommitHistory reduced to a typeof check
 * Passes at HEAD 77b23dff8. The constants (128 range commits, 64 history rows, 64 parents) are the module's private
 * limits; if they move, these tests are meant to be edited with them.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getCommitHistory, getCommitRangeMetadata } from '../ci-issue-detect.mjs';
import { makeRepo, removeDir } from './fixtures/ci-temp-repo.mjs';

const sha = (n) => n.toString(16).padStart(40, '0');

/** `git rev-list --parents` rows for `count` linear commits, newest first (the order getCommitHistory asks for). */
const rows = (count, { oldestFirst = false } = {}) => {
  const list = Array.from({ length: count }, (_, i) => `${sha(i + 1)}${i === 0 ? '' : ` ${sha(i)}`}`);
  return (oldestFirst ? list : [...list].reverse()).join('\n');
};

describe('getCommitRangeMetadata bounds, against a stubbed rev-list (PEWORK-1053 review)', () => {
  let repo;
  beforeAll(() => {
    repo = makeRepo({ commits: 5, badFrom: 3 });
  }, 120_000);
  afterAll(() => {
    if (repo) removeDir(repo.dir);
  });

  const withRevList = (result) => {
    const calls = [];
    const run = (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return result;
    };
    return { run, calls };
  };
  const range = (run) => getCommitRangeMetadata(repo.shas[0], repo.shas[4], { cwd: repo.dir, run });

  it('asks git for one more than the 128-commit cap, so an oversized range is seen rather than silently cut', () => {
    const { run, calls } = withRevList({ status: 0, stdout: rows(4, { oldestFirst: true }), stderr: '' });
    range(run);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain('--max-count');
    expect(calls[0].args[calls[0].args.indexOf('--max-count') + 1]).toBe('129');
  });

  it('accepts exactly 128 commits and refuses 129 with the attribution-cap error', () => {
    const exactly = withRevList({ status: 0, stdout: rows(128, { oldestFirst: true }), stderr: '' });
    expect(range(exactly.run)).toHaveLength(128);
    const over = withRevList({ status: 0, stdout: rows(129, { oldestFirst: true }), stderr: '' });
    expect(() => range(over.run)).toThrow(/exceeds the 128-commit attribution cap/);
  });

  it('turns a failing rev-list into an error that names the range, the exit status and git stderr', () => {
    const { run } = withRevList({ status: 128, stdout: '', stderr: 'fatal: bad object' });
    expect(() => range(run)).toThrow(
      /git rev-list [0-9a-f]{40}\.\.[0-9a-f]{40} failed \(exit 128\): fatal: bad object/
    );
  });

  it('refuses an empty rev-list answer instead of returning an empty range', () => {
    const { run } = withRevList({ status: 0, stdout: '', stderr: '' });
    expect(() => range(run)).toThrow(/No commits between [0-9a-f]{40} and [0-9a-f]{40}/);
  });

  it.each([
    { name: 'a first token that is not an object id', stdout: 'not-a-sha', message: /malformed commit metadata/ },
    { name: 'a parent that is not an object id', stdout: `${sha(1)} zzzz`, message: /malformed commit metadata/ },
    { name: 'a 41-character id', stdout: `${sha(1)}0`, message: /malformed commit metadata/ },
    {
      name: 'a commit with 65 parents',
      stdout: `${sha(1)} ${Array.from({ length: 65 }, (_, i) => sha(i + 2)).join(' ')}`,
      message: /more than 64 parents/,
    },
  ])('refuses $name', ({ stdout, message }) => {
    const { run } = withRevList({ status: 0, stdout, stderr: '' });
    expect(() => range(run)).toThrow(message);
  });
});

describe('getCommitHistory bounds and input shape, against a stub (PEWORK-1053 review)', () => {
  const stubbed = ({ rowsText, ancestor = 0 }) => {
    const calls = [];
    const run = (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === 'merge-base') return { status: ancestor, stdout: '', stderr: '' };
      return { status: 0, stdout: rowsText, stderr: '' };
    };
    return { run, calls };
  };
  const head = sha(100);
  const history = (count) => `${head}${count > 1 ? ` ${sha(99)}` : ''}\n${rows(count - 1)}`.trim();

  it('reports complete at exactly 64 rows and truncated at 65, asking git for 65', () => {
    const exactly = stubbed({ rowsText: history(64) });
    const complete = getCommitHistory(head, { cwd: '.', run: exactly.run });
    expect(complete.status).toBe('complete');
    expect(complete.commits).toHaveLength(64);
    const revList = exactly.calls.find((call) => call.args[0] === 'rev-list');
    expect(revList.args[revList.args.indexOf('--max-count') + 1]).toBe('65');

    const over = stubbed({ rowsText: history(65) });
    const cut = getCommitHistory(head, { cwd: '.', run: over.run });
    expect(cut.status).toBe('truncated');
    expect(cut.commits).toHaveLength(64);
  });

  it.each(['not-a-sha', 'abc', `${head}0`, '', 12345, null, undefined])(
    'refuses %j as a run head before asking git anything',
    (value) => {
      const { run, calls } = stubbed({ rowsText: history(2) });
      expect(() => getCommitHistory(value, { cwd: '.', run })).toThrow('The run head SHA is not a full Git object ID');
      expect(calls).toHaveLength(0);
    }
  );

  it('refuses a head that is not an ancestor of the checked-out main, naming the exit status', () => {
    const { run } = stubbed({ rowsText: history(2), ancestor: 1 });
    expect(() => getCommitHistory(head, { cwd: '.', run })).toThrow(
      /is not reachable from the trusted checkout \(exit 1\)/
    );
  });
});
