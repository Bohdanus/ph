import { describe, expect, it } from 'vitest';

import {
  serializeStressLadderRecord,
  summarizeSeries,
  validateStressLadderRecord,
  type StressCaseRecord,
} from '../filter-stress-ladder-record';
import { groupByFingerprint, type FilterHardwareFingerprint } from '../filter-stress-receipt';

const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';

const laptop: FilterHardwareFingerprint = {
  renderer: M3,
  gpuVendor: 'Google Inc. (Apple)',
  driver: 'metal Unspecified Version',
  browserBuild: 'Chrome 158.0.8127.108',
  deviceMemory: 8,
  hardwareConcurrency: 12,
  os: 'macOS 26.2.0',
};
const gpuBox: FilterHardwareFingerprint = {
  ...laptop,
  renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)',
  gpuVendor: 'Google Inc. (NVIDIA)',
  driver: 'd3d11 D3D11',
  os: 'Windows 19.0.0',
  hardwareConcurrency: 32,
};

const square = (
  side: number,
  outcome: StressCaseRecord['outcome'],
  filter = 'blur.gaussian',
  radius = 10
): StressCaseRecord => ({
  filter,
  radius,
  label: `${side}`,
  shape: 'square',
  width: side,
  height: side,
  expect: null,
  outcome,
  wallMs: outcome === 'completed' ? 120 : null,
  peakRssMiB: 900,
  error: outcome === 'completed' ? null : 'boom',
  gpuKind: 'hardware',
  gpuRenderer: M3,
});
const strip = (
  long: number,
  required: 'complete' | 'refuse',
  outcome: StressCaseRecord['outcome']
): StressCaseRecord => ({
  filter: 'blur.gaussian',
  radius: 10,
  label: `wide-${long}`,
  shape: 'wide',
  width: long,
  height: 256,
  expect: required,
  outcome,
  wallMs: null,
  peakRssMiB: null,
  error: outcome === 'completed' ? null : 'over MAX_TEXTURE_SIZE',
  gpuKind: 'hardware',
  gpuRenderer: M3,
});

const CASES: StressCaseRecord[] = [
  square(2000, 'completed'),
  square(5000, 'completed'),
  square(5656, 'crashed'),
  square(5338, 'completed'),
  strip(16384, 'complete', 'completed'),
  strip(16385, 'refuse', 'refused'),
  strip(16385, 'refuse', 'completed'), // a missed expectation
  square(2000, 'refused', 'adjustment.invert', 0),
];

function receipt(
  fingerprint: FilterHardwareFingerprint = laptop,
  gpu = { maxTextureSize: 16384, angleBackend: 'metal', driver: 'Unspecified Version' }
) {
  return {
    schema: 'ph.filter-stress-ladder/1',
    ranAt: '2026-12-18T12:00:00.000Z',
    gitSha: '1'.repeat(40),
    dirty: false,
    fingerprint,
    gpu,
    complete: true,
    abortReason: null,
    cases: CASES.map((c) => ({ ...c, gpuRenderer: fingerprint.renderer })),
    // Written out by hand from CASES (series sorted by filter, then radius).
    series: [
      {
        filter: 'adjustment.invert',
        radius: 0,
        largestCompletedPixels: null,
        firstFailedPixels: null,
        firstRefusedPixels: 4_000_000,
        stripsMissed: 0,
      },
      {
        filter: 'blur.gaussian',
        radius: 10,
        largestCompletedPixels: 28_494_244,
        firstFailedPixels: 31_990_336,
        firstRefusedPixels: null,
        stripsMissed: 1,
      },
    ],
  };
}

const errorsOf = (value: unknown) => {
  const result = validateStressLadderRecord(value);
  return result.ok ? [] : result.errors;
};

describe('summarizeSeries', () => {
  it('matches the hand-written series', () => {
    expect(summarizeSeries(CASES)).toEqual(receipt().series);
  });
});

describe('validateStressLadderRecord', () => {
  it('accepts a consistent hardware record, frozen', () => {
    const result = validateStressLadderRecord(receipt());
    expect(result.ok).toBe(true);
    expect(result.ok && Object.isFrozen(result.record.cases[0])).toBe(true);
  });

  it('accepts the series keys in any order', () => {
    const r = receipt();
    r.series = r.series.map((s) => Object.fromEntries(Object.entries(s).reverse()) as (typeof r.series)[number]);
    expect(errorsOf(r)).toEqual([]);
  });

  it.each<[string, (r: ReturnType<typeof receipt>) => unknown, RegExp]>([
    [
      'a GPU block of another machine',
      (r) => ({ ...r, gpu: { ...r.gpu, angleBackend: 'd3d11', driver: 'D3D11' } }),
      /angleBackend: does not match/,
    ],
    [
      'a software renderer',
      (r) => ({ ...r, fingerprint: { ...r.fingerprint, renderer: 'Google SwiftShader' } }),
      /classifies as software/,
    ],
    ['a placeholder driver', (r) => ({ ...r, fingerprint: { ...r.fingerprint, driver: 'unknown' } }), /placeholder/],
    [
      'a fingerprint with an extra field',
      (r) => ({ ...r, fingerprint: { ...r.fingerprint, cpu: 'M3' } }),
      /unknown key cpu/,
    ],
    ['an absurd texture size', (r) => ({ ...r, gpu: { ...r.gpu, maxTextureSize: 0 } }), /maxTextureSize/],
    [
      'a backend the renderer does not name',
      (r) => ({ ...r, gpu: { ...r.gpu, angleBackend: 'vulkan' } }),
      /angleBackend/,
    ],
    [
      'a series that disagrees with the cases',
      (r) => ({ ...r, series: [r.series[1], r.series[0]] }),
      /series: does not match/,
    ],
    [
      'a series with an extra key',
      (r) => ({ ...r, series: [{ ...r.series[0], note: 1 }, r.series[1]] }),
      /series: does not match/,
    ],
    [
      'a series missing a key',
      (r) => ({ ...r, series: [{ ...r.series[0], stripsMissed: undefined }, r.series[1]] }),
      /not receipt data/,
    ],
    [
      'an unknown outcome',
      (r) => ({ ...r, cases: [{ ...r.cases[0], outcome: 'fine' }, ...r.cases.slice(1)] }),
      /outcome: unknown/,
    ],
    [
      'a completed case with an error',
      (r) => ({ ...r, cases: [{ ...r.cases[0], error: 'x' }, ...r.cases.slice(1)] }),
      /a completed case has none/,
    ],
    [
      'a square with an expectation',
      (r) => ({ ...r, cases: [{ ...r.cases[0], expect: 'complete' }, ...r.cases.slice(1)] }),
      /a square has none/,
    ],
    ['a negative time', (r) => ({ ...r, cases: [{ ...r.cases[0], wallMs: -1 }, ...r.cases.slice(1)] }), /wallMs/],
    [
      'a bad filter id',
      (r) => ({ ...r, cases: [{ ...r.cases[0], filter: 'Blur Gaussian' }, ...r.cases.slice(1)] }),
      /filter: expected/,
    ],
    ['no cases', (r) => ({ ...r, cases: [], series: [] }), /cases: expected a non-empty array/],
    ['an unknown top key', (r) => ({ ...r, extra: 1 }), /\$\.extra: unknown key/],
    ['a short sha', (r) => ({ ...r, gitSha: 'abc' }), /gitSha/],
    ['a wrong schema', (r) => ({ ...r, schema: 'ph.filter-stress-receipt/2' }), /schema/],
    [
      'a SwiftShader fallback mid-run in a complete record',
      (r) => ({
        ...r,
        cases: r.cases.map((c, i) => (i === 2 ? { ...c, gpuKind: 'software', gpuRenderer: 'Google SwiftShader' } : c)),
      }),
      /cases\[2\]\.gpuRenderer: ran on software/,
    ],
    [
      'a renderer change that is not the last case of an aborted run',
      (r) => ({
        ...r,
        complete: false,
        abortReason: 'renderer changed',
        cases: r.cases.map((c, i) =>
          i === 0 ? { ...c, gpuRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)' } : c
        ),
      }),
      /cases\[0\]\.gpuRenderer: ran on hardware/,
    ],
    ['a complete run with an abort reason', (r) => ({ ...r, abortReason: 'x' }), /a complete run was not aborted/],
    ['no completeness flag', (r) => (({ complete: _, ...rest }) => rest)(r), /\$\.complete: required/],
    [
      'a completed case that never read its renderer',
      (r) => ({ ...r, cases: r.cases.map((c, i) => (i === 0 ? { ...c, gpuKind: null, gpuRenderer: null } : c)) }),
      /a completed case read its renderer/,
    ],
  ])('refuses %s', (_, mutate, message) => {
    expect(errorsOf(mutate(receipt())).join('\n')).toMatch(message);
  });

  it('never throws on hostile input', () => {
    const getter = Object.defineProperty(receipt(), 'gitSha', { enumerable: true, get: () => '1'.repeat(40) });
    expect(errorsOf(getter)[0]).toMatch(/accessor/);
    expect(errorsOf(null)).toEqual(['$: not an object']);
    expect(
      errorsOf(
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error('x');
            },
          }
        )
      )[0]
    ).toMatch(/could not be read/);
    expect(errorsOf({ ...receipt(), cases: new Array(2001).fill(CASES[0]) })[0]).toMatch(/longer than 2000/);
  });

  it('serializes only a valid receipt', () => {
    expect(JSON.parse(serializeStressLadderRecord(receipt()))).toEqual(JSON.parse(JSON.stringify(receipt())));
    expect(() => serializeStressLadderRecord({ ...receipt(), dirty: 'no' })).toThrow(/dirty/);
  });
});

describe('aborted and partial records', () => {
  it('accepts a run aborted by a SwiftShader fallback in its last case, and a partial record', () => {
    const r = receipt();
    const last = r.cases.length - 1;
    const aborted = {
      ...r,
      complete: false,
      abortReason: 'the renderer changed to software (Google SwiftShader); run aborted',
      cases: r.cases.map((c, i) => (i === last ? { ...c, gpuKind: 'software', gpuRenderer: 'Google SwiftShader' } : c)),
    };
    expect(validateStressLadderRecord(aborted).ok).toBe(true);
    expect(validateStressLadderRecord({ ...r, complete: false }).ok).toBe(true);
    // A fallback that is not explained by an abort reason is refused.
    expect(validateStressLadderRecord({ ...aborted, abortReason: null }).ok).toBe(false);
    // A case whose context died before the renderer was read has null for both.
    const crashed = { ...r, cases: r.cases.map((c, i) => (i === 2 ? { ...c, gpuKind: null, gpuRenderer: null } : c)) };
    expect(validateStressLadderRecord(crashed).ok).toBe(true);
  });
});

describe('groupByFingerprint over ladder records', () => {
  const valid = (
    fingerprint: FilterHardwareFingerprint,
    gpu: { maxTextureSize: number; angleBackend: string; driver: string }
  ) => {
    const result = validateStressLadderRecord(receipt(fingerprint, gpu));
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.record;
  };
  const a = () => valid(laptop, { maxTextureSize: 16384, angleBackend: 'metal', driver: 'Unspecified Version' });
  const b = () => valid(gpuBox, { maxTextureSize: 16384, angleBackend: 'd3d11', driver: 'D3D11' });

  it('keeps two machines apart and refuses to put them in one group', () => {
    const grouped = groupByFingerprint([a(), b(), a()]);
    expect(grouped.ok && [...grouped.groups.values()].map((list) => list.length)).toEqual([2, 1]);
    expect(groupByFingerprint([a(), b()], { single: true })).toEqual({
      ok: false,
      reason: 'the documents come from 2 different machines; their numbers do not mix',
    });
    expect(groupByFingerprint([a(), a()], { single: true }).ok).toBe(true);
  });
});
