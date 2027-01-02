/**
 * PEWORK-2274: a draft pull request starts no expensive job and is never reported as qualified.
 *
 * The first step of `validate-dispatch` is run as GitHub runs `shell: bash`, and the job graph is read from ci.yml.
 * The only writes are the step's output file, under the OS temporary directory, removed after each case.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Each gate case starts bash, which a loaded runner is slow to do.
vi.setConfig({ testTimeout: 20000 });

const workflow = parseYaml(readFileSync(join(import.meta.dirname, '../../.github/workflows/ci.yml'), 'utf8'));
const step = workflow.jobs['validate-dispatch'].steps.find(({ id }) => id === 'validate');

const QUALIFYING = [
  'validate-dispatch',
  'ci-checks',
  'unit-tests',
  'unit-coverage',
  'e2e-unit',
  'windows-platform-tests',
  'e2e',
  'e2e-skip-baseline',
];

const hasBash = spawnSync('bash', ['-c', '[[ "$PROBE" == 1 ]]'], { env: { ...process.env, PROBE: '1' } }).status === 0;

/** A `run:` block as GitHub runs `shell: bash`. */
const bash = (script, env) => {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
};

const verdict = workflow.jobs.ci.steps.find(({ name }) => name === 'Enforce required checks');

/** The final check, with every required job successful unless `results` says otherwise. */
function aggregate(results = {}) {
  const env = {};
  for (const [name, expression] of Object.entries(verdict.env)) {
    const job = /^\$\{\{ needs\.([a-z0-9-]+)\.result \}\}$/.exec(expression)?.[1];
    if (!job) throw new Error(`Unexpected step input: ${expression}`);
    env[name] = results[job] ?? 'success';
  }
  return bash(verdict.run, env);
}

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SHA = 'a'.repeat(40);

function validate(event, { draft = '', dispatch = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ph-draft-'));
  roots.push(root);
  const output = join(root, 'output');
  writeFileSync(output, '');
  const expressions = {
    '${{ github.event.client_payload.request_id }}': dispatch ? 'b'.repeat(32) : '',
    '${{ github.event.client_payload.source_sha }}': dispatch ? SHA : '',
    '${{ github.event.client_payload.expected_workflow_sha }}': dispatch ? SHA : '',
    '${{ github.event.pull_request.draft }}': draft,
    '${{ github.sha }}': SHA,
    '${{ github.ref }}': 'refs/heads/main',
  };
  const env = {
    GITHUB_EVENT_NAME: event,
    GITHUB_REPOSITORY: 'Bohdanus/ph',
    GITHUB_SHA: SHA,
    GITHUB_OUTPUT: output,
  };
  for (const [name, expression] of Object.entries(step.env)) {
    if (!(expression in expressions)) throw new Error(`Unexpected step input: ${expression}`);
    env[name] = expressions[expression];
  }
  const { status, out } = bash(step.run, env);
  return { status, out, output: readFileSync(output, 'utf8') };
}

describe.skipIf(!hasBash)('the draft gate of ci.yml', () => {
  it('stops a draft with its own marker and hands no source to the jobs behind it', () => {
    const run = validate('pull_request', { draft: 'true' });
    expect(run.status).not.toBe(0);
    expect(run.out).toContain('DRAFT_NOT_QUALIFIED');
    expect(run.output).toBe('');
  });

  it('lets a pull request that is ready through', () => {
    const run = validate('pull_request', { draft: 'false' });
    expect(run.status).toBe(0);
    expect(run.output).toBe(`source_sha=${SHA}\n`);
  });

  it.each(['', 'null', 'False', '0', 'false '])('refuses the unreadable draft state %j', (draft) => {
    const run = validate('pull_request', { draft });
    expect(run.status).not.toBe(0);
    expect(run.output).toBe('');
  });

  it('asks nothing about drafts of a main push or a mirror dispatch', () => {
    for (const run of [validate('push'), validate('repository_dispatch', { dispatch: true })]) {
      expect(run.status).toBe(0);
      expect(run.output).toBe(`source_sha=${SHA}\n`);
    }
  });
});

describe('the jobs behind the draft gate', () => {
  it('runs again when a draft is marked ready, and supersedes a run when it goes back to draft', () => {
    expect(workflow.on.pull_request).toEqual({
      branches: ['main'],
      types: ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft'],
    });
    expect(workflow.on.push).toEqual({ branches: ['main'] });
    expect(workflow.on.repository_dispatch).toEqual({ types: ['mirror-e2e-full'] });
  });

  it('starts no job unless source validation passed', () => {
    const gated = Object.entries(workflow.jobs).filter(
      ([name]) => !['validate-dispatch', 'capture-push-boundary', 'ci'].includes(name)
    );
    expect(gated.length).toBeGreaterThan(0);
    for (const [name, job] of gated) {
      expect([job.needs].flat(), name).toContain('validate-dispatch');
      if (job.if?.includes('always()')) {
        expect(job.if, name).toContain("needs.validate-dispatch.result == 'success'");
      }
    }
    expect(workflow.jobs['capture-push-boundary'].if).toContain("github.event_name == 'push'");
  });

  it('keeps the final check running over every required job, so a stopped draft is not green', () => {
    expect(workflow.jobs.ci.if).toBe('${{ always() }}');
    expect(workflow.jobs.ci.needs).toEqual(QUALIFYING);
  });
});

describe.skipIf(!hasBash)('the final check of ci.yml', () => {
  it('passes only over the results of the required jobs', () => {
    expect(Object.values(verdict.env)).toEqual(QUALIFYING.map((job) => `\${{ needs.${job}.result }}`));
    expect(aggregate().status).toBe(0);
  });

  it('fails a stopped draft, where the jobs behind the gate are skipped', () => {
    const skipped = Object.fromEntries(QUALIFYING.map((job) => [job, 'skipped']));
    expect(aggregate({ ...skipped, 'validate-dispatch': 'failure' }).status).not.toBe(0);
  });

  it.each(QUALIFYING)('fails when %s did not succeed', (job) => {
    for (const result of ['failure', 'skipped', 'cancelled', '']) {
      expect(aggregate({ [job]: result }).status, result).not.toBe(0);
    }
  });
});
