import { toBlendMode } from 'ag-psd/dist/helpers';
import { describe, expect, it } from 'vitest';

import { LAYER_BLEND_MODES } from '../../contexts/layer-types.ts';
import {
  BLEND_MODE_IDS,
  BLEND_MODE_REGISTRY,
  darkerColorBlend,
  dissolveCoverage,
  dissolveHash,
  divideChannel,
  findBlendModeByCanvasOperation,
  findBlendModeByPsdKey,
  findBlendModeByPsdName,
  getBlendMode,
  lighterColorBlend,
  lum,
  subtractChannel,
  type BlendModeId,
  type Rgb,
} from '../blend-mode-registry.ts';

const EXPECTED_IDS: BlendModeId[] = [
  'normal',
  'dissolve',
  'darken',
  'multiply',
  'color-burn',
  'linear-burn',
  'darker-color',
  'lighten',
  'screen',
  'color-dodge',
  'linear-dodge',
  'lighter-color',
  'overlay',
  'soft-light',
  'hard-light',
  'vivid-light',
  'linear-light',
  'pin-light',
  'hard-mix',
  'difference',
  'exclusion',
  'subtract',
  'divide',
  'hue',
  'saturation',
  'color',
  'luminosity',
];

const blend = (id: BlendModeId, backdrop: Rgb, source: Rgb): Rgb => {
  const fn = getBlendMode(id).blend;
  if (!fn) throw new Error(`${id} has no formula`);

  return fn(backdrop, source);
};

const expectRgb = (actual: Rgb, expected: Rgb, digits = 6) => {
  for (let i = 0; i < 3; i++) expect(actual[i]).toBeCloseTo(expected[i], digits);
};

describe('registry completeness', () => {
  it('enumerates exactly the 27 Photoshop modes once each, in Photoshop order', () => {
    expect(BLEND_MODE_IDS).toEqual(EXPECTED_IDS);
    expect(new Set(BLEND_MODE_IDS).size).toBe(27);
  });

  it('has unique PSD keys, PSD names and Canvas operations', () => {
    const keys = BLEND_MODE_REGISTRY.map((m) => m.psdKey);
    const names = BLEND_MODE_REGISTRY.map((m) => m.psdName);
    const ops = BLEND_MODE_REGISTRY.flatMap((m) => (m.canvasOperation ? [m.canvasOperation] : []));
    expect(new Set(keys).size).toBe(27);
    expect(new Set(names).size).toBe(27);
    expect(new Set(ops).size).toBe(ops.length);
  });

  it('assigns every mode to an owner as the PEWORK-159 ticket describes', () => {
    const owners = (owner: string) => BLEND_MODE_REGISTRY.filter((m) => m.owner === owner).map((m) => m.id);
    expect(owners('PEWORK-159')).toEqual(['dissolve', 'darker-color', 'lighter-color', 'subtract', 'divide']);
    expect(owners('PH-30-S04').sort()).toEqual(
      [
        'color-burn',
        'linear-burn',
        'color-dodge',
        'linear-dodge',
        'vivid-light',
        'linear-light',
        'pin-light',
        'hard-mix',
      ].sort()
    );
    // The ticket's 16 app modes are the 14 'existing' ones plus Color Burn and Color Dodge.
    expect(owners('existing')).toHaveLength(14);
    expect(BLEND_MODE_REGISTRY.filter((m) => m.canvasNative)).toHaveLength(16);
  });

  it('marks exactly the ticket Special 8 as special Fill semantics', () => {
    expect(
      BLEND_MODE_REGISTRY.filter((m) => m.fillSemantics === 'special')
        .map((m) => m.id)
        .sort()
    ).toEqual(
      [
        'color-burn',
        'linear-burn',
        'color-dodge',
        'linear-dodge',
        'vivid-light',
        'linear-light',
        'pin-light',
        'hard-mix',
      ].sort()
    );
  });

  it('is immutable', () => {
    expect(Object.isFrozen(BLEND_MODE_REGISTRY)).toBe(true);
    expect(BLEND_MODE_REGISTRY.every((m) => Object.isFrozen(m))).toBe(true);
  });

  it('only leaves formulas undefined for the S04-owned modes that are not Canvas-native', () => {
    const withoutFormula = BLEND_MODE_REGISTRY.filter((m) => m.blend === null).map((m) => m.id);
    expect(withoutFormula.sort()).toEqual(
      ['linear-burn', 'linear-dodge', 'vivid-light', 'linear-light', 'pin-light', 'hard-mix'].sort()
    );
    for (const mode of BLEND_MODE_REGISTRY.filter((m) => m.blend === null)) expect(mode.owner).toBe('PH-30-S04');
  });

  it('classifies separability and canvas-nativeness', () => {
    const nonSeparable = BLEND_MODE_REGISTRY.filter((m) => !m.separable).map((m) => m.id);
    expect(nonSeparable.sort()).toEqual(['color', 'darker-color', 'hue', 'lighter-color', 'luminosity', 'saturation']);
    for (const mode of BLEND_MODE_REGISTRY) {
      expect(mode.canvasNative).toBe(mode.canvasOperation !== null);
      expect(mode.channel !== null).toBe(mode.separable && mode.blend !== null);
    }
    for (const id of ['dissolve', 'darker-color', 'lighter-color', 'subtract', 'divide'] as const) {
      expect(getBlendMode(id).canvasNative).toBe(false);
    }
    expect(BLEND_MODE_REGISTRY.filter((m) => m.stochasticAlpha).map((m) => m.id)).toEqual(['dissolve']);
  });
});

describe('PSD key mapping', () => {
  it('matches the ag-psd table for every mode except Pass Through', () => {
    const agPsd = { ...toBlendMode } as Record<string, string>;
    delete agPsd.pass;
    expect(Object.keys(agPsd)).toHaveLength(27);
    for (const mode of BLEND_MODE_REGISTRY) {
      expect(agPsd[mode.psdKey], mode.id).toBe(mode.psdName);
    }
  });

  it('pins the keys the ticket calls out', () => {
    expect(getBlendMode('dissolve').psdKey).toBe('diss');
    expect(getBlendMode('darker-color').psdKey).toBe('dkCl');
    expect(getBlendMode('lighter-color').psdKey).toBe('lgCl');
    expect(getBlendMode('subtract').psdKey).toBe('fsub');
    expect(getBlendMode('divide').psdKey).toBe('fdiv');
  });

  it('looks modes up by key, name and canvas operation', () => {
    expect(findBlendModeByPsdKey('dkCl')?.id).toBe('darker-color');
    expect(findBlendModeByPsdKey('nope')).toBeUndefined();
    expect(findBlendModeByPsdName('lighter color')?.id).toBe('lighter-color');
    expect(findBlendModeByCanvasOperation('soft-light')?.id).toBe('soft-light');
    expect(findBlendModeByCanvasOperation('source-over')?.id).toBe('normal');
    expect(findBlendModeByCanvasOperation('xor')).toBeUndefined();
  });
});

describe('reconciliation with the existing layer blend modes', () => {
  it('describes every LAYER_BLEND_MODES entry identically (operation, label, PSD name)', () => {
    for (const existing of LAYER_BLEND_MODES) {
      const entry = findBlendModeByCanvasOperation(existing.value);
      expect(entry, existing.value).toBeDefined();
      expect(entry?.label).toBe(existing.label);
      expect(entry?.psdName).toBe(existing.psd);
    }
    expect(LAYER_BLEND_MODES).toHaveLength(BLEND_MODE_REGISTRY.filter((m) => m.canvasNative).length);
  });
});

describe('Subtract', () => {
  it('computes max(0, base - blend) per channel', () => {
    expectRgb(blend('subtract', [0.8, 0.5, 0.2], [0.3, 0.5, 0.9]), [0.5, 0, 0]);
  });

  it('has blend 0 as identity, blend 1 as black and floors at 0', () => {
    expect(subtractChannel(0.37, 0)).toBe(0.37);
    expect(subtractChannel(0.37, 1)).toBe(0);
    expect(subtractChannel(0, 0.5)).toBe(0);
    expect(subtractChannel(0.5, 0.5)).toBe(0);
  });
});

describe('Divide', () => {
  it('computes base / blend clamped to 1', () => {
    expectRgb(blend('divide', [0.2, 0.5, 0.8], [0.4, 0.5, 0.4]), [0.5, 1, 1]);
  });

  it('has blend 1 as identity', () => {
    expect(divideChannel(0.37, 1)).toBe(0.37);
  });

  it('with blend 0 yields white for a non-zero base and black for a zero base, never NaN or Infinity', () => {
    expect(divideChannel(0.5, 0)).toBe(1);
    expect(divideChannel(1e-9, 0)).toBe(1);
    expect(divideChannel(0, 0)).toBe(0);
    for (const value of [divideChannel(1, 0), divideChannel(0, 0), divideChannel(0.5, -0)]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  it('is continuous toward the blend-0 rule: tiny divisors already saturate for any real base', () => {
    expect(divideChannel(0.5, 1e-12)).toBe(1);
    expect(divideChannel(0, 1e-12)).toBe(0);
  });

  it('treats a negative or NaN blend as 0 and never leaves 0..1', () => {
    expect(divideChannel(0.5, -0.2)).toBe(1);
    expect(divideChannel(0.5, Number.NaN)).toBe(1);
    expect(divideChannel(Number.NaN, 0.5)).toBe(0);
    for (let b = 0; b <= 1; b += 0.05) {
      for (let s = 0; s <= 1; s += 0.05) {
        const out = divideChannel(b, s);
        expect(out).toBeGreaterThanOrEqual(0);
        expect(out).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('Darker Color / Lighter Color', () => {
  const dark: Rgb = [0.1, 0.1, 0.1];
  const light: Rgb = [0.9, 0.9, 0.9];

  it('picks the whole colour vector with lower / higher luminosity', () => {
    expect(blend('darker-color', light, dark)).toEqual(dark);
    expect(blend('darker-color', dark, light)).toEqual(dark);
    expect(blend('lighter-color', light, dark)).toEqual(light);
    expect(blend('lighter-color', dark, light)).toEqual(light);
  });

  it('never mixes channels, unlike Darken / Lighten', () => {
    // High red + low green/blue versus the mirror: Darken would mix, Darker Color returns one input.
    const a: Rgb = [0.9, 0.1, 0.1]; // lum = 0.3*0.9 + 0.59*0.1 + 0.11*0.1 = 0.34
    const b: Rgb = [0.1, 0.9, 0.1]; // lum = 0.03 + 0.531 + 0.011 = 0.572
    expect(blend('darker-color', a, b)).toEqual(a);
    expect(blend('darker-color', b, a)).toEqual(a);
    expect(blend('lighter-color', a, b)).toEqual(b);
    expect(blend('darken', a, b)).toEqual([0.1, 0.1, 0.1]);
    expect(blend('lighten', a, b)).toEqual([0.9, 0.9, 0.1]);
  });

  it('uses luminosity, not the channel sum or max', () => {
    // Same channel sum (1.2) but different luminosity: pure green is brighter than pure red-blue mix.
    const green: Rgb = [0, 1, 0.2];
    const redBlue: Rgb = [0.6, 0, 0.6];
    expect(lum(green)).toBeGreaterThan(lum(redBlue));
    expect(blend('darker-color', green, redBlue)).toEqual(redBlue);
    expect(blend('lighter-color', redBlue, green)).toEqual(green);
  });

  it('keeps the backdrop on a luminosity tie', () => {
    const base: Rgb = [0.5, 0.5, 0.5];
    const same: Rgb = [0.5, 0.5, 0.5];
    expect(darkerColorBlend(base, same)).toBe(base);
    expect(lighterColorBlend(base, same)).toBe(base);
  });

  it('has white / black as identity for Darker / Lighter respectively', () => {
    const c: Rgb = [0.2, 0.7, 0.4];
    expect(blend('darker-color', c, [1, 1, 1])).toEqual(c);
    expect(blend('lighter-color', c, [0, 0, 0])).toEqual(c);
    expect(blend('darker-color', c, [0, 0, 0])).toEqual([0, 0, 0]);
    expect(blend('lighter-color', c, [1, 1, 1])).toEqual([1, 1, 1]);
  });
});

describe('Dissolve', () => {
  it('is deterministic for a given pixel and seed, and independent of call order', () => {
    const first = dissolveHash(12, 34, 7);
    dissolveHash(1, 2, 3);
    dissolveHash(999, 999, 7);
    expect(dissolveHash(12, 34, 7)).toBe(first);
    expect(dissolveCoverage(0.5, 12, 34, 7)).toBe(dissolveCoverage(0.5, 12, 34, 7));
  });

  it('always returns a hash in [0, 1), including negative and large coordinates', () => {
    for (const [x, y] of [
      [0, 0],
      [-1, -1],
      [-5000, 123],
      [2 ** 31 - 1, 2 ** 31],
      [1e9, -1e9],
    ]) {
      const h = dissolveHash(x, y, 42);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
    }
  });

  it('is exact at the alpha extremes', () => {
    for (let i = 0; i < 2000; i++) {
      const x = i % 50;
      const y = Math.floor(i / 50);
      expect(dissolveCoverage(1, x, y)).toBe(1);
      expect(dissolveCoverage(0, x, y)).toBe(0);
      expect(dissolveCoverage(Number.NaN, x, y)).toBe(0);
    }
  });

  it('keeps a fraction of pixels close to alpha', () => {
    for (const alpha of [0.1, 0.4, 0.5, 0.9]) {
      let kept = 0;
      const size = 256;
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) kept += dissolveCoverage(alpha, x, y, 0);
      expect(kept / (size * size)).toBeCloseTo(alpha, 1);
      expect(Math.abs(kept / (size * size) - alpha)).toBeLessThan(0.01);
    }
  });

  it('is monotonic in alpha: a pixel kept at lower alpha is kept at higher alpha', () => {
    for (let i = 0; i < 4000; i++) {
      const x = i % 64;
      const y = Math.floor(i / 64);
      if (dissolveCoverage(0.3, x, y, 5) === 1) expect(dissolveCoverage(0.6, x, y, 5)).toBe(1);
    }
  });

  it('produces a different pattern for a different seed', () => {
    let differing = 0;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        if (dissolveCoverage(0.5, x, y, 1) !== dissolveCoverage(0.5, x, y, 2)) differing++;
      }
    }
    expect(differing).toBeGreaterThan(200);
  });

  it('gives the same pattern for the same document region however it is sampled (no pan/zoom dependence)', () => {
    const fullDocument = new Map<string, number>();
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 64; x++) fullDocument.set(`${x},${y}`, dissolveCoverage(0.5, x, y, 9));
    // A "panned" crop re-rendered later reads the same document coordinates, in a different order.
    for (let y = 63; y >= 20; y--) {
      for (let x = 63; x >= 30; x--) expect(dissolveCoverage(0.5, x, y, 9)).toBe(fullDocument.get(`${x},${y}`));
    }
  });

  it('rejects non-integer coordinates instead of flooring them', () => {
    expect(() => dissolveHash(1.5, 2)).toThrow(RangeError);
    expect(() => dissolveHash(1, Number.NaN)).toThrow(RangeError);
    expect(() => dissolveHash(Number.POSITIVE_INFINITY, 0)).toThrow(RangeError);
  });

  it('has Normal as its colour function', () => {
    expect(blend('dissolve', [0.1, 0.2, 0.3], [0.7, 0.8, 0.9])).toEqual([0.7, 0.8, 0.9]);
  });

  it('is not symmetric in x and y (no diagonal artefacts)', () => {
    let same = 0;
    for (let i = 0; i < 500; i++) if (dissolveHash(i, i + 1) === dissolveHash(i + 1, i)) same++;
    expect(same).toBe(0);
  });
});

describe('Canvas-native formulas (W3C Compositing Level 1)', () => {
  const b: Rgb = [0.25, 0.5, 0.75];
  const s: Rgb = [0.6, 0.2, 0.9];

  it('Normal returns the source and the simple separable modes match their definitions', () => {
    expect(blend('normal', b, s)).toEqual(s);
    expectRgb(blend('multiply', b, s), [0.15, 0.1, 0.675]);
    expectRgb(blend('screen', b, s), [0.7, 0.6, 0.975]);
    expectRgb(blend('darken', b, s), [0.25, 0.2, 0.75]);
    expectRgb(blend('lighten', b, s), [0.6, 0.5, 0.9]);
    expectRgb(blend('difference', b, s), [0.35, 0.3, 0.15]);
    expectRgb(blend('exclusion', b, s), [0.55, 0.5, 0.3]);
  });

  it('Overlay is Hard Light with the inputs swapped', () => {
    expect(blend('overlay', b, s)).toEqual(blend('hard-light', s, b));
    // base 0.25 < 0.5 -> multiply(2*0.25, 0.6) = 0.3
    expect(blend('overlay', b, s)[0]).toBeCloseTo(0.3, 10);
  });

  it('Color Dodge / Color Burn handle their zero and one corners', () => {
    expect(blend('color-dodge', [0, 0.5, 0.5], [1, 1, 0.5])).toEqual([0, 1, 1]);
    expect(blend('color-burn', [1, 0.5, 0.5], [0, 0, 0.5])).toEqual([1, 0, 0]);
  });

  it('Soft Light is neutral at source 0.5 and moves toward white above it', () => {
    expectRgb(blend('soft-light', [0.3, 0.6, 0.9], [0.5, 0.5, 0.5]), [0.3, 0.6, 0.9]);
    expect(blend('soft-light', [0.3, 0.3, 0.3], [0.9, 0.9, 0.9])[0]).toBeGreaterThan(0.3);
  });

  it('does not divide by zero on an all-equal grey outside 0..1', () => {
    // l === min < 0 and l === max > 1 both made the clip scale 0/0 or x/0 before the guard.
    expect(blend('luminosity', [-1, -1, -1], [-1, -1, -1])).toEqual([0, 0, 0]);
    expect(blend('color', [3, 3, 3], [2, 2, 2])).toEqual([1, 1, 1]);
  });

  it('Luminosity keeps the backdrop hue and takes the source luminosity', () => {
    const out = blend('luminosity', [0.8, 0.2, 0.2], [0.5, 0.5, 0.5]);
    expect(lum(out)).toBeCloseTo(0.5, 6);
    expect(out[0]).toBeGreaterThan(out[1]);
  });

  it('Color takes source chroma at the backdrop luminosity', () => {
    const out = blend('color', [0.5, 0.5, 0.5], [0.9, 0.1, 0.1]);
    expect(lum(out)).toBeCloseTo(0.5, 6);
    expect(out[0]).toBeGreaterThan(out[1]);
  });

  it('Hue and Saturation preserve the backdrop luminosity and stay within 0..1', () => {
    const base: Rgb = [0.7, 0.3, 0.2];
    const hue = blend('hue', base, [0.1, 0.8, 0.4]);
    const sat = blend('saturation', base, [0.1, 0.8, 0.4]);
    for (const out of [hue, sat]) {
      expect(lum(out)).toBeCloseTo(lum(base), 6);
      for (const channel of out) {
        expect(channel).toBeGreaterThanOrEqual(-1e-12);
        expect(channel).toBeLessThanOrEqual(1 + 1e-12);
      }
    }
  });

  it('Hue / Saturation of a grey source or backdrop degrade without NaN', () => {
    const grey: Rgb = [0.4, 0.4, 0.4];
    for (const out of [blend('hue', [0.9, 0.2, 0.2], grey), blend('saturation', grey, [0.9, 0.2, 0.2])]) {
      for (const channel of out) expect(Number.isFinite(channel)).toBe(true);
    }
    // A grey source has zero saturation, so Hue collapses to a grey at the backdrop luminosity.
    const l = lum([0.9, 0.2, 0.2]);
    expectRgb(blend('hue', [0.9, 0.2, 0.2], grey), [l, l, l]);
    // A grey backdrop has no hue to recolour, so Saturation stays grey at the backdrop luminosity.
    expectRgb(blend('saturation', grey, [0.9, 0.2, 0.2]), [0.4, 0.4, 0.4]);
  });

  it('every defined formula returns finite values in 0..1 over a sampled grid', () => {
    const steps = [0, 0.25, 0.5, 0.75, 1];
    for (const mode of BLEND_MODE_REGISTRY) {
      if (!mode.blend) continue;
      for (const r of steps) {
        for (const g of steps) {
          for (const bl of steps) {
            for (const sr of steps) {
              const out = mode.blend([r, g, bl], [sr, bl, g]);
              for (const channel of out) {
                expect(Number.isFinite(channel), mode.id).toBe(true);
                expect(channel, mode.id).toBeGreaterThanOrEqual(-1e-9);
                expect(channel, mode.id).toBeLessThanOrEqual(1 + 1e-9);
              }
            }
          }
        }
      }
    }
  });

  it('getBlendMode throws for unknown ids instead of returning undefined as a descriptor', () => {
    expect(() => getBlendMode('nope' as never)).toThrow(RangeError);
    expect(getBlendMode('normal').id).toBe('normal');
  });
});
