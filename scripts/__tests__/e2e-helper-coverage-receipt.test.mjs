import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// PEWORK-339. In hosted runs #373 and #375 the e2e-unit job's helper assertion failed, the coverage step was therefore
// skipped, and the unconditional `if: always()` upload then reported a SECOND, misleading failure ("no files were
// found") for coverage that never ran. This contract pins what the job must do in each situation, by running the
// job's own `if:` expressions through a small evaluator of GitHub's status-function semantics, so a candidate change
// to ci.yml can be judged before anyone touches the shared workflow.
//
// The real ci.yml is checked as a tripwire in exactly two known states: today's (the gap, the two named findings of the unconditional upload) or the
// candidate's (no findings). Anything else fails, so the file cannot drift in silently.

const root = join(import.meta.dirname, '../..');
const ciText = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
const JOB = 'e2e-unit';
const COVERAGE_ID = 'helper-coverage';

// ---- evaluator for the `if:` subset the workflow uses -------------------------------------------------------------
function tokenize(source) {
  const tokens = [];
  const re = /\s*(&&|\|\||==|!=|!|\(|\)|'(?:[^']|'')*'|[A-Za-z_][A-Za-z0-9_.-]*\(\)|[A-Za-z_][A-Za-z0-9_.-]*)/gy;
  let at = 0;
  while (at < source.length) {
    re.lastIndex = at;
    const match = re.exec(source);
    if (!match) {
      if (source.slice(at).trim() === '') break;
      throw new Error(`unrecognised expression text at ${at}: ${source.slice(at, at + 20)}`);
    }
    tokens.push(match[1]);
    at = re.lastIndex;
  }
  return tokens;
}

/**
 * Evaluate an `if:` value. `state` = { failed, cancelled, steps: { id: { conclusion, outcome } } }. Unknown syntax throws.
 * As on GitHub, `outcome` is a step's result BEFORE `continue-on-error` is applied and `conclusion` is its result after:
 * a failing step masked by `continue-on-error: true` has outcome `failure` and conclusion `success`.
 */
export function evaluateCondition(raw, state) {
  if (raw === undefined || raw === null) return !state.failed && !state.cancelled; // default: success()
  let source = String(raw).trim();
  const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(source);
  if (wrapped) source = wrapped[1].trim();
  const tokens = tokenize(source);
  // GitHub wraps an `if:` that names no status function as `success() && (expr)`.
  const hasStatusFunction = tokens.some((t) => ['always()', 'success()', 'failure()', 'cancelled()'].includes(t));
  if (!hasStatusFunction && (state.failed || state.cancelled)) return false;
  let at = 0;
  const peek = () => tokens[at];
  const take = () => tokens[at++];
  const operand = () => {
    const token = take();
    if (token === undefined) throw new Error('unexpected end of expression');
    if (token === '!') return !unary();
    if (token === '(') {
      const value = or();
      if (take() !== ')') throw new Error('missing )');
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
    if (token === 'always()') return true;
    if (token === 'success()') return !state.failed && !state.cancelled;
    if (token === 'failure()') return state.failed;
    if (token === 'cancelled()') return state.cancelled;
    const reference = /^steps\.([A-Za-z0-9_-]+)\.(conclusion|outcome)$/.exec(token);
    if (reference) return state.steps[reference[1]]?.[reference[2]] ?? null;
    if (token === 'true') return true;
    if (token === 'false') return false;
    throw new Error(`unsupported expression token ${token}`);
  };
  const unary = () => operand();
  const equality = () => {
    let left = operand();
    while (peek() === '==' || peek() === '!=') {
      const op = take();
      const right = operand();
      const same =
        typeof left === 'string' && typeof right === 'string'
          ? left.toLowerCase() === right.toLowerCase() // GitHub compares strings case-insensitively
          : left === right;
      left = op === '==' ? same : !same;
    }
    return left;
  };
  const and = () => {
    let left = equality();
    while (peek() === '&&') {
      take();
      const right = equality();
      left = left && right;
    }
    return left;
  };
  const or = () => {
    let left = and();
    while (peek() === '||') {
      take();
      const right = and();
      left = left || right;
    }
    return left;
  };
  const value = or();
  if (at !== tokens.length) throw new Error(`unexpected token ${tokens[at]}`);
  return Boolean(value);
}

// ---- job simulation -----------------------------------------------------------------------------------------------
const stepKey = (step, index) => step.id ?? `#${index}`;
const isRun = (step, command) => typeof step.run === 'string' && step.run.trim() === command;
const isUpload = (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@');

/**
 * Run the job's steps under a scenario: `failAt` (step selector), `cancelAt`, and whether `coverage-e2e/` exists when
 * the upload runs (`coverageDir`, a function of the coverage step's conclusion). Returns every step's conclusion and
 * the job's result.
 */
export function simulate(job, scenario) {
  const state = { failed: false, cancelled: false, steps: {} };
  const conclusions = [];
  job.steps.forEach((step, index) => {
    const key = stepKey(step, index);
    if (!evaluateCondition(step.if, state)) {
      conclusions.push([key, 'skipped']);
      if (step.id) state.steps[step.id] = { conclusion: 'skipped', outcome: 'skipped' };
      return;
    }
    let conclusion = 'success';
    if (scenario.cancelAt?.(step)) conclusion = 'cancelled';
    else if (scenario.failAt?.(step)) conclusion = 'failure';
    else if (isUpload(step)) {
      const policy = step.with?.['if-no-files-found'];
      if (!scenario.coverageDir(state) && (policy === undefined || policy === 'warn')) conclusion = 'success';
      else if (!scenario.coverageDir(state) && policy === 'error') conclusion = 'failure';
    }
    const outcome = conclusion; // what the step did, before continue-on-error is applied
    if (conclusion === 'failure' && step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
      conclusion = 'success'; // masked: the job would not go red
    }
    if (conclusion === 'failure') state.failed = true;
    if (conclusion === 'cancelled') state.cancelled = true;
    if (step.id) state.steps[step.id] = { conclusion, outcome };
    conclusions.push([key, conclusion]);
  });
  const result = state.cancelled ? 'cancelled' : state.failed ? 'failure' : 'success';
  return { conclusions: Object.fromEntries(conclusions), result };
}

const SCENARIOS = {
  allGreen: { coverageDir: () => true },
  helpersFail: { failAt: (s) => isRun(s, 'npm run test:e2e:unit'), coverageDir: () => false },
  coverageGreenButNoReport: { coverageDir: () => false },
  coverageFailsWithPartialReport: {
    failAt: (s) => isRun(s, 'npm run test:e2e:unit:coverage'),
    coverageDir: () => true,
  },
  coverageFailsWithNoReport: { failAt: (s) => isRun(s, 'npm run test:e2e:unit:coverage'), coverageDir: () => false },
  cancelledDuringCoverage: { cancelAt: (s) => isRun(s, 'npm run test:e2e:unit:coverage'), coverageDir: () => true },
  cancelledDuringHelpers: { cancelAt: (s) => isRun(s, 'npm run test:e2e:unit'), coverageDir: () => false },
};

/**
 * Judge a workflow's e2e-unit job against the contract. Returns finding codes, never throws on a bad shape.
 * `scenarios` is the set of situations simulated (the default is the contract's own); the checks that read a simulated
 * result cannot be reached by editing a workflow alone for every case (nothing in a workflow makes the simulator report
 * a green run as red), so a test may hand `judge` a scenario whose simulation is wrong and see its check fire.
 */
export function judge(workflow, scenarios = SCENARIOS) {
  const job = workflow?.jobs?.[JOB];
  if (!job || !Array.isArray(job.steps)) return ['job-missing'];
  const findings = [];
  const helpers = job.steps.find((s) => isRun(s, 'npm run test:e2e:unit'));
  const coverage = job.steps.find((s) => isRun(s, 'npm run test:e2e:unit:coverage'));
  const upload = job.steps.find(isUpload);
  if (!helpers) findings.push('helper-step-missing');
  if (!coverage) findings.push('coverage-step-missing');
  if (!upload) findings.push('upload-step-missing');
  if (findings.length > 0) return findings;
  if (job.steps.some((s) => s['continue-on-error'] !== undefined && s['continue-on-error'] !== false)) {
    findings.push('continue-on-error');
  }
  if (job['continue-on-error'] !== undefined && job['continue-on-error'] !== false) findings.push('continue-on-error');
  if (coverage.if !== undefined) findings.push('coverage-step-conditional');
  if (upload.with?.['if-no-files-found'] !== 'error') findings.push('missing-file-policy-weakened');
  if (!/^actions\/upload-artifact@(v4|[0-9a-f]{40})$/.test(upload.uses)) findings.push('artifact-identity-changed');
  if (upload.with?.name !== 'e2e-helper-coverage-${{ github.run_id }}-attempt-${{ github.run_attempt }}') {
    findings.push('artifact-identity-changed');
  }
  if (String(upload.with?.path ?? '').trim() !== 'coverage-e2e/') findings.push('artifact-identity-changed');
  const ids = job.steps.map((x) => x.id).filter((id) => id !== undefined);
  if (new Set(ids).size !== ids.length) findings.push('duplicate-step-id');
  const referenced = /steps\.([A-Za-z0-9_-]+)\./g;
  for (const match of String(upload.if ?? '').matchAll(referenced)) {
    if (!job.steps.some((s) => s.id === match[1])) findings.push('unknown-step-reference');
  }
  let run;
  try {
    run = Object.fromEntries(Object.entries(scenarios).map(([name, scenario]) => [name, simulate(job, scenario)]));
  } catch {
    return [...findings, 'unevaluable-condition'];
  }
  const uploadKey = stepKey(upload, job.steps.indexOf(upload));
  const coverageKey = stepKey(coverage, job.steps.indexOf(coverage));
  const failedSteps = (r) => Object.values(r.conclusions).filter((c) => c === 'failure').length;
  if (run.allGreen.result !== 'success') findings.push('green-run-not-green');
  if (run.helpersFail.conclusions[coverageKey] !== 'skipped') findings.push('coverage-ran-after-helper-failure');
  if (run.helpersFail.result !== 'failure') findings.push('helper-failure-not-red');
  if (failedSteps(run.helpersFail) > 1 || run.helpersFail.conclusions[uploadKey] === 'failure') {
    findings.push('second-failure-after-helper-failure');
  }
  if (run.coverageGreenButNoReport.result !== 'failure') findings.push('missing-artifact-not-an-error');
  if (run.coverageFailsWithPartialReport.result !== 'failure') findings.push('coverage-failure-not-red');
  if (run.coverageFailsWithPartialReport.conclusions[uploadKey] !== 'success') findings.push('partial-report-not-kept');
  if (run.coverageFailsWithNoReport.result !== 'failure') findings.push('coverage-failure-not-red');
  if (run.cancelledDuringCoverage.result === 'success') findings.push('cancellation-went-green');
  if (run.cancelledDuringCoverage.conclusions[uploadKey] !== 'success')
    findings.push('cancelled-partial-evidence-lost');
  if (run.cancelledDuringHelpers.result === 'success') findings.push('cancellation-went-green');
  if (run.cancelledDuringHelpers.conclusions[uploadKey] !== 'skipped') findings.push('upload-ran-without-coverage');
  return [...new Set(findings)];
}

// ---- the real workflow, and the candidate hunk ---------------------------------------------------------------------
const real = parseYaml(ciText);

/** The candidate: an id on the coverage step and a condition on the upload. Applied to a parsed copy, in either state. */
export function withCandidate(workflow) {
  const copy = structuredClone(workflow);
  const job = copy.jobs[JOB];
  const coverage = job.steps.find((s) => isRun(s, 'npm run test:e2e:unit:coverage'));
  const upload = job.steps.find(isUpload);
  coverage.id = COVERAGE_ID;
  upload.if = `\${{ always() && steps.${COVERAGE_ID}.conclusion != 'skipped' }}`;
  return copy;
}

const mutate = (workflow, change) => {
  const copy = withCandidate(workflow);
  const job = copy.jobs[JOB];
  change(job, {
    helpers: job.steps.find((s) => isRun(s, 'npm run test:e2e:unit')),
    coverage: job.steps.find((s) => isRun(s, 'npm run test:e2e:unit:coverage')),
    upload: job.steps.find(isUpload),
  });
  return copy;
};

describe('the condition evaluator follows GitHub status-function semantics', () => {
  const ok = { failed: false, cancelled: false, steps: {} };
  const failed = { failed: true, cancelled: false, steps: { c: { conclusion: 'skipped', outcome: 'skipped' } } };
  const cancelled = { failed: false, cancelled: true, steps: {} };
  const step = (conclusion, outcome = conclusion) => ({ conclusion, outcome });
  // A failing step masked by `continue-on-error: true`: outcome failure, conclusion success, and the job is not red.
  const masked = { ...ok, steps: { c: step('success', 'failure') } };
  it.each([
    [undefined, ok, true],
    [undefined, failed, false],
    [undefined, cancelled, false],
    ['always()', failed, true],
    ['${{ always() }}', cancelled, true],
    ['${{ !cancelled() }}', cancelled, false],
    ['${{ !cancelled() }}', failed, true],
    ['failure()', failed, true],
    ['failure()', ok, false],
    ['failure()', cancelled, false],
    ['success()', ok, true],
    ['success()', failed, false],
    ['success()', cancelled, false],
    ["${{ steps.c.conclusion != 'skipped' }}", { ...failed, steps: { c: { conclusion: 'success' } } }, false],
    ["${{ steps.c.conclusion != 'skipped' }}", { ...cancelled, steps: { c: { conclusion: 'success' } } }, false],
    ["${{ steps.c.conclusion != 'skipped' }}", { ...ok, steps: { c: { conclusion: 'success' } } }, true],
    ["${{ always() && steps.c.conclusion != 'Skipped' }}", failed, false],
    ["${{ always() && steps.c.conclusion == 'SKIPPED' }}", failed, true],
    ["${{ always() && steps.nope.conclusion == 'skipped' }}", ok, false],
    ["${{ always() && steps.c.conclusion != 'skipped' }}", failed, false],
    ["${{ always() && steps.c.conclusion != 'skipped' }}", { ...ok, steps: { c: { conclusion: 'success' } } }, true],
    ["${{ steps.c.outcome == 'skipped' || failure() }}", failed, true],
    ["${{ !(steps.c.conclusion == 'skipped') }}", failed, false],
    // `||` takes either operand, not only both: (true, false), (false, true) and (false, false).
    [
      "${{ steps.c.conclusion == 'success' || steps.c.conclusion == 'skipped' }}",
      { ...ok, steps: { c: step('success') } },
      true,
    ],
    [
      "${{ steps.c.conclusion == 'success' || steps.c.conclusion == 'skipped' }}",
      { ...ok, steps: { c: step('skipped') } },
      true,
    ],
    [
      "${{ steps.c.conclusion == 'success' || steps.c.conclusion == 'skipped' }}",
      { ...ok, steps: { c: step('failure') } },
      false,
    ],
    // `outcome` and `conclusion` differ for a masked failure, and each reads its own value.
    ["${{ always() && steps.c.outcome == 'failure' }}", masked, true],
    ["${{ always() && steps.c.conclusion == 'failure' }}", masked, false],
    ["${{ always() && steps.c.outcome == 'success' }}", masked, false],
    ["${{ always() && steps.c.conclusion == 'success' }}", masked, true],
    // `''` is an escaped quote inside a string literal.
    ["${{ always() && steps.c.conclusion == 'it''s' }}", { ...ok, steps: { c: step("it's") } }, true],
    ["${{ always() && steps.c.conclusion == 'it''s' }}", { ...ok, steps: { c: step("it''s") } }, false],
    // `true` and `false` literals; with no status function they sit under the implicit success().
    ['${{ always() && true }}', failed, true],
    ['${{ always() && false }}', ok, false],
    ['${{ true }}', ok, true],
    ['${{ true }}', failed, false],
  ])('%s', (expression, state, expected) => {
    expect(evaluateCondition(expression, state)).toBe(expected);
  });

  it('refuses syntax it does not know instead of guessing', () => {
    expect(() => evaluateCondition("contains(github.ref, 'x')", ok)).toThrow();
    expect(() => evaluateCondition('github.event_name', ok)).toThrow();
    expect(() => evaluateCondition('always() &&', ok)).toThrow();
  });

  it('names what is wrong with an expression it cannot evaluate', () => {
    expect(() => evaluateCondition('(always()', ok)).toThrow(/missing \)/);
    expect(() => evaluateCondition('always() always()', ok)).toThrow(/unexpected token always\(\)/);
    expect(() => evaluateCondition('always() )', ok)).toThrow(/unexpected token \)/);
    expect(() => evaluateCondition('always() ? 1', ok)).toThrow(/unrecognised expression text/);
    expect(() => evaluateCondition('github.event_name', ok)).toThrow(/unsupported expression token/);
    expect(() => evaluateCondition('always() &&', ok)).toThrow(/unexpected end of expression/);
  });
});

describe('the job simulator applies continue-on-error and status the way GitHub does', () => {
  const failCoverage = { failAt: (s) => isRun(s, 'npm run test:e2e:unit:coverage'), coverageDir: () => true };
  /** A failing coverage step, then one step that runs on its outcome and one on its conclusion. */
  const jobWith = (coverageOptions) => ({
    steps: [
      { id: 'c', run: 'npm run test:e2e:unit:coverage', ...coverageOptions },
      { id: 'on-outcome', if: "${{ always() && steps.c.outcome == 'failure' }}", run: 'echo outcome' },
      { id: 'on-conclusion', if: "${{ always() && steps.c.conclusion == 'failure' }}", run: 'echo conclusion' },
    ],
  });

  it('a failure masked by continue-on-error has outcome failure and conclusion success, and the job is green', () => {
    const run = simulate(jobWith({ 'continue-on-error': true }), failCoverage);
    expect(run.conclusions).toEqual({ c: 'success', 'on-outcome': 'success', 'on-conclusion': 'skipped' });
    expect(run.result).toBe('success');
  });

  it('an expression value masks too, and a skipped step is skipped by both names', () => {
    expect(simulate(jobWith({ 'continue-on-error': '${{ true }}' }), failCoverage).result).toBe('success');
    const job = {
      steps: [
        { id: 'c', if: 'false', run: 'x' },
        { id: 'd', if: "${{ steps.c.outcome == 'skipped' }}", run: 'y' },
      ],
    };
    expect(simulate(job, { coverageDir: () => true }).conclusions).toEqual({ c: 'skipped', d: 'success' });
  });

  it('an explicit continue-on-error: false masks nothing', () => {
    const run = simulate(jobWith({ 'continue-on-error': false }), failCoverage);
    expect(run.conclusions).toEqual({ c: 'failure', 'on-outcome': 'success', 'on-conclusion': 'success' });
    expect(run.result).toBe('failure');
  });

  it('a cancellation outranks a failure in the job result', () => {
    const job = {
      steps: [
        { id: 'a', run: 'npm run test:e2e:unit' },
        { id: 'b', if: '${{ always() }}', run: 'npm run test:e2e:unit:coverage' },
      ],
    };
    const scenario = {
      failAt: (s) => isRun(s, 'npm run test:e2e:unit'),
      cancelAt: (s) => isRun(s, 'npm run test:e2e:unit:coverage'),
      coverageDir: () => true,
    };
    const run = simulate(job, scenario);
    expect(run.conclusions).toEqual({ a: 'failure', b: 'cancelled' });
    expect(run.result).toBe('cancelled');
  });
});

describe('the contract on the real ci.yml (a tripwire in exactly two known states)', () => {
  it("is either today's gap (the two named findings of the unconditional upload) or the fixed shape (none), never anything else", () => {
    const findings = judge(real);
    expect([['second-failure-after-helper-failure', 'upload-ran-without-coverage'], []]).toContainEqual(findings);
  });

  it('the real job still has the shape the contract is written against', () => {
    const job = real.jobs[JOB];
    expect(job.steps.map((s) => s.run ?? s.uses?.split('@')[0])).toEqual([
      'actions/checkout',
      'actions/setup-node',
      'npm ci',
      'npm run test:e2e:unit',
      'npm run test:e2e:unit:coverage',
      'actions/upload-artifact',
    ]);
    expect(job.steps.at(-1).with['if-no-files-found']).toBe('error');
  });
});

describe('the candidate hunk satisfies the contract in every scenario', () => {
  const candidate = withCandidate(real);

  it('has no findings', () => {
    expect(judge(candidate)).toEqual([]);
  });

  it('touches only the coverage step id and the upload condition', () => {
    const before = structuredClone(real.jobs[JOB]);
    const after = structuredClone(candidate.jobs[JOB]);
    const strip = (job) => {
      for (const step of job.steps) {
        if (step.id === COVERAGE_ID) delete step.id;
        if (isUpload(step)) delete step.if;
      }
      return job;
    };
    expect(strip(after)).toEqual(strip(before));
    expect(Object.keys(candidate.jobs)).toEqual(Object.keys(real.jobs));
    expect(candidate.on).toEqual(real.on);
  });

  it('per scenario: helper failure -> coverage skipped, upload skipped, one red step', () => {
    const run = simulate(candidate.jobs[JOB], SCENARIOS.helpersFail);
    expect(run.conclusions).toMatchObject({
      '#3': 'failure',
      [COVERAGE_ID]: 'skipped',
    });
    expect(Object.values(run.conclusions).filter((c) => c === 'failure')).toHaveLength(1);
    expect(run.conclusions['#5']).toBe('skipped');
    expect(run.result).toBe('failure');
  });

  it('per scenario: coverage green but no report -> the missing artifact is still an error', () => {
    const run = simulate(candidate.jobs[JOB], SCENARIOS.coverageGreenButNoReport);
    expect(run.conclusions['#5']).toBe('failure');
    expect(run.result).toBe('failure');
  });

  it('per scenario: coverage fails -> the original failure stays and the partial report is uploaded', () => {
    const run = simulate(candidate.jobs[JOB], SCENARIOS.coverageFailsWithPartialReport);
    expect(run.conclusions[COVERAGE_ID]).toBe('failure');
    expect(run.conclusions['#5']).toBe('success');
    expect(run.result).toBe('failure');
  });

  it('per scenario: cancelled while coverage runs -> still uploads best-effort evidence, never green', () => {
    const run = simulate(candidate.jobs[JOB], SCENARIOS.cancelledDuringCoverage);
    expect(run.conclusions['#5']).toBe('success');
    expect(run.result).toBe('cancelled');
  });

  it('per scenario: cancelled before coverage started -> nothing to upload, never green', () => {
    const run = simulate(candidate.jobs[JOB], SCENARIOS.cancelledDuringHelpers);
    expect(run.conclusions[COVERAGE_ID]).toBe('skipped');
    expect(run.result).toBe('cancelled');
  });

  it('per scenario: all green stays green', () => {
    expect(simulate(candidate.jobs[JOB], SCENARIOS.allGreen).result).toBe('success');
  });
});

describe('mutations of the candidate are all caught', () => {
  it.each([
    [
      'the unconditional upload is restored',
      (_job, s) => {
        s.upload.if = '${{ always() }}';
      },
      ['second-failure-after-helper-failure', 'upload-ran-without-coverage'],
    ],
    [
      'the upload condition is dropped (default success())',
      (_job, s) => {
        delete s.upload.if;
      },
      'partial-report-not-kept',
    ],
    [
      'the upload is skipped on cancellation (!cancelled)',
      (_job, s) => {
        s.upload.if = "${{ !cancelled() && steps.helper-coverage.conclusion != 'skipped' }}";
      },
      'cancelled-partial-evidence-lost',
    ],
    [
      'a missing required file is silently accepted (warn)',
      (_job, s) => {
        s.upload.with['if-no-files-found'] = 'warn';
      },
      'missing-file-policy-weakened',
    ],
    [
      'a missing required file is silently accepted (ignore)',
      (_job, s) => {
        s.upload.with['if-no-files-found'] = 'ignore';
      },
      'missing-file-policy-weakened',
    ],
    [
      'the upload condition has no status function (implicit success() skips it after a failure)',
      (_job, s) => {
        s.upload.if = "${{ steps.helper-coverage.conclusion != 'skipped' }}";
      },
      'partial-report-not-kept',
    ],
    [
      'the artifact path is changed',
      (_job, s) => {
        s.upload.with.path = 'nothing/';
      },
      'artifact-identity-changed',
    ],
    [
      'the artifact name is changed',
      (_job, s) => {
        s.upload.with.name = 'x';
      },
      'artifact-identity-changed',
    ],
    [
      'the upload action major version is changed',
      (_job, s) => {
        s.upload.uses = 'actions/upload-artifact@v3';
      },
      'artifact-identity-changed',
    ],
    [
      'a duplicate step id is introduced',
      (_job, s) => {
        s.helpers.id = 'helper-coverage';
      },
      'duplicate-step-id',
    ],
    [
      'the upload only runs when coverage failed (a missing report would go unreported)',
      (_job, s) => {
        s.upload.if = "${{ steps.helper-coverage.conclusion == 'failure' }}";
      },
      'missing-artifact-not-an-error',
    ],
    [
      'the coverage step is made unconditional (runs after a helper failure)',
      (_job, s) => {
        s.coverage.if = '${{ always() }}';
      },
      ['coverage-step-conditional', 'coverage-ran-after-helper-failure'],
    ],
    [
      'the coverage step is masked with continue-on-error',
      (_job, s) => {
        s.coverage['continue-on-error'] = true;
      },
      ['continue-on-error', 'coverage-failure-not-red'],
    ],
    [
      'the helper step is masked with continue-on-error (an expression)',
      (_job, s) => {
        s.helpers['continue-on-error'] = '${{ true }}';
      },
      'continue-on-error',
    ],
    [
      'the job itself is made to continue on error',
      (job) => {
        job['continue-on-error'] = true;
      },
      'continue-on-error',
    ],
    [
      'the missing-file policy is removed (the action default is to warn)',
      (_job, s) => {
        delete s.upload.with['if-no-files-found'];
      },
      'missing-file-policy-weakened',
    ],
    [
      'a failed helper assertion is masked and a missing report is tolerated: the job goes green over it',
      (_job, s) => {
        s.helpers['continue-on-error'] = true;
        s.upload.with['if-no-files-found'] = 'warn';
      },
      ['helper-failure-not-red', 'coverage-ran-after-helper-failure', 'continue-on-error'],
    ],
    [
      'the condition names a step id that does not exist',
      (_job, s) => {
        s.upload.if = "${{ always() && steps.no-such-step.conclusion != 'skipped' }}";
      },
      'unknown-step-reference',
    ],
    [
      'the upload condition uses syntax the evaluator cannot read',
      (_job, s) => {
        s.upload.if = "${{ contains(github.ref, 'x') }}";
      },
      'unevaluable-condition',
    ],
  ])('%s', (_name, change, expected) => {
    const findings = judge(mutate(real, change));
    for (const finding of [expected].flat()) expect(findings).toContain(finding);
    expect(findings).not.toEqual([]);
  });

  it("the unconditional upload (today's gap) is exactly the two named findings, whatever state ci.yml is in", () => {
    const findings = judge(
      mutate(real, (_job, s) => {
        s.upload.if = '${{ always() }}';
      })
    );
    expect(findings).toEqual(['second-failure-after-helper-failure', 'upload-ran-without-coverage']);
  });

  it('an explicit continue-on-error: false, on the job or on a step, is not a finding', () => {
    const findings = judge(
      mutate(real, (job, s) => {
        job['continue-on-error'] = false;
        s.helpers['continue-on-error'] = false;
        s.coverage['continue-on-error'] = false;
      })
    );
    expect(findings).toEqual([]);
  });

  it('a finding raised by several checks is reported once', () => {
    const findings = judge(
      mutate(real, (job, s) => {
        s.upload.with.name = 'x';
        s.upload.with.path = 'nothing/';
        s.upload.uses = 'actions/upload-artifact@v3';
        job['continue-on-error'] = true;
        s.coverage['continue-on-error'] = true;
      })
    );
    expect(findings.filter((f) => f === 'artifact-identity-changed')).toHaveLength(1);
    expect(findings.filter((f) => f === 'continue-on-error')).toHaveLength(1);
  });

  it('a workflow without the job, or without a step, is a finding and not a pass', () => {
    expect(judge({})).toEqual(['job-missing']);
    expect(judge({ jobs: { [JOB]: { steps: [] } } })).toEqual([
      'helper-step-missing',
      'coverage-step-missing',
      'upload-step-missing',
    ]);
  });
});

describe('the checks that read a simulated result fire when the simulation says so', () => {
  // Editing a workflow cannot make the simulator report a green run as red, or a cancelled job as green, so these hand
  // `judge` a scenario whose simulated result is wrong and look for the finding. Each case replaces ONE scenario and
  // leaves the rest as the contract has them, so a finding that two checks can raise is pinned for each of them.
  const candidate = withCandidate(real);
  const isHelpers = (s) => isRun(s, 'npm run test:e2e:unit');
  const isCoverage = (s) => isRun(s, 'npm run test:e2e:unit:coverage');

  it("the control: the contract's own scenarios judge the candidate clean", () => {
    expect(judge(candidate, SCENARIOS)).toEqual([]);
  });

  it.each([
    [
      'a green run that simulates as red',
      { allGreen: { failAt: isUpload, coverageDir: () => true } },
      ['green-run-not-green'],
    ],
    [
      'a helper failure that leaves the job green and the coverage step running',
      { helpersFail: { coverageDir: () => true } },
      ['helper-failure-not-red', 'coverage-ran-after-helper-failure'],
    ],
    [
      'a coverage failure with a partial report that leaves the job green',
      { coverageFailsWithPartialReport: { coverageDir: () => true } },
      ['coverage-failure-not-red'],
    ],
    [
      'a coverage failure with no report that leaves the job green',
      { coverageFailsWithNoReport: { coverageDir: () => true } },
      ['coverage-failure-not-red'],
    ],
    [
      'a cancellation during coverage that goes green',
      { cancelledDuringCoverage: { coverageDir: () => true } },
      ['cancellation-went-green'],
    ],
    [
      'a cancellation during the helpers that goes green',
      { cancelledDuringHelpers: { coverageDir: () => true } },
      ['cancellation-went-green'],
    ],
    [
      'the upload is the only red step after the helpers passed',
      { helpersFail: { failAt: isUpload, coverageDir: () => false } },
      ['second-failure-after-helper-failure'],
    ],
  ])('%s', (_name, overrides, expected) => {
    const findings = judge(candidate, { ...SCENARIOS, ...overrides });
    for (const finding of expected) expect(findings).toContain(finding);
  });

  it('two red steps after a helper failure is a second failure even when the upload is not one of them', () => {
    const unconditionalCoverage = mutate(real, (_job, s) => {
      s.coverage.if = '${{ always() }}';
    });
    const findings = judge(unconditionalCoverage, {
      ...SCENARIOS,
      helpersFail: { failAt: (s) => isHelpers(s) || isCoverage(s), coverageDir: () => true },
    });
    expect(findings).toContain('second-failure-after-helper-failure');
  });
});
