// The manual reconciliation CLI feeds earlier verified receipts into selection (PEWORK-1826). GitHub and the two child
// processes (`git`, `gh`) are in-memory fakes; the CLI entry and the download adapter are the real ones.
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  RECONCILE_JOB_NAME,
  RECONCILE_STEP_NAME,
  REPORT_CLOCK_TOLERANCE_MS,
  runReconciliationCli,
} from '../ci-reconcile.mjs';
import { RECONCILE_WINDOW_LIMITS } from '../lib/ci-reconcile-window-coverage.mjs';

const REPO = 'Bohdanus/ph';
const ROLLOUT = '1'.repeat(40);
const DISPATCH_SHA = 'c'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const START = Date.parse('2026-12-11T00:00:00.000Z');
const SLOT = 30 * 60_000;
const ids = (from, count) => Array.from({ length: count }, (_, index) => from + index);
const shaOf = (id) => id.toString(16).padStart(40, 'd');
const iso = (ms) => new Date(ms).toISOString();

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const executedJobs = (stepConclusion = 'success') => [
  {
    name: RECONCILE_JOB_NAME,
    status: 'completed',
    conclusion: 'success',
    steps: [{ name: RECONCILE_STEP_NAME, status: 'completed', conclusion: stepConclusion, started_at: iso(START) }],
  },
];

/** An in-memory GitHub with `count` failed CI attempts and every manual pass dispatched so far. */
function world(count = 40) {
  const root = mkdtempSync(join(tmpdir(), 'ci-reconcile-adapter-'));
  roots.push(root);
  const state = {
    passes: [],
    downloads: [],
    head: DISPATCH_SHA,
    download: (pass, dir) => writeFileSync(join(dir, `ci-reconciliation-${pass.runId}.json`), pass.text),
    jobsFail: false,
    artifactSize: 512,
    calls: [],
    clock: START,
  };
  const repository = { full_name: REPO };
  const sources = ids(1000, count).map((id) => ({
    id,
    run_attempt: 1,
    event: 'push',
    status: 'completed',
    conclusion: 'failure',
    head_branch: 'main',
    head_repository: repository,
    head_sha: shaOf(id),
    updated_at: iso(START - 10 * 86_400_000 + id * 1000),
  }));
  const artifact = (name, runId, headSha, size = 512) => ({
    id: runId + 100,
    name,
    size_in_bytes: size,
    expired: false,
    workflow_run: { id: runId, head_sha: headSha, head_branch: 'main' },
  });
  const list = (items) => ({ total_count: items.length, artifacts: items });
  const runsPage = (rows, page) => ({
    total_count: rows.length,
    workflow_runs: rows.slice((page - 1) * 100, page * 100),
  });
  const attemptRow = (pass) => ({
    id: pass.runId,
    run_attempt: pass.attempt,
    event: 'workflow_dispatch',
    workflow_id: 202,
    head_branch: 'main',
    head_repository: repository,
    head_sha: pass.headSha ?? DISPATCH_SHA,
    status: pass.status,
    conclusion: pass.conclusion,
    run_started_at: pass.startedAt === null ? null : iso(pass.startedAt),
    updated_at: iso(pass.endedAt),
  });
  const passOf = (runId, attempt) => state.passes.find((pass) => pass.runId === runId && pass.attempt === attempt);
  const latestRows = () =>
    [...new Set(state.passes.map(({ runId }) => runId))].map((runId) =>
      attemptRow(state.passes.filter((pass) => pass.runId === runId).at(-1))
    );

  const getJson = (endpoint) => {
    state.calls.push(endpoint);
    const url = new URL(endpoint, 'https://fake.invalid');
    const page = Number(url.searchParams.get('page') ?? 1);
    if (endpoint.endsWith('/actions/workflows/ci.yml')) return { id: 101, path: '.github/workflows/ci.yml' };
    if (endpoint.endsWith('/actions/workflows/ci-failure-analysis.yml'))
      return { id: 202, path: '.github/workflows/ci-failure-analysis.yml' };
    if (url.pathname.endsWith('/workflows/101/runs')) return runsPage(sources, page);
    if (url.pathname.endsWith('/workflows/202/runs')) {
      if (url.searchParams.get('event') === 'workflow_dispatch') return runsPage(latestRows(), page);
      return runsPage(
        sources.map(({ id, head_sha }) => ({
          id: id + 50_000,
          run_attempt: 1,
          event: 'workflow_run',
          status: 'completed',
          workflow_id: 202,
          display_title: `CI Failure Analysis source ${id} attempt 1`,
          head_branch: 'main',
          head_repository: repository,
          head_sha,
        })),
        page
      );
    }
    const attempt = url.pathname.match(/\/actions\/runs\/(\d+)\/attempts\/(\d+)(\/jobs)?$/);
    if (attempt) {
      const pass = passOf(Number(attempt[1]), Number(attempt[2]));
      if (!attempt[3]) return attemptRow(pass);
      if (state.jobsFail) throw new Error('GitHub API returned HTTP 502');
      return { total_count: pass.jobs.length, jobs: pass.jobs };
    }
    const runId = Number(url.pathname.match(/\/actions\/runs\/(\d+)\/artifacts$/)?.[1]);
    const name = url.searchParams.get('name');
    if (runId >= 90_000) {
      const pass = passOf(runId, Number(name.split('-attempt-')[1]));
      return list(
        pass?.text ? [{ ...artifact(name, runId, DISPATCH_SHA, state.artifactSize), expired: !!pass.expired }] : []
      );
    }
    const sourceId = runId >= 50_000 ? runId - 50_000 : runId;
    return list([artifact(name, runId, shaOf(sourceId))]);
  };

  const run = vi.fn((command, args) => {
    if (command === 'git' && args[0] === 'rev-parse') {
      return state.head
        ? { status: 0, stdout: state.head, stderr: '' }
        : { status: 128, stdout: '', stderr: 'no HEAD' };
    }
    if (command !== 'gh') throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
    const runId = Number(args[2]);
    const name = args[args.indexOf('--name') + 1];
    const dir = args[args.indexOf('--dir') + 1];
    state.downloads.push({ args, dir });
    const pass = passOf(runId, Number(name.split('-attempt-')[1]));
    const status = state.download(pass, dir);
    return { status: status ?? 0, stdout: '', stderr: status ? 'download failed' : '' };
  });

  /** One manual dispatch through the CLI; its report is uploaded unless told otherwise. */
  const dispatch = ({ slot = 0, upload = true, runId, attempt = 1, head = DISPATCH_SHA } = {}) => {
    const id = runId ?? 90_000 + state.passes.length;
    state.head = head;
    state.clock = Math.max(state.clock + 60_000, START + slot * SLOT);
    const nowMs = state.clock;
    const reportDir = join(root, `${id}-${attempt}`);
    runReconciliationCli(['--repo', REPO, '--run-id', String(id)], {
      env: { GITHUB_RUN_ID: String(id), GITHUB_RUN_ATTEMPT: String(attempt), GITHUB_SHA: DISPATCH_SHA },
      run,
      reportDir,
      log: { log: () => {}, error: () => {} },
      getJson,
      now: new Date(nowMs),
      rolloutSha: ROLLOUT,
      ancestorCheck: () => true,
    });
    const text = readFileSync(join(reportDir, `ci-reconciliation-${id}.json`), 'utf8');
    state.passes.push({
      runId: id,
      attempt,
      status: 'completed',
      conclusion: 'failure',
      startedAt: nowMs - 10_000,
      endedAt: nowMs + 10_000,
      text: upload ? text : null,
      jobs: executedJobs(),
    });
    return JSON.parse(text);
  };

  /** A pass that exists in the run list but never wrote a report. */
  const silentPass = (overrides) => {
    state.clock += 60_000;
    state.passes.push({
      runId: 90_000 + state.passes.length,
      attempt: 1,
      status: 'completed',
      conclusion: 'failure',
      startedAt: state.clock - 10_000,
      endedAt: state.clock + 10_000,
      text: null,
      jobs: executedJobs(),
      ...overrides,
    });
  };

  return { state, dispatch, silentPass, root };
}

const selected = (report) => report.attemptReceipts.selected.map(({ runId }) => Number(runId)).sort((a, b) => a - b);
const reasons = (report) => report.selection.rejectedReports.map(({ reason }) => reason);
const editReport = (pass, change) => {
  const value = JSON.parse(pass.text);
  change(value);
  pass.text = JSON.stringify(value);
};

describe('the CLI reads earlier receipts', () => {
  it.each([
    ['one slot', [0, 0, 0]],
    ['only even slots', [0, 2, 4]],
    ['irregular slots', [0, 7, 8]],
  ])('takes the uncovered attempts on the next manual run in %s', (_, slots) => {
    const { state, dispatch } = world();
    const [first, second, third] = slots.map((slot) => dispatch({ slot }));

    expect([...selected(first), ...selected(second)].sort((a, b) => a - b)).toEqual(ids(1000, 40));
    expect(second.selection).toMatchObject({ mode: 'verified-receipts', verifiedCovered: 20 });
    expect(third.selection).toMatchObject({
      verifiedCovered: 40,
      rejectedReports: [],
      historicalCoverage: { complete: true, coverageComplete: true },
    });
    expect(third.status).toBe('incomplete');
    expect(state.downloads[0].args).toEqual([
      'run',
      'download',
      '90000',
      '--repo',
      REPO,
      '--name',
      'ci-evidence-reconciliation-90000-attempt-1',
      '--dir',
      state.downloads[0].dir,
    ]);
    for (const { dir } of state.downloads) expect(existsSync(dir)).toBe(false);
  });

  it.each([
    ['the download fails', () => 1],
    ['the download leaves no report', () => 0],
    [
      'the report file is over the byte limit',
      (pass, dir) =>
        writeFileSync(
          join(dir, `ci-reconciliation-${pass.runId}.json`),
          pass.text + ' '.repeat(RECONCILE_WINDOW_LIMITS.reportBytes)
        ),
    ],
  ])('keeps the clock fallback and unknown coverage when %s', (_, download) => {
    const { state, dispatch } = world();
    dispatch();
    state.download = download;
    const next = dispatch();

    expect(next.selection).toMatchObject({ mode: 'clock-rotation', verifiedCovered: 0, lostPasses: 0 });
    expect(reasons(next)).toEqual(['report-read-failed']);
    expect(next.selection.historicalCoverage).toMatchObject({ complete: false, coverageComplete: false });
    for (const { dir } of state.downloads) expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('never follows a link in place of the report file', () => {
    const { state, dispatch, root } = world();
    dispatch();
    const outside = join(root, 'outside.json');
    writeFileSync(outside, state.passes[0].text);
    state.download = (pass, dir) => symlinkSync(outside, join(dir, `ci-reconciliation-${pass.runId}.json`));

    expect(reasons(dispatch())).toEqual(['report-read-failed']);
  });

  it('does not download an artifact larger than a report can be', () => {
    const { state, dispatch } = world();
    dispatch();
    state.artifactSize = RECONCILE_WINDOW_LIMITS.reportBytes + 1;
    const next = dispatch();

    expect(state.downloads).toEqual([]);
    expect(reasons(next)).toEqual(['report-byte-limit']);
  });
});

describe('a report earns coverage only for the code its run is credited with', () => {
  it.each([
    ['the checkout had moved to another commit', OTHER_SHA],
    ['HEAD could not be read', null],
  ])('refuses the report of a pass where %s', (_, head) => {
    const { dispatch } = world();
    const first = dispatch({ head });
    const next = dispatch();

    expect(first.attemptReceipts.executedSha).toBe(head);
    expect(next.selection).toMatchObject({ mode: 'clock-rotation', verifiedCovered: 0 });
    expect(reasons(next)).toEqual(['report-code-unverified']);
  });

  it('refuses an older report that never recorded the executed commit', () => {
    const { state, dispatch } = world();
    dispatch();
    editReport(state.passes[0], (value) => delete value.attemptReceipts.executedSha);

    expect(reasons(dispatch())).toEqual(['report-code-unverified']);
  });
});

describe('a report time must fall inside its exact run attempt', () => {
  const checkedAt = (pass) => Date.parse(JSON.parse(pass.text).checkedAt);

  it.each([
    ['before the attempt started', (pass) => (pass.startedAt = checkedAt(pass) + REPORT_CLOCK_TOLERANCE_MS + 1)],
    ['after the attempt ended', (pass) => (pass.endedAt = checkedAt(pass) - REPORT_CLOCK_TOLERANCE_MS - 1)],
    ['1970', (pass) => editReport(pass, (value) => (value.checkedAt = '1970-01-01T00:00:00.000Z'))],
  ])('refuses a check time %s', (_, change) => {
    const { state, dispatch } = world();
    dispatch();
    change(state.passes[0]);
    const next = dispatch();

    expect(next.selection.verifiedCovered).toBe(0);
    expect(reasons(next)).toEqual(['report-time-outside-attempt']);
  });

  it('allows exactly the clock tolerance on both ends', () => {
    // GitHub's attempt times are whole seconds; any wider slack needs its own evidence.
    expect(REPORT_CLOCK_TOLERANCE_MS).toBe(1000);
    const { state, dispatch } = world();
    dispatch();
    state.passes[0].startedAt = checkedAt(state.passes[0]) + REPORT_CLOCK_TOLERANCE_MS;
    state.passes[0].endedAt = state.passes[0].startedAt;
    expect(dispatch().selection.verifiedCovered).toBe(20);

    const early = world();
    early.dispatch();
    early.state.passes[0].endedAt = checkedAt(early.state.passes[0]) - REPORT_CLOCK_TOLERANCE_MS;
    expect(early.dispatch().selection.verifiedCovered).toBe(20);
  });

  it('keeps coverage unknown when the attempt times are missing', () => {
    const { state, dispatch } = world();
    dispatch();
    state.passes[0].startedAt = null;
    const next = dispatch();

    expect(next.selection).toMatchObject({ mode: 'clock-rotation', verifiedCovered: 0, lostPasses: 0 });
    expect(reasons(next)).toEqual(['report-attempt-timing-unverified']);
  });

  it('dates an earlier attempt by its own interval, not by the latest rerun', () => {
    const { state, dispatch } = world(60);
    dispatch({ runId: 90_000 });
    dispatch({ runId: 90_000, attempt: 2 });
    const next = dispatch();

    expect(next.selection).toMatchObject({ verifiedReports: 2, verifiedCovered: 40, rejectedReports: [] });
    expect(state.calls).toContain(`/repos/${REPO}/actions/runs/90000/attempts/1`);

    // A time that fits only the rerun is wrong for the first attempt.
    editReport(state.passes[0], (value) => (value.checkedAt = iso(state.passes[1].startedAt + 10_000)));
    expect(reasons(dispatch())).toEqual(['report-time-outside-attempt']);
  });
});

describe('only a pass that ran and left no report moves the batch on', () => {
  /** Sixty attempts, the first twenty covered by one verified report. */
  const covered = () => {
    const fake = world(60);
    fake.dispatch();
    return fake;
  };

  it.each([
    ['a queued run', { status: 'queued', conclusion: null, jobs: [] }],
    ['a running run', { status: 'in_progress', conclusion: null, jobs: [] }],
    ['a run cancelled before any job', { conclusion: 'cancelled', jobs: [] }],
    [
      'a run cancelled before a runner',
      {
        conclusion: 'cancelled',
        jobs: [{ name: RECONCILE_JOB_NAME, status: 'completed', conclusion: 'cancelled', steps: [] }],
      },
    ],
    ['a run whose reconcile step was skipped', { jobs: executedJobs('skipped') }],
    [
      'a run whose reconcile step was cancelled before it started',
      {
        conclusion: 'cancelled',
        jobs: [
          {
            name: RECONCILE_JOB_NAME,
            conclusion: 'cancelled',
            steps: [{ name: RECONCILE_STEP_NAME, conclusion: 'cancelled', started_at: null }],
          },
        ],
      },
    ],
  ])('ignores %s', (_, pass) => {
    const { dispatch, silentPass } = covered();
    silentPass(pass);
    const next = dispatch();

    expect(next.selection).toMatchObject({ verifiedCovered: 20, lostPasses: 0, rejectedReports: [] });
    expect(selected(next)).toEqual(ids(1020, 20));
  });

  it.each(['success', 'failure', 'cancelled'])(
    'moves on after a reconcile step that ended in %s and left no report, earning no coverage',
    (conclusion) => {
      const { dispatch, silentPass } = covered();
      silentPass({ jobs: executedJobs(conclusion) });
      const next = dispatch();

      expect(next.selection).toMatchObject({ verifiedCovered: 20, lostPasses: 1 });
      expect(reasons(next)).toEqual(['report-artifact-unusable']);
      expect(selected(next)).toEqual(ids(1040, 20));
    }
  );

  it.each([
    ['cannot be trusted', (pass) => editReport(pass, (value) => delete value.attemptReceipts.executedSha)],
    ['has expired', (pass) => (pass.expired = true)],
  ])('moves on after a pass whose report %s', (_, change) => {
    const { state, dispatch } = world(80);
    dispatch();
    dispatch({ upload: true });
    change(state.passes[1]);
    const next = dispatch();

    expect(next.selection).toMatchObject({ verifiedCovered: 20, lostPasses: 1 });
  });

  it('does not use an earlier attempt whose own record names another commit', () => {
    const { state, dispatch } = world(60);
    dispatch({ runId: 90_000 });
    dispatch({ runId: 90_000, attempt: 2 });
    state.passes[0].headSha = OTHER_SHA;
    const next = dispatch();

    expect(next.selection).toMatchObject({ verifiedReports: 1, lostPasses: 0 });
    expect(reasons(next)).toEqual(['report-attempt-metadata-unverified']);
  });

  it.each([
    ['the job list cannot be read', (state) => (state.jobsFail = true)],
    ['the job list does not show the step', (state) => (state.passes.at(-1).jobs[0].steps[0].name = 'Renamed')],
  ])('does not call a pass lost when %s', (_, change) => {
    const { state, dispatch, silentPass } = covered();
    silentPass();
    change(state);
    const next = dispatch();

    expect(next.selection).toMatchObject({ verifiedCovered: 20, lostPasses: 0 });
    expect(reasons(next)).toEqual(['report-execution-unverified']);
    expect(selected(next)).toEqual(ids(1020, 20));
  });

  it('keeps a completed first attempt while its rerun is still running', () => {
    const { dispatch, silentPass } = covered();
    silentPass({ runId: 90_000, attempt: 2, status: 'in_progress', conclusion: null, jobs: [] });
    const next = dispatch();

    expect(next.selection).toMatchObject({ verifiedCovered: 20, lostPasses: 0, rejectedReports: [] });
    expect(selected(next)).toEqual(ids(1020, 20));
  });

  it('claims nothing when no verified report exists at all', () => {
    const { dispatch, silentPass } = world(60);
    silentPass();
    const next = dispatch();

    expect(next.selection).toMatchObject({ mode: 'clock-rotation', verifiedCovered: 0, lostPasses: 0 });
  });
});

describe('the manual workflow matches what the reader checks', () => {
  const workflow = parseYaml(
    readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ci-failure-analysis.yml'), 'utf8')
  );
  const job = workflow.jobs[RECONCILE_JOB_NAME];

  it('checks out the dispatched commit, not the moving branch', () => {
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout.with.ref).toBe('${{ github.sha }}');
  });

  it('keeps the job and step names used to tell whether a pass ran', () => {
    expect(job.name).toBeUndefined();
    expect(job.steps.find((step) => step.name === RECONCILE_STEP_NAME).run).toContain('scripts/ci-reconcile.mjs');
  });
});
