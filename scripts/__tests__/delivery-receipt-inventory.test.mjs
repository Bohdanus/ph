import { describe, expect, it } from 'vitest';
import { main } from '../delivery-receipt.mjs';

const candidate = 'a'.repeat(40);
const other = 'b'.repeat(40);
const args = [
  '--ticket',
  'PEWORK-1919',
  '--candidate',
  candidate,
  '--github',
  'a/b',
  '--require',
  'ci.yml',
  '--workflow',
  'ci.yml',
  '--event',
  'push',
  '--branch',
  'main',
  '--json',
];

function fixture() {
  return {
    listing: { total_count: 1, workflow_runs: [{ id: 7 }] },
    detail: {
      id: 7,
      run_attempt: 1,
      path: '.github/workflows/ci.yml',
      event: 'push',
      head_branch: 'main',
      head_sha: candidate,
      status: 'completed',
      conclusion: 'success',
    },
    jobs: {
      total_count: 1,
      jobs: [{ id: 11, run_id: 7, run_attempt: 1, name: 'check', status: 'completed', conclusion: 'success' }],
    },
  };
}

function observe(data, extraArgs = args, contains = false) {
  let output;
  const git = (command) =>
    command[0] === 'ls-remote'
      ? { status: 0, stdout: `${candidate}\trefs/heads/main` }
      : command[0] === 'merge-base'
        ? { status: contains ? 0 : 1, stdout: '' }
        : { status: 0, stdout: candidate };
  const getJson = (endpoint) =>
    endpoint.includes('?head_sha=') ? data.listing : endpoint.includes('/jobs?') ? data.jobs : data.detail;
  expect(
    main(extraArgs, {
      git,
      getJson,
      out: (value) => {
        output = JSON.parse(value);
      },
    })
  ).toBe(0);
  return output;
}

describe('post-push receipt requires a complete exact inventory', () => {
  it('proves a completed exact main run with complete observations', () => {
    const result = observe(fixture());
    expect(result.proof).toBe('delivered-and-proven');
    expect(result.ci.results[0]).toMatchObject({ status: 'passed', branch: 'main', testedSha: candidate });
  });

  it('accepts a complete empty job inventory for a run-level workflow result', () => {
    const data = fixture();
    data.jobs = { total_count: 0, jobs: [] };
    expect(observe(data).proof).toBe('delivered-and-proven');
  });

  it.each([
    ['missing listing count', (v) => delete v.listing.total_count],
    [
      'negative listing count',
      (v) => {
        v.listing.total_count = -1;
      },
    ],
    [
      'contradictory listing count',
      (v) => {
        v.listing.total_count = 0;
      },
    ],
    ['missing listing array', (v) => delete v.listing.workflow_runs],
    [
      'duplicate run id',
      (v) => {
        v.listing = { total_count: 2, workflow_runs: [{ id: 7 }, { id: 7 }] };
      },
    ],
    [
      'mismatched detail id',
      (v) => {
        v.detail.id = 8;
      },
    ],
    [
      'mismatched listed attempt',
      (v) => {
        v.listing.workflow_runs[0].run_attempt = 2;
      },
    ],
    [
      'mismatched listed branch',
      (v) => {
        v.listing.workflow_runs[0].head_branch = 'elsewhere';
      },
    ],
    ['missing attempt', (v) => delete v.detail.run_attempt],
    ['missing jobs count', (v) => delete v.jobs.total_count],
    [
      'contradictory jobs count',
      (v) => {
        v.jobs.total_count = 0;
      },
    ],
    ['missing jobs array', (v) => delete v.jobs.jobs],
    [
      'duplicate job id',
      (v) => {
        v.jobs.jobs.push({ ...v.jobs.jobs[0] });
        v.jobs.total_count = 2;
      },
    ],
    [
      'wrong job attempt',
      (v) => {
        v.jobs.jobs[0].run_attempt = 2;
      },
    ],
    [
      'wrong job SHA',
      (v) => {
        v.jobs.jobs[0].head_sha = other;
      },
    ],
    [
      'missing completed job conclusion',
      (v) => {
        delete v.jobs.jobs[0].conclusion;
      },
    ],
    [
      'completed run with a pending job',
      (v) => {
        v.jobs.jobs[0].status = 'in_progress';
      },
    ],
  ])('does not certify %s', (_description, change) => {
    const data = fixture();
    change(data);
    const result = observe(data);
    expect(result.proof).toBe('incomplete');
    expect(result.ci).toMatchObject({ access: 'unavailable', unavailableReason: expect.any(String) });
  });

  it.each(['listing', 'jobs'])('does not certify a truncated %s', (which) => {
    const data = fixture();
    data[which].total_count += 1;
    const result = observe(data);
    expect(result.proof).toBe('incomplete');
    expect(result.ci).toMatchObject({ access: 'direct', truncated: true });
    expect(result.ci.results[0].status).toBe('unverified');
  });

  it('distinguishes a wrong branch from a missing branch', () => {
    const data = fixture();
    data.detail.head_branch = 'feature';
    expect(observe(data).ci.results[0].status).toBe('wrong-branch');
    delete data.detail.head_branch;
    expect(observe(data).ci.results[0].status).toBe('unverified');
  });

  it('does not select the first of two jobs with the same required name', () => {
    const data = fixture();
    data.jobs.jobs.push({ ...data.jobs.jobs[0], id: 12, conclusion: 'failure' });
    data.jobs.total_count = 2;
    const custom = args.map((arg) => (arg === 'ci.yml' ? 'ci.yml' : arg));
    custom[custom.indexOf('--require') + 1] = 'check';
    const result = observe(data, custom);
    expect(result.ci.results[0]).toMatchObject({ status: 'unverified', reason: expect.stringMatching(/duplicate/) });
    expect(result.proof).toBe('incomplete');
  });

  it.each([
    ['queued', null, 'pending'],
    ['completed', 'failure', 'failed'],
    ['completed', 'cancelled', 'cancelled'],
  ])('reports %s/%s honestly', (status, conclusion, expected) => {
    const data = fixture();
    data.detail.status = status;
    data.detail.conclusion = conclusion;
    expect(observe(data).ci.results[0].status).toBe(expected);
  });

  it.each(['pull_request', 'workflow_dispatch'])('keeps %s usable without a branch expectation', (event) => {
    const data = fixture();
    data.detail.event = event;
    data.detail.head_branch = 'feature';
    const custom = args.filter((arg, index) => arg !== '--branch' && args[index - 1] !== '--branch');
    custom[custom.indexOf('--event') + 1] = event;
    expect(observe(data, custom).proof).toBe('delivered-and-proven');
  });

  it('does not call an unrelated revision exact proof', () => {
    const data = fixture();
    data.detail.head_sha = other;
    expect(observe(data).ci.results[0].status).not.toBe('passed');
  });

  it('can report a separately requested containing revision without calling it exact', () => {
    const data = fixture();
    data.listing = { total_count: 0, workflow_runs: [] };
    data.detail.head_sha = other;
    const result = observe(data, [...args, '--run', '7'], true);
    expect(result.ci.results[0]).toMatchObject({ status: 'passed', relation: 'contains', testedSha: other });
  });

  it('uses the pinned run attempt in the job endpoint', () => {
    const data = fixture();
    data.detail.run_attempt = 3;
    data.jobs.jobs[0].run_attempt = 3;
    const seen = [];
    let output;
    const git = (command) => ({
      status: 0,
      stdout: command[0] === 'ls-remote' ? `${candidate}\trefs/heads/main` : candidate,
    });
    const getJson = (endpoint) => {
      seen.push(endpoint);
      return endpoint.includes('?head_sha=') ? data.listing : endpoint.includes('/jobs?') ? data.jobs : data.detail;
    };
    main(args, {
      git,
      getJson,
      out: (value) => {
        output = JSON.parse(value);
      },
    });
    expect(output.proof).toBe('delivered-and-proven');
    expect(seen).toContain('repos/a/b/actions/runs/7/attempts/3/jobs?per_page=100');
  });
});
