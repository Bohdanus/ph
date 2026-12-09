import { describe, expect, it } from 'vitest';
import {
  compareFailures,
  extractFailures,
  failureKey,
  formatBrief,
  isAcceptable,
  main,
  parseArgs,
  readRun,
  resolveRun,
  stripAnsi,
  summarizeJobs,
} from '../ci-brief.mjs';

const JOB = 'e2e (macos, macos-latest, 2, 2, 40, npm run test:e2e:install)';
const WIN = 'e2e (windows, windows-latest, 2, 2, 40, npm run test:e2e:install)';
/** A line the way `gh run view --log-failed` prints it: job, step, then a timestamped message. */
const row = (job, message, stamp = '2026-12-09T21:31:45.0910750Z ') =>
  `${job}\tRun Playwright specs\t${stamp}${message}`;

const PLAYWRIGHT_LOG = [
  row(
    JOB,
    '  1) [Google Chrome] › e2e/selection-gestures.spec.ts:912:3 › Selection tools › Enter closes a polygonal lasso'
  ),
  row(JOB, '    Error: selection outline top of the dragged region ({"expected":1})'),
  row(JOB, '  2 failed'),
  row(
    JOB,
    '    [Google Chrome] › e2e/selection-gestures.spec.ts:912:3 › Selection tools › Enter closes a polygonal lasso'
  ),
  row(JOB, '    [Google Chrome] › e2e/sponge-tool.spec.ts:886:3 › Sponge tool › renders exactly Mode, Flow'),
  row(JOB, '  1 flaky'),
  row(JOB, '    [Google Chrome] › e2e/responsive-shell.spec.ts:706:3 › Mobile shell › leaving the mobile band'),
  row(JOB, '  407 passed (26.9m)'),
  row(JOB, '##[error]Process completed with exit code 1.'),
  // The same summary repeated as an annotation, and another job interleaved with its own heading.
  `${JOB}\tRun Playwright specs\t##[notice]  2 failed`,
  row(WIN, '  1 failed', '﻿2026-12-09T21:19:52.7968591Z '),
  row(WIN, '    [Google Chrome] › e2e\\sponge-tool.spec.ts:886:3 › Sponge tool › renders exactly Mode, Flow (1.2s)'),
  row(WIN, '    Error: one checkbox: Vibrance'),
  row(WIN, '    Error: one checkbox: Vibrance'),
  row(WIN, '  400 passed (20m)'),
].join('\n');

const VITEST_LOG = [
  'Windows platform tests\tRun script unit tests\t2026-12-09T21:10:48.6166110Z \u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m scripts/__tests__/drive-fetch.test.mjs\u001b[2m > \u001b[22mcopyFromDrive\u001b[2m > \u001b[22mrefuses to overwrite unless forced',
  'Windows platform tests\tRun script unit tests\t2026-12-09T21:10:48.6279823Z \u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m scripts/__tests__/drive-fetch.test.mjs\u001b[2m > \u001b[22mcopyFromDrive\u001b[2m > \u001b[22mrefuses to overwrite unless forced',
].join('\n');

describe('failureKey', () => {
  it('drops line and column, normalises Windows separators, and drops a duration suffix', () => {
    expect(failureKey('e2e\\sponge-tool.spec.ts:886:3', 'Sponge tool › renders (1.2s)')).toBe(
      'e2e/sponge-tool.spec.ts › Sponge tool › renders'
    );
    expect(failureKey('e2e/a.spec.ts:10:1', 'x (350ms)')).toBe('e2e/a.spec.ts › x');
  });

  it('is the same key when the test only moved to another line', () => {
    expect(failureKey('e2e/a.spec.ts:10:3', 't')).toBe(failureKey('e2e/a.spec.ts:99:3', 't'));
  });

  it('bounds a very long title', () => {
    expect(failureKey('f', 'x'.repeat(500)).length).toBeLessThanOrEqual(150);
  });
});

describe('extractFailures', () => {
  it('reads Playwright failures and flaky passes from the summary, once each', () => {
    const { failed, flaky } = extractFailures(PLAYWRIGHT_LOG);
    expect(failed).toEqual([
      'e2e/selection-gestures.spec.ts › Selection tools › Enter closes a polygonal lasso',
      'e2e/sponge-tool.spec.ts › Sponge tool › renders exactly Mode, Flow',
    ]);
    expect(flaky).toEqual(['e2e/responsive-shell.spec.ts › Mobile shell › leaving the mobile band']);
  });

  it('keeps each job its own section, so a heading in one job does not classify another', () => {
    const log = [
      row(JOB, '  1 flaky'),
      row(WIN, '  1 failed'),
      row(JOB, '    [Google Chrome] › e2e/a.spec.ts:1:1 › a'),
      row(WIN, '    [Google Chrome] › e2e/b.spec.ts:1:1 › b'),
    ].join('\n');
    const { failed, flaky } = extractFailures(log);
    expect(flaky).toEqual(['e2e/a.spec.ts › a']);
    expect(failed).toEqual(['e2e/b.spec.ts › b']);
  });

  it('does not take a test line outside a failed or flaky section as a failure', () => {
    const log = [row(JOB, '  407 passed (26.9m)'), row(JOB, '    [Google Chrome] › e2e/a.spec.ts:1:1 › a')].join('\n');
    expect(extractFailures(log)).toMatchObject({ failed: [], flaky: [] });
  });

  it('reads vitest FAIL lines through colour codes and de-duplicates them', () => {
    expect(extractFailures(VITEST_LOG).failed).toEqual([
      'scripts/__tests__/drive-fetch.test.mjs › copyFromDrive › refuses to overwrite unless forced',
    ]);
  });

  it('counts the most common error lines and ignores the exit-code line', () => {
    const { causes } = extractFailures(PLAYWRIGHT_LOG);
    expect(causes[0]).toEqual(['one checkbox: Vibrance', 2]);
    expect(causes.map(([text]) => text).join('|')).not.toContain('Process completed');
  });

  it('is empty for an empty log', () => {
    expect(extractFailures('')).toEqual({ failed: [], flaky: [], causes: [] });
  });

  it('never lists a test as both failed and flaky', () => {
    const log = [
      row(JOB, '  1 failed'),
      row(JOB, '    [P] › e2e/a.spec.ts:1:1 › a'),
      row(JOB, '  1 flaky'),
      row(JOB, '    [P] › e2e/a.spec.ts:1:1 › a'),
    ].join('\n');
    const { failed, flaky } = extractFailures(log);
    expect(failed).toEqual(['e2e/a.spec.ts › a']);
    expect(flaky).toEqual([]);
  });
});

describe('compareFailures', () => {
  it('classes each failure as new, common or fixed', () => {
    expect(compareFailures(['a', 'b'], ['b', 'c'])).toEqual({ added: ['a'], common: ['b'], fixed: ['c'] });
  });
});

describe('summarizeJobs', () => {
  it('counts green and skipped jobs as fine and names the rest', () => {
    const summary = summarizeJobs([
      { name: 'a', conclusion: 'success', status: 'completed' },
      { name: 'b', conclusion: 'skipped', status: 'completed' },
      { name: 'c   d', conclusion: 'failure', status: 'completed' },
      { name: 'e', conclusion: null, status: 'in_progress' },
    ]);
    expect(summary).toEqual({ ok: 2, bad: ['failure c d', 'in_progress e'] });
  });
});

const run = (databaseId, headSha, conclusion = 'failure', status = 'completed') => ({
  databaseId,
  workflowName: 'CI',
  event: 'push',
  headSha,
  status,
  conclusion,
});

describe('formatBrief and isAcceptable', () => {
  const head = {
    run: run(2, 'bbbbbbbbbbbb'),
    head: { failed: ['t1', 't2'], flaky: ['fl'], causes: [['boom', 3]] },
    jobs: { ok: 5, bad: ['failure job one', 'failure job two'] },
  };
  const base = {
    run: run(1, 'aaaaaaaaaaaa'),
    head: { failed: ['t1', 't3'], flaky: [], causes: [] },
    jobs: { ok: 5, bad: ['failure job one'] },
  };

  it('lists failures plainly without a base', () => {
    const text = formatBrief(head);
    expect(text).toContain('run 2 CI push bbbbbbbbb completed/failure');
    expect(text).toContain('jobs: 5 ok, 2 not ok:');
    expect(text).toContain('  FAIL  t1');
    expect(text).toContain('  flaky fl');
    expect(text).toContain('common errors: 3x boom');
  });

  it('classes failures and red jobs against a base', () => {
    const text = formatBrief({ ...head, base });
    expect(text).toContain('NEW 1, COMMON 1, FIXED 1');
    expect(text).toContain('  NEW    t2');
    expect(text).toContain('  COMMON t1');
    expect(text).toContain('  FIXED  t3');
    expect(text).toContain('jobs red here but not on the base: 1 (job two)');
  });

  it('is acceptable only when green, or against a base when nothing is new', () => {
    expect(isAcceptable({ ...head })).toBe(false);
    expect(
      isAcceptable({
        run: run(3, 'c', 'success'),
        head: { failed: [], flaky: [], causes: [] },
        jobs: { ok: 3, bad: [] },
      })
    ).toBe(true);
    expect(isAcceptable({ ...head, base })).toBe(false);
    expect(
      isAcceptable({
        run: run(4, 'd'),
        head: { failed: ['t1'], flaky: [], causes: [] },
        jobs: { ok: 5, bad: ['failure job one'] },
        base,
      })
    ).toBe(true);
    expect(isAcceptable({ ...head, run: run(5, 'e', null, 'in_progress'), base })).toBe(false);
  });

  it('truncates to the line budget and says how much it dropped', () => {
    const many = { ...head, head: { failed: Array.from({ length: 50 }, (_, i) => `t${i}`), flaky: [], causes: [] } };
    const lines = formatBrief({ ...many, maxLines: 10 }).split('\n');
    expect(lines).toHaveLength(10);
    expect(lines.at(-1)).toMatch(/more lines dropped/);
  });
});

describe('parseArgs', () => {
  it('reads a target, a base, a repo and a budget', () => {
    expect(parseArgs(['abc', '--base', 'def', '--repo', 'o/r', '--max', '12'])).toEqual({
      target: 'abc',
      base: 'def',
      repo: 'o/r',
      max: 12,
    });
  });

  it.each([[[]], [['a', 'b']], [['a', '--nope']], [['a', '--max', '2']], [['a', '--repo', 'bad repo']]])(
    'refuses %j',
    (argv) => {
      expect(() => parseArgs(argv)).toThrow();
    }
  );
});

/** A fake `gh`: routes by the subcommand shape and records every call. */
function fakeGh(routes) {
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    for (const [match, reply] of routes)
      if (match(args)) return { status: 0, stderr: '', stdout: typeof reply === 'function' ? reply(args) : reply };
    return { status: 1, stderr: 'no route', stdout: '' };
  };
  return { runGh, calls };
}

describe('resolveRun and readRun', () => {
  it('uses a long number as a run id without asking gh', () => {
    const { runGh, calls } = fakeGh([]);
    expect(resolveRun('48404703338', 'o/r', runGh)).toEqual({ databaseId: 48404703338 });
    expect(calls).toEqual([]);
  });

  it('picks the newest CI push run for a sha and ignores other workflows', () => {
    const listed = JSON.stringify([
      { databaseId: 1, workflowName: 'CI', event: 'push', createdAt: '2026-12-09T10:00:00Z' },
      { databaseId: 2, workflowName: 'CI', event: 'push', createdAt: '2026-12-09T11:00:00Z' },
      { databaseId: 3, workflowName: 'CI Failure Analysis', event: 'workflow_run', createdAt: '2026-12-09T12:00:00Z' },
    ]);
    const { runGh } = fakeGh([[(a) => a[1] === 'list', listed]]);
    expect(resolveRun('a'.repeat(40), 'o/r', runGh).databaseId).toBe(2);
  });

  it('says so when no CI run exists for a sha', () => {
    const { runGh } = fakeGh([[(a) => a[1] === 'list', '[]']]);
    expect(() => resolveRun('a'.repeat(40), 'o/r', runGh)).toThrow(/no CI run found/);
  });

  it('does not download a log when every job is green', () => {
    const view = JSON.stringify({
      ...run(9, 'f'.repeat(40), 'success'),
      jobs: [{ name: 'a', conclusion: 'success', status: 'completed' }],
    });
    const { runGh, calls } = fakeGh([[(a) => a.includes('--json'), view]]);
    const result = readRun('123456789', 'o/r', runGh);
    expect(result.jobs.bad).toEqual([]);
    expect(calls.some((a) => a.includes('--log-failed'))).toBe(false);
  });

  it('reads the failed log only when a job is red', () => {
    const view = JSON.stringify({
      ...run(9, 'f'.repeat(40)),
      jobs: [{ name: 'e2e', conclusion: 'failure', status: 'completed' }],
    });
    const { runGh } = fakeGh([
      [(a) => a.includes('--log-failed'), PLAYWRIGHT_LOG],
      [(a) => a.includes('--json'), view],
    ]);
    expect(readRun('123456789', 'o/r', runGh).head.failed).toHaveLength(2);
  });
});

describe('main', () => {
  it('prints a brief and returns 1 for a red run, 0 for a green one, 2 for a usage or lookup error', () => {
    const red = JSON.stringify({
      ...run(9, 'f'.repeat(40)),
      jobs: [{ name: 'e2e', conclusion: 'failure', status: 'completed' }],
    });
    const green = JSON.stringify({
      ...run(8, 'e'.repeat(40), 'success'),
      jobs: [{ name: 'e2e', conclusion: 'success', status: 'completed' }],
    });
    const write = process.stdout.write;
    let out = '';
    process.stdout.write = (chunk) => ((out += chunk), true);
    try {
      expect(
        main(
          ['123456789'],
          fakeGh([
            [(a) => a.includes('--log-failed'), PLAYWRIGHT_LOG],
            [(a) => a.includes('--json'), red],
          ]).runGh
        )
      ).toBe(1);
      expect(out).toContain('FAIL  e2e/sponge-tool.spec.ts');
      expect(main(['987654321'], fakeGh([[(a) => a.includes('--json'), green]]).runGh)).toBe(0);
      expect(main(['123456789'], fakeGh([]).runGh)).toBe(2);
    } finally {
      process.stdout.write = write;
    }
    const stderr = process.stderr.write;
    process.stderr.write = () => true;
    try {
      expect(main([], fakeGh([]).runGh)).toBe(2);
    } finally {
      process.stderr.write = stderr;
    }
  });
});

describe('stripAnsi', () => {
  it('removes colour codes', () => {
    expect(stripAnsi('\u001b[41m\u001b[1m FAIL \u001b[22m')).toBe(' FAIL ');
  });

  it('removes the caret form Windows runners print', () => {
    expect(stripAnsi('^[[41m^[[1m FAIL ^[[22m^[[49m x^[[2m > ^[[22my')).toBe(' FAIL  x > y');
    expect(
      extractFailures(
        'Windows platform tests\tstep\t2026-12-09T21:10:48.6Z ^[[41m^[[1m FAIL ^[[22m^[[49m a.test.mjs^[[2m > ^[[22mt'
      ).failed
    ).toEqual(['a.test.mjs › t']);
  });
});
