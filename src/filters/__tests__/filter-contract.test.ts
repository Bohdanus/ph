import { describe, expect, it } from 'vitest';

import {
  applyFilterStackV2,
  applyFilterStackV2Cpu,
  applyFilterStackV2InPlace,
  clampFilterParam,
  FilterContractError,
  filterStackForApply,
  isIdentityFilterStack,
  normalizeFilterStackV2,
  readStoredFilterStack,
  replaceByCoverage,
  resolveFilterEdgeMode,
  runFilterCpu,
  type FilterStackV2,
} from '../filter-contract.ts';
import { applyFilterStackCpu, normalizeFilterStack, type FilterStack } from '../filter-stack.ts';
import { boxBlur } from '../box-blur.ts';
import { gaussianBlurRgba8 } from '../gaussian.ts';
import { highPass, unsharpMask } from '../unsharp-mask.ts';
import { getFilterDefinition } from '../filter-registry.ts';

/** PEWORK-241 (FLT-03): filter contract v2, its two readers and the selection's coverage step. */

const invertV1: FilterStack = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] };

const stackV2 = (filters: FilterStackV2['filters']): FilterStackV2 => ({ version: 2, edge: 'clamp', filters });
const invert = (id = 'a') => ({ id, type: 'adjustment.invert', algo: 1, enabled: true, params: {} }) as const;
const box = (radius: number, id = 'b') =>
  ({ id, type: 'blur.box', algo: 1, enabled: true, params: { radius } }) as const;

const refusal = (input: unknown): FilterContractError => {
  try {
    readStoredFilterStack(input);
  } catch (error) {
    if (error instanceof FilterContractError) return error;
    throw error;
  }
  throw new Error('the strict reader accepted it');
};

describe('readStoredFilterStack (strict: history and replay)', () => {
  it('reads a version 1 Invert stack as the version 1 reader did, as a fresh object', () => {
    const read = readStoredFilterStack(invertV1);
    expect(read).toEqual(normalizeFilterStack(invertV1));
    expect(read).not.toBe(invertV1);
    // Version 1 read a missing `enabled` as true; so does the strict reader.
    expect(readStoredFilterStack({ version: 1, filters: [{ id: 'a', type: 'adjustment.invert' }] })).toEqual(invertV1);
  });

  it('reads a version 2 stack exactly as stored', () => {
    const stored = stackV2([invert(), box(3), { ...box(100, 'c'), enabled: false }]);
    expect(readStoredFilterStack(stored)).toEqual(stored);
  });

  it.each([
    ['a stack that is not an object', null, 'malformed-stack', undefined],
    ['an unknown version', { version: 3, filters: [] }, 'unknown-version', undefined],
    ['a version given as a string', { version: '2', edge: 'clamp', filters: [] }, 'unknown-version', undefined],
    [
      'a version 1 entry of a filter version 1 never had',
      { version: 1, filters: [{ id: 'x', type: 'blur.gaussian', enabled: true }] },
      'unknown-type',
      0,
    ],
    [
      'a version 1 duplicate id',
      { version: 1, filters: [invertV1.filters[0], invertV1.filters[0]] },
      'duplicate-id',
      1,
    ],
    [
      'more than 16 filters',
      {
        version: 1,
        filters: Array.from({ length: 17 }, (_, i) => ({ id: `f${i}`, type: 'adjustment.invert', enabled: true })),
      },
      'too-many-filters',
      undefined,
    ],
    ['an unknown edge mode', { version: 2, edge: 'grow', filters: [] }, 'unknown-edge', undefined],
    ['no edge mode', { version: 2, filters: [] }, 'unknown-edge', undefined],
    ['an unregistered type', stackV2([invert(), { ...invert('m'), type: 'blur.motion' } as never]), 'unknown-type', 1],
    ['an unknown algo', stackV2([invert(), { ...box(2), algo: 9 }]), 'unknown-algo', 1],
    ['an algo given as a string', stackV2([{ ...invert(), algo: '1' } as never]), 'unknown-algo', 0],
    [
      'no algo',
      stackV2([{ id: 'a', type: 'adjustment.invert', enabled: true, params: {} } as never]),
      'unknown-algo',
      0,
    ],
    [
      'no enabled flag',
      stackV2([{ id: 'a', type: 'adjustment.invert', algo: 1, params: {} } as never]),
      'malformed-entry',
      0,
    ],
    ['an entry without an id', stackV2([{ ...invert(), id: '' }]), 'malformed-entry', 0],
    ['a parameter below its range', stackV2([box(0)]), 'bad-param', 0],
    ['a parameter above its range', stackV2([box(101)]), 'bad-param', 0],
    ['a parameter off its integer step', stackV2([box(2.5)]), 'bad-param', 0],
    ['a missing parameter', stackV2([{ ...box(2), params: {} }]), 'bad-param', 0],
    ['a parameter given as a string', stackV2([{ ...box(2), params: { radius: '2' } } as never]), 'bad-param', 0],
    ['an unknown parameter', stackV2([{ ...invert(), params: { amount: 1 } } as never]), 'bad-param', 0],
    ['parameters that are not an object', stackV2([{ ...invert(), params: null } as never]), 'bad-param', 0],
  ])('refuses %s, naming the entry', (_label, input, code, entryIndex) => {
    const error = refusal(input);
    expect(error.code).toBe(code);
    expect(error.entryIndex).toBe(entryIndex);
    if (entryIndex !== undefined) expect(error.message).toMatch(new RegExp(`^Filter entry ${entryIndex}`));
  });

  it('names the entry by its id, and says what is known', () => {
    const error = refusal(stackV2([invert(), { ...box(2), algo: 9 }]));
    expect(error).toMatchObject({ entryIndex: 1, entryId: 'b' });
    expect(error.message).toBe('Filter entry 1 ("b"): "blur.box" has no algo 9 (known: 1).');
  });

  it('refuses a disabled entry it cannot read too: strict reading drops nothing', () => {
    expect(refusal(stackV2([{ ...box(2), algo: 9, enabled: false }])).code).toBe('unknown-algo');
  });

  it('round-trips version 2 args through structuredClone and JSON unchanged', () => {
    const args = { toolName: 'filter', stack: stackV2([invert(), box(7), { ...box(1, 'c'), enabled: false }]) };
    const cloned = structuredClone(args);
    const parsed = JSON.parse(JSON.stringify(args)) as typeof args;
    expect(cloned).toEqual(args);
    expect(parsed).toEqual(args);
    expect(readStoredFilterStack(cloned.stack)).toEqual(args.stack);
    expect(readStoredFilterStack(parsed.stack)).toEqual(args.stack);
  });
});

describe('normalizeFilterStackV2 (lenient: what a panel holds)', () => {
  it('upgrades version 1 to version 2 with the current algo and default parameters', () => {
    expect(normalizeFilterStackV2(invertV1)).toEqual(stackV2([invert()]));
  });

  it('clamps, snaps and fills parameters, takes the current algo, and drops what it cannot use', () => {
    const read = normalizeFilterStackV2({
      version: 2,
      edge: 'grow',
      filters: [
        { id: 'a', type: 'blur.box', algo: 7, enabled: true, params: { radius: 500, extra: 1 } },
        { id: 'b', type: 'blur.box', algo: 1, params: { radius: -3 } },
        { id: 'c', type: 'blur.box', algo: 1, enabled: false, params: { radius: 2.6 } },
        { id: 'd', type: 'blur.box', algo: 1, enabled: true, params: { radius: 'x' } },
        { id: 'e', type: 'blur.box', algo: 1, enabled: true },
        { id: 'f', type: 'blur.motion', algo: 1, enabled: true, params: {} },
        { id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} },
        'junk',
      ],
    });
    expect(read).toEqual(
      stackV2([box(100, 'a'), box(1, 'b'), { ...box(3, 'c'), enabled: false }, box(1, 'd'), box(1, 'e')])
    );
    expect(normalizeFilterStackV2(undefined)).toEqual(stackV2([]));
    expect(normalizeFilterStackV2({ version: 9, filters: [invert()] })).toEqual(stackV2([]));
  });

  it('snaps to the step without leaving the range', () => {
    const schema = {
      key: 'k',
      label: 'K',
      type: 'integer',
      min: 0,
      max: 10,
      step: 4,
      default: 4,
      unit: 'none',
    } as const;
    expect(clampFilterParam(10, schema)).toBe(8);
    expect(clampFilterParam(5, schema)).toBe(4);
    expect(clampFilterParam(-1, schema)).toBe(0);
    expect(clampFilterParam(Number.NaN, schema)).toBe(4);
  });
});

describe('edge mode', () => {
  it('is resolved from the layer at Apply and stored, clamp for the Background and, until researched, for others', () => {
    expect(resolveFilterEdgeMode({ isBedrock: true })).toBe('clamp');
    expect(resolveFilterEdgeMode({ isBedrock: false })).toBe('clamp');
    expect(filterStackForApply(invertV1, { isBedrock: true })).toEqual(stackV2([invert()]));
  });

  it('is replayed as stored: the strict reader takes no layer, so it cannot re-derive it', () => {
    expect(readStoredFilterStack.length).toBe(1);
    expect((readStoredFilterStack(stackV2([box(2)])) as FilterStackV2).edge).toBe('clamp');
  });
});

describe('replaceByCoverage (the selection, applied once)', () => {
  const px = (...values: number[]) => new Uint8ClampedArray(values);

  it('matches the card’s fixtures, checked by hand', () => {
    // A = 0*127 + 255*128 = 32640; alpha floor(32767/255) = 128; red floor((255*255*128 + 16320)/32640) = 255.
    expect([...replaceByCoverage(px(0, 255, 0, 0), px(255, 0, 0, 255), new Uint8Array([128]))]).toEqual([
      255, 0, 0, 128,
    ]);
    // A = 255*127 = 32385; alpha floor(32512/255) = 127; red floor((255*255*127 + 16192)/32385) = 255.
    expect([...replaceByCoverage(px(255, 0, 0, 255), px(0, 255, 0, 0), new Uint8Array([128]))]).toEqual([
      255, 0, 0, 127,
    ]);
  });

  it('keeps the original bytes at 0 and the filtered bytes at 255, hidden colour included', () => {
    const original = px(1, 2, 3, 0, 10, 100, 200, 255);
    const filtered = px(7, 8, 9, 0, 245, 155, 55, 255);
    expect([...replaceByCoverage(original, filtered, new Uint8Array([0, 0]))]).toEqual([...original]);
    expect([...replaceByCoverage(original, filtered, new Uint8Array([255, 255]))]).toEqual([...filtered]);
  });

  it('mixes by coverage in premultiplied space, rounding to nearest', () => {
    // A = 255*255; red floor((10*255*127 + 245*255*128 + 32512) / 65025) = 128, and so on.
    expect([...replaceByCoverage(px(10, 100, 200, 255), px(245, 155, 55, 255), new Uint8Array([128]))]).toEqual([
      128, 128, 127, 255,
    ]);
    // Half-transparent original: w0 = 128*127 = 16256, w1 = 255*128 = 32640, A = 48896, so alpha
    // floor(49023/255) = 192 (191.75 rounded up) and red floor((10*16256 + 245*32640 + 24448)/48896) = 167.
    expect([...replaceByCoverage(px(10, 100, 200, 128), px(245, 155, 55, 255), new Uint8Array([128]))]).toEqual([
      167, 137, 103, 192,
    ]);
    // Both transparent: A = 0, so the original colour is kept and alpha stays 0.
    expect([...replaceByCoverage(px(1, 2, 3, 0), px(7, 8, 9, 0), new Uint8Array([128]))]).toEqual([1, 2, 3, 0]);
  });

  it('refuses mismatched sizes', () => {
    expect(() => replaceByCoverage(px(0, 0, 0, 0), px(0, 0, 0, 0), new Uint8Array(2))).toThrow(RangeError);
  });
});

describe('applyFilterStackV2Cpu', () => {
  const opaque = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0, 30, 60, 90, 128]);

  it('Invert without a selection gives the version 1 bytes, transparent pixels included', () => {
    const v1 = opaque.slice();
    applyFilterStackCpu(v1, invertV1, null);
    expect([...applyFilterStackV2Cpu(opaque, 3, 1, stackV2([invert()]), null)]).toEqual([...v1]);
    expect([...opaque]).toEqual([10, 100, 200, 255, 0, 255, 128, 0, 30, 60, 90, 128]);
  });

  it('applies the selection at coverage 0, 128 and 255', () => {
    const original = new Uint8ClampedArray([0, 255, 0, 0, 10, 100, 200, 255, 0, 255, 0, 0]);
    const result = applyFilterStackV2Cpu(original, 3, 1, stackV2([invert()]), new Uint8Array([0, 128, 255]));
    expect([...result]).toEqual([0, 255, 0, 0, 128, 128, 127, 255, 255, 0, 255, 0]);
  });

  it('applies coverage once to the whole stack, not once per filter', () => {
    // Invert twice is the identity; with coverage applied once the half-selected result is the
    // original exactly. Version 1 moves each filter by the coverage, so its result is not.
    const twice = stackV2([invert('a'), invert('b')]);
    const half = new Uint8Array([128]);
    const pixel = new Uint8ClampedArray([10, 100, 200, 255]);
    expect([...applyFilterStackV2Cpu(pixel, 1, 1, twice, half)]).toEqual([10, 100, 200, 255]);
    const v1 = pixel.slice();
    applyFilterStackCpu(
      v1,
      {
        version: 1,
        filters: [
          { id: 'a', type: 'adjustment.invert', enabled: true },
          { id: 'b', type: 'adjustment.invert', enabled: true },
        ],
      },
      half
    );
    expect([...v1]).not.toEqual([10, 100, 200, 255]);
  });

  it('filters the whole layer first, so a selected pixel reads its unselected neighbours', () => {
    const raster = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255]);
    const whole = boxBlur({ width: 3, height: 1, data: raster }, 1).data;
    const result = applyFilterStackV2Cpu(raster, 3, 1, stackV2([box(1)]), new Uint8Array([0, 255, 0]));
    expect([...result.slice(4, 8)]).toEqual([...whole.slice(4, 8)]);
    expect([...result.slice(4, 8)]).not.toEqual([0, 0, 255, 255]);
    expect([...result.slice(0, 4)]).toEqual([255, 0, 0, 255]);
    expect([...result.slice(8, 12)]).toEqual([0, 255, 0, 255]);
  });

  it('averages premultiplied colour: a transparent neighbour’s colour does not bleed in', () => {
    const raster = new Uint8ClampedArray([0, 255, 0, 0, 255, 0, 0, 255, 0, 255, 0, 0]);
    // Window of 9 (the one row is clamped above and below): SA = 765, so alpha floor(769/9) = 85
    // and red floor((3*255*255 + 382)/765) = 255. Straight averaging would give green 170.
    expect([...applyFilterStackV2Cpu(raster, 3, 1, stackV2([box(1)]), null).slice(4, 8)]).toEqual([255, 0, 0, 85]);
  });

  it('skips disabled filters and never mutates its input', () => {
    const raster = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255]);
    const copy = raster.slice();
    const hidden = applyFilterStackV2Cpu(raster, 3, 1, stackV2([{ ...box(1), enabled: false }]), null);
    expect([...hidden]).toEqual([...copy]);
    expect(hidden).not.toBe(raster);
    applyFilterStackV2Cpu(raster, 3, 1, stackV2([box(1), invert()]), new Uint8Array([0, 128, 255]));
    expect([...raster]).toEqual([...copy]);
  });
});

describe('decimal parameters (PEWORK-245: Gaussian Blur’s radius)', () => {
  const gaussian = (radius: unknown, id = 'g') =>
    ({ id, type: 'blur.gaussian', algo: 1, enabled: true, params: { radius } }) as never;
  const radiusSchema = getFilterDefinition('blur.gaussian').params[0]!;

  it('accepts every tenth from 0.1 to 64, each as the double nearest it', () => {
    for (let tenths = 1; tenths <= 640; tenths++) {
      expect(() => readStoredFilterStack(stackV2([gaussian(tenths / 10)])), `${tenths / 10}`).not.toThrow();
    }
  });

  it.each([
    ['below the range', 0],
    ['above the range', 64.1],
    ['off the step', 2.35],
    ['a near-miss of a tenth', 0.1 + 0.2],
    ['a string', '2.3'],
    ['not finite', Number.POSITIVE_INFINITY],
  ])('refuses a radius %s', (_label, radius) => {
    expect(refusal(stackV2([gaussian(radius)])).code).toBe('bad-param');
  });

  it('names the type and the grid in the refusal', () => {
    expect(refusal(stackV2([gaussian(2.35)])).message).toBe(
      'Filter entry 0 ("g"): "radius" is 2.35; it must be a number with at most 1 decimal from 0.1 to 64 in steps of 0.1.'
    );
  });

  it('clamps and snaps to the double the strict reader accepts', () => {
    expect(clampFilterParam(0.1 + 0.2, radiusSchema)).toBe(0.3);
    expect(clampFilterParam(2.34, radiusSchema)).toBe(2.3);
    expect(clampFilterParam(2.36, radiusSchema)).toBe(2.4);
    expect(clampFilterParam(0, radiusSchema)).toBe(0.1);
    expect(clampFilterParam(1000, radiusSchema)).toBe(64);
    expect(clampFilterParam('x', radiusSchema)).toBe(1);
    for (let tenths = 0; tenths <= 700; tenths += 7) {
      const value = clampFilterParam(tenths / 10 + 0.04, radiusSchema);
      expect(() => readStoredFilterStack(stackV2([gaussian(value)])), `${value}`).not.toThrow();
    }
  });
});

describe('identity stacks and the run hook', () => {
  const gaussian = (radius: number, enabled = true) =>
    ({ id: `g${radius}`, type: 'blur.gaussian', algo: 1, enabled, params: { radius } }) as const;

  it('calls a stack the identity only when every enabled filter is', () => {
    expect(isIdentityFilterStack(stackV2([]))).toBe(true);
    expect(isIdentityFilterStack(stackV2([gaussian(0.1), gaussian(0.2)]))).toBe(true);
    expect(isIdentityFilterStack(stackV2([gaussian(0.1), gaussian(5, false)]))).toBe(true);
    expect(isIdentityFilterStack(stackV2([gaussian(0.3)]))).toBe(false);
    expect(isIdentityFilterStack(stackV2([invert()]))).toBe(false);
    expect(isIdentityFilterStack(stackV2([box(1)]))).toBe(false);
  });

  it('runs Gaussian Blur algo 1 as gaussian.ts does, then the selection once', () => {
    const raster = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 10, 20, 30, 0]);
    const whole = gaussianBlurRgba8(raster, 2, 2, 1.5);
    expect(applyFilterStackV2Cpu(raster, 2, 2, stackV2([gaussian(1.5)]), null)).toEqual(whole);
    const masked = applyFilterStackV2Cpu(raster, 2, 2, stackV2([gaussian(1.5)]), new Uint8Array([255, 0, 0, 255]));
    expect([...masked.slice(0, 4)]).toEqual([...whole.slice(0, 4)]);
    expect([...masked.slice(4, 12)]).toEqual([...raster.slice(4, 12)]);
  });

  it('runs every enabled filter through the given run, in order, with the stored edge', () => {
    const seen: string[] = [];
    const out = applyFilterStackV2(
      new Uint8ClampedArray([1, 2, 3, 4]),
      1,
      1,
      stackV2([invert(), gaussian(2, false), gaussian(3)]),
      null,
      (algorithm, raster, params, edge) => {
        seen.push(`${JSON.stringify(params)} ${edge}`);
        return algorithm.cpu(raster, params, edge);
      }
    );
    expect(seen).toEqual(['{} clamp', '{"radius":3} clamp']);
    expect([...out]).toEqual([254, 253, 252, 4]);
  });
});

describe('integer parameters and the sharpening filters (PEWORK-246)', () => {
  const unsharp = (params: Record<string, unknown>, id = 'u') =>
    ({ id, type: 'sharpen.unsharp-mask', algo: 1, enabled: true, params }) as never;
  const highPassEntry = (radius: unknown, id = 'h') =>
    ({ id, type: 'other.high-pass', algo: 1, enabled: true, params: { radius } }) as never;
  const good = { amount: 100, radius: 1, threshold: 0 };
  const unsharpSchemas = getFilterDefinition('sharpen.unsharp-mask').params;
  const amountSchema = unsharpSchemas[0]!;
  const thresholdSchema = unsharpSchemas[2]!;

  it('reads both ends of every Unsharp Mask range, and High Pass’s radius', () => {
    for (const params of [
      { amount: 1, radius: 0.1, threshold: 0 },
      { amount: 500, radius: 64, threshold: 255 },
      { amount: 250, radius: 2.5, threshold: 17 },
    ]) {
      expect(readStoredFilterStack(stackV2([unsharp(params)]))).toEqual(stackV2([unsharp(params)]));
    }
    expect(() => readStoredFilterStack(stackV2([highPassEntry(0.1)]))).not.toThrow();
    expect(() => readStoredFilterStack(stackV2([highPassEntry(64)]))).not.toThrow();
  });

  it.each([
    ['an Amount of 0', { ...good, amount: 0 }],
    ['an Amount of 501', { ...good, amount: 501 }],
    ['a fractional Amount', { ...good, amount: 100.5 }],
    ['a string Amount', { ...good, amount: '100' }],
    ['a Threshold of -1', { ...good, threshold: -1 }],
    ['a Threshold of 256', { ...good, threshold: 256 }],
    ['a fractional Threshold', { ...good, threshold: 0.5 }],
    ['a Radius of 0.05', { ...good, radius: 0.05 }],
    ['a Radius of 64.1', { ...good, radius: 64.1 }],
    ['a Radius off the tenth', { ...good, radius: 2.35 }],
    ['a missing Threshold', { amount: 100, radius: 1 }],
    ['a missing Amount', { radius: 1, threshold: 0 }],
    ['an extra parameter', { ...good, gamma: 1 }],
  ])('refuses %s as a bad parameter', (_label, params) => {
    expect(refusal(stackV2([unsharp(params)])).code).toBe('bad-param');
  });

  it('refuses a High Pass with an Amount it does not have, and a radius outside its range', () => {
    const withAmount = { id: 'h', type: 'other.high-pass', algo: 1, enabled: true, params: { amount: 100, radius: 1 } };
    expect(refusal(stackV2([withAmount as never])).code).toBe('bad-param');
    expect(refusal(stackV2([highPassEntry(0)])).code).toBe('bad-param');
    expect(refusal(stackV2([highPassEntry(65)])).code).toBe('bad-param');
  });

  it('names an integer parameter and its range in the refusal', () => {
    expect(refusal(stackV2([unsharp({ ...good, amount: 501 })])).message).toBe(
      'Filter entry 0 ("u"): "amount" is 501; it must be an integer from 1 to 500 in steps of 1.'
    );
  });

  it('clamps and snaps a value to a whole number inside the range', () => {
    expect(clampFilterParam(12.7, amountSchema)).toBe(13);
    expect(clampFilterParam(600, amountSchema)).toBe(500);
    expect(clampFilterParam(-3, amountSchema)).toBe(1);
    expect(clampFilterParam('x', amountSchema)).toBe(100);
    expect(clampFilterParam(300, thresholdSchema)).toBe(255);
    expect(clampFilterParam(-3, thresholdSchema)).toBe(0);
    expect(clampFilterParam(4.4, thresholdSchema)).toBe(4);
    expect(clampFilterParam(undefined, thresholdSchema)).toBe(0);
  });

  it('calls Unsharp Mask the identity only where its Gaussian is, and High Pass never', () => {
    expect(isIdentityFilterStack(stackV2([unsharp({ amount: 500, radius: 0.1, threshold: 0 })]))).toBe(true);
    expect(isIdentityFilterStack(stackV2([unsharp({ amount: 1, radius: 0.2, threshold: 255 })]))).toBe(true);
    expect(isIdentityFilterStack(stackV2([unsharp({ ...good, radius: 0.3 })]))).toBe(false);
    expect(isIdentityFilterStack(stackV2([unsharp({ ...good, threshold: 255 })]))).toBe(false);
    expect(isIdentityFilterStack(stackV2([highPassEntry(0.1)]))).toBe(false);
    expect(isIdentityFilterStack(stackV2([highPassEntry(0.2)]))).toBe(false);
    expect(
      isIdentityFilterStack(stackV2([unsharp({ amount: 500, radius: 0.1, threshold: 0 }), highPassEntry(1)]))
    ).toBe(false);
  });

  it('runs both algo 1 as unsharp-mask.ts does, then the selection once', () => {
    const raster = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 10, 20, 30, 0]);
    const image = { width: 2, height: 2, data: raster };
    const covered = new Uint8Array([255, 0, 0, 255]);
    const cases = [
      [unsharp({ amount: 300, radius: 1.5, threshold: 10 }), unsharpMask(image, 300, 1.5, 10).data],
      [highPassEntry(1.5), highPass(image, 1.5).data],
    ] as const;
    for (const [entry, whole] of cases) {
      expect(applyFilterStackV2Cpu(raster, 2, 2, stackV2([entry]), null)).toEqual(whole);
      const masked = applyFilterStackV2Cpu(raster, 2, 2, stackV2([entry]), covered);
      expect([...masked.slice(0, 4)]).toEqual([...whole.slice(0, 4)]);
      expect([...masked.slice(4, 12)]).toEqual([...raster.slice(4, 12)]);
      expect([...masked.slice(12, 16)]).toEqual([...whole.slice(12, 16)]);
    }
  });
});

describe('applyFilterStackV2InPlace (PEWORK-2069: the processor blends into its own readback)', () => {
  /** Seeded bytes, with the ends and the middle of the range as often as everything else together. */
  const seeded = (length: number, seed: number) => {
    let state = seed;
    const edges = [0, 1, 127, 254, 255];
    return Uint8ClampedArray.from({ length }, () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      const pick = (state >>> 16) % 10;
      return pick < edges.length ? edges[pick]! : (state >>> 8) & 0xff;
    });
  };
  const coverage = (pixels: number, seed: number) => new Uint8Array(seeded(pixels, seed));

  it.each([
    [1, 7],
    [9, 1],
    [8, 8],
    [96, 64],
  ])('writes the bytes of applyFilterStackV2 at %i x %i, and leaves the mask alone', (width, height) => {
    const original = seeded(width * height * 4, width + 3);
    const mask = coverage(width * height, height + 5);
    const before = mask.slice();
    const stack = stackV2([box(1), invert()]);
    const expected = applyFilterStackV2Cpu(original.slice(), width, height, stack, mask);

    const pixels = original.slice();
    applyFilterStackV2InPlace(pixels, width, height, stack, mask, runFilterCpu);

    expect(pixels).toEqual(expected);
    expect(mask).toEqual(before);
  });

  it('writes the whole result without a selection, and nothing when no filter runs', () => {
    const original = seeded(16, 11);
    const pixels = original.slice();

    applyFilterStackV2InPlace(pixels, 4, 1, stackV2([{ ...invert(), enabled: false }]), coverage(4, 2), runFilterCpu);
    expect(pixels).toEqual(original);

    applyFilterStackV2InPlace(pixels, 4, 1, stackV2([invert()]), null, runFilterCpu);
    expect(pixels).toEqual(applyFilterStackV2Cpu(original, 4, 1, stackV2([invert()]), null));
  });

  it('does not blend in place over a result that shares its memory', () => {
    // The pixels are bytes 4..11 and the result bytes 0..7: blending pixel by pixel would read what it just wrote.
    const memory = Uint8ClampedArray.of(20, 40, 60, 150, 90, 120, 190, 255, 7, 8, 9, 10);
    const pixels = memory.subarray(4, 12);
    const overlapping = memory.subarray(0, 8);
    const expected = overlapping.slice();

    applyFilterStackV2InPlace(pixels, 2, 1, stackV2([invert()]), new Uint8Array([255, 255]), () => overlapping);

    expect(Array.from(pixels)).toEqual(Array.from(expected));
  });

  it('refuses a mask of another size before writing anything', () => {
    const original = seeded(16, 13);
    const pixels = original.slice();

    expect(() => applyFilterStackV2InPlace(pixels, 4, 1, stackV2([invert()]), coverage(3, 2), runFilterCpu)).toThrow(
      RangeError
    );
    expect(pixels).toEqual(original);
  });
});
