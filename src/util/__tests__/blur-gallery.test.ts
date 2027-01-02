import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  blurWithRadiusField,
  fieldBlur,
  fieldBlurRadiusField,
  highlightGain,
  irisBlur,
  irisBlurRadiusField,
  linearToSrgb8,
  MAX_BLUR_PIXELS,
  MAX_BLUR_RADIUS,
  MAX_HIGHLIGHT_AMOUNT,
  pathBlur,
  spinBlur,
  srgb8ToLinear,
  tiltShift,
  tiltShiftRadiusField,
  type BlurImage,
  type BlurOptions,
} from '../blur-gallery.ts';

type Rgba = readonly [number, number, number, number];

function make(width: number, height: number, fn: (x: number, y: number) => Rgba): BlurImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = fn(x, y);
      data.set(c, (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

function px(img: BlurImage, x: number, y: number): number[] {
  const o = (y * img.width + x) * 4;
  return Array.from(img.data.subarray(o, o + 4));
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function noise(width: number, height: number, seed: number, alpha = true): BlurImage {
  const rnd = mulberry32(seed);
  return make(width, height, () => [
    Math.floor(rnd() * 256),
    Math.floor(rnd() * 256),
    Math.floor(rnd() * 256),
    alpha ? Math.floor(rnd() * 256) : 255,
  ]);
}

function uniform(width: number, height: number, r: number): Float32Array {
  return new Float32Array(width * height).fill(r);
}

function equalBytes(a: BlurImage, b: BlurImage): boolean {
  if (a.data.length !== b.data.length) return false;
  for (let i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) return false;
  return true;
}

describe('colour helpers', () => {
  it('sRGB encode(decode(v)) is the identity for all 256 values', () => {
    for (let v = 0; v < 256; v++) expect(linearToSrgb8(srgb8ToLinear(v))).toBe(v);
  });

  it('clamps out-of-range linear values', () => {
    expect(linearToSrgb8(-1)).toBe(0);
    expect(linearToSrgb8(NaN)).toBe(0);
    expect(linearToSrgb8(2)).toBe(255);
  });
});

describe('highlightGain', () => {
  it('is 1 at or below the threshold, 1 + amount at luminance 1, monotonic and bounded', () => {
    expect(highlightGain(0.5, 4, 0.5)).toBe(1);
    expect(highlightGain(0, 4, 0.5)).toBe(1);
    expect(highlightGain(1, 4, 0.5)).toBe(5);
    let prev = 1;
    for (let i = 0; i <= 100; i++) {
      const g = highlightGain(i / 100, 4, 0.3);
      expect(g).toBeGreaterThanOrEqual(prev);
      expect(g).toBeLessThanOrEqual(5);
      prev = g;
    }
  });

  it('amount 0 is exactly 1 and threshold 1 only boosts luminance 1', () => {
    expect(highlightGain(1, 0, 0.5)).toBe(1);
    expect(highlightGain(0.99, 4, 1)).toBe(1);
    expect(highlightGain(1, 4, 1)).toBe(5);
  });
});

describe('radius field generators', () => {
  it('field pins: exact at pins, constant for one pin, zeros for none, within [min, max] between', () => {
    expect(Array.from(fieldBlurRadiusField(4, 3, { pins: [] })).every((v) => v === 0)).toBe(true);
    expect(Array.from(fieldBlurRadiusField(4, 3, { pins: [{ x: 1, y: 1, radius: 7 }] })).every((v) => v === 7)).toBe(
      true
    );
    const f = fieldBlurRadiusField(21, 5, {
      pins: [
        { x: 0, y: 2, radius: 2 },
        { x: 20, y: 2, radius: 12 },
      ],
    });
    expect(f[2 * 21 + 0]).toBe(2);
    expect(f[2 * 21 + 20]).toBe(12);
    for (const v of f) {
      expect(v).toBeGreaterThanOrEqual(2);
      expect(v).toBeLessThanOrEqual(12);
    }
    let prev = -1;
    for (let x = 0; x < 21; x++) {
      expect(f[2 * 21 + x]).toBeGreaterThanOrEqual(prev);
      prev = f[2 * 21 + x];
    }
  });

  it('clamps radii to MAX_BLUR_RADIUS and rejects bad parameters', () => {
    const f = fieldBlurRadiusField(2, 2, { pins: [{ x: 0, y: 0, radius: 1000 }] });
    expect(f[0]).toBe(MAX_BLUR_RADIUS);
    expect(() => fieldBlurRadiusField(2, 2, { pins: [{ x: NaN, y: 0, radius: 1 }] })).toThrow(RangeError);
    expect(() => fieldBlurRadiusField(2, 2, { pins: [], power: 0 })).toThrow(RangeError);
    expect(() => irisBlurRadiusField(4, 4, { cx: 2, cy: 2, rx: 0, ry: 1, radius: 3 })).toThrow(RangeError);
    expect(() => tiltShiftRadiusField(0, 4, { cx: 0, cy: 0, focusHalfWidth: 1, radius: 3 })).toThrow(RangeError);
  });

  it('iris: zero inside the ellipse, rising monotonically outside, capped at radius', () => {
    const f = irisBlurRadiusField(61, 41, { cx: 30, cy: 20, rx: 15, ry: 8, radius: 9, feather: 0.5 });
    expect(f[20 * 61 + 30]).toBe(0);
    expect(f[20 * 61 + 45]).toBe(0);
    expect(f[28 * 61 + 30]).toBe(0);
    let prev = 0;
    for (let x = 45; x < 61; x++) {
      expect(f[20 * 61 + x]).toBeGreaterThanOrEqual(prev);
      prev = f[20 * 61 + x];
    }
    expect(f[20 * 61 + 60]).toBe(9);
    expect(f[0]).toBe(9);
  });

  it('iris angle rotates the ellipse', () => {
    const a = irisBlurRadiusField(41, 41, { cx: 20, cy: 20, rx: 15, ry: 4, radius: 5, feather: 0 });
    const b = irisBlurRadiusField(41, 41, { cx: 20, cy: 20, rx: 15, ry: 4, radius: 5, feather: 0, angleDeg: 90 });
    expect(a[20 * 41 + 32]).toBe(0);
    expect(a[32 * 41 + 20]).toBe(5);
    expect(b[20 * 41 + 32]).toBe(5);
    expect(b[32 * 41 + 20]).toBe(0);
  });

  it('iris: a positive angle turns the first semi-axis towards +y (clockwise on screen, y down)', () => {
    // At 45 degrees the 20 px axis runs along (1, 1): (+13, +13) is inside, (+13, -13) is far outside.
    const f = irisBlurRadiusField(101, 101, { cx: 50, cy: 50, rx: 20, ry: 8, radius: 10, angleDeg: 45, feather: 0 });
    expect(f[63 * 101 + 63]).toBe(0);
    expect(f[37 * 101 + 63]).toBe(10);
    expect(f[37 * 101 + 37]).toBe(0);
    expect(f[63 * 101 + 37]).toBe(10);
  });

  it('iris: the rise outside the ellipse is a smoothstep of (t - 1) / feather', () => {
    // Circle of radius 20, feather 0.5, radius 16: t = 1.1 -> smoothstep(0.2), t = 1.25 -> smoothstep(0.5).
    const f = irisBlurRadiusField(101, 101, { cx: 50, cy: 50, rx: 20, ry: 20, radius: 16, feather: 0.5 });
    const smooth = (x: number): number => x * x * (3 - 2 * x);
    expect(f[50 * 101 + 72]).toBeCloseTo(16 * smooth(0.2), 4); // a linear ramp would give 3.2
    expect(f[50 * 101 + 73]).toBeCloseTo(16 * smooth(0.3), 4);
    expect(f[50 * 101 + 75]).toBeCloseTo(8, 4);
    expect(f[50 * 101 + 80]).toBe(16);
  });

  it('tilt-shift: a positive angle runs the band along (cos a, sin a), and the rise is a smoothstep over transition', () => {
    const t = tiltShiftRadiusField(101, 101, { cx: 50, cy: 50, angleDeg: 45, focusHalfWidth: 5, radius: 10 });
    expect(t[60 * 101 + 60]).toBe(0); // (+10, +10) is on the band axis
    expect(t[40 * 101 + 60]).toBe(10); // (+10, -10) is 14 px off it
    const f = tiltShiftRadiusField(41, 101, { cx: 20, cy: 50, focusHalfWidth: 5, transition: 20, radius: 16 });
    const smooth = (x: number): number => x * x * (3 - 2 * x);
    expect(f[(55 + 5) * 41]).toBeCloseTo(16 * smooth(0.25), 4);
    expect(f[(55 + 10) * 41]).toBeCloseTo(8, 4); // half way through the transition; ignoring it would give 16
    expect(f[(55 + 20) * 41]).toBe(16);
  });

  it('tilt-shift: sharp band, symmetric rise, angle rotates the band', () => {
    const f = tiltShiftRadiusField(20, 41, { cx: 10, cy: 20, focusHalfWidth: 5, transition: 10, radius: 8 });
    for (let y = 15; y <= 25; y++) expect(f[y * 20 + 3]).toBe(0);
    expect(f[40 * 20]).toBe(8);
    expect(f[0]).toBe(8);
    expect(f[(20 + 8) * 20]).toBeGreaterThan(0);
    expect(f[(20 + 8) * 20]).toBeCloseTo(f[(20 - 8) * 20], 5);
    const g = tiltShiftRadiusField(41, 41, { cx: 20, cy: 20, angleDeg: 90, focusHalfWidth: 3, radius: 6 });
    expect(g[0 * 41 + 20]).toBe(0);
    expect(g[40 * 41 + 20]).toBe(0);
    expect(g[20 * 41 + 30]).toBe(6);
  });
});

describe('disc gather kernel', () => {
  const SIZE = 21;
  const dot = make(SIZE, SIZE, (x, y) => (x === 10 && y === 10 ? [255, 255, 255, 255] : [0, 0, 0, 255]));

  it('R = 5 spreads a dot to a flat 81-pixel disc, not a Gaussian; 1/81 in linear light', () => {
    const out = blurWithRadiusField(dot, uniform(SIZE, SIZE, 5), { colorSpace: 'linear' });
    const expected = linearToSrgb8(1 / 81);
    let lit = 0;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const v = px(out, x, y)[0];
        const inside = (x - 10) ** 2 + (y - 10) ** 2 <= 25;
        expect(v).toBe(inside ? expected : 0);
        if (v > 0) lit++;
      }
    }
    expect(lit).toBe(81);
    expect(expected).toBe(29);
  });

  it('gamma-encoded averaging gives a different (darker) peak than linear light', () => {
    const lin = blurWithRadiusField(dot, uniform(SIZE, SIZE, 5), { colorSpace: 'linear' });
    const enc = blurWithRadiusField(dot, uniform(SIZE, SIZE, 5), { colorSpace: 'srgb' });
    expect(px(enc, 10, 10)[0]).toBe(Math.round(255 / 81));
    expect(px(enc, 10, 10)[0]).toBeLessThan(px(lin, 10, 10)[0]);
  });

  it('dot peak is non-increasing with uniform radius (taps 1, 5, 13, 29, 49, 81)', () => {
    const taps = [1, 5, 13, 29, 49, 81];
    let prev = 256;
    taps.forEach((n, r) => {
      const out = blurWithRadiusField(dot, uniform(SIZE, SIZE, r), { colorSpace: 'srgb' });
      const peak = px(out, 10, 10)[0];
      expect(peak).toBe(Math.round(255 / n));
      expect(peak).toBeLessThanOrEqual(prev);
      prev = peak;
    });
  });

  it('zero radius field is an exact identity, and radii below 1 px are too', () => {
    const img = noise(17, 13, 1);
    expect(equalBytes(blurWithRadiusField(img, uniform(17, 13, 0)), img)).toBe(true);
    expect(equalBytes(blurWithRadiusField(img, uniform(17, 13, 0.99)), img)).toBe(true);
    expect(equalBytes(blurWithRadiusField(img, uniform(17, 13, 0), { highlight: { amount: 9 } }), img)).toBe(true);
    expect(equalBytes(tiltShift(img, { cx: 8, cy: 6, focusHalfWidth: 3, radius: 0 }), img)).toBe(true);
    expect(equalBytes(irisBlur(img, { cx: 8, cy: 6, rx: 3, ry: 3, radius: 0 }), img)).toBe(true);
    expect(equalBytes(fieldBlur(img, { pins: [{ x: 3, y: 3, radius: 0 }] }), img)).toBe(true);
    expect(equalBytes(spinBlur(img, { cx: 8, cy: 6, angleDeg: 0 }), img)).toBe(true);
    expect(
      equalBytes(
        pathBlur(img, {
          points: [
            { x: 0, y: 0 },
            { x: 16, y: 0 },
          ],
          length: 0,
        }),
        img
      )
    ).toBe(true);
  });

  it('does not modify the input', () => {
    const img = noise(12, 12, 2);
    const copy = new Uint8ClampedArray(img.data);
    blurWithRadiusField(img, uniform(12, 12, 4), { highlight: { amount: 4 } });
    expect(Array.from(img.data)).toEqual(Array.from(copy));
  });

  it('in-focus pixels are untouched under iris and tilt-shift, other pixels change', () => {
    const img = noise(48, 48, 3, false);
    const iris = irisBlur(img, { cx: 24, cy: 24, rx: 10, ry: 10, radius: 6, feather: 0.4 });
    const tilt = tiltShift(img, { cx: 24, cy: 24, focusHalfWidth: 6, transition: 8, radius: 6 });
    let irisChanged = 0;
    let tiltChanged = 0;
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 48; x++) {
        const inIris = (x - 24) ** 2 + (y - 24) ** 2 <= 100;
        const inTilt = Math.abs(y - 24) <= 6;
        if (inIris) expect(px(iris, x, y)).toEqual(px(img, x, y));
        else if (px(iris, x, y).join() !== px(img, x, y).join()) irisChanged++;
        if (inTilt) expect(px(tilt, x, y)).toEqual(px(img, x, y));
        else if (px(tilt, x, y).join() !== px(img, x, y).join()) tiltChanged++;
      }
    }
    expect(irisChanged).toBeGreaterThan(500);
    expect(tiltChanged).toBeGreaterThan(500);
  });

  it('blur strength is monotonic with the radius field across a step edge', () => {
    // Vertically uniform step edge; horizontal bands of radius 0, 1, 2, 4, 8. The pixel left of
    // the edge climbs toward 50% white as its radius grows, the pixel right of it falls toward
    // 50%. (A hard integer disc is not monotonic for every fractional step, so the radii double.)
    const w = 40;
    const h = 40;
    const radii = [0, 1, 2, 4, 8];
    const step = make(w, h, (x) => (x < 20 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const field = new Float32Array(w * h);
    radii.forEach((r, band) => field.fill(r, band * 8 * w, (band + 1) * 8 * w));
    const out = blurWithRadiusField(step, field, { colorSpace: 'srgb', protectSharp: false });
    let left = -1;
    let right = 256;
    radii.forEach((_r, band) => {
      const y = band * 8 + 4;
      const l = px(out, 19, y)[0];
      const rr = px(out, 20, y)[0];
      expect(l).toBeGreaterThanOrEqual(left);
      expect(rr).toBeLessThanOrEqual(right);
      if (band > 0) {
        expect(l).toBeGreaterThan(left);
        expect(rr).toBeLessThan(right);
      }
      left = l;
      right = rr;
    });
    expect(px(out, 19, 4)[0]).toBe(0);
    expect(px(out, 20, 4)[0]).toBe(255);
  });

  it('noise variance falls as the uniform radius doubles', () => {
    const img = noise(40, 40, 11, false);
    const variance = (r: number): number => {
      const out = blurWithRadiusField(img, uniform(40, 40, r), { colorSpace: 'srgb' });
      let sum = 0;
      let sq = 0;
      const n = 40 * 40;
      for (let i = 0; i < n; i++) {
        const v = out.data[i * 4];
        sum += v;
        sq += v * v;
      }
      return sq / n - (sum / n) ** 2;
    };
    const v = [0, 1, 2, 4, 8, 16].map(variance);
    for (let i = 1; i < v.length; i++) expect(v[i]).toBeLessThan(v[i - 1]);
  });

  it('a constant image is invariant for every operation, colour space, alpha and boost', () => {
    const colours: Rgba[] = [
      [200, 30, 90, 255],
      [17, 250, 3, 128],
      [255, 255, 255, 255],
      [0, 0, 0, 255],
      [90, 90, 90, 1],
    ];
    const optionSets: BlurOptions[] = [
      {},
      { colorSpace: 'srgb' },
      { highlight: { amount: 6, threshold: 0.2 } },
      { colorSpace: 'srgb', highlight: { amount: 12 }, protectSharp: false },
    ];
    for (const c of colours) {
      const img = make(23, 19, () => c);
      for (const o of optionSets) {
        const ops: BlurImage[] = [
          fieldBlur(
            img,
            {
              pins: [
                { x: 2, y: 2, radius: 3 },
                { x: 20, y: 15, radius: 9 },
              ],
            },
            o
          ),
          irisBlur(img, { cx: 11, cy: 9, rx: 4, ry: 3, radius: 7, angleDeg: 30 }, o),
          tiltShift(img, { cx: 11, cy: 9, angleDeg: 20, focusHalfWidth: 2, transition: 6, radius: 8 }, o),
          spinBlur(img, { cx: 11, cy: 9, angleDeg: 80 }, o),
          pathBlur(
            img,
            {
              points: [
                { x: 0, y: 0 },
                { x: 22, y: 18 },
              ],
              length: 11,
              influence: 30,
            },
            o
          ),
        ];
        for (const out of ops) expect(equalBytes(out, img)).toBe(true);
      }
    }
  });

  it('highlight boost brightens the bokeh around a bright pixel, stays bounded, and amount 0 is a plain blur', () => {
    const bg: Rgba = [20, 20, 20, 255];
    const img = make(21, 21, (x, y) => ((x === 10 && y === 10) || (x === 12 && y === 9) ? [255, 255, 255, 255] : bg));
    const field = uniform(21, 21, 4);
    const plain = blurWithRadiusField(img, field);
    const zero = blurWithRadiusField(img, field, { highlight: { amount: 0 } });
    const boosted = blurWithRadiusField(img, field, { highlight: { amount: 8, threshold: 0.5 } });
    expect(equalBytes(plain, zero)).toBe(true);
    let sumPlain = 0;
    let sumBoost = 0;
    for (let i = 0; i < plain.data.length; i += 4) {
      sumPlain += plain.data[i];
      sumBoost += boosted.data[i];
      expect(boosted.data[i]).toBeGreaterThanOrEqual(plain.data[i]);
      expect(boosted.data[i]).toBeGreaterThanOrEqual(20);
      expect(boosted.data[i]).toBeLessThanOrEqual(255);
    }
    expect(sumBoost).toBeGreaterThan(sumPlain);
    expect(px(boosted, 10, 10)[0]).toBeGreaterThan(px(plain, 10, 10)[0]);
    // Larger amount never dims.
    const more = blurWithRadiusField(img, field, { highlight: { amount: 16, threshold: 0.5 } });
    for (let i = 0; i < boosted.data.length; i += 4) expect(more.data[i]).toBeGreaterThanOrEqual(boosted.data[i]);
  });

  it('highlight boost leaves a dark image unchanged relative to a plain blur', () => {
    const img = noise(15, 15, 5, false);
    // Squash everything below the threshold: gain is 1 everywhere, so the result equals a plain blur.
    const dark = make(15, 15, (x, y) => {
      const o = (y * 15 + x) * 4;
      return [img.data[o] >> 3, img.data[o + 1] >> 3, img.data[o + 2] >> 3, 255];
    });
    const f = uniform(15, 15, 3);
    expect(
      equalBytes(
        blurWithRadiusField(dark, f, { highlight: { amount: 20, threshold: 0.5 } }),
        blurWithRadiusField(dark, f)
      )
    ).toBe(true);
  });

  it('clamps an oversized highlight amount instead of overflowing', () => {
    const img = noise(11, 11, 6, false);
    const f = uniform(11, 11, 3);
    const a = blurWithRadiusField(img, f, { highlight: { amount: MAX_HIGHLIGHT_AMOUNT } });
    const b = blurWithRadiusField(img, f, { highlight: { amount: 1e9 } });
    const c = blurWithRadiusField(img, f, { highlight: { amount: NaN } });
    expect(equalBytes(a, b)).toBe(true);
    expect(equalBytes(c, blurWithRadiusField(img, f))).toBe(true);
  });

  it('foreground-bleed guard: a sharp subject leaves no halo in the blurred background', () => {
    const w = 30;
    const h = 20;
    const img = make(w, h, (x) => (x < 12 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
    const field = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 12; x < w; x++) field[y * w + x] = 4;
    const guarded = blurWithRadiusField(img, field, { colorSpace: 'srgb' });
    const open = blurWithRadiusField(img, field, { colorSpace: 'srgb', protectSharp: false });
    let maxGuardedRed = 0;
    let maxOpenRed = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 12; x < w; x++) {
        maxGuardedRed = Math.max(maxGuardedRed, px(guarded, x, y)[0]);
        maxOpenRed = Math.max(maxOpenRed, px(open, x, y)[0]);
      }
      for (let x = 0; x < 12; x++) expect(px(guarded, x, y)).toEqual([255, 0, 0, 255]);
    }
    expect(maxGuardedRed).toBe(0);
    expect(maxOpenRed).toBeGreaterThan(60);
  });

  it('the guard is a no-op for a uniform radius field', () => {
    const img = noise(16, 16, 7);
    const f = uniform(16, 16, 3.5);
    expect(equalBytes(blurWithRadiusField(img, f), blurWithRadiusField(img, f, { protectSharp: false }))).toBe(true);
  });

  it('alpha: transparent pixels do not tint colour; alpha is the mean over taps', () => {
    const img = make(9, 1, (x) => (x === 4 ? [200, 40, 40, 255] : [0, 255, 0, 0]));
    const out = blurWithRadiusField(img, uniform(9, 1, 2), { colorSpace: 'srgb', protectSharp: false });
    // Radius 2 in a 1-row image: taps are dx in -2..2, 5 of them.
    expect(px(out, 4, 0)).toEqual([200, 40, 40, Math.round(255 / 5)]);
    expect(px(out, 2, 0)).toEqual([200, 40, 40, Math.round(255 / 5)]);
    expect(px(out, 0, 0)).toEqual([0, 255, 0, 0]);
    // Fully transparent image keeps its source RGB.
    const clear = make(6, 6, () => [12, 34, 56, 0]);
    expect(equalBytes(blurWithRadiusField(clear, uniform(6, 6, 3)), clear)).toBe(true);
  });

  it('rejects mismatched buffers and oversize input', () => {
    const img = noise(4, 4, 8);
    expect(() => blurWithRadiusField(img, new Float32Array(3))).toThrow(RangeError);
    expect(() => blurWithRadiusField({ width: 4, height: 4, data: new Uint8Array(10) }, uniform(4, 4, 1))).toThrow(
      RangeError
    );
    expect(() => blurWithRadiusField({ width: 0, height: 4, data: new Uint8Array(0) }, new Float32Array(0))).toThrow(
      RangeError
    );
    expect(() =>
      blurWithRadiusField({ width: 1 << 14, height: 1 << 14, data: new Uint8Array(0) }, new Float32Array(0))
    ).toThrow(RangeError);
  });

  it('enforces the 32 Mpx cap itself, before the data length is looked at', () => {
    expect(MAX_BLUR_PIXELS).toBe(1 << 25);
    const over = { width: 8192, height: 4097, data: new Uint8Array(0) }; // 33,562,624 pixels
    expect(() => blurWithRadiusField(over, new Float32Array(0))).toThrow(/pixel cap/);
    expect(() => spinBlur(over, { cx: 0, cy: 0, angleDeg: 10 })).toThrow(/pixel cap/);
    expect(() => pathBlur(over, { points: [], length: 1 })).toThrow(/pixel cap/);
    expect(() => fieldBlurRadiusField(8192, 4097, { pins: [] })).toThrow(/pixel cap/);
    expect(() => irisBlurRadiusField(8192, 4097, { cx: 0, cy: 0, rx: 1, ry: 1, radius: 1 })).toThrow(/pixel cap/);
    expect(() => tiltShiftRadiusField(8192, 4097, { cx: 0, cy: 0, focusHalfWidth: 1, radius: 1 })).toThrow(/pixel cap/);
    // Exactly at the cap the size is accepted, so the (empty) data is what gets refused.
    const atCap = { width: MAX_BLUR_PIXELS, height: 1, data: new Uint8Array(0) };
    expect(() => blurWithRadiusField(atCap, new Float32Array(0))).toThrow(/does not match/);
  });

  it('NaN and negative radii count as 0; oversized radii clamp to MAX_BLUR_RADIUS', () => {
    const img = noise(9, 9, 9);
    const bad = new Float32Array(81).fill(NaN);
    bad[0] = -5;
    expect(equalBytes(blurWithRadiusField(img, bad), img)).toBe(true);
    const a = blurWithRadiusField(img, uniform(9, 9, MAX_BLUR_RADIUS));
    const b = blurWithRadiusField(img, uniform(9, 9, 1e6));
    expect(equalBytes(a, b)).toBe(true);
  });

  it('is deterministic and independent of the buffer type', () => {
    const img = noise(24, 24, 10);
    const o: BlurOptions = { highlight: { amount: 5 } };
    const a = irisBlur(img, { cx: 12, cy: 12, rx: 5, ry: 4, radius: 6, angleDeg: 15 }, o);
    const b = irisBlur(img, { cx: 12, cy: 12, rx: 5, ry: 4, radius: 6, angleDeg: 15 }, o);
    const u8 = irisBlur(
      { ...img, data: new Uint8Array(img.data) },
      { cx: 12, cy: 12, rx: 5, ry: 4, radius: 6, angleDeg: 15 },
      o
    );
    expect(equalBytes(a, b)).toBe(true);
    expect(equalBytes(a, u8)).toBe(true);
    const s1 = spinBlur(img, { cx: 12, cy: 12, angleDeg: 40 }, o);
    const s2 = spinBlur(img, { cx: 12, cy: 12, angleDeg: 40 }, o);
    expect(equalBytes(s1, s2)).toBe(true);
    const path = {
      points: [
        { x: 1, y: 2 },
        { x: 20, y: 9 },
        { x: 5, y: 22 },
      ],
      length: 9,
      influence: 14,
    };
    expect(equalBytes(pathBlur(img, path, o), pathBlur(img, path, o))).toBe(true);
  });

  describe('brute-force oracle on tiny images', () => {
    const decode = (v: number, linear: boolean): number => {
      const c = v / 255;
      if (!linear) return c;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const encode = (v: number, linear: boolean): number => {
      const c = Math.min(1, Math.max(0, v));
      const e = linear ? (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055) : c;
      return Math.round(e * 255);
    };
    const gain = (l: number, amount: number, th: number): number => {
      if (amount <= 0 || l <= th) return 1;
      const t = th >= 1 ? 1 : Math.min(1, (l - th) / (1 - th));
      return 1 + amount * (t * t * (3 - 2 * t));
    };

    function oracle(
      img: BlurImage,
      field: Float32Array,
      linear: boolean,
      amount: number,
      th: number,
      guard: boolean
    ): number[] {
      const { width: w, height: h, data } = img;
      const out: number[] = [];
      for (let py = 0; py < h; py++) {
        for (let px0 = 0; px0 < w; px0++) {
          const r = field[py * w + px0];
          const p = (py * w + px0) * 4;
          if (r < 1) {
            out.push(data[p], data[p + 1], data[p + 2], data[p + 3]);
            continue;
          }
          let wt = 0;
          const acc = [0, 0, 0];
          let alpha = 0;
          let n = 0;
          for (let qy = 0; qy < h; qy++) {
            for (let qx = 0; qx < w; qx++) {
              const d2 = (qx - px0) ** 2 + (qy - py) ** 2;
              const rq = field[qy * w + qx];
              if (d2 > r * r) continue;
              if (guard && d2 > rq * rq) continue;
              n++;
              const q = (qy * w + qx) * 4;
              alpha += data[q + 3];
              const lin = [0, 1, 2].map((c) => decode(data[q + c], linear));
              const l = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
              const weight = (data[q + 3] / 255) * gain(l, amount, th);
              wt += weight;
              for (let c = 0; c < 3; c++) acc[c] += weight * lin[c];
            }
          }
          const rgb = wt > 0 ? acc.map((v) => encode(v / wt, linear)) : [data[p], data[p + 1], data[p + 2]];
          out.push(rgb[0], rgb[1], rgb[2], Math.round(alpha / n));
        }
      }
      return out;
    }

    it('matches a naive reference over random images, fields and option sets', () => {
      const rnd = mulberry32(1234);
      for (let trial = 0; trial < 12; trial++) {
        const w = 3 + Math.floor(rnd() * 6);
        const h = 3 + Math.floor(rnd() * 6);
        const img = noise(w, h, 100 + trial, trial % 2 === 0);
        const field = new Float32Array(w * h);
        for (let i = 0; i < field.length; i++) field[i] = Math.fround(rnd() * 4);
        const linear = trial % 3 !== 0;
        const amount = trial % 4 === 0 ? 0 : 1 + rnd() * 6;
        const th = rnd() * 0.8;
        const guard = trial % 5 !== 0;
        const got = blurWithRadiusField(img, field, {
          colorSpace: linear ? 'linear' : 'srgb',
          highlight: { amount, threshold: th },
          protectSharp: guard,
        });
        const want = oracle(img, field, linear, amount, th, guard);
        for (let i = 0; i < want.length; i++) {
          expect(Math.abs(got.data[i] - want[i])).toBeLessThanOrEqual(1);
        }
      }
    });
  });
});

describe('spinBlur', () => {
  it('preserves the centre pixel bit-exactly and changes pixels away from it', () => {
    const img = noise(31, 31, 20);
    const out = spinBlur(img, { cx: 15, cy: 15, angleDeg: 60 });
    expect(px(out, 15, 15)).toEqual(px(img, 15, 15));
    expect(px(out, 24, 15)).not.toEqual(px(img, 24, 15));
  });

  it('leaves a rotationally symmetric image nearly unchanged and blurs a radial pattern tangentially', () => {
    const rings = make(41, 41, (x, y) => {
      const v = Math.round(128 + 100 * Math.sin(Math.hypot(x - 20, y - 20) * 0.7));
      return [v, v, v, 255];
    });
    const out = spinBlur(rings, { cx: 20, cy: 20, angleDeg: 90 }, { colorSpace: 'srgb' });
    let maxDiff = 0;
    for (let i = 0; i < rings.data.length; i += 4) maxDiff = Math.max(maxDiff, Math.abs(out.data[i] - rings.data[i]));
    expect(maxDiff).toBeLessThan(25);

    const spokes = make(41, 41, (x, y) => {
      const v = Math.sin(Math.atan2(y - 20, x - 20) * 12) > 0 ? 255 : 0;
      return [v, v, v, 255];
    });
    const blurred = spinBlur(spokes, { cx: 20, cy: 20, angleDeg: 90 }, { colorSpace: 'srgb' });
    const variance = (img: BlurImage): number => {
      let s = 0;
      let n = 0;
      for (let y = 5; y < 36; y++) {
        for (let x = 5; x < 36; x++) {
          if (Math.hypot(x - 20, y - 20) < 12) continue;
          const v = img.data[(y * 41 + x) * 4] - 127.5;
          s += v * v;
          n++;
        }
      }
      return s / n;
    };
    expect(variance(blurred)).toBeLessThan(variance(spokes) * 0.5);
  });

  it('a larger angle blurs at least as much on a spoke pattern', () => {
    const spokes = make(41, 41, (x, y) => {
      const v = Math.sin(Math.atan2(y - 20, x - 20) * 8) > 0 ? 255 : 0;
      return [v, v, v, 255];
    });
    const dev = (angle: number): number => {
      const o = spinBlur(spokes, { cx: 20, cy: 20, angleDeg: angle }, { colorSpace: 'srgb' });
      let s = 0;
      for (let y = 5; y < 36; y++) for (let x = 5; x < 36; x++) s += (o.data[(y * 41 + x) * 4] - 127.5) ** 2;
      return s;
    };
    expect(dev(10)).toBeGreaterThanOrEqual(dev(30));
    expect(dev(30)).toBeGreaterThanOrEqual(dev(90));
  });
});

describe('spinBlur geometry', () => {
  const c = 20;
  const white: Rgba = [255, 255, 255, 255];
  const black: Rgba = [0, 0, 0, 255];
  const dotAt = (dx: number, dy = 0): BlurImage =>
    make(41, 41, (x, y) => (x === c + dx && y === c + dy ? white : black));
  const srgb: BlurOptions = { colorSpace: 'srgb' };

  it('sweeps angleDeg in total with 2m + 1 equal taps, m = floor(rho * angle / 2), and nothing beyond the arc', () => {
    const out = spinBlur(dotAt(10), { cx: c, cy: c, angleDeg: 60 }, srgb);
    // rho = 10 and 60 degrees: m = floor(5.23) = 5, so 11 taps and only the pixel itself hits the dot.
    expect(px(out, c + 10, c)[0]).toBe(Math.round(255 / 11));
    // The arc through a pixel spans +-30 degrees: 18 degrees away reaches the dot, 45 degrees does not.
    expect(px(out, c + 9, c + 3)[0]).toBeGreaterThan(0);
    expect(px(out, c + 7, c + 7)[0]).toBe(0);
    expect(px(out, c + 5, c + 8)[0]).toBe(0); // 58 degrees away
    // Mirror: the same holds on the other side of the dot.
    expect(px(out, c + 9, c - 3)[0]).toBe(px(out, c + 9, c + 3)[0]);
    expect(px(out, c + 7, c - 7)[0]).toBe(0);
  });

  it('copies a pixel whose half arc rho * angle / 2 is under 1 px bit-exactly', () => {
    // rho = 4 and 17 degrees: half arc 0.59 px, so m = 0. A kernel that used rho * angle would blur it.
    const out = spinBlur(dotAt(4), { cx: c, cy: c, angleDeg: 17 }, srgb);
    expect(px(out, c + 4, c)).toEqual([255, 255, 255, 255]);
  });

  it('clamps the angle to 0..360 degrees', () => {
    const dot = dotAt(10);
    expect(
      equalBytes(spinBlur(dot, { cx: c, cy: c, angleDeg: 720 }), spinBlur(dot, { cx: c, cy: c, angleDeg: 360 }))
    ).toBe(true);
    expect(equalBytes(spinBlur(dot, { cx: c, cy: c, angleDeg: -30 }), dot)).toBe(true);
    expect(equalBytes(spinBlur(dot, { cx: c, cy: c, angleDeg: 0 }), dot)).toBe(true);
  });

  it('a full circle weights every location equally: the antipodal tap is not counted twice', () => {
    const out = spinBlur(dotAt(10), { cx: c, cy: c, angleDeg: 360 }, srgb);
    // m = floor(10 * 2 pi / 2) = 31 and 2m = 62 distinct taps: each carries 255 / 62 = 4.1.
    const ring: number[] = [];
    for (let y = 0; y < 41; y++) {
      for (let x = 0; x < 41; x++) {
        if (Math.abs(Math.hypot(x - c, y - c) - 10) < 0.5) ring.push(out.data[(y * 41 + x) * 4]);
      }
    }
    expect(ring.length).toBeGreaterThan(50);
    expect(Math.max(...ring)).toBeLessThanOrEqual(5); // with the double count the antipode reads 8
    expect(px(out, c - 10, c)[0]).toBeLessThanOrEqual(5);
    expect(px(out, c - 10, c)[0]).toBeGreaterThanOrEqual(3);
  });
});

describe('pathBlur geometry', () => {
  const white: Rgba = [255, 255, 255, 255];
  const black: Rgba = [0, 0, 0, 255];
  const srgb: BlurOptions = { colorSpace: 'srgb' };
  const columns = (width: number, height: number): BlurImage =>
    make(width, height, (x) => (x % 2 === 0 ? white : black));

  it('uses the nearest segment, not the nearest infinite line (ties go to the lowest index)', () => {
    const image = columns(60, 40);
    // (50, 3) lies 3 px from the infinite line of the first segment but 17 px from the second segment
    // itself and 40 px from the first one: the second (diagonal) segment decides the direction.
    const bend = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 50, y: 23 },
    ];
    const blur = (points: typeof bend): number[] => px(pathBlur(image, { points, length: 6 }, srgb), 50, 3);
    expect(blur(bend)).toEqual(blur(bend.slice(1)));
    expect(blur(bend)).not.toEqual(blur(bend.slice(0, 2)));

    // (20, 20) is exactly 10 px from the horizontal first segment and from the vertical last one:
    // the tie goes to the lower index, the horizontal one, which smears these columns.
    const tie = [
      { x: 15, y: 30 },
      { x: 25, y: 30 },
      { x: 30, y: 25 },
      { x: 30, y: 15 },
    ];
    const square = columns(41, 41);
    const at = (points: typeof tie): number[] => px(pathBlur(square, { points, length: 6 }, srgb), 20, 20);
    expect(at(tie)).toEqual(at(tie.slice(0, 2)));
    expect(at(tie)).not.toEqual(at(tie.slice(2)));
    expect(at(tie.slice(2))).toEqual([255, 255, 255, 255]); // the vertical segment leaves the columns alone
  });

  it('fades the length linearly with the distance from the path and copies pixels at the influence radius', () => {
    // Rows alternate white (even) and black; the path is the vertical line x = 20, length 16, influence 8.
    // At distance d the length is 16 * (1 - d / 8), m = length / 2 taps on each side at 1 px spacing.
    const rows = make(41, 41, (_x, y) => (y % 2 === 0 ? white : black));
    const out = pathBlur(
      rows,
      {
        points: [
          { x: 20, y: 0 },
          { x: 20, y: 40 },
        ],
        length: 16,
        influence: 8,
      },
      srgb
    );
    const whiteTaps = (m: number): number => (m % 2 === 0 ? m + 1 : m); // even offsets -m..m at an even row
    for (const [distance, m] of [
      [0, 8],
      [2, 6],
      [4, 4],
      [6, 2],
      [7, 1],
    ] as const) {
      expect(px(out, 20 + distance, 20)[0], `distance ${distance}`).toBe(
        Math.round((255 * whiteTaps(m)) / (2 * m + 1))
      );
    }
    expect(px(out, 28, 20)).toEqual(px(rows, 28, 20)); // at the influence radius the blur is gone
    expect(px(out, 35, 20)).toEqual(px(rows, 35, 20));
  });

  it('clamps the length to 2 * MAX_BLUR_RADIUS px (129 taps)', () => {
    const tall = make(5, 301, (_x, y) => (y === 150 ? white : black));
    const out = pathBlur(
      tall,
      {
        points: [
          { x: 2, y: 0 },
          { x: 2, y: 300 },
        ],
        length: 1000,
      },
      srgb
    );
    expect(px(out, 2, 150)[0]).toBe(Math.round(255 / (2 * MAX_BLUR_RADIUS + 1)));
    expect(px(out, 2, 150 + MAX_BLUR_RADIUS)[0]).toBe(2); // the last pixel whose reach touches the row
    expect(px(out, 2, 150 + MAX_BLUR_RADIUS + 1)[0]).toBe(0);
    expect(px(out, 2, 150 - MAX_BLUR_RADIUS - 1)[0]).toBe(0);
  });
});

describe('highlight boost and alpha in the 1-D kernels', () => {
  const black: Rgba = [0, 0, 0, 255];
  const srgb: BlurOptions = { colorSpace: 'srgb' };
  // A single coloured pixel at (10, 2) in a black 21 x 5 image; the path blurs along row 2 with
  // m = 2, so the pixel at (9, 2) averages x = 7..11: four black taps and the coloured one.
  const row = (colour: Rgba): BlurImage => make(21, 5, (x, y) => (x === 10 && y === 2 ? colour : black));
  const along = [
    { x: 0, y: 2 },
    { x: 20, y: 2 },
  ];
  const blurred = (colour: Rgba, options: BlurOptions): number[] =>
    px(pathBlur(row(colour), { points: along, length: 4 }, options), 9, 2);
  const luma = (c: Rgba): number => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

  it('weights each tap by the highlight gain of its luminance (Rec. 709 weights)', () => {
    for (const [colour, threshold] of [
      [[255, 255, 255, 255], 0.5],
      [[0, 255, 0, 255], 0.5],
      [[255, 0, 0, 255], 0.1],
      [[200, 100, 50, 255], 0.1],
    ] as const) {
      const gain = highlightGain(luma(colour), 8, threshold);
      expect(gain).toBeGreaterThan(1);
      const out = blurred(colour, { ...srgb, highlight: { amount: 8, threshold } });
      for (let ch = 0; ch < 3; ch++) {
        expect(out[ch], `${colour.join(',')} channel ${ch}`).toBe(Math.round((gain * colour[ch]) / (gain + 4)));
      }
    }
    // A plain blur of the white pixel is 255 / 5; the boost lifts it to 255 * 9 / 13.
    expect(blurred([255, 255, 255, 255], srgb)[0]).toBe(51);
    expect(blurred([255, 255, 255, 255], { ...srgb, highlight: { amount: 8 } })[0]).toBe(177);
  });

  it('the default threshold is 0.5 and the luminance is taken in the working space', () => {
    const grey: Rgba = [160, 160, 160, 255]; // encoded luminance 0.627, linear 0.35
    const defaulted = blurred(grey, { ...srgb, highlight: { amount: 8 } });
    expect(defaulted).toEqual(blurred(grey, { ...srgb, highlight: { amount: 8, threshold: 0.5 } }));
    expect(defaulted[0]).toBeGreaterThan(blurred(grey, { ...srgb, highlight: { amount: 8, threshold: 0.7 } })[0]);
    // Grey 140 is linear 0.26 and encoded 0.55: not boosted in linear light, boosted in sRGB.
    const mid: Rgba = [140, 140, 140, 255];
    expect(blurred(mid, { highlight: { amount: 8 } })).toEqual(blurred(mid, {}));
    expect(blurred(mid, { ...srgb, highlight: { amount: 8 } })[0]).toBeGreaterThan(blurred(mid, srgb)[0]);
  });

  it('weights colour by partial alpha and averages alpha plainly', () => {
    // x = 1 opaque red, x = 2 blue at alpha 51 (0.2), x = 3 opaque red: the blur at x = 2 is a weighted mean.
    const image = make(5, 1, (x) =>
      x === 1 ? [255, 0, 0, 255] : x === 2 ? [0, 0, 255, 51] : x === 3 ? [255, 0, 0, 255] : [0, 0, 0, 255]
    );
    const out = pathBlur(
      image,
      {
        points: [
          { x: 0, y: 0 },
          { x: 4, y: 0 },
        ],
        length: 2,
      },
      srgb
    );
    // weights 1, 0.2, 1: red (255 * 2) / 2.2 = 232, blue 255 * 0.2 / 2.2 = 23; alpha (255 + 51 + 255) / 3 = 187
    expect(px(out, 2, 0)).toEqual([232, 0, 23, 187]);
  });
});

describe('pathBlur', () => {
  it('blurs along the path direction only: rows constant along the path are unchanged, columns are smoothed', () => {
    const rows = make(30, 20, (_x, y) => (y % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const horiz = {
      points: [
        { x: 0, y: 10 },
        { x: 29, y: 10 },
      ],
      length: 9,
    };
    expect(equalBytes(pathBlur(rows, horiz, { colorSpace: 'srgb' }), rows)).toBe(true);
    const cols = make(30, 20, (x) => (x % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const out = pathBlur(cols, horiz, { colorSpace: 'srgb' });
    for (let x = 6; x < 24; x++) {
      const v = px(out, x, 10)[0];
      expect(v).toBeGreaterThan(90);
      expect(v).toBeLessThan(165);
    }
  });

  it('follows a diagonal tangent: blurring along a stripe preserves it far better than across it', () => {
    // Stripes are constant along the anti-diagonal (x + y = k).
    const stripes = make(40, 40, (x, y) => (((x + y) >> 2) % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const err = (path: { x: number; y: number }[]): number => {
      const out = pathBlur(stripes, { points: path, length: 7 }, { colorSpace: 'srgb' });
      let e = 0;
      for (let y = 8; y < 32; y++)
        for (let x = 8; x < 32; x++) e += Math.abs(out.data[(y * 40 + x) * 4] - stripes.data[(y * 40 + x) * 4]);
      return e;
    };
    const along = err([
      { x: 0, y: 39 },
      { x: 39, y: 0 },
    ]);
    const across = err([
      { x: 0, y: 0 },
      { x: 39, y: 39 },
    ]);
    expect(along).toBeLessThan(across / 2);
  });

  it('influence fades the blur to nothing far from the path', () => {
    const cols = make(30, 41, (x) => (x % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const out = pathBlur(
      cols,
      {
        points: [
          { x: 0, y: 5 },
          { x: 29, y: 5 },
        ],
        length: 9,
        influence: 10,
      },
      { colorSpace: 'srgb' }
    );
    expect(px(out, 12, 5)[0]).toBeGreaterThan(90);
    expect(px(out, 12, 5)[0]).toBeLessThan(165);
    for (let x = 0; x < 30; x++) expect(px(out, x, 30)).toEqual(px(cols, x, 30));
  });

  it('degenerate paths are an identity and bad numbers throw', () => {
    const img = noise(8, 8, 30);
    expect(equalBytes(pathBlur(img, { points: [], length: 9 }), img)).toBe(true);
    expect(
      equalBytes(
        pathBlur(img, {
          points: [
            { x: 3, y: 3 },
            { x: 3, y: 3 },
          ],
          length: 9,
        }),
        img
      )
    ).toBe(true);
    expect(() =>
      pathBlur(img, {
        points: [
          { x: 0, y: 0 },
          { x: 1, y: NaN },
        ],
        length: 3,
      })
    ).toThrow(RangeError);
    expect(() => spinBlur(img, { cx: 0, cy: 0, angleDeg: Infinity })).toThrow(RangeError);
  });

  it('alpha is averaged along the path and colour is alpha weighted', () => {
    const img = make(9, 1, (x) => (x === 4 ? [200, 40, 40, 255] : [0, 255, 0, 0]));
    const out = pathBlur(
      img,
      {
        points: [
          { x: 0, y: 0 },
          { x: 8, y: 0 },
        ],
        length: 4,
      },
      { colorSpace: 'srgb' }
    );
    expect(px(out, 3, 0)).toEqual([200, 40, 40, Math.round(255 / 5)]);
    expect(px(out, 0, 0)).toEqual([0, 255, 0, 0]);
  });
});

/** PEWORK-2338: the convenience wrappers clamp the field they generated where it lies. */
describe('one radius map for a generated field', () => {
  const W = 13;
  const H = 9;
  const random = mulberry32(2338);
  const source = make(W, H, () => {
    const alpha = random() < 0.25 ? 0 : Math.floor(random() * 256);
    return [Math.floor(random() * 256), Math.floor(random() * 256), Math.floor(random() * 256), alpha];
  });
  const boosted: BlurOptions = { colorSpace: 'srgb', protectSharp: false, highlight: { amount: 4, threshold: 0.5 } };
  const far = { x: 1e6, y: 1e6, radius: 5 };

  // The public gather copies and clamps whatever it is given, so it is what the wrappers have to equal.
  it.each([
    [
      'field, no pins',
      (o?: BlurOptions) => [fieldBlur(source, { pins: [] }, o), fieldBlurRadiusField(W, H, { pins: [] })],
    ],
    [
      'field, duplicate, fractional and off-frame pins',
      (o?: BlurOptions) => {
        const params = {
          pins: [
            { x: 2.5, y: 3.25, radius: 6 },
            { x: 2.5, y: 3.25, radius: 1 },
            { x: -40, y: 90, radius: 100 },
          ],
        };
        return [fieldBlur(source, params, o), fieldBlurRadiusField(W, H, params)];
      },
    ],
    [
      'field, weights that all underflow to NaN radii',
      (o?: BlurOptions) => {
        const params = { pins: [far], power: 1000 };
        return [fieldBlur(source, params, o), fieldBlurRadiusField(W, H, params)];
      },
    ],
    [
      'iris',
      (o?: BlurOptions) => {
        const params = { cx: 6, cy: 4, rx: 3, ry: 2, radius: 5, angleDeg: 1e300, feather: 0.7 };
        return [irisBlur(source, params, o), irisBlurRadiusField(W, H, params)];
      },
    ],
    [
      'tilt-shift',
      (o?: BlurOptions) => {
        const params = { cx: 6, cy: 4, focusHalfWidth: 1, transition: 3, radius: 80, angleDeg: 30 };
        return [tiltShift(source, params, o), tiltShiftRadiusField(W, H, params)];
      },
    ],
  ] as const)('gives the bytes of the copying gather: %s', (_name, run) => {
    const before = Array.from(source.data);
    for (const options of [undefined, boosted]) {
      const [result, field] = run(options) as [BlurImage, Float32Array];
      expect(Array.from(result.data)).toEqual(Array.from(blurWithRadiusField(source, field, options).data));
    }
    expect(Array.from(source.data)).toEqual(before);
  });

  it('has NaN radii in the underflowing case, so that case needs the clamp', () => {
    const field = fieldBlurRadiusField(W, H, { pins: [far], power: 1000 });

    expect(field.every((radius) => Number.isNaN(radius))).toBe(true);
    expect(Array.from(fieldBlur(source, { pins: [far], power: 1000 }).data)).toEqual(Array.from(source.data));
  });

  describe('allocations', () => {
    afterEach(() => vi.unstubAllGlobals());

    const radiusMaps = (work: () => void) => {
      let count = 0;
      vi.stubGlobal(
        'Float32Array',
        class extends Float32Array {
          constructor(...args: unknown[]) {
            super(...(args as [number]));
            if (this.length === W * H) count += 1;
          }
        }
      );
      work();
      vi.unstubAllGlobals();
      return count;
    };

    it.each([
      ['fieldBlur', () => fieldBlur(source, { pins: [{ x: 1, y: 1, radius: 3 }] })],
      ['irisBlur', () => irisBlur(source, { cx: 6, cy: 4, rx: 3, ry: 2, radius: 5 })],
      ['tiltShift', () => tiltShift(source, { cx: 6, cy: 4, focusHalfWidth: 1, radius: 4 })],
    ])('%s makes one radius map', (_name, run) => {
      expect(radiusMaps(run)).toBe(1);
    });

    it('copies a field the caller gave, once', () => {
      const field = new Float32Array(W * H).fill(3);

      expect(radiusMaps(() => blurWithRadiusField(source, field))).toBe(1);
    });
  });

  it('leaves a caller field as it was, and takes its values before it reads the options', () => {
    const given = Float32Array.from({ length: W * H }, (_, i) => [Number.NaN, -5, 1000, 3][i % 4]!);
    const field = Float32Array.from(given);
    const expected = blurWithRadiusField(source, Float32Array.from(given));

    const result = blurWithRadiusField(source, field, {
      get protectSharp() {
        field.fill(0);
        return true;
      },
    });

    expect(Array.from(result.data)).toEqual(Array.from(expected.data));
    field.set(given);
    blurWithRadiusField(source, field);
    expect(Array.from(field)).toEqual(Array.from(given));
  });
});
