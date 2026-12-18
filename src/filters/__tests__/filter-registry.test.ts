import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  FILTER_MENU,
  FILTER_REGISTRY,
  getFilterDefinition,
  isRegisteredFilterType,
  registeredFilterTypes,
} from '../filter-registry.ts';
import {
  applyFilterStackV2Cpu,
  FilterContractError,
  isIdentityFilterStack,
  readStoredFilterStack,
} from '../filter-contract.ts';
import { reduceColorFringingInt } from '../defringe-int.ts';
import { blobRimScene, strokeScene } from '../../util/__tests__/defringe-quality-fixtures.ts';
import { FILTER_CATALOG } from '../filter-gallery-catalog.ts';
import { FILTER_STACK_V1_TYPES } from '../filter-stack.ts';
import { gaussianBlurRgba8, gaussianWeights } from '../gaussian.ts';
import { INVERT_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';
import { invertPixels } from '../../tools/invert.ts';
import {
  DUST_AND_SCRATCHES_MAX_RADIUS,
  MEDIAN_MAX_RADIUS,
  SURFACE_BLUR_MAX_RADIUS,
  dustAndScratches,
  medianFilter,
  studioFilterApron,
  surfaceBlur,
} from '../../util/studio-filters.ts';
import { runSliced } from '../sliced-runner.ts';

/**
 * PEWORK-241 (FLT-03), PEWORK-245 (FLT-06) and PEWORK-246 (FLT-07): what every registry entry
 * promises, checked over the whole registry, and the algo 1 of Gaussian Blur, Unsharp Mask and High
 * Pass pinned.
 */

const defaults = (type: keyof typeof FILTER_REGISTRY) =>
  Object.fromEntries(getFilterDefinition(type).params.map((schema) => [schema.key, schema.default]));

describe('filter registry', () => {
  it('registers Invert, Box Blur, Gaussian Blur, Unsharp Mask, High Pass, Reduce Color Fringing, Median, Surface Blur and Dust & Scratches, under their stored ids', () => {
    expect(registeredFilterTypes()).toEqual([
      'adjustment.invert',
      'blur.box',
      'blur.gaussian',
      'sharpen.unsharp-mask',
      'other.high-pass',
      'other.fringe-reduction',
      'noise.median',
      'blur.surface',
      'noise.dust-and-scratches',
    ]);
    expect(isRegisteredFilterType('adjustment.invert')).toBe(true);
    expect(isRegisteredFilterType('noise.median')).toBe(true);
    expect(isRegisteredFilterType('blur.surface')).toBe(true);
    expect(isRegisteredFilterType('noise.dust-and-scratches')).toBe(true);
    expect(isRegisteredFilterType('blur.gaussian')).toBe(true);
    expect(isRegisteredFilterType('sharpen.unsharp-mask')).toBe(true);
    expect(isRegisteredFilterType('other.high-pass')).toBe(true);
    expect(isRegisteredFilterType('other.fringe-reduction')).toBe(true);
    // The stored id is never the label, and "Defringe" is not a name this app uses (ADR 0011 D9).
    expect(isRegisteredFilterType('other.defringe')).toBe(false);
    expect(isRegisteredFilterType('toString')).toBe(false);
    expect(isRegisteredFilterType('blur.motion')).toBe(false);
  });

  it('offers only registered filters in the menu, each under Filter, in Photoshop’s order of categories', () => {
    expect(FILTER_MENU).toEqual([
      'blur.gaussian',
      'blur.surface',
      'noise.median',
      'noise.dust-and-scratches',
      'sharpen.unsharp-mask',
      'other.high-pass',
      'other.fringe-reduction',
    ]);
    for (const type of FILTER_MENU) expect(isRegisteredFilterType(type)).toBe(true);
    expect(FILTER_MENU.map((type) => getFilterDefinition(type).menuPath)).toEqual([
      ['Filter', 'Blur', 'Gaussian Blur…'],
      ['Filter', 'Blur', 'Surface Blur…'],
      ['Filter', 'Noise', 'Median…'],
      ['Filter', 'Noise', 'Dust & Scratches…'],
      ['Filter', 'Sharpen', 'Unsharp Mask…'],
      ['Filter', 'Other', 'High Pass…'],
      ['Filter', 'Other', 'Reduce Color Fringing…'],
    ]);
  });

  it('keeps every version 1 type, so version 1 history has an entry to read', () => {
    for (const type of FILTER_STACK_V1_TYPES) expect(isRegisteredFilterType(type), type).toBe(true);
    // The Gallery's usable entries are exactly those types.
    expect(FILTER_CATALOG.filter((entry) => entry.available).map((entry) => entry.type)).toEqual([
      ...FILTER_STACK_V1_TYPES,
    ]);
  });

  it.each(registeredFilterTypes())('%s: a sound schema, a halo, and an implementation of its current algo', (type) => {
    const definition = getFilterDefinition(type);
    expect(definition.type).toBe(type);
    expect(definition.label.length).toBeGreaterThan(0);
    expect(definition.menuPath.length).toBeGreaterThan(0);
    expect(['point', 'neighbourhood', 'geometric', 'generator']).toContain(definition.kind);
    expect(new Set(definition.params.map((schema) => schema.key)).size).toBe(definition.params.length);
    const entry = (params: Record<string, number>) => ({
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'a', type, algo: definition.algo, enabled: true, params }],
    });
    for (const schema of definition.params) {
      expect(['integer', 'decimal']).toContain(schema.type);
      expect(schema.step).toBeGreaterThan(0);
      expect(schema.min).toBeLessThan(schema.max);
      // The default and both ends are values the strict reader accepts; one step past either end is not.
      for (const value of [schema.min, schema.default, schema.max]) {
        expect(
          () => readStoredFilterStack(entry({ ...defaults(type), [schema.key]: value })),
          `${value}`
        ).not.toThrow();
      }
      for (const value of [schema.min - schema.step, schema.max + schema.step]) {
        expect(() => readStoredFilterStack(entry({ ...defaults(type), [schema.key]: value })), `${value}`).toThrow();
      }
    }
    // A random filter stores its seed, so replay draws the same numbers.
    if (definition.usesSeed) expect(definition.params.map((schema) => schema.key)).toContain('seed');
    const halo = definition.halo(defaults(type));
    expect(Number.isSafeInteger(halo) && halo >= 0).toBe(true);
    expect(halo === 0).toBe(definition.kind === 'point');
    expect(Object.prototype.hasOwnProperty.call(definition.algorithms, definition.algo)).toBe(true);
  });

  it.each(registeredFilterTypes())(
    '%s: the CPU function returns new pixels of the same size and leaves its input alone',
    (type) => {
      const data = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0, 30, 60, 90, 128, 4, 5, 6, 7]);
      const copy = data.slice();
      const definition = getFilterDefinition(type);
      const out = definition.algorithms[definition.algo].cpu({ width: 2, height: 2, data }, defaults(type), 'clamp');
      expect(out).not.toBe(data);
      expect(out).toHaveLength(data.length);
      expect([...data]).toEqual([...copy]);
    }
  );

  it('Invert algo 1 is version 1’s arithmetic', () => {
    const data = new Uint8ClampedArray([10, 100, 200, 255, 0, 255, 128, 0, 30, 60, 90, 128]);
    const v1 = data.slice();
    invertPixels(v1, null);
    const definition = getFilterDefinition('adjustment.invert');
    expect([...definition.algorithms[1].cpu({ width: 3, height: 1, data }, {}, 'clamp')]).toEqual([...v1]);
  });

  it('Box Blur reaches as far as its radius', () => {
    expect(getFilterDefinition('blur.box').halo({ radius: 7 })).toBe(7);
  });

  it('gives each GPU form the shape its runner method expects', () => {
    expect(getFilterDefinition('adjustment.invert').algorithms[1].gpu).toEqual({
      fragmentShader: INVERT_FRAGMENT_SHADER,
    });
    expect(getFilterDefinition('blur.box').algorithms[1].gpu).toBeUndefined();
    const gaussian = getFilterDefinition('blur.gaussian').algorithms[1].gpu;
    expect(gaussian && 'run' in gaussian).toBe(true);
    // The runner method it calls is the PEWORK-244 one, with the stored radius.
    const calls: unknown[][] = [];
    const runner = { gaussianBlur: (...args: unknown[]) => (calls.push(args), new Uint8ClampedArray(4)) };
    const data = new Uint8ClampedArray(4);
    if (gaussian && 'run' in gaussian) gaussian.run(runner as never, { width: 1, height: 1, data }, { radius: 2.3 });
    expect(calls).toEqual([[data, 1, 1, 2.3]]);
    // Unsharp Mask and High Pass blur through the same runner method, with their own stored radius.
    for (const [type, params] of [
      ['sharpen.unsharp-mask', { amount: 100, radius: 4.7, threshold: 0 }],
      ['other.high-pass', { radius: 4.7 }],
    ] as const) {
      const form = getFilterDefinition(type).algorithms[1].gpu;
      expect(form && 'run' in form, type).toBe(true);
      calls.length = 0;
      if (form && 'run' in form) form.run(runner as never, { width: 1, height: 1, data }, params);
      expect(calls, type).toEqual([[data, 1, 1, 4.7]]);
    }
    // Reduce Color Fringing calls the DF-3 runner method, once, with the raster and its four stored integers.
    const fringe = getFilterDefinition('other.fringe-reduction').algorithms[1].gpu;
    expect(fringe && 'run' in fringe).toBe(true);
    const fringeCalls: unknown[][] = [];
    const result = new Uint8ClampedArray(8);
    const fringeRunner = {
      defringe: (...args: unknown[]) => (fringeCalls.push(args), result),
      gaussianBlur: () => {
        throw new Error('not the Gaussian');
      },
    };
    const two = new Uint8ClampedArray(8);
    const stored = { purpleAmount: 37, greenAmount: 0, fringeWidth: 3, reach: 2 };
    if (fringe && 'run' in fringe) {
      expect(fringe.run(fringeRunner as never, { width: 2, height: 1, data: two }, stored)).toBe(result);
    }
    expect(fringeCalls).toEqual([[two, 2, 1, stored]]);
    expect(fringeCalls[0]![0]).toBe(two);
  });
  // The determinism source scan over every module is `filter-determinism-scan.test.ts` (PEWORK-1030).
});

describe('the studio filters run in slices', () => {
  const STUDIO = ['noise.median', 'blur.surface', 'noise.dust-and-scratches'] as const;

  it('are the only registered filters whose definition says they run in slices', () => {
    for (const type of registeredFilterTypes()) {
      const definition = getFilterDefinition(type);
      const sliced = (STUDIO as readonly string[]).includes(type);
      expect(definition.execution, type).toBe(sliced ? 'async-cpu-sliced' : undefined);
      // A sliced form is what `async-cpu-sliced` means; the other filters have none.
      for (const algorithm of Object.values(definition.algorithms)) {
        expect(Boolean(algorithm.sliced), type).toBe(sliced);
        // These three have no GPU form: a sliced run is the only fast way, and the cpu one is replay's.
        if (sliced) expect(algorithm.gpu, type).toBeUndefined();
      }
    }
  });

  it('states the util’s radius caps as the maxima of their Radius parameter', () => {
    const maxima = STUDIO.map(
      (type) => getFilterDefinition(type).params.find((schema) => schema.key === 'radius')!.max
    );
    expect(maxima).toEqual([MEDIAN_MAX_RADIUS, SURFACE_BLUR_MAX_RADIUS, DUST_AND_SCRATCHES_MAX_RADIUS]);
    expect(maxima).toEqual([100, 64, 16]);
  });

  it('Median: one integer Radius, 1 to 100 px, under Filter > Noise', () => {
    const definition = getFilterDefinition('noise.median');
    expect(definition.label).toBe('Median');
    expect(definition.menuPath).toEqual(['Filter', 'Noise', 'Median…']);
    expect(definition.kind).toBe('neighbourhood');
    expect(definition.algo).toBe(1);
    expect(definition.usesSeed).toBe(false);
    expect(definition.isIdentity).toBeUndefined();
    expect(definition.params).toEqual([
      {
        key: 'radius',
        label: 'Radius',
        type: 'integer',
        min: 1,
        max: 100,
        step: 1,
        default: 1,
        unit: 'px',
        slider: 'log',
      },
    ]);
  });

  it('Surface Blur: Radius 1 to 64 px and Threshold 1 to 255 levels, under Filter > Blur', () => {
    const definition = getFilterDefinition('blur.surface');
    expect(definition.label).toBe('Surface Blur');
    expect(definition.menuPath).toEqual(['Filter', 'Blur', 'Surface Blur…']);
    expect(definition.kind).toBe('neighbourhood');
    expect(definition.algo).toBe(1);
    expect(definition.usesSeed).toBe(false);
    // Threshold 1 weighs only identical neighbours, so it leaves every pixel as it is (PEWORK-1030).
    expect([1, 2, 15, 255].map((threshold) => definition.isIdentity?.({ radius: 5, threshold }))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(definition.params).toEqual([
      {
        key: 'radius',
        label: 'Radius',
        type: 'integer',
        min: 1,
        max: 64,
        step: 1,
        default: 5,
        unit: 'px',
        slider: 'log',
      },
      {
        key: 'threshold',
        label: 'Threshold',
        type: 'integer',
        min: 1,
        max: 255,
        step: 1,
        default: 15,
        unit: 'levels',
        slider: 'linear',
      },
    ]);
  });

  it('Dust & Scratches: Radius 1 to 16 px and Threshold 0 to 255 levels, under Filter > Noise', () => {
    const definition = getFilterDefinition('noise.dust-and-scratches');
    expect(definition.label).toBe('Dust & Scratches');
    expect(definition.menuPath).toEqual(['Filter', 'Noise', 'Dust & Scratches…']);
    expect(definition.kind).toBe('neighbourhood');
    expect(definition.algo).toBe(1);
    expect(definition.usesSeed).toBe(false);
    expect(definition.isIdentity).toBeUndefined();
    expect(definition.params).toEqual([
      {
        key: 'radius',
        label: 'Radius',
        type: 'integer',
        min: 1,
        max: 16,
        step: 1,
        default: 1,
        unit: 'px',
        slider: 'linear',
      },
      {
        key: 'threshold',
        label: 'Threshold',
        type: 'integer',
        min: 0,
        max: 255,
        step: 1,
        default: 0,
        unit: 'levels',
        slider: 'linear',
      },
    ]);
  });

  it('reach as far as the util’s apron, which is the radius', () => {
    for (const type of STUDIO) {
      const halo = getFilterDefinition(type).halo;
      for (const radius of [1, 2, 16]) {
        expect(halo({ radius, threshold: 10 }), `${type} ${radius}`).toBe(studioFilterApron(radius));
        expect(halo({ radius, threshold: 10 })).toBe(radius);
      }
    }
  });

  it('replay is strict: a stored radius past the cap or a threshold out of range is refused', () => {
    const stack = (type: string, params: Record<string, number>) => ({
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'a', type, algo: 1, enabled: true, params }],
    });
    for (const [type, cap] of [
      ['noise.median', 100],
      ['blur.surface', 64],
      ['noise.dust-and-scratches', 16],
    ] as const) {
      const rest: Record<string, number> = type === 'noise.median' ? {} : { threshold: 20 };
      expect(() => readStoredFilterStack(stack(type, { radius: cap, ...rest })), type).not.toThrow();
      expect(() => readStoredFilterStack(stack(type, { radius: cap + 1, ...rest })), type).toThrow();
      expect(() => readStoredFilterStack(stack(type, { radius: 0, ...rest })), type).toThrow();
      expect(() => readStoredFilterStack(stack(type, { radius: 2.5, ...rest })), type).toThrow();
    }
    expect(() => readStoredFilterStack(stack('blur.surface', { radius: 4, threshold: 0 }))).toThrow();
    expect(() => readStoredFilterStack(stack('blur.surface', { radius: 4, threshold: 256 }))).toThrow();
    expect(() => readStoredFilterStack(stack('noise.dust-and-scratches', { radius: 4, threshold: 0 }))).not.toThrow();
    expect(() => readStoredFilterStack(stack('noise.dust-and-scratches', { radius: 4, threshold: 256 }))).toThrow();
    // An unknown algo is refused, so a later algorithm cannot be replayed by this one.
    expect(() =>
      readStoredFilterStack({
        version: 2,
        edge: 'clamp',
        filters: [{ id: 'a', type: 'noise.median', algo: 2, enabled: true, params: { radius: 3 } }],
      })
    ).toThrow();
  });

  it('cpu is the util’s reference call, byte for byte, with the default alpha mode, on a noisy image', () => {
    const image = sharpenImage();
    const view = { width: image.width, height: image.height, data: image.data };
    const median = getFilterDefinition('noise.median').algorithms[1].cpu(image, { radius: 3 }, 'clamp');
    expect([...median]).toEqual([...medianFilter(view, { radius: 3 }).data]);
    const surface = getFilterDefinition('blur.surface').algorithms[1].cpu(image, { radius: 4, threshold: 40 }, 'clamp');
    expect([...surface]).toEqual([...surfaceBlur(view, { radius: 4, threshold: 40 }).data]);
    const dust = getFilterDefinition('noise.dust-and-scratches').algorithms[1].cpu(
      image,
      { radius: 3, threshold: 25 },
      'clamp'
    );
    expect([...dust]).toEqual([...dustAndScratches(view, { radius: 3, threshold: 25 }).data]);
    // Each actually changes this image, so the comparison above is not between two copies of it.
    for (const out of [median, surface, dust]) expect([...out]).not.toEqual([...image.data]);
  });

  it('the sliced form joins to exactly what cpu returns, whatever the unit size the filter picks', async () => {
    const image = sharpenImage();
    const cases = [
      ['noise.median', { radius: 3 }],
      ['blur.surface', { radius: 4, threshold: 40 }],
      ['noise.dust-and-scratches', { radius: 3, threshold: 25 }],
    ] as const;
    for (const [type, params] of cases) {
      const algorithm = getFilterDefinition(type).algorithms[1];
      const job = algorithm.sliced!.plan(image, params, 'clamp');
      expect(job.unitCount, type).toBeGreaterThan(0);
      const outcome = await runSliced(job, { sliceBudgetMs: 0.0001, yieldToEventLoop: () => Promise.resolve() });
      if (outcome.status !== 'done') throw new Error(`${type} did not finish`);
      expect([...outcome.value], type).toEqual([...algorithm.cpu(image, params, 'clamp')]);
    }
  });

  it('estimates a time that grows with the radius and with the pixel count, and is zero for none', () => {
    for (const [type, params] of [
      ['noise.median', (radius: number) => ({ radius })],
      ['blur.surface', (radius: number) => ({ radius, threshold: 30 })],
      ['noise.dust-and-scratches', (radius: number) => ({ radius, threshold: 30 })],
    ] as const) {
      const sliced = getFilterDefinition(type).algorithms[1].sliced!;
      expect(sliced.estimateMs(0, params(3)), type).toBe(0);
      expect(sliced.estimateMs(2_000_000, params(3)), type).toBe(2 * sliced.estimateMs(1_000_000, params(3)));
      expect(sliced.estimateMs(1_000_000, params(8)), type).toBeGreaterThan(sliced.estimateMs(1_000_000, params(3)));
    }
  });

  it('estimates the cost model’s time for a million pixels, from the stored parameters, exactly', () => {
    const ms = (type: 'noise.median' | 'blur.surface' | 'noise.dust-and-scratches', params: Record<string, number>) =>
      getFilterDefinition(type).algorithms[1].sliced!.estimateMs(1_000_000, params);
    // 600 + 22 r ns a pixel for Median and Dust & Scratches; 200 + 16 per window tap for Surface Blur
    // (81 taps at r = 5), so 1 000 000 pixels cost that many milliseconds.
    expect(ms('noise.median', { radius: 10 })).toBe(820);
    expect(ms('noise.dust-and-scratches', { radius: 16, threshold: 20 })).toBe(952);
    expect(ms('blur.surface', { radius: 5, threshold: 30 })).toBe(1496);
  });

  it('pins its output: a change to the util’s arithmetic is a new algo', () => {
    const image = sharpenImage();
    const run = (type: (typeof STUDIO)[number], params: Record<string, number>) =>
      digest(getFilterDefinition(type).algorithms[1].cpu(image, params, 'clamp'));
    expect([
      run('noise.median', { radius: 1 }),
      run('noise.median', { radius: 5 }),
      run('noise.median', { radius: 100 }),
      run('blur.surface', { radius: 2, threshold: 40 }),
      run('blur.surface', { radius: 5, threshold: 15 }),
      run('blur.surface', { radius: 20, threshold: 255 }),
      run('noise.dust-and-scratches', { radius: 1, threshold: 0 }),
      run('noise.dust-and-scratches', { radius: 4, threshold: 30 }),
      run('noise.dust-and-scratches', { radius: 16, threshold: 255 }),
    ]).toEqual(STUDIO_DIGESTS);
  });

  it('the util’s only library transcendental is the one square root in Surface Blur’s weight table', () => {
    // The determinism rule bans library transcendentals in the modules a stored algorithm runs
    // through, and `util/studio-filters.ts` is one of them. It is not in the scan above because of
    // this single `Math.sqrt`, which builds the tent weights; ECMAScript lets an engine approximate it,
    // but every engine this app targets takes the hardware square root, which IEEE 754 rounds
    // correctly. That is NOT verified on engines other than V8 here, so the exception is pinned: if
    // anything else appears, or a second square root, this fails and the rule has to be applied.
    // A variable, not a literal: Vite rewrites `new URL('literal', import.meta.url)` to a dev server URL.
    const utilPath = '../../util/studio-filters.ts';
    const source = readFileSync(fileURLToPath(new URL(utilPath, import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(
      source.match(
        /Math\.(exp|expm1|pow|sin|cos|tan|sinh|cosh|tanh|asin|acos|atan2?|asinh|acosh|atanh|log\w*|cbrt|hypot|random)\b/g
      )
    ).toBeNull();
    expect(source.match(/Math\.sqrt\b/g)).toHaveLength(1);
    expect(source).toContain('1 - Math.sqrt(d2) / (radius + 1)');
    // `**` appears once, in the memory estimate, never in a pixel's value.
    expect(source.match(/\*\*/g)).toHaveLength(1);
    expect(source).toContain('(2 * radius + 1) ** 2 * 16');
  });
});

/** FNV-1a over 32-bit words: a digest of every weight table, in radius order. */
const digest = (words: Iterable<number>) => {
  let hash = 0x811c9dc5;
  for (const word of words) {
    hash ^= word >>> 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
};

/** Every radius the schema allows: 0.1 to 64 in tenths, each the double the strict reader stores. */
const RADII = Array.from({ length: 640 }, (_, index) => (index + 1) / 10);

describe('Gaussian Blur algo 1', () => {
  it('takes one Radius, 0.1 to 64 px in tenths, 1 by default, on a logarithmic slider', () => {
    const definition = getFilterDefinition('blur.gaussian');
    expect(definition.label).toBe('Gaussian Blur');
    expect(definition.menuPath).toEqual(['Filter', 'Blur', 'Gaussian Blur…']);
    expect(definition.algo).toBe(1);
    expect(definition.params).toEqual([
      {
        key: 'radius',
        label: 'Radius',
        type: 'decimal',
        decimals: 1,
        min: 0.1,
        max: 64,
        step: 0.1,
        default: 1,
        unit: 'px',
        slider: 'log',
      },
    ]);
  });

  it('pins the weight table of every allowed radius: a change to the weights is a new algo', () => {
    function* words() {
      for (const radius of RADII) {
        const weights = gaussianWeights(radius);
        yield weights.length;
        yield* weights;
      }
    }
    expect(digest(words())).toBe(GAUSSIAN_WEIGHTS_DIGEST);
    // A few tables in full, so a failure shows what moved.
    expect([...gaussianWeights(0.1)]).toEqual([0, 16384, 0]);
    expect([...gaussianWeights(0.3)]).toEqual(GAUSSIAN_WEIGHTS_0_3);
    expect([...gaussianWeights(1)]).toEqual(GAUSSIAN_WEIGHTS_1);
    expect([...gaussianWeights(2.5)]).toEqual(GAUSSIAN_WEIGHTS_2_5);
    for (const radius of RADII) {
      const weights = gaussianWeights(radius);
      expect(
        weights.reduce((sum, weight) => sum + weight, 0),
        `${radius}`
      ).toBe(16384);
    }
  });

  it('is the identity at 0.1 and 0.2 only, and those radii return every pixel’s bytes', () => {
    const definition = getFilterDefinition('blur.gaussian');
    expect(RADII.filter((radius) => definition.isIdentity?.({ radius }))).toEqual([0.1, 0.2]);
    // Every alpha, with colour that differs from its neighbours.
    const data = new Uint8ClampedArray(256 * 3 * 4);
    for (let i = 0; i < 256 * 3; i++) data.set([(i * 37) % 256, (i * 101) % 256, (i * 211) % 256, i % 256], i * 4);
    for (const radius of [0.1, 0.2]) expect(gaussianBlurRgba8(data, 256, 3, radius)).toEqual(data);
    expect(gaussianBlurRgba8(data, 256, 3, 0.3)).not.toEqual(data);
  });

  it('reaches as far as its kernel', () => {
    const halo = getFilterDefinition('blur.gaussian').halo;
    expect(halo({ radius: 0.1 })).toBe(1);
    expect(halo({ radius: 1 })).toBe(3);
    expect(halo({ radius: 64 })).toBe(192);
  });
});

/** A fixed photograph-like test image: smooth ramps with noise, and alpha of every kind. */
const sharpenImage = () => {
  const width = 40;
  const height = 30;
  let state = 0x2545f491;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  };
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 6 + next()) & 255;
      data[i + 1] = (y * 8 + (next() >> 2)) & 255;
      data[i + 2] = (x * y + next()) & 255;
      const kind = next() % 4;
      data[i + 3] = kind === 0 ? 0 : kind === 1 ? next() : 255;
    }
  }
  return { width, height, data };
};

describe('Unsharp Mask algo 1', () => {
  it('takes Amount, Radius and Threshold, in that order, on the ranges Adobe documents but for Radius', () => {
    const definition = getFilterDefinition('sharpen.unsharp-mask');
    expect(definition.label).toBe('Unsharp Mask');
    expect(definition.menuPath).toEqual(['Filter', 'Sharpen', 'Unsharp Mask…']);
    expect(definition.kind).toBe('neighbourhood');
    expect(definition.algo).toBe(1);
    expect(definition.usesSeed).toBe(false);
    expect(definition.params).toEqual([
      {
        key: 'amount',
        label: 'Amount',
        type: 'integer',
        min: 1,
        max: 500,
        step: 1,
        default: 100,
        unit: 'percent',
        slider: 'linear',
      },
      {
        key: 'radius',
        label: 'Radius',
        type: 'decimal',
        decimals: 1,
        min: 0.1,
        max: 64,
        step: 0.1,
        default: 1,
        unit: 'px',
        slider: 'log',
      },
      {
        key: 'threshold',
        label: 'Threshold',
        type: 'integer',
        min: 0,
        max: 255,
        step: 1,
        default: 0,
        unit: 'none',
        slider: 'linear',
      },
    ]);
  });

  it('is the identity only where the Gaussian is: radius 0.1 and 0.2, at any Amount and Threshold', () => {
    const definition = getFilterDefinition('sharpen.unsharp-mask');
    for (const [amount, threshold] of [
      [1, 0],
      [100, 0],
      [500, 255],
    ]) {
      expect(RADII.filter((radius) => definition.isIdentity?.({ amount, radius, threshold }))).toEqual([0.1, 0.2]);
    }
    const image = sharpenImage();
    for (const radius of [0.1, 0.2]) {
      expect(definition.algorithms[1].cpu(image, { amount: 500, radius, threshold: 0 }, 'clamp')).toEqual(image.data);
    }
  });

  it('reaches as far as its blur’s kernel', () => {
    const halo = getFilterDefinition('sharpen.unsharp-mask').halo;
    expect([0.1, 1, 64].map((radius) => halo({ amount: 100, radius, threshold: 0 }))).toEqual([1, 3, 192]);
  });

  it('pins its output: a change to the combine or to the blur it reads is a new algo', () => {
    const image = sharpenImage();
    const cpu = getFilterDefinition('sharpen.unsharp-mask').algorithms[1].cpu;
    const digests = [
      { amount: 100, radius: 1, threshold: 0 },
      { amount: 250, radius: 2.5, threshold: 5 },
      { amount: 500, radius: 64, threshold: 255 },
      { amount: 1, radius: 0.3, threshold: 0 },
      { amount: 333, radius: 7.3, threshold: 17 },
    ].map((params) => digest(cpu(image, params, 'clamp')));
    expect(digests).toEqual(UNSHARP_MASK_DIGESTS);
  });
});

describe('High Pass algo 1', () => {
  it('takes one Radius, 0.1 to 64 px in tenths, 1 by default, on a logarithmic slider', () => {
    const definition = getFilterDefinition('other.high-pass');
    expect(definition.label).toBe('High Pass');
    expect(definition.menuPath).toEqual(['Filter', 'Other', 'High Pass…']);
    expect(definition.kind).toBe('neighbourhood');
    expect(definition.algo).toBe(1);
    expect(definition.usesSeed).toBe(false);
    expect(definition.params).toEqual([
      {
        key: 'radius',
        label: 'Radius',
        type: 'decimal',
        decimals: 1,
        min: 0.1,
        max: 64,
        step: 0.1,
        default: 1,
        unit: 'px',
        slider: 'log',
      },
    ]);
  });

  it('is never the identity: at 0.1 and 0.2 it is 128 grey', () => {
    const definition = getFilterDefinition('other.high-pass');
    expect(definition.isIdentity).toBeUndefined();
    const image = sharpenImage();
    const out = definition.algorithms[1].cpu(image, { radius: 0.1 }, 'clamp');
    for (let i = 0; i < image.width * image.height; i++) {
      expect([...out.subarray(i * 4, i * 4 + 4)]).toEqual([128, 128, 128, image.data[i * 4 + 3]]);
    }
  });

  it('reaches as far as its blur’s kernel', () => {
    const halo = getFilterDefinition('other.high-pass').halo;
    expect([0.1, 1, 64].map((radius) => halo({ radius }))).toEqual([1, 3, 192]);
  });

  it('pins its output: a change to the combine or to the blur it reads is a new algo', () => {
    const image = sharpenImage();
    const cpu = getFilterDefinition('other.high-pass').algorithms[1].cpu;
    const digests = [0.1, 0.3, 1, 7.3, 64].map((radius) => digest(cpu(image, { radius }, 'clamp')));
    expect(digests).toEqual(HIGH_PASS_DIGESTS);
  });
});

describe('Reduce Color Fringing algo 1 (PEWORK-1039, DF-4)', () => {
  const TYPE = 'other.fringe-reduction';
  const DEFAULTS = { purpleAmount: 100, greenAmount: 100, fringeWidth: 1, reach: 4 };
  const stack = (params: unknown, algo: unknown = 1, enabled = true) => ({
    version: 2,
    edge: 'clamp',
    filters: [{ id: 'f', type: TYPE, algo, enabled, params }],
  });
  const refusal = (input: unknown): FilterContractError => {
    try {
      readStoredFilterStack(input);
    } catch (error) {
      if (error instanceof FilterContractError) return error;
      throw error;
    }
    throw new Error('the stack was accepted');
  };

  it('is "Reduce Color Fringing" under Filter > Other, four integer controls with the contract defaults', () => {
    const definition = getFilterDefinition(TYPE);
    expect(definition.label).toBe('Reduce Color Fringing');
    expect(definition.menuPath).toEqual(['Filter', 'Other', 'Reduce Color Fringing…']);
    expect(JSON.stringify(definition.menuPath) + definition.label).not.toMatch(/defringe/i);
    expect(definition.kind).toBe('neighbourhood');
    expect(definition.execution).toBeUndefined();
    expect(definition.algo).toBe(1);
    expect(Object.keys(definition.algorithms)).toEqual(['1']);
    expect(definition.usesSeed).toBe(false);
    const integer = { type: 'integer', step: 1, slider: 'linear' };
    expect(definition.params).toEqual([
      { ...integer, key: 'purpleAmount', label: 'Purple Amount', min: 0, max: 100, default: 100, unit: 'percent' },
      { ...integer, key: 'greenAmount', label: 'Green Amount', min: 0, max: 100, default: 100, unit: 'percent' },
      { ...integer, key: 'fringeWidth', label: 'Fringe Width', min: 0, max: 3, default: 1, unit: 'px' },
      { ...integer, key: 'reach', label: 'Reach', min: 1, max: 8, default: 4, unit: 'px' },
    ]);
  });

  it('reaches reach + max(3, fringeWidth + 1) pixels: 4 to 12, 7 by default', () => {
    const halo = getFilterDefinition(TYPE).halo;
    // Hand-computed from the formula, at every width and the reaches that bound it.
    const cases: [number, number, number][] = [
      [0, 1, 4],
      [1, 1, 4],
      [2, 1, 4],
      [3, 1, 5],
      [1, 4, 7],
      [2, 4, 7],
      [3, 4, 8],
      [0, 8, 11],
      [2, 8, 11],
      [3, 8, 12],
    ];
    for (const [fringeWidth, reach, expected] of cases) {
      expect(halo({ purpleAmount: 100, greenAmount: 100, fringeWidth, reach }), `w${fringeWidth} r${reach}`).toBe(
        expected
      );
    }
    // The amounts do not move it, not even at the identity.
    expect(halo({ purpleAmount: 0, greenAmount: 0, fringeWidth: 1, reach: 4 })).toBe(7);
  });

  it('is the identity only when both amounts are 0, whatever the width and reach, and then gives the input back', () => {
    const isIdentity = getFilterDefinition(TYPE).isIdentity!;
    expect(isIdentity).toBeTypeOf('function');
    for (const fringeWidth of [0, 1, 3]) {
      for (const reach of [1, 4, 8]) {
        expect(isIdentity({ purpleAmount: 0, greenAmount: 0, fringeWidth, reach })).toBe(true);
      }
    }
    for (const [purpleAmount, greenAmount] of [
      [50, 0],
      [0, 50],
      [1, 0],
      [0, 1],
      [100, 100],
    ]) {
      expect(isIdentity({ ...DEFAULTS, purpleAmount, greenAmount }), `${purpleAmount}/${greenAmount}`).toBe(false);
    }
    expect(isIdentityFilterStack(stack({ ...DEFAULTS, purpleAmount: 0, greenAmount: 0 }) as never)).toBe(true);
    expect(isIdentityFilterStack(stack({ ...DEFAULTS, purpleAmount: 0, greenAmount: 1 }) as never)).toBe(false);
    // The claim holds on a fringed image: both amounts 0 is its bytes, either amount alone moves pixels.
    const image = blobRimScene(32, 24, 7);
    const cpu = getFilterDefinition(TYPE).algorithms[1].cpu;
    expect([...cpu(image, { ...DEFAULTS, purpleAmount: 0, greenAmount: 0 }, 'clamp')]).toEqual([...image.data]);
    for (const amounts of [
      { purpleAmount: 100, greenAmount: 0 },
      { purpleAmount: 0, greenAmount: 100 },
    ]) {
      expect([...cpu(image, { ...DEFAULTS, ...amounts }, 'clamp')]).not.toEqual([...image.data]);
    }
  });

  it('cpu is the integer byte oracle, reduceColorFringingInt, with the stored integers', () => {
    const cpu = getFilterDefinition(TYPE).algorithms[1].cpu;
    for (const [image, params] of [
      [blobRimScene(32, 24, 3), DEFAULTS],
      [strokeScene(40, 20, 5), { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 }],
      [strokeScene(17, 9, 11), { purpleAmount: 40, greenAmount: 70, fringeWidth: 0, reach: 1 }],
    ] as const) {
      const copy = image.data.slice();
      const out = cpu(image, params, 'clamp');
      expect(out).toEqual(reduceColorFringingInt(image, params));
      expect(image.data).toEqual(copy);
      // The image has fringe for it to remove, and pixels it leaves alone.
      let changed = 0;
      for (let i = 0; i < out.length; i++) if (out[i] !== image.data[i]) changed++;
      expect(changed).toBeGreaterThan(0);
      expect(changed).toBeLessThan(out.length / 2);
    }
    // The oracle's own refusals reach the caller: an edge mode that does not exist, a value out of range.
    expect(() => cpu(blobRimScene(4, 4, 1), DEFAULTS, 'wrap' as never)).toThrow(RangeError);
    expect(() => cpu(blobRimScene(4, 4, 1), { ...DEFAULTS, reach: 9 }, 'clamp')).toThrow(RangeError);
  });

  it('the strict reader takes exactly the oracle’s ranges: both ends of each, the defaults', () => {
    for (const params of [
      DEFAULTS,
      { purpleAmount: 0, greenAmount: 0, fringeWidth: 0, reach: 1 },
      { purpleAmount: 100, greenAmount: 100, fringeWidth: 3, reach: 8 },
      { purpleAmount: 1, greenAmount: 99, fringeWidth: 2, reach: 7 },
    ]) {
      const read = readStoredFilterStack(stack(params));
      expect(read.version === 2 && read.filters[0]!.params).toEqual(params);
      // ... and the oracle accepts every value the reader does.
      expect(() => reduceColorFringingInt(blobRimScene(4, 4, 1), params)).not.toThrow();
    }
  });

  it.each([
    ['purpleAmount -1', { ...DEFAULTS, purpleAmount: -1 }],
    ['purpleAmount 101', { ...DEFAULTS, purpleAmount: 101 }],
    ['purpleAmount 50.5', { ...DEFAULTS, purpleAmount: 50.5 }],
    ['greenAmount -1', { ...DEFAULTS, greenAmount: -1 }],
    ['greenAmount 101', { ...DEFAULTS, greenAmount: 101 }],
    ['greenAmount 0.1', { ...DEFAULTS, greenAmount: 0.1 }],
    ['fringeWidth -1', { ...DEFAULTS, fringeWidth: -1 }],
    ['fringeWidth 4', { ...DEFAULTS, fringeWidth: 4 }],
    ['fringeWidth 1.5', { ...DEFAULTS, fringeWidth: 1.5 }],
    ['reach 0', { ...DEFAULTS, reach: 0 }],
    ['reach 9', { ...DEFAULTS, reach: 9 }],
    ['reach 4.5', { ...DEFAULTS, reach: 4.5 }],
    ['reach NaN', { ...DEFAULTS, reach: Number.NaN }],
    ['reach Infinity', { ...DEFAULTS, reach: Number.POSITIVE_INFINITY }],
    ['reach as a string', { ...DEFAULTS, reach: '4' }],
    ['reach null', { ...DEFAULTS, reach: null }],
    ['purpleAmount true', { ...DEFAULTS, purpleAmount: true }],
    ['no reach', { purpleAmount: 100, greenAmount: 100, fringeWidth: 1 }],
    ['no greenAmount', { purpleAmount: 100, fringeWidth: 1, reach: 4 }],
    ['an unknown parameter', { ...DEFAULTS, amount: 100 }],
    ['High Pass’s radius', { ...DEFAULTS, radius: 1 }],
    ['the float version’s axialRadius', { ...DEFAULTS, axialRadius: 1 }],
    ['parameters that are an array', [100, 100, 1, 4]],
    ['parameters that are null', null],
    ['no parameters', undefined],
  ])('the strict reader refuses %s (bad-param), naming the entry', (_label, params) => {
    const error = refusal(stack(params));
    expect(error.code).toBe('bad-param');
    expect(error.entryIndex).toBe(0);
    expect(error.entryId).toBe('f');
  });

  it('refuses an algo it does not have (unknown-algo): only algo 1 exists', () => {
    for (const algo of [0, 2, '1', 1.5, null])
      expect(refusal(stack(DEFAULTS, algo)).code, `${algo}`).toBe('unknown-algo');
  });

  it('a stored algo-1 step replays to the oracle’s bytes, on the whole raster and through a selection by coverage', () => {
    const image = strokeScene(36, 22, 9);
    const { width, height } = image;
    const params = { purpleAmount: 80, greenAmount: 100, fringeWidth: 2, reach: 3 };
    // What history holds: JSON, read back strictly.
    const stored = readStoredFilterStack(JSON.parse(JSON.stringify(stack(params))));
    if (stored.version !== 2) throw new Error('not version 2');
    const filtered = reduceColorFringingInt(image, params);
    const copy = image.data.slice();
    expect(applyFilterStackV2Cpu(image.data, width, height, stored, null)).toEqual(filtered);
    // A mask with every coverage kind: 0 (original), 255 (filtered) and partial values.
    const mask = new Uint8Array(width * height);
    for (let i = 0; i < mask.length; i++) mask[i] = [0, 255, 128, 1, 254, 77][(i * 7) % 6]!;
    // The coverage rule written from the contract's formula, independent of `replaceByCoverage`.
    const expected = new Uint8ClampedArray(image.data.length);
    for (let i = 0; i < mask.length; i++) {
      const k = mask[i]!;
      const o = i * 4;
      if (k === 0 || k === 255) {
        for (let c = 0; c < 4; c++) expected[o + c] = (k === 0 ? image.data : filtered)[o + c]!;
        continue;
      }
      const w0 = image.data[o + 3]! * (255 - k);
      const w1 = filtered[o + 3]! * k;
      const total = w0 + w1;
      expected[o + 3] = Math.floor((total + 127) / 255);
      for (let c = 0; c < 3; c++) {
        expected[o + c] =
          total === 0
            ? image.data[o + c]!
            : Math.floor((image.data[o + c]! * w0 + filtered[o + c]! * w1 + Math.floor(total / 2)) / total);
      }
    }
    const masked = applyFilterStackV2Cpu(image.data, width, height, stored, mask);
    expect(masked).toEqual(expected);
    expect(masked).not.toEqual(filtered);
    expect(image.data).toEqual(copy);
    // A disabled step changes nothing.
    const disabled = readStoredFilterStack(stack(params, 1, false));
    if (disabled.version !== 2) throw new Error('not version 2');
    expect(applyFilterStackV2Cpu(image.data, width, height, disabled, mask)).toEqual(image.data);
  });
});

// Pinned values (see 'pins the weight table of every allowed radius').
const GAUSSIAN_WEIGHTS_DIGEST = 0x2f705b29;
const GAUSSIAN_WEIGHTS_0_3 = [63, 16258, 63];
const GAUSSIAN_WEIGHTS_1 = [73, 885, 3966, 6536, 3966, 885, 73];
const GAUSSIAN_WEIGHTS_2_5 = [16, 52, 147, 354, 727, 1273, 1900, 2415, 2616, 2415, 1900, 1273, 727, 354, 147, 52, 16];
// Regression pins of the two combines over the Gaussian, taken from the implementation; that the
// combines compute the card's formulas is `unsharp-mask.test.ts`'s oracle, not these.
const UNSHARP_MASK_DIGESTS = [4213414025, 785298085, 2059164122, 4103416180, 1128612605];
const HIGH_PASS_DIGESTS = [1532782539, 2234950463, 3525005645, 2723399635, 763567036];

// Regression pins of the three studio filters over `sharpenImage()`, taken from the implementation
// (`util/studio-filters.ts` as of PEWORK-196); their correctness is that util's own oracle tests.
const STUDIO_DIGESTS = [
  2273173384, 2904546664, 2522623403, 4237407935, 2112683056, 148777453, 2273173384, 2741142050, 3429705927,
];
