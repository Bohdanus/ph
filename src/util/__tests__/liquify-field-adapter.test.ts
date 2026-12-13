import { describe, expect, it } from 'vitest';

import { applyLiquifyDab } from '../liquify-brush';
import {
  analyzeFoldover,
  createLiquifyField,
  liquifyFieldBytes,
  markFieldDirty,
  pushStroke,
  sampleDisplacement,
  warpWithField,
} from '../liquify-field';
import {
  denseFieldFromSparse,
  latticeToPixelCentre,
  pixelCentreToLattice,
  sparseFieldFromDense,
} from '../liquify-field-adapter';
import { LIQUIFY_TILE_SIZE, SparseDisplacementField } from '../liquify-tiled-field';

/** Deterministic xorshift32 in `[0, 1)`. */
function random(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

/** A dense field with seeded values in `[-4, 4)` on every pixel, dirty over the whole canvas. */
function seededDense(width: number, height: number, seed: number) {
  const field = createLiquifyField(width, height);
  const next = random(seed);
  for (let i = 0; i < field.data.length; i++) field.data[i] = next() * 8 - 4;
  markFieldDirty(field);
  return field;
}

function gradient(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      data[o] = (x * 255) / (width - 1);
      data[o + 1] = (y * 255) / (height - 1);
      data[o + 2] = 128;
      data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

describe('Liquify field adapter (PEWORK-219)', () => {
  it('maps a zero field to a zero field both ways without allocating', () => {
    const sparse = new SparseDisplacementField();
    const dense = denseFieldFromSparse(sparse, 17, 9);
    expect(dense.dirty).toBeNull();
    expect(dense.data.every((value) => value === 0)).toBe(true);
    expect(sparseFieldFromDense(dense).tileCount).toBe(0);
    expect(sparseFieldFromDense(createLiquifyField(5, 5)).tileCount).toBe(0);
  });

  it('round-trips an uneven field across a tile seam bit for bit', () => {
    const width = LIQUIFY_TILE_SIZE + 44;
    const height = 7;
    const dense = seededDense(width, height, 219);
    const sparse = sparseFieldFromDense(dense);
    expect(sparse.tileCount).toBe(2);
    const back = denseFieldFromSparse(sparse, width, height);
    expect(back.data).toEqual(dense.data);
    expect(back.dirty).toEqual({ x0: 0, y0: 0, x1: width, y1: height });
    const site = [0, 0];
    sparse.getInto(LIQUIFY_TILE_SIZE, 3, site);
    const index = (3 * width + LIQUIFY_TILE_SIZE) * 2;
    expect(site).toEqual([dense.data[index], dense.data[index + 1]]);
  });

  it('reports the exact bounding box of the non-zero sites as dirty', () => {
    const sparse = new SparseDisplacementField();
    sparse.set(3, 11, 0.5, 0);
    sparse.set(9, 4, 0, -2);
    const dense = denseFieldFromSparse(sparse, 20, 20);
    expect(dense.dirty).toEqual({ x0: 3, y0: 4, x1: 10, y1: 12 });
  });

  it('reads only the dense dirty rectangle, per the dense contract', () => {
    const dense = createLiquifyField(8, 8);
    dense.data[(2 * 8 + 2) * 2] = 1;
    dense.dirty = { x0: 2, y0: 2, x1: 3, y1: 3 };
    dense.data[(6 * 8 + 6) * 2] = 5; // outside dirty: a contract violation the adapter does not read
    const sparse = sparseFieldFromDense(dense);
    const out = [0, 0];
    sparse.getInto(6, 6, out);
    expect(out).toEqual([0, 0]);
    sparse.getInto(2, 2, out);
    expect(out).toEqual([1, 0]);
  });

  it('refuses a sparse site outside the canvas instead of dropping it', () => {
    const sparse = new SparseDisplacementField();
    sparse.set(-1, 0, 1, 0);
    expect(() => denseFieldFromSparse(sparse, 4, 4)).toThrow(/outside the 4x4 canvas/);
    const right = new SparseDisplacementField();
    right.set(4, 0, 1, 0);
    expect(() => denseFieldFromSparse(right, 4, 4)).toThrow(RangeError);
    const zeroOutside = new SparseDisplacementField();
    zeroOutside.set(-1, 0, 1, 0);
    zeroOutside.set(-1, 0, 0, 0);
    zeroOutside.set(1, 1, 2, 0);
    expect(denseFieldFromSparse(zeroOutside, 4, 4).dirty).toEqual({ x0: 1, y0: 1, x1: 2, y1: 2 });
  });

  it('agrees on bilinear interior samples once positions shift by half a pixel', () => {
    const width = 40;
    const height = 23;
    const dense = seededDense(width, height, 7);
    const sparse = sparseFieldFromDense(dense);
    const next = random(11);
    const denseOut = [0, 0];
    const sparseOut = [0, 0];
    for (let k = 0; k < 500; k++) {
      // Interior: dense positions whose four taps are all on the canvas.
      const x = 0.5 + next() * (width - 1);
      const y = 0.5 + next() * (height - 1);
      expect(sampleDisplacement(dense, x, y, denseOut)).toBe(true);
      sparse.sampleBilinear(pixelCentreToLattice(x), pixelCentreToLattice(y), sparseOut);
      expect(sparseOut[0]).toBeCloseTo(denseOut[0]!, 9);
      expect(sparseOut[1]).toBeCloseTo(denseOut[1]!, 9);
    }
    expect(latticeToPixelCentre(pixelCentreToLattice(3.25))).toBe(3.25);
  });

  it('differs in the outer half pixel and outside the canvas (documented edge rule)', () => {
    const dense = createLiquifyField(4, 4);
    dense.data[0] = 2; // pixel (0, 0), dx = 2
    markFieldDirty(dense);
    const sparse = sparseFieldFromDense(dense);
    const denseOut = [0, 0];
    const sparseOut = [0, 0];
    // Dense clamps to texel centres inside the canvas: the outer half pixel repeats the edge value.
    expect(sampleDisplacement(dense, 0.25, 0.5, denseOut)).toBe(true);
    expect(denseOut[0]).toBe(2);
    // Sparse blends with the (zero) lattice site beyond the edge.
    sparse.sampleBilinear(pixelCentreToLattice(0.25), 0, sparseOut);
    expect(sparseOut[0]).toBeCloseTo(1.5, 12);
    // Outside the canvas dense reads zero and reports it; sparse keeps blending.
    expect(sampleDisplacement(dense, -0.25, 0.5, denseOut)).toBe(false);
    expect(denseOut[0]).toBe(0);
    sparse.sampleBilinear(pixelCentreToLattice(-0.25), 0, sparseOut);
    expect(sparseOut[0]).toBeCloseTo(0.5, 12);
  });

  it('round-trips a dense pushStroke exactly', () => {
    const dense = createLiquifyField(90, 70);
    pushStroke(dense, { x: 30.5, y: 40.5 }, { x: 60.5, y: 40.5 }, { radius: 14 });
    const back = denseFieldFromSparse(sparseFieldFromDense(dense), 90, 70);
    expect(back.data).toEqual(dense.data);
  });

  it('lets the dense reference render and analyse what the sparse brush produced', () => {
    const width = 64;
    const height = 48;
    const sparse = new SparseDisplacementField();
    applyLiquifyDab(
      sparse,
      { mode: 'twirl_cw', center: { x: 31, y: 23 }, radius: 12, radians: 0.6 },
      { bounds: { width, height } }
    );
    const dense = denseFieldFromSparse(sparse, width, height);
    expect(dense.dirty).not.toBeNull();
    const { x0, y0, x1, y1 } = dense.dirty!;
    expect(x0).toBeGreaterThanOrEqual(31 - 12);
    expect(x1).toBeLessThanOrEqual(31 + 12 + 1);
    expect(y0).toBeGreaterThanOrEqual(23 - 12);
    expect(y1).toBeLessThanOrEqual(23 + 12 + 1);

    const report = analyzeFoldover(dense);
    expect(report.nonFiniteCells).toBe(0);
    expect(report.minDeterminant).toBeGreaterThan(0.08);
    expect(report.maxSingularValue).toBeGreaterThan(1);

    const source = gradient(width, height);
    const output = warpWithField(source, dense);
    expect(warpWithField(source, dense, { fullScan: true })).toEqual(output);
    let changed = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const differs = output[o] !== source.data[o] || output[o + 1] !== source.data[o + 1];
        if (differs) {
          changed++;
          expect(x >= x0 && x < x1 && y >= y0 && y < y1).toBe(true);
        }
      }
    }
    expect(changed).toBeGreaterThan(0);
  });

  it('measures storage: one tile for a small stroke where the dense field needs the canvas', () => {
    const width = 4096;
    const height = 4096;
    const sparse = new SparseDisplacementField();
    applyLiquifyDab(
      sparse,
      { mode: 'push', center: { x: 2000, y: 2000 }, previousCenter: { x: 1990, y: 2000 }, radius: 32, strength: 0.5 },
      { bounds: { width, height } }
    );
    const tileBytes = LIQUIFY_TILE_SIZE * LIQUIFY_TILE_SIZE * 2 * Float32Array.BYTES_PER_ELEMENT;
    expect(sparse.tileCount).toBe(1);
    expect(sparse.tileCount * tileBytes).toBe(512 * 1024);
    expect(liquifyFieldBytes(width, height)).toBe(128 * 1024 * 1024);
  });
});
