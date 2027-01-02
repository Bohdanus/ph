import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BASELINE_FILES,
  PLATFORMS,
  evaluateExportBaselineProvenance,
} from '../check-export-baseline-provenance.mjs';

const OLD_PIN = '155.0.7999.99';
const TRANSITION_PIN = '156.0.8078.80';
const LATEST_PIN = '157.0.8127.36';
const SOURCE_SHA = 'a'.repeat(40);
const WORKFLOW_SHA = 'b'.repeat(40);
const bytesFor = (platform, name) => Buffer.from(`${platform}/${name}:captured-at-${LATEST_PIN}`);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function provenance(oldPin = TRANSITION_PIN) {
  return {
    schema: 1,
    oldPin,
    newPin: LATEST_PIN,
    captures: Object.fromEntries(
      PLATFORMS.map((platform) => [
        platform,
        {
          browserVersion: LATEST_PIN,
          sourceSha: SOURCE_SHA,
          workflowSha: WORKFLOW_SHA,
          runId: 42,
          runAttempt: 1,
          files: Object.fromEntries(BASELINE_FILES.map((name) => [name, digest(bytesFor(platform, name))])),
        },
      ])
    ),
  };
}

function evaluate({ basePin, record = provenance(), baseAvailable = true }) {
  return evaluateExportBaselineProvenance({
    baseAvailable,
    basePin,
    headPin: LATEST_PIN,
    firstPin: OLD_PIN,
    baselinesChangedSinceFirstPin: false,
    provenance: record,
    readBaseline: (platform, name) => bytesFor(platform, name),
    isAncestor: () => true,
    pinAt: () => LATEST_PIN,
    changedPathsSince: () => [],
  });
}

describe('export provenance keeps its transition predecessor separate from a wider citation range', () => {
  it('accepts a valid latest capture when the export comparison base is the exact prior pin', () => {
    expect(evaluate({ basePin: TRANSITION_PIN })).toEqual({ status: 'pass', problems: [] });
  });

  it('refuses to reinterpret the same receipt against an older citation coverage anchor', () => {
    const result = evaluate({ basePin: OLD_PIN });

    expect(result.status).toBe('fail');
    expect(result.problems.some((problem) => problem.message.includes(`base pin ${OLD_PIN}`))).toBe(true);
  });

  it('keeps the existing same-pin bootstrap case valid when no pin transition is being compared', () => {
    const record = provenance(OLD_PIN);
    record.newPin = LATEST_PIN;
    expect(evaluate({ basePin: LATEST_PIN, record })).toEqual({ status: 'pass', problems: [] });
  });

  it('still rejects a damaged baseline under the exact transition predecessor', () => {
    const result = evaluateExportBaselineProvenance({
      baseAvailable: true,
      basePin: TRANSITION_PIN,
      headPin: LATEST_PIN,
      firstPin: OLD_PIN,
      baselinesChangedSinceFirstPin: false,
      provenance: provenance(),
      readBaseline: (platform, name) =>
        platform === 'linux' && name === BASELINE_FILES[0] ? Buffer.from('not-the-captured-bytes') : bytesFor(platform, name),
      isAncestor: () => true,
      pinAt: () => LATEST_PIN,
      changedPathsSince: () => [],
    });

    expect(result.status).toBe('fail');
    expect(result.problems.some((problem) => problem.message.includes('does not match the recorded digest'))).toBe(true);
  });
});
