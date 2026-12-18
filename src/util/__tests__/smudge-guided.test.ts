import { describe, expect, it } from 'vitest';
import { guidedApron, splitLowHigh } from '../smudge-guided.ts';

const raster = (width: number, height: number, fill: (x: number, y: number) => number): Float32Array => {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = fill(x, y);
      data.set([v, v * 0.8, v * 0.6, 1], (y * width + x) * 4);
    }
  }

  return data;
};

// A small deterministic noise source: no Math.random in tests.
const hash = (x: number, y: number): number => {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);

  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
};

describe('splitLowHigh', () => {
  it('reproduces the input exactly: low + high === input', () => {
    const data = raster(40, 30, (x, y) => 0.3 + 0.2 * hash(x, y) + (x > 20 ? 0.4 : 0));
    const { low, high } = splitLowHigh(data, 40, 30, { radius: 4 });
    for (let index = 0; index < data.length; index += 1) expect(low[index] + high[index]).toBeCloseTo(data[index], 6);
  });

  it('keeps alpha untouched in the low band and zero in the high band when splitAlpha is false (PEWORK-447)', () => {
    const data = raster(30, 20, (x, y) => 0.3 + 0.2 * hash(x, y) + (x > 15 ? 0.4 : 0));
    for (let pixel = 0; pixel < 30 * 20; pixel += 1) data[pixel * 4 + 3] = (pixel % 7) / 7;
    const { low, high } = splitLowHigh(data, 30, 20, { radius: 3, splitAlpha: false });
    for (let pixel = 0; pixel < 30 * 20; pixel += 1) {
      expect(low[pixel * 4 + 3]).toBe(data[pixel * 4 + 3]);
      expect(high[pixel * 4 + 3]).toBe(0);
    }
    // The colour planes still split and reconstruct exactly.
    for (let index = 0; index < data.length; index += 1) expect(low[index] + high[index]).toBeCloseTo(data[index], 6);
    // The default is unchanged: alpha is split like the colour planes.
    const split = splitLowHigh(data, 30, 20, { radius: 3 });
    expect(split.high.some((value, index) => index % 4 === 3 && value !== 0)).toBe(true);
  });

  it('puts a flat image entirely in the low band', () => {
    const data = raster(24, 24, () => 0.37);
    const { low, high } = splitLowHigh(data, 24, 24, { radius: 3 });
    for (let index = 0; index < data.length; index += 1) {
      expect(low[index]).toBeCloseTo(data[index], 6);
      expect(Math.abs(high[index])).toBeLessThan(1e-6);
    }
  });

  it('splits grain from structure: noise goes to the high band, a smooth gradient stays in the low band', () => {
    const width = 64;
    const height = 64;
    const gradient = (x: number) => 0.2 + (0.5 * x) / (width - 1);
    const data = raster(width, height, (x, y) => gradient(x) + 0.03 * (hash(x, y) - 0.5));
    const { low, high } = splitLowHigh(data, width, height, { radius: 6, epsilon: 5e-3 });

    let lowError = 0;
    let highEnergy = 0;
    let noiseEnergy = 0;
    let count = 0;
    for (let y = 16; y < 48; y += 1) {
      for (let x = 16; x < 48; x += 1) {
        const index = (y * width + x) * 4;
        lowError += (low[index] - gradient(x)) ** 2;
        highEnergy += high[index] ** 2;
        noiseEnergy += (0.03 * (hash(x, y) - 0.5)) ** 2;
        count += 1;
      }
    }
    expect(Math.sqrt(lowError / count)).toBeLessThan(0.006);
    // The high band carries most of the noise energy.
    expect(highEnergy / noiseEnergy).toBeGreaterThan(0.6);
  });

  it('is edge aware: a strong step stays sharp in the low band and does not leak into the high band as a halo', () => {
    const width = 60;
    const data = raster(width, 20, (x) => (x < 30 ? 0.1 : 0.9));
    const { low, high } = splitLowHigh(data, width, 20, { radius: 5, epsilon: 1e-3 });
    const row = 10 * width;
    // Right next to the edge the low band is still on the right side of it ...
    expect(low[(row + 28) * 4]).toBeLessThan(0.15);
    expect(low[(row + 31) * 4]).toBeGreaterThan(0.85);
    // ... so the edge itself is not exported to the detail band.
    for (let x = 0; x < width; x += 1) expect(Math.abs(high[(row + x) * 4])).toBeLessThan(0.06);
  });

  it('clamps outlier detail so one hot pixel cannot dominate, and still reconstructs exactly', () => {
    const data = raster(30, 30, () => 0.2);
    data.set([5, 4, 3, 1], (15 * 30 + 15) * 4);
    const { low, high } = splitLowHigh(data, 30, 30, { radius: 3, detailClamp: 0.12 });
    expect(Math.abs(high[(15 * 30 + 15) * 4])).toBeLessThanOrEqual(0.12 + 1e-6);
    expect(low[(15 * 30 + 15) * 4] + high[(15 * 30 + 15) * 4]).toBeCloseTo(5, 5);
  });

  it('gives the same answer inside a region whether or not extra context beyond the apron is present', () => {
    const width = 80;
    const height = 50;
    const data = raster(width, height, (x, y) => 0.3 + 0.3 * hash(x, y) + (x > 40 ? 0.2 : 0));
    const radius = 4;
    const apron = guidedApron(radius);

    const crop = (left: number, right: number, pad: number) => {
      const from = Math.max(0, left - pad);
      const to = Math.min(width - 1, right + pad);
      const w = to - from + 1;
      const out = new Float32Array(w * height * 4);
      for (let y = 0; y < height; y += 1)
        out.set(data.subarray((y * width + from) * 4, (y * width + to + 1) * 4), y * w * 4);

      return { out, from, w };
    };

    const full = splitLowHigh(data, width, height, { radius });
    const padded = crop(30, 49, apron);
    const split = splitLowHigh(padded.out, padded.w, height, { radius });
    // Interior of the target columns, away from the top/bottom borders where both see the same clamp.
    for (let y = 0; y < height; y += 1) {
      for (let x = 30; x <= 49; x += 1) {
        expect(split.low[(y * padded.w + x - padded.from) * 4]).toBeCloseTo(full.low[(y * width + x) * 4], 5);
      }
    }
  });

  it('the spec apron (3 sigma = 1.5 box radii) is NOT enough; two box radii is exact', () => {
    const width = 120;
    const height = 30;
    const radius = 6;
    const data = raster(width, height, (x, y) => 0.3 + 0.3 * hash(x, y) + (x > 60 ? 0.2 : 0));
    const full = splitLowHigh(data, width, height, { radius });
    const worstWith = (pad: number): number => {
      const from = 50 - pad;
      const to = 69 + pad;
      const w = to - from + 1;
      const out = new Float32Array(w * height * 4);
      for (let y = 0; y < height; y += 1)
        out.set(data.subarray((y * width + from) * 4, (y * width + to + 1) * 4), y * w * 4);
      const split = splitLowHigh(out, w, height, { radius });
      let worst = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 50; x <= 69; x += 1) {
          worst = Math.max(worst, Math.abs(split.low[(y * w + x - from) * 4] - full.low[(y * width + x) * 4]));
        }
      }

      return worst;
    };
    expect(worstWith(Math.ceil(1.5 * radius))).toBeGreaterThan(1e-5);
    expect(worstWith(2 * radius)).toBe(0);
  });

  it('apron is twice the box radius plus one', () => {
    expect(guidedApron(6)).toBe(13);
    expect(guidedApron(0)).toBe(3);
  });
});
