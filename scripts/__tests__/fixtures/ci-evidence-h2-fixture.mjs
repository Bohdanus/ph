import { createHash } from 'node:crypto';

import { collectEvidence } from '../../lib/ci-evidence/collector.mjs';
import { verifyInvocationManifest } from '../../lib/ci-evidence/identity.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function evidenceFixture(
  taskId = 'PEWORK-9001',
  { empty = false, setupError = false, setupMessage = 'synthetic setup failure' } = {}
) {
  const specs = empty
    ? []
    : ['first', 'second'].map((title, index) => ({
        id: 'spec-' + index,
        title,
        file: 'e2e/example.spec.ts',
        tests: [
          {
            projectName: 'Chrome',
            projectId: 'chrome',
            status: 'unexpected',
            expectedStatus: 'passed',
            results: [
              { status: 'failed', retry: 0, errors: [{ name: 'AssertionError', message: 'synthetic ' + title }] },
            ],
          },
        ],
      }));
  const bytes = Buffer.from(
    JSON.stringify({
      stats: { expected: 0, unexpected: specs.length, flaky: 0, skipped: 0 },
      suites: [{ title: 'e2e/example.spec.ts', file: 'e2e/example.spec.ts', specs }],
      errors: setupError ? [{ name: 'Error', message: setupMessage }] : [],
    })
  );
  const source = {
    taskId,
    attempt: 1,
    repository: 'Bohdanus/ph',
    workflow: 'ci.yml',
    runId: 'run-1',
    runAttempt: 1,
    job: 'browser',
    platform: 'linux',
    shard: '1/1',
    commitSha: 'a'.repeat(40),
    channel: 'mirror',
    artifactId: 'report',
    format: 'json',
    reportSha256: sha(bytes),
    reportBytes: bytes.length,
  };
  const manifestBytes = Buffer.from(JSON.stringify({ kind: 'ci-invocation-manifest', ...source }));
  const manifestSha256 = sha(manifestBytes);
  const manifest = verifyInvocationManifest(manifestBytes, manifestSha256);
  const { packet } = collectEvidence({
    manifest,
    deliveries: [{ deliveryId: 'delivery', controllerSource: source, bytes }],
  });
  return { packet, identity: { incidentId: 'incident-' + taskId, taskId, attempt: 1, manifestSha256 } };
}

export function workerResponse(binding, ledger, overrides = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    binding,
    failureLedger: [...ledger],
    observations: [{ kind: 'hypothesis', text: 'The cause remains unproven.', refs: [ledger[0]] }],
    ...overrides,
  });
}
