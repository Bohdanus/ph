import { describe, expect, it } from 'vitest';

import { decontaminateForeground, decontaminationTileGrid, type DecontaminationInput } from '../color-decontaminate.ts';

/**
 * Complements color-decontaminate.test.ts, which only uses 1-D flat-colour strips. These tests pin the 2-D
 * pull step (both kernel axes and the row/column neighbours), both one-sided branches with an alpha that is
 * not 0.5, the `valid` mask, and exact tile parity.
 */

type Rgb = readonly [number, number, number];

const YELLOW: Rgb = [0.8, 0.7, 0.2];
const CYAN: Rgb = [0, 0.8, 1];

/** Deterministic PRNG (mulberry32) so every scene is reproducible. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

/** Mean absolute channel error of `colour` against `truth` over the given pixels. */
function meanError(colour: Float32Array, truth: Float32Array, pixels: number[]): number {
  let sum = 0;
  for (const i of pixels) {
    for (let c = 0; c < 3; c++) sum += Math.abs(colour[i * 3 + c] - truth[i * 3 + c]);
  }
  return sum / (pixels.length * 3);
}

function rimPixels(alpha: Float32Array): number[] {
  const rim: number[] = [];
  for (let i = 0; i < alpha.length; i++) if (alpha[i] > 0.005 && alpha[i] < 0.995) rim.push(i);
  return rim;
}

describe('2-D pull step', () => {
  /** Curved edge, smooth gradients plus noise in both layers, 28 px wide rim. Known true foreground. */
  function curvedEdgeScene(seed: number) {
    const width = 96;
    const height = 64;
    const random = rng(seed);
    const rgb = new Float32Array(width * height * 3);
    const alpha = new Float32Array(width * height);
    const truth = new Float32Array(width * height * 3);
    for (let y = 0; y < height; y++) {
      const edge = 48 + 14 * Math.sin(y / 9);
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const a = Math.min(1, Math.max(0, 0.5 - ((x - edge) / 14) * 0.5));
        alpha[i] = a;
        for (let c = 0; c < 3; c++) {
          const f = [0.7, 0.55, 0.2][c] + 0.002 * x + 0.003 * y + 0.03 * (random() - 0.5);
          const b = [0.1, 0.5, 0.85][c] - 0.002 * x + 0.002 * y + 0.03 * (random() - 0.5);
          truth[i * 3 + c] = f;
          rgb[i * 3 + c] = a * f + (1 - a) * b;
        }
      }
    }
    return { input: { width, height, rgb, alpha } as DecontaminationInput, truth };
  }

  it.each([1, 2, 3])('recovers the true foreground along a curved, textured edge (seed %i)', (seed) => {
    const { input, truth } = curvedEdgeScene(seed);
    const rim = rimPixels(input.alpha);
    const naive = meanError(input.rgb, truth, rim);
    const result = meanError(decontaminateForeground(input), truth, rim);
    // Measured about 0.02 against a naive error of about 0.24. A wrong kernel axis, tap order or row
    // neighbour in the pull step pushes this above 0.1.
    expect(naive).toBeGreaterThan(0.15);
    expect(result).toBeLessThan(0.05);
    expect(result).toBeLessThan(naive / 5);
  });
});

describe('pull step oracle', () => {
  const SIZE = 6;
  const CELLS = SIZE / 2;
  const SEED_OFFSETS = [
    [0, 0],
    [1, 1],
    [1, 0],
  ] as const;

  const cellColour = (cx: number, cy: number): Rgb => [
    0.1 + 0.3 * cx + 0.05 * cy,
    0.9 - 0.2 * cy + 0.04 * cx,
    0.15 + 0.1 * cx * cy + 0.2 * cy,
  ];

  it.each([
    ['equal cell confidence', () => 1],
    ['unequal cell confidence', (cx: number, cy: number) => 1 + ((cx + 2 * cy) % 3)],
  ])(
    'fills rim pixels with the confidence-weighted bilinear blend of the nearest coarse cells: %s',
    (_name, seedCount) => {
      // 6 x 6 pixels = 3 x 3 coarse cells of 2 x 2. Each cell holds n foreground seeds (a = 1) of one distinct
      // colour and 4 - n rim pixels (a = 0.5). With no background seed each rim pixel takes the foreground
      // prior as is, which is exactly the upsampled value. A coarse cell's confidence is n / 4 (the mean of
      // its four pixel weights) and its colour is the seeds' colour. Blend weights: bilinear x confidence, with
      // u = (x + 0.5) / 2 - 0.5 and v = (y + 0.5) / 2 - 0.5, neighbours clamped at the border.
      const rgb = new Float32Array(SIZE * SIZE * 3);
      const alpha = new Float32Array(SIZE * SIZE).fill(0.5);
      const confidence = (cx: number, cy: number) => seedCount(cx, cy) / 4;
      for (let cy = 0; cy < CELLS; cy++) {
        for (let cx = 0; cx < CELLS; cx++) {
          for (const [dx, dy] of SEED_OFFSETS.slice(0, seedCount(cx, cy))) {
            const i = (2 * cy + dy) * SIZE + 2 * cx + dx;
            alpha[i] = 1;
            rgb.set(cellColour(cx, cy), i * 3);
          }
        }
      }
      const output = decontaminateForeground({ width: SIZE, height: SIZE, rgb, alpha }, { levels: 1 });
      const clampCell = (value: number) => Math.min(Math.max(value, 0), CELLS - 1);
      for (let y = 0; y < SIZE; y++) {
        for (let x = 0; x < SIZE; x++) {
          const i = y * SIZE + x;
          if (alpha[i] === 1) continue;
          const u = (x + 0.5) / 2 - 0.5;
          const v = (y + 0.5) / 2 - 0.5;
          const x0 = Math.floor(u);
          const y0 = Math.floor(v);
          const fx = u - x0;
          const fy = v - y0;
          const taps = [
            { cx: clampCell(x0), cy: clampCell(y0), k: (1 - fx) * (1 - fy) },
            { cx: clampCell(x0 + 1), cy: clampCell(y0), k: fx * (1 - fy) },
            { cx: clampCell(x0), cy: clampCell(y0 + 1), k: (1 - fx) * fy },
            { cx: clampCell(x0 + 1), cy: clampCell(y0 + 1), k: fx * fy },
          ].map((tap) => ({ ...tap, k: tap.k * confidence(tap.cx, tap.cy) }));
          const total = taps.reduce((sum, tap) => sum + tap.k, 0);
          for (let c = 0; c < 3; c++) {
            const expected = taps.reduce((sum, tap) => sum + tap.k * cellColour(tap.cx, tap.cy)[c], 0) / total;
            expect(output[i * 3 + c]).toBeCloseTo(expected, 5);
          }
        }
      }
    }
  );
});

describe('one-sided branches', () => {
  const ALPHA = 0.35;
  const WIDTH = 33;
  const HEIGHT = 5;

  function mixed(foreground: Rgb, background: Rgb, a: number): Rgb {
    return [0, 1, 2].map((c) => a * foreground[c] + (1 - a) * background[c]) as unknown as Rgb;
  }

  it('with only background known, solves F = (I - (1 - a) B) / a exactly', () => {
    // A 3 x 1 strand in a field that is pure background everywhere else: no foreground seed exists at all.
    const rgb = new Float32Array(WIDTH * HEIGHT * 3);
    const alpha = new Float32Array(WIDTH * HEIGHT);
    for (let i = 0; i < WIDTH * HEIGHT; i++) rgb.set(CYAN, i * 3);
    const strand: number[] = [];
    for (let x = 15; x < 18; x++) {
      const i = 2 * WIDTH + x;
      alpha[i] = ALPHA;
      rgb.set(mixed(YELLOW, CYAN, ALPHA), i * 3);
      strand.push(i);
    }
    const output = decontaminateForeground({ width: WIDTH, height: HEIGHT, rgb, alpha });
    for (const i of strand) {
      for (let c = 0; c < 3; c++) expect(output[i * 3 + c]).toBeCloseTo(YELLOW[c], 4);
    }
  });

  it('with only foreground known, returns the foreground prior and ignores the observed colour', () => {
    // Pure foreground everywhere except a band whose observed colour is contaminated by a missing background.
    const rgb = new Float32Array(WIDTH * HEIGHT * 3);
    const alpha = new Float32Array(WIDTH * HEIGHT).fill(1);
    for (let i = 0; i < WIDTH * HEIGHT; i++) rgb.set(YELLOW, i * 3);
    const band: number[] = [];
    for (let x = 15; x < 18; x++) {
      const i = 2 * WIDTH + x;
      alpha[i] = ALPHA;
      rgb.set(mixed(YELLOW, CYAN, ALPHA), i * 3);
      band.push(i);
    }
    const output = decontaminateForeground({ width: WIDTH, height: HEIGHT, rgb, alpha });
    for (const i of band) {
      for (let c = 0; c < 3; c++) expect(output[i * 3 + c]).toBeCloseTo(YELLOW[c], 4);
    }
  });

  it('beats the naive colour on a noisy strand even though the one-sided branch amplifies noise', () => {
    const random = rng(11);
    const rgb = new Float32Array(WIDTH * HEIGHT * 3);
    const alpha = new Float32Array(WIDTH * HEIGHT);
    const truth = new Float32Array(WIDTH * HEIGHT * 3);
    const strand: number[] = [];
    for (let i = 0; i < WIDTH * HEIGHT; i++) {
      const onStrand = i >= 2 * WIDTH + 15 && i < 2 * WIDTH + 18;
      if (onStrand) {
        alpha[i] = ALPHA;
        strand.push(i);
      }
      for (let c = 0; c < 3; c++) {
        const f = YELLOW[c];
        const b = CYAN[c] + 0.06 * (random() - 0.5);
        truth[i * 3 + c] = f;
        rgb[i * 3 + c] = onStrand ? ALPHA * f + (1 - ALPHA) * b : b;
      }
    }
    const output = decontaminateForeground({ width: WIDTH, height: HEIGHT, rgb, alpha });
    expect(meanError(output, truth, strand)).toBeLessThan(meanError(rgb, truth, strand) / 2);
    for (const i of strand) {
      for (let c = 0; c < 3; c++) {
        expect(output[i * 3 + c]).toBeGreaterThanOrEqual(0);
        expect(output[i * 3 + c]).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('valid mask (colour stored under existing transparency)', () => {
  const WIDTH = 120;
  const HEIGHT = 16;

  /** Opaque yellow, a 4 px ramp over cyan, then already-transparent pixels that store black RGB. */
  function holeScene() {
    const count = WIDTH * HEIGHT;
    const rgb = new Float32Array(count * 3);
    const alpha = new Float32Array(count);
    const valid = new Uint8Array(count).fill(1);
    const truth = new Float32Array(count * 3);
    const ramp = [0.8, 0.55, 0.35, 0.2];
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const i = y * WIDTH + x;
        const a = x < 60 ? 1 : x < 64 ? ramp[x - 60] : 0;
        const hole = x >= 70;
        alpha[i] = a;
        if (hole) valid[i] = 0;
        for (let c = 0; c < 3; c++) {
          truth[i * 3 + c] = YELLOW[c];
          rgb[i * 3 + c] = hole ? 0 : a * YELLOW[c] + (1 - a) * CYAN[c];
        }
      }
    }
    return { input: { width: WIDTH, height: HEIGHT, rgb, alpha }, valid, truth };
  }

  it('without a mask, black stored under alpha 0 is read as background and biases the rim (documented contract)', () => {
    const { input, truth } = holeScene();
    const rim = rimPixels(input.alpha);
    expect(meanError(decontaminateForeground(input), truth, rim)).toBeGreaterThan(0.05);
  });

  it('with the mask, the rim is recovered exactly as if the transparent region did not exist', () => {
    const { input, valid, truth } = holeScene();
    const rim = rimPixels(input.alpha);
    const output = decontaminateForeground({ ...input, valid });
    expect(meanError(output, truth, rim)).toBeLessThan(1e-4);
  });

  it('returns invalid pixels unchanged even when their alpha is inside the band', () => {
    const { input, valid } = holeScene();
    const rim = rimPixels(input.alpha);
    const masked = new Uint8Array(valid);
    masked[rim[0]] = 0;
    const output = decontaminateForeground({ ...input, valid: masked });
    for (let c = 0; c < 3; c++) expect(output[rim[0] * 3 + c]).toBe(input.rgb[rim[0] * 3 + c]);
  });

  it('is bit-identical to no mask when every pixel is valid', () => {
    const { input } = holeScene();
    const allValid = new Uint8Array(WIDTH * HEIGHT).fill(1);
    expect(maxAbsDiff(decontaminateForeground({ ...input, valid: allValid }), decontaminateForeground(input))).toBe(0);
  });

  it('returns the input when every pixel is invalid, and rejects a mask of the wrong length', () => {
    const { input } = holeScene();
    const none = new Uint8Array(WIDTH * HEIGHT);
    expect(maxAbsDiff(decontaminateForeground({ ...input, valid: none }), input.rgb)).toBe(0);
    expect(() => decontaminateForeground({ ...input, valid: new Uint8Array(3) })).toThrow(RangeError);
  });
});

describe('tiled use', () => {
  it('reports the halo and alignment for a pyramid depth, clamping like the levels option', () => {
    expect(decontaminationTileGrid()).toEqual({ halo: 16, alignment: 16 });
    expect(decontaminationTileGrid(0)).toEqual({ halo: 1, alignment: 1 });
    expect(decontaminationTileGrid(2.4)).toEqual({ halo: 4, alignment: 4 });
    expect(decontaminationTileGrid(99)).toEqual({ halo: 4096, alignment: 4096 });
    expect(decontaminationTileGrid(-3)).toEqual({ halo: 1, alignment: 1 });
    expect(decontaminationTileGrid(Number.NaN)).toEqual({ halo: 16, alignment: 16 });
  });

  /** Sparse seeds in noise so the rim depends on far-away exemplars through every pyramid level. */
  function sparseScene(width: number, height: number, seed: number, density: number) {
    const random = rng(seed);
    const rgb = new Float32Array(width * height * 3);
    const alpha = new Float32Array(width * height);
    for (let i = 0; i < width * height; i++) {
      alpha[i] = random() < density ? (random() < 0.5 ? 1 : 0) : 0.2 + 0.6 * random();
      for (let c = 0; c < 3; c++) rgb[i * 3 + c] = random();
    }
    return { width, height, rgb, alpha };
  }

  /** Tile boundaries along one axis: 0, `core + shift`, `2 * core + shift`, ..., size. */
  function bounds(size: number, core: number, shift: number): number[] {
    const edges = [0];
    for (let edge = core + shift; edge < size; edge += core) edges.push(edge);
    edges.push(size);
    return edges;
  }

  /** Runs the util per tile on a cropped copy and stitches the tile cores back together. */
  function tiled(input: DecontaminationInput, levels: number, core: number, halo: number, shift: number): Float32Array {
    const { width, height, rgb, alpha } = input;
    const output = new Float32Array(rgb);
    const xs = bounds(width, core, shift);
    const ys = bounds(height, core, shift);
    for (let ty = 0; ty + 1 < ys.length; ty++) {
      for (let tx = 0; tx + 1 < xs.length; tx++) {
        const [x0, x1, y0, y1] = [xs[tx], xs[tx + 1], ys[ty], ys[ty + 1]];
        const cropX0 = Math.max(0, x0 - halo);
        const cropY0 = Math.max(0, y0 - halo);
        const cropX1 = Math.min(width, x1 + halo);
        const cropY1 = Math.min(height, y1 + halo);
        const cropWidth = cropX1 - cropX0;
        const cropHeight = cropY1 - cropY0;
        const cropRgb = new Float32Array(cropWidth * cropHeight * 3);
        const cropAlpha = new Float32Array(cropWidth * cropHeight);
        for (let y = 0; y < cropHeight; y++) {
          for (let x = 0; x < cropWidth; x++) {
            const source = (cropY0 + y) * width + cropX0 + x;
            const target = y * cropWidth + x;
            cropAlpha[target] = alpha[source];
            for (let c = 0; c < 3; c++) cropRgb[target * 3 + c] = rgb[source * 3 + c];
          }
        }
        const result = decontaminateForeground(
          { width: cropWidth, height: cropHeight, rgb: cropRgb, alpha: cropAlpha },
          { levels }
        );
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const source = (y - cropY0) * cropWidth + (x - cropX0);
            for (let c = 0; c < 3; c++) output[(y * width + x) * 3 + c] = result[source * 3 + c];
          }
        }
      }
    }
    return output;
  }

  it.each([1, 2, 3, 4])(
    'matches the single call exactly with the reported halo and aligned crops (levels %i)',
    (levels) => {
      const { halo, alignment } = decontaminationTileGrid(levels);
      const input = sparseScene(13 * alignment + 5, 9 * alignment + 3, 40 + levels, 0.005);
      const full = decontaminateForeground(input, { levels });
      // Tile cores are multiples of the alignment and the halo is a multiple of it, so every crop starts
      // on a pyramid cell boundary of the full image.
      expect(maxAbsDiff(tiled(input, levels, 2 * alignment, halo, 0), full)).toBe(0);
    }
  );

  it('differs when the crop origin is not aligned, which is why alignment is part of the contract', () => {
    const levels = 4;
    const { halo, alignment } = decontaminationTileGrid(levels);
    const input = sparseScene(13 * alignment + 5, 9 * alignment + 3, 77, 0.005);
    const full = decontaminateForeground(input, { levels });
    const shifted = tiled(input, levels, 2 * alignment, halo, 7);
    expect(maxAbsDiff(shifted, full)).toBeGreaterThan(1e-3);
  });
});
