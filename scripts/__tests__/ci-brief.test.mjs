import { describe, expect, it, vi } from 'vitest';
import {
  assess,
  compareFailures,
  extractFailures,
  failureKey,
  formatBrief,
  main,
  parseArgs,
  readRun,
  resolveRun,
  stripAnsi,
  summarizeJobs,
} from '../ci-brief.mjs';

const JOB = 'e2e (macos, macos-latest, 2, 2, 40, npm run test:e2e:install)';
const WIN = 'e2e (windows, windows-latest, 2, 2, 40, npm run test:e2e:install)';
const STAMP = '2026-12-09T21:31:45.0910750Z ';
/** A line the way `gh run view --log-failed` prints it: job, step, then a timestamped message. */
const row = (job, message, stamp = STAMP) => `${job}\tRun Playwright specs\t${stamp}${message}`;
const test = (project, file, title) => `    [${project}] › ${file} › ${title}`;

const PLAYWRIGHT_LOG = [
  row(
    JOB,
    '  1) [Google Chrome] › e2e/selection-gestures.spec.ts:912:3 › Selection tools › Enter closes a polygonal lasso'
  ),
  row(JOB, '    Error: selection outline top of the dragged region ({"expected":1})'),
  row(JOB, '  2 failed'),
  row(
    JOB,
    test('Google Chrome', 'e2e/selection-gestures.spec.ts:912:3', 'Selection tools › Enter closes a polygonal lasso')
  ),
  row(JOB, test('Google Chrome', 'e2e/sponge-tool.spec.ts:886:3', 'Sponge tool › renders exactly Mode, Flow')),
  row(JOB, '  1 flaky'),
  row(JOB, test('Google Chrome', 'e2e/responsive-shell.spec.ts:706:3', 'Mobile shell › leaving the mobile band')),
  row(JOB, '  407 passed (26.9m)'),
  row(JOB, '##[error]Process completed with exit code 1.'),
  `${JOB}\tRun Playwright specs\t##[notice]  2 failed`,
  row(WIN, '  1 failed', `﻿${STAMP}`),
  row(WIN, test('Google Chrome', 'e2e\\sponge-tool.spec.ts:886:3', 'Sponge tool › renders exactly Mode, Flow (1.2s)')),
  row(WIN, '    Error: one checkbox: Vibrance'),
  row(WIN, '    Error: one checkbox: Vibrance'),
  row(WIN, '  400 passed (20m)'),
].join('\n');
const JOB_API_LOG = PLAYWRIGHT_LOG.split('\n')
  .map((line) => line.split('\t').slice(2).join('\t'))
  .join('\n');

const vitestRow = (job, message) => `${job}\tRun script unit tests\t${STAMP}${message}`;
const VITEST_LOG = [
  vitestRow(
    'Windows platform tests',
    '\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m scripts/__tests__/drive-fetch.test.mjs\u001b[2m > \u001b[22mcopyFromDrive\u001b[2m > \u001b[22mrefuses to overwrite unless forced'
  ),
  vitestRow(
    'Windows platform tests',
    '\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m scripts/__tests__/drive-fetch.test.mjs\u001b[2m > \u001b[22mcopyFromDrive\u001b[2m > \u001b[22mrefuses to overwrite unless forced'
  ),
].join('\n');

describe('failureKey', () => {
  it('drops line and column, normalises Windows separators, and drops a duration suffix', () => {
    expect(failureKey('e2e\\sponge-tool.spec.ts:886:3', 'Sponge tool › renders (1.2s)')).toBe(
      'e2e/sponge-tool.spec.ts › Sponge tool › renders'
    );
    expect(failureKey('e2e/a.spec.ts:10:1', 'x (350ms)')).toBe('e2e/a.spec.ts › x');
  });

  it('is the same key when the test only moved to another line', () => {
    expect(failureKey('e2e/a.spec.ts:10:3', 't', 'P')).toBe(failureKey('e2e/a.spec.ts:99:3', 't', 'P'));
  });

  it('keeps the project, so one test failing in two browsers is two failures', () => {
    expect(failureKey('f', 't', 'chromium')).not.toBe(failureKey('f', 't', 'firefox'));
  });

  it('never truncates: titles sharing a long prefix stay distinct', () => {
    const prefix = 'x'.repeat(300);
    expect(failureKey('f', `${prefix} first`)).not.toBe(failureKey('f', `${prefix} second`));
  });
});

describe('extractFailures: Playwright', () => {
  it('reads failures and flaky passes from the summary, once each, with the project in the key', () => {
    const { failed, flaky } = extractFailures(PLAYWRIGHT_LOG);
    expect(failed).toEqual([
      '[Google Chrome] e2e/selection-gestures.spec.ts › Selection tools › Enter closes a polygonal lasso',
      '[Google Chrome] e2e/sponge-tool.spec.ts › Sponge tool › renders exactly Mode, Flow',
    ]);
    expect(flaky).toEqual(['[Google Chrome] e2e/responsive-shell.spec.ts › Mobile shell › leaving the mobile band']);
  });

  it('keeps each job its own section, so a heading in one job does not classify another', () => {
    const log = [
      row(JOB, '  1 flaky'),
      row(WIN, '  1 failed'),
      row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a')),
      row(WIN, test('P', 'e2e/b.spec.ts:1:1', 'b')),
    ].join('\n');
    const { failed, flaky } = extractFailures(log);
    expect(flaky).toEqual(['[P] e2e/a.spec.ts › a']);
    expect(failed).toEqual(['[P] e2e/b.spec.ts › b']);
  });

  it('does not take a test line outside a failed or flaky section as a failure', () => {
    const log = [row(JOB, '  407 passed (26.9m)'), row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a'))].join('\n');
    expect(extractFailures(log)).toMatchObject({ failed: [], flaky: [] });
  });

  it('counts an interrupted run as failed', () => {
    const log = [row(JOB, '  1 interrupted'), row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a'))].join('\n');
    expect(extractFailures(log).failed).toEqual(['[P] e2e/a.spec.ts › a']);
  });

  it('ignores a "did not run" section', () => {
    const log = [row(JOB, '  3 did not run'), row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a'))].join('\n');
    expect(extractFailures(log).failed).toEqual([]);
  });

  it('ends a section at a "passed" heading', () => {
    const log = [
      row(JOB, '  1 failed'),
      row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a')),
      row(JOB, '  9 passed (1m)'),
      row(JOB, test('P', 'e2e/b.spec.ts:1:1', 'b')),
    ].join('\n');
    expect(extractFailures(log).failed).toEqual(['[P] e2e/a.spec.ts › a']);
  });

  it('ends a section at the first line that is not a test, even with no "passed" line after', () => {
    const log = [
      row(JOB, '  1 failed'),
      row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a')),
      row(JOB, 'Some other output'),
      row(JOB, test('P', 'e2e/stray.spec.ts:1:1', 'stray')),
    ].join('\n');
    expect(extractFailures(log).failed).toEqual(['[P] e2e/a.spec.ts › a']);
  });

  it('reads a line stamped with a byte-order mark', () => {
    const log = [row(JOB, '  1 failed', `﻿${STAMP}`), row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a'), `﻿${STAMP}`)].join(
      '\n'
    );
    expect(extractFailures(log).failed).toEqual(['[P] e2e/a.spec.ts › a']);
  });

  it('keeps one test failing in two projects as two failures', () => {
    const log = [
      row(JOB, '  2 failed'),
      row(JOB, test('chromium', 'e2e/a.spec.ts:1:1', 'a')),
      row(JOB, test('firefox', 'e2e/a.spec.ts:1:1', 'a')),
    ].join('\n');
    expect(extractFailures(log).failed).toHaveLength(2);
  });

  it('never lists a test as both failed and flaky', () => {
    const log = [
      row(JOB, '  1 failed'),
      row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a')),
      row(JOB, '  1 flaky'),
      row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a')),
    ].join('\n');
    const { failed, flaky } = extractFailures(log);
    expect(failed).toEqual(['[P] e2e/a.spec.ts › a']);
    expect(flaky).toEqual([]);
  });

  it('records which jobs produced a failing test, and not those with only flaky ones', () => {
    const log = [
      row(JOB, '  1 flaky'),
      row(JOB, test('P', 'e2e/a.spec.ts:1:1', 'a')),
      row(WIN, '  1 failed'),
      row(WIN, test('P', 'e2e/b.spec.ts:1:1', 'b')),
    ].join('\n');
    expect(extractFailures(log).jobsWithTests).toEqual([WIN]);
  });
});

describe('extractFailures: vitest and the rest', () => {
  it('reads FAIL lines through colour codes and de-duplicates them', () => {
    expect(extractFailures(VITEST_LOG).failed).toEqual([
      'scripts/__tests__/drive-fetch.test.mjs › copyFromDrive › refuses to overwrite unless forced',
    ]);
  });

  it('keeps titles that share a long prefix apart', () => {
    const prefix = `describe name ${'long '.repeat(40)}`;
    const log = [
      vitestRow('J', ` FAIL  a.test.ts > ${prefix} > opens the first flyout`),
      vitestRow('J', ` FAIL  a.test.ts > ${prefix} > opens the second flyout`),
    ].join('\n');
    expect(extractFailures(log).failed).toHaveLength(2);
  });

  it('reads a suite that failed to load as a failure of the file', () => {
    const log = vitestRow('J', ' FAIL  src/broken.test.ts [ src/broken.test.ts ]');
    expect(extractFailures(log).failed).toEqual(['src/broken.test.ts › (suite failed to load)']);
  });

  it('reads the project from a workspace FAIL line', () => {
    const log = vitestRow('J', ' FAIL  |unit| src/a.test.ts > does a thing');
    expect(extractFailures(log).failed).toEqual(['[unit] src/a.test.ts › does a thing']);
  });

  it('reads an unhandled-errors banner as a failure of its job', () => {
    const log = vitestRow('Unit job', '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯');
    expect(extractFailures(log).failed).toEqual(['Unit job › (unhandled error reported)']);
  });

  it('counts the most common error lines and ignores the exit-code line', () => {
    const { causes } = extractFailures(PLAYWRIGHT_LOG);
    expect(causes[0]).toEqual(['one checkbox: Vibrance', 2]);
    expect(causes.map(([text]) => text).join('|')).not.toContain('Process completed');
  });

  it('is empty for an empty log', () => {
    expect(extractFailures('')).toEqual({
      failed: [],
      flaky: [],
      causes: [],
      jobsWithTests: [],
      jobNamesByFailure: {},
    });
  });
});

describe('compareFailures', () => {
  it('classes each failure as new, common or fixed', () => {
    expect(compareFailures(['a', 'b'], ['b', 'c'])).toEqual({ added: ['a'], common: ['b'], fixed: ['c'] });
  });
});

describe('summarizeJobs', () => {
  it('flags a skipped gate job, as a draft pull request run has', () => {
    const job = (name, conclusion) => ({ name, status: 'completed', conclusion });
    expect(summarizeJobs([job('ci', 'skipped'), job('CI checks', 'success')]).gateSkipped).toBe(true);
    expect(summarizeJobs([job('ci', 'success'), job('unit', 'skipped')]).gateSkipped).toBeUndefined();
  });

  it('counts green and skipped jobs as fine and names the rest', () => {
    const summary = summarizeJobs([
      { name: 'a', conclusion: 'success', status: 'completed' },
      { name: 'b', conclusion: 'skipped', status: 'completed' },
      { name: 'c   d', conclusion: 'failure', status: 'completed' },
      { name: 'e', conclusion: null, status: 'in_progress' },
    ]);
    expect(summary).toEqual({ ok: 2, running: 1, bad: ['failure c d'], badNames: ['c d'] });
  });

  it('counts a job without a conclusion as running, not red, whether gh gives null or an empty string', () => {
    const summary = summarizeJobs([
      { name: 'a', conclusion: '', status: 'in_progress' },
      { name: 'b', conclusion: null, status: 'queued' },
      { name: 'c', conclusion: 'cancelled', status: 'completed' },
    ]);
    expect(summary).toMatchObject({ ok: 0, running: 2, bad: ['cancelled c'] });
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
const failures = (failed = [], flaky = [], jobsWithTests = [], causes = [], jobNamesByFailure = {}) => ({
  failed,
  flaky,
  causes,
  jobsWithTests,
  jobNamesByFailure,
});
const jobs = (...names) => ({ ok: 5, running: 0, bad: names.map((name) => `failure ${name}`), badNames: names });
/** Complete evidence for one failing test: what makes a common name a common failure. */
const cause = (testKey, over = {}) => ({
  jobId: 1,
  jobName: 'job one',
  environment: 'job one',
  testKey,
  stepId: null,
  errorClass: 'AssertionError',
  message: 'AssertionError: expected 1 to be 2',
  frame: { file: 'src/a.test.ts', fn: null, source: 'expect(count).toBe(2);' },
  evidenceLines: { start: 1, end: 9 },
  attribution: 'test',
  truncated: false,
  ...over,
});
/** @param {object} [over] */
const reading = (over = {}) => ({
  run: run(2, 'b'.repeat(40)),
  head: failures(),
  jobs: jobs(),
  logStatus: 'none-needed',
  ...over,
});

describe('assess: one condition at a time', () => {
  const green = reading({ run: run(1, 'a', 'success') });

  it('accepts a green completed run', () => {
    expect(assess(green)).toEqual({ acceptable: true, reasons: [] });
  });

  it('refuses a run that is not completed, even if its conclusion looks green', () => {
    const verdict = assess(reading({ run: run(1, 'a', 'success', 'in_progress') }));
    expect(verdict.acceptable).toBe(false);
    expect(verdict.reasons.join()).toContain('not completed');
  });

  it('refuses a run that lists no jobs, with or without a base', () => {
    const none = { ok: 0, running: 0, bad: [], badNames: [] };
    const base = reading({ run: run(1, 'a'), jobs: jobs('j') });
    for (const conclusion of ['startup_failure', 'failure', 'success']) {
      const head = reading({ run: run(2, 'b', conclusion), jobs: none });
      expect(assess(head).reasons).toContain('the run lists no jobs');
      expect(assess(head, base).reasons).toContain('the run lists no jobs');
    }
    expect(assess(reading({ run: run(2, 'b'), jobs: jobs('j') }), reading({ jobs: none })).reasons.join()).toContain(
      'base run lists no jobs'
    );
  });

  it('refuses a red head or base whose jobs are all green, even against a base', () => {
    const red = reading({ run: run(2, 'b'), jobs: jobs('j') });
    const unexplained = reading({ run: run(1, 'a'), jobs: jobs() });
    expect(assess(unexplained, red).reasons.join()).toContain('the run concluded failure but none of its jobs is red');
    expect(assess(red, unexplained).reasons.join()).toContain('base run concluded failure but none of its jobs is red');
  });

  it('refuses a red run when there is no base', () => {
    expect(assess(reading({ run: run(1, 'a', 'failure'), jobs: jobs('j') })).reasons.join()).toContain(
      'concluded failure'
    );
  });

  it.each(['partial', 'missing'])('refuses a run whose failed log was %s', (logStatus) => {
    const verdict = assess(reading({ run: run(1, 'a', 'success'), logStatus }));
    expect(verdict.acceptable).toBe(false);
    expect(verdict.reasons.join()).toContain(logStatus);
  });

  describe('against a base', () => {
    const evidence = [cause('t1')];
    const shared = { head: failures(['t1']), jobs: jobs('job one'), logStatus: 'ok', evidence };
    const base = reading({ run: run(1, 'a'), ...shared });
    const same = reading({ run: run(2, 'b'), ...shared });

    it('accepts a red run whose every failure and red job is also on the base', () => {
      expect(assess(same, base)).toEqual({ acceptable: true, reasons: [] });
    });

    it('refuses a common test or red job that has no evidence at all', () => {
      expect(assess({ ...same, evidence: undefined }, base).reasons).toEqual([
        '2 failure(s) have no complete cause to compare',
      ]);
      expect(assess(same, { ...base, evidence: undefined }).acceptable).toBe(false);
    });

    it('needs no evidence from a green run, whatever the base', () => {
      const green = reading({ run: run(3, 'c', 'success') });
      expect(assess(green, base)).toEqual({ acceptable: true, reasons: [] });
      expect(assess(green, { ...base, evidence: undefined }).acceptable).toBe(true);
    });

    it.each(['in_progress', 'queued', undefined])(
      'refuses a base with status %s even when failures match',
      (status) => {
        const unfinished = { ...base, run: { ...base.run, status, conclusion: null } };
        expect(assess(same, unfinished).acceptable).toBe(false);
        expect(formatBrief({ head: same, base: unfinished })).toContain('not completed');
      }
    );

    it('refuses a new failing test when every red job was already red', () => {
      const verdict = assess({ ...same, head: failures(['t1', 't2']) }, base);
      expect(verdict.acceptable).toBe(false);
      expect(verdict.reasons).toEqual(['1 failure(s) are not on the base']);
    });

    it('refuses a newly red job when no new test failure was parsed', () => {
      const verdict = assess({ ...same, jobs: jobs('job one', 'job two') }, base);
      expect(verdict.acceptable).toBe(false);
      expect(verdict.reasons).toEqual(['1 job(s) are red here but not on the base']);
    });

    it('does not call a cancelled job a new red job and marks the run incomplete', () => {
      const head = {
        ...same,
        jobs: { ok: 4, running: 0, bad: ['cancelled e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };

      expect(assess(head, base)).toEqual({
        acceptable: false,
        reasons: ['1 job(s) were cancelled; evidence is incomplete'],
      });
      expect(formatBrief({ head, base })).toContain('jobs red here but not on the base: 0');
    });

    it('does not call a timed-out head job new and marks its evidence incomplete', () => {
      const head = {
        ...same,
        run: run(2, 'b'.repeat(40), 'timed_out'),
        jobs: { ok: 4, running: 0, bad: ['timed_out e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };

      expect(assess(head, base)).toEqual({
        acceptable: false,
        reasons: ['1 job(s) timed out; evidence is incomplete'],
      });
      expect(formatBrief({ head, base })).toContain('jobs red here but not on the base: 0');
    });

    it('marks a timed-out workflow incomplete even when the jobs API has no timed-out job', () => {
      const head = { ...same, run: run(2, 'b'.repeat(40), 'timed_out') };

      expect(assess(head, base)).toEqual({
        acceptable: false,
        reasons: ['the run concluded timed_out; evidence is incomplete'],
      });
    });

    it('does not call head-only failures new when the base run timed out without an interrupted job row', () => {
      const timedOutBase = {
        ...base,
        run: run(1, 'a', 'timed_out'),
        head: failures(),
        jobs: { ok: 5, running: 0, bad: [], badNames: [] },
      };
      const head = {
        ...same,
        head: failures(['t2'], [], [], [], { t2: ['job two'] }),
        jobs: summarizeJobs([{ name: 'job two', conclusion: 'failure', status: 'completed' }]),
      };

      expect(assess(head, timedOutBase)).toEqual({
        acceptable: false,
        reasons: [
          'the base run concluded timed_out; comparison is incomplete',
          '1 job(s) could not be compared to the base',
        ],
      });
      const brief = formatBrief({ head, base: timedOutBase });
      expect(brief).toContain('NEW 0, COMMON 0, ABSENT 0, UNCOMPARED 1');
      expect(brief).toContain('UNCOMPARED t2');
      expect(brief).toContain('jobs red here but not on the base: 0');
    });

    it('does not call a prior failure fixed when the head run timed out without an interrupted job row', () => {
      const timedOutHead = {
        ...same,
        run: run(2, 'b'.repeat(40), 'timed_out'),
        head: failures(),
        jobs: { ok: 5, running: 0, bad: [], badNames: [] },
      };
      const failedBase = {
        ...base,
        head: failures(['t1']),
        jobs: { ok: 5, running: 0, bad: [], badNames: [] },
      };

      expect(assess(timedOutHead, failedBase)).toEqual({
        acceptable: false,
        reasons: ['the run concluded timed_out; evidence is incomplete'],
      });
      expect(formatBrief({ head: timedOutHead, base: failedBase })).toContain(
        'NEW 0, COMMON 0, ABSENT 0, UNCOMPARED 1'
      );
    });

    it('does not call a prior failure fixed when its matching head job timed out', () => {
      const interruptedJob = 'e2e (macos shard 1)';
      const timedOutHead = {
        ...same,
        jobs: {
          ok: 4,
          running: 0,
          bad: [`timed_out ${interruptedJob}`],
          badNames: [interruptedJob],
        },
        head: failures(),
      };
      const failedBase = {
        ...base,
        head: failures(['t1'], [], [], [], { t1: [interruptedJob] }),
        jobs: {
          ok: 4,
          running: 0,
          bad: [`failure ${interruptedJob}`],
          badNames: [interruptedJob],
        },
      };

      expect(assess(timedOutHead, failedBase)).toEqual({
        acceptable: false,
        reasons: ['1 job(s) timed out; evidence is incomplete'],
      });
      expect(formatBrief({ head: timedOutHead, base: failedBase })).toContain(
        'NEW 0, COMMON 0, ABSENT 0, UNCOMPARED 1'
      );
    });

    it('compares incomplete E2E shards as one job family when a failure moves shards', () => {
      const baseShard = 'e2e (macos, macos-latest, 1, 2, 40, npm run test:e2e:install)';
      const headShard = 'e2e (macos, macos-latest, 2, 2, 40, npm run test:e2e:install)';
      const failedBase = {
        ...base,
        head: failures(['t2'], [], [], [], { t2: [baseShard] }),
        jobs: { ok: 4, running: 0, bad: [`failure ${baseShard}`], badNames: [baseShard] },
      };
      const timedOutHead = {
        ...same,
        head: failures(),
        jobs: { ok: 4, running: 0, bad: [`timed_out ${headShard}`], badNames: [headShard] },
      };

      expect(formatBrief({ head: timedOutHead, base: failedBase })).toContain(
        'NEW 0, COMMON 0, ABSENT 0, UNCOMPARED 1'
      );

      const cancelledBase = {
        ...base,
        head: failures(),
        jobs: { ok: 4, running: 0, bad: [`cancelled ${baseShard}`], badNames: [baseShard] },
      };
      const failingHead = {
        ...same,
        head: failures(['t2'], [], [], [], { t2: [headShard] }),
      };

      expect(formatBrief({ head: failingHead, base: cancelledBase })).toContain(
        'NEW 0, COMMON 0, ABSENT 0, UNCOMPARED 1'
      );
    });

    it('refuses to compare against a base with a cancelled job', () => {
      const cancelledBase = {
        ...base,
        head: failures(),
        jobs: { ok: 4, running: 0, bad: ['cancelled e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };
      const completeHead = {
        ...same,
        head: failures(),
        jobs: { ok: 4, running: 0, bad: ['failure e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };

      expect(assess(completeHead, cancelledBase)).toEqual({
        acceptable: false,
        reasons: [
          'the base has 1 cancelled job(s); comparison is incomplete',
          '1 job(s) could not be compared to the base',
        ],
      });
      expect(formatBrief({ head: completeHead, base: cancelledBase })).toContain(
        'jobs red here but not on the base: 0'
      );
    });

    it('does not call a failure from the matching timed-out base job new', () => {
      const timedOutBase = {
        ...base,
        head: failures(),
        jobs: { ok: 4, running: 0, bad: ['timed_out e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };
      const head = {
        ...same,
        head: failures(['t2'], [], [], [], { t2: ['e2e (macos shard 1)'] }),
        jobs: { ok: 4, running: 0, bad: ['failure e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };

      expect(assess(head, timedOutBase)).toEqual({
        acceptable: false,
        reasons: [
          'the base has 1 timed-out job(s); comparison is incomplete',
          '1 job(s) could not be compared to the base',
        ],
      });
      const brief = formatBrief({ head, base: timedOutBase });
      expect(brief).toContain('NEW 0, COMMON 0, ABSENT 0, UNCOMPARED 1');
      expect(brief).toContain('jobs red here but not on the base: 0');
    });

    it('does not call test failures from a cancelled base job new', () => {
      const cancelledName = `e2e   (macos shard 1) ${'matrix   configuration '.repeat(5)}`;
      const normalizedCancelledName = cancelledName.replace(/\s+/g, ' ').trim();
      const cancelledBase = {
        ...base,
        jobs: summarizeJobs([{ name: cancelledName, conclusion: 'cancelled', status: 'completed' }]),
      };
      const head = {
        ...same,
        head: failures(['t1', 't2'], [], [], [], { t2: [normalizedCancelledName] }),
        jobs: summarizeJobs([{ name: cancelledName, conclusion: 'failure', status: 'completed' }]),
      };

      expect(cancelledBase.jobs.badNames).toEqual([normalizedCancelledName]);
      expect(cancelledBase.jobs.bad[0]).not.toContain(normalizedCancelledName);
      expect(assess(head, cancelledBase)).toEqual({
        acceptable: false,
        reasons: [
          'the base has 1 cancelled job(s); comparison is incomplete',
          '1 job(s) could not be compared to the base',
        ],
      });
      const brief = formatBrief({ head, base: cancelledBase });
      expect(brief).toContain('NEW 0, COMMON 1, ABSENT 0, UNCOMPARED 1');
      expect(brief).toContain('UNCOMPARED t2');
      expect(brief).toContain('jobs red here but not on the base: 0');
      expect(brief).toContain('jobs UNCOMPARED with the base: 1 (e2e (macos shard 1) matrix configuration');
    });

    it('still reports failures from head jobs whose matching base jobs were not cancelled', () => {
      const cancelledBase = {
        ...base,
        jobs: { ok: 4, running: 0, bad: ['cancelled e2e (macos shard 1)'], badNames: ['e2e (macos shard 1)'] },
      };
      const head = {
        ...same,
        head: failures(['t1', 't2'], [], [], [], { t2: ['unit tests'] }),
        jobs: { ok: 4, running: 0, bad: [], badNames: [] },
      };

      expect(assess(head, cancelledBase).reasons).toEqual([
        'the base has 1 cancelled job(s); comparison is incomplete',
        '1 failure(s) are not on the base',
      ]);
      expect(formatBrief({ head, base: cancelledBase })).toContain('NEW 1, COMMON 1, ABSENT 0, UNCOMPARED 0');
    });

    it('matches cancelled-job provenance at and beyond the 70-character display limit', () => {
      const names = ['e'.repeat(70), 'm'.repeat(70) + 'x', 'w'.repeat(69) + ' tail'];
      const cancelledBase = {
        ...base,
        head: failures(['shared']),
        jobs: summarizeJobs(names.map((name) => ({ name, conclusion: 'cancelled', status: 'completed' }))),
      };
      const head = {
        ...same,
        head: failures(['shared', 'exact-limit', 'over-limit', 'whitespace-boundary'], [], [], [], {
          'exact-limit': [names[0]],
          'over-limit': [names[1]],
          'whitespace-boundary': [names[2]],
        }),
        jobs: summarizeJobs(names.map((name) => ({ name, conclusion: 'failure', status: 'completed' }))),
      };

      expect(cancelledBase.jobs.bad[0]).toBe('cancelled ' + names[0]);
      expect(cancelledBase.jobs.bad[1]).toBe('cancelled ' + names[1].slice(0, 70));
      expect(cancelledBase.jobs.bad[2]).toBe('cancelled ' + names[2].slice(0, 70));
      expect(assess(head, cancelledBase).reasons).toContain('3 job(s) could not be compared to the base');
      const brief = formatBrief({ head, base: cancelledBase });
      expect(brief).toContain('NEW 0, COMMON 1, ABSENT 0, UNCOMPARED 3');
      expect(brief).toContain('jobs red here but not on the base: 0');
      expect(brief).toContain('jobs UNCOMPARED with the base: 3');
    });

    it('does not use a truncated display name as exact identity when full job names are absent', () => {
      const prefix = 'x'.repeat(70);
      const cancelledBase = {
        ...base,
        head: failures(['common']),
        jobs: { ok: 0, running: 0, bad: [`cancelled ${prefix}`] },
      };
      const head = {
        ...same,
        head: failures(['common', 'same-prefix-different-job'], [], [], [], {
          'same-prefix-different-job': [`${prefix} a different job`],
        }),
        jobs: summarizeJobs([{ name: `${prefix} a different job`, conclusion: 'failure', status: 'completed' }]),
      };

      const brief = formatBrief({ head, base: cancelledBase });
      expect(brief).toContain('NEW 0, COMMON 1, ABSENT 0, UNCOMPARED 1');
      expect(brief).toContain('UNCOMPARED same-prefix-different-job');
      expect(brief).toContain('jobs red here but not on the base: 0');
      expect(brief).toContain('jobs UNCOMPARED with the base: 1');
    });

    it('does not call different full job names NEW when their displayed prefixes collide', () => {
      const prefix = 'z'.repeat(70);
      const baseName = `${prefix} base suffix`;
      const headName = `${prefix} head suffix`;
      const failedBase = {
        ...base,
        head: failures(),
        jobs: summarizeJobs([{ name: baseName, conclusion: 'failure', status: 'completed' }]),
      };
      const failedHead = {
        ...same,
        head: failures(),
        jobs: summarizeJobs([{ name: headName, conclusion: 'failure', status: 'completed' }]),
      };

      expect(assess(failedHead, failedBase).reasons).toContain('1 job(s) could not be compared to the base');
      const brief = formatBrief({ head: failedHead, base: failedBase });
      expect(brief).toContain('jobs red here but not on the base: 0');
      expect(brief).toContain('jobs UNCOMPARED with the base: 1');
    });

    it('does not trust same-prefix full names when duplicate display prefixes make alignment ambiguous', () => {
      const prefix = 'y'.repeat(70);
      const cancelledBase = {
        ...base,
        head: failures(['common']),
        jobs: {
          ok: 0,
          running: 0,
          bad: [`cancelled ${prefix}`, `failure ${prefix}`],
          badNames: [`${prefix} right`, `${prefix} left`],
        },
      };
      const head = {
        ...same,
        head: failures(['common', 'same-prefix-source'], [], [], [], {
          'same-prefix-source': [`${prefix} right`],
        }),
        jobs: summarizeJobs([{ name: `${prefix} right`, conclusion: 'failure', status: 'completed' }]),
      };

      const brief = formatBrief({ head, base: cancelledBase });
      expect(brief).toContain('NEW 0, COMMON 1, ABSENT 0, UNCOMPARED 1');
      expect(brief).toContain('jobs UNCOMPARED with the base: 1');
      expect(brief).not.toContain('jobs red here but not on the base: 1');
    });

    it('does not trust a full job name that disagrees with the displayed summary', () => {
      const cancelledBase = {
        ...base,
        jobs: { ok: 4, running: 0, bad: ['cancelled e2e (macos shard 1)'], badNames: ['unit tests'] },
      };
      const head = {
        ...same,
        head: failures(['t1', 't2'], [], [], [], { t2: ['unit tests'] }),
        jobs: { ok: 4, running: 0, bad: [], badNames: [] },
      };

      expect(assess(head, cancelledBase).reasons).toContain('1 failure(s) are not on the base');
      expect(formatBrief({ head, base: cancelledBase })).toContain('NEW 1, COMMON 1, ABSENT 0, UNCOMPARED 0');

      const wrongLengthBase = {
        ...base,
        jobs: {
          ok: 4,
          running: 0,
          bad: ['cancelled e2e (macos shard 1)'],
          badNames: ['unit tests', 'extra job name'],
        },
      };
      expect(assess(head, wrongLengthBase).reasons).toContain('1 failure(s) are not on the base');
      expect(formatBrief({ head, base: wrongLengthBase })).toContain('NEW 1, COMMON 1, ABSENT 0, UNCOMPARED 0');
    });

    it('keeps a test new when it fails in both cancelled and comparable head jobs', () => {
      const cancelledName = 'e2e (macos shard 1)';
      const cancelledBase = {
        ...base,
        jobs: { ok: 4, running: 0, bad: [`cancelled ${cancelledName}`], badNames: [cancelledName] },
      };
      const head = {
        ...same,
        head: failures(['t1', 't2'], [], [], [], { t2: [cancelledName, 'unit tests'] }),
        jobs: { ok: 4, running: 0, bad: [], badNames: [] },
      };

      expect(assess(head, cancelledBase).reasons).toContain('1 failure(s) are not on the base');
      expect(formatBrief({ head, base: cancelledBase })).toContain('NEW 1, COMMON 1, ABSENT 0, UNCOMPARED 0');
    });

    it('refuses when the base log was not fully read, because the comparison cannot be trusted', () => {
      const verdict = assess(same, { ...base, logStatus: 'partial' });
      expect(verdict.acceptable).toBe(false);
      expect(verdict.reasons.join()).toContain("base's failed log");
    });

    it('refuses an incomplete head run even when nothing differs', () => {
      expect(assess({ ...same, run: run(2, 'b', null, 'in_progress') }, base).acceptable).toBe(false);
    });
  });
});

describe('formatBrief', () => {
  const head = reading({
    run: run(2, 'b'.repeat(40)),
    head: failures(['t1', 't2'], ['fl'], ['job one'], [['boom', 3]]),
    jobs: jobs('job one', 'job two'),
    logStatus: 'ok',
  });
  const base = reading({
    run: run(1, 'a'.repeat(40)),
    head: failures(['t1', 't3']),
    jobs: jobs('job one'),
    logStatus: 'ok',
  });

  it('puts the verdict on the second line, before any list', () => {
    const lines = formatBrief({ head, base }).split('\n');
    expect(lines[0]).toBe('run 2 CI push bbbbbbbbb completed/failure');
    expect(lines[1]).toMatch(/^verdict: NOT ACCEPTABLE \(/);
  });

  it('says a red run that is only acceptable against a base is still red', () => {
    const same = reading({
      run: run(2, 'b'.repeat(40)),
      head: failures(['t1']),
      jobs: jobs('job one'),
      logStatus: 'ok',
      evidence: [cause('t1')],
    });
    const sameBase = reading({
      run: run(1, 'a'.repeat(40)),
      head: failures(['t1']),
      jobs: jobs('job one'),
      logStatus: 'ok',
      evidence: [cause('t1')],
    });
    expect(formatBrief({ head: same, base: sameBase }).split('\n')[1]).toMatch(
      /^verdict: ACCEPTABLE AS BASELINE \(still red/
    );
    expect(formatBrief({ head: reading({ run: run(3, 'c', 'success') }) }).split('\n')[1]).toBe('verdict: ACCEPTABLE');
  });

  it('lists failures plainly without a base', () => {
    const text = formatBrief({ head });
    expect(text).toContain('jobs: 5 ok, 2 not ok:');
    expect(text).toContain('  FAIL  t1');
    expect(text).toContain('  flaky fl');
    expect(text).toContain('common errors: 3x boom');
  });

  it('redacts secret-like values extracted from CI error lines', () => {
    const secret = 'ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLM';
    const secretHead = reading({
      head: extractFailures(`job\tstep\tError: token=${secret}`),
      jobs: jobs('job'),
      logStatus: 'ok',
    });

    const text = formatBrief({ head: secretHead });

    expect(text).toContain('token=[REDACTED]');
    expect(text).not.toContain(secret);

    const truncated = formatBrief({
      head: { ...secretHead, run: { ...secretHead.run, workflowName: `CI token=${secret}` } },
      maxLines: 5,
    });
    expect(truncated.split('\n')).toHaveLength(5);
    expect(truncated).not.toContain(secret);
  });

  it('classes failures against a base, lists NEW before COMMON, and counts but does not list ABSENT', () => {
    const text = formatBrief({ head, base });
    expect(text).toContain('NEW 1, COMMON 1, ABSENT 1, UNCOMPARED 0 (by name; absent is not proof of a fix)');
    expect(text.indexOf('NEW    t2')).toBeLessThan(text.indexOf('COMMON t1'));
    expect(text).not.toContain('t3');
    expect(text).toContain('jobs red here but not on the base: 1 (job two)');
  });

  it('names red jobs with no parsed failure, because their cause must be read by hand', () => {
    expect(formatBrief({ head, base })).toContain(
      'no failing test parsed for 1 red job(s), read their logs by hand: job two'
    );
  });

  it('warns loudly when a log was only partly read', () => {
    const text = formatBrief({ head: { ...head, logStatus: 'partial' }, base });
    expect(text).toContain('WARNING: failed log partial for this run');
    expect(text).toContain('NOT ACCEPTABLE');
  });

  it('caps long lists and says how many it left out', () => {
    const many = reading({
      head: failures(
        Array.from({ length: 40 }, (_, i) => `t${String(i).padStart(2, '0')}`),
        [],
        [],
        []
      ),
      jobs: jobs('j'),
      logStatus: 'ok',
    });
    const text = formatBrief({ head: many, maxLines: 80 });
    expect(text).toContain('FAIL  ... 25 more');
  });

  it('truncates to the line budget but keeps the verdict, which comes first', () => {
    const many = reading({
      head: failures(Array.from({ length: 12 }, (_, i) => `t${i}`)),
      jobs: jobs('j'),
      logStatus: 'ok',
    });
    const lines = formatBrief({ head: many, maxLines: 6 }).split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[1]).toMatch(/^verdict:/);
    expect(lines.at(-1)).toMatch(/more lines dropped/);
  });

  it('shortens a very long title for display only', () => {
    const long = reading({ head: failures(['x'.repeat(400)]), jobs: jobs('j'), logStatus: 'ok' });
    const line = formatBrief({ head: long })
      .split('\n')
      .find((l) => l.includes('FAIL'));
    expect(line.length).toBeLessThan(170);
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

  it('reads an attempt for the run and for the base', () => {
    expect(parseArgs(['abc', '--attempt', '1', '--base', 'def', '--base-attempt', '12'])).toMatchObject({
      attempt: 1,
      baseAttempt: 12,
    });
  });

  it.each([
    [['a', '--attempt']],
    [['a', '--attempt', '0']],
    [['a', '--attempt', '1.5']],
    [['a', '--attempt', '']],
    [['a', '--base', 'b', '--base-attempt', 'x']],
    [['a', '--base-attempt', '1']],
  ])('refuses the attempt selection %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(/attempt/);
  });

  it.each([[[]], [['a', 'b']], [['a', '--nope']], [['a', '--max', '2']], [['a', '--repo', 'bad repo']]])(
    'refuses %j',
    (argv) => {
      expect(() => parseArgs(argv)).toThrow();
    }
  );
});

/**
 * Serves a `{ ...run, jobs }` fixture in the two shapes the reader asks for: run metadata from
 * `gh run view`, and the job inventory from the REST attempt endpoint. A fixture states only what
 * its test is about, so the identity of the requested run is filled in here; the identity checks
 * have their own strict fake in `attemptGh`.
 */
function serveView(args, stdout) {
  const { jobs: jobList = [], ...viewed } = JSON.parse(stdout);
  const headSha = String(viewed.headSha).padEnd(40, '0');
  if (isView(args)) return JSON.stringify({ attempt: 1, ...viewed, databaseId: Number(args[2]), headSha });
  const [runPath, id] = /^\/repos\/.+\/runs\/(\d+)/.exec(args[1]);
  const runId = Number(id);
  return JSON.stringify({
    total_count: jobList.length,
    jobs: jobList.map(({ databaseId, ...job }, index) => ({
      id: databaseId ?? index + 1,
      run_id: runId,
      run_url: `https://api.github.com${runPath}`,
      run_attempt: 1,
      head_sha: headSha,
      ...job,
    })),
  });
}

/** A fake `gh`: routes by the call's shape and records every call. */
function fakeGh(routes) {
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    for (const [match, reply] of routes) {
      const served = match === isView && isJobs(args);
      if (!served && !match(args)) continue;
      const result = typeof reply === 'function' ? reply(args) : { status: 0, stderr: '', stdout: reply };
      return match === isView ? { ...result, stdout: serveView(args, result.stdout) } : result;
    }
    return { status: 1, stderr: 'no route', stdout: '' };
  };
  return { runGh, calls };
}
const isList = (a) => a[1] === 'list';
const isLog = (a) => a[0] === 'api' && a[1] === '--allow-escape-sequences' && a[2]?.includes('/actions/jobs/');
const isView = (a) => a[1] === 'view' && a.includes('--json');
const isJobs = (a) => a[0] === 'api' && /\/attempts\/\d+\/jobs\?/.test(a[1]);
const viewOf = (r, jobList) => JSON.stringify({ ...r, jobs: jobList });
const redJob = [{ databaseId: 456, name: 'e2e', conclusion: 'failure', status: 'completed' }];
const greenJob = [{ name: 'e2e', conclusion: 'success', status: 'completed' }];

describe('resolveRun', () => {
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
    expect(resolveRun('a'.repeat(40), 'o/r', fakeGh([[isList, listed]]).runGh).databaseId).toBe(2);
  });

  it('prefers a push run over a newer non-push CI run', () => {
    const listed = JSON.stringify([
      { databaseId: 1, workflowName: 'CI', event: 'push', createdAt: '2026-12-09T10:00:00Z' },
      { databaseId: 2, workflowName: 'CI', event: 'pull_request', createdAt: '2026-12-09T11:00:00Z' },
    ]);
    expect(resolveRun('a'.repeat(40), 'o/r', fakeGh([[isList, listed]]).runGh).databaseId).toBe(1);
  });

  it('falls back to a non-push CI run when there is no push run', () => {
    const listed = JSON.stringify([
      { databaseId: 7, workflowName: 'CI', event: 'workflow_dispatch', createdAt: '2026-12-09T10:00:00Z' },
    ]);
    expect(resolveRun('a'.repeat(40), 'o/r', fakeGh([[isList, listed]]).runGh).databaseId).toBe(7);
  });

  it('says so when no CI run exists for a sha, including when only other workflows ran', () => {
    expect(() => resolveRun('a'.repeat(40), 'o/r', fakeGh([[isList, '[]']]).runGh)).toThrow(/no CI run found/);
    const other = JSON.stringify([
      { databaseId: 3, workflowName: 'CI Failure Analysis', event: 'push', createdAt: 'x' },
    ]);
    expect(() => resolveRun('a'.repeat(40), 'o/r', fakeGh([[isList, other]]).runGh)).toThrow(/no CI run found/);
  });
});

describe('readRun: log status', () => {
  const view = viewOf(run(9, 'f'.repeat(40)), redJob);

  it('does not download a log when every job is green', () => {
    const { runGh, calls } = fakeGh([[isView, viewOf(run(9, 'f', 'success'), greenJob)]]);
    const result = readRun('123456789', 'o/r', runGh);
    expect(result.logStatus).toBe('none-needed');
    expect(calls.some(isLog)).toBe(false);
  });

  it('reads the failed log when a job is red and marks it ok', () => {
    const { runGh } = fakeGh([
      [isLog, JOB_API_LOG],
      [isView, view],
    ]);
    const result = readRun('123456789', 'o/r', runGh);
    expect(result.logStatus).toBe('ok');
    expect(result.head.failed).toHaveLength(2);
  });

  it('marks a log gh could not finish as partial and still uses what arrived', () => {
    const { runGh } = fakeGh([
      [isLog, () => ({ status: 1, stderr: 'connection reset', stdout: JOB_API_LOG })],
      [isView, view],
    ]);
    const result = readRun('123456789', 'o/r', runGh);
    expect(result.logStatus).toBe('partial');
    expect(result.head.failed).toHaveLength(2);
  });

  it('reads completed failed-job logs while the workflow run is still going', () => {
    const running = JSON.stringify({
      ...run(9, 'f', null, 'in_progress'),
      jobs: [{ databaseId: 456, name: 'e2e', conclusion: 'failure', status: 'completed' }],
    });
    const { runGh, calls } = fakeGh([
      [isLog, '  1 failed\n    [Google Chrome] › e2e/example.spec.ts:1:1 › fails'],
      [isView, running],
    ]);
    const result = readRun('123456789', 'o/r', runGh);
    expect(calls.some(isLog)).toBe(true);
    expect(result.head.failed).toEqual(['[Google Chrome] e2e/example.spec.ts › fails']);
    expect(assess(result).reasons.join()).toContain('not completed');
  });

  it('does not spend log reads on jobs cancelled by fail-fast', () => {
    const cancelled = viewOf(run(9, 'f', null), [
      { databaseId: 456, name: 'e2e (macos)', conclusion: 'cancelled', status: 'completed' },
    ]);
    const { runGh, calls } = fakeGh([[isView, cancelled]]);

    const result = readRun('123456789', 'o/r', runGh);

    expect(result.logStatus).toBe('none-needed');
    expect(calls.some(isLog)).toBe(false);
  });

  it('keeps job attribution when a raw job-log line contains tabs', () => {
    const tabbed = viewOf(run(9, 'f'), [
      { databaseId: 456, name: 'Windows platform tests', conclusion: 'failure', status: 'completed' },
    ]);
    const log = [
      '  1 failed\tstep detail\tmore detail',
      '    [Google Chrome] › e2e/example.spec.ts:1:1 › tabbed title\tstep detail\tmore detail',
    ].join('\n');
    const { runGh } = fakeGh([
      [isLog, log],
      [isView, tabbed],
    ]);

    const result = readRun('123456789', 'o/r', runGh);

    expect(result.head.jobsWithTests).toEqual(['Windows platform tests']);
    expect(result.head.failed).toHaveLength(1);
    expect(result.head.jobNamesByFailure[result.head.failed[0]]).toEqual(['Windows platform tests']);
  });

  it('merges same-test provenance across jobs so one comparable source stays new', () => {
    const cancelledName = `e2e   (macos shard 1) ${'matrix   configuration '.repeat(5)}`;
    const normalizedCancelledName = cancelledName.replace(/\s+/g, ' ').trim();
    const sharedFailureLog = '  1 failed\n    [Google Chrome] › e2e/example.spec.ts:1:1 › fails';
    const multiJobView = viewOf(run(9, 'f'), [
      { databaseId: 456, name: cancelledName, conclusion: 'failure', status: 'completed' },
      { databaseId: 457, name: 'unit tests', conclusion: 'failure', status: 'completed' },
    ]);
    const { runGh } = fakeGh([
      [isLog, sharedFailureLog],
      [isView, multiJobView],
    ]);

    const head = readRun('123456789', 'o/r', runGh);
    const base = reading({
      head: failures(),
      jobs: summarizeJobs([{ name: cancelledName, conclusion: 'cancelled', status: 'completed' }]),
      logStatus: 'none-needed',
    });

    expect(head.head.jobNamesByFailure[head.head.failed[0]]).toEqual([normalizedCancelledName, 'unit tests']);
    expect(assess(head, base).reasons).toContain('1 failure(s) are not on the base');
  });

  it('passes a bounded timeout to each job-log command', () => {
    const timeouts = [];
    const runGh = (args, timeoutMs) => {
      if (isView(args) || isJobs(args)) return { status: 0, stdout: serveView(args, view), stderr: '' };
      if (isLog(args)) {
        timeouts.push(timeoutMs);
        return { status: 0, stdout: '  1 failed\n    [Google Chrome] › e2e/example.spec.ts:1:1 › fails', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected command' };
    };

    readRun('123456789', 'o/r', runGh);

    expect(timeouts).toEqual([30_000]);
  });

  it('marks a log gh could not return at all as missing, never as zero failures that pass', () => {
    const { runGh } = fakeGh([
      [isLog, () => ({ status: 1, stderr: 'boom', stdout: '' })],
      [isView, view],
    ]);
    const result = readRun('123456789', 'o/r', runGh);
    expect(result.logStatus).toBe('missing');
    expect(assess(result).acceptable).toBe(false);
  });
});

describe('readRun: exact run attempt', () => {
  const SHA = 'a'.repeat(40);
  const RUN = 123456789;
  const FIELDS = 'databaseId,attempt,workflowName,event,status,conclusion,headSha,startedAt';
  const START = '2026-12-24T10:00:00Z';
  const FAIL_LOG = '  1 failed\n    [Google Chrome] › e2e/example.spec.ts:1:1 › fails';
  const viewCall = (attempt) => [
    'run',
    'view',
    String(RUN),
    '--repo',
    'o/r',
    ...(attempt ? ['--attempt', String(attempt)] : []),
    '--json',
    FIELDS,
  ];
  const jobsCall = (attempt, page = 1) => [
    'api',
    `/repos/o/r/actions/runs/${RUN}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
  ];
  const logCall = (id) => ['api', '--allow-escape-sequences', `/repos/o/r/actions/jobs/${id}/logs`];
  const meta = (attempt, conclusion, over = {}) => ({
    ...run(RUN, SHA, conclusion),
    attempt,
    startedAt: START,
    ...over,
  });
  /** A job as the REST attempt endpoint returns it. */
  const job = (id, attempt, conclusion, over = {}) => ({
    id,
    run_id: RUN,
    run_url: `https://api.github.com/repos/o/r/actions/runs/${RUN}`,
    run_attempt: attempt,
    head_sha: SHA,
    name: `job ${id}`,
    status: 'completed',
    conclusion,
    completed_at: '2026-12-24T10:05:00Z',
    ...over,
  });

  /** Serves exactly these attempts, with real identities and pages; `latest` may change per call. */
  function attemptGh(attempts, { latest = () => Math.max(...Object.keys(attempts).map(Number)), log = FAIL_LOG } = {}) {
    const calls = [];
    const ok = (value) => ({
      status: 0,
      stderr: '',
      stdout: typeof value === 'string' ? value : JSON.stringify(value),
    });
    const runGh = (args) => {
      calls.push(args);
      if (isView(args)) {
        const at = args.indexOf('--attempt');
        const found = attempts[at < 0 ? latest() : args[at + 1]];
        return found ? ok(found.view) : { status: 1, stderr: 'HTTP 404: Not Found', stdout: '' };
      }
      if (isJobs(args)) {
        const [, attempt, page] = /attempts\/(\d+)\/jobs\?per_page=100&page=(\d+)$/.exec(args[1]);
        const { jobs: all, total = all.length } = attempts[attempt];
        return ok({ total_count: total, jobs: all.slice((page - 1) * 100, page * 100) });
      }
      if (isLog(args)) return typeof log === 'function' ? log(args) : ok(log);
      return { status: 1, stderr: 'unexpected command', stdout: '' };
    };
    return { runGh, calls };
  }
  const rerun = () => ({
    1: { view: meta(1, 'failure'), jobs: [job(101, 1, 'failure')] },
    2: { view: meta(2, 'success'), jobs: [job(202, 2, 'success')] },
  });
  const read = (attempts, options, attempt) => readRun(String(RUN), 'o/r', attemptGh(attempts, options).runGh, attempt);

  it('reads only the jobs and logs of an explicitly selected attempt', () => {
    const { runGh, calls } = attemptGh(rerun());
    const result = readRun(String(RUN), 'o/r', runGh, 1);
    expect(calls).toEqual([viewCall(1), jobsCall(1), logCall(101)]);
    expect(result.run).toMatchObject({ databaseId: RUN, attempt: 1, conclusion: 'failure', headSha: SHA });
    expect(result.jobLogs).toEqual([{ id: 101, name: 'job 101', status: 'complete', testsParsed: true }]);
  });

  it('defaults to the latest attempt and names it, without reading the earlier one', () => {
    const { runGh, calls } = attemptGh(rerun());
    const result = readRun(String(RUN), 'o/r', runGh);
    expect(calls).toEqual([viewCall(), jobsCall(2)]);
    expect(assess(result).acceptable).toBe(true);
    expect(formatBrief({ head: result })).toContain(`run ${RUN} attempt 2 CI push`);
  });

  it('stays on the captured attempt when a rerun starts between calls', () => {
    let asked = 0;
    const { runGh, calls } = attemptGh(rerun(), { latest: () => (asked++ === 0 ? 1 : 2) });
    const result = readRun(String(RUN), 'o/r', runGh);
    expect(calls).toEqual([viewCall(), jobsCall(1), logCall(101)]);
    expect(result.run.attempt).toBe(1);
  });

  it.each([undefined, null, 0, -1, 1.5, '1'])('refuses a run whose reported attempt is %j', (attempt) => {
    const attempts = rerun();
    attempts[2].view.attempt = attempt;
    const { runGh, calls } = attemptGh(attempts);
    expect(() => readRun(String(RUN), 'o/r', runGh)).toThrow(/attempt/);
    expect(calls).toEqual([viewCall()]);
  });

  it.each([null, 0, -1, 1.5, NaN, '1'])('refuses the selected attempt %j before asking gh', (attempt) => {
    const { runGh, calls } = attemptGh(rerun());
    expect(() => readRun(String(RUN), 'o/r', runGh, attempt)).toThrow(/attempt/);
    expect(calls).toEqual([]);
  });

  it.each([
    ['run id', { databaseId: 987654321 }],
    ['attempt', { attempt: 2 }],
    ['head SHA', { headSha: '' }],
  ])('refuses run metadata with a contradictory %s', (_label, over) => {
    const attempts = rerun();
    Object.assign(attempts[1].view, over);
    expect(() => read(attempts, {}, 1)).toThrow(/identity/);
  });

  it.each([
    ['run', { run_id: 987654321 }],
    ['attempt', { run_attempt: 2 }],
    ['missing attempt', { run_attempt: undefined }],
    ['SHA', { head_sha: 'b'.repeat(40) }],
    ['repository', { run_url: `https://api.github.com/repos/other/r/actions/runs/${RUN}` }],
    ['job id', { id: undefined }],
  ])('refuses a job with the wrong %s, before reading any log', (_label, over) => {
    const attempts = rerun();
    Object.assign(attempts[1].jobs[0], over);
    const { runGh, calls } = attemptGh(attempts);
    expect(() => readRun(String(RUN), 'o/r', runGh, 1)).toThrow(/identity/);
    expect(calls.some(isLog)).toBe(false);
  });

  it.each([
    ['head SHA', { headSha: 'b'.repeat(40) }],
    ['workflow', { workflowName: 'Other' }],
    ['event', { event: 'schedule' }],
  ])('refuses a run whose %s differs from the one the sha resolved to', (_label, over) => {
    const attempts = rerun();
    Object.assign(attempts[2].view, over);
    const { runGh } = attemptGh(attempts);
    const listed = JSON.stringify([run(RUN, SHA)]);
    const withList = (args) => (isList(args) ? { status: 0, stderr: '', stdout: listed } : runGh(args));
    expect(() => readRun(SHA, 'o/r', withList)).toThrow(/identity/);
  });

  it('keeps red jobs that share a name apart, and names the one without a parsed failure', () => {
    const attempts = {
      1: {
        view: meta(1, 'failure'),
        jobs: [job(101, 1, 'failure', { name: 'e2e' }), job(102, 1, 'failure', { name: 'e2e' })],
      },
    };
    const log = (args) => ({ status: 0, stderr: '', stdout: args[2].includes('/101/') ? FAIL_LOG : 'runner lost' });
    const result = read(attempts, { log });
    expect(result.jobLogs.map(({ id, testsParsed }) => [id, testsParsed])).toEqual([
      [101, true],
      [102, false],
    ]);
    expect(formatBrief({ head: result })).toContain('read their logs by hand: e2e (job 102)');
  });

  const many = (count, conclusion = 'success') =>
    Array.from({ length: count }, (_, index) => job(1000 + index, 1, conclusion));

  it('reads every page of the inventory', () => {
    const { runGh, calls } = attemptGh({ 1: { view: meta(1, 'success'), jobs: many(101) } });
    const result = readRun(String(RUN), 'o/r', runGh);
    expect(calls).toEqual([viewCall(), jobsCall(1, 1), jobsCall(1, 2)]);
    expect(result.jobs.ok).toBe(101);
    expect(result.coverage).toEqual({ listed: 101, total: 101, complete: true, carried: 0 });
    expect(assess(result).acceptable).toBe(true);
  });

  it.each([
    ['the page cap is reached', many(600), 600, 500, 5],
    ['a page comes back empty', many(100), 150, 100, 2],
    ['the total is missing', many(3), null, 3, 1],
  ])('marks the inventory incomplete when %s', (_label, all, total, listed, pages) => {
    const { runGh, calls } = attemptGh({ 1: { view: meta(1, 'success'), jobs: all, total } });
    const result = readRun(String(RUN), 'o/r', runGh);
    expect(calls.filter(isJobs)).toHaveLength(pages);
    expect(result.coverage).toMatchObject({ listed, complete: false });
    expect(assess(result).acceptable).toBe(false);
    expect(formatBrief({ head: result })).toContain('WARNING: job inventory incomplete');
    const complete = reading({ run: run(1, SHA, 'success') });
    expect(assess(complete, result).acceptable).toBe(false);
  });

  it('does not count a job repeated across pages twice', () => {
    const all = many(101);
    all[100] = all[99];
    const result = read({ 1: { view: meta(1, 'success'), jobs: all } });
    expect(result.coverage).toEqual({ listed: 100, total: 101, complete: false, carried: 0 });
  });

  it('says how much of a partial rerun actually ran in the attempt', () => {
    // GitHub lists a carried-over job in the new attempt with a new id and the new attempt number;
    // only its completion time, earlier than the attempt's start, shows that it did not run again.
    const carried = Array.from({ length: 22 }, (_, index) =>
      job(300 + index, 2, 'success', { completed_at: '2026-12-24T09:00:00Z' })
    );
    const attempts = {
      ...rerun(),
      2: { view: meta(2, 'success'), jobs: [...carried, job(401, 2, 'success'), job(402, 2, 'success')] },
    };
    const { runGh, calls } = attemptGh(attempts);
    const result = readRun(String(RUN), 'o/r', runGh);
    expect(calls).toEqual([viewCall(), jobsCall(2)]);
    expect(result.coverage).toEqual({ listed: 24, total: 24, complete: true, carried: 22 });
    expect(formatBrief({ head: result })).toContain(
      'partial rerun: 22 of 24 jobs were carried over from an earlier attempt, not run in attempt 2'
    );
  });

  it('marks a log partial when gh exits nonzero after some output', () => {
    const result = read(rerun(), { log: () => ({ status: 1, stderr: 'reset', stdout: FAIL_LOG }) }, 1);
    expect(result.jobLogs).toEqual([{ id: 101, name: 'job 101', status: 'partial', testsParsed: true }]);
    expect(result.logStatus).toBe('partial');
  });

  it('reads at most 20 of 21 red jobs and records the one it left out', () => {
    const { runGh, calls } = attemptGh({ 1: { view: meta(1, 'failure'), jobs: many(21, 'failure') } });
    const result = readRun(String(RUN), 'o/r', runGh);
    expect(calls.filter(isLog)).toHaveLength(20);
    expect(result.jobLogs.map(({ status }) => status)).toEqual([...Array(20).fill('complete'), 'omitted']);
    expect(result.jobLogs[20].id).toBe(1020);
    expect(result.logStatus).toBe('partial');
    expect(formatBrief({ head: result })).toContain('failed log partial for this run (20 complete, 1 omitted)');
  });

  it('stops reading logs when the 60 second budget is spent', () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const log = () => ((now += 30_000), { status: 0, stderr: '', stdout: FAIL_LOG });
      const { runGh, calls } = attemptGh({ 1: { view: meta(1, 'failure'), jobs: many(3, 'failure') } }, { log });
      const result = readRun(String(RUN), 'o/r', runGh);
      expect(calls.filter(isLog)).toEqual([logCall(1000), logCall(1001)]);
      expect(result.jobLogs.map(({ status }) => status)).toEqual(['complete', 'complete', 'omitted']);
    } finally {
      clock.mockRestore();
    }
  });
});

/** A job log with one Playwright failure block and its summary, the way the list reporter prints them. */
const blockLog = (
  error,
  { source = 'expect(count).toBe(2);', line = 12, title = 'fails', frames, tail = [], exitCode = 1 } = {}
) =>
  [
    `  1) [Google Chrome] › e2e/example.spec.ts:${line}:3 › ${title}`,
    '',
    ...error.split('\n').map((text) => `    ${text}`),
    '',
    `    > ${line} |   ${source}`,
    '         |                 ^',
    ...(frames ?? [`        at /home/runner/work/ph/ph/e2e/example.spec.ts:${line}:17`]),
    '',
    '  1 failed',
    `    [Google Chrome] › e2e/example.spec.ts:${line}:3 › ${title}`,
    ...tail,
    `##[error]Process completed with exit code ${exitCode}.`,
  ]
    .map((text) => STAMP + text)
    .join('\n');

describe('main', () => {
  const redView = viewOf(run(9, 'f'.repeat(40)), redJob);
  const greenView = viewOf(run(8, 'e'.repeat(40), 'success'), greenJob);

  /** Runs main with stdout and stderr captured, and returns the code and the output. */
  function run1(argv, routes) {
    const writes = { out: '', err: '' };
    const stdout = process.stdout.write;
    const stderr = process.stderr.write;
    process.stdout.write = (chunk) => ((writes.out += chunk), true);
    process.stderr.write = (chunk) => ((writes.err += chunk), true);
    try {
      return { code: main(argv, fakeGh(routes).runGh), ...writes };
    } finally {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    }
  }

  it('returns 1 for a red run with a brief, 0 for a green one', () => {
    const red = run1(
      ['123456789'],
      [
        [isLog, JOB_API_LOG],
        [isView, redView],
      ]
    );
    expect(red.code).toBe(1);
    expect(red.out).toContain('FAIL  [Google Chrome] e2e/sponge-tool.spec.ts');
    expect(run1(['987654321'], [[isView, greenView]]).code).toBe(0);
  });

  it('returns 1 when a log was only partly read, even though every failure is common', () => {
    const partial = () => ({ status: 1, stderr: 'reset', stdout: JOB_API_LOG });
    const result = run1(
      ['123456789', '--base', '987654321'],
      [
        [isLog, partial],
        [isView, redView],
      ]
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain('NOT ACCEPTABLE');
  });

  it('returns 1 when matching failures come from an unfinished base', () => {
    const unfinishedView = viewOf(run(8, 'e'.repeat(40), null, 'in_progress'), redJob);
    const result = run1(
      ['123456789', '--base', '987654321'],
      [
        [isLog, JOB_API_LOG],
        [
          isView,
          (args) => ({ status: 0, stderr: '', stdout: args.join().includes('123456789') ? redView : unfinishedView }),
        ],
      ]
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain('NOT ACCEPTABLE');
    expect(result.out).toContain('not completed');
  });

  it('compares two attempts of one run', () => {
    const asked = [];
    const byAttempt = (args) => {
      const attempt = Number(/attempts\/(\d+)/.exec(args.join())?.[1] ?? args[args.indexOf('--attempt') + 1]);
      asked.push(attempt);
      const jobList = redJob.map((entry) => ({ ...entry, run_attempt: attempt }));
      return { status: 0, stderr: '', stdout: viewOf({ ...run(9, 'f'), attempt }, jobList) };
    };
    const result = run1(
      ['123456789', '--attempt', '2', '--base', '123456789', '--base-attempt', '1'],
      [
        [isLog, blockLog('Error: boom')],
        [isView, byAttempt],
      ]
    );
    expect(result.err).toBe('');
    expect(asked).toEqual([2, 2, 1, 1]);
    expect(result.out).toContain('run 123456789 attempt 2 ');
    expect(result.out).toContain('base run 123456789 attempt 1 ');
    expect(result.code).toBe(0);
  });

  describe('compares causes, not only names', () => {
    /** Head run 123456789 and base run 987654321, each with one red job and its own log. */
    const compare = (headLog, baseLog, { headJob = 'e2e', baseJob = 'e2e' } = {}) => {
      const view = (id, name) => viewOf(run(id, 'f'), [{ ...redJob[0], databaseId: id, name }]);
      const isHead = (args) => args.join().includes('123456789');
      const ok = (stdout) => ({ status: 0, stderr: '', stdout });
      return run1(
        ['123456789', '--base', '987654321'],
        [
          [isLog, (args) => ok(isHead(args) ? headLog : baseLog)],
          [isView, (args) => ok(isHead(args) ? view(123456789, headJob) : view(987654321, baseJob))],
        ]
      );
    };
    const accepted = (result) => {
      expect(result.out).toContain('verdict: ACCEPTABLE AS BASELINE');
      expect(result.code).toBe(0);
    };
    const refused = (result, reason, counts) => {
      expect(result.out).toMatch(/^verdict: NOT ACCEPTABLE/m);
      expect(result.out).toContain(reason);
      expect(result.out).toContain(counts);
      expect(result.code).toBe(1);
    };
    const TYPE_ERROR = blockLog("TypeError: Cannot read properties of undefined (reading 'id')");

    it('accepts the same cause, also when the test and its error only moved', () => {
      const moved = blockLog("TypeError: Cannot read properties of undefined (reading 'id')", { line: 99 });
      const result = compare(moved, TYPE_ERROR);
      accepted(result);
      expect(result.out).toContain('causes: SAME 1, CHANGED 0, NEW 0, INCOMPARABLE 0, UNKNOWN 0');
    });

    it('refuses the same test in the same job when a TypeError became an HTTP 403', () => {
      const result = compare(blockLog('Error: HTTP 403'), TYPE_ERROR);
      refused(result, '1 failure(s) are on the base with a different cause', 'SAME 0, CHANGED 1');
      expect(result.out).toContain('NEW 0, COMMON 1');
      expect(result.out).toMatch(/here: Error: HTTP 403.*\n\s+base: TypeError: Cannot read/);
    });

    it('shows the difference between causes that share a long prefix', () => {
      const prefix = `Error: ${'same words '.repeat(30)}`;
      const result = compare(blockLog(`${prefix}status 500`), blockLog(`${prefix}status 403`));
      refused(result, 'with a different cause', 'CHANGED 1');
      expect(result.out).toMatch(/here: ….*status 500/);
      expect(result.out).toMatch(/base: ….*status 403/);
    });

    it('refuses the same red job when neither log states a cause', () => {
      const silent = `${STAMP}##[group]Run npm audit\n${STAMP}##[error]Process completed with exit code 1.`;
      refused(compare(silent, silent), '1 failure(s) have no complete cause to compare', 'UNKNOWN 1');
    });

    it('refuses a test named only in the summary, on either side', () => {
      const summary = TYPE_ERROR.split('\n').slice(-3).join('\n');
      for (const [head, base] of [
        [summary, summary],
        [TYPE_ERROR, summary],
        [summary, TYPE_ERROR],
      ])
        refused(compare(head, base), 'have no complete cause', 'SAME 0, CHANGED 0, NEW 0, INCOMPARABLE 0, UNKNOWN');
    });

    it('refuses the same test when the base has it only on another platform', () => {
      const result = compare(TYPE_ERROR, TYPE_ERROR, { headJob: JOB, baseJob: WIN });
      refused(result, 'only on another platform or browser', 'INCOMPARABLE 1');
    });

    it('accepts the same cause when the test moved to another shard, but not a newly red job name', () => {
      const other = JOB.replace(', 2, 2,', ', 1, 2,');
      const result = compare(TYPE_ERROR, TYPE_ERROR, { headJob: other, baseJob: JOB });
      expect(result.out).toContain('SAME 1');
      refused(result, '1 job(s) are red here but not on the base', 'CHANGED 0');
    });

    it('leaves a flaky-only red job unknown: the flaky errors are not its failure', () => {
      const flaky = TYPE_ERROR.replace('  1 failed', '  1 flaky');
      refused(compare(flaky, flaky), 'no complete cause', 'UNKNOWN 1');
    });

    it('calls a base failure that the head skipped absent, never fixed', () => {
      const other = blockLog('Error: other', { title: 'other' });
      const both = `${TYPE_ERROR}\n${other}`;
      const head = other.replace('  1 failed', '  1 skipped\n  1 failed');
      const result = compare(head, both);
      expect(result.out).toContain('ABSENT 1');
      expect(result.out).not.toMatch(/fixed/i);
      accepted(result);
    });

    const tsc = (line, ...more) =>
      ['##[group]Run npm run tsc', `src/a.ts(${line},3): error TS2322: Type 'Foo' is not 'Bar'.`, ...more]
        .concat('##[error]Process completed with exit code 2.')
        .map((text) => STAMP + text)
        .join('\n');
    const opened = (from) => ({
      frames: [
        '        at open (/home/runner/work/ph/ph/e2e/helpers.ts:12:17)',
        `        at /home/runner/work/ph/ph/e2e/example.spec.ts:${from}:5`,
      ],
    });
    it.each([
      ['the detail of a compiler error', tsc(10, "  Property 'id' is missing."), tsc(10, "  Property 'x' is wrong.")],
      ['the place of a compiler error', tsc(900), tsc(10)],
      ['the exit code', blockLog('Error: boom', { exitCode: 139 }), blockLog('Error: boom')],
      [
        'a numbered message line',
        blockLog('Error: bad\n\n 12 | status 403'),
        blockLog('Error: bad\n\n 12 | status 500'),
      ],
      ['a size in a diff', blockLog('Error: diff\n- 800 × 600'), blockLog('Error: diff\n- 1024 × 600')],
      ['a directory name', blockLog("Error: '/tmp/ph-export'"), blockLog("Error: '/tmp/ph-import'")],
      ['a status after a script', blockLog('Error: at http://x/a.js:403'), blockLog('Error: at http://x/a.js:500')],
      ['the caller of a helper', blockLog('Error: boom', opened(80)), blockLog('Error: boom', opened(20))],
    ])('refuses causes that differ only in %s', (_label, head, base) => {
      refused(compare(head, base), 'with a different cause', 'SAME 0, CHANGED 1');
      accepted(compare(head, head));
    });

    it.each(['Segmentation fault (core dumped)', 'Killed', '  Timed out waiting 1200s for the test suite to run'])(
      'refuses a common failure followed by: %s',
      (text) => {
        const head = blockLog('Error: boom', { tail: [text] });
        refused(
          compare(head, blockLog('Error: boom')),
          'no complete cause',
          'SAME 1, CHANGED 0, NEW 0, INCOMPARABLE 0, UNKNOWN 1'
        );
      }
    );

    it('refuses a flaky-only red step next to a common failure', () => {
      const flaky = `${STAMP}##[group]Run e2e\n${blockLog('Error: x').replace('  1 failed', '  1 flaky')}`;
      refused(compare(`${tsc(10)}\n${flaky}`, tsc(10)), 'no complete cause', 'UNKNOWN 1');
    });

    it('refuses a test that was expected to fail and passed, also over a base where it failed', () => {
      refused(compare(blockLog('Expected to fail, but passed.'), TYPE_ERROR), 'no complete cause', 'UNKNOWN 1');
    });

    it('refuses an unknown cause next to a known one in the same job', () => {
      const extra = `${TYPE_ERROR}\n${STAMP}##[group]Run other\n${STAMP}##[error]Process completed with exit code 2.`;
      refused(compare(extra, extra), 'no complete cause', 'SAME 1, CHANGED 0, NEW 0, INCOMPARABLE 0, UNKNOWN 1');
    });
  });

  it('returns 2 when the attempt is missing from the run', () => {
    const unnumbered = viewOf({ ...run(9, 'f'), attempt: null }, redJob);
    const result = run1(['123456789'], [[isView, unnumbered]]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('attempt');
  });

  it('returns 2 for a usage error and for a lookup error', () => {
    expect(run1([], []).code).toBe(2);
    expect(run1(['123456789'], []).code).toBe(2);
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
