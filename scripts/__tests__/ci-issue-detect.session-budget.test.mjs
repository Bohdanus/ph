/**
 * The one deadline of an explicit reproduction session (PEWORK-1926): range checks, setup, both
 * endpoints, `git bisect` and cleanup all spend the same budget.
 *
 * Time is a fake clock that only the injected runner advances. Git itself is real and runs in
 * throwaway repositories, so a step that "takes" minutes here finishes at once. The two cases at
 * the end use real time and real processes.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runCommand } from '../ci-bisect.mjs';
import { generateReport, runBisectForPush } from '../ci-issue-detect.mjs';
import { git, isBisecting, makeRepo, makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

vi.setConfig({ testTimeout: 60_000 });

const MINUTE = 60_000;
// Under the five-minute cap on a single Git step, so one step can spend the whole session.
const BUDGET = 4 * MINUTE;
// A tenth of the budget is held back for cleanup.
const WORK = BUDGET - 24_000;

const signature = 'selected regression signature';
const reproduction = `if test -f broken; then printf '%s\\n' '${signature}'; exit 1; fi`;

let repo;
let reportDir;
let scratch;

beforeEach(() => {
  repo = makeRepo({ commits: 5, badFrom: 3 });
  reportDir = makeTempDir('ph-ci-reports-');
  scratch = new Set();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch) removeDir(dir);
  removeDir(repo.dir);
  removeDir(reportDir);
});

const push = () => ({
  rangeStatus: 'operator-supplied-boundaries',
  baseSha: repo.shas[0],
  afterSha: repo.shas[4],
  commitsInPush: repo.shas.slice(1),
});

function stepName(cmd, args) {
  if (cmd === 'bash') return 'reproduction';
  if (cmd === process.execPath) return 'remove';
  return args[0] === 'bisect' ? `bisect ${args[1]}` : args[0];
}

/**
 * A runner on a fake clock. `cost(step, occurrence)` is how long a call takes: a number of
 * milliseconds, `'rest'` for all of its allowance while still succeeding, or `'hang'` to outlive
 * the allowance and be killed, as `spawnSync` reports a timeout.
 */
function clocked(cost = () => 0, { replace } = {}) {
  let ms = 0;
  const calls = [];
  const run = (cmd, args, options = {}) => {
    const step = stepName(cmd, args);
    const occurrence = calls.filter((call) => call.step === step).length;
    calls.push({ step, args: [...args], timeout: options.timeout, killSignal: options.killSignal, startedAt: ms });
    if (step === 'clone') scratch.add(dirname(args[3]));
    const took = cost(step, occurrence) ?? 0;
    if (took === 'hang') {
      ms += options.timeout ?? 24 * 60 * MINUTE;
      throw new Error(`${cmd} failed: spawnSync ${cmd} ETIMEDOUT`);
    }
    ms += took === 'rest' ? options.timeout : took;
    return replace?.(step, cmd, args, options) ?? runCommand(cmd, args, options);
  };
  return { run, calls, now: () => ms, steps: () => calls.map((call) => call.step) };
}

const session = (clock, extra = {}, script = reproduction) =>
  runBisectForPush(push(), 'o/r', script, {
    cwd: repo.dir,
    reportDir,
    expectedFailure: signature,
    run: clock.run,
    now: clock.now,
    budgetMs: BUDGET,
    ...extra,
  });

const at = (step, took, occurrence = 0) => clocked((name, n) => (name === step && n === occurrence ? took : 0));
const count = (clock, step) => clock.steps().filter((name) => name === step).length;

function expectSourceUntouched() {
  expect(isBisecting(repo.dir)).toBe(false);
  expect(git(repo.dir, ['symbolic-ref', '--short', 'HEAD']).stdout).toBe('main');
  expect(git(repo.dir, ['status', '--porcelain']).stdout).toBe('');
}

describe('one deadline for the whole reproduction session', () => {
  it('attributes a quick session, removes the clone and records what it spent', () => {
    const clock = clocked(() => 1_000);

    const result = session(clock);

    expect(result).toMatchObject({ status: 'attributed-for-selected-reproduction', firstBadCommit: repo.shas[2] });
    expect(result.session).toEqual({ budgetMs: BUDGET, elapsedMs: clock.now(), cleanup: { status: 'removed' } });
    expect(clock.now()).toBe(clock.calls.length * 1_000);
    for (const dir of scratch) expect(existsSync(dir)).toBe(false);
    expectSourceUntouched();
  });

  it('gives every process, range checks included, no more than what is left', () => {
    const clock = clocked(() => 1_000);

    session(clock);

    expect(clock.steps().slice(0, clock.steps().indexOf('clone'))).toContain('merge-base');
    for (const call of clock.calls) {
      const limit = call.step === 'remove' || call.step === 'bisect reset' ? BUDGET : WORK;
      expect(call.timeout, call.step).toBeGreaterThan(0);
      expect(call.startedAt + call.timeout, call.step).toBeLessThanOrEqual(limit);
      expect(call.killSignal, call.step).toBe('SIGKILL');
    }
  });

  it('keeps the five-minute cap on one Git step under the default forty-minute budget', () => {
    const clock = clocked();

    const result = session(clock, { budgetMs: undefined });

    expect(result.session.budgetMs).toBe(40 * MINUTE);
    expect(clock.calls.find((call) => call.step === 'clone').timeout).toBe(5 * MINUTE);
    expect(clock.calls.find((call) => call.step === 'reproduction').timeout).toBe(39 * MINUTE);
  });

  it.each([0, 999, 1_500.5, 60 * MINUTE + 1, Number.NaN, '600000'])(
    'refuses a budget of %s before anything runs',
    (budgetMs) => {
      const clock = clocked();

      expect(() => session(clock, { budgetMs })).toThrow(/session budget/);
      expect(clock.calls).toEqual([]);
    }
  );

  it('accepts the sixty-minute ceiling', () => {
    expect(session(clocked(), { budgetMs: 60 * MINUTE }).session.budgetMs).toBe(60 * MINUTE);
  });

  it('does not clone when the range checks spend the budget', () => {
    const clock = at('rev-parse', 'hang');

    const result = session(clock);

    expect(result).toMatchObject({ status: 'timed-out', timeoutPhase: 'range verification' });
    expect(result.firstBadCommit).toBeUndefined();
    expect(result.session.cleanup).toEqual({ status: 'not-needed' });
    expect(count(clock, 'clone')).toBe(0);
  });

  it('starts no endpoint when setup spends the budget', () => {
    const clock = at('clone', 'rest');

    const result = session(clock);

    expect(result).toMatchObject({ status: 'timed-out', timeoutPhase: 'bad endpoint checkout' });
    expect(result.session.cleanup).toEqual({ status: 'removed' });
    expect(count(clock, 'checkout')).toBe(0);
    expect(count(clock, 'reproduction')).toBe(0);
    for (const dir of scratch) expect(existsSync(dir)).toBe(false);
  });

  it('does not start the good endpoint when the bad one uses up what is left', () => {
    const clock = at('reproduction', 'rest');

    const result = session(clock);

    expect(result).toMatchObject({ status: 'timed-out', timeoutPhase: 'good endpoint checkout' });
    expect(count(clock, 'reproduction')).toBe(1);
    expect(count(clock, 'bisect start')).toBe(0);
  });

  it.each([
    [0, 'bad endpoint'],
    [1, 'good endpoint'],
  ])('attributes nothing and keeps the clone when reproduction %i times out', (occurrence, phase) => {
    const clock = at('reproduction', 'hang', occurrence);

    const result = session(clock);

    expect(result).toMatchObject({ status: 'timed-out', timeoutPhase: phase });
    expect(result.firstBadCommit).toBeUndefined();
    expect(count(clock, 'bisect start')).toBe(0);
    // Processes the command started may outlive the kill, so the clone is not pulled from under them.
    expect(result.session.cleanup).toMatchObject({ status: 'retained', scratchPath: [...scratch][0] });
    expect(result.session.cleanup.reason).toMatch(/may still be running/);
    expect(existsSync(result.session.cleanup.scratchPath)).toBe(true);
    expect(count(clock, 'remove')).toBe(0);
    expect(result.session.elapsedMs).toBeLessThanOrEqual(BUDGET);
    expectSourceUntouched();
  });

  it.each([
    ['checkout', 2, 'bisect setup'],
    ['bisect start', 0, 'bisect setup'],
    ['bisect good', 0, 'bisect run'],
  ])('does not run the bisect when %s uses up the budget', (step, occurrence, phase) => {
    const clock = at(step, 'rest', occurrence);

    const result = session(clock);

    expect(result).toMatchObject({ status: 'timed-out', timeoutPhase: phase });
    expect(count(clock, 'bisect run')).toBe(0);
  });

  it('attributes nothing when the bisect run itself times out', () => {
    const clock = at('bisect run', 'hang');

    const result = session(clock);

    expect(result).toMatchObject({ status: 'timed-out', timeoutPhase: 'bisect run' });
    expect(result.firstBadCommit).toBeUndefined();
    expect(result.bisectOutput).toBeUndefined();
    expect(result.session.cleanup.status).toBe('retained');
    expectSourceUntouched();
  });

  it('keeps an exact result from a run that ended by itself at the last moment', () => {
    const result = session(at('bisect run', 'rest'));

    expect(result).toMatchObject({ status: 'attributed-for-selected-reproduction', firstBadCommit: repo.shas[2] });
    expect(result.session).toMatchObject({ elapsedMs: WORK, cleanup: { status: 'removed' } });
  });

  it.each([
    ['times out', 'hang', undefined],
    ['exits nonzero', 0, { status: 1, stdout: '', stderr: 'EBUSY' }],
  ])('reports the clone it could not remove when removal %s, beside the exact result', (_label, took, answer) => {
    const clock = clocked((step) => (step === 'remove' ? took : 0), {
      replace: (step) => (step === 'remove' ? answer : undefined),
    });

    const result = session(clock);

    expect(result).toMatchObject({ status: 'attributed-for-selected-reproduction', firstBadCommit: repo.shas[2] });
    expect(result.session.cleanup).toMatchObject({ status: 'retained', scratchPath: [...scratch][0] });
    expect(result.session.elapsedMs).toBeLessThanOrEqual(BUDGET);
    expect(existsSync(result.session.cleanup.scratchPath)).toBe(true);
    expectSourceUntouched();
  });

  it('removes the clone even when the bisect reset times out', () => {
    const result = session(at('bisect reset', 'hang'));

    expect(result.firstBadCommit).toBe(repo.shas[2]);
    expect(result.session.cleanup).toEqual({ status: 'removed' });
    expect(result.session.elapsedMs).toBeLessThan(BUDGET);
  });

  it('still throws a failure that is not a timeout, with what the session spent', () => {
    const clock = clocked(() => 1_000, {
      replace: (step) => {
        if (step === 'clone') throw new Error('simulated clone failure');
      },
    });

    let thrown;
    try {
      session(clock);
    } catch (error) {
      thrown = error;
    }

    expect(thrown?.message).toBe('simulated clone failure');
    expect(thrown.session).toEqual({ budgetMs: BUDGET, elapsedMs: clock.now(), cleanup: { status: 'removed' } });
  });

  it('does not call a failure a timeout because the command it names mentions one', () => {
    // A runner's error quotes the arguments, so a signature such as ETIMEDOUT can sit inside it.
    const clock = clocked(() => 0, {
      replace: (step) => {
        if (step === 'reproduction') throw new Error("bash -c grep 'ETIMEDOUT' failed: spawnSync bash ENOBUFS");
      },
    });

    expect(() => session(clock)).toThrow(/ENOBUFS/);
  });

  it('writes the timeout phase, the time spent and the kept clone into the Markdown report', () => {
    const result = session(at('reproduction', 'hang'));

    const { mdPath, jsonPath } = generateReport({ bisect: result }, join(reportDir, 'session.json'));
    const markdown = readFileSync(mdPath, 'utf8');

    expect(markdown).toContain('**Timed out in**: bad endpoint');
    expect(markdown).toContain(`**Session time**: ${result.session.elapsedMs} ms of ${BUDGET} ms`);
    expect(markdown).toContain('**Scratch clone**: retained');
    expect(markdown).toContain('ph-ci-bisect-');
    expect(JSON.parse(readFileSync(jsonPath, 'utf8')).analysis.bisect.session.cleanup.scratchPath).toBe(
      result.session.cleanup.scratchPath
    );
  });
});

describe('the deadline on real processes', () => {
  it('kills a step that ignores the polite signal', () => {
    const started = Date.now();

    expect(() => runCommand('bash', ['-c', 'trap "" TERM; sleep 8'], { timeout: 500, killSignal: 'SIGKILL' })).toThrow(
      /ETIMEDOUT/
    );
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it('takes --budget-minutes from the command line, up to sixty', () => {
    // A copy of the script inside the throwaway repository, so that repository is what it analyzes.
    const scripts = join(repo.dir, 'scripts');
    mkdirSync(join(scripts, 'lib'), { recursive: true });
    for (const file of [
      'ci-issue-detect.mjs',
      'ci-bisect.mjs',
      'lib/bisect-safety.mjs',
      'lib/ci-failure-signatures.mjs',
      'lib/entrypoint.mjs',
      'lib/evidence-redaction.mjs',
    ]) {
      copyFileSync(join(import.meta.dirname, '..', file), join(scripts, file));
    }
    const cli = (minutes) =>
      spawnSync(
        process.execPath,
        [
          join(scripts, 'ci-issue-detect.mjs'),
          'analyze-push',
          ...['--sha', repo.shas[4], '--before', repo.shas[0], '--repo', 'o/r'],
          ...['--test-script', reproduction, '--expected-failure', signature],
          ...['--budget-minutes', minutes],
        ],
        { cwd: repo.dir, encoding: 'utf8', windowsHide: true }
      );

    for (const refused of ['0', '61', '1.5', '10m']) {
      const run = cli(refused);
      expect(run.status, refused).toBe(1);
      expect(run.stderr).toContain('--budget-minutes must be a whole number from 1 to 60');
    }
    const accepted = cli('2');
    expect(accepted.status, accepted.stderr).toBe(0);
    const report = join(repo.dir, '.ci-reports', `ci-push-analysis-${repo.shas[4]}.json`);
    expect(JSON.parse(readFileSync(report, 'utf8')).analysis.bisect).toMatchObject({
      status: 'attributed-for-selected-reproduction',
      session: { budgetMs: 2 * MINUTE, cleanup: { status: 'removed' } },
    });
  });
});
