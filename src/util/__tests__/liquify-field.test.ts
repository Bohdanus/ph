import { describe, expect, it } from 'vitest';

import {
  DEFAULT_FOLDOVER_MIN_DETERMINANT,
  LIQUIFY_FIELD_CHANNELS,
  LIQUIFY_OUTSIDE_DISPLACEMENT,
  MAX_LIQUIFY_DAB_DELTA,
  MAX_LIQUIFY_DAB_RADIUS,
  MAX_LIQUIFY_FIELD_PIXELS,
  MAX_LIQUIFY_HARDNESS,
  MAX_LIQUIFY_STROKE_DABS,
  MAX_LIQUIFY_TWIRL_ANGLE,
  analyzeFoldover,
  bloatDab,
  cloneLiquifyField,
  composeDisplacement,
  createLiquifyField,
  falloffWeight,
  fieldFromHomography,
  invertDisplacement,
  isIdentityField,
  liquifyFieldBytes,
  liquifyFieldFromFunction,
  markFieldDirty,
  pushDab,
  pushStroke,
  puckerDab,
  reconstructDab,
  sampleDisplacement,
  twirlDab,
  warpWithField,
  type LiquifyField,
  type RasterLike,
} from '../liquify-field.ts';
import { ClonePyramid, sampleCloneSource } from '../clone-resample.ts';
import { IDENTITY_HOMOGRAPHY, type Homography } from '../homography.ts';
import { resampleThroughHomography } from '../homography-resample.ts';

type Rgba = [number, number, number, number];

function makeImage(width: number, height: number, pixel: (x: number, y: number) => Rgba): RasterLike {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { data, width, height };
}

/** Deterministic 32-bit LCG so fixtures never change between runs. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function noiseImage(width: number, height: number, seed: number): RasterLike {
  const random = seeded(seed);
  return makeImage(width, height, () => [
    Math.floor(random() * 256),
    Math.floor(random() * 256),
    Math.floor(random() * 256),
    1 + Math.floor(random() * 255),
  ]);
}

function maxAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i]! - b[i]!));
  return max;
}

function alphaCentroid(raster: { data: Uint8ClampedArray; width: number; height: number }): {
  x: number;
  y: number;
  mass: number;
} {
  let mass = 0;
  let sx = 0;
  let sy = 0;
  for (let y = 0; y < raster.height; y++) {
    for (let x = 0; x < raster.width; x++) {
      const a = raster.data[(y * raster.width + x) * 4 + 3]!;
      mass += a;
      sx += a * (x + 0.5);
      sy += a * (y + 0.5);
    }
  }
  return { x: sx / mass, y: sy / mass, mass: mass / 255 };
}

function gaussianBlob(size: number, cx: number, cy: number, sigma: number): RasterLike {
  return makeImage(size, size, (x, y) => {
    const r2 = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2;
    return [255, 255, 255, Math.round(255 * Math.exp(-r2 / (2 * sigma * sigma)))];
  });
}

/** R = 3x, G = 2y, B = 0, opaque: linear in position, so bilinear sampling is exact on it. */
function rampImage(size: number): RasterLike {
  return makeImage(size, size, (x, y) => [3 * x, 2 * y, 0, 255]);
}

function constantField(width: number, height: number, dx: number, dy: number): LiquifyField {
  return liquifyFieldFromFunction(width, height, (_x, _y, out) => {
    out[0] = dx;
    out[1] = dy;
  });
}

/** Every non-zero entry must sit inside the dirty rectangle (the invariant warp and compose rely on). */
function expectDirtyCoversNonZero(field: LiquifyField): void {
  for (let y = 0; y < field.height; y++) {
    for (let x = 0; x < field.width; x++) {
      const i = (y * field.width + x) * 2;
      if (field.data[i] === 0 && field.data[i + 1] === 0) continue;
      const rect = field.dirty;
      expect(rect, `non-zero entry at ${x},${y} but no dirty rect`).not.toBeNull();
      expect(x >= rect!.x0 && x < rect!.x1 && y >= rect!.y0 && y < rect!.y1).toBe(true);
    }
  }
}

const C = { x: 32.5, y: 32.5 };

describe('field type, memory bound and validation', () => {
  it('stores two Float32 per pixel and reports the documented byte size', () => {
    const field = createLiquifyField(7, 5);
    expect(field.data).toBeInstanceOf(Float32Array);
    expect(field.data.length).toBe(7 * 5 * LIQUIFY_FIELD_CHANNELS);
    expect(liquifyFieldBytes(7, 5)).toBe(7 * 5 * 8);
    expect(liquifyFieldBytes(4096, 4096)).toBe(128 * 1024 * 1024);
    expect(field.dirty).toBeNull();
    expect(isIdentityField(field)).toBe(true);
  });

  it('refuses sizes that are not positive integers or exceed the cap, without allocating', () => {
    expect(MAX_LIQUIFY_FIELD_PIXELS).toBe(4096 * 4096);
    expect(() => createLiquifyField(4097, 4096)).toThrow(RangeError);
    expect(() => createLiquifyField(0, 4)).toThrow(RangeError);
    expect(() => createLiquifyField(4, -1)).toThrow(RangeError);
    expect(() => createLiquifyField(4.5, 4)).toThrow(RangeError);
    expect(() => createLiquifyField(Number.NaN, 4)).toThrow(RangeError);
  });

  it('rejects malformed dabs and mismatched sizes', () => {
    const field = createLiquifyField(16, 16);
    expect(() => pushDab(field, { center: C, radius: 0, delta: { x: 1, y: 0 } })).toThrow(RangeError);
    expect(() => pushDab(field, { center: C, radius: Number.NaN, delta: { x: 1, y: 0 } })).toThrow(RangeError);
    expect(() => pushDab(field, { center: { x: Number.NaN, y: 0 }, radius: 4, delta: { x: 1, y: 0 } })).toThrow(
      RangeError
    );
    expect(() => pushDab(field, { center: C, radius: 4, delta: { x: Number.POSITIVE_INFINITY, y: 0 } })).toThrow(
      RangeError
    );
    expect(() => twirlDab(field, { center: C, radius: 4, angle: Number.NaN })).toThrow(RangeError);
    expect(() => bloatDab(field, { center: C, radius: 4, strength: Number.NaN })).toThrow(RangeError);
    expect(() => bloatDab(field, { center: C, radius: 4, freeze: new Uint8Array(3) })).toThrow(RangeError);
    expect(() => composeDisplacement(field, createLiquifyField(8, 16))).toThrow(RangeError);
    expect(() => warpWithField(noiseImage(8, 8, 1), field)).toThrow(RangeError);
    expect(isIdentityField(field)).toBe(true);
  });

  it('rejects a NaN hardness like a NaN strength, instead of silently doing nothing', () => {
    const field = createLiquifyField(16, 16);
    const bad = { hardness: Number.NaN };
    const inside = { x: 8, y: 8 };
    expect(() => pushDab(field, { center: inside, radius: 4, delta: { x: 1, y: 0 }, ...bad })).toThrow(RangeError);
    expect(() => twirlDab(field, { center: inside, radius: 4, angle: 1, ...bad })).toThrow(RangeError);
    expect(() => bloatDab(field, { center: inside, radius: 4, ...bad })).toThrow(RangeError);
    expect(() => puckerDab(field, { center: inside, radius: 4, ...bad })).toThrow(RangeError);
    expect(() => reconstructDab(field, { center: inside, radius: 4, ...bad })).toThrow(RangeError);
    expect(() => pushStroke(field, { x: 2, y: 8 }, { x: 12, y: 8 }, { radius: 4, ...bad })).toThrow(RangeError);
    // A dab entirely off the canvas is validated too: the check runs before the footprint is clipped.
    expect(() => pushDab(field, { center: { x: -100, y: 8 }, radius: 4, delta: { x: 1, y: 0 }, ...bad })).toThrow(
      RangeError
    );
    expect(field.dirty).toBeNull();
    expect(isIdentityField(field)).toBe(true);
  });
});

describe('falloff', () => {
  it('is 1 at the centre, 0 at and beyond the edge, and non-increasing', () => {
    for (const falloff of ['smooth', 'linear'] as const) {
      for (const hardness of [0, 0.5, 0.99]) {
        const options = { falloff, hardness };
        expect(falloffWeight(0, options)).toBe(1);
        expect(falloffWeight(1, options)).toBe(0);
        expect(falloffWeight(3, options)).toBe(0);
        expect(falloffWeight(Number.NaN, options)).toBe(0);
        let previous = 1;
        for (let t = 0; t <= 1.0001; t += 0.01) {
          const weight = falloffWeight(t, options);
          expect(weight).toBeLessThanOrEqual(previous + 1e-12);
          expect(weight).toBeGreaterThanOrEqual(0);
          previous = weight;
        }
      }
    }
  });

  it('throws on a NaN hardness instead of returning NaN weights, and clamps other hardness values', () => {
    expect(() => falloffWeight(0.3, { hardness: Number.NaN })).toThrow(RangeError);
    expect(() => falloffWeight(1.5, { hardness: Number.NaN })).toThrow(RangeError);
    expect(falloffWeight(0.3, { hardness: undefined })).toBe(falloffWeight(0.3));
    expect(falloffWeight(0.3, { hardness: -4 })).toBe(falloffWeight(0.3, { hardness: 0 }));
    expect(falloffWeight(0.3, { hardness: 7 })).toBe(falloffWeight(0.3, { hardness: MAX_LIQUIFY_HARDNESS }));
  });

  it('linear is a cone, hardness keeps the core at full weight', () => {
    expect(falloffWeight(0.25, { falloff: 'linear' })).toBeCloseTo(0.75, 12);
    expect(falloffWeight(0.5, { falloff: 'smooth' })).toBeCloseTo(0.5, 12);
    expect(falloffWeight(0.5, { hardness: 0.5 })).toBe(1);
    expect(falloffWeight(0.75, { hardness: 0.5, falloff: 'linear' })).toBeCloseTo(0.5, 12);
  });
});

describe('zero field is the identity', () => {
  it('copies every byte of the source, including colour under zero alpha', () => {
    const random = seeded(7);
    const source = makeImage(23, 17, () => [
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      random() < 0.3 ? 0 : Math.floor(random() * 256),
    ]);
    const field = createLiquifyField(23, 17);
    for (const quality of ['bilinear', 'clone'] as const) {
      for (const fullScan of [false, true]) {
        const out = warpWithField(source, field, { quality, fullScan });
        expect(maxAbsDiff(out, source.data)).toBe(0);
        expect(out).not.toBe(source.data);
      }
    }
  });

  it('stays the identity after zero-strength and fully frozen dabs, and for dabs off the canvas', () => {
    const source = noiseImage(40, 40, 3);
    const field = createLiquifyField(40, 40);
    pushDab(field, { center: { x: 20, y: 20 }, radius: 10, strength: 0, delta: { x: 5, y: 5 } });
    twirlDab(field, { center: { x: 20, y: 20 }, radius: 10, strength: 0, angle: 3 });
    pushDab(field, {
      center: { x: 20, y: 20 },
      radius: 10,
      delta: { x: 5, y: 5 },
      freeze: new Uint8Array(1600).fill(255),
    });
    bloatDab(field, { center: { x: 20, y: 20 }, radius: 10, freeze: new Uint8Array(1600).fill(255) });
    pushDab(field, { center: { x: -100, y: 20 }, radius: 10, delta: { x: 5, y: 5 } });
    pushDab(field, { center: { x: 20, y: 500 }, radius: 10, delta: { x: 5, y: 5 } });
    expect(isIdentityField(field)).toBe(true);
    expect(maxAbsDiff(warpWithField(source, field), source.data)).toBe(0);
  });

  it('a homography field of the identity matrix is the identity field', () => {
    const field = fieldFromHomography(9, 9, IDENTITY_HOMOGRAPHY);
    expect(isIdentityField(field)).toBe(true);
    expect(field.dirty).toBeNull();
  });
});

describe('push', () => {
  it('moves the content under the brush centre by exactly the drag vector, and leaves the outside alone', () => {
    const source = makeImage(64, 64, (x) => [4 * x, 0, 0, 255]);
    const field = createLiquifyField(64, 64);
    pushDab(field, { center: C, radius: 20, delta: { x: 4, y: 0 } });
    const out = warpWithField(source, field);
    const at = (x: number, y: number) => out[(y * 64 + x) * 4]!;
    // Centre: weight 1, source position 4 px to the left.
    expect(at(32, 32)).toBe(4 * 28);
    // Half radius: smooth weight 0.5, so a 2 px displacement.
    expect(at(42, 32)).toBe(4 * 40);
    // At and beyond the radius the pixels are byte-identical to the source.
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        if (Math.hypot(x + 0.5 - C.x, y + 0.5 - C.y) >= 20) {
          expect(out.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)).toEqual(
            source.data.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4)
          );
        }
      }
    }
    expectDirtyCoversNonZero(field);
  });

  it('strength scales the drag linearly and is clamped to 0..1', () => {
    const half = createLiquifyField(64, 64);
    const over = createLiquifyField(64, 64);
    const full = createLiquifyField(64, 64);
    pushDab(half, { center: C, radius: 20, delta: { x: 4, y: 0 }, strength: 0.5 });
    pushDab(over, { center: C, radius: 20, delta: { x: 4, y: 0 }, strength: 7 });
    pushDab(full, { center: C, radius: 20, delta: { x: 4, y: 0 } });
    const out = new Float64Array(2);
    sampleDisplacement(half, 32.5, 32.5, out);
    expect(out[0]).toBe(-2);
    expect(maxAbsDiff(over.data, full.data)).toBe(0);
  });

  it('covers exactly the pixels whose centres lie in the brush square, down to a sliver at each edge', () => {
    const field = createLiquifyField(40, 40);
    // Brush square [9.3, 19.3] x [15.3, 25.3]: the first pixel centre inside is 9.5 (x) and 15.5 (y).
    pushDab(field, { center: { x: 14.3, y: 20.3 }, radius: 5, delta: { x: 4, y: 4 } });
    expect(field.dirty).toEqual({ x0: 9, y0: 15, x1: 19, y1: 25 });
    const touched = { x0: 40, y0: 40, x1: 0, y1: 0 };
    for (let y = 0; y < 40; y++) {
      for (let x = 0; x < 40; x++) {
        if (field.data[(y * 40 + x) * 2] === 0 && field.data[(y * 40 + x) * 2 + 1] === 0) continue;
        touched.x0 = Math.min(touched.x0, x);
        touched.y0 = Math.min(touched.y0, y);
        touched.x1 = Math.max(touched.x1, x + 1);
        touched.y1 = Math.max(touched.y1, y + 1);
      }
    }
    // The dirty box is not just a cover: it is the bounding box of the written entries.
    expect(touched).toEqual(field.dirty);
  });

  it('splits a stroke into ceil(length / (spacing * radius)) equal steps and clamps spacing to 0.01..1', () => {
    const from = { x: 10.5, y: 32.5 };
    const stroke = (to: { x: number; y: number }, options: { radius: number; spacing?: number }) => {
      const field = createLiquifyField(64, 64);
      pushStroke(field, from, to, options);
      return field;
    };
    // The reference is the documented rule written out: `steps` equal pushes, each centred at its end.
    const steps = (to: { x: number; y: number }, count: number, radius: number) => {
      const field = createLiquifyField(64, 64);
      for (let i = 1; i <= count; i++) {
        const stepX = (to.x - from.x) / count;
        const stepY = (to.y - from.y) / count;
        pushDab(field, {
          radius,
          center: { x: from.x + stepX * i, y: from.y + stepY * i },
          delta: { x: stepX, y: stepY },
        });
      }
      return field;
    };
    const to = { x: 21, y: 32.5 }; // length 10.5
    // 10.5 / (0.25 * 4) = 10.5 rounds UP to 11 steps (a floor would give 10 and break "at most spacing * radius").
    expect(maxAbsDiff(stroke(to, { radius: 4 }).data, steps(to, 11, 4).data)).toBe(0);
    expect(maxAbsDiff(stroke(to, { radius: 4 }).data, steps(to, 10, 4).data)).toBeGreaterThan(0);
    // spacing above 1 is clamped to 1: 10.5 / 4 -> 3 steps (unclamped it would be a single step).
    expect(maxAbsDiff(stroke(to, { radius: 4, spacing: 5 }).data, steps(to, 3, 4).data)).toBe(0);
    // spacing below 0.01 (and zero) is clamped to 0.01: 0.5 / 0.04 -> 13 steps.
    const short = { x: 11, y: 32.5 };
    expect(maxAbsDiff(stroke(short, { radius: 4, spacing: 0.001 }).data, steps(short, 13, 4).data)).toBe(0);
    expect(maxAbsDiff(stroke(short, { radius: 4, spacing: 0 }).data, steps(short, 13, 4).data)).toBe(0);
  });

  it('a stroke moves a blob along the stroke and keeps the field unfolded', () => {
    const source = gaussianBlob(96, 30.5, 40.5, 2);
    const before = alphaCentroid(source);
    const field = createLiquifyField(96, 96);
    pushStroke(field, { x: 30.5, y: 40.5 }, { x: 60.5, y: 40.5 }, { radius: 14 });
    const after = alphaCentroid({ data: warpWithField(source, field), width: 96, height: 96 });
    expect(after.x - before.x).toBeGreaterThan(5);
    expect(after.x - before.x).toBeLessThanOrEqual(30);
    expect(Math.abs(after.y - before.y)).toBeLessThan(0.05);
    // Composing orientation-preserving dabs never reverses orientation; the long trail is stretched, not folded.
    const report = analyzeFoldover(field);
    expect(report.minDeterminant).toBeGreaterThan(0);
  });
});

describe('twirl', () => {
  const R = 24;
  const angle = 1.2;

  it('preserves the radius of every pixel (rotation about the centre)', () => {
    const field = createLiquifyField(64, 64);
    twirlDab(field, { center: C, radius: R, angle });
    let checked = 0;
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        const vx = x + 0.5 - C.x;
        const vy = y + 0.5 - C.y;
        const r = Math.hypot(vx, vy);
        if (r >= R) continue;
        const i = (y * 64 + x) * 2;
        const sx = vx + field.data[i]!;
        const sy = vy + field.data[i + 1]!;
        expect(Math.abs(Math.hypot(sx, sy) - r)).toBeLessThan(1e-4);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('rotates by angle * weight(r / radius), clockwise on screen for a positive angle', () => {
    const field = createLiquifyField(64, 64);
    twirlDab(field, { center: C, radius: R, angle });
    for (const [x, y] of [
      [42, 32],
      [32, 42],
      [22, 32],
      [37, 27],
    ] as const) {
      const vx = x + 0.5 - C.x;
      const vy = y + 0.5 - C.y;
      const i = (y * 64 + x) * 2;
      const sx = vx + field.data[i]!;
      const sy = vy + field.data[i + 1]!;
      const theta = angle * falloffWeight(Math.hypot(vx, vy) / R);
      // The content now at p came from the point rotated back by theta, i.e. s rotated by +theta lands on p.
      const rotatedX = Math.cos(theta) * sx - Math.sin(theta) * sy;
      const rotatedY = Math.sin(theta) * sx + Math.cos(theta) * sy;
      expect(rotatedX).toBeCloseTo(vx, 4);
      expect(rotatedY).toBeCloseTo(vy, 4);
    }
  });

  it('turns a blob about the centre without changing its distance from it', () => {
    const source = gaussianBlob(64, C.x + 10, C.y, 1.5);
    const field = createLiquifyField(64, 64);
    twirlDab(field, { center: C, radius: R, angle });
    const out = alphaCentroid({ data: warpWithField(source, field), width: 64, height: 64 });
    const theta = angle * falloffWeight(10 / R);
    expect(out.x - C.x).toBeCloseTo(10 * Math.cos(theta), 0);
    expect(out.y - C.y).toBeCloseTo(10 * Math.sin(theta), 0);
    expect(Math.abs(Math.hypot(out.x - C.x, out.y - C.y) - 10)).toBeLessThan(0.3);
    expect(out.y).toBeGreaterThan(C.y);
  });

  it('twirl then the inverse twirl returns to the identity within a stated tolerance', () => {
    const source = makeImage(64, 64, (x, y) => [
      Math.round(127 + 100 * Math.sin(x / 7)),
      Math.round(127 + 100 * Math.cos(y / 9)),
      Math.round(127 + 60 * Math.sin((x + y) / 11)),
      255,
    ]);
    const field = createLiquifyField(64, 64);
    twirlDab(field, { center: C, radius: R, angle });
    twirlDab(field, { center: C, radius: R, angle: -angle });
    let maxResidual = 0;
    for (let i = 0; i < field.data.length; i++) maxResidual = Math.max(maxResidual, Math.abs(field.data[i]!));
    // Tolerance is the bilinear interpolation of the stored field, measured at well under 0.1 px here.
    expect(maxResidual).toBeLessThan(0.1);
    const out = warpWithField(source, field);
    expect(maxAbsDiff(out, source.data)).toBeLessThanOrEqual(8);
  });
});

describe('pucker and bloat', () => {
  function disk(): RasterLike {
    return makeImage(64, 64, (x, y) =>
      Math.hypot(x + 0.5 - C.x, y + 0.5 - C.y) <= 6 ? [255, 255, 255, 255] : [0, 0, 0, 0]
    );
  }

  it('use the documented backward scale about the centre', () => {
    const bloat = createLiquifyField(64, 64);
    const pucker = createLiquifyField(64, 64);
    bloatDab(bloat, { center: C, radius: 24, strength: 0.6 });
    puckerDab(pucker, { center: C, radius: 24, strength: 0.6 });
    for (const [x, y] of [
      [42, 32],
      [32, 38],
      [27, 29],
    ] as const) {
      const vx = x + 0.5 - C.x;
      const vy = y + 0.5 - C.y;
      const k = 0.6 * falloffWeight(Math.hypot(vx, vy) / 24);
      const i = (y * 64 + x) * 2;
      expect(vx + bloat.data[i]!).toBeCloseTo((1 - k) * vx, 4);
      expect(vy + bloat.data[i + 1]!).toBeCloseTo((1 - k) * vy, 4);
      expect(vx + pucker.data[i]!).toBeCloseTo((1 + k) * vx, 4);
      expect(vy + pucker.data[i + 1]!).toBeCloseTo((1 + k) * vy, 4);
    }
    // The centre pixel is a fixed point of both.
    expect(bloat.data[(32 * 64 + 32) * 2]).toBe(0);
    expect(pucker.data[(32 * 64 + 32) * 2 + 1]).toBe(0);
  });

  it('bloat grows and pucker shrinks the content, and neither reverses orientation at strength 1', () => {
    const source = disk();
    const base = alphaCentroid(source).mass;
    const bloat = createLiquifyField(64, 64);
    const pucker = createLiquifyField(64, 64);
    bloatDab(bloat, { center: C, radius: 24, strength: 0.6 });
    puckerDab(pucker, { center: C, radius: 24, strength: 0.6 });
    const grown = alphaCentroid({ data: warpWithField(source, bloat), width: 64, height: 64 }).mass;
    const shrunk = alphaCentroid({ data: warpWithField(source, pucker), width: 64, height: 64 }).mass;
    expect(grown).toBeGreaterThan(base * 1.5);
    expect(shrunk).toBeLessThan(base * 0.8);

    for (const falloff of ['smooth', 'linear'] as const) {
      const a = createLiquifyField(64, 64);
      const b = createLiquifyField(64, 64);
      bloatDab(a, { center: C, radius: 24, strength: 1, falloff });
      puckerDab(b, { center: C, radius: 24, strength: 1, falloff });
      // `minDeterminant: 0` only counts orientation reversals; it is not the module's default floor.
      expect(analyzeFoldover(a, { minDeterminant: 0 }).foldedCount).toBe(0);
      expect(analyzeFoldover(b, { minDeterminant: 0 }).foldedCount).toBe(0);
    }
  });

  it('against the default foldover floor strength 0.6 is clean but strength 1 is flagged (the doc figures)', () => {
    const field = (kind: 'bloat' | 'pucker', strength: number, falloff: 'smooth' | 'linear') => {
      const f = createLiquifyField(64, 64);
      (kind === 'bloat' ? bloatDab : puckerDab)(f, { center: C, radius: 24, strength, falloff });
      return analyzeFoldover(f);
    };
    for (const kind of ['bloat', 'pucker'] as const) {
      for (const falloff of ['smooth', 'linear'] as const) expect(field(kind, 0.6, falloff).foldedCount).toBe(0);
    }
    // At strength 1 the radial derivative is 0 at the centre: cells fall under 0.08 but orientation holds.
    const bloatSmooth = field('bloat', 1, 'smooth');
    const bloatLinear = field('bloat', 1, 'linear');
    const puckerLinear = field('pucker', 1, 'linear');
    expect(bloatSmooth.foldedCount).toBe(120);
    expect(bloatLinear.foldedCount).toBe(76);
    expect(puckerLinear.foldedCount).toBe(40);
    expect(field('pucker', 1, 'smooth').foldedCount).toBe(0);
    for (const report of [bloatSmooth, bloatLinear, puckerLinear]) {
      expect(report.minDeterminant).toBeGreaterThan(0);
      expect(report.minDeterminant).toBeLessThan(DEFAULT_FOLDOVER_MIN_DETERMINANT);
    }
    // Strength 0.9 bloat is already flagged with smooth falloff (the docstring's "from about 0.9 up").
    expect(field('bloat', 0.9, 'smooth').foldedCount).toBe(80);
  });
});

describe('reconstruct and freeze', () => {
  it('reverts the displacement to zero inside the full-weight core and part way elsewhere', () => {
    const field = createLiquifyField(64, 64);
    pushDab(field, { center: C, radius: 10, delta: { x: 6, y: -3 } });
    expect(isIdentityField(field)).toBe(false);
    const half = cloneLiquifyField(field);
    reconstructDab(half, { center: C, radius: 30, hardness: 0.5, strength: 0.5 });
    reconstructDab(field, { center: C, radius: 30, hardness: 0.5, strength: 1 });
    expect(isIdentityField(field)).toBe(true);
    const out = new Float64Array(2);
    const reference = createLiquifyField(64, 64);
    pushDab(reference, { center: C, radius: 10, delta: { x: 6, y: -3 } });
    sampleDisplacement(reference, 32.5, 32.5, out);
    const full = [out[0]!, out[1]!];
    sampleDisplacement(half, 32.5, 32.5, out);
    expect(out[0]).toBeCloseTo(full[0]! * 0.5, 6);
    expect(out[1]).toBeCloseTo(full[1]! * 0.5, 6);
  });

  it('a freeze mask protects pixels from push, twirl and reconstruct, and partial freeze blends', () => {
    const freeze = new Uint8Array(64 * 64);
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) if (x < 32) freeze[y * 64 + x] = 255;
    const field = createLiquifyField(64, 64);
    pushDab(field, { center: C, radius: 20, delta: { x: 4, y: 2 }, freeze });
    twirlDab(field, { center: C, radius: 20, angle: 1, freeze });
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 32; x++) {
        expect(field.data[(y * 64 + x) * 2]).toBe(0);
        expect(field.data[(y * 64 + x) * 2 + 1]).toBe(0);
      }
    }
    expect(field.data[(32 * 64 + 40) * 2]).not.toBe(0);

    const before = cloneLiquifyField(field);
    reconstructDab(field, { center: C, radius: 40, strength: 1, freeze: new Uint8Array(64 * 64).fill(255) });
    expect(maxAbsDiff(field.data, before.data)).toBe(0);

    const none = createLiquifyField(64, 64);
    const half = createLiquifyField(64, 64);
    pushDab(none, { center: C, radius: 20, delta: { x: 4, y: 0 } });
    pushDab(half, { center: C, radius: 20, delta: { x: 4, y: 0 }, freeze: new Uint8Array(64 * 64).fill(128) });
    const i = (32 * 64 + 32) * 2;
    expect(half.data[i]! / none.data[i]!).toBeCloseTo(1 - 128 / 255, 6);
  });
});

describe('composition: fields compose, the source is sampled once', () => {
  it('constant translations add', () => {
    const composed = composeDisplacement(constantField(32, 32, 0.5, -0.25), constantField(32, 32, 0.25, 1.5));
    const out = new Float64Array(2);
    sampleDisplacement(composed, 16.5, 16.5, out);
    expect(out[0]).toBeCloseTo(0.75, 7);
    expect(out[1]).toBeCloseTo(1.25, 7);
    // Same answer through the homography algebra: two translations compose to their sum.
    const t = (tx: number, ty: number): Homography => ({ ...IDENTITY_HOMOGRAPHY, c: tx, f: ty });
    const viaHomography = composeDisplacement(
      fieldFromHomography(32, 32, t(0.5, -0.25)),
      fieldFromHomography(32, 32, t(0.25, 1.5))
    );
    // Away from the border: where the second map leaves the canvas the result keeps only `later`.
    const expected = constantField(32, 32, 0.75, 1.25);
    for (let y = 4; y < 28; y++) {
      for (let x = 4; x < 28; x++) {
        const i = (y * 32 + x) * 2;
        expect(viaHomography.data[i]).toBeCloseTo(expected.data[i]!, 6);
        expect(viaHomography.data[i + 1]).toBeCloseTo(expected.data[i + 1]!, 6);
      }
    }
  });

  it('composing with the zero field on either side changes nothing', () => {
    const field = createLiquifyField(64, 64);
    twirlDab(field, { center: C, radius: 20, angle: 0.8 });
    const zero = createLiquifyField(64, 64);
    expect(maxAbsDiff(composeDisplacement(field, zero).data, field.data)).toBe(0);
    expect(maxAbsDiff(composeDisplacement(zero, field).data, field.data)).toBe(0);
  });

  it('dabs folded into one field equal the composition of the separate dab fields', () => {
    const sequence = createLiquifyField(64, 64);
    pushDab(sequence, { center: { x: 28.5, y: 30.5 }, radius: 16, delta: { x: 3.3, y: 1.7 } });
    twirlDab(sequence, { center: { x: 34.5, y: 33.5 }, radius: 14, angle: 0.9 });
    bloatDab(sequence, { center: { x: 30.5, y: 36.5 }, radius: 12, strength: 0.4 });

    const a = createLiquifyField(64, 64);
    const b = createLiquifyField(64, 64);
    const c = createLiquifyField(64, 64);
    pushDab(a, { center: { x: 28.5, y: 30.5 }, radius: 16, delta: { x: 3.3, y: 1.7 } });
    twirlDab(b, { center: { x: 34.5, y: 33.5 }, radius: 14, angle: 0.9 });
    bloatDab(c, { center: { x: 30.5, y: 36.5 }, radius: 12, strength: 0.4 });
    const composed = composeDisplacement(composeDisplacement(a, b), c);

    expect(maxAbsDiff(sequence.data, composed.data)).toBeLessThan(1e-4);
    const source = noiseImage(64, 64, 11);
    expect(maxAbsDiff(warpWithField(source, sequence), warpWithField(source, composed))).toBeLessThanOrEqual(1);
    expectDirtyCoversNonZero(composed);
  });

  it('equals resampling twice on a linear image, up to the 8-bit rounding of the intermediate', () => {
    // Bilinear sampling is exact on linear data, so two passes and one composed pass must agree:
    // the intermediate rounding (0.5) plus the final rounding bound the difference at 1 level.
    const source = rampImage(64);
    const first = createLiquifyField(64, 64);
    const second = createLiquifyField(64, 64);
    twirlDab(first, { center: { x: 30.5, y: 31.5 }, radius: 22, angle: 0.7 });
    pushDab(second, { center: { x: 33.5, y: 30.5 }, radius: 18, delta: { x: 4.4, y: -2.6 } });
    const twoPass = warpWithField({ data: warpWithField(source, first), width: 64, height: 64 }, second);
    const onePass = warpWithField(source, composeDisplacement(first, second));
    let compared = 0;
    for (let y = 8; y < 56; y++) {
      for (let x = 8; x < 56; x++) {
        for (let channel = 0; channel < 4; channel++) {
          const i = (y * 64 + x) * 4 + channel;
          expect(Math.abs(twoPass[i]! - onePass[i]!)).toBeLessThanOrEqual(1);
        }
        compared++;
      }
    }
    expect(compared).toBe(48 * 48);
  });

  it('does not compound resample error: two half-pixel moves are one exact one-pixel move', () => {
    const stripes = makeImage(32, 8, (x) => (x % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const half = constantField(32, 8, 0.5, 0);
    const composedOnce = warpWithField(stripes, composeDisplacement(half, half));
    const resampledTwice = warpWithField({ data: warpWithField(stripes, half), width: 32, height: 8 }, half);
    const ideal = makeImage(32, 8, (x) => (x % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    let composedError = 0;
    let twiceError = 0;
    for (let y = 0; y < 8; y++) {
      // The last column samples beyond the canvas edge and is transparent in every variant.
      for (let x = 0; x < 30; x++) {
        const i = (y * 32 + x) * 4;
        composedError = Math.max(composedError, Math.abs(composedOnce[i]! - ideal.data[i]!));
        twiceError = Math.max(twiceError, Math.abs(resampledTwice[i]! - ideal.data[i]!));
      }
    }
    expect(composedError).toBe(0);
    expect(twiceError).toBeGreaterThan(60);
  });

  it('many small accumulated pushes keep more detail than resampling after each one', () => {
    const checker = makeImage(64, 64, (x, y) => ((x + y) % 2 === 0 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
    const dabs = 12;
    const accumulated = createLiquifyField(64, 64);
    let iterative: Uint8ClampedArray = new Uint8ClampedArray(checker.data);
    for (let i = 0; i < dabs; i++) {
      const dab = { center: C, radius: 20, delta: { x: 0.35, y: 0.2 } };
      pushDab(accumulated, dab);
      const single = createLiquifyField(64, 64);
      pushDab(single, dab);
      iterative = warpWithField({ data: iterative, width: 64, height: 64 }, single);
    }
    const once = warpWithField(checker, accumulated);
    const contrast = (data: Uint8ClampedArray) => {
      let sum = 0;
      let count = 0;
      for (let y = 26; y < 39; y++) {
        for (let x = 26; x < 39; x++) {
          const value = data[(y * 64 + x) * 4]!;
          sum += (value - 127.5) ** 2;
          count++;
        }
      }
      return Math.sqrt(sum / count);
    };
    expect(contrast(once)).toBeGreaterThan(contrast(iterative) * 1.5);
  });
});

describe('inversion', () => {
  it('numerically inverts a twirl to the opposite twirl', () => {
    const field = createLiquifyField(96, 96);
    const center = { x: 48.5, y: 48.5 };
    twirlDab(field, { center, radius: 30, angle: 0.5 });
    const inverse = invertDisplacement(field);
    expect(inverse.converged).toBe(true);
    expect(inverse.maxResidual).toBeLessThan(1e-3);
    const expected = createLiquifyField(96, 96);
    twirlDab(expected, { center, radius: 30, angle: -0.5 });
    expect(maxAbsDiff(inverse.field.data, expected.data)).toBeLessThan(0.05);
    const residual = composeDisplacement(field, inverse.field);
    expect(maxAbsDiff(residual.data, new Float32Array(residual.data.length))).toBeLessThan(0.02);
    expectDirtyCoversNonZero(inverse.field);
  });

  it('inverts a push to the analytic position, and the inverse stays inside a conservatively grown dirty box', () => {
    const field = createLiquifyField(96, 96);
    pushDab(field, { center: { x: 48.5, y: 48.5 }, radius: 16, delta: { x: 6, y: 0 } });
    const inverse = invertDisplacement(field);
    expect(inverse.converged).toBe(true);
    expect(inverse.maxResidual).toBeLessThan(1e-3);
    // Independent check on the axis: the source point s = 54.5 ends up at the q solving q + D(q) = s.
    // D(q) = -6 * weight(|q - 48.5| / 16) along the drag axis; bisect for q (monotone for this push).
    let low = 54.5;
    let high = 54.5 + 6;
    for (let step = 0; step < 80; step++) {
      const mid = (low + high) / 2;
      if (mid - 6 * falloffWeight(Math.abs(mid - 48.5) / 16) < 54.5) low = mid;
      else high = mid;
    }
    const out = new Float64Array(2);
    sampleDisplacement(inverse.field, 54.5, 48.5, out);
    expect(out[0]).toBeCloseTo(low - 54.5, 1);
    expect(low - 54.5).toBeGreaterThan(2);

    // `M = id + D` is the identity outside the original dirty box and (without a fold) a bijection, so it
    // maps the box onto itself: the inverse is zero outside the original box, and 54.5 is inside it.
    const original = field.dirty!;
    expect(original).toEqual({ x0: 32, y0: 32, x1: 65, y1: 65 });
    for (let y = 0; y < 96; y++) {
      for (let x = 0; x < 96; x++) {
        if (x >= original.x0 && x < original.x1 && y >= original.y0 && y < original.y1) continue;
        expect(Math.abs(inverse.field.data[(y * 96 + x) * 2]!)).toBe(0);
        expect(Math.abs(inverse.field.data[(y * 96 + x) * 2 + 1]!)).toBe(0);
      }
    }
    // The returned dirty box is still the input box grown by ceil(max |D|) + 1 (here 6 + 1), clipped to the
    // canvas: a conservative bound that stays valid if a field's displacement points outside its own box.
    expect(inverse.field.dirty).toEqual({ x0: 25, y0: 25, x1: 72, y1: 72 });
    expectDirtyCoversNonZero(inverse.field);
  });

  it('inverting the identity is the identity, and a violent field reports it did not converge', () => {
    const identity = invertDisplacement(createLiquifyField(8, 8));
    expect(identity.converged).toBe(true);
    expect(identity.iterations).toBe(0);
    expect(isIdentityField(identity.field)).toBe(true);

    const violent = createLiquifyField(64, 64);
    twirlDab(violent, { center: C, radius: 28, angle: 12 });
    const result = invertDisplacement(violent, { maxIterations: 8 });
    expect(result.converged).toBe(false);
  });
});

describe('foldover detection', () => {
  it('passes the identity and a smooth field', () => {
    const identity = analyzeFoldover(createLiquifyField(32, 32));
    expect(identity.foldedCount).toBe(0);
    expect(identity.minDeterminant).toBe(1);
    expect(identity.worstCell).toBeNull();
    expect(identity.cellCount).toBe(31 * 31);

    const smooth = createLiquifyField(64, 64);
    twirlDab(smooth, { center: C, radius: 24, angle: 0.6 });
    pushDab(smooth, { center: C, radius: 20, delta: { x: 3, y: 1 } });
    bloatDab(smooth, { center: C, radius: 20, strength: 0.4 });
    const report = analyzeFoldover(smooth);
    expect(report.foldedCount).toBe(0);
    expect(report.minDeterminant).toBeGreaterThan(DEFAULT_FOLDOVER_MIN_DETERMINANT);
    expect(report.minDeterminant).toBeLessThan(1);
    expect(report.bounds).toBeNull();
  });

  it('measures the Jacobian determinant: a push of d pixels has minimum 1 - 1.5 d / radius', () => {
    // Smooth falloff peaks at |dw/dr| = 1.5 / radius, so along the drag axis det = 1 - 1.5 d / radius.
    const field = createLiquifyField(64, 64);
    pushDab(field, { center: C, radius: 10, delta: { x: 3, y: 0 } });
    expect(analyzeFoldover(field).minDeterminant).toBeCloseTo(1 - (1.5 * 3) / 10, 1);
  });

  it('flags a constructed fold and locates it', () => {
    const field = createLiquifyField(64, 64);
    pushDab(field, { center: C, radius: 10, delta: { x: 14, y: 0 } });
    const report = analyzeFoldover(field);
    expect(report.foldedCount).toBeGreaterThan(0);
    expect(report.minDeterminant).toBeLessThan(0);
    expect(report.worstCell).not.toBeNull();
    const { bounds } = report;
    expect(bounds).not.toBeNull();
    // The folded cells lie inside the brush.
    expect(bounds!.x0).toBeGreaterThanOrEqual(22);
    expect(bounds!.x1).toBeLessThanOrEqual(43);
    expect(bounds!.y0).toBeGreaterThanOrEqual(22);
    expect(bounds!.y1).toBeLessThanOrEqual(43);
    // The same field passes a floor below its minimum, and the threshold is a parameter.
    expect(analyzeFoldover(field, { minDeterminant: -10 }).foldedCount).toBe(0);
  });

  it('inspects the cells that straddle the dirty rectangle edge on the left and the top', () => {
    // One non-zero pixel at (10, 10) with a displacement of -2 along one axis. The determinant of the
    // cells that have it as their right or bottom corner is 0, and those cells start one cell outside
    // the dirty rectangle, at column 9 (dx) and row 9 (dy).
    for (const channel of [0, 1]) {
      const field = createLiquifyField(24, 24);
      field.data[(10 * 24 + 10) * 2 + channel] = -2;
      markFieldDirty(field, { x0: 10, y0: 10, x1: 11, y1: 11 });
      const report = analyzeFoldover(field);
      expect(report.foldedCount).toBe(2);
      expect(report.bounds).toEqual(
        channel === 0 ? { x0: 9, y0: 9, x1: 10, y1: 11 } : { x0: 9, y0: 9, x1: 11, y1: 10 }
      );
      expect(report.minDeterminant).toBe(0);
    }
  });

  it('reports shear that the determinant cannot see: a twirl has determinant near 1 at any angle', () => {
    expect(analyzeFoldover(createLiquifyField(16, 16)).maxSingularValue).toBe(1);
    const mild = createLiquifyField(64, 64);
    twirlDab(mild, { center: C, radius: 24, angle: 0.6 });
    const violent = createLiquifyField(64, 64);
    twirlDab(violent, { center: C, radius: 24, angle: 12 });
    const mildReport = analyzeFoldover(mild);
    const violentReport = analyzeFoldover(violent);
    expect(mildReport.maxSingularValue).toBeLessThan(1.5);
    expect(violentReport.maxSingularValue).toBeGreaterThan(5);
    // Not flagged by the determinant: this is the blind spot the second gate covers.
    expect(violentReport.foldedCount).toBe(0);
  });

  it('handles degenerate sizes', () => {
    expect(analyzeFoldover(createLiquifyField(1, 1)).cellCount).toBe(0);
    const thin = createLiquifyField(1, 9);
    expect(analyzeFoldover(thin).foldedCount).toBe(0);
  });
});

describe('sampling through the existing resampling helpers', () => {
  it('a translation field reproduces resampleThroughHomography exactly', () => {
    const source = noiseImage(24, 18, 5);
    const inverse: Homography = { ...IDENTITY_HOMOGRAPHY, c: 2.5, f: -1.25 };
    const destination = { data: new Uint8ClampedArray(24 * 18 * 4), width: 24, height: 18 } as ImageData;
    resampleThroughHomography(source as ImageData, destination, inverse);
    const viaField = warpWithField(source, fieldFromHomography(24, 18, inverse));
    expect(maxAbsDiff(viaField, destination.data)).toBe(0);
  });

  it('a quarter-turn field reproduces it too, and out-of-canvas pixels are transparent', () => {
    const source = noiseImage(16, 16, 9);
    const inverse: Homography = { a: 0, b: 1, c: 0, d: -1, e: 0, f: 16, g: 0, h: 0, i: 1 };
    const destination = { data: new Uint8ClampedArray(16 * 16 * 4), width: 16, height: 16 } as ImageData;
    resampleThroughHomography(source as ImageData, destination, inverse);
    expect(maxAbsDiff(warpWithField(source, fieldFromHomography(16, 16, inverse)), destination.data)).toBe(0);

    const shifted = warpWithField(source, constantField(16, 16, -5, 0));
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 5; x++) {
        expect(Array.from(shifted.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4))).toEqual([0, 0, 0, 0]);
      }
      // Column 5 samples texel 0 at its centre.
      expect(Array.from(shifted.subarray((y * 16 + 5) * 4, (y * 16 + 5) * 4 + 4))).toEqual(
        Array.from(source.data.subarray(y * 16 * 4, y * 16 * 4 + 4))
      );
    }
  });

  it('pixels the homography cannot map render transparent', () => {
    const degenerate: Homography = { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0, g: 0, h: 0, i: 0 };
    const field = fieldFromHomography(4, 4, degenerate);
    expect(field.data[0]).toBe(LIQUIFY_OUTSIDE_DISPLACEMENT);
    const out = warpWithField(noiseImage(4, 4, 2), field);
    expect(out.every((value) => value === 0)).toBe(true);
  });

  it('the clone-resample quality path is the identity on a zero field and agrees with bilinear on a mild warp', () => {
    const source = makeImage(64, 64, (x, y) => [
      Math.round(127 + 100 * Math.sin(x / 7)),
      Math.round(127 + 100 * Math.cos(y / 9)),
      Math.round(127 + 60 * Math.sin((x + y) / 11)),
      255,
    ]);
    expect(maxAbsDiff(warpWithField(source, createLiquifyField(64, 64), { quality: 'clone' }), source.data)).toBe(0);

    const shift = constantField(64, 64, 3, 2);
    const bilinear = warpWithField(source, shift);
    const clone = warpWithField(source, shift, { quality: 'clone' });
    expect(maxAbsDiff(clone, bilinear)).toBeLessThanOrEqual(1);

    const mild = createLiquifyField(64, 64);
    twirlDab(mild, { center: C, radius: 24, angle: 0.5 });
    bloatDab(mild, { center: C, radius: 20, strength: 0.3 });
    expect(maxAbsDiff(warpWithField(source, mild, { quality: 'clone' }), warpWithField(source, mild))).toBeLessThan(12);
  });
});

describe('the clone-quality local affine', () => {
  /** M(P) = pivot + A (P - pivot): a linear field, so every central or one-sided difference of it is exact. */
  function linearField(size: number, pivot: { x: number; y: number }, a: number, b: number, d: number, e: number) {
    const field = liquifyFieldFromFunction(size, size, (x, y, out) => {
      out[0] = (a - 1) * (x - pivot.x) + b * (y - pivot.y);
      out[1] = d * (x - pivot.x) + (e - 1) * (y - pivot.y);
    });
    const inverse: Homography = {
      a,
      b,
      c: pivot.x - (a * pivot.x + b * pivot.y),
      d,
      e,
      f: pivot.y - (d * pivot.x + e * pivot.y),
      g: 0,
      h: 0,
      i: 1,
    };
    return { field, inverse };
  }

  it('equals sampling the exact global affine, at the interior and at all four borders', () => {
    const size = 48;
    const source = noiseImage(size, size, 31);
    const pyramid = new ClonePyramid(source as ImageData);
    // Asymmetric on purpose: b (0.62) differs from d (0.93), and the horizontal scale differs from the vertical.
    // The coefficients keep every mapped position away from an exact canvas edge (an in-range test flips there).
    const cases = [
      { pivot: { x: 0.5, y: 0.5 }, border: 'top and left' },
      { pivot: { x: size - 0.5, y: size - 0.5 }, border: 'bottom and right' },
    ];
    for (const { pivot } of cases) {
      const { field, inverse } = linearField(size, pivot, 2.15, 0.62, 0.93, 1.73);
      const warped = warpWithField(source, field, { quality: 'clone' });
      const rgba = new Float64Array(4);
      let hits = 0;
      let worst = 0;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const i = (y * size + x) * 2;
          // Zero-displacement pixels are copied verbatim, not sampled.
          if (field.data[i] === 0 && field.data[i + 1] === 0) continue;
          const hit = sampleCloneSource(pyramid, inverse, x, y, rgba);
          if (hit) hits++;
          const expected = Uint8ClampedArray.from(hit ? rgba : [0, 0, 0, 0]);
          for (let channel = 0; channel < 4; channel++) {
            worst = Math.max(worst, Math.abs(warped[(y * size + x) * 4 + channel]! - expected[channel]!));
          }
        }
      }
      expect(hits).toBeGreaterThan(150);
      // Float32 storage of the field moves the mapping by about 1e-6 px; the 8-bit result may round the other way.
      expect(worst).toBeLessThanOrEqual(1);
    }
  });
});

describe('alpha and bounds edge cases', () => {
  it('does not darken an opaque edge with transparent neighbours (premultiplied sampling)', () => {
    const source = makeImage(8, 1, (x) => (x === 3 ? [255, 0, 0, 255] : [0, 255, 0, 0]));
    const out = warpWithField(source, constantField(8, 1, 0.5, 0));
    // Pixel 2 samples halfway between the transparent texel 2 and the opaque red texel 3.
    expect(Array.from(out.subarray(2 * 4, 2 * 4 + 4))).toEqual([255, 0, 0, 128]);
    // Pixel 3 samples halfway between red and transparent green.
    expect(Array.from(out.subarray(3 * 4, 3 * 4 + 4))).toEqual([255, 0, 0, 128]);
  });

  it('a fully transparent source position yields transparent black, not stale colour', () => {
    const source = makeImage(8, 1, (x) => (x < 4 ? [200, 100, 50, 0] : [10, 20, 30, 255]));
    const out = warpWithField(source, constantField(8, 1, -2, 0));
    expect(Array.from(out.subarray(2 * 4, 2 * 4 + 4))).toEqual([0, 0, 0, 0]);
  });

  it('clips dabs at the canvas edge and works on tiny canvases', () => {
    const field = createLiquifyField(20, 20);
    pushDab(field, { center: { x: 0, y: 0 }, radius: 10, delta: { x: -4, y: -4 } });
    twirlDab(field, { center: { x: 19.9, y: 19.9 }, radius: 10, angle: 1 });
    expect(field.dirty).not.toBeNull();
    expect(field.dirty!.x0).toBeGreaterThanOrEqual(0);
    expect(field.dirty!.x1).toBeLessThanOrEqual(20);
    expectDirtyCoversNonZero(field);
    const out = warpWithField(noiseImage(20, 20, 4), field);
    expect(out.length).toBe(20 * 20 * 4);

    const single = createLiquifyField(1, 1);
    pushDab(single, { center: { x: 0.5, y: 0.5 }, radius: 3, delta: { x: 1, y: 0 } });
    expect(
      Array.from(
        warpWithField(
          makeImage(1, 1, () => [9, 9, 9, 255]),
          single
        )
      )
    ).toEqual([0, 0, 0, 0]);
  });

  it('non-finite stored displacements render transparent instead of throwing', () => {
    const field = createLiquifyField(4, 4);
    field.data[0] = Number.NaN;
    markFieldDirty(field);
    const out = warpWithField(noiseImage(4, 4, 6), field);
    expect(Array.from(out.subarray(0, 4))).toEqual([0, 0, 0, 0]);
  });

  it('reads the field as zero outside the canvas', () => {
    const field = constantField(8, 8, 2, 3);
    const out = new Float64Array(2);
    expect(sampleDisplacement(field, 4, 4, out)).toBe(true);
    expect(sampleDisplacement(field, -0.1, 4, out)).toBe(false);
    expect(Array.from(out)).toEqual([0, 0]);
    expect(sampleDisplacement(field, 4, 8.1, out)).toBe(false);
    expect(sampleDisplacement(field, 8, 8, out)).toBe(true);
    expect(Array.from(out)).toEqual([2, 3]);
  });

  it('composition where the second map leaves the canvas samples outside, not an edge smear', () => {
    const source = rampImage(32);
    const earlier = constantField(32, 32, 0.5, 0);
    const later = constantField(32, 32, 40, 0);
    const out = warpWithField(source, composeDisplacement(earlier, later));
    expect(out.every((value) => value === 0)).toBe(true);
  });
});

describe('determinism and purity', () => {
  function build(): LiquifyField {
    const field = createLiquifyField(64, 64);
    pushStroke(
      field,
      { x: 10.5, y: 12.5 },
      { x: 50.5, y: 44.5 },
      { radius: 11, spacing: 0.3, falloff: 'linear', hardness: 0.2 }
    );
    twirlDab(field, { center: { x: 30.2, y: 31.7 }, radius: 17, angle: -0.8 });
    puckerDab(field, { center: { x: 22.1, y: 40.4 }, radius: 13, strength: 0.7 });
    bloatDab(field, { center: { x: 41.3, y: 20.8 }, radius: 9, strength: 0.5 });
    reconstructDab(field, { center: { x: 30.5, y: 30.5 }, radius: 12, strength: 0.4 });
    return field;
  }

  it('the same call sequence gives byte-identical fields and renders, with the dirty box covering them', () => {
    const a = build();
    const b = build();
    expect(Array.from(new Uint8Array(a.data.buffer))).toEqual(Array.from(new Uint8Array(b.data.buffer)));
    expect(a.dirty).toEqual(b.dirty);
    expectDirtyCoversNonZero(a);
    const source = noiseImage(64, 64, 21);
    const first = warpWithField(source, a);
    expect(maxAbsDiff(first, warpWithField(source, b))).toBe(0);
    // Trusting the dirty rectangle must equal visiting every pixel.
    expect(maxAbsDiff(first, warpWithField(source, a, { fullScan: true }))).toBe(0);
    const composed = composeDisplacement(a, build());
    expectDirtyCoversNonZero(composed);
    expect(maxAbsDiff(warpWithField(source, composed), warpWithField(source, composed, { fullScan: true }))).toBe(0);
  });

  it('rendering does not mutate the source or the field', () => {
    const field = build();
    const source = noiseImage(64, 64, 22);
    const sourceCopy = new Uint8ClampedArray(source.data);
    const fieldCopy = new Float32Array(field.data);
    const dirtyCopy = { ...field.dirty! };
    warpWithField(source, field);
    warpWithField(source, field, { quality: 'clone' });
    invertDisplacement(field);
    analyzeFoldover(field);
    composeDisplacement(field, field);
    expect(maxAbsDiff(source.data, sourceCopy)).toBe(0);
    expect(maxAbsDiff(field.data, fieldCopy)).toBe(0);
    expect(field.dirty).toEqual(dirtyCopy);
  });
});

describe('hardening against non-finite and unbounded input', () => {
  it('reports non-finite cells instead of calling an all-NaN field clean', () => {
    const field = createLiquifyField(8, 8);
    field.data.fill(NaN);
    markFieldDirty(field);
    const report = analyzeFoldover(field);
    expect(report.nonFiniteCells).toBe(49);
    expect(analyzeFoldover(createLiquifyField(8, 8)).nonFiniteCells).toBe(0);
    const one = createLiquifyField(8, 8);
    one.data[(3 * 8 + 3) * 2] = Infinity;
    markFieldDirty(one);
    expect(analyzeFoldover(one).nonFiniteCells).toBe(4);
  });

  it('invertDisplacement throws RangeError on a non-finite field', () => {
    const field = createLiquifyField(8, 8);
    field.data[10] = NaN;
    markFieldDirty(field);
    expect(() => invertDisplacement(field)).toThrow(RangeError);
    const allNaN = createLiquifyField(8, 8);
    allNaN.data.fill(NaN);
    markFieldDirty(allNaN);
    expect(() => invertDisplacement(allNaN)).toThrow(/non-finite/);
  });

  it('rejects out-of-range dab inputs and keeps the field untouched', () => {
    const field = createLiquifyField(16, 16);
    const base = { center: { x: 8, y: 8 }, radius: 6 };
    expect(() => pushDab(field, { ...base, delta: { x: 1e39, y: 0 } })).toThrow(RangeError);
    expect(() => pushDab(field, { ...base, delta: { x: 0, y: -(MAX_LIQUIFY_DAB_DELTA + 1) } })).toThrow(RangeError);
    expect(() => pushDab(field, { ...base, radius: MAX_LIQUIFY_DAB_RADIUS + 1, delta: { x: 1, y: 0 } })).toThrow(
      RangeError
    );
    expect(() => twirlDab(field, { ...base, angle: MAX_LIQUIFY_TWIRL_ANGLE + 1 })).toThrow(RangeError);
    expect(isIdentityField(field)).toBe(true);
    pushDab(field, { ...base, delta: { x: MAX_LIQUIFY_DAB_DELTA, y: 0 } });
    expect(Array.from(field.data).every(Number.isFinite)).toBe(true);
  });

  it('pushStroke validates spacing like the other options', () => {
    const field = createLiquifyField(16, 16);
    const opts = { radius: 4, spacing: NaN };
    expect(() => pushStroke(field, { x: 2, y: 8 }, { x: 12, y: 8 }, opts)).toThrow(RangeError);
    expect(() => pushStroke(field, { x: 2, y: 8 }, { x: 12, y: 8 }, { radius: NaN })).toThrow(RangeError);
    expect(isIdentityField(field)).toBe(true);
  });

  it('pushStroke caps the dab count', () => {
    const field = createLiquifyField(64, 64);
    const from = { x: 2, y: 32 };
    const to = { x: 60, y: 32 };
    expect(() => pushStroke(field, from, to, { radius: 1e-9 })).toThrow(RangeError);
    expect(() => pushStroke(field, from, to, { radius: Number.MIN_VALUE })).toThrow(RangeError);
    expect(() =>
      pushStroke(field, from, to, { radius: 58 / (0.01 * (MAX_LIQUIFY_STROKE_DABS + 10)), spacing: 0.01 })
    ).toThrow(RangeError);
    expect(isIdentityField(field)).toBe(true);
    expect(() => pushStroke(field, from, to, { radius: 8 })).not.toThrow();
  });
});
