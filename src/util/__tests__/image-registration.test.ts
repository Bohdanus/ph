import { describe, expect, it } from 'vitest';

import { applyHomography, type Homography } from '../homography.ts';
import { resampleThroughHomography } from '../homography-resample.ts';
import {
  registerImages,
  registerPlanes,
  rgbaToFloatImage,
  toResampleInverse,
  warpFloatImage,
  type RegistrationResult,
  type RegistrationSuccess,
} from '../image-registration.ts';
import type { FloatImage, Plane } from '../pyramid-fusion.ts';

const SIZE = 96;

/** Deterministic PRNG so every run sees the same scene. */
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Scene = (x: number, y: number) => number;

/** Smooth analytic scene (Gaussian blobs and low-frequency waves; shortest feature about 14 px). */
function makeScene(seed: number): Scene {
  const random = mulberry32(seed);
  const blobs = Array.from({ length: 14 }, () => ({
    x: random() * SIZE,
    y: random() * SIZE,
    radius: 5 + random() * 8,
    amplitude: (random() - 0.5) * 1.2,
  }));
  const waves = Array.from({ length: 4 }, () => ({
    fx: ((random() - 0.5) * 2 * Math.PI) / 14,
    fy: ((random() - 0.5) * 2 * Math.PI) / 14,
    phase: random() * Math.PI * 2,
    amplitude: 0.15 + random() * 0.15,
  }));
  return (x, y) => {
    let value = 0.5;
    for (const blob of blobs) {
      const dx = x - blob.x;
      const dy = y - blob.y;
      value += blob.amplitude * Math.exp(-(dx * dx + dy * dy) / (2 * blob.radius * blob.radius));
    }
    for (const wave of waves) value += wave.amplitude * Math.sin(wave.fx * x + wave.fy * y + wave.phase);
    return value;
  };
}

function render(scene: Scene, map: (x: number, y: number) => readonly [number, number], gain = 1, bias = 0): Plane {
  const data = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const [u, v] = map(x, y);
      data[y * SIZE + x] = gain * scene(u, v) + bias;
    }
  }
  return { width: SIZE, height: SIZE, data };
}

const identityMap = (x: number, y: number): readonly [number, number] => [x, y];

function expectSuccess(result: RegistrationResult): RegistrationSuccess {
  if (!result.ok) throw new Error(`registration refused: ${result.reason} (${result.message})`);
  return result;
}

/** Largest distance between where two reference->moving transforms send the frame corners and centre. */
function maxMappingError(found: Homography, expected: (x: number, y: number) => readonly [number, number]): number {
  let worst = 0;
  const last = SIZE - 1;
  for (const [x, y] of [
    [0, 0],
    [last, 0],
    [0, last],
    [last, last],
    [last / 2, last / 2],
  ]) {
    const mapped = applyHomography(found, { x, y });
    if (!mapped) return Number.POSITIVE_INFINITY;
    const [u, v] = expected(x, y);
    worst = Math.max(worst, Math.hypot(mapped.x - u, mapped.y - v));
  }
  return worst;
}

describe('registerPlanes translation', () => {
  it('recovers a (3.25, -1.5) sub-pixel shift within 0.05 px', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    // moving(u) = scene(u - s)  =>  reference(x) = moving(x + s)
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    const result = expectSuccess(registerPlanes(reference, moving, { model: 'translation' }));
    expect(Math.abs(result.transform.c - 3.25)).toBeLessThan(0.05);
    expect(Math.abs(result.transform.f - -1.5)).toBeLessThan(0.05);
    expect(result.correlation).toBeGreaterThan(0.999);
    expect(result.overlap).toBeGreaterThan(0.9);
    expect(result.levels).toBeGreaterThan(1);
  });

  it('recovers several other fractional shifts within 0.05 px', () => {
    const scene = makeScene(11);
    const reference = render(scene, identityMap);
    for (const [sx, sy] of [
      [0.37, 0.81],
      [-2.6, 4.15],
      [5.9, -0.2],
    ]) {
      const moving = render(scene, (x, y) => [x - sx, y - sy]);
      const result = expectSuccess(registerPlanes(reference, moving, { model: 'translation' }));
      expect(Math.abs(result.transform.c - sx)).toBeLessThan(0.05);
      expect(Math.abs(result.transform.f - sy)).toBeLessThan(0.05);
    }
  });

  it('is invariant to a gain and bias on the moving image (exposure change)', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5], 0.55, 0.17);
    const result = expectSuccess(registerPlanes(reference, moving, { model: 'translation' }));
    expect(Math.abs(result.transform.c - 3.25)).toBeLessThan(0.05);
    expect(Math.abs(result.transform.f - -1.5)).toBeLessThan(0.05);
  });

  it('with 20 percent of the moving frame replaced it stays near the truth but is biased (plain ECC is not outlier-robust)', () => {
    const scene = makeScene(7);
    const other = makeScene(99);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    // Replace the bottom 20 percent band of the moving frame with unrelated content.
    const bandStart = Math.floor(SIZE * 0.8);
    for (let y = bandStart; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) moving.data[y * SIZE + x] = other(x, y);
    }
    const result = expectSuccess(registerPlanes(reference, moving, { model: 'translation', minCorrelation: 0.7 }));
    // Measured bias on this scene is about 0.24 px (0.77 px on another scene), far outside the 0.05 px
    // clean-pair bound. The bound below only asserts that the registration is still roughly right and
    // that the weaker correlation is reported honestly; docs/AUTO-ALIGN-BLEND.md lists robust ECC as open.
    expect(Math.abs(result.transform.c - 3.25)).toBeLessThan(1);
    expect(Math.abs(result.transform.f - -1.5)).toBeLessThan(1);
    expect(result.correlation).toBeLessThan(0.99);
  });

  it('recovers a 16 px shift and refuses a 30 px shift explicitly (capture range of this scene)', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const near = expectSuccess(
      registerPlanes(
        reference,
        render(scene, (x, y) => [x - 16, y]),
        { model: 'translation' }
      )
    );
    expect(Math.abs(near.transform.c - 16)).toBeLessThan(0.05);
    const far = registerPlanes(
      reference,
      render(scene, (x, y) => [x - 30, y]),
      { model: 'translation' }
    );
    expect(far.ok).toBe(false);
  });
});

describe('registerPlanes affine and homography', () => {
  it('recovers a small rotation, scale and translation within 0.05 px at the frame corners', () => {
    const scene = makeScene(21);
    const angle = (0.9 * Math.PI) / 180;
    const scale = 1.015;
    const cos = Math.cos(angle) * scale;
    const sin = Math.sin(angle) * scale;
    const cx = (SIZE - 1) / 2;
    const cy = (SIZE - 1) / 2;
    // reference -> moving
    const forward = (x: number, y: number): readonly [number, number] => [
      cos * (x - cx) - sin * (y - cy) + cx + 2.4,
      sin * (x - cx) + cos * (y - cy) + cy - 1.3,
    ];
    const determinant = cos * cos + sin * sin;
    const inverse = (u: number, v: number): readonly [number, number] => {
      const du = u - cx - 2.4;
      const dv = v - cy + 1.3;
      return [(cos * du + sin * dv) / determinant + cx, (-sin * du + cos * dv) / determinant + cy];
    };
    const reference = render(scene, identityMap);
    // moving(u) = scene(forward^-1(u))  =>  reference(x) = moving(forward(x))
    const moving = render(scene, inverse);
    const result = expectSuccess(registerPlanes(reference, moving, { model: 'affine' }));
    expect(maxMappingError(result.transform, forward)).toBeLessThan(0.05);
    expect(result.correlation).toBeGreaterThan(0.995);
    expect(Math.abs(result.transform.a - cos)).toBeLessThan(2e-3);
    expect(Math.abs(result.transform.d - sin)).toBeLessThan(2e-3);
  });

  it('recovers a small shear plus anisotropic scale', () => {
    const scene = makeScene(5);
    const m = { a: 1.01, b: 0.012, d: -0.008, e: 0.99, tx: -1.7, ty: 2.2 };
    const forward = (x: number, y: number): readonly [number, number] => [
      m.a * x + m.b * y + m.tx,
      m.d * x + m.e * y + m.ty,
    ];
    const determinant = m.a * m.e - m.b * m.d;
    const inverse = (u: number, v: number): readonly [number, number] => {
      const du = u - m.tx;
      const dv = v - m.ty;
      return [(m.e * du - m.b * dv) / determinant, (-m.d * du + m.a * dv) / determinant];
    };
    const result = expectSuccess(
      registerPlanes(render(scene, identityMap), render(scene, inverse), { model: 'affine' })
    );
    expect(maxMappingError(result.transform, forward)).toBeLessThan(0.05);
  });

  it('recovers a mild perspective with the homography model', () => {
    const scene = makeScene(33);
    const g = 2.5e-4;
    const h = -1.5e-4;
    const forward = (x: number, y: number): readonly [number, number] => {
      const w = 1 + g * x + h * y;
      return [(1.004 * x + 0.006 * y + 1.8) / w, (-0.005 * x + 0.998 * y - 2.1) / w];
    };
    // Invert numerically with a fixed-point iteration so the moving image is exact.
    const inverse = (u: number, v: number): readonly [number, number] => {
      let x = u;
      let y = v;
      for (let iteration = 0; iteration < 60; iteration++) {
        const [fu, fv] = forward(x, y);
        x -= (fu - u) * 0.98;
        y -= (fv - v) * 0.98;
      }
      return [x, y];
    };
    const reference = render(scene, identityMap);
    const moving = render(scene, inverse);
    const result = expectSuccess(registerPlanes(reference, moving, { model: 'homography' }));
    expect(maxMappingError(result.transform, forward)).toBeLessThan(0.1);
  });

  it('accepts an initial transform and still converges', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    const initial: Homography = { a: 1, b: 0, c: 3, d: 0, e: 1, f: -1, g: 0, h: 0, i: 1 };
    const result = expectSuccess(registerPlanes(reference, moving, { model: 'translation', initial, maxLevels: 1 }));
    expect(Math.abs(result.transform.c - 3.25)).toBeLessThan(0.05);
    expect(Math.abs(result.transform.f - -1.5)).toBeLessThan(0.05);
  });
});

describe('registerPlanes explicit failure', () => {
  it('refuses an unrelated pair instead of returning a transform, with the stated reason', () => {
    // Scenes 1 and 2: the first step already finds no positive correlation, so no correlation is
    // reported. This is the pair the evidence table in docs/AUTO-ALIGN-BLEND.md quotes.
    const reference = render(makeScene(1), identityMap);
    const moving = render(makeScene(2), identityMap);
    for (const model of ['translation', 'affine', 'homography'] as const) {
      const result = registerPlanes(reference, moving, { model });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('negative-correlation');
        expect(result.correlation).toBeNull();
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
  });

  it('refuses an unrelated pair that does converge with low-correlation and reports the correlation reached', () => {
    // Scenes 7 and 8 converge to a poor match: the refusal carries the measured correlation, which
    // stays below the 0.8 default (the margin is documented as small in the open questions).
    const reference = render(makeScene(7), identityMap);
    const moving = render(makeScene(8), identityMap);
    const expected = { translation: 0.356, affine: 0.514, homography: 0.499 } as const;
    for (const model of ['translation', 'affine', 'homography'] as const) {
      const result = registerPlanes(reference, moving, { model });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('low-correlation');
        expect(result.correlation).toBeCloseTo(expected[model], 2);
        expect(result.message).toContain('below the minimum');
      }
    }
  });

  it('refuses a pair that matches perfectly but overlaps by under half of the frame', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 50, y]);
    const initial: Homography = { a: 1, b: 0, c: 50, d: 0, e: 1, f: 0, g: 0, h: 0, i: 1 };
    const refused = registerPlanes(reference, moving, { model: 'translation', initial });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.reason).toBe('insufficient-overlap');
      expect(refused.correlation).toBeGreaterThan(0.99); // the match itself is fine ...
      expect(refused.overlap).toBeGreaterThan(0.4);
      expect(refused.overlap).toBeLessThan(0.5); // ... the frame coverage is what fails
    }
    // The same pair passes when the stated minimum is lowered, so only the overlap rule refused it.
    const allowed = expectSuccess(
      registerPlanes(reference, moving, { model: 'translation', initial, minOverlap: 0.4 })
    );
    expect(Math.abs(allowed.transform.c - 50)).toBeLessThan(0.05);
    expect(allowed.overlap).toBeLessThan(0.5);
  });

  it('refuses a perspective divisor that leaves (0.5, 2) at a frame corner, on either side', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    // reference -> moving: (x, y) -> (x, y) / (1 + g x). Its inverse is (u, v) -> (u, v) / (1 - g u).
    for (const g of [0.012, -0.0058]) {
      const moving = render(scene, (u, v) => {
        const w = 1 - g * u;
        return w > 0.05 ? [u / w, v / w] : [0, 0];
      });
      const initial: Homography = { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0, g, h: 0, i: 1 };
      const result = registerPlanes(reference, moving, { model: 'translation', initial });
      expect(result.ok, `g = ${g}`).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('implausible-transform');
        expect(result.message).toContain('perspective divisor');
        expect(result.correlation).toBeGreaterThan(0.8); // the data matched: only the divisor refused it
      }
    }
  });

  it('refuses a flat image', () => {
    const reference = render(makeScene(1), identityMap);
    const flat: Plane = { width: SIZE, height: SIZE, data: new Float32Array(SIZE * SIZE).fill(0.4) };
    const result = registerPlanes(reference, flat);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('flat-image');
  });

  it('refuses tiny images', () => {
    const tiny: Plane = { width: 6, height: 6, data: new Float32Array(36) };
    const result = registerPlanes(tiny, tiny);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('image-too-small');
  });

  it('refuses when the best correlation is below the stated minimum', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    const result = registerPlanes(reference, moving, { model: 'translation', minCorrelation: 1.01 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('low-correlation');
      expect(result.correlation).toBeGreaterThan(0.99);
    }
  });

  it('refuses an implausible scale change even when the correlation is high', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    const result = registerPlanes(reference, moving, { model: 'translation', maxScaleChange: 1 });
    // maxScaleChange 1 admits exactly the identity linear part, so a pure translation passes.
    expect(result.ok).toBe(true);
    const tight = registerPlanes(
      reference,
      render(scene, (x, y) => [x / 1.05, y / 1.05]),
      {
        model: 'affine',
        maxScaleChange: 1.01,
      }
    );
    expect(tight.ok).toBe(false);
    if (!tight.ok) expect(tight.reason).toBe('implausible-transform');
  });

  it('refuses non-finite data', () => {
    const reference = render(makeScene(1), identityMap);
    const poisoned = render(makeScene(1), identityMap);
    poisoned.data.fill(Number.NaN);
    const result = registerPlanes(reference, poisoned);
    expect(result.ok).toBe(false);
  });

  it('rejects a malformed plane and a singular initial transform as caller errors', () => {
    const plane = render(makeScene(1), identityMap);
    expect(() => registerPlanes({ ...plane, data: new Float32Array(10) }, plane)).toThrow(RangeError);
    const singular: Homography = { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: 0, i: 1 };
    expect(() => registerPlanes(plane, plane, { initial: singular })).toThrow(RangeError);
  });

  it('throws for a wrong data length even when the plane is also too small, and from registerImages', () => {
    // docs/AUTO-ALIGN-BLEND.md: malformed input throws RangeError and is never an image outcome.
    const tiny: Plane = { width: 6, height: 6, data: new Float32Array(36) };
    expect(() => registerPlanes({ ...tiny, data: new Float32Array(3) }, tiny)).toThrow(RangeError);
    expect(() => registerPlanes(tiny, { ...tiny, data: new Float32Array(3) })).toThrow(RangeError);
    const good: FloatImage = { width: 16, height: 16, channels: 3, data: new Float32Array(16 * 16 * 3) };
    const shortData: FloatImage = { ...good, data: new Float32Array(10) };
    expect(() => registerImages(shortData, good)).toThrow(RangeError);
    expect(() => registerImages(good, shortData)).toThrow(RangeError);
    expect(() => registerImages(good, { ...good, channels: 1 })).toThrow(RangeError);
  });
});

describe('registration determinism and resampling', () => {
  it('returns identical results on repeated runs', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const moving = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    const first = registerPlanes(reference, moving, { model: 'affine' });
    const second = registerPlanes(reference, moving, { model: 'affine' });
    expect(second).toEqual(first);
  });

  it('warpFloatImage with the recovered transform reproduces the reference', () => {
    const scene = makeScene(7);
    const reference = render(scene, identityMap);
    const movingPlane = render(scene, (x, y) => [x - 3.25, y + 1.5]);
    const result = expectSuccess(registerPlanes(reference, movingPlane, { model: 'translation' }));
    const moving: FloatImage = { width: SIZE, height: SIZE, channels: 1, data: movingPlane.data };
    const warped = warpFloatImage(moving, result.transform, SIZE, SIZE);
    let worst = 0;
    let validCount = 0;
    for (let i = 0; i < SIZE * SIZE; i++) {
      if (warped.valid[i] === 0) continue;
      validCount++;
      worst = Math.max(worst, Math.abs(warped.data[i] - reference.data[i]));
    }
    expect(validCount / (SIZE * SIZE)).toBeGreaterThan(0.9);
    expect(worst).toBeLessThan(0.01);
  });

  it('warpFloatImage resamples through the projective terms (exact on a linear ramp)', () => {
    // Bilinear sampling reproduces a linear function exactly, so every valid output pixel must equal
    // the ramp evaluated at the homography image of the pixel, perspective divisor included.
    const ramp = (u: number, v: number): number => 0.2 + 0.01 * u + 0.004 * v;
    const data = new Float32Array(SIZE * SIZE);
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) data[y * SIZE + x] = ramp(x, y);
    const moving: FloatImage = { width: SIZE, height: SIZE, channels: 1, data };
    const transform: Homography = { a: 1.02, b: 0.01, c: 3.5, d: -0.015, e: 0.98, f: -2.25, g: 2e-3, h: -1e-3, i: 1 };
    const warped = warpFloatImage(moving, transform, 64, 48);
    let valid = 0;
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 64; x++) {
        const mapped = applyHomography(transform, { x, y });
        if (!mapped) continue;
        const inside = mapped.x >= 0 && mapped.y >= 0 && mapped.x <= SIZE - 1 && mapped.y <= SIZE - 1;
        expect(warped.valid[y * 64 + x]).toBe(inside ? 1 : 0);
        if (!inside) continue;
        valid++;
        expect(warped.data[y * 64 + x]).toBeCloseTo(ramp(mapped.x, mapped.y), 5);
      }
    }
    expect(valid).toBeGreaterThan(64 * 48 * 0.8);
  });

  it('hands the projective terms across pyramid levels unchanged (translation model keeps them fixed)', () => {
    // The projective terms are held fixed unless the model is 'homography', so a coarse-to-fine run
    // must return exactly the terms it was given: coordinates double per level and g, h halve.
    const scene = makeScene(7);
    const g = 2.5e-4;
    const h = -1.5e-4;
    const forward = (x: number, y: number): readonly [number, number] => {
      const w = 1 + g * x + h * y;
      return [(x + 1.8) / w, (y - 2.1) / w];
    };
    const inverse = (u: number, v: number): readonly [number, number] => {
      let x = u;
      let y = v;
      for (let iteration = 0; iteration < 60; iteration++) {
        const [fu, fv] = forward(x, y);
        x -= (fu - u) * 0.98;
        y -= (fv - v) * 0.98;
      }
      return [x, y];
    };
    const initial: Homography = { a: 1, b: 0, c: 1.8, d: 0, e: 1, f: -2.1, g, h, i: 1 };
    const result = expectSuccess(
      registerPlanes(render(scene, identityMap), render(scene, inverse), { model: 'translation', initial })
    );
    expect(result.levels).toBeGreaterThan(1);
    expect(result.transform.g).toBe(g);
    expect(result.transform.h).toBe(h);
    expect(maxMappingError(result.transform, forward)).toBeLessThan(0.1);
  });

  it('registerImages works on RGB float images through luma', () => {
    const scene = makeScene(7);
    const toRgb = (plane: Plane): FloatImage => {
      const data = new Float32Array(plane.data.length * 3);
      for (let i = 0; i < plane.data.length; i++) {
        data[i * 3] = plane.data[i];
        data[i * 3 + 1] = plane.data[i] * 0.9;
        data[i * 3 + 2] = plane.data[i] * 0.8;
      }
      return { width: SIZE, height: SIZE, channels: 3, data };
    };
    const result = expectSuccess(
      registerImages(toRgb(render(scene, identityMap)), toRgb(render(scene, (x, y) => [x - 3.25, y + 1.5])), {
        model: 'translation',
      })
    );
    expect(Math.abs(result.transform.c - 3.25)).toBeLessThan(0.05);
  });

  it('toResampleInverse agrees with the integer-centre transform at texel centres', () => {
    const transform: Homography = { a: 1.01, b: 0.02, c: 3.25, d: -0.015, e: 0.99, f: -1.5, g: 1e-4, h: -2e-4, i: 1 };
    const inverse = toResampleInverse(transform);
    for (const [x, y] of [
      [0, 0],
      [10, 40],
      [77, 12],
    ]) {
      const direct = applyHomography(transform, { x, y });
      const texel = applyHomography(inverse, { x: x + 0.5, y: y + 0.5 });
      expect(direct).not.toBeNull();
      expect(texel).not.toBeNull();
      if (direct && texel) {
        expect(texel.x - 0.5).toBeCloseTo(direct.x, 9);
        expect(texel.y - 0.5).toBeCloseTo(direct.y, 9);
      }
    }
  });

  it('aligns an 8-bit RGBA layer through resampleThroughHomography', () => {
    const scene = makeScene(7);
    const bytes = (map: (x: number, y: number) => readonly [number, number]): ImageData => {
      const data = new Uint8ClampedArray(SIZE * SIZE * 4);
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const [u, v] = map(x, y);
          const value = Math.round(Math.min(1, Math.max(0, scene(u, v) / 1.5)) * 255);
          data.set([value, value, value, 255], (y * SIZE + x) * 4);
        }
      }
      return { data, width: SIZE, height: SIZE, colorSpace: 'srgb' } as ImageData;
    };
    const reference = bytes(identityMap);
    const moving = bytes((x, y) => [x - 3.25, y + 1.5]);
    const result = expectSuccess(
      registerImages(rgbaToFloatImage(reference), rgbaToFloatImage(moving), { model: 'translation' })
    );
    expect(Math.abs(result.transform.c - 3.25)).toBeLessThan(0.1);
    const output = {
      data: new Uint8ClampedArray(SIZE * SIZE * 4),
      width: SIZE,
      height: SIZE,
      colorSpace: 'srgb',
    } as ImageData;
    resampleThroughHomography(moving, output, toResampleInverse(result.transform));
    let total = 0;
    let samples = 0;
    for (let y = 8; y < SIZE - 8; y++) {
      for (let x = 8; x < SIZE - 12; x++) {
        total += Math.abs(output.data[(y * SIZE + x) * 4] - reference.data[(y * SIZE + x) * 4]);
        samples++;
      }
    }
    expect(total / samples).toBeLessThan(2);
  });
});
