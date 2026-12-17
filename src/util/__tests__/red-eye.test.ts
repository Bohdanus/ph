import { describe, expect, it } from 'vitest';

import {
  catchlightStrength,
  correctRedEye,
  MAX_DILATE_PX,
  MIN_SEED_PIXELS,
  petEyeScore,
  RED_EYE_MAX_REGION_PIXELS,
  redEyeRegionAroundPoint,
  redEyeScore,
  rgbHueDegrees,
  segmentRedEye,
  type RedEyeImage,
  type RedEyeOptions,
  type RedEyeRegion,
} from '../red-eye.ts';

type Rgba = readonly [number, number, number, number];

const SKIN: Rgba = [224, 172, 150, 255];
const SCLERA: Rgba = [236, 232, 228, 255];
const IRIS: Rgba = [92, 62, 44, 255];
const RED_PUPIL: Rgba = [205, 38, 34, 255];
const CATCHLIGHT: Rgba = [252, 246, 240, 255];
const GREEN_GLARE: Rgba = [70, 210, 100, 255];

const SIZE = 40;
const CENTER = 20;
const REGION: RedEyeRegion = { x: 8, y: 8, width: 24, height: 24 };

interface Image extends RedEyeImage {
  data: Uint8ClampedArray;
}

const px = (image: RedEyeImage, x: number, y: number): number[] => {
  const o = (y * image.width + x) * 4;
  return Array.from(image.data.slice(o, o + 4));
};

const setPx = (image: Image, x: number, y: number, rgba: readonly number[]): void => {
  image.data.set(rgba, (y * image.width + x) * 4);
};

const lerpRgba = (a: Rgba, b: Rgba, t: number): number[] => a.map((v, i) => Math.round(v + (b[i] - v) * t));

/**
 * A synthetic frontal eye: skin, round sclera, iris, and a pupil of `pupil` colour with an
 * anti-aliased one-pixel edge, plus a two-pixel catchlight inside the pupil.
 */
const makeEye = (pupil: Rgba = RED_PUPIL, pupilRadius = 4.5): Image => {
  const image: Image = { width: SIZE, height: SIZE, data: new Uint8ClampedArray(SIZE * SIZE * 4) };
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const d = Math.hypot(x - CENTER, y - CENTER);
      let color: number[] = [...SKIN];
      if (d <= 12) color = [...SCLERA];
      if (d <= 8) color = [...IRIS];
      if (d <= pupilRadius + 1) color = lerpRgba(IRIS, pupil, Math.min(1, Math.max(0, pupilRadius + 1 - d)));
      setPx(image, x, y, color);
    }
  }
  setPx(image, 18, 18, CATCHLIGHT);
  setPx(image, 19, 18, CATCHLIGHT);
  return image;
};

const clone = (image: Image): Image => ({ ...image, data: new Uint8ClampedArray(image.data) });

const luma = (p: readonly number[]): number => 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];

const changedPixels = (before: Image, after: Image): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (let y = 0; y < before.height; y++) {
    for (let x = 0; x < before.width; x++) {
      if (px(before, x, y).some((v, i) => v !== px(after, x, y)[i])) out.push([x, y]);
    }
  }
  return out;
};

const run = (image: Image, options: RedEyeOptions = {}, region: RedEyeRegion = REGION) => {
  const copy = clone(image);
  const result = correctRedEye(copy, region, options);
  return { copy, result };
};

describe('red-eye scoring primitives', () => {
  it('scores a red pupil high and skin, sclera, iris and dark noise low', () => {
    expect(redEyeScore(205, 38, 34)).toBeGreaterThan(0.8);
    expect(redEyeScore(224, 172, 150)).toBeLessThan(0.3);
    expect(redEyeScore(236, 232, 228)).toBeLessThan(0.05);
    expect(redEyeScore(92, 62, 44)).toBeLessThan(0.5);
    expect(redEyeScore(30, 2, 2)).toBe(0);
  });

  it('computes hue in degrees', () => {
    expect(rgbHueDegrees(255, 0, 0)).toBe(0);
    expect(rgbHueDegrees(0, 255, 0)).toBe(120);
    expect(rgbHueDegrees(0, 0, 255)).toBe(240);
    expect(rgbHueDegrees(128, 128, 128)).toBe(0);
  });

  it('scores pet glare by hue window, and wraps the window through zero', () => {
    expect(petEyeScore(70, 210, 100)).toBeGreaterThan(0.6);
    expect(petEyeScore(205, 38, 34)).toBe(0);
    expect(petEyeScore(205, 38, 34, { min: 330, max: 30 })).toBeGreaterThan(0.6);
    expect(petEyeScore(70, 210, 100, { min: 330, max: 30 })).toBe(0);
    expect(petEyeScore(40, 40, 40)).toBe(0);
  });

  it('flags only bright desaturated pixels as catchlights', () => {
    expect(catchlightStrength(...(CATCHLIGHT.slice(0, 3) as [number, number, number]))).toBe(1);
    expect(catchlightStrength(205, 38, 34)).toBe(0);
    expect(catchlightStrength(255, 120, 110)).toBeLessThan(0.1);
    expect(catchlightStrength(60, 60, 60)).toBe(0);
  });

  it('builds a clamped-friendly square region around a click', () => {
    expect(redEyeRegionAroundPoint(10, 10, 3)).toEqual({ x: 7, y: 7, width: 7, height: 7 });
  });
});

describe('red mode correction', () => {
  it('turns the red pupil neutral and darker, keeping it a pupil-shaped blob', () => {
    const before = makeEye();
    const { copy, result } = run(before);
    expect(result.status).toBe('changed');
    expect(result.pixelsChanged).toBeGreaterThan(20);
    for (const [x, y] of [
      [20, 20],
      [22, 22],
      [20, 23],
      [17, 21],
    ] as const) {
      const was = px(before, x, y);
      const now = px(copy, x, y);
      expect(Math.max(...now.slice(0, 3)) - Math.min(...now.slice(0, 3))).toBeLessThanOrEqual(2);
      expect(luma(now)).toBeLessThan(luma(was) * 0.5);
      expect(now[0]).toBeLessThan(80);
    }
  });

  it('leaves the catchlight pixels bit-exact', () => {
    const before = makeEye();
    for (const options of [{}, { pupilSize: 100, darkenAmount: 100, feather: 4 }, { pupilSize: 0, darkenAmount: 0 }]) {
      const { copy } = run(before, options);
      expect(px(copy, 18, 18)).toEqual(Array.from(CATCHLIGHT));
      expect(px(copy, 19, 18)).toEqual(Array.from(CATCHLIGHT));
    }
  });

  it('never touches pixels outside the region, nor skin and distant sclera inside it', () => {
    const before = makeEye();
    // A pupil-coloured blob outside the region must stay red.
    for (const [x, y] of [
      [2, 2],
      [3, 2],
      [2, 3],
      [3, 3],
    ] as const) {
      setPx(before, x, y, RED_PUPIL);
    }
    const { copy } = run(before, { pupilSize: 100, darkenAmount: 100, feather: 4 });
    for (const [x, y] of changedPixels(before, copy)) {
      const inRegion = x >= REGION.x && y >= REGION.y && x < REGION.x + REGION.width && y < REGION.y + REGION.height;
      expect(inRegion).toBe(true);
      expect(Math.hypot(x - CENTER, y - CENTER)).toBeLessThan(5.5 + MAX_DILATE_PX + 4);
    }
    expect(px(copy, 2, 2)).toEqual(Array.from(RED_PUPIL));
    expect(px(copy, 8, 8)).toEqual(Array.from(SKIN));
    expect(px(copy, 33, 20)).toEqual(Array.from(SKIN));
  });

  it('does not correct a disconnected red patch in the region when picking one pupil', () => {
    const before = makeEye();
    const patch = [
      [9, 9],
      [10, 9],
      [9, 10],
      [10, 10],
    ] as const;
    for (const [x, y] of patch) setPx(before, x, y, [200, 60, 50, 255]);
    const { copy } = run(before);
    for (const [x, y] of patch) expect(px(copy, x, y)).toEqual([200, 60, 50, 255]);
    expect(luma(px(copy, 20, 20))).toBeLessThan(luma(px(before, 20, 20)));
  });

  it('keeps a moderately red non-pupil patch (score below the default threshold) out of the mask', () => {
    const before = makeEye();
    const patch = [
      [29, 29],
      [30, 29],
      [29, 30],
      [30, 30],
    ] as const;
    for (const [x, y] of patch) setPx(before, x, y, [230, 118, 110, 255]); // redness about 0.48
    const { copy } = run(before, { maxPupils: Infinity });
    for (const [x, y] of patch) expect(px(copy, x, y)).toEqual([230, 118, 110, 255]);
  });

  it('is a byte-exact no-op on a region with no red pupil', () => {
    const before = makeEye([30, 24, 22, 255]); // dark neutral pupil
    const { copy, result } = run(before, { pupilSize: 100, darkenAmount: 100 });
    expect(result.status).toBe('no-pupil');
    expect(result.pixelsChanged).toBe(0);
    expect(Array.from(copy.data)).toEqual(Array.from(before.data));
  });

  it('is a no-op when the region misses the red pupil', () => {
    const before = makeEye();
    const { copy, result } = run(before, {}, { x: 0, y: 0, width: 8, height: 8 });
    expect(result.status).toBe('no-pupil');
    expect(Array.from(copy.data)).toEqual(Array.from(before.data));
  });

  it('only changes pixels inside a region that clips the pupil', () => {
    const before = makeEye();
    const clip: RedEyeRegion = { x: 20, y: 8, width: 12, height: 24 };
    const { copy, result } = run(before, {}, clip);
    expect(result.status).toBe('changed');
    for (const [x] of changedPixels(before, copy)) expect(x).toBeGreaterThanOrEqual(20);
  });

  it('preserves alpha everywhere, and does not touch fully transparent pixels', () => {
    const before = makeEye();
    setPx(before, 21, 21, [RED_PUPIL[0], RED_PUPIL[1], RED_PUPIL[2], 140]);
    setPx(before, 22, 20, [RED_PUPIL[0], RED_PUPIL[1], RED_PUPIL[2], 0]);
    const { copy } = run(before, { pupilSize: 100, darkenAmount: 100 });
    for (let i = 3; i < before.data.length; i += 4) expect(copy.data[i]).toBe(before.data[i]);
    expect(px(copy, 22, 20)).toEqual([RED_PUPIL[0], RED_PUPIL[1], RED_PUPIL[2], 0]);
    expect(luma(px(copy, 21, 21))).toBeLessThan(luma(px(before, 21, 21)));
  });

  it('is deterministic', () => {
    const before = makeEye();
    const a = run(before, { pupilSize: 63, darkenAmount: 41, feather: 2 });
    const b = run(before, { pupilSize: 63, darkenAmount: 41, feather: 2 });
    expect(Array.from(a.copy.data)).toEqual(Array.from(b.copy.data));
    expect(a.result).toEqual(b.result);
    const s1 = segmentRedEye(before, REGION, { pupilSize: 63 });
    const s2 = segmentRedEye(before, REGION, { pupilSize: 63 });
    expect(Array.from(s1.weights)).toEqual(Array.from(s2.weights));
  });

  it('does not modify the image when only segmenting', () => {
    const before = makeEye();
    const snapshot = Array.from(before.data);
    segmentRedEye(before, REGION);
    expect(Array.from(before.data)).toEqual(snapshot);
  });

  it('pupilSize grows the corrected area monotonically (weights are pointwise nested)', () => {
    const before = makeEye();
    const sizes = [0, 20, 40, 60, 80, 100];
    const segs = sizes.map((pupilSize) => segmentRedEye(before, REGION, { pupilSize }));
    for (let s = 1; s < segs.length; s++) {
      for (let i = 0; i < segs[s].weights.length; i++) {
        expect(segs[s].weights[i]).toBeGreaterThanOrEqual(segs[s - 1].weights[i]);
      }
      expect(segs[s].pupilArea).toBeGreaterThanOrEqual(segs[s - 1].pupilArea);
    }
    const sum = (w: Float32Array) => w.reduce((a, v) => a + v, 0);
    expect(sum(segs[5].weights)).toBeGreaterThan(sum(segs[0].weights));
  });

  it('darkenAmount darkens monotonically; 0 desaturates without darkening', () => {
    const before = makeEye();
    const amounts = [0, 25, 50, 75, 100];
    const outs = amounts.map((darkenAmount) => run(before, { darkenAmount }).copy);
    for (const [x, y] of [
      [20, 20],
      [22, 22],
      [17, 21],
    ] as const) {
      for (let k = 1; k < outs.length; k++) {
        const prev = px(outs[k - 1], x, y);
        const cur = px(outs[k], x, y);
        for (let c = 0; c < 3; c++) expect(cur[c]).toBeLessThanOrEqual(prev[c]);
      }
      expect(luma(px(outs[4], x, y))).toBeLessThan(luma(px(outs[0], x, y)));
    }
    const zero = px(outs[0], 20, 20);
    expect(zero[0]).toBe(zero[1]);
    expect(zero[1]).toBe(zero[2]);
    expect(zero[0]).toBe(Math.round((38 + 34) / 2));
  });

  it('keeps luminance structure: a brighter pupil pixel stays brighter after correction', () => {
    const before = makeEye();
    // A pupil gradient: same redness band, varying green/blue.
    const levels = [22, 30, 38, 46, 54];
    levels.forEach((v, i) => setPx(before, 20 + i - 2, 22, [220, v, v, 255]));
    const { copy } = run(before, { darkenAmount: 70 });
    const outs = levels.map((_, i) => px(copy, 20 + i - 2, 22)[1]);
    for (let i = 1; i < outs.length; i++) expect(outs[i]).toBeGreaterThan(outs[i - 1]);
    expect(outs[4] - outs[0]).toBeGreaterThan(0);
  });

  it('fills an enclosed non-red hole so the pupil is one solid shape', () => {
    const before = makeEye();
    setPx(before, 21, 21, [30, 28, 26, 255]); // dark neutral speck inside the pupil
    const seg = segmentRedEye(before, REGION);
    const index = 21 - REGION.x + (21 - REGION.y) * REGION.width;
    expect(seg.pupil[index]).toBe(1);
    expect(seg.weights[index]).toBe(1);
  });

  it('treats out-of-range and non-finite parameters as clamped or defaulted', () => {
    const before = makeEye();
    const hi = run(before, { pupilSize: 1e9, darkenAmount: 1e9, feather: 99 }).copy;
    const max = run(before, { pupilSize: 100, darkenAmount: 100, feather: 4 }).copy;
    expect(Array.from(hi.data)).toEqual(Array.from(max.data));
    const lo = run(before, { pupilSize: -5, darkenAmount: -5 }).copy;
    const min = run(before, { pupilSize: 0, darkenAmount: 0 }).copy;
    expect(Array.from(lo.data)).toEqual(Array.from(min.data));
    const nan = run(before, { pupilSize: NaN, darkenAmount: NaN, feather: NaN }).copy;
    const def = run(before).copy;
    expect(Array.from(nan.data)).toEqual(Array.from(def.data));
  });

  it('handles degenerate and out-of-bounds regions without throwing or writing', () => {
    const before = makeEye();
    for (const region of [
      { x: 0, y: 0, width: 0, height: 10 },
      { x: 100, y: 100, width: 10, height: 10 },
      { x: -50, y: -50, width: 10, height: 10 },
      { x: NaN, y: 0, width: 10, height: 10 },
    ]) {
      const { copy, result } = run(before, {}, region);
      expect(result.status).toBe('empty-region');
      expect(Array.from(copy.data)).toEqual(Array.from(before.data));
    }
    const wide = run(before, {}, { x: -10, y: -10, width: 100, height: 100 });
    expect(wide.result.status).toBe('changed');
    const fractional = run(before, {}, { x: 7.6, y: 7.2, width: 24.3, height: 24.1 });
    expect(fractional.result.region).toEqual({ x: 7, y: 7, width: 25, height: 25 });
  });

  it('picks the larger pupil by default, and both with maxPupils Infinity', () => {
    const image: Image = { width: 60, height: 30, data: new Uint8ClampedArray(60 * 30 * 4) };
    for (let i = 0; i < 60 * 30; i++) image.data.set(SKIN, i * 4);
    const disc = (cx: number, cy: number, r: number) => {
      for (let y = 0; y < 30; y++)
        for (let x = 0; x < 60; x++) if (Math.hypot(x - cx, y - cy) <= r) setPx(image, x, y, RED_PUPIL);
    };
    disc(12, 15, 5);
    disc(46, 15, 3);
    const whole: RedEyeRegion = { x: 0, y: 0, width: 60, height: 30 };
    const one = run(image as never, {}, whole).copy;
    expect(px(one, 12, 15)[0]).toBeLessThan(120);
    expect(px(one, 46, 15)).toEqual(Array.from(RED_PUPIL));
    const both = run(image as never, { maxPupils: Infinity }, whole).copy;
    expect(px(both, 12, 15)[0]).toBeLessThan(120);
    expect(px(both, 46, 15)[0]).toBeLessThan(120);
  });

  it('discards seed noise smaller than the minimum seed size', () => {
    expect(MIN_SEED_PIXELS).toBeGreaterThan(1);
    const image = makeEye([30, 24, 22, 255]);
    setPx(image, 20, 20, RED_PUPIL);
    const { result } = run(image);
    expect(result.status).toBe('no-pupil');
  });
});

describe('pet mode', () => {
  /** Green glare pupil with a small catchlight and optionally a large white glare patch. */
  const makePetEye = (whitePatch: boolean): Image => {
    const image = makeEye(GREEN_GLARE, 8);
    setPx(image, 27, 19, CATCHLIGHT);
    setPx(image, 27, 20, CATCHLIGHT);
    if (whitePatch) {
      for (let y = 15; y <= 25; y++) for (let x = 15; x <= 25; x++) setPx(image, x, y, [250, 248, 240, 255]);
    }
    return image;
  };

  it('neutralizes and darkens a green glare pupil while the catchlight stays exact', () => {
    const before = makePetEye(false);
    const { copy, result } = run(before, { mode: 'pet' });
    expect(result.status).toBe('changed');
    const now = px(copy, 14, 22);
    expect(Math.max(...now.slice(0, 3)) - Math.min(...now.slice(0, 3))).toBeLessThanOrEqual(2);
    expect(luma(now)).toBeLessThan(luma(px(before, 21, 22)) * 0.6);
    expect(px(copy, 27, 19)).toEqual(Array.from(CATCHLIGHT));
    expect(px(copy, 27, 20)).toEqual(Array.from(CATCHLIGHT));
    expect(px(copy, 18, 18)).toEqual(Array.from(CATCHLIGHT));
    expect(px(copy, 8, 8)).toEqual(Array.from(SKIN));
  });

  it('treats a large enclosed white area as glare, not a catchlight', () => {
    const before = makePetEye(true);
    const { copy } = run(before, { mode: 'pet', pupilSize: 60, darkenAmount: 100 });
    const was = px(before, 21, 22);
    const now = px(copy, 21, 22);
    expect(luma(now)).toBeLessThan(luma(was) * 0.3);
    expect(px(copy, 27, 19)).toEqual(Array.from(CATCHLIGHT)); // the small one is still preserved
    // The same patch is preserved when the glare rule is disabled.
    const kept = run(before, { mode: 'pet', pupilSize: 60, glareFraction: Infinity }).copy;
    expect(px(kept, 21, 22)).toEqual(was);
  });

  it('modes are exclusive: red mode ignores green glare, pet mode ignores a red pupil', () => {
    const green = makePetEye(false);
    const redResult = run(green, { mode: 'red' });
    expect(redResult.result.status).toBe('no-pupil');
    expect(Array.from(redResult.copy.data)).toEqual(Array.from(green.data));
    const red = makeEye();
    const petResult = run(red, { mode: 'pet' });
    expect(petResult.result.status).toBe('no-pupil');
    expect(Array.from(petResult.copy.data)).toEqual(Array.from(red.data));
  });

  it('honours a configurable (wrapping) hue range', () => {
    const red = makeEye();
    const { result, copy } = run(red, { mode: 'pet', petHueRange: { min: 330, max: 30 } });
    expect(result.status).toBe('changed');
    expect(luma(px(copy, 20, 21))).toBeLessThan(luma(px(red, 20, 21)));
  });

  it('pupilSize and darkenAmount stay monotone in pet mode', () => {
    const before = makePetEye(false);
    const small = segmentRedEye(before, REGION, { mode: 'pet', pupilSize: 10 });
    const large = segmentRedEye(before, REGION, { mode: 'pet', pupilSize: 90 });
    for (let i = 0; i < small.weights.length; i++) expect(large.weights[i]).toBeGreaterThanOrEqual(small.weights[i]);
    const light = run(before, { mode: 'pet', darkenAmount: 10 }).copy;
    const dark = run(before, { mode: 'pet', darkenAmount: 90 }).copy;
    expect(luma(px(dark, 21, 22))).toBeLessThan(luma(px(light, 21, 22)));
  });
});

describe('option robustness', () => {
  it('treats a petHueRange spanning a full turn as every hue', () => {
    expect(petEyeScore(70, 210, 100, { min: 0, max: 360 })).toBeGreaterThan(0.3);
    expect(petEyeScore(70, 210, 100, { min: -Infinity, max: Infinity })).toBeGreaterThan(0.3);
  });

  it('clamps infinite option values to their bounds and NaN to the default', () => {
    const before = makeEye();
    const bytes = (o: RedEyeOptions) => Array.from(run(before, o).copy.data);
    expect(bytes({ darkenAmount: Infinity })).toEqual(bytes({ darkenAmount: 100 }));
    expect(bytes({ darkenAmount: -Infinity })).toEqual(bytes({ darkenAmount: 0 }));
    expect(bytes({ darkenAmount: Infinity })).not.toEqual(bytes({}));
    expect(bytes({ pupilSize: Infinity })).toEqual(bytes({ pupilSize: 100 }));
    expect(bytes({ pupilSize: -Infinity })).toEqual(bytes({ pupilSize: 0 }));
    expect(bytes({ feather: Infinity })).toEqual(bytes({ feather: 4 }));
    expect(bytes({ neutralFloor: Infinity })).toEqual(bytes({ neutralFloor: 255 }));
    expect(bytes({ darkenAmount: NaN })).toEqual(bytes({}));
  });
});

describe('review fixes (9 Dec 2026)', () => {
  it('treats a negative glareFraction like an unset one, not as "every hole is glare"', () => {
    const image = makeEye();
    const negative = run(image, { mode: 'red', glareFraction: -1 });
    const unset = run(makeEye(), { mode: 'red' });
    expect(Array.from(negative.copy.data)).toEqual(Array.from(unset.copy.data));
  });

  it('hands out a frozen empty region that a caller cannot change for the next call', () => {
    const image = makeEye();
    const first = segmentRedEye(image, { x: 0, y: 0, width: 0, height: 5 }).region;
    expect(Object.isFrozen(first)).toBe(true);
    expect(() => {
      (first as { width: number }).width = 99;
    }).toThrow();
    expect(segmentRedEye(image, { x: 0, y: 0, width: 0, height: 5 }).region.width).toBe(0);
  });

  it('returns empty arrays, as documented, when no pupil is found', () => {
    const skin: Image = { width: 20, height: 20, data: new Uint8ClampedArray(20 * 20 * 4) };
    for (let i = 0; i < 400; i += 1) skin.data.set(SKIN, i * 4);
    const seg = segmentRedEye(skin, { x: 0, y: 0, width: 20, height: 20 });
    expect(seg.status).toBe('no-pupil');
    expect(seg.weights.length).toBe(0);
    expect(seg.pupil.length).toBe(0);
  });
});

describe('documented guarantees (independent review)', () => {
  const smoothstep01 = (edge0: number, edge1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };

  /** A flat background with a hard-edged pupil disc of radius `radius` at the centre. */
  const makeDisc = (background: Rgba, pupil: Rgba, radius: number, size = 40): Image => {
    const image: Image = { width: size, height: size, data: new Uint8ClampedArray(size * size * 4) };
    const c = size / 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) setPx(image, x, y, Math.hypot(x - c, y - c) <= radius ? pupil : background);
    }
    return image;
  };

  const whole = (image: RedEyeImage): RedEyeRegion => ({ x: 0, y: 0, width: image.width, height: image.height });

  it('scales the feather ring by the neighbour pixel own score: neutral surroundings stay at weight 0', () => {
    // pupilSize 0 means no dilation, so everything outside the disc is feather ring.
    const ringWeight = (surround: Rgba): number => {
      const image = makeDisc(surround, RED_PUPIL, 4);
      const seg = segmentRedEye(image, whole(image), { pupilSize: 0, feather: 2 });
      expect(seg.status).toBe('ok');
      return seg.weights[20 * 40 + 25]; // the first pixel outside the disc on the centre row
    };
    expect(ringWeight([100, 100, 100, 255])).toBe(0); // redness 0
    const low = ringWeight([100, 70, 70, 255]); // redness 0.3
    const high = ringWeight([100, 50, 50, 255]); // redness 0.5
    expect(low).toBeGreaterThan(0);
    // Same geometry, so the ratio of the two ring weights is the ratio of smoothsteps between a
    // quarter of the 0.65 grow threshold and the threshold itself (3.97); no scaling gives 1,
    // a ramp starting at 0 gives 1.95.
    const expected = smoothstep01(0.1625, 0.65, 0.5) / smoothstep01(0.1625, 0.65, 0.3);
    expect(high / low).toBeCloseTo(expected, 1);
    expect(high).toBeLessThan(0.8);
  });

  it('never brightens an already dark pixel: the neutral level is capped at the pixel own base', () => {
    const dark: Rgba = [60, 3, 3, 255]; // redness 0.95, base (G + B) / 2 = 3, below the default floor 10
    const image = makeDisc(SKIN, dark, 4);
    for (const options of [{}, { neutralFloor: 100 }, { darkenAmount: 100 }, { darkenAmount: 0, neutralFloor: 200 }]) {
      const { copy } = run(image, options, whole(image));
      expect(px(copy, 20, 20), JSON.stringify(options)).toEqual([3, 3, 3, 255]);
    }
  });

  it('at darkenAmount 100 only 90 percent of the distance to neutralFloor is covered, so texture survives', () => {
    const before = makeEye();
    const centre = (options: RedEyeOptions): number[] => px(run(before, options).copy, 20, 20);
    // base (38 + 34) / 2 = 36: 36 - (36 - 10) * 0.9 = 12.6 -> 13 (a full range would give the floor, 10)
    expect(centre({ darkenAmount: 100 })).toEqual([13, 13, 13, 255]);
    expect(centre({ darkenAmount: 0 })).toEqual([36, 36, 36, 255]);
    const gradient = makeEye();
    const levels = [22, 30, 38, 46, 54];
    levels.forEach((v, i) => setPx(gradient, 20 + i - 2, 22, [220, v, v, 255]));
    const out = run(gradient, { darkenAmount: 100 }).copy;
    expect(levels.map((_, i) => px(out, 20 + i - 2, 22)[1])).toEqual([11, 12, 13, 14, 14]);
  });

  it('neutralFloor sets the level the darkening moves toward', () => {
    const before = makeEye();
    const centre = (neutralFloor?: number): number[] =>
      px(run(before, { darkenAmount: 100, neutralFloor }).copy, 20, 20);
    expect(centre(0)).toEqual([4, 4, 4, 255]); // 36 - 36 * 0.9 = 3.6
    expect(centre(undefined)).toEqual([13, 13, 13, 255]); // default floor 10
    expect(centre(30)).toEqual([31, 31, 31, 255]); // 36 - 6 * 0.9 = 30.6
    expect(centre(-40)).toEqual(centre(0)); // clamped to 0..255
  });

  it('refuses regions over RED_EYE_MAX_REGION_PIXELS and images whose data is too short', () => {
    expect(RED_EYE_MAX_REGION_PIXELS).toBe(4_000_000);
    const huge: RedEyeImage = { width: 2001, height: 2001, data: new Uint8ClampedArray(0) }; // 4,004,001 px
    const seg = segmentRedEye(huge, whole(huge));
    expect(seg.status).toBe('region-too-large');
    expect(seg.weights.length).toBe(0);
    expect(seg.region).toEqual({ x: 0, y: 0, width: 2001, height: 2001 });
    const result = correctRedEye(huge, whole(huge));
    expect(result.status).toBe('region-too-large');
    expect(result.pixelsChanged).toBe(0);

    // Exactly 4,000,000 pixels is allowed (and, on flat skin, finds no pupil).
    const limit: Image = { width: 4000, height: 1000, data: new Uint8ClampedArray(4000 * 1000 * 4) };
    for (let i = 0; i < 4000 * 1000; i++) limit.data.set(SKIN, i * 4);
    expect(correctRedEye(limit, whole(limit)).status).toBe('no-pupil');

    const short: RedEyeImage = { width: 10, height: 10, data: new Uint8ClampedArray(10 * 10 * 4 - 1).fill(200) };
    const refused = correctRedEye(short, whole(short));
    expect(refused.status).toBe('empty-region');
    expect(refused.region).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(Array.from(short.data).every((v) => v === 200)).toBe(true);
  });

  it('dilates by at most 3 px, however large the pupil', () => {
    expect(MAX_DILATE_PX).toBe(3); // the literal 3 below must follow the documented cap
    const image = makeDisc([150, 140, 130, 255], RED_PUPIL, 14, 64);
    const seg = segmentRedEye(image, whole(image), { pupilSize: 100, feather: 0 });
    const pupil: Array<[number, number]> = [];
    for (let i = 0; i < seg.pupil.length; i++) if (seg.pupil[i] === 1) pupil.push([i % 64, Math.floor(i / 64)]);
    expect(pupil.length).toBeGreaterThan(500);
    let farthest = 0;
    for (let i = 0; i < seg.weights.length; i++) {
      if (seg.weights[i] === 0) continue;
      const x = i % 64;
      const y = Math.floor(i / 64);
      let nearest = Infinity;
      for (const [px0, py0] of pupil) nearest = Math.min(nearest, Math.hypot(x - px0, y - py0));
      farthest = Math.max(farthest, nearest);
    }
    expect(farthest).toBe(3); // dilated, but never past the cap (0.3 x radius 14 would allow 4)
  });

  it('uses Rec. 601 luma, not (G + B) / 2, as the neutral level in pet mode', () => {
    const yellowGreen: Rgba = [200, 230, 40, 255]; // luma 199.4, (G + B) / 2 = 135
    const before = makeEye(yellowGreen, 6);
    const { copy, result } = run(before, { mode: 'pet', darkenAmount: 0 });
    expect(result.status).toBe('changed');
    expect(px(copy, 20, 21)).toEqual([199, 199, 199, 255]);
  });

  it('corrects the rim of a catchlight partially, along a smooth ramp in luma and in saturation', () => {
    expect(catchlightStrength(192, 193, 192)).toBeCloseTo(0.5, 1); // luma half way between 170 and 215
    expect(catchlightStrength(255, 220, 147)).toBeCloseTo(0.5, 1); // saturation half way between 0.30 and 0.55
    expect(catchlightStrength(175, 175, 175)).toBeGreaterThan(0);
    expect(catchlightStrength(175, 175, 175)).toBeLessThan(0.1);
    expect(catchlightStrength(210, 210, 210)).toBeGreaterThan(0.9);
    expect(catchlightStrength(210, 210, 210)).toBeLessThan(1);

    const before = makeEye();
    setPx(before, 21, 21, [192, 193, 192, 255]); // a rim pixel inside the pupil
    const seg = segmentRedEye(before, REGION);
    const weight = seg.weights[21 - REGION.x + (21 - REGION.y) * REGION.width];
    expect(weight).toBeGreaterThan(0.4);
    expect(weight).toBeLessThan(0.6);
    const { copy } = run(before);
    const now = px(copy, 21, 21)[0];
    expect(now).toBeLessThan(192);
    expect(now).toBeGreaterThan(100);
  });

  it('skips fully transparent pixels when scoring, so a larger transparent red blob cannot win maxPupils 1', () => {
    const before = makeEye(RED_PUPIL, 3);
    const blob: Array<[number, number]> = [];
    for (let y = 9; y <= 15; y++) for (let x = 25; x <= 31; x++) blob.push([x, y]); // 49 px, more than the pupil
    for (const [x, y] of blob) setPx(before, x, y, [RED_PUPIL[0], RED_PUPIL[1], RED_PUPIL[2], 0]);
    const { copy, result } = run(before);
    expect(result.status).toBe('changed');
    expect(px(copy, 20, 20)[0]).toBeLessThan(120);
    for (const [x, y] of blob) expect(px(copy, x, y)).toEqual([RED_PUPIL[0], RED_PUPIL[1], RED_PUPIL[2], 0]);
  });

  it('breaks a tie between equal pupils by the earliest pixel in row-major order', () => {
    const image: Image = { width: 40, height: 40, data: new Uint8ClampedArray(40 * 40 * 4) };
    for (let i = 0; i < 40 * 40; i++) image.data.set(SKIN, i * 4);
    const square = (x0: number, y0: number): Array<[number, number]> => {
      const out: Array<[number, number]> = [];
      for (let y = y0; y < y0 + 3; y++) for (let x = x0; x < x0 + 3; x++) out.push([x, y]);
      return out;
    };
    const early = square(26, 6); // first pixel in the top row, though it is the right-most
    const late = square(6, 20);
    for (const [x, y] of [...early, ...late]) setPx(image, x, y, RED_PUPIL);
    const { copy, result } = run(image, {}, whole(image));
    expect(result.status).toBe('changed');
    expect(px(copy, 27, 7)[0]).toBeLessThan(120);
    for (const [x, y] of late) expect(px(copy, x, y)).toEqual(Array.from(RED_PUPIL));
  });

  it('a petHueRange with min equal to max admits one hue, with the soft edge around it', () => {
    const hue = rgbHueDegrees(70, 210, 100);
    expect(petEyeScore(70, 210, 100, { min: hue, max: hue })).toBeGreaterThan(0.6);
    expect(petEyeScore(40, 60, 220, { min: hue, max: hue })).toBe(0); // blue
  });
});
