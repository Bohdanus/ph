/**
 * What a main push run concludes from the runs before it, and the parts of ci.yml and ci-failure-analysis.yml that
 * serve it. The base selection takes injected run and job lists. The shipped `run:` blocks are executed as the runner
 * executes them, with `gh` replaced by a shell function. The floor is read from a throwaway repository.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { verifyPushBoundaryReceipt } from '../ci-issue-detect.mjs';
import {
  findRangeFloor,
  passedInFull,
  RANGE_STEPS,
  rangeChecksPassed,
  resolvePushBases,
  ROLLOUT_MARKER,
  selectAttributionBase,
  selectPushBase,
} from '../ci-push-base.mjs';

// The cases below start git, node and bash, which a loaded runner is slow to do.
vi.setConfig({ testTimeout: 20000 });

const repoRoot = join(import.meta.dirname, '../..');
const workflowText = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
const workflow = parseYaml(workflowText);
const analysis = parseYaml(readFileSync(join(repoRoot, '.github/workflows/ci-failure-analysis.yml'), 'utf8'));

const sha = (n) => n.toString(16).padStart(40, '0');
const run = (n, conclusion = 'success', extra = {}) => ({
  id: n,
  head_sha: sha(n),
  conclusion,
  status: 'completed',
  run_attempt: 1,
  ...extra,
});
/** Linear history: a commit is an ancestor of every higher number. */
const isAncestor = (a, b) => parseInt(a, 16) <= parseInt(b, 16);

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'ph-push-base-'));
  roots.push(root);
  return root;
}

const rangeJobs = (conclusions = ['success', 'success']) => ({
  total_count: 1,
  jobs: [
    {
      name: 'CI checks',
      conclusion: 'failure',
      steps: RANGE_STEPS.map((name, i) => ({ name, conclusion: conclusions[i] })),
    },
  ],
});
const gate = (conclusion, total = 1) => ({ total_count: total, jobs: [{ name: 'ci', conclusion }] });

describe('what one run proves', () => {
  it('needs both range checks, whatever became of the rest of the job', () => {
    expect(rangeChecksPassed(rangeJobs())).toBe(true);
    for (const other of ['failure', 'skipped', 'cancelled', undefined]) {
      expect(rangeChecksPassed(rangeJobs(['success', other]))).toBe(false);
      expect(rangeChecksPassed(rangeJobs([other, 'success']))).toBe(false);
    }
    expect(rangeChecksPassed({ jobs: [{ name: 'CI checks', conclusion: 'success' }] })).toBe(false);
  });

  it('passed in full only over a complete job list with a successful gate', () => {
    expect(passedInFull(gate('success'))).toBe(true);
    expect(passedInFull(gate('success', 2))).toBe(false);
    for (const other of ['failure', 'skipped', 'cancelled', null]) expect(passedInFull(gate(other))).toBe(false);
  });
});

describe('selectPushBase', () => {
  const pick = (before, runs, checksPassed = () => true, floor = () => sha(1)) =>
    selectPushBase({ before: sha(before), runs, isAncestor, checksPassed, floor });

  it('reaches back over pushes whose runs never ran', () => {
    expect(pick(9, [run(9, 'cancelled'), run(8, 'cancelled'), run(5)])).toEqual({
      base: sha(5),
      reason: 'last-passed-range-checks',
    });
  });

  it('asks nothing of a run that is queued, running, cancelled or timed out', () => {
    const asked = [];
    const runs = [
      run(9, null, { status: 'queued' }),
      run(8, null, { status: 'in_progress' }),
      run(7, 'cancelled'),
      run(6, 'timed_out'),
      run(3, 'failure'),
    ];
    expect(pick(9, runs, ({ id }) => asked.push(id) > 0).base).toBe(sha(3));
    expect(asked).toEqual([3]);
  });

  it('goes past a run whose range checks did not pass', () => {
    expect(pick(9, [run(8, 'failure'), run(5, 'failure')], ({ id }) => id === 5).base).toBe(sha(5));
  });

  it('never narrows the range of the push', () => {
    expect(pick(5, [run(7), run(4)]).base).toBe(sha(4));
  });

  it('reads back to where coalescing began when no run proves its range checks', () => {
    for (const runs of [[], [run(8, 'failure'), run(3, 'cancelled')]]) {
      expect(
        pick(
          9,
          runs,
          () => false,
          () => sha(2)
        )
      ).toEqual({ base: sha(2), reason: 'no-passed-range-checks' });
    }
    // The push that starts coalescing: the floor is not older than its own `before`.
    expect(
      pick(
        4,
        [],
        () => false,
        () => sha(6)
      ).base
    ).toBe(sha(4));
  });

  it('refuses rather than keeping the push range when there is no floor either', () => {
    expect(() =>
      pick(
        9,
        [run(8, 'cancelled')],
        () => false,
        () => null
      )
    ).toThrow(/coalescing began/);
  });

  it('keeps the zero base of a new branch', () => {
    expect(pick(0, [run(5)])).toEqual({ base: sha(0), reason: 'branch-creation' });
  });
});

describe('selectAttributionBase', () => {
  const pick = (before, runs, fullyPassed = () => true) =>
    selectAttributionBase({ before: sha(before), runs, isAncestor, fullyPassed });

  it.each([
    ['queued', run(8, null, { status: 'queued' })],
    ['running', run(8, null, { status: 'in_progress' })],
    ['failed', run(8, 'failure')],
    ['timed out', run(8, 'timed_out')],
    ['cancelled', run(8, 'cancelled')],
  ])('goes past a %s predecessor to the last run that passed in full', (_state, predecessor) => {
    expect(pick(8, [predecessor, run(6)])).toEqual({ sha: sha(6), runId: '6', runAttempt: 1 });
  });

  it('is the push range itself when its predecessor passed in full', () => {
    expect(pick(8, [run(8), run(6)]).sha).toBe(sha(8));
  });

  it('is unknown without a proven run, never the untested predecessor', () => {
    expect(pick(8, [])).toBeNull();
    expect(pick(8, [run(8, null, { status: 'queued' })])).toBeNull();
    expect(pick(8, [run(8), run(6)], () => false)).toBeNull();
    expect(pick(5, [run(7)])).toBeNull();
    expect(pick(0, [run(5)])).toBeNull();
  });
});

describe('resolvePushBases', () => {
  const api =
    ({ success, completed, jobs }) =>
    (path) => {
      if (path.includes('status=success')) return { workflow_runs: success };
      if (path.includes('status=completed')) return { workflow_runs: completed };
      return jobs(path);
    };
  const resolve = (answers, warn = () => {}) =>
    resolvePushBases({
      repo: 'o/r',
      before: sha(8),
      api: api(answers),
      isAncestor,
      floor: () => sha(1),
      warn,
    });

  it('reads the exact attempt for attribution and the latest jobs for the range', () => {
    const asked = [];
    const result = resolve({
      success: [run(6, 'success', { run_attempt: 3 })],
      completed: [run(7, 'failure')],
      jobs: (path) => (asked.push(path), path.includes('/attempts/') ? gate('success') : rangeJobs()),
    });
    expect(result.attribution).toEqual({ sha: sha(6), runId: '6', runAttempt: 3 });
    expect(result.range().base).toBe(sha(7));
    expect(asked).toEqual([
      'repos/o/r/actions/runs/6/attempts/3/jobs?per_page=100',
      'repos/o/r/actions/runs/7/jobs?per_page=100',
    ]);
  });

  it('reports attribution unknown on an unreadable answer, and fails the range base', () => {
    const warnings = [];
    const result = resolve({ success: null, completed: null, jobs: () => null }, (message) => warnings.push(message));
    expect(result.attribution).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(() => result.range()).toThrow(/Unreadable/);
    const noJobs = resolve({ success: [], completed: [run(7, 'failure')], jobs: () => ({}) });
    expect(() => noJobs.range()).toThrow(/Unreadable job list/);
  });
});

describe('findRangeFloor', () => {
  function repository() {
    const root = temporary();
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
      GIT_CONFIG_GLOBAL: join(root, 'no-config'),
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'F');
    git('config', 'user.email', 'f@example.invalid');
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    const commit = (text) => {
      writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), text);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'c');
      return git('rev-parse', 'HEAD');
    };
    return { root, git, commit };
  }
  const marked = `# ${ROLLOUT_MARKER}\n`;

  it('is the main commit before the merge that brought coalescing in, not a commit of its branch', () => {
    const repo = repository();
    repo.commit('old\n');
    const before = repo.commit('old 2\n');
    repo.git('checkout', '-q', '-b', 'task');
    repo.commit(marked);
    repo.commit(`${marked}more\n`);
    repo.git('checkout', '-q', 'main');
    repo.git('merge', '-q', '--no-ff', '-m', 'land', 'task');
    repo.commit(`${marked}later\n`);
    expect(findRangeFloor({ cwd: repo.root })).toBe(before);
  });

  it('keeps the first start when the marker is removed and added again, and is null without one', () => {
    const repo = repository();
    const before = repo.commit('old\n');
    expect(findRangeFloor({ cwd: repo.root })).toBeNull();
    repo.commit(marked);
    repo.commit('reverted\n');
    repo.commit(marked);
    expect(findRangeFloor({ cwd: repo.root })).toBe(before);
  });
});

describe('the wiring of ci.yml', () => {
  const steps = workflow.jobs['ci-checks'].steps;

  it('gives both range checks the resolved base and nothing narrower', () => {
    const base = steps.find((step) => step.id === 'push-base');
    expect(base.run).toContain('node scripts/ci-push-base.mjs --before "$PUSH_BEFORE"');
    const named = RANGE_STEPS.map((name) => steps.find((step) => step.name === name));
    expect(named[0].env.CITATION_PUSH_BEFORE).toBe('${{ steps.push-base.outputs.base }}');
    expect(named[1].env.PUSH_BASE).toBe('${{ steps.push-base.outputs.base }}');
    expect(workflow.jobs['ci-checks'].name).toBe('CI checks');
    expect(workflow.jobs['ci-checks'].permissions).toEqual({ contents: 'read', actions: 'read' });
    expect(steps.indexOf(base)).toBeLessThan(steps.findIndex((step) => step.run === 'npm ci'));
    expect(workflowText).toContain(`# ${ROLLOUT_MARKER}`);
  });

  /** Runs the shipped receipt writer the way its heredoc does, for one push event. */
  function receipt({ attribution, rangeBase = sha(2) }) {
    const root = temporary();
    const step = workflow.jobs['capture-push-boundary'].steps.find(({ name }) => name === 'Write push event receipt');
    expect(step.env).toEqual({
      RANGE_BASE: '${{ needs.ci-checks.outputs.range_base }}',
      RANGE_REASON: '${{ needs.ci-checks.outputs.range_reason }}',
      ATTRIBUTION_BASE: '${{ needs.ci-checks.outputs.attribution }}',
    });
    const script = /<<'NODE'\n([\s\S]*?)\nNODE/.exec(step.run)[1];
    const event = join(root, 'event.json');
    writeFileSync(
      event,
      JSON.stringify({ ref: 'refs/heads/main', repository: { full_name: 'o/r' }, before: sha(8), after: sha(9) })
    );
    execFileSync(process.execPath, ['--input-type=module', '-'], {
      input: script,
      env: {
        ...process.env,
        GITHUB_EVENT_PATH: event,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_SHA: sha(9),
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        RUNNER_TEMP: root,
        RANGE_BASE: rangeBase,
        RANGE_REASON: 'last-passed-range-checks',
        ATTRIBUTION_BASE: attribution,
      },
    });
    return JSON.parse(readFileSync(join(root, 'ci-push-boundary', 'ci-push-boundary.json'), 'utf8'));
  }
  const verify = (written) =>
    verifyPushBoundaryReceipt(written, {
      repo: 'o/r',
      run: {
        id: '123',
        run_attempt: 1,
        head_sha: sha(9),
        event: 'push',
        head_branch: 'main',
        repository_full_name: 'o/r',
        head_repository_full_name: 'o/r',
      },
    });

  it('keeps the event range in the receipt and attributes from the last full pass', () => {
    const written = receipt({ attribution: JSON.stringify({ sha: sha(6), runId: '6', runAttempt: 2 }) });
    expect(written).toMatchObject({ before: sha(8), after: sha(9), rangeBase: sha(2) });
    expect(verify(written)).toMatchObject({ status: 'verified', beforeSha: sha(6) });
  });

  it.each(['', 'null', '{broken'])('attributes no range when the attribution output is %j', (attribution) => {
    const written = receipt({ attribution, rangeBase: '' });
    expect(written).toMatchObject({ before: sha(8), attributionBase: null, rangeBase: null });
    expect(verify(written)).toMatchObject({ status: 'unavailable', beforeSha: null });
  });

  it.each([
    ['a short commit', { sha: 'abc', runId: '6', runAttempt: 1 }],
    ['the tested commit itself', { sha: sha(9), runId: '6', runAttempt: 1 }],
    ['no run', { sha: sha(6), runAttempt: 1 }],
    ['no attempt', { sha: sha(6), runId: '6' }],
  ])('rejects an attribution base with %s', (_label, attributionBase) => {
    const written = { ...receipt({ attribution: 'null' }), attributionBase };
    expect(verify(written)).toMatchObject({ status: 'unavailable', beforeSha: null });
  });

  it('writes the receipt for a main push even when the checks job resolved nothing', () => {
    const capture = workflow.jobs['capture-push-boundary'];
    expect(capture.needs).toBe('ci-checks');
    expect(capture.if).toBe("${{ always() && github.event_name == 'push' && github.ref == 'refs/heads/main' }}");
  });
});

/** The subset of the GitHub expression language the group uses reads the same as JavaScript. */
function evaluate(template, github) {
  const format = (text, value) => text.replace('{0}', value);
  return template.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_match, expression) =>
    String(
      runInNewContext(
        expression.replace(/\bgithub((?:\.\w+)+)/g, (_, path) => `github${path.replaceAll('.', '?.')}`),
        {
          github,
          format,
        }
      )
    )
  );
}

describe('the concurrency group', () => {
  const push = (n, extra = {}) => ({
    workflow: 'CI',
    event_name: 'push',
    ref: 'refs/heads/main',
    run_id: String(n),
    run_attempt: '1',
    event: {},
    ...extra,
  });
  const dispatch = (requestId, n = 50) =>
    push(n, { event_name: 'repository_dispatch', event: { client_payload: { request_id: requestId } } });
  const pull = (number, n = 60) => push(n, { event_name: 'pull_request', ref: `refs/pull/${number}/merge` });
  // GitHub compares group names without regard to case.
  const group = (context) => evaluate(workflow.concurrency.group, context).toLowerCase();
  const cancels = (context) => evaluate(workflow.concurrency['cancel-in-progress'], context) === 'true';

  /** GitHub's documented rule: one running and one waiting per group, in the order runs arrive. */
  function schedule(arrivals) {
    const groups = new Map();
    const cancelled = [];
    for (const [name, context] of arrivals) {
      const slot = groups.get(group(context)) ?? { running: null, waiting: null };
      groups.set(group(context), slot);
      if (!slot.running) slot.running = name;
      else if (cancels(context)) {
        cancelled.push(slot.running);
        slot.running = name;
      } else {
        if (slot.waiting) cancelled.push(slot.waiting);
        slot.waiting = name;
      }
    }
    const slots = [...groups.values()];
    return { cancelled, running: slots.map((s) => s.running), waiting: slots.map((s) => s.waiting).filter(Boolean) };
  }

  it('lets the running main push finish and keeps only the newest arrival waiting', () => {
    const arrivals = ['a', 'b', 'c', 'd'].map((name, i) => [name, push(i + 1)]);
    expect(schedule(arrivals)).toEqual({ cancelled: ['b', 'c'], running: ['a'], waiting: ['d'] });
  });

  it('orders by arrival, so a late older push replaces the waiting newer one', () => {
    const result = schedule([
      ['a', push(1)],
      ['c', push(3)],
      ['b-late', push(2)],
    ]);
    expect(result).toEqual({ cancelled: ['c'], running: ['a'], waiting: ['b-late'] });
  });

  it('keeps reruns, dispatches and pull requests out of the main group', () => {
    const result = schedule([
      ['a', push(1)],
      ['b', push(2)],
      ['rerun', push(1, { run_attempt: '2' })],
      ['other rerun', push(3, { run_attempt: '2' })],
      ['dispatch', dispatch('a'.repeat(32))],
      ['other dispatch', dispatch('b'.repeat(32))],
      ['pr 1', pull(1)],
      ['pr 2', pull(2)],
    ]);
    expect(result.cancelled).toEqual([]);
    expect(result.waiting).toEqual(['b']);
  });

  it('cancels only an older run of the same pull request', () => {
    const result = schedule([
      ['pr 1', pull(1)],
      ['pr 2', pull(2)],
      ['pr 1 again', pull(1, 61)],
    ]);
    expect(result).toEqual({ cancelled: ['pr 1'], running: ['pr 1 again', 'pr 2'], waiting: [] });
  });

  it.each(['push-latest-pending', 'PUSH-LATEST-PENDING', 'automatic', ''])(
    'cannot be entered by a dispatch whose request id is %j',
    (requestId) => {
      for (const other of [push(1), push(1, { run_attempt: '2' }), pull(1)]) {
        expect(group(dispatch(requestId))).not.toBe(group(other));
      }
    }
  );

  it('isolates a dispatch without a request id', () => {
    expect(group(dispatch(undefined, 7))).not.toBe(group(dispatch(undefined, 8)));
  });
});

const hasBash = spawnSync('bash', ['-c', '[[ "$PROBE" == 1 ]]'], { env: { ...process.env, PROBE: '1' } }).status === 0;

describe.skipIf(!hasBash)('the never-started check of ci-failure-analysis.yml', () => {
  const step = analysis.jobs['source-ran'].steps.find(({ id }) => id === 'jobs');

  function check(gh) {
    const root = temporary();
    const output = join(root, 'output');
    const summary = join(root, 'summary');
    const result = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-eo', 'pipefail', '-c', `gh() { ${gh}; }\n${step.run}`],
      {
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          REPO: 'o/r',
          RUN_ID: '123',
          RUN_ATTEMPT: '2',
          HEAD_SHA: sha(9),
        },
        encoding: 'utf8',
      }
    );
    expect(result.status, result.stderr).toBe(0);
    return { output: readFileSync(output, 'utf8'), out: result.stdout };
  }

  it('skips the analyzer only for a complete, empty job list of the exact attempt, and says what is unknown', () => {
    const { output, out } = check('echo "0 0"');
    expect(output).toBe('ran=false\n');
    expect(out).toContain(`attempt 2 (commit ${sha(9)}) was cancelled before any job started`);
    expect(out).toContain('cause is not established');
    expect(step.run).toContain('actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs');
  });

  it.each(['echo "3 1"', 'echo "1 0"', 'echo "null 0"', 'echo ""', 'return 1'])('analyzes after gh: %s', (gh) => {
    expect(check(gh).output).toBe('ran=true\n');
  });

  it('is asked only about a cancelled main push, and anything but its explicit no is analyzed', () => {
    expect(analysis.jobs['source-ran'].if).toContain("github.event.workflow_run.conclusion == 'cancelled'");
    expect(analysis.jobs['source-ran'].if).not.toContain("'failure'");
    expect(analysis.jobs['analyze-failure'].needs).toBe('source-ran');
    expect(analysis.jobs['analyze-failure'].if).toContain("always() && needs.source-ran.outputs.ran != 'false' &&");
  });
});
