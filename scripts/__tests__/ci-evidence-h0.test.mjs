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
  const delivery = structuredClone(report);
  if (variant === 'truncate') {
    delivery.failures = [];
    delete delivery.observed.stats;
  } else if (variant === 'wrong-platform') {
    delivery.source.platform = 'linux';
  } else if (variant === 'duplicate') {
    return [delivery, { ...structuredClone(delivery), delivery: 'second-delivery' }];
  } else if (variant !== 'original') {
    throw new Error(`Unknown H0 variant: ${variant}`);
  }
  return [delivery];
}

describe('CI evidence H0 contract', () => {
  it('pins the source-linked projection and the five evaluation families', () => {
    expect(manifest.schema).toBe(1);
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
    expect(entry.externalState).toBe('unchanged');
    expect(entry.expectedAdapterCalls).toBe(entry.id === 'ambiguity' ? 1 : 0);
    expect(entry.decisionCardExpected).toBe(entry.id === 'ambiguity');
    if (entry.variant === 'truncate' || entry.variant === 'wrong-platform') {
      expect(entry.expectedFailureIds).toEqual([]);
      expect(entry.requiredReferences).toEqual([]);
      if (entry.variant === 'truncate') expect(deliveries[0].observed.stats).toBeUndefined();
      else expect(deliveries[0].source.platform).not.toBe(entry.expectedSource.platform);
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
      expect(deliveries[1].source).toEqual(deliveries[0].source);
    }
    if (entry.id === 'ambiguity') expect(entry.question).toBeTruthy();
  });

  it('detects changed bytes and omitted secondary failures', () => {
    const entry = manifest.cases[0];
    const changed = deliveriesFor(projection.reports[entry.report], entry.variant);
    changed[0].failures.pop();
    expect(sha256(JSON.stringify(changed))).not.toBe(entry.inputSha256);
    expect(changed[0].failures.map((failure) => failure.id)).not.toEqual(entry.expectedFailureIds);
  });
});
