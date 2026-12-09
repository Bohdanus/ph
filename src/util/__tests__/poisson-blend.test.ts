import { describe, expect, it } from 'vitest';
import { correctionAt, solvePoissonCorrection } from '../poisson-blend.ts';

const raster = (width: number, height: number, fill: (x: number, y: number) => [number, number, number]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = fill(x, y);
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  return data;
};

const disc = (cx: number, cy: number, radius: number) => (x: number, y: number) => Math.hypot(x - cx, y - cy) <= radius;

const solveDisc = (
  size: number,
  radius: number,
  destination: Uint8ClampedArray,
  guidance: (x: number, y: number, out: number[]) => void
) => {
  const c = Math.floor(size / 2);
  return {
    c,
    result: solvePoissonCorrection({
      width: size,
      height: size,
      span: { left: c - radius, top: c - radius, right: c + radius, bottom: c + radius },
      isInside: disc(c, c, radius),
      destination,
      guidance,
    }),
  };
};

describe('solvePoissonCorrection', () => {
  it.each([
    [127, 60],
    [250, 120],
  ])(
    'fills a %i px raster disc of radius %i with the flat border difference (no under-convergence)',
    (size, radius) => {
      // Destination 100, guidance 0 everywhere: the correction must be 100 across the whole interior,
      // not just near the rim.
      const destination = raster(size, size, () => [100, 100, 100]);
      const { c, result } = solveDisc(size, radius, destination, (_x, _y, out) => {
        out[0] = out[1] = out[2] = 0;
      });
      expect(result?.converged).toBe(true);
      let worst = 0;
      for (let y = c - radius; y <= c + radius; y += 1)
        for (let x = c - radius; x <= c + radius; x += 1) {
          if (!disc(c, c, radius)(x, y)) continue;
          for (let ch = 0; ch < 3; ch += 1) worst = Math.max(worst, Math.abs(correctionAt(result!, x, y, ch) - 100));
        }
      expect(worst).toBeLessThan(0.05);
    }
  );

  it('reproduces a linear border field exactly because linear fields are harmonic', () => {
    const size = 61;
    const destination = raster(size, size, (x, y) => [20 + 2 * x, 40 + y, 200 - x - y]);
    const { c, result } = solveDisc(size, 20, destination, (_x, _y, out) => {
      out[0] = out[1] = out[2] = 0;
    });
    for (const [x, y] of [
      [c, c],
      [c - 10, c + 4],
      [c + 15, c - 3],
    ]) {
      expect(correctionAt(result!, x, y, 0)).toBeCloseTo(20 + 2 * x, 1);
      expect(correctionAt(result!, x, y, 1)).toBeCloseTo(40 + y, 1);
      expect(correctionAt(result!, x, y, 2)).toBeCloseTo(200 - x - y, 1);
    }
  });

  it('uses the sign destination - guidance: a bright guidance over a dark border is pulled down', () => {
    const size = 41;
    const destination = raster(size, size, () => [50, 50, 50]);
    const { c, result } = solveDisc(size, 12, destination, (_x, _y, out) => {
      out[0] = out[1] = out[2] = 200;
    });
    expect(correctionAt(result!, c, c, 0)).toBeCloseTo(-150, 0);
  });

  it('is zero when guidance already equals the destination on the border', () => {
    const size = 31;
    const destination = raster(size, size, (x) => [x * 3, 90, 10]);
    const { c, result } = solveDisc(size, 9, destination, (x, _y, out) => {
      out[0] = x * 3;
      out[1] = 90;
      out[2] = 10;
    });
    expect(Math.abs(correctionAt(result!, c, c, 0))).toBeLessThan(0.05);
    expect(Math.abs(correctionAt(result!, c + 3, c, 1))).toBeLessThan(0.05);
  });

  it('returns null for an empty region and a zero correction when the region has no border', () => {
    const destination = raster(8, 8, () => [10, 10, 10]);
    const noop = (_x: number, _y: number, out: number[]) => void (out[0] = out[1] = out[2] = 0);
    expect(
      solvePoissonCorrection({
        width: 8,
        height: 8,
        span: { left: 2, top: 2, right: 4, bottom: 4 },
        isInside: () => false,
        destination,
        guidance: noop,
      })
    ).toBeNull();
    const whole = solvePoissonCorrection({
      width: 8,
      height: 8,
      span: { left: 0, top: 0, right: 7, bottom: 7 },
      isInside: () => true,
      destination,
      guidance: noop,
    });
    expect(correctionAt(whole!, 3, 3, 0)).toBe(0);
  });

  it('stops on its work budget with a finite, warm-started result instead of running unbounded', () => {
    const size = 61;
    const destination = raster(size, size, (x, y) => [20 + 2 * x, 40 + y, 200 - x - y]);
    const c = 30;
    const solve = (workBudget?: number) =>
      solvePoissonCorrection({
        width: size,
        height: size,
        span: { left: c - 20, top: c - 20, right: c + 20, bottom: c + 20 },
        isInside: disc(c, c, 20),
        destination,
        guidance: (_x, _y, out) => void (out[0] = out[1] = out[2] = 0),
        workBudget,
      })!;
    const limited = solve(1);
    expect(limited.converged).toBe(false);
    for (const value of limited.data) expect(Number.isFinite(value)).toBe(true);
    // Warm start: even with one iteration the centre is near the mean border value (20 + 2c = 80).
    expect(Math.abs(correctionAt(limited, c, c, 0) - 80)).toBeLessThan(20);
    // The same problem with the default budget converges to the exact harmonic (linear) field.
    const full = solve();
    expect(full.converged).toBe(true);
    expect(correctionAt(full, c, c, 0)).toBeCloseTo(80, 1);
  });

  it('reports zero outside the solved box', () => {
    const destination = raster(40, 40, () => [10, 10, 10]);
    const { result } = solveDisc(40, 6, destination, (_x, _y, out) => void (out[0] = out[1] = out[2] = 0));
    expect(correctionAt(result!, 0, 0, 0)).toBe(0);
  });
});
