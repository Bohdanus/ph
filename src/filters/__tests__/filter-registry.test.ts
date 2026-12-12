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
import { readStoredFilterStack } from '../filter-contract.ts';
import { FILTER_CATALOG } from '../filter-stack.ts';
import { gaussianBlurRgba8, gaussianWeights } from '../gaussian.ts';
import { INVERT_FRAGMENT_SHADER } from '../webgl2-filter-runner.ts';
import { invertPixels } from '../../tools/invert.ts';

/**
 * PEWORK-241 (FLT-03), PEWORK-245 (FLT-06) and PEWORK-246 (FLT-07): what every registry entry
 * promises, checked over the whole registry, and the algo 1 of Gaussian Blur, Unsharp Mask and High
 * Pass pinned.
 */

const defaults = (type: keyof typeof FILTER_REGISTRY) =>
  Object.fromEntries(getFilterDefinition(type).params.map((schema) => [schema.key, schema.default]));

describe('filter registry', () => {
  it('registers Invert, Box Blur, Gaussian Blur, Unsharp Mask and High Pass, under their stored ids', () => {
    expect(registeredFilterTypes()).toEqual([
      'adjustment.invert',
      'blur.box',
      'blur.gaussian',
      'sharpen.unsharp-mask',
      'other.high-pass',
    ]);
    expect(isRegisteredFilterType('adjustment.invert')).toBe(true);
    expect(isRegisteredFilterType('blur.gaussian')).toBe(true);
    expect(isRegisteredFilterType('sharpen.unsharp-mask')).toBe(true);
    expect(isRegisteredFilterType('other.high-pass')).toBe(true);
    expect(isRegisteredFilterType('toString')).toBe(false);
    expect(isRegisteredFilterType('blur.motion')).toBe(false);
  });

  it('offers only registered filters in the menu, each under Filter, in Photoshop’s order of categories', () => {
    expect(FILTER_MENU).toEqual(['blur.gaussian', 'sharpen.unsharp-mask', 'other.high-pass']);
    for (const type of FILTER_MENU) expect(isRegisteredFilterType(type)).toBe(true);
    expect(FILTER_MENU.map((type) => getFilterDefinition(type).menuPath)).toEqual([
      ['Filter', 'Blur', 'Gaussian Blur…'],
      ['Filter', 'Sharpen', 'Unsharp Mask…'],
      ['Filter', 'Other', 'High Pass…'],
    ]);
  });

  it('keeps every version 1 type, so version 1 history has an entry to read', () => {
    for (const entry of FILTER_CATALOG.filter((candidate) => candidate.available)) {
      expect(isRegisteredFilterType(entry.type), entry.type).toBe(true);
    }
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
  });

  it('decides stored pixels with IEEE basic operations only: no library transcendental', () => {
    // Every module a registered algorithm or the coverage step runs through.
    const modules = [
      '../filter-registry.ts',
      '../filter-contract.ts',
      '../box-blur.ts',
      '../gaussian.ts',
      '../unsharp-mask.ts',
      '../deterministic-math.ts',
      '../../util/defringe.ts',
      '../reduce-color-fringing.ts',
      '../webgl2-filter-runner.ts',
      '../../tools/invert.ts',
      '../../tools/filter.ts',
    ];
    for (const module of modules) {
      // Code only: the rule itself is written down in comments.
      const source = readFileSync(fileURLToPath(new URL(module, import.meta.url)), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(
        source.match(
          /Math\.(exp|expm1|pow|sin|cos|tan|sinh|cosh|tanh|asin|acos|atan2?|asinh|acosh|atanh|log\w*|sqrt|cbrt|hypot|random)\b/g
        ),
        module
      ).toBeNull();
      // `**` is a library power in disguise: engines may approximate it too.
      expect(source.match(/\*\*/g), `${module}: **`).toBeNull();
    }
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

// Pinned values (see 'pins the weight table of every allowed radius').
const GAUSSIAN_WEIGHTS_DIGEST = 0x2f705b29;
const GAUSSIAN_WEIGHTS_0_3 = [63, 16258, 63];
const GAUSSIAN_WEIGHTS_1 = [73, 885, 3966, 6536, 3966, 885, 73];
const GAUSSIAN_WEIGHTS_2_5 = [16, 52, 147, 354, 727, 1273, 1900, 2415, 2616, 2415, 1900, 1273, 727, 354, 147, 52, 16];
// Regression pins of the two combines over the Gaussian, taken from the implementation; that the
// combines compute the card's formulas is `unsharp-mask.test.ts`'s oracle, not these.
const UNSHARP_MASK_DIGESTS = [4213414025, 785298085, 2059164122, 4103416180, 1128612605];
const HIGH_PASS_DIGESTS = [1532782539, 2234950463, 3525005645, 2723399635, 763567036];
