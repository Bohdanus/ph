import { describe, expect, it } from 'vitest';
import { catmullRomWeights, sampleMonotoneCatmullRom } from '../smudge-bicubic.ts';

const raster = (width: number, height: number, fill: (x: number, y: number) => [number, number, number, number]) => {
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set(fill(x, y), (y * width + x) * 4);
  }

  return data;
};

const sample = (data: Float32Array, width: number, height: number, x: number, y: number, hdr = false) => {
  const out = new Float32Array(4);
  sampleMonotoneCatmullRom(data, width, height, x, y, out, 0, hdr);

  return Array.from(out);
};

describe('Catmull-Rom weights', () => {
  it('sum to 1 for every phase and select the centre tap at phase 0 and the next tap at phase 1', () => {
    const w = new Float64Array(4);
    for (let f = 0; f <= 1; f += 0.05) {
      catmullRomWeights(f, w);
      expect(w[0] + w[1] + w[2] + w[3]).toBeCloseTo(1, 12);
    }
    catmullRomWeights(0, w);
    expect(Array.from(w).map((v) => Math.abs(v))).toEqual([0, 1, 0, 0]);
    catmullRomWeights(1, w);
    expect(Array.from(w).map((v) => Math.abs(v))).toEqual([0, 0, 1, 0]);
  });
});

describe('monotone Catmull-Rom sampler', () => {
  it('returns the texel itself, exactly, at integer positions', () => {
    const data = raster(6, 6, (x, y) => [x / 10, y / 10, (x + y) / 20, 1]);
    expect(sample(data, 6, 6, 3, 2)).toEqual(Array.from(data.slice((2 * 6 + 3) * 4, (2 * 6 + 3) * 4 + 4)));
  });

  it('reproduces a constant exactly and a linear ramp to float precision', () => {
    const flat = raster(8, 8, () => [0.25, 0.5, 0.75, 1]);
    for (const [x, y] of [
      [3.3, 4.7],
      [1.5, 1.5],
      [6.99, 0.01],
    ]) {
      const value = sample(flat, 8, 8, x, y);
      expect(value[0]).toBeCloseTo(0.25, 6);
      expect(value[1]).toBeCloseTo(0.5, 6);
      expect(value[2]).toBeCloseTo(0.75, 6);
      expect(value[3]).toBeCloseTo(1, 6);
    }

    const ramp = raster(10, 10, (x, y) => [x / 20, y / 20, 0, 1]);
    const value = sample(ramp, 10, 10, 4.3, 5.6);
    expect(value[0]).toBeCloseTo(4.3 / 20, 6);
    expect(value[1]).toBeCloseTo(5.6 / 20, 6);
  });

  it('never leaves the range of its own 2x2 neighbourhood: no ringing on a hard MID-RANGE edge', () => {
    // 0.3 -> 0.6, not 0 -> 1: at the extremes the final 0-1 clamp would hide an overshoot, so only
    // a mid-range edge proves the monotone clamp itself is what bounds the result.
    const edge = raster(12, 4, (x) => (x < 6 ? [0.3, 0.3, 0.3, 1] : [0.6, 0.6, 0.6, 1]));
    for (let x = 0; x <= 11; x += 0.125) {
      const value = sample(edge, 12, 4, x, 1.5);
      expect(value[0]).toBeGreaterThanOrEqual(0.3 - 1e-7);
      expect(value[0]).toBeLessThanOrEqual(0.6 + 1e-7);
    }
    // The unclamped kernel really would undershoot here: tap weights go negative.
    const w = new Float64Array(4);
    catmullRomWeights(0.5, w);
    expect(Math.min(...w)).toBeLessThan(0);
  });

  it('keeps premultiplied data valid (rgb <= alpha, alpha in 0-1) next to a transparent edge', () => {
    // Opaque bright pixels beside fully transparent ones: the classic rgb > alpha trap.
    const data = raster(10, 4, (x) => (x < 5 ? [1, 1, 1, 1] : [0, 0, 0, 0]));
    for (let x = 0; x <= 9; x += 0.1) {
      const [r, g, b, a] = sample(data, 10, 4, x, 1.4);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThanOrEqual(1);
      expect(r).toBeLessThanOrEqual(a + 1e-7);
      expect(g).toBeLessThanOrEqual(a + 1e-7);
      expect(b).toBeLessThanOrEqual(a + 1e-7);
      expect(r).toBeGreaterThanOrEqual(0);
    }
  });

  it('lets scene-referred values above 1 through when asked to', () => {
    const hot = raster(6, 6, () => [4, 4, 4, 1]);
    expect(sample(hot, 6, 6, 2.5, 2.5, true)[0]).toBeCloseTo(4, 6);
    expect(sample(hot, 6, 6, 2.5, 2.5, false)[0]).toBeLessThanOrEqual(1);
  });

  it('clamps reads outside the raster to the edge texel', () => {
    const data = raster(4, 4, (x) => [x / 3, 0, 0, 1]);
    expect(sample(data, 4, 4, -5, 1)[0]).toBeCloseTo(0, 6);
    expect(sample(data, 4, 4, 40, 1)[0]).toBeCloseTo(1, 6);
  });

  it('is deterministic: the same call twice gives bit-identical output', () => {
    const data = raster(9, 9, (x, y) => [Math.sin(x * 1.3) ** 2, Math.cos(y * 0.7) ** 2, 0.5, 1]);
    expect(sample(data, 9, 9, 3.37, 4.91)).toEqual(sample(data, 9, 9, 3.37, 4.91));
  });
});
