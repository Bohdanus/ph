import { describe, expect, it } from 'vitest';

import { applyLiquifyDab } from '../liquify-brush';
import {
  analyzeFoldover,
  composeDisplacement,
  createLiquifyField,
  liquifyFieldFromFunction,
  pushStroke,
  sampleDisplacement,
  warpWithField,
  type RasterLike,
} from '../liquify-field';
import { denseFieldFromSparse, pixelCentreToLattice } from '../liquify-field-adapter';
import { FreezeMask, LIQUIFY_TILE_SIZE, SparseDisplacementField } from '../liquify-tiled-field';

type Pixel = [number, number, number, number];

function raster(size: number, pixel: (x: number, y: number) => Pixel): RasterLike {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(pixel(x, y), 4 * (y * size + x));
  return { data, width: size, height: size };
}

function checker(x: number, y: number): Pixel {
  const level = ((x + y) % 2) * 255;
  return [level, level, level, 255];
}

describe('PEWORK-1383 sampling against analytic images', () => {
  it.each([1, 4])('averages a checker squeezed 4 by %i over both sampling phases', (scaleY) => {
    const source = raster(64, checker);
    for (const phase of [0.5, 1.5]) {
      const squeeze = liquifyFieldFromFunction(64, 64, (x, y, d) => {
        d[0] = 3 * x + phase;
        d[1] = scaleY === 1 ? 0 : 3 * y + 0.5;
      });
      const plain = warpWithField(source, squeeze);
      const filtered = warpWithField(source, squeeze, { quality: 'clone' });
      // Exactly four source columns per footprint, so any phase covers equal black and
      // white area. Stay clear of finite-image borders and hit exact texel centres.
      for (let y = 3; y < 13; y++)
        for (let x = 3; x < 13; x++) {
          const offset = (64 * y + x) * 4;
          const sx = 4 * x + 2 + (phase - 0.5);
          const sy = scaleY === 1 ? y : 4 * y + 2;
          expect(Array.from(plain.subarray(offset, offset + 4))).toEqual(checker(sx, sy));
          expect(Array.from(filtered.subarray(offset, offset + 4))).toEqual([128, 128, 128, 255]);
        }
    }
  });

  it('keeps unsqueezed horizontal detail while suppressing vertical stripes', () => {
    const source = raster(64, (x, y) => [255 * (x % 2), 255 * (y % 2), 64, 255]);
    const field = liquifyFieldFromFunction(64, 64, (x, _y, out) => {
      out[0] = 3 * x + 0.5;
    });
    const bytes = warpWithField(source, field, { quality: 'clone' });
    for (let y = 3; y < 13; y++) {
      const offset = 4 * (64 * y + 5);
      expect(Array.from(bytes.subarray(offset, offset + 4))).toEqual([128, 255 * (y % 2), 64, 255]);
    }
  });

  it.each(['bilinear', 'clone'] as const)(
    'composes half-pixel translations before sampling a transparent impulse (%s)',
    (quality) => {
      const source = raster(9, (x, y) => (x === 4 && y === 4 ? [0, 255, 0, 255] : [255, 0, 0, 0]));
      const half = liquifyFieldFromFunction(9, 9, (_x, _y, out) => {
        out[0] = -0.5;
      });
      const once = warpWithField(source, composeDisplacement(half, half), { quality });
      const first = warpWithField(source, half, { quality });
      const twice = warpWithField({ ...source, data: first }, half, { quality });
      const whole = liquifyFieldFromFunction(9, 9, (_x, _y, out) => {
        out[0] = -1;
      });
      expect(once).toEqual(warpWithField(source, whole, { quality }));
      const peak = quality === 'clone' ? 143 : 128;
      const side = quality === 'clone' ? 72 : 64;
      for (const [bytes, alphas] of [
        [once, [0, 255, 0]],
        [first, [peak, peak, 0]],
        [twice, [side, peak, side]],
      ] as const) {
        for (let y = 0; y < 9; y++)
          for (let x = 0; x < 9; x++) {
            const alpha = y === 4 ? (alphas[x - 4] ?? 0) : 0;
            const offset = (y * 9 + x) * 4;
            expect(bytes[offset + 3]).toBe(alpha);
            if (alpha) expect(Array.from(bytes.subarray(offset, offset + 3))).toEqual([0, 255, 0]);
          }
      }
    }
  );
});

describe('PEWORK-1383 local geometry', () => {
  it.each([
    { segments: 1, below: 26, minimum: 0.062177, maximum: 8.426398 },
    { segments: 30, below: 6, minimum: 0.078664, maximum: 8.317025 },
  ])('measures a 30 px push delivered in $segments segments', ({ segments, below, minimum, maximum }) => {
    const field = createLiquifyField(96, 96);
    const point = (i: number) => ({ x: 30.5 + (30 * i) / segments, y: 40.5 });
    for (let i = 0; i < segments; i++) {
      pushStroke(field, point(i), point(i + 1), { radius: 14 });
      expect(field.data.every(Number.isFinite)).toBe(true);
    }
    const report = analyzeFoldover(field);
    expect(report).toMatchObject({ cellCount: 9025, nonFiniteCells: 0, foldedCount: below });
    expect(report.minDeterminant).toBeCloseTo(minimum, 5);
    expect(report.maxSingularValue).toBeCloseTo(maximum, 5);
    expect(analyzeFoldover(field, { minDeterminant: 0 }).foldedCount).toBe(0);
  });

  it('distinguishes unit-area shear from a reflection', () => {
    // For [1 2; 0 1] the larger singular value is 1+sqrt(2). A reflected
    // image has both singular values equal to one, but reverses orientation.
    const shear = liquifyFieldFromFunction(8, 8, (_x, y, d) => {
      d[0] = 2 * y;
    });
    const reflection = liquifyFieldFromFunction(8, 8, (x, _y, d) => {
      d[0] = 8 - 2 * x;
    });
    const report = analyzeFoldover(shear);
    expect(report).toMatchObject({ minDeterminant: 1, foldedCount: 0, nonFiniteCells: 0 });
    expect(report.maxSingularValue).toBeCloseTo(1 + Math.SQRT2, 10);
    expect(analyzeFoldover(reflection)).toMatchObject({
      minDeterminant: -1,
      maxSingularValue: 1,
      foldedCount: 49,
      nonFiniteCells: 0,
    });
  });
});

describe('sparse brush through the dense renderer', () => {
  it('blends with zero on two axes at the sparse corner while dense sampling clamps', () => {
    const sparse = new SparseDisplacementField();
    sparse.set(0, 0, 4, -8);
    const dense = denseFieldFromSparse(sparse, 4, 4);
    const out = [0, 0];
    for (const [position, weight] of [
      [0.5, 1],
      [0.25, 0.75],
      [0, 0.5],
      [-0.25, 0.25],
    ]) {
      const site = pixelCentreToLattice(position);
      sparse.sampleBilinear(site, site, out);
      expect(out).toEqual([4 * weight ** 2, -8 * weight ** 2]);
      expect(sampleDisplacement(dense, position, position, out)).toBe(position >= 0);
      expect(out).toEqual(position >= 0 ? [4, -8] : [0, 0]);
    }
  });

  it('keeps the same freeze boundary, cumulative field and pixels across a four-tile junction', () => {
    function run(origin: number) {
      const field = new SparseDisplacementField();
      const freeze = new FreezeMask();
      const center = { x: origin, y: origin };
      const size = origin + 32;
      const bounds = { width: size, height: size };
      for (let y = origin - 16; y <= origin + 16; y++) {
        freeze.adjust(origin, y, 128 / 255);
        freeze.adjust(origin + 1, y, 1);
      }
      const result = applyLiquifyDab(
        field,
        { mode: 'push', center, previousCenter: { x: origin - 1, y: origin }, radius: 12, strength: 0.5 },
        { freeze, bounds }
      );
      expect(result.damping).toBe(1);
      expect(field.readWindow(origin, origin, 1, 1)[0]).toBeCloseTo(-0.5 * (127 / 255), 6);
      const twirl = applyLiquifyDab(field, { mode: 'twirl_cw', center, radius: 12, radians: 0.25 }, { freeze, bounds });
      expect(twirl.pixelsWritten).toBeGreaterThan(0);
      const dense = denseFieldFromSparse(field, size, size);
      expect(dense.data.some((value, i) => i % 2 === 1 && value !== 0)).toBe(true);
      // Twirl fixes its centre. It must preserve the displacement already stored there.
      const centreIndex = (origin * size + origin) * 2;
      expect(dense.data[centreIndex]).toBeCloseTo(-0.5 * (127 / 255), 6);
      expect(dense.data[centreIndex + 1]).toBe(0);
      expect(dense.data.every(Number.isFinite)).toBe(true);
      expect(field.tileCount).toBe(origin === LIQUIFY_TILE_SIZE ? 4 : 1);
      const source = raster(size, checker);
      const image = warpWithField(source, dense);
      const full = warpWithField(source, dense, { fullScan: true });
      expect(image.every((v, i) => v === full[i])).toBe(true);
      const pixels: number[] = [];
      for (let y = origin - 16; y <= origin + 16; y++) {
        const start = (y * size + origin - 16) * 4;
        pixels.push(...image.subarray(start, start + 33 * 4));
        const locked = (y * size + origin + 1) * 2;
        expect(Array.from(dense.data.subarray(locked, locked + 2))).toEqual([0, 0]);
      }
      expect(image.some((v, i) => v !== source.data[i])).toBe(true);
      const offsets = field.readWindow(origin - 16, origin - 16, 33, 33);
      // Reconstruct without the mask, so even the partially frozen strip can drain.
      for (let i = 0; i < 32 && field.tileCount; i++) {
        applyLiquifyDab(field, { mode: 'reconstruct', center, radius: 25, rate: 1 }, { bounds });
      }
      expect(field.tileCount).toBe(0);
      const restored = denseFieldFromSparse(field, size, size);
      expect(restored.dirty).toBeNull();
      expect(warpWithField(source, restored).every((v, i) => v === source.data[i])).toBe(true);
      return { offsets, pixels };
    }
    expect(run(LIQUIFY_TILE_SIZE)).toEqual(run(32));
  });
});
