// REVIEW (PEWORK-1029): proposed test, NEW FILE (runs under vitest.e2e.config.ts, like its siblings).
// Paste location: e2e/bench/__tests__/filter-stress-ladder.bounds.review.unit.test.ts
// Kills these mutants (all SURVIVED the 163 existing stress tests at HEAD):
//   L05 `rssCeilingMiB > total` -> `>=`        (a ceiling equal to the machine memory is accepted)
//   L07 `radii.length > MAX_STRESS_RADII` -> `>=`
//   L09 `rssCeilingMiB < MIN_RSS_CEILING_MIB` -> `< MIN - 1` (511 must be refused)
//   R08 ladder record `maxTextureSize` upper bound 65_536 -> 65_537
import { describe, expect, it } from 'vitest';

import { MAX_STRESS_RADII, MIN_RSS_CEILING_MIB, readStressEnv } from '../filter-stress-ladder';
import { validateStressLadderRecord } from '../filter-stress-ladder-record';

const MEM = 16_384;

describe('readStressEnv: inclusive bounds', () => {
  it('accepts a ceiling equal to the machine memory and refuses one MiB more', () => {
    expect(readStressEnv({ PH_STRESS_RSS_CEILING_MIB: String(MEM) }, MEM)).toMatchObject({
      ok: true,
      value: { rssCeilingMiB: MEM },
    });
    expect(readStressEnv({ PH_STRESS_RSS_CEILING_MIB: String(MEM + 1) }, MEM).ok).toBe(false);
  });

  it('accepts a ceiling of exactly 512 MiB and refuses 511', () => {
    expect(MIN_RSS_CEILING_MIB).toBe(512);
    expect(readStressEnv({ PH_STRESS_RSS_CEILING_MIB: '512' }, MEM)).toMatchObject({
      ok: true,
      value: { rssCeilingMiB: 512 },
    });
    expect(readStressEnv({ PH_STRESS_RSS_CEILING_MIB: '511' }, MEM).ok).toBe(false);
  });

  it('accepts exactly MAX_STRESS_RADII radii and refuses one more', () => {
    expect(MAX_STRESS_RADII).toBe(16);
    const list = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join(',');
    const at = readStressEnv({ PH_STRESS_RADII: list(16) }, MEM);
    expect(at.ok && at.value.radii.length).toBe(16);
    expect(readStressEnv({ PH_STRESS_RADII: list(17) }, MEM).ok).toBe(false);
  });
});

describe('validateStressLadderRecord: the texture size bound is inclusive', () => {
  const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';
  const record = (maxTextureSize: number) => ({
    schema: 'ph.filter-stress-ladder/1',
    ranAt: '2026-12-18T12:00:00.000Z',
    gitSha: '1'.repeat(40),
    dirty: false,
    fingerprint: {
      renderer: M3,
      gpuVendor: 'Google Inc. (Apple)',
      driver: 'metal Unspecified Version',
      browserBuild: 'Chrome 158.0.8127.108',
      deviceMemory: 8,
      hardwareConcurrency: 12,
      os: 'macOS 26.2.0',
    },
    gpu: { maxTextureSize, angleBackend: 'metal', driver: 'Unspecified Version' },
    complete: true,
    abortReason: null,
    cases: [],
    series: [],
  });
  const texErrors = (n: number) => {
    const result = validateStressLadderRecord(record(n));
    return result.ok ? [] : result.errors.filter((e) => /maxTextureSize/.test(e));
  };
  it('refuses 65537 and 0, and does not name maxTextureSize for 65536', () => {
    expect(texErrors(65_536)).toEqual([]);
    expect(texErrors(65_537).length).toBeGreaterThan(0);
    expect(texErrors(0).length).toBeGreaterThan(0);
  });
});
