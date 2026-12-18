import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFRINGE_AXIAL_RADIUS_MAX,
  DEFRINGE_PROPAGATION_RADIUS_MAX,
  defringeLikelihood,
  defringeLinear,
  defringeRgba8,
  oklabToLinear,
  linearToOklab,
  type Rgba8Image,
} from '../defringe.ts';

/** Integer LCG: `Math.imul` and `>>>` are exact, so the fixture is the same bytes on every engine. */
const lcg = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
};

/** A dark scene with a bright blob whose rim is purple on one side and green on the other, plus noise. */
const fringeScene = (width: number, height: number, seed: number): Rgba8Image => {
  const next = lcg(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  const cx = width / 2;
  const cy = height / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
      const noise = (next() >>> 24) % 9;
      let rgb: [number, number, number] = [30, 34, 40];
      if (d2 < 100) rgb = [250, 250, 245];
      else if (d2 < 150) rgb = x < cx ? [200, 90, 220] : [90, 210, 110];
      data[o] = rgb[0] + noise;
      data[o + 1] = rgb[1] + noise;
      data[o + 2] = rgb[2] + noise;
      data[o + 3] = 255;
    }
  }
  return { width, height, data };
};

const sha = (bytes: Uint8ClampedArray | Float32Array): string =>
  createHash('sha256')
    .update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    .digest('hex');

describe('defringe determinism', () => {
  it('contains no library transcendental and no ** (the registry scan, applied to this module)', () => {
    const source = readFileSync('src/util/defringe.ts', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(
      source.match(/Math\.(exp|expm1|pow|sin|cos|tan|asin|acos|atan2?|log\w*|sqrt|cbrt|hypot|random)\b/g)
    ).toBeNull();
    expect(source.match(/\*\*/g)).toBeNull();
  });

  it('pins the output bytes of a seeded fringe scene (the quality oracle, never stored)', () => {
    const scene = fringeScene(48, 40, 7);
    const out = defringeRgba8(scene);
    let changed = 0;
    for (let i = 0; i < out.length; i++) if (out[i] !== scene.data[i]) changed++;
    expect(changed).toBeGreaterThan(40); // the scene does contain fringes and they are corrected
    expect(changed).toBeLessThan(scene.data.length / 4);
    expect(sha(out)).toBe('10dcc17887835a31617c6d3e5aa16d4d8c1cb68dca729625d179c806ebf212f2');
  });

  it('gives the same bytes on a second run and does not modify its input', () => {
    const scene = fringeScene(32, 32, 3);
    const before = new Uint8ClampedArray(scene.data);
    const a = defringeRgba8(scene);
    const b = defringeRgba8(scene);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(scene.data)).toEqual(Array.from(before));
  });

  it('the Oklab round trip is accurate to the 1e-7 its published matrices allow, with the deterministic cube root', () => {
    for (const [r, g, b] of [
      [0.2, 0.4, 0.6],
      [1, 1, 1],
      [0.001, 0.5, 0.0004],
      [0.9, 0.05, 0.8],
    ] as const) {
      const lab = linearToOklab(r, g, b);
      const back = oklabToLinear(lab.L, lab.a, lab.b);
      expect(back[0]).toBeCloseTo(r, 6);
      expect(back[1]).toBeCloseTo(g, 6);
      expect(back[2]).toBeCloseTo(b, 6);
    }
  });
});

describe('defringe option validation', () => {
  const scene = fringeScene(40, 40, 11);
  const reference = (options: Parameters<typeof defringeRgba8>[1]) => Array.from(defringeRgba8(scene, options));

  it('clamps an unbounded or absurd radius to the cap instead of looping forever', () => {
    expect(reference({ propagationRadius: Infinity })).toEqual(
      reference({ propagationRadius: DEFRINGE_PROPAGATION_RADIUS_MAX })
    );
    expect(reference({ propagationRadius: 1e9 })).toEqual(
      reference({ propagationRadius: DEFRINGE_PROPAGATION_RADIUS_MAX })
    );
    expect(reference({ axialRadius: Infinity })).toEqual(reference({ axialRadius: DEFRINGE_AXIAL_RADIUS_MAX }));
    expect(reference({ axialRadius: 1e9 })).toEqual(reference({ axialRadius: DEFRINGE_AXIAL_RADIUS_MAX }));
  });

  it('treats NaN and a missing radius as the default, and a too-small radius as the minimum', () => {
    expect(reference({ propagationRadius: NaN })).toEqual(reference({}));
    expect(reference({ axialRadius: NaN })).toEqual(reference({}));
    expect(reference({ propagationRadius: -5 })).toEqual(reference({ propagationRadius: 1 }));
    expect(reference({ axialRadius: -5 })).toEqual(reference({ axialRadius: 0 }));
    expect(reference({ propagationRadius: 2.9 })).toEqual(reference({ propagationRadius: 2 }));
  });

  it('with both amounts 0 returns the input bytes exactly', () => {
    expect(reference({ purpleAmount: 0, greenAmount: 0 })).toEqual(Array.from(scene.data));
  });

  it('amounts outside 0..1 or not finite behave as clamped or default', () => {
    expect(reference({ purpleAmount: 7, greenAmount: 7 })).toEqual(reference({ purpleAmount: 1, greenAmount: 1 }));
    expect(reference({ purpleAmount: NaN })).toEqual(reference({}));
  });
});

describe('defringe edge shapes and bad pixels', () => {
  const run = (
    width: number,
    height: number,
    fill: (i: number) => [number, number, number, number]
  ): Uint8ClampedArray => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) data.set(fill(i), i * 4);
    return defringeRgba8({ width, height, data });
  };

  it('handles 0x0, 1x1, 1xN and Nx1 images without throwing', () => {
    expect(defringeRgba8({ width: 0, height: 0, data: new Uint8ClampedArray(0) })).toHaveLength(0);
    for (const [w, h] of [
      [1, 1],
      [1, 31],
      [31, 1],
      [2, 2],
    ] as const) {
      const out = run(w, h, (i) => [i % 2 ? 250 : 200, i % 2 ? 250 : 90, i % 2 ? 245 : 220, 255]);
      expect(out).toHaveLength(w * h * 4);
    }
  });

  it('leaves a fully transparent image byte-identical, hidden colour included', () => {
    const out = run(9, 9, (i) => [i * 3, 255 - i, 200, 0]);
    for (let i = 0; i < 81; i++) {
      expect(Array.from(out.slice(i * 4, i * 4 + 4))).toEqual([i * 3, 255 - i, 200, 0]);
    }
  });

  it('does not throw or hang on NaN and Infinity in the linear input, and leaves non-finite pixels alone', () => {
    const width = 24;
    const height = 24;
    const data = new Float32Array(width * height * 4);
    for (let i = 0; i < width * height; i++) data.set([0.02, 0.02, 0.02, 1], i * 4);
    for (let y = 8; y < 16; y++) for (let x = 8; x < 16; x++) data.set([1, 1, 0.95, 1], (y * width + x) * 4);
    data.set([NaN, 0.5, 0.5, 1], (3 * width + 3) * 4);
    data.set([Infinity, 0.5, 0.5, 1], (5 * width + 20) * 4);
    data.set([0.4, -Infinity, 0.5, 1], (20 * width + 5) * 4);
    const image = { width, height, data };
    const out = defringeLinear(image);
    expect(out).toHaveLength(data.length);
    const gate = defringeLikelihood(image);
    expect(gate).toHaveLength(width * height);
    for (const g of gate) expect(g === g && g >= 0 && g <= 1).toBe(true);
    expect(Number.isNaN(out[(3 * width + 3) * 4])).toBe(true); // the NaN pixel itself is copied, not "repaired"
  });

  it('weights of the wrong length are rejected', () => {
    expect(() =>
      defringeLinear({ width: 2, height: 2, data: new Float32Array(16) }, { weights: new Float32Array(3) })
    ).toThrow(RangeError);
  });
});
