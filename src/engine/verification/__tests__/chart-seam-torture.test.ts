import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  CORNER_WINDOW,
  HALO,
  measureSeam,
  measureSeamOutput,
  monolithicOperation,
  NAMED_CORNERS,
  SEAM_BOUNDARIES,
  SEAM_CANVAS_HEIGHT,
  SEAM_CANVAS_WIDTH,
  SEAM_GATE,
  SEAM_KERNEL_ORDER,
  SEAM_SELECTION,
  seamSource,
  tiledOperation,
  TILE_SIZE,
  type SeamVariant,
} from '../chart-seam-torture.ts';

const sha256 = (view: ArrayBufferView) =>
  createHash('sha256')
    .update(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    .digest('hex');

const W = SEAM_CANVAS_WIDTH;
const isPrime = (n: number) => {
  for (let d = 2; d * d <= n; d++) if (n % d === 0) return false;
  return n > 1;
};

/**
 * Expected values come from an independent Python implementation of the same description: the source
 * digest, and the monolithic result at eleven pixels (inside and outside the selection, on tile
 * boundaries and at the selection's corners).
 */
describe('seam torture: the geometry the card asks for', () => {
  it('is a 773 x 519 selection at prime offsets, on a canvas of 1024 x 768 (4 x 3 tiles of 256)', () => {
    expect(SEAM_SELECTION).toEqual({ x: 61, y: 53, width: 773, height: 519 });
    expect([TILE_SIZE, SEAM_CANVAS_WIDTH, SEAM_CANVAS_HEIGHT]).toEqual([256, 1024, 768]);
    expect(isPrime(SEAM_SELECTION.x)).toBe(true);
    expect(isPrime(SEAM_SELECTION.y)).toBe(true);
    expect(isPrime(SEAM_SELECTION.width)).toBe(true);
    expect(SEAM_SELECTION.x + SEAM_SELECTION.width).toBeLessThanOrEqual(SEAM_CANVAS_WIDTH);
    expect(SEAM_SELECTION.y + SEAM_SELECTION.height).toBeLessThanOrEqual(SEAM_CANVAS_HEIGHT);
  });

  it('puts no selection edge on a tile boundary', () => {
    const edges = [
      SEAM_SELECTION.x,
      SEAM_SELECTION.x + SEAM_SELECTION.width,
      SEAM_SELECTION.y,
      SEAM_SELECTION.y + SEAM_SELECTION.height,
    ];
    for (const edge of edges) expect(edge % TILE_SIZE).not.toBe(0);
  });

  it('contains the boundaries x = 256, 512, 768 and y = 256, 512, each with a full kernel radius to spare', () => {
    expect(SEAM_BOUNDARIES).toEqual({ x: [256, 512, 768], y: [256, 512] });
    for (const x of SEAM_BOUNDARIES.x) {
      expect(x - HALO).toBeGreaterThan(SEAM_SELECTION.x);
      expect(x + HALO).toBeLessThan(SEAM_SELECTION.x + SEAM_SELECTION.width);
    }
    for (const y of SEAM_BOUNDARIES.y) {
      expect(y - HALO).toBeGreaterThan(SEAM_SELECTION.y);
      expect(y + HALO).toBeLessThan(SEAM_SELECTION.y + SEAM_SELECTION.height);
    }
  });

  it('names the four corners x, y in {256, 512}, and the kernel is order 16 (radius 8, sigma 2)', () => {
    expect(NAMED_CORNERS).toEqual([
      [256, 256],
      [512, 256],
      [256, 512],
      [512, 512],
    ]);
    expect(SEAM_KERNEL_ORDER).toBe(16);
    expect(HALO).toBe(8);
    expect(CORNER_WINDOW).toBe(16);
    expect(SEAM_GATE).toBe(5e-4);
  });
});

describe('seam torture: the source', () => {
  const source = seamSource();

  it('has the exact bytes of the independent implementation', () => {
    expect(source).toHaveLength(W * SEAM_CANVAS_HEIGHT);
    expect(sha256(source)).toBe('d722c976744b2887be0ad2bc4cc9bdfa2942e5e650057c6a11cafac9a3c20a01');
    expect(sha256(seamSource())).toBe(sha256(source));
  });

  it('holds the independent values at five pixels', () => {
    const at = (x: number, y: number) => source[y * W + x]!;
    expect(at(0, 0)).toBe(Math.fround(0.029221326112747192));
    expect(at(255, 255)).toBe(Math.fround(0.11520490050315857));
    expect(at(256, 256)).toBe(Math.fround(0.12421038746833801));
    expect(at(511, 300)).toBe(Math.fround(0.1629578024148941));
    expect(at(773, 519)).toBe(Math.fround(0.772796094417572));
  });

  it('puts 0.75 on every odd tile, so each tile boundary is a step of at least 0.5', () => {
    for (let ty = 0; ty < 3; ty++) {
      for (let tx = 0; tx < 4; tx++) {
        const odd = (tx + ty) % 2 === 1;
        let low = Infinity;
        let high = -Infinity;
        for (let y = ty * 256; y < ty * 256 + 256; y += 7) {
          for (let x = tx * 256; x < tx * 256 + 256; x += 7) {
            const v = source[y * W + x]!;
            low = Math.min(low, v);
            high = Math.max(high, v);
          }
        }
        if (odd) {
          expect(low).toBeGreaterThanOrEqual(0.75);
          expect(high).toBeLessThan(1);
        } else {
          expect(low).toBeGreaterThanOrEqual(0);
          expect(high).toBeLessThan(0.25);
        }
      }
    }
  });
});

describe('seam torture: the monolithic reference', () => {
  const source = seamSource();
  const reference = monolithicOperation(source);

  it('has the independent values at eleven pixels, in and out of the selection', () => {
    const at = (x: number, y: number) => reference[y * W + x]!;
    const expected: [number, number, number][] = [
      [255, 255, 0.48952385783195496],
      [256, 256, 0.4849502444267273],
      [255, 256, 0.5216114521026611],
      [256, 255, 0.5116096138954163],
      [511, 300, 0.42263373732566833],
      [512, 512, 0.45885348320007324],
      [60, 60, 0.09576934576034546], // x = 60 is left of the selection: the source, unblurred
      [61, 53, 0.11602294445037842], // the selection's first pixel: blurred
      [833, 571, 0.882876992225647], // its last
      [834, 571, 0.8475937247276306], // one right of it: the source
      [300, 500, 0.11757887154817581],
    ];
    for (const [x, y, value] of expected) expect(at(x, y), `(${x}, ${y})`).toBe(Math.fround(value));
  });

  it('keeps every pixel outside the selection equal to the source, and changes nearly all inside it', () => {
    let changedInside = 0;
    let inside = 0;
    for (let y = 0; y < SEAM_CANVAS_HEIGHT; y += 3) {
      for (let x = 0; x < W; x += 3) {
        const within = x >= 61 && x < 61 + 773 && y >= 53 && y < 53 + 519;
        if (!within) {
          expect(reference[y * W + x]).toBe(source[y * W + x]);
        } else {
          inside += 1;
          if (reference[y * W + x] !== source[y * W + x]) changedInside += 1;
        }
      }
    }
    expect(inside).toBeGreaterThan(40_000);
    expect(changedInside / inside).toBeGreaterThan(0.99);
  });

  it('has the pinned digest', () => {
    expect(sha256(reference)).toBe('490adc03caea2098a2ec757f3e739bc9c9db31f98802853872ba697da939e908');
  });
});

/** Max |a - b| outside the square windows of half-width 16 around all six interior tile corners. */
function maxDeltaOutsideCornerWindows(a: Float32Array, b: Float32Array): number {
  const corners = [256, 512].flatMap((cy) => [256, 512, 768].map((cx) => [cx, cy] as const));
  let worst = 0;
  for (let y = 0; y < SEAM_CANVAS_HEIGHT; y++) {
    for (let x = 0; x < W; x++) {
      if (corners.some(([cx, cy]) => Math.abs(x - cx) < CORNER_WINDOW && Math.abs(y - cy) < CORNER_WINDOW)) continue;
      worst = Math.max(worst, Math.abs(a[y * W + x]! - b[y * W + x]!));
    }
  }
  return worst;
}

describe('seam torture: a correct tiling leaves no seam', () => {
  const source = seamSource();
  const reference = monolithicOperation(source);

  it('has max boundary discontinuity below the card gate 5e-4 on the CPU reference, and in fact exactly 0', () => {
    const report = measureSeam({ kind: 'correct' }, source, reference);
    expect(report.discontinuity).toBeLessThan(SEAM_GATE);
    expect(report.discontinuity).toBe(0);
    expect(report.maxDelta).toBe(0);
    expect(report.cornerDelta).toBe(0);
  });

  it('is bit-identical to the monolithic result, pixel for pixel', () => {
    const tiled = tiledOperation(source, { kind: 'correct' });
    expect(sha256(tiled)).toBe(sha256(reference));
  });

  it('is deterministic: measuring twice gives the same report', () => {
    const first = measureSeam({ kind: 'correct' }, source, reference);
    const second = measureSeam({ kind: 'correct' });
    expect(second).toEqual(first);
  });
});

describe('seam torture: negative controls, the seams the gate must catch', () => {
  const source = seamSource();
  const reference = monolithicOperation(source);
  const reports = new Map<string, ReturnType<typeof measureSeam>>();
  const measure = (variant: SeamVariant) => {
    const key = JSON.stringify(variant);
    if (!reports.has(key)) reports.set(key, measureSeam(variant, source, reference));
    return reports.get(key)!;
  };
  beforeAll(() => {
    measure({ kind: 'independent' });
    measure({ kind: 'no-corner-halo' });
  });

  it('tiles blurred independently (no halo) leave a seam of 0.78, over 1500 times the gate', () => {
    const report = measure({ kind: 'independent' });
    expect(report.discontinuity).toBeGreaterThan(SEAM_GATE);
    expect(report.discontinuity).toBeCloseTo(0.7797074764966965, 9);
    expect(report.maxDelta).toBeCloseTo(0.39284883439540863, 9);
    expect(report.cornerDelta).toBeGreaterThan(0.3);
  });

  it('a halo of zero pixels is the same bug and measures the same', () => {
    expect(measure({ kind: 'short-halo', halo: 0 }).discontinuity).toBe(measure({ kind: 'independent' }).discontinuity);
  });

  it('a halo of half the radius (4) is caught: 2.1e-3, four times the gate', () => {
    const report = measure({ kind: 'short-halo', halo: 4 });
    expect(report.discontinuity).toBeGreaterThan(SEAM_GATE);
    expect(report.discontinuity).toBeCloseTo(0.0021417737007141113, 9);
  });

  it('a missing corner halo is caught at the corners: 0.0376 overall, 0.019 in the named corner windows', () => {
    const report = measure({ kind: 'no-corner-halo' });
    expect(report.discontinuity).toBeGreaterThan(SEAM_GATE);
    expect(report.discontinuity).toBeCloseTo(0.03755176067352295, 9);
    expect(report.cornerDelta).toBeGreaterThan(SEAM_GATE);
    expect(report.cornerDelta).toBeCloseTo(0.019214987754821777, 9);
  });

  it('the missing corner halo errs ONLY within 16 px of a tile corner: the rest of the canvas is exact', () => {
    const tiled = tiledOperation(source, { kind: 'no-corner-halo' });
    expect(maxDeltaOutsideCornerWindows(tiled, reference)).toBe(0);
  });

  it('the metric lets the limit of its sensitivity be seen: a halo 3 px short stays under the gate', () => {
    // Measured limits: halo 7, 6, 5 give 3.0e-6, 4.3e-5 and 3.7e-4. They replicate a pixel from the
    // SAME side of the checker step, so only the noise differs. The gate does not claim to see them.
    const seven = measure({ kind: 'short-halo', halo: 7 }).discontinuity;
    const six = measure({ kind: 'short-halo', halo: 6 }).discontinuity;
    const five = measure({ kind: 'short-halo', halo: 5 }).discontinuity;
    expect(seven).toBeCloseTo(3.039836883544922e-6, 12);
    expect(six).toBeCloseTo(4.336237907409668e-5, 12);
    expect(five).toBeCloseTo(3.6895275115966797e-4, 12);
    expect(seven).toBeLessThan(six);
    expect(six).toBeLessThan(five);
    expect(five).toBeLessThan(SEAM_GATE);
    expect(measure({ kind: 'short-halo', halo: 4 }).discontinuity).toBeGreaterThan(SEAM_GATE);
  });

  it('every defective variant is also visible to the plain max-delta metric', () => {
    for (const variant of [
      { kind: 'independent' },
      { kind: 'short-halo', halo: 4 },
      { kind: 'no-corner-halo' },
    ] as const) {
      expect(measure(variant).maxDelta).toBeGreaterThan(SEAM_GATE);
    }
  });
});

describe('seam torture: measuring a result that did not come from the CPU tiling (the GPU run does)', () => {
  const source = seamSource();
  const reference = monolithicOperation(source);

  it('names the result by the label it is given and finds no seam in the reference itself', () => {
    expect(measureSeamOutput('gpu, halo 8', Float32Array.from(reference), reference)).toEqual({
      variant: 'gpu, halo 8',
      discontinuity: 0,
      maxDelta: 0,
      cornerDelta: 0,
    });
  });

  it('is what measureSeam reports: the same numbers for the same tiled array', () => {
    const tiled = tiledOperation(source, { kind: 'short-halo', halo: 4 });
    expect(measureSeamOutput('short-halo', tiled, reference)).toEqual(
      measureSeam({ kind: 'short-halo', halo: 4 }, source, reference)
    );
  });

  it('reads a step added at one tile boundary inside the selection as exactly that step', () => {
    const tiled = Float32Array.from(reference);
    // Pixel (256, 100) lies on the boundary x = 256, inside the selection, far from every corner window.
    tiled[100 * W + 256] += 0.0625;
    const report = measureSeamOutput('step', tiled, reference);
    expect(report.discontinuity).toBeCloseTo(0.0625, 6);
    expect(report.maxDelta).toBeCloseTo(0.0625, 6);
    expect(report.cornerDelta).toBe(0);
  });

  it('does not score an error outside the selection as a seam, though the max delta sees it', () => {
    const tiled = Float32Array.from(reference);
    tiled[20 * W + 256] += 0.0625; // row 20 is above the selection (which starts at row 53)
    const report = measureSeamOutput('outside', tiled, reference);
    expect(report.discontinuity).toBe(0);
    expect(report.maxDelta).toBeCloseTo(0.0625, 6);
  });

  it('sees an error in a corner window in the corner delta', () => {
    const tiled = Float32Array.from(reference);
    tiled[258 * W + 258] += 0.125; // two pixels inside the corner (256, 256)
    const report = measureSeamOutput('corner', tiled, reference);
    expect(report.cornerDelta).toBeCloseTo(0.125, 6);
  });

  it('is NaN in every field for an image that is not the canvas', () => {
    const report = measureSeamOutput('short', new Float32Array(10), reference);
    expect(report.variant).toBe('short');
    expect(report.discontinuity).toBeNaN();
    expect(report.maxDelta).toBeNaN();
    expect(report.cornerDelta).toBeNaN();
  });

  it('is NaN when the result holds a NaN at a place it examines', () => {
    const tiled = Float32Array.from(reference);
    tiled[100 * W + 256] = Number.NaN;
    expect(measureSeamOutput('nan', tiled, reference).discontinuity).toBeNaN();
    expect(measureSeamOutput('nan', tiled, reference).maxDelta).toBeNaN();
  });
});
