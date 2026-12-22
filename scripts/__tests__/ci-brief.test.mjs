import { describe, expect, it } from 'vitest';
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
    const base = reading({ run: run(1, 'a'), head: failures(['t1']), jobs: jobs('job one'), logStatus: 'ok' });
    const same = reading({ run: run(2, 'b'), head: failures(['t1']), jobs: jobs('job one'), logStatus: 'ok' });

    it('accepts a red run whose every failure and red job is also on the base', () => {
      expect(assess(same, base)).toEqual({ acceptable: true, reasons: [] });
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
      expect(brief).toContain('NEW 0, COMMON 0, FIXED 0, UNCOMPARED 1');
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
      expect(formatBrief({ head: timedOutHead, base: failedBase })).toContain('NEW 0, COMMON 0, FIXED 0, UNCOMPARED 1');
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
      expect(formatBrief({ head: timedOutHead, base: failedBase })).toContain('NEW 0, COMMON 0, FIXED 0, UNCOMPARED 1');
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

      expect(formatBrief({ head: timedOutHead, base: failedBase })).toContain('NEW 0, COMMON 0, FIXED 0, UNCOMPARED 1');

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
        'NEW 0, COMMON 0, FIXED 0, UNCOMPARED 1'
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
      expect(brief).toContain('NEW 0, COMMON 0, FIXED 0, UNCOMPARED 1');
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
      expect(brief).toContain('NEW 0, COMMON 1, FIXED 0, UNCOMPARED 1');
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
      expect(formatBrief({ head, base: cancelledBase })).toContain('NEW 1, COMMON 1, FIXED 0, UNCOMPARED 0');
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
      expect(brief).toContain('NEW 0, COMMON 1, FIXED 0, UNCOMPARED 3');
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
      expect(brief).toContain('NEW 0, COMMON 1, FIXED 0, UNCOMPARED 1');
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
      expect(brief).toContain('NEW 0, COMMON 1, FIXED 0, UNCOMPARED 1');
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
      expect(formatBrief({ head, base: cancelledBase })).toContain('NEW 1, COMMON 1, FIXED 0, UNCOMPARED 0');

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
      expect(formatBrief({ head, base: wrongLengthBase })).toContain('NEW 1, COMMON 1, FIXED 0, UNCOMPARED 0');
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
      expect(formatBrief({ head, base: cancelledBase })).toContain('NEW 1, COMMON 1, FIXED 0, UNCOMPARED 0');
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
    });
    const sameBase = reading({
      run: run(1, 'a'.repeat(40)),
      head: failures(['t1']),
      jobs: jobs('job one'),
      logStatus: 'ok',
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

  it('classes failures against a base, lists NEW before COMMON, and counts but does not list FIXED', () => {
    const text = formatBrief({ head, base });
    expect(text).toContain('NEW 1, COMMON 1, FIXED 1, UNCOMPARED 0 (fixed not listed)');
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

  it.each([[[]], [['a', 'b']], [['a', '--nope']], [['a', '--max', '2']], [['a', '--repo', 'bad repo']]])(
    'refuses %j',
    (argv) => {
      expect(() => parseArgs(argv)).toThrow();
    }
  );
});

/** A fake `gh`: routes by the call's shape and records every call. */
function fakeGh(routes) {
  const calls = [];
  const runGh = (args) => {
    calls.push(args);
    for (const [match, reply] of routes) {
      if (match(args)) return typeof reply === 'function' ? reply(args) : { status: 0, stderr: '', stdout: reply };
    }
    return { status: 1, stderr: 'no route', stdout: '' };
  };
  return { runGh, calls };
}
const isList = (a) => a[1] === 'list';
const isLog = (a) => a[0] === 'api' && a[1] === '--allow-escape-sequences' && a[2]?.includes('/actions/jobs/');
const isView = (a) => a.includes('--json');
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
      if (isView(args)) return { status: 0, stdout: view, stderr: '' };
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
        [isView, (args) => ({ status: 0, stderr: '', stdout: args.includes('123456789') ? redView : unfinishedView })],
      ]
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain('NOT ACCEPTABLE');
    expect(result.out).toContain('not completed');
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
