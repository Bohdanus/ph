import { describe, expect, it } from 'vitest';
import {
  CAF_BYTES_PER_PIXEL,
  CAF_MAX_PIXELS,
  CafError,
  Pcg32,
  estimateCafMemory,
  fillContentAware,
  type CafImage,
  type CafResult,
} from '../content-aware-fill.ts';

// --- helpers ----------------------------------------------------------------------------------

function rng32(seed: number): () => number {
  const g = new Pcg32(seed);
  return () => g.nextFloat();
}

function makeImage(w: number, h: number, fn: (x: number, y: number) => [number, number, number, number]): CafImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = fn(x, y);
      data.set(p, (y * w + x) * 4);
    }
  }
  return { data, width: w, height: h };
}

function rectMask(w: number, h: number, x0: number, y0: number, x1: number, y1: number): Uint8Array {
  const m = new Uint8Array(w * h);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) m[y * w + x] = 1;
  return m;
}

/** Smooth-ish random value noise: reproducible, non-periodic, not trivially flat. */
function noiseImage(w: number, h: number, seed: number): CafImage {
  const r = rng32(seed);
  return makeImage(w, h, () => [Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256), 255]);
}

function periodicImage(w: number, h: number, period: number, seed: number): CafImage {
  const r = rng32(seed);
  const tile: number[][] = [];
  for (let i = 0; i < period * period; i++)
    tile.push([Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256), 255]);
  return makeImage(w, h, (x, y) => tile[(y % period) * period + (x % period)] as [number, number, number, number]);
}

function sameBytes(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function meanAbsErr(a: CafImage, b: { data: Uint8ClampedArray }, mask: Uint8Array): number {
  let s = 0;
  let n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    for (let c = 0; c < 3; c++) s += Math.abs((a.data[i * 4 + c] as number) - (b.data[i * 4 + c] as number));
    n += 3;
  }
  return s / n;
}

/** Every hole NNF centre must be an in-bounds pixel the sampling mask allows. */
function centresAllowed(res: CafResult, hole: Uint8Array, allowed: (i: number) => boolean): boolean {
  const { width: w, height: h } = res.nnf;
  for (let i = 0; i < hole.length; i++) {
    if (!hole[i]) continue;
    const cx = Math.round(res.nnf.x[i] as number);
    const cy = Math.round(res.nnf.y[i] as number);
    if (cx < 0 || cy < 0 || cx >= w || cy >= h) return false;
    if (!allowed(cy * w + cx)) return false;
  }
  return true;
}

// --- tests ------------------------------------------------------------------------------------

describe('Pcg32', () => {
  it('is deterministic per seed and stays in range', () => {
    const a = new Pcg32(7);
    const b = new Pcg32(7);
    const c = new Pcg32(8);
    let differs = false;
    for (let i = 0; i < 200; i++) {
      const x = a.nextU32();
      expect(b.nextU32()).toBe(x);
      if (c.nextU32() !== x) differs = true;
    }
    expect(differs).toBe(true);
    const g = new Pcg32(1);
    for (let i = 0; i < 1000; i++) {
      const f = g.nextFloat();
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThan(1);
      const k = g.nextInt(5);
      expect(k).toBeGreaterThanOrEqual(0);
      expect(k).toBeLessThan(5);
    }
  });
});

describe('fillContentAware: output contract', () => {
  it('leaves every pixel outside the hole bit-exact and reports the fill count', () => {
    const img = noiseImage(40, 32, 3);
    const hole = rectMask(40, 32, 14, 10, 26, 22);
    const before = new Uint8ClampedArray(img.data);
    const res = fillContentAware(img, hole, { seed: 5 });
    expect(sameBytes(img.data as Uint8ClampedArray, before)).toBe(true); // input untouched
    expect(res.filled).toBe(12 * 12);
    for (let i = 0; i < hole.length; i++) {
      if (hole[i]) continue;
      for (let c = 0; c < 4; c++) expect(res.image.data[i * 4 + c]).toBe(before[i * 4 + c]);
    }
    expect(res.image.data).not.toBe(img.data);
  });

  it('returns an unchanged copy for an empty hole', () => {
    const img = noiseImage(12, 12, 1);
    const res = fillContentAware(img, new Uint8Array(144));
    expect(res.filled).toBe(0);
    expect(sameBytes(res.image.data, img.data as Uint8ClampedArray)).toBe(true);
    expect(res.image.data).not.toBe(img.data);
  });

  it('fills a constant image with the constant (all channels, alpha included)', () => {
    for (const px of [
      [200, 30, 90, 255],
      [17, 17, 17, 128],
      [0, 0, 0, 255],
      [255, 255, 255, 255],
    ] as const) {
      const img = makeImage(30, 30, () => [px[0], px[1], px[2], px[3]]);
      const hole = rectMask(30, 30, 10, 8, 20, 22);
      const res = fillContentAware(img, hole, { seed: 2 });
      expect(sameBytes(res.image.data, img.data as Uint8ClampedArray)).toBe(true);
    }
  });

  it('reconstructs a periodic texture with a hole near-exactly', () => {
    const img = periodicImage(64, 64, 8, 11);
    const hole = rectMask(64, 64, 26, 24, 38, 38);
    const res = fillContentAware(img, hole, { seed: 4 });
    expect(meanAbsErr(img, res.image, hole)).toBeLessThan(2);
    // Single-scale search must also find it.
    const single = fillContentAware(img, hole, { seed: 4, levels: 1 });
    expect(meanAbsErr(img, single.image, hole)).toBeLessThan(2);
  });

  it('still reconstructs it when rotation, scale and mirror search are on (translation stays reachable)', () => {
    const img = periodicImage(64, 64, 8, 11);
    const hole = rectMask(64, 64, 26, 24, 38, 38);
    const res = fillContentAware(img, hole, { seed: 4, allowRotation: true, allowScale: true, allowMirror: true });
    expect(meanAbsErr(img, res.image, hole)).toBeLessThan(5);
  });
});

describe('fillContentAware: determinism', () => {
  it('gives identical output and NNF for the same seed and inputs, with and without transforms', () => {
    const img = noiseImage(36, 36, 9);
    const hole = rectMask(36, 36, 12, 12, 22, 24);
    for (const opts of [{ seed: 77 }, { seed: 77, allowRotation: true, allowScale: true, allowMirror: true }]) {
      const a = fillContentAware(img, hole, opts);
      const b = fillContentAware(img, hole, opts);
      expect(sameBytes(a.image.data, b.image.data)).toBe(true);
      expect(Array.from(a.nnf.x)).toEqual(Array.from(b.nnf.x));
      expect(Array.from(a.nnf.theta)).toEqual(Array.from(b.nnf.theta));
      expect(a.levels).toEqual(b.levels);
    }
  });

  it('a different seed explores differently', () => {
    const img = noiseImage(36, 36, 9);
    const hole = rectMask(36, 36, 12, 12, 22, 24);
    const a = fillContentAware(img, hole, { seed: 1, iterations: 1, levels: 1 });
    const b = fillContentAware(img, hole, { seed: 2, iterations: 1, levels: 1 });
    expect(sameBytes(a.image.data, b.image.data)).toBe(false);
  });
});

describe('fillContentAware: sampling area', () => {
  // Left 36 columns: blue-ish noise. Right 28 columns: pure red. Hole sits in the left part.
  const w = 64;
  const h = 40;
  const r = rng32(21);
  const img = makeImage(w, h, (x) =>
    x < 36 ? [Math.floor(r() * 40), Math.floor(r() * 40), 120 + Math.floor(r() * 120), 255] : [250, 0, 0, 255]
  );
  const hole = rectMask(w, h, 12, 14, 22, 26);
  const redArea = (i: number): boolean => i % w >= 36;
  const exclude = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) exclude[i] = redArea(i) ? 255 : 0;

  it('never sources an excluded pixel (single-scale, pyramid, and with all transforms)', () => {
    for (const opts of [
      { seed: 1, levels: 1 },
      { seed: 1 },
      { seed: 1, allowRotation: true, allowScale: true, allowMirror: true },
    ]) {
      const res = fillContentAware(img, hole, { ...opts, exclude });
      expect(centresAllowed(res, hole, (i) => !redArea(i))).toBe(true);
      for (let i = 0; i < w * h; i++) {
        if (!hole[i]) continue;
        // Voted colours are averages of blue-ish pixels only: no red can leak in.
        expect(res.image.data[i * 4] as number).toBeLessThan(60);
      }
    }
  });

  it('without the exclusion the red region does get sourced (the mask is what prevents it)', () => {
    // Hole and a red patch's worth of red: make the hole's surroundings mostly red so red wins.
    const redImg = makeImage(w, h, (x) => (x < 12 ? [0, 0, 200, 255] : [250, 0, 0, 255]));
    const holeR = rectMask(w, h, 30, 14, 40, 26);
    const free = fillContentAware(redImg, holeR, { seed: 1 });
    const blocked = fillContentAware(redImg, holeR, {
      seed: 1,
      exclude: (() => {
        const m = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) m[i] = i % w >= 12 ? 1 : 0;
        return m;
      })(),
    });
    const px = (res: CafResult) => res.image.data[(20 * w + 35) * 4] as number;
    expect(px(free)).toBeGreaterThan(200);
    expect(px(blocked)).toBeLessThan(5);
  });

  it('include restricts sampling, and exclusion wins over inclusion', () => {
    const include = rectMask(w, h, 0, 0, 36, 8); // a strip above the hole
    const res = fillContentAware(img, hole, { seed: 3, include });
    expect(centresAllowed(res, hole, (i) => include[i] !== 0)).toBe(true);

    // Include everything on the left, exclude the same strip: the strip must not be used.
    const incAll = rectMask(w, h, 0, 0, 36, h);
    const exc = rectMask(w, h, 0, 0, 36, 8);
    const res2 = fillContentAware(img, hole, { seed: 3, include: incAll, exclude: exc });
    expect(centresAllowed(res2, hole, (i) => incAll[i] !== 0 && exc[i] === 0)).toBe(true);
  });

  it('keeps source patches away from the hole by samplingMargin', () => {
    const noise = noiseImage(48, 48, 6);
    const holeM = rectMask(48, 48, 20, 20, 28, 28);
    const margin = 4;
    const res = fillContentAware(noise, holeM, { seed: 1, samplingMargin: margin });
    const ok = centresAllowed(res, holeM, (i) => {
      const x = i % 48;
      const y = (i - x) / 48;
      return x < 20 - margin || x >= 28 + margin || y < 20 - margin || y >= 28 + margin;
    });
    expect(ok).toBe(true);
  });

  it('refuses an empty sampling area with a typed error and a message', () => {
    const img2 = noiseImage(16, 16, 1);
    const holeA = rectMask(16, 16, 4, 4, 8, 8);
    const everything = new Uint8Array(256).fill(1);
    let err: unknown;
    try {
      fillContentAware(img2, holeA, { exclude: everything });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CafError);
    expect((err as CafError).code).toBe('empty-sampling-area');
    expect((err as CafError).message.length).toBeGreaterThan(0);
    // include that only covers the hole is empty too
    expect(() => fillContentAware(img2, holeA, { include: holeA })).toThrow(CafError);
    // the whole image is the hole
    expect(() => fillContentAware(img2, new Uint8Array(256).fill(1))).toThrow(CafError);
  });
});

describe('fillContentAware: search space', () => {
  it('with rotation, scale and mirror disabled the NNF is pure integer translation', () => {
    const img = noiseImage(40, 40, 8);
    const hole = rectMask(40, 40, 15, 15, 25, 25);
    const res = fillContentAware(img, hole, { seed: 6 });
    for (let i = 0; i < hole.length; i++) {
      if (!hole[i]) continue;
      expect(res.nnf.theta[i]).toBe(0);
      expect(res.nnf.scale[i]).toBe(1);
      expect(res.nnf.mirror[i]).toBe(0);
      expect(Number.isInteger(res.nnf.x[i])).toBe(true);
      expect(Number.isInteger(res.nnf.y[i])).toBe(true);
    }
  });

  it('keeps enabled transforms inside their configured ranges', () => {
    const img = noiseImage(40, 40, 8);
    const hole = rectMask(40, 40, 15, 15, 25, 25);
    const res = fillContentAware(img, hole, {
      seed: 6,
      allowRotation: true,
      maxRotation: 0.5,
      allowScale: true,
      minScale: 0.8,
      maxScale: 1.25,
      allowMirror: true,
    });
    let moved = 0;
    for (let i = 0; i < hole.length; i++) {
      if (!hole[i]) continue;
      expect(Math.abs(res.nnf.theta[i] as number)).toBeLessThanOrEqual(0.5 + 1e-6);
      expect(res.nnf.scale[i] as number).toBeGreaterThanOrEqual(0.8 - 1e-6);
      expect(res.nnf.scale[i] as number).toBeLessThanOrEqual(1.25 + 1e-6);
      if (res.nnf.theta[i] !== 0 || res.nnf.scale[i] !== 1 || res.nnf.mirror[i] !== 0) moved++;
    }
    expect(moved).toBeGreaterThan(0);
  });

  it('finds a mirrored source that translation alone cannot (left half only is samplable)', () => {
    const w = 64;
    const h = 32;
    const r = rng32(5);
    const left: number[][] = [];
    for (let i = 0; i < 32 * h; i++)
      left.push([Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256), 255]);
    const img = makeImage(w, h, (x, y) => left[y * 32 + (x < 32 ? x : 63 - x)] as [number, number, number, number]);
    const hole = rectMask(w, h, 40, 8, 52, 24);
    const exclude = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) exclude[i] = i % w >= 32 ? 1 : 0;
    const base = { seed: 2, exclude, iterations: 6, levels: 1 };
    const plain = fillContentAware(img, hole, base);
    const mirrored = fillContentAware(img, hole, { ...base, allowMirror: true });
    const ePlain = meanAbsErr(img, plain.image, hole);
    const eMirror = meanAbsErr(img, mirrored.image, hole);
    expect(eMirror).toBeLessThan(ePlain);
    expect(eMirror).toBeLessThan(20);
  });
});

describe('fillContentAware: PatchMatch energy', () => {
  it('search lowers the NNF energy well below the random initialisation', () => {
    const img = periodicImage(64, 64, 8, 2);
    const hole = rectMask(64, 64, 24, 24, 40, 40);
    const res = fillContentAware(img, hole, { seed: 9, levels: 1, iterations: 4 });
    const lv = res.levels[0]!;
    expect(res.levels.length).toBe(1);
    expect(lv.initialEnergy).toBeGreaterThan(0);
    expect(lv.searchEnergy).toBeLessThan(lv.initialEnergy * 0.5);
    expect(lv.finalEnergy).toBeLessThan(lv.initialEnergy * 0.5);
    expect(lv.distanceEvaluations).toBeGreaterThan(0);
    expect(lv.evaluationsPerPixelPerIteration).toBeGreaterThan(0);
  });

  it('runs a coarse-to-fine pyramid and reports coarsest level first', () => {
    const img = periodicImage(96, 96, 8, 2);
    const hole = rectMask(96, 96, 40, 40, 56, 56);
    const res = fillContentAware(img, hole, { seed: 9 });
    expect(res.levels.length).toBeGreaterThan(1);
    for (let i = 1; i < res.levels.length; i++) {
      expect((res.levels[i] as { width: number }).width).toBeGreaterThan(
        (res.levels[i - 1] as { width: number }).width
      );
    }
    const coarsest = res.levels[0]!;
    expect(coarsest.finalEnergy).toBeLessThan(coarsest.initialEnergy);
    expect((res.levels[res.levels.length - 1] as { width: number }).width).toBe(96);
  });
});

describe('fillContentAware: edge cases', () => {
  it('rejects malformed input and oversized sources', () => {
    const img = noiseImage(8, 8, 1);
    expect(() => fillContentAware(img, new Uint8Array(3))).toThrow(CafError);
    expect(() => fillContentAware({ data: new Uint8ClampedArray(7), width: 2, height: 1 }, new Uint8Array(2))).toThrow(
      CafError
    );
    expect(() => fillContentAware({ data: new Uint8ClampedArray(0), width: 0, height: 0 }, new Uint8Array(0))).toThrow(
      CafError
    );
    expect(() => fillContentAware(img, new Uint8Array(64), { include: new Uint8Array(2) })).toThrow(CafError);
    expect(() => fillContentAware(img, new Uint8Array(64), { patchRadius: -1 })).toThrow(CafError);
    expect(() => fillContentAware(img, new Uint8Array(64), { minScale: 2 })).toThrow(CafError);
    let err: unknown;
    try {
      fillContentAware(img, rectMask(8, 8, 1, 1, 2, 2), { maxPixels: 10 });
    } catch (e) {
      err = e;
    }
    expect((err as CafError).code).toBe('too-large');
    expect(CAF_MAX_PIXELS).toBeGreaterThan(0);
  });

  it('1x1 image: nothing to fill with, or nothing to fill', () => {
    const img = makeImage(1, 1, () => [9, 9, 9, 255]);
    expect(fillContentAware(img, new Uint8Array(1)).filled).toBe(0);
    expect(() => fillContentAware(img, new Uint8Array(1).fill(1))).toThrow(CafError);
  });

  it('2x1 image: the single hole pixel copies its only source (radius shrinks to 0)', () => {
    const img = makeImage(2, 1, (x) => (x === 0 ? [10, 200, 30, 255] : [0, 0, 0, 255]));
    const res = fillContentAware(img, Uint8Array.from([0, 1]), { patchRadius: 5 });
    expect(res.patchRadius).toBe(0);
    expect(Array.from(res.image.data.slice(4, 8))).toEqual([10, 200, 30, 255]);
    expect(Array.from(res.image.data.slice(0, 4))).toEqual([10, 200, 30, 255]);
  });

  it('3x3 image with a centre hole and a patch radius larger than the image', () => {
    const img = makeImage(3, 3, (x, y) => (x === 1 && y === 1 ? [255, 0, 0, 255] : [40, 40, 200, 255]));
    const hole = new Uint8Array(9);
    hole[4] = 1;
    const res = fillContentAware(img, hole, { patchRadius: 9, seed: 3 });
    expect(Array.from(res.image.data.slice(16, 20))).toEqual([40, 40, 200, 255]);
    expect(res.patchRadius).toBeLessThanOrEqual(1);
  });

  it('hole touching the image border and a one-pixel-wide image still fill without reading outside', () => {
    const img = periodicImage(32, 32, 4, 3);
    const hole = rectMask(32, 32, 0, 0, 6, 32); // whole left strip
    const res = fillContentAware(img, hole, { seed: 1 });
    expect(res.filled).toBe(6 * 32);
    expect(meanAbsErr(img, res.image, hole)).toBeLessThan(25);

    const col = makeImage(1, 12, (_x, y) => [y * 10, 0, 0, 255]);
    const holeC = new Uint8Array(12);
    holeC[5] = 1;
    const resC = fillContentAware(col, holeC, { seed: 1 });
    expect(resC.filled).toBe(1);
    for (let y = 0; y < 12; y++) {
      if (y !== 5) expect(resC.image.data[y * 4]).toBe(y * 10);
    }
  });

  it('single-scale and the all-transform search both stay deterministic on tiny images', () => {
    const img = noiseImage(6, 6, 4);
    const hole = rectMask(6, 6, 2, 2, 4, 4);
    const opts = { seed: 12, allowRotation: true, allowScale: true, allowMirror: true };
    const a = fillContentAware(img, hole, opts);
    const b = fillContentAware(img, hole, opts);
    expect(sameBytes(a.image.data, b.image.data)).toBe(true);
  });

  it('memory estimate is linear in pixels and uses the documented constant', () => {
    expect(estimateCafMemory(100, 100)).toBe(100 * 100 * CAF_BYTES_PER_PIXEL);
    expect(estimateCafMemory(0, 10)).toBe(0);
  });
});
