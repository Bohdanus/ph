import { describe, expect, it } from 'vitest';

import {
  CLONE_ANISOTROPY_LIMIT,
  CLONE_MAX_ANISOTROPY,
  CLONE_MAX_MIP_LEVEL,
  ClonePyramid,
  cloneFootprint,
  cloneMapping,
  resampleClone,
  sampleCloneSource,
  type CloneResampleOptions,
} from '../clone-resample.ts';
import { applyHomography, differentiateHomography, IDENTITY_HOMOGRAPHY, type Homography } from '../homography.ts';

type Rgba = [number, number, number, number];

function makeImage(width: number, height: number, pixel: (x: number, y: number) => Rgba): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

/** Deterministic 32-bit LCG so noise fixtures never change between runs. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function noiseImage(width: number, height: number, seed: number, opaque = true): ImageData {
  const random = seeded(seed);
  return makeImage(width, height, () => [
    Math.floor(random() * 256),
    Math.floor(random() * 256),
    Math.floor(random() * 256),
    opaque ? 255 : Math.floor(random() * 256),
  ]);
}

function sample(
  pyramid: ClonePyramid,
  mapping: Homography,
  x: number,
  y: number,
  options?: CloneResampleOptions
): number[] {
  const out = [0, 0, 0, 0];
  sampleCloneSource(pyramid, mapping, x, y, out, options);
  return out;
}

function translation(dx: number, dy: number): Homography {
  return { ...IDENTITY_HOMOGRAPHY, c: dx, f: dy };
}

describe('cloneMapping', () => {
  it('maps the destination anchor onto the source anchor', () => {
    const mapping = cloneMapping({
      anchorSrc: { x: 40, y: 12 },
      anchorDst: { x: 7, y: 90 },
      scaleX: 1.7,
      scaleY: -0.6,
      rotationRad: 0.9,
    });
    const mapped = applyHomography(mapping, { x: 7, y: 90 });
    expect(mapped?.x).toBeCloseTo(40, 9);
    expect(mapped?.y).toBeCloseTo(12, 9);
  });

  it('applies R(theta) diag(sx, sy) to the offset from the anchor', () => {
    const mapping = cloneMapping({
      anchorSrc: { x: 10, y: 10 },
      anchorDst: { x: 0, y: 0 },
      scaleX: 2,
      scaleY: 3,
      rotationRad: Math.PI / 2,
    });
    const east = applyHomography(mapping, { x: 1, y: 0 });
    const south = applyHomography(mapping, { x: 0, y: 1 });
    expect(east?.x).toBeCloseTo(10, 9);
    expect(east?.y).toBeCloseTo(12, 9); // (1,0) -> (cos*2, sin*2) = (0, 2)
    expect(south?.x).toBeCloseTo(7, 9); // (0,1) -> (-sin*3, cos*3) = (-3, 0)
    expect(south?.y).toBeCloseTo(10, 9);
  });

  it('a negative scale flips the axis', () => {
    const mapping = cloneMapping({ anchorSrc: { x: 0, y: 0 }, anchorDst: { x: 0, y: 0 }, scaleX: -1 });
    expect(applyHomography(mapping, { x: 5, y: 3 })).toEqual({ x: -5, y: 3 });
  });
});

describe('cloneFootprint', () => {
  const projective: Homography = { a: 1.1, b: 0.2, c: 3, d: -0.1, e: 0.9, f: 2, g: 0.001, h: 0.0005, i: 1 };

  it('the Jacobian used matches the spec formula and central finite differences', () => {
    const point = { x: 40, y: 25 };
    const derivatives = differentiateHomography(projective, point)!;
    // Spec section 3.1: J = 1/qw^2 [[h00 qw - qx h20, h01 qw - qx h21], [h10 qw - qy h20, h11 qw - qy h21]]
    const qx = projective.a * point.x + projective.b * point.y + projective.c;
    const qy = projective.d * point.x + projective.e * point.y + projective.f;
    const qw = projective.g * point.x + projective.h * point.y + projective.i;
    expect(derivatives.duDx).toBeCloseTo((projective.a * qw - qx * projective.g) / (qw * qw), 12);
    expect(derivatives.duDy).toBeCloseTo((projective.b * qw - qx * projective.h) / (qw * qw), 12);
    expect(derivatives.dvDx).toBeCloseTo((projective.d * qw - qy * projective.g) / (qw * qw), 12);
    expect(derivatives.dvDy).toBeCloseTo((projective.e * qw - qy * projective.h) / (qw * qw), 12);

    const step = 1e-4;
    const right = applyHomography(projective, { x: point.x + step, y: point.y })!;
    const left = applyHomography(projective, { x: point.x - step, y: point.y })!;
    expect((right.x - left.x) / (2 * step)).toBeCloseTo(derivatives.duDx, 6);
    expect((right.y - left.y) / (2 * step)).toBeCloseTo(derivatives.dvDx, 6);
  });

  it('singular values and major axis agree with a brute-force sweep of unit vectors', () => {
    const { duDx, duDy, dvDx, dvDy } = differentiateHomography(projective, { x: 40, y: 25 })!;
    const footprint = cloneFootprint(duDx, duDy, dvDx, dvDy);
    let best = -Infinity;
    let worst = Infinity;
    let bestVector = { x: 0, y: 0 };
    for (let k = 0; k < 20000; k++) {
      const angle = (k / 20000) * Math.PI;
      const x = duDx * Math.cos(angle) + duDy * Math.sin(angle);
      const y = dvDx * Math.cos(angle) + dvDy * Math.sin(angle);
      const length = Math.hypot(x, y);
      if (length > best) {
        best = length;
        bestVector = { x: x / length, y: y / length };
      }
      worst = Math.min(worst, length);
    }
    expect(footprint.rhoMax).toBeCloseTo(best, 3);
    expect(footprint.rhoMin).toBeCloseTo(worst, 3);
    expect(Math.abs(footprint.major.x * bestVector.x + footprint.major.y * bestVector.y)).toBeGreaterThan(0.9999);
  });

  it('a rotated anisotropic scale keeps its true major axis (column norms alone would not)', () => {
    const angle = Math.PI / 6;
    const mapping = cloneMapping({
      anchorSrc: { x: 0, y: 0 },
      anchorDst: { x: 0, y: 0 },
      scaleX: 8,
      scaleY: 1,
      rotationRad: angle,
    });
    const { duDx, duDy, dvDx, dvDy } = differentiateHomography(mapping, { x: 3, y: 3 })!;
    const footprint = cloneFootprint(duDx, duDy, dvDx, dvDy);
    expect(footprint.rhoMax).toBeCloseTo(8, 9);
    expect(footprint.rhoMin).toBeCloseTo(1, 9);
    expect(Math.abs(footprint.major.x * Math.cos(angle) + footprint.major.y * Math.sin(angle))).toBeCloseTo(1, 9);
  });

  it('a shear is not mistaken for its column norms', () => {
    // Columns have norm 1 and sqrt(2) but the singular values are the golden-ratio pair.
    const footprint = cloneFootprint(1, 1, 0, 1);
    const golden = (1 + Math.sqrt(5)) / 2;
    expect(footprint.rhoMax).toBeCloseTo(golden, 9);
    expect(footprint.rhoMin).toBeCloseTo(1 / golden, 9);
  });
});

describe('magnification / 1:1 regime (monotone-clamped Catmull-Rom)', () => {
  it('reproduces every texel exactly under the identity map, alpha included', () => {
    const image = noiseImage(16, 16, 7, false);
    const pyramid = new ClonePyramid(image);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const o = (y * 16 + x) * 4;
        const got = sample(pyramid, IDENTITY_HOMOGRAPHY, x, y);
        for (let c = 0; c < 4; c++) {
          // Straight RGB is only recoverable where alpha > 0.
          if (c < 3 && image.data[o + 3] === 0) continue;
          expect(got[c]).toBeCloseTo(image.data[o + c]!, 6);
        }
      }
    }
  });

  it('reproduces a linear ramp exactly at a fractional offset', () => {
    const ramp = makeImage(24, 24, (x, y) => [10 * x + 3 * y + 20, 5 * x + 2 * y + 9, 100, 255]);
    const pyramid = new ClonePyramid(ramp);
    const shift = translation(0.37, 0.61);
    for (let y = 4; y <= 16; y++) {
      for (let x = 4; x <= 16; x++) {
        const got = sample(pyramid, shift, x, y);
        const u = x + 0.5 + 0.37 - 0.5;
        const v = y + 0.5 + 0.61 - 0.5;
        expect(got[0]).toBeCloseTo(10 * u + 3 * v + 20, 6);
        expect(got[1]).toBeCloseTo(5 * u + 2 * v + 9, 6);
      }
    }
  });

  it('never rings past the central 2x2 range on noise, unlike raw Catmull-Rom', () => {
    const image = noiseImage(32, 32, 11);
    const pyramid = new ClonePyramid(image);
    const mapping = translation(0.3, 0.7);
    let rawOvershoot = 0;
    for (let y = 3; y < 28; y++) {
      for (let x = 3; x < 28; x++) {
        const got = sample(pyramid, mapping, x, y);
        const raw = sample(pyramid, mapping, x, y, { monotoneClamp: false });
        // Central 2x2 for u = x + 0.8 (texel centres x+0.3..): texels x+0, x+1 in X, y+1, y+2 in Y.
        const x0 = Math.floor(x + 0.5 + 0.3 - 0.5);
        const y0 = Math.floor(y + 0.5 + 0.7 - 0.5);
        for (let c = 0; c < 3; c++) {
          const values = [
            image.data[(y0 * 32 + x0) * 4 + c]!,
            image.data[(y0 * 32 + x0 + 1) * 4 + c]!,
            image.data[((y0 + 1) * 32 + x0) * 4 + c]!,
            image.data[((y0 + 1) * 32 + x0 + 1) * 4 + c]!,
          ];
          expect(got[c]).toBeGreaterThanOrEqual(Math.min(...values) - 1e-9);
          expect(got[c]).toBeLessThanOrEqual(Math.max(...values) + 1e-9);
          rawOvershoot += raw[c]! > Math.max(...values) + 1 || raw[c]! < Math.min(...values) - 1 ? 1 : 0;
        }
      }
    }
    // Negative control: raw Catmull-Rom leaves the range on a real share of this fixture's
    // 25 x 25 x 3 samples, so the clamp above is doing real work.
    expect(rawOvershoot).toBeGreaterThan(20);
  });

  it('a mid-grey step edge keeps its two levels (no halo)', () => {
    const edge = makeImage(24, 8, (x) => (x < 12 ? [60, 60, 60, 255] : [200, 200, 200, 255]));
    const pyramid = new ClonePyramid(edge);
    for (let k = 1; k < 10; k++) {
      const mapping = translation(k / 10, 0);
      for (let x = 2; x < 20; x++) {
        const got = sample(pyramid, mapping, x, 3)[0]!;
        expect(got).toBeGreaterThanOrEqual(60 - 1e-9);
        expect(got).toBeLessThanOrEqual(200 + 1e-9);
      }
    }
    // Control: raw Catmull-Rom does leave [60, 200] on the same edge.
    let escaped = false;
    for (let k = 1; k < 10 && !escaped; k++) {
      for (let x = 2; x < 20; x++) {
        const raw = sample(pyramid, translation(k / 10, 0), x, 3, { monotoneClamp: false })[0]!;
        if (raw < 59 || raw > 201) escaped = true;
      }
    }
    expect(escaped).toBe(true);
  });
});

describe('minification regime (anisotropic mip filter)', () => {
  const checker = (size: number) =>
    makeImage(size, size, (x, y) => (((x + y) & 1) === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));

  it('collapses a 1-px checkerboard to its mean instead of aliasing', () => {
    const pyramid = new ClonePyramid(checker(128));
    const mapping = cloneMapping({ anchorSrc: { x: 0, y: 0 }, anchorDst: { x: 0, y: 0 }, scaleX: 3.3, scaleY: 3.3 });
    let worst = 0;
    for (let y = 2; y < 30; y++) {
      for (let x = 2; x < 30; x++) worst = Math.max(worst, Math.abs(sample(pyramid, mapping, x, y)[0]! - 127.5));
    }
    expect(worst).toBeLessThan(1);

    // Control: point sampling the same map swings between black and white.
    const source = checker(128);
    let controlWorst = 0;
    for (let y = 2; y < 30; y++) {
      for (let x = 2; x < 30; x++) {
        const u = Math.floor((x + 0.5) * 3.3);
        const v = Math.floor((y + 0.5) * 3.3);
        controlWorst = Math.max(controlWorst, Math.abs(source.data[(v * 128 + u) * 4]! - 127.5));
      }
    }
    expect(controlWorst).toBeGreaterThan(100);
  });

  it('keeps detail across the minor axis when only one axis is squeezed (anisotropy)', () => {
    const verticalStripes = makeImage(256, 64, (x) => ((x & 1) === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const horizontalStripes = makeImage(256, 64, (_x, y) => ((y & 1) === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const mapping = cloneMapping({ anchorSrc: { x: 0, y: 0 }, anchorDst: { x: 0, y: 0 }, scaleX: 8, scaleY: 1 });

    // Stripes that vary along the squeezed axis average out.
    const squeezed = new ClonePyramid(verticalStripes);
    for (let x = 2; x < 24; x++) expect(Math.abs(sample(squeezed, mapping, x, 10)[0]! - 127.5)).toBeLessThan(1);

    // Stripes that vary along the preserved axis stay at full contrast.
    const kept = new ClonePyramid(horizontalStripes);
    const column = Array.from({ length: 16 }, (_, y) => sample(kept, mapping, 10, y + 4)[0]!);
    expect(Math.max(...column) - Math.min(...column)).toBeGreaterThan(250);
  });

  it('a perspective ramp stays alias-free where the footprint grows', () => {
    // Destination-to-source map whose denominator shrinks with y, so source pixels per destination
    // pixel grow towards the bottom of the destination (a receding floor, seen from the source).
    const homography: Homography = { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0, g: 0, h: -0.01, i: 1 };
    const pyramid = new ClonePyramid(checker(256));
    const derivatives = differentiateHomography(homography, { x: 20.5, y: 60.5 })!;
    const footprint = cloneFootprint(derivatives.duDx, derivatives.duDy, derivatives.dvDx, derivatives.dvDy);
    expect(footprint.rhoMin).toBeGreaterThan(2); // both axes minified: level >= 1, so the checker is flat
    expect(footprint.rhoMax).toBeGreaterThan(footprint.rhoMin * 2); // and strongly anisotropic
    expect(Math.abs(sample(pyramid, homography, 20, 60)[0]! - 127.5)).toBeLessThan(1);
    // Near the top the same map is close to 1:1, where a checkerboard legitimately keeps its contrast.
    const near = Array.from({ length: 6 }, (_, x) => sample(pyramid, homography, x, 0)[0]!);
    expect(Math.max(...near) - Math.min(...near)).toBeGreaterThan(100);
  });

  it('does not jump where the regimes meet (smooth band), unlike a hard switch', () => {
    const image = noiseImage(64, 64, 3);
    const pyramid = new ClonePyramid(image);
    const trace = (options?: CloneResampleOptions): number[] => {
      const values: number[] = [];
      for (let scale = 1; scale <= 1.4; scale += 0.002) {
        const mapping = cloneMapping({
          anchorSrc: { x: 32.3, y: 32.7 },
          anchorDst: { x: 20.5, y: 20.5 },
          scaleX: scale,
          scaleY: scale,
        });
        values.push(sample(pyramid, mapping, 20, 20, options)[0]!);
      }
      return values;
    };
    const maxStep = (values: number[]) => Math.max(...values.slice(1).map((v, i) => Math.abs(v - values[i]!)));
    const smooth = maxStep(trace());
    const hard = maxStep(trace({ blendBand: [1.05, 1.05] }));
    expect(smooth).toBeLessThan(3);
    // Control: the hard switch the spec literally describes produces a visible step.
    expect(hard).toBeGreaterThan(smooth * 4);
  });
});

describe('edges, alpha and degenerate maps', () => {
  it('reports pixels that map outside the source', () => {
    const pyramid = new ClonePyramid(noiseImage(8, 8, 1));
    const out = [9, 9, 9, 9];
    expect(sampleCloneSource(pyramid, translation(1000, 0), 0, 0, out)).toBe(false);
    expect(out).toEqual([0, 0, 0, 0]);
    expect(sampleCloneSource(pyramid, translation(-100, 0), 0, 0, out)).toBe(false);
  });

  it('reports a degenerate (zero-area) map instead of returning garbage', () => {
    const pyramid = new ClonePyramid(noiseImage(8, 8, 1));
    const flat: Homography = { a: 0, b: 0, c: 3, d: 0, e: 0, f: 3, g: 0, h: 0, i: 1 };
    const out = [0, 0, 0, 0];
    expect(sampleCloneSource(pyramid, flat, 2, 2, out)).toBe(false);
  });

  it('does not darken an opaque edge next to transparent black (premultiplied filtering)', () => {
    const image = makeImage(16, 16, (x) => (x < 8 ? [255, 0, 0, 255] : [0, 0, 0, 0]));
    const pyramid = new ClonePyramid(image);
    const checks: Array<[Homography, string]> = [
      [translation(0.5, 0), 'magnified'],
      [cloneMapping({ anchorSrc: { x: 9, y: 8 }, anchorDst: { x: 4, y: 4 }, scaleX: 2, scaleY: 2 }), 'minified'],
    ];
    for (const [mapping, label] of checks) {
      let seenPartial = false;
      for (let x = 0; x < 12; x++) {
        const got = sample(pyramid, mapping, x, 4);
        if (got[3]! > 5) {
          expect(got[0], `${label} x=${x}`).toBeGreaterThan(250);
          expect(got[1], `${label} x=${x}`).toBeLessThan(5);
        }
        if (got[3]! > 20 && got[3]! < 235) seenPartial = true;
      }
      expect(seenPartial, `${label} produced an anti-aliased edge`).toBe(true);
    }
  });

  it('a quarter-turn of a square image is an exact rotation of its texels', () => {
    const size = 8;
    const image = noiseImage(size, size, 21);
    const pyramid = new ClonePyramid(image);
    const mapping = cloneMapping({
      anchorSrc: { x: 4, y: 4 },
      anchorDst: { x: 4, y: 4 },
      rotationRad: Math.PI / 2,
    });
    const rotated = resampleClone(pyramid, mapping, size, size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        for (let c = 0; c < 4; c++) {
          // R(90deg) sends dst (x, y) to src column size-1-y, row x.
          expect(rotated[(y * size + x) * 4 + c]).toBe(image.data[(x * size + (size - 1 - y)) * 4 + c]);
        }
      }
    }
  });
});

describe('ClonePyramid', () => {
  it('builds nothing until a minified sample needs it, then only the needed levels', () => {
    const pyramid = new ClonePyramid(noiseImage(64, 64, 5));
    expect(pyramid.builtLevelCount).toBe(0);
    sample(pyramid, translation(0.4, 0.4), 10, 10); // 1:1 uses level 0 only
    expect(pyramid.builtLevelCount).toBe(0);
    const mapping = cloneMapping({ anchorSrc: { x: 0, y: 0 }, anchorDst: { x: 0, y: 0 }, scaleX: 4, scaleY: 4 });
    sample(pyramid, mapping, 5, 5); // level log2(4) = 2 needs levels 1 and 2
    expect(pyramid.builtLevelCount).toBe(2);
  });

  it('preserves the premultiplied mean through every level, including odd sizes', () => {
    const image = noiseImage(16, 16, 9, false);
    const pyramid = new ClonePyramid(image);
    const meanOf = (data: ArrayLike<number>, texels: number, channel: number) => {
      let total = 0;
      for (let i = 0; i < texels; i++) total += data[i * 4 + channel]!;
      return total / texels;
    };
    const level0 = new Float32Array(16 * 16 * 4);
    for (let i = 0; i < 256; i++) {
      const alpha = image.data[i * 4 + 3]! / 255;
      level0[i * 4] = image.data[i * 4]! * alpha;
      level0[i * 4 + 3] = image.data[i * 4 + 3]!;
    }
    for (let level = 1; level <= 4; level++) {
      const mip = pyramid.level(level);
      expect(mip.width).toBe(16 >> level);
      expect(meanOf(mip.data, mip.width * mip.height, 0)).toBeCloseTo(meanOf(level0, 256, 0), 3);
      expect(meanOf(mip.data, mip.width * mip.height, 3)).toBeCloseTo(meanOf(level0, 256, 3), 3);
    }
    const odd = new ClonePyramid(noiseImage(5, 3, 2));
    expect([odd.level(1).width, odd.level(1).height]).toEqual([3, 2]);
    expect([odd.level(2).width, odd.level(2).height]).toEqual([2, 1]);
  });

  it('limits its depth to what the image can supply', () => {
    expect(new ClonePyramid(noiseImage(4, 4, 1)).maxLevel).toBe(2);
    expect(new ClonePyramid(noiseImage(1, 1, 1)).maxLevel).toBe(0);
    expect(new ClonePyramid(noiseImage(512, 512, 1)).maxLevel).toBe(CLONE_MAX_MIP_LEVEL);
    expect(CLONE_MAX_MIP_LEVEL).toBeGreaterThanOrEqual(7);
  });
});

/** Area-weighted reference mip: texel (i, j) of `level` is the mean of the source pixels it covers. */
function referenceMip(image: ImageData, level: number, i: number, j: number): [number, number, number, number] {
  const scale = 2 ** level;
  const x0 = i * scale;
  const y0 = j * scale;
  const x1 = Math.min(image.width, x0 + scale);
  const y1 = Math.min(image.height, y0 + scale);
  const sum = [0, 0, 0, 0];
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * image.width + x) * 4;
      const alpha = image.data[o + 3]! / 255;
      sum[0]! += image.data[o]! * alpha;
      sum[1]! += image.data[o + 1]! * alpha;
      sum[2]! += image.data[o + 2]! * alpha;
      sum[3]! += image.data[o + 3]!;
      count++;
    }
  }
  return [sum[0]! / count, sum[1]! / count, sum[2]! / count, sum[3]! / count];
}

describe('review PEMSG-498 finding 1: mips are area means on odd sizes', () => {
  it('3x4 black/black/white columns: the 1x1 level is the area mean 85, not 127.5', () => {
    const image = makeImage(3, 4, (x) => (x < 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const mip = new ClonePyramid(image).level(2);
    expect([mip.width, mip.height]).toEqual([1, 1]);
    expect(mip.data[0]).toBeCloseTo(85, 4);
    expect(mip.data[1]).toBeCloseTo(85, 4);
    expect(mip.data[2]).toBeCloseTo(85, 4);
    expect(mip.data[3]).toBeCloseTo(255, 4);
  });

  it.each([
    [5, 3],
    [7, 9],
    [13, 6],
    [1, 7],
    [33, 17],
  ])('every texel of every level of a %ix%i translucent image equals its covered-area mean', (w, h) => {
    const image = noiseImage(w, h, w * 31 + h, false);
    const pyramid = new ClonePyramid(image);
    expect(pyramid.maxLevel).toBeGreaterThan(0);
    for (let level = 1; level <= pyramid.maxLevel; level++) {
      const mip = pyramid.level(level);
      expect(mip.width).toBe(Math.ceil(w / 2 ** level));
      expect(mip.height).toBe(Math.ceil(h / 2 ** level));
      for (let j = 0; j < mip.height; j++) {
        for (let i = 0; i < mip.width; i++) {
          const expected = referenceMip(image, level, i, j);
          for (let c = 0; c < 4; c++) {
            expect(mip.data[(j * mip.width + i) * 4 + c], `L${level} (${i},${j}) c${c}`).toBeCloseTo(expected[c]!, 2);
          }
        }
      }
    }
  });

  it('unequal alpha is weighted by coverage, not averaged per level (premultiplied)', () => {
    // Opaque red column pair + one half-transparent green column: area-mean premultiplied colour.
    const image = makeImage(3, 1, (x) => (x < 2 ? [255, 0, 0, 255] : [0, 255, 0, 128]));
    const mip = new ClonePyramid(image).level(2);
    expect(mip.data[0]).toBeCloseTo((255 * 2) / 3, 3);
    expect(mip.data[1]).toBeCloseTo((255 * (128 / 255)) / 3, 3);
    expect(mip.data[3]).toBeCloseTo((255 * 2 + 128) / 3, 3);
  });

  it('a minified linear ramp stays exactly linear, including next to a partial tail texel', () => {
    // R = x, so the exact filtered value at source coordinate u is u - 0.5 for any symmetric filter.
    const ramp = makeImage(203, 64, (x) => [x, 0, 0, 255]);
    const pyramid = new ClonePyramid(ramp);
    for (const u of [60.3, 100, 150.7, 196.2, 199.3, 201]) {
      const mapping = cloneMapping({
        anchorSrc: { x: u, y: 32 },
        anchorDst: { x: 10.5, y: 10.5 },
        scaleX: 4,
        scaleY: 4,
      });
      expect(sample(pyramid, mapping, 10, 10)[0]!, `u=${u}`).toBeCloseTo(u - 0.5, 2);
    }
  });
});

describe('review PEMSG-498 finding 2: capped taps must not alias (phase stability)', () => {
  const stripes = (period: number) =>
    makeImage(512, 32, (x) => (x % period < period / 2 ? [0, 0, 0, 255] : [255, 255, 255, 255]));

  /** Peak-to-peak of the output over a sweep of source phases for a horizontal squeeze of `ratio`. */
  function phaseSwing(period: number, ratio: number, options?: CloneResampleOptions): number {
    const pyramid = new ClonePyramid(stripes(period));
    const values: number[] = [];
    for (let k = 0; k < 40; k++) {
      const u = 200 + k * 0.05 * period;
      const mapping = cloneMapping({
        anchorSrc: { x: u, y: 16 },
        anchorDst: { x: 20.5, y: 10.5 },
        scaleX: ratio,
        scaleY: 1,
      });
      values.push(sample(pyramid, mapping, 20, 10, options)[0]!);
    }
    return Math.max(...values) - Math.min(...values);
  }

  // Residual ripple of Nyquist-frequency stripes is a few percent of full contrast (surveyed worst case
  // over 8.5..100:1 and a fine phase sweep: 13/255 for 1-px stripes), versus the full 0/255 swing the
  // under-sampled v1 taps produced. 16 (6%) bounds it; exact powers of two and the 16:1 reviewer case
  // below are flat.
  it.each([9, 12, 14, 16, 20, 24, 32, 48, 64])(
    '1-px stripes squeezed %ix1 stay near flat across all phases',
    (ratio) => {
      const pyramid = new ClonePyramid(stripes(2));
      for (const u of [100, 100.25, 100.5, 100.75, 101, 101.5, 147.5, 148, 148.5, 150.3, 151.9]) {
        const mapping = cloneMapping({
          anchorSrc: { x: u, y: 16 },
          anchorDst: { x: 20.5, y: 10.5 },
          scaleX: ratio,
          scaleY: 1,
        });
        expect(Math.abs(sample(pyramid, mapping, 20, 10)[0]! - 127.5), `ratio ${ratio} u=${u}`).toBeLessThan(8);
      }
    }
  );

  it('the reviewer case 16x1 is phase-stable at u = 47.5 / 48 / 48.5 and the 8x1 control still is', () => {
    const pyramid = new ClonePyramid(stripes(2));
    for (const ratio of [8, 16]) {
      for (const u of [47.5, 48, 48.5]) {
        const mapping = cloneMapping({
          anchorSrc: { x: u, y: 16 },
          anchorDst: { x: 3.5, y: 10.5 },
          scaleX: ratio,
          scaleY: 1,
        });
        // dst x = 3 maps exactly to u; the footprint is far enough from the left edge for ratio 16.
        expect(Math.abs(sample(pyramid, mapping, 3, 10)[0]! - 127.5), `ratio ${ratio} u=${u}`).toBeLessThan(2);
      }
    }
  });

  it.each([
    [4, 16],
    [4, 24],
    [6, 20],
    [10, 40],
  ])('period-%i stripes at %ix1 have a small phase swing relative to full contrast', (period, ratio) => {
    // An independent low-pass expectation is the stripe mean 127.5; the swing is the residual ripple.
    expect(phaseSwing(period, ratio)).toBeLessThan(40);
  });

  it('beyond the tap cap the filter blurs the minor axis (documented trade-off) instead of aliasing the major one', () => {
    const horizontal = makeImage(512, 64, (_x, y) => ((y & 1) === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
    const pyramid = new ClonePyramid(horizontal);
    const swing = (ratio: number, options?: CloneResampleOptions) => {
      const mapping = cloneMapping({
        anchorSrc: { x: 200, y: 8.5 },
        anchorDst: { x: 20.5, y: 4.5 },
        scaleX: ratio,
        scaleY: 1,
      });
      const column = Array.from({ length: 10 }, (_, y) => sample(pyramid, mapping, 20, y + 1, options)[0]!);
      return Math.max(...column) - Math.min(...column);
    };
    expect(swing(8)).toBeGreaterThan(250); // within the default cap: full minor-axis detail
    expect(swing(16)).toBeLessThan(40); // beyond it: documented blur, no aliasing
    expect(swing(16, { maxAnisotropy: 16 })).toBeGreaterThan(250); // opt in to 16 taps and detail returns
    expect(phaseSwing(2, 16, { maxAnisotropy: 16 })).toBeLessThan(2); // ...and it is still phase-stable
  });

  it('exports the caps it documents', () => {
    expect(CLONE_MAX_ANISOTROPY).toBe(8);
    expect(CLONE_ANISOTROPY_LIMIT).toBe(16);
  });
});

describe('option and input hardening', () => {
  const noise = noiseImage(64, 64, 17);
  const squeeze = cloneMapping({
    anchorSrc: { x: 32, y: 32 },
    anchorDst: { x: 10.5, y: 10.5 },
    scaleX: 5,
    scaleY: 1.5,
    rotationRad: 0.4,
  });

  it.each([
    ['NaN anisotropy', { maxAnisotropy: Number.NaN }],
    ['Infinity anisotropy', { maxAnisotropy: Number.POSITIVE_INFINITY }],
    ['negative anisotropy', { maxAnisotropy: -4 }],
    ['zero anisotropy', { maxAnisotropy: 0 }],
    ['NaN band', { blendBand: [Number.NaN, 1.2] as const }],
    ['Infinite band', { blendBand: [1.05, Number.POSITIVE_INFINITY] as const }],
  ])('%s still yields finite, in-range output', (_label, options) => {
    const pyramid = new ClonePyramid(noise);
    const got = sample(pyramid, squeeze, 10, 10, options as CloneResampleOptions);
    for (const value of got) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(255);
    }
    expect(got[3]).toBe(255);
  });

  it('NaN options fall back to the defaults exactly', () => {
    const pyramid = new ClonePyramid(noise);
    expect(
      sample(pyramid, squeeze, 10, 10, { maxAnisotropy: Number.NaN, blendBand: [Number.NaN, Number.NaN] })
    ).toEqual(sample(pyramid, squeeze, 10, 10));
  });

  it('a fractional maxAnisotropy is floored, a huge one is clamped to the limit', () => {
    const pyramid = new ClonePyramid(noise);
    expect(sample(pyramid, squeeze, 10, 10, { maxAnisotropy: 3.9 })).toEqual(
      sample(pyramid, squeeze, 10, 10, { maxAnisotropy: 3 })
    );
    expect(sample(pyramid, squeeze, 10, 10, { maxAnisotropy: 1e9 })).toEqual(
      sample(pyramid, squeeze, 10, 10, { maxAnisotropy: CLONE_ANISOTROPY_LIMIT })
    );
  });

  it('rejects an ImageData whose buffer does not match its size, or whose size is not a positive integer', () => {
    const short = { data: new Uint8ClampedArray(10), width: 4, height: 4, colorSpace: 'srgb' } as ImageData;
    expect(() => new ClonePyramid(short)).toThrow(RangeError);
    const fractional = { data: new Uint8ClampedArray(16), width: 2.5, height: 2, colorSpace: 'srgb' } as ImageData;
    expect(() => new ClonePyramid(fractional)).toThrow(RangeError);
    const empty = { data: new Uint8ClampedArray(0), width: 0, height: 0, colorSpace: 'srgb' } as ImageData;
    expect(() => new ClonePyramid(empty)).toThrow(RangeError);
  });

  it('non-finite destination coordinates or a NaN map report false rather than garbage', () => {
    const pyramid = new ClonePyramid(noise);
    const out = [0, 0, 0, 0];
    expect(sampleCloneSource(pyramid, IDENTITY_HOMOGRAPHY, Number.NaN, 3, out)).toBe(false);
    expect(sampleCloneSource(pyramid, { ...IDENTITY_HOMOGRAPHY, c: Number.NaN }, 3, 3, out)).toBe(false);
    expect(sampleCloneSource(pyramid, IDENTITY_HOMOGRAPHY, 3, Number.POSITIVE_INFINITY, out)).toBe(false);
  });
});

describe('geometry: rotation, flip, deep minification and invariants', () => {
  // R = x and G = y are exact integers, so a symmetric filter returns (u - 0.5, v - 0.5) at source (u, v).
  const gradient = makeImage(256, 256, (x, y) => [x, y, 0, 255]);

  it.each([
    ['1:1 rotated 30 degrees', 1, 1],
    ['magnified 1.7x rotated', 0.6, 0.6],
    ['minified 3x rotated', 3, 3],
    ['anisotropic 6x2 rotated', 6, 2],
    ['anisotropic 12x1.5 rotated', 12, 1.5],
  ])('%s reproduces a linear gradient exactly', (_label, scaleX, scaleY) => {
    const pyramid = new ClonePyramid(gradient);
    const mapping = cloneMapping({
      anchorSrc: { x: 128, y: 128 },
      anchorDst: { x: 20.5, y: 20.5 },
      scaleX,
      scaleY,
      rotationRad: Math.PI / 6,
    });
    for (let y = 18; y <= 22; y++) {
      for (let x = 18; x <= 22; x++) {
        const centre = applyHomography(mapping, { x: x + 0.5, y: y + 0.5 })!;
        const got = sample(pyramid, mapping, x, y);
        expect(got[0], `(${x},${y}) R`).toBeCloseTo(centre.x - 0.5, 2);
        expect(got[1], `(${x},${y}) G`).toBeCloseTo(centre.y - 0.5, 2);
      }
    }
  });

  it('horizontal, vertical and double flips are exact texel mirrors', () => {
    const size = 12;
    const image = noiseImage(size, size, 99, false);
    const pyramid = new ClonePyramid(image);
    const centre = { x: size / 2, y: size / 2 };
    for (const [sx, sy] of [
      [-1, 1],
      [1, -1],
      [-1, -1],
    ] as const) {
      const mapping = cloneMapping({ anchorSrc: centre, anchorDst: centre, scaleX: sx, scaleY: sy });
      const out = resampleClone(pyramid, mapping, size, size);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const srcX = sx < 0 ? size - 1 - x : x;
          const srcY = sy < 0 ? size - 1 - y : y;
          for (let c = 0; c < 4; c++) {
            const expected = image.data[(srcY * size + srcX) * 4 + c]!;
            if (c < 3 && image.data[(srcY * size + srcX) * 4 + 3] === 0) continue;
            expect(
              Math.abs(out[(y * size + x) * 4 + c]! - expected),
              `flip ${sx},${sy} (${x},${y}) c${c}`
            ).toBeLessThanOrEqual(1);
          }
        }
      }
    }
  });

  it('deep minification (>16x) still averages instead of aliasing', () => {
    const image = noiseImage(1024, 1024, 5);
    const pyramid = new ClonePyramid(image);
    // Uniform noise has mean 127.5; a 40x or 100x footprint holds >=1600 samples so a proper filter
    // lands within a few levels of it, whereas a footprint wider than the coarsest mip would not.
    for (const scale of [40, 100]) {
      for (let k = 0; k < 6; k++) {
        const mapping = cloneMapping({
          anchorSrc: { x: 500 + k * 7.3, y: 480 + k * 3.1 },
          anchorDst: { x: 4.5, y: 4.5 },
          scaleX: scale,
          scaleY: scale,
        });
        const got = sample(pyramid, mapping, 4, 4);
        expect(Math.abs(got[0]! - 127.5), `scale ${scale} k=${k}`).toBeLessThan(4);
      }
    }
  });

  it('when the pyramid is too shallow for the footprint it adds taps instead of under-filtering', () => {
    const image = noiseImage(512, 512, 13);
    const spread = (maxLevel: number): number => {
      const pyramid = new ClonePyramid(image, maxLevel);
      const values: number[] = [];
      for (let k = 0; k < 40; k++) {
        const mapping = cloneMapping({
          anchorSrc: { x: 100 + k * 6.7, y: 200 + k * 3.3 },
          anchorDst: { x: 4.5, y: 4.5 },
          scaleX: 32,
          scaleY: 32,
        });
        values.push(sample(pyramid, mapping, 4, 4)[0]!);
      }
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
    };
    // Level 2 texels are 4 px wide against a 32 px footprint: one tap leaves a noisy estimate, the
    // 8 taps it adds average it down. A deep pyramid is the reference for how smooth it should get.
    expect(spread(2)).toBeLessThan(spread(0) / 3);
    expect(spread(2)).toBeLessThan(10);
  });

  it('property: a constant translucent image stays constant under random similarity and perspective maps', () => {
    const image = makeImage(48, 40, () => [200, 100, 50, 180]);
    const pyramid = new ClonePyramid(image);
    const random = seeded(2024);
    let inside = 0;
    for (let trial = 0; trial < 300; trial++) {
      const mapping: Homography = {
        a: 0.2 + random() * 6 * (random() < 0.5 ? 1 : -1),
        b: (random() - 0.5) * 3,
        c: 10 + random() * 30,
        d: (random() - 0.5) * 3,
        e: 0.2 + random() * 6,
        f: 10 + random() * 20,
        g: (random() - 0.5) * 0.004,
        h: (random() - 0.5) * 0.004,
        i: 1,
      };
      const got = sample(pyramid, mapping, Math.floor(random() * 6), Math.floor(random() * 6));
      if (got[3] === 0) continue;
      inside++;
      expect(got[0]).toBeCloseTo(200, 2);
      expect(got[1]).toBeCloseTo(100, 2);
      expect(got[2]).toBeCloseTo(50, 2);
      expect(got[3]).toBeCloseTo(180, 2);
    }
    expect(inside).toBeGreaterThan(60);
  });

  it('property: output never leaves the source channel range (no ringing, no negative weights)', () => {
    const random = seeded(7);
    const image = makeImage(64, 64, () => [
      50 + Math.floor(random() * 151),
      50 + Math.floor(random() * 151),
      50 + Math.floor(random() * 151),
      255,
    ]);
    const pyramid = new ClonePyramid(image);
    const trials = seeded(8);
    let inside = 0;
    for (let trial = 0; trial < 400; trial++) {
      const mapping = cloneMapping({
        anchorSrc: { x: 16 + trials() * 32, y: 16 + trials() * 32 },
        anchorDst: { x: 8, y: 8 },
        scaleX: (0.3 + trials() * 7) * (trials() < 0.5 ? 1 : -1),
        scaleY: 0.3 + trials() * 7,
        rotationRad: trials() * Math.PI * 2,
      });
      const got = sample(pyramid, mapping, Math.floor(trials() * 16), Math.floor(trials() * 16));
      if (got[3] === 0) continue;
      inside++;
      for (let c = 0; c < 3; c++) {
        expect(got[c]).toBeGreaterThanOrEqual(50 - 1e-3);
        expect(got[c]).toBeLessThanOrEqual(200 + 1e-3);
      }
    }
    expect(inside).toBeGreaterThan(150);
  });
});

describe('translucent edges (review PEMSG-559 D1)', () => {
  const strip = (texels: Rgba[]): ImageData => makeImage(texels.length, 1, (x) => texels[x]!);

  it('opaque black | opaque red 100 | transparent never exceeds the source maximum', () => {
    const pyramid = new ClonePyramid(
      strip([
        [0, 0, 0, 255],
        [100, 0, 0, 255],
        [0, 0, 0, 0],
      ])
    );
    // Destination centre 0.5 + 1.59 = 2.09: 0.59 of the way from the red texel centre (1.5) to the
    // transparent one (2.5).
    const got = sample(pyramid, translation(1.59, 0), 0, 0);
    expect(got[3]).toBeGreaterThan(0);
    expect(got[0]).toBeLessThanOrEqual(100 + 1e-6);
    expect(got[0]).toBeGreaterThanOrEqual(0);
  });

  it('opaque white | opaque grey 128 | transparent never darkens the grey edge', () => {
    const pyramid = new ClonePyramid(
      strip([
        [255, 255, 255, 255],
        [128, 128, 128, 255],
        [0, 0, 0, 0],
      ])
    );
    for (const t of [0.2, 0.4, 0.59, 0.8]) {
      const got = sample(pyramid, translation(1 + t, 0), 0, 0);
      if (got[3] === 0) continue;
      expect(got[0]).toBeGreaterThanOrEqual(128 - 1e-6);
      expect(got[0]).toBeLessThanOrEqual(255 + 1e-6);
    }
  });

  it('a fully transparent neighbourhood stays transparent and does not produce NaN', () => {
    const pyramid = new ClonePyramid(
      strip([
        [9, 9, 9, 0],
        [9, 9, 9, 0],
        [9, 9, 9, 0],
        [9, 9, 9, 0],
      ])
    );
    const got = sample(pyramid, translation(1.5, 0), 0, 0);
    expect(got.every((v) => Number.isFinite(v))).toBe(true);
    expect(got[3]).toBe(0);
  });

  it('property: with varying alpha the straight colour stays inside the source straight range', () => {
    const random = seeded(21);
    const image = makeImage(48, 48, () => [
      50 + Math.floor(random() * 151),
      50 + Math.floor(random() * 151),
      50 + Math.floor(random() * 151),
      random() < 0.3 ? 0 : Math.floor(random() * 256),
    ]);
    const pyramid = new ClonePyramid(image);
    const trials = seeded(22);
    let seen = 0;
    for (let trial = 0; trial < 600; trial++) {
      const mapping = translation(trials() * 40, trials() * 40);
      const got = sample(pyramid, mapping, 0, 0);
      if (got[3] === 0) continue;
      seen++;
      for (let c = 0; c < 3; c++) {
        expect(got[c]).toBeGreaterThanOrEqual(50 - 1e-3);
        expect(got[c]).toBeLessThanOrEqual(200 + 1e-3);
      }
    }
    expect(seen).toBeGreaterThan(300);
  });

  it('monotoneClamp: false still allows the raw Catmull-Rom (the clamp is what bounds the result)', () => {
    const pyramid = new ClonePyramid(
      strip([
        [0, 0, 0, 255],
        [100, 0, 0, 255],
        [0, 0, 0, 0],
      ])
    );
    const raw = sample(pyramid, translation(1.59, 0), 0, 0, { monotoneClamp: false });
    expect(raw[0]).toBeGreaterThan(100 + 1);
  });
});

describe('blendBand validation (review PEMSG-559 nit)', () => {
  it('a reversed band falls back to the default band instead of becoming a hard switch', () => {
    const image = makeImage(32, 32, (px, py) => [(px * 8) % 256, (py * 8) % 256, 90, 255]);
    const pyramid = new ClonePyramid(image);
    const mapping = cloneMapping({
      anchorSrc: { x: 16, y: 16 },
      anchorDst: { x: 8, y: 8 },
      scaleX: 1.1,
      scaleY: 1.1,
      rotationRad: 0.2,
    });
    const reversed = sample(pyramid, mapping, 8, 8, { blendBand: [2, 1] });
    const standard = sample(pyramid, mapping, 8, 8);
    expect(reversed).toEqual(standard);
  });
});
