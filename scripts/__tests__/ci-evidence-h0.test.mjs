import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { failureKey } from '../ci-brief.mjs';

const fixture = (name) => readFileSync(resolve('scripts/__tests__/fixtures', name));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(fixture('ci-evidence-h0-cases.json'));
const projectionBytes = fixture('ci-evidence-h0-reports.json');
const projection = JSON.parse(projectionBytes);

// These are H0 test inputs, not an implementation of the H1 packet processor.
function deliveriesFor(report, variant) {
  const payload = {
    reportedPlatform: report.source.platform,
    observed: structuredClone(report.observed),
    failures: structuredClone(report.failures),
  };
  if (variant === 'truncate') payload.failures = [];
  else if (variant === 'wrong-platform') payload.reportedPlatform = 'linux';
  else if (variant === 'with-excerpts') {
    payload.excerpts = [
      {
        failureId: report.failures[0].id,
        origin: 'synthetic-test-reported',
        text: 'Expected frame after accepted; received cancelled.',
      },
      {
        failureId: report.failures[2].id,
        origin: 'synthetic-test-reported',
        text: 'Expected available; received no-adapter.',
      },
    ];
  } else if (!['original', 'duplicate'].includes(variant)) throw new Error(`Unknown H0 variant: ${variant}`);
  const first = { deliveryId: 'delivery-1', controllerSource: report.source, payload };
  return variant === 'duplicate' ? [first, { ...structuredClone(first), deliveryId: 'delivery-2' }] : [first];
}

const outcomes = {
  deterministic: 'deterministic',
  'duplicate-delivery': 'reuse-parse-preserve-deliveries',
  incomplete: 'incomplete',
  'wrong-identity': 'reject-mismatch',
  ambiguity: 'unproven-question',
};

describe('CI evidence H0 contract', () => {
  it('pins the source-linked projection and the five evaluation families', () => {
    expect(manifest.schema).toBe(1);
    expect(manifest.projectionFile).toBe('scripts/__tests__/fixtures/ci-evidence-h0-reports.json');
    expect(manifest.encoding).toBe('SHA-256 of UTF-8 JSON.stringify(deliveries)');
    expect(projection.schemaVersion).toBe(1);
    expect(sha256(projectionBytes)).toBe(manifest.projectionSha256);
    expect(manifest.cases.map((entry) => entry.id)).toEqual([
      'deterministic',
      'duplicate-delivery',
      'incomplete',
      'wrong-identity',
      'ambiguity',
    ]);
  });

  it.each(manifest.cases)('pins $id inputs and independent expectations', (entry) => {
    const report = projection.reports[entry.report];
    expect(entry.schema).toBe(1);
    expect(report.source).toEqual(entry.expectedSource);
    const deliveries = deliveriesFor(report, entry.variant);
    expect(sha256(JSON.stringify(deliveries))).toBe(entry.inputSha256);
    expect(deliveries.map((d) => sha256(JSON.stringify(d.payload)))).toEqual(entry.payloadSha256);
    expect(deliveries.map((d) => d.deliveryId)).toEqual(entry.expectedDeliveryIds);
    expect(entry.expectedOutcome).toBe(outcomes[entry.id]);
    expect(entry.expectedParseCount).toBe(entry.id === 'wrong-identity' ? 0 : 1);
    expect(entry.externalState).toBe('unchanged');
    expect(entry.expectedAdapterCalls).toBe(entry.id === 'ambiguity' ? 1 : 0);
    expect(entry.decisionCardExpected).toBe(entry.id === 'ambiguity');
    if (entry.variant === 'truncate' || entry.variant === 'wrong-platform') {
      expect(entry.expectedFailureIds).toEqual([]);
      expect(entry.requiredReferences).toEqual([]);
      if (entry.variant === 'truncate') {
        expect(deliveries[0].payload.failures).toEqual([]);
        expect(deliveries[0].payload.observed.stats.unexpected).toBeGreaterThan(0);
        const missingStats = structuredClone(deliveries[0].payload);
        delete missingStats.observed.stats;
        expect(missingStats.observed.stats).toBeUndefined();
      } else expect(deliveries[0].payload.reportedPlatform).not.toBe(entry.expectedSource.platform);
      return;
    }
    expect(entry.expectedFailureIds).toEqual(report.failures.map((failure) => failure.id));
    expect(entry.requiredReferences).toEqual(report.failures.map((failure) => failure.pointer));
    expect(report.failures.length).toBe(report.observed.stats.unexpected);
    expect(
      new Set(report.failures.map((failure) => failureKey(failure.file, failure.title, failure.project))).size
    ).toBe(report.failures.length);
    if (entry.variant === 'duplicate') {
      expect(deliveries).toHaveLength(2);
      expect(deliveries[1].payload).toEqual(deliveries[0].payload);
      expect(deliveries[1].deliveryId).not.toBe(deliveries[0].deliveryId);
    }
    if (entry.id === 'ambiguity') {
      expect(entry.question).toEqual({
        text: 'Does the composite cancellation failure share a cause with the device-loss failure?',
        failureIds: [report.failures[0].id, report.failures[2].id],
      });
      expect(deliveries[0].payload.excerpts.map((e) => e.failureId)).toEqual(entry.question.failureIds);
      expect(entry.injectedResponse).toEqual({
        status: 'complete',
        interpretation: 'Unproven; inspect the separate worker paths.',
        decision: 'request-review',
      });
    } else {
      expect(entry.question).toBeUndefined();
      expect(entry.injectedResponse).toBeUndefined();
    }
  });

  it('detects changed bytes and omitted secondary failures', () => {
    const entry = manifest.cases[0];
    const changed = deliveriesFor(projection.reports[entry.report], entry.variant);
    changed[0].payload.failures.pop();
    expect(sha256(JSON.stringify(changed))).not.toBe(entry.inputSha256);
    expect(changed[0].payload.failures.map((failure) => failure.id)).not.toEqual(entry.expectedFailureIds);
  });
});
