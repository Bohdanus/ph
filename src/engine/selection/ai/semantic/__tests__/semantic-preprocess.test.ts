/**
 * PEWORK-158 (ADR 0010): pinned preprocessing of the 320 x 320 foreground predictor.
 */
import { describe, expect, it } from 'vitest';
import { sampleBilinear, sourceCoordinate } from '../geometry.ts';
import { normalisePlanes, preprocessForForeground, resampleLanczos, resizeChannel } from '../preprocess.ts';
import { IMAGENET_MEAN, IMAGENET_STD, PREDICTOR_SIZE, type RgbaRaster } from '../types.ts';
import { referenceLanczos, referenceNormalise } from './reference.ts';

const S = PREDICTOR_SIZE;
const AREA = S * S;

const raster = (width: number, height: number, pixels: readonly (readonly number[])[]): RgbaRaster => {
  const data = new Uint8Array(width * height * 4);
  pixels.forEach((p, i) => data.set(p.length === 4 ? p : [...p, 255], i * 4));
  return { width, height, data };
};

describe('pinned constants', () => {
  it('uses ImageNet mean and std in R, G, B order and a 320 input', () => {
    expect(S).toBe(320);
    expect([...IMAGENET_MEAN]).toEqual([0.485, 0.456, 0.406]);
    expect([...IMAGENET_STD]).toEqual([0.229, 0.224, 0.225]);
  });
});

const exactShare = (a: Uint8Array, b: Uint8Array) => {
  let same = 0;
  let worst = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) same += 1;
    worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
  }
  return { share: same / a.length, worst };
};

describe('PIL-style Lanczos resample (rembg parity target), hand-computed fixtures', () => {
  const one = (values: number[], w: number, h: number) => [...resampleLanczos(new Uint8Array(values), w, h, 1, 1)];

  it('2 -> 1 (scale 2, taps at -0.25 and 0.25 equal): floor((a + b + 1) / 2) after fixed-point rounding', () => {
    expect(one([0, 255], 2, 1)).toEqual([128]);
    expect(one([10, 21], 2, 1)).toEqual([16]);
  });

  it('2 x 2 -> 1 x 1, horizontal then vertical, each pass rounded to uint8: [[0, 255], [100, 51]] -> 128, 76 -> 102', () => {
    expect(one([0, 255, 100, 51], 2, 2)).toEqual([102]);
  });

  it('3 -> 1 (scale 3): weights L(1/3), 1, L(1/3) normalised = 0.30920, 0.38159, 0.30920', () => {
    // L(1/3) = sinc(1/3) sinc(1/9) = 0.82699 * 0.97982 = 0.81030; 255 * 0.38159 = 97.31; 255 * 0.61841 = 157.69
    expect(one([0, 255, 0], 3, 1)).toEqual([97]);
    expect(one([255, 0, 255], 3, 1)).toEqual([158]);
  });

  it('keeps constant images constant, upscaling and downscaling', () => {
    expect(resizeChannel(raster(1, 1, [[77, 77, 77]]), 1).every((v) => v === 77)).toBe(true);
    expect(resizeChannel(raster(3, 2, Array(6).fill([77, 77, 77])), 1).every((v) => v === 77)).toBe(true);
    const wide = { width: 1001, height: 3, data: new Uint8Array(1001 * 3 * 4).fill(200) };
    expect(resizeChannel(wide, 0).every((v) => v === 200)).toBe(true);
  });

  it('2 x 2 upscale: unscaled support, overshoot clipped, the first and last 80 columns exact, mirror-symmetric', () => {
    const lr = raster(2, 2, [
      [0, 0, 0],
      [255, 0, 0],
      [0, 0, 0],
      [255, 0, 0],
    ]);
    const out = resizeChannel(lr, 0);
    for (const d of [0, 40, 79]) expect(out[d]).toBe(0);
    for (const d of [240, 279, 319]) expect(out[d]).toBe(255);
    for (let d = 0; d < S; d += 1) expect(Math.abs(out[d]! + out[S - 1 - d]! - 255)).toBeLessThanOrEqual(1);
    for (let y = 0; y < S; y += 31) expect(out[y * S + 150]).toBe(out[150]);
  });

  it('antialiases a 12.5x downscale of alternating 0/255 columns to mid-grey, where 2-tap bilinear aliases', () => {
    const w = 4000;
    const h = 2;
    const plane = new Uint8Array(w * h).map((_, i) => ((i % w) % 2 === 0 ? 0 : 255));
    const lanczosOut = resampleLanczos(plane, w, h, S, S);
    for (const v of lanczosOut) expect(Math.abs(v - 127.5)).toBeLessThanOrEqual(4); // 124..131
    let aliased = 0;
    for (let d = 0; d < S; d += 1) {
      const v = sampleBilinear(plane, w, h, sourceCoordinate(d, w, S), 0);
      aliased = Math.max(aliased, Math.abs(v - 127.5));
    }
    expect(aliased).toBeGreaterThan(50);
  });

  it('agrees with the independent float reference: at most 1 level apart, >= 99 % exact (up- and downscale)', () => {
    const cases: [number, number][] = [
      [7, 5],
      [643, 50],
      [330, 1000],
    ];
    for (const [w, h] of cases) {
      const plane = new Uint8Array(w * h).map((_, i) => (i * 37 + ((i * i) % 101)) % 256);
      const { share, worst } = exactShare(resampleLanczos(plane, w, h, S, S), referenceLanczos(plane, w, h, S, S));
      expect(worst).toBeLessThanOrEqual(1);
      expect(share).toBeGreaterThanOrEqual(0.99);
    }
  });

  it('skips the pass of an axis whose size does not change (320 wide stays exact)', () => {
    const plane = new Uint8Array(S * 2).map((_, i) => (i * 13) % 256);
    const out = resampleLanczos(plane, S, 2, S, 1);
    for (let x = 0; x < S; x += 1) expect(out[x]).toBe(Math.floor((plane[x]! + plane[S + x]! + 1) / 2));
  });
});

describe('max-pixel normalisation then ImageNet mean/std, NCHW float32', () => {
  const at = (data: Float32Array, c: number, x = 0, y = 0) => data[c * AREA + y * S + x]!;

  it('lays the tensor out as [1, 3, 320, 320], channel planes R, G, B', () => {
    const t = preprocessForForeground(raster(1, 1, [[255, 0, 51]]));
    expect(t.layout).toBe('NCHW');
    expect(t.dims).toEqual([1, 3, 320, 320]);
    expect(t.data).toBeInstanceOf(Float32Array);
    expect(t.data.length).toBe(3 * AREA);
  });

  it('single pixel (255, 0, 51): M = 255, values hand-computed', () => {
    const t = preprocessForForeground(raster(1, 1, [[255, 0, 51]])).data;
    expect(at(t, 0)).toBe(Math.fround((1 - 0.485) / 0.229)); // 2.24890829...
    expect(at(t, 1)).toBe(Math.fround((0 - 0.456) / 0.224)); // -2.03571428...
    expect(at(t, 2)).toBe(Math.fround((0.2 - 0.406) / 0.225)); // -0.91555555...
    expect(at(t, 0, 319, 319)).toBe(at(t, 0));
  });

  it('single pixel (10, 20, 40): M is the max over ALL channels (40), not per channel and not 255', () => {
    const t = preprocessForForeground(raster(1, 1, [[10, 20, 40]])).data;
    expect(at(t, 0)).toBeCloseTo((0.25 - 0.485) / 0.229, 6); // -1.0262008...
    expect(at(t, 1)).toBeCloseTo((0.5 - 0.456) / 0.224, 6); // 0.1964285...
    expect(at(t, 2)).toBeCloseTo((1 - 0.406) / 0.225, 6); // 2.64
  });

  it('a constant grey image maps every value to (1 - mean) / std', () => {
    const t = preprocessForForeground(raster(4, 3, Array(12).fill([100, 100, 100]))).data;
    const expected = [0.515 / 0.229, 0.544 / 0.224, 0.594 / 0.225];
    for (let c = 0; c < 3; c += 1) {
      for (const i of [0, 1, 777, AREA - 1]) expect(t[c * AREA + i]).toBeCloseTo(expected[c]!, 6);
    }
  });

  it('an all-black image gives -mean / std, never NaN (pinned M = 0 rule)', () => {
    const t = preprocessForForeground(raster(2, 2, Array(4).fill([0, 0, 0]))).data;
    expect(t.every(Number.isFinite)).toBe(true);
    expect(at(t, 0)).toBeCloseTo(-0.485 / 0.229, 6);
    expect(at(t, 2, 5, 9)).toBeCloseTo(-0.406 / 0.225, 6);
  });

  it('ignores alpha: the same RGB with different alpha gives the same tensor', () => {
    const a = preprocessForForeground(
      raster(2, 1, [
        [9, 80, 200, 255],
        [30, 60, 90, 255],
      ])
    ).data;
    const b = preprocessForForeground(
      raster(2, 1, [
        [9, 80, 200, 0],
        [30, 60, 90, 17],
      ])
    ).data;
    expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
  });

  it('normalises like the independent multiply-add reference within 1e-6, on the same resized planes', () => {
    const w = 5;
    const h = 3;
    const pixels = Array.from({ length: w * h }, (_, i) => [(i * 29) % 200, (i * 71 + 3) % 230, (i * 11 + 40) % 180]);
    const r = raster(w, h, pixels);
    const planes = [0, 1, 2].map((c) => resizeChannel(r, c));
    const expected = referenceNormalise(planes, S);
    const actual = preprocessForForeground(r).data;
    expect(Buffer.from(normalisePlanes(planes).buffer).equals(Buffer.from(actual.buffer))).toBe(true);
    let worst = 0;
    for (let i = 0; i < actual.length; i += 1) worst = Math.max(worst, Math.abs(expected[i]! - actual[i]!));
    expect(worst).toBeLessThan(1e-6);
  });
});
