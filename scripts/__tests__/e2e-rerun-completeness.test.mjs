import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assertE2ESkipBaselineAcrossShards, E2E_SHARD_PLAN } from '../e2e-skip-baseline.mjs';

const exec = promisify(execFile);
const script = join(process.cwd(), 'scripts', 'e2e-skip-baseline.mjs');
const sourceSha = 'a'.repeat(40);
const workflowSha = 'b'.repeat(40);
const runId = '123456789';
const expectedEnv = {
  E2E_EXPECTED_SOURCE_SHA: sourceSha,
  E2E_EXPECTED_WORKFLOW_SHA: workflowSha,
  E2E_EXPECTED_RUN_ID: runId,
  E2E_EXPECTED_RUN_ATTEMPT: '2',
};
const platforms = Object.keys(E2E_SHARD_PLAN);
const file = 'open-document.spec.ts';
const json = (value) => JSON.stringify(value);
const specId = (shard, index) => `shard-${shard}-test-${index}`;
const title = (shard, index) => `opens document ${shard}/${index}`;
const identity = (shard, index) => ({
  specId: specId(shard, index),
  projectId: 'Google Chrome',
  file,
  titlePath: [title(shard, index)],
  projectName: 'Google Chrome',
});
const baseline = { schemaVersion: 2, skippedTests: [identity(1, 0)] };

function suite(shards, inventory = false) {
  return {
    ...(inventory ? {} : { stats: { skipped: shards.includes(1) ? 1 : 0 }, errors: [] }),
    suites: [
      {
        title: file,
        file,
        specs: shards.flatMap((shard) =>
          [0, 1].map((index) => {
            const skipped = shard === 1 && index === 0;
            return {
              id: specId(shard, index),
              title: title(shard, index),
              file,
              tests: [
                inventory
                  ? { projectId: 'Google Chrome', projectName: 'Google Chrome' }
                  : {
                      projectId: 'Google Chrome',
                      projectName: 'Google Chrome',
                      expectedStatus: skipped ? 'skipped' : 'passed',
                      status: skipped ? 'skipped' : 'expected',
                      results: [{ status: skipped ? 'skipped' : 'passed', retry: 0 }],
                    },
              ],
            };
          })
        ),
      },
    ],
  };
}

const artifactName = (platform, shard, attempt) =>
  `playwright-report-${platform}-shard-${shard}-${runId}-attempt-${attempt}`;
const provenance = (platform, shard, attempt) => ({
  schemaVersion: 1,
  sourceSha,
  workflowSha,
  runId,
  runAttempt: attempt,
  platform,
  shard,
  totalShards: E2E_SHARD_PLAN[platform].length,
});

let root;
let full;
let partial;
let prior;
let baselinePath;

async function writeArtifact(directory, platform, shard, attempt) {
  const dest = join(directory, artifactName(platform, shard, attempt));
  await mkdir(join(dest, 'test-results'), { recursive: true });
  await writeFile(join(dest, 'test-results', 'results.json'), json(suite([shard])));
  await writeFile(join(dest, 'e2e-provenance.json'), json(provenance(platform, shard, attempt)));
  if (shard === 1) {
    await mkdir(join(dest, 'test-inventory'));
    await writeFile(join(dest, 'test-inventory', 'results.json'), json(suite(E2E_SHARD_PLAN[platform], true)));
  }
}

async function cli(directory) {
  try {
    const result = await exec(process.execPath, [script, '--artifacts-dir', directory, baselinePath], {
      env: { ...process.env, ...expectedEnv },
      maxBuffer: 2 * 1024 * 1024,
    });
    return { code: 0, ...result };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function withFileChange(filePath, change, check) {
  const original = await readFile(filePath, 'utf8');
  try {
    await writeFile(filePath, json(change(JSON.parse(original))));
    await check();
  } finally {
    await writeFile(filePath, original);
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'e2e-rerun-completeness-'));
  full = join(root, 'full');
  partial = join(root, 'partial');
  prior = join(root, 'prior');
  baselinePath = join(root, 'baseline.json');
  await Promise.all([mkdir(full), mkdir(partial), mkdir(prior), writeFile(baselinePath, json(baseline))]);
  const writes = [];
  for (const platform of platforms) {
    for (const shard of E2E_SHARD_PLAN[platform]) {
      writes.push(writeArtifact(full, platform, shard, 2));
      // Two failed jobs reran. The other 14 successful artifacts belong to attempt 1.
      const reran = shard === 1 && (platform === 'linux' || platform === 'windows');
      writes.push(writeArtifact(reran ? partial : prior, platform, shard, reran ? 2 : 1));
    }
  }
  await Promise.all(writes);
}, 15_000);

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('E2E rerun coverage is attempt-specific', () => {
  it('accepts a complete current attempt with real inventories and reviewed skips', async () => {
    const result = await cli(full);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('1 skipped identities across 16 reports');
  });

  it('rejects a failed-jobs-only rerun even when 14 prior artifacts exist separately', async () => {
    const result = await cli(partial);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('INCOMPLETE COVERAGE');
    expect(await readdir(prior)).toHaveLength(14);
    expect(await readdir(partial)).toHaveLength(2);
    const missing = result.stderr.match(/Missing E2E shard report\(s\): ([^\n]+)/)?.[1].split(', ');
    expect(missing).toHaveLength(14);
    expect(missing).not.toContain('linux shard 1');
    expect(missing).not.toContain('windows shard 1');
    expect(result.stderr).toMatch(/run the entire workflow/i);
  });

  it('rejects mixed attempts and mismatched source, workflow or run identities', async () => {
    const name = artifactName('linux', 2, 2);
    const dir = join(full, name);
    const priorDir = join(full, artifactName('linux', 2, 1));
    try {
      await rename(dir, priorDir);
      await withFileChange(
        join(priorDir, 'e2e-provenance.json'),
        (p) => ({ ...p, runAttempt: 1 }),
        async () => {
          const result = await cli(full);
          expect(result.code).not.toBe(0);
          expect(result.stderr).toMatch(/provenance|more than one run\/attempt/i);
        }
      );
    } finally {
      await rename(priorDir, dir);
    }
    const receipt = join(dir, 'e2e-provenance.json');
    for (const change of [{ sourceSha: 'c'.repeat(40) }, { workflowSha: 'c'.repeat(40) }, { runId: '987654321' }]) {
      await withFileChange(
        receipt,
        (p) => ({ ...p, ...change }),
        async () => {
          const result = await cli(full);
          expect(result.code).not.toBe(0);
          expect(result.stderr).toMatch(/provenance/i);
        }
      );
    }
  });

  it('rejects a missing shard-1 inventory', async () => {
    const inventory = join(full, artifactName('windows', 1, 2), 'test-inventory', 'results.json');
    const original = await readFile(inventory);
    try {
      await rm(inventory);
      const result = await cli(full);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/inventory.*(unreadable|cannot read)|cannot read.*inventory/i);
    } finally {
      await writeFile(inventory, original);
    }
  });

  it('rejects duplicate shard entries before treating their reports as coverage', () => {
    const entry = { platform: 'linux', shard: 1, report: suite([1]) };
    expect(() => assertE2ESkipBaselineAcrossShards([entry, entry], baseline)).toThrow(
      'Duplicate E2E report for linux shard 1'
    );
  });
});
