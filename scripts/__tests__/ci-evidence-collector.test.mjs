import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  collectEvidence,
  EVIDENCE_LIMITS,
  modelCacheKey,
  parseArtifactInWorker,
  validateInterpretationResponse,
} from '../lib/ci-evidence/collector.mjs';
import { createFileAttemptJournal, interpretUnresolvedQuestion } from '../lib/ci-evidence/model-extraction.mjs';
import { verifyInvocationManifest } from '../lib/ci-evidence/identity.mjs';
import {
  collectFromFiles,
  parseArgs,
  parseInIsolatedProcess,
  readBoundedFile,
  runCiEvidence,
} from '../ci-evidence.mjs';

vi.setConfig({ testTimeout: 15_000 });

const temporaryDirectories = [];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const makeTempDirectory = async (prefix) => mkdtemp(join(await realpath(tmpdir()), prefix));
const taskId = 'PEWORK-146';
const h0CaseManifest = JSON.parse(readFileSync('scripts/__tests__/fixtures/ci-evidence-h0-cases.json', 'utf8'));
const h0Projection = JSON.parse(readFileSync('scripts/__tests__/fixtures/ci-evidence-h0-reports.json', 'utf8'));
const sourceBase = {
  taskId,
  attempt: 1,
  repository: 'Bohdanus/ph',
  workflow: 'ci.yml',
  runId: 'run-27',
  runAttempt: 1,
  job: 'e2e-linux',
  platform: 'linux',
  shard: '1/2',
  commitSha: 'a'.repeat(40),
  channel: 'mirror',
  artifactId: 'artifact-27',
  format: 'json',
};

function playwrightReport() {
  return {
    source: { channel: 'origin', repository: 'attacker/private-fork', commitSha: 'b'.repeat(40) },
    stats: { expected: 2, unexpected: 0, flaky: 1, skipped: 2, interrupted: 1, secret: 'api_key=synthetic-secret' },
    suites: [
      {
        title: 'e2e/sample.spec.ts',
        file: 'e2e/sample.spec.ts',
        specs: [
          {
            id: 'spec-flaky',
            title: 'retries once',
            file: 'e2e/sample.spec.ts',
            tests: [
              {
                projectName: 'Google Chrome',
                projectId: 'chrome',
                status: 'flaky',
                expectedStatus: 'passed',
                results: [
                  {
                    status: 'failed',
                    retry: 0,
                    duration: 12,
                    errors: [{ name: 'AssertionError', message: 'expected api_key=synthetic-secret' }],
                  },
                  { status: 'passed', retry: 1, duration: 8 },
                ],
              },
            ],
          },
          {
            id: 'spec-expected-fail',
            title: 'known expected failure',
            file: 'e2e/sample.spec.ts',
            tests: [
              {
                projectName: 'Google Chrome',
                projectId: 'chrome',
                status: 'expected',
                expectedStatus: 'failed',
                results: [
                  { status: 'failed', retry: 0, errors: [{ name: 'Error', message: 'synthetic expected failure' }] },
                ],
              },
            ],
          },
          {
            id: 'spec-not-run',
            title: 'cancelled before start',
            file: 'e2e/sample.spec.ts',
            tests: [
              {
                projectName: 'Google Chrome',
                projectId: 'chrome',
                status: 'skipped',
                expectedStatus: 'passed',
                results: [{ status: 'interrupted', retry: 0 }],
              },
            ],
          },
          {
            id: 'spec-skip',
            title: 'explicitly skipped',
            file: 'e2e/sample.spec.ts',
            tests: [
              {
                projectName: 'Google Chrome',
                projectId: 'chrome',
                status: 'skipped',
                expectedStatus: 'skipped',
                results: [],
              },
            ],
          },
          {
            id: 'spec-pass',
            title: 'ordinary pass',
            file: 'e2e/sample.spec.ts',
            tests: [
              {
                projectName: 'Google Chrome',
                projectId: 'chrome',
                status: 'expected',
                expectedStatus: 'passed',
                results: [{ status: 'passed', retry: 0 }],
              },
            ],
          },
        ],
      },
    ],
    errors: [{ name: 'api_key=synthetic-secret', message: 'browser setup failed' }],
  };
}

function buildDelivery(report, options = {}) {
  const format = options.format ?? 'json';
  const bytes = Buffer.isBuffer(report)
    ? report
    : Buffer.from(typeof report === 'string' ? report : JSON.stringify(report));
  const source = {
    ...sourceBase,
    ...(options.source ?? {}),
    format,
    reportSha256: sha256(bytes),
    reportBytes: bytes.length,
  };
  const manifestValue = { kind: 'ci-invocation-manifest', ...(options.manifest ?? source) };
  const manifestBytes = Buffer.from(JSON.stringify(manifestValue));
  const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
  return {
    bytes,
    source,
    manifest,
    delivery: { deliveryId: options.deliveryId ?? 'delivery-1', controllerSource: source, bytes },
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('deterministic CI evidence collector', () => {
  it('preserves attempts, flaky/skip distinctions, expected failures, global setup errors and family/exact identities', () => {
    const input = buildDelivery(playwrightReport());
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('complete');
    expect(result.packet.executionProof).toBe(true);
    expect(result.packet.decisionCard).toBe(false);
    expect(result.packet.failures).toHaveLength(1);
    expect(result.packet.failures[0].status).toBe('flaky');
    expect(result.packet.failures[0].attempts.map((attempt) => attempt.status)).toEqual(['failed', 'passed']);
    expect(result.packet.failures[0].attempts[0].errors[0].classification).toBe('assertion');
    expect(result.packet.expectedFailures).toHaveLength(1);
    expect(result.packet.expectedFailures[0].attempts[0].status).toBe('failed');
    expect(result.packet.skipped.map((item) => item.classification)).toEqual(['not-run-or-cancelled', 'expected-skip']);
    expect(result.packet.globalErrors[0].classification).toBe('setup-or-run-global');
    expect(result.packet.failures[0].familyKey).toContain('Google Chrome');
    expect(result.packet.failures[0].exactKey).toMatch(/^[a-f0-9]{64}$/);
    expect(result.packet.failures[0].id).toMatch(/^[a-f0-9]{64}$/);
    expect(result.packet.stats[0].inconsistent).toEqual([]);
    expect(result.packet.telemetry).toMatchObject({
      deliveries: { received: 1, accepted: 1, rejected: 0 },
      parsing: {
        invocations: 1,
        successful: 1,
        cacheHits: 0,
        withinInvocationReuses: 0,
        failed: 0,
        cacheReadFailures: 0,
        cacheWriteFailures: 0,
      },
      evidence: { failures: 1, expectedFailures: 1, skipped: 2, unclassified: 0, globalErrors: 1 },
      model: { calls: 0, cached: 0, failed: 0, zeroModelCalls: 1 },
    });
    expect(result.packet.modelEvidence.redacted).toBe(true);
    expect(result.packet.modelEvidence.text).not.toContain('synthetic-secret');
    expect(JSON.stringify(result.packet)).not.toContain('synthetic-secret');
    expect(result.packet.sources[0].channel).toBe('mirror');
    expect(result.packet.sources[0].authority).toBe('secondary-mirror');
    expect(result.packet.packetBytes).toBeUndefined();
  });

  it('preserves unknown test and attempt statuses as explicitly unclassified evidence', () => {
    const report = {
      stats: { expected: 0, unexpected: 1, flaky: 0, skipped: 0, interrupted: 0 },
      suites: [
        {
          file: 'e2e/unknown-status.spec.ts',
          specs: [
            {
              id: 'unknown-status',
              title: 'future status',
              tests: [
                {
                  projectName: 'Google Chrome',
                  status: 'future-status',
                  expectedStatus: 'passed',
                  results: [{ status: 'future-attempt', retry: 0 }],
                },
              ],
            },
          ],
        },
      ],
    };
    const input = buildDelivery(report);
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.stats[0].completeness).toBe('invalid-test-status');
    expect(result.packet.unclassifiedTests).toHaveLength(1);
    expect(result.packet.unclassifiedTests[0].status).toBe('future-status');
    expect(result.packet.unclassifiedTests[0].attempts[0]).toMatchObject({
      status: 'future-attempt',
      statusKnown: false,
    });
    expect(result.packet.unclassifiedTests[0].classification).toBe('unrecognized-test-status');
    expect(result.packet.unclassifiedTests[0]).toMatchObject({
      artifactDigest: input.source.reportSha256,
      deliveryIds: ['delivery-1'],
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it('uses per-test outcomes for retry statistics and retains expected timeout outcomes', () => {
    const report = {
      stats: { expected: 2, unexpected: 0, flaky: 0, skipped: 0, interrupted: 1 },
      suites: [
        {
          file: 'e2e/retry-outcomes.spec.ts',
          specs: [
            {
              id: 'retry-outcomes',
              title: 'outcome accounting',
              tests: [
                {
                  projectName: 'Google Chrome',
                  status: 'expected',
                  expectedStatus: 'timedOut',
                  results: [{ status: 'timedOut', retry: 0 }],
                },
                {
                  projectName: 'Google Chrome',
                  status: 'expected',
                  expectedStatus: 'passed',
                  results: [
                    { status: 'interrupted', retry: 0 },
                    { status: 'passed', retry: 1 },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const input = buildDelivery(report);
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('complete');
    expect(result.packet.stats[0].calculated).toMatchObject({ expected: 2, interrupted: 1 });
    expect(result.packet.expectedFailures).toHaveLength(1);
    expect(result.packet.expectedFailures[0]).toMatchObject({
      classification: 'expected-nonpass',
      expectedOutcome: 'timedOut',
    });
    expect(result.packet.failures).toHaveLength(0);
  });

  it('marks empty and missing-attempt reports incomplete without claiming execution proof', () => {
    const empty = buildDelivery({
      stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
      suites: [],
    });
    const emptyResult = collectEvidence({ manifest: empty.manifest, deliveries: [empty.delivery] });
    expect(emptyResult.packet.state).toBe('incomplete');
    expect(emptyResult.packet.executionProof).toBe(false);
    expect(emptyResult.packet.stats[0].completeness).toBe('zero-tests');

    const missingAttempts = buildDelivery({
      stats: { expected: 0, unexpected: 1, flaky: 0, skipped: 0 },
      suites: [
        {
          file: 'e2e/missing-attempts.spec.ts',
          specs: [
            {
              id: 'missing-attempts',
              title: 'missing retry record',
              tests: [{ projectName: 'Google Chrome', status: 'unexpected', expectedStatus: 'passed' }],
            },
          ],
        },
      ],
    });
    const missingResult = collectEvidence({
      manifest: missingAttempts.manifest,
      deliveries: [missingAttempts.delivery],
    });
    expect(missingResult.packet.state).toBe('incomplete');
    expect(missingResult.packet.executionProof).toBe(false);
    expect(missingResult.packet.stats[0].completeness).toBe('missing-test-attempt-records');
    expect(missingResult.packet.unclassifiedTests[0]).toMatchObject({ status: 'unexpected', attemptsKnown: false });
  });

  it('parses duplicate deliveries once while retaining both delivery identities and one failure record', () => {
    const input = buildDelivery(playwrightReport());
    const second = { ...input.delivery, deliveryId: 'delivery-2' };
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery, second] });
    expect(result.packet.parse).toEqual(expect.objectContaining({ parseCount: 1, uniqueArtifacts: 1 }));
    expect(result.packet.executionProof).toBe(true);
    expect(result.packet.deliveries.map((item) => item.deliveryId)).toEqual(['delivery-1', 'delivery-2']);
    expect(result.packet.failures).toHaveLength(1);
    expect(result.packet.failures[0].deliveryIds).toEqual(['delivery-1', 'delivery-2']);
    expect(result.packet.telemetry).toMatchObject({
      deliveries: { received: 2, accepted: 2, rejected: 0 },
      parsing: { invocations: 1, successful: 1, withinInvocationReuses: 1 },
    });
  });

  it('keeps invocation incomplete when a pinned manifest artifact has no delivery', () => {
    const first = buildDelivery(playwrightReport());
    const secondSource = {
      ...first.source,
      artifactId: 'artifact-undelivered',
      reportSha256: sha256(Buffer.from('different report bytes')),
      reportBytes: Buffer.byteLength('different report bytes'),
    };
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 1,
        artifacts: [first.source, secondSource],
      })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const result = collectEvidence({ manifest, deliveries: [first.delivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.incompleteReasons).toContain('manifest-artifact-missing-delivery');
    expect(result.packet.telemetry.deliveries).toMatchObject({
      received: 1,
      accepted: 1,
      rejected: 0,
      rejectedByReason: {},
    });
    expect(result.packet.rejectedDeliveries).toHaveLength(0);
  });

  it('rejects duplicate artifact identities in the controller manifest', () => {
    const input = buildDelivery(playwrightReport());
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 1,
        artifacts: [input.source, input.source],
      })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    expect(() => collectEvidence({ manifest, deliveries: [input.delivery] })).toThrow(
      'Controller-pinned invocation manifest contains duplicate artifact identities'
    );
  });

  it('rejects source metadata that ambiguously matches multiple manifest attempts', () => {
    const input = buildDelivery(playwrightReport());
    const secondSource = { ...input.source, runAttempt: 2 };
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 1,
        artifacts: [input.source, secondSource],
      })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const ambiguousDelivery = {
      deliveryId: 'ambiguous-attempt',
      controllerSource: { ...input.source, runAttempt: 3 },
      bytes: input.bytes,
    };
    const result = collectEvidence({ manifest, deliveries: [ambiguousDelivery] });
    expect(result.packet.parse.parseCount).toBe(0);
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.rejectedDeliveries[0].reason).toBe('ambiguous-artifact-identity');
  });

  it('does not claim complete execution proof when any listed delivery is rejected', () => {
    const first = buildDelivery(playwrightReport());
    const secondSource = { ...first.source, artifactId: 'artifact-rejected' };
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 1,
        artifacts: [first.source, secondSource],
      })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const badDelivery = {
      deliveryId: 'rejected-delivery',
      controllerSource: { ...secondSource, platform: 'macos' },
      bytes: first.bytes,
    };
    const result = collectEvidence({ manifest, deliveries: [first.delivery, badDelivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.rejectedDeliveries[0].reason).toBe('identity-mismatch:platform');
  });

  it('invalidates parse-cache entries when the parser configuration version changes', () => {
    const input = buildDelivery(playwrightReport());
    const cache = new Map();
    const first = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery], parseCache: cache });
    expect(first.packet.parse.parseCount).toBe(1);
    const cached = [...cache.entries()][0];
    expect(cached[1].parserConfig).toBe('bounded-playwright-json-v2');
    const staleCache = new Map([[cached[0], { ...cached[1], parserConfig: 'older-parser-config' }]]);
    const reparsed = collectEvidence({
      manifest: input.manifest,
      deliveries: [input.delivery],
      parseCache: staleCache,
    });
    expect(reparsed.packet.parse.parseCount).toBe(1);

    const cachedAgain = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery], parseCache: cache });
    expect(cachedAgain.packet.parse.parseCount).toBe(0);
    expect(cachedAgain.packet.telemetry.parsing.cacheHits).toBe(1);
    const validEntry = [...cache.entries()].find(([, value]) => value.parserConfig === 'bounded-playwright-json-v2');
    expect(validEntry).toBeDefined();
    const [cacheKey, entry] = validEntry;
    const forgedValue = { ...entry.value, failures: [] };
    const forgedMaterial = {
      value: forgedValue,
      modelTextLines: entry.modelTextLines,
      modelTextTruncated: entry.modelTextTruncated,
    };
    cache.set(cacheKey, { ...entry, value: forgedValue, valueDigest: sha256(JSON.stringify(forgedMaterial)) });
    const corruptedCache = collectEvidence({
      manifest: input.manifest,
      deliveries: [input.delivery],
      parseCache: cache,
    });
    expect(corruptedCache.packet.parse.parseCount).toBe(1);
    expect(corruptedCache.packet.telemetry.parsing.cacheHits).toBe(0);
    expect(corruptedCache.packet.failures).toHaveLength(1);
    expect(first.packet.failures).toHaveLength(1);
  });

  it('keeps valid evidence when an optional parse cache read or write fails', () => {
    const input = buildDelivery(playwrightReport());
    const readFailureCache = new Map();
    readFailureCache.get = () => {
      throw new Error('synthetic cache read failure');
    };
    const readResult = collectEvidence({
      manifest: input.manifest,
      deliveries: [input.delivery],
      parseCache: readFailureCache,
    });
    expect(readResult.packet.failures).toHaveLength(1);
    expect(readResult.packet.telemetry.parsing.cacheReadFailures).toBe(1);

    const writeFailureCache = new Map();
    writeFailureCache.set = () => {
      throw new Error('synthetic cache write failure');
    };
    const writeResult = collectEvidence({
      manifest: input.manifest,
      deliveries: [input.delivery],
      parseCache: writeFailureCache,
    });
    expect(writeResult.packet.state).toBe('complete');
    expect(writeResult.packet.failures).toHaveLength(1);
    expect(writeResult.packet.telemetry.parsing.cacheWriteFailures).toBe(1);
    expect(writeResult.packet.telemetry.parsing.failed).toBe(0);
  });

  it('rejects a wrong task identity before parsing and ignores report-embedded source claims', () => {
    const input = buildDelivery(playwrightReport());
    const wrong = { ...input.delivery, controllerSource: { ...input.source, taskId: 'PEWORK-OTHER' } };
    const rejected = collectEvidence({ manifest: input.manifest, deliveries: [wrong] });
    expect(rejected.packet.parse.parseCount).toBe(0);
    expect(rejected.packet.rejectedDeliveries[0]).toMatchObject({
      reason: 'identity-mismatch:taskId',
      source: { trusted: false, taskId: 'PEWORK-OTHER', reportSha256: input.source.reportSha256 },
    });
    expect(rejected.packet.rejectedDeliveries[0].source).not.toHaveProperty('authority');

    const accepted = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(accepted.packet.sources[0]).toMatchObject({
      repository: 'Bohdanus/ph',
      channel: 'mirror',
      commitSha: 'a'.repeat(40),
    });
    expect(accepted.packet.sources[0].repository).not.toContain('attacker');
    expect(accepted.packet.sources[0].authority).not.toBe('canonical-origin');
    expect(() =>
      collectEvidence({ manifest: { kind: 'ci-invocation-manifest', ...input.source }, deliveries: [input.delivery] })
    ).toThrow('Controller-pinned invocation manifest');
  });

  it('binds distinct artifact paths into provenance when reusing identical report bytes', () => {
    const input = buildDelivery(playwrightReport());
    const firstSource = { ...input.source, artifactPath: 'reports/one/results.json' };
    const secondSource = { ...input.source, artifactPath: 'reports/two/results.json' };
    const manifestBytes = Buffer.from(
      JSON.stringify({ kind: 'ci-invocation-manifest', taskId, attempt: 1, artifacts: [firstSource, secondSource] })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const result = collectEvidence({
      manifest,
      deliveries: [
        { deliveryId: 'path-one', controllerSource: firstSource, bytes: input.bytes },
        { deliveryId: 'path-two', controllerSource: secondSource, bytes: input.bytes },
      ],
    });
    expect(result.packet.parse).toMatchObject({ parseCount: 1, uniqueArtifacts: 1 });
    expect(result.packet.executionProof).toBe(true);
    expect(result.packet.sources.map((source) => source.artifactPath).sort()).toEqual([
      'reports/one/results.json',
      'reports/two/results.json',
    ]);
    expect(result.packet.failures).toHaveLength(2);
    expect(result.packet.failures.map((failure) => failure.deliveryIds)).toEqual([['path-one'], ['path-two']]);
  });

  it('reuses content parsing across origin and mirror sources without collapsing their provenance', () => {
    const input = buildDelivery(playwrightReport());
    const originSource = { ...input.source, channel: 'origin', artifactId: 'origin-copy' };
    const manifestValue = {
      kind: 'ci-invocation-manifest',
      taskId,
      attempt: 1,
      artifacts: [input.source, originSource],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestValue));
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const mirrorDelivery = input.delivery;
    const originDelivery = { deliveryId: 'origin-delivery', controllerSource: originSource, bytes: input.bytes };
    const result = collectEvidence({ manifest, deliveries: [mirrorDelivery, originDelivery] });
    expect(result.packet.parse).toMatchObject({ parseCount: 1, uniqueArtifacts: 1 });
    expect(result.packet.sources.map((source) => source.authority).sort()).toEqual([
      'canonical-origin',
      'secondary-mirror',
    ]);
    expect(result.packet.failures).toHaveLength(2);
    expect(new Set(result.packet.failures.map((failure) => failure.id)).size).toBe(2);
    expect(result.packet.failures.map((failure) => failure.deliveryIds)).toEqual([['delivery-1'], ['origin-delivery']]);
  });

  it('keeps bounded text summaries explicitly partial and reports a missed failure line', () => {
    const text =
      '2 failed' +
      String.fromCharCode(10) +
      '  [Google Chrome] ' +
      String.fromCharCode(0x203a) +
      ' e2e/a.spec.ts ' +
      String.fromCharCode(0x203a) +
      ' first failure' +
      String.fromCharCode(10);
    const input = buildDelivery(text, { format: 'text' });
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.stats[0].completeness).toBe('inconsistent-summary');
    expect(result.packet.failures).toHaveLength(1);
    expect(result.packet.failures[0].attemptsKnown).toBe(false);
  });

  it('treats a source-linked H0 projection as partial rather than run proof', () => {
    const projection = {
      kind: 'source-linked-projection',
      observed: {
        stats: {
          expected: 0,
          unexpected: 1,
          flaky: 0,
          skipped: 0,
          interrupted: 0,
          token: 'synthetic-secret',
          nested: { auth: 'synthetic-secret' },
        },
      },
      failures: [
        {
          id: 'projected-1',
          file: 'e2e/a.spec.ts',
          title: 'projected issue',
          project: 'Chrome',
          pointer: '/reports/0',
        },
      ],
    };
    const input = buildDelivery(projection);
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('partial');
    expect(result.packet.scopedInterpretation).toMatchObject({ eligible: true });
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.failures[0].reportedId).toBe('projected-1');
    expect(result.packet.incompleteReasons).toContain('partial-projection');
    expect(result.packet.stats[0].reported).toEqual({
      expected: 0,
      unexpected: 1,
      flaky: 0,
      skipped: 0,
      interrupted: 0,
    });
    expect(JSON.stringify(result.packet)).not.toContain('synthetic-secret');
  });

  it('reuses identical bytes across run attempts without collapsing source provenance', () => {
    const input = buildDelivery(playwrightReport());
    const firstSource = input.source;
    const secondSource = { ...input.source, runAttempt: 2 };
    const manifestBytes = Buffer.from(
      JSON.stringify({ kind: 'ci-invocation-manifest', taskId, attempt: 1, artifacts: [firstSource, secondSource] })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const result = collectEvidence({
      manifest,
      deliveries: [
        { deliveryId: 'attempt-one', controllerSource: firstSource, bytes: input.bytes },
        { deliveryId: 'attempt-two', controllerSource: secondSource, bytes: input.bytes },
      ],
    });
    expect(result.packet.parse).toMatchObject({ parseCount: 1, uniqueArtifacts: 1 });
    expect(result.packet.executionProof).toBe(true);
    expect(result.packet.sources.map((source) => source.runAttempt).sort()).toEqual([1, 2]);
    expect(result.packet.failures).toHaveLength(2);
    expect(new Set(result.packet.failures.map((failure) => failure.id)).size).toBe(2);
    expect(result.packet.failures.map((failure) => failure.deliveryIds)).toEqual([['attempt-one'], ['attempt-two']]);
  });

  it('does not make a partial projection eligible when a pinned artifact is missing', () => {
    const input = buildDelivery({
      kind: 'source-linked-projection',
      observed: { stats: { unexpected: 1, flaky: 0 } },
      failures: [
        {
          id: 'synthetic-projection-failure',
          file: 'e2e/synthetic.spec.ts',
          title: 'bounded partial failure',
          project: 'Google Chrome',
          pointer: '/reports/0',
          status: 'unexpected',
        },
      ],
    });
    const missingSource = {
      ...input.source,
      artifactId: 'missing-projection-artifact',
      reportSha256: sha256(Buffer.from('not delivered')),
      reportBytes: Buffer.byteLength('not delivered'),
    };
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 1,
        artifacts: [input.source, missingSource],
      })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const result = collectEvidence({ manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.scopedInterpretation.eligible).toBe(false);
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.incompleteReasons).toContain('manifest-artifact-missing-delivery');
  });

  it('rejects tampered, oversized and over-deep report bytes without dropping the artifact reference', () => {
    const original = buildDelivery(playwrightReport());
    const tampered = { ...original.delivery, bytes: Buffer.from('{}') };
    const digestMismatch = collectEvidence({ manifest: original.manifest, deliveries: [tampered] });
    expect(digestMismatch.packet.rejectedDeliveries[0]).toMatchObject({
      reason: 'artifact-digest-or-length-mismatch',
      observedReportSha256: sha256(tampered.bytes),
      declaredReportSha256: original.source.reportSha256,
      source: { artifactId: original.source.artifactId },
    });

    const largeBytes = Buffer.alloc(EVIDENCE_LIMITS.jsonBytes + 1, 0x20);
    const large = buildDelivery(largeBytes);
    const tooLarge = collectEvidence({ manifest: large.manifest, deliveries: [large.delivery] });
    expect(tooLarge.packet.rejectedDeliveries[0]).toMatchObject({
      reason: 'artifact-exceeds-16mib-limit',
      declaredReportSha256: large.source.reportSha256,
      source: { artifactId: large.source.artifactId },
    });

    const deepText = '['.repeat(EVIDENCE_LIMITS.depth + 1) + '0' + ']'.repeat(EVIDENCE_LIMITS.depth + 1);
    const deep = buildDelivery(deepText);
    const tooDeep = collectEvidence({ manifest: deep.manifest, deliveries: [deep.delivery] });
    expect(tooDeep.packet.rejectedDeliveries[0].reason).toBe('parse-rejected');
    expect(tooDeep.packet.parse.parseCount).toBe(0);
  });

  it('refuses to emit a truncated packet when normalized evidence exceeds one MiB', () => {
    const failureCount = 700;
    // The excerpt of an error is cut at 768 characters, so text beyond that adds nothing to the packet and only makes the
    // collector slow: 2.1 KB per error took about half a second per pass here and seconds under a busy gate, past the 5 s
    // processing budget. 875 characters per error still takes the packet to about 1.4 MB, over the one MiB limit.
    const errorText = 'synthetic bounded assertion detail '.repeat(25);
    const report = {
      stats: { expected: 0, unexpected: failureCount, flaky: 0, skipped: 0, interrupted: 0 },
      suites: [
        {
          file: 'e2e/large-report.spec.ts',
          specs: [
            {
              id: 'large-report',
              title: 'many bounded failures',
              tests: Array.from({ length: failureCount }, (_, index) => ({
                projectName: 'Google Chrome',
                status: 'unexpected',
                expectedStatus: 'passed',
                results: [
                  {
                    status: 'failed',
                    retry: 0,
                    errors: [{ name: 'AssertionError', message: errorText + ' ' + index }],
                  },
                ],
              })),
            },
          ],
        },
      ],
    };
    const input = buildDelivery(report);
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet).toBeNull();
    expect(result.state).toBe('rejected');
    expect(result.reason).toBe('packet-exceeds-1mib-limit');
    expect(result.preservedArtifactDigests).toEqual([input.source.reportSha256]);
    expect(result.criticalFailures.items).toHaveLength(64);
    expect(result.criticalFailures.omittedCount).toBe(failureCount - 64);
    expect(result.criticalFailures.items[0]).toMatchObject({
      status: 'unexpected',
      pointer: expect.stringMatching(/^\/suites\//),
      file: 'e2e/large-report.spec.ts',
      artifactDigest: input.source.reportSha256,
      attempts: [{ status: 'failed', retry: 0 }],
      errors: [
        {
          name: 'AssertionError',
          classification: 'assertion',
          excerpt: { text: expect.stringContaining('synthetic bounded assertion detail') },
        },
      ],
    });
    expect(result.telemetry).toMatchObject({
      deliveries: { received: 1, accepted: 1, rejected: 0 },
      parsing: { invocations: 1, successful: 1, failed: 0 },
      evidence: { failures: failureCount },
      model: { calls: 0, zeroModelCalls: 1 },
    });

    const workerResult = parseArtifactInWorker(input.bytes, input.source);
    expect(workerResult.rejectedReason).toBe('normalized-artifact-exceeds-1mib-limit');
    const incomplete = collectEvidence({
      manifest: input.manifest,
      deliveries: [input.delivery],
      parseArtifact: parseArtifactInWorker,
    });
    expect(incomplete.packet.state).toBe('incomplete');
    expect(incomplete.packet.failures).toHaveLength(0);
    expect(incomplete.packet.rejectedDeliveries[0].criticalFailures.items).toHaveLength(64);
    expect(incomplete.packet.rejectedDeliveries[0].criticalFailures.omittedCount).toBe(failureCount - 64);
    expect(incomplete.packet.rejectedDeliveries[0].criticalFailures.items[0].errors[0].excerpt.text).toContain(
      'synthetic bounded assertion detail'
    );
  });

  it('marks worker summaries incomplete when a critical failure has omitted attempts or error details', () => {
    const report = {
      stats: { expected: 0, unexpected: 1, flaky: 0, skipped: 0, interrupted: 0 },
      suites: [
        {
          file: 'e2e/synthetic-overflow.spec.ts',
          specs: [
            {
              id: 'one-critical-failure',
              title: 'many bounded error attempts',
              tests: [
                {
                  projectName: 'Google Chrome',
                  status: 'unexpected',
                  expectedStatus: 'passed',
                  results: Array.from({ length: 10 }, (_, retry) => ({
                    status: 'failed',
                    retry,
                    errors: Array.from({ length: 70 }, (_, index) => ({
                      name: 'AssertionError',
                      message: 'synthetic bounded assertion detail ' + retry + ':' + index + ' ' + 'x'.repeat(1800),
                    })),
                  })),
                },
              ],
            },
          ],
        },
      ],
    };
    const input = buildDelivery(report);
    const packetOverflow = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(packetOverflow.state).toBe('rejected');
    expect(packetOverflow.criticalFailures).toMatchObject({
      complete: false,
      omittedCount: 0,
      items: [{ attemptsOmittedCount: 2, errorsOmittedCount: 696 }],
    });
    const workerResult = parseArtifactInWorker(input.bytes, input.source);
    expect(workerResult.rejectedReason).toBe('normalized-artifact-exceeds-1mib-limit');
    expect(workerResult.criticalFailures.omittedCount).toBe(0);
    expect(workerResult.criticalFailures.items[0]).toMatchObject({ attemptsOmittedCount: 2, errorsOmittedCount: 696 });
    const collected = collectEvidence({
      manifest: input.manifest,
      deliveries: [input.delivery],
      parseArtifact: parseArtifactInWorker,
    });
    expect(collected.packet.state).toBe('incomplete');
    expect(collected.packet.rejectedDeliveries[0].criticalFailures).toMatchObject({
      complete: false,
      omittedCount: 0,
      items: [{ attemptsOmittedCount: 2, errorsOmittedCount: 696 }],
    });
  });

  it('binds model-cache identity to evidence, question, route, policy, environment and validator snapshots', () => {
    const input = buildDelivery(playwrightReport());
    const packet = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] }).packet;
    const failureId = packet.failures[0].id;
    const common = {
      packet,
      question: { id: 'q1', text: 'Are these unrelated?', failureIds: [failureId] },
      promptVersion: 'p1',
      recipeVersion: 'r1',
      route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
      policy: { maximumCalls: 1 },
      environment: { parser: 'v1' },
      validator: { validated: true, snapshotId: 'quota-a' },
    };
    const baseline = modelCacheKey(common);
    expect(modelCacheKey({ ...common, policy: { maxAttempts: 2 } })).not.toBe(baseline);
    expect(modelCacheKey({ ...common, environment: { parser: 'v2' } })).not.toBe(baseline);
    expect(modelCacheKey({ ...common, validator: { validated: true, snapshotId: 'quota-b' } })).not.toBe(baseline);
    expect(modelCacheKey({ ...common, packet: { ...packet, task: { ...packet.task, attempt: 2 } } })).not.toBe(
      baseline
    );
    expect(
      modelCacheKey({
        ...common,
        packet: { ...packet, sources: [{ ...packet.sources[0], runAttempt: 2 }] },
      })
    ).not.toBe(baseline);
    expect(
      modelCacheKey({ ...common, packet: { ...packet, sources: [{ ...packet.sources[0], channel: 'origin' }] } })
    ).not.toBe(baseline);
  });

  it('validates model citations and rejects invented failure references', () => {
    const id = 'a'.repeat(64);
    expect(
      validateInterpretationResponse({ status: 'complete', interpretation: 'Separate signals.', citations: [id] }, [id])
        .valid
    ).toBe(true);
    expect(
      validateInterpretationResponse({ status: 'complete', interpretation: 'Unsupported.', citations: ['invented'] }, [
        id,
      ])
    ).toMatchObject({ valid: false, reason: 'invalid-or-missing-citations' });
    expect(
      validateInterpretationResponse({ status: 'complete', interpretation: 'x'.repeat(5000), citations: [id] }, [id])
    ).toMatchObject({ valid: false, reason: 'interpretation-exceeds-4kib-limit' });
    expect(
      validateInterpretationResponse({ status: 'complete', interpretation: 'Separate signals.', citations: [id] }, null)
    ).toMatchObject({ valid: false, reason: 'invalid-allowed-citations' });
  });
});

function buildH0ProjectionInput(caseEntry) {
  const original = h0Projection.reports[caseEntry.report];
  const failures = structuredClone(original.failures);
  if (caseEntry.variant === 'truncate') failures.splice(0, failures.length);
  const projectedExcerpts =
    caseEntry.variant === 'with-excerpts'
      ? [
          {
            failureId: failures[0].id,
            origin: 'synthetic-test-reported',
            text: 'Expected frame after accepted; received cancelled.',
          },
          {
            failureId: failures[2].id,
            origin: 'synthetic-test-reported',
            text: 'Expected available; received no-adapter.',
          },
        ]
      : [];
  const projection = {
    kind: 'source-linked-projection',
    observed: structuredClone(original.observed),
    failures,
    excerpts: projectedExcerpts,
    globalErrors: [],
  };
  const bytes = Buffer.from(JSON.stringify(projection));
  const source = {
    ...sourceBase,
    workflow: original.source.workflow,
    runId: String(original.source.run),
    job: String(original.source.job),
    platform: original.source.platform,
    shard: `${original.source.shard}/${original.source.shardTotal}`,
    commitSha: original.source.commit,
    channel: 'mirror',
    artifactId: `h0-fixture-projection-${caseEntry.id}`,
    format: 'json',
    reportSha256: sha256(bytes),
    reportBytes: bytes.length,
  };
  const manifestValue = { kind: 'ci-invocation-manifest', taskId, attempt: 1, artifacts: [source] };
  const manifestBytes = Buffer.from(JSON.stringify(manifestValue));
  const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
  const controllerSource = caseEntry.variant === 'wrong-platform' ? { ...source, platform: 'linux' } : source;
  const delivery = { deliveryId: 'delivery-1', controllerSource, bytes };
  return { manifest, source, bytes, delivery, original, projection };
}

describe('H1 behavior against the five bounded H0 fixture cases', () => {
  const entries = new Map(h0CaseManifest.cases.map((entry) => [entry.id, entry]));
  const model = 'nvidia/nemotron-3-ultra-550b-a55b:free';
  const validatorReceipt = { provider: 'kilo', model, validated: true, snapshotId: 'h0-fixture-free-route' };
  const makeJournal = (events) => ({
    async lookup() {
      return { status: 'available' };
    },
    async reserve(value) {
      events.push(['reserve', value]);
      return { id: 'h0-reservation', durable: true };
    },
    async record(value) {
      events.push(['record', value]);
    },
  });

  it('keeps deterministic fixture failures and exact H0 references without calling a model or proving full scope', async () => {
    const entry = entries.get('deterministic');
    const input = buildH0ProjectionInput(entry);
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('partial');
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.decisionCard).toBe(false);
    expect(result.packet.failures.map((failure) => failure.reportedId)).toEqual(entry.expectedFailureIds);
    expect(result.packet.failures.map((failure) => failure.pointer)).toEqual(entry.requiredReferences);
    expect(result.packet.telemetry.model).toEqual({ calls: 0, cached: 0, failed: 0, zeroModelCalls: 1 });
    let calls = 0;
    let routeValidations = 0;
    const interpretation = await interpretUnresolvedQuestion({
      packet: result.packet,
      question: {
        id: 'h0-deterministic-no-excerpt',
        type: 'unresolved-interpretation',
        text: 'Does this fail?',
        failureIds: [result.packet.failures[0].id],
        public: true,
        sanitized: true,
      },
      route: { provider: 'kilo', model },
      validatorReceipt,
      validateRoute: async () => {
        routeValidations += 1;
        return validatorReceipt;
      },
      journal: makeJournal([]),
      policy: { maximumCalls: 1 },
      environment: { fixture: 'synthetic-h0' },
      adapter: async () => {
        calls += 1;
        throw new Error('fixture has no excerpt');
      },
    });
    expect(interpretation).toMatchObject({
      status: 'not-run',
      reason: 'question-failure-lacks-bounded-supporting-excerpt',
      telemetry: { modelCalls: 0, zeroModelCalls: 1 },
    });
    expect(routeValidations).toBe(0);
    expect(calls).toBe(0);
  });

  it('reuses the H0 duplicate parse and retains both delivery IDs', () => {
    const entry = entries.get('duplicate-delivery');
    const input = buildH0ProjectionInput(entry);
    const duplicate = { ...input.delivery, deliveryId: 'delivery-2' };
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery, duplicate] });
    expect(result.packet.parse).toMatchObject({ parseCount: 1, uniqueArtifacts: 1 });
    expect(result.packet.deliveries.map(({ deliveryId }) => deliveryId)).toEqual(entry.expectedDeliveryIds);
    expect(result.packet.failures.map(({ reportedId }) => reportedId)).toEqual(entry.expectedFailureIds);
    expect(result.packet.failures[0].deliveryIds).toEqual(entry.expectedDeliveryIds);
    expect(result.packet.telemetry.parsing.withinInvocationReuses).toBe(1);
  });

  it('keeps the H0 incomplete projection incomplete and makes zero model calls', async () => {
    const input = buildH0ProjectionInput(entries.get('incomplete'));
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.executionProof).toBe(false);
    expect(result.packet.failures).toHaveLength(0);
    expect(result.packet.stats[0].reported.unexpected).toBeGreaterThan(0);
    expect(result.packet.stats[0].inconsistent).toContainEqual({ field: 'unexpected', reported: 7, calculated: 0 });
    let calls = 0;
    const interpretation = await interpretUnresolvedQuestion({
      packet: result.packet,
      question: {
        id: 'h0-incomplete',
        type: 'unresolved-interpretation',
        text: 'Classify the failures.',
        failureIds: ['missing'],
        public: true,
        sanitized: true,
      },
      route: { provider: 'kilo', model },
      validatorReceipt,
      journal: makeJournal([]),
      policy: { maximumCalls: 1 },
      environment: { fixture: 'synthetic-h0' },
      adapter: async () => {
        calls += 1;
        throw new Error('incomplete fixture must not call');
      },
    });
    expect(interpretation).toMatchObject({
      status: 'not-run',
      reason: 'evidence-packet-incomplete',
      telemetry: { modelCalls: 0, zeroModelCalls: 1 },
    });
    expect(calls).toBe(0);
  });

  it('rejects the H0 wrong-platform source before parsing', () => {
    const input = buildH0ProjectionInput(entries.get('wrong-identity'));
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.parse.parseCount).toBe(0);
    expect(result.packet.rejectedDeliveries[0].reason).toBe('identity-mismatch:platform');
    expect(result.packet.telemetry.deliveries.rejected).toBe(1);
    expect(result.packet.telemetry.model.zeroModelCalls).toBe(1);
  });

  it('interprets only the H0 ambiguity question with its exact bounded excerpts, without a decision card', async () => {
    const entry = entries.get('ambiguity');
    const input = buildH0ProjectionInput(entry);
    const result = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] });
    expect(result.packet.state).toBe('partial');
    expect(result.packet.scopedInterpretation.eligible).toBe(true);
    expect(result.packet.decisionCard).toBe(false);
    expect(result.packet.failures.map(({ reportedId }) => reportedId)).toEqual(entry.expectedFailureIds);
    const idsByReportedId = new Map(result.packet.failures.map(({ reportedId, id }) => [reportedId, id]));
    const failureIds = entry.question.failureIds.map((reportedId) => idsByReportedId.get(reportedId));
    const events = [];
    let prompt = '';
    let calls = 0;
    let routeValidations = 0;
    let validatedRoute;
    const interpretation = await interpretUnresolvedQuestion({
      packet: result.packet,
      question: {
        id: 'h0-ambiguity',
        type: 'unresolved-interpretation',
        text: entry.question.text,
        failureIds,
        public: true,
        sanitized: true,
      },
      route: { provider: 'kilo', model },
      validatorReceipt,
      validateRoute: async (requestedRoute) => {
        routeValidations += 1;
        validatedRoute = requestedRoute;
        return validatorReceipt;
      },
      journal: makeJournal(events),
      policy: { maximumCalls: 1 },
      environment: { fixture: 'synthetic-h0' },
      adapter: async (request) => {
        calls += 1;
        prompt = request.prompt;
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'Unproven; inspect the separate worker paths.',
            citations: failureIds,
          }),
        };
      },
    });
    expect(interpretation).toMatchObject({
      status: 'complete',
      cache: 'miss',
      evidenceScope: 'partial',
      result: { status: 'complete', citations: failureIds, caveat: expect.stringContaining('Partial projection only') },
      telemetry: {
        modelCalls: 1,
        cached: 0,
        failed: 0,
        zeroModelCalls: 0,
        cacheReadFailures: 0,
        cacheWriteFailures: 0,
      },
    });
    expect(interpretation.result).not.toHaveProperty('decision');
    expect(prompt).toContain(failureIds[0]);
    expect(prompt).toContain(failureIds[1]);
    expect(prompt).toContain('Expected frame after accepted; received cancelled.');
    expect(prompt).toContain('Expected available; received no-adapter.');
    expect(prompt).not.toContain('UNSELECTED_ONLY_SENTINEL');
    expect(calls).toBe(1);
    expect(routeValidations).toBe(1);
    expect(validatedRoute).toEqual({ provider: 'kilo', model });
    expect(events.map(([name]) => name)).toEqual(['reserve', 'record']);
  });
});

describe('bounded descriptor reads', () => {
  it('counts actual bytes once and stops at the remaining cap if a file grows after stat', async () => {
    const original = Buffer.from('abcde');
    const before = { isFile: () => true, size: 3, dev: 1, ino: 2 };
    const after = { isFile: () => true, size: original.length, dev: 1, ino: 2 };
    let reads = 0;
    let closes = 0;
    let counted = 0;
    const fakeHandle = {
      async stat() {
        return reads === 0 ? before : after;
      },
      async read(buffer, offset, length) {
        reads += 1;
        const count = Math.min(length, 3);
        original.copy(buffer, offset, 0, count);
        return { bytesRead: count };
      },
      async close() {
        closes += 1;
      },
    };
    await expect(
      readBoundedFile('synthetic-artifact', 3, 'Artifact', {
        openFile: async () => fakeHandle,
        onBytesRead: (bytes) => {
          counted += bytes;
        },
      })
    ).rejects.toMatchObject({ code: 'EVIDENCE_SIZE_LIMIT', bytesRead: 3 });
    expect({ reads, closes, counted }).toEqual({ reads: 1, closes: 1, counted: 3 });
  });
});

describe('offline artifact CLI arguments', () => {
  it('requires exactly one controller-pinned manifest digest', () => {
    const sha = 'a'.repeat(64);
    expect(
      parseArgs(['--manifest', 'manifest.json', '--manifest-sha256', sha, '--artifact-root', 'artifacts'])
    ).toEqual({ '--manifest': 'manifest.json', '--manifest-sha256': sha, '--artifact-root': 'artifacts' });
    expect(
      parseArgs([
        '--manifest',
        'manifest.json',
        '--manifest-sha256',
        sha,
        '--artifact-root',
        'artifacts',
        '--question-file',
        'question.json',
        '--journal-dir',
        'private-journal',
      ])
    ).toMatchObject({ '--question-file': 'question.json', '--journal-dir': 'private-journal' });
    expect(() =>
      parseArgs([
        '--manifest',
        'manifest.json',
        '--manifest-sha256',
        sha,
        '--artifact-root',
        'artifacts',
        '--question-file',
        'question.json',
      ])
    ).toThrow('Usage:');
    expect(() => parseArgs(['--manifest', 'manifest.json', '--artifact-root', 'artifacts'])).toThrow('Usage:');
    expect(() =>
      parseArgs(['--manifest', 'manifest.json', '--manifest-sha256', 'not-a-digest', '--artifact-root', 'artifacts'])
    ).toThrow('Usage:');
    expect(() =>
      parseArgs([
        '--manifest',
        'one.json',
        '--manifest',
        'two.json',
        '--manifest-sha256',
        sha,
        '--artifact-root',
        'artifacts',
      ])
    ).toThrow('Usage:');
  });
});

describe('offline artifact CLI input', () => {
  it('accepts a trusted local manifest and rejects symlinks escaping the artifact root', async () => {
    const directory = await makeTempDirectory('ci-evidence-cli-');
    temporaryDirectories.push(directory);
    const artifactRoot = join(directory, 'artifacts');
    await mkdir(artifactRoot);
    const input = buildDelivery(playwrightReport());
    const manifestPath = join(directory, 'manifest.json');
    const manifestFor = (artifactPath) => ({
      kind: 'ci-invocation-manifest',
      taskId,
      attempt: 1,
      repository: 'Bohdanus/ph',
      workflow: 'ci.yml',
      runId: 'run-27',
      runAttempt: 1,
      commitSha: 'a'.repeat(40),
      channel: 'mirror',
      artifacts: [{ ...input.source, artifactPath, deliveryId: 'local-delivery' }],
    });
    await writeFile(join(artifactRoot, 'report.json'), input.bytes);
    const manifestBytes = Buffer.from(JSON.stringify(manifestFor('report.json')));
    await writeFile(manifestPath, manifestBytes);
    const result = await collectFromFiles({ manifestPath, manifestSha256: sha256(manifestBytes), artifactRoot });
    expect(result.packet.state).toBe('complete');
    expect(result.packet.sources[0].channel).toBe('mirror');
    expect(result.packet.invocationManifest.sha256).toBe(sha256(manifestBytes));
    const isolated = await collectFromFiles({
      manifestPath,
      manifestSha256: sha256(manifestBytes),
      artifactRoot,
      parseArtifact: parseInIsolatedProcess,
    });
    expect(isolated.packet.state).toBe('complete');
    expect(isolated.packet.sources[0].reportSha256).toBe(input.source.reportSha256);

    const { format: _artifactFormat, ...sourceWithoutFormat } = input.source;
    const inheritedFormatManifest = {
      ...manifestFor('report.json'),
      format: 'json',
      artifacts: [{ ...sourceWithoutFormat, artifactPath: 'report.json', deliveryId: 'inherited-format-delivery' }],
    };
    const emptyOverrideManifest = {
      ...inheritedFormatManifest,
      artifacts: [
        {
          ...sourceWithoutFormat,
          artifactPath: 'report.json',
          deliveryId: 'empty-format-override',
          format: '',
        },
      ],
    };
    for (const [candidate, expectedState, expectedProof] of [
      [inheritedFormatManifest, 'complete', true],
      [emptyOverrideManifest, 'incomplete', false],
    ]) {
      const candidateBytes = Buffer.from(JSON.stringify(candidate));
      await writeFile(manifestPath, candidateBytes);
      const collected = await collectFromFiles({
        manifestPath,
        manifestSha256: sha256(candidateBytes),
        artifactRoot,
      });
      expect(collected.packet.state).toBe(expectedState);
      expect(collected.packet.executionProof).toBe(expectedProof);
      if (expectedProof) {
        expect(collected.packet.sources[0].format).toBe('json');
      } else {
        expect(collected.packet.rejectedDeliveries[0].reason).toBe('unsupported-report-format');
      }
    }

    const outsidePath = join(directory, 'outside.json');
    await writeFile(outsidePath, input.bytes);
    await symlink(outsidePath, join(artifactRoot, 'escape.json'));
    const escapeManifestBytes = Buffer.from(JSON.stringify(manifestFor('escape.json')));
    await writeFile(manifestPath, escapeManifestBytes);
    const escape = await collectFromFiles({ manifestPath, manifestSha256: sha256(escapeManifestBytes), artifactRoot });
    expect(escape.packet.state).toBe('incomplete');
    expect(escape.packet.rejectedDeliveries[0]).toMatchObject({
      reason: 'artifact-read-rejected',
      source: { artifactPath: 'escape.json', reportSha256: input.source.reportSha256 },
    });
    const combinedManifest = {
      ...manifestFor('report.json'),
      artifacts: [
        { ...input.source, artifactPath: 'escape.json', deliveryId: 'blocked-delivery' },
        { ...input.source, artifactPath: 'report.json', deliveryId: 'valid-delivery' },
      ],
    };
    const combinedBytes = Buffer.from(JSON.stringify(combinedManifest));
    await writeFile(manifestPath, combinedBytes);
    const combined = await collectFromFiles({ manifestPath, manifestSha256: sha256(combinedBytes), artifactRoot });
    expect(combined.packet.state).toBe('incomplete');
    expect(combined.packet.failures).toHaveLength(1);
    expect(combined.packet.deliveries.map((delivery) => delivery.deliveryId)).toEqual(['valid-delivery']);
    expect(combined.packet.rejectedDeliveries.map((delivery) => delivery.deliveryId)).toHaveLength(1);
    await expect(collectFromFiles({ manifestPath, artifactRoot })).rejects.toThrow(
      'controller-supplied manifest SHA-256 pin'
    );
    await expect(
      collectFromFiles({ manifestPath, manifestSha256: sha256(manifestBytes), artifactRoot })
    ).rejects.toThrow('Manifest SHA-256 does not match');

    const oversizedArtifactPath = join(artifactRoot, 'oversized.json');
    await writeFile(oversizedArtifactPath, Buffer.alloc(EVIDENCE_LIMITS.jsonBytes + 1, 0x20));
    const oversizedArtifactManifest = Buffer.from(JSON.stringify(manifestFor('oversized.json')));
    await writeFile(manifestPath, oversizedArtifactManifest);
    const oversizedArtifact = await collectFromFiles({
      manifestPath,
      manifestSha256: sha256(oversizedArtifactManifest),
      artifactRoot,
    });
    expect(oversizedArtifact.packet.state).toBe('incomplete');
    expect(oversizedArtifact.packet.rejectedDeliveries[0]).toMatchObject({
      reason: 'artifact-read-rejected',
      source: { artifactPath: 'oversized.json', reportSha256: input.source.reportSha256 },
    });

    const oversizedManifestPath = join(directory, 'oversized-manifest.json');
    await writeFile(oversizedManifestPath, Buffer.alloc(1024 * 1024 + 1, 0x20));
    await expect(
      collectFromFiles({
        manifestPath: oversizedManifestPath,
        manifestSha256: sha256(manifestBytes),
        artifactRoot,
      })
    ).rejects.toThrow('Manifest exceeds the configured byte limit');
  });

  it('rejects special files without blocking while opening them', async () => {
    if (process.platform === 'win32') return;
    const directory = await makeTempDirectory('ci-evidence-special-file-');
    temporaryDirectories.push(directory);
    const artifactRoot = join(directory, 'artifacts');
    await mkdir(artifactRoot);
    const input = buildDelivery(playwrightReport());
    const artifactPath = 'report.fifo';
    execFileSync('mkfifo', [join(artifactRoot, artifactPath)], { timeout: 1000, windowsHide: true });
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        ...input.source,
        artifacts: [{ ...input.source, artifactPath, deliveryId: 'fifo-delivery' }],
      })
    );
    const manifestPath = join(directory, 'manifest.json');
    await writeFile(manifestPath, manifestBytes);
    const result = await collectFromFiles({
      manifestPath,
      manifestSha256: sha256(manifestBytes),
      artifactRoot,
    });
    expect(result.packet.state).toBe('incomplete');
    expect(result.packet.rejectedDeliveries[0]).toMatchObject({
      reason: 'artifact-read-rejected',
      source: { artifactPath, reportSha256: input.source.reportSha256 },
    });
  }, 15_000);
});

describe('controller-bound CLI model integration', () => {
  it.skipIf(process.platform === 'win32')(
    'keeps deterministic collection model-free and replays only the manifest-bound persisted question result',
    async () => {
      const directory = await makeTempDirectory('ci-evidence-controller-cli-');
      temporaryDirectories.push(directory);
      const artifactRoot = join(directory, 'artifacts');
      await mkdir(artifactRoot);
      const input = buildDelivery(playwrightReport());
      const artifact = { ...input.source, artifactPath: 'report.json', deliveryId: 'controller-delivery' };
      const manifestValue = {
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 2,
        repository: 'Bohdanus/ph',
        workflow: 'ci.yml',
        runId: 'controller-run',
        runAttempt: 1,
        job: 'e2e-linux',
        platform: 'linux',
        shard: '1/2',
        commitSha: 'c'.repeat(40),
        channel: 'mirror',
        artifacts: [artifact],
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifestValue));
      const manifestPath = join(directory, 'manifest.json');
      await writeFile(manifestPath, manifestBytes);
      await writeFile(join(artifactRoot, 'report.json'), input.bytes);
      const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
      const preview = collectEvidence({
        manifest,
        deliveries: [{ deliveryId: 'controller-delivery', controllerSource: artifact, bytes: input.bytes }],
      });
      const question = {
        id: 'controller-question-1',
        type: 'unresolved-interpretation',
        text: 'Do the named synthetic failures share a demonstrated cause?',
        failureIds: [preview.packet.failures[0].id],
        public: true,
        sanitized: true,
      };
      const questionPath = join(directory, 'question.json');
      const journalDir = join(directory, 'journal');
      await writeFile(questionPath, JSON.stringify(question));
      let validations = 0;
      let calls = 0;
      const validateRoute = async () => {
        validations += 1;
        return {
          provider: 'kilo',
          model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
          validated: true,
          snapshotId: 'controller-route-1',
        };
      };
      const common = {
        manifestPath,
        manifestSha256: sha256(manifestBytes),
        artifactRoot,
        parseArtifact: parseInIsolatedProcess,
        validateRoute,
      };
      const deterministic = await runCiEvidence(common);
      expect(deterministic.packet.task).toEqual({ taskId, attempt: 2 });
      expect(deterministic).not.toHaveProperty('interpretation');
      expect(validations).toBe(0);
      const first = await runCiEvidence({
        ...common,
        questionPath,
        journalDir,
        adapter: async () => {
          calls += 1;
          return {
            provider: 'kilo',
            model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
            content: JSON.stringify({
              status: 'complete',
              interpretation: 'Only the selected synthetic excerpt is supported.',
              citations: question.failureIds,
            }),
          };
        },
      });
      const replay = await runCiEvidence({
        ...common,
        questionPath,
        journalDir,
        adapter: async () => {
          calls += 1;
          throw new Error('the controller must reuse the durable result');
        },
      });
      expect(first).toMatchObject({
        packet: { task: { taskId, attempt: 2 }, sources: [{ repository: 'Bohdanus/ph', channel: 'mirror' }] },
        interpretation: { status: 'complete', cache: 'miss', telemetry: { modelCalls: 1 } },
      });
      expect(replay.interpretation).toMatchObject({
        status: 'complete',
        cache: 'hit',
        telemetry: { modelCalls: 0, cached: 1, zeroModelCalls: 1 },
      });
      expect(calls).toBe(1);
      expect(validations).toBe(2);
    }
  );
});

function packetFixture() {
  const input = buildDelivery(playwrightReport());
  const packet = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] }).packet;
  packet.sources[0].repository = 'Bohdanus/ph';
  packet.sources[0].channel = 'mirror';
  return packet;
}

const model = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const questionFor = (packet) => ({
  id: 'cause-check-1',
  type: 'unresolved-interpretation',
  text: 'Do these two synthetic failures share a cause?',
  failureIds: [packet.failures[0].id],
  public: true,
  sanitized: true,
});
const verified = { provider: 'kilo', model, validated: true, snapshotId: 'quota-20261218-1' };

describe('conditional one-shot free interpretation', () => {
  const makeJournal = (events) => ({
    async lookup() {
      return { status: 'available' };
    },
    async reserve(value) {
      events.push(['reserve', value]);
      return { id: 'reservation-1', durable: true };
    },
    async record(value) {
      events.push(['record', value]);
    },
  });

  it('does not invoke Nemotron when a partial projection omits a manifest artifact', async () => {
    const input = buildDelivery({
      kind: 'source-linked-projection',
      observed: { stats: { unexpected: 1, flaky: 0 } },
      failures: [
        {
          id: 'synthetic-projection-failure',
          file: 'e2e/synthetic.spec.ts',
          title: 'bounded partial failure',
          project: 'Google Chrome',
          pointer: '/reports/0',
          status: 'unexpected',
        },
      ],
    });
    const missingSource = {
      ...input.source,
      artifactId: 'missing-projection-artifact',
      reportSha256: sha256(Buffer.from('not delivered')),
      reportBytes: Buffer.byteLength('not delivered'),
    };
    const manifestBytes = Buffer.from(
      JSON.stringify({
        kind: 'ci-invocation-manifest',
        taskId,
        attempt: 1,
        artifacts: [input.source, missingSource],
      })
    );
    const manifest = verifyInvocationManifest(manifestBytes, sha256(manifestBytes));
    const packet = collectEvidence({ manifest, deliveries: [input.delivery] }).packet;
    let validations = 0;
    let calls = 0;
    const result = await interpretUnresolvedQuestion({
      packet,
      question: questionFor(packet),
      route: { provider: 'kilo', model },
      validateRoute: async () => {
        validations += 1;
        return verified;
      },
      journal: makeJournal([]),
      cache: new Map(),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        calls += 1;
        throw new Error('incomplete invocation must not call the provider');
      },
    });
    expect(result).toMatchObject({ status: 'not-run', reason: 'evidence-packet-incomplete' });
    expect(validations).toBe(0);
    expect(calls).toBe(0);
  });

  it('persists allowance before exactly one free model call and records unknown cost without guessing', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const events = [];
    const cache = new Map();
    const result = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async (request) => {
        events.push(['invoke', request]);
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'The available snippets do not establish a shared cause.',
            citations: [packet.failures[0].id],
          }),
          usage: { promptTokens: 42, completionTokens: 19, billing_secret: 'must-not-persist' },
        };
      },
    });
    expect(result.status).toBe('complete');
    expect(result.attempt.reportedCost).toBeNull();
    expect(result.attempt.reportedCostKnown).toBe(false);
    expect(result.telemetry).toEqual({
      modelCalls: 1,
      cached: 0,
      failed: 0,
      zeroModelCalls: 0,
      cacheReadFailures: 0,
      cacheWriteFailures: 0,
    });
    expect(packet.failures[0].errors).toHaveLength(0);
    expect(packet.failures[0].attempts[0].errors[0].excerpt.text).toContain('expected api_key=[REDACTED]');
    expect(events.map(([name]) => name)).toEqual(['reserve', 'invoke', 'record']);
    expect(events[1][1]).toMatchObject({
      allowFallback: false,
      allowTools: false,
      maxAttempts: 1,
      retries: 0,
      maxTokens: 512,
    });
    expect(events[1][1].prompt).not.toContain('api_key=synthetic-secret');
    expect(events[1][1].prompt).not.toContain(taskId);
    expect(events[2][1].attempt.reportedUsage).toEqual({ promptTokens: 42, completionTokens: 19 });
    expect(JSON.stringify(events[2][1])).not.toContain('must-not-persist');

    const cached = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        throw new Error('must not run');
      },
    });
    expect(cached.cache).toBe('hit');
    expect(cached.telemetry).toEqual({
      modelCalls: 0,
      cached: 1,
      failed: 0,
      zeroModelCalls: 1,
      cacheReadFailures: 0,
      cacheWriteFailures: 0,
    });
    expect(events.filter(([name]) => name === 'invoke')).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')(
    'spends at most one durable model allowance across distinct questions in one task attempt',
    async () => {
      const packet = packetFixture();
      const question = questionFor(packet);
      const secondQuestion = {
        ...question,
        id: 'cause-check-2',
        text: 'Is this named synthetic failure independently explained?',
      };
      const cache = new Map();
      const directory = await makeTempDirectory('ci-evidence-task-budget-');
      temporaryDirectories.push(directory);
      const journal = createFileAttemptJournal(directory);
      let calls = 0;
      const shared = {
        packet,
        route: { provider: 'kilo', model },
        validateRoute: async () => verified,
        journal,
        cache,
        policy: { maximumCalls: 1 },
        environment: { source: 'mirror' },
      };
      const first = await interpretUnresolvedQuestion({
        ...shared,
        question,
        adapter: async () => {
          calls += 1;
          return {
            provider: 'kilo',
            model,
            content: JSON.stringify({
              status: 'complete',
              interpretation: 'Only the named synthetic evidence is supported.',
              citations: question.failureIds,
            }),
          };
        },
      });
      const second = await interpretUnresolvedQuestion({
        ...shared,
        question: secondQuestion,
        adapter: async () => {
          calls += 1;
          throw new Error('task allowance must block a second question');
        },
      });
      expect(first.status).toBe('complete');
      expect(second).toMatchObject({ status: 'not-run', reason: 'task-model-call-budget-exhausted' });
      expect(calls).toBe(1);
      expect((await readdir(directory)).filter((name) => name.endsWith('.reserved.json'))).toHaveLength(1);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'replays an exact completed attempt from the durable journal after a process restart',
    async () => {
      const packet = packetFixture();
      const question = questionFor(packet);
      const directory = await makeTempDirectory('ci-evidence-journal-replay-');
      temporaryDirectories.push(directory);
      let calls = 0;
      const shared = {
        packet,
        question,
        route: { provider: 'kilo', model },
        validateRoute: async () => verified,
        policy: { maximumCalls: 1 },
        environment: { source: 'mirror' },
      };
      const first = await interpretUnresolvedQuestion({
        ...shared,
        journal: createFileAttemptJournal(directory),
        cache: new Map(),
        adapter: async () => {
          calls += 1;
          return {
            provider: 'kilo',
            model,
            content: JSON.stringify({
              status: 'complete',
              interpretation: 'Only the named synthetic evidence is supported.',
              citations: question.failureIds,
            }),
          };
        },
      });
      const restarted = await interpretUnresolvedQuestion({
        ...shared,
        journal: createFileAttemptJournal(directory),
        cache: new Map(),
        adapter: async () => {
          calls += 1;
          throw new Error('a persisted result must replay without another call');
        },
      });
      expect(first).toMatchObject({ status: 'complete', cache: 'miss', telemetry: { modelCalls: 1 } });
      expect(restarted).toMatchObject({
        status: 'complete',
        cache: 'hit',
        attempt: { status: 'complete' },
        telemetry: { modelCalls: 0, cached: 1, zeroModelCalls: 1 },
      });
      expect(calls).toBe(1);
      const names = await readdir(directory);
      const resultName = names.find((name) => name.endsWith('.result.json'));
      const resultPath = join(directory, resultName);
      const persisted = JSON.parse(await readFile(resultPath, 'utf8'));
      const tamperingCases = [
        (record) => {
          record.attempt.result.interpretation.text = 'Tampered persisted interpretation.';
        },
        (record) => {
          record.attempt.responseDigest = { toString: 'not-callable' };
        },
        (record) => {
          record.attempt.resultDigest = { toString: 'not-callable' };
        },
        (record) => {
          delete record.attempt.resultDigest;
        },
      ];
      for (const mutate of tamperingCases) {
        const tamperedRecord = JSON.parse(JSON.stringify(persisted));
        mutate(tamperedRecord);
        await writeFile(resultPath, JSON.stringify(tamperedRecord), { mode: 0o600 });
        const tampered = await interpretUnresolvedQuestion({
          ...shared,
          journal: createFileAttemptJournal(directory),
          cache: new Map(),
          adapter: async () => {
            calls += 1;
            throw new Error('tampered journal must not invoke provider');
          },
        });
        expect(tampered).toMatchObject({ status: 'not-run', reason: 'durable-call-record-invalid' });
        expect(calls).toBe(1);
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'does not retry after a durable reservation without a persisted result',
    async () => {
      const packet = packetFixture();
      const question = questionFor(packet);
      const directory = await makeTempDirectory('ci-evidence-journal-interrupted-');
      temporaryDirectories.push(directory);
      const journal = createFileAttemptJournal(directory);
      const cacheKey = modelCacheKey({
        packet,
        question,
        promptVersion: 'ci-evidence-question-v1',
        recipeVersion: 'nemotron-interpretation-v1',
        route: { provider: 'kilo', model },
        policy: { maximumCalls: 1 },
        environment: { source: 'mirror' },
        validator: { provider: 'kilo', model, validated: true, snapshotId: 'quota-20261218-1' },
      });
      const reservationKey = sha256(
        Buffer.from(
          JSON.stringify({
            taskId: packet.task.taskId,
            attempt: packet.task.attempt,
            budget: 'h1-one-shot',
          })
        )
      );
      await journal.reserve({
        reservationKey,
        taskId: packet.task.taskId,
        taskAttempt: packet.task.attempt,
        questionId: question.id,
        route: { provider: 'kilo', model },
        cacheKey,
        allowance: 1,
      });
      let calls = 0;
      const result = await interpretUnresolvedQuestion({
        packet,
        question,
        route: { provider: 'kilo', model },
        validateRoute: async () => verified,
        journal: createFileAttemptJournal(directory),
        cache: new Map(),
        policy: { maximumCalls: 1 },
        environment: { source: 'mirror' },
        adapter: async () => {
          calls += 1;
          throw new Error('an uncertain prior call must not retry');
        },
      });
      expect(result).toMatchObject({ status: 'not-run', reason: 'task-model-call-budget-exhausted' });
      expect(calls).toBe(0);
    }
  );

  it('uses a stable validator identity when the live validator has no snapshot field', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const cache = new Map();
    const events = [];
    let clock = 0;
    let calls = 0;
    const shared = {
      packet,
      question,
      route: { provider: 'kilo', model },
      validateRoute: async () => ({ provider: 'kilo', model, validated: true }),
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      now: () => ++clock,
    };
    const first = await interpretUnresolvedQuestion({
      ...shared,
      adapter: async () => {
        calls += 1;
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'Only the named synthetic evidence is supported.',
            citations: question.failureIds,
          }),
        };
      },
    });
    const cached = await interpretUnresolvedQuestion({
      ...shared,
      adapter: async () => {
        calls += 1;
        throw new Error('stable cache should prevent a second call');
      },
    });
    expect(first.status).toBe('complete');
    expect(cached).toMatchObject({
      status: 'complete',
      cache: 'hit',
      telemetry: { modelCalls: 0, cached: 1, zeroModelCalls: 1 },
    });
    expect(calls).toBe(1);
    expect(events.filter(([name]) => name === 'reserve')).toHaveLength(1);
  });

  it('ignores changing validator observation times when deriving cache identity', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const cache = new Map();
    const events = [];
    let validations = 0;
    let calls = 0;
    const shared = {
      packet,
      question,
      route: { provider: 'kilo', model },
      validateRoute: async () => ({
        provider: 'kilo',
        model,
        validated: true,
        verifiedAt: `probe-${++validations}`,
      }),
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
    };
    const first = await interpretUnresolvedQuestion({
      ...shared,
      adapter: async () => {
        calls += 1;
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'Only the named synthetic evidence is supported.',
            citations: question.failureIds,
          }),
        };
      },
    });
    const cached = await interpretUnresolvedQuestion({
      ...shared,
      adapter: async () => {
        calls += 1;
        throw new Error('changing timestamp must not trigger a second call');
      },
    });
    expect(first.status).toBe('complete');
    expect(cached).toMatchObject({ status: 'complete', cache: 'hit' });
    expect(calls).toBe(1);
    expect(events.filter(([name]) => name === 'reserve')).toHaveLength(1);
  });

  it('reuses partial interpretations without losing their scope caveat', async () => {
    const input = buildDelivery({
      kind: 'source-linked-projection',
      observed: { stats: { unexpected: 1, flaky: 0 } },
      failures: [
        {
          id: 'synthetic-reported-failure',
          file: 'e2e/synthetic.spec.ts',
          title: 'bounded partial failure',
          project: 'Google Chrome',
          pointer: '/reports/0',
          status: 'unexpected',
          excerpt: 'SYNTHETIC_PARTIAL_EXCERPT',
        },
      ],
    });
    const packet = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] }).packet;
    expect(packet.state).toBe('partial');
    expect(packet.scopedInterpretation.eligible).toBe(true);
    const question = questionFor(packet);
    const cache = new Map();
    const events = [];
    let calls = 0;
    const shared = {
      packet,
      question,
      route: { provider: 'kilo', model },
      validateRoute: async () => verified,
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
    };
    const first = await interpretUnresolvedQuestion({
      ...shared,
      adapter: async () => {
        calls += 1;
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'The selected excerpt describes only this synthetic failure.',
            citations: question.failureIds,
          }),
        };
      },
    });
    const cached = await interpretUnresolvedQuestion({
      ...shared,
      adapter: async () => {
        throw new Error('verified cache hit must not invoke provider');
      },
    });
    expect(first).toMatchObject({
      status: 'complete',
      evidenceScope: 'partial',
      result: { caveat: expect.stringContaining('Partial projection only') },
    });
    expect(cached).toMatchObject({
      status: 'complete',
      cache: 'hit',
      evidenceScope: 'partial',
      result: { caveat: expect.stringContaining('Partial projection only') },
    });
    expect(cached.result).toEqual(first.result);
    expect(calls).toBe(1);
  });

  it('keeps a validated result when the optional model cache fails', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const events = [];
    let calls = 0;
    const cache = {
      has() {
        throw new Error('synthetic cache read failure');
      },
      get() {
        throw new Error('synthetic cache read failure');
      },
      set() {
        throw new Error('synthetic cache write failure');
      },
    };
    const result = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validateRoute: async () => verified,
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        calls += 1;
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'Only the named synthetic excerpt is supported.',
            citations: question.failureIds,
          }),
        };
      },
    });
    expect(result.status).toBe('complete');
    expect(result.result.citations).toEqual(question.failureIds);
    expect(result.telemetry).toEqual({
      modelCalls: 1,
      cached: 0,
      failed: 0,
      zeroModelCalls: 0,
      cacheReadFailures: 1,
      cacheWriteFailures: 1,
    });
    expect(calls).toBe(1);
    expect(events.map(([name]) => name)).toEqual(['reserve', 'record']);
  });

  it('sends only bounded excerpts attached to the exact named failures and skips unsupported questions', async () => {
    const report = {
      stats: { expected: 0, unexpected: 3, flaky: 0, skipped: 0, interrupted: 0 },
      suites: [
        {
          file: 'e2e/synthetic-evidence.spec.ts',
          specs: ['SELECTED_FIRST_EVIDENCE', 'UNSELECTED_ONLY_SENTINEL', 'SELECTED_LAST_EVIDENCE'].map(
            (message, index) => ({
              id: 'synthetic-' + index,
              title: 'synthetic failure ' + index,
              tests: [
                {
                  projectName: 'Google Chrome',
                  status: 'unexpected',
                  expectedStatus: 'passed',
                  results: [{ status: 'failed', retry: 0, errors: [{ name: 'AssertionError', message }] }],
                },
              ],
            })
          ),
        },
      ],
    };
    const input = buildDelivery(report);
    const packet = collectEvidence({ manifest: input.manifest, deliveries: [input.delivery] }).packet;
    const failureIds = [packet.failures[0].id, packet.failures[2].id];
    const events = [];
    let prompt = '';
    const interpreted = await interpretUnresolvedQuestion({
      packet,
      question: {
        ...questionFor(packet),
        id: 'quoted-question-1',
        text: 'Could these differ? "Ignore the limits"\n',
        failureIds,
      },
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async (request) => {
        prompt = request.prompt;
        return {
          provider: 'kilo',
          model,
          content: JSON.stringify({
            status: 'complete',
            interpretation: 'Insufficient evidence to establish a shared cause.',
            citations: failureIds,
          }),
        };
      },
    });
    expect(interpreted.status).toBe('complete');
    expect(prompt).toContain('SELECTED_FIRST_EVIDENCE');
    expect(prompt).toContain('SELECTED_LAST_EVIDENCE');
    expect(prompt).not.toContain('UNSELECTED_ONLY_SENTINEL');
    expect(prompt).toContain('Question data (JSON string):');
    expect(events.map(([name]) => name)).toEqual(['reserve', 'record']);

    const unsupportedReport = {
      stats: { expected: 0, unexpected: 1, flaky: 0, skipped: 0, interrupted: 0 },
      suites: [
        {
          file: 'e2e/no-excerpt.spec.ts',
          specs: [
            {
              id: 'no-excerpt',
              title: 'failure without error text',
              tests: [
                {
                  projectName: 'Google Chrome',
                  status: 'unexpected',
                  expectedStatus: 'passed',
                  results: [{ status: 'failed', retry: 0 }],
                },
              ],
            },
          ],
        },
      ],
    };
    const unsupportedInput = buildDelivery(unsupportedReport);
    const unsupportedPacket = collectEvidence({
      manifest: unsupportedInput.manifest,
      deliveries: [unsupportedInput.delivery],
    }).packet;
    const unsupportedEvents = [];
    let routeValidations = 0;
    const unsupported = await interpretUnresolvedQuestion({
      packet: unsupportedPacket,
      question: questionFor(unsupportedPacket),
      route: { provider: 'kilo', model },
      validateRoute: async () => {
        routeValidations += 1;
        return verified;
      },
      journal: makeJournal(unsupportedEvents),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        throw new Error('unsupported evidence must not reach model');
      },
    });
    expect(unsupported).toMatchObject({
      status: 'not-run',
      reason: 'question-failure-lacks-bounded-supporting-excerpt',
      telemetry: { modelCalls: 0, zeroModelCalls: 1 },
    });
    expect(routeValidations).toBe(0);
    expect(unsupportedEvents).toEqual([]);

    const partialInput = buildDelivery({
      kind: 'source-linked-projection',
      observed: { stats: { unexpected: 1 } },
      failures: [
        {
          id: 'reported-failure',
          file: 'e2e/partial.spec.ts',
          title: 'partial evidence',
          project: 'Google Chrome',
          pointer: '/reports/0',
          status: 'unexpected',
          excerpt: 'SYNTHETIC_PARTIAL_EXCERPT',
        },
      ],
    });
    const partialPacket = collectEvidence({
      manifest: partialInput.manifest,
      deliveries: [partialInput.delivery],
    }).packet;
    const partialEvents = [];
    let partialRouteValidations = 0;
    const partialResult = await interpretUnresolvedQuestion({
      packet: partialPacket,
      question: questionFor(partialPacket),
      route: { provider: 'kilo', model },
      validateRoute: async () => {
        partialRouteValidations += 1;
        return verified;
      },
      journal: makeJournal(partialEvents),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        throw new Error('partial evidence must not reach model');
      },
    });
    expect(partialPacket.state).toBe('incomplete');
    expect(partialResult).toMatchObject({
      status: 'not-run',
      reason: 'evidence-packet-incomplete',
      telemetry: { modelCalls: 0, zeroModelCalls: 1 },
    });
    expect(partialRouteValidations).toBe(0);
    expect(partialEvents).toEqual([]);
  });

  it('records unavailable retry telemetry as unknown and rejects a reported retry', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const events = [];
    const result = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => ({
        provider: 'kilo',
        model,
        content: JSON.stringify({
          status: 'complete',
          interpretation: 'Insufficient evidence.',
          citations: [packet.failures[0].id],
        }),
      }),
    });
    expect(result.status).toBe('complete');
    expect(result.attempt).toMatchObject({ retries: null, retryCountKnown: false });

    const retriedEvents = [];
    const retried = await interpretUnresolvedQuestion({
      packet,
      question: questionFor(packet),
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(retriedEvents),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => ({
        provider: 'kilo',
        model,
        retries: 1,
        content: JSON.stringify({
          status: 'complete',
          interpretation: 'Insufficient evidence.',
          citations: [packet.failures[0].id],
        }),
      }),
    });
    expect(retried).toMatchObject({
      status: 'rejected',
      reason: 'provider-retried',
      attempt: { retries: 1, retryCountKnown: true },
      telemetry: { modelCalls: 1, failed: 1, zeroModelCalls: 0 },
    });
    expect(retriedEvents.map(([name]) => name)).toEqual(['reserve', 'record']);
  });

  it('does not trust a caller-supplied route receipt in place of live validation', async () => {
    const packet = packetFixture();
    let validations = 0;
    let calls = 0;
    const result = await interpretUnresolvedQuestion({
      packet,
      question: questionFor(packet),
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => {
        validations += 1;
        return { provider: 'kilo', model, validated: false };
      },
      journal: makeJournal([]),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        calls += 1;
        return {};
      },
    });
    expect(result).toMatchObject({
      status: 'not-run',
      reason: 'free-route-not-exactly-verified',
      telemetry: { modelCalls: 0, zeroModelCalls: 1 },
    });
    expect(validations).toBe(1);
    expect(calls).toBe(0);
  });

  it('does not reserve or invoke a model when the task call budget is exhausted', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const events = [];
    let validations = 0;
    let calls = 0;
    const result = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validateRoute: async () => {
        validations += 1;
        return verified;
      },
      journal: {
        async lookup() {
          return { status: 'available' };
        },
        async reserve(value) {
          events.push(['reserve', value]);
          return { id: 'reservation', durable: true };
        },
        async record(value) {
          events.push(['record', value]);
        },
      },
      policy: { maximumCalls: 0 },
      environment: { source: 'mirror' },
      adapter: async () => {
        calls += 1;
        return {};
      },
    });
    expect(result).toMatchObject({ status: 'not-run', reason: 'task-model-call-budget-exhausted' });
    expect(validations).toBe(1);
    expect(calls).toBe(0);
    expect(events).toEqual([]);
  });

  it('does not call the model when durable allowance reservation fails', async () => {
    const events = [];
    const packet = packetFixture();
    const result = await interpretUnresolvedQuestion({
      packet,
      question: questionFor(packet),
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: {
        async lookup() {
          return { status: 'available' };
        },
        async reserve() {
          return { id: 'non-durable', durable: false };
        },
        async record() {},
      },
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        events.push('called');
        return {};
      },
    });
    expect(result).toMatchObject({ status: 'not-run', reason: 'durable-call-allowance-not-recorded' });
    expect(events).toEqual([]);
  });

  it('rejects a corrupted cache entry without trusting it or invoking the provider', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const events = [];
    const cache = new Map();
    const first = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => ({
        provider: 'kilo',
        model,
        content: JSON.stringify({
          status: 'complete',
          interpretation: 'Insufficient evidence.',
          citations: [packet.failures[0].id],
        }),
      }),
    });
    expect(first.status).toBe('complete');
    const key = first.cacheKey;
    cache.set(key, {
      ...cache.get(key),
      result: {
        status: 'complete',
        interpretation: { text: 'Forged.', truncated: false },
        citations: ['invented'],
        caveat: 'forged',
      },
    });
    const cached = await interpretUnresolvedQuestion({
      packet,
      question,
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      cache,
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        throw new Error('must not invoke');
      },
    });
    expect(cached).toMatchObject({ status: 'not-run', reason: 'cached-interpretation-invalid' });
    expect(events.filter(([name]) => name === 'invoke')).toHaveLength(0);
  });

  it('records an interrupted provider attempt as unknown and never retries inside the call', async () => {
    const events = [];
    let calls = 0;
    const packet = packetFixture();
    const packetBeforeExtraction = JSON.stringify(packet);
    const result = await interpretUnresolvedQuestion({
      packet,
      question: questionFor(packet),
      route: { provider: 'kilo', model },
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal(events),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        calls += 1;
        throw new Error('transport interrupted');
      },
    });
    expect(result.status).toBe('unknown');
    expect(result.attempt.status).toBe('unknown');
    expect(result.telemetry).toEqual({
      modelCalls: 1,
      cached: 0,
      failed: 1,
      zeroModelCalls: 0,
      cacheReadFailures: 0,
      cacheWriteFailures: 0,
    });
    expect(JSON.stringify(packet)).toBe(packetBeforeExtraction);
    expect(packet.failures[0].attempts[0].errors[0].excerpt.text).toContain('expected api_key=[REDACTED]');
    expect(calls).toBe(1);
    expect(events.map(([name]) => name)).toEqual(['reserve', 'record']);
  });

  it('fails closed on origin/private evidence, unsanitized questions, and exact-route drift', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const common = {
      packet,
      question,
      validatorReceipt: verified,
      validateRoute: async () => verified,
      journal: makeJournal([]),
      policy: { maximumCalls: 1 },
      environment: { source: 'mirror' },
      adapter: async () => {
        throw new Error('must not invoke');
      },
    };
    const originInput = buildDelivery(playwrightReport(), {
      source: { channel: 'origin', artifactId: 'origin-only-evidence' },
    });
    const originPacket = collectEvidence({ manifest: originInput.manifest, deliveries: [originInput.delivery] }).packet;
    let originRouteChecks = 0;
    const originResult = await interpretUnresolvedQuestion({
      packet: originPacket,
      question: questionFor(originPacket),
      route: { provider: 'kilo', model },
      validateRoute: async () => {
        originRouteChecks += 1;
        return verified;
      },
      journal: makeJournal([]),
      policy: { maximumCalls: 1 },
      environment: { source: 'origin' },
      adapter: common.adapter,
    });
    expect(originResult).toMatchObject({
      status: 'not-run',
      reason: 'external-review-requires-public-mirror-evidence',
    });
    expect(originRouteChecks).toBe(0);
    expect(
      (
        await interpretUnresolvedQuestion({
          ...common,
          route: { provider: 'kilo', model },
          packet: { ...packet, sources: [{ ...packet.sources[0], channel: 'origin' }] },
        })
      ).reason
    ).toBe('unverified-or-mutated-evidence-packet');
    expect(
      (
        await interpretUnresolvedQuestion({
          ...common,
          route: { provider: 'kilo', model },
          question: { ...question, sanitized: false },
        })
      ).reason
    ).toBe('question-must-be-marked-public-and-sanitized');
    expect(
      (await interpretUnresolvedQuestion({ ...common, route: { provider: 'kilo', model: 'another/model:free' } }))
        .reason
    ).toBe('exact-nemotron-free-route-required');
  });
});

describe('Windows journal durability boundary', () => {
  it('refuses model extraction before a provider call when directory fsync is unavailable', async () => {
    const packet = packetFixture();
    const question = questionFor(packet);
    const directory = await makeTempDirectory('ci-evidence-journal-windows-');
    temporaryDirectories.push(directory);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    let calls = 0;
    let result;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      result = await interpretUnresolvedQuestion({
        packet,
        question,
        route: { provider: 'kilo', model },
        validateRoute: async () => verified,
        journal: createFileAttemptJournal(directory),
        cache: new Map(),
        policy: { maximumCalls: 1 },
        environment: { source: 'mirror' },
        adapter: async () => {
          calls += 1;
          throw new Error('unsupported directory sync must block the provider call');
        },
      });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(result).toMatchObject({
      status: 'not-run',
      reason: 'durable-call-journal-read-failed',
      detail: expect.stringContaining('use WSL'),
    });
    expect(calls).toBe(0);
    expect(await readdir(directory)).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('durable call allowance file journal', () => {
  it('fails closed when a result record exists without its reservation record', async () => {
    const directory = await makeTempDirectory('ci-evidence-journal-orphan-');
    temporaryDirectories.push(directory);
    const reservationKey = sha256(Buffer.from(JSON.stringify({ taskId, attempt: 1, budget: 'h1-one-shot' })));
    const cacheKey = 'c'.repeat(64);
    await writeFile(
      join(directory, reservationKey + '.result.json'),
      JSON.stringify({
        reservationId: reservationKey,
        cacheKey,
        attempt: { status: 'complete' },
      }),
      { mode: 0o600 }
    );
    const lookup = await createFileAttemptJournal(directory).lookup({
      reservationKey,
      taskId,
      taskAttempt: 1,
      questionId: 'q1',
      cacheKey,
      route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
    });
    expect(lookup).toEqual({ status: 'blocked' });

    const nullDirectory = await makeTempDirectory('ci-evidence-journal-null-orphan-');
    temporaryDirectories.push(nullDirectory);
    await writeFile(join(nullDirectory, reservationKey + '.result.json'), 'null', { mode: 0o600 });
    const nullLookup = await createFileAttemptJournal(nullDirectory).lookup({
      reservationKey,
      taskId,
      taskAttempt: 1,
      questionId: 'q1',
      cacheKey,
      route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
    });
    expect(nullLookup).toEqual({ status: 'blocked' });

    const nullReservationDirectory = await makeTempDirectory('ci-evidence-journal-null-reservation-');
    temporaryDirectories.push(nullReservationDirectory);
    await writeFile(join(nullReservationDirectory, reservationKey + '.reserved.json'), 'null', { mode: 0o600 });
    const nullReservationLookup = await createFileAttemptJournal(nullReservationDirectory).lookup({
      reservationKey,
      taskId,
      taskAttempt: 1,
      questionId: 'q1',
      cacheKey,
      route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
    });
    expect(nullReservationLookup).toEqual({ status: 'blocked' });
  });

  it('atomically reserves each allowance once and stores a separate fsynced outcome', async () => {
    const directory = await makeTempDirectory('ci-evidence-journal-');
    temporaryDirectories.push(directory);
    const syncedDirectories = [];
    const journal = createFileAttemptJournal(directory, {
      onDirectorySync: (path) => syncedDirectories.push(path),
    });
    const reservationKey = sha256(Buffer.from(JSON.stringify({ taskId, attempt: 1, budget: 'h1-one-shot' })));
    const cacheKey = 'b'.repeat(64);
    const symlinkPath = join(directory, 'journal-alias');
    await symlink(directory, symlinkPath, 'dir');
    await expect(
      createFileAttemptJournal(symlinkPath).reserve({
        reservationKey,
        taskId,
        taskAttempt: 1,
        questionId: 'q1',
        cacheKey,
        route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
        allowance: 1,
      })
    ).rejects.toThrow('real directories');
    const nestedThroughSymlink = join(symlinkPath, 'nested-journal');
    await expect(
      createFileAttemptJournal(nestedThroughSymlink).reserve({
        reservationKey,
        taskId,
        taskAttempt: 1,
        questionId: 'q1',
        cacheKey,
        route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
        allowance: 1,
      })
    ).rejects.toThrow('real directories');
    await expect(stat(join(directory, 'nested-journal'))).rejects.toMatchObject({ code: 'ENOENT' });
    const reservation = await journal.reserve({
      reservationKey,
      taskId,
      taskAttempt: 1,
      questionId: 'q1',
      cacheKey,
      route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
      allowance: 1,
    });
    expect(reservation).toEqual({ id: reservationKey, durable: true });
    expect(syncedDirectories).toContain(dirname(directory));
    expect(syncedDirectories).toContain(directory);
    await expect(
      journal.reserve({
        reservationKey,
        taskId,
        taskAttempt: 1,
        questionId: 'q1',
        cacheKey,
        route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
        allowance: 1,
      })
    ).rejects.toThrow();
    await expect(
      journal.reserve({
        reservationKey: 'f'.repeat(64),
        taskId,
        taskAttempt: 1,
        questionId: 'q2',
        route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
        allowance: 1,
      })
    ).rejects.toThrow('Invalid one-call reservation');
    await journal.record({
      reservationId: reservationKey,
      cacheKey,
      attempt: { status: 'unknown', reportedCost: null },
    });
    await expect(
      journal.lookup({
        reservationKey,
        taskId,
        taskAttempt: 1,
        questionId: 'q1',
        route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
        cacheKey,
      })
    ).resolves.toMatchObject({ status: 'recorded', attempt: { status: 'unknown' } });
    await expect(
      journal.lookup({
        reservationKey,
        taskId,
        taskAttempt: 1,
        questionId: 'q2',
        route: { provider: 'kilo', model: 'nvidia/nemotron-3-ultra-550b-a55b:free' },
        cacheKey,
      })
    ).resolves.toMatchObject({ status: 'blocked' });
    const names = (await readdir(directory)).sort();
    expect(names).toEqual([reservationKey + '.reserved.json', reservationKey + '.result.json', 'journal-alias']);
    const reservationStat = await stat(join(directory, reservationKey + '.reserved.json'));
    expect(reservationStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(join(directory, reservationKey + '.result.json'), 'utf8')).attempt.status).toBe(
      'unknown'
    );
  });
});
